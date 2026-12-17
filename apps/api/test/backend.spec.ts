/**
 * Unit tests with mocked Prisma — run anywhere, no real Postgres needed.
 * Covers: tenant isolation, receptionist RBAC, FREE plan cap, timetable clash,
 * negative-marking grading + rank/percentile, fee partial collect + receipt, OTP flow.
 */
import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { attendancePercentage, deriveInstallmentStatus, feeDayStart, instituteCalendarDate, instituteDayOfWeek, Role, summarizeInstallments } from '@coaching/shared';
import { TenantGuard, RolesGuard } from '../src/common/guards';
import { assertPlanCap, scopedBatchIds, visibleStudentIds } from '../src/common/scope';
import { TimetableService } from '../src/timetable/timetable';
import { gradeAnswers, rankAndPercentile, TestsService } from '../src/tests/tests';
import { BillingService, FeesService, verifyRazorpaySignature } from '../src/fees/fees';
import { sniffUpload } from '../src/operations/operations';
import { secretProblem } from '../src/common/env';
import { AuthService } from '../src/auth/auth.service';
import { EnquiriesService } from '../src/enquiries/enquiries';
import { LearningService } from '../src/learning/learning';
import { AttendanceService } from '../src/attendance/attendance';
import { AcademicsService } from '../src/academics/academics';
import { RealtimeGateway } from '../src/core/realtime.gateway';
import { MembersService } from '../src/members/members';
import { InstitutesService } from '../src/institutes/institutes';
import { sha256 } from '../src/common/helpers';
import { createHmac } from 'crypto';

// Refresh-token hashing requires a strong secret (no fallback, AUTH-20).
process.env.JWT_ACCESS_SECRET = 'unit-test-access-secret-0123456789abcdef';
process.env.JWT_REFRESH_SECRET = 'unit-test-refresh-secret-0123456789abcde';
const realtime: any = {
  changed: vi.fn(),
  notifyUser: vi.fn(),
  disconnectUser: vi.fn(),
  // MembersService awaits these on role/status changes (RT-06); the real
  // gateway implements them, so the mock must too or update() throws.
  syncUserRooms: vi.fn().mockResolvedValue(undefined),
  evictFromInstitute: vi.fn().mockResolvedValue(undefined),
  evictUser: vi.fn().mockResolvedValue(undefined),
};
const push: any = { removeUserSubscriptions: vi.fn(), sendToUsers: vi.fn() };
const audit: any = { log: vi.fn() };
const notifications: any = { notify: vi.fn(), notifyRoles: vi.fn(), parentsOf: vi.fn().mockResolvedValue([]) };
const mail: any = { sendOtp: vi.fn(), sendGeneric: vi.fn() };
const tenant = (role: Role, plan = 'FREE'): any => ({ instituteId: 'inst1', role, membershipId: 'm1', plan });
const user: any = { id: 'u1', email: 'u@test.dev', name: 'User', isSuperAdmin: false };

function ctxWith(req: any) {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => req }),
  } as any;
}

describe('tenant isolation (TenantGuard)', () => {
  it('404s when user is not a member of the requested institute (no leak)', async () => {
    const prisma: any = {
      institute: { findUnique: vi.fn().mockResolvedValue({ id: 'other', plan: 'FREE', status: 'ACTIVE' }) },
      membership: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    const guard = new TenantGuard({ getAllAndOverride: () => false } as any, prisma);
    const req = { headers: { 'x-institute-id': 'other' }, user };
    await expect(guard.canActivate(ctxWith(req))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('allows a member and attaches role/plan to the request', async () => {
    const prisma: any = {
      institute: { findUnique: vi.fn().mockResolvedValue({ id: 'inst1', plan: 'PRO', status: 'ACTIVE', planExpiresAt: new Date(Date.now() + 864e5) }) },
      membership: { findUnique: vi.fn().mockResolvedValue({ id: 'm1', role: 'TEACHER', status: 'ACTIVE' }) },
    };
    const guard = new TenantGuard({ getAllAndOverride: () => false } as any, prisma);
    const req: any = { headers: { 'x-institute-id': 'inst1' }, user };
    await expect(guard.canActivate(ctxWith(req))).resolves.toBe(true);
    expect(req.tenant.role).toBe('TEACHER');
    expect(req.tenant.plan).toBe('PRO');
  });

  it('lazily downgrades expired PRO to FREE', async () => {
    const update = vi.fn().mockResolvedValue({});
    const prisma: any = {
      institute: {
        findUnique: vi.fn().mockResolvedValue({ id: 'inst1', plan: 'PRO', status: 'ACTIVE', planExpiresAt: new Date(Date.now() - 864e5) }),
        update,
      },
      membership: { findUnique: vi.fn().mockResolvedValue({ id: 'm1', role: 'OWNER', status: 'ACTIVE' }) },
    };
    const guard = new TenantGuard({ getAllAndOverride: () => false } as any, prisma);
    const req: any = { headers: { 'x-institute-id': 'inst1' }, user };
    await guard.canActivate(ctxWith(req));
    expect(update).toHaveBeenCalledWith({ where: { id: 'inst1' }, data: { plan: 'FREE' } });
    expect(req.tenant.plan).toBe('FREE');
  });
});

describe('RBAC (RolesGuard) — receptionist restrictions', () => {
  const guardFor = (roles: Role[]) => new RolesGuard({ getAllAndOverride: () => roles } as any);
  it('forbids receptionist from admin-only actions (reports/discount approval/member delete/timetable write)', () => {
    const guard = guardFor([Role.OWNER, Role.ADMIN]);
    const req = { user, tenant: tenant(Role.RECEPTIONIST) };
    expect(() => guard.canActivate(ctxWith(req))).toThrow(ForbiddenException);
  });
  it('forbids receptionist from offline marks (teacher/admin only)', () => {
    const guard = guardFor([Role.OWNER, Role.ADMIN, Role.TEACHER]);
    const req = { user, tenant: tenant(Role.RECEPTIONIST) };
    expect(() => guard.canActivate(ctxWith(req))).toThrow(ForbiddenException);
  });
  it('allows receptionist for fee collection roles and admin for admin roles', () => {
    expect(guardFor([Role.OWNER, Role.ADMIN, Role.RECEPTIONIST]).canActivate(
      ctxWith({ user, tenant: tenant(Role.RECEPTIONIST) }),
    )).toBe(true);
    expect(guardFor([Role.OWNER, Role.ADMIN]).canActivate(
      ctxWith({ user, tenant: tenant(Role.ADMIN) }),
    )).toBe(true);
  });
});

describe('FREE plan cap', () => {
  it('throws 402 at 50 current students on FREE', async () => {
    const prisma: any = { membership: { count: vi.fn().mockResolvedValue(50) } };
    await expect(assertPlanCap(prisma, tenant(Role.OWNER, 'FREE'))).rejects.toMatchObject({ status: 402 });
  });
  it('allows the 50th student and any number on PRO', async () => {
    const prisma49: any = { membership: { count: vi.fn().mockResolvedValue(49) } };
    await expect(assertPlanCap(prisma49, tenant(Role.OWNER, 'FREE'))).resolves.toBeUndefined();
    const prismaBig: any = { membership: { count: vi.fn().mockResolvedValue(500) } };
    await expect(assertPlanCap(prismaBig, tenant(Role.OWNER, 'PRO'))).resolves.toBeUndefined();
  });
});

describe('timetable clash detection', () => {
  const existing = [
    { id: 'e1', batchId: 'b1', teacherId: 't1', room: 'Room 101', dayOfWeek: 1, startTime: '07:00', endTime: '08:00' },
  ];
  const svc = new TimetableService(
    { timetableEntry: { findMany: vi.fn().mockResolvedValue(existing) } } as any, realtime, audit,
  );
  const base = { batchId: 'b2', teacherId: 't2', room: 'Room 102', dayOfWeek: 1, startTime: '07:30', endTime: '08:30' };
  it('409 on teacher clash', async () => {
    await expect(svc.assertNoClash(tenant(Role.ADMIN), { ...base, teacherId: 't1' })).rejects.toMatchObject({ status: 409 });
  });
  it('409 on room clash (case-insensitive)', async () => {
    await expect(svc.assertNoClash(tenant(Role.ADMIN), { ...base, room: 'room 101' })).rejects.toMatchObject({ status: 409 });
  });
  it('409 on batch clash', async () => {
    await expect(svc.assertNoClash(tenant(Role.ADMIN), { ...base, batchId: 'b1' })).rejects.toMatchObject({ status: 409 });
  });
  it('allows back-to-back (touching) slots and different days', async () => {
    await expect(svc.assertNoClash(tenant(Role.ADMIN), { ...base, batchId: 'b1', teacherId: 't1', room: 'Room 101', startTime: '08:00', endTime: '09:00' })).resolves.toBeUndefined();
  });
});

describe('test grading: negative marking + rank/percentile', () => {
  const questions = [
    { id: 'q1', correctIndex: 1 }, { id: 'q2', correctIndex: 2 },
    { id: 'q3', correctIndex: 0 }, { id: 'q4', correctIndex: 3 },
  ];
  it('scores +4 correct, -1 wrong, 0 skipped', () => {
    const g = gradeAnswers(questions, [
      { questionId: 'q1', selectedIndex: 1 },
      { questionId: 'q2', selectedIndex: 0 },
      { questionId: 'q3', selectedIndex: null },
      // q4 unanswered
    ], 4, 1);
    expect(g).toMatchObject({ score: 3, maxScore: 16, correct: 1, wrong: 1, skipped: 2 });
  });
  it('can go negative', () => {
    const g = gradeAnswers(questions, questions.map((q) => ({ questionId: q.id, selectedIndex: (q.correctIndex + 1) % 4 })), 4, 1);
    expect(g.score).toBe(-4);
  });
  it('computes rank (ties share rank) and percentile', () => {
    expect(rankAndPercentile([16, 12, 12, 3], 12)).toEqual({ rank: 2, percentile: 33.33, totalAttempts: 4 });
    expect(rankAndPercentile([16, 12, 3], 16).rank).toBe(1);
    expect(rankAndPercentile([5], 5)).toEqual({ rank: 1, percentile: 100, totalAttempts: 1 });
  });
});

describe('fee collection: partial payment + receipt', () => {
  function feesSvc(inst: any) {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'i1' }]),
      $executeRaw: vi.fn().mockResolvedValue(1),
      feeInstallment: {
        findFirst: vi.fn().mockResolvedValue(inst),
        update: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ ...inst, ...data })),
      },
      payment: { create: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'p1', ...data })) },
    };
    const prisma: any = {
      $transaction: (fn: any) => fn(tx),
      user: { findUnique: vi.fn().mockResolvedValue({ id: 's1', name: 'Student', email: 's@test.dev' }) },
      parentChild: { findMany: vi.fn().mockResolvedValue([]) },
    };
    return { svc: new FeesService(prisma, realtime, audit, notifications, mail), tx };
  }
  it('partial collect creates payment with receipt number and PARTIALLY_PAID status', async () => {
    const { svc } = feesSvc({ id: 'i1', instituteId: 'inst1', studentId: 's1', amount: 10000, paidAmount: 4000 });
    const out = await svc.collect(tenant(Role.RECEPTIONIST), user, 'i1', { amount: 2500, method: 'UPI' as any });
    expect(out.payment.receiptNo).toMatch(/^RCPT-\d{4}-/);
    expect(out.installment).toMatchObject({ paidAmount: 6500, status: 'PARTIALLY_PAID' });
    expect(out.receipt.amount).toBe(2500);
  });
  it('full collect marks PAID; overpayment and double-pay are rejected', async () => {
    const { svc } = feesSvc({ id: 'i1', instituteId: 'inst1', studentId: 's1', amount: 10000, paidAmount: 4000 });
    const out = await svc.collect(tenant(Role.ADMIN), user, 'i1', { amount: 6000 });
    expect(out.installment.status).toBe('PAID');
    await expect(svc.collect(tenant(Role.ADMIN), user, 'i1', { amount: 6001 })).rejects.toThrow(/exceeds balance/);
    const paid = feesSvc({ id: 'i1', instituteId: 'inst1', studentId: 's1', amount: 10000, paidAmount: 10000 });
    await expect(paid.svc.collect(tenant(Role.ADMIN), user, 'i1', { amount: 1 })).rejects.toThrow(/already fully paid/);
  });
  it('cross-tenant installment is 404', async () => {
    const { svc } = feesSvc(null);
    await expect(svc.collect(tenant(Role.ADMIN), user, 'nope', { amount: 1 })).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('fees logic: due/overdue/outstanding definitions', () => {
  const today = feeDayStart(new Date());
  const day = 24 * 3600 * 1000;
  const yesterday = new Date(today.getTime() - day);
  const future = new Date(today.getTime() + 30 * day);
  const inst = (over: any) => ({
    id: over.id, instituteId: 'inst1', studentId: 's1', amount: 10000, paidAmount: 0,
    dueDate: today, status: 'PENDING', ...over,
  });
  // Rows: due-today partial, overdue unpaid (stale stored PENDING),
  // future pending, fully paid overdue-date, waived overdue-date.
  const rows = [
    inst({ id: 'due-today', amount: 28333, paidAmount: 14166, dueDate: today, status: 'OVERDUE' }),
    inst({ id: 'overdue', amount: 28334, paidAmount: 0, dueDate: yesterday, status: 'PENDING' }),
    inst({ id: 'future', amount: 28333, paidAmount: 0, dueDate: future, status: 'PENDING' }),
    inst({ id: 'paid', amount: 10000, paidAmount: 10000, dueDate: yesterday, status: 'PAID' }),
    inst({ id: 'waived', amount: 5000, paidAmount: 0, dueDate: yesterday, status: 'WAIVED' }),
    inst({ id: 'child2-due', studentId: 's2', amount: 20000, paidAmount: 5000, dueDate: today, status: 'PARTIALLY_PAID' }),
    inst({ id: 'child2-future', studentId: 's2', amount: 20000, paidAmount: 0, dueDate: future, status: 'PENDING' }),
  ];
  function fakePrisma(links: any[] = []) {
    const match = (r: any, where: any) => {
      if (where.instituteId && r.instituteId !== where.instituteId) return false;
      if (where.studentId) {
        const ids = typeof where.studentId === 'string' ? [where.studentId] : where.studentId.in;
        if (!ids.includes(r.studentId)) return false;
      }
      if (where.status) {
        if (typeof where.status === 'string' && r.status !== where.status) return false;
        if (where.status.notIn && where.status.notIn.includes(r.status)) return false;
        if (where.status.in && !where.status.in.includes(r.status)) return false;
      }
      if (where.dueDate?.lt && !(r.dueDate < where.dueDate.lt)) return false;
      if (where.dueDate?.gte && !(r.dueDate >= where.dueDate.gte)) return false;
      if (where.paidAmount !== undefined) {
        if (typeof where.paidAmount === 'number' && r.paidAmount !== where.paidAmount) return false;
        if (where.paidAmount.gt !== undefined && !(r.paidAmount > where.paidAmount.gt)) return false;
      }
      return true;
    };
    return {
      feeInstallment: {
        findMany: vi.fn(async ({ where }: any) => rows.filter((r) => match(r, where)).map((r) => ({ ...r }))),
      },
      user: { findMany: vi.fn(async () => [{ id: 's1', name: 'One' }, { id: 's2', name: 'Two' }]) },
      parentChild: { findMany: vi.fn(async () => links) },
    } as any;
  }
  const svc = (links: any[] = []) => new FeesService(fakePrisma(links), realtime, audit, notifications, mail);

  it('due today is due, not overdue; yesterday unpaid is overdue (derived, ignoring stale stored status)', () => {
    expect(deriveInstallmentStatus(rows[0])).toBe('PARTIALLY_PAID');
    expect(deriveInstallmentStatus(rows[1])).toBe('OVERDUE');
    expect(deriveInstallmentStatus(rows[2])).toBe('PENDING');
    expect(deriveInstallmentStatus(rows[3])).toBe('PAID');
    expect(deriveInstallmentStatus(rows[4])).toBe('WAIVED');
  });

  it('outstanding excludes future/paid/waived and subtracts partial payments; totalRemaining includes future', () => {
    const s1 = summarizeInstallments(rows.filter((r) => r.studentId === 's1'));
    // (28333-14166) due today + 28334 overdue; future 28333 not outstanding.
    expect(s1.outstanding).toBe(14167 + 28334);
    expect(s1.totalRemaining).toBe(14167 + 28334 + 28333);
    expect(s1.dueCount).toBe(2);
    expect(s1.overdueCount).toBe(1); // due-today does not count as overdue
  });

  it('dues endpoint returns only due/overdue balances for a student', async () => {
    const out = await svc().dues(tenant(Role.STUDENT), { ...user, id: 's1' });
    expect(out.installments.map((i: any) => i.id).sort()).toEqual(['due-today', 'overdue']);
    expect(out.totalDue).toBe(14167 + 28334);
    expect(out.totalRemaining).toBe(14167 + 28334 + 28333);
    expect(out.overdueCount).toBe(1);
    expect(out.installments.find((i: any) => i.id === 'due-today')).toMatchObject({ balance: 14167, status: 'PARTIALLY_PAID' });
  });

  it('parent dues sum both children (due only, partials subtracted)', async () => {
    const links = [{ childId: 's1' }, { childId: 's2' }];
    const out = await svc(links).dues(tenant(Role.PARENT), { ...user, id: 'p1' });
    expect(out.totalDue).toBe(14167 + 28334 + 15000);
    expect(out.totalRemaining).toBe(14167 + 28334 + 28333 + 15000 + 20000);
    expect(out.count).toBe(3);
  });

  it('institute outstanding equals the sum of student dues', async () => {
    const institute = await svc().dues(tenant(Role.RECEPTIONIST), user);
    const s1 = await svc().dues(tenant(Role.STUDENT), { ...user, id: 's1' });
    const s2 = await svc().dues(tenant(Role.STUDENT), { ...user, id: 's2' });
    expect(institute.totalDue).toBe(s1.totalDue + s2.totalDue);
    expect(institute.totalRemaining).toBe(s1.totalRemaining + s2.totalRemaining);
  });

  it('installments status filter uses derived status (OVERDUE finds stale PENDING, excludes due-today)', async () => {
    const overdue = await svc().installments(tenant(Role.ADMIN), user, 'OVERDUE');
    expect(overdue.map((i: any) => i.id)).toEqual(['overdue']);
    const partial = await svc().installments(tenant(Role.ADMIN), user, 'PARTIALLY_PAID');
    expect(partial.map((i: any) => i.id).sort()).toEqual(['child2-due', 'due-today']);
  });
});

describe('auth OTP flow', () => {
  function authSvc() {
    const store: any = { user: null, otp: null };
    const prisma: any = {
      user: {
        findUnique: vi.fn().mockImplementation(() => Promise.resolve(store.user)),
        create: vi.fn().mockImplementation(({ data }: any) => { store.user = { id: 'u1', isSuperAdmin: false, ...data }; return Promise.resolve(store.user); }),
        update: vi.fn().mockImplementation(({ data }: any) => { Object.assign(store.user, data); return Promise.resolve(store.user); }),
      },
      otpCode: {
        create: vi.fn().mockImplementation(({ data }: any) => { store.otp = { id: 'o1', attempts: 0, usedAt: null, ...data }; return Promise.resolve(store.otp); }),
        findFirst: vi.fn().mockImplementation(() => Promise.resolve(store.otp && !store.otp.usedAt && store.otp.expiresAt > new Date() ? store.otp : null)),
        update: vi.fn().mockImplementation(({ data }: any) => {
          if (data.attempts?.increment) store.otp.attempts += 1;
          else Object.assign(store.otp, data);
          return Promise.resolve(store.otp);
        }),
      },
      membership: { findMany: vi.fn().mockResolvedValue([]) },
      refreshToken: { create: vi.fn().mockResolvedValue({}) },
    };
    const jwt: any = { signAsync: vi.fn().mockResolvedValue('access-token') };
    // MailService contract: sendOtp resolves { delivered } — the OTP tests
    // must mirror the real service (PR5: register fails when not delivered).
    const mailSvc: any = {
      sendOtp: vi.fn().mockResolvedValue({ delivered: true, fallback: false }),
      sendGeneric: vi.fn(),
    };
    return { svc: new AuthService(prisma, jwt, mailSvc, push, realtime), store, mailSvc };
  }

  it('register sends OTP (hashed at rest), wrong OTP rejected, correct OTP verifies + issues tokens', async () => {
    const { svc, store, mailSvc } = authSvc();
    const out = await svc.register({ name: 'Test', email: 't@test.dev', password: 'Password@1' });
    expect(out).toEqual({ message: 'OTP sent to your email', email: 't@test.dev' });
    expect(mailSvc.sendOtp).toHaveBeenCalled();
    const otp = mailSvc.sendOtp.mock.calls[0][1] as string;
    expect(otp).toMatch(/^\d{6}$/);
    expect(store.otp.codeHash).toBe(sha256(otp));
    expect(store.otp.codeHash).not.toBe(otp);
    await expect(svc.verifyOtp({ email: 't@test.dev', otp: '000000' })).rejects.toThrow('Invalid OTP');
    const verified = await svc.verifyOtp({ email: 't@test.dev', otp });
    expect(verified.body.accessToken).toBe('access-token');
    expect(verified.body.user.emailVerified).toBe(true);
    expect(verified.refreshToken).toBeTruthy();
    // OTP is single-use.
    await expect(svc.verifyOtp({ email: 't@test.dev', otp })).rejects.toThrow(/expired/);
  });

  it('login rejects unverified users', async () => {
    const { svc, store } = authSvc();
    await svc.register({ name: 'Test', email: 't@test.dev', password: 'Password@1' });
    expect(store.user.emailVerified).toBe(false);
    await expect(svc.login({ email: 't@test.dev', password: 'Password@1' })).rejects.toThrow(/verify your email/);
  });
});

describe('Google exchange code (one-time session handoff)', () => {
  function googleSvc() {
    const store: any = {
      user: {
        id: 'u1', email: 'g@test.dev', name: 'Google User', googleId: 'gid1',
        passwordHash: null, emailVerified: true, isSuperAdmin: false, tokenVersion: 0,
      },
      codes: [] as any[],
    };
    let seq = 0;
    const prisma: any = {
      user: {
        findUnique: vi.fn().mockImplementation(() => Promise.resolve(store.user)),
      },
      otpCode: {
        create: vi.fn().mockImplementation(({ data }: any) => {
          const record = { id: `c${++seq}`, attempts: 0, usedAt: null, ...data };
          store.codes.push(record);
          return Promise.resolve(record);
        }),
        findFirst: vi.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(
            store.codes.find(
              (c: any) =>
                c.codeHash === where.codeHash &&
                c.purpose === where.purpose &&
                !c.usedAt &&
                c.expiresAt > new Date(),
            ) ?? null,
          ),
        ),
        updateMany: vi.fn().mockImplementation(({ where, data }: any) => {
          let count = 0;
          for (const c of store.codes) {
            const matches =
              (where.id === undefined || c.id === where.id) &&
              (where.userId === undefined || c.userId === where.userId) &&
              (where.purpose === undefined || c.purpose === where.purpose) &&
              (where.usedAt === undefined || c.usedAt === where.usedAt);
            if (matches) { Object.assign(c, data); count += 1; }
          }
          return Promise.resolve({ count });
        }),
      },
      membership: { findMany: vi.fn().mockResolvedValue([]) },
      refreshToken: { create: vi.fn().mockResolvedValue({}) },
    };
    const jwt: any = { signAsync: vi.fn().mockResolvedValue('access-token') };
    return { svc: new AuthService(prisma, jwt, mail, push, realtime), store };
  }

  it('valid code returns the auth payload (hashed at rest, 2-minute expiry)', async () => {
    const { svc, store } = googleSvc();
    const before = Date.now();
    const code = await svc.createGoogleExchangeCode('u1');
    expect(code).toBeTruthy();
    expect(store.codes).toHaveLength(1);
    expect(store.codes[0].purpose).toBe('GOOGLE_EXCHANGE');
    expect(store.codes[0].codeHash).toBe(sha256(code));
    expect(store.codes[0].codeHash).not.toBe(code);
    expect(store.codes[0].expiresAt.getTime()).toBeGreaterThan(before);
    expect(store.codes[0].expiresAt.getTime()).toBeLessThanOrEqual(before + 2 * 60 * 1000 + 1000);
    const out = await svc.exchangeGoogleCode(code);
    expect(out.body.accessToken).toBe('access-token');
    expect(out.body.user).toMatchObject({ id: 'u1', email: 'g@test.dev', emailVerified: true });
    expect(out.refreshToken).toBeTruthy();
  });

  it('same code cannot be exchanged twice (single-use)', async () => {
    const { svc } = googleSvc();
    const code = await svc.createGoogleExchangeCode('u1');
    await svc.exchangeGoogleCode(code);
    await expect(svc.exchangeGoogleCode(code)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('expired code is rejected', async () => {
    const { svc, store } = googleSvc();
    const code = await svc.createGoogleExchangeCode('u1');
    store.codes[0].expiresAt = new Date(Date.now() - 1000);
    await expect(svc.exchangeGoogleCode(code)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('unknown code is rejected, and a newer code invalidates the prior one', async () => {
    const { svc } = googleSvc();
    await expect(svc.exchangeGoogleCode('not-a-real-code')).rejects.toBeInstanceOf(UnauthorizedException);
    const first = await svc.createGoogleExchangeCode('u1');
    const second = await svc.createGoogleExchangeCode('u1');
    await expect(svc.exchangeGoogleCode(first)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(svc.exchangeGoogleCode(second)).resolves.toMatchObject({
      body: { accessToken: 'access-token' },
    });
  });
});

describe('razorpay signature verification', () => {
  it('accepts valid HMAC and rejects tampered', () => {
    const sig = createHmac('sha256', 'secret').update('order_1|pay_1').digest('hex');
    expect(verifyRazorpaySignature('order_1', 'pay_1', sig, 'secret')).toBe(true);
    expect(verifyRazorpaySignature('order_1', 'pay_2', sig, 'secret')).toBe(false);
  });
});

describe('no mock payments (PLAN-09/FEE-06): unconfigured Razorpay = 503', () => {
  it('billing verify and fee verify refuse instead of activating/marking paid', async () => {
    delete process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_KEY_SECRET;
    const fees = new FeesService({} as any, realtime, audit, notifications, mail);
    const billing = new BillingService({} as any, realtime, audit, fees);
    await expect(billing.verify(tenant(Role.OWNER), user, {} as any)).rejects.toMatchObject({ status: 503 });
    await expect(fees.verifyFeePayment(tenant(Role.STUDENT), user, {} as any)).rejects.toMatchObject({ status: 503 });
    // Billing is owner-only even before the payment check (PLAN-16).
    await expect(billing.verify(tenant(Role.ADMIN), user, {} as any)).rejects.toMatchObject({ status: 403 });
  });
});

describe('upload content sniffing (UPL-03/UPL-11)', () => {
  it('rejects HTML disguised as PDF and plain zip; accepts real PDF/PNG', () => {
    expect(sniffUpload(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(sniffUpload(Buffer.from('PK\x03\x04plain-zip-content'))).toBeNull();
    expect(sniffUpload(Buffer.from('%PDF-1.7 fake'))?.ext).toBe('pdf');
    expect(sniffUpload(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.ext).toBe('png');
  });
});

describe('JWT secret policy (AUTH-20)', () => {
  it('missing/short/placeholder secrets are problems; strong ones pass', () => {
    expect(secretProblem('JWT_ACCESS_SECRET', undefined)).toMatch(/missing/);
    expect(secretProblem('JWT_ACCESS_SECRET', 'short')).toMatch(/too weak/);
    expect(secretProblem('JWT_ACCESS_SECRET', 'dev-access-secret-change-me-0123456789')).toMatch(/too weak/);
    expect(secretProblem('JWT_ACCESS_SECRET', 'a'.repeat(40))).toBeNull();
  });
});


describe('members Owner/Admin protection (PR1)', () => {
  const adminActor: any = { id: 'admin1', email: 'a@test.dev', name: 'Admin', isSuperAdmin: false };
  const ownerActor: any = { id: 'owner1', email: 'o@test.dev', name: 'Owner', isSuperAdmin: false };
  function membersSvc(targetRole: string) {
    const target = {
      id: 'm-target', userId: 'target1', instituteId: 'inst1', role: targetRole, status: 'ACTIVE',
      createdAt: new Date(), user: { id: 'target1', name: 'Target', email: 't@test.dev', phone: null, avatarUrl: null },
    };
    const prisma: any = {
      membership: {
        findFirst: vi.fn().mockResolvedValue(target),
        findUnique: vi.fn().mockResolvedValue(null),
        count: vi.fn().mockResolvedValue(2),
        update: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ ...target, ...data })),
        create: vi.fn().mockResolvedValue(target),
      },
      user: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
      institute: { findUnique: vi.fn().mockResolvedValue({ id: 'inst1', name: 'Inst' }) },
    };
    return new MembersService(prisma, mail as any, realtime as any, audit as any, notifications as any);
  }

  it('Admin cannot demote, deactivate or remove an Owner', async () => {
    const svc = membersSvc('OWNER');
    await expect(svc.update(tenant(Role.ADMIN), adminActor, 'm-target', { role: Role.ADMIN }))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.update(tenant(Role.ADMIN), adminActor, 'm-target', { status: 'INACTIVE' as any }))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.remove(tenant(Role.ADMIN), adminActor, 'm-target'))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('Admin cannot manage a peer Admin or invite/promote Admin, Owner or Super Admin', async () => {
    const svc = membersSvc('ADMIN');
    await expect(svc.update(tenant(Role.ADMIN), adminActor, 'm-target', { role: Role.TEACHER }))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.invite(tenant(Role.ADMIN), adminActor,
      { name: 'New Admin', email: 'na@test.dev', role: Role.ADMIN } as any))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.invite(tenant(Role.ADMIN), adminActor,
      { name: 'New Owner', email: 'no@test.dev', role: Role.OWNER } as any))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.invite(tenant(Role.OWNER), ownerActor,
      { name: 'New Super', email: 'ns@test.dev', role: Role.SUPER_ADMIN } as any))
      .rejects.toThrow(/Invalid role/);
  });

  it('Owner can demote an Admin (but last Owner stays protected)', async () => {
    const svc = membersSvc('ADMIN');
    await expect(svc.update(tenant(Role.OWNER), ownerActor, 'm-target', { role: Role.TEACHER }))
      .resolves.toMatchObject({ role: 'TEACHER' });
  });
});

describe('one free institute per owner (PLAN-07)', () => {
  const dto: any = { name: 'New Institute', city: 'Pune', phone: '9876543210', email: 'hi@new.dev' };
  function institutesSvc(freeOwned: number) {
    const tx: any = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      institute: {
        count: vi.fn().mockResolvedValue(freeOwned),
        create: vi.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({ id: 'inst-new', plan: 'FREE', status: 'ACTIVE', ...data })),
      },
      membership: {
        create: vi.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({ id: 'm-new', status: 'ACTIVE', ...data })),
      },
    };
    const prisma: any = { $transaction: vi.fn(async (fn: any) => fn(tx)) };
    const svc = new InstitutesService(prisma, notifications as any, realtime as any, audit as any);
    return { svc, tx };
  }

  it('second FREE create by the same owner is rejected with 402', async () => {
    const { svc, tx } = institutesSvc(1);
    await expect(svc.create(user, dto)).rejects.toMatchObject({ status: 402 });
    expect(tx.institute.count).toHaveBeenCalledWith({ where: { ownerId: user.id, plan: 'FREE' } });
    expect(tx.institute.create).not.toHaveBeenCalled();
    expect(tx.membership.create).not.toHaveBeenCalled();
  });

  it('owner whose institute is PRO (no FREE owned) can create another', async () => {
    // The count only matches plan=FREE, so a PRO owner's count is 0.
    const { svc, tx } = institutesSvc(0);
    await expect(svc.create(user, dto)).resolves.toMatchObject({ id: 'inst-new', ownerId: user.id });
    expect(tx.membership.create).toHaveBeenCalledWith({
      data: { userId: user.id, instituteId: 'inst-new', role: 'OWNER' },
    });
  });

  it('SuperAdmin is exempt from the free limit', async () => {
    const { svc, tx } = institutesSvc(3);
    const superAdmin: any = { ...user, id: 'super1', isSuperAdmin: true };
    await expect(svc.create(superAdmin, dto)).resolves.toMatchObject({ id: 'inst-new' });
    expect(tx.institute.create).toHaveBeenCalled();
  });
});

describe('Super Admin institute context (PR5 item 1)', () => {
  const superAdmin: any = { id: 'sa1', email: 'sa@test.dev', name: 'Super', isSuperAdmin: true };
  function guardWith(institute: any) {
    const membershipFind = vi.fn().mockResolvedValue(null);
    const prisma: any = {
      institute: { findUnique: vi.fn().mockResolvedValue(institute) },
      membership: { findUnique: membershipFind },
    };
    return { guard: new TenantGuard({ getAllAndOverride: () => false } as any, prisma), membershipFind };
  }

  it('Super Admin enters any institute with the header — no membership lookup, role SUPER_ADMIN', async () => {
    const { guard, membershipFind } = guardWith({ id: 'inst1', plan: 'FREE', status: 'ACTIVE' });
    const req: any = { headers: { 'x-institute-id': 'inst1' }, user: superAdmin };
    await expect(guard.canActivate(ctxWith(req))).resolves.toBe(true);
    expect(membershipFind).not.toHaveBeenCalled();
    expect(req.tenant).toMatchObject({ instituteId: 'inst1', role: Role.SUPER_ADMIN });
  });

  it('Super Admin without the header still gets a clear 403 (context is required, not assumed)', async () => {
    const { guard } = guardWith({ id: 'inst1', plan: 'FREE', status: 'ACTIVE' });
    const req: any = { headers: {}, user: superAdmin };
    await expect(guard.canActivate(ctxWith(req))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('Super Admin can enter even a suspended institute (platform oversight)', async () => {
    const { guard } = guardWith({ id: 'inst1', plan: 'PRO', status: 'SUSPENDED' });
    const req: any = { headers: { 'x-institute-id': 'inst1' }, user: superAdmin };
    await expect(guard.canActivate(ctxWith(req))).resolves.toBe(true);
    expect(req.tenant.instituteId).toBe('inst1');
  });
});

describe('enquiry delete endpoint (PR5 item 2)', () => {
  function enqSvc(existing: any) {
    const prisma: any = {
      enquiry: {
        findFirst: vi.fn().mockResolvedValue(existing),
        delete: vi.fn().mockResolvedValue(existing),
      },
    };
    const svc = new EnquiriesService(prisma, mail as any, realtime as any, audit as any, notifications as any);
    return { svc, prisma };
  }
  const t = tenant(Role.RECEPTIONIST);

  it('deletes a tenant-scoped enquiry, emits realtime + audit', async () => {
    const { svc, prisma } = enqSvc({ id: 'e1', instituteId: 'inst1', status: 'NEW' });
    await expect(svc.remove(t, user, 'e1')).resolves.toMatchObject({ message: 'Enquiry deleted' });
    expect(prisma.enquiry.delete).toHaveBeenCalledWith({ where: { id: 'e1' } });
    expect(realtime.changed).toHaveBeenCalledWith('inst1', 'enquiries', 'deleted', 'e1');
    expect(audit.log).toHaveBeenCalledWith('inst1', user.id, 'DELETE', 'enquiry', 'e1');
  });

  it('404s for an enquiry outside the tenant (no leak, no delete)', async () => {
    const { svc, prisma } = enqSvc(null);
    await expect(svc.remove(t, user, 'e1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.enquiry.delete).not.toHaveBeenCalled();
  });

  it('refuses to delete a converted enquiry (it has an admission behind it)', async () => {
    const { svc, prisma } = enqSvc({ id: 'e1', instituteId: 'inst1', status: 'CONVERTED' });
    await expect(svc.remove(t, user, 'e1')).rejects.toThrow(/converted enquiry cannot be deleted/);
    expect(prisma.enquiry.delete).not.toHaveBeenCalled();
  });
});

describe('OTP mail honesty (PR5 item 3)', () => {
  function otpSvc(delivered: boolean) {
    const store: any = { user: null, otp: null };
    const prisma: any = {
      user: {
        findUnique: vi.fn().mockImplementation(() => Promise.resolve(store.user)),
        create: vi.fn().mockImplementation(({ data }: any) => { store.user = { id: 'u1', isSuperAdmin: false, ...data }; return Promise.resolve(store.user); }),
        update: vi.fn().mockImplementation(({ data }: any) => { Object.assign(store.user, data); return Promise.resolve(store.user); }),
      },
      otpCode: {
        create: vi.fn().mockImplementation(({ data }: any) => { store.otp = { id: 'o1', attempts: 0, usedAt: null, ...data }; return Promise.resolve(store.otp); }),
        findFirst: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        update: vi.fn().mockResolvedValue({}),
      },
      membership: { findMany: vi.fn().mockResolvedValue([]) },
      refreshToken: { create: vi.fn().mockResolvedValue({}) },
    };
    const jwt: any = { signAsync: vi.fn().mockResolvedValue('access-token') };
    const mailSvc: any = { sendOtp: vi.fn().mockResolvedValue({ delivered, fallback: !delivered }), sendGeneric: vi.fn() };
    return { svc: new AuthService(prisma, jwt, mailSvc, push, realtime), store, mailSvc };
  }

  it('register succeeds only when the mail provider accepts the OTP', async () => {
    const { svc } = otpSvc(true);
    await expect(svc.register({ name: 'Test', email: 't@test.dev', password: 'Password@1' }))
      .resolves.toEqual({ message: 'OTP sent to your email', email: 't@test.dev' });
  });

  it('register fails with 502 (account created, OTP stored) when the email does not go', async () => {
    const { svc, store } = otpSvc(false);
    await expect(svc.register({ name: 'Test', email: 't@test.dev', password: 'Password@1' }))
      .rejects.toMatchObject({ status: 502 });
    expect(store.user).toBeTruthy();
    expect(store.otp).toBeTruthy();
  });

  it('resend fails with 502 when the email does not go, succeeds when it does', async () => {
    const failing = otpSvc(false);
    await failing.svc.register({ name: 'Test', email: 't@test.dev', password: 'Password@1' }).catch(() => undefined);
    await expect(failing.svc.resendOtp('t@test.dev')).rejects.toMatchObject({ status: 502 });
    const ok = otpSvc(true);
    await ok.svc.register({ name: 'Test', email: 't@test.dev', password: 'Password@1' });
    await expect(ok.svc.resendOtp('t@test.dev')).resolves.toMatchObject({ message: expect.stringContaining('sent') });
  });
});

describe('realtime socket guard (PR5 item 4)', () => {
  function gateway(verify: any) {
    const jwt: any = { verifyAsync: verify };
    const prisma: any = {
      user: { findUnique: vi.fn().mockResolvedValue({ id: 'u1', tokenVersion: 0, mustChangePassword: false }) },
    };
    const rt: any = { syncSocketRooms: vi.fn().mockResolvedValue(undefined) };
    return { gw: new RealtimeGateway(jwt, prisma, rt), prisma, rt };
  }
  const client = (token?: string) => ({
    handshake: { auth: { token }, headers: {} },
    disconnect: vi.fn(),
    data: {},
  }) as any;

  it('unauthenticated connect (no token) disconnects silently, never throws', async () => {
    const { gw } = gateway(vi.fn());
    const c = client(undefined);
    await expect(gw.handleConnection(c)).resolves.toBeUndefined();
    expect(c.disconnect).toHaveBeenCalledWith(true);
  });

  it('invalid/expired token disconnects silently — verifyAsync throw must not escape to the log', async () => {
    const { gw } = gateway(vi.fn().mockRejectedValue(new Error('jwt expired')));
    const c = client('stale-token');
    await expect(gw.handleConnection(c)).resolves.toBeUndefined();
    expect(c.disconnect).toHaveBeenCalledWith(true);
  });

  it('valid token connects and joins rooms; disconnect clears the revalidate timer', async () => {
    const { gw, rt } = gateway(vi.fn().mockResolvedValue({ sub: 'u1', tv: 0 }));
    const c = client('good-token');
    await gw.handleConnection(c);
    expect(c.disconnect).not.toHaveBeenCalled();
    expect(rt.syncSocketRooms).toHaveBeenCalledWith(c, 'u1');
    expect(c.data.userId).toBe('u1');
    gw.handleDisconnect(c);
  });
});

describe('students course/parent display (PR6 item 1)', () => {
  it('resolves course via batch enrolment and parent via link (no more "—")', async () => {
    const prisma: any = {
      membership: { findMany: vi.fn().mockResolvedValue([{
        id: 'm-s1', userId: 's1', role: 'STUDENT', status: 'ACTIVE', createdAt: new Date('2026-12-01'),
        user: { id: 's1', name: 'Aarav', email: 'a@test.dev', phone: '9000000001', avatarUrl: null },
      }]) },
      enrollment: { findMany: vi.fn().mockResolvedValue([{
        studentId: 's1',
        batch: { id: 'b1', name: 'JEE Achievers A', courseId: 'c1', course: { id: 'c1', name: 'JEE Advanced' } },
      }]) },
      feeInstallment: { findMany: vi.fn().mockResolvedValue([]) },
      parentChild: { findMany: vi.fn().mockResolvedValue([{ parentId: 'p1', childId: 's1', status: 'ACTIVE' }]) },
      user: { findMany: vi.fn().mockResolvedValue([{ id: 'p1', name: 'Parent One', email: 'p@test.dev', phone: '9000000002' }]) },
    };
    const svc = new EnquiriesService(prisma, mail, realtime, audit, notifications);
    const rows = await svc.students(tenant(Role.ADMIN), user);
    expect(rows[0].course).toEqual({ id: 'c1', name: 'JEE Advanced' });
    expect(rows[0].parentName).toBe('Parent One');
    expect(rows[0].parentPhone).toBe('9000000002');
    expect(rows[0].admittedAt).toEqual(new Date('2026-12-01'));
  });
});

describe('admission batch + parent account (PR6 item 2)', () => {
  function admissionSvc(existingParent: any = null) {
    const created: any = { users: [], memberships: [], enrollments: [], links: [] };
    const tx: any = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(1),
      institute: { findUnique: vi.fn().mockResolvedValue({ id: 'inst1', name: 'Inst', plan: 'PRO', planExpiresAt: null }) },
      course: { findFirst: vi.fn().mockResolvedValue({ id: 'c1' }) },
      batch: { findFirst: vi.fn().mockResolvedValue({ id: 'b1', courseId: 'c1', capacity: 60 }) },
      user: {
        findUnique: vi.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(existingParent && where.email === existingParent.email ? existingParent : null)),
        create: vi.fn().mockImplementation(({ data }: any) => {
          const u = { id: `u${created.users.length + 1}`, ...data };
          created.users.push(u);
          return Promise.resolve(u);
        }),
      },
      membership: {
        findUnique: vi.fn().mockResolvedValue(null),
        count: vi.fn().mockResolvedValue(0),
        create: vi.fn().mockImplementation(({ data }: any) => {
          created.memberships.push(data);
          return Promise.resolve({ id: `m${created.memberships.length}`, ...data });
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      enrollment: {
        findUnique: vi.fn().mockResolvedValue(null),
        count: vi.fn().mockResolvedValue(0),
        create: vi.fn().mockImplementation(({ data }: any) => {
          created.enrollments.push(data);
          return Promise.resolve({ id: 'e1', ...data });
        }),
      },
      feeInstallment: { create: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'f1', ...data })) },
      parentChild: {
        upsert: vi.fn().mockImplementation(({ create }: any) => {
          created.links.push(create);
          return Promise.resolve({ id: 'l1', ...create });
        }),
      },
    };
    const prisma: any = {
      $transaction: (fn: any) => fn(tx),
      user: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    return { svc: new EnquiriesService(prisma, mail, realtime, audit, notifications), created, tx };
  }
  const baseDto: any = {
    name: 'New Student', email: 'new@test.dev', courseId: 'c1', batchId: 'b1',
    feeTotal: 10000, installments: [{ amount: 10000, dueDate: '2027-01-01' }],
  };

  it('rejects admission without a batch (no unassigned students)', async () => {
    const { svc } = admissionSvc();
    await expect(svc.admit(tenant(Role.ADMIN), user, { ...baseDto, batchId: undefined }))
      .rejects.toThrow(/Select a batch/);
  });

  it('parent name without email creates a parent login (generated) + PENDING link, credentials shown once', async () => {
    const { svc, created } = admissionSvc();
    const out: any = await svc.admit(tenant(Role.ADMIN), user, {
      ...baseDto, parentName: 'Parent One', parentPhone: '9000000002',
    });
    expect(created.enrollments).toEqual([{ instituteId: 'inst1', batchId: 'b1', studentId: 'u1' }]);
    expect(created.users).toHaveLength(2);
    expect(created.users[1]).toMatchObject({ name: 'Parent One', phone: '9000000002', mustChangePassword: true });
    expect(created.users[1].email).toMatch(/^parent\..+\.local$/);
    expect(created.memberships).toContainEqual({ userId: 'u2', instituteId: 'inst1', role: 'PARENT' });
    expect(created.links[0]).toMatchObject({ parentId: 'u2', childId: 'u1', status: 'PENDING' });
    expect(out.parentCredentials.generatedLogin).toBe(true);
    expect(out.parentCredentials.loginEmail).toBe(created.users[1].email);
    expect(out.credentials.loginEmail).toBe('new@test.dev');
  });

  it('existing parent email links the existing account instead of duplicating, no new credentials', async () => {
    const existing = { id: 'p-existing', name: 'Parent One', email: 'parent@test.dev' };
    const { svc, created } = admissionSvc(existing);
    const out: any = await svc.admit(tenant(Role.ADMIN), user, {
      ...baseDto, parentName: 'Parent One', parentEmail: 'parent@test.dev',
    });
    expect(created.users).toHaveLength(1); // only the student
    expect(created.links[0]).toMatchObject({ parentId: 'p-existing', childId: 'u1', status: 'PENDING' });
    expect(out.parentCredentials).toBeNull();
    expect(out.parent).toEqual({ id: 'p-existing', email: 'parent@test.dev' });
  });

  it('parent email/phone without a parent name is rejected, not silently dropped', async () => {
    const { svc } = admissionSvc();
    await expect(svc.admit(tenant(Role.ADMIN), user, { ...baseDto, parentPhone: '9000000002' }))
      .rejects.toThrow(/Parent name is required/);
  });
});

describe('certificate course/name resolution (PR6 item 3)', () => {
  function certSvc() {
    const prisma: any = {
      membership: { findFirst: vi.fn().mockResolvedValue({ id: 'm1' }) },
      enrollment: { findMany: vi.fn().mockResolvedValue([{
        batch: { courseId: 'jee', course: { id: 'jee', name: 'JEE Advanced' } },
      }]) },
      course: { findFirst: vi.fn().mockImplementation(({ where }: any) =>
        Promise.resolve({ id: where.id, name: where.id === 'jee' ? 'JEE Advanced' : 'Foundation (8-10)' })) },
      certificate: {
        create: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'cert1', ...data })),
        findMany: vi.fn().mockResolvedValue([]),
      },
    };
    return { svc: new LearningService(prisma, realtime, audit, notifications), prisma };
  }

  it('rejects a course the student is not enrolled in (JEE student, Foundation certificate)', async () => {
    const { svc } = certSvc();
    await expect(svc.createCertificate(tenant(Role.ADMIN), user, { studentId: 's1', courseId: 'foundation' }))
      .rejects.toThrow(/not enrolled in Foundation/);
  });

  it('derives the enrolled course when none is selected', async () => {
    const { svc, prisma } = certSvc();
    const cert: any = await svc.createCertificate(tenant(Role.ADMIN), user, { studentId: 's1' });
    expect(cert.courseId).toBe('jee');
    expect(prisma.certificate.create).toHaveBeenCalled();
  });

  it('myCertificates includes the student (name was literally "Student")', async () => {
    const { svc, prisma } = certSvc();
    await svc.myCertificates(tenant(Role.STUDENT), { ...user, id: 's1' });
    const arg = prisma.certificate.findMany.mock.calls[0][0];
    expect(arg.include.student).toEqual({ select: { id: true, name: true } });
  });
});

describe('homework due date + submitter name (PR6 item 4)', () => {
  function hwSvc() {
    const prisma: any = {
      batch: {
        findFirst: vi.fn().mockResolvedValue({ id: 'b1' }),
        // PR7 teacher scoping: b1 is the teacher's own batch.
        findMany: vi.fn().mockResolvedValue([{ id: 'b1' }]),
      },
      timetableEntry: { findMany: vi.fn().mockResolvedValue([]) },
      homework: {
        create: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'h1', ...data })),
        findMany: vi.fn().mockResolvedValue([{
          id: 'h1', title: 'HW', batch: { id: 'b1', name: 'Batch' },
          submissions: [{ id: 'sub1', studentId: 's1', marks: 8, student: { id: 's1', name: 'Aarav' } }],
        }]),
      },
      enrollment: { findMany: vi.fn().mockResolvedValue([]) },
    };
    return { svc: new LearningService(prisma, realtime, audit, notifications), prisma };
  }

  it('due date is required', async () => {
    const { svc } = hwSvc();
    await expect(svc.createHomework(tenant(Role.TEACHER), user, { title: 'HW', batchId: 'b1' }))
      .rejects.toThrow(/due date.*required/);
  });

  it('past due date is rejected; a future calendar date is stored as that date', async () => {
    const { svc } = hwSvc();
    await expect(svc.createHomework(tenant(Role.TEACHER), user, { title: 'HW', batchId: 'b1', dueAt: '2020-01-01' }))
      .rejects.toThrow(/cannot be in the past/);
    const future = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
    const hw: any = await svc.createHomework(tenant(Role.TEACHER), user, { title: 'HW', batchId: 'b1', dueAt: future });
    expect(hw.dueAt.toISOString().slice(0, 10)).toBe(future);
  });

  it('submissions carry the real submitter name', async () => {
    const { svc } = hwSvc();
    const rows: any = await svc.homework(tenant(Role.TEACHER), user);
    expect(rows[0].submissions[0].studentName).toBe('Aarav');
    expect(rows[0].submissions[0].student.name).toBe('Aarav');
  });
});

describe('attendance percentage + per-child summary (PR6 item 5)', () => {
  it('empty attendance is null (no data), never 100%', () => {
    expect(attendancePercentage(0, 0)).toBeNull();
    expect(attendancePercentage(4, 3)).toBe(75);
  });

  it('staff summary: batch with no records reports null percentage', async () => {
    const prisma: any = {
      batch: { findMany: vi.fn().mockResolvedValue([{ id: 'b-empty', name: 'Empty Batch' }]) },
      $queryRaw: vi.fn().mockResolvedValue([]),
      attendanceRecord: { groupBy: vi.fn().mockResolvedValue([]) },
    };
    const svc = new AttendanceService(prisma, realtime, audit, notifications);
    const out: any = await svc.summary(tenant(Role.ADMIN), user);
    expect(out.overallPercentage).toBeNull();
    expect(out.batches[0]).toMatchObject({ batchId: 'b-empty', total: 0, percentage: null });
  });

  it('parent summary splits both children with per-child percentages and dated records', async () => {
    const prisma: any = {
      parentChild: { findMany: vi.fn().mockResolvedValue([{ childId: 'c1' }, { childId: 'c2' }]) },
      attendanceRecord: {
        groupBy: vi.fn().mockResolvedValue([
          { studentId: 'c1', status: 'PRESENT', _count: 3 },
          { studentId: 'c1', status: 'ABSENT', _count: 1 },
          { studentId: 'c2', status: 'PRESENT', _count: 2 },
        ]),
        findMany: vi.fn().mockResolvedValue([{
          id: 'r1', studentId: 'c1', status: 'PRESENT',
          session: { date: new Date('2026-12-16T00:00:00Z'), batch: { id: 'b1', name: 'JEE A' } },
        }]),
      },
      user: { findMany: vi.fn().mockResolvedValue([{ id: 'c1', name: 'Child One' }, { id: 'c2', name: 'Child Two' }]) },
    };
    const svc = new AttendanceService(prisma, realtime, audit, notifications);
    const out: any = await svc.summary(tenant(Role.PARENT), { ...user, id: 'p1' });
    expect(out.children).toEqual([
      { studentId: 'c1', name: 'Child One', total: 4, present: 3, absent: 1, percentage: 75 },
      { studentId: 'c2', name: 'Child Two', total: 2, present: 2, absent: 0, percentage: 100 },
    ]);
    expect(out.records[0]).toMatchObject({ name: 'Child One', status: 'PRESENT' });
    expect(out.records[0].date).toEqual(new Date('2026-12-16T00:00:00Z'));
  });

  it('future-date marking is rejected in institute time', async () => {
    const prisma: any = {
      batch: { findFirst: vi.fn().mockResolvedValue({ id: 'b1', name: 'Batch', teacherId: 't1' }) },
    };
    const svc = new AttendanceService(prisma, realtime, audit, notifications);
    const tomorrow = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
    await expect(svc.mark(tenant(Role.ADMIN), user, {
      batchId: 'b1', date: tomorrow, records: [{ studentId: 's1', status: 'PRESENT' as any }],
    })).rejects.toThrow(/future date/);
  });
});

describe('batch days generate timetable slots (PR6 item 6)', () => {
  it('creating a Tue/Thu/Sat batch creates all three slots with teacher/room', async () => {
    const createdSlots: any[] = [];
    const tx: any = {
      batch: { create: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'b-new', ...data })) },
      timetableEntry: {
        findMany: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockImplementation(({ data }: any) => {
          createdSlots.push(data);
          return Promise.resolve({ id: `slot${createdSlots.length}`, ...data });
        }),
      },
    };
    const prisma: any = {
      course: { findFirst: vi.fn().mockResolvedValue({ id: 'c1' }) },
      membership: { findFirst: vi.fn().mockResolvedValue({ id: 'm-t1' }) },
      $transaction: (fn: any) => fn(tx),
    };
    const svc = new AcademicsService(prisma, realtime, audit);
    const out: any = await svc.createBatch(tenant(Role.ADMIN), user, {
      name: 'NEET Rankers B', courseId: 'c1', teacherId: 't1', room: 'Room 102',
      days: [2, 4, 6], startTime: '08:00', endTime: '10:00',
    });
    expect(createdSlots.map((s) => s.dayOfWeek)).toEqual([2, 4, 6]);
    expect(createdSlots[2]).toMatchObject({ batchId: 'b-new', teacherId: 't1', room: 'Room 102', startTime: '08:00' });
    expect(out.timetableWarnings).toEqual([]);
  });
});

describe("today's classes: institute timezone + role scoping (PR6 item 7)", () => {
  it('day derivation uses Asia/Kolkata, not server UTC', () => {
    // 2026-12-16 is a Wednesday. 20:00 UTC that day is already Thursday
    // 01:30 in India; 20:00 UTC on Dec 15 is Wednesday in India.
    expect(instituteCalendarDate(new Date('2026-12-16T20:00:00Z'))).toBe('2026-12-17');
    expect(instituteDayOfWeek(new Date('2026-12-16T20:00:00Z'))).toBe(4);
    expect(instituteDayOfWeek(new Date('2026-12-15T20:00:00Z'))).toBe(3);
    expect(instituteDayOfWeek(new Date('2026-12-16T10:00:00Z'))).toBe(3);
  });

  function todaySvc() {
    const prisma: any = {
      timetableEntry: { findMany: vi.fn().mockResolvedValue([]) },
      user: { findMany: vi.fn().mockResolvedValue([]) },
      parentChild: { findMany: vi.fn().mockResolvedValue([{ childId: 'c1' }]) },
      enrollment: { findMany: vi.fn().mockResolvedValue([{ batchId: 'b-mine' }]) },
    };
    return { svc: new TimetableService(prisma, realtime, audit), prisma };
  }
  const wednesdayIndia = new Date('2026-12-15T20:00:00Z'); // Wed 01:30 IST Dec 16

  it('teacher sees only own classes on the institute day', async () => {
    const { svc, prisma } = todaySvc();
    await svc.today(tenant(Role.TEACHER), { ...user, id: 't1' }, wednesdayIndia);
    const where = prisma.timetableEntry.findMany.mock.calls[0][0].where;
    expect(where.dayOfWeek).toBe(3);
    expect(where.OR).toEqual([{ teacherId: 't1' }, { batch: { teacherId: 't1' } }]);
  });

  it('student sees only enrolled-batch classes; admin sees the whole institute', async () => {
    const { svc, prisma } = todaySvc();
    await svc.today(tenant(Role.STUDENT), { ...user, id: 's1' }, wednesdayIndia);
    let where = prisma.timetableEntry.findMany.mock.calls[0][0].where;
    expect(where.dayOfWeek).toBe(3);
    expect(where.batchId).toEqual({ in: ['b-mine'] });

    await svc.today(tenant(Role.ADMIN), user, wednesdayIndia);
    where = prisma.timetableEntry.findMany.mock.calls[1][0].where;
    expect(where.dayOfWeek).toBe(3);
    expect(where.OR).toBeUndefined();
    expect(where.batchId).toBeUndefined();
  });
});

describe('role scoping + wording (PR7)', () => {
  const teacherPrisma = (): any => ({
    batch: { findMany: vi.fn().mockResolvedValue([{ id: 'b-own' }]) },
    timetableEntry: { findMany: vi.fn().mockResolvedValue([{ batchId: 'b-slot' }]) },
    enrollment: {
      findMany: vi.fn().mockImplementation(({ where }: any) =>
        Promise.resolve(
          where.batchId?.in
            ? [{ studentId: 's-own' }, { studentId: 's-slot' }]
            : [{ batchId: 'b-own' }],
        ),
      ),
    },
    parentChild: { findMany: vi.fn().mockResolvedValue([{ childId: 'c1' }, { childId: 'c2' }]) },
  });

  it('receptionist cannot list tests or read a test result (item 1)', async () => {
    const prisma: any = {
      test: { findMany: vi.fn().mockResolvedValue([]) },
      testAttempt: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'a1', studentId: 's1', submittedAt: new Date(), test: { status: 'CLOSED' }, answers: [],
        }),
      },
    };
    const svc = new TestsService(prisma, realtime, audit, notifications);
    await expect(svc.list(tenant(Role.RECEPTIONIST), user)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.test.findMany).not.toHaveBeenCalled();
    await expect(svc.result(tenant(Role.RECEPTIONIST), user, 'a1')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('teacher scope = assigned batches (class + timetable) and their students (item 4)', async () => {
    const prisma = teacherPrisma();
    const t = tenant(Role.TEACHER);
    const teacher = { ...user, id: 't1' };
    expect(await scopedBatchIds(prisma, teacher, t)).toEqual(['b-own', 'b-slot']);
    expect(await visibleStudentIds(prisma, teacher, t)).toEqual(['s-own', 's-slot']);
    // Owner/Admin/Receptionist stay unrestricted.
    expect(await scopedBatchIds(prisma, user, tenant(Role.ADMIN))).toBeNull();
    expect(await visibleStudentIds(prisma, user, tenant(Role.RECEPTIONIST))).toBeNull();
  });

  it('teacher test list is scoped to own batches + own tests; student list to enrolled batches (items 4/7)', async () => {
    const prisma: any = {
      ...teacherPrisma(),
      test: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const svc = new TestsService(prisma, realtime, audit, notifications);
    await svc.list(tenant(Role.TEACHER), { ...user, id: 't1' });
    let where = prisma.test.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([{ batchId: { in: ['b-own', 'b-slot'] } }, { createdById: 't1' }]);

    await svc.list(tenant(Role.STUDENT), { ...user, id: 's1' });
    where = prisma.test.findMany.mock.calls[1][0].where;
    expect(where.status).toBe('PUBLISHED');
    expect(where.OR).toEqual([{ batchId: null }, { batchId: { in: ['b-own'] } }]);

    // Parent: both children's batches.
    prisma.enrollment.findMany.mockResolvedValue([{ batchId: 'b-c1' }, { batchId: 'b-c2' }]);
    await svc.list(tenant(Role.PARENT), { ...user, id: 'p1' });
    where = prisma.test.findMany.mock.calls[2][0].where;
    expect(where.OR).toEqual([{ batchId: null }, { batchId: { in: ['b-c1', 'b-c2'] } }]);
  });

  it('announcement audience matrix per role (item 6)', async () => {
    const prisma: any = {
      ...teacherPrisma(),
      announcement: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const svc = new LearningService(prisma, realtime, audit, notifications);
    const audiencesOf = async (role: Role, id = 'u1') => {
      prisma.announcement.findMany.mockClear();
      await svc.announcements(tenant(role), { ...user, id });
      return prisma.announcement.findMany.mock.calls[0][0].where.AND[0];
    };
    expect(await audiencesOf(Role.RECEPTIONIST)).toEqual({ audience: 'ALL' });
    expect(await audiencesOf(Role.STUDENT, 's1')).toEqual({
      OR: [{ audience: 'ALL' }, { audience: 'STUDENTS' }, { audience: 'BATCH', batchId: { in: ['b-own'] } }],
    });
    prisma.enrollment.findMany.mockResolvedValue([{ batchId: 'b-c1' }, { batchId: 'b-c2' }]);
    expect(await audiencesOf(Role.PARENT, 'p1')).toEqual({
      OR: [{ audience: 'ALL' }, { audience: 'PARENTS' }, { audience: 'BATCH', batchId: { in: ['b-c1', 'b-c2'] } }],
    });
    expect(await audiencesOf(Role.TEACHER, 't1')).toEqual({
      OR: [
        { audience: 'ALL' }, { audience: 'TEACHERS' },
        { audience: 'BATCH', batchId: { in: ['b-own', 'b-slot'] } }, { createdById: 't1' },
      ],
    });
    expect(await audiencesOf(Role.ADMIN)).toEqual({});
    expect(await audiencesOf(Role.OWNER)).toEqual({});
  });

  it('homework + batch announcement notify parents as well as students (item 5)', async () => {
    const notify = vi.fn().mockResolvedValue([]);
    const parentsOf = vi.fn().mockImplementation((_inst: string, child: string) =>
      Promise.resolve([`parent-of-${child}`]));
    const prisma: any = {
      batch: { findFirst: vi.fn().mockResolvedValue({ id: 'b1' }) },
      homework: { create: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'h1', ...data })) },
      announcement: { create: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'a1', ...data })) },
      enrollment: { findMany: vi.fn().mockResolvedValue([{ studentId: 's1' }, { studentId: 's2' }]) },
    };
    const svc = new LearningService(prisma, realtime, audit, { notify, parentsOf, notifyRoles: vi.fn() } as any);
    const dueAt = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
    await svc.createHomework(tenant(Role.ADMIN), user, { title: 'DPP-1', batchId: 'b1', dueAt } as any);
    expect(notify.mock.calls[0][0]).toEqual(expect.arrayContaining(['s1', 's2', 'parent-of-s1', 'parent-of-s2']));

    notify.mockClear();
    await svc.createAnnouncement(tenant(Role.ADMIN), user,
      { title: 'Notice', body: 'Batch notice', audience: 'BATCH', batchId: 'b1' } as any);
    expect(notify.mock.calls[0][0]).toEqual(expect.arrayContaining(['s1', 's2', 'parent-of-s1', 'parent-of-s2']));
  });

  it('published test notifies parents; teacher cannot create a test for another batch (items 4/5)', async () => {
    const notify = vi.fn().mockResolvedValue([]);
    const parentsOf = vi.fn().mockResolvedValue(['p1']);
    const prisma: any = {
      ...teacherPrisma(),
      course: { findFirst: vi.fn().mockResolvedValue({ id: 'c1' }) },
      test: {
        create: vi.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({ id: 'test1', status: 'PUBLISHED', ...data })),
        findFirst: vi.fn().mockResolvedValue({
          id: 'test1', title: 'Mock', batchId: 'b-own', status: 'PUBLISHED',
          questions: [], _count: { attempts: 0 }, batch: { id: 'b-own', name: 'Batch' },
        }),
      },
      enrollment: { findMany: vi.fn().mockResolvedValue([{ studentId: 's1' }]) },
    };
    prisma.batch.findFirst = vi.fn().mockResolvedValue({ id: 'b-own', courseId: 'c1' });
    const svc = new TestsService(prisma, realtime, audit, { notify, parentsOf, notifyRoles: vi.fn() } as any);
    await svc.create(tenant(Role.TEACHER), { ...user, id: 't1' },
      { title: 'Mock', batchId: 'b-own', status: 'PUBLISHED' } as any);
    expect(notify.mock.calls[0][0]).toEqual(expect.arrayContaining(['s1', 'p1']));

    await expect(
      svc.create(tenant(Role.TEACHER), { ...user, id: 't1' }, { title: 'Mock 2', batchId: 'b-other' } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('parent can ask a doubt for a named child, not for someone else\'s (item 3)', async () => {
    const prisma: any = {
      parentChild: { findMany: vi.fn().mockResolvedValue([{ childId: 'c1' }, { childId: 'c2' }]) },
      doubt: { create: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'd1', ...data })) },
      batch: { findMany: vi.fn().mockResolvedValue([{ teacherId: 't1' }]) },
      timetableEntry: { findMany: vi.fn().mockResolvedValue([]) },
      membership: { findMany: vi.fn().mockResolvedValue([{ userId: 'admin1' }]) },
      enrollment: { findMany: vi.fn().mockResolvedValue([{ batchId: 'b-c2' }]) },
    };
    const notify = vi.fn().mockResolvedValue([]);
    const svc = new LearningService(prisma, realtime, audit, { notify, parentsOf: vi.fn(), notifyRoles: vi.fn() } as any);
    const d = await svc.createDoubt(tenant(Role.PARENT), { ...user, id: 'p1' },
      { title: 'Torque doubt', body: 'Why zero?', studentId: 'c2' } as any);
    expect(d.studentId).toBe('c2');
    expect(notify.mock.calls[0][0]).toEqual(expect.arrayContaining(['t1', 'admin1']));
    await expect(
      svc.createDoubt(tenant(Role.PARENT), { ...user, id: 'p1' },
        { title: 'Torque doubt', body: 'Why zero?', studentId: 'someone-else' } as any),
    ).rejects.toThrow('Select which child');
  });
});

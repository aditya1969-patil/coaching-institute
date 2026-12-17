/**
 * Unit tests with mocked Prisma — run anywhere, no real Postgres needed.
 * Covers: tenant isolation, receptionist RBAC, FREE plan cap, timetable clash,
 * negative-marking grading + rank/percentile, fee partial collect + receipt, OTP flow.
 */
import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { attendancePercentage, computeLateFee, computePayslip, deriveInstallmentStatus, installmentBalance, summarizeAttendance, feeDayStart, instituteCalendarDate, instituteDayOfWeek, instituteMonth, instituteMonthRange, Role, summarizeInstallments } from '@coaching/shared';
import { TenantGuard, RolesGuard } from '../src/common/guards';
import { assertPlanCap, scopedBatchIds, visibleStudentIds } from '../src/common/scope';
import { TimetableService } from '../src/timetable/timetable';
import { decorateTest, gradeAnswers, rankAndPercentile, testWindow, TestsService } from '../src/tests/tests';
import { BillingService, FeesService, verifyRazorpaySignature } from '../src/fees/fees';
import { OperationsService, sniffUpload } from '../src/operations/operations';
import { secretProblem } from '../src/common/env';
import { AuthService } from '../src/auth/auth.service';
import { EnquiriesService } from '../src/enquiries/enquiries';
import { LearningService } from '../src/learning/learning';
import { AttendanceService } from '../src/attendance/attendance';
import { AcademicsService } from '../src/academics/academics';
import { RealtimeGateway } from '../src/core/realtime.gateway';
import { MembersService } from '../src/members/members';
import { StaffService } from '../src/staff/staff';
import { JobsService } from '../src/core/jobs.service';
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
    return { svc: new AuthService(prisma, jwt, mailSvc, push, realtime, audit), store, mailSvc };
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
    return { svc: new AuthService(prisma, jwt, mail, push, realtime, audit), store };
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
    expect(audit.log).toHaveBeenCalledWith('inst1', user.id, 'DELETE', 'enquiry', 'e1',
      expect.objectContaining({ status: 'NEW' }));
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
    return { svc: new AuthService(prisma, jwt, mailSvc, push, realtime, audit), store, mailSvc };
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
      enrollment: { findMany: vi.fn().mockResolvedValue([{ studentId: 'c1', batchId: 'b1' }, { studentId: 'c2', batchId: 'b1' }]) },
      attendanceHoliday: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const svc = new AttendanceService(prisma, realtime, audit, notifications);
    const out: any = await svc.summary(tenant(Role.PARENT), { ...user, id: 'p1' });
    expect(out.children).toEqual([
      { studentId: 'c1', name: 'Child One', total: 4, present: 3, absent: 1, leave: 0, holiday: 0, percentage: 75 },
      { studentId: 'c2', name: 'Child Two', total: 2, present: 2, absent: 0, leave: 0, holiday: 0, percentage: 100 },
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
    expect(where.AND).toContainEqual({ OR: [{ batchId: { in: ['b-own', 'b-slot'] } }, { createdById: 't1' }] });

    await svc.list(tenant(Role.STUDENT), { ...user, id: 's1' });
    where = prisma.test.findMany.mock.calls[1][0].where;
    // Chunk 3: upcoming/live published + closed (result review), own batch
    // or institute-wide only; drafts never included.
    expect(where.AND).toContainEqual({ status: { in: ['PUBLISHED', 'CLOSED'] } });
    expect(where.AND).toContainEqual({ OR: [{ batchId: null }, { batchId: { in: ['b-own'] } }] });

    // Parent: both children's batches.
    prisma.enrollment.findMany.mockResolvedValue([{ batchId: 'b-c1' }, { batchId: 'b-c2' }]);
    await svc.list(tenant(Role.PARENT), { ...user, id: 'p1' });
    where = prisma.test.findMany.mock.calls[2][0].where;
    expect(where.AND).toContainEqual({ OR: [{ batchId: null }, { batchId: { in: ['b-c1', 'b-c2'] } }] });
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

describe('PR7 features chunk 1: edit/delete CRUD permissions', () => {
  const learning = (prisma: any, notify = vi.fn()) =>
    new LearningService(prisma, realtime, audit, { notify, notifyRoles: vi.fn(), parentsOf: vi.fn().mockResolvedValue([]) } as any);

  it('announcement edit/delete: author or admin only, edit does not re-notify', async () => {
    const notify = vi.fn();
    const prisma: any = {
      announcement: {
        findFirst: vi.fn().mockResolvedValue({ id: 'a1', createdById: 't1', audience: 'ALL', batchId: null }),
        update: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'a1', ...data })),
        delete: vi.fn().mockResolvedValue({}),
      },
    };
    const svc = learning(prisma, notify);
    await expect(svc.updateAnnouncement(tenant(Role.TEACHER), { ...user, id: 't2' }, 'a1', { title: 'X' } as any))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.deleteAnnouncement(tenant(Role.TEACHER), { ...user, id: 't2' }, 'a1'))
      .rejects.toBeInstanceOf(ForbiddenException);
    const out = await svc.updateAnnouncement(tenant(Role.TEACHER), { ...user, id: 't1' }, 'a1', { title: 'Fixed typo' } as any);
    expect(out.title).toBe('Fixed typo');
    expect(notify).not.toHaveBeenCalled();
    await svc.deleteAnnouncement(tenant(Role.ADMIN), user, 'a1');
    expect(prisma.announcement.delete).toHaveBeenCalledWith({ where: { id: 'a1' } });
  });

  it('homework delete is soft (deletedAt) and creator/admin only; list hides deleted', async () => {
    const prisma: any = {
      homework: {
        findFirst: vi.fn().mockResolvedValue({ id: 'h1', createdById: 't1', batchId: 'b1' }),
        update: vi.fn().mockResolvedValue({ id: 'h1' }),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      batch: { findMany: vi.fn().mockResolvedValue([]) },
      timetableEntry: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const svc = learning(prisma);
    await expect(svc.deleteHomework(tenant(Role.TEACHER), { ...user, id: 't2' }, 'h1'))
      .rejects.toBeInstanceOf(ForbiddenException);
    await svc.deleteHomework(tenant(Role.TEACHER), { ...user, id: 't1' }, 'h1');
    const updateArg = prisma.homework.update.mock.calls[0][0];
    expect(updateArg.where).toEqual({ id: 'h1' });
    expect(updateArg.data.deletedAt).toBeInstanceOf(Date);
    // ownHomework lookup itself excludes soft-deleted rows.
    expect(prisma.homework.findFirst.mock.calls[0][0].where.deletedAt).toBeNull();
    await svc.homework(tenant(Role.ADMIN), user, undefined, undefined, { page: '1', pageSize: '10' });
    expect(prisma.homework.findMany.mock.calls[0][0].where.deletedAt).toBeNull();
  });

  it('material edit: uploader or admin only', async () => {
    const prisma: any = {
      material: {
        findFirst: vi.fn().mockResolvedValue({ id: 'm1', uploadedById: 't1' }),
        update: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'm1', ...data })),
      },
    };
    const svc = learning(prisma);
    await expect(svc.updateMaterial(tenant(Role.TEACHER), { ...user, id: 't2' }, 'm1', { title: 'New' } as any))
      .rejects.toBeInstanceOf(ForbiddenException);
    const out = await svc.updateMaterial(tenant(Role.ADMIN), user, 'm1', { title: 'New' } as any);
    expect(out.title).toBe('New');
  });

  it('doubt delete: student own / parent child / admin; teacher forbidden; other student 404', async () => {
    const prisma: any = {
      doubt: {
        findFirst: vi.fn().mockResolvedValue({ id: 'd1', studentId: 's1' }),
        delete: vi.fn().mockResolvedValue({}),
      },
      parentChild: { findMany: vi.fn().mockResolvedValue([{ childId: 's1' }]) },
      batch: { findMany: vi.fn().mockResolvedValue([{ id: 'b1' }]) },
      timetableEntry: { findMany: vi.fn().mockResolvedValue([]) },
      enrollment: { findMany: vi.fn().mockResolvedValue([{ studentId: 's1' }]) },
    };
    const svc = learning(prisma);
    await expect(svc.deleteDoubt(tenant(Role.STUDENT), { ...user, id: 's2' }, 'd1'))
      .rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.deleteDoubt(tenant(Role.TEACHER), { ...user, id: 't1' }, 'd1'))
      .rejects.toBeInstanceOf(ForbiddenException);
    await svc.deleteDoubt(tenant(Role.PARENT), { ...user, id: 'p1' }, 'd1');
    await svc.deleteDoubt(tenant(Role.STUDENT), { ...user, id: 's1' }, 'd1');
    expect(prisma.doubt.delete).toHaveBeenCalledTimes(2);
  });

  it('certificate revoke: once only, audit REVOKE, public verify reports revoked not genuine', async () => {
    const cert: any = { id: 'c1', revokedAt: null, revokeReason: null };
    const prisma: any = {
      certificate: {
        findFirst: vi.fn().mockImplementation(() => Promise.resolve(cert)),
        update: vi.fn().mockImplementation(({ data }: any) => { Object.assign(cert, data); return Promise.resolve(cert); }),
      },
    };
    const svc = learning(prisma);
    const out = await svc.revokeCertificate(tenant(Role.ADMIN), user, 'c1', { reason: 'Issued in error' } as any);
    expect(out.revokedAt).toBeInstanceOf(Date);
    expect(audit.log).toHaveBeenCalledWith('inst1', 'u1', 'REVOKE', 'certificate', 'c1', { reason: 'Issued in error' });
    await expect(svc.revokeCertificate(tenant(Role.ADMIN), user, 'c1', {} as any))
      .rejects.toBeInstanceOf(BadRequestException);
    const verified = await svc.getCertificate('c1');
    expect(verified.revoked).toBe(true);
    expect(verified.genuine).toBe(false);
  });

  it('fee adjust: below-paid blocked, reopening paid needs reason, waived blocked, success audited', async () => {
    const inst: any = {
      id: 'i1', studentId: 's1', amount: 10000, paidAmount: 4000, status: 'PARTIALLY_PAID',
      dueDate: new Date(), version: 1,
    };
    const prisma: any = {
      feeInstallment: {
        findFirst: vi.fn().mockImplementation(() => Promise.resolve(inst)),
        update: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ ...inst, ...data, version: 2 })),
      },
      user: { findMany: vi.fn().mockResolvedValue([{ id: 's1', name: 'Student', email: 's@test.dev', phone: null }]) },
    };
    const svc = new FeesService(prisma, realtime, audit, notifications, mail);
    await expect(svc.adjustInstallment(tenant(Role.ADMIN), user, 'i1', { amount: 3000 } as any))
      .rejects.toThrow('already paid');
    inst.paidAmount = 10000; inst.status = 'PAID';
    await expect(svc.adjustInstallment(tenant(Role.ADMIN), user, 'i1', { amount: 12000 } as any))
      .rejects.toThrow('reason');
    const reopened = await svc.adjustInstallment(tenant(Role.ADMIN), user, 'i1',
      { amount: 12000, reason: 'Course upgraded' } as any);
    expect(reopened.amount).toBe(12000);
    expect(reopened.balance).toBe(2000);
    expect(audit.log).toHaveBeenCalledWith('inst1', 'u1', 'ADJUST', 'feeInstallment', 'i1',
      expect.objectContaining({ reason: 'Course upgraded' }));
    inst.status = 'WAIVED';
    await expect(svc.adjustInstallment(tenant(Role.ADMIN), user, 'i1', { amount: 5000 } as any))
      .rejects.toThrow('waived');
  });

  it('student transfer: inactive/full batch blocked; deactivate flips membership + evicts', async () => {
    const member: any = { id: 'mem1', userId: 's1', role: 'STUDENT', status: 'ACTIVE' };
    const tx = {
      enrollment: { deleteMany: vi.fn().mockResolvedValue({}), upsert: vi.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      membership: {
        findFirst: vi.fn().mockResolvedValue(member),
        update: vi.fn().mockImplementation(({ data }: any) => { Object.assign(member, data); return Promise.resolve(member); }),
      },
      batch: { findFirst: vi.fn() },
      enrollment: { count: vi.fn(), findFirst: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn().mockImplementation((cb: any) => cb(tx)),
      user: { update: vi.fn().mockResolvedValue({ id: 's1', name: 'Student', email: 's@test.dev', phone: null, avatarUrl: null }) },
    };
    const svc = new EnquiriesService(prisma, mail, realtime, audit, notifications);
    prisma.batch.findFirst.mockResolvedValue({ id: 'b2', name: 'Batch B', isActive: false, capacity: 30 });
    await expect(svc.updateStudent(tenant(Role.ADMIN), user, 's1', { toBatchId: 'b2' } as any))
      .rejects.toThrow('inactive batch');
    prisma.batch.findFirst.mockResolvedValue({ id: 'b2', name: 'Batch B', isActive: true, capacity: 2 });
    prisma.enrollment.count.mockResolvedValue(2);
    await expect(svc.updateStudent(tenant(Role.ADMIN), user, 's1', { toBatchId: 'b2' } as any))
      .rejects.toThrow('full');
    prisma.enrollment.count.mockResolvedValue(1);
    await svc.updateStudent(tenant(Role.ADMIN), user, 's1', { fromBatchId: 'b1', toBatchId: 'b2' } as any);
    expect(tx.enrollment.deleteMany).toHaveBeenCalledWith(
      { where: { instituteId: 'inst1', studentId: 's1', batchId: 'b1' } });
    expect(tx.enrollment.upsert).toHaveBeenCalled();
    const out = await svc.updateStudent(tenant(Role.ADMIN), user, 's1', { status: 'INACTIVE' } as any);
    expect(out.status).toBe('INACTIVE');
    expect(realtime.evictFromInstitute).toHaveBeenCalledWith('s1', 'inst1');
  });
});

describe('PR7 features chunk 1: server search/filter/sort/pagination', () => {
  it('enquiries: paged total + search where + sort whitelist 400', async () => {
    const prisma: any = {
      enquiry: {
        findMany: vi.fn().mockResolvedValue([{ id: 'e1' }]),
        count: vi.fn().mockResolvedValue(37),
      },
    };
    const svc = new EnquiriesService(prisma, mail, realtime, audit, notifications);
    const out: any = await svc.list(tenant(Role.ADMIN), undefined,
      { search: 'rahul', page: '2', pageSize: '10', sort: 'name:asc' });
    expect(out).toEqual({ data: [{ id: 'e1', assignedToName: null }], total: 37, page: 2, pageSize: 10 });
    const arg = prisma.enquiry.findMany.mock.calls[0][0];
    expect(arg.skip).toBe(10);
    expect(arg.orderBy).toEqual({ name: 'asc' });
    expect(arg.where.OR).toEqual(expect.arrayContaining([
      { name: { contains: 'rahul', mode: 'insensitive' } },
    ]));
    await expect(svc.list(tenant(Role.ADMIN), undefined, { sort: 'passwordHash:asc' }))
      .rejects.toBeInstanceOf(BadRequestException);
    // Without page, legacy plain-array shape is preserved.
    const legacy: any = await svc.list(tenant(Role.ADMIN), undefined, {});
    expect(Array.isArray(legacy)).toBe(true);
  });

  it('students + members + audit: paged shape with exact total', async () => {
    const memberRow = {
      id: 'mem1', userId: 's1', instituteId: 'inst1', role: 'STUDENT', status: 'ACTIVE',
      createdAt: new Date(), user: { id: 's1', name: 'Student', email: 's@test.dev', phone: null, avatarUrl: null },
    };
    const prisma: any = {
      membership: {
        findMany: vi.fn().mockResolvedValue([memberRow]),
        count: vi.fn().mockResolvedValue(55),
      },
      enrollment: { findMany: vi.fn().mockResolvedValue([]) },
      feeInstallment: { findMany: vi.fn().mockResolvedValue([]) },
      parentChild: { findMany: vi.fn().mockResolvedValue([]) },
      auditLog: {
        findMany: vi.fn().mockResolvedValue([{ id: 'log1' }]),
        count: vi.fn().mockResolvedValue(123),
      },
    };
    const enq = new EnquiriesService(prisma, mail, realtime, audit, notifications);
    const students: any = await enq.students(tenant(Role.ADMIN), user, undefined, undefined, undefined, undefined,
      { page: '1', pageSize: '20', status: 'INACTIVE' });
    expect(students.total).toBe(55);
    expect(students.data).toHaveLength(1);
    expect(prisma.membership.findMany.mock.calls[0][0].where.status).toBe('INACTIVE');

    const members = new MembersService(prisma, mail, realtime, audit, notifications);
    const memberList: any = await members.list(tenant(Role.ADMIN), user, 'STUDENT',
      { page: '3', pageSize: '20', search: 'stu' });
    expect(memberList).toMatchObject({ total: 55, page: 3, pageSize: 20 });
    expect(prisma.membership.findMany.mock.calls[1][0].skip).toBe(40);

    const ops = new OperationsService(prisma, realtime, audit);
    const auditList: any = await ops.auditList(tenant(Role.ADMIN), undefined, undefined,
      { page: '1', pageSize: '20', action: 'DELETE', search: 'fee' });
    expect(auditList.total).toBe(123);
    const auditWhere = prisma.auditLog.findMany.mock.calls[0][0].where;
    expect(auditWhere.action).toBe('DELETE');
    expect(auditWhere.OR).toEqual(expect.arrayContaining([
      { actor: { name: { contains: 'fee', mode: 'insensitive' } } },
    ]));
  });

  it('fees installments: status filter derives status then pages with exact total', async () => {
    const past = new Date(Date.now() - 7 * 864e5);
    const rows = [
      { id: 'i1', studentId: 's1', amount: 10000, paidAmount: 0, status: 'PENDING', dueDate: past },
      { id: 'i2', studentId: 's1', amount: 10000, paidAmount: 10000, status: 'PENDING', dueDate: past },
    ];
    const prisma: any = {
      feeInstallment: { findMany: vi.fn().mockResolvedValue(rows), count: vi.fn().mockResolvedValue(2) },
      user: { findMany: vi.fn().mockResolvedValue([{ id: 's1', name: 'Student', email: 's@test.dev', phone: null }]) },
    };
    const svc = new FeesService(prisma, realtime, audit, notifications, mail);
    const out: any = await svc.installments(tenant(Role.ADMIN), user, 'OVERDUE', undefined, undefined, undefined,
      { page: '1', pageSize: '20' });
    // i2 is fully paid (derived PAID) so only i1 is overdue.
    expect(out.total).toBe(1);
    expect(out.data[0].id).toBe('i1');
    expect(out.data[0].status).toBe('OVERDUE');
  });
});

describe('PR7 features chunk 1: CSV export scoping', () => {
  it('teacher cannot export fees or enquiries; teacher student export is own-batch scoped', async () => {
    const prisma: any = {
      batch: { findMany: vi.fn().mockResolvedValue([{ id: 'b-own' }]) },
      timetableEntry: { findMany: vi.fn().mockResolvedValue([]) },
      enrollment: {
        findMany: vi.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(where.batchId?.in ? [{ studentId: 's-own' }] : [])),
      },
      membership: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const ops = new OperationsService(prisma, realtime, audit);
    await expect(ops.exportCsv(tenant(Role.TEACHER), { ...user, id: 't1' }, 'fees'))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(ops.exportCsv(tenant(Role.TEACHER), { ...user, id: 't1' }, 'dues'))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(ops.exportCsv(tenant(Role.TEACHER), { ...user, id: 't1' }, 'enquiries'))
      .rejects.toBeInstanceOf(ForbiddenException);
    const csv = await ops.exportCsv(tenant(Role.TEACHER), { ...user, id: 't1' }, 'students');
    const memberWhere = prisma.membership.findMany.mock.calls[0][0].where;
    expect(memberWhere.userId).toEqual({ in: ['s-own'] });
    // UTF-8 BOM + header row even when the export is empty (Excel-friendly).
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('name,email,phone,status,course,batch,joinedAt');
  });

  it('export escapes spreadsheet formula injection in names', async () => {
    const prisma: any = {
      membership: {
        findMany: vi.fn().mockResolvedValue([{
          userId: 's1', status: 'ACTIVE', createdAt: new Date(),
          user: { id: 's1', name: '=cmd|calc', email: 's@test.dev', phone: null },
        }]),
      },
      enrollment: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const ops = new OperationsService(prisma, realtime, audit);
    const csv = await ops.exportCsv(tenant(Role.ADMIN), user, 'students');
    expect(csv).toContain("'=cmd|calc");
    expect(csv).not.toContain('\n=cmd');
  });
});

describe('PR7 features chunk 2: reports aggregation + role scoping', () => {
  const now = new Date();
  const dayStart = feeDayStart(now);
  const daysFromToday = (n: number) => new Date(dayStart.getTime() + n * 864e5);
  function fixture() {
    const prisma: any = {
      course: { findMany: vi.fn().mockResolvedValue([{ id: 'c1', name: 'JEE' }, { id: 'c2', name: 'NEET' }]) },
      batch: {
        findMany: vi.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(where?.teacherId
            ? [{ id: 'b1' }]
            : [
                { id: 'b1', name: 'JEE Morning', courseId: 'c1', isActive: true },
                { id: 'b2', name: 'NEET Evening', courseId: 'c2', isActive: true },
              ].filter((b) => !where?.id?.in || where.id.in.includes(b.id)))),
      },
      timetableEntry: { findMany: vi.fn().mockResolvedValue([]) },
      enrollment: {
        findMany: vi.fn().mockResolvedValue([
          { studentId: 's1', batchId: 'b1', createdAt: now },
          { studentId: 's2', batchId: 'b1', createdAt: now },
          { studentId: 's3', batchId: 'b2', createdAt: now },
        ]),
      },
      membership: {
        findMany: vi.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(where?.createdAt
            ? [{ createdAt: now }, { createdAt: now }]
            : [{ userId: 's1' }, { userId: 's2' }, { userId: 's3' }, { userId: 's4' }])),
      },
      payment: {
        findMany: vi.fn().mockResolvedValue([
          { amount: 10000, method: 'UPI', createdAt: now, studentId: 's1', installment: { courseId: 'c1' } },
          { amount: 5000, method: 'CASH', createdAt: now, studentId: 's3', installment: { courseId: 'c2' } },
        ]),
      },
      feeInstallment: {
        findMany: vi.fn().mockResolvedValue([
          { amount: 10000, paidAmount: 4000, dueDate: daysFromToday(0), courseId: 'c1', studentId: 's1' },
          { amount: 8000, paidAmount: 0, dueDate: daysFromToday(-10), courseId: 'c1', studentId: 's2' },
          { amount: 7000, paidAmount: 1000, dueDate: daysFromToday(-100), courseId: 'c2', studentId: 's3' },
          { amount: 20000, paidAmount: 0, dueDate: daysFromToday(30), courseId: 'c1', studentId: 's1' },
          { amount: 9000, paidAmount: 9000, dueDate: daysFromToday(-5), courseId: 'c1', studentId: 's2' },
        ]),
      },
      enquiry: {
        findMany: vi.fn().mockResolvedValue([
          { status: 'CONVERTED', source: 'WALK_IN', courseId: 'c1', createdAt: now },
          { status: 'NEW', source: 'WALK_IN', courseId: 'c1', createdAt: now },
          { status: 'LOST', source: 'INSTAGRAM', courseId: 'c2', createdAt: now },
          { status: 'CONVERTED', source: null, courseId: null, createdAt: now },
        ]),
      },
      attendanceRecord: {
        findMany: vi.fn().mockResolvedValue([
          { studentId: 's1', status: 'PRESENT', session: { batchId: 'b1', date: dayStart } },
          { studentId: 's2', status: 'ABSENT', session: { batchId: 'b1', date: dayStart } },
          { studentId: 's1', status: 'LATE', session: { batchId: 'b1', date: dayStart } },
          { studentId: 's3', status: 'PRESENT', session: { batchId: 'b2', date: dayStart } },
        ]),
      },
      testAttempt: {
        findMany: vi.fn().mockResolvedValue([
          { studentId: 's1', score: 80, maxScore: 100, test: { id: 't1', title: 'Physics', batchId: 'b1' } },
          { studentId: 's2', score: 40, maxScore: 100, test: { id: 't1', title: 'Physics', batchId: 'b1' } },
          { studentId: 's3', score: null, maxScore: null, test: { id: 't2', title: 'Bio', batchId: 'b2' } },
        ]),
      },
      homework: { findMany: vi.fn().mockResolvedValue([{ id: 'h1', batchId: 'b1' }]) },
      homeworkSubmission: {
        findMany: vi.fn().mockResolvedValue([
          { homeworkId: 'h1', studentId: 's1', marks: 9 },
          { homeworkId: 'h1', studentId: 's2', marks: null },
        ]),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([
          { id: 's1', name: 'Aarav' }, { id: 's2', name: 'Meera' }, { id: 's3', name: 'Kabir' },
        ]),
      },
    };
    return prisma;
  }

  it('admin: fees reconcile (outstanding excludes future), aging, funnel, academics', async () => {
    const ops = new OperationsService(fixture(), realtime, audit);
    const r: any = await ops.reports(tenant(Role.ADMIN), user, {});
    expect(r.fees.collectedInRange).toBe(15000);
    // Due today 6000 + overdue 8000 + 6000 = 20000; future 20000 separate.
    expect(r.fees.outstanding).toBe(20000);
    expect(r.fees.totalRemaining).toBe(40000);
    const aging = Object.fromEntries(r.fees.duesAging.map((a: any) => [a.bucket, a.amount]));
    expect(aging['Due today']).toBe(6000);
    expect(aging['Overdue 1–30 days']).toBe(8000);
    expect(aging['Overdue 90+ days']).toBe(6000);
    expect(aging['Future installments']).toBe(20000);
    expect(r.fees.collectionsByCourse).toEqual([
      { course: 'JEE', amount: 10000 }, { course: 'NEET', amount: 5000 },
    ]);
    expect(r.enquiries.totalInRange).toBe(4);
    expect(r.enquiries.converted).toBe(2);
    expect(r.enquiries.conversionPercent).toBe(50);
    expect(r.enquiries.admissionsInRange).toBe(2);
    expect(r.strength.totalStudents).toBe(4);
    expect(r.strength.unassigned).toBe(1);
    // 3 present/late of 4 records.
    expect(r.academics.attendance.percent).toBe(75);
    expect(r.academics.tests.averagePercent).toBe(60);
    expect(r.academics.tests.topStudents[0]).toMatchObject({ student: 'Aarav', averagePercent: 80 });
    // b1 strength 2, both submitted.
    expect(r.academics.homework.completionPercent).toBe(100);
    expect(r.academics.homework.graded).toBe(1);
  });

  it('receptionist gets fees/enquiries/strength but no academics; teacher gets own-batch academics, no fees', async () => {
    const prismaR = fixture();
    const rec: any = await new OperationsService(prismaR, realtime, audit)
      .reports(tenant(Role.RECEPTIONIST), user, {});
    expect(rec.fees).toBeDefined();
    expect(rec.enquiries).toBeDefined();
    expect(rec.academics).toBeUndefined();
    expect(prismaR.attendanceRecord.findMany).not.toHaveBeenCalled();

    const prismaT = fixture();
    const tea: any = await new OperationsService(prismaT, realtime, audit)
      .reports(tenant(Role.TEACHER), { ...user, id: 't1' }, {});
    expect(tea.fees).toBeUndefined();
    expect(tea.enquiries).toBeUndefined();
    expect(tea.academics).toBeDefined();
    expect(prismaT.payment.findMany).not.toHaveBeenCalled();
    // Attendance query scoped to the teacher's batch only.
    const attWhere = prismaT.attendanceRecord.findMany.mock.calls[0][0].where;
    expect(attWhere.session.batchId).toEqual({ in: ['b1'] });
    expect(tea.strength.byBatch.map((b: any) => b.batch)).toEqual(['JEE Morning']);
  });

  it('student/parent are forbidden and bad ranges are rejected', async () => {
    const ops = new OperationsService(fixture(), realtime, audit);
    await expect(ops.reports(tenant(Role.STUDENT), user, {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(ops.reports(tenant(Role.PARENT), user, {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(ops.reports(tenant(Role.ADMIN), user, { from: '2026-02-01', to: '2026-01-01' }))
      .rejects.toBeInstanceOf(BadRequestException);
    await expect(ops.reports(tenant(Role.ADMIN), user, { from: 'not-a-date' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('empty institute: attendance/conversion are null, never fake zeros', async () => {
    const empty: any = {
      course: { findMany: vi.fn().mockResolvedValue([]) },
      batch: { findMany: vi.fn().mockResolvedValue([]) },
      enrollment: { findMany: vi.fn().mockResolvedValue([]) },
      membership: { findMany: vi.fn().mockResolvedValue([]) },
      payment: { findMany: vi.fn().mockResolvedValue([]) },
      feeInstallment: { findMany: vi.fn().mockResolvedValue([]) },
      enquiry: { findMany: vi.fn().mockResolvedValue([]) },
      attendanceRecord: { findMany: vi.fn().mockResolvedValue([]) },
      testAttempt: { findMany: vi.fn().mockResolvedValue([]) },
      homework: { findMany: vi.fn().mockResolvedValue([]) },
      homeworkSubmission: { findMany: vi.fn().mockResolvedValue([]) },
      user: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const r: any = await new OperationsService(empty, realtime, audit)
      .reports(tenant(Role.ADMIN), user, {});
    expect(r.academics.attendance.percent).toBeNull();
    expect(r.enquiries.conversionPercent).toBeNull();
    expect(r.academics.tests.averagePercent).toBeNull();
    expect(r.academics.homework.completionPercent).toBeNull();
    expect(r.fees.outstanding).toBe(0);
  });

  it('report CSV export respects section scoping', async () => {
    const ops = new OperationsService(fixture(), realtime, audit);
    const csv = await ops.exportCsv(tenant(Role.ADMIN), user, 'report-dues-aging');
    expect(csv).toContain('bucket,amount,count');
    expect(csv).toContain('Due today');
    await expect(ops.exportCsv(tenant(Role.TEACHER), { ...user, id: 't1' }, 'report-dues-aging'))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(ops.exportCsv(tenant(Role.RECEPTIONIST), user, 'report-attendance-batch'))
      .rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('PR7 features chunk 2: audit detail', () => {
  it('auditSummary derives readable detail from action + metadata', async () => {
    const { auditSummary, sanitizeAuditMetadata } = await import('../src/core/notifications.service');
    expect(auditSummary('COLLECT', 'feeInstallment', { amount: 5000, receiptNo: 'R-1', studentName: 'Aarav' }))
      .toContain('₹5,000');
    expect(auditSummary('COLLECT', 'feeInstallment', { amount: 5000, receiptNo: 'R-1', studentName: 'Aarav' }))
      .toContain('Aarav');
    expect(auditSummary('DELETE', 'enquiry', null)).toBe('Deleted');
    expect(auditSummary('UPDATE', 'member', {
      name: 'Meera', before: { role: 'TEACHER', status: 'ACTIVE' }, after: { role: 'ADMIN', status: 'ACTIVE' },
    })).toContain('role: TEACHER → ADMIN');
    expect(auditSummary('REVOKE', 'certificate', { reason: 'Wrong course' })).toContain('Wrong course');
    // Secrets never survive sanitizing, at any depth.
    const clean = sanitizeAuditMetadata({ name: 'X', password: 'p', nested: { token: 't', otp: '1', keep: 2 } });
    expect(clean).toEqual({ name: 'X', nested: { keep: 2 } });
  });

  it('AuditService stores summary + strips secrets; auditList derives detail for old rows', async () => {
    const { AuditService } = await import('../src/core/notifications.service');
    const create = vi.fn().mockResolvedValue({});
    const svc = new AuditService({ auditLog: { create } } as any);
    await svc.log('inst1', 'u1', 'INVITE', 'member', 'm1', { name: 'Meera', role: 'TEACHER', tempPassword: 'secret' });
    const data = create.mock.calls[0][0].data;
    expect(data.metadata.summary).toContain('Meera');
    expect(JSON.stringify(data.metadata)).not.toContain('secret');

    const prisma: any = {
      auditLog: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'a1', action: 'COLLECT', resource: 'feeInstallment', metadata: { amount: 5000, receiptNo: 'R-9' }, actor: { name: 'Admin' } },
          { id: 'a2', action: 'DELETE', resource: 'enquiry', metadata: null, actor: { name: 'Admin' } },
        ]),
        count: vi.fn().mockResolvedValue(2),
      },
    };
    const out: any = await new OperationsService(prisma, realtime, audit)
      .auditList(tenant(Role.ADMIN), undefined, undefined, { page: '1', pageSize: '20' });
    expect(out.data[0].details).toContain('₹5,000');
    expect(out.data[1].details).toBe('Deleted');
    expect(out.data.every((r: any) => r.details && r.details !== '—')).toBe(true);
  });
});

describe('PR7 features chunk 3: tests system (bank, schedule, negative, rank)', () => {
  const svc = (prisma: any) => new TestsService(prisma, realtime, audit, notifications);
  const teacherScopePrisma = (extra: any = {}): any => ({
    batch: {
      findMany: vi.fn()
        .mockResolvedValueOnce([{ id: 'b-own' }]) // teacherBatchIds: own batches
        .mockResolvedValue([{ courseId: 'course1' }]), // scoped batches -> courses
    },
    timetableEntry: { findMany: vi.fn().mockResolvedValue([{ batchId: 'b-own', subjectId: 'sub-phy' }]) },
    subject: {
      findMany: vi.fn().mockResolvedValue([{ id: 'sub-phy' }, { id: 'sub-chem' }]),
      findFirst: vi.fn().mockImplementation(({ where }: any) => Promise.resolve({ id: where.id })),
    },
    ...extra,
  });

  it('per-question bank marks + negative breakdown; negative defaults to 0', () => {
    const qs = [
      { id: 'q1', correctIndex: 0, marks: 2 }, { id: 'q2', correctIndex: 1, marks: 6 },
      { id: 'q3', correctIndex: 2 }, // legacy: test marksPerQuestion
    ];
    const g = gradeAnswers(qs, [
      { questionId: 'q1', selectedIndex: 0 },
      { questionId: 'q2', selectedIndex: 0 },
      { questionId: 'q3', selectedIndex: null },
    ], 4, 1);
    expect(g).toMatchObject({
      score: 1, maxScore: 12, correct: 1, wrong: 1, skipped: 1,
      earnedMarks: 2, negativeDeducted: 1,
    });
    const noNegative = gradeAnswers(qs, [{ questionId: 'q2', selectedIndex: 0 }], 4, 0);
    expect(noNegative).toMatchObject({ score: 0, negativeDeducted: 0 });
  });

  it('window states: upcoming / live / ended reads CLOSED with final rank', () => {
    const now = new Date('2026-12-20T10:00:00Z');
    const base = { status: 'PUBLISHED' };
    expect(testWindow({ ...base, scheduledAt: new Date('2026-12-20T12:00:00Z') }, now).windowState).toBe('UPCOMING');
    expect(testWindow({ ...base, scheduledAt: new Date('2026-12-20T09:00:00Z'), endsAt: new Date('2026-12-20T11:00:00Z') }, now))
      .toEqual({ status: 'PUBLISHED', windowState: 'LIVE' });
    const ended = decorateTest({ ...base, endsAt: new Date('2026-12-20T09:00:00Z') }, now);
    expect(ended).toMatchObject({ status: 'CLOSED', storedStatus: 'PUBLISHED', windowState: 'ENDED', rankFinal: true });
    expect(decorateTest({ ...base, endsAt: new Date('2026-12-20T11:00:00Z') }, now).rankFinal).toBe(false);
  });

  it('bank list is teacher-scoped (own subjects / own questions) with filters', async () => {
    const prisma = teacherScopePrisma({
      question: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) },
    });
    await svc(prisma).questions(tenant(Role.TEACHER), { ...user, id: 't1' },
      { difficulty: 'HARD', search: 'torque' });
    const where = prisma.question.findMany.mock.calls[0][0].where;
    expect(where.difficulty).toBe('HARD');
    expect(where.AND[0]).toEqual({
      OR: [{ subjectId: { in: ['sub-phy', 'sub-chem'] } }, { createdById: 't1' }],
    });
    await expect(svc(prisma).questions(tenant(Role.ADMIN), user, { difficulty: 'EXTREME' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('teacher cannot add bank questions for another subject', async () => {
    const prisma = teacherScopePrisma({ question: { create: vi.fn() } });
    await expect(svc(prisma).createQuestion(tenant(Role.TEACHER), { ...user, id: 't1' },
      { text: 'Bio?', options: ['a', 'b'], correctIndex: 0, subjectId: 'sub-bio' } as any))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.question.create).not.toHaveBeenCalled();
  });

  it('bank edit frozen once used in an attempted test; delete blocked while used', async () => {
    const prisma: any = {
      question: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'q1', createdById: 't1', text: 'Old', options: ['a', 'b'], correctIndex: 0,
          marks: 4, difficulty: 'MEDIUM', subjectId: 'sub-phy', chapterId: null,
        }),
        update: vi.fn(), delete: vi.fn(),
      },
      testAttempt: { count: vi.fn().mockResolvedValue(3) },
      testQuestion: { count: vi.fn().mockResolvedValue(2) },
    };
    const s = svc(prisma);
    await expect(s.updateQuestion(tenant(Role.TEACHER), { ...user, id: 't1' }, 'q1', { text: 'New' } as any))
      .rejects.toMatchObject({ status: 409 });
    await expect(s.deleteQuestion(tenant(Role.TEACHER), { ...user, id: 't1' }, 'q1'))
      .rejects.toMatchObject({ status: 409 });
    // Another teacher cannot manage someone else's bank question at all.
    await expect(s.deleteQuestion(tenant(Role.TEACHER), { ...user, id: 't2' }, 'q1'))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('importing an invisible bank question into a test 404s', async () => {
    const prisma: any = {
      ...teacherScopePrisma(),
      test: { findFirst: vi.fn().mockResolvedValue({ id: 'test1', batchId: 'b-own', createdById: 't1', status: 'DRAFT' }) },
      testAttempt: { count: vi.fn().mockResolvedValue(0) },
      question: { findMany: vi.fn().mockResolvedValue([]) }, // scope hid it
      testQuestion: { count: vi.fn(), upsert: vi.fn() },
    };
    await expect(svc(prisma).addQuestions(tenant(Role.TEACHER), { ...user, id: 't1' }, 'test1',
      { questionIds: ['q-other-subject'] } as any)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.testQuestion.upsert).not.toHaveBeenCalled();
  });

  it('schedule window: no early start, no start after end, late submit rejected', async () => {
    const mk = (test: any): any => ({
      test: { findFirst: vi.fn().mockResolvedValue(test) },
      enrollment: { findFirst: vi.fn().mockResolvedValue({ id: 'e1' }) },
      testAttempt: {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue({
          id: 'a1', studentId: 's1', submittedAt: null, isOffline: false,
          startedAt: new Date(Date.now() - 10 * 60_000), test,
        }),
      },
    });
    const upcoming = { id: 'test1', status: 'PUBLISHED', batchId: 'b1', durationMinutes: 60, scheduledAt: new Date(Date.now() + 3600_000), endsAt: null };
    await expect(svc(mk(upcoming)).start(tenant(Role.STUDENT), { ...user, id: 's1' }, 'test1'))
      .rejects.toBeInstanceOf(ForbiddenException);
    const ended = { ...upcoming, scheduledAt: new Date(Date.now() - 7200_000), endsAt: new Date(Date.now() - 3600_000) };
    await expect(svc(mk(ended)).start(tenant(Role.STUDENT), { ...user, id: 's1' }, 'test1'))
      .rejects.toBeInstanceOf(ForbiddenException);
    // Started in time but submits after endsAt + grace: rejected, not graded.
    await expect(svc(mk(ended)).submit(tenant(Role.STUDENT), { ...user, id: 's1' }, 'a1', { answers: [] } as any))
      .rejects.toBeInstanceOf(BadRequestException);
    // Invalid window on create.
    const prisma: any = { test: { create: vi.fn() } };
    await expect(svc(prisma).create(tenant(Role.ADMIN), user, {
      title: 'Bad window',
      scheduledAt: new Date(Date.now() + 7200_000).toISOString(),
      endsAt: new Date(Date.now() + 3600_000).toISOString(),
    } as any)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answer leak: student detail has no paper; start paper has no correctIndex', async () => {
    const paper = [{
      order: 0, marks: 2,
      question: { id: 'q1', text: 'Q?', options: ['a', 'b'], correctIndex: 1, explanation: 'because', marks: 2 },
    }];
    const prisma: any = {
      test: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'test1', title: 'Mock', status: 'PUBLISHED', batchId: 'b1',
          durationMinutes: 60, marksPerQuestion: 4, negativeMarksPerQuestion: 1,
          scheduledAt: null, endsAt: null, questions: paper, _count: { attempts: 0 },
          batch: { id: 'b1', name: 'Batch' },
        }),
      },
      enrollment: { findFirst: vi.fn().mockResolvedValue({ id: 'e1' }) },
      testAttempt: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: 'a1', startedAt: new Date() }),
      },
      testQuestion: { findMany: vi.fn().mockResolvedValue(paper) },
    };
    const s = svc(prisma);
    const detail: any = await s.get(tenant(Role.STUDENT), 'test1', false, { ...user, id: 's1' });
    expect(detail.questions).toEqual([]);
    expect(detail.questionCount).toBe(1);
    expect(JSON.stringify(detail)).not.toContain('correctIndex');
    const started: any = await s.start(tenant(Role.STUDENT), { ...user, id: 's1' }, 'test1');
    expect(started.questions).toEqual([{ id: 'q1', text: 'Q?', options: ['a', 'b'], order: 0, marks: 2 }]);
    expect(JSON.stringify(started)).not.toContain('correctIndex');
    expect(started.totalMarks).toBe(2);
  });

  it('rank provisional while window open, final after close; parent sees child rank', async () => {
    const attempts = [
      { id: 'a1', studentId: 'c1', student: { id: 'c1', name: 'Child One' }, score: 12, maxScore: 16, submittedAt: new Date(), isOffline: false, correctCount: 3, wrongCount: 0, skippedCount: 1 },
      { id: 'a2', studentId: 's2', student: { id: 's2', name: 'Other' }, score: 12, maxScore: 16, submittedAt: new Date(), isOffline: false, correctCount: 3, wrongCount: 0, skippedCount: 1 },
      { id: 'a3', studentId: 's3', student: { id: 's3', name: 'Third' }, score: 4, maxScore: 16, submittedAt: new Date(), isOffline: false, correctCount: 1, wrongCount: 0, skippedCount: 3 },
    ];
    const mk = (test: any): any => ({
      test: { findFirst: vi.fn().mockResolvedValue(test) },
      parentChild: { findMany: vi.fn().mockResolvedValue([{ childId: 'c1' }]) },
      testAttempt: {
        findMany: vi.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(where.studentId ? attempts.filter((a) => a.studentId === 'c1') : attempts)),
      },
    });
    const live = { id: 'test1', title: 'Mock', status: 'PUBLISHED', batchId: 'b1', negativeMarksPerQuestion: 1, scheduledAt: null, endsAt: new Date(Date.now() + 3600_000) };
    const mine: any = await svc(mk(live)).myResults(tenant(Role.PARENT), { ...user, id: 'p1' }, 'test1');
    // Tie at the top: both rank 1 (competition ranking), provisional.
    expect(mine.results).toHaveLength(1);
    expect(mine.results[0]).toMatchObject({ studentName: 'Child One', rank: 1, totalAttempts: 3, rankProvisional: true, rankFinal: false });

    const closed = { ...live, endsAt: new Date(Date.now() - 3600_000) };
    const staff: any = await svc(mk(closed)).results(tenant(Role.ADMIN), user, 'test1');
    expect(staff.rankFinal).toBe(true);
    expect(staff.results.map((r: any) => [r.studentName, r.rank, r.isTopper])).toEqual([
      ['Child One', 1, true], ['Other', 1, true], ['Third', 3, false],
    ]);
  });
});

describe('PR7 features chunk 4: homework subject/max-marks, reminders, leave/holiday', () => {
  it('grading is capped at maxMarks; subject must belong to the batch course', async () => {
    const prisma: any = {
      batch: { findFirst: vi.fn().mockResolvedValue({ id: 'b1', courseId: 'course1' }) },
      subject: { findFirst: vi.fn().mockResolvedValue({ id: 'sub1', courseId: 'other-course' }) },
      homeworkSubmission: {
        findFirst: vi.fn().mockResolvedValue({
          id: 's1', studentId: 'stu1',
          homework: { batchId: 'b1', createdById: 'u1', title: 'DPP', maxMarks: 20 },
        }),
        update: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 's1', ...data })),
      },
    };
    const svc = new LearningService(prisma, realtime, audit, notifications);
    await expect(svc.gradeSubmission(tenant(Role.ADMIN), user, 's1', { marks: 25 }))
      .rejects.toThrow(/cannot exceed max marks \(20\)/);
    const ok: any = await svc.gradeSubmission(tenant(Role.ADMIN), user, 's1', { marks: 20 });
    expect(ok.marks).toBe(20);
    const dueAt = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
    await expect(svc.createHomework(tenant(Role.ADMIN), user,
      { title: 'HW', batchId: 'b1', subjectId: 'sub1', dueAt } as any))
      .rejects.toThrow(/different course/);
  });

  it('reminders: only not-submitted students, deduped per kind, email retry without re-notify', async () => {
    const notify = vi.fn().mockResolvedValue([]);
    const parentsOf = vi.fn().mockResolvedValue(['p1']);
    const sendGeneric = vi.fn()
      .mockResolvedValueOnce({ delivered: false, fallback: true })
      .mockResolvedValue({ delivered: true, fallback: false });
    const logs: any[] = [];
    const today = instituteCalendarDate();
    const prisma: any = {
      homework: {
        findMany: vi.fn().mockResolvedValue([{
          id: 'h1', instituteId: 'inst1', title: 'DPP-4', batchId: 'b1',
          dueAt: new Date(`${today}T00:00:00.000Z`),
          institute: { id: 'inst1', name: 'Inst', homeworkRemindersEnabled: true },
          batch: { id: 'b1', name: 'JEE A' }, subject: { name: 'Physics' },
          submissions: [{ studentId: 'submitted1' }],
        }]),
      },
      enrollment: { findMany: vi.fn().mockResolvedValue([{ studentId: 's1' }, { studentId: 'submitted1' }]) },
      membership: { findMany: vi.fn().mockResolvedValue([{ userId: 's1' }, { userId: 'submitted1' }]) },
      homeworkReminderLog: {
        findUnique: vi.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(logs.find((l) =>
            l.homeworkId === where.homeworkId_studentId_kind.homeworkId
            && l.studentId === where.homeworkId_studentId_kind.studentId
            && l.kind === where.homeworkId_studentId_kind.kind) ?? null)),
        create: vi.fn().mockImplementation(({ data }: any) => {
          const row = { id: `log${logs.length + 1}`, ...data };
          logs.push(row);
          return Promise.resolve(row);
        }),
        update: vi.fn().mockImplementation(({ where, data }: any) => {
          const row = logs.find((l) => l.id === where.id);
          Object.assign(row, data);
          return Promise.resolve(row);
        }),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([
          { email: 'student@example.com' }, { email: 'parent@example.com' },
        ]),
      },
    };
    const jobs = new JobsService(prisma, { notify, parentsOf } as any, { sendGeneric } as any);
    const sent1 = await jobs.homeworkReminders();
    expect(sent1).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toEqual(['s1', 'p1']);
    expect(notify.mock.calls[0][2]).toBe('Homework due today');
    expect(logs[0]).toMatchObject({ studentId: 's1', kind: 'DUE_TODAY', emailDelivered: false });
    // Second hourly run: no duplicate in-app notification, email retried.
    const sent2 = await jobs.homeworkReminders();
    expect(sent2).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(logs[0].emailDelivered).toBe(true);
    // Third run: fully delivered, nothing more.
    await jobs.homeworkReminders();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(sendGeneric).toHaveBeenCalledTimes(4); // 2 recipients x 2 runs
  });

  it('reminders respect the institute on/off setting', async () => {
    const notify = vi.fn().mockResolvedValue([]);
    const prisma: any = {
      homework: {
        findMany: vi.fn().mockResolvedValue([{
          id: 'h1', instituteId: 'inst1', title: 'HW', batchId: 'b1',
          dueAt: new Date(`${instituteCalendarDate()}T00:00:00.000Z`),
          institute: { id: 'inst1', name: 'Inst', homeworkRemindersEnabled: false },
          batch: null, subject: null, submissions: [],
        }]),
      },
    };
    const jobs = new JobsService(prisma, { notify, parentsOf: vi.fn() } as any, { sendGeneric: vi.fn() } as any);
    expect(await jobs.homeworkReminders()).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it('leave/holiday never enter the percentage denominator', () => {
    const c = summarizeAttendance([
      { status: 'PRESENT', count: 3 }, { status: 'LATE', count: 1 },
      { status: 'ABSENT', count: 1 }, { status: 'LEAVE', count: 2 },
      { status: 'HOLIDAY', count: 1 },
    ]);
    expect(c).toEqual({ total: 5, present: 4, absent: 1, leave: 2, holiday: 1, percentage: 80 });
    expect(summarizeAttendance([{ status: 'LEAVE', count: 2 }]).percentage).toBeNull();
  });

  it('student summary merges holiday rows and excludes leave from percentage', async () => {
    const prisma: any = {
      parentChild: { findMany: vi.fn().mockResolvedValue([{ childId: 'c1' }]) },
      attendanceRecord: {
        groupBy: vi.fn().mockResolvedValue([
          { studentId: 'c1', status: 'PRESENT', _count: 3 },
          { studentId: 'c1', status: 'ABSENT', _count: 1 },
          { studentId: 'c1', status: 'LEAVE', _count: 2 },
        ]),
        findMany: vi.fn().mockResolvedValue([{
          id: 'r1', studentId: 'c1', status: 'LEAVE',
          session: { date: new Date('2026-12-15T00:00:00Z'), batch: { id: 'b1', name: 'JEE A' } },
        }]),
      },
      user: { findMany: vi.fn().mockResolvedValue([{ id: 'c1', name: 'Child One' }]) },
      enrollment: { findMany: vi.fn().mockResolvedValue([{ studentId: 'c1', batchId: 'b1' }]) },
      attendanceHoliday: {
        findMany: vi.fn().mockResolvedValue([{
          id: 'hol1', batchId: null, batch: null, reason: 'Diwali',
          date: new Date('2026-12-16T00:00:00Z'),
        }]),
      },
    };
    const svc = new AttendanceService(prisma, realtime, audit, notifications);
    const out: any = await svc.summary(tenant(Role.PARENT), { ...user, id: 'p1' });
    expect(out.children[0]).toMatchObject({ total: 4, present: 3, absent: 1, leave: 2, holiday: 1, percentage: 75 });
    expect(out.records.map((r: any) => r.status)).toEqual(['HOLIDAY', 'LEAVE']);
  });

  it('holiday blocks attendance marking; attendance blocks holiday marking', async () => {
    const today = instituteCalendarDate();
    const prisma: any = {
      batch: { findFirst: vi.fn().mockResolvedValue({ id: 'b1', name: 'Batch', teacherId: 't1' }) },
      attendanceHoliday: {
        findFirst: vi.fn().mockResolvedValue({ id: 'hol1', reason: 'Festival' }),
      },
    };
    const svc = new AttendanceService(prisma, realtime, audit, notifications);
    await expect(svc.mark(tenant(Role.ADMIN), user, {
      batchId: 'b1', date: today, records: [{ studentId: 's1', status: 'PRESENT' as any }],
    })).rejects.toThrow(/marked as a holiday/);

    const prisma2: any = {
      batch: { findFirst: vi.fn().mockResolvedValue({ id: 'b1', name: 'Batch', teacherId: 't1' }) },
      attendanceHoliday: { findFirst: vi.fn().mockResolvedValue(null) },
      attendanceSession: { findFirst: vi.fn().mockResolvedValue({ id: 'sess1' }) },
    };
    const svc2 = new AttendanceService(prisma2, realtime, audit, notifications);
    await expect(svc2.createHoliday(tenant(Role.ADMIN), user, { date: today, batchId: 'b1' }))
      .rejects.toThrow(/already marked/);
  });
});

describe('PR7 features chunk 5: late fee, discount approval, enquiry follow-up, fee plan', () => {
  const bal = installmentBalance;
  const day = (offset: number) => {
    const d = new Date(); d.setUTCHours(0, 0, 0, 0);
    return new Date(d.getTime() + offset * 864e5);
  };

  it('late fee: grace, flat once, percent per started month, cap, paid freeze', () => {
    const flat = { enabled: true, graceDays: 5, type: 'FLAT' as const, value: 200 };
    const inst = (dueOffset: number, extra: any = {}) => ({
      amount: 10000, paidAmount: 0, dueDate: day(dueOffset), status: 'PENDING', ...extra,
    });
    expect(computeLateFee(flat, inst(-5))).toBe(0); // grace not fully passed
    expect(computeLateFee(flat, inst(-6))).toBe(200);
    expect(computeLateFee(flat, inst(-90))).toBe(200); // flat charges once
    const pct = { enabled: true, graceDays: 0, type: 'PERCENT' as const, value: 2 };
    expect(computeLateFee(pct, inst(-1))).toBe(200); // 2% x 1 started month
    expect(computeLateFee(pct, inst(-31))).toBe(400); // second month started
    expect(computeLateFee({ ...pct, value: 60 }, inst(-90))).toBe(10000); // capped at principal
    expect(computeLateFee(flat, inst(-30, { paidAmount: 10000 }))).toBe(0); // paid: never retro-charged
    expect(computeLateFee(flat, inst(-30, { status: 'WAIVED' }))).toBe(0);
    expect(computeLateFee({ ...flat, enabled: false }, inst(-30))).toBe(0);
    // Balance includes net late fee; waiver reduces it, principal untouched.
    expect(bal({ amount: 10000, paidAmount: 4000, lateFeeAmount: 200, lateFeeWaived: 50 })).toBe(6150);
  });

  it('accrual is idempotent (no double charge) and skips paid instalments', async () => {
    const { accrueLateFees } = await import('../src/common/late-fee');
    const rows = [
      { id: 'i1', amount: 10000, paidAmount: 0, dueDate: day(-10), status: 'OVERDUE', lateFeeAmount: 0, lateFeeWaived: 0 },
      { id: 'i2', amount: 5000, paidAmount: 5000, dueDate: day(-10), status: 'PAID', lateFeeAmount: 0, lateFeeWaived: 0 },
    ];
    const prisma: any = {
      institute: { findMany: vi.fn().mockResolvedValue([{ id: 'inst1', lateFeeEnabled: true, lateFeeGraceDays: 3, lateFeeType: 'FLAT', lateFeeValue: 200 }]) },
      feeInstallment: {
        findMany: vi.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(rows.filter((r) => !where.status.notIn.includes(r.status)))),
        update: vi.fn().mockImplementation(({ where, data }: any) => {
          Object.assign(rows.find((r) => r.id === where.id)!, { lateFeeAmount: data.lateFeeAmount });
          return Promise.resolve({});
        }),
      },
    };
    expect(await accrueLateFees(prisma)).toBe(1);
    expect(rows[0].lateFeeAmount).toBe(200);
    expect(await accrueLateFees(prisma)).toBe(0); // re-run charges nothing extra
    expect(rows[1].lateFeeAmount).toBe(0);
  });

  it('waive late fee: partial, full closes instalment, reason required, cap enforced', async () => {
    const inst: any = {
      id: 'i1', instituteId: 'inst1', studentId: 's1', amount: 10000, paidAmount: 10000,
      discount: 0, lateFeeAmount: 200, lateFeeWaived: 0, dueDate: day(-10), status: 'OVERDUE', version: 1,
    };
    const prisma: any = {
      feeInstallment: {
        findFirst: vi.fn().mockImplementation(() => Promise.resolve({ ...inst })),
        update: vi.fn().mockImplementation(({ data }: any) => { Object.assign(inst, data); return Promise.resolve({ ...inst }); }),
      },
      parentChild: { findMany: vi.fn().mockResolvedValue([]) },
      user: { findMany: vi.fn().mockResolvedValue([{ id: 's1', name: 'Stu', email: 's@x.dev', phone: null }]) },
    };
    const svc = new FeesService(prisma, realtime, audit, notifications, mail);
    await expect(svc.waiveLateFee(tenant(Role.ADMIN), user, 'i1', { reason: '' } as any))
      .rejects.toThrow(/reason/);
    await expect(svc.waiveLateFee(tenant(Role.ADMIN), user, 'i1', { amount: 201, reason: 'valid reason' }))
      .rejects.toThrow(/exceeds/);
    const out: any = await svc.waiveLateFee(tenant(Role.ADMIN), user, 'i1', { reason: 'first-time delay' });
    expect(out.lateFeeWaived).toBe(200);
    expect(out.balance).toBe(0);
    expect(inst.status).toBe('PAID'); // principal paid + fee waived = closed
  });

  it('discount: admin cannot decide own request, owner can; decision notifies student+requester', async () => {
    const notify = vi.fn();
    const mkSvc = (requestedById: string) => {
      const d: any = { id: 'd1', instituteId: 'inst1', studentId: 's1', amount: 1000, status: 'PENDING', requestedById };
      const tx: any = {
        discountRequest: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findUnique: vi.fn().mockResolvedValue(d),
          findFirst: vi.fn().mockResolvedValue(d),
        },
        feeInstallment: {
          findMany: vi.fn().mockResolvedValue([{ id: 'i1', amount: 10000, paidAmount: 0, discount: 0, lateFeeAmount: 0, lateFeeWaived: 0, status: 'PENDING' }]),
          update: vi.fn().mockResolvedValue({}),
        },
        $queryRaw: vi.fn().mockResolvedValue([]),
      };
      const prisma: any = {
        $transaction: vi.fn().mockImplementation((cb: any) => cb(tx)),
        parentChild: { findMany: vi.fn().mockResolvedValue([{ parentId: 'p1' }]) },
      };
      return new FeesService(prisma, realtime, audit, { notify, notifyRoles: vi.fn() } as any, mail);
    };
    const admin: any = { id: 'admin1', email: 'a@x.dev', name: 'Admin', isSuperAdmin: false };
    await expect(mkSvc('admin1').decideDiscount(tenant(Role.ADMIN), admin, 'd1', 'APPROVED' as any))
      .rejects.toBeInstanceOf(ForbiddenException);
    notify.mockClear();
    const owner: any = { id: 'owner1', email: 'o@x.dev', name: 'Owner', isSuperAdmin: false };
    await mkSvc('admin1').decideDiscount(tenant(Role.OWNER), owner, 'd1', 'APPROVED' as any);
    expect(notify.mock.calls[0][0]).toEqual(['s1', 'p1']); // student + parent
    expect(notify.mock.calls[1][0]).toEqual(['admin1']); // requester
    // Owner deciding own request is allowed (final authority).
    await mkSvc('owner1').decideDiscount(tenant(Role.OWNER), owner, 'd1', 'REJECTED' as any);
  });

  it('discount request requires a reason', async () => {
    const prisma: any = { membership: { findFirst: vi.fn().mockResolvedValue({ id: 'm' }) } };
    const svc = new FeesService(prisma, realtime, audit, notifications, mail);
    await expect(svc.createDiscount(tenant(Role.RECEPTIONIST), user, { studentId: 's1', amount: 500 }))
      .rejects.toThrow(/reason/);
  });

  it('follow-up log moves enquiry date/assignee; reminder dedupes per day', async () => {
    const enquiry: any = { id: 'e1', instituteId: 'inst1', name: 'Asha', phone: '9999999999', status: 'NEW', followUpAt: day(-1), assignedToId: null };
    const logs: any[] = [];
    const prisma: any = {
      enquiry: {
        findFirst: vi.fn().mockImplementation(() => Promise.resolve({ ...enquiry })),
        update: vi.fn().mockImplementation(({ data }: any) => { Object.assign(enquiry, data); return Promise.resolve({ ...enquiry }); }),
      },
      membership: { findFirst: vi.fn().mockResolvedValue({ id: 'm1' }) },
      enquiryFollowUp: {
        create: vi.fn().mockImplementation(({ data }: any) => { const r = { id: 'f1', ...data }; logs.push(r); return Promise.resolve(r); }),
      },
      $transaction: vi.fn().mockImplementation((ops: any[]) => Promise.all(ops)),
    };
    const svc = new EnquiriesService(prisma, mail, realtime, audit, notifications);
    const next = day(3).toISOString().slice(0, 10);
    await svc.addFollowUp(tenant(Role.RECEPTIONIST), user, 'e1', {
      note: 'Spoke to mother, will visit Saturday', outcome: 'VISIT_PLANNED',
      nextFollowUpAt: next, assignedToId: 'staff1', status: 'VISIT_SCHEDULED' as any,
    });
    expect(logs[0]).toMatchObject({ outcome: 'VISIT_PLANNED', createdById: 'u1' });
    expect(enquiry.assignedToId).toBe('staff1');
    expect(enquiry.status).toBe('VISIT_SCHEDULED');
    expect(enquiry.lastFollowUpReminderAt).toBeNull();

    // Reminder job: due enquiry reminds assignee once, second run same day = 0.
    const dueRow: any = { id: 'e2', instituteId: 'inst1', name: 'Ravi', phone: '8888888888', followUpAt: day(0), assignedToId: 'staff1', lastFollowUpReminderAt: null };
    const notify = vi.fn(); const notifyRoles = vi.fn();
    const jobPrisma: any = {
      enquiry: {
        findMany: vi.fn().mockImplementation(() => Promise.resolve(dueRow.lastFollowUpReminderAt ? [] : [dueRow])),
        updateMany: vi.fn().mockImplementation(({ data }: any) => {
          if (dueRow.lastFollowUpReminderAt) return Promise.resolve({ count: 0 });
          dueRow.lastFollowUpReminderAt = data.lastFollowUpReminderAt;
          return Promise.resolve({ count: 1 });
        }),
      },
    };
    const jobs = new JobsService(jobPrisma, { notify, notifyRoles } as any, mail);
    expect(await jobs.enquiryFollowUpReminders()).toBe(1);
    expect(notify.mock.calls[0][0]).toEqual(['staff1']);
    expect(await jobs.enquiryFollowUpReminders()).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('fee-plan template edit touches the course only, never existing instalments', async () => {
    const course: any = { id: 'c1', instituteId: 'inst1', name: 'JEE', fee: 50000, defaultInstallments: 3, version: 1 };
    const feeUpdate = vi.fn();
    const prisma: any = {
      course: {
        findFirst: vi.fn().mockImplementation(() => Promise.resolve({ ...course })),
        updateMany: vi.fn().mockImplementation(({ data }: any) => { Object.assign(course, data); return Promise.resolve({ count: 1 }); }),
      },
      feeInstallment: { update: feeUpdate, updateMany: feeUpdate },
    };
    const svc = new AcademicsService(prisma, realtime, audit);
    const out: any = await svc.updateCourse(tenant(Role.ADMIN), user, 'c1', { fee: 60000, defaultInstallments: 4 });
    expect(out.fee).toBe(60000);
    expect(out.defaultInstallments).toBe(4);
    expect(feeUpdate).not.toHaveBeenCalled();
  });
});

describe('PR7 features chunk 6: staff attendance + payroll', () => {
  const todayStr = () => instituteCalendarDate(new Date());
  const staffRow = (userId: string, role: string, name = 'Staff') => ({
    userId, role, user: { id: userId, name, email: `${userId}@x.dev`, phone: null },
  });
  const mkSvc = (prisma: any) => new StaffService(prisma, realtime, audit, notifications);

  it('computePayslip: per-day rate, paid-leave allowance, half-day, floor at zero', () => {
    // base 26000 / 26 working days = 1000/day; 2 absent + 1 half + 3 leave (1 paid) = 4.5 unpaid days.
    const c = computePayslip(26000, 2000, 500, 26, 1, { presentDays: 20, halfDays: 1, absentDays: 2, leaveDays: 3 });
    expect(c).toMatchObject({ perDayRate: 1000, unpaidDays: 4.5, attendanceDeduction: 4500, gross: 28000, netPay: 23000 });
    const full = computePayslip(26000, 0, 0, 26, 1, { presentDays: 26, halfDays: 0, absentDays: 0, leaveDays: 0 });
    expect(full).toMatchObject({ attendanceDeduction: 0, netPay: 26000 });
    // Leave within the paid allowance deducts nothing.
    const leaveOnly = computePayslip(26000, 0, 0, 26, 2, { presentDays: 24, halfDays: 0, absentDays: 0, leaveDays: 2 });
    expect(leaveOnly.attendanceDeduction).toBe(0);
    // Deductions never push net pay below zero.
    const broke = computePayslip(5000, 0, 9000, 26, 0, { presentDays: 0, halfDays: 0, absentDays: 26, leaveDays: 0 });
    expect(broke.netPay).toBe(0);
    // Unmarked days deduct nothing: only marked rows reach this function.
    expect(instituteMonthRange('2026-12').start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(() => instituteMonthRange('2026-13')).toThrow(/Invalid month/);
  });

  it('check-in: self, today only, PRESENT; second check-in rejected', async () => {
    let existing: any = null;
    const prisma: any = {
      membership: { findFirst: vi.fn().mockResolvedValue(staffRow('u1', 'TEACHER', 'Tina')) },
      attendanceHoliday: { findFirst: vi.fn().mockResolvedValue(null) },
      staffAttendance: {
        findUnique: vi.fn().mockImplementation(() => Promise.resolve(existing)),
        create: vi.fn().mockImplementation(({ data }: any) => { existing = { id: 'a1', ...data }; return Promise.resolve(existing); }),
      },
    };
    const svc = mkSvc(prisma);
    const out: any = await svc.checkIn(tenant(Role.TEACHER), user);
    expect(out.status).toBe('PRESENT');
    await expect(svc.checkIn(tenant(Role.TEACHER), user)).rejects.toThrow(/already marked/);
  });

  it('marking: admin cannot mark an owner, owner can; institute holiday blocks marking', async () => {
    const owner = staffRow('owner1', 'OWNER', 'Boss');
    const teacher = staffRow('t1', 'TEACHER', 'Tina');
    const mkPrisma = (holiday: any) => ({
      membership: {
        findMany: vi.fn().mockResolvedValue([teacher]),
        findFirst: vi.fn().mockImplementation(({ where }: any) =>
          Promise.resolve(where.userId === 'owner1' ? owner : where.userId === 't1' ? teacher : null)),
      },
      attendanceHoliday: { findFirst: vi.fn().mockResolvedValue(holiday) },
      staffAttendance: { upsert: vi.fn().mockResolvedValue({}), findMany: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn().mockImplementation((ops: any[]) => Promise.all(ops)),
    });
    const admin: any = { id: 'admin1', email: 'a@x.dev', name: 'Admin', isSuperAdmin: false };
    const svc = mkSvc(mkPrisma(null));
    await expect(svc.markAttendance(tenant(Role.ADMIN), admin, { date: todayStr(), records: [{ userId: 'owner1', status: 'PRESENT' as any }] }))
      .rejects.toBeInstanceOf(ForbiddenException);
    // Owner marking a teacher works.
    const ownerSvc = mkSvc(mkPrisma(null));
    const out: any = await ownerSvc.markAttendance(tenant(Role.OWNER), { ...admin, id: 'owner1' }, { date: todayStr(), records: [{ userId: 't1', status: 'PRESENT' as any }] });
    expect(Array.isArray(out)).toBe(true);
    // Holiday blocks everyone, including the owner.
    const holSvc = mkSvc(mkPrisma({ id: 'h1', reason: 'Diwali' }));
    await expect(holSvc.markAttendance(tenant(Role.OWNER), { ...admin, id: 'owner1' }, { date: todayStr(), records: [{ userId: 't1', status: 'PRESENT' as any }] }))
      .rejects.toThrow(/holiday/);
  });

  it('future date cannot be marked', async () => {
    const prisma: any = { attendanceHoliday: { findFirst: vi.fn() } };
    const svc = mkSvc(prisma);
    const future = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
    await expect(svc.markAttendance(tenant(Role.OWNER), user, { date: future, records: [{ userId: 't1', status: 'PRESENT' as any }] }))
      .rejects.toThrow(/future date/);
  });

  it('payslip generation: snapshot from structure + marked attendance; paid slip never regenerated', async () => {
    const month = instituteMonth(new Date());
    const mkRows = () => [
      ...Array.from({ length: 20 }, () => ({ status: 'PRESENT' })),
      { status: 'HALF_DAY' },
      { status: 'ABSENT' }, { status: 'ABSENT' },
      { status: 'LEAVE' }, { status: 'LEAVE' },
    ];
    const structure: any = { id: 's1', userId: 't1', baseSalary: 26000, allowances: 2000, deductions: 500 };
    const mkPrisma = (existing: any) => ({
      membership: {
        findFirst: vi.fn().mockResolvedValue(staffRow('t1', 'TEACHER', 'Tina')),
        findMany: vi.fn().mockResolvedValue([staffRow('t1', 'TEACHER', 'Tina')]),
      },
      institute: { findUnique: vi.fn().mockResolvedValue({ payrollPaidLeaveDays: 1, payrollWorkingDays: 26 }) },
      salaryStructure: { findUnique: vi.fn().mockResolvedValue(structure) },
      staffAttendance: { findMany: vi.fn().mockResolvedValue(mkRows()) },
      payslip: {
        findUnique: vi.fn().mockResolvedValue(existing),
        create: vi.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'p1', ...data })),
        update: vi.fn().mockResolvedValue({}),
        findMany: vi.fn().mockResolvedValue([]),
      },
    });
    const svc = mkSvc(mkPrisma(null));
    const out: any = await svc.generatePayslips(tenant(Role.OWNER), user, { month });
    // unpaid = 2 absent + 1 excess leave + 0.5 half = 3.5 days x 1000 = 3500; net = 28000 - 500 - 3500.
    expect(out.generated).toHaveLength(1);
    expect(out.generated[0]).toMatchObject({ netPay: 24000, perDayRate: 1000, unpaidDays: 3.5, attendanceDeduction: 3500, workingDays: 26, paidLeaveDays: 1 });
    const paidSvc = mkSvc(mkPrisma({ id: 'p1', status: 'PAID' }));
    const out2: any = await paidSvc.generatePayslips(tenant(Role.OWNER), user, { month, userId: 't1' });
    expect(out2.generated).toHaveLength(0);
    expect(out2.skipped[0]).toMatch(/already paid/);
    // No salary structure = clear error, not a zero payslip.
    const noStruct = mkPrisma(null);
    noStruct.salaryStructure.findUnique = vi.fn().mockResolvedValue(null);
    const out3: any = await mkSvc(noStruct).generatePayslips(tenant(Role.OWNER), user, { month, userId: 't1' });
    expect(out3.generated).toHaveLength(0);
    expect(out3.skipped[0]).toMatch(/no salary structure/);
  });

  it('salary visibility: admin cannot set own salary, cannot see owner payslips; teacher sees own only', async () => {
    const owner = staffRow('owner1', 'OWNER', 'Boss');
    const adminM = staffRow('admin1', 'ADMIN', 'Ada');
    const teacher = staffRow('t1', 'TEACHER', 'Tina');
    const all = [owner, adminM, teacher];
    const slips: any[] = [
      { id: 'p1', userId: 'owner1', month: '2026-12', netPay: 50000, user: owner.user },
      { id: 'p2', userId: 't1', month: '2026-12', netPay: 24000, user: teacher.user },
    ];
    const prisma: any = {
      membership: {
        findMany: vi.fn().mockResolvedValue(all),
        findFirst: vi.fn().mockImplementation(({ where }: any) => Promise.resolve(all.find((m) => m.userId === where.userId) ?? null)),
      },
      salaryStructure: { upsert: vi.fn().mockResolvedValue({}) },
      payslip: { findMany: vi.fn().mockImplementation(({ where }: any) => Promise.resolve(slips.filter((s) => where.userId.in.includes(s.userId)))) },
    };
    const svc = mkSvc(prisma);
    const admin: any = { id: 'admin1', email: 'a@x.dev', name: 'Admin', isSuperAdmin: false };
    await expect(svc.upsertStructure(tenant(Role.ADMIN), admin, 'admin1', { baseSalary: 100000 }))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.upsertStructure(tenant(Role.ADMIN), admin, 'owner1', { baseSalary: 100000 }))
      .rejects.toBeInstanceOf(ForbiddenException);
    const out: any = await svc.upsertStructure(tenant(Role.ADMIN), admin, 't1', { baseSalary: 26000 });
    expect(out).toBeTruthy();
    const adminSlips: any[] = await svc.listPayslips(tenant(Role.ADMIN), admin, '2026-12');
    expect(adminSlips.map((s) => s.userId)).toEqual(['t1']); // owner slip hidden
    const teacherSlips: any[] = await svc.listPayslips(tenant(Role.TEACHER), { ...user, id: 't1' }, '2026-12');
    expect(teacherSlips.map((s) => s.userId)).toEqual(['t1']);
    // Owner sets any salary, including their own.
    await expect(svc.upsertStructure(tenant(Role.OWNER), { ...user, id: 'owner1' }, 'owner1', { baseSalary: 80000 })).resolves.toBeTruthy();
  });

  it('mark paid: GENERATED -> PAID with notification; double-pay rejected', async () => {
    const slip: any = { id: 'p1', userId: 't1', month: '2026-12', netPay: 24000, status: 'GENERATED', user: { id: 't1', name: 'Tina', email: 't1@x.dev' } };
    const notify = vi.fn();
    const prisma: any = {
      membership: { findFirst: vi.fn().mockResolvedValue(staffRow('t1', 'TEACHER', 'Tina')) },
      payslip: {
        findFirst: vi.fn().mockImplementation(() => Promise.resolve({ ...slip })),
        update: vi.fn().mockImplementation(({ data }: any) => { Object.assign(slip, data); return Promise.resolve({ ...slip }); }),
      },
    };
    const svc = new StaffService(prisma, realtime, audit, { notify, notifyRoles: vi.fn(), parentsOf: vi.fn() } as any);
    const out: any = await svc.markPayslipPaid(tenant(Role.OWNER), user, 'p1', { method: 'UPI' });
    expect(out.status).toBe('PAID');
    expect(out.paidMethod).toBe('UPI');
    expect(notify).toHaveBeenCalledWith(['t1'], 'inst1', 'Salary paid', expect.stringContaining('24000'), '/app/staff', 'PAYROLL');
    await expect(svc.markPayslipPaid(tenant(Role.OWNER), user, 'p1', { method: 'UPI' })).rejects.toThrow(/already marked paid/);
  });

  it('monthly summary: half-day counts half, holiday excluded from denominator', async () => {
    const prisma: any = {
      membership: { findMany: vi.fn().mockResolvedValue([staffRow('t1', 'TEACHER', 'Tina')]) },
      staffAttendance: { findMany: vi.fn().mockResolvedValue([
        { userId: 't1', status: 'PRESENT' }, { userId: 't1', status: 'PRESENT' }, { userId: 't1', status: 'HALF_DAY' }, { userId: 't1', status: 'ABSENT' }, { userId: 't1', status: 'LEAVE' },
      ]) },
      attendanceHoliday: { findMany: vi.fn().mockResolvedValue([{ date: new Date() }]) },
    };
    const svc = mkSvc(prisma);
    const out: any = await svc.monthlySummary(tenant(Role.OWNER), user, instituteMonth(new Date()));
    expect(out.holidays).toBe(1);
    // presentEq 2.5 / total 4 = 63%.
    expect(out.staff[0]).toMatchObject({ presentDays: 2, halfDays: 1, absentDays: 1, leaveDays: 1, percentage: 63 });
  });
});

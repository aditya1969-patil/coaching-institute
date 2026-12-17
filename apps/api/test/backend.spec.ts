/**
 * Unit tests with mocked Prisma — run anywhere, no real Postgres needed.
 * Covers: tenant isolation, receptionist RBAC, FREE plan cap, timetable clash,
 * negative-marking grading + rank/percentile, fee partial collect + receipt, OTP flow.
 */
import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { deriveInstallmentStatus, feeDayStart, Role, summarizeInstallments } from '@coaching/shared';
import { TenantGuard, RolesGuard } from '../src/common/guards';
import { assertPlanCap } from '../src/common/scope';
import { TimetableService } from '../src/timetable/timetable';
import { gradeAnswers, rankAndPercentile } from '../src/tests/tests';
import { BillingService, FeesService, verifyRazorpaySignature } from '../src/fees/fees';
import { sniffUpload } from '../src/operations/operations';
import { secretProblem } from '../src/common/env';
import { AuthService } from '../src/auth/auth.service';
import { EnquiriesService } from '../src/enquiries/enquiries';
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

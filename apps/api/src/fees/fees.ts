import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Headers,
  HttpException, HttpStatus, Injectable, NotFoundException, Param, Patch, Post, Query, Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { IsBoolean, IsDateString, IsEnum, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { createHmac, timingSafeEqual } from 'crypto';
import Razorpay from 'razorpay';
import {
  deriveInstallmentStatus, DiscountStatus, feeDayStart, feeDueCutoff, installmentBalance,
  installmentPayable, InstallmentStatus, isInstallmentDue, lateFeeNet, PaymentMethod, Role,
  summarizeInstallments,
} from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, Public, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { receiptNo } from '../common/helpers';
import { dateRangeWhere, ListQuery, pagedResult, parsePaging, parseSort, searchTerm } from '../common/list';
import { accrueLateFees, policyOf } from '../common/late-fee';
import { MailService } from '../core/mail.service';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService, NotificationsService } from '../core/notifications.service';

/** Sensible per-transaction ceiling (INR). Anything above is a typo or an attack. */
export const MAX_AMOUNT_INR = 1_000_000;
const REMINDER_COOLDOWN_MS = 24 * 3600 * 1000;

const trim = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export class CollectDto {
  @IsInt() @Min(1) @Max(MAX_AMOUNT_INR) amount!: number;
  @IsOptional() @IsEnum(PaymentMethod) method?: PaymentMethod;
  @IsOptional() @trim() @IsString() @MaxLength(500) note?: string;
  /** Optimistic-lock version of the installment, when the client sends one. */
  @IsOptional() @IsInt() @Min(1) version?: number;
}
export class AdjustInstallmentDto {
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT_INR) amount?: number;
  @IsOptional() @IsDateString() dueDate?: string;
  @IsOptional() @trim() @IsString() @MaxLength(500) reason?: string;
  @IsOptional() @IsInt() @Min(1) version?: number;
}
export class DiscountDto {
  @IsOptional() @trim() @IsString() @MaxLength(64) studentId?: string;
  @IsOptional() @trim() @IsString() @MaxLength(64) installmentId?: string;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_AMOUNT_INR) amount?: number;
  @IsOptional() @trim() @IsString() @MaxLength(500) reason?: string;
  @IsOptional() @IsEnum(DiscountStatus) status?: DiscountStatus;
}
export class LateFeePolicyDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(90) graceDays?: number;
  @IsOptional() @IsIn(['FLAT', 'PERCENT']) type?: 'FLAT' | 'PERCENT';
  @IsOptional() @IsInt() @Min(0) @Max(MAX_AMOUNT_INR) value?: number;
}
export class WaiveLateFeeDto {
  /** Omit to waive the full remaining late fee. */
  @IsOptional() @IsInt() @Min(1) @Max(MAX_AMOUNT_INR) amount?: number;
  @trim() @IsString() @MaxLength(500) reason!: string;
}
export class VerifyPaymentDto {
  // Optional at DTO level so an unconfigured server answers 503 (not 400) first;
  // the service requires all three once Razorpay is configured.
  @IsOptional() @trim() @IsString() @MaxLength(128) razorpay_order_id?: string;
  @IsOptional() @trim() @IsString() @MaxLength(128) razorpay_payment_id?: string;
  @IsOptional() @trim() @IsString() @MaxLength(256) razorpay_signature?: string;
  @IsOptional() @trim() @IsString() @MaxLength(64) installmentId?: string;
  /** Accepted for backward compatibility only; the amount always comes from the server-side order record. */
  @IsOptional() @IsInt() @Min(1) @Max(MAX_AMOUNT_INR) amount?: number;
}

export function razorpayClient(): Razorpay | null {
  const key_id = process.env.RAZORPAY_KEY_ID;
  const key_secret = process.env.RAZORPAY_KEY_SECRET;
  if (!key_id || !key_secret) return null;
  return new Razorpay({ key_id, key_secret });
}
/**
 * Online payments are NEVER mocked. Without Razorpay keys there is no order
 * and no verification — demo mode must not activate Pro or mark fees PAID.
 */
export function assertRazorpayConfigured(): Razorpay {
  const rzp = razorpayClient();
  if (!rzp) {
    throw new ServiceUnavailableException(
      'Online payments are not configured on this server. Please pay at the institute office.',
    );
  }
  return rzp;
}
export function verifyRazorpaySignature(orderId: string, paymentId: string, signature: string, secret: string) {
  const expected = createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}

/** All three Razorpay fields are mandatory once payments are configured. */
export function requireVerifyFields(dto: VerifyPaymentDto) {
  if (!dto.razorpay_order_id || !dto.razorpay_payment_id || !dto.razorpay_signature) {
    throw new BadRequestException('razorpay_order_id, razorpay_payment_id and razorpay_signature are required');
  }
  return { orderId: dto.razorpay_order_id, paymentId: dto.razorpay_payment_id, signature: dto.razorpay_signature };
}

function isUniqueViolation(e: any): boolean {
  return e?.code === 'P2002';
}

/**
 * Student ids the caller may see in fee paths. PARENT access requires an
 * ACTIVE ParentChild link (PENDING consent links grant nothing). Kept local
 * so this module is correct regardless of common/scope.ts.
 */
export async function feeVisibleStudentIds(
  prisma: PrismaService, user: RequestUser, t: TenantContext,
): Promise<string[] | null> {
  if (t.role === Role.STUDENT) return [user.id];
  if (t.role === Role.PARENT) {
    const links = await prisma.parentChild.findMany({
      where: { parentId: user.id, instituteId: t.instituteId, status: 'ACTIVE' },
      select: { childId: true },
    });
    return links.map((l) => l.childId);
  }
  return null; // staff
}
export async function assertFeeStudentVisible(
  prisma: PrismaService, user: RequestUser, t: TenantContext, studentId: string,
) {
  const ids = await feeVisibleStudentIds(prisma, user, t);
  if (ids !== null && !ids.includes(studentId)) throw new NotFoundException('Student not found');
}
/** Parent user ids with an ACTIVE (consented) link to this child. */
export async function activeParentIds(prisma: PrismaService, instituteId: string, childId: string) {
  const links = await prisma.parentChild.findMany({
    where: { instituteId, childId, status: 'ACTIVE' }, select: { parentId: true },
  });
  return links.map((l) => l.parentId);
}

@Injectable()
export class FeesService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private audit: AuditService,
    private notifications: NotificationsService,
    private mail: MailService,
  ) {}

  private async enrich(rows: any[]) {
    const ids = [...new Set(rows.map((r) => r.studentId))];
    const users = ids.length
      ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true, phone: true } })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    const now = new Date();
    return rows.map((r) => {
      const base = { ...r, student: byId.get(r.studentId) ?? null, studentName: byId.get(r.studentId)?.name ?? null };
      // Installment rows get the derived status/balance (stored status goes
      // stale at midnight); payment rows have no dueDate/paidAmount.
      if (r.dueDate === undefined || r.paidAmount === undefined) return base;
      return { ...base, balance: installmentBalance(r), lateFeeNet: lateFeeNet(r), totalPayable: installmentPayable(r), status: deriveInstallmentStatus(r, now) };
    });
  }

  async installments(t: TenantContext, user: RequestUser, status?: string, studentId?: string, limit?: string, offset?: string, q: ListQuery & { from?: string; to?: string } = {}) {
    const paging = parsePaging({ ...q, limit, offset }, 500, 500);
    if (status && !Object.values(InstallmentStatus).includes(status as InstallmentStatus)) {
      throw new BadRequestException('Invalid status filter');
    }
    const visible = await feeVisibleStudentIds(this.prisma, user, t);
    if (studentId) await assertFeeStudentVisible(this.prisma, user, t, studentId);
    // Status is derived on read, so a status filter must be translated to
    // amount/paidAmount/dueDate conditions — filtering on the stored status
    // misses installments that became overdue since they were last written.
    const now = new Date();
    const todayStart = feeDayStart(now);
    const statusWhere: Record<string, any> = {
      [InstallmentStatus.OVERDUE]: { dueDate: { lt: todayStart }, status: { notIn: ['PAID', 'WAIVED'] } },
      [InstallmentStatus.PENDING]: { dueDate: { gte: todayStart }, paidAmount: 0, status: { notIn: ['PAID', 'WAIVED'] } },
      [InstallmentStatus.PARTIALLY_PAID]: { dueDate: { gte: todayStart }, paidAmount: { gt: 0 }, status: { notIn: ['PAID', 'WAIVED'] } },
      [InstallmentStatus.PAID]: { status: 'PAID' },
      [InstallmentStatus.WAIVED]: { status: 'WAIVED' },
    };
    // Search matches the student (name/email/phone) — resolve to ids first
    // so the installment query itself stays indexed and scoped.
    let searchIds: string[] | undefined;
    const term = searchTerm(q.search);
    if (term) {
      const users = await this.prisma.user.findMany({
        where: { OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }, { phone: { contains: term } }] },
        select: { id: true }, take: 1000,
      });
      searchIds = users.map((u) => u.id);
      if (visible) searchIds = searchIds.filter((id) => visible.includes(id));
      if (studentId) searchIds = searchIds.filter((id) => id === studentId);
    }
    const where: any = {
      instituteId: t.instituteId,
      ...(status ? statusWhere[status] : {}),
      ...(searchIds ? { studentId: { in: searchIds } }
        : studentId ? { studentId } : visible ? { studentId: { in: visible } } : {}),
      ...(dateRangeWhere('dueDate', q.from, q.to) ?? {}),
    };
    const orderBy = parseSort(q.sort, {
      dueDate: (dir) => ({ dueDate: dir }),
      amount: (dir) => ({ amount: dir }),
      createdAt: (dir) => ({ createdAt: dir }),
    }, { dueDate: 'asc' });
    if (status) {
      // Derived status cannot be fully expressed in SQL (balance > 0), so a
      // status filter loads the scoped set, derives, then pages in memory —
      // total is then exact instead of approximate.
      const all = await this.prisma.feeInstallment.findMany({ where, orderBy, take: 10_000 });
      const filtered = (await this.enrich(all)).filter((r: any) => r.status === status);
      return pagedResult(filtered.slice(paging.skip, paging.skip + paging.take), filtered.length, paging);
    }
    const [rows, total] = await Promise.all([
      this.prisma.feeInstallment.findMany({ where, orderBy, take: paging.take, skip: paging.skip }),
      paging.paged ? this.prisma.feeInstallment.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(await this.enrich(rows), total, paging);
  }

  /**
   * Adjust an installment's amount / due date (Owner/Admin only at the
   * route). Money history is never rewritten: the amount cannot go below
   * what is already paid, a fully-paid installment cannot be reopened by
   * raising the amount without an explicit reason, and every change is
   * audit-logged with before/after values.
   */
  async adjustInstallment(t: TenantContext, actor: RequestUser, id: string, dto: AdjustInstallmentDto) {
    if (dto.amount === undefined && !dto.dueDate) {
      throw new BadRequestException('Provide amount and/or dueDate to adjust');
    }
    const inst = await this.prisma.feeInstallment.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!inst) throw new NotFoundException('Installment not found');
    if (inst.status === 'WAIVED') throw new BadRequestException('A waived installment cannot be adjusted');
    if (dto.version !== undefined && dto.version !== inst.version) {
      throw new ConflictException('This installment was changed by someone else. Refresh and try again.');
    }
    // Principal floor: paid money first covers principal, then late fee,
    // so amount may go down to paidAmount - netLateFee without a negative
    // balance. Below that, money history would be rewritten.
    if (dto.amount !== undefined && dto.amount < inst.paidAmount - lateFeeNet(inst)) {
      throw new BadRequestException(
        `Amount cannot be less than the ₹${inst.paidAmount} already paid (net of late fee). Refund or waive instead.`,
      );
    }
    if (dto.amount !== undefined && dto.amount > inst.amount && inst.paidAmount >= installmentPayable(inst) && !dto.reason) {
      throw new BadRequestException('Give a reason when reopening a fully-paid installment');
    }
    const amount = dto.amount ?? inst.amount;
    const updated = await this.prisma.feeInstallment.update({
      where: { id },
      data: {
        amount,
        ...(dto.dueDate ? { dueDate: new Date(dto.dueDate) } : {}),
        status: inst.paidAmount >= amount + lateFeeNet(inst) ? 'PAID' : inst.paidAmount > 0 ? 'PARTIALLY_PAID' : 'PENDING',
        version: { increment: 1 },
      },
    });
    this.realtime.changed(t.instituteId, 'fees', 'updated', id);
    await this.audit.log(t.instituteId, actor.id, 'ADJUST', 'feeInstallment', id, {
      before: { amount: inst.amount, dueDate: inst.dueDate },
      after: { amount: updated.amount, dueDate: updated.dueDate },
      reason: dto.reason ?? null,
    });
    const [enriched] = await this.enrich([updated]);
    return enriched;
  }

  /**
   * Dues = unpaid installments whose due date is today or in the past.
   * Future installments are excluded here; they only count towards
   * totalRemaining. totalDue is the outstanding amount (due + overdue).
   */
  async dues(t: TenantContext, user: RequestUser) {
    const visible = await feeVisibleStudentIds(this.prisma, user, t);
    const now = new Date();
    const scope = {
      instituteId: t.instituteId,
      status: { notIn: ['PAID', 'WAIVED'] as any },
      ...(visible ? { studentId: { in: visible } } : {}),
    };
    const [rows, unpaid] = await Promise.all([
      this.prisma.feeInstallment.findMany({
        where: { ...scope, dueDate: { lt: feeDueCutoff(now) } },
        orderBy: { dueDate: 'asc' },
      }),
      this.prisma.feeInstallment.findMany({
        where: scope,
        select: { amount: true, paidAmount: true, dueDate: true, status: true, lateFeeAmount: true, lateFeeWaived: true },
      }),
    ]);
    const enriched = (await this.enrich(rows)).filter((r: any) => isInstallmentDue(r, now));
    const summary = summarizeInstallments(unpaid, now);
    return {
      totalDue: summary.outstanding,
      totalRemaining: summary.totalRemaining,
      lateFeeOutstanding: summary.lateFeeOutstanding,
      overdueCount: summary.overdueCount,
      count: enriched.length,
      installments: enriched,
    };
  }

  /**
   * Collect a payment. Online collections additionally consume the server-side
   * PaymentOrder inside the same transaction (conditional CREATED -> PAID), so
   * a replayed verify/webhook can never credit twice.
   */
  async collect(
    t: TenantContext, actor: RequestUser, installmentId: string, dto: CollectDto,
    onlineMeta?: { razorpayOrderId: string; razorpayPaymentId: string; paymentOrderId: string },
  ) {
    let result: { payment: any; installment: any };
    try {
      result = await this.prisma.$transaction(async (tx) => {
        // Row lock: parallel collects on one installment serialize here.
        await tx.$queryRaw`SELECT id FROM "FeeInstallment" WHERE id = ${installmentId} FOR UPDATE`;
        const inst = await tx.feeInstallment.findFirst({ where: { id: installmentId, instituteId: t.instituteId } });
        if (!inst) throw new NotFoundException('Installment not found');
        if (dto.version !== undefined && dto.version !== inst.version) {
          throw new ConflictException('This installment was changed by someone else. Refresh and try again.');
        }
        const balance = installmentBalance(inst);
        if (balance <= 0) throw new BadRequestException('Installment is already fully paid');
        if (dto.amount > balance) throw new BadRequestException(`Amount exceeds balance of ₹${balance}`);
        if (onlineMeta) {
          const consumed = await tx.paymentOrder.updateMany({
            where: {
              id: onlineMeta.paymentOrderId, instituteId: t.instituteId, purpose: 'FEE',
              installmentId, amount: dto.amount, status: 'CREATED',
              razorpayOrderId: onlineMeta.razorpayOrderId,
            },
            data: { status: 'PAID', razorpayPaymentId: onlineMeta.razorpayPaymentId },
          });
          if (consumed.count === 0) throw new ConflictException('This payment has already been processed');
        }
        const payment = await tx.payment.create({
          data: {
            instituteId: t.instituteId, installmentId, studentId: inst.studentId,
            amount: dto.amount, method: (dto.method ?? 'CASH') as any, note: dto.note,
            receiptNo: receiptNo(), collectedById: actor.id,
            razorpayOrderId: onlineMeta?.razorpayOrderId, razorpayPaymentId: onlineMeta?.razorpayPaymentId,
          },
        });
        const paidAmount = inst.paidAmount + dto.amount;
        const updated = await tx.feeInstallment.update({
          where: { id: installmentId },
          data: {
            paidAmount, version: { increment: 1 },
            status: paidAmount >= installmentPayable(inst) ? 'PAID' : 'PARTIALLY_PAID',
          },
        });
        return { payment, installment: updated };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException('This payment has already been processed');
      throw e;
    }
    const student = await this.prisma.user.findUnique({ where: { id: result.payment.studentId } });
    const parents = await activeParentIds(this.prisma, t.instituteId, result.payment.studentId);
    await this.notifications.notify(
      [result.payment.studentId, ...parents], t.instituteId,
      'Fee payment received', `₹${dto.amount} received. Receipt ${result.payment.receiptNo}`, '/app/fees', 'FEE',
    );
    if (student) {
      await this.mail.sendGeneric(student.email, 'Fee receipt', `₹${dto.amount} received. Receipt no: ${result.payment.receiptNo}`);
    }
    this.realtime.changed(t.instituteId, 'fees', 'updated', installmentId);
    await this.audit.log(t.instituteId, actor.id, 'COLLECT', 'feeInstallment', installmentId, { amount: dto.amount, receiptNo: result.payment.receiptNo, studentName: student?.name, method: dto.method });
    return { ...result, payment: { ...result.payment, receiptNumber: result.payment.receiptNo }, receiptNumber: result.payment.receiptNo, receipt: { receiptNo: result.payment.receiptNo, receiptNumber: result.payment.receiptNo, amount: dto.amount, studentName: student?.name } };
  }

  async payments(t: TenantContext, user: RequestUser) {
    const visible = await feeVisibleStudentIds(this.prisma, user, t);
    const rows = await this.prisma.payment.findMany({
      where: { instituteId: t.instituteId, ...(visible ? { studentId: { in: visible } } : {}) },
      orderBy: { createdAt: 'desc' }, take: 500,
    });
    const enriched = await this.enrich(rows);
    return enriched.map((r: any) => ({ ...r, receiptNumber: r.receiptNo }));
  }

  async receipt(t: TenantContext, user: RequestUser, paymentId: string) {
    const payment = await this.prisma.payment.findFirst({
      where: { id: paymentId, instituteId: t.instituteId },
      include: { installment: true, institute: { select: { id: true, name: true, slug: true, logoUrl: true, city: true, phone: true } } },
    });
    if (!payment) throw new NotFoundException('Receipt not found');
    await assertFeeStudentVisible(this.prisma, user, t, payment.studentId);
    const student = await this.prisma.user.findUnique({
      where: { id: payment.studentId }, select: { id: true, name: true, email: true, phone: true },
    });
    return { ...payment, receiptNumber: payment.receiptNo, student, balance: installmentBalance(payment.installment) };
  }

  async createDiscount(t: TenantContext, actor: RequestUser, dto: DiscountDto) {
    if (!dto.studentId || !dto.amount) throw new BadRequestException('studentId and amount are required');
    if (!dto.reason || dto.reason.trim().length < 3) {
      throw new BadRequestException('Give a short reason for the discount request');
    }
    const member = await this.prisma.membership.findFirst({
      where: { instituteId: t.instituteId, userId: dto.studentId, role: 'STUDENT', status: 'ACTIVE' },
    });
    if (!member) throw new NotFoundException('Student not found');
    // Amount must be coverable by the real remaining balance (tenant-checked).
    // Unlike outstanding dues, a discount may also cover future installments.
    let remaining: number;
    if (dto.installmentId) {
      const inst = await this.prisma.feeInstallment.findFirst({
        where: { id: dto.installmentId, instituteId: t.instituteId, studentId: dto.studentId },
      });
      if (!inst) throw new NotFoundException('Installment not found for this student');
      remaining = Math.max(0, inst.amount - Math.max(0, inst.paidAmount - lateFeeNet(inst)));
    } else {
      const rows = await this.prisma.feeInstallment.findMany({
        where: { instituteId: t.instituteId, studentId: dto.studentId, status: { in: ['PENDING', 'PARTIALLY_PAID', 'OVERDUE'] } },
        select: { amount: true, paidAmount: true, lateFeeAmount: true, lateFeeWaived: true },
      });
      remaining = rows.reduce(
        (s, r) => s + Math.max(0, r.amount - Math.max(0, r.paidAmount - lateFeeNet(r))), 0,
      );
    }
    if (remaining <= 0) throw new BadRequestException('This student has no remaining fee balance to discount');
    if (dto.amount > remaining) {
      throw new BadRequestException(`Discount exceeds remaining fee balance of ₹${remaining}`);
    }
    const d = await this.prisma.discountRequest.create({
      data: {
        instituteId: t.instituteId, studentId: dto.studentId, installmentId: dto.installmentId,
        amount: dto.amount, reason: dto.reason, requestedById: actor.id,
      },
    });
    await this.notifications.notifyRoles(t.instituteId, ['OWNER', 'ADMIN'], 'Discount approval requested', `₹${dto.amount} discount requested`, '/app/fees', 'DISCOUNT');
    this.realtime.changed(t.instituteId, 'fees', 'created', d.id);
    await this.audit.log(t.instituteId, actor.id, 'DISCOUNT_REQUEST', 'discountRequest', d.id, { amount: dto.amount, reason: dto.reason ?? null, studentId: dto.studentId });
    return d;
  }

  async listDiscounts(t: TenantContext) {
    const rows = await this.prisma.discountRequest.findMany({
      where: { instituteId: t.instituteId }, orderBy: { createdAt: 'desc' },
    });
    const ids = [...new Set(rows.flatMap((r) => [r.studentId, r.requestedById, r.decidedById]).filter(Boolean))] as string[];
    const users = ids.length
      ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
      : [];
    const byId = new Map(users.map((u) => [u.id, u.name]));
    return rows.map((r) => ({
      ...r,
      studentName: byId.get(r.studentId) ?? null,
      requestedByName: r.requestedById ? byId.get(r.requestedById) ?? null : null,
      decidedByName: r.decidedById ? byId.get(r.decidedById) ?? null : null,
    }));
  }

  async decideDiscount(t: TenantContext, actor: RequestUser, id: string, status: DiscountStatus) {
    if (status !== DiscountStatus.APPROVED && status !== DiscountStatus.REJECTED) {
      throw new BadRequestException('status must be APPROVED or REJECTED');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      // Atomic claim: only one parallel approval can move PENDING -> decided.
      const claimed = await tx.discountRequest.updateMany({
        where: { id, instituteId: t.instituteId, status: 'PENDING' },
        data: { status: status as any, decidedById: actor.id },
      });
      if (claimed.count === 0) {
        const existing = await tx.discountRequest.findFirst({ where: { id, instituteId: t.instituteId } });
        if (!existing) throw new NotFoundException('Discount request not found');
        throw new ConflictException('Discount request already decided');
      }
      const d = await tx.discountRequest.findUnique({ where: { id } });
      // Separation of duties: an Admin cannot decide their own request.
      // The Owner is the final authority and may decide their own.
      if (d && d.requestedById === actor.id && t.role !== Role.OWNER) {
        throw new ForbiddenException('You cannot approve or reject your own discount request — ask the Owner or another Admin');
      }
      if (status === DiscountStatus.APPROVED && d) {
        let remaining = d.amount;
        // Lock target installments so a parallel collect/discount cannot interleave.
        await tx.$queryRaw`SELECT id FROM "FeeInstallment" WHERE "instituteId" = ${t.instituteId} AND "studentId" = ${d.studentId} FOR UPDATE`;
        const pending = await tx.feeInstallment.findMany({
          where: {
            instituteId: t.instituteId, studentId: d.studentId,
            status: { in: ['PENDING', 'PARTIALLY_PAID', 'OVERDUE'] },
            ...(d.installmentId ? { id: d.installmentId } : {}),
          },
          orderBy: { dueDate: 'asc' },
        });
        for (const inst of pending) {
          if (remaining <= 0) break;
          const reducible = Math.max(0, inst.amount - Math.max(0, inst.paidAmount - lateFeeNet(inst)));
          const cut = Math.min(reducible, remaining);
          if (cut <= 0) continue;
          const amount = inst.amount - cut;
          await tx.feeInstallment.update({
            where: { id: inst.id },
            data: {
              amount, discount: inst.discount + cut, version: { increment: 1 },
              status: inst.paidAmount >= amount + lateFeeNet(inst) ? 'PAID' : inst.status,
            },
          });
          remaining -= cut;
        }
      }
      return d;
    });
    this.realtime.changed(t.instituteId, 'fees', 'updated', id);
    await this.audit.log(t.instituteId, actor.id, `DISCOUNT_${status}`, 'discountRequest', id, { amount: updated?.amount, studentId: updated?.studentId });
    if (updated) {
      const parents = await activeParentIds(this.prisma, t.instituteId, updated.studentId);
      const approved = status === DiscountStatus.APPROVED;
      await this.notifications.notify(
        [updated.studentId, ...parents], t.instituteId,
        approved ? 'Fee discount approved' : 'Fee discount not approved',
        approved
          ? `A discount of ₹${updated.amount} has been applied to your fees.`
          : `The discount request of ₹${updated.amount} was not approved. Please contact the institute office.`,
        '/app/fees', 'DISCOUNT',
      );
      if (updated.requestedById && updated.requestedById !== actor.id) {
        await this.notifications.notify(
          [updated.requestedById], t.instituteId,
          approved ? 'Discount request approved' : 'Discount request rejected',
          `Your discount request of ₹${updated.amount} was ${approved ? 'approved' : 'rejected'}.`,
          '/app/fees', 'DISCOUNT',
        );
      }
    }
    return updated;
  }

  async remind(t: TenantContext, actor: RequestUser, installmentId: string) {
    const cutoff = new Date(Date.now() - REMINDER_COOLDOWN_MS);
    // Atomic cooldown claim: one reminder per installment per 24h.
    const claimed = await this.prisma.feeInstallment.updateMany({
      where: {
        id: installmentId, instituteId: t.instituteId,
        status: { in: ['PENDING', 'PARTIALLY_PAID', 'OVERDUE'] },
        OR: [{ lastReminderAt: null }, { lastReminderAt: { lt: cutoff } }],
      },
      data: { lastReminderAt: new Date() },
    });
    if (claimed.count === 0) {
      const inst = await this.prisma.feeInstallment.findFirst({ where: { id: installmentId, instituteId: t.instituteId } });
      if (!inst) throw new NotFoundException('Installment not found');
      if (installmentBalance(inst) <= 0) throw new BadRequestException('Installment is already fully paid');
      throw new HttpException(
        'A reminder was already sent for this installment in the last 24 hours',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const inst = await this.prisma.feeInstallment.findFirst({ where: { id: installmentId, instituteId: t.instituteId } });
    if (!inst) throw new NotFoundException('Installment not found');
    const balance = installmentBalance(inst);
    const parents = await activeParentIds(this.prisma, t.instituteId, inst.studentId);
    await this.notifications.notify([inst.studentId, ...parents], t.instituteId, 'Fee reminder', `₹${balance} due by ${inst.dueDate.toDateString()}`, '/app/fees', 'FEE');
    const targets = await this.prisma.user.findMany({ where: { id: { in: [inst.studentId, ...parents] } } });
    for (const u of targets) {
      await this.mail.sendGeneric(u.email, 'Fee payment reminder', `₹${balance} is due by ${inst.dueDate.toDateString()}.`);
    }
    await this.audit.log(t.instituteId, actor.id, 'REMIND', 'feeInstallment', installmentId, { amount: balance });
    return { message: 'Reminder sent' };
  }

  /** Late-fee policy (chunk 5): readable by fee staff, editable Owner/Admin. */
  async lateFeePolicy(t: TenantContext) {
    const inst = await this.prisma.institute.findUnique({
      where: { id: t.instituteId },
      select: { lateFeeEnabled: true, lateFeeGraceDays: true, lateFeeType: true, lateFeeValue: true },
    });
    if (!inst) throw new NotFoundException('Institute not found');
    return policyOf(inst);
  }

  async updateLateFeePolicy(t: TenantContext, actor: RequestUser, dto: LateFeePolicyDto) {
    const current = await this.lateFeePolicy(t);
    const next = {
      enabled: dto.enabled ?? current.enabled,
      graceDays: dto.graceDays ?? current.graceDays,
      type: dto.type ?? current.type,
      value: dto.value ?? current.value,
    };
    if (next.type === 'PERCENT' && next.value > 100) {
      throw new BadRequestException('Percentage late fee cannot exceed 100% per month');
    }
    if (next.enabled && next.value <= 0) {
      throw new BadRequestException('Set a late-fee amount/percentage before enabling late fee');
    }
    await this.prisma.institute.update({
      where: { id: t.instituteId },
      data: {
        lateFeeEnabled: next.enabled, lateFeeGraceDays: next.graceDays,
        lateFeeType: next.type, lateFeeValue: next.value,
      },
    });
    await this.audit.log(t.instituteId, actor.id, 'UPDATE', 'lateFeePolicy', t.instituteId, {
      before: current, after: next,
    });
    // Apply immediately so staff see the effect without waiting for the
    // hourly job. Accrual only raises charges; disabling/softening the
    // policy never silently removes an already-accrued fee (waive it).
    const accrued = next.enabled ? await accrueLateFees(this.prisma, new Date(), t.instituteId) : 0;
    this.realtime.changed(t.instituteId, 'fees', 'updated', t.instituteId);
    return { ...next, accruedInstallments: accrued };
  }

  /** Waive (part of) an accrued late fee — Owner/Admin, reason + audit. */
  async waiveLateFee(t: TenantContext, actor: RequestUser, installmentId: string, dto: WaiveLateFeeDto) {
    if (!dto.reason || dto.reason.trim().length < 3) {
      throw new BadRequestException('Give a short reason for waiving the late fee');
    }
    const inst = await this.prisma.feeInstallment.findFirst({
      where: { id: installmentId, instituteId: t.instituteId },
    });
    if (!inst) throw new NotFoundException('Installment not found');
    const net = lateFeeNet(inst);
    if (net <= 0) throw new BadRequestException('This instalment has no late fee to waive');
    const waive = dto.amount ?? net;
    if (waive > net) throw new BadRequestException(`Waiver exceeds the late fee of ₹${net}`);
    const lateFeeWaived = (inst.lateFeeWaived ?? 0) + waive;
    const updated = await this.prisma.feeInstallment.update({
      where: { id: installmentId },
      data: {
        lateFeeWaived, lateFeeWaiveReason: dto.reason.trim(), version: { increment: 1 },
        status: inst.paidAmount >= inst.amount + Math.max(0, (inst.lateFeeAmount ?? 0) - lateFeeWaived)
          ? 'PAID' : inst.status,
      },
    });
    this.realtime.changed(t.instituteId, 'fees', 'updated', installmentId);
    await this.audit.log(t.instituteId, actor.id, 'WAIVE_LATE_FEE', 'feeInstallment', installmentId, {
      amount: waive, reason: dto.reason.trim(), studentId: inst.studentId,
      before: { lateFeeWaived: inst.lateFeeWaived ?? 0 }, after: { lateFeeWaived },
    });
    const parents = await activeParentIds(this.prisma, t.instituteId, inst.studentId);
    await this.notifications.notify(
      [inst.studentId, ...parents], t.instituteId,
      'Late fee waived', `A late fee of ₹${waive} on your instalment has been waived.`,
      '/app/fees', 'FEE',
    );
    const [enriched] = await this.enrich([updated]);
    return enriched;
  }

  async createFeeOrder(t: TenantContext, user: RequestUser, installmentId: string) {
    const rzp = assertRazorpayConfigured();
    const inst = await this.prisma.feeInstallment.findFirst({ where: { id: installmentId, instituteId: t.instituteId } });
    if (!inst) throw new NotFoundException('Installment not found');
    await assertFeeStudentVisible(this.prisma, user, t, inst.studentId);
    const balance = installmentBalance(inst);
    if (balance <= 0) throw new BadRequestException('Installment is already fully paid');
    const order = await rzp.orders.create({
      amount: balance * 100, currency: 'INR',
      receipt: `fee_${installmentId.slice(0, 12)}`,
      notes: { instituteId: t.instituteId, installmentId, studentId: inst.studentId },
    });
    // Server-side binding record: verify/webhook trust THIS row, never the client.
    await this.prisma.paymentOrder.create({
      data: {
        instituteId: t.instituteId, purpose: 'FEE', installmentId, studentId: inst.studentId,
        amount: balance, currency: 'INR', razorpayOrderId: order.id, status: 'CREATED',
      },
    });
    return { mock: false, orderId: order.id, amount: balance, currency: 'INR', keyId: process.env.RAZORPAY_KEY_ID, installmentId };
  }

  async verifyFeePayment(t: TenantContext, user: RequestUser, dto: VerifyPaymentDto) {
    assertRazorpayConfigured();
    const { orderId, paymentId, signature } = requireVerifyFields(dto);
    const secret = process.env.RAZORPAY_KEY_SECRET!;
    if (!verifyRazorpaySignature(orderId, paymentId, signature, secret)) {
      throw new BadRequestException('Payment signature verification failed');
    }
    const order = await this.prisma.paymentOrder.findUnique({ where: { razorpayOrderId: orderId } });
    if (!order || order.purpose !== 'FEE' || order.instituteId !== t.instituteId || !order.installmentId) {
      throw new NotFoundException('Payment order not found for this institute');
    }
    if (dto.installmentId && dto.installmentId !== order.installmentId) {
      throw new BadRequestException('Payment order does not belong to this installment');
    }
    if (dto.amount !== undefined && dto.amount !== order.amount) {
      throw new BadRequestException('Amount does not match the payment order');
    }
    await assertFeeStudentVisible(this.prisma, user, t, order.studentId ?? '');
    if (order.status === 'PAID') {
      // Idempotent replay of the SAME payment: return the original receipt, credit nothing again.
      if (order.razorpayPaymentId === paymentId) {
        const payment = await this.prisma.payment.findUnique({ where: { razorpayPaymentId: paymentId } });
        if (payment) return { payment, receiptNumber: payment.receiptNo, idempotent: true };
      }
      throw new ConflictException('This payment order has already been processed');
    }
    if (order.status !== 'CREATED') throw new ConflictException('This payment order is no longer payable');
    const existingPayment = await this.prisma.payment.findUnique({ where: { razorpayPaymentId: paymentId } });
    if (existingPayment) throw new ConflictException('This payment has already been used');
    return this.collect(
      t, user, order.installmentId,
      { amount: order.amount, method: PaymentMethod.ONLINE },
      { razorpayOrderId: orderId, razorpayPaymentId: paymentId, paymentOrderId: order.id },
    );
  }
}

@Injectable()
export class BillingService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private audit: AuditService,
    private fees: FeesService,
  ) {}
  price() {
    const p = Number(process.env.PRO_PLAN_PRICE_INR || 1999);
    return Number.isFinite(p) && p > 0 ? Math.round(p) : 1999;
  }

  async current(t: TenantContext) {
    const inst = await this.prisma.institute.findUnique({ where: { id: t.instituteId } });
    if (!inst) throw new NotFoundException('Institute not found');
    let plan: string = inst.plan;
    if (plan === 'PRO' && inst.planExpiresAt && inst.planExpiresAt < new Date()) {
      await this.prisma.institute.update({ where: { id: inst.id }, data: { plan: 'FREE' } });
      plan = 'FREE';
    }
    const students = await this.prisma.membership.count({ where: { instituteId: inst.id, role: 'STUDENT', status: 'ACTIVE' } });
    const subscriptions = await this.prisma.instituteSubscription.findMany({
      where: { instituteId: inst.id }, orderBy: { createdAt: 'desc' }, take: 10,
    });
    return {
      plan, planExpiresAt: inst.planExpiresAt, priceInr: this.price(), currency: 'INR',
      studentCount: students, studentLimit: plan === 'FREE' ? 50 : null, subscriptions,
      razorpayConfigured: !!razorpayClient(),
    };
  }

  /** Billing upgrade is OWNER-only (PLAN-16 policy), enforced here as well as by @Roles. */
  private assertOwner(t: TenantContext) {
    if (t.role !== Role.OWNER) throw new ForbiddenException('Only the institute owner can manage billing');
  }

  async upgradeOrder(t: TenantContext) {
    this.assertOwner(t);
    const rzp = assertRazorpayConfigured();
    const amount = this.price();
    const order = await rzp.orders.create({
      amount: amount * 100, currency: 'INR',
      receipt: `pro_${t.instituteId.slice(0, 12)}`,
      notes: { instituteId: t.instituteId, purpose: 'PRO_UPGRADE' },
    });
    await this.prisma.$transaction([
      this.prisma.paymentOrder.create({
        data: {
          instituteId: t.instituteId, purpose: 'BILLING', amount, currency: 'INR',
          razorpayOrderId: order.id, status: 'CREATED',
        },
      }),
      this.prisma.instituteSubscription.create({
        data: { instituteId: t.instituteId, plan: 'PRO', amount, status: 'PENDING', razorpayOrderId: order.id },
      }),
    ]);
    return { mock: false, orderId: order.id, amount, currency: 'INR', keyId: process.env.RAZORPAY_KEY_ID };
  }

  /**
   * Activate/extend Pro from a bound PaymentOrder. The conditional
   * CREATED -> PAID claim inside the transaction makes verify + webhook +
   * replay races extend the plan exactly once per paid order.
   */
  private async activateProFromOrder(orderId: string, paymentId: string) {
    const out = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.paymentOrder.updateMany({
        where: { id: orderId, purpose: 'BILLING', status: 'CREATED' },
        data: { status: 'PAID', razorpayPaymentId: paymentId },
      });
      const order = await tx.paymentOrder.findUnique({ where: { id: orderId } });
      if (!order) throw new NotFoundException('Payment order not found');
      if (claimed.count === 0) {
        if (order.status === 'PAID' && order.razorpayPaymentId === paymentId) {
          const inst = await tx.institute.findUnique({ where: { id: order.instituteId } });
          return { plan: inst?.plan ?? 'PRO', planExpiresAt: inst?.planExpiresAt ?? null, instituteId: order.instituteId, idempotent: true };
        }
        throw new ConflictException('This payment order has already been processed');
      }
      await tx.$queryRaw`SELECT id FROM "Institute" WHERE id = ${order.instituteId} FOR UPDATE`;
      const inst = await tx.institute.findUnique({ where: { id: order.instituteId } });
      if (!inst) throw new NotFoundException('Institute not found');
      const base = inst.plan === 'PRO' && inst.planExpiresAt && inst.planExpiresAt > new Date()
        ? inst.planExpiresAt.getTime() : Date.now();
      const expiresAt = new Date(base + 30 * 24 * 3600 * 1000);
      await tx.institute.update({ where: { id: inst.id }, data: { plan: 'PRO', planExpiresAt: expiresAt } });
      const sub = await tx.instituteSubscription.updateMany({
        where: { instituteId: inst.id, razorpayOrderId: order.razorpayOrderId, status: 'PENDING' },
        data: { status: 'ACTIVE', razorpayPaymentId: paymentId, startsAt: new Date(), expiresAt },
      });
      if (sub.count === 0) {
        await tx.instituteSubscription.create({
          data: {
            instituteId: inst.id, plan: 'PRO', amount: order.amount, status: 'ACTIVE',
            razorpayOrderId: order.razorpayOrderId, razorpayPaymentId: paymentId, expiresAt,
          },
        });
      }
      return { plan: 'PRO', planExpiresAt: expiresAt, instituteId: inst.id, idempotent: false };
    }).catch((e) => {
      if (isUniqueViolation(e)) throw new ConflictException('This payment has already been used');
      throw e;
    });
    this.realtime.changed(out.instituteId, 'billing', 'updated', out.instituteId);
    return { plan: out.plan, planExpiresAt: out.planExpiresAt, idempotent: out.idempotent };
  }

  async verify(t: TenantContext, actor: RequestUser, dto: VerifyPaymentDto) {
    this.assertOwner(t);
    assertRazorpayConfigured();
    const { orderId, paymentId, signature } = requireVerifyFields(dto);
    const secret = process.env.RAZORPAY_KEY_SECRET!;
    if (!verifyRazorpaySignature(orderId, paymentId, signature, secret)) {
      throw new BadRequestException('Payment signature verification failed');
    }
    const order = await this.prisma.paymentOrder.findUnique({ where: { razorpayOrderId: orderId } });
    if (!order || order.purpose !== 'BILLING' || order.instituteId !== t.instituteId) {
      throw new NotFoundException('Payment order not found for this institute');
    }
    if (dto.amount !== undefined && dto.amount !== order.amount) {
      throw new BadRequestException('Amount does not match the payment order');
    }
    const usedElsewhere = await this.prisma.instituteSubscription.findUnique({
      where: { razorpayPaymentId: paymentId },
    });
    if (usedElsewhere && usedElsewhere.razorpayOrderId !== orderId) {
      throw new ConflictException('This payment has already been used');
    }
    const out = await this.activateProFromOrder(order.id, paymentId);
    if (!out.idempotent) await this.audit.log(t.instituteId, actor.id, 'UPGRADE', 'billing', t.instituteId, { plan: out.plan, amount: order.amount });
    return out;
  }

  async webhook(rawBody: Buffer | undefined, signature: string | undefined, body: any) {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) {
      // No secret configured = webhook cannot be trusted at all. Never process unsigned events.
      throw new ServiceUnavailableException('Payment webhook is not configured');
    }
    if (!rawBody || !signature) throw new BadRequestException('Missing webhook signature');
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    let ok = false;
    try { ok = timingSafeEqual(Buffer.from(expected), Buffer.from(signature)); } catch { ok = false; }
    if (!ok) throw new BadRequestException('Invalid webhook signature');

    let payload = body;
    try { payload = JSON.parse(rawBody.toString('utf8')); } catch { /* fall back to parsed body */ }
    const event = payload?.event;
    const payment = payload?.payload?.payment?.entity;
    if (!payment?.id || !payment?.order_id) return { received: true };

    if (event === 'payment.failed') {
      await this.prisma.paymentOrder.updateMany({
        where: { razorpayOrderId: payment.order_id, status: 'CREATED' },
        data: { status: 'FAILED' },
      });
      return { received: true };
    }
    if (event !== 'payment.captured' && event !== 'order.paid') return { received: true };

    // Bind strictly via the server-side order record; notes are never trusted.
    const order = await this.prisma.paymentOrder.findUnique({ where: { razorpayOrderId: payment.order_id } });
    if (!order) return { received: true, ignored: 'unknown order' };
    if (typeof payment.amount === 'number' && payment.amount !== order.amount * 100) {
      return { received: true, ignored: 'amount mismatch' };
    }
    if (order.status === 'PAID') return { received: true, idempotent: true };
    if (order.status !== 'CREATED') return { received: true, ignored: 'order not payable' };

    try {
      if (order.purpose === 'BILLING') {
        await this.activateProFromOrder(order.id, payment.id);
      } else if (order.purpose === 'FEE' && order.installmentId) {
        const tenant: TenantContext = { instituteId: order.instituteId, role: Role.OWNER, membershipId: null, plan: 'PRO' };
        const actor = { id: order.studentId ?? 'system', email: '', name: 'Online payment', isSuperAdmin: false } as RequestUser;
        await this.fees.collect(
          tenant, actor, order.installmentId,
          { amount: order.amount, method: PaymentMethod.ONLINE },
          { razorpayOrderId: order.razorpayOrderId, razorpayPaymentId: payment.id, paymentOrderId: order.id },
        );
      }
    } catch (e) {
      // A concurrent verify may have won the claim; that is success, not an error to retry.
      if (e instanceof ConflictException) return { received: true, idempotent: true };
      throw e;
    }
    return { received: true };
  }
}

@ApiTags('fees')
@ApiBearerAuth()
@Controller('fees')
export class FeesController {
  constructor(private svc: FeesService) {}
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.STUDENT, Role.PARENT) @Get('installments') installments(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('status') s?: string, @Query('studentId') sid?: string, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.installments(t, u, s, sid, l, o, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.STUDENT, Role.PARENT) @Get('dues') dues(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser) { return this.svc.dues(t, u); }
  @Roles(Role.OWNER, Role.ADMIN) @Patch('installments/:id')
  adjust(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: AdjustInstallmentDto) { return this.svc.adjustInstallment(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Post('installments/:id/collect')
  collect(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: CollectDto) { return this.svc.collect(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.STUDENT, Role.PARENT) @Get('payments') payments(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser) { return this.svc.payments(t, u); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.STUDENT, Role.PARENT) @Get('receipts/:paymentId') receipt(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('paymentId') id: string) { return this.svc.receipt(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Get('discount-requests') listDiscounts(@Tenant() t: TenantContext) { return this.svc.listDiscounts(t); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Post('discount-requests')
  createDiscount(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: DiscountDto) { return this.svc.createDiscount(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN) @Patch('discount-requests/:id')
  decide(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: DiscountDto) {
    if (!d.status) throw new BadRequestException('status is required');
    return this.svc.decideDiscount(t, u, id, d.status);
  }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Get('late-fee-policy')
  lateFeePolicy(@Tenant() t: TenantContext) { return this.svc.lateFeePolicy(t); }
  @Roles(Role.OWNER, Role.ADMIN) @Patch('late-fee-policy')
  updateLateFeePolicy(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: LateFeePolicyDto) { return this.svc.updateLateFeePolicy(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN) @Post('installments/:id/waive-late-fee')
  waiveLateFee(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: WaiveLateFeeDto) { return this.svc.waiveLateFee(t, u, id, d); }
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Post('remind/:installmentId')
  remind(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('installmentId') id: string) { return this.svc.remind(t, u, id); }
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.STUDENT, Role.PARENT)
  @Post('installments/:id/order') order(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.createFeeOrder(t, u, id); }
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.STUDENT, Role.PARENT)
  @Post('verify-payment') verify(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: VerifyPaymentDto) { return this.svc.verifyFeePayment(t, u, d); }
}

@ApiTags('billing')
@ApiBearerAuth()
@Controller('billing')
export class BillingController {
  constructor(private svc: BillingService) {}
  @Roles(Role.OWNER, Role.ADMIN) @Get('current') current(@Tenant() t: TenantContext) { return this.svc.current(t); }
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Roles(Role.OWNER) @Post('upgrade/order') order(@Tenant() t: TenantContext) { return this.svc.upgradeOrder(t); }
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Roles(Role.OWNER) @Post('verify') verify(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: VerifyPaymentDto) { return this.svc.verify(t, u, d); }
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Public() @Post('webhook')
  webhook(@Req() req: any, @Headers('x-razorpay-signature') sig: string, @Body() body: any) {
    return this.svc.webhook(req.rawBody, sig, body);
  }
}

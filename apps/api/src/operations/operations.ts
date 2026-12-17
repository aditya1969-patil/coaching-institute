import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException,
  Get, HttpException, HttpStatus, Injectable, NotFoundException, Param, Patch, Post,
  Query, Req, Res, UnauthorizedException, UploadedFile, UseGuards, UseInterceptors,
  Headers,
} from '@nestjs/common';
import multer, { memoryStorage } from 'multer';
import { Observable } from 'rxjs';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { IsEnum, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { createHmac, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { v2 as cloudinary } from 'cloudinary';
import { attendancePercentage, feeDayStart, summarizeAttendance, feeDueCutoff, instituteCalendarDate, InstituteStatus, Plan, Role } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, NoTenant, Public, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { SuperAdminGuard } from '../common/guards';
import { dateRangeWhere, ListQuery, pagedResult, parsePaging, parseSort, searchOr, searchTerm } from '../common/list';
import { scopedBatchIds, visibleStudentIds } from '../common/scope';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService, auditSummary } from '../core/notifications.service';

const Trim = () =>
  Transform(({ value }: any) => (typeof value === 'string' ? value.trim() : value));
const PHONE_RE = /^\+?[0-9][0-9\s-]{6,14}$/;
export function assertPhone(phone?: string) {
  if (!phone) return;
  const digits = phone.replace(/\D/g, '');
  if (!PHONE_RE.test(phone) || digits.length < 7 || digits.length > 15) {
    throw new BadRequestException('phone must be a valid phone number');
  }
}
function page(limit?: string, offset?: string, def = 100, max = 100) {
  const l = limit === undefined ? def : Number(limit);
  const o = offset === undefined ? 0 : Number(offset);
  if (!Number.isInteger(l) || l < 1 || !Number.isInteger(o) || o < 0) {
    throw new BadRequestException('limit/offset must be positive integers');
  }
  return { take: Math.min(l, max), skip: Math.min(o, 100_000) };
}

export class VisitorDto {
  @IsOptional() @Trim() @IsString() @MaxLength(200) name?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(500) purpose?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(200) whomToMeet?: string;
  @IsOptional() @IsString() @MaxLength(64) checkedOutAt?: string;
}
export class PushSubscribeDto {
  @IsObject() subscription!: { endpoint: string; keys: Record<string, string> };
  @IsOptional() @Trim() @IsString() @MaxLength(64) instituteId?: string;
}
export class SuperAdminInstituteDto {
  @IsOptional() @IsEnum(Plan) plan?: Plan;
  @IsOptional() @IsEnum(InstituteStatus) status?: InstituteStatus;
}

@Injectable()
export class OperationsService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private audit: AuditService,
  ) {}

  // Visitors
  visitors(t: TenantContext, limit?: string, offset?: string) {
    return this.prisma.visitor.findMany({
      where: { instituteId: t.instituteId },
      orderBy: { checkedInAt: 'desc' },
      ...page(limit, offset, 200),
    });
  }
  async createVisitor(t: TenantContext, user: RequestUser, dto: VisitorDto) {
    if (!dto.name) throw new BadRequestException('name is required');
    assertPhone(dto.phone);
    const v = await this.prisma.visitor.create({
      data: { instituteId: t.instituteId, name: dto.name, phone: dto.phone || null, purpose: dto.purpose, whomToMeet: dto.whomToMeet },
    });
    this.realtime.changed(t.instituteId, 'visitors', 'created', v.id);
    await this.audit.log(t.instituteId, user.id, 'CREATE', 'visitor', v.id, { name: v.name, purpose: v.purpose });
    return v;
  }
  async updateVisitor(t: TenantContext, id: string, dto: VisitorDto) {
    const v = await this.prisma.visitor.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!v) throw new NotFoundException('Visitor not found');
    if (dto.name !== undefined && !dto.name) throw new BadRequestException('name must not be empty');
    assertPhone(dto.phone);
    // FORM-17: checkout must be a sane date — not in the future (2099),
    // not before check-in, not absurdly after it.
    const checkedOutAt = dto.checkedOutAt ? new Date(dto.checkedOutAt) : new Date();
    if (Number.isNaN(checkedOutAt.getTime())) throw new BadRequestException('Invalid checkedOutAt');
    if (checkedOutAt.getTime() > Date.now() + 5 * 60_000) {
      throw new BadRequestException('checkedOutAt cannot be in the future');
    }
    if (checkedOutAt.getTime() < v.checkedInAt.getTime()) {
      throw new BadRequestException('checkedOutAt cannot be before check-in');
    }
    if (checkedOutAt.getTime() > v.checkedInAt.getTime() + 30 * 24 * 3600 * 1000) {
      throw new BadRequestException('checkedOutAt is too far after check-in');
    }
    const updated = await this.prisma.visitor.update({
      where: { id },
      data: {
        name: dto.name, phone: dto.phone, purpose: dto.purpose, whomToMeet: dto.whomToMeet,
        checkedOutAt,
      },
    });
    this.realtime.changed(t.instituteId, 'visitors', 'updated', id);
    return updated;
  }

  // Notifications
  async notifications(instituteId: string | null, user: RequestUser, limit?: string, offset?: string) {
    const where = {
      userId: user.id,
      ...(instituteId ? { OR: [{ instituteId }, { instituteId: null }] } : {}),
    };
    const [rows, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, ...page(limit, offset) }),
      this.prisma.notification.count({ where: { ...where, isRead: false } }),
    ]);
    return { notifications: rows, unreadCount };
  }
  async markRead(instituteId: string | null, user: RequestUser, id: string) {
    const n = await this.prisma.notification.findFirst({ where: { id, userId: user.id } });
    if (!n) throw new NotFoundException('Notification not found');
    const updated = await this.prisma.notification.update({ where: { id }, data: { isRead: true } });
    if (instituteId) this.realtime.changed(instituteId, 'notifications', 'updated', id);
    return updated;
  }
  async markAllRead(instituteId: string | null, user: RequestUser) {
    await this.prisma.notification.updateMany({
      where: {
        userId: user.id, isRead: false,
        ...(instituteId ? { OR: [{ instituteId }, { instituteId: null }] } : {}),
      },
      data: { isRead: true },
    });
    if (instituteId) this.realtime.changed(instituteId, 'notifications', 'updated');
    return { message: 'All notifications marked read' };
  }

  // Reports (receptionist blocked at route level). PERF-03: every figure is
  // aggregated in the DB — no loading all payments/installments/attendance.
  async overview(t: TenantContext) {
    const now = new Date();
    // Month boundaries in the institute timezone (PR6 item 7), not server
    // local time: IST midnight is 18:30 UTC the previous day.
    const [iy, im] = instituteCalendarDate(now).split('-').map(Number);
    const IST_OFFSET_MS = 5.5 * 3600 * 1000;
    const monthStart = new Date(Date.UTC(iy, im - 1, 1) - IST_OFFSET_MS);
    const sixMonthsAgo = new Date(Date.UTC(iy, im - 6, 1) - IST_OFFSET_MS);
    const [
      totalAgg, monthAgg, monthlyRows, duesRows,
      students, teachers, batches, enquiries, attendanceGrouped, recentAdmissions,
    ] = await Promise.all([
      this.prisma.payment.aggregate({ where: { instituteId: t.instituteId }, _sum: { amount: true } }),
      this.prisma.payment.aggregate({
        where: { instituteId: t.instituteId, createdAt: { gte: monthStart } },
        _sum: { amount: true },
      }),
      this.prisma.$queryRaw<{ month: string; total: bigint }[]>`
        SELECT to_char("createdAt" AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS "month", SUM("amount") AS "total"
        FROM "Payment"
        WHERE "instituteId" = ${t.instituteId} AND "createdAt" >= ${sixMonthsAgo}
        GROUP BY 1 ORDER BY 1`,
      // Outstanding dues = balances due today or earlier only; future
      // installments count towards totalRemaining, never towards dues.
      // Overdue = balance > 0 and due date strictly before today (derived,
      // not the stale stored status).
      this.prisma.$queryRaw<{ dues: bigint | null; totalRemaining: bigint | null; overdue: bigint }[]>`
        SELECT
          SUM(CASE WHEN "dueDate" < ${feeDueCutoff(now)}
                   THEN GREATEST("amount" + "lateFeeAmount" - "lateFeeWaived" - "paidAmount", 0) ELSE 0 END) AS "dues",
          SUM(GREATEST("amount" + "lateFeeAmount" - "lateFeeWaived" - "paidAmount", 0)) AS "totalRemaining",
          COUNT(CASE WHEN "dueDate" < ${feeDayStart(now)}
                     AND "amount" + "lateFeeAmount" - "lateFeeWaived" > "paidAmount"
                     THEN 1 END) AS "overdue"
        FROM "FeeInstallment"
        WHERE "instituteId" = ${t.instituteId} AND "status"::text NOT IN ('PAID', 'WAIVED')`,
      this.prisma.membership.count({ where: { instituteId: t.instituteId, role: 'STUDENT', status: 'ACTIVE' } }),
      this.prisma.membership.count({ where: { instituteId: t.instituteId, role: 'TEACHER', status: 'ACTIVE' } }),
      this.prisma.batch.count({ where: { instituteId: t.instituteId, isActive: true } }),
      this.prisma.enquiry.count({ where: { instituteId: t.instituteId, status: 'NEW' } }),
      this.prisma.attendanceRecord.groupBy({
        by: ['status'], where: { instituteId: t.instituteId }, _count: true,
      }),
      this.prisma.membership.count({
        where: { instituteId: t.instituteId, role: 'STUDENT', createdAt: { gte: monthStart } },
      }),
    ]);
    const monthlyByKey = new Map(monthlyRows.map((r) => [r.month, Number(r.total)]));
    const monthly: { month: string; amount: number }[] = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(Date.UTC(iy, im - 1 - i, 1));
      const key = d.toISOString().slice(0, 7);
      monthly.push({
        month: d.toLocaleString('en-IN', { month: 'short', timeZone: 'UTC' }),
        amount: monthlyByKey.get(key) ?? 0,
      });
    }
    const attendanceCounts = summarizeAttendance(
      attendanceGrouped.map((g) => ({ status: g.status, count: g._count })),
    );
    const attendancePct = attendanceCounts.percentage;
    return {
      students, teachers, batches, newEnquiries: enquiries,
      admissionsThisMonth: recentAdmissions,
      totalCollected: totalAgg._sum.amount ?? 0,
      collectedThisMonth: monthAgg._sum.amount ?? 0,
      totalDues: Number(duesRows[0]?.dues ?? 0),
      totalRemaining: Number(duesRows[0]?.totalRemaining ?? 0),
      overdueInstallments: Number(duesRows[0]?.overdue ?? 0),
      attendancePercentage: attendancePct,
      attendancePercent: attendancePct,
      totalStudents: students,
      collectionsByMonth: monthly,
      monthlyCollections: monthly,
    };
  }

  /**
   * Full reports (PR7 features chunk 2). One role-scoped payload:
   *  - Owner/Admin: every section.
   *  - Receptionist: fees + enquiries/admissions + student strength only
   *    (no academics — same boundary as PR7).
   *  - Teacher: academics for own batches only, never fee figures.
   *  - Student/Parent: blocked at the route (no institute reports).
   * Date range is institute-calendar days (Asia/Kolkata); default is the
   * last 6 institute months including the current one. Figures reconcile
   * with the source pages: outstanding/dues use the PR3/PR6 derived
   * definitions, attendance % is null (never a fake 0/100) with no data.
   * Dues aging and strength are "as of today" snapshots, not range-bound.
   */
  async reports(t: TenantContext, user: RequestUser, q: { from?: string; to?: string } = {}) {
    if (![Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.TEACHER].includes(t.role)) {
      throw new ForbiddenException('You cannot view institute reports');
    }
    const IST_MS = 5.5 * 3600 * 1000;
    const dayRe = /^\d{4}-\d{2}-\d{2}$/;
    const today = instituteCalendarDate(new Date());
    const [ty, tm] = today.split('-').map(Number);
    const defFrom = new Date(Date.UTC(ty, tm - 6, 1)).toISOString().slice(0, 10);
    const from = q.from ?? defFrom;
    const to = q.to ?? today;
    if (!dayRe.test(from) || !dayRe.test(to)) {
      throw new BadRequestException('from/to must be YYYY-MM-DD dates');
    }
    const fromDay = new Date(`${from}T00:00:00.000Z`); // calendar-date fields
    const toDayExcl = new Date(new Date(`${to}T00:00:00.000Z`).getTime() + 864e5);
    if (Number.isNaN(fromDay.getTime()) || Number.isNaN(toDayExcl.getTime()) || fromDay >= toDayExcl) {
      throw new BadRequestException('from must be on or before to');
    }
    if (toDayExcl.getTime() - fromDay.getTime() > 732 * 864e5) {
      throw new BadRequestException('Report range cannot exceed 24 months');
    }
    // Instant fields (createdAt etc.): IST midnight = 18:30 UTC previous day.
    const fromAt = new Date(fromDay.getTime() - IST_MS);
    const toAt = new Date(toDayExcl.getTime() - IST_MS);
    const monthKey = (d: Date) => instituteCalendarDate(d).slice(0, 7);
    const monthLabel = (key: string) =>
      new Date(`${key}-01T00:00:00.000Z`).toLocaleString('en-IN', { month: 'short', year: '2-digit', timeZone: 'UTC' });
    const months: string[] = [];
    for (let cur = from.slice(0, 7); cur <= to.slice(0, 7);) {
      months.push(cur);
      const [y, m] = cur.split('-').map(Number);
      cur = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
    }
    const canFees = [Role.OWNER, Role.ADMIN, Role.RECEPTIONIST].includes(t.role);
    const canAcademics = [Role.OWNER, Role.ADMIN, Role.TEACHER].includes(t.role);
    const scope = t.role === Role.TEACHER ? await scopedBatchIds(this.prisma, user, t) : null;
    const batchWhere = scope ? { batchId: { in: scope } } : {};
    const out: Record<string, unknown> = {
      range: { from, to },
      role: t.role,
      sections: {
        fees: canFees, enquiries: canFees, strength: true, academics: canAcademics,
      },
    };

    // Shared lookups: courses, batches, enrollments (strength + attribution).
    const [courses, batches, enrollments, activeStudents] = await Promise.all([
      this.prisma.course.findMany({ where: { instituteId: t.instituteId }, select: { id: true, name: true } }),
      this.prisma.batch.findMany({
        where: { instituteId: t.instituteId, ...(scope ? { id: { in: scope } } : {}) },
        select: { id: true, name: true, courseId: true, isActive: true },
      }),
      this.prisma.enrollment.findMany({
        where: { instituteId: t.instituteId, ...(scope ? { batchId: { in: scope } } : {}) },
        select: { studentId: true, batchId: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.membership.findMany({
        where: { instituteId: t.instituteId, role: 'STUDENT', status: 'ACTIVE' },
        select: { userId: true },
      }),
    ]);
    const courseName = new Map(courses.map((c) => [c.id, c.name]));
    const batchById = new Map(batches.map((b) => [b.id, b]));
    const activeIds = new Set(activeStudents.map((s) => s.userId));
    // A student's primary batch = earliest enrollment (payment attribution
    // and per-batch strength never double-count a student).
    const primaryBatch = new Map<string, string>();
    for (const e of enrollments) if (!primaryBatch.has(e.studentId)) primaryBatch.set(e.studentId, e.batchId);

    // Student strength (snapshot): active students per course/batch.
    {
      const perBatch = new Map<string, number>();
      const perCourse = new Map<string, number>();
      let unassigned = 0;
      for (const id of activeIds) {
        const bid = primaryBatch.get(id);
        const batch = bid ? batchById.get(bid) : undefined;
        if (!batch) { if (!scope) unassigned += 1; continue; }
        perBatch.set(batch.id, (perBatch.get(batch.id) ?? 0) + 1);
        perCourse.set(batch.courseId, (perCourse.get(batch.courseId) ?? 0) + 1);
      }
      out.strength = {
        totalStudents: scope ? [...perBatch.values()].reduce((a, b) => a + b, 0) : activeIds.size,
        unassigned,
        byCourse: [...perCourse.entries()]
          .map(([id, students]) => ({ course: courseName.get(id) ?? 'Unknown course', students }))
          .sort((a, b) => b.students - a.students),
        byBatch: batches
          .map((b) => ({
            batch: b.name, course: courseName.get(b.courseId) ?? '',
            students: perBatch.get(b.id) ?? 0, isActive: b.isActive,
          }))
          .sort((a, b) => b.students - a.students),
      };
    }

    if (canFees) {
      const now = new Date();
      const [payments, installments, enquiries, admissions] = await Promise.all([
        this.prisma.payment.findMany({
          where: { instituteId: t.instituteId, createdAt: { gte: fromAt, lt: toAt } },
          select: {
            amount: true, method: true, createdAt: true, studentId: true,
            installment: { select: { courseId: true } },
          },
        }),
        this.prisma.feeInstallment.findMany({
          where: { instituteId: t.instituteId, status: { notIn: ['PAID', 'WAIVED'] as any } },
          select: { amount: true, paidAmount: true, dueDate: true, courseId: true, studentId: true, lateFeeAmount: true, lateFeeWaived: true },
        }),
        this.prisma.enquiry.findMany({
          where: { instituteId: t.instituteId, createdAt: { gte: fromAt, lt: toAt } },
          select: { status: true, source: true, courseId: true, createdAt: true },
        }),
        this.prisma.membership.findMany({
          where: { instituteId: t.instituteId, role: 'STUDENT', createdAt: { gte: fromAt, lt: toAt } },
          select: { createdAt: true },
        }),
      ]);
      const byMonth = new Map(months.map((m) => [m, 0]));
      const byCourse = new Map<string, number>();
      const byBatch = new Map<string, number>();
      const byMethod = new Map<string, number>();
      let collected = 0;
      for (const p of payments) {
        collected += p.amount;
        const mk = monthKey(p.createdAt);
        if (byMonth.has(mk)) byMonth.set(mk, (byMonth.get(mk) ?? 0) + p.amount);
        const cName = p.installment?.courseId ? courseName.get(p.installment.courseId) : undefined;
        byCourse.set(cName ?? 'No course', (byCourse.get(cName ?? 'No course') ?? 0) + p.amount);
        const bid = primaryBatch.get(p.studentId);
        const bName = bid ? batchById.get(bid)?.name : undefined;
        byBatch.set(bName ?? 'Unassigned', (byBatch.get(bName ?? 'Unassigned') ?? 0) + p.amount);
        byMethod.set(p.method, (byMethod.get(p.method) ?? 0) + p.amount);
      }
      // Dues aging (snapshot, derived status — PR3/PR6 definitions):
      // outstanding = due today or earlier; future stays separate.
      const dayStart = feeDayStart(now).getTime();
      const dueCutoff = feeDueCutoff(now).getTime();
      const aging = [
        { bucket: 'Due today', amount: 0, count: 0 },
        { bucket: 'Overdue 1–30 days', amount: 0, count: 0 },
        { bucket: 'Overdue 31–60 days', amount: 0, count: 0 },
        { bucket: 'Overdue 61–90 days', amount: 0, count: 0 },
        { bucket: 'Overdue 90+ days', amount: 0, count: 0 },
        { bucket: 'Future installments', amount: 0, count: 0 },
      ];
      let outstanding = 0;
      let totalRemaining = 0;
      const duesByCourse = new Map<string, number>();
      for (const i of installments) {
        const balance = Math.max(0, i.amount + (i.lateFeeAmount ?? 0) - (i.lateFeeWaived ?? 0) - i.paidAmount);
        if (balance <= 0) continue;
        totalRemaining += balance;
        const due = new Date(i.dueDate).getTime();
        let idx: number;
        if (due >= dueCutoff) idx = 5;
        else if (due >= dayStart) idx = 0;
        else {
          const days = Math.floor((dayStart - due) / 864e5);
          idx = days <= 30 ? 1 : days <= 60 ? 2 : days <= 90 ? 3 : 4;
        }
        aging[idx].amount += balance;
        aging[idx].count += 1;
        if (idx < 5) {
          outstanding += balance;
          const cName = i.courseId ? courseName.get(i.courseId) : undefined;
          duesByCourse.set(cName ?? 'No course', (duesByCourse.get(cName ?? 'No course') ?? 0) + balance);
        }
      }
      out.fees = {
        collectedInRange: collected,
        paymentsInRange: payments.length,
        outstanding,
        totalRemaining,
        collectionsByMonth: months.map((m) => ({ month: monthLabel(m), amount: byMonth.get(m) ?? 0 })),
        collectionsByCourse: [...byCourse.entries()].map(([course, amount]) => ({ course, amount })).sort((a, b) => b.amount - a.amount),
        collectionsByBatch: [...byBatch.entries()].map(([batch, amount]) => ({ batch, amount })).sort((a, b) => b.amount - a.amount),
        collectionsByMethod: [...byMethod.entries()].map(([method, amount]) => ({ method, amount })).sort((a, b) => b.amount - a.amount),
        duesAging: aging,
        duesByCourse: [...duesByCourse.entries()].map(([course, amount]) => ({ course, amount })).sort((a, b) => b.amount - a.amount),
      };
      const byStatus = new Map<string, number>();
      const bySource = new Map<string, { total: number; converted: number }>();
      const admByMonth = new Map(months.map((m) => [m, 0]));
      for (const e of enquiries) {
        byStatus.set(e.status, (byStatus.get(e.status) ?? 0) + 1);
        const src = e.source?.trim() || 'Not recorded';
        const cur = bySource.get(src) ?? { total: 0, converted: 0 };
        cur.total += 1;
        if (e.status === 'CONVERTED') cur.converted += 1;
        bySource.set(src, cur);
      }
      for (const a of admissions) {
        const mk = monthKey(a.createdAt);
        if (admByMonth.has(mk)) admByMonth.set(mk, (admByMonth.get(mk) ?? 0) + 1);
      }
      const converted = byStatus.get('CONVERTED') ?? 0;
      out.enquiries = {
        totalInRange: enquiries.length,
        converted,
        conversionPercent: enquiries.length ? Math.round((converted / enquiries.length) * 100) : null,
        admissionsInRange: admissions.length,
        admissionsByMonth: months.map((m) => ({ month: monthLabel(m), admissions: admByMonth.get(m) ?? 0 })),
        byStatus: [...byStatus.entries()].map(([status, count]) => ({ status, count })),
        bySource: [...bySource.entries()]
          .map(([source, v]) => ({
            source, total: v.total, converted: v.converted,
            conversionPercent: v.total ? Math.round((v.converted / v.total) * 100) : null,
          }))
          .sort((a, b) => b.total - a.total),
      };
    }

    if (canAcademics) {
      const [records, attempts, homework, submissions] = await Promise.all([
        this.prisma.attendanceRecord.findMany({
          where: {
            instituteId: t.instituteId,
            session: { ...batchWhere, date: { gte: fromDay, lt: toDayExcl } },
          },
          select: {
            studentId: true, status: true,
            session: { select: { batchId: true, date: true } },
          },
        }),
        this.prisma.testAttempt.findMany({
          where: {
            instituteId: t.instituteId, submittedAt: { gte: fromAt, lt: toAt },
            ...(scope ? { test: { batchId: { in: scope } } } : {}),
          },
          select: {
            studentId: true, score: true, maxScore: true,
            test: { select: { id: true, title: true, batchId: true } },
          },
        }),
        this.prisma.homework.findMany({
          where: {
            instituteId: t.instituteId, deletedAt: null, ...batchWhere,
            createdAt: { gte: fromAt, lt: toAt },
          },
          select: { id: true, batchId: true },
        }),
        this.prisma.homeworkSubmission.findMany({
          where: { instituteId: t.instituteId, submittedAt: { gte: fromAt, lt: toAt } },
          select: { homeworkId: true, studentId: true, marks: true },
        }),
      ]);
      // Attendance: PRESENT+LATE present; LEAVE/HOLIDAY excluded from the
      // denominator (summarizeAttendance definition, PR7 chunk 4).
      const tally = () => ({ total: 0, present: 0, leave: 0 });
      const attAll = tally();
      const attBatch = new Map<string, ReturnType<typeof tally>>();
      const attStudent = new Map<string, ReturnType<typeof tally>>();
      const attMonth = new Map(months.map((m) => [m, tally()]));
      for (const r of records) {
        const isLeave = r.status === 'LEAVE';
        const present = r.status === 'PRESENT' || r.status === 'LATE' ? 1 : 0;
        for (const bucket of [attAll,
          attBatch.get(r.session.batchId) ?? attBatch.set(r.session.batchId, tally()).get(r.session.batchId)!,
          attStudent.get(r.studentId) ?? attStudent.set(r.studentId, tally()).get(r.studentId)!]) {
          if (isLeave) bucket.leave += 1;
          else { bucket.total += 1; bucket.present += present; }
        }
        const mk = new Date(r.session.date).toISOString().slice(0, 7);
        const mb = attMonth.get(mk);
        if (mb) {
          if (isLeave) mb.leave += 1;
          else { mb.total += 1; mb.present += present; }
        }
      }
      const pct = (b: { total: number; present: number }) => attendancePercentage(b.total, b.present);
      const studentIds = [...new Set([
        ...attStudent.keys(), ...attempts.map((a) => a.studentId),
      ])];
      const users = studentIds.length
        ? await this.prisma.user.findMany({ where: { id: { in: studentIds } }, select: { id: true, name: true } })
        : [];
      const nameOf = new Map(users.map((u) => [u.id, u.name]));
      const studentAtt = [...attStudent.entries()]
        .map(([id, b]) => ({
          student: nameOf.get(id) ?? 'Unknown', total: b.total, present: b.present,
          percent: pct(b),
          batch: batchById.get(primaryBatch.get(id) ?? '')?.name ?? '',
        }))
        .sort((a, b) => (a.percent ?? 101) - (b.percent ?? 101));
      // Tests: batch averages + top/bottom students by average %.
      const testBatch = new Map<string, { attempts: number; pctSum: number }>();
      const testStudent = new Map<string, { attempts: number; pctSum: number }>();
      let scoredAttempts = 0;
      let pctTotal = 0;
      for (const a of attempts) {
        if (a.score === null || !a.maxScore) continue;
        const p = (a.score / a.maxScore) * 100;
        scoredAttempts += 1; pctTotal += p;
        const bKey = a.test.batchId ?? 'institute';
        const bb = testBatch.get(bKey) ?? { attempts: 0, pctSum: 0 };
        bb.attempts += 1; bb.pctSum += p; testBatch.set(bKey, bb);
        const sb = testStudent.get(a.studentId) ?? { attempts: 0, pctSum: 0 };
        sb.attempts += 1; sb.pctSum += p; testStudent.set(a.studentId, sb);
      }
      const studentTests = [...testStudent.entries()]
        .map(([id, v]) => ({
          student: nameOf.get(id) ?? 'Unknown', attempts: v.attempts,
          averagePercent: Math.round(v.pctSum / v.attempts),
        }))
        .sort((a, b) => b.averagePercent - a.averagePercent);
      // Homework completion: submissions against expected (batch strength;
      // institute-wide homework expects every active student).
      const hwIds = new Set(homework.map((h) => h.id));
      const subsInRange = submissions.filter((s) => hwIds.has(s.homeworkId));
      const batchStrength = new Map<string, number>();
      for (const id of activeIds) {
        const bid = primaryBatch.get(id);
        if (bid) batchStrength.set(bid, (batchStrength.get(bid) ?? 0) + 1);
      }
      let expected = 0;
      const hwBatch = new Map<string, { assigned: number; expected: number; submitted: number }>();
      for (const h of homework) {
        const exp = h.batchId ? (batchStrength.get(h.batchId) ?? 0) : activeIds.size;
        expected += exp;
        const key = h.batchId ?? 'institute';
        const cur = hwBatch.get(key) ?? { assigned: 0, expected: 0, submitted: 0 };
        cur.assigned += 1; cur.expected += exp; hwBatch.set(key, cur);
      }
      const hwBatchOf = new Map(homework.map((h) => [h.id, h.batchId ?? 'institute']));
      for (const s of subsInRange) {
        const cur = hwBatch.get(hwBatchOf.get(s.homeworkId) ?? 'institute');
        if (cur) cur.submitted += 1;
      }
      out.academics = {
        attendance: {
          percent: pct(attAll), total: attAll.total, present: attAll.present, leave: attAll.leave,
          byBatch: [...attBatch.entries()].map(([id, b]) => ({
            batch: batchById.get(id)?.name ?? 'Unknown batch',
            total: b.total, present: b.present, leave: b.leave, percent: pct(b),
          })).sort((a, b) => (a.percent ?? 101) - (b.percent ?? 101)),
          byMonth: months.map((m) => ({
            month: monthLabel(m), percent: pct(attMonth.get(m)!), total: attMonth.get(m)!.total,
          })),
          lowestStudents: studentAtt.slice(0, 10),
        },
        tests: {
          attempts: attempts.length,
          scoredAttempts,
          averagePercent: scoredAttempts ? Math.round(pctTotal / scoredAttempts) : null,
          byBatch: [...testBatch.entries()].map(([id, v]) => ({
            batch: id === 'institute' ? 'Institute-wide tests' : batchById.get(id)?.name ?? 'Unknown batch',
            attempts: v.attempts, averagePercent: Math.round(v.pctSum / v.attempts),
          })).sort((a, b) => b.averagePercent - a.averagePercent),
          topStudents: studentTests.slice(0, 5),
          bottomStudents: studentTests.slice(-5).reverse(),
        },
        homework: {
          assigned: homework.length,
          submitted: subsInRange.length,
          expected,
          completionPercent: expected ? Math.min(100, Math.round((subsInRange.length / expected) * 100)) : null,
          graded: subsInRange.filter((s) => s.marks !== null).length,
          byBatch: [...hwBatch.entries()].map(([id, v]) => ({
            batch: id === 'institute' ? 'Institute-wide' : batchById.get(id)?.name ?? 'Unknown batch',
            assigned: v.assigned, expected: v.expected, submitted: v.submitted,
            completionPercent: v.expected ? Math.min(100, Math.round((v.submitted / v.expected) * 100)) : null,
          })),
        },
      };
    }
    return out;
  }

  /**
   * CSV export (PR7 features chunk 1). Types: students, fees (payments),
   * dues (installments with balance), enquiries, attendance, members.
   * Filters mirror the list pages (search/status/batch/course/date) and
   * role scoping is enforced here, not just in the UI: a teacher exports
   * only own-batch students/attendance and never fee figures; enquiries
   * and fees are front-desk/admin data.
   */
  async exportCsv(
    t: TenantContext, user: RequestUser, type: string,
    q: { search?: string; status?: string; batchId?: string; courseId?: string; role?: string; from?: string; to?: string } = {},
  ): Promise<string> {
    const CAP = 10_000;
    // Report-section CSVs (chunk 2): same numbers as GET /reports/full,
    // same role scoping because they are built from reports() itself.
    if (type.startsWith('report-')) {
      const r: any = await this.reports(t, user, { from: q.from, to: q.to });
      const need = (section: unknown) => {
        if (!section) throw new ForbiddenException('You cannot export this report');
        return section as any;
      };
      switch (type) {
        case 'report-fees-monthly':
          return toSafeCsv(need(r.fees).collectionsByMonth, ['month', 'amount']);
        case 'report-fees-course':
          return toSafeCsv(need(r.fees).collectionsByCourse, ['course', 'amount']);
        case 'report-fees-batch':
          return toSafeCsv(need(r.fees).collectionsByBatch, ['batch', 'amount']);
        case 'report-dues-aging':
          return toSafeCsv(need(r.fees).duesAging, ['bucket', 'amount', 'count']);
        case 'report-enquiries-source':
          return toSafeCsv(need(r.enquiries).bySource, ['source', 'total', 'converted', 'conversionPercent']);
        case 'report-admissions-monthly':
          return toSafeCsv(need(r.enquiries).admissionsByMonth, ['month', 'admissions']);
        case 'report-strength-batch':
          return toSafeCsv(need(r.strength).byBatch, ['batch', 'course', 'students', 'isActive']);
        case 'report-attendance-batch':
          return toSafeCsv(need(r.academics).attendance.byBatch, ['batch', 'total', 'present', 'percent']);
        case 'report-attendance-monthly':
          return toSafeCsv(need(r.academics).attendance.byMonth, ['month', 'percent', 'total']);
        case 'report-tests-batch':
          return toSafeCsv(need(r.academics).tests.byBatch, ['batch', 'attempts', 'averagePercent']);
        case 'report-homework-batch':
          return toSafeCsv(need(r.academics).homework.byBatch, ['batch', 'assigned', 'expected', 'submitted', 'completionPercent']);
        default:
          throw new BadRequestException('Unknown report export type');
      }
    }
    const term = searchTerm(q.search);
    const userSearch = term
      ? { OR: [{ name: { contains: term, mode: 'insensitive' as const } }, { email: { contains: term, mode: 'insensitive' as const } }, { phone: { contains: term } }] }
      : undefined;
    if (type === 'students') {
      const visible = await visibleStudentIds(this.prisma, user, t);
      let ids = visible ?? undefined;
      if (q.batchId || q.courseId) {
        const enr = await this.prisma.enrollment.findMany({
          where: { instituteId: t.instituteId, ...(q.batchId ? { batchId: q.batchId } : {}), ...(q.courseId ? { batch: { courseId: q.courseId } } : {}) },
          select: { studentId: true },
        });
        const inScope = enr.map((e) => e.studentId);
        ids = ids ? ids.filter((id) => inScope.includes(id)) : inScope;
      }
      const members = await this.prisma.membership.findMany({
        where: {
          instituteId: t.instituteId, role: 'STUDENT',
          ...(q.status ? { status: q.status as any } : {}),
          ...(ids ? { userId: { in: ids } } : {}),
          ...(userSearch ? { user: userSearch } : {}),
        },
        include: { user: { select: { id: true, name: true, email: true, phone: true } } },
        orderBy: { createdAt: 'asc' }, take: CAP,
      });
      const enrollments = await this.prisma.enrollment.findMany({
        where: { instituteId: t.instituteId, studentId: { in: members.map((m) => m.userId) } },
        include: { batch: { select: { name: true, course: { select: { name: true } } } } },
      });
      const byStudent = new Map<string, { batches: string[]; courses: string[] }>();
      for (const e of enrollments) {
        const cur = byStudent.get(e.studentId) ?? { batches: [], courses: [] };
        cur.batches.push(e.batch.name);
        if (e.batch.course?.name && !cur.courses.includes(e.batch.course.name)) cur.courses.push(e.batch.course.name);
        byStudent.set(e.studentId, cur);
      }
      return toSafeCsv(members.map((m) => ({
        name: m.user.name, email: m.user.email, phone: m.user.phone ?? '', status: m.status,
        course: byStudent.get(m.userId)?.courses.join('; ') ?? '',
        batch: byStudent.get(m.userId)?.batches.join('; ') ?? '',
        joinedAt: m.createdAt.toISOString().slice(0, 10),
      })), ['name', 'email', 'phone', 'status', 'course', 'batch', 'joinedAt']);
    }
    if (type === 'members') {
      if (![Role.OWNER, Role.ADMIN, Role.TEACHER].includes(t.role)) {
        throw new ForbiddenException('You cannot export members');
      }
      const rows = await this.prisma.membership.findMany({
        where: {
          instituteId: t.instituteId,
          ...(q.role ? { role: q.role as any } : {}),
          ...(q.status ? { status: q.status as any } : {}),
          ...(userSearch ? { user: userSearch } : {}),
        },
        include: { user: { select: { id: true, name: true, email: true, phone: true } } },
        orderBy: { createdAt: 'asc' }, take: CAP,
      });
      const staff = ['OWNER', 'ADMIN', 'RECEPTIONIST', 'TEACHER'];
      return toSafeCsv(rows.map((m) => {
        // Same PII rule as the members list: teacher sees contact details
        // only for staff and themselves.
        const canSeePii = [Role.OWNER, Role.ADMIN].includes(t.role) || m.userId === user.id || staff.includes(m.role);
        return {
          name: m.user.name, email: canSeePii ? m.user.email : '', phone: canSeePii ? (m.user.phone ?? '') : '',
          role: m.role, status: m.status, joinedAt: m.createdAt.toISOString().slice(0, 10),
        };
      }), ['name', 'email', 'phone', 'role', 'status', 'joinedAt']);
    }
    if (type === 'enquiries') {
      if (![Role.OWNER, Role.ADMIN, Role.RECEPTIONIST].includes(t.role)) {
        throw new ForbiddenException('You cannot export enquiries');
      }
      const rows = await this.prisma.enquiry.findMany({
        where: {
          instituteId: t.instituteId,
          ...(q.status ? { status: q.status as any } : {}),
          ...(q.courseId ? { courseId: q.courseId } : {}),
          ...(dateRangeWhere('createdAt', q.from, q.to) ?? {}),
          ...(term ? { OR: searchOr(term, ['name', 'phone', 'email']) } : {}),
        },
        include: { course: { select: { name: true } } },
        orderBy: { createdAt: 'desc' }, take: CAP,
      });
      return toSafeCsv(rows.map((r) => ({
        name: r.name, phone: r.phone, email: r.email ?? '', course: r.course?.name ?? '',
        status: r.status, source: r.source ?? '', followUpAt: r.followUpAt?.toISOString().slice(0, 10) ?? '',
        createdAt: r.createdAt.toISOString().slice(0, 10),
      })), ['name', 'phone', 'email', 'course', 'status', 'source', 'followUpAt', 'createdAt']);
    }
    if (type === 'fees' || type === 'dues') {
      if (![Role.OWNER, Role.ADMIN, Role.RECEPTIONIST].includes(t.role)) {
        throw new ForbiddenException('You cannot export fee data');
      }
      let studentIds: string[] | undefined;
      if (term) {
        const users = await this.prisma.user.findMany({ where: userSearch, select: { id: true }, take: 1000 });
        studentIds = users.map((u) => u.id);
      }
      if (type === 'fees') {
        const rows = await this.prisma.payment.findMany({
          where: {
            instituteId: t.instituteId,
            ...(studentIds ? { studentId: { in: studentIds } } : {}),
            ...(dateRangeWhere('createdAt', q.from, q.to) ?? {}),
          },
          orderBy: { createdAt: 'desc' }, take: CAP,
        });
        const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.studentId))] } }, select: { id: true, name: true, phone: true } });
        const byId = new Map(users.map((u) => [u.id, u]));
        return toSafeCsv(rows.map((r) => ({
          receiptNo: r.receiptNo, student: byId.get(r.studentId)?.name ?? '', phone: byId.get(r.studentId)?.phone ?? '',
          amount: r.amount, method: r.method, date: r.createdAt.toISOString().slice(0, 10),
        })), ['receiptNo', 'student', 'phone', 'amount', 'method', 'date']);
      }
      const rows = await this.prisma.feeInstallment.findMany({
        where: {
          instituteId: t.instituteId, status: { notIn: ['PAID', 'WAIVED'] as any },
          ...(studentIds ? { studentId: { in: studentIds } } : {}),
          ...(dateRangeWhere('dueDate', q.from, q.to) ?? {}),
        },
        orderBy: { dueDate: 'asc' }, take: CAP,
      });
      const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.studentId))] } }, select: { id: true, name: true, phone: true } });
      const byId = new Map(users.map((u) => [u.id, u]));
      return toSafeCsv(
        rows
          .map((r) => ({ r, balance: Math.max(0, r.amount + (r.lateFeeAmount ?? 0) - (r.lateFeeWaived ?? 0) - r.paidAmount) }))
          .filter(({ balance }) => balance > 0)
          .map(({ r, balance }) => ({
            student: byId.get(r.studentId)?.name ?? '', phone: byId.get(r.studentId)?.phone ?? '',
            amount: r.amount, lateFee: Math.max(0, (r.lateFeeAmount ?? 0) - (r.lateFeeWaived ?? 0)),
            discount: r.discount, paid: r.paidAmount, balance,
            dueDate: r.dueDate.toISOString().slice(0, 10), status: r.status,
          })),
        ['student', 'phone', 'amount', 'lateFee', 'discount', 'paid', 'balance', 'dueDate', 'status'],
      );
    }
    if (type === 'attendance') {
      const scope = await scopedBatchIds(this.prisma, user, t);
      const visible = await visibleStudentIds(this.prisma, user, t);
      let studentIds = visible ?? undefined;
      if (term) {
        const users = await this.prisma.user.findMany({ where: { name: { contains: term, mode: 'insensitive' } }, select: { id: true }, take: 1000 });
        const found = users.map((u) => u.id);
        studentIds = studentIds ? studentIds.filter((id) => found.includes(id)) : found;
      }
      const rows = await this.prisma.attendanceRecord.findMany({
        where: {
          instituteId: t.instituteId,
          ...(studentIds ? { studentId: { in: studentIds } } : {}),
          ...(q.status ? { status: q.status as any } : {}),
          session: {
            ...(q.batchId ? { batchId: q.batchId } : scope ? { batchId: { in: scope } } : {}),
            ...(dateRangeWhere('date', q.from, q.to)?.date ? { date: dateRangeWhere('date', q.from, q.to)!.date } : {}),
          },
        },
        include: { session: { include: { batch: { select: { name: true } } } } },
        orderBy: { session: { date: 'desc' } }, take: CAP,
      });
      const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.studentId))] } }, select: { id: true, name: true } });
      const byId = new Map(users.map((u) => [u.id, u.name]));
      return toSafeCsv(rows.map((r) => ({
        student: byId.get(r.studentId) ?? '', batch: r.session.batch.name,
        date: r.session.date.toISOString().slice(0, 10), status: r.status,
      })), ['student', 'batch', 'date', 'status']);
    }
    throw new BadRequestException('type must be students, members, enquiries, fees, dues or attendance');
  }

  async auditList(t: TenantContext, limit?: string, offset?: string, q: ListQuery & { action?: string; resource?: string; actorId?: string; from?: string; to?: string } = {}) {
    const paging = parsePaging({ ...q, limit, offset }, 200, 200);
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      ...(q.action ? { action: q.action } : {}),
      ...(q.resource ? { resource: q.resource } : {}),
      ...(q.actorId ? { actorId: q.actorId } : {}),
      ...(dateRangeWhere('createdAt', q.from, q.to) ?? {}),
      ...(term ? { OR: [...searchOr(term, ['action', 'resource'])!, { actor: { name: { contains: term, mode: 'insensitive' } } }, { actor: { email: { contains: term, mode: 'insensitive' } } }] } : {}),
    };
    const orderBy = parseSort(q.sort, {
      createdAt: (dir) => ({ createdAt: dir }),
      action: (dir) => ({ action: dir }),
      resource: (dir) => ({ resource: dir }),
    }, { createdAt: 'desc' });
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        include: { actor: { select: { id: true, name: true, email: true } } },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.auditLog.count({ where }) : Promise.resolve(0),
    ]);
    // Readable detail on every row — stored summary for new entries,
    // derived on read for rows written before summaries existed.
    const withDetails = rows.map((r: any) => ({
      ...r,
      details: auditSummary(r.action, r.resource, r.metadata),
    }));
    return pagedResult(withDetails, total, paging);
  }

  // Push (PWA-05/06, FORM-24): endpoint must be https with real keys, the
  // institute must be one the user belongs to, and an endpoint owned by
  // another user is never silently reassigned (hijack).
  async subscribe(user: RequestUser, dto: PushSubscribeDto) {
    const endpoint = dto.subscription?.endpoint;
    const keys = dto.subscription?.keys;
    if (!endpoint || typeof endpoint !== 'string' || endpoint.length > 2048) {
      throw new BadRequestException('subscription.endpoint is required');
    }
    let url: URL;
    try { url = new URL(endpoint); } catch { throw new BadRequestException('subscription.endpoint must be a URL'); }
    if (url.protocol !== 'https:') throw new BadRequestException('subscription.endpoint must be https');
    if (!keys || typeof keys.p256dh !== 'string' || !keys.p256dh || keys.p256dh.length > 512 ||
        typeof keys.auth !== 'string' || !keys.auth || keys.auth.length > 512) {
      throw new BadRequestException('subscription.keys.p256dh and keys.auth are required');
    }
    if (dto.instituteId) {
      const member = await this.prisma.membership.findFirst({
        where: { instituteId: dto.instituteId, userId: user.id, status: 'ACTIVE' },
      });
      if (!member && !user.isSuperAdmin) {
        throw new ForbiddenException('You are not a member of this institute');
      }
    }
    const existing = await this.prisma.pushSubscription.findUnique({ where: { endpoint } });
    if (existing && existing.userId !== user.id) {
      throw new ConflictException('This push endpoint is already registered to another account');
    }
    const sub = await this.prisma.pushSubscription.upsert({
      where: { endpoint },
      create: { userId: user.id, instituteId: dto.instituteId, endpoint, keys: keys as any },
      update: { instituteId: dto.instituteId, keys: keys as any },
    });
    return { message: 'Subscribed', id: sub.id };
  }
  async unsubscribe(user: RequestUser, endpoint?: string) {
    if (endpoint !== undefined && (typeof endpoint !== 'string' || endpoint.length > 2048)) {
      throw new BadRequestException('Invalid endpoint');
    }
    await this.prisma.pushSubscription.deleteMany({ where: { userId: user.id, ...(endpoint ? { endpoint } : {}) } });
    return { message: 'Unsubscribed' };
  }

  // Super admin
  async superInstitutes(limit?: string, offset?: string) {
    const rows = await this.prisma.institute.findMany({ orderBy: { createdAt: 'desc' }, ...page(limit, offset) });
    const counts = await this.prisma.membership.groupBy({
      by: ['instituteId'], where: { role: 'STUDENT', status: 'ACTIVE' }, _count: true,
    });
    const byId = new Map(counts.map((c) => [c.instituteId, c._count]));
    const owners = await this.prisma.user.findMany({
      where: { id: { in: rows.map((r) => r.ownerId) } }, select: { id: true, name: true, email: true },
    });
    const ownerById = new Map(owners.map((o) => [o.id, o]));
    return rows.map((r) => ({ ...r, studentCount: byId.get(r.id) ?? 0, owner: ownerById.get(r.ownerId) ?? null }));
  }
  async superUpdateInstitute(user: RequestUser, id: string, dto: SuperAdminInstituteDto) {
    const inst = await this.prisma.institute.findUnique({ where: { id } });
    if (!inst) throw new NotFoundException('Institute not found');
    const updated = await this.prisma.institute.update({
      where: { id },
      data: {
        ...(dto.plan ? { plan: dto.plan as any, planExpiresAt: dto.plan === Plan.PRO ? new Date(Date.now() + 30 * 864e5) : null } : {}),
        ...(dto.status ? { status: dto.status as any } : {}),
      },
    });
    this.realtime.changed(id, 'institute', 'updated', id);
    // DATA-09: platform actions must be attributable to the acting admin.
    await this.audit.log(id, user.id, 'SUPER_ADMIN_UPDATE', 'institute', id, dto as any);
    return updated;
  }
  async superStats() {
    const [institutes, proInstitutes, users, students, revenue] = await Promise.all([
      this.prisma.institute.count(),
      this.prisma.institute.count({ where: { plan: 'PRO' } }),
      this.prisma.user.count(),
      this.prisma.membership.count({ where: { role: 'STUDENT', status: 'ACTIVE' } }),
      this.prisma.instituteSubscription.aggregate({ where: { status: 'ACTIVE' }, _sum: { amount: true } }),
    ]);
    return {
      institutes, proInstitutes, freeInstitutes: institutes - proInstitutes,
      users, students,
      subscriptionRevenue: revenue._sum.amount ?? 0,
    };
  }
}

/**
 * CSV with formula-injection escaping (INJ-08): a cell whose first
 * non-space character is =, +, -, @, | or % gets a leading apostrophe so
 * spreadsheet apps treat it as text, not a formula.
 */
export function toSafeCsv(rows: Record<string, unknown>[], headers?: string[]): string {
  const cols = headers ?? (rows.length ? Object.keys(rows[0]) : []);
  // UTF-8 BOM so Excel opens Hindi/₹ text correctly instead of mojibake;
  // an empty export still carries its header row.
  if (!rows.length) return '\uFEFF' + cols.join(',');
  const esc = (v: unknown) => {
    let s = String(v ?? '');
    if (/^\s*[=+\-@|%]/.test(s) || /^[\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  return '\uFEFF' + [cols.join(','), ...rows.map((r) => cols.map((h) => esc(r[h])).join(','))].join('\n');
}

/* ------------------------------------------------------------------ */
/* Uploads (UPL-03/05/06/10/11, RBAC-26, FORM-23)                      */
/*                                                                     */
/* - Staff-only POST (students upload only via homework submit).      */
/* - 10MB cap, magic-byte sniffing: extension must match real content */
/*   (HTML/script/exe/svg/zip disguises are rejected).                 */
/* - Random storage name + sidecar metadata binding file->institute.  */
/* - Download is authenticated: signed short-lived token OR bearer    */
/*   JWT of an ACTIVE member of the owning institute. There is no     */
/*   public static route for these files (main.ts must not serve      */
/*   /uploads — see Part A contract).                                  */
/* - Cloudinary (when configured): authenticated delivery type,       */
/*   signed private download URL, never a public secure_url.          */
/* ------------------------------------------------------------------ */

export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const uploadDir = join(process.cwd(), 'uploads');
if (!existsSync(uploadDir)) mkdirSync(uploadDir, { recursive: true });

interface Sniffed { ext: string; contentType: string; kind: 'image' | 'video' | 'raw' }
const SNIFFED: Record<string, Sniffed> = {
  pdf: { ext: 'pdf', contentType: 'application/pdf', kind: 'raw' },
  png: { ext: 'png', contentType: 'image/png', kind: 'image' },
  jpg: { ext: 'jpg', contentType: 'image/jpeg', kind: 'image' },
  webp: { ext: 'webp', contentType: 'image/webp', kind: 'image' },
  gif: { ext: 'gif', contentType: 'image/gif', kind: 'image' },
  doc: { ext: 'doc', contentType: 'application/msword', kind: 'raw' },
  xls: { ext: 'xls', contentType: 'application/vnd.ms-excel', kind: 'raw' },
  ppt: { ext: 'ppt', contentType: 'application/vnd.ms-powerpoint', kind: 'raw' },
  docx: { ext: 'docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'raw' },
  xlsx: { ext: 'xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'raw' },
  pptx: { ext: 'pptx', contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', kind: 'raw' },
  txt: { ext: 'txt', contentType: 'text/plain; charset=utf-8', kind: 'raw' },
  mp4: { ext: 'mp4', contentType: 'video/mp4', kind: 'video' },
  mp3: { ext: 'mp3', contentType: 'audio/mpeg', kind: 'video' },
};

/** Detect the real type from magic bytes; null = reject (incl. zip/exe/html/svg). */
export function sniffUpload(buf: Buffer): Sniffed | null {
  if (!buf.length) return null;
  const head = buf.subarray(0, 16);
  const ascii = (from: number, to: number) => buf.subarray(from, to).toString('latin1');
  const bytes = (...bs: number[]) => bs.every((b, i) => head[i] === b);
  if (ascii(0, 5) === '%PDF-') return SNIFFED.pdf;
  if (bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return SNIFFED.png;
  if (bytes(0xff, 0xd8, 0xff)) return SNIFFED.jpg;
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return SNIFFED.webp;
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return SNIFFED.gif;
  if (bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) {
    // Legacy OLE container (doc/xls/ppt share it); exact ext checked by caller.
    return { ext: 'ole', contentType: 'application/octet-stream', kind: 'raw' };
  }
  if (bytes(0x50, 0x4b, 0x03, 0x04)) {
    // ZIP container: only genuine Office documents pass; plain .zip is
    // rejected (no content scan / zip-bomb policy — UPL-11 decision).
    if (!buf.includes('[Content_Types].xml')) return null;
    if (buf.includes('word/')) return SNIFFED.docx;
    if (buf.includes('xl/')) return SNIFFED.xlsx;
    if (buf.includes('ppt/')) return SNIFFED.pptx;
    return null;
  }
  if (ascii(4, 8) === 'ftyp') return SNIFFED.mp4;
  if (ascii(0, 3) === 'ID3' || (head[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(head[1]))) return SNIFFED.mp3;
  // Plain text: no NUL bytes, and not markup/script in disguise.
  const sample = buf.subarray(0, 65536);
  if (!sample.includes(0)) {
    const text = sample.toString('utf8').replace(/^﻿/, '');
    const lower = text.toLowerCase();
    if (!/^\s*</.test(text) && !lower.includes('<script') && !lower.includes('<html') &&
        !lower.includes('<?php') && !text.startsWith('#!')) {
      return SNIFFED.txt;
    }
  }
  return null;
}

export function assertUploadContent(file: Express.Multer.File): Sniffed {
  if (!file?.buffer?.length) throw new BadRequestException('No file uploaded (field name: file)');
  if (file.size > UPLOAD_MAX_BYTES) throw new BadRequestException('File must be 10MB or smaller');
  const claimed = extname(file.originalname).toLowerCase().replace('.', '').replace('jpeg', 'jpg');
  const sniffed = sniffUpload(file.buffer);
  const oleExts = ['doc', 'xls', 'ppt'];
  if (!sniffed || (sniffed.ext === 'ole' ? !oleExts.includes(claimed) : sniffed.ext !== claimed)) {
    throw new BadRequestException(
      'File content does not match its type. Upload a real PDF, image, document, audio or video file (zip/html/svg/exe are not allowed).',
    );
  }
  return sniffed.ext === 'ole' ? SNIFFED[claimed] : sniffed;
}

// Per-user upload quota (in-memory; per-instance). Route throttling adds an
// IP-level cap on top (UPL-05).
const quotaByUser = new Map<string, { windowStart: number; count: number; bytes: number }>();
export function assertUploadQuota(userId: string, size: number) {
  const now = Date.now();
  const cur = quotaByUser.get(userId);
  const entry = !cur || now - cur.windowStart > 3600_000 ? { windowStart: now, count: 0, bytes: 0 } : cur;
  if (entry.count >= 30 || entry.bytes + size > 100 * 1024 * 1024) {
    throw new HttpException('Upload quota exceeded (30 files / 100MB per hour). Try again later.', HttpStatus.TOO_MANY_REQUESTS);
  }
  entry.count += 1;
  entry.bytes += size;
  quotaByUser.set(userId, entry);
}

// Signed download tokens (HMAC, short-lived). Key derives from the JWT
// secret; if it is unset an ephemeral per-process key is used so tokens
// still verify within this instance but never fall back to a known value.
const ephemeralSecret = randomBytes(32).toString('hex');
const signingKey = () =>
  createHash('sha256').update(`${process.env.JWT_ACCESS_SECRET || ephemeralSecret}|upload-download`).digest();
const b64url = (b: Buffer) => b.toString('base64url');
export const DOWNLOAD_TOKEN_TTL_SECONDS = 3600;
export function signDownloadToken(filename: string, instituteId: string): string {
  const payload = b64url(Buffer.from(JSON.stringify({
    f: filename, i: instituteId, exp: Math.floor(Date.now() / 1000) + DOWNLOAD_TOKEN_TTL_SECONDS,
  })));
  const sig = b64url(createHmac('sha256', signingKey()).update(payload).digest());
  return `${payload}.${sig}`;
}
function verifyDownloadToken(token: string, filename: string, instituteId: string): boolean {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const expected = createHmac('sha256', signingKey()).update(payload).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.f === filename && data.i === instituteId && data.exp > Date.now() / 1000;
  } catch {
    return false;
  }
}

/** Verify an HS256 access JWT manually (download route is @Public so the
 *  signed-token path works; bearer path re-checks membership itself). */
function verifyAccessToken(token: string): { id: string; isSuperAdmin: boolean } | null {
  const secret = process.env.JWT_ACCESS_SECRET;
  if (!secret) return null; // fail closed; no known fallback secret
  const [header, payload, sig] = token.split('.');
  if (!header || !payload || !sig) return null;
  try {
    if (JSON.parse(Buffer.from(header, 'base64url').toString('utf8')).alg !== 'HS256') return null;
    const expected = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
    const given = Buffer.from(sig, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.sub || (data.exp && data.exp <= Date.now() / 1000)) return null;
    return { id: data.sub, isSuperAdmin: !!data.isSuperAdmin };
  } catch {
    return null;
  }
}

interface UploadMeta {
  instituteId: string;
  uploadedById: string;
  originalName: string;
  contentType: string;
  size: number;
  createdAt: string;
  cloudinary?: { publicId: string; resourceType: string; format: string };
}

const FILENAME_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.[a-z0-9]{2,5}$/;

export interface StoredUpload {
  filename: string;
  /** Bare authenticated path — store THIS in fileUrl fields; it never expires. */
  path: string;
  /** Signed URL valid for DOWNLOAD_TOKEN_TTL_SECONDS (for immediate display). */
  signedPath: string;
  originalName: string;
  size: number;
  contentType: string;
  expiresIn: number;
}

/** Validate + store an uploaded file for an institute. Shared by the staff
 *  /uploads endpoint and the student homework-submit endpoint. */
export async function storeUpload(
  file: Express.Multer.File,
  instituteId: string,
  userId: string,
): Promise<StoredUpload> {
  const sniffed = assertUploadContent(file);
  assertUploadQuota(userId, file.size);
  const filename = `${randomUUID()}.${sniffed.ext}`;
  const meta: UploadMeta = {
    instituteId, uploadedById: userId,
    originalName: file.originalname.slice(0, 255),
    contentType: sniffed.contentType, size: file.size,
    createdAt: new Date().toISOString(),
  };
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
  if (CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET) {
    cloudinary.config({ cloud_name: CLOUDINARY_CLOUD_NAME, api_key: CLOUDINARY_API_KEY, api_secret: CLOUDINARY_API_SECRET });
    const publicId = `coaching-institute/${instituteId}/${filename.replace(/\.[^.]+$/, '')}`;
    // Authenticated delivery: the asset is NOT publicly reachable; access is
    // only via short-lived signed URLs minted by the download route.
    await new Promise<void>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { public_id: publicId, resource_type: sniffed.kind as any, type: 'authenticated', overwrite: false },
        (err: any) => (err ? reject(err) : resolve()),
      );
      stream.end(file.buffer);
    });
    meta.cloudinary = { publicId, resourceType: sniffed.kind, format: sniffed.ext };
  } else {
    await writeFile(join(uploadDir, filename), file.buffer);
  }
  await writeFile(join(uploadDir, `${filename}.meta.json`), JSON.stringify(meta));
  return {
    filename,
    path: `/api/v1/uploads/${filename}`,
    signedPath: `/api/v1/uploads/${filename}?token=${signDownloadToken(filename, instituteId)}`,
    originalName: meta.originalName, size: file.size,
    contentType: sniffed.contentType, expiresIn: DOWNLOAD_TOKEN_TTL_SECONDS,
  };
}

async function readUploadMeta(filename: string): Promise<UploadMeta | null> {
  try {
    return JSON.parse(await readFile(join(uploadDir, `${filename}.meta.json`), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Multipart single-file interceptor: memory storage so content can be
 * sniffed before anything hits disk, 10MB cap, and Multer errors mapped to
 * 413/400 instead of leaking as 500.
 */
@Injectable()
class UploadInterceptor {
  private upload = multer({
    storage: memoryStorage(),
    limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 10, fieldSize: 64 * 1024 },
  }).single('file');
  intercept(ctx: any, next: any) {
    const req = ctx.switchToHttp().getRequest();
    const res = ctx.switchToHttp().getResponse();
    return new Observable((subscriber) => {
      this.upload(req, res, (err: any) => {
        if (err) {
          subscriber.error(
            err.code === 'LIMIT_FILE_SIZE'
              ? new HttpException('File must be 10MB or smaller', HttpStatus.PAYLOAD_TOO_LARGE)
              : new BadRequestException('Invalid file upload'),
          );
          return;
        }
        next.handle().subscribe(subscriber);
      });
    });
  }
}
export const uploadInterceptor = () => UploadInterceptor;

@ApiTags('operations')
@ApiBearerAuth()
@Controller()
export class OperationsController {
  constructor(private svc: OperationsService, private prisma: PrismaService) {}

  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Get('visitors')
  visitors(@Tenant() t: TenantContext, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.visitors(t, l, o); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Post('visitors') createVisitor(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: VisitorDto) { return this.svc.createVisitor(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Patch('visitors/:id') updateVisitor(@Tenant() t: TenantContext, @Param('id') id: string, @Body() d: VisitorDto) { return this.svc.updateVisitor(t, id, d); }

  // NoTenant: notifications are user-scoped; a super admin has no institute.
  // The optional X-Institute-Id header only narrows to that institute + global.
  @NoTenant() @Get('notifications') notifications(@Headers('x-institute-id') iid: string | undefined, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.notifications(iid ?? null, u, l, o); }
  @NoTenant() @Patch('notifications/read-all') markAll(@Headers('x-institute-id') iid: string | undefined, @CurrentUser() u: RequestUser) { return this.svc.markAllRead(iid ?? null, u); }
  @NoTenant() @Patch('notifications/:id/read') markRead(@Headers('x-institute-id') iid: string | undefined, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.markRead(iid ?? null, u, id); }

  @Roles(Role.OWNER, Role.ADMIN) @Get('reports/overview') overview(@Tenant() t: TenantContext) { return this.svc.overview(t); }
  // Full reports: receptionist = fees/enquiries/strength, teacher = own-batch
  // academics; section scoping enforced in the service.
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.TEACHER) @Get('reports/full')
  reports(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query() q: any) {
    return this.svc.reports(t, u, { from: q?.from, to: q?.to });
  }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.TEACHER, Role.STUDENT, Role.PARENT) @Get('reports/export')
  async exportCsv(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('type') type: string, @Query() q: any, @Res() res: any) {
    const csv = await this.svc.exportCsv(t, u, type ?? 'students', q ?? {});
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${(type ?? 'export').replace(/[^a-z]/g, '')}.csv"`);
    res.send(csv);
  }

  @Roles(Role.OWNER, Role.ADMIN) @Get('audit')
  audit(@Tenant() t: TenantContext, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.auditList(t, l, o, q ?? {}); }

  // RBAC-26: students/parents cannot use the generic upload endpoint.
  // Student homework files go through POST /homework/:id/submit (multipart).
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.RECEPTIONIST)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('uploads')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(uploadInterceptor())
  async upload(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @UploadedFile() file: Express.Multer.File, @Req() req: any) {
    if (!file) throw new BadRequestException('No file uploaded (field name: file)');
    const stored = await storeUpload(file, t.instituteId, u.id);
    const base = `${req.protocol}://${req.get('host')}`;
    return {
      // url = signed, short-lived (immediate display/download).
      // path = bare authenticated path to persist in fileUrl fields; mint a
      // fresh signed URL later via GET /uploads/:file/sign or fetch with
      // Authorization + X-Institute-Id headers.
      url: `${base}${stored.signedPath}`,
      path: stored.path,
      filename: stored.filename,
      originalName: stored.originalName,
      size: stored.size,
      contentType: stored.contentType,
      expiresIn: stored.expiresIn,
    };
  }

  /** Mint a fresh signed download URL for a file of the caller's institute. */
  @Get('uploads/:file/sign')
  async signUpload(@Tenant() t: TenantContext, @Param('file') file: string, @Req() req: any) {
    if (!FILENAME_RE.test(file)) throw new NotFoundException('File not found');
    const meta = await readUploadMeta(file);
    if (!meta || meta.instituteId !== t.instituteId) throw new NotFoundException('File not found');
    const base = `${req.protocol}://${req.get('host')}`;
    return {
      url: `${base}/api/v1/uploads/${file}?token=${signDownloadToken(file, t.instituteId)}`,
      expiresIn: DOWNLOAD_TOKEN_TTL_SECONDS,
    };
  }

  /**
   * Authenticated download (UPL-06). @Public only so the signed-token path
   * works from a plain link; authorization is enforced here: either a valid
   * short-lived token bound to this file+institute, or a bearer JWT whose
   * user is an ACTIVE member of the owning institute.
   */
  @Public() @Get('uploads/:file')
  async download(@Param('file') file: string, @Query('token') token: string | undefined, @Req() req: any, @Res() res: any) {
    if (!FILENAME_RE.test(file)) throw new NotFoundException('File not found');
    const meta = await readUploadMeta(file);
    if (!meta) throw new NotFoundException('File not found');
    let authorized = !!token && verifyDownloadToken(token, file, meta.instituteId);
    if (!authorized) {
      const auth = req.headers.authorization as string | undefined;
      const user = auth?.startsWith('Bearer ') ? verifyAccessToken(auth.slice(7)) : null;
      if (user?.isSuperAdmin) {
        authorized = true;
      } else if (user) {
        const member = await this.prisma.membership.findFirst({
          where: { instituteId: meta.instituteId, userId: user.id, status: 'ACTIVE' },
        });
        authorized = !!member;
      }
    }
    if (!authorized) throw new UnauthorizedException('Authentication required to download this file');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    if (meta.cloudinary) {
      const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
      cloudinary.config({ cloud_name: CLOUDINARY_CLOUD_NAME, api_key: CLOUDINARY_API_KEY, api_secret: CLOUDINARY_API_SECRET });
      const signed = (cloudinary.utils as any).private_download_url(
        meta.cloudinary.publicId, meta.cloudinary.format,
        {
          resource_type: meta.cloudinary.resourceType, type: 'authenticated',
          expires_at: Math.floor(Date.now() / 1000) + DOWNLOAD_TOKEN_TTL_SECONDS,
          attachment: true,
        },
      );
      return res.redirect(302, signed);
    }
    const data = await readFile(join(uploadDir, file)).catch(() => null);
    if (!data) throw new NotFoundException('File not found');
    res.setHeader('Content-Type', meta.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${meta.originalName.replace(/["\r\n]/g, '')}"`,
    );
    return res.send(data);
  }

  @Public() @Get('push/vapid-public-key')
  vapid() { return { publicKey: process.env.VAPID_PUBLIC_KEY || null, configured: !!process.env.VAPID_PUBLIC_KEY }; }
  @NoTenant() @Post('push/subscribe') subscribe(@CurrentUser() u: RequestUser, @Body() d: PushSubscribeDto) { return this.svc.subscribe(u, d); }
  @NoTenant() @Delete('push/subscribe') unsubscribe(@CurrentUser() u: RequestUser, @Body() d: any) { return this.svc.unsubscribe(u, d?.endpoint); }

  @NoTenant() @UseGuards(SuperAdminGuard) @Get('super-admin/institutes')
  superInstitutes(@Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.superInstitutes(l, o); }
  @NoTenant() @UseGuards(SuperAdminGuard) @Patch('super-admin/institutes/:id')
  superUpdate(@CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: SuperAdminInstituteDto) { return this.svc.superUpdateInstitute(u, id, d); }
  @NoTenant() @UseGuards(SuperAdminGuard) @Get('super-admin/stats') superStats() { return this.svc.superStats(); }
}

@ApiTags('health')
@Controller()
export class HealthController {
  @Public() @Get('health') health() { return { status: 'ok', service: 'coaching-api', time: new Date().toISOString() }; }
}

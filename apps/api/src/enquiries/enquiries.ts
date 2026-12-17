import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpException,
  HttpStatus, Injectable, NotFoundException, Param, Patch, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsDateString, IsEmail, IsEnum, IsIn, IsInt, IsOptional, IsString,
  Matches, Max, MaxLength, Min, MinLength, ValidateNested,
} from 'class-validator';
import * as bcrypt from 'bcryptjs';
import {
  summarizeAttendance, deriveInstallmentStatus, EnquiryStatus, feeDayStart, feeDueCutoff,
  FREE_PLAN_STUDENT_CAP, installmentBalance, Role, summarizeInstallments,
} from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { MailService } from '../core/mail.service';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService, NotificationsService } from '../core/notifications.service';
import { randomToken } from '../common/helpers';
import { feeVisibleStudentIds } from '../fees/fees';
import { visibleStudentIds } from '../common/scope';
import { dateRangeWhere, ListQuery, pagedResult, parsePaging, parseSort, searchOr, searchTerm } from '../common/list';

const MAX_FEE_INR = 1_000_000;
const PHONE_RE = /^\+?[0-9][0-9\s-]{5,18}[0-9]$/;
const trim = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const lowerTrim = () =>
  Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value));

function assertPhone(phone: string | undefined, field = 'phone') {
  if (phone === undefined) return;
  const digits = phone.replace(/\D/g, '');
  if (!PHONE_RE.test(phone) || digits.length < 7 || digits.length > 15) {
    throw new BadRequestException(`${field} must be a valid phone number`);
  }
}
function isUniqueViolation(e: any): boolean {
  return e?.code === 'P2002';
}

export const FOLLOW_UP_OUTCOMES = ['NO_ANSWER', 'INTERESTED', 'VISIT_PLANNED', 'NOT_INTERESTED', 'OTHER'] as const;

export class EnquiryDto {
  @IsOptional() @trim() @IsString() @MinLength(2) @MaxLength(100) name?: string;
  @IsOptional() @trim() @IsString() @MaxLength(20) @Matches(PHONE_RE, { message: 'phone must be a valid phone number' }) phone?: string;
  @IsOptional() @lowerTrim() @IsEmail() @MaxLength(254) email?: string;
  @IsOptional() @trim() @IsString() @MaxLength(64) courseId?: string;
  @IsOptional() @trim() @IsString() @MaxLength(1000) message?: string;
  @IsOptional() @trim() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @IsEnum(EnquiryStatus) status?: EnquiryStatus;
  @IsOptional() @IsDateString() followUpAt?: string;
  @IsOptional() @trim() @IsString() @MaxLength(64) assignedToId?: string;
  @IsOptional() @trim() @IsString() @MaxLength(50) source?: string;
  /** Optimistic-lock version, when the client sends one. */
  @IsOptional() @IsInt() @Min(1) version?: number;
}
export class FollowUpDto {
  @trim() @IsString() @MinLength(2) @MaxLength(1000) note!: string;
  @IsOptional() @IsIn([...FOLLOW_UP_OUTCOMES]) outcome?: string;
  /** Next follow-up date (YYYY-MM-DD). Omit to clear the pending follow-up. */
  @IsOptional() @IsDateString() nextFollowUpAt?: string;
  @IsOptional() @trim() @IsString() @MaxLength(64) assignedToId?: string;
  @IsOptional() @IsEnum(EnquiryStatus) status?: EnquiryStatus;
}
export class InstallmentInput {
  @IsInt() @Min(0) @Max(MAX_FEE_INR) amount!: number;
  @IsDateString() dueDate!: string;
}
export class AdmissionDto {
  @IsOptional() @trim() @IsString() @MinLength(2) @MaxLength(100) name?: string;
  @IsOptional() @lowerTrim() @IsEmail() @MaxLength(254) email?: string;
  @IsOptional() @trim() @IsString() @MaxLength(20) @Matches(PHONE_RE, { message: 'phone must be a valid phone number' }) phone?: string;
  @IsOptional() @trim() @IsString() @MaxLength(64) courseId?: string;
  @IsOptional() @trim() @IsString() @MaxLength(64) batchId?: string;
  @IsOptional() @IsInt() @Min(0) @Max(MAX_FEE_INR) feeTotal?: number;
  @IsOptional() @IsInt() @Min(0) @Max(MAX_FEE_INR) discount?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(24) @ValidateNested({ each: true }) @Type(() => InstallmentInput)
  installments?: InstallmentInput[];
  @IsOptional() @trim() @IsString() @MinLength(2) @MaxLength(100) parentName?: string;
  @IsOptional() @lowerTrim() @IsEmail() @MaxLength(254) parentEmail?: string;
  @IsOptional() @trim() @IsString() @MaxLength(20) @Matches(PHONE_RE, { message: 'parentPhone must be a valid phone number' }) parentPhone?: string;
  /** Enquiry optimistic-lock version (convert only), when the client sends one. */
  @IsOptional() @IsInt() @Min(1) version?: number;
}
export class UpdateStudentDto {
  @IsOptional() @trim() @IsString() @MinLength(2) @MaxLength(100) name?: string;
  @IsOptional() @trim() @IsString() @MaxLength(20) @Matches(PHONE_RE, { message: 'phone must be a valid phone number' }) phone?: string;
  @IsOptional() @trim() @IsString() @MaxLength(2048) avatarUrl?: string;
  /** Deactivate/reactivate the student membership (history is kept). */
  @IsOptional() @IsIn(['ACTIVE', 'INACTIVE']) status?: 'ACTIVE' | 'INACTIVE';
  /** Batch transfer: move enrolment from fromBatchId (or all batches) to toBatchId. */
  @IsOptional() @trim() @IsString() @MaxLength(64) fromBatchId?: string;
  @IsOptional() @trim() @IsString() @MaxLength(64) toBatchId?: string;
}

// Enquiry follow-up owners (chunk 5): front-desk roles only — teachers
// have no enquiry access, so they cannot be assigned follow-ups.
const STAFF_ROLES = ['OWNER', 'ADMIN', 'RECEPTIONIST'];

@Injectable()
export class EnquiriesService {
  constructor(
    private prisma: PrismaService,
    private mail: MailService,
    private realtime: RealtimeService,
    private audit: AuditService,
    private notifications: NotificationsService,
  ) {}

  /** Cross-tenant / nonexistent course ids are indistinguishable: 404. */
  private async assertCourseInTenant(instituteId: string, courseId?: string) {
    if (!courseId) return;
    const c = await this.prisma.course.findFirst({ where: { id: courseId, instituteId }, select: { id: true } });
    if (!c) throw new NotFoundException('Course not found');
  }
  private async assertAssigneeInTenant(instituteId: string, assignedToId?: string) {
    if (!assignedToId) return;
    const m = await this.prisma.membership.findFirst({
      where: { instituteId, userId: assignedToId, status: 'ACTIVE', role: { in: STAFF_ROLES as any } },
      select: { id: true },
    });
    if (!m) throw new NotFoundException('Assignee not found in this institute');
  }

  async list(t: TenantContext, status?: string, q: ListQuery & { courseId?: string; source?: string; assignedToId?: string; from?: string; to?: string; followUp?: string } = {}) {
    if (status && !Object.values(EnquiryStatus).includes(status as EnquiryStatus)) {
      throw new BadRequestException('Invalid status filter');
    }
    const paging = parsePaging(q, 500, 500);
    const term = searchTerm(q.search);
    // Follow-up buckets on the institute calendar: overdue = date passed,
    // due = today, upcoming = future. Closed enquiries never count.
    const now = new Date();
    const followUpWhere: Record<string, any> = {
      overdue: { followUpAt: { lt: feeDayStart(now) }, status: { in: ['NEW', 'CONTACTED', 'VISIT_SCHEDULED'] } },
      due: { followUpAt: { gte: feeDayStart(now), lt: feeDueCutoff(now) }, status: { in: ['NEW', 'CONTACTED', 'VISIT_SCHEDULED'] } },
      upcoming: { followUpAt: { gte: feeDueCutoff(now) }, status: { in: ['NEW', 'CONTACTED', 'VISIT_SCHEDULED'] } },
      dueOrOverdue: { followUpAt: { lt: feeDueCutoff(now) }, status: { in: ['NEW', 'CONTACTED', 'VISIT_SCHEDULED'] } },
    };
    if (q.followUp && !followUpWhere[q.followUp]) throw new BadRequestException('Invalid followUp filter');
    const where: any = {
      instituteId: t.instituteId,
      ...(status ? { status: status as any } : {}),
      ...(q.courseId ? { courseId: q.courseId } : {}),
      ...(q.source ? { source: q.source } : {}),
      ...(q.assignedToId ? { assignedToId: q.assignedToId } : {}),
      ...(q.followUp ? followUpWhere[q.followUp] : {}),
      ...(dateRangeWhere('createdAt', q.from, q.to) ?? {}),
      ...(term ? { OR: searchOr(term, ['name', 'phone', 'email', 'message']) } : {}),
    };
    const orderBy = parseSort(q.sort, {
      createdAt: (dir) => ({ createdAt: dir }),
      name: (dir) => ({ name: dir }),
      followUpAt: (dir) => ({ followUpAt: dir }),
      status: (dir) => ({ status: dir }),
    }, { createdAt: 'desc' });
    const [rows, total] = await Promise.all([
      this.prisma.enquiry.findMany({
        where,
        include: { course: { select: { id: true, name: true } } },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.enquiry.count({ where }) : Promise.resolve(0),
    ]);
    const assigneeIds = [...new Set(rows.map((r) => r.assignedToId).filter(Boolean))] as string[];
    const assignees = assigneeIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: assigneeIds } }, select: { id: true, name: true } })
      : [];
    const assigneeById = new Map(assignees.map((u) => [u.id, u.name]));
    const enriched = rows.map((r) => ({
      ...r, assignedToName: r.assignedToId ? assigneeById.get(r.assignedToId) ?? null : null,
    }));
    return pagedResult(enriched, total, paging);
  }

  /** Staff who can own a follow-up (receptionist cannot list members). */
  async assignees(t: TenantContext) {
    const members = await this.prisma.membership.findMany({
      where: { instituteId: t.instituteId, status: 'ACTIVE', role: { in: STAFF_ROLES as any } },
      select: { userId: true, role: true },
    });
    const users = await this.prisma.user.findMany({
      where: { id: { in: members.map((m) => m.userId) } }, select: { id: true, name: true },
    });
    const byId = new Map(users.map((u) => [u.id, u.name]));
    return members.map((m) => ({ id: m.userId, name: byId.get(m.userId) ?? 'Staff', role: m.role }));
  }

  /** Due + overdue follow-ups for the dashboard widget, soonest first. */
  async dueFollowUps(t: TenantContext) {
    const now = new Date();
    const rows = await this.prisma.enquiry.findMany({
      where: {
        instituteId: t.instituteId,
        status: { in: ['NEW', 'CONTACTED', 'VISIT_SCHEDULED'] },
        followUpAt: { lt: feeDueCutoff(now) },
      },
      include: { course: { select: { id: true, name: true } } },
      orderBy: { followUpAt: 'asc' }, take: 50,
    });
    const assigneeIds = [...new Set(rows.map((r) => r.assignedToId).filter(Boolean))] as string[];
    const assignees = assigneeIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: assigneeIds } }, select: { id: true, name: true } })
      : [];
    const byId = new Map(assignees.map((u) => [u.id, u.name]));
    return {
      count: rows.length,
      overdueCount: rows.filter((r) => r.followUpAt && r.followUpAt.getTime() < feeDayStart(now).getTime()).length,
      enquiries: rows.map((r) => ({
        ...r, assignedToName: r.assignedToId ? byId.get(r.assignedToId) ?? null : null,
      })),
    };
  }

  async listFollowUps(t: TenantContext, enquiryId: string) {
    const enquiry = await this.prisma.enquiry.findFirst({
      where: { id: enquiryId, instituteId: t.instituteId }, select: { id: true },
    });
    if (!enquiry) throw new NotFoundException('Enquiry not found');
    const rows = await this.prisma.enquiryFollowUp.findMany({
      where: { instituteId: t.instituteId, enquiryId },
      orderBy: { createdAt: 'desc' }, take: 100,
    });
    const ids = [...new Set(rows.map((r) => r.createdById).filter(Boolean))] as string[];
    const users = ids.length
      ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
      : [];
    const byId = new Map(users.map((u) => [u.id, u.name]));
    return rows.map((r) => ({ ...r, createdByName: r.createdById ? byId.get(r.createdById) ?? null : null }));
  }

  /**
   * Log a follow-up conversation: history row + the enquiry's actionable
   * followUpAt/assignee/status move together, reminder dedupe resets when
   * a new date is set.
   */
  async addFollowUp(t: TenantContext, u: RequestUser, enquiryId: string, dto: FollowUpDto) {
    if (!dto.note || dto.note.trim().length < 2) throw new BadRequestException('Write what happened in the follow-up');
    const enquiry = await this.prisma.enquiry.findFirst({ where: { id: enquiryId, instituteId: t.instituteId } });
    if (!enquiry) throw new NotFoundException('Enquiry not found');
    if (enquiry.status === 'CONVERTED') throw new BadRequestException('This enquiry is already converted to an admission');
    if (dto.status === EnquiryStatus.CONVERTED) {
      throw new BadRequestException('Use the convert/admission flow to mark an enquiry converted');
    }
    await this.assertAssigneeInTenant(t.instituteId, dto.assignedToId);
    const nextFollowUpAt = dto.nextFollowUpAt ? new Date(dto.nextFollowUpAt) : null;
    const [log] = await this.prisma.$transaction([
      this.prisma.enquiryFollowUp.create({
        data: {
          instituteId: t.instituteId, enquiryId, note: dto.note.trim(),
          outcome: dto.outcome, nextFollowUpAt, createdById: u.id,
        },
      }),
      this.prisma.enquiry.update({
        where: { id: enquiryId },
        data: {
          followUpAt: nextFollowUpAt,
          lastFollowUpReminderAt: null,
          ...(dto.assignedToId ? { assignedToId: dto.assignedToId } : {}),
          ...(dto.status ? { status: dto.status as any } : {}),
          version: { increment: 1 },
        },
      }),
    ]);
    this.realtime.changed(t.instituteId, 'enquiries', 'updated', enquiryId);
    await this.audit.log(t.instituteId, u.id, 'FOLLOW_UP', 'enquiry', enquiryId, {
      name: enquiry.name, outcome: dto.outcome ?? null,
      nextFollowUpAt: nextFollowUpAt?.toISOString() ?? null,
    });
    return log;
  }

  async create(t: TenantContext, u: RequestUser, dto: EnquiryDto) {
    if (!dto.name || dto.name.length < 2) throw new BadRequestException('A valid name is required');
    if (!dto.phone) throw new BadRequestException('phone is required');
    assertPhone(dto.phone);
    if (dto.status === EnquiryStatus.CONVERTED) {
      throw new BadRequestException('An enquiry cannot be created as CONVERTED; use the convert/admission flow');
    }
    await this.assertCourseInTenant(t.instituteId, dto.courseId);
    await this.assertAssigneeInTenant(t.instituteId, dto.assignedToId);
    const e = await this.prisma.enquiry.create({
      data: {
        instituteId: t.instituteId, name: dto.name, phone: dto.phone, email: dto.email,
        courseId: dto.courseId, message: dto.message || undefined, notes: dto.notes || undefined,
        source: dto.source ?? 'WALK_IN', status: (dto.status ?? EnquiryStatus.NEW) as any,
        assignedToId: dto.assignedToId, followUpAt: dto.followUpAt ? new Date(dto.followUpAt) : undefined,
      },
    });
    this.realtime.changed(t.instituteId, 'enquiries', 'created', e.id);
    await this.audit.log(t.instituteId, u.id, 'CREATE', 'enquiry', e.id, { name: e.name, status: e.status, source: e.source });
    return e;
  }

  async update(t: TenantContext, u: RequestUser, id: string, dto: EnquiryDto) {
    const existing = await this.prisma.enquiry.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!existing) throw new NotFoundException('Enquiry not found');
    if (dto.status === EnquiryStatus.CONVERTED && existing.status !== 'CONVERTED') {
      throw new BadRequestException('Use the convert/admission flow to mark an enquiry converted');
    }
    if (existing.status === 'CONVERTED' && dto.status && dto.status !== EnquiryStatus.CONVERTED) {
      throw new BadRequestException('A converted enquiry cannot be moved back');
    }
    if (dto.name !== undefined && dto.name.length < 2) throw new BadRequestException('A valid name is required');
    assertPhone(dto.phone);
    await this.assertCourseInTenant(t.instituteId, dto.courseId);
    await this.assertAssigneeInTenant(t.instituteId, dto.assignedToId);
    const data: any = {
      status: dto.status as any, notes: dto.notes, assignedToId: dto.assignedToId,
      name: dto.name, phone: dto.phone, email: dto.email, courseId: dto.courseId, message: dto.message,
      followUpAt: dto.followUpAt ? new Date(dto.followUpAt) : undefined,
      version: { increment: 1 },
    };
    if (dto.version !== undefined) {
      const claimed = await this.prisma.enquiry.updateMany({
        where: { id, instituteId: t.instituteId, version: dto.version },
        data,
      });
      if (claimed.count === 0) {
        throw new ConflictException('This enquiry was changed by someone else. Refresh and try again.');
      }
    } else {
      await this.prisma.enquiry.update({ where: { id }, data });
    }
    const e = await this.prisma.enquiry.findFirst({ where: { id, instituteId: t.instituteId } });
    this.realtime.changed(t.instituteId, 'enquiries', 'updated', id);
    await this.audit.log(t.instituteId, u.id, 'UPDATE', 'enquiry', id, { name: e?.name, status: e?.status, changedFields: Object.keys(data).filter((k) => (data as any)[k] !== undefined) });
    return e;
  }

  async remove(t: TenantContext, u: RequestUser, id: string) {
    const existing = await this.prisma.enquiry.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!existing) throw new NotFoundException('Enquiry not found');
    // A converted enquiry has a student record behind it; it is history,
    // not a lead to discard. (Matches the "cannot be moved back" rule.)
    if (existing.status === 'CONVERTED') {
      throw new BadRequestException('A converted enquiry cannot be deleted — it has an admission behind it');
    }
    await this.prisma.enquiry.delete({ where: { id } });
    this.realtime.changed(t.instituteId, 'enquiries', 'deleted', id);
    await this.audit.log(t.instituteId, u.id, 'DELETE', 'enquiry', id, { name: existing.name, status: existing.status });
    return { message: 'Enquiry deleted' };
  }

  /**
   * Shared admission used by enquiry conversion and direct admission.
   * Everything that must not race — plan cap, batch capacity, enquiry
   * conversion, staff-demotion guard, parent consent link — happens in ONE
   * transaction serialized on the institute row lock.
   */
  async admit(t: TenantContext, actor: RequestUser, dto: AdmissionDto, enquiryId?: string) {
    // ---- Fee arithmetic (validated before any write) ----
    const discount = dto.discount ?? 0;
    if (discount > 0 && t.role === Role.RECEPTIONIST) {
      throw new ForbiddenException(
        'Receptionist cannot apply a discount at admission. Admit at the full fee and raise a discount request for owner/admin approval.',
      );
    }
    const installmentsIn = dto.installments?.length ? dto.installments : undefined;
    const installmentsSum = installmentsIn?.reduce((s, i) => s + i.amount, 0);
    let feeTotal = dto.feeTotal;
    if (feeTotal === undefined && installmentsSum !== undefined) feeTotal = installmentsSum + discount;
    if (feeTotal !== undefined) {
      if (feeTotal > MAX_FEE_INR) throw new BadRequestException(`feeTotal cannot exceed ₹${MAX_FEE_INR}`);
      if (discount > feeTotal) throw new BadRequestException('Discount cannot exceed the total fee');
      if ((installmentsIn || discount > 0) && feeTotal <= 0) {
        throw new BadRequestException('feeTotal must be greater than 0');
      }
      if (installmentsSum !== undefined && installmentsSum !== feeTotal - discount) {
        throw new BadRequestException(
          `Installments must add up to feeTotal minus discount (₹${feeTotal - discount}), got ₹${installmentsSum}`,
        );
      }
    }
    assertPhone(dto.phone);
    assertPhone(dto.parentPhone, 'parentPhone');

    let name = dto.name;
    let email = dto.email;
    let phone = dto.phone;
    let courseId = dto.courseId;
    if (enquiryId) {
      const enq = await this.prisma.enquiry.findFirst({ where: { id: enquiryId, instituteId: t.instituteId } });
      if (!enq) throw new NotFoundException('Enquiry not found');
      if (enq.status === 'CONVERTED') throw new ConflictException('Enquiry already converted');
      name = name ?? enq.name;
      email = email ?? enq.email?.toLowerCase() ?? undefined;
      phone = phone ?? enq.phone;
      courseId = courseId ?? enq.courseId ?? undefined;
    }
    if (!name || name.trim().length < 2) throw new BadRequestException('Student name is required');
    name = name.trim();
    assertPhone(phone); // also validates a phone inherited from the enquiry
    // PR6 item 2: admission must enrol into a batch — a batch-less admission
    // created an unassigned student whose course/batch counts never summed.
    if (!dto.batchId) {
      throw new BadRequestException('Select a batch for this admission (create a batch for the course first if none exists)');
    }
    // Parent details are all-or-nothing: any parent field means staff want a
    // parent account, so a name is required to create/link it. Previously a
    // parent name/phone without an email was silently dropped (no account).
    const wantsParent = Boolean(dto.parentName || dto.parentEmail || dto.parentPhone);
    if (wantsParent && !dto.parentName) {
      throw new BadRequestException('Parent name is required when parent email/phone is given');
    }
    let parentEmail = dto.parentEmail;
    if (parentEmail && email && parentEmail === email) {
      throw new BadRequestException('Parent email cannot be the same as the student email');
    }

    const generatedLogin = !email;
    if (!email) {
      // No email: generate a login id; credentials are handed over ONCE in the
      // response to the authorized staff member (never emailed/logged).
      for (let i = 0; i < 5 && !email; i++) {
        const candidate = `student.${randomToken().slice(0, 8)}@${t.instituteId.slice(0, 6)}.local`;
        if (!(await this.prisma.user.findUnique({ where: { email: candidate }, select: { id: true } }))) {
          email = candidate;
        }
      }
      if (!email) throw new ConflictException('Could not generate a login id; please retry');
    }
    if (parentEmail && parentEmail === email) {
      throw new BadRequestException('Parent email cannot be the same as the student email');
    }

    for (const inst of installmentsIn ?? []) {
      const due = new Date(inst.dueDate).getTime();
      if (!Number.isFinite(due) || due < Date.now() - 366 * 864e5 || due > Date.now() + 10 * 366 * 864e5) {
        throw new BadRequestException('Installment dueDate is out of range');
      }
    }
    const netFee = feeTotal !== undefined ? feeTotal - discount : 0;
    const installments = installmentsIn
      ?? (netFee > 0
        ? [{ amount: netFee, dueDate: new Date(Date.now() + 30 * 864e5).toISOString() }]
        : []);
    // No parent email but parent details given: generate a parent login id
    // exactly like the student one, credentials handed over once. The link
    // still starts PENDING — the parent accepts after first login.
    const parentGeneratedLogin = wantsParent && !parentEmail;
    if (parentGeneratedLogin) {
      for (let i = 0; i < 5 && !parentEmail; i++) {
        const candidate = `parent.${randomToken().slice(0, 8)}@${t.instituteId.slice(0, 6)}.local`;
        if (candidate !== email && !(await this.prisma.user.findUnique({ where: { email: candidate }, select: { id: true } }))) {
          parentEmail = candidate;
        }
      }
      if (!parentEmail) throw new ConflictException('Could not generate a parent login id; please retry');
    }
    const studentTempPassword = `Temp@${randomToken().slice(0, 12)}`;
    const parentTempPassword = `Temp@${randomToken().slice(0, 12)}`;
    const studentHash = await bcrypt.hash(studentTempPassword, 10);
    const parentHash = parentEmail ? await bcrypt.hash(parentTempPassword, 10) : null;

    let result: any;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        // Serialize admissions per institute: plan-cap and capacity counts below are exact.
        await tx.$queryRaw`SELECT id FROM "Institute" WHERE id = ${t.instituteId} FOR UPDATE`;
        const institute = await tx.institute.findUnique({ where: { id: t.instituteId } });
        if (!institute) throw new NotFoundException('Institute not found');

        if (enquiryId) {
          // Atomic convert claim: parallel converts -> exactly one wins.
          const claimed = await tx.enquiry.updateMany({
            where: {
              id: enquiryId, instituteId: t.instituteId, status: { not: 'CONVERTED' },
              ...(dto.version !== undefined ? { version: dto.version } : {}),
            },
            data: { status: 'CONVERTED', version: { increment: 1 } },
          });
          if (claimed.count === 0) {
            const enq = await tx.enquiry.findFirst({ where: { id: enquiryId, instituteId: t.instituteId } });
            if (!enq) throw new NotFoundException('Enquiry not found');
            if (dto.version !== undefined && enq.version !== dto.version && enq.status !== 'CONVERTED') {
              throw new ConflictException('This enquiry was changed by someone else. Refresh and try again.');
            }
            throw new ConflictException('Enquiry already converted');
          }
        }

        if (courseId) {
          const c = await tx.course.findFirst({ where: { id: courseId, instituteId: t.instituteId }, select: { id: true } });
          if (!c) throw new NotFoundException('Course not found');
        }
        let batch: any = null;
        if (dto.batchId) {
          // Same advisory lock as academics enroll (ATT-14/15): admission and
          // direct enroll serialize on one key, capacity rechecked inside.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`batch-enroll:${dto.batchId}`}))`;
          await tx.$queryRaw`SELECT id FROM "Batch" WHERE id = ${dto.batchId} FOR UPDATE`;
          batch = await tx.batch.findFirst({ where: { id: dto.batchId, instituteId: t.instituteId } });
          if (!batch) throw new NotFoundException('Batch not found');
          if (courseId && batch.courseId !== courseId) {
            throw new BadRequestException('Batch does not belong to the selected course');
          }
        }

        let student = await tx.user.findUnique({ where: { email: email! } });
        let created = false;
        if (!student) {
          student = await tx.user.create({
            data: {
              name: name!, email: email!, phone, passwordHash: studentHash,
              emailVerified: true, mustChangePassword: true,
            },
          });
          created = true;
        }
        const existingMember = await tx.membership.findUnique({
          where: { userId_instituteId: { userId: student.id, instituteId: t.instituteId } },
        });
        if (existingMember && existingMember.role !== 'STUDENT') {
          // Never silently demote staff (or a parent) to STUDENT via admission.
          throw new ConflictException(
            `This email already belongs to a ${existingMember.role.toLowerCase()} in this institute and cannot be admitted as a student`,
          );
        }
        if (existingMember?.status === 'ACTIVE') {
          throw new ConflictException('This student is already admitted to this institute');
        }

        // Plan cap, counted under the institute lock (re-activation also adds an active student).
        const planExpired = institute.plan === 'PRO' && institute.planExpiresAt && institute.planExpiresAt < new Date();
        if (institute.plan === 'FREE' || planExpired) {
          const count = await tx.membership.count({
            where: { instituteId: t.instituteId, role: 'STUDENT', status: 'ACTIVE' },
          });
          if (count >= FREE_PLAN_STUDENT_CAP) {
            throw new HttpException(
              `Free plan limit reached (${FREE_PLAN_STUDENT_CAP} students). Upgrade to Pro to add more students.`,
              HttpStatus.PAYMENT_REQUIRED,
            );
          }
        }

        const membership = existingMember
          ? await tx.membership.update({ where: { id: existingMember.id }, data: { role: 'STUDENT', status: 'ACTIVE' } })
          : await tx.membership.create({ data: { userId: student.id, instituteId: t.instituteId, role: 'STUDENT' } });

        let enrollment = null;
        if (batch) {
          const already = await tx.enrollment.findUnique({
            where: { batchId_studentId: { batchId: batch.id, studentId: student.id } },
          });
          if (!already) {
            const enrolled = await tx.enrollment.count({ where: { batchId: batch.id, instituteId: t.instituteId } });
            if (enrolled >= batch.capacity) throw new BadRequestException('Batch is full');
            enrollment = await tx.enrollment.create({
              data: { instituteId: t.instituteId, batchId: batch.id, studentId: student.id },
            });
          } else {
            enrollment = already;
          }
        }

        const feeInstallments = [];
        let discountRecorded = false;
        for (const inst of installments) {
          if (inst.amount === 0) continue; // nothing to collect on a ₹0 installment
          feeInstallments.push(
            await tx.feeInstallment.create({
              data: {
                instituteId: t.instituteId, studentId: student.id, courseId,
                amount: inst.amount, discount: discountRecorded ? 0 : discount,
                dueDate: new Date(inst.dueDate),
                // Due today is PENDING (due), not OVERDUE.
                status: deriveInstallmentStatus({ amount: inst.amount, paidAmount: 0, dueDate: inst.dueDate }),
              },
            }),
          );
          discountRecorded = true;
        }

        // Optional parent account + PENDING consent link (no access until parent accepts).
        let parent: any = null;
        let parentCreated = false;
        let parentLink: any = null;
        if (parentEmail) {
          parent = await tx.user.findUnique({ where: { email: parentEmail } });
          if (!parent) {
            parent = await tx.user.create({
              data: {
                name: dto.parentName ?? 'Parent', email: parentEmail, phone: dto.parentPhone,
                passwordHash: parentHash, emailVerified: true, mustChangePassword: true,
              },
            });
            parentCreated = true;
          }
          if (parent.id === student.id) {
            throw new BadRequestException('Parent email cannot be the same as the student email');
          }
          const parentMember = await tx.membership.findUnique({
            where: { userId_instituteId: { userId: parent.id, instituteId: t.instituteId } },
          });
          if (!parentMember) {
            await tx.membership.create({
              data: { userId: parent.id, instituteId: t.instituteId, role: 'PARENT' },
            });
          } else if (parentMember.role === 'PARENT' && parentMember.status !== 'ACTIVE') {
            await tx.membership.update({ where: { id: parentMember.id }, data: { status: 'ACTIVE' } });
          }
          // Existing staff/student memberships keep their role untouched.
          parentLink = await tx.parentChild.upsert({
            where: { parentId_childId_instituteId: { parentId: parent.id, childId: student.id, instituteId: t.instituteId } },
            create: { parentId: parent.id, childId: student.id, instituteId: t.instituteId, status: 'PENDING' },
            update: {}, // an already-ACTIVE (consented) link stays ACTIVE; PENDING stays PENDING
          });
        }

        if (enquiryId) {
          await tx.enquiry.update({
            where: { id: enquiryId },
            data: { convertedStudentId: student.id },
          });
        }
        return {
          student, membership, enrollment, feeInstallments, parent, parentCreated, parentLink,
          created, instituteName: institute.name,
        };
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new ConflictException('This admission conflicts with an existing record (already admitted or converted)');
      }
      throw e;
    }

    // ---- Notifications / mail (never contains a password) ----
    if (result.created && !generatedLogin) {
      await this.mail.sendGeneric(
        email, `Welcome to ${result.instituteName}`,
        `You have been admitted to ${result.instituteName}. The institute office will share your login credentials; please change the temporary password after your first login.`,
        `${process.env.CLIENT_URL || 'http://localhost:3000'}/login`,
      );
    }
    await this.notifications.notify([result.student.id], t.instituteId, 'Admission confirmed', `Welcome to ${result.instituteName}`, '/app/dashboard', 'ADMISSION');
    if (result.parent && result.parentLink?.status === 'PENDING') {
      await this.notifications.notify(
        [result.parent.id], t.instituteId, 'Parent link request',
        `${result.instituteName} wants to link you as a parent of ${result.student.name}. Open the app to accept or decline.`,
        '/app/dashboard', 'PARENT_LINK',
      );
      if (!result.parent.email.endsWith('.local')) await this.mail.sendGeneric(
        result.parent.email, `Parent link request from ${result.instituteName}`,
        `${result.instituteName} has requested to link your account as a parent of ${result.student.name}. ` +
          `You will only see the student's information after you log in and accept this request. ` +
          `If you did not expect this, you can ignore this email or decline the request in the app.`,
        `${process.env.CLIENT_URL || 'http://localhost:3000'}/login`,
      );
    }
    this.realtime.changed(t.instituteId, 'students', 'created', result.student.id);
    if (enquiryId) this.realtime.changed(t.instituteId, 'enquiries', 'updated', enquiryId);
    await this.audit.log(t.instituteId, actor.id, enquiryId ? 'CONVERT' : 'ADMIT', 'student', result.student.id, { studentName: result.student.name });
    return {
      student: { id: result.student.id, name: result.student.name, email: result.student.email, phone: result.student.phone },
      membership: result.membership,
      enrollment: result.enrollment,
      installments: result.feeInstallments,
      parent: result.parent ? { id: result.parent.id, email: result.parent.email } : null,
      parentLinkStatus: result.parentLink?.status ?? null,
      // One-time handover to the authorized staff member; shown once, never logged or emailed.
      credentials: result.created
        ? { loginEmail: email, temporaryPassword: studentTempPassword, mustChangePassword: true, generatedLogin }
        : null,
      parentCredentials: result.parentCreated
        ? { loginEmail: parentEmail, temporaryPassword: parentTempPassword, mustChangePassword: true, generatedLogin: parentGeneratedLogin }
        : null,
    };
  }

  /** Parent consent: list my pending links in this institute. */
  async myParentLinks(t: TenantContext, user: RequestUser) {
    const links = await this.prisma.parentChild.findMany({
      where: { instituteId: t.instituteId, parentId: user.id },
      orderBy: { createdAt: 'desc' },
    });
    const children = links.length
      ? await this.prisma.user.findMany({
          where: { id: { in: links.map((l) => l.childId) } },
          select: { id: true, name: true },
        })
      : [];
    const byId = new Map(children.map((c) => [c.id, c.name]));
    return links.map((l) => ({ id: l.id, childId: l.childId, childName: byId.get(l.childId) ?? null, status: l.status, createdAt: l.createdAt }));
  }

  async decideParentLink(t: TenantContext, user: RequestUser, id: string, accept: boolean) {
    const link = await this.prisma.parentChild.findFirst({
      where: { id, instituteId: t.instituteId, parentId: user.id },
    });
    if (!link) throw new NotFoundException('Parent link request not found');
    if (link.status === 'ACTIVE') {
      if (accept) return { id: link.id, status: 'ACTIVE' };
      throw new BadRequestException('This link is already active; ask the institute to remove it');
    }
    if (!accept) {
      await this.prisma.parentChild.delete({ where: { id: link.id } });
      await this.audit.log(t.instituteId, user.id, 'PARENT_LINK_DECLINE', 'parentChild', link.id);
      return { id: link.id, status: 'DECLINED' };
    }
    const claimed = await this.prisma.parentChild.updateMany({
      where: { id: link.id, instituteId: t.instituteId, parentId: user.id, status: 'PENDING' },
      data: { status: 'ACTIVE' },
    });
    if (claimed.count === 0) throw new ConflictException('This link request has already been decided');
    this.realtime.changed(t.instituteId, 'students', 'updated', link.childId);
    await this.audit.log(t.instituteId, user.id, 'PARENT_LINK_ACCEPT', 'parentChild', link.id);
    return { id: link.id, status: 'ACTIVE' };
  }

  async students(t: TenantContext, user: RequestUser, search?: string, batchId?: string, limit?: string, offset?: string, q: ListQuery & { courseId?: string; status?: string } = {}) {
    const paging = parsePaging({ ...q, limit, offset }, 500, 500);
    const take = paging.take;
    const skip = paging.skip;
    if (q.status !== undefined && !['ACTIVE', 'INACTIVE'].includes(q.status)) {
      throw new BadRequestException('status must be ACTIVE or INACTIVE');
    }
    const visible = await feeVisibleStudentIds(this.prisma, user, t);
    let studentIds: string[] | undefined = visible ?? undefined;
    // PR7 item 4: teacher list = own-batch students only (feeVisible treats
    // every staff role as unrestricted, which leaked all students+contacts).
    if (t.role === Role.TEACHER) {
      studentIds = (await visibleStudentIds(this.prisma, user, t)) ?? [];
    }
    if (batchId || q.courseId) {
      const enr = await this.prisma.enrollment.findMany({
        where: {
          instituteId: t.instituteId,
          ...(batchId ? { batchId } : {}),
          ...(q.courseId ? { batch: { courseId: q.courseId } } : {}),
        },
      });
      const inBatch = enr.map((e) => e.studentId);
      studentIds = studentIds ? studentIds.filter((id) => inBatch.includes(id)) : inBatch;
    }
    const term = searchTerm(search ?? q.search);
    const orderBy = parseSort(q.sort, {
      name: (dir) => ({ user: { name: dir } }),
      createdAt: (dir) => ({ createdAt: dir }),
      email: (dir) => ({ user: { email: dir } }),
    }, { createdAt: 'asc' });
    const memberWhere: any = {
        instituteId: t.instituteId, role: 'STUDENT', status: (q.status ?? 'ACTIVE') as any,
        ...(studentIds ? { userId: { in: studentIds } } : {}),
        ...(term
          ? { user: { OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }, { phone: { contains: term } }] } }
          : {}),
    };
    const [members, total] = await Promise.all([
      this.prisma.membership.findMany({
      where: memberWhere,
      // PR7 item 9: select only displayed user fields (include:{user:true}
      // loaded passwordHash/tokenVersion for up to 500 rows per cold load).
      include: { user: { select: { id: true, name: true, email: true, phone: true, avatarUrl: true } } },
      orderBy, take, skip,
      }),
      paging.paged ? this.prisma.membership.count({ where: memberWhere }) : Promise.resolve(0),
    ]);
    const ids = members.map((m) => m.userId);
    const [enrollments, installments, parentLinks] = await Promise.all([
      this.prisma.enrollment.findMany({
        where: { instituteId: t.instituteId, studentId: { in: ids } },
        include: { batch: { select: { id: true, name: true, courseId: true, course: { select: { id: true, name: true } } } } },
      }),
      // Only the fields the summary math needs, not full installment rows.
      t.role === Role.TEACHER
        ? Promise.resolve([] as any[])
        : this.prisma.feeInstallment.findMany({
            where: { instituteId: t.instituteId, studentId: { in: ids } },
            select: { studentId: true, amount: true, paidAmount: true, status: true, dueDate: true },
          }),
      this.prisma.parentChild.findMany({ where: { instituteId: t.instituteId, childId: { in: ids } } }),
    ]);
    const parentUsers = parentLinks.length
      ? await this.prisma.user.findMany({
          where: { id: { in: [...new Set(parentLinks.map((l) => l.parentId))] } },
          select: { id: true, name: true, email: true, phone: true },
        })
      : [];
    const parentById = new Map(parentUsers.map((u) => [u.id, u]));
    const mapped = members.map((m) => {
      const fees = installments.filter((f) => f.studentId === m.userId);
      const feeSummary = summarizeInstallments(fees);
      const myEnrollments = enrollments.filter((e) => e.studentId === m.userId);
      // Course comes via batch enrolment (PR6 item 1: the list UI read
      // s.course/s.parentName which this endpoint never returned, so every
      // student showed Course/Parent "—").
      const courses = [...new Map(
        myEnrollments.map((e) => e.batch.course).filter(Boolean).map((c: any) => [c.id, c]),
      ).values()];
      const parents = parentLinks
        .filter((l) => l.childId === m.userId)
        .map((l) => ({ ...parentById.get(l.parentId), linkStatus: l.status }))
        .filter((x) => x.id);
      // Prefer a consented (ACTIVE) parent for the flat display fields.
      const primaryParent = parents.find((x) => x.linkStatus === 'ACTIVE') ?? parents[0] ?? null;
      return {
        id: m.userId, membershipId: m.id, name: m.user.name, email: m.user.email, phone: m.user.phone,
        avatarUrl: m.user.avatarUrl, role: m.role, status: m.status,
        joinedAt: m.createdAt, createdAt: m.createdAt, admittedAt: m.createdAt,
        course: courses[0] ?? null, courses,
        parentName: primaryParent?.name ?? null,
        parentPhone: primaryParent?.phone ?? null,
        parentLinkStatus: primaryParent?.linkStatus ?? null,
        parents,
        batches: myEnrollments.map((e) => e.batch),
        // Teachers never see fee figures (fees API already excludes them).
        ...(t.role === Role.TEACHER ? {} : {
          feeTotal: fees.reduce((s, f) => s + f.amount, 0),
          feePaid: fees.reduce((s, f) => s + f.paidAmount, 0),
          // feeDue kept as the total remaining balance (incl. future
          // installments); feeOutstanding is due + overdue only.
          feeDue: feeSummary.totalRemaining,
          feeOutstanding: feeSummary.outstanding,
          feeTotalRemaining: feeSummary.totalRemaining,
        }),
      };
    });
    return pagedResult(mapped, total, paging);
  }

  async studentDetail(t: TenantContext, user: RequestUser, id: string) {
    const visible = await feeVisibleStudentIds(this.prisma, user, t);
    if (visible !== null && !visible.includes(id)) throw new NotFoundException('Student not found');
    if (t.role === Role.TEACHER) {
      const own = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      if (!own.includes(id)) throw new NotFoundException('Student not found');
    }
    const member = await this.prisma.membership.findFirst({
      where: { instituteId: t.instituteId, userId: id, role: 'STUDENT' }, include: { user: true },
    });
    if (!member) throw new NotFoundException('Student not found');
    const [enrollments, installments, attendance, parents] = await Promise.all([
      this.prisma.enrollment.findMany({ where: { instituteId: t.instituteId, studentId: id }, include: { batch: { include: { course: { select: { id: true, name: true } } } } } }),
      this.prisma.feeInstallment.findMany({ where: { instituteId: t.instituteId, studentId: id }, orderBy: { dueDate: 'asc' } }),
      this.prisma.attendanceRecord.findMany({ where: { instituteId: t.instituteId, studentId: id } }),
      this.prisma.parentChild.findMany({ where: { instituteId: t.instituteId, childId: id } }),
    ]);
    const parentUsers = parents.length
      ? await this.prisma.user.findMany({ where: { id: { in: parents.map((p) => p.parentId) } }, select: { id: true, name: true, email: true, phone: true } })
      : [];
    const linkStatus = new Map(parents.map((p) => [p.parentId, p.status]));
    const courses = [...new Map(
      enrollments.map((e) => e.batch.course).filter(Boolean).map((c: any) => [c.id, c]),
    ).values()];
    const parentRows = parentUsers.map((p) => ({ ...p, linkStatus: linkStatus.get(p.id) ?? null }));
    const primaryParent = parentRows.find((x) => x.linkStatus === 'ACTIVE') ?? parentRows[0] ?? null;
    const base: any = {
      id: member.userId, membershipId: member.id, name: member.user.name, email: member.user.email,
      phone: member.user.phone, avatarUrl: member.user.avatarUrl, status: member.status,
      joinedAt: member.createdAt, createdAt: member.createdAt, admittedAt: member.createdAt,
      course: courses[0] ?? null, courses,
      parentName: primaryParent?.name ?? null,
      parentPhone: primaryParent?.phone ?? null,
      parentLinkStatus: primaryParent?.linkStatus ?? null,
      batches: enrollments.map((e) => e.batch),
      ...(t.role === Role.TEACHER ? {} : {
        installments: installments.map((f) => ({
          ...f, balance: installmentBalance(f), status: deriveInstallmentStatus(f),
        })),
        feeTotal: installments.reduce((s, f) => s + f.amount, 0),
        feePaid: installments.reduce((s, f) => s + f.paidAmount, 0),
        feeDue: summarizeInstallments(installments).totalRemaining,
        feeOutstanding: summarizeInstallments(installments).outstanding,
        feeTotalRemaining: summarizeInstallments(installments).totalRemaining,
      }),
      parents: parentRows,
      attendance: (() => {
        const c = summarizeAttendance(attendance);
        return {
          total: c.total, present: c.present, absent: c.absent,
          leave: c.leave, holiday: c.holiday,
          // No countable records = no data (null), never a fake 100%.
          percentage: c.percentage,
        };
      })(),
    };
    // Receptionist: basic only, no marks detail.
    if (t.role !== Role.RECEPTIONIST) {
      const attempts = await this.prisma.testAttempt.findMany({
        where: { instituteId: t.instituteId, studentId: id, submittedAt: { not: null } },
        include: { test: { select: { id: true, title: true } } },
        orderBy: { submittedAt: 'desc' }, take: 20,
      });
      base.testAttempts = attempts;
      base.marksVisible = true;
    } else {
      base.marksVisible = false;
    }
    return base;
  }

  async updateStudent(t: TenantContext, actor: RequestUser, id: string, dto: UpdateStudentDto) {
    const member = await this.prisma.membership.findFirst({
      where: { instituteId: t.instituteId, userId: id, role: 'STUDENT' },
    });
    if (!member) throw new NotFoundException('Student not found');
    if (dto.avatarUrl) {
      let ok = false;
      try {
        const u = new URL(dto.avatarUrl);
        ok = u.protocol === 'https:' || u.protocol === 'http:';
      } catch { ok = false; }
      if (!ok) throw new BadRequestException('avatarUrl must be a valid http(s) URL');
    }
    assertPhone(dto.phone);
    if (dto.toBatchId) {
      const target = await this.prisma.batch.findFirst({
        where: { id: dto.toBatchId, instituteId: t.instituteId },
      });
      if (!target) throw new NotFoundException('Batch not found');
      if (!target.isActive) throw new BadRequestException('Cannot transfer a student into an inactive batch');
      const enrolledCount = await this.prisma.enrollment.count({
        where: { instituteId: t.instituteId, batchId: dto.toBatchId },
      });
      const already = await this.prisma.enrollment.findFirst({
        where: { instituteId: t.instituteId, batchId: dto.toBatchId, studentId: id },
      });
      if (!already && enrolledCount >= target.capacity) {
        throw new BadRequestException(`Batch ${target.name} is full (${target.capacity} students)`);
      }
      await this.prisma.$transaction(async (tx) => {
        await tx.enrollment.deleteMany({
          where: {
            instituteId: t.instituteId, studentId: id,
            ...(dto.fromBatchId ? { batchId: dto.fromBatchId } : {}),
          },
        });
        await tx.enrollment.upsert({
          where: { batchId_studentId: { batchId: dto.toBatchId!, studentId: id } },
          create: { instituteId: t.instituteId, batchId: dto.toBatchId!, studentId: id },
          update: {},
        });
      });
      await this.audit.log(t.instituteId, actor.id, 'TRANSFER', 'student', id, {
        fromBatchId: dto.fromBatchId ?? null, toBatchId: dto.toBatchId,
      });
    }
    if (dto.status && dto.status !== member.status) {
      await this.prisma.membership.update({ where: { id: member.id }, data: { status: dto.status as any } });
      if (dto.status === 'INACTIVE') {
        await this.realtime.evictFromInstitute(id, t.instituteId).catch(() => undefined);
      } else {
        await this.realtime.syncUserRooms(id).catch(() => undefined);
      }
      await this.audit.log(t.instituteId, actor.id, dto.status === 'INACTIVE' ? 'DEACTIVATE' : 'REACTIVATE', 'student', id, { studentId: id });
    }
    const data: any = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.phone !== undefined) data.phone = dto.phone;
    if (dto.avatarUrl !== undefined) data.avatarUrl = dto.avatarUrl || null;
    const user = await this.prisma.user.update({ where: { id }, data });
    this.realtime.changed(t.instituteId, 'students', 'updated', id);
    await this.audit.log(t.instituteId, actor.id, 'UPDATE', 'student', id, { studentName: user.name, changedFields: Object.keys(data) });
    return { id: user.id, name: user.name, email: user.email, phone: user.phone, avatarUrl: user.avatarUrl, status: dto.status ?? member.status };
  }
}

@ApiTags('enquiries-students')
@ApiBearerAuth()
@Controller()
export class EnquiriesController {
  constructor(private svc: EnquiriesService) {}
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Get('enquiries')
  list(@Tenant() t: TenantContext, @Query('status') s?: string, @Query() q?: any) { return this.svc.list(t, s, q ?? {}); }
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Post('enquiries')
  create(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: EnquiryDto) { return this.svc.create(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Get('enquiries/assignees')
  assignees(@Tenant() t: TenantContext) { return this.svc.assignees(t); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Get('enquiries/follow-ups/due')
  dueFollowUps(@Tenant() t: TenantContext) { return this.svc.dueFollowUps(t); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Get('enquiries/:id/follow-ups')
  listFollowUps(@Tenant() t: TenantContext, @Param('id') id: string) { return this.svc.listFollowUps(t, id); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Post('enquiries/:id/follow-ups')
  addFollowUp(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: FollowUpDto) { return this.svc.addFollowUp(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Patch('enquiries/:id')
  update(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: EnquiryDto) { return this.svc.update(t, u, id, d); }
  // DELETE route was missing entirely (PR5 item 2): the frontend called it
  // and Nest answered "Cannot DELETE /api/v1/enquiries/..." raw to the user.
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Delete('enquiries/:id')
  remove(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.remove(t, u, id); }
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Post('enquiries/:id/convert')
  convert(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: AdmissionDto) { return this.svc.admit(t, u, d, id); }

  @Get('students') students(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('search') s?: string, @Query('batchId') b?: string, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.students(t, u, s, b, l, o, q ?? {}); }
  @Get('students/:id') student(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.studentDetail(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Patch('students/:id')
  updateStudent(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: UpdateStudentDto) { return this.svc.updateStudent(t, u, id, d); }
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Post('students')
  admit(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: AdmissionDto) { return this.svc.admit(t, u, d); }

  // Parent consent flow: the linked parent accepts/declines their own request.
  @Get('parent-links/mine') myParentLinks(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser) { return this.svc.myParentLinks(t, u); }
  @Post('parent-links/:id/accept') acceptParentLink(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.decideParentLink(t, u, id, true); }
  @Post('parent-links/:id/decline') declineParentLink(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.decideParentLink(t, u, id, false); }
}

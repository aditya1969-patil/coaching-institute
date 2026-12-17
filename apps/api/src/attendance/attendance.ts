import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Injectable,
  NotFoundException, Param, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsEnum, IsOptional, IsString, MaxLength, ValidateNested,
} from 'class-validator';
import { AttendanceStatus, instituteDayStart, Role, summarizeAttendance } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { assertStudentVisible, scopedBatchIds, visibleStudentIds } from '../common/scope';
import { dateRangeWhere, ListQuery, pagedResult, parsePaging, parseSort, searchTerm } from '../common/list';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService, NotificationsService } from '../core/notifications.service';

const Trim = () =>
  Transform(({ value }: any) => (typeof value === 'string' ? value.trim() : value));

export class AttendanceRecordInput {
  @Trim() @IsString() @MaxLength(64) studentId!: string;
  @IsEnum(AttendanceStatus) status!: AttendanceStatus;
}
export class HolidayDto {
  @IsDateString() date!: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) batchId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(300) reason?: string;
}
export class MarkAttendanceDto {
  @Trim() @IsString() @MaxLength(64) batchId!: string;
  @IsDateString() date!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000)
  @ValidateNested({ each: true }) @Type(() => AttendanceRecordInput)
  records!: AttendanceRecordInput[];
}

// Attendance dates are institute calendar dates stored as UTC midnight.
// A YYYY-MM-DD string is taken literally (no timezone shift); a timestamp
// is reduced to its institute calendar date.
const dayStart = (d: string | Date) => {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const [y, m, day] = d.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, day));
    return date.toISOString().slice(0, 10) === d ? date : new Date(NaN);
  }
  return instituteDayStart(new Date(d));
};
const BACKDATE_LIMIT_DAYS = 30; // ATT-03: no rewriting ancient attendance

function page(limit?: string, offset?: string, def = 100) {
  const l = limit === undefined ? def : Number(limit);
  const o = offset === undefined ? 0 : Number(offset);
  if (!Number.isInteger(l) || l < 1 || !Number.isInteger(o) || o < 0) {
    throw new BadRequestException('limit/offset must be positive integers');
  }
  return { take: Math.min(l, 100), skip: Math.min(o, 100_000) };
}

@Injectable()
export class AttendanceService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private audit: AuditService,
    private notifications: NotificationsService,
  ) {}

  async mark(t: TenantContext, user: RequestUser, dto: MarkAttendanceDto) {
    const batch = await this.prisma.batch.findFirst({ where: { id: dto.batchId, instituteId: t.instituteId } });
    if (!batch) throw new NotFoundException('Batch not found');
    if (t.role === Role.TEACHER && batch.teacherId !== user.id) {
      throw new ForbiddenException('Teachers can mark attendance only for their own batches');
    }
    const date = dayStart(dto.date);
    if (Number.isNaN(date.getTime())) throw new BadRequestException('Invalid date');
    const today = instituteDayStart();
    // Future institute dates are rejected outright (PR6 item 5): marking
    // tomorrow "present" today is never correct. Backdate: 30 days (ATT-03).
    if (date.getTime() > today.getTime()) {
      throw new BadRequestException('Attendance cannot be marked for a future date');
    }
    if (date.getTime() < today.getTime() - BACKDATE_LIMIT_DAYS * 24 * 3600 * 1000) {
      throw new BadRequestException(`Attendance can only be marked for the last ${BACKDATE_LIMIT_DAYS} days`);
    }
    const holiday = await this.prisma.attendanceHoliday.findFirst({
      where: {
        instituteId: t.instituteId, date,
        OR: [{ batchId: dto.batchId }, { batchId: null }],
      },
    });
    if (holiday) {
      throw new BadRequestException(
        `This date is marked as a holiday${holiday.reason ? ` (${holiday.reason})` : ''} — attendance is not expected. Remove the holiday first if classes were held.`,
      );
    }
    const studentIds = dto.records.map((r) => r.studentId);
    if (new Set(studentIds).size !== studentIds.length) {
      throw new BadRequestException('Duplicate student in attendance records');
    }
    // Every marked student must actually be enrolled in this batch —
    // otherwise arbitrary user ids could be written into the tenant.
    const enrolled = await this.prisma.enrollment.findMany({
      where: { batchId: dto.batchId, instituteId: t.instituteId },
      select: { studentId: true },
    });
    const enrolledIds = new Set(enrolled.map((e) => e.studentId));
    if (dto.records.some((r) => !enrolledIds.has(r.studentId))) {
      throw new BadRequestException('All marked students must be enrolled in this batch');
    }
    const session = await this.prisma.$transaction(async (tx) => {
      const s = await tx.attendanceSession.upsert({
        where: { batchId_date: { batchId: dto.batchId, date } },
        create: { instituteId: t.instituteId, batchId: dto.batchId, date, takenById: user.id },
        update: { takenById: user.id },
      });
      for (const r of dto.records) {
        await tx.attendanceRecord.upsert({
          where: { sessionId_studentId: { sessionId: s.id, studentId: r.studentId } },
          create: { instituteId: t.instituteId, sessionId: s.id, studentId: r.studentId, status: r.status as any },
          update: { status: r.status as any },
        });
      }
      return s;
    });
    const absent = dto.records.filter((r) => r.status === AttendanceStatus.ABSENT);
    for (const r of absent) {
      const parents = await this.notifications.parentsOf(t.instituteId, r.studentId);
      await this.notifications.notify(
        [r.studentId, ...parents], t.instituteId,
        'Marked absent', `Absent in ${batch.name} on ${date.toDateString()}`, '/app/attendance', 'ATTENDANCE',
      );
    }
    this.realtime.changed(t.instituteId, 'attendance', 'updated', session.id);
    await this.audit.log(t.instituteId, user.id, 'MARK', 'attendance', session.id, { batchId: dto.batchId, count: dto.records.length });
    return this.list(t, user, dto.batchId, dto.date);
  }

  /** Holidays applying to the given batches (batch-specific + institute-wide). */
  private async holidaysInRange(instituteId: string, batchIds: string[] | null, from?: Date, to?: Date) {
    return this.prisma.attendanceHoliday.findMany({
      where: {
        instituteId,
        ...(batchIds ? { OR: [{ batchId: null }, { batchId: { in: batchIds } }] } : {}),
        ...(from || to ? { date: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
      },
      include: { batch: { select: { id: true, name: true } } },
      orderBy: { date: 'desc' },
    });
  }

  async listHolidays(t: TenantContext, user: RequestUser, q: { batchId?: string; from?: string; to?: string } = {}) {
    const scope = await scopedBatchIds(this.prisma, user, t);
    if (scope && q.batchId && !scope.includes(q.batchId)) return [];
    const from = q.from ? dayStart(q.from) : undefined;
    const to = q.to ? dayStart(q.to) : undefined;
    if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) {
      throw new BadRequestException('Invalid date');
    }
    const rows = await this.holidaysInRange(t.instituteId, q.batchId ? [q.batchId] : scope, from, to);
    return rows.map((h) => ({ ...h, isHoliday: true, status: 'HOLIDAY' }));
  }

  async createHoliday(t: TenantContext, user: RequestUser, dto: HolidayDto) {
    const date = dayStart(dto.date);
    if (Number.isNaN(date.getTime())) throw new BadRequestException('Invalid date');
    const today = instituteDayStart();
    if (date.getTime() < today.getTime() - BACKDATE_LIMIT_DAYS * 24 * 3600 * 1000) {
      throw new BadRequestException(`Holidays can only be marked for the last ${BACKDATE_LIMIT_DAYS} days or future dates`);
    }
    if (date.getTime() > today.getTime() + 365 * 24 * 3600 * 1000) {
      throw new BadRequestException('Holiday date is too far in the future');
    }
    let batch: { id: string; name: string; teacherId: string | null } | null = null;
    if (dto.batchId) {
      batch = await this.prisma.batch.findFirst({
        where: { id: dto.batchId, instituteId: t.instituteId },
        select: { id: true, name: true, teacherId: true },
      });
      if (!batch) throw new NotFoundException('Batch not found');
      if (t.role === Role.TEACHER) {
        const scope = (await scopedBatchIds(this.prisma, user, t)) ?? [];
        if (!scope.includes(dto.batchId)) {
          throw new ForbiddenException('Teachers can mark holidays only for their own batches');
        }
      }
    } else if (t.role === Role.TEACHER) {
      throw new ForbiddenException('Only Owner/Admin can mark an institute-wide holiday');
    }
    const duplicate = await this.prisma.attendanceHoliday.findFirst({
      where: { instituteId: t.instituteId, date, batchId: dto.batchId ?? null },
    });
    if (duplicate) throw new BadRequestException('A holiday is already marked for this date');
    const covering = await this.prisma.attendanceHoliday.findFirst({
      where: {
        instituteId: t.instituteId, date,
        OR: dto.batchId ? [{ batchId: null }] : [{ batchId: { not: null } }],
      },
    });
    if (covering && !dto.batchId) {
      throw new BadRequestException('Some batches already have a holiday on this date — remove those first for an institute-wide holiday');
    }
    if (covering && dto.batchId) {
      throw new BadRequestException('This date is already an institute-wide holiday');
    }
    const session = await this.prisma.attendanceSession.findFirst({
      where: { instituteId: t.instituteId, date, ...(dto.batchId ? { batchId: dto.batchId } : {}) },
      select: { id: true },
    });
    if (session) {
      throw new BadRequestException('Attendance is already marked for this date — it cannot also be a holiday');
    }
    const holiday = await this.prisma.attendanceHoliday.create({
      data: {
        instituteId: t.instituteId, batchId: dto.batchId ?? null, date,
        reason: dto.reason || null, createdById: user.id,
      },
      include: { batch: { select: { id: true, name: true } } },
    });
    let studentIds: string[] = [];
    if (dto.batchId) {
      const enr = await this.prisma.enrollment.findMany({
        where: { instituteId: t.instituteId, batchId: dto.batchId }, select: { studentId: true },
      });
      studentIds = enr.map((e) => e.studentId);
    } else {
      const members = await this.prisma.membership.findMany({
        where: { instituteId: t.instituteId, role: 'STUDENT', status: 'ACTIVE' }, select: { userId: true },
      });
      studentIds = members.map((m) => m.userId);
    }
    const parentIds = (await Promise.all(studentIds.map((id) => this.notifications.parentsOf(t.instituteId, id)))).flat();
    await this.notifications.notify(
      [...studentIds, ...parentIds], t.instituteId, 'Holiday',
      `${batch ? batch.name : 'Institute'} holiday on ${date.toISOString().slice(0, 10)}${dto.reason ? ` — ${dto.reason}` : ''}`,
      '/app/attendance', 'HOLIDAY',
    );
    this.realtime.changed(t.instituteId, 'attendance', 'updated', holiday.id);
    await this.audit.log(t.instituteId, user.id, 'CREATE', 'holiday', holiday.id, {
      summary: `Marked holiday ${date.toISOString().slice(0, 10)}${batch ? ` for ${batch.name}` : ' (institute-wide)'}${dto.reason ? ` — ${dto.reason}` : ''}`,
    });
    return { ...holiday, isHoliday: true, status: 'HOLIDAY' };
  }

  async deleteHoliday(t: TenantContext, user: RequestUser, id: string) {
    const holiday = await this.prisma.attendanceHoliday.findFirst({
      where: { id, instituteId: t.instituteId },
      include: { batch: { select: { id: true, name: true } } },
    });
    if (!holiday) throw new NotFoundException('Holiday not found');
    if (t.role === Role.TEACHER) {
      const scope = (await scopedBatchIds(this.prisma, user, t)) ?? [];
      if (!holiday.batchId || !scope.includes(holiday.batchId)) {
        throw new ForbiddenException('Teachers can remove holidays only for their own batches');
      }
    }
    await this.prisma.attendanceHoliday.delete({ where: { id } });
    this.realtime.changed(t.instituteId, 'attendance', 'updated', id);
    await this.audit.log(t.instituteId, user.id, 'DELETE', 'holiday', id, {
      summary: `Removed holiday ${holiday.date.toISOString().slice(0, 10)}${holiday.batch ? ` for ${holiday.batch.name}` : ' (institute-wide)'}`,
    });
    return { message: 'Holiday removed' };
  }

  async list(t: TenantContext, user: RequestUser, batchId?: string, date?: string, limit?: string, offset?: string, status?: string, q: ListQuery & { from?: string; to?: string } = {}) {
    const STATUSES = [...Object.values(AttendanceStatus), 'HOLIDAY'];
    if (status !== undefined && !STATUSES.includes(status)) {
      throw new BadRequestException(`status must be one of ${STATUSES.join(', ')}`);
    }
    let dateFilter: Date | undefined;
    if (date) {
      dateFilter = dayStart(date);
      if (Number.isNaN(dateFilter.getTime())) throw new BadRequestException('Invalid date');
    }
    const scope = await scopedBatchIds(this.prisma, user, t);
    const paging = parsePaging({ ...q, limit, offset });
    if (scope && batchId && !scope.includes(batchId)) return pagedResult([], 0, paging);
    let searchIds: string[] | undefined;
    const term = searchTerm(q.search);
    if (term) {
      const users = await this.prisma.user.findMany({
        where: { name: { contains: term, mode: 'insensitive' } }, select: { id: true }, take: 1000,
      });
      searchIds = users.map((u) => u.id);
    }
    const range = dateRangeWhere('date', q.from, q.to) as any;
    const where: any = {
      instituteId: t.instituteId,
      ...(batchId ? { batchId } : scope ? { batchId: { in: scope } } : {}),
      ...(dateFilter ? { date: dateFilter } : range ?? {}),
      ...(((status && status !== 'HOLIDAY') || searchIds)
        ? { records: { some: { ...(status && status !== 'HOLIDAY' ? { status: status as any } : {}), ...(searchIds ? { studentId: { in: searchIds } } : {}) } } }
        : {}),
    };
    const orderBy = parseSort(q.sort, {
      date: (dir) => ({ date: dir }),
      createdAt: (dir) => ({ createdAt: dir }),
    }, { date: 'desc' });
    const dir = (orderBy as any).date ?? 'desc';
    const includeHolidays = !searchIds && (!status || status === 'HOLIDAY');
    const holidayFrom = dateFilter ?? range?.date?.gte;
    const holidayTo = dateFilter ?? (range?.date?.lt ? new Date(range.date.lt.getTime() - 1) : range?.date?.lte);
    const [sessions, sessionTotal, holidays] = await Promise.all([
      status === 'HOLIDAY' ? Promise.resolve([] as any[]) : this.prisma.attendanceSession.findMany({
        where,
        include: { records: true, batch: { select: { id: true, name: true } } },
        orderBy, take: paging.skip + paging.take, skip: 0,
      }),
      status === 'HOLIDAY' ? Promise.resolve(0) : this.prisma.attendanceSession.count({ where }),
      includeHolidays
        ? this.holidaysInRange(t.instituteId, batchId ? [batchId] : scope, holidayFrom, holidayTo)
        : Promise.resolve([] as any[]),
    ]);
    const studentIds = [...new Set(sessions.flatMap((s: any) => s.records.map((r: any) => r.studentId)))];
    const users = studentIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: studentIds } }, select: { id: true, name: true } })
      : [];
    const byId = new Map(users.map((u) => [u.id, u.name]));
    const sessionRows = sessions.map((s: any) => {
      const counts = summarizeAttendance(s.records);
      return {
        ...s,
        isHoliday: false,
        records: s.records.map((r: any) => ({ ...r, studentName: byId.get(r.studentId) ?? null })),
        presentCount: counts.present,
        absentCount: counts.absent,
        leaveCount: counts.leave,
      };
    });
    const holidayRows = holidays.map((h: any) => ({
      id: h.id, instituteId: h.instituteId, batchId: h.batchId, batch: h.batch,
      date: h.date, reason: h.reason, isHoliday: true, status: 'HOLIDAY',
      records: [], presentCount: 0, absentCount: 0, leaveCount: 0, createdAt: h.createdAt,
    }));
    const merged = [...sessionRows, ...holidayRows].sort((a, b) => {
      const diff = new Date(a.date).getTime() - new Date(b.date).getTime();
      return dir === 'asc' ? diff : -diff;
    });
    const total = sessionTotal + holidayRows.length;
    return pagedResult(merged.slice(paging.skip, paging.skip + paging.take), total, paging);
  }

  /** Holiday rows for these students (their batches + institute-wide). */
  private async holidayRecordsFor(instituteId: string, studentIds: string[]) {
    if (!studentIds.length) return [] as any[];
    const enrollments = await this.prisma.enrollment.findMany({
      where: { instituteId, studentId: { in: studentIds } },
      select: { studentId: true, batchId: true },
    });
    const batchesOf = new Map<string, string[]>();
    for (const e of enrollments) {
      batchesOf.set(e.studentId, [...(batchesOf.get(e.studentId) ?? []), e.batchId]);
    }
    const allBatchIds = [...new Set(enrollments.map((e) => e.batchId))];
    const holidays = await this.holidaysInRange(instituteId, allBatchIds);
    const rows: any[] = [];
    for (const studentId of studentIds) {
      const mine = batchesOf.get(studentId) ?? [];
      for (const h of holidays) {
        if (h.batchId && !mine.includes(h.batchId)) continue;
        rows.push({
          id: `holiday-${h.id}-${studentId}`, studentId, status: 'HOLIDAY',
          date: h.date, batch: h.batch ?? { id: null, name: 'Institute holiday' },
          reason: h.reason,
        });
      }
    }
    return rows;
  }

  async student(t: TenantContext, user: RequestUser, studentId: string, limit?: string, offset?: string) {
    await assertStudentVisible(this.prisma, user, t, studentId);
    // Aggregate counts in the DB; only the requested page of records is loaded.
    const [grouped, records] = await Promise.all([
      this.prisma.attendanceRecord.groupBy({
        by: ['status'],
        where: { instituteId: t.instituteId, studentId },
        _count: true,
      }),
      this.prisma.attendanceRecord.findMany({
        where: { instituteId: t.instituteId, studentId },
        include: { session: { include: { batch: { select: { id: true, name: true } } } } },
        orderBy: { session: { date: 'desc' } },
        take: 500,
      }),
    ]);
    const holidays = await this.holidayRecordsFor(t.instituteId, [studentId]);
    const counts = summarizeAttendance([
      ...grouped.map((g) => ({ status: g.status, count: g._count })),
      ...holidays.map(() => ({ status: 'HOLIDAY' })),
    ]);
    const merged = [
      ...records.map((r) => ({ id: r.id, status: r.status as string, date: r.session.date, batch: r.session.batch })),
      ...holidays,
    ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    const pg = page(limit, offset, 200);
    return {
      studentId, total: counts.total, present: counts.present, absent: counts.absent,
      leave: counts.leave, holiday: counts.holiday,
      percentage: counts.percentage,
      records: merged.slice(pg.skip, pg.skip + pg.take),
    };
  }

  async summary(t: TenantContext, user: RequestUser, limit?: string, offset?: string) {
    // Student/parent: only their own (or their children's) attendance.
    const visible = await visibleStudentIds(this.prisma, user, t);
    if (visible !== null && (t.role === Role.STUDENT || t.role === Role.PARENT)) {
      const [grouped, records, users] = await Promise.all([
        this.prisma.attendanceRecord.groupBy({
          by: ['studentId', 'status'],
          where: { instituteId: t.instituteId, studentId: { in: visible } },
          _count: true,
        }),
        this.prisma.attendanceRecord.findMany({
          where: { instituteId: t.instituteId, studentId: { in: visible } },
          include: { session: { include: { batch: { select: { id: true, name: true } } } } },
          orderBy: { session: { date: 'desc' } },
          take: 500,
        }),
        visible.length
          ? this.prisma.user.findMany({ where: { id: { in: visible } }, select: { id: true, name: true } })
          : Promise.resolve([] as { id: string; name: string }[]),
      ]);
      const nameById = new Map(users.map((u) => [u.id, u.name]));
      const holidays = await this.holidayRecordsFor(t.instituteId, visible);
      const counts = summarizeAttendance([
        ...grouped.map((g) => ({ status: g.status, count: g._count })),
        ...holidays.map(() => ({ status: 'HOLIDAY' })),
      ]);
      const percent = counts.percentage;
      const children = visible.map((studentId) => {
        const mine = grouped.filter((g) => g.studentId === studentId);
        const c = summarizeAttendance([
          ...mine.map((g) => ({ status: g.status, count: g._count })),
          ...holidays.filter((h) => h.studentId === studentId).map(() => ({ status: 'HOLIDAY' })),
        ]);
        return {
          studentId, name: nameById.get(studentId) ?? null,
          total: c.total, present: c.present, absent: c.absent,
          leave: c.leave, holiday: c.holiday, percentage: c.percentage,
        };
      });
      const merged = [
        ...records.map((r) => ({
          id: r.id, studentId: r.studentId, name: nameById.get(r.studentId) ?? null,
          status: r.status as string, date: r.session.date, batch: r.session.batch,
        })),
        ...holidays.map((h) => ({ ...h, name: nameById.get(h.studentId) ?? null })),
      ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      const pg = page(limit, offset, 200);
      return {
        overallPercentage: percent,
        attendancePercent: percent,
        percent,
        total: counts.total,
        present: counts.present,
        absent: counts.absent,
        leave: counts.leave,
        holiday: counts.holiday,
        children,
        records: merged.slice(pg.skip, pg.skip + pg.take),
        batches: [],
        lowAttendance: [],
      };
    }
    // Staff summary aggregated in the DB (PERF-03 class): no loading every
    // attendance record into memory.
    const scope = await scopedBatchIds(this.prisma, user, t);
    const [batches, byBatchStatus, byStudentStatus] = await Promise.all([
      this.prisma.batch.findMany({
        where: { instituteId: t.instituteId, ...(scope ? { id: { in: scope } } : {}) },
        select: { id: true, name: true },
      }),
      this.prisma.$queryRaw<{ batchId: string; status: string; count: bigint }[]>`
        SELECT s."batchId" AS "batchId", r."status"::text AS "status", COUNT(*) AS "count"
        FROM "AttendanceRecord" r
        JOIN "AttendanceSession" s ON s."id" = r."sessionId"
        WHERE r."instituteId" = ${t.instituteId}
        GROUP BY s."batchId", r."status"`,
      this.prisma.attendanceRecord.groupBy({
        by: ['studentId', 'status'],
        where: { instituteId: t.instituteId },
        _count: true,
      }),
    ]);
    const batchEntries = new Map<string, { status: string; count: number }[]>();
    const allEntries: { status: string; count: number }[] = [];
    for (const row of byBatchStatus) {
      if (scope && !scope.includes(row.batchId)) continue;
      const entry = { status: row.status, count: Number(row.count) };
      batchEntries.set(row.batchId, [...(batchEntries.get(row.batchId) ?? []), entry]);
      allEntries.push(entry);
    }
    const byBatch = batches.map((b) => {
      const c = summarizeAttendance(batchEntries.get(b.id) ?? []);
      return {
        batchId: b.id, batchName: b.name, total: c.total, present: c.present,
        absent: c.absent, leave: c.leave, percentage: c.percentage,
      };
    });
    const studentEntries = new Map<string, { status: string; count: number }[]>();
    for (const g of byStudentStatus) {
      if (visible !== null && !visible.includes(g.studentId)) continue;
      studentEntries.set(g.studentId, [
        ...(studentEntries.get(g.studentId) ?? []), { status: g.status, count: g._count },
      ]);
    }
    const byStudent = new Map([...studentEntries.entries()].map(([id, entries]) => {
      const c = summarizeAttendance(entries);
      return [id, { total: c.total, present: c.present }] as const;
    }));
    const lowIds = [...byStudent.entries()]
      .filter(([, v]) => v.total >= 3 && (v.present / v.total) * 100 < 75)
      .map(([id, v]) => ({ studentId: id, percentage: Math.round((v.present / v.total) * 100), total: v.total }))
      .slice(0, 100);
    const users = lowIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: lowIds.map((x) => x.studentId) } }, select: { id: true, name: true } })
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    const overall = summarizeAttendance(allEntries).percentage;
    return {
      overallPercentage: overall,
      attendancePercent: overall,
      percent: overall,
      batches: byBatch.map((b) => ({ ...b, percent: b.percentage, attendancePercent: b.percentage })),
      lowAttendance: lowIds.map((x) => ({
        ...x,
        percent: x.percentage,
        attendancePercent: x.percentage,
        name: nameById.get(x.studentId) ?? null,
        studentName: nameById.get(x.studentId) ?? null,
      })),
    };
  }
}

@ApiTags('attendance')
@ApiBearerAuth()
@Controller('attendance')
export class AttendanceController {
  constructor(private svc: AttendanceService) {}
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post()
  mark(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: MarkAttendanceDto) { return this.svc.mark(t, u, d); }
  @Get('holidays') holidays(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query() q?: any) { return this.svc.listHolidays(t, u, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post('holidays')
  createHoliday(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: HolidayDto) { return this.svc.createHoliday(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Delete('holidays/:id')
  deleteHoliday(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteHoliday(t, u, id); }
  @Get('summary') summary(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.summary(t, u, l, o); }
  @Get('student/:id') student(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.student(t, u, id, l, o); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.RECEPTIONIST) @Get()
  list(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('batchId') b?: string, @Query('date') d?: string, @Query('limit') l?: string, @Query('offset') o?: string, @Query('status') s?: string, @Query() q?: any) {
    return this.svc.list(t, u, b, d, l, o, s, q ?? {});
  }
}

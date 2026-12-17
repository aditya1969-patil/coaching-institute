import {
  BadRequestException, Body, Controller, ForbiddenException, Get, Injectable,
  NotFoundException, Param, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsEnum, IsString, MaxLength, ValidateNested,
} from 'class-validator';
import { attendancePercentage, AttendanceStatus, instituteDayStart, Role } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { assertStudentVisible, scopedBatchIds, visibleStudentIds } from '../common/scope';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService, NotificationsService } from '../core/notifications.service';

const Trim = () =>
  Transform(({ value }: any) => (typeof value === 'string' ? value.trim() : value));

export class AttendanceRecordInput {
  @Trim() @IsString() @MaxLength(64) studentId!: string;
  @IsEnum(AttendanceStatus) status!: AttendanceStatus;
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

  async list(t: TenantContext, user: RequestUser, batchId?: string, date?: string, limit?: string, offset?: string, status?: string) {
    if (status !== undefined && !Object.values(AttendanceStatus).includes(status as AttendanceStatus)) {
      throw new BadRequestException(`status must be one of ${Object.values(AttendanceStatus).join(', ')}`);
    }
    let dateFilter: Date | undefined;
    if (date) {
      dateFilter = dayStart(date);
      if (Number.isNaN(dateFilter.getTime())) throw new BadRequestException('Invalid date');
    }
    // PR7 item 4: teacher sessions only for assigned batches.
    const scope = await scopedBatchIds(this.prisma, user, t);
    if (scope && batchId && !scope.includes(batchId)) return [];
    const sessions = await this.prisma.attendanceSession.findMany({
      where: {
        instituteId: t.instituteId,
        ...(batchId ? { batchId } : scope ? { batchId: { in: scope } } : {}),
        ...(dateFilter ? { date: dateFilter } : {}),
        ...(status ? { records: { some: { status: status as any } } } : {}),
      },
      include: { records: true, batch: { select: { id: true, name: true } } },
      orderBy: { date: 'desc' },
      ...page(limit, offset),
    });
    const studentIds = [...new Set(sessions.flatMap((s) => s.records.map((r) => r.studentId)))];
    const users = studentIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: studentIds } }, select: { id: true, name: true } })
      : [];
    const byId = new Map(users.map((u) => [u.id, u.name]));
    return sessions.map((s) => ({
      ...s,
      records: s.records.map((r) => ({ ...r, studentName: byId.get(r.studentId) ?? null })),
      presentCount: s.records.filter((r) => r.status !== 'ABSENT').length,
      absentCount: s.records.filter((r) => r.status === 'ABSENT').length,
    }));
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
        ...page(limit, offset, 200),
      }),
    ]);
    const total = grouped.reduce((s, g) => s + g._count, 0);
    const absent = grouped.find((g) => g.status === 'ABSENT')?._count ?? 0;
    const present = total - absent;
    return {
      studentId, total, present, absent,
      percentage: attendancePercentage(total, present),
      records: records.map((r) => ({ id: r.id, status: r.status, date: r.session.date, batch: r.session.batch })),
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
          ...page(limit, offset, 200),
        }),
        visible.length
          ? this.prisma.user.findMany({ where: { id: { in: visible } }, select: { id: true, name: true } })
          : Promise.resolve([] as { id: string; name: string }[]),
      ]);
      const nameById = new Map(users.map((u) => [u.id, u.name]));
      const total = grouped.reduce((s, g) => s + g._count, 0);
      const absent = grouped.filter((g) => g.status === 'ABSENT').reduce((s, g) => s + g._count, 0);
      const present = total - absent;
      const percent = attendancePercentage(total, present);
      // Per-child breakdown (PR6 item 5): a parent with two children got
      // one merged percentage and merged history with no way to tell whose.
      const children = visible.map((studentId) => {
        const mine = grouped.filter((g) => g.studentId === studentId);
        const cTotal = mine.reduce((s, g) => s + g._count, 0);
        const cAbsent = mine.filter((g) => g.status === 'ABSENT').reduce((s, g) => s + g._count, 0);
        return {
          studentId, name: nameById.get(studentId) ?? null,
          total: cTotal, present: cTotal - cAbsent, absent: cAbsent,
          percentage: attendancePercentage(cTotal, cTotal - cAbsent),
        };
      });
      return {
        overallPercentage: percent,
        attendancePercent: percent,
        percent,
        total,
        present,
        children,
        records: records.map((r) => ({
          id: r.id, studentId: r.studentId, name: nameById.get(r.studentId) ?? null,
          status: r.status, date: r.session.date, batch: r.session.batch,
        })),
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
    const batchAgg = new Map<string, { total: number; present: number }>();
    let totalAll = 0;
    let presentAll = 0;
    for (const row of byBatchStatus) {
      if (scope && !scope.includes(row.batchId)) continue;
      const n = Number(row.count);
      const cur = batchAgg.get(row.batchId) ?? { total: 0, present: 0 };
      cur.total += n;
      if (row.status !== 'ABSENT') cur.present += n;
      batchAgg.set(row.batchId, cur);
      totalAll += n;
      if (row.status !== 'ABSENT') presentAll += n;
    }
    const byBatch = batches.map((b) => {
      const agg = batchAgg.get(b.id) ?? { total: 0, present: 0 };
      return {
        batchId: b.id, batchName: b.name, total: agg.total, present: agg.present,
        percentage: attendancePercentage(agg.total, agg.present),
      };
    });
    const byStudent = new Map<string, { total: number; present: number }>();
    for (const g of byStudentStatus) {
      if (visible !== null && !visible.includes(g.studentId)) continue;
      const cur = byStudent.get(g.studentId) ?? { total: 0, present: 0 };
      cur.total += g._count;
      if (g.status !== 'ABSENT') cur.present += g._count;
      byStudent.set(g.studentId, cur);
    }
    const lowIds = [...byStudent.entries()]
      .filter(([, v]) => v.total >= 3 && (v.present / v.total) * 100 < 75)
      .map(([id, v]) => ({ studentId: id, percentage: Math.round((v.present / v.total) * 100), total: v.total }))
      .slice(0, 100);
    const users = lowIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: lowIds.map((x) => x.studentId) } }, select: { id: true, name: true } })
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    const overall = attendancePercentage(totalAll, presentAll);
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
  @Get('summary') summary(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.summary(t, u, l, o); }
  @Get('student/:id') student(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.student(t, u, id, l, o); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.RECEPTIONIST) @Get()
  list(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('batchId') b?: string, @Query('date') d?: string, @Query('limit') l?: string, @Query('offset') o?: string, @Query('status') s?: string) {
    return this.svc.list(t, u, b, d, l, o, s);
  }
}

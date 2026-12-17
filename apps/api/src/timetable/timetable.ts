import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, Injectable,
  NotFoundException, Param, Patch, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { instituteDayOfWeek, Role } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { overlaps } from '../common/helpers';
import { enrolledBatchIds, scopedBatchIds, visibleStudentIds } from '../common/scope';
import { ListQuery, pagedResult, parsePaging, parseSort, searchTerm } from '../common/list';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService } from '../core/notifications.service';

const Trim = () =>
  Transform(({ value }: any) => (typeof value === 'string' ? value.trim() : value));
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/; // strict HH:MM 24h (ATT-11/FORM-12)

export class TimetableDto {
  @IsOptional() @Trim() @IsString() @MaxLength(64) batchId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) subjectId?: string | null;
  @IsOptional() @Trim() @IsString() @MaxLength(64) teacherId?: string | null;
  @IsOptional() @Trim() @IsString() @MaxLength(100) room?: string;
  @IsOptional() @IsInt() @Min(0) @Max(6) dayOfWeek?: number;
  @IsOptional() @Trim() @IsString() @MaxLength(5) startTime?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(5) endTime?: string;
}

@Injectable()
export class TimetableService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private audit: AuditService,
  ) {}

  async list(t: TenantContext, batchId?: string, teacherId?: string, limit?: string, offset?: string, dayOfWeek?: number, extraWhere?: any, user?: RequestUser, q: ListQuery & { dayOfWeek?: string } = {}) {
    // PR7 items 4/7: the weekly list is scoped like today() — teacher own
    // batches, student/parent enrolled batches. today() passes extraWhere
    // itself, so only scope when a user is given without extraWhere.
    let scopeWhere: any = {};
    if (user && !extraWhere) {
      const scope = await scopedBatchIds(this.prisma, user, t);
      if (scope) {
        if (batchId && !scope.includes(batchId)) return pagedResult([], 0, parsePaging({ ...q, limit, offset }, 200, 500));
        scopeWhere = batchId ? {} : { batchId: { in: scope } };
      }
    }
    const paging = parsePaging({ ...q, limit, offset }, 200, 500);
    const term = searchTerm(q.search);
    const dayFilter = dayOfWeek ?? (q.dayOfWeek !== undefined ? Number(q.dayOfWeek) : undefined);
    if (dayFilter !== undefined && (!Number.isInteger(dayFilter) || dayFilter < 0 || dayFilter > 6)) {
      throw new BadRequestException('dayOfWeek must be 0-6');
    }
    const where: any = {
      instituteId: t.instituteId,
      ...scopeWhere,
      ...(batchId ? { batchId } : {}),
      ...(teacherId ? { teacherId } : {}),
      ...(dayFilter !== undefined ? { dayOfWeek: dayFilter } : {}),
      ...(extraWhere ?? {}),
      ...(term ? { AND: [{ OR: [
        { room: { contains: term, mode: 'insensitive' } },
        { batch: { name: { contains: term, mode: 'insensitive' } } },
        { subject: { name: { contains: term, mode: 'insensitive' } } },
      ] }] } : {}),
    };
    const orderBy = parseSort(q.sort, {
      dayOfWeek: (dir) => [{ dayOfWeek: dir }, { startTime: 'asc' }],
      startTime: (dir) => ({ startTime: dir }),
    }, [{ dayOfWeek: 'asc' }, { startTime: 'asc' }]);
    const [rows, total] = await Promise.all([
      this.prisma.timetableEntry.findMany({
        where,
        include: {
          batch: { select: { id: true, name: true } },
          subject: { select: { id: true, name: true } },
        },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.timetableEntry.count({ where }) : Promise.resolve(0),
    ]);
    const teacherIds = [...new Set(rows.map((r) => r.teacherId).filter(Boolean))] as string[];
    const teachers = teacherIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: teacherIds } }, select: { id: true, name: true } })
      : [];
    const byId = new Map(teachers.map((x) => [x.id, x.name]));
    // Teacher as an object too (PR6 item 6): the timetable UI reads
    // slot.teacher.name, which never existed, so teachers never showed.
    return pagedResult(rows.map((r) => ({
      ...r,
      teacherName: r.teacherId ? byId.get(r.teacherId) ?? null : null,
      teacher: r.teacherId && byId.has(r.teacherId) ? { id: r.teacherId, name: byId.get(r.teacherId) } : null,
    })), total, paging);
  }

  /**
   * Today's classes in the INSTITUTE timezone (PR6 item 7 — server-local
   * getDay() on a UTC host showed Thursday's classes on Wednesday in
   * India), scoped to the caller: teacher = own classes, student/parent =
   * enrolled batches, owner/admin/receptionist/super-admin = whole institute.
   */
  async today(t: TenantContext, user: RequestUser, now: Date = new Date()) {
    const day = instituteDayOfWeek(now);
    let extraWhere: any;
    if (t.role === Role.TEACHER) {
      extraWhere = { OR: [{ teacherId: user.id }, { batch: { teacherId: user.id } }] };
    } else if (t.role === Role.STUDENT || t.role === Role.PARENT) {
      const visible = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      const batchIds = await enrolledBatchIds(this.prisma, t.instituteId, visible);
      extraWhere = { batchId: { in: batchIds } };
    }
    return this.list(t, undefined, undefined, undefined, undefined, day, extraWhere);
  }

  /** All FKs must belong to this institute; teacher must be active teaching staff (TEN-10/ATT-12). */
  private async assertRefs(
    db: any,
    t: TenantContext,
    dto: { batchId: string; subjectId?: string | null; teacherId?: string | null },
  ) {
    const batch = await db.batch.findFirst({ where: { id: dto.batchId, instituteId: t.instituteId } });
    if (!batch) throw new NotFoundException('Batch not found');
    if (dto.subjectId) {
      const subject = await db.subject.findFirst({ where: { id: dto.subjectId, instituteId: t.instituteId } });
      if (!subject) throw new NotFoundException('Subject not found');
      if (subject.courseId !== batch.courseId) {
        throw new BadRequestException('Subject does not belong to this batch\'s course');
      }
    }
    if (dto.teacherId) {
      const member = await db.membership.findFirst({
        where: {
          instituteId: t.instituteId, userId: dto.teacherId, status: 'ACTIVE',
          role: { in: ['OWNER', 'ADMIN', 'TEACHER'] },
        },
      });
      if (!member) throw new NotFoundException('Teacher not found in this institute');
    }
    return batch;
  }

  private assertTimes(startTime: string, endTime: string) {
    if (!TIME_RE.test(startTime) || !TIME_RE.test(endTime)) {
      throw new BadRequestException('startTime/endTime must be HH:MM (24h)');
    }
    if (startTime >= endTime) throw new BadRequestException('startTime must be before endTime');
  }

  async assertNoClash(
    t: TenantContext,
    dto: { batchId: string; dayOfWeek: number; startTime: string; endTime: string; teacherId?: string | null; room?: string | null },
    excludeId?: string,
    db: any = this.prisma,
  ) {
    const sameDay = await db.timetableEntry.findMany({
      where: { instituteId: t.instituteId, dayOfWeek: dto.dayOfWeek, ...(excludeId ? { id: { not: excludeId } } : {}) },
    });
    for (const e of sameDay) {
      if (!overlaps(dto.startTime, dto.endTime, e.startTime, e.endTime)) continue;
      if (e.batchId === dto.batchId) throw new ConflictException('Batch already has a class at this time');
      if (dto.teacherId && e.teacherId === dto.teacherId) throw new ConflictException('Teacher already has a class at this time');
      if (dto.room && e.room && e.room.toLowerCase() === dto.room.toLowerCase()) {
        throw new ConflictException('Room is already booked at this time');
      }
    }
  }

  async create(t: TenantContext, u: RequestUser, dto: TimetableDto) {
    if (!dto.batchId || dto.dayOfWeek === undefined || !dto.startTime || !dto.endTime) {
      throw new BadRequestException('batchId, dayOfWeek, startTime and endTime are required');
    }
    this.assertTimes(dto.startTime, dto.endTime);
    // ATT-13 race: advisory lock per institute+day serializes parallel
    // creates; clash recheck + insert happen inside the same transaction.
    const entry = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`timetable:${t.instituteId}:${dto.dayOfWeek}`}))`;
      await this.assertRefs(tx, t, dto as any);
      await this.assertNoClash(t, dto as any, undefined, tx);
      return tx.timetableEntry.create({
        data: {
          instituteId: t.instituteId, batchId: dto.batchId!, subjectId: dto.subjectId || null,
          teacherId: dto.teacherId || null, room: dto.room || null, dayOfWeek: dto.dayOfWeek!,
          startTime: dto.startTime!, endTime: dto.endTime!,
        },
      });
    });
    this.realtime.changed(t.instituteId, 'timetable', 'created', entry.id);
    await this.audit.log(t.instituteId, u.id, 'CREATE', 'timetable', entry.id);
    return entry;
  }

  async update(t: TenantContext, u: RequestUser, id: string, dto: TimetableDto) {
    const entry = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.timetableEntry.findFirst({ where: { id, instituteId: t.instituteId } });
      if (!existing) throw new NotFoundException('Timetable entry not found');
      const merged = {
        ...existing, ...dto,
        subjectId: dto.subjectId !== undefined ? dto.subjectId || null : existing.subjectId,
        teacherId: dto.teacherId !== undefined ? dto.teacherId || null : existing.teacherId,
        room: dto.room !== undefined ? dto.room || null : existing.room,
      };
      this.assertTimes(merged.startTime, merged.endTime);
      // Lock both the old and new day (sorted to avoid deadlocks) so a move
      // cannot race a parallel create on either day.
      const days = [...new Set([existing.dayOfWeek, merged.dayOfWeek])].sort();
      for (const d of days) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`timetable:${t.instituteId}:${d}`}))`;
      }
      await this.assertRefs(tx, t, merged as any);
      await this.assertNoClash(t, merged as any, id, tx);
      const { batchId, subjectId, teacherId, room, dayOfWeek, startTime, endTime } = merged;
      return tx.timetableEntry.update({
        where: { id },
        data: { batchId, subjectId, teacherId, room, dayOfWeek, startTime, endTime },
      });
    });
    this.realtime.changed(t.instituteId, 'timetable', 'updated', id);
    await this.audit.log(t.instituteId, u.id, 'UPDATE', 'timetable', id);
    return entry;
  }

  async remove(t: TenantContext, u: RequestUser, id: string) {
    const existing = await this.prisma.timetableEntry.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!existing) throw new NotFoundException('Timetable entry not found');
    await this.prisma.timetableEntry.delete({ where: { id } });
    this.realtime.changed(t.instituteId, 'timetable', 'deleted', id);
    await this.audit.log(t.instituteId, u.id, 'DELETE', 'timetable', id);
    return { message: 'Timetable entry deleted' };
  }
}

@ApiTags('timetable')
@ApiBearerAuth()
@Controller('timetable')
export class TimetableController {
  constructor(private svc: TimetableService) {}
  @Get('today') today(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser) { return this.svc.today(t, u); }
  @Get() list(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('batchId') b?: string, @Query('teacherId') te?: string, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.list(t, b, te, l, o, undefined, undefined, u, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN) @Post() create(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: TimetableDto) { return this.svc.create(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN) @Patch(':id') update(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: TimetableDto) { return this.svc.update(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN) @Delete(':id') remove(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.remove(t, u, id); }
}

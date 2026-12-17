import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, Injectable,
  NotFoundException, Param, Patch, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsInt, IsOptional, IsString, Max, MaxLength, Min,
} from 'class-validator';
import { BatchMode, Role } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { scopedBatchIds, visibleStudentIds } from '../common/scope';
import { ListQuery, pagedResult, parsePaging, parseSort, searchOr, searchTerm } from '../common/list';
import { overlaps } from '../common/helpers';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService } from '../core/notifications.service';

// Trim every incoming string so whitespace-only values fail required checks
// and stored names never carry padding (FORM-GEN-03/04).
const Trim = () =>
  Transform(({ value }: any) => (typeof value === 'string' ? value.trim() : value));
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/; // strict HH:MM 24h (ATT-11/FORM-11/12)
const FEE_MAX = 10_000_000; // ₹1 crore cap; blocks absurd/huge amounts (FORM-07 class)

export class CourseDto {
  @IsOptional() @Trim() @IsString() @MaxLength(200) name?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(100) duration?: string;
  @IsOptional() @IsInt() @Min(0) @Max(FEE_MAX) fee?: number;
  /** Fee-plan template: instalments offered by default at admission (future admissions only). */
  @IsOptional() @IsInt() @Min(1) @Max(24) defaultInstallments?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
  /** Optimistic-lock version the client last saw (DATA-02/FORM-GEN-11). */
  @IsOptional() @IsInt() @Min(1) version?: number;
}
export class SubjectDto {
  @IsOptional() @Trim() @IsString() @MaxLength(200) name?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) courseId?: string;
}
export class ChapterDto {
  @IsOptional() @Trim() @IsString() @MaxLength(300) title?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) subjectId?: string;
  @IsOptional() @IsInt() @Min(0) @Max(10000) order?: number;
}
export class BatchDto {
  @IsOptional() @Trim() @IsString() @MaxLength(200) name?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) courseId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) teacherId?: string | null;
  @IsOptional() @Trim() @IsString() @MaxLength(100) room?: string;
  @IsOptional() @IsEnum(BatchMode) mode?: BatchMode;
  @IsOptional() @IsInt() @Min(1) @Max(1000) capacity?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true })
  days?: number[];
  @IsOptional() @Trim() @IsString() @MaxLength(5) startTime?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(5) endTime?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsInt() @Min(1) version?: number;
}
export class EnrollDto {
  @Trim() @IsString() @MaxLength(64) studentId!: string;
}

const STAFF_ROLES: Role[] = [Role.OWNER, Role.ADMIN, Role.TEACHER, Role.RECEPTIONIST];

function page(limit?: string, offset?: string, def = 100, max = 100) {
  const l = limit === undefined ? def : Number(limit);
  const o = offset === undefined ? 0 : Number(offset);
  if (!Number.isInteger(l) || l < 1 || !Number.isInteger(o) || o < 0) {
    throw new BadRequestException('limit/offset must be positive integers');
  }
  return { take: Math.min(l, max), skip: Math.min(o, 100_000) };
}

@Injectable()
export class AcademicsService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private audit: AuditService,
  ) {}
  private changed(t: TenantContext, resource: string, action: any, id: string, actor: RequestUser, name?: string) {
    this.realtime.changed(t.instituteId, resource, action, id);
    const auditAction = { created: 'CREATE', updated: 'UPDATE', deleted: 'DELETE' }[action as string] ?? action.toUpperCase();
    void this.audit.log(t.instituteId, actor.id, auditAction, resource.replace(/s$/, ''), id, name ? { name } : undefined);
  }
  private async own(model: string, t: TenantContext, id: string, include?: any) {
    const row = await (this.prisma as any)[model].findFirst({ where: { id, instituteId: t.instituteId }, include });
    if (!row) throw new NotFoundException(`${model} not found`);
    return row;
  }
  /** Teacher FK must be an ACTIVE OWNER/ADMIN/TEACHER member of THIS institute (TEN-10). */
  private async assertTeacher(t: TenantContext, teacherId?: string | null) {
    if (!teacherId) return;
    const member = await this.prisma.membership.findFirst({
      where: {
        instituteId: t.instituteId, userId: teacherId, status: 'ACTIVE',
        role: { in: ['OWNER', 'ADMIN', 'TEACHER'] as any },
      },
    });
    if (!member) throw new NotFoundException('Teacher not found in this institute');
  }
  private assertBatchTimes(dto: BatchDto, existing?: any) {
    const start = dto.startTime ?? existing?.startTime;
    const end = dto.endTime ?? existing?.endTime;
    for (const [label, v] of [['startTime', start], ['endTime', end]] as const) {
      if (v !== undefined && v !== null && v !== '' && !TIME_RE.test(v)) {
        throw new BadRequestException(`${label} must be HH:MM (24h)`);
      }
    }
    if (start && end && start >= end) throw new BadRequestException('startTime must be before endTime');
    if (dto.days && new Set(dto.days).size !== dto.days.length) {
      throw new BadRequestException('days must not contain duplicates');
    }
  }

  /**
   * Course ids in the caller's scope (PR7 items 2/4): null = unrestricted
   * staff; teacher = courses of assigned batches; student/parent = courses
   * of enrolled batches (self / children).
   */
  private async scopedCourseIds(t: TenantContext, user: RequestUser): Promise<string[] | null> {
    const batchIds = await scopedBatchIds(this.prisma, user, t);
    if (batchIds === null) return null;
    if (!batchIds.length) return [];
    const rows = await this.prisma.batch.findMany({
      where: { instituteId: t.instituteId, id: { in: batchIds } },
      select: { courseId: true },
    });
    return [...new Set(rows.map((r) => r.courseId))];
  }

  private async assertCourseInScope(t: TenantContext, user: RequestUser, courseId: string) {
    const courseIds = await this.scopedCourseIds(t, user);
    if (courseIds && !courseIds.includes(courseId)) {
      throw new NotFoundException('Course not found');
    }
  }

  // Courses
  async courses(t: TenantContext, user: RequestUser, limit?: string, offset?: string, q: ListQuery & { isActive?: string } = {}) {
    const courseIds = await this.scopedCourseIds(t, user);
    const paging = parsePaging({ ...q, limit, offset });
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      ...(courseIds ? { id: { in: courseIds } } : {}),
      ...(q.isActive !== undefined ? { isActive: q.isActive === 'true' } : {}),
      ...(term ? { OR: searchOr(term, ['name', 'description']) } : {}),
    };
    const orderBy = parseSort(q.sort, {
      name: (dir) => ({ name: dir }),
      fee: (dir) => ({ fee: dir }),
      createdAt: (dir) => ({ createdAt: dir }),
    }, { createdAt: 'asc' });
    const [rows, total] = await Promise.all([
      this.prisma.course.findMany({
        where,
        include: { subjects: true, _count: { select: { batches: true } } },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.course.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(rows, total, paging);
  }
  async createCourse(t: TenantContext, u: RequestUser, dto: CourseDto) {
    if (!dto.name) throw new BadRequestException('name is required');
    const { version: _v, ...data } = dto;
    // Duplicate-submit guard (FORM-GEN-07): same name in the institute -> 409.
    // Advisory xact lock serializes parallel identical creates so the check
    // cannot be raced (5 parallel creates previously made 5 rows).
    const c = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`course:${t.instituteId}:${dto.name!.toLowerCase()}`}))`;
      const dup = await tx.course.findFirst({
        where: { instituteId: t.instituteId, name: { equals: dto.name, mode: 'insensitive' } },
        select: { id: true },
      });
      if (dup) throw new ConflictException('A course with this name already exists');
      return tx.course.create({ data: { instituteId: t.instituteId, ...data, name: dto.name! } });
    });
    this.changed(t, 'courses', 'created', c.id, u, c.name);
    return c;
  }
  async getCourse(t: TenantContext, user: RequestUser, id: string) {
    const courseIds = await this.scopedCourseIds(t, user);
    if (courseIds && !courseIds.includes(id)) throw new NotFoundException('Course not found');
    const batchIds = await scopedBatchIds(this.prisma, user, t);
    return this.own('course', t, id, {
      subjects: { include: { chapters: true } },
      batches: batchIds ? { where: { id: { in: batchIds } } } : true,
    });
  }
  async updateCourse(t: TenantContext, u: RequestUser, id: string, dto: Partial<CourseDto>) {
    const existing = await this.own('course', t, id);
    if (dto.name !== undefined && !dto.name) throw new BadRequestException('name must not be empty');
    const { version, ...data } = dto;
    if (version !== undefined && version !== existing.version) {
      throw new ConflictException('This course was changed by someone else. Reload and try again.');
    }
    // Version-guarded update: even without a client version, a concurrent
    // edit between read and write loses with 409 instead of silently
    // overwriting (DATA-02/FORM-GEN-11).
    const res = await this.prisma.course.updateMany({
      where: { id, instituteId: t.instituteId, version: existing.version },
      data: { ...data, version: { increment: 1 } },
    });
    if (res.count === 0) throw new ConflictException('This course was changed by someone else. Reload and try again.');
    const c = await this.own('course', t, id);
    this.changed(t, 'courses', 'updated', id, u, c.name);
    return c;
  }
  async deleteCourse(t: TenantContext, u: RequestUser, id: string) {
    await this.own('course', t, id);
    // DATA-01: never cascade-delete a course that still holds real data.
    const [batches, subjects, enrollments, fees, tests, certificates] = await Promise.all([
      this.prisma.batch.count({ where: { courseId: id, instituteId: t.instituteId } }),
      this.prisma.subject.count({ where: { courseId: id, instituteId: t.instituteId } }),
      this.prisma.enrollment.count({ where: { instituteId: t.instituteId, batch: { courseId: id } } }),
      this.prisma.feeInstallment.count({ where: { courseId: id, instituteId: t.instituteId } }),
      this.prisma.test.count({ where: { courseId: id, instituteId: t.instituteId } }),
      this.prisma.certificate.count({ where: { courseId: id, instituteId: t.instituteId } }),
    ]);
    if (batches || subjects || enrollments || fees || tests || certificates) {
      throw new ConflictException(
        `Course cannot be deleted: it still has ${batches} batch(es), ${subjects} subject(s), ` +
          `${enrollments} enrolled student(s), ${fees} fee installment(s), ${tests} test(s) and ` +
          `${certificates} certificate(s). Remove or move them first, or deactivate the course instead.`,
      );
    }
    await this.prisma.course.delete({ where: { id } });
    this.changed(t, 'courses', 'deleted', id, u);
    return { message: 'Course deleted' };
  }

  // Subjects
  async subjects(t: TenantContext, user: RequestUser, courseId?: string, limit?: string, offset?: string, q: ListQuery = {}) {
    const courseIds = await this.scopedCourseIds(t, user);
    const paging = parsePaging({ ...q, limit, offset });
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      ...(courseId ? { courseId } : {}),
      ...(courseIds ? { courseId: { in: courseId ? courseIds.filter((c) => c === courseId) : courseIds } } : {}),
      ...(term ? { OR: searchOr(term, ['name']) } : {}),
    };
    const orderBy = parseSort(q.sort, {
      name: (dir) => ({ name: dir }),
      createdAt: (dir) => ({ createdAt: dir }),
    }, { createdAt: 'asc' });
    const [rows, total] = await Promise.all([
      this.prisma.subject.findMany({
        where,
        include: { chapters: { orderBy: { order: 'asc' } }, course: { select: { id: true, name: true } } },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.subject.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(rows, total, paging);
  }
  async createSubject(t: TenantContext, u: RequestUser, dto: SubjectDto) {
    if (!dto.name || !dto.courseId) throw new BadRequestException('name and courseId are required');
    await this.own('course', t, dto.courseId);
    await this.assertCourseInScope(t, u, dto.courseId);
    const s = await this.prisma.subject.create({ data: { instituteId: t.instituteId, name: dto.name, courseId: dto.courseId } });
    this.changed(t, 'subjects', 'created', s.id, u, s.name);
    return s;
  }
  async updateSubject(t: TenantContext, u: RequestUser, id: string, dto: Partial<SubjectDto>) {
    const existing = await this.own('subject', t, id);
    await this.assertCourseInScope(t, u, existing.courseId);
    if (dto.courseId) await this.assertCourseInScope(t, u, dto.courseId);
    if (dto.name !== undefined && !dto.name) throw new BadRequestException('name must not be empty');
    if (dto.courseId) await this.own('course', t, dto.courseId);
    const s = await this.prisma.subject.update({ where: { id }, data: dto });
    this.changed(t, 'subjects', 'updated', id, u, s.name);
    return s;
  }
  async deleteSubject(t: TenantContext, u: RequestUser, id: string) {
    await this.own('subject', t, id);
    const chapters = await this.prisma.chapter.count({ where: { subjectId: id, instituteId: t.instituteId } });
    if (chapters) {
      throw new ConflictException(`Subject cannot be deleted: it still has ${chapters} chapter(s). Delete them first.`);
    }
    await this.prisma.subject.delete({ where: { id } });
    this.changed(t, 'subjects', 'deleted', id, u);
    return { message: 'Subject deleted' };
  }

  // Chapters
  async chapters(t: TenantContext, user: RequestUser, subjectId?: string, limit?: string, offset?: string, q: ListQuery = {}) {
    const courseIds = await this.scopedCourseIds(t, user);
    const paging = parsePaging({ ...q, limit, offset });
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      ...(subjectId ? { subjectId } : {}),
      ...(courseIds ? { subject: { courseId: { in: courseIds } } } : {}),
      ...(term ? { OR: searchOr(term, ['title']) } : {}),
    };
    const orderBy = parseSort(q.sort, {
      title: (dir) => ({ title: dir }),
      order: (dir) => ({ order: dir }),
      createdAt: (dir) => ({ createdAt: dir }),
    }, [{ subjectId: 'asc' }, { order: 'asc' }]);
    const [rows, total] = await Promise.all([
      this.prisma.chapter.findMany({
        where,
        include: { subject: { select: { id: true, name: true } }, _count: { select: { materials: true } } },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.chapter.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(rows, total, paging);
  }
  async createChapter(t: TenantContext, u: RequestUser, dto: ChapterDto) {
    if (!dto.title || !dto.subjectId) throw new BadRequestException('title and subjectId are required');
    const subject = await this.own('subject', t, dto.subjectId);
    await this.assertCourseInScope(t, u, subject.courseId);
    const c = await this.prisma.chapter.create({ data: { instituteId: t.instituteId, title: dto.title, subjectId: dto.subjectId, order: dto.order } });
    this.changed(t, 'chapters', 'created', c.id, u, c.title);
    return c;
  }
  async updateChapter(t: TenantContext, u: RequestUser, id: string, dto: Partial<ChapterDto>) {
    const existing = await this.own('chapter', t, id, { subject: { select: { courseId: true } } });
    await this.assertCourseInScope(t, u, existing.subject.courseId);
    if (dto.title !== undefined && !dto.title) throw new BadRequestException('title must not be empty');
    // Cross-tenant move guard: the new subject must belong to this institute.
    if (dto.subjectId) await this.own('subject', t, dto.subjectId);
    const c = await this.prisma.chapter.update({ where: { id }, data: dto });
    this.changed(t, 'chapters', 'updated', id, u, c.title);
    return c;
  }
  async deleteChapter(t: TenantContext, u: RequestUser, id: string) {
    await this.own('chapter', t, id);
    const materials = await this.prisma.material.count({ where: { chapterId: id, instituteId: t.instituteId } });
    if (materials) {
      throw new ConflictException(`Chapter cannot be deleted: it still has ${materials} material(s). Delete them first.`);
    }
    await this.prisma.chapter.delete({ where: { id } });
    this.changed(t, 'chapters', 'deleted', id, u);
    return { message: 'Chapter deleted' };
  }

  /**
   * Generate timetable slots from a batch's days/time/teacher/room for any
   * day that has no slot yet (PR6 item 6: batch days and timetable were
   * disconnected, so a Tue/Thu/Sat batch could have no Saturday slot).
   * Existing slots (subject classes etc.) are never touched; a generated
   * slot that would clash on teacher/room is skipped and reported as a
   * warning instead of silently double-booking.
   */
  private async syncBatchTimetable(tx: any, t: TenantContext, batch: any): Promise<string[]> {
    const warnings: string[] = [];
    const days: number[] = Array.isArray(batch.days) ? batch.days : [];
    if (!days.length || !batch.startTime || !batch.endTime) return warnings;
    const existing = await tx.timetableEntry.findMany({
      where: { instituteId: t.instituteId, dayOfWeek: { in: days } },
    });
    for (const day of days) {
      if (existing.some((e: any) => e.batchId === batch.id && e.dayOfWeek === day)) continue;
      const clash = existing.find((e: any) =>
        e.dayOfWeek === day && overlaps(batch.startTime, batch.endTime, e.startTime, e.endTime) &&
        ((batch.teacherId && e.teacherId === batch.teacherId) ||
          (batch.room && e.room && e.room.toLowerCase() === String(batch.room).toLowerCase())));
      if (clash) {
        warnings.push(
          `No timetable slot generated for ${['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][day]}: teacher/room already booked ${clash.startTime}–${clash.endTime}. Add the slot manually from Timetable.`,
        );
        continue;
      }
      const created = await tx.timetableEntry.create({
        data: {
          instituteId: t.instituteId, batchId: batch.id, subjectId: null,
          teacherId: batch.teacherId || null, room: batch.room || null,
          dayOfWeek: day, startTime: batch.startTime, endTime: batch.endTime,
        },
      });
      existing.push(created);
    }
    return warnings;
  }

  // Batches
  async batches(t: TenantContext, user: RequestUser, limit?: string, offset?: string, q: ListQuery & { courseId?: string; teacherId?: string; isActive?: string; mode?: string } = {}) {
    const batchIds = await scopedBatchIds(this.prisma, user, t);
    const paging = parsePaging({ ...q, limit, offset });
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      ...(batchIds ? { id: { in: batchIds } } : {}),
      ...(q.courseId ? { courseId: q.courseId } : {}),
      ...(q.teacherId ? { teacherId: q.teacherId } : {}),
      ...(q.mode ? { mode: q.mode } : {}),
      ...(q.isActive !== undefined ? { isActive: q.isActive === 'true' } : {}),
      ...(term ? { OR: [...searchOr(term, ['name', 'room'])!, { course: { name: { contains: term, mode: 'insensitive' } } }] } : {}),
    };
    const orderBy = parseSort(q.sort, {
      name: (dir) => ({ name: dir }),
      createdAt: (dir) => ({ createdAt: dir }),
      startTime: (dir) => ({ startTime: dir }),
    }, { createdAt: 'asc' });
    const [rows, total] = await Promise.all([
      this.prisma.batch.findMany({
        where,
        include: { course: { select: { id: true, name: true } }, _count: { select: { enrollments: true } } },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.batch.count({ where }) : Promise.resolve(0),
    ]);
    const teacherIds = [...new Set(rows.map((b) => b.teacherId).filter(Boolean))] as string[];
    const teachers = await this.prisma.user.findMany({ where: { id: { in: teacherIds } }, select: { id: true, name: true } });
    const nameById = new Map(teachers.map((x) => [x.id, x.name]));
    return pagedResult(rows.map((b) => ({ ...b, studentCount: b._count.enrollments, teacherName: b.teacherId ? nameById.get(b.teacherId) ?? null : null })), total, paging);
  }
  async createBatch(t: TenantContext, u: RequestUser, dto: BatchDto) {
    if (!dto.name || !dto.courseId) throw new BadRequestException('name and courseId are required');
    await this.own('course', t, dto.courseId);
    await this.assertTeacher(t, dto.teacherId);
    this.assertBatchTimes(dto);
    const { version: _v, ...data } = dto;
    const { b, timetableWarnings } = await this.prisma.$transaction(async (tx) => {
      const created = await tx.batch.create({
        data: {
          instituteId: t.instituteId, ...data, name: dto.name!, courseId: dto.courseId!,
          teacherId: dto.teacherId || null, days: (dto.days ?? []) as any,
        },
      });
      const warnings = await this.syncBatchTimetable(tx, t, created);
      return { b: created, timetableWarnings: warnings };
    });
    this.changed(t, 'batches', 'created', b.id, u);
    if (timetableWarnings.length < (dto.days?.length ?? 0)) {
      this.realtime.changed(t.instituteId, 'timetable', 'created', b.id);
    }
    return { ...b, timetableWarnings };
  }
  async getBatch(t: TenantContext, user: RequestUser, id: string) {
    const b = await this.own('batch', t, id, { course: true, enrollments: true });
    if (t.role === Role.TEACHER) {
      const batchIds = (await scopedBatchIds(this.prisma, user, t)) ?? [];
      if (!batchIds.includes(id)) throw new NotFoundException('Batch not found');
    }
    if (!STAFF_ROLES.includes(t.role)) {
      // Students/parents: only batches they (or their child) are enrolled in,
      // and never the raw enrollment roster.
      const visible = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      if (!b.enrollments.some((e: any) => visible.includes(e.studentId))) {
        throw new NotFoundException('Batch not found');
      }
      const { enrollments, ...rest } = b;
      return { ...rest, studentCount: enrollments.length };
    }
    return { ...b, studentCount: b.enrollments.length };
  }
  async updateBatch(t: TenantContext, u: RequestUser, id: string, dto: Partial<BatchDto>) {
    const existing = await this.own('batch', t, id);
    if (dto.name !== undefined && !dto.name) throw new BadRequestException('name must not be empty');
    if (dto.courseId) await this.own('course', t, dto.courseId);
    if (dto.teacherId) await this.assertTeacher(t, dto.teacherId);
    this.assertBatchTimes(dto, existing);
    if (dto.capacity !== undefined) {
      const enrolled = await this.prisma.enrollment.count({ where: { batchId: id, instituteId: t.instituteId } });
      if (dto.capacity < enrolled) {
        throw new BadRequestException(`Capacity cannot be below the ${enrolled} student(s) already enrolled`);
      }
    }
    const { version, ...data } = dto;
    if (version !== undefined && version !== existing.version) {
      throw new ConflictException('This batch was changed by someone else. Reload and try again.');
    }
    const { b, timetableWarnings } = await this.prisma.$transaction(async (tx) => {
      const res = await tx.batch.updateMany({
        where: { id, instituteId: t.instituteId, version: existing.version },
        data: {
          ...data,
          ...(dto.teacherId !== undefined ? { teacherId: dto.teacherId || null } : {}),
          ...(dto.days !== undefined ? { days: dto.days as any } : {}),
          version: { increment: 1 },
        },
      });
      if (res.count === 0) throw new ConflictException('This batch was changed by someone else. Reload and try again.');
      const updated = await tx.batch.findFirst({ where: { id, instituteId: t.instituteId } });
      // Fill in slots for newly added days; existing slots stay untouched.
      const warnings = await this.syncBatchTimetable(tx, t, updated);
      return { b: updated, timetableWarnings: warnings };
    });
    this.changed(t, 'batches', 'updated', id, u);
    this.realtime.changed(t.instituteId, 'timetable', 'updated', id);
    return { ...b, timetableWarnings };
  }
  async deleteBatch(t: TenantContext, u: RequestUser, id: string) {
    await this.own('batch', t, id);
    const [enrollments, attendance, tests] = await Promise.all([
      this.prisma.enrollment.count({ where: { batchId: id, instituteId: t.instituteId } }),
      this.prisma.attendanceSession.count({ where: { batchId: id, instituteId: t.instituteId } }),
      this.prisma.test.count({ where: { batchId: id, instituteId: t.instituteId } }),
    ]);
    if (enrollments || attendance || tests) {
      throw new ConflictException(
        `Batch cannot be deleted: it still has ${enrollments} enrolled student(s), ` +
          `${attendance} attendance session(s) and ${tests} test(s). Deactivate it instead.`,
      );
    }
    await this.prisma.batch.delete({ where: { id } });
    this.changed(t, 'batches', 'deleted', id, u);
    return { message: 'Batch deleted' };
  }

  async batchStudents(t: TenantContext, user: RequestUser, batchId: string, limit?: string, offset?: string) {
    await this.own('batch', t, batchId);
    if (t.role === Role.TEACHER) {
      const batchIds = (await scopedBatchIds(this.prisma, user, t)) ?? [];
      if (!batchIds.includes(batchId)) throw new NotFoundException('Batch not found');
    }
    const isStaff = STAFF_ROLES.includes(t.role);
    if (!isStaff) {
      // PRIV-02: a student/parent may only see classmates of a batch they
      // (or their child) belong to, and never their email/phone.
      const visible = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      const mine = await this.prisma.enrollment.findFirst({
        where: { batchId, instituteId: t.instituteId, studentId: { in: visible } },
      });
      if (!mine) throw new NotFoundException('Batch not found');
    }
    const enrollments = await this.prisma.enrollment.findMany({
      where: { batchId, instituteId: t.instituteId },
      orderBy: { createdAt: 'asc' },
      ...page(limit, offset),
    });
    const users = await this.prisma.user.findMany({
      where: { id: { in: enrollments.map((e) => e.studentId) } },
      select: isStaff
        ? { id: true, name: true, email: true, phone: true, avatarUrl: true }
        : { id: true, name: true, avatarUrl: true },
    });
    const byId = new Map(users.map((x) => [x.id, x]));
    return enrollments.map((e) => ({ ...e, student: byId.get(e.studentId) ?? null }));
  }
  async enroll(t: TenantContext, u: RequestUser, batchId: string, studentId: string) {
    if (!studentId) throw new BadRequestException('studentId is required');
    const member = await this.prisma.membership.findFirst({
      where: { instituteId: t.instituteId, userId: studentId, role: 'STUDENT', status: 'ACTIVE' },
    });
    if (!member) throw new NotFoundException('Student not found in this institute');
    // ATT-15 capacity race: advisory lock per batch serializes parallel
    // enrolls; the capacity recheck happens inside the same transaction.
    const e = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`batch-enroll:${batchId}`}))`;
      const batch = await tx.batch.findFirst({ where: { id: batchId, instituteId: t.instituteId } });
      if (!batch) throw new NotFoundException('Batch not found');
      const already = await tx.enrollment.findUnique({ where: { batchId_studentId: { batchId, studentId } } });
      if (already) return already;
      const count = await tx.enrollment.count({ where: { batchId, instituteId: t.instituteId } });
      if (count >= batch.capacity) throw new BadRequestException('Batch is full');
      return tx.enrollment.create({ data: { instituteId: t.instituteId, batchId, studentId } });
    });
    this.changed(t, 'batches', 'updated', batchId, u);
    return e;
  }
  async unenroll(t: TenantContext, u: RequestUser, batchId: string, studentId: string) {
    await this.own('batch', t, batchId);
    await this.prisma.enrollment.deleteMany({ where: { batchId, studentId, instituteId: t.instituteId } });
    this.changed(t, 'batches', 'updated', batchId, u);
    return { message: 'Student removed from batch' };
  }
}

@ApiTags('academics')
@ApiBearerAuth()
@Controller()
export class AcademicsController {
  constructor(private svc: AcademicsService) {}
  @Get('courses') courses(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.courses(t, u, l, o, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN) @Post('courses') createCourse(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: CourseDto) { return this.svc.createCourse(t, u, d); }
  @Get('courses/:id') getCourse(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.getCourse(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN) @Patch('courses/:id') updateCourse(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: CourseDto) { return this.svc.updateCourse(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN) @Delete('courses/:id') deleteCourse(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteCourse(t, u, id); }

  @Get('subjects') subjects(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('courseId') c?: string, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.subjects(t, u, c, l, o, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post('subjects') createSubject(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: SubjectDto) { return this.svc.createSubject(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Patch('subjects/:id') updateSubject(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: SubjectDto) { return this.svc.updateSubject(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN) @Delete('subjects/:id') deleteSubject(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteSubject(t, u, id); }

  @Get('chapters') chapters(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('subjectId') s?: string, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.chapters(t, u, s, l, o, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post('chapters') createChapter(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: ChapterDto) { return this.svc.createChapter(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Patch('chapters/:id') updateChapter(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: ChapterDto) { return this.svc.updateChapter(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN) @Delete('chapters/:id') deleteChapter(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteChapter(t, u, id); }

  @Get('batches') batches(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.batches(t, u, l, o, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN) @Post('batches') createBatch(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: BatchDto) { return this.svc.createBatch(t, u, d); }
  @Get('batches/:id') getBatch(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.getBatch(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN) @Patch('batches/:id') updateBatch(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: BatchDto) { return this.svc.updateBatch(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN) @Delete('batches/:id') deleteBatch(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteBatch(t, u, id); }
  @Get('batches/:id/students') batchStudents(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.batchStudents(t, u, id, l, o); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Post('batches/:id/students') enroll(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: EnrollDto) { return this.svc.enroll(t, u, id, d.studentId); }
  @Roles(Role.OWNER, Role.ADMIN) @Delete('batches/:id/students/:studentId') unenroll(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Param('studentId') s: string) { return this.svc.unenroll(t, u, id, s); }
}

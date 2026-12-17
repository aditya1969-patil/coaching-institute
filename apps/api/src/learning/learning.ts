import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Injectable,
  NotFoundException, Param, Patch, Post, Query, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { IsDateString, IsEnum, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { randomBytes } from 'node:crypto';
import { Audience, DoubtStatus, instituteCalendarDate, MaterialType, Role } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, NoTenant, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { scopedBatchIds, visibleStudentIds } from '../common/scope';
import { ListQuery, pagedResult, parsePaging, parseSort, searchOr, searchTerm } from '../common/list';
import { storeUpload, uploadInterceptor } from '../operations/operations';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService, NotificationsService } from '../core/notifications.service';

const Trim = () =>
  Transform(({ value }: any) => (typeof value === 'string' ? value.trim() : value));

/**
 * URL fields accept only http/https links or our own authenticated upload
 * path — javascript:/data:/vbscript: etc. are rejected (UPL-09/UPL-12).
 */
export function assertSafeUrl(value: string | undefined | null, field: string) {
  if (!value) return;
  if (value.length > 2048) throw new BadRequestException(`${field} is too long`);
  if (/^\/api\/v1\/uploads\/[A-Za-z0-9._-]+(\?[A-Za-z0-9._~%=-]+)?$/.test(value)) return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestException(`${field} must be a valid http(s) URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException(`${field} must be a valid http(s) URL`);
  }
}

export class MaterialDto {
  @IsOptional() @Trim() @IsString() @MaxLength(300) title?: string;
  @IsOptional() @IsEnum(MaterialType) type?: MaterialType;
  @IsOptional() @Trim() @IsString() @MaxLength(2048) url?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(2048) fileUrl?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) chapterId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) batchId?: string;
}
export class HomeworkDto {
  @IsOptional() @Trim() @IsString() @MaxLength(300) title?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) batchId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) subjectId?: string;
  @IsOptional() @IsNumber() @Min(0.5) @Max(10000) maxMarks?: number;
  @IsOptional() @IsDateString() dueAt?: string;
}
export class SubmitHomeworkDto {
  @IsOptional() @Trim() @IsString() @MaxLength(10000) text?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(2048) fileUrl?: string;
}
export class GradeHomeworkDto {
  @IsOptional() @IsNumber() @Min(0) @Max(10000) marks?: number;
  @IsOptional() @Trim() @IsString() @MaxLength(2000) feedback?: string;
}
export class DoubtDto {
  /** Parent asking on behalf of a child: which child (must be ACTIVE-linked). */
  @IsOptional() @Trim() @IsString() @MaxLength(64) studentId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(300) title?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(5000) body?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) subjectId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(5000) reply?: string;
  @IsOptional() @IsEnum(DoubtStatus) status?: DoubtStatus;
}
export class AnnouncementDto {
  @IsOptional() @Trim() @IsString() @MaxLength(300) title?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(5000) body?: string;
  @IsOptional() @IsEnum(Audience) audience?: Audience;
  @IsOptional() @Trim() @IsString() @MaxLength(64) batchId?: string;
}
export class RevokeCertificateDto {
  @IsOptional() @Trim() @IsString() @MaxLength(500) reason?: string;
}
export class CertificateDto {
  @Trim() @IsString() @MaxLength(64) studentId!: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) courseId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(300) title?: string;
}

@Injectable()
export class LearningService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private audit: AuditService,
    private notifications: NotificationsService,
  ) {}

  private async batchScope(t: TenantContext, user: RequestUser): Promise<string[] | null> {
    // PR7 item 4: teacher = assigned batches; student/parent = enrolled.
    return scopedBatchIds(this.prisma, user, t);
  }
  /** Teacher writes must target their own batch (when a batch is given). */
  private async assertTeacherBatch(t: TenantContext, user: RequestUser, batchId?: string | null, required = false) {
    if (t.role !== Role.TEACHER) return;
    const scope = (await this.batchScope(t, user)) ?? [];
    if ((!batchId && required) || (batchId && !scope.includes(batchId))) {
      throw new ForbiddenException('Teachers can do this only for their own batches');
    }
  }
  private async notifyStudentsAndParents(t: TenantContext, studentIds: string[], title: string, body: string, link: string, type: string) {
    const parentIds = (await Promise.all(studentIds.map((id) => this.notifications.parentsOf(t.instituteId, id)))).flat();
    await this.notifications.notify([...studentIds, ...parentIds], t.instituteId, title, body, link, type);
  }
  /** Batch FK must belong to this institute (TEN-10/FORM-GEN-06). */
  private async assertOwnBatch(t: TenantContext, batchId?: string | null) {
    if (!batchId) return null;
    const batch = await this.prisma.batch.findFirst({ where: { id: batchId, instituteId: t.instituteId } });
    if (!batch) throw new NotFoundException('Batch not found');
    return batch;
  }

  /** Subject FK must belong to this institute; with a batch, to its course. */
  private async assertOwnSubject(t: TenantContext, subjectId?: string | null, batchId?: string | null) {
    if (!subjectId) return null;
    const subject = await this.prisma.subject.findFirst({ where: { id: subjectId, instituteId: t.instituteId } });
    if (!subject) throw new NotFoundException('Subject not found');
    if (batchId) {
      const batch = await this.prisma.batch.findFirst({ where: { id: batchId, instituteId: t.instituteId }, select: { courseId: true } });
      if (batch && batch.courseId !== subject.courseId) {
        throw new BadRequestException('This subject belongs to a different course than the selected batch');
      }
    }
    return subject;
  }

  // Materials
  async materials(t: TenantContext, user: RequestUser, chapterId?: string, batchId?: string, limit?: string, offset?: string, type?: string, q: ListQuery = {}) {
    if (type !== undefined && !Object.values(MaterialType).includes(type as MaterialType)) {
      throw new BadRequestException(`type must be one of ${Object.values(MaterialType).join(', ')}`);
    }
    if (t.role === Role.RECEPTIONIST) throw new ForbiddenException('Receptionist cannot view study material');
    const scope = await this.batchScope(t, user);
    // A student/parent asking for another batch's materials gets nothing,
    // even by passing batchId explicitly.
    const paging = parsePaging({ ...q, limit, offset });
    if (scope && batchId && !scope.includes(batchId)) return pagedResult([], 0, paging);
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      ...(chapterId ? { chapterId } : {}),
      ...(type ? { type: type as any } : {}),
      ...(batchId ? { batchId } : scope ? { OR: [{ batchId: null }, { batchId: { in: scope } }, ...(t.role === Role.TEACHER ? [{ uploadedById: user.id }] : [])] } : {}),
      ...(term ? { AND: [{ OR: searchOr(term, ['title']) }] } : {}),
    };
    const orderBy = parseSort(q.sort, {
      title: (dir) => ({ title: dir }),
      createdAt: (dir) => ({ createdAt: dir }),
      type: (dir) => ({ type: dir }),
    }, { createdAt: 'desc' });
    const [rows, total] = await Promise.all([
      this.prisma.material.findMany({
        where,
        include: { chapter: { select: { id: true, title: true } }, batch: { select: { id: true, name: true } } },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.material.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(rows, total, paging);
  }
  async createMaterial(t: TenantContext, user: RequestUser, dto: MaterialDto) {
    if (!dto.title) throw new BadRequestException('title is required');
    assertSafeUrl(dto.url, 'url');
    assertSafeUrl(dto.fileUrl, 'fileUrl');
    if (dto.chapterId) {
      const c = await this.prisma.chapter.findFirst({ where: { id: dto.chapterId, instituteId: t.instituteId } });
      if (!c) throw new NotFoundException('Chapter not found');
    }
    await this.assertOwnBatch(t, dto.batchId);
    await this.assertTeacherBatch(t, user, dto.batchId);
    const m = await this.prisma.material.create({
      data: {
        instituteId: t.instituteId, title: dto.title, type: (dto.type ?? 'PDF') as any,
        url: dto.url || null, fileUrl: dto.fileUrl || null,
        chapterId: dto.chapterId || null, batchId: dto.batchId || null,
        uploadedById: user.id,
      },
    });
    this.realtime.changed(t.instituteId, 'materials', 'created', m.id);
    await this.audit.log(t.instituteId, user.id, 'CREATE', 'material', m.id, { title: m.title });
    return m;
  }
  async updateMaterial(t: TenantContext, user: RequestUser, id: string, dto: MaterialDto) {
    const m = await this.prisma.material.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!m) throw new NotFoundException('Material not found');
    if (m.uploadedById !== user.id && ![Role.OWNER, Role.ADMIN].includes(t.role)) {
      throw new ForbiddenException('Only the uploader or an admin can edit this material');
    }
    if (dto.title !== undefined && !dto.title) throw new BadRequestException('title must not be empty');
    assertSafeUrl(dto.url, 'url');
    assertSafeUrl(dto.fileUrl, 'fileUrl');
    if (dto.chapterId) {
      const c = await this.prisma.chapter.findFirst({ where: { id: dto.chapterId, instituteId: t.instituteId } });
      if (!c) throw new NotFoundException('Chapter not found');
    }
    await this.assertOwnBatch(t, dto.batchId);
    await this.assertTeacherBatch(t, user, dto.batchId);
    const updated = await this.prisma.material.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.type !== undefined ? { type: dto.type as any } : {}),
        ...(dto.url !== undefined ? { url: dto.url || null } : {}),
        ...(dto.fileUrl !== undefined ? { fileUrl: dto.fileUrl || null } : {}),
        ...(dto.chapterId !== undefined ? { chapterId: dto.chapterId || null } : {}),
        ...(dto.batchId !== undefined ? { batchId: dto.batchId || null } : {}),
      },
    });
    this.realtime.changed(t.instituteId, 'materials', 'updated', id);
    await this.audit.log(t.instituteId, user.id, 'UPDATE', 'material', id, { title: updated.title });
    return updated;
  }
  async deleteMaterial(t: TenantContext, user: RequestUser, id: string) {
    const m = await this.prisma.material.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!m) throw new NotFoundException('Material not found');
    if (m.uploadedById !== user.id && ![Role.OWNER, Role.ADMIN].includes(t.role)) {
      throw new ForbiddenException('Only the uploader or an admin can delete this material');
    }
    await this.prisma.material.delete({ where: { id } });
    this.realtime.changed(t.instituteId, 'materials', 'deleted', id);
    await this.audit.log(t.instituteId, user.id, 'DELETE', 'material', id, { title: m.title });
    return { message: 'Material deleted' };
  }

  // Homework
  async homework(t: TenantContext, user: RequestUser, limit?: string, offset?: string, q: ListQuery & { batchId?: string; status?: string } = {}) {
    if (t.role === Role.RECEPTIONIST) throw new ForbiddenException('Receptionist cannot view homework');
    const scope = await this.batchScope(t, user);
    if (q.status !== undefined && !['OPEN', 'PAST_DUE'].includes(q.status)) {
      throw new BadRequestException('status must be OPEN or PAST_DUE');
    }
    const paging = parsePaging({ ...q, limit, offset });
    const term = searchTerm(q.search);
    const today = instituteCalendarDate();
    const where: any = {
      instituteId: t.instituteId,
      deletedAt: null,
      ...(q.batchId ? { batchId: q.batchId } : {}),
      ...(q.status === 'PAST_DUE' ? { dueAt: { lt: new Date(`${today}T00:00:00.000Z`) } } : {}),
      ...(q.status === 'OPEN' ? { OR: [{ dueAt: null }, { dueAt: { gte: new Date(`${today}T00:00:00.000Z`) } }] } : {}),
      AND: [
        ...(scope ? [{ OR: [{ batchId: { in: scope } }, ...(t.role === Role.TEACHER ? [{ createdById: user.id }] : [{ batchId: null }])] }] : []),
         ...(term ? [{ OR: [...searchOr(term, ['title', 'description'])!, { subject: { name: { contains: term, mode: 'insensitive' } } }] }] : []),
      ],
    };
    const orderBy = parseSort(q.sort, {
      title: (dir) => ({ title: dir }),
      dueAt: (dir) => ({ dueAt: dir }),
      createdAt: (dir) => ({ createdAt: dir }),
    }, { createdAt: 'desc' });
    const [rows, total] = await Promise.all([
      this.prisma.homework.findMany({
      where,
      include: {
        batch: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true, courseId: true } },
        // PR6 item 4: submissions carried no student, so the UI fell back to
        // the literal word "Student" for every submitter.
        submissions: { include: { student: { select: { id: true, name: true } } } },
      },
      orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.homework.count({ where }) : Promise.resolve(0),
    ]);
    const named = rows.map((h) => ({
      ...h,
      submissions: h.submissions.map((sub: any) => ({ ...sub, studentName: sub.student?.name ?? null })),
    }));
    let out: any[] = named;
    if (t.role === Role.STUDENT) {
      out = named.map((h) => ({ ...h, submissions: h.submissions.filter((s) => s.studentId === user.id), mySubmission: h.submissions.find((s) => s.studentId === user.id) ?? null }));
    } else if (t.role === Role.PARENT) {
      const visible = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      out = named.map((h) => ({ ...h, submissions: h.submissions.filter((s) => visible.includes(s.studentId)) }));
    }
    return pagedResult(out, total, paging);
  }
  /** Calendar date (YYYY-MM-DD = UTC midnight of that institute date) or full timestamp; institute-past rejected. */
  private parseDueAt(value: string): Date {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const [y, m, d] = value.split('-').map(Number);
      const dueAt = new Date(Date.UTC(y, m - 1, d));
      if (dueAt.toISOString().slice(0, 10) !== value) {
        throw new BadRequestException('dueAt must be a valid date');
      }
      if (value < instituteCalendarDate()) throw new BadRequestException('dueAt cannot be in the past');
      return dueAt;
    }
    const dueAt = new Date(value);
    if (Number.isNaN(dueAt.getTime()) || instituteCalendarDate(dueAt) < instituteCalendarDate()) {
      throw new BadRequestException('dueAt cannot be in the past');
    }
    return dueAt;
  }
  private async ownHomework(t: TenantContext, user: RequestUser, id: string) {
    const h = await this.prisma.homework.findFirst({
      where: { id, instituteId: t.instituteId, deletedAt: null },
    });
    if (!h) throw new NotFoundException('Homework not found');
    if (h.createdById !== user.id && ![Role.OWNER, Role.ADMIN].includes(t.role)) {
      throw new ForbiddenException('Only the creator or an admin can change this homework');
    }
    return h;
  }
  async updateHomework(t: TenantContext, user: RequestUser, id: string, dto: HomeworkDto) {
    const h = await this.ownHomework(t, user, id);
    if (dto.title !== undefined && !dto.title) throw new BadRequestException('title must not be empty');
    await this.assertOwnBatch(t, dto.batchId);
    if (dto.batchId !== undefined) await this.assertTeacherBatch(t, user, dto.batchId, true);
    const nextBatchId = dto.batchId !== undefined ? (dto.batchId || null) : h.batchId;
    const nextSubjectId = dto.subjectId !== undefined ? (dto.subjectId || null) : (h as any).subjectId;
    await this.assertOwnSubject(t, nextSubjectId, nextBatchId);
    if (dto.maxMarks !== undefined && dto.maxMarks !== null) {
      const top = await this.prisma.homeworkSubmission.aggregate({
        where: { homeworkId: id, marks: { not: null } }, _max: { marks: true },
      });
      if (top._max.marks !== null && dto.maxMarks < top._max.marks) {
        throw new BadRequestException(`maxMarks cannot be below marks already given (${top._max.marks})`);
      }
    }
    const updated = await this.prisma.homework.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.description !== undefined ? { description: dto.description || null } : {}),
        ...(dto.batchId !== undefined ? { batchId: dto.batchId || null } : {}),
        ...(dto.subjectId !== undefined ? { subjectId: dto.subjectId || null } : {}),
        ...(dto.maxMarks !== undefined ? { maxMarks: dto.maxMarks } : {}),
        ...(dto.dueAt !== undefined ? { dueAt: this.parseDueAt(dto.dueAt) } : {}),
      },
      include: { batch: { select: { id: true, name: true } }, subject: { select: { id: true, name: true, courseId: true } } },
    });
    void h;
    this.realtime.changed(t.instituteId, 'homework', 'updated', id);
    await this.audit.log(t.instituteId, user.id, 'UPDATE', 'homework', id, { title: updated.title });
    return updated;
  }
  async deleteHomework(t: TenantContext, user: RequestUser, id: string) {
    const h = await this.ownHomework(t, user, id);
    // Soft delete: submissions and grades are student history.
    await this.prisma.homework.update({ where: { id }, data: { deletedAt: new Date() } });
    this.realtime.changed(t.instituteId, 'homework', 'deleted', id);
    await this.audit.log(t.instituteId, user.id, 'DELETE', 'homework', id, { title: h.title });
    return { message: 'Homework deleted' };
  }
  async createHomework(t: TenantContext, user: RequestUser, dto: HomeworkDto) {
    if (!dto.title) throw new BadRequestException('title is required');
    await this.assertOwnBatch(t, dto.batchId);
    await this.assertTeacherBatch(t, user, dto.batchId, true);
    // PR6 item 4: due date is required end-to-end — homework without one
    // showed no deadline and could never be overdue.
    if (!dto.dueAt) throw new BadRequestException('dueAt (due date) is required');
    const dueAt = this.parseDueAt(dto.dueAt);
    await this.assertOwnSubject(t, dto.subjectId, dto.batchId);
    const h = await this.prisma.homework.create({
      data: {
        instituteId: t.instituteId, title: dto.title, description: dto.description,
        batchId: dto.batchId || null, subjectId: dto.subjectId || null,
        maxMarks: dto.maxMarks ?? null, dueAt, createdById: user.id,
      },
      include: { batch: { select: { id: true, name: true } }, subject: { select: { id: true, name: true, courseId: true } } },
    });
    let studentIds: string[] = [];
    if (dto.batchId) {
      const enr = await this.prisma.enrollment.findMany({ where: { batchId: dto.batchId, instituteId: t.instituteId } });
      studentIds = enr.map((e) => e.studentId);
    } else {
      // Batch-less homework is institute-wide: notify every student (+parents).
      const members = await this.prisma.membership.findMany({
        where: { instituteId: t.instituteId, role: 'STUDENT', status: 'ACTIVE' }, select: { userId: true },
      });
      studentIds = members.map((m) => m.userId);
    }
    await this.notifyStudentsAndParents(t, studentIds, 'New homework', dto.title, '/app/homework', 'HOMEWORK');
    this.realtime.changed(t.instituteId, 'homework', 'created', h.id);
    await this.audit.log(t.instituteId, user.id, 'CREATE', 'homework', h.id, { title: h.title });
    return h;
  }
  async submitHomework(
    t: TenantContext, user: RequestUser, id: string, dto: SubmitHomeworkDto,
    file?: Express.Multer.File,
  ) {
    const h = await this.prisma.homework.findFirst({ where: { id, instituteId: t.instituteId, deletedAt: null } });
    if (!h) throw new NotFoundException('Homework not found');
    if (h.batchId) {
      const enrolled = await this.prisma.enrollment.findFirst({
        where: { batchId: h.batchId, studentId: user.id, instituteId: t.instituteId },
      });
      if (!enrolled) throw new ForbiddenException('This homework is for another batch');
    }
    assertSafeUrl(dto.fileUrl, 'fileUrl');
    let fileUrl = dto.fileUrl || undefined;
    if (file) {
      // Students upload ONLY through this endpoint (generic /uploads is
      // staff-only); same sniffing/size/quota rules apply. The bare
      // authenticated path is stored so the link never expires.
      const stored = await storeUpload(file, t.instituteId, user.id);
      fileUrl = stored.path;
    }
    if (!dto.text && !fileUrl) {
      throw new BadRequestException('Provide submission text or a file');
    }
    const sub = await this.prisma.homeworkSubmission.upsert({
      where: { homeworkId_studentId: { homeworkId: id, studentId: user.id } },
      create: { instituteId: t.instituteId, homeworkId: id, studentId: user.id, text: dto.text, fileUrl },
      update: { text: dto.text, fileUrl, submittedAt: new Date() },
    });
    if (h.createdById) {
      await this.notifications.notify([h.createdById], t.instituteId, 'Homework submitted', `${user.name} submitted "${h.title}"`, '/app/homework', 'HOMEWORK');
    }
    this.realtime.changed(t.instituteId, 'homework', 'updated', id);
    return sub;
  }
  async gradeSubmission(t: TenantContext, user: RequestUser, id: string, dto: GradeHomeworkDto) {
    const sub = await this.prisma.homeworkSubmission.findFirst({
      where: { id, instituteId: t.instituteId }, include: { homework: { select: { batchId: true, createdById: true, title: true, maxMarks: true } } },
    });
    if (!sub) throw new NotFoundException('Submission not found');
    if (t.role === Role.TEACHER && sub.homework.createdById !== user.id) {
      await this.assertTeacherBatch(t, user, sub.homework.batchId, true);
    }
    if (dto.marks === undefined && !dto.feedback) {
      throw new BadRequestException('Provide marks or feedback');
    }
    if (dto.marks !== undefined && sub.homework.maxMarks !== null && sub.homework.maxMarks !== undefined
      && dto.marks > sub.homework.maxMarks) {
      throw new BadRequestException(`Marks cannot exceed max marks (${sub.homework.maxMarks}) for this homework`);
    }
    const updated = await this.prisma.homeworkSubmission.update({
      where: { id }, data: { marks: dto.marks, feedback: dto.feedback },
    });
    await this.notifyStudentsAndParents(t, [sub.studentId], 'Homework graded', `Marks: ${dto.marks ?? '-'}${sub.homework.maxMarks ? `/${sub.homework.maxMarks}` : ''} — ${sub.homework.title}`, '/app/homework', 'HOMEWORK');
    this.realtime.changed(t.instituteId, 'homework', 'updated', sub.homeworkId);
    await this.audit.log(t.instituteId, user.id, 'GRADE', 'homeworkSubmission', id, { score: dto.marks ?? null, studentId: sub.studentId });
    return updated;
  }

  // Doubts
  async doubts(t: TenantContext, user: RequestUser, limit?: string, offset?: string, status?: string, q: ListQuery = {}) {
    if (status !== undefined && !Object.values(DoubtStatus).includes(status as DoubtStatus)) {
      throw new BadRequestException(`status must be one of ${Object.values(DoubtStatus).join(', ')}`);
    }
    if (t.role === Role.RECEPTIONIST) throw new ForbiddenException('Receptionist cannot view doubts');
    const visible = await visibleStudentIds(this.prisma, user, t);
    const paging = parsePaging({ ...q, limit, offset });
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      ...(visible ? { studentId: { in: visible } } : {}),
      ...(status ? { status: status as any } : {}),
      ...(term ? { OR: [...searchOr(term, ['title', 'body'])!, { student: { name: { contains: term, mode: 'insensitive' } } }] } : {}),
    };
    const orderBy = parseSort(q.sort, {
      createdAt: (dir) => ({ createdAt: dir }),
      status: (dir) => ({ status: dir }),
      title: (dir) => ({ title: dir }),
    }, { createdAt: 'desc' });
    const [rows, total] = await Promise.all([
      this.prisma.doubt.findMany({
        where,
        include: { student: { select: { id: true, name: true } } },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.doubt.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(rows, total, paging);
  }
  async deleteDoubt(t: TenantContext, user: RequestUser, id: string) {
    const d = await this.prisma.doubt.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!d) throw new NotFoundException('Doubt not found');
    if (t.role === Role.STUDENT && d.studentId !== user.id) throw new NotFoundException('Doubt not found');
    if (t.role === Role.PARENT || t.role === Role.TEACHER) {
      const visible = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      if (!visible.includes(d.studentId)) throw new NotFoundException('Doubt not found');
      if (t.role === Role.TEACHER) {
        throw new ForbiddenException('Teachers reply to doubts; only the asker or an admin can delete one');
      }
    }
    await this.prisma.doubt.delete({ where: { id } });
    this.realtime.changed(t.instituteId, 'doubts', 'deleted', id);
    await this.audit.log(t.instituteId, user.id, 'DELETE', 'doubt', id, { title: d.title });
    return { message: 'Doubt deleted' };
  }
  async createDoubt(t: TenantContext, user: RequestUser, dto: DoubtDto) {
    if (!dto.title || !dto.body) throw new BadRequestException('title and body are required');
    // PR7 item 3: a parent asks on behalf of a named child (the UI showed
    // this but the API was student-only, so it silently failed / misfiled).
    let studentId = user.id;
    if (t.role === Role.PARENT) {
      const visible = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      if (!dto.studentId || !visible.includes(dto.studentId)) {
        throw new BadRequestException('Select which child this doubt is for');
      }
      studentId = dto.studentId;
    }
    if (dto.subjectId) {
      const s = await this.prisma.subject.findFirst({ where: { id: dto.subjectId, instituteId: t.instituteId } });
      if (!s) throw new NotFoundException('Subject not found');
    }
    const d = await this.prisma.doubt.create({
      data: { instituteId: t.instituteId, studentId, title: dto.title, body: dto.body, subjectId: dto.subjectId || null },
    });
    // Notify the child's own teachers + admins, not every teacher.
    const batchIds = await scopedBatchIds(this.prisma, { ...user, id: studentId } as RequestUser, { ...t, role: Role.STUDENT });
    const [batches, slots, admins] = await Promise.all([
      this.prisma.batch.findMany({ where: { instituteId: t.instituteId, id: { in: batchIds ?? [] } }, select: { teacherId: true } }),
      this.prisma.timetableEntry.findMany({ where: { instituteId: t.instituteId, batchId: { in: batchIds ?? [] } }, select: { teacherId: true } }),
      this.prisma.membership.findMany({
        where: { instituteId: t.instituteId, status: 'ACTIVE', role: { in: ['OWNER', 'ADMIN'] } }, select: { userId: true },
      }),
    ]);
    const teacherIds = [...batches.map((b) => b.teacherId), ...slots.map((x) => x.teacherId)].filter(Boolean) as string[];
    await this.notifications.notify(
      [...teacherIds, ...admins.map((m) => m.userId)], t.instituteId, 'New doubt', dto.title, '/app/doubts', 'DOUBT',
    );
    this.realtime.changed(t.instituteId, 'doubts', 'created', d.id);
    return d;
  }
  async replyDoubt(t: TenantContext, user: RequestUser, id: string, dto: DoubtDto) {
    const d = await this.prisma.doubt.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!d) throw new NotFoundException('Doubt not found');
    if (t.role === Role.TEACHER) {
      const visible = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      if (!visible.includes(d.studentId)) throw new NotFoundException('Doubt not found');
    }
    const reply = dto.reply ?? dto.body;
    if (!reply) throw new BadRequestException('reply is required');
    const updated = await this.prisma.doubt.update({
      where: { id },
      data: { reply, repliedById: user.id, status: 'ANSWERED' },
    });
    await this.notifyStudentsAndParents(t, [d.studentId], 'Doubt answered', d.title, '/app/doubts', 'DOUBT');
    this.realtime.changed(t.instituteId, 'doubts', 'updated', id);
    return updated;
  }
  async updateDoubt(t: TenantContext, user: RequestUser, id: string, dto: DoubtDto) {
    const d = await this.prisma.doubt.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!d) throw new NotFoundException('Doubt not found');
    if (t.role === Role.TEACHER) {
      const visible = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      if (!visible.includes(d.studentId)) throw new NotFoundException('Doubt not found');
    }
    if (t.role === Role.PARENT) {
      const visible = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      if (!visible.includes(d.studentId)) throw new NotFoundException('Doubt not found');
      if (dto.status && dto.status === DoubtStatus.ANSWERED) {
        throw new ForbiddenException('Only a teacher can mark a doubt as answered');
      }
    }
    if (t.role === Role.STUDENT) {
      if (d.studentId !== user.id) throw new NotFoundException('Doubt not found');
      // A student may edit their question and mark it resolved/reopen it,
      // but cannot fake a teacher answer.
      if (dto.status && dto.status === DoubtStatus.ANSWERED) {
        throw new ForbiddenException('Only a teacher can mark a doubt as answered');
      }
    }
    if (dto.title !== undefined && !dto.title) throw new BadRequestException('title must not be empty');
    if (dto.body !== undefined && !dto.body) throw new BadRequestException('body must not be empty');
    const updated = await this.prisma.doubt.update({
      where: { id },
      data: { status: dto.status as any, title: dto.title, body: dto.body },
    });
    this.realtime.changed(t.instituteId, 'doubts', 'updated', id);
    return updated;
  }

  // Announcements — audience filtering happens in the DB query, not by
  // loading every announcement and filtering in memory.
  async announcements(t: TenantContext, user: RequestUser, limit?: string, offset?: string, audience?: string, q: ListQuery & { batchId?: string } = {}) {
    if (audience !== undefined && !Object.values(Audience).includes(audience as Audience)) {
      throw new BadRequestException(`audience must be one of ${Object.values(Audience).join(', ')}`);
    }
    // PR7 item 6 audience matrix: Owner/Admin/Super see all; Receptionist
    // only Everyone; Teacher Everyone+Teachers+own batches; Student
    // Everyone+Students+enrolled batches; Parent Everyone+Parents+
    // children's batches. (Before: receptionist saw Teachers/Parents,
    // teacher saw Students + every batch, parent missed batch notices.)
    let audienceWhere: any = {};
    if (t.role === Role.STUDENT || t.role === Role.PARENT || t.role === Role.TEACHER) {
      const scope = (await this.batchScope(t, user)) ?? [];
      const own = t.role === Role.STUDENT ? 'STUDENTS' : t.role === Role.PARENT ? 'PARENTS' : 'TEACHERS';
      audienceWhere = {
        OR: [
          { audience: 'ALL' },
          { audience: own },
          { audience: 'BATCH', batchId: { in: scope } },
          ...(t.role === Role.TEACHER ? [{ createdById: user.id }] : []),
        ],
      };
    } else if (t.role === Role.RECEPTIONIST) {
      audienceWhere = { audience: 'ALL' };
    }
    const paging = parsePaging({ ...q, limit, offset });
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      // AND-combined so a caller-supplied audience/batch/search filter can
      // never widen the role-based audience restriction.
      AND: [
        audienceWhere,
        ...(audience ? [{ audience: audience as any }] : []),
        ...(q.batchId ? [{ batchId: q.batchId }] : []),
        ...(term ? [{ OR: searchOr(term, ['title', 'body']) }] : []),
      ],
    };
    const orderBy = parseSort(q.sort, {
      createdAt: (dir) => ({ createdAt: dir }),
      title: (dir) => ({ title: dir }),
    }, { createdAt: 'desc' });
    const [rows, total] = await Promise.all([
      this.prisma.announcement.findMany({
        where,
        include: { batch: { select: { id: true, name: true } } },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.announcement.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(rows, total, paging);
  }
  private async ownAnnouncement(t: TenantContext, user: RequestUser, id: string) {
    const a = await this.prisma.announcement.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!a) throw new NotFoundException('Announcement not found');
    if (a.createdById !== user.id && ![Role.OWNER, Role.ADMIN].includes(t.role)) {
      throw new ForbiddenException('Only the author or an admin can change this announcement');
    }
    return a;
  }
  async updateAnnouncement(t: TenantContext, user: RequestUser, id: string, dto: AnnouncementDto) {
    const existing = await this.ownAnnouncement(t, user, id);
    if (dto.title !== undefined && !dto.title) throw new BadRequestException('title must not be empty');
    if (dto.body !== undefined && !dto.body) throw new BadRequestException('body must not be empty');
    const audience = dto.audience ?? (existing.audience as Audience);
    const batchId = audience === Audience.BATCH ? (dto.batchId ?? existing.batchId) : null;
    if (audience === Audience.BATCH && !batchId) {
      throw new BadRequestException('batchId is required for a batch announcement');
    }
    await this.assertOwnBatch(t, batchId);
    if (t.role === Role.TEACHER) {
      if (audience === Audience.PARENTS || audience === Audience.TEACHERS) {
        throw new ForbiddenException('Teachers can announce to everyone, students, or their own batch');
      }
      if (audience === Audience.BATCH) await this.assertTeacherBatch(t, user, batchId, true);
    }
    const updated = await this.prisma.announcement.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.body !== undefined ? { body: dto.body } : {}),
        audience: audience as any, batchId,
      },
      include: { batch: { select: { id: true, name: true } } },
    });
    // No re-notification on edit: fixing a typo must not spam every inbox.
    this.realtime.changed(t.instituteId, 'announcements', 'updated', id);
    await this.audit.log(t.instituteId, user.id, 'UPDATE', 'announcement', id, { title: updated.title, audience: updated.audience });
    return updated;
  }
  async deleteAnnouncement(t: TenantContext, user: RequestUser, id: string) {
    const a = await this.ownAnnouncement(t, user, id);
    await this.prisma.announcement.delete({ where: { id } });
    this.realtime.changed(t.instituteId, 'announcements', 'deleted', id);
    await this.audit.log(t.instituteId, user.id, 'DELETE', 'announcement', id, { title: a.title });
    return { message: 'Announcement deleted' };
  }
  async createAnnouncement(t: TenantContext, user: RequestUser, dto: AnnouncementDto) {
    if (!dto.title || !dto.body) throw new BadRequestException('title and body are required');
    const audience = dto.audience ?? Audience.ALL;
    if (audience === Audience.BATCH && !dto.batchId) {
      throw new BadRequestException('batchId is required for a batch announcement');
    }
    await this.assertOwnBatch(t, dto.batchId);
    if (t.role === Role.TEACHER) {
      if (audience === Audience.PARENTS || audience === Audience.TEACHERS) {
        throw new ForbiddenException('Teachers can announce to everyone, students, or their own batch');
      }
      if (audience === Audience.BATCH) await this.assertTeacherBatch(t, user, dto.batchId, true);
    }
    const a = await this.prisma.announcement.create({
      data: {
        instituteId: t.instituteId, title: dto.title, body: dto.body,
        audience: audience as any,
        batchId: audience === Audience.BATCH ? dto.batchId : null,
        createdById: user.id,
      },
    });
    let userIds: string[] = [];
    if (a.audience === 'BATCH' && a.batchId) {
      const enr = await this.prisma.enrollment.findMany({ where: { batchId: a.batchId, instituteId: t.instituteId } });
      const studentIds = enr.map((e) => e.studentId);
      const parentIds = (await Promise.all(studentIds.map((id) => this.notifications.parentsOf(t.instituteId, id)))).flat();
      userIds = [...studentIds, ...parentIds];
    } else {
      const roleFilter =
        a.audience === 'STUDENTS' ? ['STUDENT'] :
        a.audience === 'PARENTS' ? ['PARENT'] :
        a.audience === 'TEACHERS' ? ['TEACHER'] : undefined;
      const members = await this.prisma.membership.findMany({
        where: { instituteId: t.instituteId, status: 'ACTIVE', ...(roleFilter ? { role: { in: roleFilter as any } } : {}) },
      });
      userIds = members.map((m) => m.userId).filter((id) => id !== user.id);
    }
    await this.notifications.notify(userIds, t.instituteId, dto.title, dto.body, '/app/announcements', 'ANNOUNCEMENT');
    this.realtime.changed(t.instituteId, 'announcements', 'created', a.id);
    await this.audit.log(t.instituteId, user.id, 'CREATE', 'announcement', a.id, { title: a.title, audience: a.audience });
    return a;
  }

  // Certificates
  async createCertificate(t: TenantContext, user: RequestUser, dto: CertificateDto) {
    if (t.role === Role.TEACHER) {
      const visible = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      if (!visible.includes(dto.studentId)) throw new NotFoundException('Student not found');
    }
    const member = await this.prisma.membership.findFirst({
      where: { instituteId: t.instituteId, userId: dto.studentId, role: 'STUDENT', status: 'ACTIVE' },
    });
    if (!member) throw new NotFoundException('Student not found');
    // PR6 item 3: the certificate course must be a course the student is
    // actually enrolled in (via batch). Previously any course could be
    // picked, so a JEE student got a Foundation certificate.
    const enrollments = await this.prisma.enrollment.findMany({
      where: { instituteId: t.instituteId, studentId: dto.studentId },
      include: { batch: { select: { courseId: true, course: { select: { id: true, name: true } } } } },
    });
    const enrolledCourses = [...new Map(
      enrollments.map((e) => e.batch.course).filter(Boolean).map((c: any) => [c.id, c]),
    ).values()] as { id: string; name: string }[];
    let courseId = dto.courseId;
    if (courseId) {
      const course = await this.prisma.course.findFirst({ where: { id: courseId, instituteId: t.instituteId } });
      if (!course) throw new NotFoundException('Course not found');
      if (!enrolledCourses.some((c) => c.id === courseId)) {
        throw new BadRequestException(
          `This student is not enrolled in ${course.name}` +
          (enrolledCourses.length ? ` (enrolled in: ${enrolledCourses.map((c) => c.name).join(', ')})` : ' (no batch enrolment yet)'),
        );
      }
    } else if (enrolledCourses.length === 1) {
      courseId = enrolledCourses[0].id;
    } else if (enrolledCourses.length === 0) {
      throw new BadRequestException('This student has no batch enrolment, so no course can be certified. Enrol them in a batch first.');
    } else {
      throw new BadRequestException(
        `Select which course to certify (student is enrolled in: ${enrolledCourses.map((c) => c.name).join(', ')})`,
      );
    }
    // PUB-08: 20 hex chars (80-bit) instead of 10 — guessing is infeasible,
    // and lookup is rate-limited at the route.
    let cert: any = null;
    for (let attempt = 0; attempt < 3 && !cert; attempt++) {
      try {
        cert = await this.prisma.certificate.create({
          data: {
            instituteId: t.instituteId, studentId: dto.studentId, courseId: courseId || null,
            certificateNo: `CERT-${randomBytes(10).toString('hex').toUpperCase()}`,
            title: dto.title || 'Certificate of Completion', issuedById: user.id,
          },
          include: { student: { select: { id: true, name: true } }, course: { select: { id: true, name: true } } },
        });
      } catch (e: any) {
        if (e?.code !== 'P2002') throw e;
      }
    }
    if (!cert) throw new BadRequestException('Could not issue certificate, please retry');
    await this.notifyStudentsAndParents(t, [dto.studentId], 'Certificate issued', cert.title, '/app/certificates', 'CERTIFICATE');
    this.realtime.changed(t.instituteId, 'certificates', 'created', cert.id);
    await this.audit.log(t.instituteId, user.id, 'CREATE', 'certificate', cert.id, { title: cert.title, studentId: dto.studentId });
    return cert;
  }
  async myCertificates(t: TenantContext, user: RequestUser, limit?: string, offset?: string, q: ListQuery = {}) {
    // Parent sees children's certificates; student sees own.
    const visible = await visibleStudentIds(this.prisma, user, t);
    const paging = parsePaging({ ...q, limit, offset });
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      studentId: visible !== null ? { in: visible } : user.id,
      ...(term ? { OR: [...searchOr(term, ['title', 'certificateNo'])!, { course: { name: { contains: term, mode: 'insensitive' } } }] } : {}),
    };
    const orderBy = parseSort(q.sort, {
      issuedAt: (dir) => ({ issuedAt: dir }),
      title: (dir) => ({ title: dir }),
    }, { issuedAt: 'desc' });
    const [rows, total] = await Promise.all([
      this.prisma.certificate.findMany({
      where,
      // PR6 item 3: student was missing here, so Student/Parent view
      // rendered the literal fallback name "Student".
      include: {
        student: { select: { id: true, name: true } },
        course: { select: { id: true, name: true } },
        institute: { select: { id: true, name: true } },
      },
      orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.certificate.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(rows, total, paging);
  }
  async listCertificates(t: TenantContext, user: RequestUser, limit?: string, offset?: string, q: ListQuery & { status?: string; courseId?: string } = {}) {
    if (q.status !== undefined && !['ACTIVE', 'REVOKED'].includes(q.status)) {
      throw new BadRequestException('status must be ACTIVE or REVOKED');
    }
    const visible = await visibleStudentIds(this.prisma, user, t);
    const paging = parsePaging({ ...q, limit, offset }, 200, 200);
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      ...(visible ? { studentId: { in: visible } } : {}),
      ...(q.courseId ? { courseId: q.courseId } : {}),
      ...(q.status === 'REVOKED' ? { revokedAt: { not: null } } : {}),
      ...(q.status === 'ACTIVE' ? { revokedAt: null } : {}),
      ...(term ? { OR: [...searchOr(term, ['title', 'certificateNo'])!, { student: { name: { contains: term, mode: 'insensitive' } } }, { course: { name: { contains: term, mode: 'insensitive' } } }] } : {}),
    };
    const orderBy = parseSort(q.sort, {
      issuedAt: (dir) => ({ issuedAt: dir }),
      title: (dir) => ({ title: dir }),
    }, { issuedAt: 'desc' });
    const [rows, total] = await Promise.all([
      this.prisma.certificate.findMany({
      where,
      include: {
        student: { select: { id: true, name: true } },
        course: { select: { id: true, name: true } },
        institute: { select: { id: true, name: true } },
      },
      orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.certificate.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(rows, total, paging);
  }
  async revokeCertificate(t: TenantContext, user: RequestUser, id: string, dto: RevokeCertificateDto) {
    const cert = await this.prisma.certificate.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!cert) throw new NotFoundException('Certificate not found');
    if (cert.revokedAt) throw new BadRequestException('This certificate is already revoked');
    const updated = await this.prisma.certificate.update({
      where: { id },
      data: { revokedAt: new Date(), revokeReason: dto.reason || null },
      include: {
        student: { select: { id: true, name: true } },
        course: { select: { id: true, name: true } },
        institute: { select: { id: true, name: true } },
      },
    });
    this.realtime.changed(t.instituteId, 'certificates', 'updated', id);
    await this.audit.log(t.instituteId, user.id, 'REVOKE', 'certificate', id, { reason: dto.reason ?? null });
    return updated;
  }
  async getCertificate(id: string) {
    if (!id || id.length > 64) throw new BadRequestException('Invalid certificate id');
    const cert = await this.prisma.certificate.findFirst({
      where: { OR: [{ id }, { certificateNo: id }] },
      include: {
        student: { select: { id: true, name: true } },
        course: { select: { id: true, name: true } },
        institute: { select: { id: true, name: true, slug: true } },
      },
    });
    if (!cert) throw new NotFoundException('Certificate not found');
    // A revoked certificate verifies as REVOKED, never as genuine.
    return { ...cert, revoked: !!cert.revokedAt, genuine: !cert.revokedAt };
  }
}

@ApiTags('learning')
@ApiBearerAuth()
@Controller()
export class LearningController {
  constructor(private svc: LearningService) {}
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.STUDENT, Role.PARENT) @Get('materials') materials(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('chapterId') c?: string, @Query('batchId') b?: string, @Query('limit') l?: string, @Query('offset') o?: string, @Query('type') ty?: string, @Query() q?: any) { return this.svc.materials(t, u, c, b, l, o, ty, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post('materials') createMaterial(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: MaterialDto) { return this.svc.createMaterial(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Patch('materials/:id') updateMaterial(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: MaterialDto) { return this.svc.updateMaterial(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Delete('materials/:id') deleteMaterial(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteMaterial(t, u, id); }

  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.STUDENT, Role.PARENT) @Get('homework') homework(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.homework(t, u, l, o, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Patch('homework/:id') updateHomework(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: HomeworkDto) { return this.svc.updateHomework(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Delete('homework/:id') deleteHomework(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteHomework(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post('homework') createHomework(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: HomeworkDto) { return this.svc.createHomework(t, u, d); }
  // JSON {text,fileUrl} or multipart with a `file` part (student upload path).
  @Roles(Role.STUDENT)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('homework/:id/submit')
  @ApiConsumes('multipart/form-data', 'application/json')
  @UseInterceptors(uploadInterceptor())
  submitHomework(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: SubmitHomeworkDto, @UploadedFile() file?: Express.Multer.File) {
    return this.svc.submitHomework(t, u, id, d, file);
  }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Patch('homework/submissions/:id') grade(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: GradeHomeworkDto) { return this.svc.gradeSubmission(t, u, id, d); }

  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.STUDENT, Role.PARENT) @Get('doubts') doubts(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string, @Query('status') s?: string, @Query() q?: any) { return this.svc.doubts(t, u, l, o, s, q ?? {}); }
  @Roles(Role.STUDENT, Role.PARENT) @Post('doubts') createDoubt(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: DoubtDto) { return this.svc.createDoubt(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post('doubts/:id/reply') replyDoubt(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: DoubtDto) { return this.svc.replyDoubt(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.STUDENT, Role.PARENT) @Delete('doubts/:id') deleteDoubt(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteDoubt(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.STUDENT, Role.PARENT) @Patch('doubts/:id') updateDoubt(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: DoubtDto) { return this.svc.updateDoubt(t, u, id, d); }

  @Get('announcements') announcements(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string, @Query('audience') a?: string, @Query() q?: any) { return this.svc.announcements(t, u, l, o, a, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Patch('announcements/:id') updateAnnouncement(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: AnnouncementDto) { return this.svc.updateAnnouncement(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Delete('announcements/:id') deleteAnnouncement(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteAnnouncement(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post('announcements') createAnnouncement(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: AnnouncementDto) { return this.svc.createAnnouncement(t, u, d); }

  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post('certificates') createCert(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: CertificateDto) { return this.svc.createCertificate(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Get('certificates') listCerts(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.listCertificates(t, u, l, o, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN) @Patch('certificates/:id/revoke') revokeCert(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: RevokeCertificateDto) { return this.svc.revokeCertificate(t, u, id, d); }
  @Get('certificates/mine') myCerts(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.myCertificates(t, u, l, o, q ?? {}); }
  // PUB-08: rate-limit certificate guessing (10/min/IP).
  @NoTenant() @Throttle({ default: { limit: 10, ttl: 60_000 } }) @Get('certificates/:id')
  getCert(@Param('id') id: string) { return this.svc.getCertificate(id); }
}

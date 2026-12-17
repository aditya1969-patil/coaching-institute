import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException,
  Get, Injectable, NotFoundException, Param, Patch, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsDateString, IsEnum, IsInt, IsNumber, IsOptional, IsString,
  Max, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { Role, TestStatus } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { enrolledBatchIds, scopedBatchIds, visibleStudentIds } from '../common/scope';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService, NotificationsService } from '../core/notifications.service';

const Trim = () =>
  Transform(({ value }: any) => (typeof value === 'string' ? value.trim() : value));

export class QuestionInput {
  @IsOptional() @Trim() @IsString() @MaxLength(64) id?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(5000) text?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10)
  @Transform(({ value }: any) => (Array.isArray(value) ? value.map((v) => (typeof v === 'string' ? v.trim() : v)) : value))
  @IsString({ each: true }) @MaxLength(1000, { each: true })
  options?: string[];
  @IsOptional() @IsInt() @Min(0) @Max(9) correctIndex?: number;
  @IsOptional() @Trim() @IsString() @MaxLength(64) subjectId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) chapterId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(5000) explanation?: string;
}
export class TestDto {
  @IsOptional() @Trim() @IsString() @MaxLength(200) title?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(64) courseId?: string | null;
  @IsOptional() @Trim() @IsString() @MaxLength(64) batchId?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(600) durationMinutes?: number;
  @IsOptional() @IsNumber() @Min(0.01) @Max(1000) marksPerQuestion?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1000) negativeMarksPerQuestion?: number;
  @IsOptional() @IsEnum(TestStatus) status?: TestStatus;
  @IsOptional() @IsDateString() scheduledAt?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) @MaxLength(64, { each: true })
  questionIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => QuestionInput)
  questions?: QuestionInput[];
  /** Optimistic-lock version the client last saw (DATA-02/FORM-GEN-11). */
  @IsOptional() @IsInt() @Min(1) version?: number;
}
export class AddQuestionsDto {
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) @MaxLength(64, { each: true })
  questionIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => QuestionInput)
  questions?: QuestionInput[];
}
export class AnswerInput {
  @Trim() @IsString() @MaxLength(64) questionId!: string;
  @IsOptional() @IsInt() @Min(0) @Max(9) selectedIndex?: number | null;
}
export class SubmitDto {
  @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => AnswerInput)
  answers!: AnswerInput[];
}
export class OfflineMarksDto {
  @Trim() @IsString() @MaxLength(64) studentId!: string;
  @IsNumber() @Min(0) @Max(1_000_000) score!: number;
}

export function gradeAnswers(
  questions: { id: string; correctIndex: number }[],
  answers: { questionId: string; selectedIndex?: number | null }[],
  marksPerQuestion: number,
  negativeMarksPerQuestion: number,
) {
  const byId = new Map(answers.map((a) => [a.questionId, a.selectedIndex]));
  let correct = 0, wrong = 0, skipped = 0;
  const graded = questions.map((q) => {
    const selected = byId.has(q.id) ? byId.get(q.id) : null;
    if (selected === null || selected === undefined) {
      skipped += 1;
      return { questionId: q.id, selectedIndex: null, isCorrect: null };
    }
    const isCorrect = selected === q.correctIndex;
    if (isCorrect) correct += 1; else wrong += 1;
    return { questionId: q.id, selectedIndex: selected, isCorrect };
  });
  const score = correct * marksPerQuestion - wrong * negativeMarksPerQuestion;
  return { score, maxScore: questions.length * marksPerQuestion, correct, wrong, skipped, graded };
}

export function rankAndPercentile(scores: number[], myScore: number) {
  const rank = 1 + scores.filter((s) => s > myScore).length;
  const below = scores.filter((s) => s < myScore).length;
  const percentile = scores.length <= 1 ? 100 : Math.round((below / (scores.length - 1)) * 10000) / 100;
  return { rank, percentile, totalAttempts: scores.length };
}

function page(limit?: string, offset?: string, def = 100) {
  const l = limit === undefined ? def : Number(limit);
  const o = offset === undefined ? 0 : Number(offset);
  if (!Number.isInteger(l) || l < 1 || !Number.isInteger(o) || o < 0) {
    throw new BadRequestException('limit/offset must be positive integers');
  }
  return { take: Math.min(l, 100), skip: Math.min(o, 100_000) };
}
const isUniqueViolation = (e: any) => e?.code === 'P2002';

@Injectable()
export class TestsService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private audit: AuditService,
    private notifications: NotificationsService,
  ) {}

  private async ownTest(t: TenantContext, id: string) {
    const test = await this.prisma.test.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!test) throw new NotFoundException('Test not found');
    return test;
  }

  /**
   * PR7 item 4: a teacher may only touch tests for their assigned batches
   * (or tests they created). Everyone else's test reads as not found.
   */
  private async assertTeacherTest(t: TenantContext, user: RequestUser, test: any) {
    if (t.role !== Role.TEACHER) return;
    if (test.createdById === user.id) return;
    const batchIds = (await scopedBatchIds(this.prisma, user, t)) ?? [];
    if (!test.batchId || !batchIds.includes(test.batchId)) {
      throw new NotFoundException('Test not found');
    }
  }

  /** Teacher-created tests must target one of their own batches. */
  private async assertTeacherBatch(t: TenantContext, user: RequestUser, batchId?: string | null) {
    if (t.role !== Role.TEACHER) return;
    const batchIds = (await scopedBatchIds(this.prisma, user, t)) ?? [];
    if (!batchId || !batchIds.includes(batchId)) {
      throw new ForbiddenException('Teachers can create tests only for their own batches');
    }
  }

  /** Marks/negative/schedule invariants shared by create + update (TEST-19/FORM-13). */
  private assertTestParams(dto: TestDto, existing?: any) {
    const marks = dto.marksPerQuestion ?? existing?.marksPerQuestion ?? 4;
    const negative = dto.negativeMarksPerQuestion ?? existing?.negativeMarksPerQuestion ?? 1;
    if (!(marks > 0)) throw new BadRequestException('marksPerQuestion must be greater than 0');
    if (negative < 0) throw new BadRequestException('negativeMarksPerQuestion cannot be negative');
    if (negative > marks) {
      throw new BadRequestException('negativeMarksPerQuestion cannot exceed marksPerQuestion');
    }
    const duration = dto.durationMinutes ?? existing?.durationMinutes ?? 60;
    if (duration < 1 || duration > 600) {
      throw new BadRequestException('durationMinutes must be between 1 and 600');
    }
    // scheduledAt in the past is rejected on create and whenever it is set /
    // the test is (re)published (5-minute grace for clock skew).
    const publishing = dto.status === TestStatus.PUBLISHED && existing?.status !== 'PUBLISHED';
    if (dto.scheduledAt && (!existing || publishing || new Date(dto.scheduledAt).getTime() !== existing.scheduledAt?.getTime())) {
      if (new Date(dto.scheduledAt).getTime() < Date.now() - 5 * 60_000) {
        throw new BadRequestException('scheduledAt cannot be in the past');
      }
    }
  }

  async list(t: TenantContext, user: RequestUser, limit?: string, offset?: string, status?: string) {
    if (status !== undefined && !Object.values(TestStatus).includes(status as TestStatus)) {
      throw new BadRequestException(`status must be one of ${Object.values(TestStatus).join(', ')}`);
    }
    // PR7 item 1: receptionists never see tests or marks — not even the
    // list metadata (title/batch/attempt counts).
    if (t.role === Role.RECEPTIONIST) throw new ForbiddenException('Receptionist cannot view tests');
    const where: any = { instituteId: t.instituteId };
    if (t.role === Role.TEACHER) {
      const batchIds = (await scopedBatchIds(this.prisma, user, t)) ?? [];
      where.OR = [{ batchId: { in: batchIds } }, { createdById: user.id }];
      if (status) where.status = status;
    } else if (t.role === Role.STUDENT || t.role === Role.PARENT) {
      const ids = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      const batchIds = await enrolledBatchIds(this.prisma, t.instituteId, ids);
      // Students see published tests, plus closed ones (for result review).
      where.status = status === TestStatus.CLOSED ? 'CLOSED' : 'PUBLISHED';
      where.OR = [{ batchId: null }, { batchId: { in: batchIds } }];
    } else if (status) {
      where.status = status;
    }
    const rows = await this.prisma.test.findMany({
      where,
      include: { batch: { select: { id: true, name: true } }, _count: { select: { questions: true, attempts: true } } },
      orderBy: { createdAt: 'desc' },
      ...page(limit, offset),
    });
    return rows.map((r) => ({ ...r, questionCount: r._count.questions, attemptCount: r._count.attempts }));
  }

  available(t: TenantContext, user: RequestUser, limit?: string, offset?: string) {
    return this.list(t, user, limit, offset);
  }

  async questions(t: TenantContext, subjectId?: string, chapterId?: string, limit?: string, offset?: string) {
    return this.prisma.question.findMany({
      where: { instituteId: t.instituteId, ...(subjectId ? { subjectId } : {}), ...(chapterId ? { chapterId } : {}) },
      include: { subject: { select: { id: true, name: true } }, chapter: { select: { id: true, title: true } } },
      orderBy: { createdAt: 'desc' },
      ...page(limit, offset),
    });
  }

  async createQuestion(t: TenantContext, user: RequestUser, dto: QuestionInput) {
    if (!dto.text || !dto.options?.length || dto.correctIndex === undefined) {
      throw new BadRequestException('text, options and correctIndex are required');
    }
    if (dto.options.length < 2) throw new BadRequestException('A question needs at least 2 options');
    if (dto.options.some((o) => !o)) throw new BadRequestException('Options must not be empty');
    if (dto.correctIndex < 0 || dto.correctIndex >= dto.options.length) {
      throw new BadRequestException('correctIndex is out of range');
    }
    let subject: any = null;
    if (dto.subjectId) {
      subject = await this.prisma.subject.findFirst({ where: { id: dto.subjectId, instituteId: t.instituteId } });
      if (!subject) throw new NotFoundException('Subject not found');
    }
    if (dto.chapterId) {
      const c = await this.prisma.chapter.findFirst({ where: { id: dto.chapterId, instituteId: t.instituteId } });
      if (!c) throw new NotFoundException('Chapter not found');
      if (subject && c.subjectId !== subject.id) {
        throw new BadRequestException('Chapter does not belong to the selected subject');
      }
    }
    const q = await this.prisma.question.create({
      data: {
        instituteId: t.instituteId, text: dto.text, options: dto.options as any,
        correctIndex: dto.correctIndex, subjectId: dto.subjectId || null, chapterId: dto.chapterId || null,
        explanation: dto.explanation, createdById: user.id,
      },
    });
    this.realtime.changed(t.instituteId, 'tests', 'created', q.id);
    return q;
  }

  private async attachQuestions(t: TenantContext, user: RequestUser, testId: string, dto: AddQuestionsDto) {
    // Validate every referenced id belongs to this institute BEFORE writing.
    const referenced = [...new Set([...(dto.questionIds ?? []), ...(dto.questions ?? []).filter((q) => q.id).map((q) => q.id!)])];
    if (referenced.length) {
      const found = await this.prisma.question.findMany({
        where: { id: { in: referenced }, instituteId: t.instituteId },
        select: { id: true },
      });
      if (found.length !== referenced.length) throw new NotFoundException('Question not found');
    }
    const ids: string[] = [...referenced];
    for (const q of dto.questions ?? []) {
      if (!q.id) {
        const created = await this.createQuestion(t, user, q);
        ids.push(created.id);
      }
    }
    const current = await this.prisma.testQuestion.count({ where: { testId } });
    if (current + ids.length > 500) throw new BadRequestException('A test can have at most 500 questions');
    let order = current;
    for (const questionId of [...new Set(ids)]) {
      await this.prisma.testQuestion.upsert({
        where: { testId_questionId: { testId, questionId } },
        create: { instituteId: t.instituteId, testId, questionId, order: order++ },
        update: {},
      });
    }
  }

  private async assertOwnCourseBatch(t: TenantContext, dto: TestDto) {
    if (dto.courseId) {
      const c = await this.prisma.course.findFirst({ where: { id: dto.courseId, instituteId: t.instituteId } });
      if (!c) throw new NotFoundException('Course not found');
    }
    if (dto.batchId) {
      const b = await this.prisma.batch.findFirst({ where: { id: dto.batchId, instituteId: t.instituteId } });
      if (!b) throw new NotFoundException('Batch not found');
      if (dto.courseId && b.courseId !== dto.courseId) {
        throw new BadRequestException('Batch does not belong to the selected course');
      }
    }
  }

  async create(t: TenantContext, user: RequestUser, dto: TestDto) {
    if (!dto.title) throw new BadRequestException('title is required');
    this.assertTestParams(dto);
    await this.assertOwnCourseBatch(t, dto);
    await this.assertTeacherBatch(t, user, dto.batchId);
    const test = await this.prisma.test.create({
      data: {
        instituteId: t.instituteId, title: dto.title, description: dto.description,
        courseId: dto.courseId || null, batchId: dto.batchId || null,
        durationMinutes: dto.durationMinutes ?? 60,
        marksPerQuestion: dto.marksPerQuestion ?? 4,
        negativeMarksPerQuestion: dto.negativeMarksPerQuestion ?? 1,
        status: (dto.status ?? 'DRAFT') as any,
        scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : undefined,
        createdById: user.id,
      },
    });
    if (dto.questionIds?.length || dto.questions?.length) {
      await this.attachQuestions(t, user, test.id, dto);
    }
    if (test.status === 'PUBLISHED') await this.notifyBatch(t, test);
    this.realtime.changed(t.instituteId, 'tests', 'created', test.id);
    await this.audit.log(t.instituteId, user.id, 'CREATE', 'test', test.id);
    return this.get(t, test.id, true, user);
  }

  private async notifyBatch(t: TenantContext, test: any) {
    let studentIds: string[];
    if (test.batchId) {
      const enr = await this.prisma.enrollment.findMany({ where: { batchId: test.batchId, instituteId: t.instituteId } });
      studentIds = enr.map((e) => e.studentId);
    } else {
      const members = await this.prisma.membership.findMany({ where: { instituteId: t.instituteId, role: 'STUDENT', status: 'ACTIVE' } });
      studentIds = members.map((m) => m.userId);
    }
    // PR7 item 5: parents get the same test-published alert as students.
    const parentIds = (await Promise.all(studentIds.map((id) => this.notifications.parentsOf(t.instituteId, id)))).flat();
    await this.notifications.notify([...studentIds, ...parentIds], t.instituteId, 'New test published', test.title, '/app/tests', 'TEST');
  }

  async get(t: TenantContext, id: string, staffView = false, user?: RequestUser) {
    const test = await this.prisma.test.findFirst({
      where: { id, instituteId: t.instituteId },
      include: {
        batch: { select: { id: true, name: true } },
        questions: { include: { question: true }, orderBy: { order: 'asc' } },
        _count: { select: { attempts: true } },
      },
    });
    if (!test) throw new NotFoundException('Test not found');
    if (staffView && user) await this.assertTeacherTest(t, user, test);
    if (!staffView) {
      // Students/parents may only open published/closed tests for their batch;
      // receptionists never need the question paper.
      if (t.role === Role.RECEPTIONIST) throw new ForbiddenException('Receptionist cannot view test questions');
      if (test.status === 'DRAFT') throw new NotFoundException('Test not found');
      if (test.batchId && user) {
        const ids = (await visibleStudentIds(this.prisma, user, t)) ?? [];
        const enrolled = await this.prisma.enrollment.findFirst({
          where: { batchId: test.batchId, instituteId: t.instituteId, studentId: { in: ids } },
        });
        if (!enrolled) throw new NotFoundException('Test not found');
      }
    }
    const questions = test.questions.map((tq) => {
      const q: any = { ...tq.question, order: tq.order };
      if (!staffView) { delete q.correctIndex; delete q.explanation; }
      return q;
    });
    return { ...test, questions, questionCount: questions.length, attemptCount: test._count.attempts };
  }

  async update(t: TenantContext, user: RequestUser, id: string, dto: TestDto) {
    const existing = await this.ownTest(t, id);
    await this.assertTeacherTest(t, user, existing);
    if (dto.batchId !== undefined) await this.assertTeacherBatch(t, user, dto.batchId);
    if (dto.title !== undefined && !dto.title) throw new BadRequestException('title must not be empty');
    this.assertTestParams(dto, existing);
    await this.assertOwnCourseBatch(t, dto);
    const attemptCount = await this.prisma.testAttempt.count({ where: { testId: id, instituteId: t.instituteId } });
    const { questionIds, questions, scheduledAt, version, ...rest } = dto;
    if (attemptCount > 0) {
      // TEST-14: once attempts exist, the paper is frozen. Only title/
      // description edits and closing the test are allowed.
      const frozen: (keyof TestDto)[] = ['marksPerQuestion', 'negativeMarksPerQuestion', 'durationMinutes', 'courseId', 'batchId'];
      for (const key of frozen) {
        if (dto[key] !== undefined && dto[key] !== (existing as any)[key]) {
          throw new ConflictException(
            `This test already has ${attemptCount} attempt(s); ${key} can no longer be changed. Close the test instead.`,
          );
        }
      }
      if (questionIds?.length || questions?.length) {
        throw new ConflictException('This test already has attempts; questions can no longer be changed.');
      }
      if (dto.status && dto.status !== TestStatus.CLOSED && dto.status !== (existing.status as TestStatus)) {
        throw new ConflictException('A test with attempts can only be closed, not reopened or unpublished.');
      }
      if (scheduledAt && new Date(scheduledAt).getTime() !== existing.scheduledAt?.getTime()) {
        throw new ConflictException('This test already has attempts; scheduledAt can no longer be changed.');
      }
    }
    if (version !== undefined && version !== existing.version) {
      throw new ConflictException('This test was changed by someone else. Reload and try again.');
    }
    const res = await this.prisma.test.updateMany({
      where: { id, instituteId: t.instituteId, version: existing.version },
      data: {
        ...rest,
        ...(dto.courseId !== undefined ? { courseId: dto.courseId || null } : {}),
        ...(dto.batchId !== undefined ? { batchId: dto.batchId || null } : {}),
        status: rest.status as any,
        scheduledAt: scheduledAt ? new Date(scheduledAt) : undefined,
        version: { increment: 1 },
      },
    });
    if (res.count === 0) throw new ConflictException('This test was changed by someone else. Reload and try again.');
    if (questionIds?.length || questions?.length) await this.attachQuestions(t, user, id, dto);
    const test = await this.ownTest(t, id);
    if (existing.status !== 'PUBLISHED' && test.status === 'PUBLISHED') await this.notifyBatch(t, test);
    this.realtime.changed(t.instituteId, 'tests', 'updated', id);
    await this.audit.log(t.instituteId, user.id, 'UPDATE', 'test', id);
    return this.get(t, id, true, user);
  }

  async remove(t: TenantContext, user: RequestUser, id: string) {
    const existing = await this.ownTest(t, id);
    await this.assertTeacherTest(t, user, existing);
    const attemptCount = await this.prisma.testAttempt.count({ where: { testId: id, instituteId: t.instituteId } });
    // TEST-15: only a DRAFT test with zero attempts may be deleted; results
    // are never silently cascade-deleted.
    if (existing.status !== 'DRAFT' || attemptCount > 0) {
      throw new ConflictException(
        `Only a draft test with no attempts can be deleted (status=${existing.status}, attempts=${attemptCount}). Close it instead.`,
      );
    }
    await this.prisma.test.delete({ where: { id } });
    this.realtime.changed(t.instituteId, 'tests', 'deleted', id);
    await this.audit.log(t.instituteId, user.id, 'DELETE', 'test', id);
    return { message: 'Test deleted' };
  }

  async addQuestions(t: TenantContext, user: RequestUser, id: string, dto: AddQuestionsDto) {
    const test = await this.ownTest(t, id);
    await this.assertTeacherTest(t, user, test);
    const attemptCount = await this.prisma.testAttempt.count({ where: { testId: id, instituteId: t.instituteId } });
    if (attemptCount > 0) {
      throw new ConflictException('This test already has attempts; questions can no longer be changed.');
    }
    await this.attachQuestions(t, user, id, dto);
    this.realtime.changed(t.instituteId, 'tests', 'updated', id);
    return this.get(t, id, true, user);
  }

  async start(t: TenantContext, user: RequestUser, id: string) {
    const test = await this.ownTest(t, id);
    if (test.status !== 'PUBLISHED') throw new BadRequestException('Test is not published');
    // TEST-04: a future-scheduled test cannot be started early.
    if (test.scheduledAt && test.scheduledAt.getTime() > Date.now()) {
      throw new ForbiddenException(`This test starts at ${test.scheduledAt.toISOString()}`);
    }
    if (test.batchId) {
      const enrolled = await this.prisma.enrollment.findFirst({
        where: { batchId: test.batchId, studentId: user.id, instituteId: t.instituteId },
      });
      if (!enrolled) throw new ForbiddenException('This test is for another batch');
    }
    // TEST-07: exactly one attempt per student (DB @@unique[testId,studentId]).
    const existing = await this.prisma.testAttempt.findUnique({
      where: { testId_studentId: { testId: id, studentId: user.id } },
    });
    if (existing?.submittedAt) {
      throw new ConflictException('You have already submitted this test. Retakes are not allowed.');
    }
    let attempt = existing;
    if (!attempt) {
      try {
        attempt = await this.prisma.testAttempt.create({
          data: { instituteId: t.instituteId, testId: id, studentId: user.id },
        });
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
        // Parallel start won the race; resume that attempt (or 409 if submitted).
        attempt = await this.prisma.testAttempt.findUnique({
          where: { testId_studentId: { testId: id, studentId: user.id } },
        });
        if (!attempt || attempt.submittedAt) {
          throw new ConflictException('You have already submitted this test. Retakes are not allowed.');
        }
      }
    }
    const full = await this.get(t, id, false, user);
    return {
      attemptId: attempt.id, testId: id, title: test.title,
      durationMinutes: test.durationMinutes, startedAt: attempt.startedAt,
      marksPerQuestion: test.marksPerQuestion, negativeMarksPerQuestion: test.negativeMarksPerQuestion,
      questions: full.questions.map((q: any) => ({ id: q.id, text: q.text, options: q.options, order: q.order })),
    };
  }

  async submit(t: TenantContext, user: RequestUser, attemptId: string, dto: SubmitDto) {
    const attempt = await this.prisma.testAttempt.findFirst({
      where: { id: attemptId, instituteId: t.instituteId }, include: { test: true },
    });
    if (!attempt) throw new NotFoundException('Attempt not found');
    if (attempt.studentId !== user.id) throw new ForbiddenException('Not your attempt');
    if (attempt.submittedAt) throw new ConflictException('Attempt already submitted');
    if (attempt.isOffline) throw new BadRequestException('Offline attempts cannot be submitted online');
    const deadline = attempt.startedAt.getTime() + (attempt.test.durationMinutes + 5) * 60_000;
    if (Date.now() > deadline) throw new BadRequestException('Test time is over. This attempt can no longer be submitted.');
    const answerIds = dto.answers.map((a) => a.questionId);
    if (new Set(answerIds).size !== answerIds.length) {
      throw new BadRequestException('Duplicate answers for the same question');
    }
    const tqs = await this.prisma.testQuestion.findMany({
      where: { testId: attempt.testId }, include: { question: true }, orderBy: { order: 'asc' },
    });
    const questions = tqs.map((x) => x.question);
    const byId = new Map(questions.map((q) => [q.id, q]));
    for (const a of dto.answers) {
      const q = byId.get(a.questionId);
      if (!q) throw new BadRequestException('Answer references a question that is not in this test');
      const optionCount = Array.isArray(q.options) ? q.options.length : 0;
      if (a.selectedIndex !== undefined && a.selectedIndex !== null &&
          (a.selectedIndex < 0 || a.selectedIndex >= optionCount)) {
        throw new BadRequestException('selectedIndex is out of range');
      }
    }
    const graded = gradeAnswers(questions, dto.answers, attempt.test.marksPerQuestion, attempt.test.negativeMarksPerQuestion);
    const updated = await this.prisma.$transaction(async (tx) => {
      // Claim the submission atomically so parallel submits cannot both grade.
      const claimed = await tx.testAttempt.updateMany({
        where: { id: attemptId, instituteId: t.instituteId, submittedAt: null },
        data: {
          submittedAt: new Date(), score: graded.score, maxScore: graded.maxScore,
          correctCount: graded.correct, wrongCount: graded.wrong, skippedCount: graded.skipped,
        },
      });
      if (claimed.count === 0) throw new ConflictException('Attempt already submitted');
      for (const g of graded.graded) {
        await tx.attemptAnswer.upsert({
          where: { attemptId_questionId: { attemptId, questionId: g.questionId } },
          create: { instituteId: t.instituteId, attemptId, questionId: g.questionId, selectedIndex: g.selectedIndex, isCorrect: g.isCorrect },
          update: { selectedIndex: g.selectedIndex, isCorrect: g.isCorrect },
        });
      }
      return tx.testAttempt.findUnique({ where: { id: attemptId } });
    });
    const all = await this.prisma.testAttempt.findMany({
      where: { testId: attempt.testId, submittedAt: { not: null } }, select: { score: true },
    });
    const { rank, percentile, totalAttempts } = rankAndPercentile(all.map((a) => a.score ?? 0), graded.score);
    const parents = await this.notifications.parentsOf(t.instituteId, user.id);
    await this.notifications.notify(
      [user.id, ...parents], t.instituteId, 'Test result',
      `${attempt.test.title}: ${graded.score}/${graded.maxScore} (rank ${rank})`, '/app/tests', 'TEST',
    );
    this.realtime.changed(t.instituteId, 'tests', 'updated', attempt.testId);
    return { ...updated, rank, percentile, totalAttempts };
  }

  async result(t: TenantContext, user: RequestUser, attemptId: string) {
    const attempt = await this.prisma.testAttempt.findFirst({
      where: { id: attemptId, instituteId: t.instituteId },
      include: { test: true, answers: true, student: { select: { id: true, name: true } } },
    });
    if (!attempt) throw new NotFoundException('Attempt not found');
    if (t.role === Role.RECEPTIONIST) throw new ForbiddenException('Receptionist cannot view test results');
    const visible = await visibleStudentIds(this.prisma, user, t);
    if (visible !== null && !visible.includes(attempt.studentId)) throw new NotFoundException('Attempt not found');
    if (!attempt.submittedAt) throw new BadRequestException('Attempt not submitted yet');
    // TEST-11: answer review (correct answers/explanations) stays hidden for
    // students/parents until the teacher CLOSES the test, so an early
    // finisher cannot leak answers to classmates still writing.
    const isStaff = [Role.OWNER, Role.ADMIN, Role.TEACHER].includes(t.role);
    const reviewAvailable = isStaff || attempt.test.status === 'CLOSED';
    const tqs = await this.prisma.testQuestion.findMany({
      where: { testId: attempt.testId }, include: { question: true }, orderBy: { order: 'asc' },
    });
    const answerByQ = new Map(attempt.answers.map((a) => [a.questionId, a]));
    const review = tqs.map((tq) => ({
      questionId: tq.question.id, text: tq.question.text, options: tq.question.options,
      ...(reviewAvailable
        ? {
            correctIndex: tq.question.correctIndex, explanation: tq.question.explanation,
            isCorrect: answerByQ.get(tq.question.id)?.isCorrect ?? null,
          }
        : {}),
      selectedIndex: answerByQ.get(tq.question.id)?.selectedIndex ?? null,
    }));
    const all = await this.prisma.testAttempt.findMany({
      where: { testId: attempt.testId, submittedAt: { not: null } }, select: { score: true },
    });
    const { rank, percentile, totalAttempts } = rankAndPercentile(all.map((a) => a.score ?? 0), attempt.score ?? 0);
    return { ...attempt, review, reviewAvailable, rank, percentile, totalAttempts };
  }

  async results(t: TenantContext, user: RequestUser, id: string, limit?: string, offset?: string) {
    const test = await this.ownTest(t, id);
    await this.assertTeacherTest(t, user, test);
    const { take, skip } = page(limit, offset, 100);
    const [attempts, scoreRows] = await Promise.all([
      this.prisma.testAttempt.findMany({
        where: { testId: id, instituteId: t.instituteId, submittedAt: { not: null } },
        include: { student: { select: { id: true, name: true, email: true } } },
        orderBy: { score: 'desc' },
        take, skip,
      }),
      // Scores only (for rank/percentile), not full attempt rows.
      this.prisma.testAttempt.findMany({
        where: { testId: id, instituteId: t.instituteId, submittedAt: { not: null } },
        select: { score: true },
      }),
    ]);
    const scores = scoreRows.map((a) => a.score ?? 0);
    return {
      test: { id: test.id, title: test.title },
      results: attempts.map((a) => ({
        ...a, studentName: a.student.name,
        ...rankAndPercentile(scores, a.score ?? 0),
      })),
    };
  }

  async offlineMarks(t: TenantContext, user: RequestUser, id: string, dto: OfflineMarksDto) {
    const test = await this.ownTest(t, id);
    await this.assertTeacherTest(t, user, test);
    const member = await this.prisma.membership.findFirst({
      where: { instituteId: t.instituteId, userId: dto.studentId, role: 'STUDENT', status: 'ACTIVE' },
    });
    if (!member) throw new NotFoundException('Student not found');
    if (test.batchId) {
      const enrolled = await this.prisma.enrollment.findFirst({
        where: { batchId: test.batchId, studentId: dto.studentId, instituteId: t.instituteId },
      });
      if (!enrolled) throw new BadRequestException('Student is not enrolled in this test\'s batch');
    }
    const questionCount = await this.prisma.testQuestion.count({ where: { testId: id } });
    if (questionCount === 0) {
      throw new BadRequestException('Add questions to the test first so max marks are known');
    }
    const maxScore = questionCount * test.marksPerQuestion;
    // TEST-12: score must be within 0..maxScore.
    if (dto.score < 0 || dto.score > maxScore) {
      throw new BadRequestException(`Score must be between 0 and ${maxScore}`);
    }
    // TEST-13: one row per student — re-entry updates the offline row; an
    // online attempt is never overwritten by offline marks.
    const existing = await this.prisma.testAttempt.findUnique({
      where: { testId_studentId: { testId: id, studentId: dto.studentId } },
    });
    if (existing && !existing.isOffline) {
      throw new ConflictException('This student already has an online attempt for this test');
    }
    const attempt = await this.prisma.testAttempt.upsert({
      where: { testId_studentId: { testId: id, studentId: dto.studentId } },
      create: {
        instituteId: t.instituteId, testId: id, studentId: dto.studentId,
        submittedAt: new Date(), score: dto.score, maxScore, isOffline: true,
      },
      update: { submittedAt: new Date(), score: dto.score, maxScore },
    });
    this.realtime.changed(t.instituteId, 'tests', 'updated', id);
    await this.audit.log(t.instituteId, user.id, 'OFFLINE_MARKS', 'test', id, { studentId: dto.studentId, score: dto.score });
    return attempt;
  }
}

@ApiTags('tests')
@ApiBearerAuth()
@Controller('tests')
export class TestsController {
  constructor(private svc: TestsService) {}
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.STUDENT, Role.PARENT) @Get('available') available(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.available(t, u, l, o); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Get('questions')
  questions(@Tenant() t: TenantContext, @Query('subjectId') s?: string, @Query('chapterId') c?: string, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.questions(t, s, c, l, o); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post('questions')
  createQuestion(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: QuestionInput) { return this.svc.createQuestion(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.STUDENT, Role.PARENT) @Get() list(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string, @Query('status') s?: string) { return this.svc.list(t, u, l, o, s); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post() create(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: TestDto) { return this.svc.create(t, u, d); }
  @Get('attempts/:id/result') result(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.result(t, u, id); }
  @Roles(Role.STUDENT) @Post('attempts/:id/submit') submit(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: SubmitDto) { return this.svc.submit(t, u, id, d); }
  @Get(':id') get(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) {
    const staff = [Role.OWNER, Role.ADMIN, Role.TEACHER].includes(t.role);
    return this.svc.get(t, id, staff, u);
  }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Patch(':id') update(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: TestDto) { return this.svc.update(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Delete(':id') remove(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.remove(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post(':id/questions') addQ(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: AddQuestionsDto) { return this.svc.addQuestions(t, u, id, d); }
  @Roles(Role.STUDENT) @Post(':id/start') start(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.start(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Get(':id/results') results(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.results(t, u, id, l, o); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post(':id/offline-marks') offline(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: OfflineMarksDto) { return this.svc.offlineMarks(t, u, id, d); }
}

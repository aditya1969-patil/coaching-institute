import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException,
  Get, Injectable, NotFoundException, Param, Patch, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsDateString, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString,
  Max, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { Role, TestStatus } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { enrolledBatchIds, scopedBatchIds, visibleStudentIds } from '../common/scope';
import { ListQuery, pagedResult, parsePaging, parseSort, searchOr, searchTerm } from '../common/list';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService, NotificationsService } from '../core/notifications.service';

const Trim = () =>
  Transform(({ value }: any) => (typeof value === 'string' ? value.trim() : value));

export const QUESTION_DIFFICULTIES = ['EASY', 'MEDIUM', 'HARD'] as const;
export type QuestionDifficulty = (typeof QUESTION_DIFFICULTIES)[number];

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
  /** Bank marks for this question; snapshotted onto the test at attach. */
  @IsOptional() @IsNumber() @Min(0.01) @Max(1000) marks?: number;
  @IsOptional() @IsIn(QUESTION_DIFFICULTIES) difficulty?: QuestionDifficulty;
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
  @IsOptional() @IsDateString() scheduledAt?: string | null;
  /** Attempt-window end; null clears it. No start after this instant. */
  @IsOptional() @IsDateString() endsAt?: string | null;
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
  questions: { id: string; correctIndex: number; marks?: number | null }[],
  answers: { questionId: string; selectedIndex?: number | null }[],
  marksPerQuestion: number,
  negativeMarksPerQuestion: number,
) {
  const byId = new Map(answers.map((a) => [a.questionId, a.selectedIndex]));
  let correct = 0, wrong = 0, skipped = 0, earnedMarks = 0, maxScore = 0;
  const graded = questions.map((q) => {
    // Per-question bank marks (snapshotted on TestQuestion) win over the
    // test-wide marksPerQuestion; legacy rows fall back to the test value.
    const marks = q.marks ?? marksPerQuestion;
    maxScore += marks;
    const selected = byId.has(q.id) ? byId.get(q.id) : null;
    if (selected === null || selected === undefined) {
      skipped += 1;
      return { questionId: q.id, selectedIndex: null, isCorrect: null };
    }
    const isCorrect = selected === q.correctIndex;
    if (isCorrect) { correct += 1; earnedMarks += marks; } else wrong += 1;
    return { questionId: q.id, selectedIndex: selected, isCorrect };
  });
  const negativeDeducted = wrong * negativeMarksPerQuestion;
  const score = earnedMarks - negativeDeducted;
  return { score, maxScore, correct, wrong, skipped, earnedMarks, negativeDeducted, graded };
}

/**
 * Effective status/window for a test (PR7 chunk 3 scheduling). A PUBLISHED
 * test past its endsAt reads as CLOSED everywhere — list, detail, start,
 * result review, rank finality — even if the hourly auto-close job has not
 * run yet (free-tier host may be asleep). scheduledAt/endsAt are absolute
 * instants; the UI renders them in Asia/Kolkata.
 */
export function testWindow(test: { status: string; scheduledAt?: Date | string | null; endsAt?: Date | string | null }, now = new Date()) {
  const start = test.scheduledAt ? new Date(test.scheduledAt).getTime() : null;
  const end = test.endsAt ? new Date(test.endsAt).getTime() : null;
  const t = now.getTime();
  if (test.status === 'DRAFT') return { status: 'DRAFT', windowState: 'DRAFT' as const };
  if (test.status === 'CLOSED' || (end !== null && t > end)) {
    return { status: 'CLOSED', windowState: 'ENDED' as const };
  }
  if (start !== null && t < start) return { status: 'PUBLISHED', windowState: 'UPCOMING' as const };
  return { status: 'PUBLISHED', windowState: 'LIVE' as const };
}

export function decorateTest<T extends { status: string; scheduledAt?: any; endsAt?: any }>(test: T, now = new Date()) {
  const w = testWindow(test, now);
  return {
    ...test,
    storedStatus: test.status,
    status: w.status,
    windowState: w.windowState,
    // Rank is final only once the window has ended / test is closed;
    // before that more attempts can still arrive, so it is provisional.
    rankFinal: w.status === 'CLOSED',
  };
}

const fmtIST = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(d);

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
    const negative = dto.negativeMarksPerQuestion ?? existing?.negativeMarksPerQuestion ?? 0;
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
    // Attempt window (chunk 3): endsAt must be after the start, and a newly
    // set / published window must not already be over.
    const startAt = dto.scheduledAt !== undefined
      ? (dto.scheduledAt ? new Date(dto.scheduledAt) : null)
      : (existing?.scheduledAt ?? null);
    const endAt = dto.endsAt !== undefined
      ? (dto.endsAt ? new Date(dto.endsAt) : null)
      : (existing?.endsAt ?? null);
    if (startAt && endAt && endAt.getTime() <= startAt.getTime()) {
      throw new BadRequestException('endsAt must be after scheduledAt');
    }
    if (endAt && (!existing || publishing || endAt.getTime() !== existing.endsAt?.getTime())) {
      if (endAt.getTime() < Date.now() - 5 * 60_000) {
        throw new BadRequestException('endsAt cannot be in the past');
      }
    }
  }

  /**
   * Subject ids in a teacher's scope (PR7 scoping applied to the question
   * bank): subjects they teach in the timetable plus every subject of the
   * courses their assigned batches belong to. Null = unrestricted staff.
   */
  private async teacherSubjectIds(t: TenantContext, user: RequestUser): Promise<string[] | null> {
    if (t.role !== Role.TEACHER) return null;
    const batchIds = (await scopedBatchIds(this.prisma, user, t)) ?? [];
    const [slots, batches] = await Promise.all([
      this.prisma.timetableEntry.findMany({
        where: { instituteId: t.instituteId, teacherId: user.id, subjectId: { not: null } },
        select: { subjectId: true },
      }),
      batchIds.length
        ? this.prisma.batch.findMany({
            where: { instituteId: t.instituteId, id: { in: batchIds } },
            select: { courseId: true },
          })
        : Promise.resolve([]),
    ]);
    const courseIds = [...new Set(batches.map((b) => b.courseId))];
    const subjects = courseIds.length
      ? await this.prisma.subject.findMany({
          where: { instituteId: t.instituteId, courseId: { in: courseIds } },
          select: { id: true },
        })
      : [];
    return [...new Set([...slots.map((x) => x.subjectId!), ...subjects.map((x) => x.id)])];
  }

  /** Bank visibility: staff all; teacher = own subjects or own questions. */
  private async bankScopeWhere(t: TenantContext, user: RequestUser) {
    const subjectIds = await this.teacherSubjectIds(t, user);
    if (subjectIds === null) return {};
    return { OR: [{ subjectId: { in: subjectIds } }, { createdById: user.id }] };
  }

  async list(t: TenantContext, user: RequestUser, limit?: string, offset?: string, status?: string, q: ListQuery & { batchId?: string; courseId?: string } = {}) {
    if (status !== undefined && !Object.values(TestStatus).includes(status as TestStatus)) {
      throw new BadRequestException(`status must be one of ${Object.values(TestStatus).join(', ')}`);
    }
    // PR7 item 1: receptionists never see tests or marks — not even the
    // list metadata (title/batch/attempt counts).
    if (t.role === Role.RECEPTIONIST) throw new ForbiddenException('Receptionist cannot view tests');
    const now = new Date();
    // Effective-status filter (chunk 3): an expired PUBLISHED test counts
    // as CLOSED, and PUBLISHED excludes expired ones, matching decorateTest.
    const statusWhere = (st?: string): any => {
      if (!st) return {};
      if (st === 'CLOSED') return { OR: [{ status: 'CLOSED' }, { status: 'PUBLISHED', endsAt: { lt: now } }] };
      if (st === 'PUBLISHED') return { status: 'PUBLISHED', OR: [{ endsAt: null }, { endsAt: { gte: now } }] };
      return { status: st };
    };
    const and: any[] = [];
    if (t.role === Role.TEACHER) {
      const batchIds = (await scopedBatchIds(this.prisma, user, t)) ?? [];
      and.push({ OR: [{ batchId: { in: batchIds } }, { createdById: user.id }] });
      and.push(statusWhere(status));
    } else if (t.role === Role.STUDENT || t.role === Role.PARENT) {
      const ids = (await visibleStudentIds(this.prisma, user, t)) ?? [];
      const batchIds = await enrolledBatchIds(this.prisma, t.instituteId, ids);
      // Upcoming + live published tests, plus closed ones for result
      // review. Drafts never leak to students/parents.
      and.push(status ? statusWhere(status === 'DRAFT' ? 'CLOSED' : status)
        : { status: { in: ['PUBLISHED', 'CLOSED'] } });
      if (status === 'DRAFT') and.push({ id: '__none__' });
      and.push({ OR: [{ batchId: null }, { batchId: { in: batchIds } }] });
    } else {
      and.push(statusWhere(status));
    }
    const paging = parsePaging({ ...q, limit, offset });
    const term = searchTerm(q.search);
    const fullWhere: any = {
      instituteId: t.instituteId,
      AND: [
        ...and,
        ...(q.batchId ? [{ batchId: q.batchId }] : []),
        ...(q.courseId ? [{ courseId: q.courseId }] : []),
        ...(term ? [{ OR: searchOr(term, ['title', 'description']) }] : []),
      ],
    };
    const orderBy = parseSort(q.sort, {
      title: (dir) => ({ title: dir }),
      createdAt: (dir) => ({ createdAt: dir }),
      scheduledAt: (dir) => ({ scheduledAt: dir }),
    }, { createdAt: 'desc' });
    const [rows, total] = await Promise.all([
      this.prisma.test.findMany({
        where: fullWhere,
        include: {
          batch: { select: { id: true, name: true } },
          questions: { select: { marks: true, question: { select: { marks: true } } } },
          _count: { select: { questions: true, attempts: true } },
        },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.test.count({ where: fullWhere }) : Promise.resolve(0),
    ]);
    return pagedResult(
      rows.map((r) => {
        const { questions, ...rest } = r;
        return {
          ...decorateTest(rest, now),
          totalMarks: questions.reduce((sum, tq) => sum + (tq.marks ?? tq.question.marks ?? r.marksPerQuestion), 0),
          questionCount: r._count.questions, attemptCount: r._count.attempts,
        };
      }),
      total, paging,
    );
  }

  available(t: TenantContext, user: RequestUser, limit?: string, offset?: string, q: ListQuery & { batchId?: string; courseId?: string } = {}) {
    return this.list(t, user, limit, offset, undefined, q);
  }

  /**
   * Question bank list (chunk 3): search + subject/chapter/difficulty
   * filters + sort + opt-in pagination. Staff only (route Roles); teachers
   * see only their subjects / own questions. Correct answers are included
   * because this is a staff-only endpoint — students/parents/receptionists
   * have no route here and test papers strip correctIndex (see get/start).
   */
  async questions(
    t: TenantContext, user: RequestUser,
    q: ListQuery & { subjectId?: string; chapterId?: string; difficulty?: string } = {},
  ) {
    if (q.difficulty && !QUESTION_DIFFICULTIES.includes(q.difficulty as QuestionDifficulty)) {
      throw new BadRequestException(`difficulty must be one of ${QUESTION_DIFFICULTIES.join(', ')}`);
    }
    const paging = parsePaging(q);
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: t.instituteId,
      ...(q.subjectId ? { subjectId: q.subjectId } : {}),
      ...(q.chapterId ? { chapterId: q.chapterId } : {}),
      ...(q.difficulty ? { difficulty: q.difficulty } : {}),
      AND: [
        await this.bankScopeWhere(t, user),
        ...(term ? [{ OR: searchOr(term, ['text', 'explanation']) }] : []),
      ],
    };
    const orderBy = parseSort(q.sort, {
      createdAt: (dir) => ({ createdAt: dir }),
      marks: (dir) => ({ marks: dir }),
      difficulty: (dir) => ({ difficulty: dir }),
    }, { createdAt: 'desc' });
    const [rows, total] = await Promise.all([
      this.prisma.question.findMany({
        where,
        include: {
          subject: { select: { id: true, name: true } },
          chapter: { select: { id: true, title: true } },
          _count: { select: { testQuestions: true } },
        },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.question.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(rows.map((r) => ({ ...r, usedInTests: r._count.testQuestions })), total, paging);
  }

  private async assertQuestionSubject(t: TenantContext, user: RequestUser, dto: QuestionInput) {
    let subject: any = null;
    if (dto.subjectId) {
      subject = await this.prisma.subject.findFirst({ where: { id: dto.subjectId, instituteId: t.instituteId } });
      if (!subject) throw new NotFoundException('Subject not found');
      const subjectIds = await this.teacherSubjectIds(t, user);
      if (subjectIds !== null && !subjectIds.includes(subject.id)) {
        throw new ForbiddenException('Teachers can add bank questions only for their own subjects');
      }
    }
    if (dto.chapterId) {
      const c = await this.prisma.chapter.findFirst({ where: { id: dto.chapterId, instituteId: t.instituteId } });
      if (!c) throw new NotFoundException('Chapter not found');
      if (subject && c.subjectId !== subject.id) {
        throw new BadRequestException('Chapter does not belong to the selected subject');
      }
      if (!subject) {
        const subjectIds = await this.teacherSubjectIds(t, user);
        if (subjectIds !== null && !subjectIds.includes(c.subjectId)) {
          throw new ForbiddenException('Teachers can add bank questions only for their own subjects');
        }
      }
    }
    return subject;
  }

  private assertQuestionShape(dto: QuestionInput, existing?: any) {
    const text = dto.text ?? existing?.text;
    const options = dto.options ?? existing?.options;
    const correctIndex = dto.correctIndex ?? existing?.correctIndex;
    if (!text || !Array.isArray(options) || !options.length || correctIndex === undefined) {
      throw new BadRequestException('text, options and correctIndex are required');
    }
    if (options.length < 2) throw new BadRequestException('A question needs at least 2 options');
    if (options.some((o: any) => typeof o !== 'string' || !o.trim())) {
      throw new BadRequestException('Options must not be empty');
    }
    if (correctIndex < 0 || correctIndex >= options.length) {
      throw new BadRequestException('correctIndex is out of range');
    }
    const marks = dto.marks ?? existing?.marks ?? 4;
    if (!(marks > 0) || marks > 1000) throw new BadRequestException('marks must be between 0 and 1000');
    const difficulty = dto.difficulty ?? existing?.difficulty ?? 'MEDIUM';
    if (!QUESTION_DIFFICULTIES.includes(difficulty)) {
      throw new BadRequestException(`difficulty must be one of ${QUESTION_DIFFICULTIES.join(', ')}`);
    }
    return { text, options, correctIndex, marks, difficulty };
  }

  async createQuestion(t: TenantContext, user: RequestUser, dto: QuestionInput) {
    const shape = this.assertQuestionShape(dto);
    await this.assertQuestionSubject(t, user, dto);
    const q = await this.prisma.question.create({
      data: {
        instituteId: t.instituteId, text: shape.text, options: shape.options as any,
        correctIndex: shape.correctIndex, marks: shape.marks, difficulty: shape.difficulty,
        subjectId: dto.subjectId || null, chapterId: dto.chapterId || null,
        explanation: dto.explanation, createdById: user.id,
      },
    });
    this.realtime.changed(t.instituteId, 'tests', 'created', q.id);
    return q;
  }

  private async ownBankQuestion(t: TenantContext, user: RequestUser, id: string) {
    const q = await this.prisma.question.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!q) throw new NotFoundException('Question not found');
    // Teachers manage only questions they created; Owner/Admin manage all.
    if (t.role === Role.TEACHER && q.createdById !== user.id) {
      throw new ForbiddenException('Teachers can edit or delete only bank questions they created');
    }
    return q;
  }

  async updateQuestion(t: TenantContext, user: RequestUser, id: string, dto: QuestionInput) {
    const existing = await this.ownBankQuestion(t, user, id);
    const shape = this.assertQuestionShape(dto, existing);
    if (dto.subjectId !== undefined || dto.chapterId !== undefined) {
      await this.assertQuestionSubject(t, user, {
        subjectId: dto.subjectId ?? existing.subjectId ?? undefined,
        chapterId: dto.chapterId ?? existing.chapterId ?? undefined,
      });
    }
    // Paper integrity: once any test using this question has attempts, the
    // question is frozen — editing it would rewrite submitted papers.
    const attempted = await this.prisma.testAttempt.count({
      where: { instituteId: t.instituteId, test: { questions: { some: { questionId: id } } } },
    });
    if (attempted > 0) {
      throw new ConflictException(
        'This question is used in a test that already has attempts; it can no longer be edited. Create a new question instead.',
      );
    }
    const q = await this.prisma.question.update({
      where: { id },
      data: {
        text: shape.text, options: shape.options as any, correctIndex: shape.correctIndex,
        marks: shape.marks, difficulty: shape.difficulty,
        ...(dto.subjectId !== undefined ? { subjectId: dto.subjectId || null } : {}),
        ...(dto.chapterId !== undefined ? { chapterId: dto.chapterId || null } : {}),
        ...(dto.explanation !== undefined ? { explanation: dto.explanation } : {}),
      },
    });
    this.realtime.changed(t.instituteId, 'tests', 'updated', id);
    await this.audit.log(t.instituteId, user.id, 'UPDATE', 'question', id, { difficulty: q.difficulty, marks: q.marks });
    return q;
  }

  async deleteQuestion(t: TenantContext, user: RequestUser, id: string) {
    await this.ownBankQuestion(t, user, id);
    const used = await this.prisma.testQuestion.count({ where: { questionId: id, instituteId: t.instituteId } });
    if (used > 0) {
      throw new ConflictException(
        `This question is used in ${used} test(s). Remove it from those tests first, then delete it from the bank.`,
      );
    }
    await this.prisma.question.delete({ where: { id } });
    this.realtime.changed(t.instituteId, 'tests', 'deleted', id);
    await this.audit.log(t.instituteId, user.id, 'DELETE', 'question', id, {});
    return { message: 'Question deleted from bank' };
  }

  /** Detach one question from a test (before attempts exist). */
  async removeQuestionFromTest(t: TenantContext, user: RequestUser, testId: string, questionId: string) {
    const test = await this.ownTest(t, testId);
    await this.assertTeacherTest(t, user, test);
    const attemptCount = await this.prisma.testAttempt.count({ where: { testId, instituteId: t.instituteId } });
    if (attemptCount > 0) {
      throw new ConflictException('This test already has attempts; questions can no longer be changed.');
    }
    const res = await this.prisma.testQuestion.deleteMany({
      where: { testId, questionId, instituteId: t.instituteId },
    });
    if (res.count === 0) throw new NotFoundException('Question is not in this test');
    this.realtime.changed(t.instituteId, 'tests', 'updated', testId);
    return this.get(t, testId, true, user);
  }

  private async attachQuestions(t: TenantContext, user: RequestUser, testId: string, dto: AddQuestionsDto) {
    // Validate every referenced id belongs to this institute AND is visible
    // to this teacher (own subjects / own questions) BEFORE writing — a
    // teacher must not import another subject's bank questions.
    const referenced = [...new Set([...(dto.questionIds ?? []), ...(dto.questions ?? []).filter((q) => q.id).map((q) => q.id!)])];
    const marksById = new Map<string, number>();
    if (referenced.length) {
      const found = await this.prisma.question.findMany({
        where: { id: { in: referenced }, instituteId: t.instituteId, AND: [await this.bankScopeWhere(t, user)] },
        select: { id: true, marks: true },
      });
      if (found.length !== referenced.length) throw new NotFoundException('Question not found');
      for (const f of found) marksById.set(f.id, f.marks);
    }
    const ids: string[] = [...referenced];
    for (const q of dto.questions ?? []) {
      if (!q.id) {
        // Inline questions are saved to the bank (reusable next time) and
        // attached with their marks snapshotted.
        const created = await this.createQuestion(t, user, q);
        ids.push(created.id);
        marksById.set(created.id, created.marks);
      }
    }
    const current = await this.prisma.testQuestion.count({ where: { testId } });
    const uniqueIds = [...new Set(ids)];
    if (current + uniqueIds.length > 500) throw new BadRequestException('A test can have at most 500 questions');
    let order = current;
    for (const questionId of uniqueIds) {
      await this.prisma.testQuestion.upsert({
        where: { testId_questionId: { testId, questionId } },
        create: { instituteId: t.instituteId, testId, questionId, order: order++, marks: marksById.get(questionId) ?? null },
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
        negativeMarksPerQuestion: dto.negativeMarksPerQuestion ?? 0,
        status: (dto.status ?? 'DRAFT') as any,
        scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : undefined,
        endsAt: dto.endsAt ? new Date(dto.endsAt) : undefined,
        createdById: user.id,
      },
    });
    if (dto.questionIds?.length || dto.questions?.length) {
      await this.attachQuestions(t, user, test.id, dto);
    }
    if (test.status === 'PUBLISHED') await this.notifyBatch(t, test);
    this.realtime.changed(t.instituteId, 'tests', 'created', test.id);
    await this.audit.log(t.instituteId, user.id, 'CREATE', 'test', test.id, { title: test.title, status: test.status });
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
    // PR7 item 5: parents get the same test alert as students. Scheduled
    // tests say when the window opens/closes (Asia/Kolkata).
    const parentIds = (await Promise.all(studentIds.map((id) => this.notifications.parentsOf(t.instituteId, id)))).flat();
    const upcoming = test.scheduledAt && new Date(test.scheduledAt).getTime() > Date.now();
    const window = [
      test.scheduledAt ? `starts ${fmtIST(new Date(test.scheduledAt))}` : null,
      test.endsAt ? `ends ${fmtIST(new Date(test.endsAt))}` : null,
    ].filter(Boolean).join(', ');
    await this.notifications.notify(
      [...studentIds, ...parentIds], t.instituteId,
      upcoming ? 'New test scheduled' : 'New test published',
      window ? `${test.title} (${window})` : test.title,
      '/app/tests', 'TEST',
    );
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
    const totalMarks = test.questions.reduce(
      (sum, tq) => sum + (tq.marks ?? tq.question.marks ?? test.marksPerQuestion), 0,
    );
    // Answer-leak guard (chunk 3): non-staff never receive the paper from
    // the detail endpoint — not before the window opens, not after. The
    // paper is served only by start() inside the window, and answer review
    // only via result() once the test is effectively closed.
    const questions = staffView
      ? test.questions.map((tq) => ({
          ...tq.question, order: tq.order,
          marks: tq.marks ?? tq.question.marks ?? test.marksPerQuestion,
        }))
      : [];
    return {
      ...decorateTest(test), questions, totalMarks,
      questionCount: test.questions.length, attemptCount: test._count.attempts,
    };
  }

  async update(t: TenantContext, user: RequestUser, id: string, dto: TestDto) {
    const existing = await this.ownTest(t, id);
    await this.assertTeacherTest(t, user, existing);
    if (dto.batchId !== undefined) await this.assertTeacherBatch(t, user, dto.batchId);
    if (dto.title !== undefined && !dto.title) throw new BadRequestException('title must not be empty');
    this.assertTestParams(dto, existing);
    await this.assertOwnCourseBatch(t, dto);
    const attemptCount = await this.prisma.testAttempt.count({ where: { testId: id, instituteId: t.instituteId } });
    const { questionIds, questions, scheduledAt, endsAt, version, ...rest } = dto;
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
      // Extending the window after attempts exist is safe (more time);
      // shortening/clearing it could cut off students mid-attempt.
      if (endsAt !== undefined) {
        const next = endsAt ? new Date(endsAt).getTime() : null;
        const prev = existing.endsAt?.getTime() ?? null;
        if (next === null || (prev !== null && next < prev)) {
          throw new ConflictException('This test already has attempts; endsAt can only be extended.');
        }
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
        ...(scheduledAt !== undefined ? { scheduledAt: scheduledAt ? new Date(scheduledAt) : null } : {}),
        ...(endsAt !== undefined ? { endsAt: endsAt ? new Date(endsAt) : null } : {}),
        version: { increment: 1 },
      },
    });
    if (res.count === 0) throw new ConflictException('This test was changed by someone else. Reload and try again.');
    if (questionIds?.length || questions?.length) await this.attachQuestions(t, user, id, dto);
    const test = await this.ownTest(t, id);
    if (existing.status !== 'PUBLISHED' && test.status === 'PUBLISHED') await this.notifyBatch(t, test);
    this.realtime.changed(t.instituteId, 'tests', 'updated', id);
    await this.audit.log(t.instituteId, user.id, 'UPDATE', 'test', id, { title: test.title, status: test.status });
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
    await this.audit.log(t.instituteId, user.id, 'DELETE', 'test', id, { title: existing.title });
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
    // TEST-04 + chunk 3 window: no early start, no start after endsAt.
    const w = testWindow(test);
    if (w.windowState === 'UPCOMING') {
      throw new ForbiddenException(`This test starts at ${fmtIST(test.scheduledAt!)}`);
    }
    if (w.windowState === 'ENDED') {
      throw new ForbiddenException(`This test ended at ${fmtIST(test.endsAt!)}. The attempt window is closed.`);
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
    // Paper is served here, inside the window, without correct answers.
    const tqs = await this.prisma.testQuestion.findMany({
      where: { testId: id }, include: { question: true }, orderBy: { order: 'asc' },
    });
    // Timer deadline = earlier of (start + duration) and the window end.
    const durationDeadline = attempt.startedAt.getTime() + test.durationMinutes * 60_000;
    const deadlineAt = new Date(
      test.endsAt ? Math.min(durationDeadline, test.endsAt.getTime()) : durationDeadline,
    );
    return {
      attemptId: attempt.id, testId: id, title: test.title,
      durationMinutes: test.durationMinutes, startedAt: attempt.startedAt,
      scheduledAt: test.scheduledAt, endsAt: test.endsAt, deadlineAt,
      marksPerQuestion: test.marksPerQuestion, negativeMarksPerQuestion: test.negativeMarksPerQuestion,
      totalMarks: tqs.reduce((sum, tq) => sum + (tq.marks ?? tq.question.marks ?? test.marksPerQuestion), 0),
      questions: tqs.map((tq) => ({
        id: tq.question.id, text: tq.question.text, options: tq.question.options,
        order: tq.order, marks: tq.marks ?? tq.question.marks ?? test.marksPerQuestion,
      })),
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
    // Server-enforced deadline: duration from start, capped by the window
    // end; 5-minute grace either way for network/auto-submit lag. A submit
    // after that is rejected, not silently graded.
    const durationDeadline = attempt.startedAt.getTime() + (attempt.test.durationMinutes + 5) * 60_000;
    const windowDeadline = attempt.test.endsAt ? attempt.test.endsAt.getTime() + 5 * 60_000 : Infinity;
    if (Date.now() > Math.min(durationDeadline, windowDeadline)) {
      throw new BadRequestException('Test time is over. This attempt can no longer be submitted.');
    }
    const answerIds = dto.answers.map((a) => a.questionId);
    if (new Set(answerIds).size !== answerIds.length) {
      throw new BadRequestException('Duplicate answers for the same question');
    }
    const tqs = await this.prisma.testQuestion.findMany({
      where: { testId: attempt.testId }, include: { question: true }, orderBy: { order: 'asc' },
    });
    const questions = tqs.map((x) => ({ ...x.question, marks: x.marks ?? x.question.marks }));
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
    const rankFinal = testWindow(attempt.test).status === 'CLOSED';
    const parents = await this.notifications.parentsOf(t.instituteId, user.id);
    await this.notifications.notify(
      [user.id, ...parents], t.instituteId, 'Test result',
      `${attempt.test.title}: ${graded.score}/${graded.maxScore} (rank ${rank}${rankFinal ? '' : ', provisional'})`,
      '/app/tests', 'TEST',
    );
    this.realtime.changed(t.instituteId, 'tests', 'updated', attempt.testId);
    return {
      ...updated, rank, percentile, totalAttempts,
      rankFinal, rankProvisional: !rankFinal,
      earnedMarks: graded.earnedMarks, negativeDeducted: graded.negativeDeducted,
      negativeMarksPerQuestion: attempt.test.negativeMarksPerQuestion,
    };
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
    const eff = testWindow(attempt.test);
    const reviewAvailable = isStaff || eff.status === 'CLOSED';
    const tqs = await this.prisma.testQuestion.findMany({
      where: { testId: attempt.testId }, include: { question: true }, orderBy: { order: 'asc' },
    });
    const answerByQ = new Map(attempt.answers.map((a) => [a.questionId, a]));
    const review = tqs.map((tq) => ({
      questionId: tq.question.id, text: tq.question.text, options: tq.question.options,
      marks: tq.marks ?? tq.question.marks ?? attempt.test.marksPerQuestion,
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
    const rankFinal = eff.status === 'CLOSED';
    // Breakdown recomputed from the paper snapshots so bank edits after the
    // attempt cannot change the numbers. Offline attempts have no answers.
    const earnedMarks = attempt.isOffline ? null : tqs.reduce((sum, tq) => {
      const a = answerByQ.get(tq.question.id);
      return a?.isCorrect ? sum + (tq.marks ?? tq.question.marks ?? attempt.test.marksPerQuestion) : sum;
    }, 0);
    return {
      ...attempt, review, reviewAvailable, rank, percentile, totalAttempts,
      rankFinal, rankProvisional: !rankFinal,
      earnedMarks,
      negativeDeducted: attempt.isOffline ? null : attempt.wrongCount * attempt.test.negativeMarksPerQuestion,
      negativeMarksPerQuestion: attempt.test.negativeMarksPerQuestion,
      test: decorateTest(attempt.test),
    };
  }

  /**
   * Own/child results for a test (student + parent): score, breakdown and
   * rank for each visible student who has submitted. Parents see each
   * child's rank here; staff use results() for the full topper list.
   */
  async myResults(t: TenantContext, user: RequestUser, id: string) {
    const test = await this.ownTest(t, id);
    if (t.role === Role.RECEPTIONIST) throw new ForbiddenException('Receptionist cannot view test results');
    if (test.status === 'DRAFT' && ![Role.OWNER, Role.ADMIN, Role.TEACHER].includes(t.role)) {
      throw new NotFoundException('Test not found');
    }
    const visible = await visibleStudentIds(this.prisma, user, t);
    if (visible === null) throw new ForbiddenException('Use the staff results list');
    const [attempts, scoreRows] = await Promise.all([
      this.prisma.testAttempt.findMany({
        where: { testId: id, instituteId: t.instituteId, studentId: { in: visible }, submittedAt: { not: null } },
        include: { student: { select: { id: true, name: true } } },
      }),
      this.prisma.testAttempt.findMany({
        where: { testId: id, instituteId: t.instituteId, submittedAt: { not: null } },
        select: { score: true },
      }),
    ]);
    const scores = scoreRows.map((a) => a.score ?? 0);
    const rankFinal = testWindow(test).status === 'CLOSED';
    return {
      test: decorateTest(test),
      results: attempts.map((a) => ({
        attemptId: a.id, studentId: a.studentId, studentName: a.student.name,
        score: a.score, maxScore: a.maxScore, submittedAt: a.submittedAt, isOffline: a.isOffline,
        correctCount: a.correctCount, wrongCount: a.wrongCount, skippedCount: a.skippedCount,
        negativeDeducted: a.isOffline ? null : a.wrongCount * test.negativeMarksPerQuestion,
        negativeMarksPerQuestion: test.negativeMarksPerQuestion,
        ...rankAndPercentile(scores, a.score ?? 0),
        rankFinal, rankProvisional: !rankFinal,
      })),
    };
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
    const rankFinal = testWindow(test).status === 'CLOSED';
    return {
      test: decorateTest(test),
      rankFinal, rankProvisional: !rankFinal,
      // Topper list: score-desc with competition ranks (ties share a rank).
      results: attempts.map((a) => {
        const r = rankAndPercentile(scores, a.score ?? 0);
        return {
          ...a, studentName: a.student.name, ...r,
          rankFinal, rankProvisional: !rankFinal, isTopper: r.rank === 1,
          negativeDeducted: a.isOffline ? null : a.wrongCount * test.negativeMarksPerQuestion,
        };
      }),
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
    const tqs = await this.prisma.testQuestion.findMany({
      where: { testId: id }, include: { question: { select: { marks: true } } },
    });
    if (tqs.length === 0) {
      throw new BadRequestException('Add questions to the test first so max marks are known');
    }
    const maxScore = tqs.reduce((sum, tq) => sum + (tq.marks ?? tq.question.marks ?? test.marksPerQuestion), 0);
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
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.STUDENT, Role.PARENT) @Get('available') available(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string, @Query() q?: any) { return this.svc.available(t, u, l, o, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Get('questions')
  questions(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query() q?: any) { return this.svc.questions(t, u, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post('questions')
  createQuestion(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: QuestionInput) { return this.svc.createQuestion(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Patch('questions/:id')
  updateQuestion(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: QuestionInput) { return this.svc.updateQuestion(t, u, id, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Delete('questions/:id')
  deleteQuestion(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteQuestion(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.STUDENT, Role.PARENT) @Get() list(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string, @Query('status') s?: string, @Query() q?: any) { return this.svc.list(t, u, l, o, s, q ?? {}); }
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
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Delete(':id/questions/:questionId') removeQ(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Param('questionId') qid: string) { return this.svc.removeQuestionFromTest(t, u, id, qid); }
  @Roles(Role.STUDENT, Role.PARENT) @Get(':id/my-result') myResult(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.myResults(t, u, id); }
  @Roles(Role.STUDENT) @Post(':id/start') start(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.start(t, u, id); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Get(':id/results') results(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.results(t, u, id, l, o); }
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Post(':id/offline-marks') offline(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: OfflineMarksDto) { return this.svc.offlineMarks(t, u, id, d); }
}

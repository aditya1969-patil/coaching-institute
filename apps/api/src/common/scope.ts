import { ForbiddenException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { Role, FREE_PLAN_STUDENT_CAP } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { RequestUser, TenantContext } from './decorators';

export const STAFF = [Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.TEACHER];
export const ADMINS = [Role.OWNER, Role.ADMIN];

/** Student ids the caller may see: self for STUDENT, linked children for PARENT, null = unrestricted staff. */
export async function visibleStudentIds(
  prisma: PrismaService,
  user: RequestUser,
  tenant: TenantContext,
): Promise<string[] | null> {
  if (tenant.role === Role.STUDENT) return [user.id];
  if (tenant.role === Role.PARENT) {
    const links = await prisma.parentChild.findMany({
      // Only ACTIVE links grant access; PENDING links await parent consent (ENQ-06).
      where: { parentId: user.id, instituteId: tenant.instituteId, status: 'ACTIVE' },
    });
    return links.map((l) => l.childId);
  }
  if (tenant.role === Role.TEACHER) {
    // PR7 item 4: a teacher sees only students enrolled in their own
    // batches (batch teacher or timetable teacher), not the whole institute.
    const batchIds = await teacherBatchIds(prisma, tenant.instituteId, user.id);
    if (!batchIds.length) return [];
    const rows = await prisma.enrollment.findMany({
      where: { instituteId: tenant.instituteId, batchId: { in: batchIds } },
      select: { studentId: true },
    });
    return [...new Set(rows.map((r) => r.studentId))];
  }
  return null;
}

/**
 * Batches a teacher is assigned to: Batch.teacherId (the class teacher)
 * plus any batch where they take a timetable slot (subject teacher).
 */
export async function teacherBatchIds(prisma: PrismaService, instituteId: string, userId: string) {
  const [own, slots] = await Promise.all([
    prisma.batch.findMany({ where: { instituteId, teacherId: userId }, select: { id: true } }),
    prisma.timetableEntry.findMany({ where: { instituteId, teacherId: userId }, select: { batchId: true } }),
  ]);
  return [...new Set([...own.map((b) => b.id), ...slots.map((s) => s.batchId)])];
}

/**
 * Batch ids the caller is scoped to, or null for unrestricted staff
 * (Owner/Admin/Receptionist/Super Admin). Teacher = assigned batches;
 * Student/Parent = enrolled batches (self / ACTIVE-linked children).
 */
export async function scopedBatchIds(
  prisma: PrismaService,
  user: RequestUser,
  tenant: TenantContext,
): Promise<string[] | null> {
  if (tenant.role === Role.TEACHER) return teacherBatchIds(prisma, tenant.instituteId, user.id);
  if (tenant.role === Role.STUDENT || tenant.role === Role.PARENT) {
    const ids = (await visibleStudentIds(prisma, user, tenant)) ?? [];
    return enrolledBatchIds(prisma, tenant.instituteId, ids);
  }
  return null;
}

export async function assertStudentVisible(
  prisma: PrismaService,
  user: RequestUser,
  tenant: TenantContext,
  studentId: string,
) {
  const ids = await visibleStudentIds(prisma, user, tenant);
  if (ids !== null && !ids.includes(studentId)) throw new NotFoundException('Student not found');
}

export async function assertPlanCap(prisma: PrismaService, tenant: TenantContext) {
  if (tenant.plan !== 'FREE') return;
  const count = await prisma.membership.count({
    where: { instituteId: tenant.instituteId, role: 'STUDENT', status: 'ACTIVE' },
  });
  if (count >= FREE_PLAN_STUDENT_CAP) {
    throw new HttpException(
      `Free plan limit reached (${FREE_PLAN_STUDENT_CAP} students). Upgrade to Pro to add more students.`,
      HttpStatus.PAYMENT_REQUIRED,
    );
  }
}

export async function enrolledBatchIds(prisma: PrismaService, instituteId: string, studentIds: string[]) {
  const rows = await prisma.enrollment.findMany({
    where: { instituteId, studentId: { in: studentIds } },
    select: { batchId: true },
  });
  return [...new Set(rows.map((r) => r.batchId))];
}

export function forbidReceptionist(tenant: TenantContext) {
  if (tenant.role === Role.RECEPTIONIST) throw new ForbiddenException('Receptionist cannot perform this action');
}

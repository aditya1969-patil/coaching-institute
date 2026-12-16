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

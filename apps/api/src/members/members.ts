import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Injectable,
  NotFoundException, Param, Patch, Post, Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsEnum, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import * as bcrypt from 'bcryptjs';
import { MembershipStatus, Role } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { MailService } from '../core/mail.service';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService, NotificationsService } from '../core/notifications.service';
import { assertPlanCap } from '../common/scope';
import { ListQuery, pagedResult, parsePaging, parseSort, searchTerm } from '../common/list';
import { randomToken } from '../common/helpers';
import { IsPhone, NAME_REGEX, Trim, TrimCollapse } from '../common/validators';

export class InviteDto {
  @TrimCollapse() @IsString() @MinLength(2) @MaxLength(100) @Matches(NAME_REGEX, { message: 'name contains invalid characters' }) name!: string;
  @Trim() @IsEmail() @MaxLength(254) email!: string;
  @IsEnum(Role) role!: Role;
  @IsOptional() @Trim() @IsPhone() phone?: string;
}
export class UpdateMemberDto {
  @IsOptional() @IsEnum(Role) role?: Role;
  // Enum-validated: garbage status is a 400, not a DB 500 (RBAC-22).
  @IsOptional() @IsEnum(MembershipStatus) status?: MembershipStatus;
}

const STAFF_ROLES = ['OWNER', 'ADMIN', 'RECEPTIONIST', 'TEACHER'];

/**
 * PII minimization (RBAC-12): OWNER/ADMIN see contact details; a TEACHER sees
 * email/phone only for staff members and themselves — not for every student
 * and parent in the institute.
 */
const memberView = (m: any, viewerRole?: Role, viewerId?: string) => {
  const canSeePii =
    viewerRole === Role.OWNER ||
    viewerRole === Role.ADMIN ||
    viewerRole === Role.SUPER_ADMIN ||
    m.userId === viewerId ||
    STAFF_ROLES.includes(m.role);
  const email = canSeePii ? m.user.email : null;
  const phone = canSeePii ? m.user.phone : null;
  return {
    id: m.id, userId: m.userId, instituteId: m.instituteId, role: m.role, status: m.status,
    createdAt: m.createdAt,
    user: { id: m.user.id, name: m.user.name, email, phone, avatarUrl: m.user.avatarUrl },
    name: m.user.name, email, phone,
  };
};

@Injectable()
export class MembersService {
  constructor(
    private prisma: PrismaService,
    private mail: MailService,
    private realtime: RealtimeService,
    private audit: AuditService,
    private notifications: NotificationsService,
  ) {}

  async list(tenant: TenantContext, viewer: RequestUser, role?: string, q: ListQuery & { status?: string } = {}) {
    if (role !== undefined && !(Object.values(Role) as string[]).includes(role)) {
      throw new BadRequestException('Invalid role filter');
    }
    if (q.status !== undefined && !Object.values(MembershipStatus).includes(q.status as MembershipStatus)) {
      throw new BadRequestException('Invalid status filter');
    }
    const paging = parsePaging(q, 500, 500);
    const term = searchTerm(q.search);
    const where: any = {
      instituteId: tenant.instituteId,
      ...(role ? { role: role as any } : {}),
      ...(q.status ? { status: q.status as any } : {}),
      ...(term
        ? { user: { OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }, { phone: { contains: term } }] } }
        : {}),
    };
    const orderBy = parseSort(q.sort, {
      name: (dir) => ({ user: { name: dir } }),
      createdAt: (dir) => ({ createdAt: dir }),
      role: (dir) => ({ role: dir }),
    }, { createdAt: 'asc' });
    const [rows, total] = await Promise.all([
      this.prisma.membership.findMany({
        where,
        // Only displayed fields — include:{user:true} loaded passwordHash.
        include: { user: { select: { id: true, name: true, email: true, phone: true, avatarUrl: true } } },
        orderBy, take: paging.take, skip: paging.skip,
      }),
      paging.paged ? this.prisma.membership.count({ where }) : Promise.resolve(0),
    ]);
    return pagedResult(rows.map((m) => memberView(m, tenant.role, viewer.id)), total, paging);
  }

  async invite(tenant: TenantContext, actor: RequestUser, dto: InviteDto) {
    if (dto.role === Role.SUPER_ADMIN) throw new BadRequestException('Invalid role');
    // Only an OWNER (or platform Super Admin) may create OWNER/ADMIN
    // memberships. Otherwise an Admin could mint peer admins and Owner/Admin
    // would be functionally identical.
    if (
      (dto.role === Role.OWNER || dto.role === Role.ADMIN) &&
      tenant.role !== Role.OWNER &&
      !actor.isSuperAdmin
    ) {
      throw new ForbiddenException('Only an owner can invite an owner or admin');
    }
    if (dto.role === Role.STUDENT) await assertPlanCap(this.prisma, tenant);
    const email = dto.email.toLowerCase().trim();
    let user = await this.prisma.user.findUnique({ where: { email } });
    let tempPassword: string | undefined;
    if (!user) {
      tempPassword = `Temp@${randomToken().slice(0, 12)}`;
      user = await this.prisma.user.create({
        data: {
          name: dto.name.trim(), email, phone: dto.phone,
          passwordHash: await bcrypt.hash(tempPassword, 10), emailVerified: true,
          // ENQ-11: temp password must be changed at first login.
          mustChangePassword: true,
        },
      });
    }
    const existing = await this.prisma.membership.findUnique({
      where: { userId_instituteId: { userId: user.id, instituteId: tenant.instituteId } },
    });
    if (existing?.status === 'ACTIVE') throw new BadRequestException('This person is already a member');
    // Reactivating an INACTIVE membership must not let an ADMIN quietly
    // demote/replace an OWNER or peer ADMIN (RBAC-20 bypass via invite).
    if (
      (existing?.role === 'OWNER' || existing?.role === 'ADMIN') &&
      tenant.role !== Role.OWNER &&
      !actor.isSuperAdmin
    ) {
      throw new ForbiddenException('Only an owner can manage owner or admin memberships');
    }
    const membership = existing
      ? await this.prisma.membership.update({
          where: { id: existing.id }, data: { role: dto.role as any, status: 'ACTIVE' }, include: { user: true },
        })
      : await this.prisma.membership.create({
          data: { userId: user.id, instituteId: tenant.instituteId, role: dto.role as any }, include: { user: true },
        });
    const inst = await this.prisma.institute.findUnique({ where: { id: tenant.instituteId } });
    await this.mail.sendGeneric(
      email,
      `You were added to ${inst?.name ?? 'an institute'}`,
      tempPassword
        ? `Role: ${dto.role}. Login email: ${email}. Temporary password: ${tempPassword}. You will be asked to change it at first login.`
        : `Role: ${dto.role}. Log in with your existing account.`,
      `${process.env.CLIENT_URL || 'http://localhost:3000'}/login`,
    );
    await this.notifications.notify([user.id], tenant.instituteId, 'Welcome', `You joined ${inst?.name} as ${dto.role}`, '/app/dashboard', 'MEMBER');
    this.realtime.changed(tenant.instituteId, 'members', 'created', membership.id);
    await this.realtime.syncUserRooms(user.id).catch(() => undefined);
    await this.audit.log(tenant.instituteId, actor.id, 'INVITE', 'member', membership.id, { role: dto.role, email, name: user.name });
    return memberView(membership, tenant.role, actor.id);
  }

  private async getOwn(tenant: TenantContext, id: string) {
    const m = await this.prisma.membership.findFirst({
      where: { id, instituteId: tenant.instituteId }, include: { user: true },
    });
    if (!m) throw new NotFoundException('Member not found');
    return m;
  }

  async update(tenant: TenantContext, actor: RequestUser, id: string, dto: UpdateMemberDto) {
    const m = await this.getOwn(tenant, id);
    if (dto.role === Role.SUPER_ADMIN) throw new BadRequestException('Invalid role');
    const isOwnerActor = tenant.role === Role.OWNER || actor.isSuperAdmin;
    // RBAC-19/20: only an OWNER may promote anyone to OWNER/ADMIN, and only
    // an OWNER may demote/deactivate/modify an OWNER or ADMIN membership.
    // (Admins still manage Receptionist/Teacher/Student/Parent members.)
    if (
      (dto.role === Role.OWNER || dto.role === Role.ADMIN) &&
      m.role !== dto.role &&
      !isOwnerActor
    ) {
      throw new ForbiddenException('Only an owner can promote a member to owner or admin');
    }
    if ((m.role === 'OWNER' || m.role === 'ADMIN') && !isOwnerActor) {
      throw new ForbiddenException('Only an owner can manage owner or admin memberships');
    }
    // Nobody changes their own role (self-promotion / self-demotion lockout).
    if (m.userId === actor.id && dto.role && dto.role !== (m.role as Role)) {
      throw new ForbiddenException('You cannot change your own role');
    }
    if (m.userId === actor.id && dto.status === MembershipStatus.INACTIVE) {
      throw new ForbiddenException('You cannot deactivate yourself');
    }
    const demotingOwner = m.role === 'OWNER' && ((dto.role && dto.role !== Role.OWNER) || dto.status === MembershipStatus.INACTIVE);
    if (demotingOwner) {
      const owners = await this.prisma.membership.count({
        where: { instituteId: tenant.instituteId, role: 'OWNER', status: 'ACTIVE' },
      });
      if (owners <= 1) throw new ForbiddenException('Cannot demote or deactivate the last owner');
    }
    const updated = await this.prisma.membership.update({
      where: { id },
      data: { ...(dto.role ? { role: dto.role as any } : {}), ...(dto.status ? { status: dto.status as any } : {}) },
      include: { user: true },
    });
    this.realtime.changed(tenant.instituteId, 'members', 'updated', id);
    // RT-06: deactivation/role change takes effect on live sockets now.
    if (dto.status === MembershipStatus.INACTIVE) {
      await this.realtime.evictFromInstitute(m.userId, tenant.instituteId).catch(() => undefined);
    } else {
      await this.realtime.syncUserRooms(m.userId).catch(() => undefined);
    }
    await this.audit.log(tenant.instituteId, actor.id, 'UPDATE', 'member', id, { name: m.user.name, before: { role: m.role, status: m.status }, after: { role: updated.role, status: updated.status } });
    return memberView(updated, tenant.role, actor.id);
  }

  async remove(tenant: TenantContext, actor: RequestUser, id: string) {
    // Soft deactivate; receptionist blocked by @Roles on the route.
    const m = await this.getOwn(tenant, id);
    if (m.userId === actor.id) throw new ForbiddenException('You cannot deactivate yourself');
    return this.update(tenant, actor, id, { status: MembershipStatus.INACTIVE });
  }
}

@ApiTags('members')
@ApiBearerAuth()
@Controller('members')
export class MembersController {
  constructor(private svc: MembersService) {}
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER) @Get() list(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('role') role?: string, @Query() q?: any) { return this.svc.list(t, u, role, q ?? {}); }
  @Roles(Role.OWNER, Role.ADMIN) @Post('invite')
  invite(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() dto: InviteDto) { return this.svc.invite(t, u, dto); }
  @Roles(Role.OWNER, Role.ADMIN) @Patch(':id')
  update(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() dto: UpdateMemberDto) { return this.svc.update(t, u, id, dto); }
  @Roles(Role.OWNER, Role.ADMIN) @Delete(':id')
  remove(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.remove(t, u, id); }
}

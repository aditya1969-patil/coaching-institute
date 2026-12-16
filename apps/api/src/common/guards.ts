import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { Role } from '@coaching/shared';
import { IS_PUBLIC, NO_TENANT, ROLES_KEY } from './decorators';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private reflector: Reflector) {
    super();
  }
  canActivate(ctx: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;
    return super.canActivate(ctx);
  }
  handleRequest<T>(err: any, user: T): T {
    if (err || !user) throw new UnauthorizedException('Invalid or expired token');
    return user;
  }
}

/**
 * Temp-password enforcement (ENQ-11): a user flagged mustChangePassword can
 * only reach change-password / me / logout until they set a real password.
 * Runs after JwtAuthGuard (req.user is populated from the DB there).
 */
const PASSWORD_CHANGE_ALLOWED = [
  /\/auth\/change-password$/,
  /\/auth\/me$/,
  /\/auth\/logout$/,
  /\/auth\/refresh$/,
  // A new parent must be able to see/decide their consent link on first
  // login (ENQ-06); child data itself stays gated until the password change.
  /\/parent-links\/mine$/,
  /\/parent-links\/[^/]+\/(accept|decline)$/,
];
@Injectable()
export class MustChangePasswordGuard implements CanActivate {
  constructor(private reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    if (isPublic) return true;
    const req = ctx.switchToHttp().getRequest();
    if (!req.user?.mustChangePassword) return true;
    const path = String(req.path ?? req.url ?? '').split('?')[0];
    if (PASSWORD_CHANGE_ALLOWED.some((re) => re.test(path))) return true;
    throw new HttpException(
      {
        statusCode: HttpStatus.FORBIDDEN,
        message: 'You must change your temporary password before continuing',
        error: 'Forbidden',
        code: 'PASSWORD_CHANGE_REQUIRED',
      },
      HttpStatus.FORBIDDEN,
    );
  }
}

@Injectable()
export class TenantGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private prisma: PrismaService,
  ) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const skip =
      this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]) ||
      this.reflector.getAllAndOverride<boolean>(NO_TENANT, [ctx.getHandler(), ctx.getClass()]);
    if (skip) return true;
    const req = ctx.switchToHttp().getRequest();
    const instituteId = req.headers['x-institute-id'] as string | undefined;
    if (!instituteId) throw new ForbiddenException('X-Institute-Id header is required');
    const institute = await this.prisma.institute.findUnique({ where: { id: instituteId } });
    if (!institute) throw new NotFoundException('Institute not found');
    // Lazy downgrade on plan expiry.
    let plan: string = institute.plan;
    if (plan === 'PRO' && institute.planExpiresAt && institute.planExpiresAt < new Date()) {
      await this.prisma.institute.update({ where: { id: instituteId }, data: { plan: 'FREE' } });
      plan = 'FREE';
    }
    if (institute.status === 'SUSPENDED' && !req.user?.isSuperAdmin) {
      throw new ForbiddenException('Institute is suspended');
    }
    if (req.user?.isSuperAdmin) {
      req.tenant = { instituteId, role: Role.SUPER_ADMIN, membershipId: null, plan };
      return true;
    }
    const membership = await this.prisma.membership.findUnique({
      where: { userId_instituteId: { userId: req.user.id, instituteId } },
    });
    // Cross-tenant / non-member: 404, no data leak.
    if (!membership || membership.status !== 'ACTIVE') throw new NotFoundException('Institute not found');
    req.tenant = { instituteId, role: membership.role as Role, membershipId: membership.id, plan };
    return true;
  }
}

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}
  canActivate(ctx: ExecutionContext): boolean {
    const roles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (!roles || roles.length === 0) return true;
    const req = ctx.switchToHttp().getRequest();
    if (req.user?.isSuperAdmin) return true;
    const role: Role | undefined = req.tenant?.role;
    if (!role || !roles.includes(role)) throw new ForbiddenException('You do not have permission for this action');
    return true;
  }
}

@Injectable()
export class SuperAdminGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    if (!req.user?.isSuperAdmin) throw new ForbiddenException('Super admin only');
    return true;
  }
}

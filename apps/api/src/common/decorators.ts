import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Role } from '@coaching/shared';

export const IS_PUBLIC = 'isPublic';
export const NO_TENANT = 'noTenant';
export const ROLES_KEY = 'roles';
export const Public = () => SetMetadata(IS_PUBLIC, true);
export const NoTenant = () => SetMetadata(NO_TENANT, true);
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

export interface RequestUser {
  id: string;
  email: string;
  name: string;
  isSuperAdmin: boolean;
  mustChangePassword?: boolean;
}
export interface TenantContext {
  instituteId: string;
  role: Role;
  membershipId: string | null;
  plan: string;
}

export const CurrentUser = createParamDecorator((_d: unknown, ctx: ExecutionContext): RequestUser => {
  return ctx.switchToHttp().getRequest().user;
});
export const Tenant = createParamDecorator((_d: unknown, ctx: ExecutionContext): TenantContext => {
  return ctx.switchToHttp().getRequest().tenant;
});
export const InstituteId = createParamDecorator((_d: unknown, ctx: ExecutionContext): string => {
  return ctx.switchToHttp().getRequest().tenant?.instituteId;
});

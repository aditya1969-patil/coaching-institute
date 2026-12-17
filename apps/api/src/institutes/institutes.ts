import {
  Body, Controller, Get, HttpException, HttpStatus, Injectable, NotFoundException, Param, Patch, Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, NoTenant, Public, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { slugify } from '../common/helpers';
import { NotificationsService } from '../core/notifications.service';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService } from '../core/notifications.service';
import { IsHttpUrl, IsPhone, NAME_REGEX, Trim, TrimCollapse } from '../common/validators';

export class CreateInstituteDto {
  @TrimCollapse() @IsString() @MinLength(2) @MaxLength(120) @Matches(NAME_REGEX, { message: 'name contains invalid characters' }) name!: string;
  @IsOptional() @Trim() @IsString() @MaxLength(80) @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { message: 'slug must be lowercase letters, numbers and hyphens' }) slug?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(80) city?: string;
  @IsOptional() @Trim() @IsPhone() phone?: string;
  @IsOptional() @Trim() @IsEmail() @MaxLength(254) email?: string;
}
export class UpdateInstituteDto {
  @IsOptional() @TrimCollapse() @IsString() @MinLength(2) @MaxLength(120) @Matches(NAME_REGEX, { message: 'name contains invalid characters' }) name?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(80) city?: string;
  @IsOptional() @Trim() @IsPhone() phone?: string;
  @IsOptional() @Trim() @IsEmail() @MaxLength(254) email?: string;
  @IsOptional() @Trim() @IsHttpUrl() @MaxLength(2048) logoUrl?: string;
  @IsOptional() @Trim() @Matches(/^#[0-9a-fA-F]{6}$/, { message: 'primaryColor must be a hex color like #4338ca' }) primaryColor?: string;
  @IsOptional() @Trim() @Matches(/^#[0-9a-fA-F]{6}$/, { message: 'secondaryColor must be a hex color like #d4a017' }) secondaryColor?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(160) tagline?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(300) address?: string;
  @IsOptional() @IsBoolean() homeworkRemindersEnabled?: boolean;
}
export class PublicEnquiryDto {
  @TrimCollapse() @IsString() @MinLength(2) @MaxLength(100) @Matches(NAME_REGEX, { message: 'name contains invalid characters' }) name!: string;
  @Trim() @IsPhone() phone!: string;
  @IsOptional() @Trim() @IsEmail() @MaxLength(254) email?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(100) courseId?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(2000) message?: string;
}

@Injectable()
export class InstitutesService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private realtime: RealtimeService,
    private audit: AuditService,
  ) {}

  async create(user: RequestUser, dto: CreateInstituteDto) {
    const base = slugify(dto.slug ?? dto.name);
    // DATA-05: slug allocation is retried on the unique constraint instead of
    // 500ing when parallel creates race for the same slug. PLAN-07: the
    // one-FREE-institute-per-owner check runs inside the transaction under a
    // per-owner advisory lock, so parallel creates cannot both slip through.
    // (Residual risk: one person with several email accounts can still own
    // one free institute per account — fully closing that needs phone/KYC
    // verification, a product policy decision.)
    let lastError: unknown;
    for (let attempt = 0; attempt < 12; attempt++) {
      const slug = attempt === 0 ? base : `${base}-${attempt + 1}`;
      try {
        const institute = await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`institute-create:${user.id}`}))`;
          const freeOwned = await tx.institute.count({ where: { ownerId: user.id, plan: 'FREE' } });
          if (freeOwned >= 1 && !user.isSuperAdmin) {
            throw new HttpException(
              'You already own a free institute. Upgrade it to Pro before creating another institute.',
              HttpStatus.PAYMENT_REQUIRED,
            );
          }
          const inst = await tx.institute.create({
            data: {
              name: dto.name.trim(),
              slug,
              city: dto.city,
              phone: dto.phone,
              email: dto.email,
              ownerId: user.id,
            },
          });
          await tx.membership.create({ data: { userId: user.id, instituteId: inst.id, role: 'OWNER' } });
          return inst;
        });
        await this.audit.log(institute.id, user.id, 'CREATE', 'institute', institute.id, { name: institute.name });
        return institute;
      } catch (e: any) {
        if (e instanceof HttpException) throw e;
        if (e?.code === 'P2002') {
          lastError = e;
          continue; // slug taken in a race — try the next suffix
        }
        throw e;
      }
    }
    throw lastError ?? new HttpException('Could not create institute, please retry', HttpStatus.CONFLICT);
  }

  async mine(user: RequestUser) {
    const rows = await this.prisma.membership.findMany({
      where: { userId: user.id, status: 'ACTIVE' },
      include: { institute: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((m) => ({ ...m.institute, role: m.role, membershipId: m.id }));
  }

  async current(tenant: TenantContext) {
    const inst = await this.prisma.institute.findUnique({ where: { id: tenant.instituteId } });
    if (!inst) throw new NotFoundException('Institute not found');
    const [students, teachers, batches, courses] = await Promise.all([
      this.prisma.membership.count({ where: { instituteId: inst.id, role: 'STUDENT', status: 'ACTIVE' } }),
      this.prisma.membership.count({ where: { instituteId: inst.id, role: 'TEACHER', status: 'ACTIVE' } }),
      this.prisma.batch.count({ where: { instituteId: inst.id, isActive: true } }),
      this.prisma.course.count({ where: { instituteId: inst.id, isActive: true } }),
    ]);
    return { ...inst, role: tenant.role, stats: { students, teachers, batches, courses } };
  }

  async update(tenant: TenantContext, user: RequestUser, dto: UpdateInstituteDto) {
    const inst = await this.prisma.institute.update({ where: { id: tenant.instituteId }, data: dto });
    this.realtime.changed(tenant.instituteId, 'institute', 'updated', inst.id);
    await this.audit.log(tenant.instituteId, user.id, 'UPDATE', 'institute', inst.id, { name: inst.name, changedFields: Object.keys(dto) });
    return inst;
  }

  async publicPage(slug: string) {
    const institute = await this.prisma.institute.findUnique({ where: { slug } });
    if (!institute || institute.status !== 'ACTIVE') throw new NotFoundException('Institute not found');
    const courses = await this.prisma.course.findMany({
      where: { instituteId: institute.id, isActive: true },
      include: { subjects: true, batches: { where: { isActive: true } } },
    });
    // Public payload: only what the public page renders (no plan/billing,
    // owner or internal status fields).
    const pub = {
      id: institute.id, name: institute.name, slug: institute.slug,
      city: institute.city, phone: institute.phone, email: institute.email,
      logoUrl: institute.logoUrl, primaryColor: institute.primaryColor,
      secondaryColor: institute.secondaryColor, tagline: institute.tagline,
      address: institute.address,
    };
    return { institute: pub, courses };
  }

  async publicEnquiry(slug: string, dto: PublicEnquiryDto) {
    const institute = await this.prisma.institute.findUnique({ where: { slug } });
    if (!institute || institute.status !== 'ACTIVE') throw new NotFoundException('Institute not found');
    if (dto.courseId) {
      const course = await this.prisma.course.findFirst({ where: { id: dto.courseId, instituteId: institute.id } });
      if (!course) throw new NotFoundException('Course not found');
    }
    const enquiry = await this.prisma.enquiry.create({
      data: { instituteId: institute.id, ...dto, source: 'PUBLIC_PAGE', status: 'NEW' },
    });
    await this.notifications.notifyRoles(
      institute.id, ['OWNER', 'ADMIN', 'RECEPTIONIST'],
      'New enquiry', `${dto.name} enquired via your public page`, '/app/enquiries', 'ENQUIRY',
    );
    this.realtime.changed(institute.id, 'enquiries', 'created', enquiry.id);
    return { message: 'Enquiry submitted. The institute will contact you soon.', id: enquiry.id };
  }

  async platformStats() {
    const [institutes, students, teachers] = await Promise.all([
      this.prisma.institute.count(),
      this.prisma.membership.count({ where: { role: 'STUDENT', status: 'ACTIVE' } }),
      this.prisma.membership.count({ where: { role: 'TEACHER', status: 'ACTIVE' } }),
    ]);
    return { institutes, students, teachers };
  }
}

@ApiTags('institutes')
@Controller()
export class InstitutesController {
  constructor(private svc: InstitutesService) {}
  @ApiBearerAuth() @NoTenant() @Post('institutes') create(@CurrentUser() u: RequestUser, @Body() dto: CreateInstituteDto) { return this.svc.create(u, dto); }
  @ApiBearerAuth() @NoTenant() @Get('institutes/mine') mine(@CurrentUser() u: RequestUser) { return this.svc.mine(u); }
  @ApiBearerAuth() @Get('institutes/current') current(@Tenant() t: TenantContext) { return this.svc.current(t); }
  @ApiBearerAuth() @Roles(Role.OWNER, Role.ADMIN) @Patch('institutes/current')
  update(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() dto: UpdateInstituteDto) { return this.svc.update(t, u, dto); }
  @Public() @Get('public/institutes/:slug') pub(@Param('slug') slug: string) { return this.svc.publicPage(slug); }
  // ENQ-02/RATE-04: strict per-IP throttle on the unauthenticated enquiry form.
  @Public() @Throttle({ default: { limit: 5, ttl: 60_000 } }) @Post('public/institutes/:slug/enquiries') pubEnquiry(@Param('slug') slug: string, @Body() dto: PublicEnquiryDto) { return this.svc.publicEnquiry(slug, dto); }
  @Public() @Get('public/platform/stats') stats() { return this.svc.platformStats(); }
}

import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Injectable,
  NotFoundException, Param, Patch, Post, Query, Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsEnum, IsInt, IsOptional,
  IsString, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';
import {
  computePayslip, instituteDayStart, instituteMonth, instituteMonthRange,
  Role, StaffAttendanceStatus,
} from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { STAFF } from '../common/scope';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService, NotificationsService } from '../core/notifications.service';
import { toSafeCsv } from '../operations/operations';

const Trim = () =>
  Transform(({ value }: any) => (typeof value === 'string' ? value.trim() : value));

// Same calendar-date rule as student attendance: a YYYY-MM-DD string is
// taken literally (no timezone shift); a timestamp is reduced to its
// institute calendar date.
const dayStart = (d: string | Date) => {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const [y, m, day] = d.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, day));
    return date.toISOString().slice(0, 10) === d ? date : new Date(NaN);
  }
  return instituteDayStart(new Date(d));
};
const BACKDATE_LIMIT_DAYS = 30;

export class StaffAttendanceRecordInput {
  @Trim() @IsString() @MaxLength(64) userId!: string;
  @IsEnum(StaffAttendanceStatus) status!: StaffAttendanceStatus;
  @IsOptional() @Trim() @IsString() @MaxLength(300) note?: string;
}
export class MarkStaffAttendanceDto {
  @IsDateString() date!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000)
  @ValidateNested({ each: true }) @Type(() => StaffAttendanceRecordInput)
  records!: StaffAttendanceRecordInput[];
}
export class SalaryStructureDto {
  @IsInt() @Min(0) @Max(10_000_000) baseSalary!: number;
  @IsOptional() @IsInt() @Min(0) @Max(10_000_000) allowances?: number;
  @IsOptional() @IsInt() @Min(0) @Max(10_000_000) deductions?: number;
  @IsOptional() @Trim() @IsString() @MaxLength(300) note?: string;
}
export class PayrollPolicyDto {
  @IsInt() @Min(0) @Max(31) paidLeaveDays!: number;
  @IsInt() @Min(1) @Max(31) workingDays!: number;
}
export class GeneratePayslipsDto {
  @IsString() @MaxLength(7) month!: string; // YYYY-MM
  @IsOptional() @Trim() @IsString() @MaxLength(64) userId?: string;
}
export class MarkPayslipPaidDto {
  @IsOptional() @Trim() @IsString() @MaxLength(32) method?: string;
  @IsOptional() @IsDateString() paidAt?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(300) note?: string;
}

type StaffMemberRow = { userId: string; role: string; user: { id: string; name: string; email: string; phone: string | null } };

@Injectable()
export class StaffService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private audit: AuditService,
    private notifications: NotificationsService,
  ) {}

  /** Active staff memberships (OWNER/ADMIN/RECEPTIONIST/TEACHER). */
  private async staffMembers(t: TenantContext): Promise<StaffMemberRow[]> {
    return this.prisma.membership.findMany({
      where: { instituteId: t.instituteId, status: 'ACTIVE', role: { in: STAFF as any } },
      include: { user: { select: { id: true, name: true, email: true, phone: true } } },
      orderBy: [{ role: 'asc' }, { user: { name: 'asc' } }],
    }) as any;
  }

  /**
   * PR1 spirit applied to payroll: only an Owner (or platform Super Admin)
   * may touch an OWNER's attendance/salary/payslip, and an Admin may not
   * touch another ADMIN's. An Admin manages Receptionist/Teacher staff and
   * themself (attendance only — never their own salary, an Owner sets it).
   */
  private assertTargetAllowed(t: TenantContext, actor: RequestUser, target: StaffMemberRow, kind: 'attendance' | 'salary' | 'payslip') {
    if (actor.isSuperAdmin || t.role === Role.OWNER) return;
    if (t.role === Role.ADMIN) {
      if (target.role === 'OWNER') {
        throw new ForbiddenException('Only an owner can manage owner records');
      }
      if (target.role === 'ADMIN' && target.userId !== actor.id) {
        throw new ForbiddenException('Only an owner can manage admin records');
      }
      if (kind === 'salary' && target.userId === actor.id) {
        throw new ForbiddenException('Only an owner can set your salary');
      }
      return;
    }
    throw new ForbiddenException('You cannot manage staff records');
  }

  private async getStaffTarget(t: TenantContext, userId: string): Promise<StaffMemberRow> {
    const m = await this.prisma.membership.findFirst({
      where: { instituteId: t.instituteId, userId, status: 'ACTIVE', role: { in: STAFF as any } },
      include: { user: { select: { id: true, name: true, email: true, phone: true } } },
    });
    if (!m) throw new NotFoundException('Staff member not found');
    return m as any;
  }

  /** Staff rows the caller may read: Owner all; Admin all except OWNER salary; others self only. */
  private visibleStaff(t: TenantContext, actor: RequestUser, all: StaffMemberRow[], forSalary: boolean) {
    if (actor.isSuperAdmin || t.role === Role.OWNER) return all;
    if (t.role === Role.ADMIN) {
      return forSalary ? all.filter((m) => m.role !== 'OWNER') : all;
    }
    return all.filter((m) => m.userId === actor.id);
  }

  private async assertNotInstituteHoliday(t: TenantContext, date: Date) {
    const holiday = await this.prisma.attendanceHoliday.findFirst({
      where: { instituteId: t.instituteId, date, batchId: null },
    });
    if (holiday) {
      throw new BadRequestException(
        `This date is an institute holiday${holiday.reason ? ` (${holiday.reason})` : ''} — no staff attendance is expected. Remove the holiday first if the institute was open.`,
      );
    }
  }

  private validateMarkDate(dateStr: string): Date {
    const date = dayStart(dateStr);
    if (Number.isNaN(date.getTime())) throw new BadRequestException('Invalid date');
    const today = instituteDayStart();
    if (date.getTime() > today.getTime()) {
      throw new BadRequestException('Staff attendance cannot be marked for a future date');
    }
    if (date.getTime() < today.getTime() - BACKDATE_LIMIT_DAYS * 24 * 3600 * 1000) {
      throw new BadRequestException(`Staff attendance can only be marked for the last ${BACKDATE_LIMIT_DAYS} days`);
    }
    return date;
  }

  // ---------- Staff attendance ----------

  async markAttendance(t: TenantContext, actor: RequestUser, dto: MarkStaffAttendanceDto) {
    const date = this.validateMarkDate(dto.date);
    await this.assertNotInstituteHoliday(t, date);
    const ids = dto.records.map((r) => r.userId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Duplicate staff member in attendance records');
    const targets = new Map<string, StaffMemberRow>();
    for (const id of ids) targets.set(id, await this.getStaffTarget(t, id));
    for (const target of targets.values()) this.assertTargetAllowed(t, actor, target, 'attendance');
    await this.prisma.$transaction(
      dto.records.map((r) =>
        this.prisma.staffAttendance.upsert({
          where: { instituteId_userId_date: { instituteId: t.instituteId, userId: r.userId, date } },
          create: { instituteId: t.instituteId, userId: r.userId, date, status: r.status as any, note: r.note, markedById: actor.id },
          update: { status: r.status as any, note: r.note, markedById: actor.id },
        }),
      ),
    );
    this.realtime.changed(t.instituteId, 'staff-attendance', 'updated', date.toISOString().slice(0, 10));
    await this.audit.log(t.instituteId, actor.id, 'MARK', 'staff-attendance', date.toISOString().slice(0, 10), { count: dto.records.length });
    return this.dayAttendance(t, actor, dto.date);
  }

  /** Self check-in: today only, PRESENT, and only if not already marked. */
  async checkIn(t: TenantContext, actor: RequestUser) {
    if (!STAFF.includes(t.role)) throw new ForbiddenException('Only staff can check in');
    const target = await this.getStaffTarget(t, actor.id);
    const date = instituteDayStart();
    await this.assertNotInstituteHoliday(t, date);
    const existing = await this.prisma.staffAttendance.findUnique({
      where: { instituteId_userId_date: { instituteId: t.instituteId, userId: actor.id, date } },
    });
    if (existing) throw new BadRequestException(`Your attendance for today is already marked as ${existing.status}`);
    const row = await this.prisma.staffAttendance.create({
      data: { instituteId: t.instituteId, userId: actor.id, date, status: 'PRESENT', markedById: actor.id },
    });
    this.realtime.changed(t.instituteId, 'staff-attendance', 'updated', date.toISOString().slice(0, 10));
    await this.audit.log(t.instituteId, actor.id, 'CHECK_IN', 'staff-attendance', row.id, { name: target.user.name });
    return { ...row, user: target.user, role: target.role };
  }

  async dayAttendance(t: TenantContext, actor: RequestUser, dateStr: string) {
    const date = dayStart(dateStr);
    if (Number.isNaN(date.getTime())) throw new BadRequestException('Invalid date');
    const all = await this.staffMembers(t);
    const visible = this.visibleStaff(t, actor, all, false);
    const rows = await this.prisma.staffAttendance.findMany({
      where: { instituteId: t.instituteId, date, userId: { in: visible.map((m) => m.userId) } },
    });
    const byUser = new Map(rows.map((r: any) => [r.userId, r]));
    return visible.map((m) => ({ user: m.user, role: m.role, record: byUser.get(m.userId) ?? null }));
  }

  async deleteAttendance(t: TenantContext, actor: RequestUser, id: string) {
    const row = await this.prisma.staffAttendance.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!row) throw new NotFoundException('Attendance record not found');
    const target = await this.getStaffTarget(t, row.userId);
    this.assertTargetAllowed(t, actor, target, 'attendance');
    await this.prisma.staffAttendance.delete({ where: { id } });
    this.realtime.changed(t.instituteId, 'staff-attendance', 'updated', row.date.toISOString().slice(0, 10));
    await this.audit.log(t.instituteId, actor.id, 'DELETE', 'staff-attendance', id, { name: target.user.name, date: row.date.toISOString().slice(0, 10), status: row.status });
    return { deleted: true };
  }

  private monthCounts(rows: { status: string }[]) {
    let present = 0, half = 0, absent = 0, leave = 0;
    for (const r of rows) {
      if (r.status === 'PRESENT') present += 1;
      else if (r.status === 'HALF_DAY') half += 1;
      else if (r.status === 'ABSENT') absent += 1;
      else if (r.status === 'LEAVE') leave += 1;
    }
    const total = present + half + absent;
    const presentEq = present + half * 0.5;
    return {
      presentDays: present, halfDays: half, absentDays: absent, leaveDays: leave,
      percentage: total > 0 ? Math.round((presentEq / total) * 100) : null,
    };
  }

  async monthlySummary(t: TenantContext, actor: RequestUser, month: string) {
    let range: { start: Date; end: Date };
    try { range = instituteMonthRange(month); } catch { throw new BadRequestException('Invalid month (use YYYY-MM)'); }
    const all = await this.staffMembers(t);
    const visible = this.visibleStaff(t, actor, all, false);
    const [rows, holidays] = await Promise.all([
      this.prisma.staffAttendance.findMany({
        where: { instituteId: t.instituteId, date: { gte: range.start, lt: range.end }, userId: { in: visible.map((m) => m.userId) } },
        orderBy: { date: 'asc' },
      }),
      this.prisma.attendanceHoliday.findMany({
        where: { instituteId: t.instituteId, batchId: null, date: { gte: range.start, lt: range.end } },
        select: { date: true },
      }),
    ]);
    const byUser = new Map<string, any[]>();
    for (const r of rows as any[]) {
      const list = byUser.get(r.userId) ?? [];
      list.push(r);
      byUser.set(r.userId, list);
    }
    return {
      month,
      holidays: holidays.length,
      staff: visible.map((m) => ({ user: m.user, role: m.role, ...this.monthCounts(byUser.get(m.userId) ?? []) })),
    };
  }

  /** Own record: monthly summary + dated rows (every staff role). */
  async myAttendance(t: TenantContext, actor: RequestUser, month: string) {
    let range: { start: Date; end: Date };
    try { range = instituteMonthRange(month); } catch { throw new BadRequestException('Invalid month (use YYYY-MM)'); }
    const target = await this.getStaffTarget(t, actor.id);
    const rows = await this.prisma.staffAttendance.findMany({
      where: { instituteId: t.instituteId, userId: actor.id, date: { gte: range.start, lt: range.end } },
      orderBy: { date: 'asc' },
    });
    return { month, user: target.user, role: target.role, ...this.monthCounts(rows as any[]), records: rows };
  }

  async attendanceCsv(t: TenantContext, actor: RequestUser, month: string) {
    const s = await this.monthlySummary(t, actor, month);
    return toSafeCsv(s.staff.map((m: any) => ({
      name: m.user.name, email: m.user.email, role: m.role,
      present: m.presentDays, halfDay: m.halfDays, absent: m.absentDays, leave: m.leaveDays,
      percentage: m.percentage ?? '', holidaysInMonth: s.holidays,
    })), ['name', 'email', 'role', 'present', 'halfDay', 'absent', 'leave', 'percentage', 'holidaysInMonth']);
  }

  // ---------- Payroll policy & salary structures ----------

  async payrollPolicy(t: TenantContext) {
    const inst = await this.prisma.institute.findUnique({
      where: { id: t.instituteId },
      select: { payrollPaidLeaveDays: true, payrollWorkingDays: true },
    });
    if (!inst) throw new NotFoundException('Institute not found');
    return { paidLeaveDays: inst.payrollPaidLeaveDays, workingDays: inst.payrollWorkingDays };
  }

  async updatePayrollPolicy(t: TenantContext, actor: RequestUser, dto: PayrollPolicyDto) {
    const before = await this.payrollPolicy(t);
    const updated = await this.prisma.institute.update({
      where: { id: t.instituteId },
      data: { payrollPaidLeaveDays: dto.paidLeaveDays, payrollWorkingDays: dto.workingDays },
      select: { payrollPaidLeaveDays: true, payrollWorkingDays: true },
    });
    await this.audit.log(t.instituteId, actor.id, 'UPDATE', 'payrollPolicy', t.instituteId, {
      before, after: { paidLeaveDays: updated.payrollPaidLeaveDays, workingDays: updated.payrollWorkingDays },
    });
    return { paidLeaveDays: updated.payrollPaidLeaveDays, workingDays: updated.payrollWorkingDays };
  }

  async listStructures(t: TenantContext, actor: RequestUser) {
    const all = await this.staffMembers(t);
    const visible = this.visibleStaff(t, actor, all, true);
    const rows = await this.prisma.salaryStructure.findMany({
      where: { instituteId: t.instituteId, userId: { in: visible.map((m) => m.userId) } },
      include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: { user: { name: 'asc' } },
    });
    const byUser = new Map((rows as any[]).map((r) => [r.userId, r]));
    return visible.map((m) => ({ user: m.user, role: m.role, structure: byUser.get(m.userId) ?? null }));
  }

  async upsertStructure(t: TenantContext, actor: RequestUser, userId: string, dto: SalaryStructureDto) {
    const target = await this.getStaffTarget(t, userId);
    this.assertTargetAllowed(t, actor, target, 'salary');
    const row = await this.prisma.salaryStructure.upsert({
      where: { instituteId_userId: { instituteId: t.instituteId, userId } },
      create: {
        instituteId: t.instituteId, userId, baseSalary: dto.baseSalary,
        allowances: dto.allowances ?? 0, deductions: dto.deductions ?? 0,
        note: dto.note, createdById: actor.id, updatedById: actor.id,
      },
      update: {
        baseSalary: dto.baseSalary, allowances: dto.allowances ?? 0, deductions: dto.deductions ?? 0,
        note: dto.note, updatedById: actor.id,
      },
      include: { user: { select: { id: true, name: true, email: true } } },
    });
    await this.audit.log(t.instituteId, actor.id, 'UPDATE', 'salaryStructure', row.id, {
      name: target.user.name, baseSalary: dto.baseSalary, allowances: dto.allowances ?? 0, deductions: dto.deductions ?? 0,
    });
    return row;
  }

  // ---------- Payslips ----------

  private async generateFor(t: TenantContext, actor: RequestUser, month: string, userId: string) {
    const target = await this.getStaffTarget(t, userId);
    this.assertTargetAllowed(t, actor, target, 'payslip');
    const structure = await this.prisma.salaryStructure.findUnique({
      where: { instituteId_userId: { instituteId: t.instituteId, userId } },
    });
    if (!structure) throw new BadRequestException(`${target.user.name} has no salary structure yet — set one before generating a payslip`);
    const policy = await this.payrollPolicy(t);
    const range = instituteMonthRange(month);
    const rows = await this.prisma.staffAttendance.findMany({
      where: { instituteId: t.instituteId, userId, date: { gte: range.start, lt: range.end } },
    });
    const counts = this.monthCounts(rows as any[]);
    const calc = computePayslip(
      structure.baseSalary, structure.allowances, structure.deductions,
      policy.workingDays, policy.paidLeaveDays,
      { presentDays: counts.presentDays, halfDays: counts.halfDays, absentDays: counts.absentDays, leaveDays: counts.leaveDays },
    );
    const existing = await this.prisma.payslip.findUnique({
      where: { instituteId_userId_month: { instituteId: t.instituteId, userId, month } },
    });
    if (existing?.status === 'PAID') return { skipped: `${target.user.name}: already paid` };
    const data = {
      baseSalary: structure.baseSalary, allowances: structure.allowances, fixedDeductions: structure.deductions,
      workingDays: policy.workingDays, paidLeaveDays: policy.paidLeaveDays,
      presentDays: counts.presentDays, halfDays: counts.halfDays, absentDays: counts.absentDays, leaveDays: counts.leaveDays,
      unpaidDays: calc.unpaidDays, perDayRate: calc.perDayRate, attendanceDeduction: calc.attendanceDeduction,
      gross: calc.gross, netPay: calc.netPay, generatedById: actor.id,
    };
    const slip = existing
      ? await this.prisma.payslip.update({ where: { id: existing.id }, data })
      : await this.prisma.payslip.create({ data: { instituteId: t.instituteId, userId, month, ...data } });
    return { slip, target };
  }

  async generatePayslips(t: TenantContext, actor: RequestUser, dto: GeneratePayslipsDto) {
    let range: { start: Date; end: Date };
    try { range = instituteMonthRange(dto.month); } catch { throw new BadRequestException('Invalid month (use YYYY-MM)'); }
    void range;
    if (range.start.getTime() > instituteDayStart(new Date()).getTime()) {
      throw new BadRequestException('Cannot generate a payslip for a future month');
    }
    const all = await this.staffMembers(t);
    const targets = dto.userId
      ? [await this.getStaffTarget(t, dto.userId)]
      : all.filter((m) => !(t.role === Role.ADMIN && !actor.isSuperAdmin && m.role === 'OWNER'));
    const generated: any[] = [];
    const skipped: string[] = [];
    for (const target of targets) {
      try {
        const r: any = await this.generateFor(t, actor, dto.month, target.userId);
        if (r.skipped) skipped.push(r.skipped);
        else generated.push(r.slip);
      } catch (e: any) {
        skipped.push(`${target.user.name}: ${e?.message ?? 'failed'}`);
      }
    }
    if (generated.length) {
      await this.audit.log(t.instituteId, actor.id, 'GENERATE', 'payslip', dto.month, { month: dto.month, count: generated.length });
      this.realtime.changed(t.instituteId, 'payslip', 'updated', dto.month);
      const userIds = generated.map((g: any) => g.userId);
      await this.notifications.notify(userIds, t.instituteId, 'Payslip ready', `Your payslip for ${dto.month} is ready to view`, '/app/staff', 'PAYROLL');
    }
    return { generated, skipped };
  }

  async listPayslips(t: TenantContext, actor: RequestUser, month: string) {
    let range: { start: Date; end: Date };
    try { range = instituteMonthRange(month); } catch { throw new BadRequestException('Invalid month (use YYYY-MM)'); }
    void range;
    const all = await this.staffMembers(t);
    const visible = this.visibleStaff(t, actor, all, true);
    const rows = await this.prisma.payslip.findMany({
      where: { instituteId: t.instituteId, month, userId: { in: visible.map((m) => m.userId) } },
      include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: { user: { name: 'asc' } },
    });
    return rows;
  }

  async markPayslipPaid(t: TenantContext, actor: RequestUser, id: string, dto: MarkPayslipPaidDto) {
    const slip = await this.prisma.payslip.findFirst({
      where: { id, instituteId: t.instituteId },
      include: { user: { select: { id: true, name: true, email: true } } },
    });
    if (!slip) throw new NotFoundException('Payslip not found');
    if (slip.status === 'PAID') throw new BadRequestException('This payslip is already marked paid');
    const target = await this.getStaffTarget(t, slip.userId);
    this.assertTargetAllowed(t, actor, target, 'payslip');
    const paidAt = dto.paidAt ? new Date(dto.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime())) throw new BadRequestException('Invalid paid date');
    const updated = await this.prisma.payslip.update({
      where: { id },
      data: { status: 'PAID', paidAt, paidMethod: dto.method ?? 'CASH', paidNote: dto.note },
      include: { user: { select: { id: true, name: true, email: true } } },
    });
    await this.audit.log(t.instituteId, actor.id, 'PAY', 'payslip', id, {
      name: slip.user.name, month: slip.month, netPay: slip.netPay, method: dto.method ?? 'CASH',
    });
    await this.notifications.notify([slip.userId], t.instituteId, 'Salary paid', `Your salary for ${slip.month} (₹${slip.netPay}) has been marked paid`, '/app/staff', 'PAYROLL');
    this.realtime.changed(t.instituteId, 'payslip', 'updated', slip.month);
    return updated;
  }

  async payslipCsv(t: TenantContext, actor: RequestUser, month: string) {
    const rows = await this.listPayslips(t, actor, month);
    return toSafeCsv(rows.map((r: any) => ({
      name: r.user.name, email: r.user.email, month: r.month,
      baseSalary: r.baseSalary, allowances: r.allowances, fixedDeductions: r.fixedDeductions,
      present: r.presentDays, halfDay: r.halfDays, absent: r.absentDays, leave: r.leaveDays,
      unpaidDays: r.unpaidDays, perDayRate: r.perDayRate, attendanceDeduction: r.attendanceDeduction,
      gross: r.gross, netPay: r.netPay, status: r.status,
      paidAt: r.paidAt ? new Date(r.paidAt).toISOString().slice(0, 10) : '',
      paidMethod: r.paidMethod ?? '',
    })), ['name', 'email', 'month', 'baseSalary', 'allowances', 'fixedDeductions', 'present', 'halfDay', 'absent', 'leave', 'unpaidDays', 'perDayRate', 'attendanceDeduction', 'gross', 'netPay', 'status', 'paidAt', 'paidMethod']);
  }
}

@ApiTags('staff')
@ApiBearerAuth()
@Controller('staff')
export class StaffController {
  constructor(private svc: StaffService) {}

  // --- attendance ---
  @Roles(Role.OWNER, Role.ADMIN) @Post('attendance')
  mark(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: MarkStaffAttendanceDto) { return this.svc.markAttendance(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.TEACHER) @Post('attendance/check-in')
  checkIn(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser) { return this.svc.checkIn(t, u); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.TEACHER) @Get('attendance/my')
  myAttendance(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('month') month?: string) {
    return this.svc.myAttendance(t, u, month ?? instituteMonth());
  }
  @Roles(Role.OWNER, Role.ADMIN) @Get('attendance/export')
  async attendanceCsv(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('month') month: string, @Res() res: any) {
    const csv = await this.svc.attendanceCsv(t, u, month ?? instituteMonth());
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="staff-attendance-${month ?? instituteMonth()}.csv"`);
    res.send(csv);
  }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.TEACHER) @Get('attendance')
  day(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('date') date?: string) {
    return this.svc.dayAttendance(t, u, date ?? new Date().toISOString().slice(0, 10));
  }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.TEACHER) @Get('attendance/summary')
  summary(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('month') month?: string) {
    return this.svc.monthlySummary(t, u, month ?? instituteMonth());
  }
  @Roles(Role.OWNER, Role.ADMIN) @Delete('attendance/:id')
  delete(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.deleteAttendance(t, u, id); }

  // --- payroll policy & structures ---
  @Roles(Role.OWNER, Role.ADMIN) @Get('payroll/policy')
  policy(@Tenant() t: TenantContext) { return this.svc.payrollPolicy(t); }
  @Roles(Role.OWNER, Role.ADMIN) @Patch('payroll/policy')
  updatePolicy(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: PayrollPolicyDto) { return this.svc.updatePayrollPolicy(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN) @Get('payroll/structures')
  structures(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser) { return this.svc.listStructures(t, u); }
  @Roles(Role.OWNER, Role.ADMIN) @Patch('payroll/structures/:userId')
  upsertStructure(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('userId') userId: string, @Body() d: SalaryStructureDto) {
    return this.svc.upsertStructure(t, u, userId, d);
  }

  // --- payslips ---
  @Roles(Role.OWNER, Role.ADMIN) @Post('payroll/generate')
  generate(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: GeneratePayslipsDto) { return this.svc.generatePayslips(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN) @Get('payroll/export')
  async payslipCsv(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('month') month: string, @Res() res: any) {
    const csv = await this.svc.payslipCsv(t, u, month ?? instituteMonth());
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="payslips-${month ?? instituteMonth()}.csv"`);
    res.send(csv);
  }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST, Role.TEACHER) @Get('payroll/payslips')
  payslips(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Query('month') month?: string) {
    return this.svc.listPayslips(t, u, month ?? instituteMonth());
  }
  @Roles(Role.OWNER, Role.ADMIN) @Patch('payroll/payslips/:id/pay')
  pay(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: MarkPayslipPaidDto) {
    return this.svc.markPayslipPaid(t, u, id, d);
  }
}

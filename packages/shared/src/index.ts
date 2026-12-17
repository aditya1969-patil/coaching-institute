export enum Role {
  SUPER_ADMIN = 'SUPER_ADMIN',
  OWNER = 'OWNER',
  ADMIN = 'ADMIN',
  RECEPTIONIST = 'RECEPTIONIST',
  TEACHER = 'TEACHER',
  STUDENT = 'STUDENT',
  PARENT = 'PARENT',
}
export enum Plan {
  FREE = 'FREE',
  PRO = 'PRO',
}
export enum InstituteStatus {
  ACTIVE = 'ACTIVE',
  SUSPENDED = 'SUSPENDED',
}
export enum MembershipStatus {
  ACTIVE = 'ACTIVE',
  INACTIVE = 'INACTIVE',
}
export enum EnquiryStatus {
  NEW = 'NEW',
  CONTACTED = 'CONTACTED',
  VISIT_SCHEDULED = 'VISIT_SCHEDULED',
  CONVERTED = 'CONVERTED',
  LOST = 'LOST',
}
export enum InstallmentStatus {
  PENDING = 'PENDING',
  PARTIALLY_PAID = 'PARTIALLY_PAID',
  PAID = 'PAID',
  OVERDUE = 'OVERDUE',
  WAIVED = 'WAIVED',
}
export enum PaymentMethod {
  CASH = 'CASH',
  UPI = 'UPI',
  CARD = 'CARD',
  ONLINE = 'ONLINE',
}
export enum DiscountStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}
export enum AttendanceStatus {
  PRESENT = 'PRESENT',
  ABSENT = 'ABSENT',
  LATE = 'LATE',
  LEAVE = 'LEAVE',
}
export enum StaffAttendanceStatus {
  PRESENT = 'PRESENT',
  ABSENT = 'ABSENT',
  LEAVE = 'LEAVE',
  HALF_DAY = 'HALF_DAY',
}
export enum TestStatus {
  DRAFT = 'DRAFT',
  PUBLISHED = 'PUBLISHED',
  CLOSED = 'CLOSED',
}
export enum MaterialType {
  PDF = 'PDF',
  VIDEO = 'VIDEO',
  LINK = 'LINK',
  NOTE = 'NOTE',
}
export enum DoubtStatus {
  OPEN = 'OPEN',
  ANSWERED = 'ANSWERED',
  RESOLVED = 'RESOLVED',
}
export enum Audience {
  ALL = 'ALL',
  STUDENTS = 'STUDENTS',
  PARENTS = 'PARENTS',
  TEACHERS = 'TEACHERS',
  BATCH = 'BATCH',
}
export enum BatchMode {
  OFFLINE = 'OFFLINE',
  ONLINE = 'ONLINE',
  HYBRID = 'HYBRID',
}

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  avatarUrl?: string | null;
  isSuperAdmin: boolean;
  emailVerified: boolean;
}
export interface MembershipSummary {
  id: string;
  instituteId: string;
  role: Role;
  status: MembershipStatus;
  institute: {
    id: string;
    name: string;
    slug: string;
    plan: Plan;
    logoUrl?: string | null;
    primaryColor?: string | null;
  };
}
export interface AuthResponse {
  accessToken: string;
  user: AuthUser;
  memberships: MembershipSummary[];
}
/** Money in this API is whole Indian rupees as a JSON number (Int in DB). */
export type MoneyRupees = number;
export interface ResourceChangedEvent {
  resource: string;
  action: 'created' | 'updated' | 'deleted';
  id?: string;
  instituteId: string;
}
export const FREE_PLAN_STUDENT_CAP = 50;
export const PRO_PLAN_DEFAULT_PRICE_INR = 1999;

/**
 * ONE institute timezone for every calendar-day decision (PR6 item 7).
 * The Institute model has no timezone field and every current institute is
 * in India, so this is a constant rather than a migration; if institutes
 * ever span timezones, promote this to an Institute column and thread it
 * through these helpers. Calendar dates (fee due dates, attendance dates)
 * are stored as UTC midnight of the institute calendar date, so day
 * boundaries below return UTC-midnight Dates for that calendar date.
 */
export const INSTITUTE_TIME_ZONE = 'Asia/Kolkata';

const instituteParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: INSTITUTE_TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
});

/** Institute calendar date (YYYY-MM-DD) containing instant `d`. */
export function instituteCalendarDate(d: Date = new Date()): string {
  const parts = Object.fromEntries(
    instituteParts.formatToParts(d).map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** UTC midnight of the institute calendar date containing `d`. */
export function instituteDayStart(d: Date = new Date()): Date {
  const [y, m, day] = instituteCalendarDate(d).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day));
}

/** Day of week (0=Sunday) in the institute timezone. */
export function instituteDayOfWeek(d: Date = new Date()): number {
  return instituteDayStart(d).getUTCDay();
}

/** Attendance percentage, or null when there is no data (never fake 100%). */
export function attendancePercentage(total: number, present: number): number | null {
  return total > 0 ? Math.round((present / total) * 100) : null;
}

export interface AttendanceCounts {
  /** Denominator: PRESENT + LATE + ABSENT only. LEAVE/HOLIDAY excluded. */
  total: number;
  /** PRESENT + LATE. */
  present: number;
  absent: number;
  leave: number;
  holiday: number;
  percentage: number | null;
}

/**
 * ONE attendance-counting definition (PR7 chunk 4): approved LEAVE and
 * HOLIDAY days are shown in history but never count as absent and never
 * enter the percentage denominator. Every surface (student/parent/batch/
 * dashboard/reports/student detail) must count through here.
 */
export function summarizeAttendance(
  entries: Iterable<{ status: string; count?: number }>,
): AttendanceCounts {
  let present = 0, absent = 0, leave = 0, holiday = 0;
  for (const e of entries) {
    const n = e.count ?? 1;
    if (e.status === 'PRESENT' || e.status === 'LATE') present += n;
    else if (e.status === 'ABSENT') absent += n;
    else if (e.status === 'LEAVE') leave += n;
    else if (e.status === 'HOLIDAY') holiday += n;
  }
  const total = present + absent;
  return { total, present, absent, leave, holiday, percentage: attendancePercentage(total, present) };
}

/**
 * Fee definitions — the ONE source of truth for installment status/balances.
 *
 * Money is whole rupees (Int in DB); `amount` is already net of any discount
 * (approved discounts reduce `amount`, the `discount` column is informational
 * and must never be subtracted again). Late fee (chunk 5) is separate from
 * principal: payable = amount + lateFeeAmount - lateFeeWaived, and every
 * balance/outstanding figure below includes the net late fee.
 *
 * Due dates are calendar dates (admission sends YYYY-MM-DD, stored as UTC
 * midnight); fee day boundaries use the institute calendar day
 * (INSTITUTE_TIME_ZONE above) consistently on server and client:
 *  - OVERDUE:     balance > 0 and due date is strictly before today.
 *                 An installment due TODAY is due, not overdue.
 *  - DUE:         balance > 0 and due date is today or in the past.
 *  - OUTSTANDING: sum of balances of DUE installments (due + overdue).
 *                 Future installments are NOT outstanding.
 *  - TOTAL REMAINING: sum of balances of all unpaid installments,
 *                 including future ones. Always label it distinctly.
 * Stored `status` can go stale (nothing flips PENDING -> OVERDUE at
 * midnight), so status is derived on read from amount/paidAmount/dueDate.
 */
export interface FeeInstallmentLike {
  amount: number;
  paidAmount: number;
  dueDate: Date | string;
  status?: string | null;
  lateFeeAmount?: number | null;
  lateFeeWaived?: number | null;
}
/** Net late fee still chargeable (accrued minus waived), never negative. */
export const lateFeeNet = (i: Pick<FeeInstallmentLike, 'lateFeeAmount' | 'lateFeeWaived'>): number =>
  Math.max(0, (i.lateFeeAmount ?? 0) - (i.lateFeeWaived ?? 0));
/** Total payable for the instalment: principal + net late fee. */
export const installmentPayable = (
  i: Pick<FeeInstallmentLike, 'amount' | 'lateFeeAmount' | 'lateFeeWaived'>,
): number => i.amount + lateFeeNet(i);
export const installmentBalance = (
  i: Pick<FeeInstallmentLike, 'amount' | 'paidAmount' | 'lateFeeAmount' | 'lateFeeWaived'>,
): number => Math.max(0, installmentPayable(i) - i.paidAmount);

export interface LateFeePolicy {
  enabled: boolean;
  graceDays: number;
  type: 'FLAT' | 'PERCENT';
  /** FLAT: rupees charged once. PERCENT: % of instalment amount per started month. */
  value: number;
}
/**
 * Late fee owed for one instalment under a policy, whole rupees.
 * - Only once the due date is strictly before today (institute calendar)
 *   AND the grace days have fully passed.
 * - FLAT: `value` once. PERCENT: value% of principal per started 30-day
 *   month beyond grace, rounded to the nearest rupee, capped at principal.
 * - Waived/fully-principal-paid instalments accrue nothing new (a paid
 *   instalment is never retro-charged; an already-accrued fee stays until
 *   paid or waived — accrual only ever raises lateFeeAmount to this target).
 */
export function computeLateFee(
  policy: LateFeePolicy, i: FeeInstallmentLike, now: Date = new Date(),
): number {
  if (!policy.enabled || policy.value <= 0) return 0;
  if (i.status === InstallmentStatus.WAIVED) return 0;
  if (i.paidAmount >= i.amount) return 0; // principal covered: freeze
  const daysOverdue = Math.floor((feeDayStart(now).getTime() - new Date(i.dueDate).getTime()) / 864e5);
  const chargeable = daysOverdue - Math.max(0, policy.graceDays);
  if (chargeable <= 0) return 0;
  if (policy.type === 'FLAT') return Math.min(policy.value, i.amount);
  const monthsStarted = Math.ceil(chargeable / 30);
  return Math.min(i.amount, Math.round((i.amount * policy.value * monthsStarted) / 100));
}
/** UTC midnight of the institute calendar date containing `d`. */
export function feeDayStart(d: Date = new Date()): Date {
  return instituteDayStart(d);
}
/** Exclusive upper bound for "due today or earlier": start of institute tomorrow. */
export function feeDueCutoff(now: Date = new Date()): Date {
  return new Date(feeDayStart(now).getTime() + 24 * 3600 * 1000);
}
export function isInstallmentOverdue(i: FeeInstallmentLike, now: Date = new Date()): boolean {
  return i.status !== InstallmentStatus.WAIVED
    && installmentBalance(i) > 0
    && new Date(i.dueDate).getTime() < feeDayStart(now).getTime();
}
export function isInstallmentDue(i: FeeInstallmentLike, now: Date = new Date()): boolean {
  return i.status !== InstallmentStatus.WAIVED
    && installmentBalance(i) > 0
    && new Date(i.dueDate).getTime() < feeDueCutoff(now).getTime();
}
export function deriveInstallmentStatus(i: FeeInstallmentLike, now: Date = new Date()): InstallmentStatus {
  if (i.status === InstallmentStatus.WAIVED) return InstallmentStatus.WAIVED;
  if (installmentBalance(i) <= 0) return InstallmentStatus.PAID;
  if (isInstallmentOverdue(i, now)) return InstallmentStatus.OVERDUE;
  if (i.paidAmount > 0) return InstallmentStatus.PARTIALLY_PAID;
  return InstallmentStatus.PENDING;
}
export interface FeeSummary {
  /** Balances of installments due today or earlier (due + overdue). */
  outstanding: number;
  /** Balances of all unpaid installments, including future ones. */
  totalRemaining: number;
  /** Net late fee included in outstanding (due/overdue instalments). */
  lateFeeOutstanding: number;
  dueCount: number;
  overdueCount: number;
}
export function summarizeInstallments(rows: FeeInstallmentLike[], now: Date = new Date()): FeeSummary {
  const s: FeeSummary = { outstanding: 0, totalRemaining: 0, lateFeeOutstanding: 0, dueCount: 0, overdueCount: 0 };
  for (const r of rows) {
    if (r.status === InstallmentStatus.WAIVED) continue;
    const balance = installmentBalance(r);
    if (balance <= 0) continue;
    s.totalRemaining += balance;
    if (isInstallmentDue(r, now)) { s.outstanding += balance; s.lateFeeOutstanding += Math.min(lateFeeNet(r), balance); s.dueCount += 1; }
    if (isInstallmentOverdue(r, now)) s.overdueCount += 1;
  }
  return s;
}

/** Payroll (PR7 chunk 6) — ONE definition, server + tests + UI notes. */
export interface StaffAttendanceCounts {
  presentDays: number;
  halfDays: number;
  absentDays: number;
  leaveDays: number;
}
export interface PayslipCalc {
  perDayRate: number;
  unpaidDays: number;
  attendanceDeduction: number;
  gross: number;
  netPay: number;
}
/**
 * Pay for a month. Money is whole rupees (Int in DB). Rounding is defined
 * once here: per-day rate = base / workingDays rounded to the nearest
 * rupee, then multiplied by unpaid days. Unpaid days = absent days +
 * leave beyond the paid-leave allowance + 0.5 per half-day. Unmarked days
 * deduct NOTHING (a missed mark is never a silent pay cut — the absence
 * has to be marked). Net pay floors at 0.
 */
export function computePayslip(
  baseSalary: number, allowances: number, fixedDeductions: number,
  workingDays: number, paidLeaveDays: number, counts: StaffAttendanceCounts,
): PayslipCalc {
  const wd = Math.max(1, Math.floor(workingDays));
  const perDayRate = Math.round(Math.max(0, baseSalary) / wd);
  const excessLeave = Math.max(0, counts.leaveDays - Math.max(0, paidLeaveDays));
  const unpaidDays = counts.absentDays + excessLeave + counts.halfDays * 0.5;
  const attendanceDeduction = Math.round(perDayRate * unpaidDays);
  const gross = Math.max(0, baseSalary) + Math.max(0, allowances);
  const netPay = Math.max(0, gross - Math.max(0, fixedDeductions) - attendanceDeduction);
  return { perDayRate, unpaidDays, attendanceDeduction, gross, netPay };
}
/** "YYYY-MM" for an institute calendar date. */
export function instituteMonth(d: Date = new Date()): string {
  return instituteCalendarDate(d).slice(0, 7);
}
/** UTC-midnight [start, end) of an institute month "YYYY-MM". */
export function instituteMonthRange(month: string): { start: Date; end: Date } {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('Invalid month');
  const [y, m] = month.split('-').map(Number);
  if (m < 1 || m > 12) throw new Error('Invalid month');
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

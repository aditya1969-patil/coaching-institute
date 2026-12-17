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

/**
 * Fee definitions — the ONE source of truth for installment status/balances.
 *
 * Money is whole rupees (Int in DB); `amount` is already net of any discount
 * (approved discounts reduce `amount`, the `discount` column is informational
 * and must never be subtracted again).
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
}
export const installmentBalance = (i: Pick<FeeInstallmentLike, 'amount' | 'paidAmount'>): number =>
  Math.max(0, i.amount - i.paidAmount);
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
  dueCount: number;
  overdueCount: number;
}
export function summarizeInstallments(rows: FeeInstallmentLike[], now: Date = new Date()): FeeSummary {
  const s: FeeSummary = { outstanding: 0, totalRemaining: 0, dueCount: 0, overdueCount: 0 };
  for (const r of rows) {
    if (r.status === InstallmentStatus.WAIVED) continue;
    const balance = installmentBalance(r);
    if (balance <= 0) continue;
    s.totalRemaining += balance;
    if (isInstallmentDue(r, now)) { s.outstanding += balance; s.dueCount += 1; }
    if (isInstallmentOverdue(r, now)) s.overdueCount += 1;
  }
  return s;
}

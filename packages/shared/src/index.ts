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

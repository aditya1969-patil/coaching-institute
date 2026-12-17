export type Role = "OWNER" | "ADMIN" | "RECEPTIONIST" | "TEACHER" | "STUDENT" | "PARENT" | "SUPER_ADMIN";

export interface User { id: string; name: string; email: string; phone?: string | null; avatarUrl?: string | null; isSuperAdmin?: boolean; mustChangePassword?: boolean }
export interface Institute { id: string; name: string; slug: string; plan?: string; logoUrl?: string | null; primaryColor?: string | null; city?: string | null; phone?: string | null; email?: string | null; status?: string; planExpiresAt?: string | null; description?: string | null; address?: string | null; homeworkRemindersEnabled?: boolean }
export interface Membership { id?: string; instituteId: string; role: Role; status?: string; institute: Institute; user?: User; userId?: string }
/** accessToken may be absent when the API establishes the session purely via
 *  httpOnly cookies (Google callback); the web then calls /auth/refresh + /auth/me. */
export interface AuthResponse { accessToken?: string; user: User; memberships: Membership[]; mustChangePassword?: boolean }
export interface MeResponse { user: User; memberships: Membership[]; mustChangePassword?: boolean }

/** Normalise mustChangePassword whether the API puts it on the user or top-level. */
export function withMustChangePassword<T extends MeResponse>(me: T): T {
  const flag = me.mustChangePassword ?? me.user?.mustChangePassword;
  return flag === undefined ? me : { ...me, user: { ...me.user, mustChangePassword: flag } };
}
export const mustChangePassword = (u?: User | null) => Boolean(u?.mustChangePassword);

export type AnyRecord = Record<string, unknown>;
// API payloads are intentionally loosely typed at the edges; pages narrow what they render.
export interface ListResponse<T = AnyRecord> { data?: T[]; items?: T[]; total?: number }

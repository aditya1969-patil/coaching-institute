"use client";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Membership, Role, User } from "./types";
import { clearSessionCookie, syncInstituteCookie, syncSessionCookie } from "./session";

interface AuthState {
  accessToken: string | null;
  user: User | null;
  memberships: Membership[];
  activeInstituteId: string | null;
  theme: "light" | "dark";
  hydrated: boolean;
  /** Returns a promise resolving once the SSR session cookie is synced —
   *  await it before navigating into /app/* so SSR sees the session. */
  setAuth: (token: string | null, user: User, memberships: Membership[]) => Promise<void>;
  setToken: (token: string) => Promise<void>;
  setMemberships: (m: Membership[]) => void;
  setUser: (u: User) => void;
  setActiveInstitute: (id: string) => Promise<void>;
  setTheme: (t: "light" | "dark") => void;
  toggleTheme: () => void;
  logout: () => Promise<void>;
  setHydrated: () => void;
}

export const useAuth = create<AuthState>()(
  persist(
    (set, get) => ({
      accessToken: null,
      user: null,
      memberships: [],
      activeInstituteId: null,
      theme: "light",
      hydrated: false,
      setAuth: async (accessToken, user, memberships) => {
        const activeInstituteId =
          get().activeInstituteId && memberships.some((m) => m.instituteId === get().activeInstituteId)
            ? get().activeInstituteId
            : memberships[0]?.instituteId ?? null;
        set({ accessToken, user, memberships, activeInstituteId });
        if (accessToken) await syncSessionCookie(accessToken, activeInstituteId);
      },
      setToken: async (accessToken) => {
        set({ accessToken });
        await syncSessionCookie(accessToken, get().activeInstituteId);
      },
      setMemberships: (memberships) =>
        set((s) => ({
          memberships,
          activeInstituteId: memberships.some((m) => m.instituteId === s.activeInstituteId)
            ? s.activeInstituteId : memberships[0]?.instituteId ?? null,
        })),
      setUser: (user) => set({ user }),
      setActiveInstitute: async (activeInstituteId) => {
        set({ activeInstituteId });
        await syncInstituteCookie(activeInstituteId);
      },
      setTheme: (theme) => set({ theme }),
      toggleTheme: () => set((s) => ({ theme: s.theme === "dark" ? "light" : "dark" })),
      logout: async () => {
        set({ accessToken: null, user: null, memberships: [], activeInstituteId: null });
        await clearSessionCookie();
      },
      setHydrated: () => set({ hydrated: true }),
    }),
    {
      name: "coaching-auth",
      // v2: the access token is NEVER persisted (XSS would exfiltrate it from
      // localStorage). It lives in memory only and is restored after a reload
      // via the httpOnly refresh cookie (see restoreSession in lib/api.ts)
      // plus the httpOnly SSR session cookie. Only non-secret UI state persists.
      version: 2,
      migrate: (persisted) => {
        const s = (persisted ?? {}) as Record<string, unknown>;
        delete s.accessToken; // strip tokens saved by v1
        return s as never;
      },
      partialize: (s) => ({
        user: s.user, memberships: s.memberships,
        activeInstituteId: s.activeInstituteId, theme: s.theme,
      }),
      onRehydrateStorage: () => (state) => state?.setHydrated(),
    },
  ),
);

export function useActiveMembership(): Membership | null {
  const memberships = useAuth((s) => s.memberships);
  const activeId = useAuth((s) => s.activeInstituteId);
  return memberships.find((m) => m.instituteId === activeId) ?? memberships[0] ?? null;
}

export function useRole(): Role | null {
  const membershipRole = useActiveMembership()?.role ?? null;
  const isSuperAdmin = useAuth((s) => s.user?.isSuperAdmin);
  const activeInstituteId = useAuth((s) => s.activeInstituteId);
  // PR5 item 1: a Super Admin has no membership, so every page that gates on
  // role saw null and hid its actions/data. Once they enter an institute,
  // they act as that institute's admin — consistent with the backend, where
  // RolesGuard already allows Super Admin on every role-gated endpoint.
  // Without an entered institute the role stays null (platform view only).
  if (!membershipRole && isSuperAdmin && activeInstituteId) return "ADMIN";
  return membershipRole;
}

export const isAdminRole = (r: Role | null) => r === "OWNER" || r === "ADMIN";
export const isStaffRole = (r: Role | null) => r === "OWNER" || r === "ADMIN" || r === "RECEPTIONIST" || r === "TEACHER";

/**
 * Free plan = ONE owned institute. The API enforces this (402 on a second
 * FREE create, SuperAdmin exempt); the UI uses the same rule to show an
 * upgrade path instead of a create form that can only fail.
 */
export function freeOwnedMembership(
  memberships: Membership[],
  isSuperAdmin?: boolean,
): Membership | null {
  if (isSuperAdmin) return null;
  return memberships.find(
    (m) => m.role === "OWNER" && m.institute?.plan?.toUpperCase() === "FREE",
  ) ?? null;
}

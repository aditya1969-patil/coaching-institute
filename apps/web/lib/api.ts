"use client";
import { useAuth } from "./store";
import { withMustChangePassword, type AuthResponse, type MeResponse } from "./types";

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api/v1";
export const SOCKET_URL = process.env.NEXT_PUBLIC_SOCKET_URL ?? "http://localhost:4000";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

interface Options { method?: string; body?: unknown; tenant?: boolean; formData?: FormData; raw?: boolean }

// Session-establishing calls go through the same-origin BFF
// (app/api/auth/[action]) so the refresh token lives in a first-party
// httpOnly cookie on the web origin. The API's own cross-site cookie is
// unreliable when web/API are on different domains (Vercel + Render):
// browsers may drop it, which logged users out on every reload.
const SESSION_PATHS = new Set([
  "/auth/login",
  "/auth/verify-otp",
  "/auth/logout",
  "/auth/change-password",
  "/auth/google-exchange",
]);

let refreshing: Promise<boolean> | null = null;

async function postRefresh(url: string): Promise<boolean> {
  const res = await fetch(url, { method: "POST", credentials: "include" });
  if (!res.ok) return false;
  const data = (await res.json().catch(() => ({}))) as { accessToken?: string };
  if (data.accessToken) await useAuth.getState().setToken(data.accessToken);
  return true;
}

/**
 * Rotate the access token via the first-party httpOnly refresh cookie.
 * Shared promise + Web Lock: parallel queries and parallel tabs trigger
 * exactly ONE rotation (presenting a rotated token twice revokes the
 * whole refresh family server-side).
 */
export async function refreshAccessToken(): Promise<boolean> {
  if (!refreshing) {
    refreshing = (async () => {
      const run = async () => {
        try {
          if (await postRefresh("/api/auth/refresh")) return true;
        } catch { /* fall through to the legacy cross-site cookie */ }
        // Legacy/Google sessions only have the API-origin cookie. This keeps
        // them working where third-party cookies are allowed; new password
        // logins always establish the first-party cookie via the BFF.
        try {
          return await postRefresh(`${API_URL}/auth/refresh`);
        } catch {
          return false;
        }
      };
      try {
        if (typeof navigator !== "undefined" && "locks" in navigator) {
          return await navigator.locks.request("apex-auth-refresh", run);
        }
        return await run();
      } finally {
        setTimeout(() => { refreshing = null; }, 0);
      }
    })();
  }
  return refreshing;
}

export async function api<T = unknown>(path: string, opts: Options = {}, retried = false): Promise<T> {
  // Token is memory-only: after a reload, restore it BEFORE the first
  // authenticated call instead of paying a guaranteed 401 + retry per query.
  if (!useAuth.getState().accessToken && !path.startsWith("/auth/") && useAuth.getState().user) {
    await refreshAccessToken();
  }
  const { accessToken, activeInstituteId } = useAuth.getState();
  const headers: Record<string, string> = {};
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (opts.tenant !== false && activeInstituteId) headers["X-Institute-Id"] = activeInstituteId;
  if (opts.body !== undefined && !opts.formData) headers["Content-Type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(SESSION_PATHS.has(path) ? `/api${path}` : `${API_URL}${path}`, {
      method: opts.method ?? (opts.body !== undefined || opts.formData ? "POST" : "GET"),
      headers,
      credentials: "include",
      body: opts.formData ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
    });
  } catch {
    throw new ApiError(0, "Cannot reach the server. Check your connection and try again.");
  }
  if (res.status === 401 && !retried && !path.startsWith("/auth/")) {
    if (await refreshAccessToken()) return api<T>(path, opts, true);
    void useAuth.getState().logout();
    if (typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
      // Hard redirect: this runs outside React (fetch layer) after refresh failure.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    }
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { message?: string | string[] };
      if (data.message) message = Array.isArray(data.message) ? data.message.join(", ") : data.message;
    } catch { /* keep default */ }
    throw new ApiError(res.status, message);
  }
  if (res.status === 204) return undefined as T;
  if (opts.raw) return (await res.blob()) as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Normalise list endpoints that may return an array or a wrapped list
 *  ({data|items|notifications|results|…}). The notifications endpoint
 *  returns {notifications, unreadCount} — missing that key made the bell
 *  and notifications page permanently empty. */
export function asList<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object") {
    const o = data as Record<string, unknown>;
    for (const k of ["data", "items", "notifications", "results", "records", "rows", "installments"]) {
      if (Array.isArray(o[k])) return o[k] as T[];
    }
  }
  return [];
}

export const qs = (params: Record<string, string | number | undefined | null>) => {
  const p = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== "") p.set(k, String(v)); });
  const s = p.toString();
  return s ? `?${s}` : "";
};

/**
 * Establish/restore the session from httpOnly cookies: POST /auth/refresh
 * (rotates + returns a fresh access token for memory/SSR-cookie sync), then
 * GET /auth/me. Used by the login page silent-restore, Providers after a
 * reload, and as the Google callback fallback when no exchange code is
 * present. Returns null when there is no live session.
 */
let restoring: Promise<MeResponse | null> | null = null;
export async function restoreSession(): Promise<MeResponse | null> {
  // Providers, the login page and the /app gate can all ask at once after a
  // reload; they must share one restore, not race token rotation.
  if (!restoring) {
    restoring = (async () => {
      try {
        if (!useAuth.getState().accessToken) {
          const refreshed = await refreshAccessToken();
          if (!refreshed && !useAuth.getState().accessToken) return null;
        }
        const me = withMustChangePassword(await api<MeResponse>("/auth/me", { tenant: false }));
        if (!me?.user) return null;
        await useAuth.getState().setAuth(useAuth.getState().accessToken, me.user, me.memberships ?? []);
        return me;
      } catch { return null; } finally {
        setTimeout(() => { restoring = null; }, 0);
      }
    })();
  }
  return restoring;
}

/**
 * restoreSession with ONE modest retry, for pages that would otherwise
 * bounce the user to /login (onboarding, the /app gate, login/register
 * checking state). A persisted user is evidence a session existed; a single
 * failed restore on a cold-starting API (Render free tier) must not log a
 * signed-in user out visually after a hard refresh — they stay on the
 * current page. A truly expired/revoked session still returns null after
 * the retry and the caller routes to /login as before. Without a persisted
 * user there is no evidence of a session, so no retry: anonymous visitors
 * are not delayed.
 */
export async function restoreSessionWithRetry(): Promise<MeResponse | null> {
  const first = await restoreSession();
  if (first) return first;
  if (!useAuth.getState().user) return null;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return restoreSession();
}

/**
 * Finish Google sign-in: exchange the one-time code from the OAuth callback
 * redirect for a session, same-origin via the BFF (which stores the refresh
 * token in a first-party httpOnly cookie). The API's own cross-site cookie
 * cannot be relied on here — browsers may block it (Vercel vs Render), which
 * previously left Google users with an account but no session. Returns the
 * same shape as restoreSession, or null if the code is invalid/expired/used.
 */
export async function exchangeGoogleCode(code: string): Promise<MeResponse | null> {
  try {
    const raw = await api<AuthResponse>("/auth/google-exchange", {
      body: { code },
      tenant: false,
    });
    const data = withMustChangePassword(raw);
    if (!data?.user) return null;
    await useAuth.getState().setAuth(data.accessToken ?? null, data.user, data.memberships ?? []);
    return {
      user: data.user,
      memberships: data.memberships ?? [],
      mustChangePassword: data.mustChangePassword,
    };
  } catch {
    return null;
  }
}

/** Where to send a user right after login / session restore. */
export function postLoginPath(me: MeResponse, next?: string | null): string {
  if (me.user.mustChangePassword) return "/app/profile?forcePassword=1";
  if (next && next.startsWith("/") && !next.startsWith("//")) return next;
  return (me.memberships?.length ?? 0) > 0 || me.user.isSuperAdmin ? "/app/dashboard" : "/onboarding";
}

/* ---------------- Authenticated file downloads ----------------
 * Uploads may be served from the API origin under /uploads/... and (after
 * the API hardening) require auth. A plain <a href> cannot send the Bearer
 * header, so fetch the file with credentials + Authorization and open the
 * resulting blob. External/signed URLs (Cloudinary https, signed query
 * strings) are opened directly. */
export function isApiUploadUrl(url: string): boolean {
  // Stored upload paths look like /api/v1/uploads/<file> (never expire);
  // signed URLs carry the same pathname plus ?token=… on the API origin.
  try {
    const u = new URL(url, API_URL);
    const api = new URL(API_URL);
    return /^\/(api\/v1\/)?uploads\//.test(u.pathname) &&
      (u.origin === api.origin || !/^https?:\/\//i.test(url));
  } catch { return /^\/(api\/v1\/)?uploads\//.test(url); }
}
export function resolveFileUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const origin = new URL(API_URL).origin;
  return `${origin}${url.startsWith("/") ? url : `/${url}`}`;
}
export async function fetchAuthenticatedBlob(url: string): Promise<Blob> {
  if (!useAuth.getState().accessToken && useAuth.getState().user) await refreshAccessToken();
  const token = useAuth.getState().accessToken;
  const res = await fetch(resolveFileUrl(url), {
    credentials: "include",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new ApiError(res.status, `Could not open the file (${res.status}). Please log in again and retry.`);
  return res.blob();
}
export async function openAuthenticatedFile(url: string): Promise<void> {
  if (!isApiUploadUrl(url)) { window.open(url, "_blank", "noopener,noreferrer"); return; }
  // Open the tab synchronously so popup blockers allow it, then point it at the blob.
  const tab = window.open("", "_blank");
  try {
    const blob = await fetchAuthenticatedBlob(url);
    const objectUrl = URL.createObjectURL(blob);
    if (tab) tab.location.href = objectUrl;
    else window.open(objectUrl, "_blank", "noopener,noreferrer");
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  } catch (e) {
    tab?.close();
    throw e;
  }
}

/** Download a CSV export endpoint (authenticated) as a file. */
export async function downloadCsv(path: string, filename: string): Promise<void> {
  const blob = await api<Blob>(path, { raw: true });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

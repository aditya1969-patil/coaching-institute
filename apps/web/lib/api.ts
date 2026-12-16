"use client";
import { useAuth } from "./store";
import { withMustChangePassword, type MeResponse } from "./types";

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api/v1";
export const SOCKET_URL = process.env.NEXT_PUBLIC_SOCKET_URL ?? "http://localhost:4000";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

interface Options { method?: string; body?: unknown; tenant?: boolean; formData?: FormData; raw?: boolean }

let refreshing: Promise<boolean> | null = null;
/** Rotate the access token via the httpOnly refresh cookie (shared promise:
 *  parallel queries after a reload trigger exactly ONE refresh, no waterfall). */
export async function refreshAccessToken(): Promise<boolean> {
  if (!refreshing) {
    refreshing = (async () => {
      try {
        const res = await fetch(`${API_URL}/auth/refresh`, { method: "POST", credentials: "include" });
        if (!res.ok) return false;
        const data = (await res.json().catch(() => ({}))) as { accessToken?: string };
        if (data.accessToken) await useAuth.getState().setToken(data.accessToken);
        return true; // cookie-only sessions still count as refreshed
      } catch { return false; } finally { setTimeout(() => { refreshing = null; }, 0); }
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
    res = await fetch(`${API_URL}${path}`, {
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
      window.location.href = "/login";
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
 * GET /auth/me. Used by the Google callback (which no longer carries
 * ?token=), the login page silent-restore, and Providers after a reload.
 * Returns null when there is no live session.
 */
export async function restoreSession(): Promise<MeResponse | null> {
  try {
    if (!useAuth.getState().accessToken) await refreshAccessToken();
    const me = withMustChangePassword(await api<MeResponse>("/auth/me", { tenant: false }));
    if (!me?.user) return null;
    await useAuth.getState().setAuth(useAuth.getState().accessToken, me.user, me.memberships ?? []);
    return me;
  } catch { return null; }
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

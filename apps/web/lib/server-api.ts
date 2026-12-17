import { cache } from "react";
import { cookies } from "next/headers";
import type { Membership, User } from "./types";

/**
 * Server-only API access for SSR/ISR. Never import this from a client
 * component: it reads the httpOnly session cookie set by /api/session.
 *
 * Rendering model (see README "Rendering strategy"):
 * - Public pages are static (SSG) or ISR and fetch with `revalidate`.
 * - /app/* is SSR: the layout reads the session cookie, forwards the access
 *   token to the NestJS API and seeds TanStack Query with initialData, so the
 *   first paint already contains real data (no spinner waterfall).
 * - Interactive screens stay client components (CSR) on top of that seed.
 */
export const SESSION_COOKIE = "apex_access";
export const REFRESH_COOKIE = "apex_refresh";
export const INSTITUTE_COOKIE = "apex_institute";

/** API base for server-side fetches (may differ from the browser-facing URL). */
export function serverApiUrl(): string {
  return (
    process.env.API_INTERNAL_URL ??
    process.env.NEXT_PUBLIC_API_URL ??
    "http://localhost:4000/api/v1"
  ).replace(/\/$/, "");
}

interface ServerFetchOptions {
  token?: string | null;
  instituteId?: string | null;
  /** ISR window in seconds; omit for no-store (authenticated SSR). */
  revalidate?: number;
  timeoutMs?: number;
}

/**
 * Fetch JSON from the API on the server. Returns null on ANY failure
 * (API down, timeout, non-2xx) so SSG/ISR builds never hard-fail when the
 * API is unreachable at build time — the page renders its fallback and ISR
 * retries on the next revalidation.
 */
export async function serverFetch<T>(path: string, opts: ServerFetchOptions = {}): Promise<T | null> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.instituteId) headers["X-Institute-Id"] = opts.instituteId;
  try {
    const res = await fetch(`${serverApiUrl()}${path}`, {
      headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 4000),
      ...(opts.revalidate !== undefined
        ? { next: { revalidate: opts.revalidate } }
        : { cache: "no-store" as const }),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export interface ServerSession {
  token: string;
  user: User;
  memberships: Membership[];
  /** Membership matching the institute cookie, else the first membership. */
  active: Membership | null;
}

/**
 * Resolve the signed-in user on the server from the httpOnly cookie.
 * Returns null when there is no cookie or the API rejects the token
 * (expired after 1h — the login page then silently refreshes client-side).
 */
// cache(): layout + page share one /auth/me call per request.
export const getServerSession = cache(async (): Promise<ServerSession | null> => {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  // 15s, matching /api/session token verification: the API runs on a
  // free-tier host whose cold start can exceed the 4s default, and a
  // spurious timeout here drops SSR into the client SessionGate (extra
  // restore round-trip, loading flash) for a perfectly valid session.
  const me = await serverFetch<{ user: User; memberships: Membership[] }>("/auth/me", { token, timeoutMs: 15000 });
  if (!me?.user) return null;
  const memberships = me.memberships ?? [];
  const preferred = jar.get(INSTITUTE_COOKIE)?.value;
  let active = memberships.find((m) => m.instituteId === preferred) ?? memberships[0] ?? null;
  // Super Admin has no memberships, so the institute cookie alone must
  // resolve the active institute (PR5 item 1): without this, SSR always
  // seeded "No institute" and the shell never knew the chosen institute,
  // even though the client had set the cookie. Validate the cookie against
  // the API (a stale/foreign id falls back to no active institute).
  if (!active && me.user.isSuperAdmin && preferred) {
    const current = await serverFetch<{ id: string; name: string; slug: string; plan?: string; logoUrl?: string | null; primaryColor?: string | null }>(
      "/institutes/current", { token, instituteId: preferred, timeoutMs: 15000 },
    );
    if (current?.id) {
      active = {
        instituteId: current.id,
        role: "SUPER_ADMIN",
        institute: {
          id: current.id, name: current.name, slug: current.slug,
          plan: current.plan, logoUrl: current.logoUrl ?? null, primaryColor: current.primaryColor ?? null,
        },
      };
    }
  }
  return { token, user: me.user, memberships, active };
});

/** Normalise list payloads (array or {data|items|notifications}) server-side. */
export function asServerList<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object") {
    const o = data as Record<string, unknown>;
    for (const k of ["data", "items", "notifications", "installments"]) {
      if (Array.isArray(o[k])) return o[k] as T[];
    }
  }
  return [];
}

/** Like serverFetch but keeps the HTTP status (404 vs API-down matters for
 *  public pages: real 404 -> notFound(), API down -> graceful fallback). */
export async function serverFetchResult<T>(
  path: string,
  opts: ServerFetchOptions = {},
): Promise<{ status: number; data: T | null }> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.instituteId) headers["X-Institute-Id"] = opts.instituteId;
  try {
    const res = await fetch(`${serverApiUrl()}${path}`, {
      headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 4000),
      ...(opts.revalidate !== undefined
        ? { next: { revalidate: opts.revalidate } }
        : { cache: "no-store" as const }),
    });
    if (!res.ok) return { status: res.status, data: null };
    return { status: res.status, data: (await res.json()) as T };
  } catch {
    return { status: 0, data: null };
  }
}

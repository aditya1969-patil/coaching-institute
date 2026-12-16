"use client";
/**
 * Keeps the httpOnly SSR session cookie (set by the same-origin
 * /api/session route handler) in sync with the client auth store.
 * The cookie is what lets Next.js server components render /app/* with
 * data on first paint and redirect unauthenticated visitors server-side.
 * The access token itself stays short-lived (1h, issued by the API);
 * the 30-day refresh token remains an httpOnly cookie on the API origin.
 */
export async function syncSessionCookie(accessToken: string, instituteId?: string | null): Promise<void> {
  try {
    await fetch("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken, instituteId: instituteId ?? undefined }),
    });
  } catch {
    /* SSR seed is an optimisation; CSR auth still works without it. */
  }
}

export async function syncInstituteCookie(instituteId: string): Promise<void> {
  try {
    await fetch("/api/session", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instituteId }),
    });
  } catch { /* ignore */ }
}

export async function clearSessionCookie(): Promise<void> {
  try {
    await fetch("/api/session", { method: "DELETE" });
  } catch { /* ignore */ }
}

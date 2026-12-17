import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import {
  INSTITUTE_COOKIE,
  REFRESH_COOKIE,
  SESSION_COOKIE,
  serverApiUrl,
} from "@/lib/server-api";

/**
 * Same-origin auth BFF.
 *
 * The API (Render) and web app (Vercel) are different sites. Browsers may
 * block/drop the API's cross-site refresh cookie, and the SSR access cookie
 * alone only lasts 1h — together that logged users out on reload. This
 * route proxies the session-establishing auth calls server-to-server and
 * stores the rotated refresh token in a FIRST-party httpOnly cookie on the
 * web origin. The refresh token is never returned to browser JavaScript.
 */
const ACTIONS = new Set([
  "login",
  "verify-otp",
  "refresh",
  "logout",
  "change-password",
  "google-exchange",
]);
// BFF action -> API auth path suffix. Most match 1:1; the Google exchange
// endpoint is nested under /auth/google/exchange on the API.
const API_PATHS: Record<string, string> = { "google-exchange": "google/exchange" };
const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
};

function sameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === req.nextUrl.host;
  } catch {
    return false;
  }
}

function refreshTokenFromSetCookie(headers: Headers): string | null {
  const values =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : [headers.get("set-cookie") ?? ""];
  for (const value of values) {
    const match = /(?:^|,\s*)refreshToken=([^;]*)/.exec(value);
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return match[1];
      }
    }
  }
  return null;
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ action: string }> },
) {
  const { action } = await params;
  if (!ACTIONS.has(action)) {
    return NextResponse.json({ message: "Not found" }, { status: 404 });
  }
  if (!sameOrigin(req)) {
    return NextResponse.json({ message: "Bad origin" }, { status: 403 });
  }

  const jar = await cookies();
  const body = await req.text();
  const headers: Record<string, string> = { Accept: "application/json" };
  const contentType = req.headers.get("content-type");
  if (body && contentType) headers["Content-Type"] = contentType;
  const authorization = req.headers.get("authorization");
  if (authorization) headers.Authorization = authorization;

  // Preserve the real client IP for the API's per-IP auth throttles;
  // otherwise every user would share the web server's throttle bucket.
  const forwardedFor = req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip");
  if (forwardedFor) headers["X-Forwarded-For"] = forwardedFor;
  const userAgent = req.headers.get("user-agent");
  if (userAgent) headers["User-Agent"] = userAgent;

  if (action === "refresh" || action === "logout") {
    const refreshToken = jar.get(REFRESH_COOKIE)?.value;
    if (refreshToken) headers.Cookie = `refreshToken=${encodeURIComponent(refreshToken)}`;
    else if (action === "refresh") {
      return NextResponse.json({ message: "Missing refresh token" }, { status: 401 });
    }
  }

  let apiRes: Response;
  try {
    apiRes = await fetch(`${serverApiUrl()}/auth/${API_PATHS[action] ?? action}`, {
      method: "POST",
      headers,
      body: body || undefined,
      cache: "no-store",
      redirect: "manual",
      // Render free tier cold starts can take ~50s (see README).
      signal: AbortSignal.timeout(55_000),
    });
  } catch {
    if (action === "logout") {
      // Local logout must not get stuck because the API is asleep/down.
      jar.delete(SESSION_COOKIE);
      jar.delete(REFRESH_COOKIE);
      jar.delete(INSTITUTE_COOKIE);
      return NextResponse.json({ message: "Logged out" });
    }
    return NextResponse.json(
      { message: "Cannot reach the server. Check your connection and try again." },
      { status: 502 },
    );
  }

  const text = await apiRes.text();
  interface AuthPayload {
    accessToken?: string;
    memberships?: Array<{ instituteId: string }>;
  }
  let data: AuthPayload | null = null;
  try {
    data = text ? (JSON.parse(text) as AuthPayload) : null;
  } catch {
    data = null;
  }

  const res = new NextResponse(text || null, {
    status: apiRes.status,
    headers: { "Content-Type": apiRes.headers.get("content-type") ?? "application/json" },
  });

  if (action === "logout") {
    jar.delete(SESSION_COOKIE);
    jar.delete(REFRESH_COOKIE);
    jar.delete(INSTITUTE_COOKIE);
    return res;
  }

  if (apiRes.ok) {
    const refreshToken = refreshTokenFromSetCookie(apiRes.headers);
    if (refreshToken) {
      res.cookies.set(REFRESH_COOKIE, refreshToken, {
        ...COOKIE_OPTS,
        maxAge: 30 * 24 * 3600,
      });
    }
    if (data?.accessToken) {
      res.cookies.set(SESSION_COOKIE, data.accessToken, {
        ...COOKIE_OPTS,
        maxAge: 60 * 60,
      });
    }
    const memberships = data?.memberships ?? [];
    const preferred = jar.get(INSTITUTE_COOKIE)?.value;
    const activeInstituteId =
      memberships.find((m) => m.instituteId === preferred)?.instituteId ??
      memberships[0]?.instituteId;
    if (activeInstituteId) {
      res.cookies.set(INSTITUTE_COOKIE, activeInstituteId, {
        ...COOKIE_OPTS,
        maxAge: 30 * 24 * 3600,
      });
    }
  } else if (action === "refresh" && apiRes.status === 401) {
    // Dead/revoked refresh token: don't keep presenting it on every load.
    res.cookies.delete(REFRESH_COOKIE);
    res.cookies.delete(SESSION_COOKIE);
  }

  return res;
}

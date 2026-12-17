import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { INSTITUTE_COOKIE, REFRESH_COOKIE, SESSION_COOKIE, serverApiUrl } from "@/lib/server-api";

/**
 * Same-origin session bridge: the browser posts the API-issued access token
 * here after login/refresh and we store it in an httpOnly cookie on the web
 * origin. That cookie is what SSR reads (the API's own refresh cookie lives
 * on the API origin and is invisible to the web server when the two are on
 * different domains, e.g. Vercel + Render).
 *
 * The token is verified against GET /auth/me before the cookie is set, so
 * this endpoint cannot be used to plant arbitrary cookie values.
 */
const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
};

function sameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true; // non-browser / same-origin GET-style posts
  try {
    return new URL(origin).host === req.nextUrl.host;
  } catch {
    return false;
  }
}

export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as
    | { accessToken?: string; instituteId?: string }
    | null;
  const token = body?.accessToken;
  if (!token || typeof token !== "string" || token.split(".").length !== 3) {
    return NextResponse.json({ error: "Invalid token" }, { status: 400 });
  }
  try {
    const res = await fetch(`${serverApiUrl()}/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return NextResponse.json({ error: "Token rejected by API" }, { status: 401 });
  } catch {
    return NextResponse.json({ error: "API unreachable" }, { status: 502 });
  }
  const jar = await cookies();
  // Matches the API access-token lifetime (1h). After it lapses the login
  // page silently refreshes via the API refresh cookie and re-syncs here.
  jar.set(SESSION_COOKIE, token, { ...COOKIE_OPTS, maxAge: 60 * 60 });
  if (body?.instituteId) {
    jar.set(INSTITUTE_COOKIE, body.instituteId, { ...COOKIE_OPTS, maxAge: 30 * 24 * 3600 });
  }
  return NextResponse.json({ ok: true });
}

/** Institute switch: remember the active tenant for SSR seeding. */
export async function PATCH(req: NextRequest) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { instituteId?: string } | null;
  if (!body?.instituteId) return NextResponse.json({ error: "instituteId required" }, { status: 400 });
  const jar = await cookies();
  if (!jar.get(SESSION_COOKIE)?.value) {
    return NextResponse.json({ error: "No session" }, { status: 401 });
  }
  jar.set(INSTITUTE_COOKIE, body.instituteId, { ...COOKIE_OPTS, maxAge: 30 * 24 * 3600 });
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: NextRequest) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Bad origin" }, { status: 403 });
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
  jar.delete(REFRESH_COOKIE);
  jar.delete(INSTITUTE_COOKIE);
  return NextResponse.json({ ok: true });
}

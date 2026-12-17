import type { Metadata } from "next";
import { asServerList, getServerSession, serverFetch } from "@/lib/server-api";
import { DashboardClient, type DashboardInitialData } from "./dashboard-client";

export const metadata: Metadata = { title: "Dashboard" };

// SSR: fetch the dashboard data on the server (parallel, role-gated exactly
// like the client queries) and hand it to the client component as TanStack
// Query initialData. First paint contains real numbers — no spinner, no
// client waterfall. Any endpoint failing degrades to client-side fetching.
export const dynamic = "force-dynamic";

type Rec = Record<string, unknown>;

export default async function DashboardPage() {
  const session = await getServerSession();
  if (!session) {
    // No SSR access cookie (lapsed, or anonymous). Do NOT redirect to
    // /login here: the app layout renders SessionGate instead, which
    // restores the session from the refresh cookie in place — a signed-in
    // user hard-refreshing stays on the dashboard — and only sends truly
    // anonymous visitors to /login. SessionGate does not render these
    // children until restore succeeds, so no dashboard UI or data shows
    // before login is confirmed; after restore, DashboardClient fetches
    // client-side with the restored token (empty initialData).
    return <DashboardClient initialData={{}} fetchedAt={0} />;
  }
  const role = session.active?.role ?? null;
  const instituteId = session.active?.instituteId ?? null;
  // PR5 item 1: a Super Admin viewing an institute acts as its admin for
  // dashboard data (overview/dues/enquiries/attendance). Without an entered
  // institute there is no tenant, so the role stays null and the platform
  // card (no tenant queries) renders instead.
  const effectiveRole = role === "SUPER_ADMIN" ? (instituteId ? "ADMIN" : null) : role;
  const isAdmin = effectiveRole === "OWNER" || effectiveRole === "ADMIN";
  const isReception = effectiveRole === "RECEPTIONIST";
  const isTeacher = effectiveRole === "TEACHER";
  const isStudentOrParent = effectiveRole === "STUDENT" || effectiveRole === "PARENT";
  const auth = { token: session.token, instituteId, timeoutMs: 2500 };

  const [overview, today, announcements, dues, enquiries, attendanceSummary, availableTests, notifications] =
    await Promise.all([
      isAdmin ? serverFetch<Rec>("/reports/overview", auth) : null,
      effectiveRole ? serverFetch<unknown>("/timetable/today", auth) : null,
      effectiveRole ? serverFetch<unknown>("/announcements", auth) : null,
      isAdmin || isReception || isStudentOrParent ? serverFetch<unknown>("/fees/dues", auth) : null,
      isAdmin || isReception ? serverFetch<unknown>("/enquiries", auth) : null,
      isAdmin || isTeacher ? serverFetch<Rec>("/attendance/summary", auth) : null,
      effectiveRole === "STUDENT" ? serverFetch<unknown>("/tests/available", auth) : null,
      serverFetch<unknown>("/notifications", auth),
    ]);

  const initialData: DashboardInitialData = {
    overview: overview ?? undefined,
    today: today ? asServerList<Rec>(today) : undefined,
    announcements: announcements ? asServerList<Rec>(announcements) : undefined,
    dues: dues ? asServerList<Rec>(dues) : undefined,
    enquiries: enquiries ? asServerList<Rec>(enquiries) : undefined,
    attendanceSummary: attendanceSummary ?? undefined,
    availableTests: availableTests ? asServerList<Rec>(availableTests) : undefined,
    notifications: notifications ? asServerList<Rec>(notifications) : undefined,
  };

  return (
    <DashboardClient
      initialData={initialData}
      // eslint-disable-next-line react-hooks/purity -- server component, per-request timestamp for initialDataUpdatedAt
      fetchedAt={Date.now()}
      fallbackUserName={session.user.name}
      fallbackInstituteName={session.active?.institute?.name}
      fallbackRole={effectiveRole}
      isSuperAdmin={Boolean(session.user.isSuperAdmin)}
    />
  );
}

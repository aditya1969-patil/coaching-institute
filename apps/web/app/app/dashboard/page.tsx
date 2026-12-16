import type { Metadata } from "next";
import { redirect } from "next/navigation";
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
  if (!session) redirect("/login?next=/app/dashboard");
  const role = session.active?.role ?? null;
  const instituteId = session.active?.instituteId ?? null;
  const isAdmin = role === "OWNER" || role === "ADMIN";
  const isReception = role === "RECEPTIONIST";
  const isTeacher = role === "TEACHER";
  const isStudentOrParent = role === "STUDENT" || role === "PARENT";
  const auth = { token: session.token, instituteId, timeoutMs: 2500 };

  const [overview, today, announcements, dues, enquiries, attendanceSummary, availableTests, notifications] =
    await Promise.all([
      isAdmin ? serverFetch<Rec>("/reports/overview", auth) : null,
      role ? serverFetch<unknown>("/timetable/today", auth) : null,
      role ? serverFetch<unknown>("/announcements", auth) : null,
      isAdmin || isReception || isStudentOrParent ? serverFetch<unknown>("/fees/dues", auth) : null,
      isAdmin || isReception ? serverFetch<unknown>("/enquiries", auth) : null,
      isAdmin || isTeacher ? serverFetch<Rec>("/attendance/summary", auth) : null,
      role === "STUDENT" ? serverFetch<unknown>("/tests/available", auth) : null,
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
      fallbackRole={role}
      isSuperAdmin={Boolean(session.user.isSuperAdmin)}
    />
  );
}

"use client";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import dynamic from "next/dynamic";
const DashboardCharts = dynamic(() => import("./dashboard-charts"), {
  ssr: false,
  loading: () => <div className="mt-6 h-72 animate-pulse rounded-xl bg-secondary" aria-label="Loading charts" />,
});
import {
  Bell, CalendarCheck, CalendarDays, ClipboardList, FileQuestion, GraduationCap,
  IndianRupee, Megaphone, UserCheck, Wallet,
} from "lucide-react";
import { EmptyState, ErrorState, LoadingCards, PageHeader, StatCard, StatusBadge } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api, asList } from "@/lib/api";
import { useActiveMembership, useAuth } from "@/lib/store";
import { fmtDate, fmtDateTime, greetingName, inr, INSTITUTE_TIME_ZONE, roomLabel, titleCase } from "@/lib/utils";
import { useParentChildren } from "@/components/child-switcher";

type Rec = Record<string, unknown>;
const num = (v: unknown) => (typeof v === "number" ? v : Number(v ?? 0) || 0);
const str = (v: unknown) => (typeof v === "string" ? v : "");

export interface DashboardInitialData {
  overview?: Rec;
  today?: Rec[];
  announcements?: Rec[];
  dues?: Rec[];
  enquiries?: Rec[];
  attendanceSummary?: Rec;
  availableTests?: Rec[];
  notifications?: Rec[];
}

/**
 * CSR dashboard seeded by SSR: the server component fetches the same
 * endpoints and passes them as TanStack Query initialData, so first paint
 * already shows real numbers; realtime invalidation + refetch keep it live.
 */
export function DashboardClient({
  initialData,
  fetchedAt,
  fallbackUserName,
  fallbackInstituteName,
  fallbackRole,
  isSuperAdmin,
}: {
  initialData: DashboardInitialData;
  fetchedAt: number;
  fallbackUserName?: string;
  fallbackInstituteName?: string;
  fallbackRole?: string | null;
  isSuperAdmin?: boolean;
}) {
  const user = useAuth((s) => s.user);
  const membership = useActiveMembership();
  const instituteId = useAuth((s) => s.activeInstituteId);
  const role = membership?.role ?? fallbackRole ?? null;
  const isAdmin = role === "OWNER" || role === "ADMIN";
  const isReception = role === "RECEPTIONIST";
  const isTeacher = role === "TEACHER";
  const isStudentOrParent = role === "STUDENT" || role === "PARENT";

  const overview = useQuery({
    queryKey: ["reports", "overview", instituteId],
    queryFn: () => api<Rec>("/reports/overview"),
    enabled: isAdmin, retry: false,
    initialData: initialData.overview, initialDataUpdatedAt: fetchedAt,
  });
  const today = useQuery({
    queryKey: ["timetable", "today", instituteId],
    queryFn: async () => asList<Rec>(await api("/timetable/today")),
    enabled: Boolean(role), retry: false,
    initialData: initialData.today, initialDataUpdatedAt: fetchedAt,
  });
  const announcements = useQuery({
    queryKey: ["announcements", "dash", instituteId],
    queryFn: async () => asList<Rec>(await api("/announcements")),
    enabled: Boolean(role), retry: false,
    initialData: initialData.announcements, initialDataUpdatedAt: fetchedAt,
  });
  const dues = useQuery({
    queryKey: ["dues", "dash", instituteId],
    queryFn: async () => asList<Rec>(await api("/fees/dues")),
    enabled: isAdmin || isReception || isStudentOrParent, retry: false,
    initialData: initialData.dues, initialDataUpdatedAt: fetchedAt,
  });
  const enquiries = useQuery({
    queryKey: ["enquiries", "dash", instituteId],
    queryFn: async () => asList<Rec>(await api("/enquiries")),
    enabled: isAdmin || isReception, retry: false,
    initialData: initialData.enquiries, initialDataUpdatedAt: fetchedAt,
  });
  const dueFollowUps = useQuery({
    queryKey: ["enquiries", "follow-ups-due", instituteId],
    queryFn: () => api<Rec>("/enquiries/follow-ups/due"),
    enabled: isAdmin || isReception, retry: false,
  });
  const attendanceSummary = useQuery({
    queryKey: ["attendance", "summary", instituteId],
    queryFn: () => api<Rec>("/attendance/summary"),
    enabled: isAdmin || isTeacher, retry: false,
    initialData: initialData.attendanceSummary, initialDataUpdatedAt: fetchedAt,
  });
  const availableTests = useQuery({
    queryKey: ["tests", "available", instituteId],
    queryFn: async () => asList<Rec>(await api("/tests/available")),
    enabled: isStudentOrParent, retry: false,
    initialData: initialData.availableTests, initialDataUpdatedAt: fetchedAt,
  });
  const notifications = useQuery({
    queryKey: ["notifications", "dash", instituteId],
    queryFn: async () => asList<Rec>(await api("/notifications")),
    retry: false,
    initialData: initialData.notifications, initialDataUpdatedAt: fetchedAt,
  });

  const { children } = useParentChildren();
  const o = overview.data ?? {};
  const collections = asList<Rec>(o.collectionsByMonth ?? o.monthlyCollections ?? []);
  const collectionChart = collections.map((c) => ({
    month: str(c.month ?? c.label), amount: num(c.amount ?? c.total ?? c.collected),
  }));
  const admissions = asList<Rec>(o.admissionsByMonth ?? []);
  const admissionChart = admissions.map((c) => ({ month: str(c.month ?? c.label), admissions: num(c.count ?? c.admissions) }));
  const feeSplit = [
    { name: "Collected", value: num(o.totalCollected ?? o.collections) },
    { name: "Outstanding", value: num(o.totalDues ?? o.dues) },
  ].filter((x) => x.value > 0);
  // Outstanding = unpaid balance (amount - paidAmount) of due/overdue
  // instalments only; /fees/dues already excludes future instalments.
  // Never sum `amount` here: that ignores partial payments.
  const duesTotal = (dues.data ?? []).reduce((s, d) => s + num(d.balance ?? d.dueAmount), 0);
  const newEnquiries = (enquiries.data ?? []).filter((e) => str(e.status).toUpperCase() === "NEW").length;
  const lowAttendance = asList<Rec>(attendanceSummary.data?.lowAttendance ?? []);

  return (
    <div>
      <PageHeader
        title={`Namaste, ${greetingName(user?.name ?? fallbackUserName)}`}
        description={`${membership?.institute?.name ?? fallbackInstituteName ?? "Your institute"} · ${role ? titleCase(role) : "Super Admin"} workspace${role === "PARENT" && children.length ? ` · ${children.map((c) => c.childName ?? "Child").join(" & ")}` : ""} · ${new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", timeZone: INSTITUTE_TIME_ZONE })}`}
        action={
          isAdmin || isReception ? (
            <>
              <Button variant="outline" asChild><Link href="/app/enquiries"><UserCheck /> Enquiries</Link></Button>
              <Button asChild><Link href="/app/fees"><Wallet /> Collect fees</Link></Button>
            </>
          ) : isTeacher ? (
            <Button asChild><Link href="/app/attendance"><CalendarCheck /> Mark attendance</Link></Button>
          ) : role === "STUDENT" ? (
            <Button asChild><Link href="/app/tests"><FileQuestion /> My tests</Link></Button>
          ) : role === "PARENT" ? (
            <Button asChild><Link href="/app/tests"><FileQuestion /> Child&apos;s tests</Link></Button>
          ) : undefined
        }
      />

      {overview.isError && isAdmin && !overview.data ? (
        <div className="mb-6"><ErrorState message={(overview.error as Error)?.message} onRetry={() => overview.refetch()} /></div>
      ) : null}

      {overview.isLoading && isAdmin ? <LoadingCards /> : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {isAdmin ? (
            <>
              <StatCard label="Total students" value={num(o.totalStudents ?? o.students) || "—"} icon={<GraduationCap />} sub="Current admissions" />
              <StatCard label="Collected" value={inr(num(o.totalCollected ?? o.collections))} icon={<IndianRupee />} sub="Fee collections" />
              <StatCard label="Outstanding dues" value={inr(o.totalDues !== undefined ? num(o.totalDues) : duesTotal)} icon={<Wallet />} sub={`${(dues.data ?? []).length} instalments due`} />
              <StatCard label="Attendance" value={(o.attendancePercent ?? o.attendancePercentage) !== undefined && (o.attendancePercent ?? o.attendancePercentage) !== null ? `${num(o.attendancePercent ?? o.attendancePercentage).toFixed(0)}%` : "No data yet"} icon={<CalendarCheck />} sub="Overall average" />
            </>
          ) : null}
          {isReception ? (
            <>
              <StatCard label="New enquiries" value={newEnquiries} icon={<UserCheck />} sub="Waiting for first call" />
              <StatCard label="Total enquiries" value={(enquiries.data ?? []).length} icon={<ClipboardList />} />
              <StatCard label="Instalments due" value={(dues.data ?? []).length} icon={<Wallet />} sub={inr(duesTotal) + " outstanding"} />
              <StatCard label="Classes today" value={(today.data ?? []).length} icon={<CalendarDays />} />
            </>
          ) : null}
          {isTeacher ? (
            <>
              <StatCard label="Classes today" value={(today.data ?? []).length} icon={<CalendarDays />} />
              <StatCard label="Low attendance" value={lowAttendance.length} icon={<CalendarCheck />} sub="Students below threshold" />
              <StatCard label="Announcements" value={(announcements.data ?? []).length} icon={<Megaphone />} />
              <StatCard label="Unread alerts" value={(notifications.data ?? []).filter((n) => !n.isRead && !n.readAt).length} icon={<Bell />} />
            </>
          ) : null}
          {isStudentOrParent ? (
            <>
              <StatCard label="Classes today" value={(today.data ?? []).length} icon={<CalendarDays />} />
              <StatCard label="Fees due" value={inr(duesTotal)} icon={<Wallet />} sub={`${(dues.data ?? []).length} instalments`} />
              <StatCard label={role === "PARENT" ? "Child's tests" : "Tests available"} value={(availableTests.data ?? []).length} icon={<FileQuestion />} />
              <StatCard label="Unread alerts" value={(notifications.data ?? []).filter((n) => !n.isRead && !n.readAt).length} icon={<Bell />} />
            </>
          ) : null}
          {!role && (user?.isSuperAdmin || isSuperAdmin) ? (
            <>
              <StatCard label="Platform" value="Super Admin" icon={<GraduationCap />} sub="Manage all institutes" />
              <div className="flex items-center"><Button asChild><Link href="/app/super-admin">Open super admin panel</Link></Button></div>
            </>
          ) : null}
        </div>
      )}

      {isAdmin && (collectionChart.length > 0 || admissionChart.length > 0 || feeSplit.length > 0) ? (
        <DashboardCharts collectionChart={collectionChart} admissionChart={admissionChart} feeSplit={feeSplit} />
      ) : null}

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>Today&apos;s classes</CardTitle>
            <Button variant="ghost" size="sm" asChild><Link href="/app/timetable">Full timetable</Link></Button>
          </CardHeader>
          <CardContent>
            {today.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p>
            : (today.data ?? []).length === 0 ? <EmptyState title="No classes today" description="Enjoy the break, or check the weekly timetable." />
            : (
              <ul className="divide-y">
                {(today.data ?? []).map((t, i) => (
                  <li key={str(t.id) || i} className="flex items-center justify-between gap-3 py-3">
                    <div>
                      <p className="text-sm font-semibold">{str((t.subject as Rec)?.name ?? t.subjectName) || "Class"}</p>
                      <p className="text-xs text-muted-foreground">
                        {str((t.batch as Rec)?.name ?? t.batchName)} · {str((t.teacher as Rec)?.name ?? t.teacherName)}
                        {t.room ? ` · ${roomLabel(str(t.room))}` : ""}
                      </p>
                    </div>
                    <Badge variant="secondary">{str(t.startTime)}–{str(t.endTime)}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>Latest announcements</CardTitle>
            <Button variant="ghost" size="sm" asChild><Link href="/app/announcements">View all</Link></Button>
          </CardHeader>
          <CardContent>
            {announcements.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p>
            : (announcements.data ?? []).length === 0 ? <EmptyState title="No announcements" />
            : (
              <ul className="divide-y">
                {(announcements.data ?? []).slice(0, 5).map((a, i) => (
                  <li key={str(a.id) || i} className="py-3">
                    <p className="text-sm font-semibold">{str(a.title)}</p>
                    <p className="line-clamp-2 text-sm text-muted-foreground">{str(a.body)}</p>
                    <p className="mt-1 text-xs text-muted-foreground">{fmtDateTime(str(a.createdAt))} · {titleCase(str(a.audience))}</p>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {(isAdmin || isReception) && (dues.data ?? []).length > 0 ? (
          <Card>
            <CardHeader className="flex-row items-center justify-between">
              <CardTitle>Fees needing attention</CardTitle>
              <Button variant="ghost" size="sm" asChild><Link href="/app/fees">Open fees</Link></Button>
            </CardHeader>
            <CardContent>
              <ul className="divide-y">
                {(dues.data ?? []).slice(0, 5).map((d, i) => (
                  <li key={str(d.id) || i} className="flex items-center justify-between gap-3 py-3">
                    <div>
                      <p className="text-sm font-semibold">{str(((d.student as Rec)?.user as Rec)?.name ?? (d.student as Rec)?.name ?? d.studentName) || "Student"}</p>
                      <p className="text-xs text-muted-foreground">Due {fmtDate(str(d.dueDate))}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold">{inr(num(d.balance))}</span>
                      <StatusBadge status={str(d.status)} />
                    </div>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        ) : null}

        {(isAdmin || isReception) ? (
          <Card>
            <CardHeader className="flex-row items-center justify-between">
              <CardTitle>
                Enquiry follow-ups
                {num(dueFollowUps.data?.overdueCount) > 0 ? (
                  <Badge variant="destructive" className="ml-2">{num(dueFollowUps.data?.overdueCount)} overdue</Badge>
                ) : null}
              </CardTitle>
              <Button variant="ghost" size="sm" asChild><Link href="/app/enquiries">Open enquiries</Link></Button>
            </CardHeader>
            <CardContent>
              {dueFollowUps.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p>
              : asList<Rec>(dueFollowUps.data?.enquiries ?? []).length === 0 ? (
                <EmptyState title="No follow-ups due" description="Enquiry follow-ups due today or overdue will appear here." />
              ) : (
                <ul className="divide-y">
                  {asList<Rec>(dueFollowUps.data?.enquiries ?? []).slice(0, 5).map((e, i) => (
                    <li key={str(e.id) || i} className="flex items-center justify-between gap-3 py-3">
                      <div>
                        <p className="text-sm font-semibold">{str(e.name)}</p>
                        <p className="text-xs text-muted-foreground">
                          {str(e.phone)}{e.assignedToName ? ` · ${str(e.assignedToName)}` : " · unassigned"}
                        </p>
                      </div>
                      <Badge variant={str(e.followUpAt).slice(0, 10) < new Date().toLocaleDateString("en-CA", { timeZone: INSTITUTE_TIME_ZONE }) ? "destructive" : "gold"}>
                        {fmtDate(str(e.followUpAt))}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        ) : null}

        {(isAdmin || isTeacher) && lowAttendance.length > 0 ? (
          <Card>
            <CardHeader className="flex-row items-center justify-between">
              <CardTitle>Low attendance</CardTitle>
              <Button variant="ghost" size="sm" asChild><Link href="/app/attendance">Open attendance</Link></Button>
            </CardHeader>
            <CardContent>
              <ul className="divide-y">
                {lowAttendance.slice(0, 5).map((s, i) => (
                  <li key={str(s.id ?? s.studentId) || i} className="flex items-center justify-between py-3">
                    <p className="text-sm font-semibold">{str(s.name ?? (s.student as Rec)?.name) || "Student"}</p>
                    <Badge variant="destructive">{num(s.percent ?? s.attendancePercent).toFixed(0)}%</Badge>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        ) : null}
      </div>
    </div>
  );
}

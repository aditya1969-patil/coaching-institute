"use client";
import * as React from "react";
import { toast } from "sonner";
import { CalendarCheck, Check, Clock, X } from "lucide-react";
import {
  EmptyState, ErrorState, Field, LoadingRows, PageHeader, SelectField, StatCard,
} from "@/components/common";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, asList } from "@/lib/api";
import { useApiMutation, useList, useOne } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { cn, fmtDate, initials, instituteCalendarDate } from "@/lib/utils";

type Status = "PRESENT" | "ABSENT" | "LATE";
interface Batch { id: string; name: string }
interface Enrollment { id?: string; studentId: string; student?: { id: string; name?: string; user?: { name: string; email: string } } }
interface RecordRow { studentId: string; status: Status; student?: { name?: string; user?: { name: string } } }
interface SessionRow { id: string; records?: RecordRow[] }

export default function AttendancePage() {
  const role = useRole();
  const canMark = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const [batchId, setBatchId] = React.useState("");
  const [date, setDate] = React.useState(instituteCalendarDate());
  const [overrides, setOverrides] = React.useState<{ key: string; values: Record<string, Status> }>({ key: "", values: {} });

  const batches = useList<Batch>(["batches"], "/batches", canMark || role === "RECEPTIONIST");
  const enrolled = useList<Enrollment>(["batches", batchId, "students"], `/batches/${batchId}/students`, Boolean(batchId));
  const existing = useList<SessionRow>(["attendance", batchId, date], `/attendance?batchId=${batchId}&date=${date}`, Boolean(batchId));
  const summary = useOne<Record<string, unknown>>(["attendance", "summary"], "/attendance/summary", canMark);

  const marksKey = `${batchId}|${date}`;
  // Only actually-marked students have a status. Previously everyone
  // defaulted to PRESENT (and saved records never loaded because the API
  // returns sessions with nested records), so unmarked looked marked.
  const marks = React.useMemo(() => {
    const next: Record<string, Status> = {};
    (existing.data ?? []).forEach((session) => {
      (session.records ?? []).forEach((r) => { if (r.studentId) next[r.studentId] = r.status; });
    });
    if (overrides.key === marksKey) Object.assign(next, overrides.values);
    return next;
  }, [existing.data, overrides, marksKey]);
  const setMarks = (values: Record<string, Status>) => setOverrides({ key: marksKey, values });

  const save = useApiMutation(
    () => api("/attendance", {
      body: {
        batchId, date,
        records: Object.entries(marks).filter(([id]) => id).map(([studentId, status]) => ({ studentId, status })),
      },
    }),
    { invalidate: [["attendance"]], success: "Attendance saved. Absent students and parents have been notified." },
  );

  const students = enrolled.data ?? [];
  const counts = {
    present: Object.values(marks).filter((s) => s === "PRESENT").length,
    absent: Object.values(marks).filter((s) => s === "ABSENT").length,
    late: Object.values(marks).filter((s) => s === "LATE").length,
  };
  const unmarked = students.filter((e) => !marks[e.studentId ?? e.student?.id ?? ""]).length;
  const isFuture = date > instituteCalendarDate();
  const batchSummary = asList<Record<string, unknown>>(summary.data?.batches ?? summary.data?.batchSummary ?? []);
  const low = asList<Record<string, unknown>>(summary.data?.lowAttendance ?? []);

  if (!canMark && role !== "RECEPTIONIST") {
    return <MyAttendance />;
  }

  return (
    <div>
      <PageHeader title="Attendance" description="Mark a batch in seconds. Absent alerts go to the student and parents instantly." />
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <StatCard label="Present" value={counts.present} icon={<Check />} />
        <StatCard label="Absent" value={counts.absent} icon={<X />} />
        <StatCard label="Late" value={counts.late} icon={<Clock />} />
      </div>

      <Card className="mb-6"><CardContent className="grid gap-4 p-5 sm:grid-cols-3">
        <Field label="Batch">
          <SelectField value={batchId} onChange={setBatchId} placeholder="Select batch"
            options={(batches.data ?? []).map((b) => ({ value: b.id, label: b.name }))} />
        </Field>
        <Field label="Date"><Input type="date" value={date} max={instituteCalendarDate()} onChange={(e) => setDate(e.target.value)} /></Field>
        <div className="flex items-end gap-2">
          <Button variant="outline" disabled={!batchId} onClick={() => {
            const next: Record<string, Status> = {};
            students.forEach((e) => { next[e.studentId ?? e.student?.id ?? ""] = "PRESENT"; });
            setMarks(next);
          }}>Mark all present</Button>
          {canMark ? (
            <Button loading={save.isPending} disabled={!batchId || students.length === 0 || unmarked > 0 || isFuture}
              onClick={() => {
                if (!batchId) return toast.error("Select a batch first");
                if (isFuture) return toast.error("Attendance cannot be marked for a future date");
                if (unmarked > 0) return toast.error(`${unmarked} student(s) not marked yet`);
                save.mutate(undefined as never);
              }}>
              <CalendarCheck /> Save attendance
            </Button>
          ) : null}
        </div>
      </CardContent></Card>

      {batchId && students.length > 0 && unmarked > 0 ? (
        <p className="mb-4 text-sm text-muted-foreground">{unmarked} of {students.length} students not marked yet — mark everyone (or use Mark all present) to save.</p>
      ) : null}
      {!batchId ? (
        <EmptyState title="Pick a batch to begin" description="Choose a batch and date above to mark or review attendance." />
      ) : enrolled.isLoading ? <LoadingRows />
      : enrolled.isError ? <ErrorState message={(enrolled.error as Error)?.message} onRetry={() => enrolled.refetch()} />
      : students.length === 0 ? (
        <EmptyState title="No students in this batch" description="Enrol students from the Batches page first." />
      ) : (
        <Card><CardContent className="p-0"><Table>
          <TableHeader><TableRow><TableHead>Student</TableHead><TableHead className="text-right">Status</TableHead></TableRow></TableHeader>
          <TableBody>
            {students.map((e) => {
              const sid = e.studentId ?? e.student?.id ?? "";
              const name = e.student?.user?.name ?? e.student?.name ?? "Student";
              const current = marks[sid];
              return (
                <TableRow key={e.id ?? sid}>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <Avatar className="h-9 w-9"><AvatarFallback>{initials(name)}</AvatarFallback></Avatar>
                      <span className="font-semibold">{name}</span>
                      {!current ? <Badge variant="secondary">Not marked</Badge> : null}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-1.5">
                      {(["PRESENT", "ABSENT", "LATE"] as Status[]).map((s) => (
                        <Button key={s} size="sm" disabled={!canMark}
                          variant={current === s ? (s === "ABSENT" ? "destructive" : s === "LATE" ? "gold" : "default") : "outline"}
                          onClick={() => setMarks({ ...marks, [sid]: s })}>
                          {s === "PRESENT" ? <Check /> : s === "ABSENT" ? <X /> : <Clock />}
                          {s.charAt(0) + s.slice(1).toLowerCase()}
                        </Button>
                      ))}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table></CardContent></Card>
      )}

      {(batchSummary.length > 0 || low.length > 0) ? (
        <div className="mt-6 grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader><CardTitle>Batch-wise attendance</CardTitle></CardHeader>
            <CardContent>
              {batchSummary.length === 0 ? <p className="text-sm text-muted-foreground">No summary yet.</p> : (
                <ul className="space-y-3">
                  {batchSummary.map((b, i) => {
                    const raw = b.percent ?? b.attendancePercent;
                    const pct = raw === null || raw === undefined ? null : Number(raw);
                    return (
                      <li key={i}>
                        <div className="mb-1 flex justify-between text-sm">
                          <span className="font-medium">{String(b.batchName ?? (b.batch as Record<string, unknown>)?.name ?? b.name ?? "Batch")}</span>
                          <span className="font-semibold">{pct === null ? "No data yet" : `${pct.toFixed(0)}%`}</span>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-secondary">
                          <div className={cn("h-full rounded-full", pct !== null && pct < 75 ? "bg-destructive" : "bg-primary")} style={{ width: `${pct === null ? 0 : Math.min(100, pct)}%` }} />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Low attendance — needs a call home</CardTitle></CardHeader>
            <CardContent>
              {low.length === 0 ? <p className="text-sm text-muted-foreground">Everyone is above the threshold.</p> : (
                <ul className="divide-y">
                  {low.map((s, i) => (
                    <li key={i} className="flex items-center justify-between py-2.5">
                      <span className="text-sm font-medium">{String(s.name ?? (s.student as Record<string, unknown>)?.name ?? "Student")}</span>
                      <Badge variant="destructive">{Number(s.percent ?? s.attendancePercent ?? 0).toFixed(0)}%</Badge>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      ) : null}
    </div>
  );
}

function MyAttendance() {
  const role = useRole();
  const isParent = role === "PARENT";
  const summary = useOne<Record<string, unknown>>(["attendance", "summary", "mine"], "/attendance/summary");
  const rows = asList<Record<string, unknown>>(summary.data?.records ?? []);
  const children = asList<Record<string, unknown>>(summary.data?.children ?? []);
  const pct = summary.data?.attendancePercent ?? summary.data?.percent;
  const multiChild = children.length > 1;
  return (
    <div>
      <PageHeader
        title={isParent ? "Your child's attendance" : "My attendance"}
        description={isParent ? "Attendance summary for your child at this institute." : "Your attendance summary for this institute."}
      />
      {multiChild ? (
        <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {children.map((c, i) => (
            <StatCard key={String(c.studentId ?? i)} label={String(c.name ?? "Child")}
              value={c.percentage === null || c.percentage === undefined ? "No data yet" : `${Number(c.percentage).toFixed(0)}% (${String(c.present ?? 0)}/${String(c.total ?? 0)})`}
              icon={<CalendarCheck />} />
          ))}
        </div>
      ) : (
        <div className="mb-6 grid gap-4 sm:grid-cols-3">
          <StatCard label="Attendance" value={pct === null || pct === undefined ? "No data yet" : `${Number(pct).toFixed(0)}%`} icon={<CalendarCheck />} />
        </div>
      )}
      {summary.isLoading ? <LoadingRows />
      : summary.isError ? <ErrorState message={(summary.error as Error)?.message} onRetry={() => summary.refetch()} />
      : rows.length === 0 ? <EmptyState title="No attendance records yet" description={isParent ? "Attendance appears here once the teacher marks your child's batch." : "Attendance appears here once your teacher marks the batch."} />
      : (
        <Card><CardContent className="p-5">
          <ul className="divide-y">
            {rows.map((r, i) => (
              <li key={String(r.id ?? i)} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                <span>
                  {r.date ? fmtDate(String(r.date)) : "Record"}
                  {(r.batch as Record<string, unknown>)?.name ? <span className="text-muted-foreground"> · {String((r.batch as Record<string, unknown>).name)}</span> : null}
                  {multiChild && r.name ? <span className="text-muted-foreground"> · {String(r.name)}</span> : null}
                </span>
                <Badge variant={r.status === "ABSENT" ? "destructive" : "secondary"}>{String(r.status ?? "")}</Badge>
              </li>
            ))}
          </ul>
        </CardContent></Card>
      )}
    </div>
  );
}

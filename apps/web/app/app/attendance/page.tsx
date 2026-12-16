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
import { cn, initials } from "@/lib/utils";

type Status = "PRESENT" | "ABSENT" | "LATE";
interface Batch { id: string; name: string }
interface Enrollment { id?: string; studentId: string; student?: { id: string; name?: string; user?: { name: string; email: string } } }
interface RecordRow { studentId: string; status: Status; student?: { name?: string; user?: { name: string } } }

export default function AttendancePage() {
  const role = useRole();
  const canMark = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const [batchId, setBatchId] = React.useState("");
  const [date, setDate] = React.useState(new Date().toISOString().slice(0, 10));
  const [overrides, setOverrides] = React.useState<{ key: string; values: Record<string, Status> }>({ key: "", values: {} });

  const batches = useList<Batch>(["batches"], "/batches", canMark || role === "RECEPTIONIST");
  const enrolled = useList<Enrollment>(["batches", batchId, "students"], `/batches/${batchId}/students`, Boolean(batchId));
  const existing = useList<RecordRow>(["attendance", batchId, date], `/attendance?batchId=${batchId}&date=${date}`, Boolean(batchId));
  const summary = useOne<Record<string, unknown>>(["attendance", "summary"], "/attendance/summary", canMark);

  const marksKey = `${batchId}|${date}`;
  const marks = React.useMemo(() => {
    const next: Record<string, Status> = {};
    (enrolled.data ?? []).forEach((e) => { next[e.studentId ?? e.student?.id ?? ""] = "PRESENT"; });
    (existing.data ?? []).forEach((r) => { if (r.studentId) next[r.studentId] = r.status; });
    if (overrides.key === marksKey) Object.assign(next, overrides.values);
    return next;
  }, [enrolled.data, existing.data, overrides, marksKey]);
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
        <Field label="Date"><Input type="date" value={date} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setDate(e.target.value)} /></Field>
        <div className="flex items-end gap-2">
          <Button variant="outline" disabled={!batchId} onClick={() => {
            const next: Record<string, Status> = {};
            students.forEach((e) => { next[e.studentId ?? e.student?.id ?? ""] = "PRESENT"; });
            setMarks(next);
          }}>Mark all present</Button>
          {canMark ? (
            <Button loading={save.isPending} disabled={!batchId || students.length === 0}
              onClick={() => {
                if (!batchId) return toast.error("Select a batch first");
                save.mutate(undefined as never);
              }}>
              <CalendarCheck /> Save attendance
            </Button>
          ) : null}
        </div>
      </CardContent></Card>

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
              const current = marks[sid] ?? "PRESENT";
              return (
                <TableRow key={e.id ?? sid}>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <Avatar className="h-9 w-9"><AvatarFallback>{initials(name)}</AvatarFallback></Avatar>
                      <span className="font-semibold">{name}</span>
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
                    const pct = Number(b.percent ?? b.attendancePercent ?? 0);
                    return (
                      <li key={i}>
                        <div className="mb-1 flex justify-between text-sm">
                          <span className="font-medium">{String(b.batchName ?? (b.batch as Record<string, unknown>)?.name ?? b.name ?? "Batch")}</span>
                          <span className="font-semibold">{pct.toFixed(0)}%</span>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-secondary">
                          <div className={cn("h-full rounded-full", pct < 75 ? "bg-destructive" : "bg-primary")} style={{ width: `${Math.min(100, pct)}%` }} />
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
  const summary = useOne<Record<string, unknown>>(["attendance", "summary", "mine"], "/attendance/summary");
  const rows = asList<Record<string, unknown>>(summary.data?.records ?? summary.data?.lowAttendance ?? []);
  const pct = summary.data?.attendancePercent ?? summary.data?.percent;
  return (
    <div>
      <PageHeader title="My attendance" description="Your attendance summary for this institute." />
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <StatCard label="Attendance" value={pct !== undefined ? `${Number(pct).toFixed(0)}%` : "—"} icon={<CalendarCheck />} />
      </div>
      {summary.isLoading ? <LoadingRows />
      : summary.isError ? <ErrorState message={(summary.error as Error)?.message} onRetry={() => summary.refetch()} />
      : rows.length === 0 ? <EmptyState title="No attendance records yet" description="Attendance appears here once your teacher marks the batch." />
      : (
        <Card><CardContent className="p-5">
          <ul className="divide-y">
            {rows.map((r, i) => (
              <li key={i} className="flex justify-between py-2.5 text-sm">
                <span>{String(r.name ?? r.date ?? "Record")}</span>
                <Badge variant="secondary">{String(r.status ?? `${Number(r.percent ?? 0).toFixed(0)}%`)}</Badge>
              </li>
            ))}
          </ul>
        </CardContent></Card>
      )}
    </div>
  );
}

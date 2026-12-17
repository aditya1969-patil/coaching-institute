"use client";
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Clock, Layers, Pencil, Plus, Trash2, UserMinus, UserPlus, Users } from "lucide-react";
import {
  ConfirmDialog, EmptyState, ErrorState, Field, LoadingCards, PageHeader, SearchInput, SelectField, SortSelect,
} from "@/components/common";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { deleteWithUndo, useApiMutation, useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { DAYS_SHORT, initials, roomLabel, titleCase } from "@/lib/utils";

interface Batch {
  id: string; name: string; courseId: string; course?: { name: string }; teacherId?: string | null;
  teacher?: { name: string } | null; capacity?: number | null; room?: string | null; mode?: string | null;
  days?: number[] | string[]; startTime?: string | null; endTime?: string | null;
  _count?: { enrollments?: number; students?: number }; studentCount?: number;
}
interface Course { id: string; name: string }
interface Member { id: string; userId?: string; role: string; user?: { id: string; name: string; email: string }; name?: string; email?: string }
interface Student { id: string; name?: string; email?: string; user?: { name: string; email: string } }
interface Enrollment { id?: string; studentId: string; student?: { id: string; name?: string; user?: { name: string; email: string } } }

export default function BatchesPage() {
  const role = useRole();
  const canWrite = role === "OWNER" || role === "ADMIN";
  const [dialog, setDialog] = React.useState<Batch | "new" | null>(null);
  const [manage, setManage] = React.useState<Batch | null>(null);
  const [search, setSearch] = React.useState("");
  const [courseId, setCourseId] = React.useState("ALL");
  const [mode, setMode] = React.useState("ALL");
  const [sort, setSort] = React.useState("createdAt:asc");
  const listParams = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(courseId !== "ALL" ? { courseId } : {}),
    ...(mode !== "ALL" ? { mode } : {}),
    sort,
  });
  const batches = useList<Batch>(["batches", search, courseId, mode, sort], `/batches?${listParams.toString()}`);
  const courses = useList<Course>(["courses"], "/courses");
  const teachers = useList<Member>(["members", "TEACHER"], "/members?role=TEACHER", canWrite);

  return (
    <div>
      <PageHeader title="Batches" description="Class batches with capacity, room, mode and weekly days."
        action={canWrite ? <Button onClick={() => setDialog("new")}><Plus /> New batch</Button> : undefined} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search batch, course or room…" />
        <div className="w-48">
          <SelectField value={courseId} onChange={setCourseId} placeholder="All courses"
            options={[{ value: "ALL", label: "All courses" }, ...(courses.data ?? []).map((c) => ({ value: c.id, label: c.name }))]} />
        </div>
        <div className="w-40">
          <SelectField value={mode} onChange={setMode} placeholder="All modes"
            options={[{ value: "ALL", label: "All modes" }, ...["OFFLINE", "ONLINE", "HYBRID"].map((m) => ({ value: m, label: titleCase(m) }))]} />
        </div>
        <div className="w-44">
          <SortSelect value={sort} onChange={setSort} options={[
            { value: "createdAt:asc", label: "Oldest first" },
            { value: "name:asc", label: "Name A–Z" },
            { value: "name:desc", label: "Name Z–A" },
            { value: "startTime:asc", label: "Start time" },
          ]} />
        </div>
        <Badge variant="secondary">{(batches.data ?? []).length} batches</Badge>
      </div>
      {batches.isLoading ? <LoadingCards />
      : batches.isError ? <ErrorState message={(batches.error as Error)?.message} onRetry={() => batches.refetch()} />
      : (batches.data ?? []).length === 0 ? (
        <EmptyState title={search || courseId !== "ALL" || mode !== "ALL" ? "No batches match" : "No batches yet"} description="Create a batch for a course, then enrol students into it."
          action={canWrite ? <Button onClick={() => setDialog("new")}><Plus /> New batch</Button> : undefined} />
      ) : (
        <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {(batches.data ?? []).map((b) => {
            const count = b.studentCount ?? b._count?.enrollments ?? b._count?.students;
            return (
              <Card key={b.id}>
                <CardHeader>
                  <div className="flex items-start justify-between">
                    <div className="flex items-center gap-3">
                      <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-secondary text-primary"><Layers className="h-6 w-6" /></span>
                      <div>
                        <CardTitle>{b.name}</CardTitle>
                        <p className="mt-0.5 text-xs text-muted-foreground">{b.course?.name ?? ""}{b.teacher?.name ? ` · ${b.teacher.name}` : ""}</p>
                      </div>
                    </div>
                    {canWrite ? <Button size="sm" variant="ghost" onClick={() => setDialog(b)} aria-label="Edit batch"><Pencil /></Button> : null}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  <div className="flex flex-wrap gap-1.5">
                    {b.mode ? <Badge variant="secondary">{titleCase(b.mode)}</Badge> : null}
                    {b.room ? <Badge variant="outline">{roomLabel(b.room)}</Badge> : null}
                    {count !== undefined ? <Badge variant="outline"><Users className="mr-1 h-3 w-3" /> {count}{b.capacity ? ` / ${b.capacity}` : ""}</Badge> : null}
                  </div>
                  {(b.days ?? []).length > 0 ? (
                    <p className="flex flex-wrap gap-1">
                      {(b.days ?? []).map((d, i) => (
                        <Badge key={i} variant="secondary">{typeof d === "number" ? DAYS_SHORT[d] : titleCase(String(d)).slice(0, 3)}</Badge>
                      ))}
                    </p>
                  ) : null}
                  {b.startTime ? <p className="flex items-center gap-1.5 text-muted-foreground"><Clock className="h-4 w-4" /> {b.startTime} – {b.endTime}</p> : null}
                  {b.capacity && count !== undefined ? (
                    <div className="h-2 overflow-hidden rounded-full bg-secondary">
                      <div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(100, (count / b.capacity) * 100)}%` }} />
                    </div>
                  ) : null}
                  <Button variant="outline" className="w-full" onClick={() => setManage(b)}>
                    <Users /> Students in batch
                  </Button>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
      {dialog ? (
        <BatchDialog batch={dialog === "new" ? null : dialog} courses={courses.data ?? []}
          teachers={teachers.data ?? []} onClose={() => setDialog(null)} />
      ) : null}
      {manage ? <ManageStudents batch={manage} canWrite={canWrite} onClose={() => setManage(null)} /> : null}
    </div>
  );
}

function BatchDialog({ batch, courses, teachers, onClose }: {
  batch: Batch | null; courses: Course[]; teachers: Member[]; onClose: () => void;
}) {
  const qc = useQueryClient();
  const [form, setForm] = React.useState({
    name: batch?.name ?? "", courseId: batch?.courseId ?? "", teacherId: batch?.teacherId ?? "",
    capacity: batch?.capacity ? String(batch.capacity) : "40", room: batch?.room ?? "",
    mode: batch?.mode ?? "OFFLINE", startTime: batch?.startTime ?? "17:00", endTime: batch?.endTime ?? "19:00",
  });
  const [days, setDays] = React.useState<number[]>(
    (batch?.days ?? [1, 3, 5]).map((d) => (typeof d === "number" ? d : DAYS_SHORT.indexOf(String(d).slice(0, 3)))).filter((d) => d >= 0),
  );
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const save = useApiMutation(
    () => {
      const body = {
        name: form.name, courseId: form.courseId, teacherId: form.teacherId || undefined,
        capacity: Number(form.capacity) || undefined, room: form.room || undefined, mode: form.mode,
        days, startTime: form.startTime, endTime: form.endTime,
      };
      return batch ? api<{ timetableWarnings?: string[] }>(`/batches/${batch.id}`, { method: "PATCH", body }) : api<{ timetableWarnings?: string[] }>("/batches", { body });
    },
    { invalidate: [["batches"], ["timetable"]], success: batch ? "Batch updated" : "Batch created",
      onSuccess: (data: { timetableWarnings?: string[] }) => {
        (data?.timetableWarnings ?? []).forEach((w) => toast.warning(w));
        onClose();
      } },
  );
  return (
    <>
      <Dialog open onOpenChange={(o) => !o && onClose()}>
        <DialogContent className="max-w-xl">
          <DialogHeader><DialogTitle>{batch ? "Edit batch" : "New batch"}</DialogTitle></DialogHeader>
          <form method="post" className="space-y-4" onSubmit={(e) => {
            e.preventDefault();
            if (form.name.trim().length < 2) return toast.error("Enter the batch name");
            if (!form.courseId) return toast.error("Select a course");
            if (days.length === 0) return toast.error("Pick at least one day");
            save.mutate(undefined as never);
          }}>
            <Field label="Batch name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. JEE-12 Morning" required /></Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Course">
                <SelectField value={form.courseId} onChange={(v) => setForm({ ...form, courseId: v })} placeholder="Select course"
                  options={courses.map((c) => ({ value: c.id, label: c.name }))} />
              </Field>
              <Field label="Class teacher (optional)">
                <SelectField value={form.teacherId} onChange={(v) => setForm({ ...form, teacherId: v })} placeholder="Select teacher"
                  options={teachers.map((t) => ({ value: t.user?.id ?? t.userId ?? t.id, label: t.user?.name ?? t.name ?? t.email ?? "Teacher" }))} />
              </Field>
              <Field label="Capacity"><Input type="number" min={1} value={form.capacity} onChange={(e) => setForm({ ...form, capacity: e.target.value })} /></Field>
              <Field label="Room"><Input value={form.room} onChange={(e) => setForm({ ...form, room: e.target.value })} placeholder="e.g. A-2" /></Field>
              <Field label="Mode">
                <SelectField value={form.mode} onChange={(v) => setForm({ ...form, mode: v })}
                  options={["OFFLINE", "ONLINE", "HYBRID"].map((m) => ({ value: m, label: titleCase(m) }))} />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Starts"><Input type="time" value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} /></Field>
                <Field label="Ends"><Input type="time" value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} /></Field>
              </div>
            </div>
            <Field label="Days">
              <div className="flex flex-wrap gap-2">
                {DAYS_SHORT.map((d, i) => (
                  <Button key={d} type="button" size="sm" variant={days.includes(i) ? "default" : "outline"}
                    onClick={() => setDays(days.includes(i) ? days.filter((x) => x !== i) : [...days, i].sort())}>
                    {d}
                  </Button>
                ))}
              </div>
            </Field>
            <DialogFooter>
              {batch ? <Button type="button" variant="destructive" className="sm:mr-auto" onClick={() => setConfirmDelete(true)}><Trash2 /> Delete</Button> : null}
              <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
              <Button type="submit" loading={save.isPending}>{batch ? "Save changes" : "Create batch"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={confirmDelete} onOpenChange={setConfirmDelete}
        title={`Delete batch ${batch?.name ?? ""}?`} description="You will get an Undo option for a few seconds."
        onConfirm={() => {
          if (!batch) return;
          setConfirmDelete(false); onClose();
          deleteWithUndo({ label: `Batch (${batch.name})`, qc, invalidate: [["batches"]],
            onConfirm: () => api(`/batches/${batch.id}`, { method: "DELETE" }) });
        }} />
    </>
  );
}

function ManageStudents({ batch, canWrite, onClose }: { batch: Batch; canWrite: boolean; onClose: () => void }) {
  const [search, setSearch] = React.useState("");
  const enrolled = useList<Enrollment>(["batches", batch.id, "students"], `/batches/${batch.id}/students`);
  const all = useList<Student>(["students", "picker", search], `/students${search ? `?search=${encodeURIComponent(search)}` : ""}`, canWrite);
  const enrolledIds = new Set((enrolled.data ?? []).map((e) => e.studentId ?? e.student?.id));
  const add = useApiMutation(
    (studentId: string) => api(`/batches/${batch.id}/students`, { body: { studentId } }),
    { invalidate: [["batches"]], success: "Student enrolled" },
  );
  const remove = useApiMutation(
    (studentId: string) => api(`/batches/${batch.id}/students/${studentId}`, { method: "DELETE" }),
    { invalidate: [["batches"]], success: "Student removed from batch" },
  );
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader><DialogTitle>Students — {batch.name}</DialogTitle></DialogHeader>
        <div className="space-y-5">
          <div>
            <p className="mb-2 text-sm font-semibold">Enrolled ({(enrolled.data ?? []).length})</p>
            {enrolled.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p>
            : (enrolled.data ?? []).length === 0 ? <p className="text-sm text-muted-foreground">No students enrolled yet.</p>
            : (
              <ul className="max-h-56 space-y-1 overflow-y-auto">
                {(enrolled.data ?? []).map((e) => {
                  const sid = e.studentId ?? e.student?.id ?? "";
                  const name = e.student?.user?.name ?? e.student?.name ?? "Student";
                  return (
                    <li key={e.id ?? sid} className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-secondary/60">
                      <Avatar className="h-8 w-8"><AvatarFallback>{initials(name)}</AvatarFallback></Avatar>
                      <span className="flex-1 text-sm font-medium">{name}</span>
                      {canWrite ? (
                        <Button size="sm" variant="ghost" loading={remove.isPending} onClick={() => remove.mutate(sid)}>
                          <UserMinus className="text-destructive" /> Remove
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {canWrite ? (
            <div>
              <p className="mb-2 text-sm font-semibold">Add a student</p>
              <SearchInput value={search} onChange={setSearch} />
              <ul className="mt-2 max-h-56 space-y-1 overflow-y-auto">
                {(all.data ?? []).filter((s) => !enrolledIds.has(s.id)).slice(0, 20).map((s) => (
                  <li key={s.id} className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-secondary/60">
                    <Avatar className="h-8 w-8"><AvatarFallback>{initials(s.user?.name ?? s.name)}</AvatarFallback></Avatar>
                    <span className="flex-1">
                      <span className="block text-sm font-medium">{s.user?.name ?? s.name}</span>
                      <span className="block text-xs text-muted-foreground">{s.user?.email ?? s.email}</span>
                    </span>
                    <Button size="sm" variant="secondary" loading={add.isPending} onClick={() => add.mutate(s.id)}>
                      <UserPlus /> Enrol
                    </Button>
                  </li>
                ))}
                {(all.data ?? []).filter((s) => !enrolledIds.has(s.id)).length === 0 ? (
                  <p className="py-2 text-sm text-muted-foreground">No other students to add.</p>
                ) : null}
              </ul>
            </div>
          ) : null}
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>Done</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

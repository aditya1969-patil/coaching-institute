"use client";
import * as React from "react";
import { toast } from "sonner";
import { CalendarDays, Pencil, Plus, Trash2 } from "lucide-react";
import {
  ConfirmDialog, EmptyState, ErrorState, Field, LoadingRows, PageHeader, SearchInput,
  SelectField,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api, ApiError } from "@/lib/api";
import { useApiMutation, useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { cn, DAYS, DAYS_SHORT, instituteDayOfWeek, roomLabel } from "@/lib/utils";

interface Slot {
  id: string; batchId: string; subjectId: string; teacherId?: string | null; room?: string | null;
  dayOfWeek: number; startTime: string; endTime: string;
  batch?: { name: string }; subject?: { name: string } | null; teacher?: { name: string } | null; teacherName?: string | null;
}
interface Batch { id: string; name: string; courseId: string }
interface Subject { id: string; name: string; courseId: string }
interface Member { id: string; userId?: string; user?: { id: string; name: string; email: string }; name?: string; email?: string }

export default function TimetablePage() {
  const role = useRole();
  const canWrite = role === "OWNER" || role === "ADMIN";
  const [batchFilter, setBatchFilter] = React.useState<string | null>(null);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<Slot | null>(null);
  const [deleting, setDeleting] = React.useState<Slot | null>(null);
  const [search, setSearch] = React.useState("");
  const [dayFilter, setDayFilter] = React.useState("ALL");
  const todayIdx = instituteDayOfWeek();

  const batches = useList<Batch>(["batches"], "/batches");
  // PR7 item 7: scoped roles (teacher/student/parent) default to their own
  // first batch instead of "All batches". Backend already scopes the list.
  const scopedRole = role === "TEACHER" || role === "STUDENT" || role === "PARENT";
  const effectiveFilter = batchFilter ?? (scopedRole ? (batches.data?.[0]?.id ?? "ALL") : "ALL");
  const slotParams = new URLSearchParams({
    ...(effectiveFilter !== "ALL" ? { batchId: effectiveFilter } : {}),
    ...(search ? { search } : {}),
    ...(dayFilter !== "ALL" ? { dayOfWeek: dayFilter } : {}),
  });
  const slots = useList<Slot>(
    ["timetable", effectiveFilter, search, dayFilter],
    `/timetable?${slotParams.toString()}`,
  );
  const subjects = useList<Subject>(["subjects", "all"], "/subjects");
  const teachers = useList<Member>(["members", "TEACHER"], "/members?role=TEACHER", canWrite);

  const remove = useApiMutation(
    (id: string) => api(`/timetable/${id}`, { method: "DELETE" }),
    { invalidate: [["timetable"]], success: "Slot removed", onSuccess: () => setDeleting(null) },
  );

  const byDay = DAYS.map((_, d) =>
    (slots.data ?? []).filter((s) => s.dayOfWeek === d).sort((a, b) => a.startTime.localeCompare(b.startTime)));

  return (
    <div>
      <PageHeader title="Timetable" description={role === "PARENT" ? "Your child's weekly class schedule." : role === "STUDENT" ? "Your weekly class schedule." : "Weekly schedule. Teacher, room and batch clashes are blocked automatically."}
        action={canWrite ? <Button onClick={() => setCreateOpen(true)}><Plus /> Add slot</Button> : undefined} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search subject, batch, room…" />
        <div className="w-64">
          <SelectField value={effectiveFilter} onChange={setBatchFilter} placeholder={scopedRole ? "All my batches" : "All batches"}
            options={[{ value: "ALL", label: scopedRole ? "All my batches" : "All batches" }, ...(batches.data ?? []).map((b) => ({ value: b.id, label: b.name }))]} />
        </div>
        <div className="w-44">
          <SelectField value={dayFilter} onChange={setDayFilter} placeholder="All days"
            options={[{ value: "ALL", label: "All days" }, ...DAYS.map((d, i) => ({ value: String(i), label: d }))]} />
        </div>
        <Badge variant="secondary">{(slots.data ?? []).length} slots</Badge>
      </div>

      {slots.isLoading ? <LoadingRows />
      : slots.isError ? <ErrorState message={(slots.error as Error)?.message} onRetry={() => slots.refetch()} />
      : (slots.data ?? []).length === 0 ? (
        <EmptyState title="No timetable slots" description={canWrite ? "Add weekly slots for each batch; clashes will be rejected with a clear message." : "No classes are scheduled for this batch yet."}
          action={canWrite ? <Button onClick={() => setCreateOpen(true)}><Plus /> Add slot</Button> : undefined} />
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4 2xl:grid-cols-7">
          {DAYS.map((day, d) => (
            <div key={day} className={cn("rounded-xl border p-3", d === todayIdx ? "border-gold bg-accent/40" : "bg-card")}>
              <p className="mb-3 flex items-center justify-between text-sm font-bold">
                {DAYS_SHORT[d]}
                {d === todayIdx ? <Badge variant="gold">Today</Badge> : <span className="text-xs font-normal text-muted-foreground">{byDay[d].length}</span>}
              </p>
              <div className="space-y-2.5">
                {byDay[d].length === 0 ? <p className="text-xs text-muted-foreground">No classes</p> : byDay[d].map((s) => (
                  <div key={s.id} className="group rounded-lg border-l-4 border-primary bg-secondary/60 p-2.5">
                    <p className="text-sm font-semibold leading-tight">{s.subject?.name ?? s.batch?.name ?? "Class"}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{s.batch?.name ?? ""}</p>
                    <p className="text-xs text-muted-foreground">{s.startTime}–{s.endTime}{s.room ? ` · ${roomLabel(s.room)}` : ""}</p>
                    {(s.teacher?.name ?? s.teacherName) ? <p className="text-xs text-muted-foreground">{s.teacher?.name ?? s.teacherName}</p> : null}
                    {canWrite ? (
                      <div className="mt-1 flex gap-1">
                        <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => setEditing(s)}>
                          <Pencil className="h-3.5 w-3.5" /> Edit
                        </Button>
                        <Button size="sm" variant="ghost" className="h-7 px-2 text-destructive" onClick={() => setDeleting(s)}>
                          <Trash2 className="h-3.5 w-3.5" /> Remove
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      <p className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
        <CalendarDays className="h-4 w-4" /> {canWrite ? "Only Owner/Admin can change the timetable." : "This timetable is set by your institute. Contact the office if a class time looks wrong."}
      </p>

      <CreateSlotDialog open={createOpen} onOpenChange={setCreateOpen}
        batches={batches.data ?? []} subjects={subjects.data ?? []} teachers={teachers.data ?? []} />
      {editing ? (
        <CreateSlotDialog open slot={editing} onOpenChange={(o) => !o && setEditing(null)}
          batches={batches.data ?? []} subjects={subjects.data ?? []} teachers={teachers.data ?? []} />
      ) : null}
      <ConfirmDialog open={Boolean(deleting)} onOpenChange={(o) => !o && setDeleting(null)}
        title="Remove this timetable slot?"
        description={`${deleting?.subject?.name ?? "Class"} · ${deleting ? DAYS[deleting.dayOfWeek] : ""} ${deleting?.startTime ?? ""}–${deleting?.endTime ?? ""}`}
        confirmLabel="Remove slot" loading={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting.id)} />
    </div>
  );
}

function CreateSlotDialog({ open, onOpenChange, batches, subjects, teachers, slot }: {
  open: boolean; onOpenChange: (o: boolean) => void;
  batches: Batch[]; subjects: Subject[]; teachers: Member[]; slot?: Slot;
}) {
  const [form, setForm] = React.useState(slot ? {
    batchId: slot.batchId, subjectId: slot.subjectId, teacherId: slot.teacherId ?? "",
    room: slot.room ?? "", dayOfWeek: String(slot.dayOfWeek),
    startTime: slot.startTime, endTime: slot.endTime,
  } : { batchId: "", subjectId: "", teacherId: "", room: "", dayOfWeek: "1", startTime: "17:00", endTime: "18:00" });
  const batch = batches.find((b) => b.id === form.batchId);
  const courseSubjects = subjects.filter((s) => !batch || s.courseId === batch.courseId);
  const create = useApiMutation(
    () => api(slot ? `/timetable/${slot.id}` : "/timetable", {
      method: slot ? "PATCH" : "POST",
      body: {
        batchId: form.batchId, subjectId: form.subjectId,
        teacherId: form.teacherId || undefined, room: form.room || undefined,
        dayOfWeek: Number(form.dayOfWeek), startTime: form.startTime, endTime: form.endTime,
      },
    }),
    {
      invalidate: [["timetable"]],
      success: slot ? "Timetable slot updated" : "Timetable slot added", silentError: true,
      onSuccess: () => onOpenChange(false),
    },
  );

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.batchId) return toast.error("Select a batch");
    if (!form.subjectId) return toast.error("Select a subject");
    if (form.endTime <= form.startTime) return toast.error("End time must be after start time");
    try {
      await create.mutateAsync(undefined as never);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        toast.error(`Clash detected: ${err.message}`);
      } else {
        toast.error(err instanceof ApiError ? err.message : slot ? "Could not update the slot" : "Could not add the slot");
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{slot ? "Edit timetable slot" : "Add timetable slot"}</DialogTitle>
          <DialogDescription>If the teacher, room or batch is busy at that time, you will see exactly what clashes.</DialogDescription>
        </DialogHeader>
        <form method="post" className="space-y-4" onSubmit={submit}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Batch">
              <SelectField value={form.batchId} placeholder="Select batch"
                onChange={(v) => setForm({ ...form, batchId: v, subjectId: "" })}
                options={batches.map((b) => ({ value: b.id, label: b.name }))} />
            </Field>
            <Field label="Subject">
              <SelectField value={form.subjectId} placeholder="Select subject"
                onChange={(v) => setForm({ ...form, subjectId: v })}
                options={courseSubjects.map((s) => ({ value: s.id, label: s.name }))} />
            </Field>
            <Field label="Teacher">
              <SelectField value={form.teacherId} placeholder="Select teacher"
                onChange={(v) => setForm({ ...form, teacherId: v })}
                options={teachers.map((t) => ({ value: t.user?.id ?? t.userId ?? t.id, label: t.user?.name ?? t.name ?? t.email ?? "Teacher" }))} />
            </Field>
            <Field label="Room"><Input value={form.room} onChange={(e) => setForm({ ...form, room: e.target.value })} placeholder="e.g. A-2" /></Field>
            <Field label="Day">
              <SelectField value={form.dayOfWeek} onChange={(v) => setForm({ ...form, dayOfWeek: v })}
                options={DAYS.map((d, i) => ({ value: String(i), label: d }))} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Starts"><Input type="time" value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} /></Field>
              <Field label="Ends"><Input type="time" value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} /></Field>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={create.isPending}>{slot ? "Save changes" : "Add slot"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

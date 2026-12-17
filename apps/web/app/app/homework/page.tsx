"use client";
import * as React from "react";
import { toast } from "sonner";
import { ClipboardList, ExternalLink, Pencil, Plus, Send, Trash2, Upload } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ConfirmDialog, EmptyState, ErrorState, Field, LoadingCards, PageHeader, SearchInput,
  SelectField, SortSelect, StatusBadge, FileOpenButton } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, asList } from "@/lib/api";
import { deleteWithUndo, useApiMutation, useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { ALL_CHILDREN, ChildSwitcher, useParentChildren } from "@/components/child-switcher";
import { fmtDate, instituteCalendarDate } from "@/lib/utils";

interface Submission {
  id: string; studentId?: string; text?: string | null; fileUrl?: string | null; marks?: number | null;
  feedback?: string | null; status?: string; student?: { name?: string; user?: { name: string } }; studentName?: string;
}
interface Homework {
  id: string; title: string; description?: string | null; dueDate?: string | null; dueAt?: string | null;
  batch?: { id?: string; name: string } | null; batchId?: string | null;
  subject?: { id: string; name: string; courseId?: string } | null; subjectId?: string | null;
  maxMarks?: number | null;
  submissions?: Submission[]; mySubmission?: Submission | null;
}
interface Batch { id: string; name: string; courseId?: string; course?: { id: string; name: string } }
interface Subject { id: string; name: string; courseId?: string; course?: { id: string; name: string } }

function marksLabel(marks: number, maxMarks?: number | null) {
  if (!maxMarks) return `${marks} marks`;
  return `${marks}/${maxMarks} marks (${Math.round((marks / maxMarks) * 100)}%)`;
}

export default function HomeworkPage() {
  const role = useRole();
  const isTeacher = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const isStudent = role === "STUDENT";
  const isParent = role === "PARENT";
  const [childId, setChildId] = React.useState(ALL_CHILDREN);
  const { children } = useParentChildren();
  const childRows = useList<{ id: string; batches?: { id: string }[] }>(["students", "children"], "/students", isParent);
  const qc = useQueryClient();
  const [createOpen, setCreateOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<Homework | null>(null);
  const [deleting, setDeleting] = React.useState<Homework | null>(null);
  const [search, setSearch] = React.useState("");
  const [batchFilter, setBatchFilter] = React.useState("ALL");
  const [statusFilter, setStatusFilter] = React.useState("ALL");
  const [sort, setSort] = React.useState("createdAt:desc");
  const [submitting, setSubmitting] = React.useState<Homework | null>(null);
  const [grading, setGrading] = React.useState<{ hw: Homework; sub: Submission } | null>(null);

  const listParams = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(batchFilter !== "ALL" ? { batchId: batchFilter } : {}),
    ...(statusFilter !== "ALL" ? { status: statusFilter } : {}),
    sort,
  });
  const homework = useList<Homework>(
    ["homework", search, batchFilter, statusFilter, sort],
    `/homework?${listParams.toString()}`,
  );
  const batches = useList<Batch>(["batches"], "/batches", isTeacher);

  return (
    <div>
      <PageHeader title="Homework" description={isStudent ? "Submit your homework and see marks and feedback." : isParent ? "Your child's homework, submissions, marks and teacher feedback." : "Assign homework, review submissions and grade them."}
        action={isTeacher ? <Button onClick={() => setCreateOpen(true)}><Plus /> Assign homework</Button> : undefined} />
      {isParent ? <div className="mb-4"><ChildSwitcher value={childId} onChange={setChildId} kids={children} /></div> : null}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search homework…" />
        {isTeacher ? (
          <div className="w-48">
            <SelectField value={batchFilter} onChange={setBatchFilter} placeholder="All batches"
              options={[{ value: "ALL", label: "All batches" }, ...(batches.data ?? []).map((b) => ({ value: b.id, label: b.name }))]} />
          </div>
        ) : null}
        <div className="w-40">
          <SelectField value={statusFilter} onChange={setStatusFilter} placeholder="All homework"
            options={[{ value: "ALL", label: "All homework" }, { value: "OPEN", label: "Open" }, { value: "PAST_DUE", label: "Past due" }]} />
        </div>
        <div className="w-44">
          <SortSelect value={sort} onChange={setSort} options={[
            { value: "createdAt:desc", label: "Newest first" },
            { value: "dueAt:asc", label: "Due soonest" },
            { value: "dueAt:desc", label: "Due latest" },
            { value: "title:asc", label: "Title A–Z" },
          ]} />
        </div>
        <Badge variant="secondary">{(homework.data ?? []).length} homework</Badge>
      </div>
      {homework.isLoading ? <LoadingCards />
      : homework.isError ? <ErrorState message={(homework.error as Error)?.message} onRetry={() => homework.refetch()} />
      : (homework.data ?? []).length === 0 ? (
        <EmptyState title="No homework yet"
          description={isStudent ? "Your teacher has not assigned homework yet." : isParent ? "No homework has been assigned to your child's batch yet." : "Assign the first homework to a batch."}
          action={isTeacher ? <Button onClick={() => setCreateOpen(true)}><Plus /> Assign homework</Button> : undefined} />
      ) : (
        <div className="grid gap-5 lg:grid-cols-2">
          {(homework.data ?? []).filter((hw) => {
            if (!isParent || childId === ALL_CHILDREN) return true;
            const batchIds = (childRows.data ?? []).find((c) => c.id === childId)?.batches?.map((b) => b.id) ?? [];
            return !hw.batchId || batchIds.includes(hw.batchId) || (hw.submissions ?? []).some((s) => s.studentId === childId);
          }).map((hw) => {
            const subs = asList<Submission>(hw.submissions ?? []);
            const mine = hw.mySubmission ?? subs[0];
            const due = hw.dueAt ?? hw.dueDate;
            const overdue = due ? due.slice(0, 10) < instituteCalendarDate() : false;
            return (
              <Card key={hw.id}>
                <CardHeader>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-secondary text-primary"><ClipboardList className="h-6 w-6" /></span>
                      <div>
                        <CardTitle className="text-base">{hw.title}</CardTitle>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {[hw.subject?.name, hw.batch?.name].filter(Boolean).join(" · ")}
                          {due ? ` · Due ${fmtDate(due)}` : ""}
                          {hw.maxMarks ? ` · Max ${hw.maxMarks} marks` : ""}
                        </p>
                      </div>
                    </div>
                    <span className="flex items-center gap-1">
                      {overdue ? <Badge variant="destructive">Past due</Badge> : null}
                      {isTeacher ? (
                        <>
                          <Button size="sm" variant="ghost" aria-label="Edit homework" onClick={() => setEditing(hw)}><Pencil /></Button>
                          <Button size="sm" variant="ghost" aria-label="Delete homework" onClick={() => setDeleting(hw)}>
                            <Trash2 className="text-destructive" />
                          </Button>
                        </>
                      ) : null}
                    </span>
                  </div>
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  {hw.description ? <p className="text-muted-foreground">{hw.description}</p> : null}
                  {isStudent ? (
                    mine ? (
                      <div className="rounded-lg bg-secondary/60 p-3">
                        <div className="flex items-center justify-between">
                          <StatusBadge status={mine.marks !== null && mine.marks !== undefined ? "GRADED" : "SUBMITTED"} />
                          {mine.marks !== null && mine.marks !== undefined ? (
                            <span className="font-bold">{marksLabel(mine.marks, hw.maxMarks)}</span>
                          ) : null}
                        </div>
                        {mine.feedback ? <p className="mt-2 text-muted-foreground">Teacher feedback: {mine.feedback}</p> : null}
                        <Button size="sm" variant="outline" className="mt-3" onClick={() => setSubmitting(hw)}>Resubmit</Button>
                      </div>
                    ) : (
                      <Button onClick={() => setSubmitting(hw)}><Send /> Submit homework</Button>
                    )
                  ) : null}
                  {isTeacher ? (
                    subs.length === 0 ? <p className="text-muted-foreground">No submissions yet.</p> : (
                      <ul className="divide-y">
                        {subs.map((sub) => (
                          <li key={sub.id} className="flex items-center gap-3 py-2.5">
                            <div className="min-w-0 flex-1">
                              <p className="truncate font-medium">{sub.student?.user?.name ?? sub.student?.name ?? sub.studentName ?? "Student"}</p>
                              <p className="truncate text-xs text-muted-foreground">{sub.text ?? ""}</p>
                            </div>
                            {sub.fileUrl ? (
                              <FileOpenButton url={sub.fileUrl} size="sm" variant="ghost"><ExternalLink /></FileOpenButton>
                            ) : null}
                            {sub.marks !== null && sub.marks !== undefined ? <Badge variant="success">{marksLabel(sub.marks, hw.maxMarks)}</Badge> : <Badge variant="gold">Ungraded</Badge>}
                            <Button size="sm" variant="outline" onClick={() => setGrading({ hw, sub })}>Grade</Button>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}
                  {role === "PARENT" ? (
                    subs.filter((s) => childId === ALL_CHILDREN || s.studentId === childId).length === 0 ? <p className="text-muted-foreground">Not submitted yet.</p> : (
                      <ul className="divide-y">
                        {subs.filter((s) => childId === ALL_CHILDREN || s.studentId === childId).map((sub) => (
                          <li key={sub.id} className="py-2.5">
                            <div className="flex items-center justify-between gap-3">
                              <p className="font-medium">{sub.studentName ?? sub.student?.name ?? "Your child"}</p>
                              {sub.marks !== null && sub.marks !== undefined
                                ? <Badge variant="success">{marksLabel(sub.marks, hw.maxMarks)}</Badge>
                                : <Badge variant="gold">Submitted — not graded yet</Badge>}
                            </div>
                            {sub.feedback ? <p className="mt-1 text-xs text-muted-foreground">Teacher feedback: {sub.feedback}</p> : null}
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <CreateHomeworkDialog open={createOpen} onOpenChange={setCreateOpen} batches={batches.data ?? []} />
      {editing ? (
        <CreateHomeworkDialog open homework={editing} onOpenChange={(o) => !o && setEditing(null)} batches={batches.data ?? []} />
      ) : null}
      <ConfirmDialog open={Boolean(deleting)} onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete homework "${deleting?.title ?? ""}"?`}
        description="Students will no longer see it. Submissions and grades stay on record. You will get an Undo option for a few seconds."
        onConfirm={() => {
          if (!deleting) return;
          const target = deleting;
          setDeleting(null);
          deleteWithUndo({
            label: `Homework (${target.title})`, qc, invalidate: [["homework"]],
            onConfirm: () => api(`/homework/${target.id}`, { method: "DELETE" }),
          });
        }} />
      {submitting ? <SubmitDialog homework={submitting} onClose={() => setSubmitting(null)} /> : null}
      {grading ? <GradeDialog homework={grading.hw} submission={grading.sub} onClose={() => setGrading(null)} /> : null}
    </div>
  );
}

function CreateHomeworkDialog({ open, onOpenChange, batches, homework }: {
  open: boolean; onOpenChange: (o: boolean) => void; batches: Batch[]; homework?: Homework;
}) {
  const [form, setForm] = React.useState({
    title: homework?.title ?? "", description: homework?.description ?? "",
    batchId: homework?.batchId ?? homework?.batch?.id ?? "",
    subjectId: homework?.subjectId ?? homework?.subject?.id ?? "",
    maxMarks: homework?.maxMarks !== null && homework?.maxMarks !== undefined ? String(homework.maxMarks) : "",
    dueDate: (homework?.dueAt ?? homework?.dueDate ?? "").slice(0, 10),
  });
  const subjects = useList<Subject>(["subjects", "homework"], "/subjects", open);
  const batchCourseId = batches.find((b) => b.id === form.batchId)?.courseId
    ?? batches.find((b) => b.id === form.batchId)?.course?.id;
  const subjectOptions = (subjects.data ?? [])
    .filter((sub) => !batchCourseId || (sub.courseId ?? sub.course?.id) === batchCourseId)
    .map((sub) => ({ value: sub.id, label: sub.course?.name ? `${sub.name} (${sub.course.name})` : sub.name }));
  const create = useApiMutation(
    () => homework
      ? api(`/homework/${homework.id}`, { method: "PATCH", body: {
          title: form.title, description: form.description || undefined,
          batchId: form.batchId || undefined,
          subjectId: form.subjectId || undefined,
          maxMarks: form.maxMarks ? Number(form.maxMarks) : undefined,
          dueAt: form.dueDate || undefined,
        } })
      : api("/homework", {
          body: {
            title: form.title, description: form.description || undefined,
            batchId: form.batchId || undefined,
            subjectId: form.subjectId || undefined,
            maxMarks: form.maxMarks ? Number(form.maxMarks) : undefined,
            dueAt: form.dueDate,
          },
        }),
    { invalidate: [["homework"]], success: homework ? "Homework updated" : "Homework assigned", onSuccess: () => onOpenChange(false) },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>{homework ? "Edit homework" : "Assign homework"}</DialogTitle></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (form.title.trim().length < 3) return toast.error("Enter a homework title");
          if (!form.dueDate) return toast.error("Select a due date");
          if (form.maxMarks && (Number.isNaN(Number(form.maxMarks)) || Number(form.maxMarks) <= 0)) return toast.error("Max marks must be a positive number");
          if (form.dueDate < instituteCalendarDate() && form.dueDate !== (homework?.dueAt ?? homework?.dueDate ?? "").slice(0, 10)) return toast.error("Due date cannot be in the past");
          create.mutate(undefined as never);
        }}>
          <Field label="Title"><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. DPP-4: Rotational Mechanics Q1–20" required /></Field>
          <Field label="Instructions"><Textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Batch">
              <SelectField value={form.batchId} onChange={(v) => setForm({ ...form, batchId: v, subjectId: "" })} placeholder="Select batch"
                options={batches.map((b) => ({ value: b.id, label: b.name }))} />
            </Field>
            <Field label="Due date"><Input type="date" min={instituteCalendarDate()} value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} required /></Field>
            <Field label="Subject (optional)">
              <SelectField value={form.subjectId} onChange={(v) => setForm({ ...form, subjectId: v })} placeholder="Select subject"
                options={subjectOptions} />
            </Field>
            <Field label="Max marks (optional)">
              <Input type="number" step="0.5" min={0.5} value={form.maxMarks}
                onChange={(e) => setForm({ ...form, maxMarks: e.target.value })} placeholder="e.g. 20" />
            </Field>
          </div>
          <p className="text-xs text-muted-foreground">Students and parents get a reminder one day before and on the due date if homework is not submitted.</p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={create.isPending}>{homework ? "Save changes" : "Assign"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SubmitDialog({ homework, onClose }: { homework: Homework; onClose: () => void }) {
  const [text, setText] = React.useState("");
  const [file, setFile] = React.useState<File | null>(null);
  const submit = useApiMutation(
    async () => {
      // Students cannot use POST /uploads (403); the file rides along with
      // the submission as one multipart request.
      if (file) {
        const fd = new FormData();
        fd.append("file", file);
        if (text.trim()) fd.append("text", text.trim());
        return api(`/homework/${homework.id}/submit`, { formData: fd });
      }
      return api(`/homework/${homework.id}/submit`, { body: { text: text || undefined } });
    },
    { invalidate: [["homework"]], success: "Homework submitted", onSuccess: onClose },
  );
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>Submit — {homework.title}</DialogTitle></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim() && !file) return toast.error("Write your answer or upload a file");
          submit.mutate(undefined as never);
        }}>
          <Field label="Your answer / note"><Textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Type your solution or a note for your teacher…" rows={5} /></Field>
          <Field label="Upload work (photo/PDF)">
            <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-dashed px-4 py-3 text-sm hover:bg-secondary/50">
              <Upload className="h-5 w-5 text-primary" />
              <span>{file ? file.name : "Choose a file…"}</span>
              <input type="file" className="hidden" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </label>
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={submit.isPending}><Send /> Submit</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function GradeDialog({ homework, submission, onClose }: { homework: Homework; submission: Submission; onClose: () => void }) {
  const [marks, setMarks] = React.useState(submission.marks !== null && submission.marks !== undefined ? String(submission.marks) : "");
  const [feedback, setFeedback] = React.useState(submission.feedback ?? "");
  const grade = useApiMutation(
    () => api(`/homework/submissions/${submission.id}`, { method: "PATCH", body: { marks: Number(marks), feedback: feedback || undefined } }),
    { invalidate: [["homework"]], success: "Submission graded", onSuccess: onClose },
  );
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Grade submission — {homework.title}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="rounded-lg bg-secondary/60 p-4 text-sm">
            <p className="font-semibold">{submission.student?.user?.name ?? submission.student?.name ?? submission.studentName ?? "Student"}</p>
            {submission.text ? <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{submission.text}</p> : null}
            {submission.fileUrl ? (
              <FileOpenButton url={submission.fileUrl} size="sm" variant="outline"><ExternalLink className="h-4 w-4" /> Open uploaded work</FileOpenButton>
            ) : null}
          </div>
          <form method="post" className="space-y-4" onSubmit={(e) => {
            e.preventDefault();
            if (marks === "" || Number.isNaN(Number(marks))) return toast.error("Enter marks");
            if (homework.maxMarks && Number(marks) > homework.maxMarks) return toast.error(`Marks cannot exceed max marks (${homework.maxMarks})`);
            grade.mutate(undefined as never);
          }}>
            <Field label={homework.maxMarks ? `Marks (max ${homework.maxMarks})` : "Marks"}>
              <Input type="number" step="0.5" min={0} max={homework.maxMarks ?? undefined} value={marks} onChange={(e) => setMarks(e.target.value)} required />
            </Field>
            <Field label="Feedback"><Textarea value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="What was good, what to revise…" /></Field>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
              <Button type="submit" loading={grade.isPending}>Save grade</Button>
            </DialogFooter>
          </form>
        </div>
      </DialogContent>
    </Dialog>
  );
}

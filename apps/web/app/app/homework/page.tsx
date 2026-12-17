"use client";
import * as React from "react";
import { toast } from "sonner";
import { ClipboardList, ExternalLink, Plus, Send, Upload } from "lucide-react";
import {
  EmptyState, ErrorState, Field, LoadingCards, PageHeader, SelectField, StatusBadge, FileOpenButton } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, asList } from "@/lib/api";
import { useApiMutation, useList } from "@/lib/hooks";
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
  submissions?: Submission[]; mySubmission?: Submission | null;
}
interface Batch { id: string; name: string }

export default function HomeworkPage() {
  const role = useRole();
  const isTeacher = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const isStudent = role === "STUDENT";
  const isParent = role === "PARENT";
  const [childId, setChildId] = React.useState(ALL_CHILDREN);
  const { children } = useParentChildren();
  const childRows = useList<{ id: string; batches?: { id: string }[] }>(["students", "children"], "/students", isParent);
  const [createOpen, setCreateOpen] = React.useState(false);
  const [submitting, setSubmitting] = React.useState<Homework | null>(null);
  const [grading, setGrading] = React.useState<{ hw: Homework; sub: Submission } | null>(null);

  const homework = useList<Homework>(["homework"], "/homework");
  const batches = useList<Batch>(["batches"], "/batches", isTeacher);

  return (
    <div>
      <PageHeader title="Homework" description={isStudent ? "Submit your homework and see marks and feedback." : isParent ? "Your child's homework, submissions, marks and teacher feedback." : "Assign homework, review submissions and grade them."}
        action={isTeacher ? <Button onClick={() => setCreateOpen(true)}><Plus /> Assign homework</Button> : undefined} />
      {isParent ? <div className="mb-4"><ChildSwitcher value={childId} onChange={setChildId} kids={children} /></div> : null}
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
                          {hw.batch?.name ?? ""}
                          {due ? ` · Due ${fmtDate(due)}` : ""}
                        </p>
                      </div>
                    </div>
                    {overdue ? <Badge variant="destructive">Past due</Badge> : null}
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
                            <span className="font-bold">{mine.marks} marks</span>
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
                            {sub.marks !== null && sub.marks !== undefined ? <Badge variant="success">{sub.marks} marks</Badge> : <Badge variant="gold">Ungraded</Badge>}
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
                                ? <Badge variant="success">{sub.marks} marks</Badge>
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
      {submitting ? <SubmitDialog homework={submitting} onClose={() => setSubmitting(null)} /> : null}
      {grading ? <GradeDialog homework={grading.hw} submission={grading.sub} onClose={() => setGrading(null)} /> : null}
    </div>
  );
}

function CreateHomeworkDialog({ open, onOpenChange, batches }: {
  open: boolean; onOpenChange: (o: boolean) => void; batches: Batch[];
}) {
  const [form, setForm] = React.useState({ title: "", description: "", batchId: "", dueDate: "" });
  const create = useApiMutation(
    () => api("/homework", {
      body: {
        title: form.title, description: form.description || undefined,
        batchId: form.batchId || undefined,
        dueAt: form.dueDate,
      },
    }),
    { invalidate: [["homework"]], success: "Homework assigned", onSuccess: () => onOpenChange(false) },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Assign homework</DialogTitle></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (form.title.trim().length < 3) return toast.error("Enter a homework title");
          if (!form.dueDate) return toast.error("Select a due date");
          if (form.dueDate < instituteCalendarDate()) return toast.error("Due date cannot be in the past");
          create.mutate(undefined as never);
        }}>
          <Field label="Title"><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. DPP-4: Rotational Mechanics Q1–20" required /></Field>
          <Field label="Instructions"><Textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Batch">
              <SelectField value={form.batchId} onChange={(v) => setForm({ ...form, batchId: v })} placeholder="Select batch"
                options={batches.map((b) => ({ value: b.id, label: b.name }))} />
            </Field>
            <Field label="Due date"><Input type="date" min={instituteCalendarDate()} value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} required /></Field>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={create.isPending}>Assign</Button>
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
            grade.mutate(undefined as never);
          }}>
            <Field label="Marks">
              <Input type="number" step="0.5" min={0} value={marks} onChange={(e) => setMarks(e.target.value)} required />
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

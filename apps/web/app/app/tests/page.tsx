"use client";
import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Clock, FileQuestion, Lock, Play, Plus, Trash2, Trophy } from "lucide-react";
import {
  EmptyState, ErrorState, Field, LoadingCards, PageHeader, SelectField, StatusBadge,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useApiMutation, useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { ALL_CHILDREN, ChildSwitcher, useParentChildren } from "@/components/child-switcher";
import { fmtDateTime } from "@/lib/utils";

interface Test {
  id: string; title: string; description?: string | null; subject?: { name: string } | null;
  batch?: { id?: string; name: string } | null; batchId?: string | null; durationMinutes?: number; totalMarks?: number;
  negativeMarking?: number; negativeMarksPerQuestion?: number; scheduledAt?: string | null; startsAt?: string | null; endsAt?: string | null; status?: string;
  questionCount?: number; _count?: { questions?: number }; reviewAvailable?: boolean;
}
interface Subject { id: string; name: string }
interface Batch { id: string; name: string }
interface BankQuestion { id: string; text: string; subjectId?: string }

interface DraftQuestion { text: string; options: string[]; correctIndex: number; marks: number }

export default function TestsPage() {
  const role = useRole();
  const isTeacher = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const isStudent = role === "STUDENT";
  const isParent = role === "PARENT";
  const [createOpen, setCreateOpen] = React.useState(false);
  const [childId, setChildId] = React.useState(ALL_CHILDREN);
  const { children } = useParentChildren();
  // Child -> batch ids, for the parent child switcher filter.
  const childRows = useList<{ id: string; batches?: { id: string }[] }>(["students", "children"], "/students", isParent);

  const tests = useList<Test>(["tests"], isStudent ? "/tests/available" : "/tests");
  // Closing releases answer review to students (reviewAvailable) and stops
  // new attempts. 409s (e.g. already closed/edited) toast the server message
  // via useApiMutation instead of failing silently.
  const closeTest = useApiMutation(
    (id: string) => api(`/tests/${id}`, { method: "PATCH", body: { status: "CLOSED" } }),
    { invalidate: [["tests"]], success: "Test closed — answer review is now available to students" },
  );
  const subjects = useList<Subject>(["subjects", "all"], "/subjects", isTeacher);
  const batches = useList<Batch>(["batches"], "/batches", isTeacher);

  return (
    <div>
      <PageHeader
        title="Tests"
        description={isStudent ? "Timed tests with negative marking, ranks and answer review." : isParent ? "Your child's tests — schedule, marks and answer review after the test closes." : "Create tests from the question bank or inline questions. Results include rank and percentile."}
        action={isTeacher ? <Button onClick={() => setCreateOpen(true)}><Plus /> Create test</Button> : undefined}
      />
      {isParent ? <div className="mb-4"><ChildSwitcher value={childId} onChange={setChildId} kids={children} /></div> : null}
      {tests.isLoading ? <LoadingCards />
      : tests.isError ? <ErrorState message={(tests.error as Error)?.message} onRetry={() => tests.refetch()} />
      : (tests.data ?? []).length === 0 ? (
        <EmptyState title="No tests yet"
          description={isStudent ? "Your teacher has not published a test for your batch yet." : isParent ? "No test has been published for your child's batch yet." : "Create a test with inline questions or pick from the question bank."}
          action={isTeacher ? <Button onClick={() => setCreateOpen(true)}><Plus /> Create test</Button> : undefined} />
      ) : (
        <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {(tests.data ?? []).filter((t) => {
            if (!isParent || childId === ALL_CHILDREN) return true;
            const batchIds = (childRows.data ?? []).find((c) => c.id === childId)?.batches?.map((b) => b.id) ?? [];
            return !t.batchId || batchIds.includes(t.batchId);
          }).map((t) => (
            <Card key={t.id} className="transition-shadow hover:shadow-md">
              <CardHeader>
                <div className="flex items-start justify-between gap-3">
                  <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-secondary text-primary"><FileQuestion className="h-6 w-6" /></span>
                  {t.status ? <StatusBadge status={t.status} /> : null}
                </div>
                <CardTitle className="pt-2">{t.title}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 text-sm">
                {t.description ? <p className="line-clamp-2 text-muted-foreground">{t.description}</p> : null}
                <div className="flex flex-wrap gap-1.5">
                  {t.subject?.name ? <Badge variant="secondary">{t.subject.name}</Badge> : null}
                  {t.batch?.name ? <Badge variant="outline">{t.batch.name}</Badge> : null}
                  {t.durationMinutes ? <Badge variant="outline"><Clock className="mr-1 h-3 w-3" /> {t.durationMinutes} min</Badge> : null}
                  {t.totalMarks ? <Badge variant="gold">{t.totalMarks} marks</Badge> : null}
                  {(t.negativeMarksPerQuestion ?? t.negativeMarking) ? <Badge variant="destructive">-{t.negativeMarksPerQuestion ?? t.negativeMarking} negative</Badge> : null}
                  {(t.questionCount ?? t._count?.questions) ? <Badge variant="outline">{t.questionCount ?? t._count?.questions} questions</Badge> : null}
                </div>
                {(t.scheduledAt ?? t.startsAt) ? <p className="text-xs text-muted-foreground">Starts {fmtDateTime((t.scheduledAt ?? t.startsAt) as string)}{t.endsAt ? ` · ends ${fmtDateTime(t.endsAt)}` : ""}</p> : null}
                {t.status === "CLOSED" || t.reviewAvailable ? (
                  <p className="text-xs font-medium text-success">Answer review available</p>
                ) : isStudent ? (
                  <p className="text-xs text-muted-foreground">Answer review opens after your teacher closes the test.</p>
                ) : null}
                <div className="flex gap-2">
                  <Button className="flex-1" variant={isStudent ? "gold" : "default"} asChild>
                    <Link href={`/app/tests/${t.id}`}>
                      {isStudent ? <><Play /> Open test</> : isParent ? <><Trophy /> View test</> : <><Trophy /> Results &amp; manage</>}
                    </Link>
                  </Button>
                  {isTeacher && t.status === "PUBLISHED" ? (
                    <Button variant="outline" loading={closeTest.isPending}
                      onClick={() => closeTest.mutate(t.id)}>
                      <Lock /> Close test
                    </Button>
                  ) : null}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      <CreateTestDialog open={createOpen} onOpenChange={setCreateOpen}
        subjects={subjects.data ?? []} batches={batches.data ?? []} />
    </div>
  );
}

function CreateTestDialog({ open, onOpenChange, subjects, batches }: {
  open: boolean; onOpenChange: (o: boolean) => void; subjects: Subject[]; batches: Batch[];
}) {
  const [form, setForm] = React.useState({
    title: "", description: "", subjectId: "", batchId: "",
    durationMinutes: "60", negativeMarking: "1", startsAt: "", endsAt: "",
  });
  const [questions, setQuestions] = React.useState<DraftQuestion[]>([
    { text: "", options: ["", "", "", ""], correctIndex: 0, marks: 4 },
  ]);
  const [bankIds, setBankIds] = React.useState<string[]>([]);
  const bank = useList<BankQuestion>(
    ["tests", "questions", form.subjectId],
    `/tests/questions${form.subjectId ? `?subjectId=${form.subjectId}` : ""}`,
    open,
  );

  const create = useApiMutation(
    async () => {
      const inline = questions.filter((q) => q.text.trim() && q.options.every((o) => o.trim()));
      // Field names must match the API DTO (whitelist strips unknown keys):
      // negativeMarksPerQuestion / scheduledAt, and status PUBLISHED or the
      // test stays a draft students can never see.
      const test = await api<{ id: string }>("/tests", {
        body: {
          title: form.title, description: form.description || undefined,
          batchId: form.batchId || undefined,
          durationMinutes: Number(form.durationMinutes) || 60,
          marksPerQuestion: inline[0]?.marks || 4,
          negativeMarksPerQuestion: Number(form.negativeMarking) || 0,
          scheduledAt: form.startsAt ? new Date(form.startsAt).toISOString() : undefined,
          status: "PUBLISHED",
          questions: inline.length > 0
            ? inline.map((q) => ({ text: q.text, options: q.options, correctIndex: q.correctIndex, subjectId: form.subjectId || undefined }))
            : undefined,
        },
      });
      if (bankIds.length > 0 && test?.id) {
        await api(`/tests/${test.id}/questions`, { body: { questionIds: bankIds } });
      }
      return test;
    },
    { invalidate: [["tests"]], success: "Test created", onSuccess: () => onOpenChange(false) },
  );

  function updateQ(i: number, patch: Partial<DraftQuestion>) {
    setQuestions(questions.map((q, idx) => (idx === i ? { ...q, ...patch } : q)));
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Create test</DialogTitle>
          <DialogDescription>Add inline questions and/or pick from the question bank. Negative marking follows JEE/NEET pattern.</DialogDescription>
        </DialogHeader>
        <form method="post" className="space-y-5" onSubmit={(e) => {
          e.preventDefault();
          if (form.title.trim().length < 3) return toast.error("Enter a test title");
          const inline = questions.filter((q) => q.text.trim());
          if (inline.length === 0 && bankIds.length === 0) return toast.error("Add at least one question (inline or from the bank)");
          if (inline.some((q) => q.options.some((o) => !o.trim()))) return toast.error("Every question needs all 4 options filled");
          create.mutate(undefined as never);
        }}>
          <Field label="Test title"><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Physics Mock — Rotational Mechanics" required /></Field>
          <Field label="Description"><Textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Subject">
              <SelectField value={form.subjectId} placeholder="Select subject"
                onChange={(v) => { setForm({ ...form, subjectId: v }); setBankIds([]); }}
                options={subjects.map((s) => ({ value: s.id, label: s.name }))} />
            </Field>
            <Field label="Batch">
              <SelectField value={form.batchId} placeholder="Select batch"
                onChange={(v) => setForm({ ...form, batchId: v })}
                options={batches.map((b) => ({ value: b.id, label: b.name }))} />
            </Field>
            <Field label="Duration (minutes)"><Input type="number" min={5} value={form.durationMinutes} onChange={(e) => setForm({ ...form, durationMinutes: e.target.value })} /></Field>
            <Field label="Negative marking"><Input type="number" min={0} step="0.25" value={form.negativeMarking} onChange={(e) => setForm({ ...form, negativeMarking: e.target.value })} /></Field>
            <Field label="Starts at"><Input type="datetime-local" value={form.startsAt} onChange={(e) => setForm({ ...form, startsAt: e.target.value })} /></Field>
            <Field label="Ends at"><Input type="datetime-local" value={form.endsAt} onChange={(e) => setForm({ ...form, endsAt: e.target.value })} /></Field>
          </div>

          {(bank.data ?? []).length > 0 ? (
            <div>
              <p className="mb-2 text-sm font-semibold">From question bank ({bankIds.length} selected)</p>
              <div className="max-h-44 space-y-1 overflow-y-auto rounded-lg border p-2">
                {(bank.data ?? []).map((q) => (
                  <label key={q.id} className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-secondary/60">
                    <input type="checkbox" className="mt-1" checked={bankIds.includes(q.id)}
                      onChange={(e) => setBankIds(e.target.checked ? [...bankIds, q.id] : bankIds.filter((x) => x !== q.id))} />
                    <span>{q.text}</span>
                  </label>
                ))}
              </div>
            </div>
          ) : null}

          <div>
            <div className="mb-2 flex items-center justify-between">
              <p className="text-sm font-semibold">Inline questions</p>
              <Button type="button" size="sm" variant="secondary"
                onClick={() => setQuestions([...questions, { text: "", options: ["", "", "", ""], correctIndex: 0, marks: 4 }])}>
                <Plus /> Add question
              </Button>
            </div>
            <div className="space-y-4">
              {questions.map((q, i) => (
                <div key={i} className="rounded-xl border p-4">
                  <div className="mb-3 flex items-center justify-between">
                    <p className="text-sm font-semibold">Question {i + 1}</p>
                    <div className="flex items-center gap-2">
                      <label className="text-xs text-muted-foreground">Marks</label>
                      <Input type="number" min={1} className="h-8 w-20" value={q.marks}
                        onChange={(e) => updateQ(i, { marks: Number(e.target.value) || 1 })} />
                      {questions.length > 1 ? (
                        <Button type="button" size="sm" variant="ghost" onClick={() => setQuestions(questions.filter((_, idx) => idx !== i))}>
                          <Trash2 className="text-destructive" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <Textarea value={q.text} onChange={(e) => updateQ(i, { text: e.target.value })} placeholder="Question text…" className="mb-3" />
                  <div className="grid gap-2 sm:grid-cols-2">
                    {q.options.map((opt, oi) => (
                      <label key={oi} className="flex items-center gap-2">
                        <input type="radio" name={`correct-${i}`} checked={q.correctIndex === oi}
                          onChange={() => updateQ(i, { correctIndex: oi })} aria-label={`Option ${oi + 1} is correct`} />
                        <Input value={opt} placeholder={`Option ${String.fromCharCode(65 + oi)}`}
                          onChange={(e) => updateQ(i, { options: q.options.map((o, x) => (x === oi ? e.target.value : o)) })} />
                      </label>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">Select the radio next to the correct option. Correct: {String.fromCharCode(65 + q.correctIndex)}</p>
                </div>
              ))}
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={create.isPending}>Create test</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

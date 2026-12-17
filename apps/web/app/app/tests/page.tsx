"use client";
import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Clock, FileQuestion, Lock, Pencil, Play, Plus, Trash2, Trophy } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ConfirmDialog, EmptyState, ErrorState, Field, LoadingCards, PageHeader, SearchInput,
  SelectField, SortSelect, StatusBadge,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { deleteWithUndo, useApiMutation, useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { ALL_CHILDREN, ChildSwitcher, useParentChildren } from "@/components/child-switcher";
import { fmtDateTime } from "@/lib/utils";

interface Test {
  id: string; title: string; description?: string | null; subject?: { name: string } | null;
  batch?: { id?: string; name: string } | null; batchId?: string | null; durationMinutes?: number; totalMarks?: number;
  negativeMarking?: number; negativeMarksPerQuestion?: number; scheduledAt?: string | null; startsAt?: string | null; endsAt?: string | null; status?: string;
  questionCount?: number; _count?: { questions?: number }; reviewAvailable?: boolean;
  windowState?: "DRAFT" | "UPCOMING" | "LIVE" | "ENDED"; rankFinal?: boolean;
}
interface Subject { id: string; name: string }
interface Batch { id: string; name: string }
interface BankQuestion {
  id: string; text: string; options?: string[]; correctIndex?: number;
  subjectId?: string | null; subject?: { name: string } | null;
  marks?: number; difficulty?: string; usedInTests?: number; explanation?: string | null;
}

interface DraftQuestion { text: string; options: string[]; correctIndex: number; marks: number; difficulty: string }

export default function TestsPage() {
  const role = useRole();
  const isTeacher = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const isStudent = role === "STUDENT";
  const isParent = role === "PARENT";
  const qc = useQueryClient();
  const [createOpen, setCreateOpen] = React.useState(false);
  const [bankOpen, setBankOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<Test | null>(null);
  const [deleting, setDeleting] = React.useState<Test | null>(null);
  const [search, setSearch] = React.useState("");
  const [statusFilter, setStatusFilter] = React.useState("ALL");
  const [batchFilter, setBatchFilter] = React.useState("ALL");
  const [sort, setSort] = React.useState("createdAt:desc");
  const [childId, setChildId] = React.useState(ALL_CHILDREN);
  const { children } = useParentChildren();
  // Child -> batch ids, for the parent child switcher filter.
  const childRows = useList<{ id: string; batches?: { id: string }[] }>(["students", "children"], "/students", isParent);

  const listParams = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(statusFilter !== "ALL" ? { status: statusFilter } : {}),
    ...(batchFilter !== "ALL" ? { batchId: batchFilter } : {}),
    sort,
  });
  const tests = useList<Test>(
    ["tests", search, statusFilter, batchFilter, sort, isStudent],
    `${isStudent ? "/tests/available" : "/tests"}?${listParams.toString()}`,
  );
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
        action={isTeacher ? (
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setBankOpen(true)}><FileQuestion /> Question bank</Button>
            <Button onClick={() => setCreateOpen(true)}><Plus /> Create test</Button>
          </div>
        ) : undefined}
      />
      {isParent ? <div className="mb-4"><ChildSwitcher value={childId} onChange={setChildId} kids={children} /></div> : null}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search tests…" />
        {isTeacher ? (
          <>
            <div className="w-40">
              <SelectField value={statusFilter} onChange={setStatusFilter} placeholder="All statuses"
                options={[{ value: "ALL", label: "All statuses" }, { value: "DRAFT", label: "Draft" }, { value: "PUBLISHED", label: "Published" }, { value: "CLOSED", label: "Closed" }]} />
            </div>
            <div className="w-48">
              <SelectField value={batchFilter} onChange={setBatchFilter} placeholder="All batches"
                options={[{ value: "ALL", label: "All batches" }, ...(batches.data ?? []).map((b) => ({ value: b.id, label: b.name }))]} />
            </div>
          </>
        ) : null}
        <div className="w-44">
          <SortSelect value={sort} onChange={setSort} options={[
            { value: "createdAt:desc", label: "Newest first" },
            { value: "createdAt:asc", label: "Oldest first" },
            { value: "title:asc", label: "Title A–Z" },
            { value: "scheduledAt:asc", label: "Scheduled soonest" },
          ]} />
        </div>
        <Badge variant="secondary">{(tests.data ?? []).length} tests</Badge>
      </div>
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
                  {t.windowState === "UPCOMING" ? <Badge variant="secondary">Upcoming</Badge>
                  : t.windowState === "LIVE" ? <Badge variant="success">Live now</Badge>
                  : t.status ? <StatusBadge status={t.status} /> : null}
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
                {(t.scheduledAt ?? t.startsAt) || t.endsAt ? (
                  <p className="text-xs text-muted-foreground">
                    {(t.scheduledAt ?? t.startsAt) ? `Starts ${fmtDateTime((t.scheduledAt ?? t.startsAt) as string)}` : ""}
                    {t.endsAt ? `${(t.scheduledAt ?? t.startsAt) ? " · " : ""}Ends ${fmtDateTime(t.endsAt)}` : ""}
                  </p>
                ) : null}
                {isStudent && t.windowState === "UPCOMING" ? (
                  <p className="text-xs font-medium">You can start this test when the window opens.</p>
                ) : null}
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
                  {isTeacher ? (
                    <Button variant="ghost" aria-label="Edit test" onClick={() => setEditing(t)}><Pencil /></Button>
                  ) : null}
                  {isTeacher && t.status === "DRAFT" ? (
                    <Button variant="ghost" aria-label="Delete draft test" onClick={() => setDeleting(t)}>
                      <Trash2 className="text-destructive" />
                    </Button>
                  ) : null}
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
      <QuestionBankDialog open={bankOpen} onOpenChange={setBankOpen} subjects={subjects.data ?? []} />
      {editing ? <EditTestDialog test={editing} batches={batches.data ?? []} onClose={() => setEditing(null)} /> : null}
      <ConfirmDialog open={Boolean(deleting)} onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete draft test "${deleting?.title ?? ""}"?`}
        description="Only draft tests with no attempts can be deleted. You will get an Undo option for a few seconds."
        onConfirm={() => {
          if (!deleting) return;
          const target = deleting;
          setDeleting(null);
          deleteWithUndo({
            label: `Test (${target.title})`, qc, invalidate: [["tests"]],
            onConfirm: () => api(`/tests/${target.id}`, { method: "DELETE" }),
          });
        }} />
    </div>
  );
}

function CreateTestDialog({ open, onOpenChange, subjects, batches }: {
  open: boolean; onOpenChange: (o: boolean) => void; subjects: Subject[]; batches: Batch[];
}) {
  const [form, setForm] = React.useState({
    title: "", description: "", subjectId: "", batchId: "",
    durationMinutes: "60", negativeMarking: "0", startsAt: "", endsAt: "",
  });
  const [questions, setQuestions] = React.useState<DraftQuestion[]>([
    { text: "", options: ["", "", "", ""], correctIndex: 0, marks: 4, difficulty: "MEDIUM" },
  ]);
  const [bankIds, setBankIds] = React.useState<string[]>([]);
  const [bankSearch, setBankSearch] = React.useState("");
  const [bankDifficulty, setBankDifficulty] = React.useState("ALL");
  const bankParams = new URLSearchParams({
    ...(form.subjectId ? { subjectId: form.subjectId } : {}),
    ...(bankSearch ? { search: bankSearch } : {}),
    ...(bankDifficulty !== "ALL" ? { difficulty: bankDifficulty } : {}),
  });
  const bank = useList<BankQuestion>(
    ["tests", "questions", form.subjectId, bankSearch, bankDifficulty],
    `/tests/questions?${bankParams.toString()}`,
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
          endsAt: form.endsAt ? new Date(form.endsAt).toISOString() : undefined,
          status: "PUBLISHED",
          questions: inline.length > 0
            ? inline.map((q) => ({ text: q.text, options: q.options, correctIndex: q.correctIndex, marks: q.marks, difficulty: q.difficulty, subjectId: form.subjectId || undefined }))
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
          if (form.startsAt && form.endsAt && new Date(form.endsAt) <= new Date(form.startsAt)) {
            return toast.error("Ends at must be after Starts at");
          }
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
            <Field label="Negative marks per wrong answer (0 = none)"><Input type="number" min={0} step="0.25" value={form.negativeMarking} onChange={(e) => setForm({ ...form, negativeMarking: e.target.value })} /></Field>
            <Field label="Starts at"><Input type="datetime-local" value={form.startsAt} onChange={(e) => setForm({ ...form, startsAt: e.target.value })} /></Field>
            <Field label="Ends at"><Input type="datetime-local" value={form.endsAt} onChange={(e) => setForm({ ...form, endsAt: e.target.value })} /></Field>
          </div>

          <div>
              <p className="mb-2 text-sm font-semibold">From question bank ({bankIds.length} selected)</p>
              <div className="mb-2 flex flex-wrap gap-2">
                <SearchInput value={bankSearch} onChange={setBankSearch} placeholder="Search bank questions…" />
                <div className="w-40">
                  <SelectField value={bankDifficulty} onChange={setBankDifficulty} placeholder="All difficulties"
                    options={[{ value: "ALL", label: "All difficulties" }, { value: "EASY", label: "Easy" }, { value: "MEDIUM", label: "Medium" }, { value: "HARD", label: "Hard" }]} />
                </div>
              </div>
              {(bank.data ?? []).length === 0 ? (
                <p className="text-sm text-muted-foreground">No bank questions match. Inline questions below are saved to the bank automatically.</p>
              ) : null}
              <div className="max-h-44 space-y-1 overflow-y-auto rounded-lg border p-2">
                {(bank.data ?? []).map((q) => (
                  <label key={q.id} className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-secondary/60">
                    <input type="checkbox" className="mt-1" checked={bankIds.includes(q.id)}
                      onChange={(e) => setBankIds(e.target.checked ? [...bankIds, q.id] : bankIds.filter((x) => x !== q.id))} />
                    <span>{q.text}
                      <span className="ml-2 text-xs text-muted-foreground">
                        {q.marks ?? 4} marks · {(q.difficulty ?? "MEDIUM").toLowerCase()}
                        {q.subject?.name ? ` · ${q.subject.name}` : ""}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between">
              <p className="text-sm font-semibold">Inline questions</p>
              <Button type="button" size="sm" variant="secondary"
                onClick={() => setQuestions([...questions, { text: "", options: ["", "", "", ""], correctIndex: 0, marks: 4, difficulty: "MEDIUM" }])}>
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
                      <div className="w-32">
                        <SelectField value={q.difficulty} onChange={(v) => updateQ(i, { difficulty: v })}
                          options={[{ value: "EASY", label: "Easy" }, { value: "MEDIUM", label: "Medium" }, { value: "HARD", label: "Hard" }]} />
                      </div>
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
                  <p className="mt-2 text-xs text-muted-foreground">Select the radio next to the correct option. Correct: {String.fromCharCode(65 + q.correctIndex)}. Saved to the question bank for reuse.</p>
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

function EditTestDialog({ test, batches, onClose }: { test: Test; batches: Batch[]; onClose: () => void }) {
  const [form, setForm] = React.useState({
    title: test.title, description: test.description ?? "",
    batchId: test.batchId ?? test.batch?.id ?? "",
    durationMinutes: String(test.durationMinutes ?? 60),
    negativeMarking: String(test.negativeMarksPerQuestion ?? test.negativeMarking ?? 0),
    status: test.status ?? "DRAFT",
    scheduledAt: test.scheduledAt ? test.scheduledAt.slice(0, 16) : "",
    endsAt: test.endsAt ? test.endsAt.slice(0, 16) : "",
  });
  const save = useApiMutation(
    () => api(`/tests/${test.id}`, { method: "PATCH", body: {
      title: form.title, description: form.description || undefined,
      batchId: form.batchId || undefined,
      durationMinutes: Number(form.durationMinutes) || undefined,
      negativeMarksPerQuestion: Number(form.negativeMarking),
      status: form.status,
      scheduledAt: form.scheduledAt ? new Date(form.scheduledAt).toISOString() : undefined,
      endsAt: form.endsAt ? new Date(form.endsAt).toISOString() : undefined,
    } }),
    { invalidate: [["tests"]], success: "Test updated", onSuccess: onClose },
  );
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit test</DialogTitle>
          <DialogDescription>
            Once students have attempted the test, only the title, description and closing it can change.
          </DialogDescription>
        </DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (form.title.trim().length < 3) return toast.error("Enter a test title");
          save.mutate(undefined as never);
        }}>
          <Field label="Title"><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required /></Field>
          <Field label="Description"><Textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Batch">
              <SelectField value={form.batchId} onChange={(v) => setForm({ ...form, batchId: v })} placeholder="All batches"
                options={batches.map((b) => ({ value: b.id, label: b.name }))} />
            </Field>
            <Field label="Status">
              <SelectField value={form.status} onChange={(v) => setForm({ ...form, status: v })}
                options={[{ value: "DRAFT", label: "Draft" }, { value: "PUBLISHED", label: "Published" }, { value: "CLOSED", label: "Closed" }]} />
            </Field>
            <Field label="Duration (minutes)"><Input type="number" min={1} max={600} value={form.durationMinutes} onChange={(e) => setForm({ ...form, durationMinutes: e.target.value })} /></Field>
            <Field label="Negative marks per wrong answer"><Input type="number" min={0} step="0.25" value={form.negativeMarking} onChange={(e) => setForm({ ...form, negativeMarking: e.target.value })} /></Field>
            <Field label="Starts at"><Input type="datetime-local" value={form.scheduledAt} onChange={(e) => setForm({ ...form, scheduledAt: e.target.value })} /></Field>
            <Field label="Ends at (window close)"><Input type="datetime-local" value={form.endsAt} onChange={(e) => setForm({ ...form, endsAt: e.target.value })} /></Field>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={save.isPending}>Save changes</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Question bank (staff) ---------------- */
function QuestionBankDialog({ open, onOpenChange, subjects }: {
  open: boolean; onOpenChange: (o: boolean) => void; subjects: Subject[];
}) {
  const qc = useQueryClient();
  const [search, setSearch] = React.useState("");
  const [subjectId, setSubjectId] = React.useState("ALL");
  const [difficulty, setDifficulty] = React.useState("ALL");
  const [editing, setEditing] = React.useState<BankQuestion | null>(null);
  const [deleting, setDeleting] = React.useState<BankQuestion | null>(null);
  const [form, setForm] = React.useState({
    text: "", options: ["", "", "", ""], correctIndex: 0,
    marks: "4", difficulty: "MEDIUM", subjectId: "",
  });
  const params = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(subjectId !== "ALL" ? { subjectId } : {}),
    ...(difficulty !== "ALL" ? { difficulty } : {}),
  });
  const bank = useList<BankQuestion>(
    ["tests", "bank", search, subjectId, difficulty],
    `/tests/questions?${params.toString()}`,
    open,
  );
  const resetForm = () => {
    setEditing(null);
    setForm({ text: "", options: ["", "", "", ""], correctIndex: 0, marks: "4", difficulty: "MEDIUM", subjectId: "" });
  };
  const save = useApiMutation(
    () => {
      const body = {
        text: form.text, options: form.options, correctIndex: form.correctIndex,
        marks: Number(form.marks) || 4, difficulty: form.difficulty,
        subjectId: form.subjectId || undefined,
      };
      return editing
        ? api(`/tests/questions/${editing.id}`, { method: "PATCH", body })
        : api("/tests/questions", { body });
    },
    {
      invalidate: [["tests"]],
      success: editing ? "Question updated" : "Question added to bank",
      onSuccess: resetForm,
    },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Question bank</DialogTitle>
          <DialogDescription>
            Reusable questions by subject and difficulty. Pick them while creating a test;
            inline test questions are saved here automatically.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-2">
          <SearchInput value={search} onChange={setSearch} placeholder="Search questions…" />
          <div className="w-44">
            <SelectField value={subjectId} onChange={setSubjectId} placeholder="All subjects"
              options={[{ value: "ALL", label: "All subjects" }, ...subjects.map((x) => ({ value: x.id, label: x.name }))]} />
          </div>
          <div className="w-40">
            <SelectField value={difficulty} onChange={setDifficulty} placeholder="All difficulties"
              options={[{ value: "ALL", label: "All difficulties" }, { value: "EASY", label: "Easy" }, { value: "MEDIUM", label: "Medium" }, { value: "HARD", label: "Hard" }]} />
          </div>
          <Badge variant="secondary">{(bank.data ?? []).length} questions</Badge>
        </div>
        {bank.isLoading ? <LoadingCards cards={2} />
        : (bank.data ?? []).length === 0 ? (
          <EmptyState title="No bank questions yet" description="Add one below, or create a test with inline questions — they are saved here." />
        ) : (
          <div className="max-h-64 space-y-2 overflow-y-auto">
            {(bank.data ?? []).map((q) => (
              <div key={q.id} className="flex items-start justify-between gap-3 rounded-lg border p-3 text-sm">
                <div>
                  <p className="font-medium">{q.text}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {q.subject?.name ?? "No subject"} · {(q.difficulty ?? "MEDIUM").toLowerCase()} · {q.marks ?? 4} marks
                    {q.usedInTests ? ` · used in ${q.usedInTests} test(s)` : ""}
                  </p>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button type="button" size="sm" variant="ghost" aria-label="Edit question"
                    onClick={() => {
                      setEditing(q);
                      setForm({
                        text: q.text,
                        options: [...(q.options ?? []), "", "", "", ""].slice(0, 4),
                        correctIndex: q.correctIndex ?? 0,
                        marks: String(q.marks ?? 4),
                        difficulty: q.difficulty ?? "MEDIUM",
                        subjectId: q.subjectId ?? "",
                      });
                    }}>
                    <Pencil />
                  </Button>
                  <Button type="button" size="sm" variant="ghost" aria-label="Delete question"
                    onClick={() => setDeleting(q)}>
                    <Trash2 className="text-destructive" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
        <form method="post" className="space-y-3 rounded-xl border p-4" onSubmit={(e) => {
          e.preventDefault();
          if (form.text.trim().length < 3) return toast.error("Enter the question text");
          if (form.options.some((o) => !o.trim())) return toast.error("Every question needs all 4 options filled");
          save.mutate(undefined as never);
        }}>
          <p className="text-sm font-semibold">{editing ? "Edit question" : "Add question"}</p>
          <Textarea value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })}
            placeholder="Question text…" />
          <div className="grid gap-2 sm:grid-cols-2">
            {form.options.map((opt, oi) => (
              <label key={oi} className="flex items-center gap-2">
                <input type="radio" name="bank-correct" checked={form.correctIndex === oi}
                  onChange={() => setForm({ ...form, correctIndex: oi })}
                  aria-label={`Option ${oi + 1} is correct`} />
                <Input value={opt} placeholder={`Option ${String.fromCharCode(65 + oi)}`}
                  onChange={(e) => setForm({ ...form, options: form.options.map((o, x) => (x === oi ? e.target.value : o)) })} />
              </label>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Subject">
              <SelectField value={form.subjectId} placeholder="Select subject"
                onChange={(v) => setForm({ ...form, subjectId: v })}
                options={subjects.map((x) => ({ value: x.id, label: x.name }))} />
            </Field>
            <Field label="Difficulty">
              <SelectField value={form.difficulty} onChange={(v) => setForm({ ...form, difficulty: v })}
                options={[{ value: "EASY", label: "Easy" }, { value: "MEDIUM", label: "Medium" }, { value: "HARD", label: "Hard" }]} />
            </Field>
            <Field label="Marks">
              <Input type="number" min={1} step="0.5" value={form.marks}
                onChange={(e) => setForm({ ...form, marks: e.target.value })} />
            </Field>
          </div>
          <div className="flex gap-2">
            <Button type="submit" loading={save.isPending}>{editing ? "Save changes" : "Add to bank"}</Button>
            {editing ? <Button type="button" variant="outline" onClick={resetForm}>Cancel edit</Button> : null}
          </div>
        </form>
        <ConfirmDialog open={Boolean(deleting)} onOpenChange={(o) => !o && setDeleting(null)}
          title="Delete this bank question?"
          description="Questions used in a test cannot be deleted until removed from those tests. You will get an Undo option for a few seconds."
          onConfirm={() => {
            if (!deleting) return;
            const target = deleting;
            setDeleting(null);
            deleteWithUndo({
              label: "Bank question", qc, invalidate: [["tests"]],
              onConfirm: () => api(`/tests/questions/${target.id}`, { method: "DELETE" }),
            });
          }} />
      </DialogContent>
    </Dialog>
  );
}

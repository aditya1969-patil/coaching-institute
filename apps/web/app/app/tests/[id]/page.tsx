"use client";
import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { toast } from "sonner";
import {
  ArrowLeft, CheckCircle2, ChevronLeft, ChevronRight, Clock, Flag, Lock, Play, Trophy, XCircle,
} from "lucide-react";
import {
  ConfirmDialog, EmptyState, ErrorState, Field, LoadingCards, PageHeader, SearchInput, StatCard,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, ApiError, asList } from "@/lib/api";
import { invalidateAndWait, useApiMutation, useList, useOne } from "@/lib/hooks";
import { useQueryClient } from "@tanstack/react-query";
import { useRole } from "@/lib/store";
import { cn, fmtDateTime } from "@/lib/utils";

interface Question { id: string; text: string; options: string[]; marks?: number; correctIndex?: number }
interface TestDetail {
  id: string; title: string; description?: string | null; durationMinutes?: number;
  totalMarks?: number; maxScore?: number; negativeMarking?: number; negativeMarksPerQuestion?: number; marksPerQuestion?: number; questions?: Question[];
  subject?: { name: string } | null; batch?: { name: string } | null;
  status?: string; reviewAvailable?: boolean; questionCount?: number;
  scheduledAt?: string | null; endsAt?: string | null;
  windowState?: "DRAFT" | "UPCOMING" | "LIVE" | "ENDED"; rankFinal?: boolean;
}
interface Attempt {
  id: string; attemptId?: string; startedAt?: string; deadlineAt?: string;
  endsAt?: string | null; questions?: Question[]; test?: TestDetail;
}
interface MyResultRow {
  attemptId: string; studentId: string; studentName: string; score?: number; maxScore?: number;
  rank?: number; percentile?: number; totalAttempts?: number;
  correctCount?: number; wrongCount?: number; skippedCount?: number;
  negativeDeducted?: number | null; rankProvisional?: boolean;
}
interface ResultRow {
  id?: string; studentId?: string; score?: number; totalMarks?: number; maxScore?: number; rank?: number; percentile?: number;
  correctCount?: number; wrongCount?: number; skippedCount?: number; isTopper?: boolean;
  student?: { name?: string; user?: { name: string; email: string } }; studentName?: string; submittedAt?: string;
}
interface ResultDetail {
  score?: number; totalMarks?: number; maxScore?: number; rank?: number; percentile?: number;
  correctCount?: number; wrongCount?: number; skippedCount?: number;
  totalAttempts?: number; rankProvisional?: boolean; rankFinal?: boolean;
  earnedMarks?: number | null; negativeDeducted?: number | null; negativeMarksPerQuestion?: number;
  review?: { questionId: string; text: string; options: string[]; selectedIndex?: number | null; correctIndex?: number; isCorrect?: boolean | null }[];
  answers?: { questionId: string; selectedIndex?: number | null; correctIndex?: number; isCorrect?: boolean; question?: Question }[];
  questions?: (Question & { selectedIndex?: number | null })[];
  reviewAvailable?: boolean;
}

export default function TestDetailPage() {
  const { id } = useParams<{ id: string }>();
  const role = useRole();
  const isStudent = role === "STUDENT";
  const test = useOne<TestDetail>(["tests", id], `/tests/${id}`);

  return (
    <div>
      <Button variant="ghost" size="sm" className="mb-3" asChild>
        <Link href="/app/tests"><ArrowLeft /> All tests</Link>
      </Button>
      {test.isLoading ? <LoadingCards cards={2} />
      : test.isError || !test.data ? <ErrorState message={(test.error as Error)?.message} onRetry={() => test.refetch()} />
      : isStudent ? <TakeTest test={test.data} />
      : <TeacherResults test={test.data} />}
    </div>
  );
}

/* ---------------- Student: take test ---------------- */
function TakeTest({ test }: { test: TestDetail }) {
  const qc = useQueryClient();
  const [attempt, setAttempt] = React.useState<Attempt | null>(null);
  const [answers, setAnswers] = React.useState<Record<string, number>>({});
  const [current, setCurrent] = React.useState(0);
  const [marked, setMarked] = React.useState<Set<string>>(new Set());
  const [confirmSubmit, setConfirmSubmit] = React.useState(false);
  const [result, setResult] = React.useState<ResultDetail | null>(null);
  const [secondsLeft, setSecondsLeft] = React.useState<number | null>(null);
  const submittedRef = React.useRef(false);

  const questions: Question[] = attempt?.questions ?? attempt?.test?.questions ?? test.questions ?? [];
  const duration = (test.durationMinutes ?? 60) * 60;
  // Already submitted? Show the result instead of a Start button that 409s.
  const mine = useOne<{ results: MyResultRow[] }>(["tests", test.id, "my-result"], `/tests/${test.id}/my-result`);
  const myAttemptId = mine.data?.results?.[0]?.attemptId;
  const existingResult = useOne<ResultDetail>(
    ["tests", "attempt-result", myAttemptId ?? ""],
    `/tests/attempts/${myAttemptId}/result`,
    Boolean(myAttemptId) && !result,
  );

  const start = useApiMutation(
    () => api<Attempt>(`/tests/${test.id}/start`, { method: "POST", body: {} }),
    {
      silentError: true,
      onSuccess: (data) => {
        // API returns attemptId (not id) — submitting with data.id hit
        // /attempts/undefined/submit.
        setAttempt({ ...data, id: data.attemptId ?? data.id });
        const started = data.startedAt ? new Date(data.startedAt).getTime() : Date.now();
        // Timer is capped by the window end (server deadlineAt), not just duration.
        const byDuration = duration - Math.floor((Date.now() - started) / 1000);
        const byWindow = data.deadlineAt
          ? Math.floor((new Date(data.deadlineAt).getTime() - Date.now()) / 1000)
          : byDuration;
        setSecondsLeft(Math.max(0, Math.min(byDuration, byWindow)));
      },
    },
  );

  const submit = React.useCallback(async (auto = false) => {
    if (!attempt || submittedRef.current) return;
    submittedRef.current = true;
    try {
      const data = await api<ResultDetail>(`/tests/attempts/${attempt.id}/submit`, {
        body: { answers: Object.entries(answers).map(([questionId, selectedIndex]) => ({ questionId, selectedIndex })) },
      });
      let detail = data;
      try {
        detail = await api<ResultDetail>(`/tests/attempts/${attempt.id}/result`);
      } catch { /* submit response already has score */ }
      setResult({ ...data, ...detail });
      // Tests list / results must not show the pre-submit state on return.
      await invalidateAndWait(qc, [["tests"], ["results"]]);
      toast.success(auto ? "Time up — test auto-submitted" : "Test submitted");
    } catch (e) {
      submittedRef.current = false;
      toast.error(e instanceof ApiError ? e.message : "Submit failed. Please retry.");
    }
  }, [attempt, answers, qc]);

  React.useEffect(() => {
    if (secondsLeft === null || result) return;
    const t = setTimeout(() => {
      if (secondsLeft <= 1) { setSecondsLeft(0); void submit(true); }
      else setSecondsLeft(secondsLeft - 1);
    }, 1000);
    return () => clearTimeout(t);
  }, [secondsLeft, result, submit]);

  if (result) return <ResultView test={test} result={result} questions={questions} answers={answers} />;
  if (!attempt && existingResult.data) {
    return <ResultView test={test} result={existingResult.data} questions={questions} answers={answers} />;
  }

  if (!attempt) {
    return (
      <div>
        <PageHeader title={test.title} description={test.description ?? undefined} />
        <Card className="max-w-2xl"><CardContent className="space-y-4 p-6">
          <div className="flex flex-wrap gap-2">
            {test.subject?.name ? <Badge variant="secondary">{test.subject.name}</Badge> : null}
            <Badge variant="outline"><Clock className="mr-1 h-3 w-3" /> {test.durationMinutes ?? 60} minutes</Badge>
            {test.totalMarks ? <Badge variant="gold">{test.totalMarks} marks</Badge> : null}
            {(test.negativeMarksPerQuestion ?? test.negativeMarking ?? 0) > 0
              ? <Badge variant="destructive">-{test.negativeMarksPerQuestion ?? test.negativeMarking} per wrong answer</Badge>
              : <Badge variant="secondary">No negative marking</Badge>}
            {(test.questionCount ?? questions.length) > 0 ? <Badge variant="outline">{test.questionCount ?? questions.length} questions</Badge> : null}
            {test.windowState === "UPCOMING" ? <Badge variant="secondary">Upcoming</Badge>
            : test.windowState === "LIVE" ? <Badge variant="success">Live now</Badge>
            : test.windowState === "ENDED" ? <Badge variant="outline">Window closed</Badge> : null}
          </div>
          {test.scheduledAt || test.endsAt ? (
            <p className="text-sm text-muted-foreground">
              {test.scheduledAt ? `Starts ${fmtDateTime(test.scheduledAt)}` : ""}
              {test.endsAt ? `${test.scheduledAt ? " · " : ""}Ends ${fmtDateTime(test.endsAt)}` : ""}
            </p>
          ) : null}
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            <li>The timer starts when you press Start and cannot be paused.</li>
            <li>Use the question palette to jump between questions and flag ones for review.</li>
            <li>Unanswered questions score zero{(test.negativeMarksPerQuestion ?? 0) > 0 ? `; each wrong answer deducts ${test.negativeMarksPerQuestion} marks` : "; wrong answers deduct nothing"}.</li>
            <li>When time runs out{test.endsAt ? " or the window closes" : ""}, your answers are submitted automatically.</li>
          </ul>
          {test.windowState === "UPCOMING" ? (
            <p className="text-sm font-medium">This test has not started yet. Come back when the window opens.</p>
          ) : test.windowState === "ENDED" ? (
            <p className="text-sm font-medium">The attempt window for this test is closed.</p>
          ) : null}
          <Button size="lg" variant="gold" loading={start.isPending}
            disabled={test.windowState === "UPCOMING" || test.windowState === "ENDED"}
            onClick={async () => {
              try { await start.mutateAsync(undefined as never); }
              catch (e) { toast.error(e instanceof ApiError ? e.message : "Could not start the test"); }
            }}>
            <Play /> Start test
          </Button>
        </CardContent></Card>
      </div>
    );
  }

  const q = questions[current];
  const answeredCount = Object.keys(answers).length;
  const mm = String(Math.floor((secondsLeft ?? 0) / 60)).padStart(2, "0");
  const ss = String((secondsLeft ?? 0) % 60).padStart(2, "0");
  const lowTime = (secondsLeft ?? 999) < 300;

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">{test.title}</h1>
          <p className="text-sm text-muted-foreground">Question {current + 1} of {questions.length} · {answeredCount} answered</p>
        </div>
        <div className={cn("flex items-center gap-2 rounded-xl border px-4 py-2 font-mono text-lg font-bold",
          lowTime ? "border-destructive bg-destructive/10 text-destructive" : "bg-card")}>
          <Clock className="h-5 w-5" /> {mm}:{ss}
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <Card className="lg:col-span-2"><CardContent className="p-6">
          {q ? (
            <>
              <div className="mb-4 flex items-center justify-between">
                <Badge variant="secondary">Question {current + 1}</Badge>
                {q.marks ? <Badge variant="gold">{q.marks} marks</Badge> : null}
              </div>
              <p className="text-base font-medium leading-relaxed">{q.text}</p>
              <div className="mt-5 space-y-2.5">
                {(q.options ?? []).map((opt, oi) => {
                  const selected = answers[q.id] === oi;
                  return (
                    <button type="button" key={oi}
                      onClick={() => setAnswers({ ...answers, [q.id]: oi })}
                      className={cn("flex w-full items-center gap-3 rounded-xl border p-3.5 text-left text-sm transition-colors",
                        selected ? "border-primary bg-secondary font-semibold" : "hover:bg-secondary/50")}>
                      <span className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs font-bold",
                        selected ? "border-primary bg-primary text-primary-foreground" : "")}>
                        {String.fromCharCode(65 + oi)}
                      </span>
                      {opt}
                    </button>
                  );
                })}
              </div>
              <div className="mt-6 flex flex-wrap items-center gap-2">
                <Button variant="outline" disabled={current === 0} onClick={() => setCurrent(current - 1)}><ChevronLeft /> Previous</Button>
                <Button variant="outline" onClick={() => {
                  const next = new Set(marked);
                  if (next.has(q.id)) next.delete(q.id); else next.add(q.id);
                  setMarked(next);
                }}>
                  <Flag className={marked.has(q.id) ? "text-gold" : ""} /> {marked.has(q.id) ? "Flagged" : "Flag for review"}
                </Button>
                {answers[q.id] !== undefined ? (
                  <Button variant="ghost" onClick={() => {
                    const next = { ...answers }; delete next[q.id]; setAnswers(next);
                  }}>Clear answer</Button>
                ) : null}
                <span className="flex-1" />
                {current < questions.length - 1 ? (
                  <Button onClick={() => setCurrent(current + 1)}>Next <ChevronRight /></Button>
                ) : (
                  <Button variant="gold" onClick={() => setConfirmSubmit(true)}>Submit test</Button>
                )}
              </div>
            </>
          ) : <EmptyState title="No questions in this test" />}
        </CardContent></Card>

        <Card><CardHeader><CardTitle>Question palette</CardTitle></CardHeader>
          <CardContent>
            <div className="grid grid-cols-6 gap-2">
              {questions.map((qq, i) => (
                <button type="button" key={qq.id} onClick={() => setCurrent(i)}
                  className={cn("flex h-10 items-center justify-center rounded-lg border text-sm font-semibold",
                    i === current ? "ring-2 ring-ring" : "",
                    answers[qq.id] !== undefined ? "border-primary bg-primary text-primary-foreground"
                    : marked.has(qq.id) ? "border-gold bg-accent text-accent-foreground"
                    : "bg-card hover:bg-secondary")}>
                  {i + 1}
                </button>
              ))}
            </div>
            <div className="mt-4 space-y-1.5 text-xs text-muted-foreground">
              <p><span className="mr-2 inline-block h-3 w-3 rounded bg-primary align-middle" /> Answered ({answeredCount})</p>
              <p><span className="mr-2 inline-block h-3 w-3 rounded bg-accent align-middle" /> Flagged for review ({marked.size})</p>
              <p><span className="mr-2 inline-block h-3 w-3 rounded border align-middle" /> Not answered ({questions.length - answeredCount})</p>
            </div>
            <Button variant="gold" className="mt-5 w-full" onClick={() => setConfirmSubmit(true)}>Submit test</Button>
          </CardContent>
        </Card>
      </div>

      <ConfirmDialog open={confirmSubmit} onOpenChange={setConfirmSubmit}
        title="Submit this test?"
        description={`You answered ${answeredCount} of ${questions.length} questions. You cannot change answers after submitting.`}
        confirmLabel="Submit now"
        onConfirm={() => { setConfirmSubmit(false); void submit(false); }} />
    </div>
  );
}

function ResultView({ test, result, questions, answers }: {
  test: TestDetail; result: ResultDetail; questions: Question[]; answers: Record<string, number>;
}) {
  const review = result.review?.map((r) => ({
    questionId: r.questionId, selectedIndex: r.selectedIndex ?? answers[r.questionId] ?? null,
    correctIndex: r.correctIndex, isCorrect: r.isCorrect ?? undefined,
    question: { id: r.questionId, text: r.text, options: r.options, correctIndex: r.correctIndex },
  })) ?? result.answers ?? (result.questions ?? []).map((q) => ({
    questionId: q.id, selectedIndex: q.selectedIndex ?? answers[q.id] ?? null,
    correctIndex: q.correctIndex, question: q,
  }));
  const questionById = new Map(questions.map((q) => [q.id, q]));
  return (
    <div>
      <PageHeader title={`Result — ${test.title}`} description="Your score, rank and answer review." />
      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Score" value={`${result.score ?? "—"}${result.maxScore ?? result.totalMarks ?? test.totalMarks ? ` / ${result.maxScore ?? result.totalMarks ?? test.totalMarks}` : ""}`} icon={<Trophy />} />
        <StatCard label={result.rankProvisional ? "Rank (provisional)" : "Rank"} value={result.rank ?? "—"} icon={<Trophy />}
          sub={result.totalAttempts ? `of ${result.totalAttempts} submitted${result.rankProvisional ? " · final after the test closes" : ""}` : "Among submitted attempts"} />
        <StatCard label="Percentile" value={result.percentile !== undefined ? `${Number(result.percentile).toFixed(1)}` : "—"} icon={<Trophy />} />
        <StatCard label="Correct / Wrong / Skipped" value={`${result.correctCount ?? "—"} / ${result.wrongCount ?? "—"} / ${result.skippedCount ?? "—"}`} icon={<CheckCircle2 />} />
      </div>
      {result.earnedMarks !== null && result.earnedMarks !== undefined ? (
        <p className="mb-6 text-sm text-muted-foreground">
          Marks earned: <span className="font-semibold text-foreground">{result.earnedMarks}</span>
          {(result.negativeDeducted ?? 0) > 0
            ? <> · Negative marking deducted: <span className="font-semibold text-destructive">-{result.negativeDeducted}</span> ({result.wrongCount} wrong × {result.negativeMarksPerQuestion})</>
            : " · No negative marks deducted"}
        </p>
      ) : null}
      {review.length === 0 || result.reviewAvailable === false ? (
        <EmptyState title="Answer review not available yet" description="Your score is final. The answer review opens after your teacher closes the test, so early finishers cannot leak answers." />
      ) : (
        <div className="space-y-4">
          {review.map((a, i) => {
            const q = a.question ?? questionById.get(a.questionId);
            if (!q) return null;
            const selected = a.selectedIndex ?? answers[a.questionId] ?? null;
            const correct = a.correctIndex ?? q.correctIndex;
            const isCorrect = ("isCorrect" in a ? a.isCorrect : undefined) ?? (selected !== null && selected === correct);
            return (
              <Card key={a.questionId}><CardContent className="p-5">
                <div className="mb-2 flex items-center gap-2">
                  <Badge variant="secondary">Q{i + 1}</Badge>
                  {selected === null ? <Badge variant="outline">Skipped</Badge>
                  : isCorrect ? <Badge variant="success"><CheckCircle2 className="mr-1 h-3 w-3" /> Correct</Badge>
                  : <Badge variant="destructive"><XCircle className="mr-1 h-3 w-3" /> Wrong</Badge>}
                </div>
                <p className="font-medium">{q.text}</p>
                <div className="mt-3 space-y-1.5 text-sm">
                  {(q.options ?? []).map((opt, oi) => (
                    <p key={oi} className={cn("rounded-lg px-3 py-2",
                      oi === correct ? "bg-success/10 font-semibold text-success"
                      : oi === selected ? "bg-destructive/10 font-semibold text-destructive"
                      : "text-muted-foreground")}>
                      {String.fromCharCode(65 + oi)}. {opt}
                      {oi === correct ? " — correct answer" : oi === selected ? " — your answer" : ""}
                    </p>
                  ))}
                </div>
              </CardContent></Card>
            );
          })}
        </div>
      )}
      <Button className="mt-6" asChild><Link href="/app/tests"><ArrowLeft /> Back to tests</Link></Button>
    </div>
  );
}

/* ---------------- Teacher/Admin/Parent: results ---------------- */
function TeacherResults({ test }: { test: TestDetail }) {
  const role = useRole();
  const canManage = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const [offlineOpen, setOfflineOpen] = React.useState(false);
  const results = useList<ResultRow>(["results", test.id], `/tests/${test.id}/results`, canManage);
  const mine = useOne<{ results: MyResultRow[] }>(
    ["tests", test.id, "my-result"], `/tests/${test.id}/my-result`, role === "PARENT",
  );
  const closeTest = useApiMutation(
    () => api(`/tests/${test.id}`, { method: "PATCH", body: { status: "CLOSED" } }),
    { invalidate: [["tests"]], success: "Test closed — answer review is now available to students" },
  );
  const removeQuestion = useApiMutation(
    (questionId: string) => api(`/tests/${test.id}/questions/${questionId}`, { method: "DELETE" }),
    { invalidate: [["tests"]], success: "Question removed from test" },
  );
  const rows = [...(results.data ?? [])].sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999) || (b.score ?? 0) - (a.score ?? 0));

  return (
    <div>
      <PageHeader title={test.title}
        description={`${test.subject?.name ?? ""}${test.batch?.name ? ` · ${test.batch.name}` : ""} · ${test.durationMinutes ?? 60} min${test.totalMarks ? ` · ${test.totalMarks} marks` : ""}`}
        action={canManage ? (
          <div className="flex gap-2">
            {test.status === "PUBLISHED" ? (
              <Button variant="outline" loading={closeTest.isPending} onClick={() => closeTest.mutate(undefined as never)}>
                <Lock /> Close test
              </Button>
            ) : test.status === "CLOSED" ? (
              <Badge variant="secondary">Closed · review available to students</Badge>
            ) : null}
            <Button variant="outline" onClick={() => setOfflineOpen(true)}>Enter offline marks</Button>
          </div>
        ) : undefined} />
      {role === "PARENT" ? (
        mine.isLoading ? <LoadingCards cards={2} />
        : (mine.data?.results ?? []).length === 0 ? (
          <EmptyState title="No result yet" description="Your child's score and rank appear here after they submit the test." />
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {(mine.data?.results ?? []).map((r) => (
              <Card key={r.attemptId}><CardContent className="space-y-2 p-5">
                <p className="font-semibold">{r.studentName}</p>
                <p className="text-2xl font-bold">{r.score ?? "—"}{r.maxScore ? ` / ${r.maxScore}` : ""}</p>
                <p className="text-sm text-muted-foreground">
                  Rank {r.rank ?? "—"}{r.totalAttempts ? ` of ${r.totalAttempts}` : ""}
                  {r.rankProvisional ? " (provisional — final after the test closes)" : ""}
                  {r.percentile !== undefined ? ` · Percentile ${Number(r.percentile).toFixed(1)}` : ""}
                </p>
                <p className="text-sm text-muted-foreground">
                  Correct {r.correctCount ?? "—"} · Wrong {r.wrongCount ?? "—"} · Skipped {r.skippedCount ?? "—"}
                  {(r.negativeDeducted ?? 0) > 0 ? ` · Negative deducted -${r.negativeDeducted}` : ""}
                </p>
              </CardContent></Card>
            ))}
          </div>
        )
      ) : !canManage ? (
        <EmptyState title="Results are shared by the institute" description="Ask your teacher or check Notifications for the result announcement." />
      ) : results.isLoading ? <LoadingCards cards={2} />
      : results.isError ? <ErrorState message={(results.error as Error)?.message} onRetry={() => results.refetch()} />
      : rows.length === 0 ? <EmptyState title="No submissions yet" description="Ranks appear here as students submit the test." />
      : (
        <Card><CardContent className="p-0"><Table>
          <TableHeader><TableRow><TableHead>Rank{test.rankFinal === false ? " (provisional)" : ""}</TableHead><TableHead>Student</TableHead><TableHead>Score</TableHead><TableHead>Correct / Wrong / Skipped</TableHead><TableHead>Percentile</TableHead></TableRow></TableHeader>
          <TableBody>
            {rows.map((r, i) => (
              <TableRow key={r.id ?? r.studentId ?? i} className={i < 3 ? "bg-accent/40" : ""}>
                <TableCell>
                  <span className="inline-flex items-center gap-1.5 font-bold">
                    {i < 3 ? <Trophy className="h-4 w-4 text-gold" /> : null} {r.rank ?? i + 1}
                  </span>
                </TableCell>
                <TableCell className="font-semibold">{r.student?.user?.name ?? r.student?.name ?? r.studentName ?? "Student"}</TableCell>
                <TableCell className="font-semibold">{r.score ?? "—"}{r.maxScore ?? r.totalMarks ?? test.totalMarks ? ` / ${r.maxScore ?? r.totalMarks ?? test.totalMarks}` : ""}</TableCell>
                <TableCell>{r.correctCount ?? "—"} / {r.wrongCount ?? "—"} / {r.skippedCount ?? "—"}</TableCell>
                <TableCell>{r.percentile !== undefined ? Number(r.percentile).toFixed(1) : "—"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table></CardContent></Card>
      )}
      {test.questions && test.questions.length > 0 ? (
        <Card className="mt-6">
          <CardHeader><CardTitle>Questions ({test.questions.length})</CardTitle></CardHeader>
          <CardContent>
            <ol className="list-decimal space-y-2 pl-5 text-sm">
              {test.questions.map((q) => (
                <li key={q.id}>
                  <span className="inline-flex items-center gap-2">
                    {q.text}
                    {q.marks ? <Badge variant="outline">{q.marks} marks</Badge> : null}
                    {canManage && test.status !== "CLOSED" ? (
                      <Button type="button" size="sm" variant="ghost" aria-label="Remove question from test"
                        loading={removeQuestion.isPending}
                        onClick={() => removeQuestion.mutate(q.id)}>
                        <XCircle className="text-destructive" />
                      </Button>
                    ) : null}
                  </span>
                </li>
              ))}
            </ol>
            {canManage ? (
              <p className="mt-3 text-xs text-muted-foreground">
                Questions can be removed only before any student attempts the test.
              </p>
            ) : null}
          </CardContent>
        </Card>
      ) : null}
      <OfflineMarksDialog open={offlineOpen} onOpenChange={setOfflineOpen} testId={test.id} />
    </div>
  );
}

function OfflineMarksDialog({ open, onOpenChange, testId }: { open: boolean; onOpenChange: (o: boolean) => void; testId: string }) {
  const [search, setSearch] = React.useState("");
  const [studentId, setStudentId] = React.useState("");
  const [score, setScore] = React.useState("");
  const students = useList<{ id: string; name?: string; email?: string; user?: { name: string; email: string } }>(
    ["students", "offline", search], `/students${search ? `?search=${encodeURIComponent(search)}` : ""}`, open,
  );
  const save = useApiMutation(
    () => api(`/tests/${testId}/offline-marks`, { body: { studentId, score: Number(score) } }),
    { invalidate: [["results"]], success: "Offline marks recorded", onSuccess: () => { setScore(""); setStudentId(""); } },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Enter offline marks</DialogTitle></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (!studentId) return toast.error("Select a student");
          if (score === "" || Number.isNaN(Number(score))) return toast.error("Enter the score");
          save.mutate(undefined as never);
        }}>
          <Field label="Find student"><SearchInput value={search} onChange={setSearch} /></Field>
          <div className="max-h-48 space-y-1 overflow-y-auto rounded-lg border p-2">
            {asList<{ id: string; name?: string; email?: string; user?: { name: string; email: string } }>(students.data).map((s) => (
              <button type="button" key={s.id} onClick={() => setStudentId(s.id)}
                className={cn("block w-full rounded-md px-3 py-2 text-left text-sm hover:bg-secondary",
                  studentId === s.id ? "bg-secondary font-semibold" : "")}>
                {s.user?.name ?? s.name} <span className="text-xs text-muted-foreground">{s.user?.email ?? s.email}</span>
              </button>
            ))}
          </div>
          <Field label="Score"><Input type="number" step="0.5" value={score} onChange={(e) => setScore(e.target.value)} required /></Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Done</Button>
            <Button type="submit" loading={save.isPending}>Save marks</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

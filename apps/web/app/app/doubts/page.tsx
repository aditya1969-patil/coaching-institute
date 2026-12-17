"use client";
import * as React from "react";
import { toast } from "sonner";
import { CheckCircle2, HelpCircle, MessageSquareReply, Plus, Trash2 } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ConfirmDialog, EmptyState, ErrorState, Field, LoadingRows, PageHeader, SearchInput,
  SelectField, SortSelect, StatusBadge,
} from "@/components/common";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, asList } from "@/lib/api";
import { deleteWithUndo, useApiMutation, useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { ALL_CHILDREN, ChildSwitcher, useParentChildren } from "@/components/child-switcher";
import { fmtDateTime, initials, titleCase } from "@/lib/utils";

interface Reply { id: string; body?: string; text?: string; createdAt: string; author?: { name: string } | null; user?: { name: string } | null }
interface Doubt {
  id: string; studentId?: string; title?: string; question?: string; body?: string; status: string; createdAt: string;
  subject?: { name: string } | null; student?: { name?: string; user?: { name: string } } | null;
  askedBy?: { name: string } | null; replies?: Reply[];
}
interface Subject { id: string; name: string }

export default function DoubtsPage() {
  const role = useRole();
  const canReply = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const canAsk = role === "STUDENT" || role === "PARENT";
  const isParent = role === "PARENT";
  const [childId, setChildId] = React.useState(ALL_CHILDREN);
  const { children } = useParentChildren();
  const qc = useQueryClient();
  const [status, setStatus] = React.useState("ALL");
  const [search, setSearch] = React.useState("");
  const [sort, setSort] = React.useState("createdAt:desc");
  const [deleting, setDeleting] = React.useState<Doubt | null>(null);
  const canDeleteAny = role === "OWNER" || role === "ADMIN";
  const [askOpen, setAskOpen] = React.useState(false);
  const [replyText, setReplyText] = React.useState<Record<string, string>>({});

  const doubtParams = new URLSearchParams({
    ...(status !== "ALL" ? { status } : {}),
    ...(search ? { search } : {}),
    sort,
  });
  const doubts = useList<Doubt>(
    ["doubts", status, search, sort],
    `/doubts?${doubtParams.toString()}`,
  );
  const subjects = useList<Subject>(["subjects", "all"], "/subjects", canAsk);

  const reply = useApiMutation(
    (v: { id: string; body: string }) => api(`/doubts/${v.id}/reply`, { body: { reply: v.body } }),
    { invalidate: [["doubts"]], success: "Reply posted" },
  );
  const setDoubtStatus = useApiMutation(
    (v: { id: string; status: string }) => api(`/doubts/${v.id}`, { method: "PATCH", body: { status: v.status } }),
    { invalidate: [["doubts"]], success: "Doubt updated" },
  );

  return (
    <div>
      <PageHeader title="Doubt Desk" description={canReply ? "Answer student doubts and mark them resolved." : isParent ? "Ask a doubt on behalf of your child — teacher answers appear here and in notifications." : "Ask your teachers — answers appear here and in notifications."}
        action={canAsk ? <Button onClick={() => setAskOpen(true)}><Plus /> Ask a doubt</Button> : undefined} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
      <SearchInput value={search} onChange={setSearch} placeholder="Search doubts…" />
      <div className="w-52">
        <SelectField value={status} onChange={setStatus} placeholder="All doubts"
          options={[{ value: "ALL", label: "All doubts" }, ...["OPEN", "ANSWERED", "RESOLVED"].map((s) => ({ value: s, label: titleCase(s) }))]} />
      </div>
      <div className="w-44">
        <SortSelect value={sort} onChange={setSort} options={[
          { value: "createdAt:desc", label: "Newest first" },
          { value: "createdAt:asc", label: "Oldest first" },
          { value: "status:asc", label: "Status" },
        ]} />
      </div>
      <Badge variant="secondary">{(doubts.data ?? []).length} doubts</Badge>
      {isParent ? <ChildSwitcher value={childId} onChange={setChildId} kids={children} /> : null}
      </div>

      {doubts.isLoading ? <LoadingRows />
      : doubts.isError ? <ErrorState message={(doubts.error as Error)?.message} onRetry={() => doubts.refetch()} />
      : (doubts.data ?? []).length === 0 ? (
        <EmptyState title="No doubts here" description={isParent ? "Ask a doubt for your child and the teacher's answer will appear here." : canAsk ? "Stuck on a concept? Ask your first doubt." : "Student doubts will appear here."}
          action={canAsk ? <Button onClick={() => setAskOpen(true)}><Plus /> Ask a doubt</Button> : undefined} />
      ) : (
        <div className="space-y-4">
          {(doubts.data ?? []).filter((d) => !isParent || childId === ALL_CHILDREN || d.studentId === childId).map((d) => {
            const asker = d.student?.user?.name ?? d.student?.name ?? d.askedBy?.name ?? "Student";
            const replies = asList<Reply>(d.replies ?? []);
            return (
              <Card key={d.id}><CardContent className="p-5">
                <div className="flex items-start gap-3">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-secondary text-primary"><HelpCircle className="h-5 w-5" /></span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold">{d.title ?? d.question ?? "Doubt"}</p>
                      <StatusBadge status={d.status} />
                      {d.subject?.name ? <Badge variant="secondary">{d.subject.name}</Badge> : null}
                    </div>
                    {d.body && d.body !== d.title ? <p className="mt-1 text-sm text-muted-foreground">{d.body}</p> : null}
                    <p className="mt-1 text-xs text-muted-foreground">{asker} · {fmtDateTime(d.createdAt)}</p>
                    {canAsk || canDeleteAny ? (
                      <div className="mt-2">
                        <Button size="sm" variant="ghost" onClick={() => setDeleting(d)}>
                          <Trash2 className="text-destructive" /> Delete doubt
                        </Button>
                      </div>
                    ) : null}

                    {replies.length > 0 ? (
                      <ul className="mt-4 space-y-3 border-l-2 border-secondary pl-4">
                        {replies.map((r) => (
                          <li key={r.id} className="flex gap-2.5">
                            <Avatar className="h-8 w-8"><AvatarFallback>{initials(r.author?.name ?? r.user?.name)}</AvatarFallback></Avatar>
                            <div>
                              <p className="text-sm"><span className="font-semibold">{r.author?.name ?? r.user?.name ?? "Teacher"}</span>
                                <span className="ml-2 text-xs text-muted-foreground">{fmtDateTime(r.createdAt)}</span></p>
                              <p className="text-sm text-muted-foreground">{r.body ?? r.text}</p>
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : null}

                    {canReply ? (
                      <div className="mt-4 flex flex-wrap gap-2">
                        <Input className="min-w-56 flex-1" placeholder="Write your answer…"
                          value={replyText[d.id] ?? ""}
                          onChange={(e) => setReplyText({ ...replyText, [d.id]: e.target.value })} />
                        <Button loading={reply.isPending}
                          onClick={() => {
                            const body = (replyText[d.id] ?? "").trim();
                            if (!body) return toast.error("Write an answer first");
                            reply.mutate({ id: d.id, body }, { onSuccess: () => setReplyText({ ...replyText, [d.id]: "" }) });
                          }}>
                          <MessageSquareReply /> Reply
                        </Button>
                        {d.status !== "RESOLVED" ? (
                          <Button variant="outline" loading={setDoubtStatus.isPending}
                            onClick={() => setDoubtStatus.mutate({ id: d.id, status: "RESOLVED" })}>
                            <CheckCircle2 /> Mark resolved
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              </CardContent></Card>
            );
          })}
        </div>
      )}

      <AskDialog open={askOpen} onOpenChange={setAskOpen} subjects={subjects.data ?? []} kids={isParent ? children : []} />
      <ConfirmDialog open={Boolean(deleting)} onOpenChange={(o) => !o && setDeleting(null)}
        title="Delete this doubt?"
        description="The doubt and its replies will be removed. You will get an Undo option for a few seconds."
        onConfirm={() => {
          if (!deleting) return;
          const target = deleting;
          setDeleting(null);
          deleteWithUndo({
            label: "Doubt", qc, invalidate: [["doubts"]],
            onConfirm: () => api(`/doubts/${target.id}`, { method: "DELETE" }),
          });
        }} />
    </div>
  );
}

function AskDialog({ open, onOpenChange, subjects, kids }: { open: boolean; onOpenChange: (o: boolean) => void; subjects: Subject[]; kids: { childId: string; childName: string | null }[] }) {
  const [form, setForm] = React.useState({ title: "", body: "", subjectId: "", studentId: "" });
  const ask = useApiMutation(
    () => api("/doubts", { body: { title: form.title, body: form.body || undefined, subjectId: form.subjectId || undefined, studentId: form.studentId || undefined } }),
    { invalidate: [["doubts"]], success: "Doubt posted — your teacher has been notified", onSuccess: () => onOpenChange(false) },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Ask a doubt</DialogTitle></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (kids.length > 0 && !form.studentId) return toast.error("Select which child this doubt is for");
          if (form.title.trim().length < 5) return toast.error("Describe the doubt in a few words");
          ask.mutate(undefined as never);
        }}>
          {kids.length > 0 ? (
            <Field label="For which child?">
              <SelectField value={form.studentId} onChange={(v) => setForm({ ...form, studentId: v })} placeholder="Select child"
                options={kids.map((c) => ({ value: c.childId, label: c.childName ?? "Child" }))} />
            </Field>
          ) : null}
          <Field label={kids.length > 0 ? "The doubt" : "Your doubt"}><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Why is torque zero about the centre of mass here?" required /></Field>
          <Field label="Subject">
            <SelectField value={form.subjectId} onChange={(v) => setForm({ ...form, subjectId: v })} placeholder="Select subject"
              options={subjects.map((s) => ({ value: s.id, label: s.name }))} />
          </Field>
          <Field label="Details (optional)"><Textarea value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} placeholder="Chapter, question number, where you got stuck…" rows={4} /></Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={ask.isPending}>Post doubt</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

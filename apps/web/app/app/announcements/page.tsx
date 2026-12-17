"use client";
import * as React from "react";
import { toast } from "sonner";
import { Megaphone, Plus } from "lucide-react";
import {
  EmptyState, ErrorState, Field, LoadingRows, PageHeader, SelectField,
} from "@/components/common";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useApiMutation, useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { fmtDateTime, initials, titleCase } from "@/lib/utils";

interface Announcement {
  id: string; title: string; body: string; audience: string; createdAt: string;
  batch?: { name: string } | null; createdBy?: { name: string } | null; author?: { name: string } | null;
}
interface Batch { id: string; name: string }

export default function AnnouncementsPage() {
  const role = useRole();
  const canPost = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const [createOpen, setCreateOpen] = React.useState(false);
  const announcements = useList<Announcement>(["announcements"], "/announcements");
  const batches = useList<Batch>(["batches"], "/batches", canPost);

  return (
    <div>
      <PageHeader title="Announcements" description="Institute notices reach the right audience instantly, with notifications."
        action={canPost ? <Button onClick={() => setCreateOpen(true)}><Plus /> New announcement</Button> : undefined} />
      {announcements.isLoading ? <LoadingRows />
      : announcements.isError ? <ErrorState message={(announcements.error as Error)?.message} onRetry={() => announcements.refetch()} />
      : (announcements.data ?? []).length === 0 ? (
        <EmptyState title="No announcements" description="Holiday notices, test schedules and results will appear here."
          action={canPost ? <Button onClick={() => setCreateOpen(true)}><Plus /> New announcement</Button> : undefined} />
      ) : (
        <div className="space-y-4">
          {(announcements.data ?? []).map((a) => {
            const author = a.createdBy?.name ?? a.author?.name ?? "Institute";
            return (
              <Card key={a.id}><CardContent className="p-5">
                <div className="flex items-start gap-3">
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent text-accent-foreground"><Megaphone className="h-5 w-5" /></span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold">{a.title}</p>
                      <Badge variant="secondary">{a.audience === "BATCH" ? (a.batch?.name ?? "Batch") : a.audience === "ALL" ? "Everyone" : titleCase(a.audience)}</Badge>
                    </div>
                    <p className="mt-1.5 whitespace-pre-wrap text-sm text-muted-foreground">{a.body}</p>
                    <p className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
                      <Avatar className="h-6 w-6"><AvatarFallback className="text-[10px]">{initials(author)}</AvatarFallback></Avatar>
                      {author} · {fmtDateTime(a.createdAt)}
                    </p>
                  </div>
                </div>
              </CardContent></Card>
            );
          })}
        </div>
      )}
      <CreateDialog open={createOpen} onOpenChange={setCreateOpen} batches={batches.data ?? []} isTeacher={role === "TEACHER"} />
    </div>
  );
}

function CreateDialog({ open, onOpenChange, batches, isTeacher }: { open: boolean; onOpenChange: (o: boolean) => void; batches: Batch[]; isTeacher: boolean }) {
  const [form, setForm] = React.useState({ title: "", body: "", audience: "ALL", batchId: "" });
  const create = useApiMutation(
    () => api("/announcements", {
      body: { title: form.title, body: form.body, audience: form.audience, batchId: form.audience === "BATCH" ? form.batchId : undefined },
    }),
    { invalidate: [["announcements"], ["notifications"]], success: "Announcement posted and notifications sent", onSuccess: () => onOpenChange(false) },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New announcement</DialogTitle>
          <DialogDescription>Everyone in the chosen audience gets a live notification.</DialogDescription>
        </DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (form.title.trim().length < 3) return toast.error("Enter a title");
          if (form.body.trim().length < 3) return toast.error("Write the announcement");
          if (form.audience === "BATCH" && !form.batchId) return toast.error("Select the batch");
          create.mutate(undefined as never);
        }}>
          <Field label="Title"><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Sunday mock test — reporting time 9:30 AM" required /></Field>
          <Field label="Message"><Textarea value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} rows={4} required /></Field>
          <Field label="Audience">
            <SelectField value={form.audience} onChange={(v) => setForm({ ...form, audience: v })}
              options={(isTeacher ? ["ALL", "STUDENTS", "BATCH"] : ["ALL", "STUDENTS", "PARENTS", "TEACHERS", "BATCH"]).map((a) => ({ value: a, label: a === "ALL" ? "Everyone" : a === "BATCH" ? "One batch" : titleCase(a) }))} />
          </Field>
          {form.audience === "BATCH" ? (
            <Field label="Batch">
              <SelectField value={form.batchId} onChange={(v) => setForm({ ...form, batchId: v })} placeholder="Select batch"
                options={batches.map((b) => ({ value: b.id, label: b.name }))} />
            </Field>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={create.isPending}><Megaphone /> Post announcement</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

"use client";
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { LayoutGrid, List, Phone, Plus, Trash2, UserCheck } from "lucide-react";
import {
  ConfirmDialog, EmptyState, ErrorState, Field, LoadingRows, PageHeader,
  SearchInput, SelectField, StatusBadge,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { CredentialsDialog, hasCredentials, type AdmissionResult } from "@/components/credentials-dialog";
import { api } from "@/lib/api";
import { deleteWithUndo, useApiMutation, useList } from "@/lib/hooks";
import { fmtDate, inr, instituteCalendarDate, titleCase } from "@/lib/utils";

interface Enquiry { id: string; name: string; phone: string; email?: string | null; status: string; source?: string | null; notes?: string | null; message?: string | null; followUpAt?: string | null; courseId?: string | null; course?: { name: string } | null; createdAt: string }
interface Course { id: string; name: string; fee?: number | null }
interface Batch { id: string; name: string; courseId?: string }

const STATUSES = ["NEW", "CONTACTED", "FOLLOW_UP", "VISIT_SCHEDULED", "CONVERTED", "LOST"];

export default function EnquiriesPage() {
  const qc = useQueryClient();
  const [view, setView] = React.useState<"table" | "board">("table");
  const [status, setStatus] = React.useState("ALL");
  const [search, setSearch] = React.useState("");
  const [createOpen, setCreateOpen] = React.useState(false);
  const [converting, setConverting] = React.useState<Enquiry | null>(null);
  const [editing, setEditing] = React.useState<Enquiry | null>(null);
  const [deleting, setDeleting] = React.useState<Enquiry | null>(null);

  const enquiries = useList<Enquiry>(["enquiries", status], status === "ALL" ? "/enquiries" : `/enquiries?status=${status}`);
  const courses = useList<Course>(["courses"], "/courses");
  const batches = useList<Batch>(["batches"], "/batches");

  const rows = (enquiries.data ?? []).filter((e) =>
    `${e.name} ${e.phone} ${e.email ?? ""}`.toLowerCase().includes(search.toLowerCase()));

  const update = useApiMutation(
    (v: { id: string; body: Record<string, unknown> }) => api(`/enquiries/${v.id}`, { method: "PATCH", body: v.body }),
    { invalidate: [["enquiries"]], success: "Enquiry updated", onSuccess: () => setEditing(null) },
  );

  return (
    <div>
      <PageHeader title="Enquiries" description="Front-desk CRM: capture, follow up and convert enquiries into admissions."
        action={
          <>
            <div className="flex rounded-md border">
              <Button variant={view === "table" ? "secondary" : "ghost"} size="sm" onClick={() => setView("table")}><List /> Table</Button>
              <Button variant={view === "board" ? "secondary" : "ghost"} size="sm" onClick={() => setView("board")}><LayoutGrid /> Board</Button>
            </div>
            <Button onClick={() => setCreateOpen(true)}><Plus /> New enquiry</Button>
          </>
        } />

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search name, phone or email…" />
        <div className="w-52">
          <SelectField value={status} onChange={setStatus} placeholder="All statuses"
            options={[{ value: "ALL", label: "All statuses" }, ...STATUSES.map((s) => ({ value: s, label: titleCase(s) }))]} />
        </div>
        <Badge variant="secondary">{rows.length} enquiries</Badge>
      </div>

      {enquiries.isLoading ? <LoadingRows />
      : enquiries.isError ? <ErrorState message={(enquiries.error as Error)?.message} onRetry={() => enquiries.refetch()} />
      : rows.length === 0 ? (
        <EmptyState title="No enquiries here" description="Walk-in, phone and website enquiries will appear here. Add the first one."
          action={<Button onClick={() => setCreateOpen(true)}><Plus /> New enquiry</Button>} />
      ) : view === "board" ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {STATUSES.map((s) => {
            const col = rows.filter((e) => e.status === s);
            return (
              <div key={s} className="rounded-xl bg-secondary/50 p-3">
                <p className="mb-3 flex items-center justify-between px-1 text-sm font-semibold">
                  {titleCase(s)} <Badge variant="secondary">{col.length}</Badge>
                </p>
                <div className="space-y-3">
                  {col.length === 0 ? <p className="px-1 pb-2 text-xs text-muted-foreground">Nothing here</p> : col.map((e) => (
                    <Card key={e.id}><CardContent className="p-4">
                      <p className="font-semibold">{e.name}</p>
                      <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground"><Phone className="h-3 w-3" /> {e.phone}</p>
                      {e.course?.name ? <Badge variant="outline" className="mt-2">{e.course.name}</Badge> : null}
                      {e.followUpAt ? <p className="mt-2 text-xs text-gold">Follow up {fmtDate(e.followUpAt)}</p> : null}
                      <div className="mt-3 flex gap-2">
                        <Button size="sm" variant="outline" onClick={() => setEditing(e)}>Update</Button>
                        {e.status !== "CONVERTED" ? <Button size="sm" onClick={() => setConverting(e)}><UserCheck /> Convert</Button> : null}
                      </div>
                    </CardContent></Card>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <Card><CardContent className="p-0">
          <Table>
            <TableHeader><TableRow>
              <TableHead>Name</TableHead><TableHead>Contact</TableHead><TableHead>Course</TableHead>
              <TableHead>Status</TableHead><TableHead>Follow-up</TableHead><TableHead>Received</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {rows.map((e) => (
                <TableRow key={e.id}>
                  <TableCell className="font-semibold">{e.name}</TableCell>
                  <TableCell><p>{e.phone}</p><p className="text-xs text-muted-foreground">{e.email ?? ""}</p></TableCell>
                  <TableCell>{e.course?.name ?? "—"}</TableCell>
                  <TableCell><StatusBadge status={e.status} /></TableCell>
                  <TableCell>{e.followUpAt ? fmtDate(e.followUpAt) : "—"}</TableCell>
                  <TableCell>{fmtDate(e.createdAt)}</TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-1.5">
                      <Button size="sm" variant="outline" onClick={() => setEditing(e)}>Update</Button>
                      {e.status !== "CONVERTED" ? (
                        <Button size="sm" onClick={() => setConverting(e)}><UserCheck /> Convert</Button>
                      ) : null}
                      <Button size="sm" variant="ghost" aria-label="Delete enquiry" onClick={() => setDeleting(e)}>
                        <Trash2 className="text-destructive" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent></Card>
      )}

      <CreateEnquiryDialog open={createOpen} onOpenChange={setCreateOpen} courses={courses.data ?? []} />
      {editing ? (
        <EditEnquiryDialog enquiry={editing} onClose={() => setEditing(null)}
          saving={update.isPending}
          onSave={(body) => update.mutate({ id: editing.id, body })} />
      ) : null}
      {converting ? (
        <ConvertDialog enquiry={converting} courses={courses.data ?? []} batches={batches.data ?? []}
          onClose={() => setConverting(null)} />
      ) : null}
      <ConfirmDialog open={Boolean(deleting)} onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete enquiry from ${deleting?.name ?? ""}?`}
        description="You will get an Undo option for a few seconds after confirming."
        onConfirm={() => {
          if (!deleting) return;
          const target = deleting;
          setDeleting(null);
          deleteWithUndo({
            label: `Enquiry (${target.name})`, qc, invalidate: [["enquiries"]],
            onConfirm: () => api(`/enquiries/${target.id}`, { method: "DELETE" }),
          });
        }} />
    </div>
  );
}

function CreateEnquiryDialog({ open, onOpenChange, courses }: { open: boolean; onOpenChange: (o: boolean) => void; courses: Course[] }) {
  const [form, setForm] = React.useState({ name: "", phone: "", email: "", courseId: "", source: "WALK_IN", notes: "" });
  const create = useApiMutation(
    () => api("/enquiries", { body: { ...form, email: form.email || undefined, courseId: form.courseId || undefined } }),
    { invalidate: [["enquiries"]], success: "Enquiry added", onSuccess: () => { onOpenChange(false); setForm({ name: "", phone: "", email: "", courseId: "", source: "WALK_IN", notes: "" }); } },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>New enquiry</DialogTitle><DialogDescription>Walk-in or phone enquiry captured at the front desk.</DialogDescription></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (form.name.trim().length < 2) return toast.error("Enter the student's name");
          if (form.phone.trim().length < 10) return toast.error("Enter a valid phone number");
          create.mutate(undefined as never);
        }}>
          <Field label="Student name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Phone"><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} inputMode="tel" required /></Field>
            <Field label="Email (optional)"><Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Interested course">
              <SelectField value={form.courseId} onChange={(v) => setForm({ ...form, courseId: v })} placeholder="Select course"
                options={courses.map((c) => ({ value: c.id, label: c.name }))} />
            </Field>
            <Field label="Source">
              <SelectField value={form.source} onChange={(v) => setForm({ ...form, source: v })}
                options={["WALK_IN", "PHONE", "WEBSITE", "REFERRAL", "SOCIAL"].map((s) => ({ value: s, label: titleCase(s) }))} />
            </Field>
          </div>
          <Field label="Notes"><Textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="Class, school, preferred timing…" /></Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={create.isPending}>Add enquiry</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EditEnquiryDialog({ enquiry, onClose, onSave, saving }: {
  enquiry: Enquiry; onClose: () => void; saving: boolean;
  onSave: (body: Record<string, unknown>) => void;
}) {
  const [status, setStatus] = React.useState(enquiry.status);
  const [followUpAt, setFollowUpAt] = React.useState(enquiry.followUpAt?.slice(0, 10) ?? "");
  const [notes, setNotes] = React.useState(enquiry.notes ?? enquiry.message ?? "");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>{enquiry.name}</DialogTitle><DialogDescription>{enquiry.phone}{enquiry.email ? ` · ${enquiry.email}` : ""}</DialogDescription></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => { e.preventDefault(); onSave({ status, followUpAt: followUpAt || undefined, notes }); }}>
          <Field label="Status">
            <SelectField value={status} onChange={setStatus} options={STATUSES.map((s) => ({ value: s, label: titleCase(s) }))} />
          </Field>
          <Field label="Follow-up date"><Input type="date" value={followUpAt} onChange={(e) => setFollowUpAt(e.target.value)} /></Field>
          <Field label="Notes"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={saving}>Save update</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ConvertDialog({ enquiry, courses, batches, onClose }: {
  enquiry: Enquiry; courses: Course[]; batches: Batch[]; onClose: () => void;
}) {
  const [courseId, setCourseId] = React.useState(enquiry.courseId ?? "");
  const [batchId, setBatchId] = React.useState("");
  const [feeTotal, setFeeTotal] = React.useState("");
  const [count, setCount] = React.useState("3");
  const [discount, setDiscount] = React.useState("0");
  const [firstDue, setFirstDue] = React.useState(instituteCalendarDate());
  const [parentName, setParentName] = React.useState("");
  const [parentEmail, setParentEmail] = React.useState("");
  const [parentPhone, setParentPhone] = React.useState("");
  const [creds, setCreds] = React.useState<AdmissionResult | null>(null);

  const courseBatches = batches.filter((b) => !courseId || b.courseId === courseId);
  const total = Number(feeTotal) || 0;
  const n = Math.max(1, Math.min(24, Number(count) || 1));
  const per = total > 0 ? Math.floor(total / n) : 0;
  const [fy, fm, fd] = firstDue.split("-").map(Number);
  const installments = Array.from({ length: n }, (_, i) => {
    const due = new Date(Date.UTC(fy, fm - 1 + i, fd));
    return { amount: i === n - 1 ? total - per * (n - 1) : per, dueDate: due.toISOString().slice(0, 10) };
  });

  const convert = useApiMutation(
    () => api<AdmissionResult>(`/enquiries/${enquiry.id}/convert`, {
      body: {
        courseId, batchId, feeTotal: total, installments,
        discount: Number(discount) || 0,
        parentName: parentName || undefined, parentEmail: parentEmail || undefined,
        parentPhone: parentPhone || undefined,
      },
    }),
    { invalidate: [["enquiries"], ["students"], ["fees"]], success: `${enquiry.name} admitted successfully`,
      onSuccess: (data) => { if (hasCredentials(data)) setCreds(data); else onClose(); } },
  );

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Convert to admission — {enquiry.name}</DialogTitle>
          <DialogDescription>Creates the student login, batch enrolment and fee instalment plan in one step.</DialogDescription>
        </DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (!courseId) return toast.error("Select a course");
          if (!batchId) return toast.error(courseBatches.length ? "Select a batch — admission enrols the student into it" : "This course has no batch yet — create a batch first, then convert");
          if ((parentEmail || parentPhone) && parentName.trim().length < 2) return toast.error("Enter the parent name (needed to create the parent login)");
          if (total <= 0) return toast.error("Enter the total fee");
          convert.mutate(undefined as never);
        }}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Course">
              <SelectField value={courseId} placeholder="Select course"
                onChange={(v) => { setCourseId(v); setBatchId(""); const c = courses.find((x) => x.id === v); if (c?.fee) setFeeTotal(String(c.fee)); }}
                options={courses.map((c) => ({ value: c.id, label: c.fee ? `${c.name} · ${inr(c.fee)}` : c.name }))} />
            </Field>
            <Field label="Batch">
              <SelectField value={batchId} onChange={setBatchId} placeholder="Select batch"
                options={courseBatches.map((b) => ({ value: b.id, label: b.name }))} />
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Total fee (₹)"><Input type="number" min={0} value={feeTotal} onChange={(e) => setFeeTotal(e.target.value)} required /></Field>
            <Field label="Instalments"><Input type="number" min={1} max={24} value={count} onChange={(e) => setCount(e.target.value)} /></Field>
            <Field label="Discount (₹)"><Input type="number" min={0} value={discount} onChange={(e) => setDiscount(e.target.value)} /></Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Parent name (optional)"><Input value={parentName} onChange={(e) => setParentName(e.target.value)} /></Field>
            <Field label="Parent email (optional — blank = generated login ID)"><Input type="email" value={parentEmail} onChange={(e) => setParentEmail(e.target.value)} /></Field>
            <Field label="Parent phone (optional)"><Input value={parentPhone} onChange={(e) => setParentPhone(e.target.value)} inputMode="tel" /></Field>
          </div>
          <Field label="First instalment due"><Input type="date" value={firstDue} onChange={(e) => setFirstDue(e.target.value)} /></Field>
          {total > 0 ? (
            <div className="rounded-lg bg-secondary/60 p-3 text-sm">
              <p className="mb-2 font-semibold">Instalment plan</p>
              <ul className="space-y-1">
                {installments.map((ins, i) => (
                  <li key={i} className="flex justify-between"><span>Instalment {i + 1} · {fmtDate(ins.dueDate)}</span><span className="font-medium">{inr(ins.amount)}</span></li>
                ))}
              </ul>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={convert.isPending}><UserCheck /> Admit student</Button>
          </DialogFooter>
        </form>
      </DialogContent>
      <CredentialsDialog result={creds} onClose={() => { setCreds(null); onClose(); }} />
    </Dialog>
  );
}

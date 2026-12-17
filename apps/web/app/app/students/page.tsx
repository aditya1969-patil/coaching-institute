"use client";
import * as React from "react";
import { toast } from "sonner";
import { GraduationCap, Pencil, Plus, Search, UserCheck, UserX } from "lucide-react";
import {
  ConfirmDialog, EmptyState, ErrorState, ExportButton, Field, LoadingRows, PageHeader, Pager,
  SearchInput, SelectField, SortSelect, StatusBadge,
} from "@/components/common";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CredentialsDialog, hasCredentials, type AdmissionResult } from "@/components/credentials-dialog";
import { api } from "@/lib/api";
import { useApiMutation, useList, useOne, usePagedList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { fmtDate, inr, initials, instituteCalendarDate } from "@/lib/utils";

interface Student {
  id: string; name?: string; email?: string; phone?: string | null; status?: string;
  user?: { id: string; name: string; email: string; phone?: string | null };
  course?: { name: string } | null; courses?: { name: string }[]; parentLinkStatus?: string | null; batches?: { batch?: { name: string }; name?: string }[];
  parentName?: string | null; parentPhone?: string | null; createdAt?: string;
}
interface Course { id: string; name: string; fee?: number | null; defaultInstallments?: number | null }
interface Batch { id: string; name: string; courseId?: string }

const sName = (s: Student) => s.user?.name ?? s.name ?? "Student";
const sEmail = (s: Student) => s.user?.email ?? s.email ?? "";

export default function StudentsPage() {
  const role = useRole();
  const canAdmit = role === "OWNER" || role === "ADMIN" || role === "RECEPTIONIST";
  const [search, setSearch] = React.useState("");
  const [batchId, setBatchId] = React.useState("ALL");
  const [courseId, setCourseId] = React.useState("ALL");
  const [status, setStatus] = React.useState("ACTIVE");
  const [sort, setSort] = React.useState("createdAt:asc");
  const [page, setPage] = React.useState(1);
  // Reset to page 1 whenever filters change (render-time adjustment,
  // the React-docs pattern — no effect, no cascading render).
  const filterKey = [search, batchId, courseId, status, sort].join("|");
  const [prevFilterKey, setPrevFilterKey] = React.useState(filterKey);
  if (filterKey !== prevFilterKey) { setPrevFilterKey(filterKey); setPage(1); }
  const [admitOpen, setAdmitOpen] = React.useState(false);
  const [selected, setSelected] = React.useState<Student | null>(null);

  const batches = useList<Batch>(["batches"], "/batches");
  const courses = useList<Course>(["courses"], "/courses");
  const listParams = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(batchId !== "ALL" ? { batchId } : {}),
    ...(courseId !== "ALL" ? { courseId } : {}),
    status, sort,
  });
  const students = usePagedList<Student>(
    ["students", search, batchId, courseId, status, sort, page],
    `/students?${listParams.toString()}&page=${page}&pageSize=20`,
  );
  const rows = students.data?.data ?? [];
  const total = students.data?.total ?? 0;

  return (
    <div>
      <PageHeader title="Students" description={role === "TEACHER" ? "Students in your assigned batches." : "All admitted students in this institute."}
        action={canAdmit ? <Button onClick={() => setAdmitOpen(true)}><Plus /> Direct admission</Button> : undefined} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} />
        <div className="w-48">
          <SelectField value={batchId} onChange={setBatchId} placeholder="All batches"
            options={[{ value: "ALL", label: "All batches" }, ...(batches.data ?? []).map((b) => ({ value: b.id, label: b.name }))]} />
        </div>
        <div className="w-48">
          <SelectField value={courseId} onChange={setCourseId} placeholder="All courses"
            options={[{ value: "ALL", label: "All courses" }, ...(courses.data ?? []).map((c) => ({ value: c.id, label: c.name }))]} />
        </div>
        <div className="w-40">
          <SelectField value={status} onChange={setStatus} placeholder="Status"
            options={[{ value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }]} />
        </div>
        <div className="w-44">
          <SortSelect value={sort} onChange={setSort} options={[
            { value: "createdAt:asc", label: "Oldest first" },
            { value: "createdAt:desc", label: "Newest first" },
            { value: "name:asc", label: "Name A–Z" },
            { value: "name:desc", label: "Name Z–A" },
          ]} />
        </div>
        <Badge variant="secondary">{total} students</Badge>
        <ExportButton path={`/reports/export?type=students&${listParams.toString()}`} filename="students.csv" />
      </div>

      {students.isLoading ? <LoadingRows />
      : students.isError ? <ErrorState message={(students.error as Error)?.message} onRetry={() => students.refetch()} />
      : rows.length === 0 ? (
        <EmptyState title="No students found" description={canAdmit ? "Admit a student directly, or convert an enquiry into an admission." : "Students enrolled in your batches will appear here."}
          action={canAdmit ? <Button onClick={() => setAdmitOpen(true)}><Plus /> Direct admission</Button> : undefined} />
      ) : (
        <Card><CardContent className="p-0">
          <Table>
            <TableHeader><TableRow>
              <TableHead>Student</TableHead><TableHead>Course</TableHead><TableHead>Batch</TableHead>
              <TableHead>Parent</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Actions</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {rows.map((s) => (
                <TableRow key={s.id} className="cursor-pointer" onClick={() => setSelected(s)}>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <Avatar className="h-9 w-9"><AvatarFallback>{initials(sName(s))}</AvatarFallback></Avatar>
                      <div><p className="font-semibold">{sName(s)}</p><p className="text-xs text-muted-foreground">{sEmail(s)}</p></div>
                    </div>
                  </TableCell>
                  <TableCell>{(s.courses?.map((c) => c.name).join(", ") || s.course?.name) ?? "—"}</TableCell>
                  <TableCell>{(s.batches ?? []).map((b) => b.batch?.name ?? b.name).filter(Boolean).join(", ") || "—"}</TableCell>
                  <TableCell>{s.parentName ?? "—"}{s.parentLinkStatus === "PENDING" ? <span className="text-xs text-muted-foreground"> (link pending)</span> : null}{s.parentPhone ? <p className="text-xs text-muted-foreground">{s.parentPhone}</p> : null}</TableCell>
                  <TableCell><StatusBadge status={s.status ?? "ACTIVE"} /></TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" variant="outline" onClick={(e) => { e.stopPropagation(); setSelected(s); }}>
                      <Search /> View
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent></Card>
      )}
      <Pager page={page} pageSize={20} total={total} onPage={setPage} />

      {selected ? <StudentDrawer student={selected} batches={batches.data ?? []} canEdit={canAdmit} onClose={() => setSelected(null)} /> : null}
      <AdmitDialog open={admitOpen} onOpenChange={setAdmitOpen} courses={courses.data ?? []} batches={batches.data ?? []} />
    </div>
  );
}

function StudentDrawer({ student, batches, canEdit, onClose }: {
  student: Student; batches: Batch[]; canEdit: boolean; onClose: () => void;
}) {
  const detail = useOne<Record<string, unknown>>(["students", "detail", student.id], `/students/${student.id}`);
  const d = (detail.data ?? {}) as unknown as Student & { feeTotal?: number; feePaid?: number; attendance?: { total: number; present: number; percentage: number | null } };
  const shown = { ...student, ...d };
  const [editing, setEditing] = React.useState(false);
  const [form, setForm] = React.useState({ name: "", phone: "", toBatchId: "" });
  const [confirmStatus, setConfirmStatus] = React.useState(false);
  const isActive = (shown.status ?? "ACTIVE") === "ACTIVE";
  const save = useApiMutation(
    () => api(`/students/${student.id}`, { method: "PATCH", body: {
      name: form.name || undefined, phone: form.phone || undefined,
      toBatchId: form.toBatchId || undefined,
    } }),
    { invalidate: [["students"]], success: "Student updated", onSuccess: () => { setEditing(false); detail.refetch(); } },
  );
  const setStatus = useApiMutation(
    () => api(`/students/${student.id}`, { method: "PATCH", body: { status: isActive ? "INACTIVE" : "ACTIVE" } }),
    { invalidate: [["students"]], success: isActive ? "Student deactivated" : "Student reactivated",
      onSuccess: () => { setConfirmStatus(false); onClose(); } },
  );
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-3">
            <Avatar><AvatarFallback>{initials(sName(shown))}</AvatarFallback></Avatar>
            {sName(shown)}
          </SheetTitle>
        </SheetHeader>
        <div className="mt-6 space-y-4 text-sm">
          {detail.isLoading ? <p className="text-muted-foreground">Loading details…</p> : null}
          <Row label="Email" value={sEmail(shown) || "—"} />
          <Row label="Phone" value={shown.user?.phone ?? shown.phone ?? "—"} />
          <Row label="Course" value={(shown.courses?.map((c) => c.name).join(", ") || shown.course?.name) ?? "—"} />
          <Row label="Batches" value={(shown.batches ?? []).map((b) => b.batch?.name ?? b.name).filter(Boolean).join(", ") || "—"} />
          <Row label="Parent" value={shown.parentName ?? "—"} />
          <Row label="Parent phone" value={shown.parentPhone ?? "—"} />
          <Row label="Admitted" value={shown.createdAt ? fmtDate(shown.createdAt) : "—"} />
          {d.feeTotal !== undefined ? <Row label="Fees" value={`${inr(d.feePaid)} paid of ${inr(d.feeTotal)}`} /> : null}
          {d.attendance ? <Row label="Attendance" value={d.attendance.percentage === null ? "No attendance yet" : `${d.attendance.percentage}% (${d.attendance.present}/${d.attendance.total})`} /> : null}
          <p className="rounded-lg bg-secondary/60 p-3 text-xs text-muted-foreground">
            <GraduationCap className="mr-1 inline h-4 w-4" />
            Fee instalments are managed from Fees; attendance and test results have their own pages.
          </p>
          {canEdit && !editing ? (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => {
                setForm({ name: sName(shown), phone: shown.user?.phone ?? shown.phone ?? "", toBatchId: "" });
                setEditing(true);
              }}><Pencil /> Edit / transfer</Button>
              <Button variant="outline" onClick={() => setConfirmStatus(true)}>
                {isActive ? <><UserX /> Deactivate</> : <><UserCheck /> Reactivate</>}
              </Button>
            </div>
          ) : null}
          {canEdit && editing ? (
            <form method="post" className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(undefined as never); }}>
              <Field label="Name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></Field>
              <Field label="Phone"><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} inputMode="tel" /></Field>
              <Field label="Transfer to batch (optional)" hint="Moves the student out of their current batch(es) into the selected one.">
                <SelectField value={form.toBatchId} onChange={(v) => setForm({ ...form, toBatchId: v })} placeholder="No transfer"
                  options={batches.map((b) => ({ value: b.id, label: b.name }))} />
              </Field>
              <div className="flex gap-2">
                <Button type="submit" loading={save.isPending}>Save</Button>
                <Button type="button" variant="outline" onClick={() => setEditing(false)}>Cancel</Button>
              </div>
            </form>
          ) : null}
        </div>
        <ConfirmDialog open={confirmStatus} onOpenChange={setConfirmStatus}
          title={isActive ? `Deactivate ${sName(shown)}?` : `Reactivate ${sName(shown)}?`}
          description={isActive
            ? "The student will lose login access to this institute. Fees, attendance and results history stay on record, and you can reactivate any time."
            : "The student will regain login access to this institute."}
          confirmLabel={isActive ? "Deactivate" : "Reactivate"} loading={setStatus.isPending}
          onConfirm={() => setStatus.mutate(undefined as never)} />
      </SheetContent>
    </Sheet>
  );
}
function Row({ label, value }: { label: string; value: string }) {
  return <div className="flex justify-between gap-4 border-b pb-2"><span className="text-muted-foreground">{label}</span><span className="text-right font-medium">{value}</span></div>;
}

function AdmitDialog({ open, onOpenChange, courses, batches }: {
  open: boolean; onOpenChange: (o: boolean) => void; courses: Course[]; batches: Batch[];
}) {
  const [form, setForm] = React.useState({ name: "", email: "", phone: "", parentName: "", parentEmail: "", parentPhone: "", courseId: "", batchId: "", feeTotal: "", installments: "3" });
  const [creds, setCreds] = React.useState<AdmissionResult | null>(null);
  const admit = useApiMutation(
    () => {
      const total = Number(form.feeTotal) || 0;
      const n = Math.max(1, Number(form.installments) || 1);
      const per = Math.floor(total / n);
      const [y, m, day] = instituteCalendarDate().split("-").map(Number);
      const installments = Array.from({ length: n }, (_, i) => {
        const due = new Date(Date.UTC(y, m - 1 + i, day));
        return { amount: i === n - 1 ? total - per * (n - 1) : per, dueDate: due.toISOString().slice(0, 10) };
      });
      return api<AdmissionResult>("/students", {
        body: {
          name: form.name, email: form.email || undefined, phone: form.phone || undefined,
          parentName: form.parentName || undefined, parentEmail: form.parentEmail || undefined,
          parentPhone: form.parentPhone || undefined,
          courseId: form.courseId, batchId: form.batchId, feeTotal: total, installments,
        },
      });
    },
    { invalidate: [["students"], ["fees"]], success: "Student admitted",
      onSuccess: (data) => { if (hasCredentials(data)) setCreds(data); else onOpenChange(false); } },
  );
  const courseBatches = batches.filter((b) => !form.courseId || b.courseId === form.courseId);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader><DialogTitle>Direct admission</DialogTitle><DialogDescription>Creates the student login, enrolment and fee plan.</DialogDescription></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (form.name.trim().length < 2) return toast.error("Enter the student's name");
          if (form.email && !form.email.includes("@")) return toast.error("Enter a valid email, or leave it blank to generate a login ID");
          if (form.parentEmail && !form.parentEmail.includes("@")) return toast.error("Enter a valid parent email");
          if ((form.parentEmail || form.parentPhone) && form.parentName.trim().length < 2) return toast.error("Enter the parent name (needed to create the parent login)");
          if (!form.courseId) return toast.error("Select a course");
          if (!form.batchId) return toast.error(courseBatches.length ? "Select a batch — admission enrols the student into it" : "This course has no batch yet — create a batch first, then admit");
          if (!(Number(form.feeTotal) > 0)) return toast.error("Enter the total fee");
          admit.mutate(undefined as never);
        }}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Student name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></Field>
            <Field label="Student email (login, optional)"><Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="Blank = generated login ID" /></Field>
            <Field label="Student phone"><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} inputMode="tel" /></Field>
            <Field label="Parent name"><Input value={form.parentName} onChange={(e) => setForm({ ...form, parentName: e.target.value })} /></Field>
            <Field label="Parent email (login, optional — blank = generated login ID)"><Input type="email" value={form.parentEmail} onChange={(e) => setForm({ ...form, parentEmail: e.target.value })} /></Field>
            <Field label="Parent phone"><Input value={form.parentPhone} onChange={(e) => setForm({ ...form, parentPhone: e.target.value })} inputMode="tel" /></Field>
            <Field label="Course">
              <SelectField value={form.courseId} placeholder="Select course"
                onChange={(v) => { const c = courses.find((x) => x.id === v); setForm({ ...form, courseId: v, batchId: "", feeTotal: c?.fee ? String(c.fee) : form.feeTotal, installments: c?.defaultInstallments ? String(c.defaultInstallments) : form.installments }); }}
                options={courses.map((c) => ({ value: c.id, label: c.fee ? `${c.name} · ${inr(c.fee)}` : c.name }))} />
            </Field>
            <Field label="Batch">
              <SelectField value={form.batchId} onChange={(v) => setForm({ ...form, batchId: v })} placeholder="Select batch"
                options={courseBatches.map((b) => ({ value: b.id, label: b.name }))} />
            </Field>
            <Field label="Total fee (₹)"><Input type="number" min={0} value={form.feeTotal} onChange={(e) => setForm({ ...form, feeTotal: e.target.value })} required /></Field>
            <Field label="Instalments"><Input type="number" min={1} max={24} value={form.installments} onChange={(e) => setForm({ ...form, installments: e.target.value })} /></Field>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={admit.isPending}>Admit student</Button>
          </DialogFooter>
        </form>
      </DialogContent>
      <CredentialsDialog result={creds} onClose={() => { setCreds(null); onOpenChange(false); }} />
    </Dialog>
  );
}

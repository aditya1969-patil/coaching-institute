"use client";
import * as React from "react";
import { toast } from "sonner";
import { Award, BadgeCheck, Ban, Plus, Printer, Search } from "lucide-react";
import {
  ConfirmDialog, EmptyState, ErrorState, Field, LoadingCards, PageHeader, SearchInput,
  SelectField, SortSelect,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { useApiMutation, useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { ALL_CHILDREN, ChildSwitcher, useParentChildren } from "@/components/child-switcher";
import { fmtDate } from "@/lib/utils";

interface Certificate {
  id: string; studentId?: string; certificateNo?: string | null; issuedAt?: string; createdAt?: string;
  student?: { name?: string; user?: { name: string } }; studentName?: string;
  course?: { id?: string; name: string } | null; institute?: { name: string } | null;
  revokedAt?: string | null; revokeReason?: string | null; revoked?: boolean; genuine?: boolean;
}
interface Student { id: string; name?: string; email?: string; user?: { name: string; email: string }; courses?: Course[]; course?: Course | null }
interface Course { id: string; name: string }

const certName = (c: Certificate) => c.student?.user?.name ?? c.student?.name ?? c.studentName ?? "Student";

export default function CertificatesPage() {
  const role = useRole();
  const canIssue = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const isParent = role === "PARENT";
  const [childId, setChildId] = React.useState(ALL_CHILDREN);
  const { children } = useParentChildren();
  const [issueOpen, setIssueOpen] = React.useState(false);
  const [verifyId, setVerifyId] = React.useState("");
  const [verified, setVerified] = React.useState<Certificate | null>(null);
  const [verifying, setVerifying] = React.useState(false);
  const [viewing, setViewing] = React.useState<Certificate | null>(null);
  const [revoking, setRevoking] = React.useState<Certificate | null>(null);
  const [search, setSearch] = React.useState("");
  const [statusFilter, setStatusFilter] = React.useState("ALL");
  const [courseFilter, setCourseFilter] = React.useState("ALL");
  const [sort, setSort] = React.useState("issuedAt:desc");
  const canRevoke = role === "OWNER" || role === "ADMIN";

  const listParams = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(statusFilter !== "ALL" ? { status: statusFilter } : {}),
    ...(courseFilter !== "ALL" ? { courseId: courseFilter } : {}),
    sort,
  });
  const mine = useList<Certificate>(
    ["certificates", "mine", search, statusFilter, courseFilter, sort],
    `/certificates/mine?${listParams.toString()}`, !canIssue);
  const all = useList<Certificate>(
    ["certificates", search, statusFilter, courseFilter, sort],
    `/certificates?${listParams.toString()}`, canIssue);
  const list = canIssue ? all : mine;
  const courses = useList<Course>(["courses", "all"], "/courses", canIssue);
  const revoke = useApiMutation(
    (id: string) => api(`/certificates/${id}/revoke`, { method: "PATCH", body: {} }),
    { invalidate: [["certificates"]], success: "Certificate revoked — verification now shows it as revoked" },
  );

  async function verify() {
    if (!verifyId.trim()) return toast.error("Paste a certificate ID to verify");
    // Clear any previous result BEFORE checking — a stale "Genuine" banner
    // must never sit next to a different (possibly fake) ID being verified.
    setVerified(null);
    setVerifying(true);
    try {
      const cert = await api<Certificate>(`/certificates/${encodeURIComponent(verifyId.trim())}`);
      setVerified(cert);
      if (cert.revoked) toast.error("This certificate has been revoked");
      else toast.success("Certificate is genuine");
    } catch {
      setVerified(null);
      toast.error("No certificate found with that ID");
    } finally {
      setVerifying(false);
    }
  }

  return (
    <div>
      <PageHeader title="Certificates" description={canIssue ? "Issue course-completion certificates and verify any certificate ID." : isParent ? "Your child's course-completion certificates." : "Your course-completion certificates."}
        action={canIssue ? <Button onClick={() => setIssueOpen(true)}><Plus /> Issue certificate</Button> : undefined} />

      <Card className="mb-6"><CardContent className="flex flex-wrap items-end gap-3 p-5">
        <div className="min-w-64 flex-1">
          <Field label="Verify a certificate">
            <Input value={verifyId} onChange={(e) => { setVerifyId(e.target.value); setVerified(null); }} placeholder="Paste certificate ID…" />
          </Field>
        </div>
        <Button variant="outline" onClick={verify} loading={verifying}><Search /> Verify</Button>
        {verified ? (
          verified.revoked ? (
            <p className="flex w-full items-center gap-2 rounded-lg bg-destructive/10 p-3 text-sm font-medium text-destructive">
              <Ban className="h-5 w-5" />
              Revoked — this certificate was issued to {certName(verified)} but has been revoked by the institute
              {verified.revokedAt ? ` on ${fmtDate(verified.revokedAt)}` : ""}. It is no longer valid.
            </p>
          ) : (
            <p className="flex w-full items-center gap-2 rounded-lg bg-success/10 p-3 text-sm font-medium text-success">
              <BadgeCheck className="h-5 w-5" />
              Genuine — {certName(verified)} completed {verified.course?.name ?? "the course"}
              {verified.issuedAt || verified.createdAt ? ` on ${fmtDate(verified.issuedAt ?? verified.createdAt)}` : ""}.
            </p>
          )
        ) : null}
      </CardContent></Card>

      {isParent ? <div className="mb-4"><ChildSwitcher value={childId} onChange={setChildId} kids={children} /></div> : null}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search student, course, certificate no…" />
        <div className="w-40">
          <SelectField value={statusFilter} onChange={setStatusFilter} placeholder="All certificates"
            options={[{ value: "ALL", label: "All certificates" }, { value: "ACTIVE", label: "Active" }, { value: "REVOKED", label: "Revoked" }]} />
        </div>
        {canIssue ? (
          <div className="w-48">
            <SelectField value={courseFilter} onChange={setCourseFilter} placeholder="All courses"
              options={[{ value: "ALL", label: "All courses" }, ...(courses.data ?? []).map((c) => ({ value: c.id, label: c.name }))]} />
          </div>
        ) : null}
        <div className="w-44">
          <SortSelect value={sort} onChange={setSort} options={[
            { value: "issuedAt:desc", label: "Newest first" },
            { value: "issuedAt:asc", label: "Oldest first" },
          ]} />
        </div>
        <Badge variant="secondary">{(list.data ?? []).length} certificates</Badge>
      </div>
      {list.isLoading ? <LoadingCards />
      : list.isError ? <ErrorState message={(list.error as Error)?.message} onRetry={() => list.refetch()} />
      : (list.data ?? []).length === 0 ? (
        <EmptyState title="No certificates yet"
          description={canIssue ? "Issue a certificate when a student completes a course." : isParent ? "Certificates appear here when the institute issues them for your child." : "Certificates appear here when your institute issues them."}
          action={canIssue ? <Button onClick={() => setIssueOpen(true)}><Plus /> Issue certificate</Button> : undefined} />
      ) : (
        <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {(list.data ?? []).filter((c) => !isParent || childId === ALL_CHILDREN || c.studentId === childId).map((c) => (
            <Card key={c.id} className="border-gold/50">
              <CardContent className="p-6 text-center">
                <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-accent text-accent-foreground">
                  <Award className="h-8 w-8" />
                </span>
                <p className="mt-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Certificate of completion</p>
                <p className="mt-1 text-lg font-bold">{certName(c)}</p>
                <p className="text-sm text-muted-foreground">{c.course?.name ?? "Course"}</p>
                <div className="mt-3 flex flex-wrap justify-center gap-1.5">
                  <Badge variant="gold">{c.certificateNo ?? c.id.slice(0, 8)}</Badge>
                  {(c.issuedAt || c.createdAt) ? <Badge variant="secondary">{fmtDate(c.issuedAt ?? c.createdAt)}</Badge> : null}
                  {c.revokedAt ? <Badge variant="destructive">Revoked</Badge> : null}
                </div>
                {c.revokedAt && c.revokeReason ? (
                  <p className="mt-2 text-xs text-destructive">Revoked: {c.revokeReason}</p>
                ) : null}
                <div className="mt-4 flex justify-center gap-2">
                  <Button size="sm" variant="outline" onClick={() => setViewing(c)}>View &amp; print</Button>
                  {canRevoke && !c.revokedAt ? (
                    <Button size="sm" variant="ghost" onClick={() => setRevoking(c)}>
                      <Ban /> Revoke
                    </Button>
                  ) : null}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <IssueDialog open={issueOpen} onOpenChange={setIssueOpen} />
      <ConfirmDialog open={Boolean(revoking)} onOpenChange={(o) => !o && setRevoking(null)}
        title={`Revoke certificate of ${revoking ? certName(revoking) : ""}?`}
        description="The certificate stays on record but public verification will show it as revoked. This cannot be undone — issue a fresh certificate if needed."
        confirmLabel="Revoke certificate" loading={revoke.isPending}
        onConfirm={() => {
          if (!revoking) return;
          const target = revoking;
          revoke.mutate(target.id, { onSuccess: () => setRevoking(null) });
        }} />
      {viewing ? (
        <Dialog open onOpenChange={(o) => !o && setViewing(null)}>
          <DialogContent className="max-w-2xl">
            <DialogHeader><DialogTitle>Certificate</DialogTitle></DialogHeader>
            <div className="rounded-2xl border-4 border-double border-gold bg-card px-6 py-10 text-center">
              <Award className="mx-auto h-12 w-12 text-gold" />
              <p className="mt-3 text-sm font-semibold uppercase tracking-[0.2em] text-muted-foreground">Certificate of Completion</p>
              <p className="mt-4 text-sm text-muted-foreground">This is to certify that</p>
              <p className="mt-1 text-3xl font-extrabold text-primary">{certName(viewing)}</p>
              <p className="mt-3 text-sm text-muted-foreground">has successfully completed</p>
              <p className="mt-1 text-xl font-bold">{viewing.course?.name ?? "the course"}</p>
              <p className="mt-5 text-xs text-muted-foreground">
                {viewing.institute?.name ?? "Institute"} · {fmtDate(viewing.issuedAt ?? viewing.createdAt)} · No. {viewing.certificateNo ?? viewing.id}
              </p>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setViewing(null)}>Close</Button>
              <Button onClick={() => window.print()}><Printer /> Print</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

function IssueDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [search, setSearch] = React.useState("");
  const [studentId, setStudentId] = React.useState("");
  const [courseId, setCourseId] = React.useState("");
  const students = useList<Student>(["students", "cert", search], `/students${search ? `?search=${encodeURIComponent(search)}` : ""}`, open);
  const selectedStudent = (students.data ?? []).find((s) => s.id === studentId);
  // Only courses the student is enrolled in (via batch) can be certified —
  // the API rejects anything else, so don't offer it here either.
  const enrolledCourses = selectedStudent?.courses ?? (selectedStudent?.course ? [selectedStudent.course] : []);
  const issue = useApiMutation(
    () => api("/certificates", { body: { studentId, courseId } }),
    { invalidate: [["certificates"]], success: "Certificate issued", onSuccess: () => onOpenChange(false) },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Issue certificate</DialogTitle></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (!studentId) return toast.error("Select a student");
          if (!enrolledCourses.length) return toast.error("This student has no batch enrolment, so no course can be certified yet");
          if (!courseId) return toast.error("Select a course");
          issue.mutate(undefined as never);
        }}>
          <Field label="Find student"><SearchInput value={search} onChange={setSearch} /></Field>
          <Field label="Student">
            <SelectField value={studentId} onChange={(v) => { setStudentId(v); setCourseId(""); }} placeholder="Select student"
              options={(students.data ?? []).map((s) => ({ value: s.id, label: `${s.user?.name ?? s.name} · ${s.user?.email ?? s.email ?? ""}` }))} />
          </Field>
          <Field label="Course (student's enrolled course)">
            <SelectField value={courseId} onChange={setCourseId}
              placeholder={studentId && !enrolledCourses.length ? "No batch enrolment — enrol first" : "Select course"}
              options={enrolledCourses.map((c) => ({ value: c.id, label: c.name }))} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={issue.isPending}><Award /> Issue certificate</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

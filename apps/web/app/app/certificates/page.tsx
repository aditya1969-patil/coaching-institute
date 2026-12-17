"use client";
import * as React from "react";
import { toast } from "sonner";
import { Award, BadgeCheck, Plus, Printer, Search } from "lucide-react";
import {
  EmptyState, ErrorState, Field, LoadingCards, PageHeader, SearchInput, SelectField,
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
  course?: { name: string } | null; institute?: { name: string } | null;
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

  const mine = useList<Certificate>(["certificates", "mine"], "/certificates/mine", !canIssue);
  const all = useList<Certificate>(["certificates"], "/certificates", canIssue);
  const list = canIssue ? all : mine;

  async function verify() {
    if (!verifyId.trim()) return toast.error("Paste a certificate ID to verify");
    // Clear any previous result BEFORE checking — a stale "Genuine" banner
    // must never sit next to a different (possibly fake) ID being verified.
    setVerified(null);
    setVerifying(true);
    try {
      const cert = await api<Certificate>(`/certificates/${encodeURIComponent(verifyId.trim())}`);
      setVerified(cert);
      toast.success("Certificate is genuine");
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
          <p className="flex w-full items-center gap-2 rounded-lg bg-success/10 p-3 text-sm font-medium text-success">
            <BadgeCheck className="h-5 w-5" />
            Genuine — {certName(verified)} completed {verified.course?.name ?? "the course"}
            {verified.issuedAt || verified.createdAt ? ` on ${fmtDate(verified.issuedAt ?? verified.createdAt)}` : ""}.
          </p>
        ) : null}
      </CardContent></Card>

      {isParent ? <div className="mb-4"><ChildSwitcher value={childId} onChange={setChildId} kids={children} /></div> : null}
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
                </div>
                <Button size="sm" variant="outline" className="mt-4" onClick={() => setViewing(c)}>View &amp; print</Button>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <IssueDialog open={issueOpen} onOpenChange={setIssueOpen} />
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

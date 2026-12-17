"use client";
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { BookOpen, ChevronDown, ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import {
  ConfirmDialog, EmptyState, ErrorState, Field, LoadingCards, PageHeader, SearchInput,
  SelectField, SortSelect,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { deleteWithUndo, useApiMutation, useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { inr } from "@/lib/utils";

interface Course { id: string; name: string; description?: string | null; fee?: number | null; duration?: string | null; defaultInstallments?: number | null }
interface Subject { id: string; name: string; courseId: string }
interface Chapter { id: string; name: string; title?: string; subjectId: string; order?: number }

export default function CoursesPage() {
  const role = useRole();
  const canWrite = role === "OWNER" || role === "ADMIN";
  const [courseDialog, setCourseDialog] = React.useState<Course | "new" | null>(null);
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [search, setSearch] = React.useState("");
  const [active, setActive] = React.useState("ALL");
  const [sort, setSort] = React.useState("createdAt:asc");
  const listParams = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(active !== "ALL" ? { isActive: active } : {}),
    sort,
  });
  const courses = useList<Course>(["courses", search, active, sort], `/courses?${listParams.toString()}`);

  return (
    <div>
      <PageHeader title="Courses" description={role === "STUDENT" ? "Your course, subjects and chapters." : role === "PARENT" ? "Your child's course, subjects and chapters." : "Courses with subjects and chapters."}
        action={canWrite ? <Button onClick={() => setCourseDialog("new")}><Plus /> New course</Button> : undefined} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search courses…" />
        {canWrite ? (
          <div className="w-40">
            <SelectField value={active} onChange={setActive} placeholder="All courses"
              options={[{ value: "ALL", label: "All courses" }, { value: "true", label: "Active" }, { value: "false", label: "Inactive" }]} />
          </div>
        ) : null}
        <div className="w-44">
          <SortSelect value={sort} onChange={setSort} options={[
            { value: "createdAt:asc", label: "Oldest first" },
            { value: "name:asc", label: "Name A–Z" },
            { value: "name:desc", label: "Name Z–A" },
            { value: "fee:desc", label: "Fee high–low" },
            { value: "fee:asc", label: "Fee low–high" },
          ]} />
        </div>
        <Badge variant="secondary">{(courses.data ?? []).length} courses</Badge>
      </div>
      {courses.isLoading ? <LoadingCards />
      : courses.isError ? <ErrorState message={(courses.error as Error)?.message} onRetry={() => courses.refetch()} />
      : (courses.data ?? []).length === 0 ? (
        <EmptyState title="No courses yet" description={canWrite ? "Create your first course, then add subjects and chapters." : "Your course will appear here once you are enrolled in a batch."}
          action={canWrite ? <Button onClick={() => setCourseDialog("new")}><Plus /> New course</Button> : undefined} />
      ) : (
        <div className="grid gap-5 lg:grid-cols-2">
          {(courses.data ?? []).map((c) => (
            <Card key={c.id}>
              <CardHeader>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-secondary text-primary"><BookOpen className="h-6 w-6" /></span>
                    <div>
                      <CardTitle>{c.name}</CardTitle>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {c.duration ? <Badge variant="outline">{c.duration}</Badge> : null}
                        {c.fee ? <Badge variant="gold">{inr(c.fee)}</Badge> : null}
                      </div>
                    </div>
                  </div>
                  {canWrite ? (
                    <Button size="sm" variant="ghost" onClick={() => setCourseDialog(c)} aria-label="Edit course"><Pencil /></Button>
                  ) : null}
                </div>
              </CardHeader>
              <CardContent>
                {c.description ? <p className="mb-3 text-sm text-muted-foreground">{c.description}</p> : null}
                <Button variant="outline" size="sm" onClick={() => setExpanded(expanded === c.id ? null : c.id)}>
                  {expanded === c.id ? <ChevronDown /> : <ChevronRight />} Subjects &amp; chapters
                </Button>
                {expanded === c.id ? <Subjects courseId={c.id} canWrite={canWrite} /> : null}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      {courseDialog ? (
        <CourseDialog course={courseDialog === "new" ? null : courseDialog} onClose={() => setCourseDialog(null)} />
      ) : null}
    </div>
  );
}

function CourseDialog({ course, onClose }: { course: Course | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [form, setForm] = React.useState({
    name: course?.name ?? "", description: course?.description ?? "",
    fee: course?.fee ? String(course.fee) : "",
    defaultInstallments: course?.defaultInstallments ? String(course.defaultInstallments) : "3",
    durationMonths: course?.duration ? String(parseInt(course.duration, 10) || "") : "",
  });
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const save = useApiMutation(
    () => {
      const body = {
        name: form.name, description: form.description || undefined,
        fee: form.fee ? Number(form.fee) : undefined,
        defaultInstallments: form.defaultInstallments ? Number(form.defaultInstallments) : undefined,
        duration: form.durationMonths ? `${Number(form.durationMonths)} month${Number(form.durationMonths) === 1 ? "" : "s"}` : undefined,
      };
      return course ? api(`/courses/${course.id}`, { method: "PATCH", body }) : api("/courses", { body });
    },
    { invalidate: [["courses"]], success: course ? "Course updated" : "Course created", onSuccess: onClose },
  );
  return (
    <>
      <Dialog open onOpenChange={(o) => !o && onClose()}>
        <DialogContent>
          <DialogHeader><DialogTitle>{course ? "Edit course" : "New course"}</DialogTitle></DialogHeader>
          <form method="post" className="space-y-4" onSubmit={(e) => {
            e.preventDefault();
            if (form.name.trim().length < 2) return toast.error("Enter the course name");
            save.mutate(undefined as never);
          }}>
            <Field label="Course name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. JEE Main + Advanced (Class 12)" required /></Field>
            <Field label="Description"><Textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Fee (₹)"><Input type="number" min={0} value={form.fee} onChange={(e) => setForm({ ...form, fee: e.target.value })} /></Field>
              <Field label="Instalments (fee plan)"><Input type="number" min={1} max={24} value={form.defaultInstallments} onChange={(e) => setForm({ ...form, defaultInstallments: e.target.value })} /></Field>
              <Field label="Duration (months)"><Input type="number" min={1} value={form.durationMonths} onChange={(e) => setForm({ ...form, durationMonths: e.target.value })} /></Field>
            </div>
            <p className="text-xs text-muted-foreground">
              Fee + instalments are the fee-plan template offered at admission. Changing them
              affects future admissions only — existing students&apos; instalments stay as they are.
            </p>
            <DialogFooter>
              {course ? (
                <Button type="button" variant="destructive" className="sm:mr-auto" onClick={() => setConfirmDelete(true)}><Trash2 /> Delete</Button>
              ) : null}
              <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
              <Button type="submit" loading={save.isPending}>{course ? "Save changes" : "Create course"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={confirmDelete} onOpenChange={setConfirmDelete}
        title={`Delete ${course?.name ?? "course"}?`} description="You will get an Undo option for a few seconds."
        onConfirm={() => {
          if (!course) return;
          setConfirmDelete(false); onClose();
          deleteWithUndo({ label: `Course (${course.name})`, qc, invalidate: [["courses"]],
            onConfirm: () => api(`/courses/${course.id}`, { method: "DELETE" }) });
        }} />
    </>
  );
}

function Subjects({ courseId, canWrite }: { courseId: string; canWrite: boolean }) {
  const qc = useQueryClient();
  const [newSubject, setNewSubject] = React.useState("");
  const [openSubject, setOpenSubject] = React.useState<string | null>(null);
  const [editingSubject, setEditingSubject] = React.useState<Subject | null>(null);
  const [subjectName, setSubjectName] = React.useState("");
  const renameSubject = useApiMutation(
    () => api(`/subjects/${editingSubject?.id}`, { method: "PATCH", body: { name: subjectName } }),
    { invalidate: [["subjects"]], success: "Subject updated", onSuccess: () => setEditingSubject(null) },
  );
  const subjects = useList<Subject>(["subjects", courseId], `/subjects?courseId=${courseId}`);
  const add = useApiMutation(
    () => api("/subjects", { body: { name: newSubject, courseId } }),
    { invalidate: [["subjects"]], success: "Subject added", onSuccess: () => setNewSubject("") },
  );
  return (
    <div className="mt-4 space-y-2">
      {subjects.isLoading ? <p className="text-sm text-muted-foreground">Loading subjects…</p>
      : (subjects.data ?? []).length === 0 ? <p className="text-sm text-muted-foreground">No subjects yet.</p>
      : (subjects.data ?? []).map((s) => (
        <div key={s.id} className="rounded-lg border">
          <div className="flex items-center justify-between px-3 py-2">
            <button type="button" className="flex items-center gap-2 text-sm font-semibold" onClick={() => setOpenSubject(openSubject === s.id ? null : s.id)}>
              {openSubject === s.id ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />} {s.name}
            </button>
            {canWrite ? (
              <span className="flex">
                <Button size="sm" variant="ghost" aria-label={`Edit ${s.name}`}
                  onClick={() => { setEditingSubject(s); setSubjectName(s.name); }}>
                  <Pencil />
                </Button>
                <Button size="sm" variant="ghost" aria-label={`Delete ${s.name}`}
                  onClick={() => deleteWithUndo({ label: `Subject (${s.name})`, qc, invalidate: [["subjects"]],
                    onConfirm: () => api(`/subjects/${s.id}`, { method: "DELETE" }) })}>
                  <Trash2 className="text-destructive" />
                </Button>
              </span>
            ) : null}
          </div>
          {openSubject === s.id ? <Chapters subjectId={s.id} canWrite={canWrite} /> : null}
        </div>
      ))}
      {editingSubject ? (
        <form method="post" className="flex gap-2 pt-1" onSubmit={(e) => {
          e.preventDefault();
          if (subjectName.trim().length < 2) return toast.error("Enter a subject name");
          renameSubject.mutate(undefined as never);
        }}>
          <Input value={subjectName} onChange={(e) => setSubjectName(e.target.value)} aria-label="Subject name" />
          <Button type="submit" variant="secondary" loading={renameSubject.isPending}>Save</Button>
          <Button type="button" variant="outline" onClick={() => setEditingSubject(null)}>Cancel</Button>
        </form>
      ) : null}
      {canWrite ? (
        <form method="post" className="flex gap-2 pt-1" onSubmit={(e) => {
          e.preventDefault();
          if (newSubject.trim().length < 2) return toast.error("Enter a subject name");
          add.mutate(undefined as never);
        }}>
          <Input value={newSubject} onChange={(e) => setNewSubject(e.target.value)} placeholder="Add subject, e.g. Physics" />
          <Button type="submit" variant="secondary" loading={add.isPending}><Plus /> Add</Button>
        </form>
      ) : null}
    </div>
  );
}

function Chapters({ subjectId, canWrite }: { subjectId: string; canWrite: boolean }) {
  const qc = useQueryClient();
  const [name, setName] = React.useState("");
  const [editingChapter, setEditingChapter] = React.useState<Chapter | null>(null);
  const [chapterTitle, setChapterTitle] = React.useState("");
  const renameChapter = useApiMutation(
    () => api(`/chapters/${editingChapter?.id}`, { method: "PATCH", body: { title: chapterTitle } }),
    { invalidate: [["chapters"]], success: "Chapter updated", onSuccess: () => setEditingChapter(null) },
  );
  const chapters = useList<Chapter>(["chapters", subjectId], `/chapters?subjectId=${subjectId}`);
  const add = useApiMutation(
    () => api("/chapters", { body: { title: name, subjectId } }),
    { invalidate: [["chapters"]], success: "Chapter added", onSuccess: () => setName("") },
  );
  return (
    <div className="border-t px-3 py-2">
      {(chapters.data ?? []).length === 0 ? (
        <p className="py-1 text-xs text-muted-foreground">No chapters yet. Teachers attach material chapter-wise.</p>
      ) : (
        <ul className="space-y-1">
          {(chapters.data ?? []).map((ch, i) => (
            <li key={ch.id} className="flex items-center justify-between text-sm">
              <span>{i + 1}. {ch.title ?? ch.name}</span>
              {canWrite ? (
                <span className="flex">
                  <Button size="sm" variant="ghost" aria-label="Edit chapter"
                    onClick={() => { setEditingChapter(ch); setChapterTitle(ch.title ?? ch.name ?? ""); }}>
                    <Pencil />
                  </Button>
                  <Button size="sm" variant="ghost" aria-label="Delete chapter"
                    onClick={() => deleteWithUndo({ label: "Chapter", qc, invalidate: [["chapters"]],
                      onConfirm: () => api(`/chapters/${ch.id}`, { method: "DELETE" }) })}>
                    <Trash2 className="text-destructive" />
                  </Button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {editingChapter ? (
        <form method="post" className="flex gap-2 pt-2" onSubmit={(e) => {
          e.preventDefault();
          if (chapterTitle.trim().length < 2) return toast.error("Enter a chapter name");
          renameChapter.mutate(undefined as never);
        }}>
          <Input value={chapterTitle} onChange={(e) => setChapterTitle(e.target.value)} aria-label="Chapter title" className="h-9" />
          <Button type="submit" size="sm" variant="secondary" loading={renameChapter.isPending}>Save</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => setEditingChapter(null)}>Cancel</Button>
        </form>
      ) : null}
      {canWrite ? (
        <form method="post" className="flex gap-2 pt-2" onSubmit={(e) => {
          e.preventDefault();
          if (name.trim().length < 2) return toast.error("Enter a chapter name");
          add.mutate(undefined as never);
        }}>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Add chapter, e.g. Rotational Mechanics" className="h-9" />
          <Button type="submit" size="sm" variant="secondary" loading={add.isPending}><Plus /> Add</Button>
        </form>
      ) : null}
    </div>
  );
}

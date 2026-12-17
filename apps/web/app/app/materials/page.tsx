"use client";
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ExternalLink, FileText, Link2, NotebookPen, Plus, Trash2, Upload, Video } from "lucide-react";
import {
  ConfirmDialog, EmptyState, ErrorState, Field, FileOpenButton, LoadingCards, PageHeader, SearchInput, SelectField,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { deleteWithUndo, useApiMutation, useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { fmtDate, titleCase } from "@/lib/utils";

interface Material {
  id: string; title: string; type: string; url?: string | null; fileUrl?: string | null;
  chapter?: { name: string } | null; batch?: { name: string } | null; createdAt: string;
  uploadedBy?: { name: string } | null;
}
interface Batch { id: string; name: string }
interface Subject { id: string; name: string }
interface Chapter { id: string; name: string; subjectId: string }

const TYPE_ICON: Record<string, React.ElementType> = { PDF: FileText, VIDEO: Video, LINK: Link2, NOTE: NotebookPen };

export default function MaterialsPage() {
  const qc = useQueryClient();
  const role = useRole();
  const canUpload = role === "OWNER" || role === "ADMIN" || role === "TEACHER";
  const [search, setSearch] = React.useState("");
  const [batchId, setBatchId] = React.useState("ALL");
  const [createOpen, setCreateOpen] = React.useState(false);
  const [deleting, setDeleting] = React.useState<Material | null>(null);

  const materials = useList<Material>(
    ["materials", batchId],
    batchId === "ALL" ? "/materials" : `/materials?batchId=${batchId}`,
  );
  const batches = useList<Batch>(["batches"], "/batches", canUpload);
  const rows = (materials.data ?? []).filter((m) => m.title.toLowerCase().includes(search.toLowerCase()));

  return (
    <div>
      <PageHeader title="Study Material" description={role === "PARENT" ? "Chapter-wise PDFs, videos, links and notes for your child's batches." : role === "STUDENT" ? "Chapter-wise PDFs, videos, links and notes for your batches." : "Chapter-wise PDFs, videos, links and notes."}
        action={canUpload ? <Button onClick={() => setCreateOpen(true)}><Plus /> Add material</Button> : undefined} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search material…" />
        {canUpload ? (
          <div className="w-56">
            <SelectField value={batchId} onChange={setBatchId} placeholder="All batches"
              options={[{ value: "ALL", label: "All batches" }, ...(batches.data ?? []).map((b) => ({ value: b.id, label: b.name }))]} />
          </div>
        ) : null}
        <Badge variant="secondary">{rows.length} items</Badge>
      </div>

      {materials.isLoading ? <LoadingCards />
      : materials.isError ? <ErrorState message={(materials.error as Error)?.message} onRetry={() => materials.refetch()} />
      : rows.length === 0 ? (
        <EmptyState title="No study material yet" description={canUpload ? "Upload PDFs or add video/link material chapter-wise." : "Study material will appear here when your teacher shares it."}
          action={canUpload ? <Button onClick={() => setCreateOpen(true)}><Plus /> Add material</Button> : undefined} />
      ) : (
        <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {rows.map((m) => {
            const Icon = TYPE_ICON[m.type] ?? FileText;
            const href = m.fileUrl ?? m.url ?? undefined;
            return (
              <Card key={m.id} className="transition-shadow hover:shadow-md">
                <CardHeader>
                  <div className="flex items-start justify-between">
                    <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-secondary text-primary"><Icon className="h-6 w-6" /></span>
                    <Badge variant="secondary">{titleCase(m.type)}</Badge>
                  </div>
                  <CardTitle className="pt-2 text-base">{m.title}</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3 text-sm text-muted-foreground">
                  <p>
                    {[m.chapter?.name, m.batch?.name, m.uploadedBy?.name].filter(Boolean).join(" · ")}
                    {m.createdAt ? ` · ${fmtDate(m.createdAt)}` : ""}
                  </p>
                  <div className="flex gap-2">
                    {href ? (
                      <FileOpenButton url={href} size="sm" className="flex-1"><ExternalLink /> Open</FileOpenButton>
                    ) : <Button size="sm" className="flex-1" disabled>No file attached</Button>}
                    {canUpload ? (
                      <Button size="sm" variant="ghost" aria-label="Delete material" onClick={() => setDeleting(m)}>
                        <Trash2 className="text-destructive" />
                      </Button>
                    ) : null}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <CreateMaterialDialog open={createOpen} onOpenChange={setCreateOpen} batches={batches.data ?? []} />
      <ConfirmDialog open={Boolean(deleting)} onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete “${deleting?.title ?? ""}”?`} description="You will get an Undo option for a few seconds."
        onConfirm={() => {
          if (!deleting) return;
          const target = deleting; setDeleting(null);
          deleteWithUndo({ label: "Material", qc, invalidate: [["materials"]],
            onConfirm: () => api(`/materials/${target.id}`, { method: "DELETE" }) });
        }} />
    </div>
  );
}

function CreateMaterialDialog({ open, onOpenChange, batches }: {
  open: boolean; onOpenChange: (o: boolean) => void; batches: Batch[];
}) {
  const [form, setForm] = React.useState({ title: "", type: "PDF", url: "", subjectId: "", chapterId: "", batchId: "" });
  const [file, setFile] = React.useState<File | null>(null);
  const [progress, setProgress] = React.useState<string | null>(null);
  const subjects = useList<Subject>(["subjects", "all"], "/subjects", open);
  const chapters = useList<Chapter>(
    ["chapters", form.subjectId],
    `/chapters?subjectId=${form.subjectId}`, open && Boolean(form.subjectId),
  );

  const create = useApiMutation(
    async () => {
      let fileUrl: string | undefined;
      if (file) {
        setProgress(`Uploading ${file.name}…`);
        const fd = new FormData();
        fd.append("file", file);
        const uploaded = await api<{ url: string; path: string }>("/uploads", { formData: fd });
        fileUrl = uploaded.path; // bare authenticated path; signed url expires in 1h
        setProgress(null);
      }
      return api("/materials", {
        body: {
          title: form.title, type: form.type,
          url: form.url || undefined, fileUrl,
          chapterId: form.chapterId || undefined, batchId: form.batchId || undefined,
        },
      });
    },
    { invalidate: [["materials"]], success: "Material added", onSuccess: () => { onOpenChange(false); setFile(null); } },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Add study material</DialogTitle></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (form.title.trim().length < 2) return toast.error("Enter a title");
          if (!file && !form.url.trim()) return toast.error("Upload a file or paste a link");
          create.mutate(undefined as never);
        }}>
          <Field label="Title"><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Rotational Mechanics — Formula Sheet" required /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Type">
              <SelectField value={form.type} onChange={(v) => setForm({ ...form, type: v })}
                options={["PDF", "VIDEO", "LINK", "NOTE"].map((t) => ({ value: t, label: t }))} />
            </Field>
            <Field label="Batch (optional)">
              <SelectField value={form.batchId} onChange={(v) => setForm({ ...form, batchId: v })} placeholder="All batches"
                options={batches.map((b) => ({ value: b.id, label: b.name }))} />
            </Field>
            <Field label="Subject">
              <SelectField value={form.subjectId} placeholder="Select subject"
                onChange={(v) => setForm({ ...form, subjectId: v, chapterId: "" })}
                options={(subjects.data ?? []).map((s) => ({ value: s.id, label: s.name }))} />
            </Field>
            <Field label="Chapter">
              <SelectField value={form.chapterId} placeholder="Select chapter"
                onChange={(v) => setForm({ ...form, chapterId: v })}
                options={(chapters.data ?? []).map((c) => ({ value: c.id, label: c.name }))} />
            </Field>
          </div>
          <Field label="Upload file (PDF/image)" hint="PDF or image, up to the size limit shown if the upload is rejected.">
            <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-dashed px-4 py-3 text-sm hover:bg-secondary/50">
              <Upload className="h-5 w-5 text-primary" />
              <span>{file ? file.name : "Choose a file…"}</span>
              <input type="file" className="hidden" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </label>
            {progress ? <p className="text-xs font-medium text-primary">{progress}</p> : null}
          </Field>
          <Field label="Or paste a link (video / Drive / web)">
            <Input value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://…" />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={create.isPending}>Add material</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

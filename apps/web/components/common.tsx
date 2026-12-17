"use client";
import * as React from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, Download, Inbox, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { titleCase } from "@/lib/utils";
import { AvatarImage } from "@/components/ui/avatar";
import { downloadCsv, fetchAuthenticatedBlob, isApiUploadUrl, openAuthenticatedFile, ApiError } from "@/lib/api";
import { toast } from "sonner";

export { Logo } from "@/components/logo";
export { ThemeToggle } from "@/components/theme-toggle";

export function PageHeader({ title, description, action }: { title: string; description?: string; action?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{title}</h1>
        {description ? <p className="mt-1 text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {action ? <div className="flex flex-wrap gap-2">{action}</div> : null}
    </div>
  );
}

export function LoadingRows({ rows = 5 }: { rows?: number }) {
  return (
    <div className="space-y-3" aria-label="Loading">
      {Array.from({ length: rows }).map((_, i) => <Skeleton key={i} className="h-14 w-full" />)}
    </div>
  );
}

export function LoadingCards({ cards = 4 }: { cards?: number }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {Array.from({ length: cards }).map((_, i) => <Skeleton key={i} className="h-32 w-full" />)}
    </div>
  );
}

export function EmptyState({ title, description, action }: { title: string; description?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed py-14 text-center">
      <Inbox className="mb-3 h-10 w-10 text-muted-foreground" />
      <p className="font-semibold">{title}</p>
      {description ? <p className="mt-1 max-w-sm text-sm text-muted-foreground">{description}</p> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message?: string; onRetry?: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-destructive/40 bg-destructive/5 py-12 text-center">
      <AlertTriangle className="mb-3 h-10 w-10 text-destructive" />
      <p className="font-semibold">Could not load this data</p>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">{message ?? "Please try again."}</p>
      {onRetry ? <Button variant="outline" className="mt-4" onClick={onRetry}>Retry</Button> : null}
    </div>
  );
}

export function SearchInput({ value, onChange, placeholder = "Search by name or email…" }: {
  value: string; onChange: (v: string) => void; placeholder?: string;
}) {
  return (
    <div className="relative w-full max-w-sm">
      <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} className="pl-9" />
    </div>
  );
}

export function Field({ label, error, children, hint }: { label: string; error?: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      {children}
      {hint && !error ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      {error ? <p className="text-xs font-medium text-destructive">{error}</p> : null}
    </div>
  );
}

export function SelectField({ value, onChange, options, placeholder = "Select…", disabled }: {
  value: string; onChange: (v: string) => void;
  options: { value: string; label: string }[]; placeholder?: string; disabled?: boolean;
}) {
  return (
    <Select value={value || undefined} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger><SelectValue placeholder={placeholder} /></SelectTrigger>
      <SelectContent>
        {options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

export function StatusBadge({ status }: { status?: string | null }) {
  const s = (status ?? "").toUpperCase();
  const variant =
    ["PAID", "PRESENT", "APPROVED", "ACTIVE", "CONVERTED", "RESOLVED", "SUBMITTED", "PRO", "COMPLETED"].includes(s) ? "success"
    : ["OVERDUE", "ABSENT", "REJECTED", "INACTIVE", "SUSPENDED"].includes(s) ? "destructive"
    : ["PENDING", "PARTIAL", "PARTIALLY_PAID", "LATE", "NEW", "FOLLOW_UP", "OPEN"].includes(s) ? "gold"
    : "secondary";
  return <Badge variant={variant as never}>{titleCase(s || "—")}</Badge>;
}

export function ConfirmDialog({ open, onOpenChange, title, description, confirmLabel = "Delete", onConfirm, loading }: {
  open: boolean; onOpenChange: (o: boolean) => void; title: string; description: string;
  confirmLabel?: string; onConfirm: () => void; loading?: boolean;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            disabled={loading}
            onClick={(e) => { e.preventDefault(); onConfirm(); }}
          >
            {loading ? "Working…" : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function StatCard({ label, value, sub, icon }: { label: string; value: React.ReactNode; sub?: string; icon?: React.ReactNode }) {
  return (
    <div className="rounded-xl border bg-card p-5 shadow-sm">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium text-muted-foreground">{label}</p>
        {icon ? <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-secondary text-primary [&_svg]:size-5">{icon}</span> : null}
      </div>
      <p className="mt-2 text-2xl font-bold tracking-tight">{value}</p>
      {sub ? <p className="mt-1 text-xs text-muted-foreground">{sub}</p> : null}
    </div>
  );
}

/** Avatar image that works when /uploads requires auth (blob fetch); plain
 *  external URLs render directly. Falls back to initials on failure. */
export function AuthenticatedAvatarImage({ src, alt }: { src: string; alt: string }) {
  const [blobUrl, setBlobUrl] = React.useState<string | null>(null);
  const url = isApiUploadUrl(src) ? blobUrl : src;
  React.useEffect(() => {
    if (!isApiUploadUrl(src)) return;
    let objectUrl: string | null = null; let cancelled = false;
    fetchAuthenticatedBlob(src)
      .then((b) => { if (!cancelled) { objectUrl = URL.createObjectURL(b); setBlobUrl(objectUrl); } })
      .catch(() => { /* fall back to initials */ });
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [src]);
  return url ? <AvatarImage src={url} alt={alt} /> : null;
}

/** Plain <img> that also works for authenticated upload paths (blob fetch). */
export function AuthenticatedImage({ src, alt, className }: { src: string; alt: string; className?: string }) {
  const [blobUrl, setBlobUrl] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!isApiUploadUrl(src)) return;
    let objectUrl: string | null = null; let cancelled = false;
    fetchAuthenticatedBlob(src)
      .then((b) => { if (!cancelled) { objectUrl = URL.createObjectURL(b); setBlobUrl(objectUrl); } })
      .catch(() => { /* broken image icon is the honest fallback */ });
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [src]);
  const url = isApiUploadUrl(src) ? blobUrl : src;
  if (!url) return null;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={url} alt={alt} className={className} />;
}

/** Button that opens an uploaded file with auth (see openAuthenticatedFile). */
export function FileOpenButton({ url, children, className, variant, size }: {
  url: string; children: React.ReactNode; className?: string;
  variant?: "default" | "outline" | "secondary" | "ghost" | "gold" | "destructive" | "link";
  size?: "default" | "sm" | "lg" | "icon";
}) {
  const [busy, setBusy] = React.useState(false);
  return (
    <Button type="button" variant={variant} size={size} className={className} loading={busy}
      onClick={async () => {
        if (busy) return; setBusy(true);
        try { await openAuthenticatedFile(url); }
        catch (e) { toast.error(e instanceof ApiError ? e.message : "Could not open the file."); }
        finally { setBusy(false); }
      }}>
      {children}
    </Button>
  );
}

/** Sort dropdown: value is "<field>:asc|desc" matching the API sort param. */
export function SortSelect({ value, onChange, options }: {
  value: string; onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <SelectField value={value} onChange={onChange} placeholder="Sort…"
      options={options} />
  );
}

/** CSV export button: downloads the given export path, toast on failure. */
export function ExportButton({ path, filename, label = "Export CSV" }: {
  path: string; filename: string; label?: string;
}) {
  const [busy, setBusy] = React.useState(false);
  return (
    <Button variant="outline" loading={busy} onClick={async () => {
      setBusy(true);
      try {
        await downloadCsv(path, filename);
        toast.success("Export downloaded");
      } catch (e) {
        toast.error(e instanceof ApiError ? e.message : "Export failed. Please try again.");
      } finally { setBusy(false); }
    }}>
      <Download /> {label}
    </Button>
  );
}

/** Prev/next pager for server-paginated lists. */
export function Pager({ page, pageSize, total, onPage }: {
  page: number; pageSize: number; total: number; onPage: (p: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
      <span>Showing {from}–{to} of {total}</span>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          <ChevronLeft /> Prev
        </Button>
        <span>Page {page} of {pages}</span>
        <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next <ChevronRight />
        </Button>
      </div>
    </div>
  );
}

"use client";
import * as React from "react";
import { toast } from "sonner";
import { DoorOpen, LogOut, Plus } from "lucide-react";
import {
  EmptyState, ErrorState, Field, LoadingRows, PageHeader, SearchInput, StatusBadge,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useApiMutation, useList } from "@/lib/hooks";
import { fmtDateTime } from "@/lib/utils";

interface Visitor {
  id: string; name: string; phone?: string | null; purpose?: string | null;
  checkedInAt?: string; createdAt: string; checkedOutAt?: string | null;
}

export default function VisitorsPage() {
  const [search, setSearch] = React.useState("");
  const [createOpen, setCreateOpen] = React.useState(false);
  const visitors = useList<Visitor>(["visitors"], "/visitors");
  const checkout = useApiMutation(
    (id: string) => api(`/visitors/${id}`, { method: "PATCH", body: { checkedOutAt: new Date().toISOString() } }),
    { invalidate: [["visitors"]], success: "Visitor checked out" },
  );
  const rows = (visitors.data ?? []).filter((v) =>
    `${v.name} ${v.phone ?? ""} ${v.purpose ?? ""}`.toLowerCase().includes(search.toLowerCase()));
  const inside = rows.filter((v) => !v.checkedOutAt).length;

  return (
    <div>
      <PageHeader title="Visitors" description="Front-desk visitor log — who is inside the institute right now."
        action={<Button onClick={() => setCreateOpen(true)}><Plus /> Check in visitor</Button>} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search visitor, phone or purpose…" />
        <Badge variant="gold"><DoorOpen className="mr-1 h-3.5 w-3.5" /> {inside} currently inside</Badge>
      </div>
      {visitors.isLoading ? <LoadingRows />
      : visitors.isError ? <ErrorState message={(visitors.error as Error)?.message} onRetry={() => visitors.refetch()} />
      : rows.length === 0 ? (
        <EmptyState title="No visitors logged" description="Check in parents, vendors and guests at the front desk."
          action={<Button onClick={() => setCreateOpen(true)}><Plus /> Check in visitor</Button>} />
      ) : (
        <Card><CardContent className="p-0"><Table>
          <TableHeader><TableRow>
            <TableHead>Visitor</TableHead><TableHead>Purpose</TableHead><TableHead>Checked in</TableHead>
            <TableHead>Status</TableHead><TableHead className="text-right">Action</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {rows.map((v) => (
              <TableRow key={v.id}>
                <TableCell><p className="font-semibold">{v.name}</p><p className="text-xs text-muted-foreground">{v.phone ?? ""}</p></TableCell>
                <TableCell>{v.purpose ?? "—"}</TableCell>
                <TableCell>{fmtDateTime(v.checkedInAt ?? v.createdAt)}</TableCell>
                <TableCell>
                  {v.checkedOutAt
                    ? <span className="text-sm text-muted-foreground">Out {fmtDateTime(v.checkedOutAt)}</span>
                    : <StatusBadge status="INSIDE" />}
                </TableCell>
                <TableCell className="text-right">
                  {!v.checkedOutAt ? (
                    <Button size="sm" variant="outline" loading={checkout.isPending} onClick={() => checkout.mutate(v.id)}>
                      <LogOut /> Check out
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table></CardContent></Card>
      )}
      <CreateDialog open={createOpen} onOpenChange={setCreateOpen} />
    </div>
  );
}

function CreateDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [form, setForm] = React.useState({ name: "", phone: "", purpose: "" });
  const create = useApiMutation(
    () => api("/visitors", { body: { name: form.name, phone: form.phone || undefined, purpose: form.purpose || undefined } }),
    { invalidate: [["visitors"]], success: "Visitor checked in", onSuccess: () => { onOpenChange(false); setForm({ name: "", phone: "", purpose: "" }); } },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Check in visitor</DialogTitle></DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (form.name.trim().length < 2) return toast.error("Enter the visitor's name");
          create.mutate(undefined as never);
        }}>
          <Field label="Visitor name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></Field>
          <Field label="Phone"><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} inputMode="tel" /></Field>
          <Field label="Purpose"><Textarea value={form.purpose} onChange={(e) => setForm({ ...form, purpose: e.target.value })} placeholder="e.g. Parent meeting with Physics teacher" /></Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={create.isPending}>Check in</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

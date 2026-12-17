"use client";
import * as React from "react";
import { toast } from "sonner";
import { ShieldAlert, Trash2, UserPlus } from "lucide-react";
import {
  ConfirmDialog, EmptyState, ErrorState, ExportButton, Field, LoadingRows, PageHeader, Pager, SearchInput, SelectField, SortSelect, StatusBadge,
} from "@/components/common";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";
import { useApiMutation, usePagedList } from "@/lib/hooks";
import { useActiveMembership, useAuth } from "@/lib/store";
import { initials, titleCase } from "@/lib/utils";
import type { Role } from "@/lib/types";

interface Member {
  id: string; role: Role; status?: string; userId?: string;
  user?: { id: string; name: string; email: string; phone?: string | null };
  name?: string; email?: string; phone?: string | null;
}
const ROLES: Role[] = ["OWNER", "ADMIN", "RECEPTIONIST", "TEACHER", "STUDENT", "PARENT"];
const mName = (m: Member) => m.user?.name ?? m.name ?? "Member";
const mEmail = (m: Member) => m.user?.email ?? m.email ?? "";

export default function MembersPage() {
  const me = useAuth((s) => s.user);
  const myRole = useActiveMembership()?.role ?? null;
  // Mirror the API rule: only an Owner (or platform Super Admin) may manage
  // Owner/Admin memberships or grant those roles. Admins manage the rest.
  const canManagePrivileged = myRole === "OWNER" || Boolean(me?.isSuperAdmin);
  const grantableRoles = canManagePrivileged
    ? ROLES
    : ROLES.filter((r) => r !== "OWNER" && r !== "ADMIN");
  const [search, setSearch] = React.useState("");
  const [roleFilter, setRoleFilter] = React.useState("ALL");
  const [statusFilter, setStatusFilter] = React.useState("ALL");
  const [sort, setSort] = React.useState("createdAt:asc");
  const [page, setPage] = React.useState(1);
  // Reset to page 1 whenever filters change (render-time adjustment,
  // the React-docs pattern — no effect, no cascading render).
  const filterKey = [search, roleFilter, statusFilter, sort].join("|");
  const [prevFilterKey, setPrevFilterKey] = React.useState(filterKey);
  if (filterKey !== prevFilterKey) { setPrevFilterKey(filterKey); setPage(1); }
  const [inviteOpen, setInviteOpen] = React.useState(false);
  const [removing, setRemoving] = React.useState<Member | null>(null);

  const listParams = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(roleFilter !== "ALL" ? { role: roleFilter } : {}),
    ...(statusFilter !== "ALL" ? { status: statusFilter } : {}),
    sort,
  });
  const members = usePagedList<Member>(
    ["members", search, roleFilter, statusFilter, sort, page],
    `/members?${listParams.toString()}&page=${page}&pageSize=20`,
  );
  const update = useApiMutation(
    (v: { id: string; body: Record<string, unknown> }) => api(`/members/${v.id}`, { method: "PATCH", body: v.body }),
    { invalidate: [["members"]], success: "Member updated" },
  );
  const remove = useApiMutation(
    (id: string) => api(`/members/${id}`, { method: "DELETE" }),
    { invalidate: [["members"]], success: "Member deactivated", onSuccess: () => setRemoving(null) },
  );

  const rows = members.data?.data ?? [];
  const total = members.data?.total ?? 0;

  return (
    <div>
      <PageHeader title="Members & Staff" description="Invite staff with least-privilege roles. The last Owner can never be demoted or removed."
        action={<Button onClick={() => setInviteOpen(true)}><UserPlus /> Invite member</Button>} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} />
        <div className="w-44">
          <SelectField value={roleFilter} onChange={setRoleFilter} placeholder="All roles"
            options={[{ value: "ALL", label: "All roles" }, ...ROLES.map((r) => ({ value: r, label: titleCase(r) }))]} />
        </div>
        <div className="w-40">
          <SelectField value={statusFilter} onChange={setStatusFilter} placeholder="All statuses"
            options={[{ value: "ALL", label: "All statuses" }, { value: "ACTIVE", label: "Active" }, { value: "INACTIVE", label: "Inactive" }]} />
        </div>
        <div className="w-44">
          <SortSelect value={sort} onChange={setSort} options={[
            { value: "createdAt:asc", label: "Oldest first" },
            { value: "createdAt:desc", label: "Newest first" },
            { value: "name:asc", label: "Name A–Z" },
            { value: "name:desc", label: "Name Z–A" },
            { value: "role:asc", label: "Role" },
          ]} />
        </div>
        <Badge variant="secondary">{total} members</Badge>
        <ExportButton path={`/reports/export?type=members&${listParams.toString()}`} filename="members.csv" />
      </div>

      <p className="mb-4 flex items-start gap-2 rounded-xl border border-gold/50 bg-accent/50 p-3.5 text-sm">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-gold" />
        Receptionists handle enquiries, admissions, fees and visitors — they cannot see tests, marks, reports or settings.
        Teachers see only their academic work. Students and parents see only their own data.
      </p>

      {members.isLoading ? <LoadingRows />
      : members.isError ? <ErrorState message={(members.error as Error)?.message} onRetry={() => members.refetch()} />
      : rows.length === 0 ? <EmptyState title="No members found" description="Invite your first teacher or receptionist." />
      : (
        <Card><CardContent className="p-0"><Table>
          <TableHeader><TableRow>
            <TableHead>Member</TableHead><TableHead>Role</TableHead><TableHead>Status</TableHead>
            <TableHead>Active</TableHead><TableHead className="text-right">Actions</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {rows.map((m) => {
              const isMe = m.user?.id === me?.id || m.userId === me?.id;
              const active = (m.status ?? "ACTIVE").toUpperCase() === "ACTIVE";
              const privileged = m.role === "OWNER" || m.role === "ADMIN";
              const locked = isMe || (privileged && !canManagePrivileged);
              return (
                <TableRow key={m.id}>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <Avatar className="h-9 w-9"><AvatarFallback>{initials(mName(m))}</AvatarFallback></Avatar>
                      <div>
                        <p className="font-semibold">{mName(m)}{isMe ? <span className="ml-2 text-xs text-muted-foreground">(you)</span> : null}</p>
                        <p className="text-xs text-muted-foreground">{mEmail(m)}{m.user?.phone || m.phone ? ` · ${m.user?.phone ?? m.phone}` : ""}</p>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="w-44">
                      <SelectField value={m.role} disabled={locked}
                        onChange={(v) => update.mutate({ id: m.id, body: { role: v } })}
                        options={(privileged ? ROLES : grantableRoles).map((r) => ({ value: r, label: titleCase(r) }))} />
                    </div>
                  </TableCell>
                  <TableCell><StatusBadge status={m.status ?? "ACTIVE"} /></TableCell>
                  <TableCell>
                    <Switch checked={active} disabled={locked}
                      onCheckedChange={(checked) => update.mutate({ id: m.id, body: { status: checked ? "ACTIVE" : "INACTIVE" } })} />
                  </TableCell>
                  <TableCell className="text-right">
                    {!locked ? (
                      <Button size="sm" variant="ghost" aria-label={`Remove ${mName(m)}`} onClick={() => setRemoving(m)}>
                        <Trash2 className="text-destructive" />
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table></CardContent></Card>
      )}
      <Pager page={page} pageSize={20} total={total} onPage={setPage} />

      <InviteDialog open={inviteOpen} onOpenChange={setInviteOpen} grantableRoles={grantableRoles} />
      <ConfirmDialog open={Boolean(removing)} onOpenChange={(o) => !o && setRemoving(null)}
        title={`Deactivate ${removing ? mName(removing) : ""}?`}
        description="They will lose access to this institute immediately. Their historical records stay intact."
        confirmLabel="Deactivate" loading={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing.id)} />
    </div>
  );
}

function InviteDialog({ open, onOpenChange, grantableRoles }: { open: boolean; onOpenChange: (o: boolean) => void; grantableRoles: Role[] }) {
  const [form, setForm] = React.useState({ name: "", email: "", phone: "", role: "TEACHER" });
  const invite = useApiMutation(
    () => api("/members/invite", { body: { ...form, phone: form.phone || undefined } }),
    {
      invalidate: [["members"]],
      onSuccess: () => {
        onOpenChange(false);
        toast.success(`${form.name} invited as ${titleCase(form.role)}. A temporary password was emailed to them.`);
        setForm({ name: "", email: "", phone: "", role: "TEACHER" });
      },
    },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Invite member</DialogTitle>
          <DialogDescription>Creates their login and emails them a temporary password to sign in and change.</DialogDescription>
        </DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (form.name.trim().length < 2) return toast.error("Enter their name");
          if (!form.email.includes("@")) return toast.error("Enter a valid email");
          invite.mutate(undefined as never);
        }}>
          <Field label="Full name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Email"><Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required /></Field>
            <Field label="Phone"><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} inputMode="tel" /></Field>
          </div>
          <Field label="Role" hint="Students and parents are normally created through admission.">
            <SelectField value={form.role} onChange={(v) => setForm({ ...form, role: v })}
              options={grantableRoles.map((r) => ({ value: r, label: titleCase(r) }))} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={invite.isPending}><UserPlus /> Send invite</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

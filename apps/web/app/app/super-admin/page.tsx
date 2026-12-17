"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Building2, Crown, GraduationCap, LogIn, ShieldCheck, Users } from "lucide-react";
import {
  EmptyState, ErrorState, LoadingRows, PageHeader, SearchInput, SelectField, StatCard, StatusBadge,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";
import { useApiMutation, useList, useOne } from "@/lib/hooks";
import { useAuth } from "@/lib/store";
import { fmtDate } from "@/lib/utils";

interface InstituteRow {
  id: string; name: string; slug: string; plan?: string; status?: string; city?: string | null;
  createdAt?: string; _count?: { memberships?: number; students?: number }; studentCount?: number; memberCount?: number;
}
interface Stats { institutes?: number; totalInstitutes?: number; students?: number; totalStudents?: number; users?: number; totalUsers?: number; proInstitutes?: number }

export default function SuperAdminPage() {
  const user = useAuth((s) => s.user);
  const router = useRouter();
  const qc = useQueryClient();
  const activeInstituteId = useAuth((s) => s.activeInstituteId);
  const setActiveInstitute = useAuth((s) => s.setActiveInstitute);
  const [search, setSearch] = React.useState("");
  const stats = useOne<Stats>(["super-admin", "stats"], "/super-admin/stats", Boolean(user?.isSuperAdmin));
  const institutes = useList<InstituteRow>(["super-admin", "institutes"], "/super-admin/institutes", Boolean(user?.isSuperAdmin));
  const update = useApiMutation(
    (v: { id: string; body: Record<string, unknown> }) => api(`/super-admin/institutes/${v.id}`, { method: "PATCH", body: v.body }),
    { invalidate: [["super-admin"]], success: "Institute updated" },
  );

  if (!user?.isSuperAdmin) {
    return (
      <EmptyState title="Super Admin only"
        description="This panel is restricted to platform super admin accounts." />
    );
  }

  const rows = (institutes.data ?? []).filter((i) =>
    `${i.name} ${i.slug} ${i.city ?? ""}`.toLowerCase().includes(search.toLowerCase()));
  const s = stats.data ?? {};

  return (
    <div>
      <PageHeader title="Super Admin" description="Every institute on the platform — plans, status and growth." />
      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Institutes" value={s.totalInstitutes ?? s.institutes ?? rows.length} icon={<Building2 />} />
        <StatCard label="Students" value={s.totalStudents ?? s.students ?? "—"} icon={<GraduationCap />} />
        <StatCard label="Users" value={s.totalUsers ?? s.users ?? "—"} icon={<Users />} />
        <StatCard label="Pro institutes" value={s.proInstitutes ?? rows.filter((i) => i.plan?.toUpperCase() === "PRO").length} icon={<Crown />} />
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search institute, slug or city…" />
        <Badge variant="secondary">{rows.length} institutes</Badge>
      </div>

      {institutes.isLoading ? <LoadingRows />
      : institutes.isError ? <ErrorState message={(institutes.error as Error)?.message} onRetry={() => institutes.refetch()} />
      : rows.length === 0 ? <EmptyState title="No institutes yet" description="Institutes appear here as owners sign up." />
      : (
        <Card><CardContent className="p-0"><Table>
          <TableHeader><TableRow>
            <TableHead>Institute</TableHead><TableHead>Members</TableHead><TableHead>Plan</TableHead>
            <TableHead>Status</TableHead><TableHead>Active</TableHead><TableHead>Created</TableHead>
            <TableHead><span className="sr-only">Actions</span></TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {rows.map((i) => {
              const active = (i.status ?? "ACTIVE").toUpperCase() === "ACTIVE";
              return (
                <TableRow key={i.id}>
                  <TableCell>
                    <p className="font-semibold">{i.name}</p>
                    <p className="text-xs text-muted-foreground">/i/{i.slug}{i.city ? ` · ${i.city}` : ""}</p>
                  </TableCell>
                  <TableCell>{i.memberCount ?? i._count?.memberships ?? i.studentCount ?? i._count?.students ?? "—"}</TableCell>
                  <TableCell>
                    <div className="w-32">
                      <SelectField disabled={update.isPending} value={(i.plan ?? "FREE").toUpperCase()}
                        onChange={(v) => update.mutate({ id: i.id, body: { plan: v } })}
                        options={[{ value: "FREE", label: "Free" }, { value: "PRO", label: "Pro" }]} />
                    </div>
                  </TableCell>
                  <TableCell><StatusBadge status={i.status ?? "ACTIVE"} /></TableCell>
                  <TableCell>
                    <Switch disabled={update.isPending} checked={active}
                      onCheckedChange={(checked) => update.mutate({ id: i.id, body: { status: checked ? "ACTIVE" : "SUSPENDED" } })} />
                  </TableCell>
                  <TableCell>{i.createdAt ? fmtDate(i.createdAt) : "—"}</TableCell>
                  <TableCell>
                    {activeInstituteId === i.id ? (
                      <Badge variant="secondary">Viewing</Badge>
                    ) : (
                      <Button size="sm" variant="outline"
                        onClick={async () => {
                          // PR5 item 1: entering an institute sets the active
                          // institute (cookie + store) so every tenant page
                          // sends X-Institute-Id; without this the Super Admin
                          // had no institute context at all.
                          await setActiveInstitute(i.id);
                          await qc.invalidateQueries().catch(() => undefined);
                          router.push("/app/dashboard");
                          router.refresh();
                        }}>
                        <LogIn className="h-3.5 w-3.5" /> Enter
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table></CardContent></Card>
      )}

      <p className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
        <ShieldCheck className="h-4 w-4" />
        Suspending an institute blocks its members from the workspace; data is preserved. Plan changes apply immediately.
      </p>
    </div>
  );
}

"use client";
import * as React from "react";
import { ScrollText } from "lucide-react";
import { EmptyState, ErrorState, LoadingRows, PageHeader, Pager, SearchInput, SelectField, SortSelect } from "@/components/common";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePagedList } from "@/lib/hooks";
import { Input } from "@/components/ui/input";
import { fmtDateTime, initials, titleCase } from "@/lib/utils";

interface AuditEntry {
  id: string; action: string; resource?: string | null; entity?: string | null;
  details?: string | null; metadata?: unknown; createdAt: string;
  actor?: { name: string; email?: string } | null; user?: { name: string } | null; actorName?: string;
}

export default function AuditPage() {
  const [search, setSearch] = React.useState("");
  const [action, setAction] = React.useState("ALL");
  const [from, setFrom] = React.useState("");
  const [to, setTo] = React.useState("");
  const [sort, setSort] = React.useState("createdAt:desc");
  const [page, setPage] = React.useState(1);
  // Reset to page 1 whenever filters change (render-time adjustment,
  // the React-docs pattern — no effect, no cascading render).
  const filterKey = [search, action, from, to, sort].join("|");
  const [prevFilterKey, setPrevFilterKey] = React.useState(filterKey);
  if (filterKey !== prevFilterKey) { setPrevFilterKey(filterKey); setPage(1); }
  const params = new URLSearchParams({
    ...(search ? { search } : {}),
    ...(action !== "ALL" ? { action } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    sort,
  });
  const audit = usePagedList<AuditEntry>(
    ["audit", search, action, from, to, sort, page],
    `/audit?${params.toString()}&page=${page}&pageSize=20`,
  );
  const rows = audit.data?.data ?? [];
  const total = audit.data?.total ?? 0;

  return (
    <div>
      <PageHeader title="Audit Log" description="Who did what in this institute — visible to Owner/Admin only." />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search action, resource or person…" />
        <div className="w-44">
          <SelectField value={action} onChange={setAction} placeholder="All actions"
            options={[{ value: "ALL", label: "All actions" },
              ...["CREATE", "UPDATE", "DELETE", "COLLECT", "REVOKE", "ADJUST", "TRANSFER", "DEACTIVATE", "REACTIVATE", "INVITE", "GRADE", "MARK", "ADMIT", "CONVERT", "UPGRADE", "LOGIN", "PASSWORD_CHANGE", "PASSWORD_RESET"]
                .map((a) => ({ value: a, label: titleCase(a) }))]} />
        </div>
        <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-40" aria-label="From date" />
        <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="w-40" aria-label="To date" />
        <div className="w-40">
          <SortSelect value={sort} onChange={setSort} options={[
            { value: "createdAt:desc", label: "Newest first" },
            { value: "createdAt:asc", label: "Oldest first" },
            { value: "action:asc", label: "Action A–Z" },
          ]} />
        </div>
        <Badge variant="secondary">{total} entries</Badge>
      </div>
      {audit.isLoading ? <LoadingRows />
      : audit.isError ? <ErrorState message={(audit.error as Error)?.message} onRetry={() => audit.refetch()} />
      : rows.length === 0 ? <EmptyState title="No audit entries" description="Sensitive actions like deletions, role changes and fee collection are recorded here." />
      : (
        <Card><CardContent className="p-0"><Table>
          <TableHeader><TableRow>
            <TableHead>When</TableHead><TableHead>Actor</TableHead><TableHead>Action</TableHead>
            <TableHead>Resource</TableHead><TableHead>Details</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {rows.map((a) => {
              const actor = a.actor?.name ?? a.user?.name ?? a.actorName ?? "System";
              return (
                <TableRow key={a.id}>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{fmtDateTime(a.createdAt)}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2.5">
                      <Avatar className="h-8 w-8"><AvatarFallback>{initials(actor)}</AvatarFallback></Avatar>
                      <span className="font-medium">{actor}</span>
                    </div>
                  </TableCell>
                  <TableCell><Badge variant="secondary"><ScrollText className="mr-1 h-3 w-3" /> {titleCase(a.action)}</Badge></TableCell>
                  <TableCell>{titleCase(a.resource ?? a.entity ?? "—")}</TableCell>
                  <TableCell className="max-w-96 text-muted-foreground">
                    {a.details ?? "—"}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table></CardContent></Card>
      )}
      <Pager page={page} pageSize={20} total={total} onPage={setPage} />
    </div>
  );
}

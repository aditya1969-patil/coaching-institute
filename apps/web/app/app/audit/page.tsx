"use client";
import * as React from "react";
import { ScrollText } from "lucide-react";
import { EmptyState, ErrorState, LoadingRows, PageHeader, SearchInput } from "@/components/common";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useList } from "@/lib/hooks";
import { fmtDateTime, initials, titleCase } from "@/lib/utils";

interface AuditEntry {
  id: string; action: string; resource?: string | null; entity?: string | null;
  details?: string | null; metadata?: unknown; createdAt: string;
  actor?: { name: string; email?: string } | null; user?: { name: string } | null; actorName?: string;
}

export default function AuditPage() {
  const [search, setSearch] = React.useState("");
  const audit = useList<AuditEntry>(["audit"], "/audit");
  const rows = (audit.data ?? []).filter((a) =>
    `${a.action} ${a.resource ?? a.entity ?? ""} ${a.actor?.name ?? a.user?.name ?? a.actorName ?? ""}`
      .toLowerCase().includes(search.toLowerCase()));

  return (
    <div>
      <PageHeader title="Audit Log" description="Who did what in this institute — visible to Owner/Admin only." />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search action, resource or person…" />
        <Badge variant="secondary">{rows.length} entries</Badge>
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
                  <TableCell className="max-w-72 truncate text-muted-foreground">
                    {a.details ?? (a.metadata ? JSON.stringify(a.metadata).slice(0, 120) : "—")}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table></CardContent></Card>
      )}
    </div>
  );
}

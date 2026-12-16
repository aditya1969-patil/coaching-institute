"use client";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Bell, CheckCheck } from "lucide-react";
import { EmptyState, ErrorState, LoadingRows, PageHeader } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { api } from "@/lib/api";
import { useApiMutation, useList } from "@/lib/hooks";
import { cn, fmtDateTime } from "@/lib/utils";

interface Notification {
  id: string; title: string; body?: string | null; link?: string | null;
  isRead?: boolean; readAt?: string | null; createdAt: string; type?: string | null;
}

export default function NotificationsPage() {
  const router = useRouter();
  const qc = useQueryClient();
  const notifications = useList<Notification>(["notifications"], "/notifications");
  const readAll = useApiMutation(
    () => api("/notifications/read-all", { method: "PATCH", body: {} }),
    { invalidate: [["notifications"]], success: "All notifications marked read" },
  );
  const rows = notifications.data ?? [];
  const unread = rows.filter((n) => !n.isRead && !n.readAt).length;

  async function open(n: Notification) {
    try { await api(`/notifications/${n.id}/read`, { method: "PATCH", body: {} }); } catch { /* navigate anyway */ }
    qc.invalidateQueries({ queryKey: ["notifications"] });
    if (n.link) router.push(n.link);
  }

  return (
    <div>
      <PageHeader title="Notifications" description="Fee reminders, absence alerts, announcements and results — click to open the exact page."
        action={unread > 0 ? (
          <Button variant="outline" loading={readAll.isPending} onClick={() => readAll.mutate(undefined as never)}>
            <CheckCheck /> Mark all read ({unread})
          </Button>
        ) : undefined} />
      {notifications.isLoading ? <LoadingRows />
      : notifications.isError ? <ErrorState message={(notifications.error as Error)?.message} onRetry={() => notifications.refetch()} />
      : rows.length === 0 ? <EmptyState title="No notifications" description="Updates from your institute will appear here in realtime." />
      : (
        <Card><CardContent className="p-0">
          <ul className="divide-y">
            {rows.map((n) => {
              const isUnread = !n.isRead && !n.readAt;
              return (
                <li key={n.id}>
                  <button type="button" onClick={() => open(n)}
                    className={cn("flex w-full items-start gap-3 px-5 py-4 text-left transition-colors hover:bg-secondary/50",
                      isUnread ? "bg-secondary/40" : "")}>
                    <span className={cn("mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full",
                      isUnread ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground")}>
                      <Bell className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className={cn("block text-sm", isUnread ? "font-bold" : "font-medium")}>{n.title}</span>
                      {n.body ? <span className="mt-0.5 block text-sm text-muted-foreground">{n.body}</span> : null}
                      <span className="mt-1 block text-xs text-muted-foreground">{fmtDateTime(n.createdAt)}</span>
                    </span>
                    {isUnread ? <span className="mt-2 h-2.5 w-2.5 shrink-0 rounded-full bg-gold" /> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </CardContent></Card>
      )}
    </div>
  );
}

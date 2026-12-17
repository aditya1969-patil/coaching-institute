"use client";
import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { restoreSessionWithRetry } from "@/lib/api";
import { useAuth } from "@/lib/store";
import type { MeResponse } from "@/lib/types";

/**
 * Client gate used only when SSR found no valid access cookie.
 *
 * The access cookie lasts 1h while the refresh session lasts 30 days, so
 * "no SSR cookie" does NOT mean "logged out". The old layout redirected to
 * /login immediately, before the refresh cookie ever got a chance — that
 * was the reload-logout bug. Here we show a neutral loading screen (no app
 * shell, no data), try one silent restore, and only then decide:
 * restored -> render the shell; no session -> /login with the original
 * path preserved in ?next=.
 */
export function SessionGate({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = React.useState<MeResponse | null>(null);
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      // One retry when a persisted user exists: a transient cold-start
      // failure must not bounce a signed-in user to /login on hard
      // refresh — they stay on the current page. The shell/children are
      // not rendered until restore succeeds, so the dashboard never
      // opens before login is confirmed.
      const restored = await restoreSessionWithRetry();
      if (cancelled) return;
      if (!restored) {
        setFailed(true);
        const next = `${pathname}${window.location.search}`;
        router.replace(`/login?next=${encodeURIComponent(next)}`);
        return;
      }
      if ((restored.memberships?.length ?? 0) === 0 && !restored.user.isSuperAdmin) {
        router.replace("/onboarding");
        return;
      }
      setMe(restored);
    })();
    return () => { cancelled = true; };
    // Run once on mount; pathname is only for the ?next= target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!me) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3" role="status" aria-busy="true">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">
          {failed ? "Redirecting to login…" : "Restoring your session…"}
        </p>
      </div>
    );
  }

  return (
    <AppShell
      initialUser={me.user}
      initialMemberships={me.memberships ?? []}
      initialInstituteId={useAuth.getState().activeInstituteId}
    >
      {children}
    </AppShell>
  );
}

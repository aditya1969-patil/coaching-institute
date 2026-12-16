"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { postLoginPath, restoreSession } from "@/lib/api";

/**
 * Google OAuth landing. The API sets httpOnly cookies and redirects here
 * WITHOUT any ?token= in the URL (tokens in URLs leak via history/logs).
 * We establish the session by calling /auth/refresh + /auth/me.
 */
export function CallbackClient() {
  const router = useRouter();
  React.useEffect(() => {
    // Defensive: strip any legacy token param from history, never use it.
    if (window.location.search) window.history.replaceState(null, "", "/auth/callback");
    let cancelled = false;
    void (async () => {
      const me = await restoreSession();
      if (cancelled) return;
      if (!me) {
        toast.error("Could not finish Google sign-in. Please log in again.");
        router.replace("/login");
        return;
      }
      toast.success(`Welcome, ${me.user.name.split(" ")[0]}`);
      router.replace(postLoginPath(me));
      router.refresh();
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3" role="status" aria-busy="true">
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
      <p className="text-sm text-muted-foreground">Finishing Google sign-in…</p>
    </div>
  );
}

"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { exchangeGoogleCode, postLoginPath, restoreSession } from "@/lib/api";

/**
 * Google OAuth landing. The API redirects here with a one-time ?code=
 * (hashed at rest, single-use, 2-minute expiry — not a token). We exchange
 * it same-origin via the BFF, which sets the first-party httpOnly refresh
 * cookie; the API's own cross-site cookie may be blocked by the browser.
 * Without a code (or if the exchange fails) we fall back to restoring the
 * session from cookies.
 */
export function CallbackClient() {
  const router = useRouter();
  // The exchange code is strictly single-use: run exactly once even if the
  // effect fires twice (StrictMode double-invoke), or the second attempt
  // would fail against an already-used code.
  const startedRef = React.useRef(false);
  React.useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    // Read the code BEFORE stripping params from history.
    const code = new URLSearchParams(window.location.search).get("code");
    if (window.location.search) window.history.replaceState(null, "", "/auth/callback");
    void (async () => {
      let me = code ? await exchangeGoogleCode(code) : null;
      if (!me) me = await restoreSession();
      if (!me) {
        toast.error("Could not finish Google sign-in. Please log in again.");
        router.replace("/login");
        return;
      }
      toast.success(`Welcome, ${me.user.name.split(" ")[0]}`);
      router.replace(postLoginPath(me));
      router.refresh();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3" role="status" aria-busy="true">
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
      <p className="text-sm text-muted-foreground">Finishing Google sign-in…</p>
    </div>
  );
}

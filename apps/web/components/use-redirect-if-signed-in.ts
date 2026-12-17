"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { postLoginPath, restoreSession, restoreSessionWithRetry } from "@/lib/api";
import { useAuth } from "@/lib/store";

/**
 * Guard for /login and /register: a signed-in user must not see (or click)
 * the form / Continue with Google while the session is being restored —
 * previously the form rendered immediately, so clicking Google during the
 * silent restore landed on the dashboard before Google even opened.
 *
 * Returns true while the caller should show a neutral checking state
 * instead of the form:
 * - Until the persisted auth store has hydrated (deciding earlier would
 *   flash the form at signed-in users, or block signed-out users).
 * - While restoring, when there is evidence of a prior session (persisted
 *   user or an in-memory token). Session found -> redirect to
 *   postLoginPath(me, next), staying in the checking state so the form
 *   never flashes. No session -> form.
 * With NO evidence of a prior session the form shows as soon as hydration
 * completes (truly logged-out users are not blocked on a cold API); a
 * background restore still redirects if a cookie-only session exists.
 */
export function useRedirectIfSignedIn(next?: string | null): boolean {
  const router = useRouter();
  const hydrated = useAuth((s) => s.hydrated);
  const [checking, setChecking] = React.useState(true);
  const startedRef = React.useRef(false);

  React.useEffect(() => {
    if (!hydrated || startedRef.current) return;
    startedRef.current = true;
    let cancelled = false;
    let completed = false;

    const redirect = (path: string) => {
      router.replace(path);
      router.refresh();
    };

    void (async () => {
      const { user, accessToken } = useAuth.getState();
      if (!user && !accessToken) {
        // No evidence of a session: show the form now, but still honour a
        // cookie-only session (e.g. localStorage cleared) in background.
        completed = true;
        setChecking(false);
        const me = await restoreSession();
        if (!cancelled && me) redirect(postLoginPath(me, next));
        return;
      }
      const me = await restoreSessionWithRetry();
      if (cancelled) return;
      completed = true;
      if (me) {
        // Stay in the checking state while navigating away: no form flash.
        redirect(postLoginPath(me, next));
      } else {
        setChecking(false);
      }
    })();

    return () => {
      cancelled = true;
      // StrictMode remount: allow the second mount to run the check; the
      // shared restore promise means this does not double-rotate tokens.
      if (!completed) startedRef.current = false;
    };
    // Run once after hydration; `next` is read from the initial URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated]);

  return checking;
}

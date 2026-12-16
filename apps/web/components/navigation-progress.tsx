"use client";
import * as React from "react";
import { usePathname, useSearchParams } from "next/navigation";

/**
 * Top progress bar for App Router navigations. App Router has no router
 * events, so we (1) intercept clicks on internal <a> links (capture phase,
 * before Next handles them) and browser back/forward, start the bar
 * instantly, then (2) complete it when pathname/search actually change.
 * A safety timeout always clears it. Royal Indigo -> Gold gradient.
 */
export function NavigationProgress() {
  const pathname = usePathname();
  const search = useSearchParams();
  const [state, setState] = React.useState<{ active: boolean; width: number }>({ active: false, width: 0 });
  const timers = React.useRef<ReturnType<typeof setTimeout>[]>([]);
  const first = React.useRef(true);

  const clearTimers = () => { timers.current.forEach(clearTimeout); timers.current = []; };
  const start = React.useCallback(() => {
    clearTimers();
    setState({ active: true, width: 18 });
    // Trickle towards 90% while the next route streams in.
    [45, 65, 80, 90].forEach((w, i) =>
      timers.current.push(setTimeout(() => setState((s) => (s.active ? { active: true, width: w } : s)), 180 * (i + 1))));
    timers.current.push(setTimeout(() => setState({ active: false, width: 0 }), 12_000)); // never stuck
  }, []);
  const done = React.useCallback(() => {
    clearTimers();
    setState({ active: true, width: 100 });
    timers.current.push(setTimeout(() => setState({ active: false, width: 0 }), 260));
  }, []);

  // Route actually changed -> finish. Skip the initial mount.
  React.useEffect(() => {
    if (first.current) { first.current = false; return; }
    done();
  }, [pathname, search, done]);

  React.useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement).closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      start();
    };
    const onPop = () => start();
    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPop);
    return () => { document.removeEventListener("click", onClick, true); window.removeEventListener("popstate", onPop); };
  }, [start]);

  if (!state.active) return null;
  return (
    <div role="progressbar" aria-label="Loading page" aria-busy="true"
      className="pointer-events-none fixed inset-x-0 top-0 z-[100] h-1 bg-transparent">
      <div className="h-full bg-gradient-to-r from-primary via-indigo-500 to-gold shadow-[0_0_8px_rgba(217,119,6,0.7)] transition-[width] duration-300 ease-out"
        style={{ width: `${state.width}%` }} />
    </div>
  );
}

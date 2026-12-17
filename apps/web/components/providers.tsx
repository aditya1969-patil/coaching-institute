"use client";
import * as React from "react";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { io, type Socket } from "socket.io-client";
import { useAuth } from "@/lib/store";
import { SOCKET_URL, restoreSession } from "@/lib/api";
import { NavigationProgress } from "@/components/navigation-progress";

const RESOURCE_KEYS: Record<string, string[][]> = {
  enquiry: [["enquiries"], ["dashboard"], ["reports"]],
  enquiries: [["enquiries"], ["dashboard"]],
  student: [["students"], ["dashboard"], ["batches"]],
  students: [["students"], ["dashboard"]],
  course: [["courses"], ["subjects"]],
  courses: [["courses"]],
  subject: [["subjects"], ["courses"]],
  chapter: [["chapters"], ["subjects"]],
  batch: [["batches"], ["timetable"]],
  batches: [["batches"]],
  timetable: [["timetable"], ["dashboard"]],
  fee: [["fees"], ["dues"], ["payments"], ["dashboard"], ["reports"]],
  fees: [["fees"], ["dues"], ["payments"]],
  installment: [["fees"], ["dues"]],
  payment: [["fees"], ["payments"], ["dashboard"]],
  attendance: [["attendance"], ["dashboard"], ["reports"]],
  test: [["tests"], ["dashboard"]],
  tests: [["tests"]],
  attempt: [["tests"], ["results"]],
  material: [["materials"]],
  materials: [["materials"]],
  homework: [["homework"]],
  doubt: [["doubts"]],
  doubts: [["doubts"]],
  announcement: [["announcements"], ["notifications"]],
  announcements: [["announcements"]],
  visitor: [["visitors"]],
  visitors: [["visitors"]],
  member: [["members"], ["students"]],
  members: [["members"]],
  notification: [["notifications"]],
  notifications: [["notifications"]],
  institute: [["institute"], ["billing"]],
  billing: [["billing"], ["institute"]],
  certificate: [["certificates"]],
  audit: [["audit"], ["reports"]],
  "super-admin": [["super-admin"]],
};

function Realtime() {
  const qc = useQueryClient();
  const token = useAuth((s) => s.accessToken);
  const instituteId = useAuth((s) => s.activeInstituteId);
  React.useEffect(() => {
    if (!token) return;
    // Reconnection is capped (PR5 item 4): an expired/stale token used to
    // reconnect forever, and each unauthenticated attempt could log a server
    // authorization error. The gateway disconnects unauthenticated sockets
    // silently; the client stops after a few tries and reconnects only when
    // a fresh token (new effect run) exists.
    const socket: Socket = io(SOCKET_URL, {
      auth: { token },
      transports: ["websocket", "polling"],
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
    });
    // Silent: a failed handshake is expected for stale tokens, not an error.
    socket.on("connect_error", () => undefined);
    const join = () => { if (instituteId) socket.emit("join", { instituteId }); };
    socket.on("connect", join);
    socket.on("resource:changed", (payload: { resource?: string }) => {
      const keys = RESOURCE_KEYS[(payload?.resource ?? "").toLowerCase()] ?? [[payload?.resource ?? ""]];
      keys.forEach((k) => { if (k[0]) qc.invalidateQueries({ queryKey: k }); });
      qc.invalidateQueries({ queryKey: ["notifications"] });
    });
    socket.on("notification:new", () => qc.invalidateQueries({ queryKey: ["notifications"] }));
    return () => { socket.disconnect(); };
  }, [token, instituteId, qc]);
  return null;
}

function SessionRestore() {
  // Access token is memory-only: after a full reload, restore it once from
  // the httpOnly refresh cookie if we believe a session exists (persisted
  // user or an /app/* route). Anonymous marketing visits make no API call.
  React.useEffect(() => {
    const s = useAuth.getState();
    if (!s.accessToken && (s.user || window.location.pathname.startsWith("/app/"))) {
      void restoreSession();
    }
  }, []);
  return null;
}

function ThemeSync() {
  const theme = useAuth((s) => s.theme);
  const hydrated = useAuth((s) => s.hydrated);
  // Don't apply the pre-hydration default ("light") over the saved theme:
  // that flash/overwrite is why the theme appeared not to persist.
  React.useEffect(() => {
    if (!hydrated) return;
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme, hydrated]);
  // Keep theme in sync across tabs (zustand persist does not do this).
  React.useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== "coaching-auth" || !e.newValue) return;
      try {
        const next = JSON.parse(e.newValue)?.state?.theme;
        if ((next === "dark" || next === "light") && next !== useAuth.getState().theme) {
          useAuth.getState().setTheme(next);
        }
      } catch { /* ignore malformed storage */ }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [client] = React.useState(
    () => new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, gcTime: 5 * 60_000, retry: 1, refetchOnWindowFocus: false } } }),
  );
  const theme = useAuth((s) => s.theme);
  return (
    <QueryClientProvider client={client}>
      <React.Suspense fallback={null}><NavigationProgress /></React.Suspense>
      <SessionRestore />
      <ThemeSync />
      <Realtime />
      {children}
      <Toaster richColors position="top-right" theme={theme} closeButton />
    </QueryClientProvider>
  );
}

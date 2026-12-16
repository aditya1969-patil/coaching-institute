import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { getServerSession } from "@/lib/server-api";

export const metadata: Metadata = {
  title: { default: "Dashboard", template: "%s · ApexLearn" },
  robots: { index: false },
};

// SSR guard for every /app/* route: no valid session cookie -> redirect to
// /login on the server (no client-side flash of the workspace, no blank
// "Loading your workspace…" screen). The resolved user/memberships seed the
// client shell so the sidebar renders correctly on first paint.
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getServerSession();
  if (!session) redirect("/login?next=/app/dashboard");
  if (session.memberships.length === 0 && !session.user.isSuperAdmin) {
    redirect("/onboarding");
  }
  return (
    <AppShell
      initialUser={session.user}
      initialMemberships={session.memberships}
      initialInstituteId={session.active?.instituteId ?? null}
    >
      {children}
    </AppShell>
  );
}

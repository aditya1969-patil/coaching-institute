import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { SessionGate } from "@/components/session-gate";
import { getServerSession } from "@/lib/server-api";

export const metadata: Metadata = {
  title: { default: "Dashboard", template: "%s · ApexLearn" },
  robots: { index: false },
};

// SSR guard for every /app/* route. With a valid access cookie the shell
// renders server-seeded on first paint. Without one we must NOT redirect
// yet: the 1h access cookie may simply have lapsed while the 30-day
// refresh session is still valid, so SessionGate tries one silent restore
// first (neutral loading screen, no shell/data) and only then sends truly
// anonymous visitors to /login with their original path preserved.
export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getServerSession();
  if (!session) return <SessionGate>{children}</SessionGate>;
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

import Link from "next/link";
import { Loader2 } from "lucide-react";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { Card } from "@/components/ui/card";

export function AuthShell({ title, subtitle, children, footer }: {
  title: string; subtitle: string; children: React.ReactNode; footer?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-screen flex-col bg-gradient-to-br from-[#EEF2FF] via-background to-[#FEF3C7] dark:from-[#1E1B4B] dark:via-background dark:to-[#2A2110]">
      <header className="flex items-center justify-between px-4 py-4 sm:px-8">
        <Link href="/"><Logo /></Link>
        <ThemeToggle />
      </header>
      <main className="flex flex-1 items-center justify-center px-4 pb-16">
        <Card className="w-full max-w-md p-7 shadow-lg">
          <h1 className="text-2xl font-bold tracking-tight">{title}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>
          <div className="mt-6">{children}</div>
          {footer ? <div className="mt-6 text-center text-sm text-muted-foreground">{footer}</div> : null}
        </Card>
      </main>
    </div>
  );
}

/**
 * Neutral state shown on /login and /register while an existing session is
 * being restored: no form and no Google button to click until we know
 * whether the visitor is already signed in.
 */
export function AuthSessionChecking({ title }: { title: string }) {
  return (
    <AuthShell title={title} subtitle="Checking your account…">
      <div className="flex items-center justify-center gap-3 py-8" role="status" aria-busy="true">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">One moment…</p>
      </div>
    </AuthShell>
  );
}

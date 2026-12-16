"use client";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { useAuth } from "@/lib/store";

export function MarketingHeader() {
  const token = useAuth((s) => s.accessToken);
  const hydrated = useAuth((s) => s.hydrated);
  return (
    <header className="sticky top-0 z-40 border-b bg-background/90 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6">
        <Link href="/"><Logo /></Link>
        <nav className="hidden items-center gap-6 text-sm font-medium md:flex">
          <Link href="/#features" className="hover:text-primary">Features</Link>
          <Link href="/#roles" className="hover:text-primary">For every role</Link>
          <Link href="/pricing" className="hover:text-primary">Pricing</Link>
          <Link href="/i/apex-academy" className="hover:text-primary">Demo institute</Link>
          <Link href="/pwa-guide" className="hover:text-primary">Mobile app</Link>
        </nav>
        <div className="flex items-center gap-2">
          <ThemeToggle />
          {hydrated && token ? (
            <Button asChild><Link href="/app/dashboard">Open dashboard</Link></Button>
          ) : (
            <>
              <Button variant="ghost" asChild><Link href="/login">Log in</Link></Button>
              <Button asChild><Link href="/register">Start free</Link></Button>
            </>
          )}
        </div>
      </div>
    </header>
  );
}

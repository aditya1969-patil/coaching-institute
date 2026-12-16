import Link from "next/link";
import type { Metadata } from "next";
import { Button } from "@/components/ui/button";
import { MarketingFooter, MarketingHeader } from "@/components/marketing";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <div className="flex min-h-screen flex-col">
      <MarketingHeader />
      <main className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-20 text-center">
        <p className="text-6xl font-extrabold text-primary">404</p>
        <h1 className="text-2xl font-bold">Page not found</h1>
        <p className="max-w-sm text-sm text-muted-foreground">
          The page you are looking for does not exist or has moved.
        </p>
        <div className="flex gap-3">
          <Button asChild><Link href="/">Go home</Link></Button>
          <Button variant="outline" asChild><Link href="/app/dashboard">Open dashboard</Link></Button>
        </div>
      </main>
      <MarketingFooter />
    </div>
  );
}

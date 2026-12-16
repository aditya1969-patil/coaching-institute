import type { Metadata } from "next";
import Link from "next/link";
import { WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Offline" };

// Fully static (SSG) so the service worker can precache it as the fallback.
export default function OfflinePage() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-4 text-center">
      <WifiOff className="h-12 w-12 text-primary" />
      <h1 className="text-2xl font-bold">You are offline</h1>
      <p className="max-w-sm text-sm text-muted-foreground">
        Pages and study material you opened before are still available from cache.
        Reconnect to sync attendance, fees and test answers.
      </p>
      <Button asChild><Link href="/app/dashboard">Go to dashboard</Link></Button>
    </div>
  );
}

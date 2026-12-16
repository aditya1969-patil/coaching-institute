import { Suspense } from "react";
import type { Metadata } from "next";
import { Loader2 } from "lucide-react";
import { CallbackClient } from "./callback-client";

export const metadata: Metadata = { title: "Signing you in", robots: { index: false } };

// Static shell (SSG) + client island that finishes the Google sign-in.
export default function AuthCallbackPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen flex-col items-center justify-center gap-3">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">Finishing Google sign-in…</p>
        </div>
      }
    >
      <CallbackClient />
    </Suspense>
  );
}

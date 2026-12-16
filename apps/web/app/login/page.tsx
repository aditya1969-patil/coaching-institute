import { Suspense } from "react";
import type { Metadata } from "next";
import { AuthShell } from "@/components/auth-shell";
import { LoginForm } from "./login-form";

export const metadata: Metadata = {
  title: "Log in",
  description: "Log in to your ApexLearn institute workspace.",
};

// Static shell (SSG) + client form island: the page HTML is prerendered,
// only the form hydrates. Suspense covers useSearchParams (?next=…).
export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <AuthShell title="Welcome back" subtitle="Log in to your institute workspace.">
          <div className="space-y-4" aria-label="Loading">
            <div className="h-10 animate-pulse rounded-md bg-secondary" />
            <div className="h-10 animate-pulse rounded-md bg-secondary" />
            <div className="h-10 animate-pulse rounded-md bg-secondary" />
          </div>
        </AuthShell>
      }
    >
      <LoginForm />
    </Suspense>
  );
}

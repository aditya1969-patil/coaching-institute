import { Suspense } from "react";
import type { Metadata } from "next";
import { AuthShell } from "@/components/auth-shell";
import { ForgotForm } from "./forgot-form";

export const metadata: Metadata = {
  title: "Forgot password",
  description: "Reset your ApexLearn password with a secure email link.",
};

// Static shell (SSG) + client form island (reads ?token= for resets).
export default function ForgotPasswordPage() {
  return (
    <Suspense
      fallback={
        <AuthShell title="Forgot your password?" subtitle="We will email you a secure reset link.">
          <div className="space-y-4" aria-label="Loading">
            <div className="h-10 animate-pulse rounded-md bg-secondary" />
            <div className="h-10 animate-pulse rounded-md bg-secondary" />
          </div>
        </AuthShell>
      }
    >
      <ForgotForm />
    </Suspense>
  );
}

import { Suspense } from "react";
import type { Metadata } from "next";
import { AuthShell } from "@/components/auth-shell";
import { VerifyOtpForm } from "./verify-form";

export const metadata: Metadata = {
  title: "Verify your email",
  description: "Enter the one-time password we emailed you to finish creating your ApexLearn account.",
};

// Static shell (SSG) + client form island (reads ?email=).
export default function VerifyOtpPage() {
  return (
    <Suspense
      fallback={
        <AuthShell title="Check your inbox" subtitle="Enter the one-time password we emailed you.">
          <div className="space-y-4" aria-label="Loading">
            <div className="h-10 animate-pulse rounded-md bg-secondary" />
            <div className="h-10 animate-pulse rounded-md bg-secondary" />
          </div>
        </AuthShell>
      }
    >
      <VerifyOtpForm />
    </Suspense>
  );
}

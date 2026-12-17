"use client";
import * as React from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { AuthShell } from "@/components/auth-shell";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError, postLoginPath } from "@/lib/api";
import { useAuth } from "@/lib/store";
import { withMustChangePassword, type AuthResponse } from "@/lib/types";

export function VerifyOtpForm() {
  const router = useRouter();
  const params = useSearchParams();
  const setAuth = useAuth((s) => s.setAuth);
  const [email, setEmail] = React.useState(params.get("email") ?? "");
  const [otp, setOtp] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [resending, setResending] = React.useState(false);

  async function verify(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!/^\d{4,8}$/.test(otp.trim())) { toast.error("Enter the OTP from your email"); return; }
    setBusy(true);
    try {
      const data = withMustChangePassword(await api<AuthResponse>("/auth/verify-otp", { body: { email, otp: otp.trim() }, tenant: false }));
      await setAuth(data.accessToken ?? null, data.user, data.memberships ?? []);
      // No welcome-style popup before the workspace renders (same class
      // as the removed login Welcome toast); navigation is the feedback.
      router.push(postLoginPath(data));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "OTP verification failed");
    } finally { setBusy(false); }
  }

  async function resend() {
    setResending(true);
    try {
      await api("/auth/resend-otp", { body: { email }, tenant: false });
      toast.success("A new OTP is on its way");
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Could not resend OTP");
    } finally { setResending(false); }
  }

  return (
    <AuthShell title="Check your inbox" subtitle="Enter the one-time password we emailed you. It expires in 10 minutes.">
      <form method="post" onSubmit={verify} className="space-y-4">
        <Field label="Email">
          <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        <Field label="OTP">
          <Input inputMode="numeric" autoComplete="one-time-code" placeholder="6-digit code"
            className="text-center text-lg tracking-[0.4em]" value={otp}
            onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 8))} required />
        </Field>
        <Button type="submit" className="w-full" loading={busy}>Verify &amp; continue</Button>
        <Button type="button" variant="ghost" className="w-full" loading={resending} onClick={resend}>Resend OTP</Button>
      </form>
    </AuthShell>
  );
}


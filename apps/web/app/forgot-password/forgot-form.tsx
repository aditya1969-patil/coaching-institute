"use client";
import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { AuthShell } from "@/components/auth-shell";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError } from "@/lib/api";

export function ForgotForm() {
  const router = useRouter();
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [sent, setSent] = React.useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      if (token) {
        if (password.length < 8) { toast.error("Password must be at least 8 characters"); return; }
        await api("/auth/reset-password", { body: { token, password }, tenant: false });
        toast.success("Password updated. Log in with your new password.");
        router.push("/login");
      } else {
        await api("/auth/forgot-password", { body: { email }, tenant: false });
        setSent(true);
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Something went wrong");
    } finally { setBusy(false); }
  }

  return (
    <AuthShell
      title={token ? "Set a new password" : "Forgot your password?"}
      subtitle={token ? "Choose a new password for your account." : "We will email you a secure reset link."}
      footer={<Link href="/login" className="font-semibold text-primary hover:underline">Back to login</Link>}
    >
      {sent ? (
        <p className="rounded-lg bg-secondary p-4 text-sm">
          If an account exists for <strong>{email}</strong>, a reset link is on its way. Check your inbox and spam folder.
        </p>
      ) : (
        <form method="post" onSubmit={submit} className="space-y-4">
          {token ? (
            <Field label="New password" hint="At least 8 characters.">
              <Input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </Field>
          ) : (
            <Field label="Email">
              <Input type="email" placeholder="you@institute.in" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </Field>
          )}
          <Button type="submit" className="w-full" loading={busy}>{token ? "Update password" : "Send reset link"}</Button>
        </form>
      )}
    </AuthShell>
  );
}


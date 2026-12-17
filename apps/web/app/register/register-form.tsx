"use client";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { AuthSessionChecking, AuthShell } from "@/components/auth-shell";
import { useRedirectIfSignedIn } from "@/components/use-redirect-if-signed-in";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { api, API_URL, ApiError } from "@/lib/api";

const schema = z.object({
  name: z.string().min(2, "Enter your full name"),
  email: z.email("Enter a valid email address"),
  password: z.string().min(8, "At least 8 characters"),
});
type Values = z.infer<typeof schema>;

export function RegisterForm() {
  const router = useRouter();
  // Already signed in? Restore and go to the workspace instead of showing
  // a register form (and Google button) to a logged-in user.
  const checkingSession = useRedirectIfSignedIn();
  const [busy, setBusy] = React.useState(false);
  const form = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { name: "", email: "", password: "" } });

  async function onSubmit(values: Values) {
    setBusy(true);
    try {
      await api("/auth/register", { body: values, tenant: false });
      router.push(`/verify-otp?email=${encodeURIComponent(values.email)}`);
      toast.success("We sent a 6-digit OTP to your email");
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Registration failed. Please try again.");
    } finally { setBusy(false); }
  }

  if (checkingSession) return <AuthSessionChecking title="Create your account" />;

  return (
    <AuthShell
      title="Create your account"
      subtitle="Then set up your institute in two minutes. Free up to 50 students."
      footer={<>Already have an account? <Link href="/login" className="font-semibold text-primary hover:underline">Log in</Link></>}
    >
      <form method="post" onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
        <Field label="Full name" error={form.formState.errors.name?.message}>
          <Input placeholder="e.g. Aditya Patil" autoComplete="name" {...form.register("name")} />
        </Field>
        <Field label="Email" error={form.formState.errors.email?.message}>
          <Input type="email" placeholder="you@institute.in" autoComplete="email" {...form.register("email")} />
        </Field>
        <Field label="Password" error={form.formState.errors.password?.message} hint="At least 8 characters.">
          <Input type="password" placeholder="Create a password" autoComplete="new-password" {...form.register("password")} />
        </Field>
        <Button type="submit" className="w-full" loading={busy}>Send OTP &amp; continue</Button>
      </form>
      <div className="my-5 flex items-center gap-3">
        <Separator className="flex-1" /><span className="text-xs text-muted-foreground">OR</span><Separator className="flex-1" />
      </div>
      <Button variant="outline" className="w-full" asChild>
        <a href={`${API_URL}/auth/google`}>Continue with Google</a>
      </Button>
    </AuthShell>
  );
}

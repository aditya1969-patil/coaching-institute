"use client";
import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { AuthShell } from "@/components/auth-shell";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { api, API_URL, ApiError, postLoginPath, restoreSession } from "@/lib/api";
import { useAuth } from "@/lib/store";
import { withMustChangePassword, type AuthResponse } from "@/lib/types";

const schema = z.object({
  email: z.email("Enter a valid email address"),
  password: z.string().min(1, "Password is required"),
});
type Values = z.infer<typeof schema>;

const DEMO = [
  { label: "Owner", email: "owner@apex.dev", password: "Owner@12345" },
  { label: "Admin", email: "admin@apex.dev", password: "Admin@12345" },
  { label: "Receptionist", email: "reception@apex.dev", password: "Reception@12345" },
  { label: "Teacher", email: "teacher@apex.dev", password: "Teacher@12345" },
  { label: "Student", email: "student@apex.dev", password: "Student@12345" },
  { label: "Parent", email: "parent@apex.dev", password: "Parent@12345" },
  { label: "Super Admin", email: "super@platform.dev", password: "Super@12345" },
];

export function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const setAuth = useAuth((s) => s.setAuth);
  const [busy, setBusy] = React.useState(false);

  // Warm the dashboard bundle (incl. charts chunk) while the user types, so
  // post-login navigation is instant instead of downloading JS then.
  React.useEffect(() => {
    const warm = () => { void import("../app/dashboard/dashboard-client").catch(() => {}); };
    const t = setTimeout(warm, 600);
    return () => clearTimeout(t);
  }, []);

  // If a session already exists (SSR cookie lapsed but the 30-day refresh
  // cookie is valid), silently restore it and go straight to the workspace.
  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      const me = await restoreSession();
      if (!cancelled && me) {
        router.replace(postLoginPath(me, params.get("next")));
        router.refresh();
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const form = useForm<Values>({ resolver: zodResolver(schema), defaultValues: { email: "", password: "" } });

  async function onSubmit(values: Values) {
    if (busy) return; // double-submit guard (demo buttons + Enter key)
    setBusy(true);
    try {
      const raw = await api<AuthResponse>("/auth/login", { body: values, tenant: false });
      const data = withMustChangePassword(raw);
      await setAuth(data.accessToken ?? null, data.user, data.memberships ?? []);
      toast.success(`Welcome back, ${data.user.name.split(" ")[0]}`);
      router.push(postLoginPath(data, params.get("next")));
      router.refresh();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Login failed. Please try again.");
    } finally { setBusy(false); }
  }

  return (
    <AuthShell
      title="Welcome back"
      subtitle="Log in to your institute workspace."
      footer={<>New to ApexLearn? <Link href="/register" className="font-semibold text-primary hover:underline">Create an account</Link></>}
    >
      <form method="post" onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
        <Field label="Email" error={form.formState.errors.email?.message}>
          <Input type="email" placeholder="you@institute.in" autoComplete="email" {...form.register("email")} />
        </Field>
        <Field label="Password" error={form.formState.errors.password?.message}>
          <Input type="password" placeholder="Your password" autoComplete="current-password" {...form.register("password")} />
        </Field>
        <div className="flex justify-end">
          <Link href="/forgot-password" className="text-sm font-medium text-primary hover:underline">Forgot password?</Link>
        </div>
        <Button type="submit" className="w-full" loading={busy}>Log in</Button>
      </form>

      <div className="my-5 flex items-center gap-3">
        <Separator className="flex-1" /><span className="text-xs text-muted-foreground">OR</span><Separator className="flex-1" />
      </div>
      <Button variant="outline" className="w-full" asChild>
        <a href={`${API_URL}/auth/google`}>
          <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden><path fill="#4285F4" d="M23.5 12.3c0-.9-.1-1.5-.3-2.2H12v4.3h6.5c-.1 1.1-.8 2.7-2.4 3.8l3.7 2.9c2.3-2.1 3.7-5.1 3.7-8.8z"/><path fill="#34A853" d="M12 24c3.2 0 5.9-1.1 7.9-2.9l-3.7-2.9c-1 .7-2.4 1.2-4.2 1.2-3.2 0-5.9-2.1-6.8-5L1.3 17.3C3.3 21.3 7.3 24 12 24z"/><path fill="#FBBC05" d="M5.2 14.4c-.2-.7-.4-1.5-.4-2.4s.1-1.7.4-2.4L1.3 6.7C.5 8.3 0 10.1 0 12s.5 3.7 1.3 5.3l3.9-2.9z"/><path fill="#EA4335" d="M12 4.7c1.8 0 3 .8 3.7 1.4l3.3-3.2C17.9 1.1 15.2 0 12 0 7.3 0 3.3 2.7 1.3 6.7l3.9 2.9c.9-2.8 3.6-4.9 6.8-4.9z"/></svg>
          Continue with Google
        </a>
      </Button>

      <div className="mt-6 rounded-xl border border-dashed p-4">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Demo accounts · Apex Academy</p>
        <div className="mt-3 flex flex-wrap gap-2">
          {DEMO.map((d) => (
            <Button key={d.email} type="button" size="sm" variant="secondary" disabled={busy}
              onClick={() => {
                form.setValue("email", d.email);
                form.setValue("password", d.password);
                void form.handleSubmit(onSubmit)();
              }}>
              {d.label}
            </Button>
          ))}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Tap a role to log in instantly with its demo account.</p>
      </div>
    </AuthShell>
  );
}

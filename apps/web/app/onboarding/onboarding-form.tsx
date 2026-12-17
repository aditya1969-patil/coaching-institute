"use client";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { Building2, Crown, Globe, Loader2 } from "lucide-react";
import { AuthShell } from "@/components/auth-shell";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError, restoreSessionWithRetry } from "@/lib/api";
import { freeOwnedMembership, useAuth } from "@/lib/store";
import type { Institute, Membership, User } from "@/lib/types";

const schema = z.object({
  name: z.string().min(2, "Institute name is required"),
  slug: z.string().regex(/^[a-z0-9-]*$/, "Lowercase letters, numbers and hyphens only").optional().or(z.literal("")),
  city: z.string().min(2, "City is required"),
  phone: z.string().min(10, "Enter a valid phone number"),
  email: z.email("Enter a valid email address"),
});
type Values = z.infer<typeof schema>;

export function OnboardingForm() {
  const router = useRouter();
  const user = useAuth((s) => s.user);
  const token = useAuth((s) => s.accessToken);
  const memberships = useAuth((s) => s.memberships);
  const hydrated = useAuth((s) => s.hydrated);
  const setAuth = useAuth((s) => s.setAuth);
  const setActiveInstitute = useAuth((s) => s.setActiveInstitute);
  const [busy, setBusy] = React.useState(false);
  // Persisted memberships can be stale (e.g. the institute was created in a
  // previous visit but navigation back here looped). Decide what to show
  // only after one fresh /auth/me round-trip.
  const [checking, setChecking] = React.useState(true);
  const checkedRef = React.useRef(false);
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { name: "", slug: "", city: "", phone: "", email: "" },
  });
  const name = useWatch({ control: form.control, name: "name" });
  const slug = useWatch({ control: form.control, name: "slug" });
  const suggested = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

  React.useEffect(() => {
    if (!hydrated || checkedRef.current) return;
    checkedRef.current = true;
    void (async () => {
      // Hard-refresh rule: a signed-in user stays on this page, never
      // bounces to /login. So always try to restore first — even with no
      // persisted user, a cookie-only session may exist — and retry once
      // when a persisted user suggests the first failure was a transient
      // cold-start error (see restoreSessionWithRetry). Only a session
      // that is truly gone ends at /login. On failure with a token
      // present we fall back to persisted state rather than blocking the
      // form on a transient API error.
      const me = await restoreSessionWithRetry();
      if (!me && !useAuth.getState().accessToken) {
        router.replace("/login");
        return;
      }
      setChecking(false);
    })();
  }, [hydrated, router]);

  async function onSubmit(values: Values) {
    setBusy(true);
    try {
      const institute = await api<Institute>("/institutes", {
        body: { ...values, slug: values.slug || undefined },
        tenant: false,
      });
      const me = await api<{ user: User; memberships: Membership[] }>("/auth/me", { tenant: false });
      const currentToken = useAuth.getState().accessToken ?? token;
      if (currentToken) await setAuth(currentToken, me.user, me.memberships ?? []);
      if (institute?.id) await setActiveInstitute(institute.id);
      // No success popup here: hard navigation below unloads the page
      // immediately, so the toast was lost anyway; the dashboard itself
      // is the confirmation.
      // Hard navigation, NOT router.push: while this page was open with
      // zero memberships, the footer's dashboard link could prefetch
      // /app/dashboard and the client router cache would store the app
      // layout's redirect back to /onboarding. A soft push/click then
      // replays that cached redirect even though the membership now
      // exists — the user loops on /onboarding. A full document load
      // bypasses the router cache entirely; session + institute cookies
      // were synced and awaited above, so SSR sees the new membership.
      window.location.replace("/app/dashboard");
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not create your institute");
      setBusy(false);
    }
  }

  if (checking) {
    return (
      <AuthShell title="Set up your institute" subtitle="Checking your account…">
        <div className="flex items-center justify-center gap-3 py-8" role="status" aria-busy="true">
          <Loader2 className="h-6 w-6 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">One moment…</p>
        </div>
      </AuthShell>
    );
  }

  // Free plan allows ONE owned institute (API returns 402 on a second).
  // Don't show a form that can only fail — explain and route onwards.
  const freeOwned = freeOwnedMembership(memberships, user?.isSuperAdmin);
  if (freeOwned) {
    return (
      <AuthShell
        title="You already have a free institute"
        subtitle="The free plan includes one institute. Upgrade it to Pro to create another one."
      >
        <div className="space-y-4">
          <div className="flex items-center gap-3 rounded-xl border bg-secondary/50 px-4 py-3">
            <Building2 className="h-5 w-5 shrink-0 text-primary" />
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold">{freeOwned.institute.name}</p>
              <p className="text-xs text-muted-foreground">Free plan · you are the Owner</p>
            </div>
          </div>
          <Button
            type="button"
            className="w-full"
            onClick={() => window.location.replace("/app/dashboard")}
          >
            Go to dashboard
          </Button>
          <Button variant="outline" className="w-full" asChild>
            <Link href="/app/billing" prefetch={false}>
              <Crown /> Upgrade to Pro
            </Link>
          </Button>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Set up your institute"
      subtitle={`You will be the Owner${user ? `, ${user.name.split(" ")[0]}` : ""}. Free plan: up to 50 students.`}
      footer={<>Already part of an institute? <Link href="/app/dashboard" prefetch={false} className="font-semibold text-primary hover:underline">Go to dashboard</Link></>}
    >
      <form method="post" onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
        <Field label="Institute name" error={form.formState.errors.name?.message}>
          <div className="relative">
            <Building2 className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input className="pl-9" placeholder="e.g. Apex Academy" {...form.register("name")} />
          </div>
        </Field>
        <Field label="Public page address" error={form.formState.errors.slug?.message}
          hint={`Your enquiry page will be /i/${slug || suggested || "your-institute"}`}>
          <div className="relative">
            <Globe className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input className="pl-9" placeholder={suggested || "apex-academy"} {...form.register("slug")} />
          </div>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="City" error={form.formState.errors.city?.message}>
            <Input placeholder="e.g. Pune" {...form.register("city")} />
          </Field>
          <Field label="Phone" error={form.formState.errors.phone?.message}>
            <Input placeholder="98XXXXXXXX" inputMode="tel" {...form.register("phone")} />
          </Field>
        </div>
        <Field label="Institute email" error={form.formState.errors.email?.message}>
          <Input type="email" placeholder="hello@apexacademy.in" {...form.register("email")} />
        </Field>
        <Button type="submit" className="w-full" loading={busy}>Create institute</Button>
      </form>
    </AuthShell>
  );
}

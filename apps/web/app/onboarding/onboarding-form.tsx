"use client";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { Building2, Globe } from "lucide-react";
import { AuthShell } from "@/components/auth-shell";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/store";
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
  const hydrated = useAuth((s) => s.hydrated);
  const setAuth = useAuth((s) => s.setAuth);
  const setActiveInstitute = useAuth((s) => s.setActiveInstitute);
  const [busy, setBusy] = React.useState(false);
  const form = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { name: "", slug: "", city: "", phone: "", email: "" },
  });
  const name = useWatch({ control: form.control, name: "name" });
  const slug = useWatch({ control: form.control, name: "slug" });
  const suggested = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

  React.useEffect(() => {
    if (hydrated && !token) router.replace("/login");
  }, [hydrated, token, router]);

  async function onSubmit(values: Values) {
    setBusy(true);
    try {
      const institute = await api<Institute>("/institutes", {
        body: { ...values, slug: values.slug || undefined },
        tenant: false,
      });
      const me = await api<{ user: User; memberships: Membership[] }>("/auth/me", { tenant: false });
      if (token) await setAuth(token, me.user, me.memberships ?? []);
      if (institute?.id) await setActiveInstitute(institute.id);
      toast.success(`${values.name} is live. Welcome aboard!`);
      router.push("/app/dashboard");
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not create your institute");
    } finally { setBusy(false); }
  }

  return (
    <AuthShell
      title="Set up your institute"
      subtitle={`You will be the Owner${user ? `, ${user.name.split(" ")[0]}` : ""}. Free plan: up to 50 students.`}
      footer={<>Already part of an institute? <Link href="/app/dashboard" className="font-semibold text-primary hover:underline">Go to dashboard</Link></>}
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

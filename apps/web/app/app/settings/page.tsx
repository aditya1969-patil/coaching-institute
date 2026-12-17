"use client";
import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";
import { ExternalLink, Palette, Save, Upload } from "lucide-react";
import { AuthenticatedImage, ErrorState, Field, LoadingRows, PageHeader } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useApiMutation, useOne } from "@/lib/hooks";
import { useAuth } from "@/lib/store";
import type { Institute, Membership, User } from "@/lib/types";

export default function SettingsPage() {
  const setMemberships = useAuth((s) => s.setMemberships);
  const institute = useOne<Institute>(["institute", "current"], "/institutes/current");
  const [edits, setEdits] = React.useState<Partial<{ name: string; city: string; phone: string; email: string; description: string; address: string; primaryColor: string; logoUrl: string; homeworkRemindersEnabled: boolean }>>({});
  const [logoFile, setLogoFile] = React.useState<File | null>(null);

  const i = institute.data;
  const form = {
    name: edits.name ?? i?.name ?? "", city: edits.city ?? i?.city ?? "",
    phone: edits.phone ?? i?.phone ?? "", email: edits.email ?? i?.email ?? "",
    description: edits.description ?? (i as { tagline?: string } | undefined)?.tagline ?? i?.description ?? "", address: edits.address ?? i?.address ?? "", homeworkRemindersEnabled: edits.homeworkRemindersEnabled ?? i?.homeworkRemindersEnabled ?? true,
    primaryColor: edits.primaryColor ?? i?.primaryColor ?? "#4338CA", logoUrl: edits.logoUrl ?? i?.logoUrl ?? "",
  };
  const setForm = (next: typeof form) => setEdits(next);

  const save = useApiMutation(
    async () => {
      let logoUrl = form.logoUrl || undefined;
      if (logoFile) {
        const fd = new FormData(); fd.append("file", logoFile);
        logoUrl = (await api<{ url: string; path: string }>("/uploads", { formData: fd })).path;
      }
      return api("/institutes/current", {
        method: "PATCH",
        body: {
          name: form.name, city: form.city || undefined, phone: form.phone || undefined,
          email: form.email || undefined, tagline: form.description || undefined,
          address: form.address || undefined, primaryColor: form.primaryColor, logoUrl,
          homeworkRemindersEnabled: form.homeworkRemindersEnabled,
        },
      });
    },
    {
      invalidate: [["institute"]], success: "Institute settings saved",
      onSuccess: async () => {
        setLogoFile(null);
        try {
          const me = await api<{ user: User; memberships: Membership[] }>("/auth/me", { tenant: false });
          setMemberships(me.memberships ?? []);
        } catch { /* switcher refreshes on next login */ }
      },
    },
  );

  const slug = institute.data?.slug;

  return (
    <div>
      <PageHeader title="Settings & Branding" description="Institute profile and the branding on your public page."
        action={slug ? (
          <Button variant="outline" asChild>
            <Link href={`/i/${slug}`} target="_blank"><ExternalLink /> View public page</Link>
          </Button>
        ) : undefined} />
      {institute.isLoading ? <LoadingRows />
      : institute.isError ? <ErrorState message={(institute.error as Error)?.message} onRetry={() => institute.refetch()} />
      : (
        <form method="post" className="grid gap-6 lg:grid-cols-3" onSubmit={(e) => {
          e.preventDefault();
          if (form.name.trim().length < 2) return toast.error("Institute name is required");
          save.mutate(undefined as never);
        }}>
          <Card className="lg:col-span-2">
            <CardHeader><CardTitle>Institute profile</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <Field label="Institute name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required /></Field>
              <Field label="About (shown on public page)">
                <Textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="Focused coaching for JEE, NEET and Foundation…" rows={3} />
              </Field>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="City"><Input value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} /></Field>
                <Field label="Phone"><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} inputMode="tel" /></Field>
                <Field label="Email"><Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
                <Field label="Public page address" hint="Set at creation; contact support to change it.">
                  <Input value={slug ? `/i/${slug}` : ""} disabled />
                </Field>
              </div>
              <Field label="Address"><Textarea value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} rows={2} /></Field>
              <label className="flex cursor-pointer items-start gap-3 rounded-lg border px-4 py-3 text-sm">
                <input type="checkbox" className="mt-0.5 h-4 w-4" checked={form.homeworkRemindersEnabled}
                  onChange={(e) => setForm({ ...form, homeworkRemindersEnabled: e.target.checked })} />
                <span>
                  <span className="font-medium">Homework due reminders</span>
                  <span className="block text-muted-foreground">
                    Notify students and parents (in-app + email) one day before and on the due date
                    when homework is not submitted yet.
                  </span>
                </span>
              </label>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2"><Palette className="h-5 w-5 text-primary" /> Branding</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <Field label="Primary colour">
                <div className="flex items-center gap-3">
                  <input type="color" value={form.primaryColor}
                    onChange={(e) => setForm({ ...form, primaryColor: e.target.value })}
                    className="h-10 w-14 cursor-pointer rounded-md border bg-card p-1" />
                  <Input value={form.primaryColor} onChange={(e) => setForm({ ...form, primaryColor: e.target.value })} className="font-mono" />
                </div>
              </Field>
              <div className="rounded-xl p-4 text-white" style={{ background: `linear-gradient(135deg, ${form.primaryColor}, #312E81)` }}>
                <p className="font-bold">{form.name || "Your institute"}</p>
                <p className="text-sm opacity-80">{form.city || "Your city"} · Admissions open</p>
              </div>
              <Field label="Logo">
                {form.logoUrl && !logoFile ? (
                  <AuthenticatedImage src={form.logoUrl} alt="Institute logo" className="mb-2 h-16 w-16 rounded-xl border object-cover" />
                ) : null}
                <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-dashed px-4 py-3 text-sm hover:bg-secondary/50">
                  <Upload className="h-5 w-5 text-primary" />
                  <span>{logoFile ? logoFile.name : "Upload logo…"}</span>
                  <input type="file" accept="image/*" className="hidden" onChange={(e) => setLogoFile(e.target.files?.[0] ?? null)} />
                </label>
              </Field>
              <Button type="submit" className="w-full" loading={save.isPending}><Save /> Save settings</Button>
            </CardContent>
          </Card>
        </form>
      )}
    </div>
  );
}

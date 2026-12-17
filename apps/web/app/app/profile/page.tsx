"use client";
import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { BellRing, Building2, Crown, Moon, Smartphone, Sun, Upload } from "lucide-react";
import { AuthenticatedAvatarImage, Field, PageHeader, SelectField } from "@/components/common";
import { PushSubscribeButton } from "@/components/push";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { api, ApiError, asList } from "@/lib/api";
import { freeOwnedMembership, useAuth, useActiveMembership } from "@/lib/store";
import { initials, titleCase } from "@/lib/utils";
import type { AuthResponse } from "@/lib/types";

export default function ProfilePage() {
  const router = useRouter();
  const qc = useQueryClient();
  const user = useAuth((s) => s.user);
  const memberships = useAuth((s) => s.memberships);
  const active = useActiveMembership();
  const setActiveInstitute = useAuth((s) => s.setActiveInstitute);
  const setUser = useAuth((s) => s.setUser);
  const theme = useAuth((s) => s.theme);
  const setTheme = useAuth((s) => s.setTheme);
  const [nameInput, setNameInput] = React.useState<string | null>(null);
  const [phoneInput, setPhoneInput] = React.useState<string | null>(null);
  const name = nameInput ?? user?.name ?? "";
  const phone = phoneInput ?? user?.phone ?? "";
  const setName = setNameInput;
  const setPhone = setPhoneInput;
  const [avatarFile, setAvatarFile] = React.useState<File | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (name.trim().length < 2) return toast.error("Enter your name");
    setBusy(true);
    try {
      let avatarUrl = user?.avatarUrl ?? undefined;
      if (avatarFile) {
        const fd = new FormData(); fd.append("file", avatarFile);
        // Store the bare authenticated path, not the 1-hour signed url.
        // (Student/parent uploads are staff-only on the API: a 403 surfaces
        // as the server message below instead of a silent local-only save.)
        avatarUrl = (await api<{ url: string; path: string }>("/uploads", { formData: fd })).path;
      }
      await api("/auth/me", { method: "PATCH", body: { name, phone: phone || undefined, avatarUrl }, tenant: false });
      if (user) setUser({ ...user, name, phone: phone || user.phone, avatarUrl });
      setAvatarFile(null);
      toast.success("Profile saved");
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not save your profile");
    } finally { setBusy(false); }
  }

  return (
    <div>
      <PageHeader title="Profile" description="Your account, institute, theme and notifications." />
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>Account</CardTitle></CardHeader>
          <CardContent>
            <form method="post" className="space-y-4" onSubmit={save}>
              <div className="flex items-center gap-4">
                <Avatar className="h-16 w-16">
                  {user?.avatarUrl ? <AuthenticatedAvatarImage src={user.avatarUrl} alt={user.name} /> : null}
                  <AvatarFallback className="text-lg">{initials(user?.name)}</AvatarFallback>
                </Avatar>
                <div>
                  <p className="font-bold">{user?.name}</p>
                  <p className="text-sm text-muted-foreground">{user?.email}</p>
                  <div className="mt-1.5 flex gap-1.5">
                    {active?.role ? <Badge>{titleCase(active.role)}</Badge> : null}
                    {user?.isSuperAdmin ? <Badge variant="gold">Super Admin</Badge> : null}
                  </div>
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Full name"><Input value={name} onChange={(e) => setName(e.target.value)} required /></Field>
                <Field label="Phone"><Input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" /></Field>
              </div>
              <Field label="Profile photo">
                <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-dashed px-4 py-3 text-sm hover:bg-secondary/50">
                  <Upload className="h-5 w-5 text-primary" />
                  <span>{avatarFile ? avatarFile.name : "Upload a photo…"}</span>
                  <input type="file" accept="image/*" className="hidden" onChange={(e) => setAvatarFile(e.target.files?.[0] ?? null)} />
                </label>
              </Field>
              <Button type="submit" loading={busy}>Save profile</Button>
            </form>
          </CardContent>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2"><Building2 className="h-5 w-5 text-primary" /> Active institute</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <SelectField value={active?.instituteId ?? ""} placeholder="Select institute"
                onChange={async (v) => { await setActiveInstitute(v); await qc.invalidateQueries().catch(() => undefined); router.refresh(); toast.success("Institute switched"); }}
                options={memberships.map((m) => ({ value: m.instituteId, label: `${m.institute.name} · ${titleCase(m.role)}` }))} />
              {freeOwnedMembership(memberships, user?.isSuperAdmin) ? (
                <>
                  <Button variant="outline" className="w-full" asChild>
                    <Link href="/app/billing"><Crown /> Upgrade to Pro to add another institute</Link>
                  </Button>
                  <p className="text-xs text-muted-foreground">The free plan includes one institute. Upgrade it to Pro before creating another.</p>
                </>
              ) : (
                <Button variant="outline" className="w-full" asChild><Link href="/onboarding">Create another institute</Link></Button>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle>Appearance</CardTitle></CardHeader>
            <CardContent>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-sm font-medium">
                  {theme === "dark" ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
                  Dark mode
                </span>
                <Switch checked={theme === "dark"} onCheckedChange={(c) => setTheme(c ? "dark" : "light")} />
              </div>
              <p className="mt-2 text-xs text-muted-foreground">Royal Indigo + Gold in both modes. Your choice is remembered on this device.</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2"><BellRing className="h-5 w-5 text-primary" /> Notifications &amp; app</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <PushSubscribeButton />
              <Button variant="outline" className="w-full" asChild>
                <Link href="/pwa-guide"><Smartphone /> Install app / iPhone guide</Link>
              </Button>
              <p className="text-xs text-muted-foreground">
                Push covers fee reminders, absence alerts, announcements and results.
                On iPhone, install the app first (iOS 16.4+).
              </p>
            </CardContent>
          </Card>
        </div>
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-3">
        <React.Suspense fallback={null}><ChangePasswordCard /></React.Suspense>
        <PendingParentLinksCard />
      </div>
    </div>
  );
}

function ChangePasswordCard() {
  const user = useAuth((s) => s.user);
  const setAuth = useAuth((s) => s.setAuth);
  const params = useSearchParams();
  const [cleared, setCleared] = React.useState(false);
  const force = !cleared && (params.get("forcePassword") === "1" || Boolean(user?.mustChangePassword));
  const [current, setCurrent] = React.useState("");
  const [next, setNext] = React.useState("");
  const [confirm, setConfirm] = React.useState("");
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const errs: Record<string, string> = {};
    if (!current) errs.current = "Enter your current (temporary) password";
    if (next.length < 8) errs.next = "New password must be at least 8 characters";
    if (next && next === current) errs.next = "New password must be different from the current one";
    if (confirm !== next) errs.confirm = "Passwords do not match";
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      const data = await api<AuthResponse>("/auth/change-password", {
        method: "POST", tenant: false,
        body: { currentPassword: current, newPassword: next },
      });
      // Password change revokes the old access token; adopt the fresh one
      // immediately instead of relying on a 401 + refresh round-trip.
      await setAuth(data.accessToken ?? null, data.user, data.memberships ?? []);
      setCurrent(""); setNext(""); setConfirm(""); setCleared(true);
      window.history.replaceState(null, "", "/app/profile");
      toast.success("Password changed. Use the new password next time you log in.");
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Could not change the password. Please try again.");
    } finally { setBusy(false); }
  }

  return (
    <Card className={force ? "border-gold ring-1 ring-gold lg:col-span-2" : "lg:col-span-2"}>
      <CardHeader><CardTitle>{force ? "Set a new password (required)" : "Change password"}</CardTitle></CardHeader>
      <CardContent>
        {force ? <p className="mb-4 rounded-lg bg-accent px-3 py-2 text-sm text-accent-foreground">Your account was created with a temporary password. Set your own password to continue using the workspace.</p> : null}
        <form method="post" className="space-y-4" onSubmit={submit} noValidate>
          <Field label="Current password" error={errors.current}>
            <Input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="New password" error={errors.next} hint="At least 8 characters">
              <Input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
            </Field>
            <Field label="Confirm new password" error={errors.confirm}>
              <Input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            </Field>
          </div>
          <Button type="submit" loading={busy}>{force ? "Set password & continue" : "Change password"}</Button>
        </form>
      </CardContent>
    </Card>
  );
}

interface PendingLink { id: string; childId?: string; childName?: string | null; status?: string; createdAt?: string }
/** Parent consent (ENQ-06): GET /parent-links/mine lists this parent's links
 *  in the active institute; PENDING ones can be accepted/declined here.
 *  Until accepted, the parent sees none of the child's data. */
function PendingParentLinksCard() {
  const active = useActiveMembership();
  const qc = useQueryClient();
  const [links, setLinks] = React.useState<PendingLink[]>([]);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const instituteId = active?.instituteId;
  React.useEffect(() => {
    if (!instituteId) return;
    let cancelled = false;
    api("/parent-links/mine")
      .then((data) => { if (!cancelled) setLinks(asList<PendingLink>(data).filter((l) => l.status === "PENDING")); })
      .catch(() => { if (!cancelled) setLinks([]); });
    return () => { cancelled = true; };
  }, [instituteId]);
  if (links.length === 0) return null;
  async function act(link: PendingLink, action: "accept" | "decline") {
    if (busyId) return; setBusyId(link.id);
    try {
      await api(`/parent-links/${link.id}/${action}`, { method: "POST", body: {} });
      setLinks((ls) => ls.filter((l) => l.id !== link.id));
      await qc.invalidateQueries().catch(() => undefined);
      toast.success(action === "accept" ? "Link accepted — you can now see your child's updates." : "Link declined.");
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not update the link. Please try again.");
    } finally { setBusyId(null); }
  }
  return (
    <Card>
      <CardHeader><CardTitle>Pending child link requests</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        {links.map((l) => (
          <div key={l.id} className="rounded-lg border p-3 text-sm">
            <p className="font-semibold">{l.childName ?? "Student"}</p>
            <p className="text-muted-foreground">
              {active?.institute?.name ?? "Your institute"} wants to link this child to your parent account.
              You will see the child&apos;s fees and progress only after you accept.
            </p>
            <div className="mt-2 flex gap-2">
              <Button size="sm" loading={busyId === l.id} onClick={() => act(l, "accept")}>Accept</Button>
              <Button size="sm" variant="outline" disabled={busyId === l.id} onClick={() => act(l, "decline")}>Decline</Button>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

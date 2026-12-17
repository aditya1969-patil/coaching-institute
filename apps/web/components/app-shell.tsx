"use client";
import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Award, BarChart3, Bell, BookOpen, Briefcase, Building2, CalendarCheck, CalendarDays, CheckCheck,
  ChevronDown, ClipboardList, CreditCard, FileQuestion, GraduationCap, HelpCircle,
  LayoutDashboard, LogOut, Megaphone, Menu, NotebookPen, ScrollText, Search, Settings,
  ShieldCheck, UserCircle, Users, UserCheck, Wallet, DoorOpen, Layers, Crown, Loader2,
} from "lucide-react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { AuthenticatedAvatarImage, Logo, ThemeToggle } from "@/components/common";
import { api, asList } from "@/lib/api";
import { freeOwnedMembership, useAuth, useActiveMembership } from "@/lib/store";
import { cn, fmtDateTime, initials, titleCase } from "@/lib/utils";
import type { Membership, Role, User } from "@/lib/types";

interface NavItem { href: string; label: string; icon: React.ElementType; roles: Role[] | "ALL" | "SUPER" }
const ADMIN: Role[] = ["OWNER", "ADMIN"];
const STAFF: Role[] = ["OWNER", "ADMIN", "RECEPTIONIST", "TEACHER"];
// PR7: academics without the receptionist (tests/materials/homework/doubts/
// certificates are not front-desk work; backend enforces the same).
const ACADEMICS: Role[] = ["OWNER", "ADMIN", "TEACHER", "STUDENT", "PARENT"];
const NAV: { section: string; items: NavItem[] }[] = [
  { section: "Overview", items: [
    { href: "/app/dashboard", label: "Dashboard", icon: LayoutDashboard, roles: "ALL" },
    { href: "/app/announcements", label: "Announcements", icon: Megaphone, roles: "ALL" },
    { href: "/app/notifications", label: "Notifications", icon: Bell, roles: "ALL" },
  ]},
  { section: "Admissions & People", items: [
    { href: "/app/enquiries", label: "Enquiries", icon: UserCheck, roles: [...ADMIN, "RECEPTIONIST"] },
    { href: "/app/students", label: "Students", icon: GraduationCap, roles: STAFF },
    { href: "/app/visitors", label: "Visitors", icon: DoorOpen, roles: [...ADMIN, "RECEPTIONIST"] },
    { href: "/app/members", label: "Members & Staff", icon: Users, roles: ADMIN },
  ]},
  { section: "Academics", items: [
    { href: "/app/courses", label: "Courses", icon: BookOpen, roles: "ALL" },
    { href: "/app/batches", label: "Batches", icon: Layers, roles: STAFF },
    { href: "/app/timetable", label: "Timetable", icon: CalendarDays, roles: "ALL" },
    { href: "/app/attendance", label: "Attendance", icon: CalendarCheck, roles: "ALL" },
    { href: "/app/tests", label: "Tests", icon: FileQuestion, roles: ACADEMICS },
    { href: "/app/materials", label: "Study Material", icon: NotebookPen, roles: ACADEMICS },
    { href: "/app/homework", label: "Homework", icon: ClipboardList, roles: ACADEMICS },
    { href: "/app/doubts", label: "Doubt Desk", icon: HelpCircle, roles: ACADEMICS },
    { href: "/app/certificates", label: "Certificates", icon: Award, roles: ACADEMICS },
  ]},
  { section: "Finance & Admin", items: [
    { href: "/app/fees", label: "Fees", icon: Wallet, roles: ["OWNER", "ADMIN", "RECEPTIONIST", "STUDENT", "PARENT"] },
    { href: "/app/staff", label: "Staff & Payroll", icon: Briefcase, roles: STAFF },
    { href: "/app/reports", label: "Reports", icon: BarChart3, roles: [...ADMIN, "RECEPTIONIST", "TEACHER"] },
    { href: "/app/audit", label: "Audit Log", icon: ScrollText, roles: ADMIN },
    { href: "/app/billing", label: "Plan & Billing", icon: CreditCard, roles: ADMIN },
    { href: "/app/settings", label: "Settings & Branding", icon: Settings, roles: ADMIN },
    { href: "/app/super-admin", label: "Super Admin", icon: ShieldCheck, roles: "SUPER" },
  ]},
];

/**
 * Route-level role guard. The sidebar already hides forbidden links, but a
 * typed/bookmarked URL must not render the page either: forbidden routes
 * redirect to the user's own dashboard (never to /login — they ARE logged
 * in). Backend @Roles guards remain the real enforcement; this is UX +
 * no-flash-of-forbidden-content. Profile is allowed for every role.
 */
function routeAllowed(pathname: string, role: Role | null, isSuperAdmin: boolean): boolean {
  if (pathname === "/app/profile" || pathname.startsWith("/app/profile/")) return true;
  if (pathname === "/app/super-admin" || pathname.startsWith("/app/super-admin/")) return isSuperAdmin;
  if (isSuperAdmin) return true;
  if (!role) return false;
  for (const group of NAV) {
    for (const item of group.items) {
      if (pathname === item.href || pathname.startsWith(item.href + "/")) {
        return item.roles === "ALL" ? true : item.roles === "SUPER" ? false : item.roles.includes(role);
      }
    }
  }
  return true; // unknown /app/* segment: let the page/404 handle it
}

interface Notification { id: string; title: string; body?: string; link?: string | null; isRead?: boolean; readAt?: string | null; createdAt: string }

function NotificationsBell() {
  const router = useRouter();
  const qc = useQueryClient();
  const instituteId = useAuth((s) => s.activeInstituteId);
  const query = useQuery({
    // Same key as the dashboard notifications query: one fetch, shared cache.
    queryKey: ["notifications", "dash", instituteId],
    queryFn: async () => asList<Notification>(await api("/notifications")),
    refetchInterval: 60_000,
  });
  const items = query.data ?? [];
  const unread = items.filter((n) => !n.isRead && !n.readAt).length;

  async function open(n: Notification) {
    try { await api(`/notifications/${n.id}/read`, { method: "PATCH", body: {} }); } catch { /* still navigate */ }
    qc.invalidateQueries({ queryKey: ["notifications"] });
    if (n.link) router.push(n.link);
  }
  async function readAll() {
    try {
      await api("/notifications/read-all", { method: "PATCH", body: {} });
      await qc.invalidateQueries({ queryKey: ["notifications"] }).catch(() => undefined);
    } catch { toast.error("Could not mark all as read"); }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="relative" aria-label="Notifications">
          <Bell />
          {unread > 0 ? (
            <span className="absolute -right-0.5 -top-0.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-destructive px-1 text-[11px] font-bold text-white">
              {unread > 99 ? "99+" : unread}
            </span>
          ) : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80">
        <div className="flex items-center justify-between px-2 py-1.5">
          <DropdownMenuLabel className="p-0">Notifications</DropdownMenuLabel>
          {unread > 0 ? (
            <button type="button" onClick={readAll} className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
              <CheckCheck className="h-3.5 w-3.5" /> Mark all read
            </button>
          ) : null}
        </div>
        <DropdownMenuSeparator />
        {items.length === 0 ? (
          <p className="px-2 py-6 text-center text-sm text-muted-foreground">No notifications yet</p>
        ) : items.slice(0, 8).map((n) => (
          <DropdownMenuItem key={n.id} onClick={() => open(n)} className="flex-col items-start gap-0.5 py-2">
            <span className={cn("text-sm", !n.isRead && !n.readAt ? "font-semibold" : "")}>{n.title}</span>
            {n.body ? <span className="line-clamp-2 text-xs text-muted-foreground">{n.body}</span> : null}
            <span className="text-[11px] text-muted-foreground">{fmtDateTime(n.createdAt)}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild><Link href="/app/notifications">View all notifications</Link></DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function GlobalSearch() {
  const router = useRouter();
  const [q, setQ] = React.useState("");
  const role = useActiveMembership()?.role;
  const canSearch = role === "OWNER" || role === "ADMIN" || role === "RECEPTIONIST" || role === "TEACHER";
  const query = useQuery({
    queryKey: ["global-search", q],
    queryFn: async () => asList<{ id: string; name?: string; email?: string; user?: { name: string; email: string } }>(
      await api(`/students?search=${encodeURIComponent(q)}`),
    ),
    enabled: canSearch && q.trim().length >= 2,
  });
  if (!canSearch) return null;
  const results = query.data ?? [];
  return (
    <div className="relative hidden w-64 md:block lg:w-80">
      <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search students by name or email…" className="pl-9" />
      {q.trim().length >= 2 ? (
        <div className="absolute left-0 right-0 top-full z-50 mt-1 overflow-hidden rounded-lg border bg-popover shadow-lg">
          {query.isLoading ? <p className="px-3 py-3 text-sm text-muted-foreground">Searching…</p>
          : results.length === 0 ? <p className="px-3 py-3 text-sm text-muted-foreground">No students match “{q}”</p>
          : results.slice(0, 6).map((s) => (
            <button type="button" key={s.id} className="block w-full px-3 py-2 text-left hover:bg-secondary"
              onClick={() => { setQ(""); router.push("/app/students"); }}>
              <span className="block text-sm font-medium">{s.user?.name ?? s.name ?? "Student"}</span>
              <span className="block text-xs text-muted-foreground">{s.user?.email ?? s.email ?? ""}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function SidebarContent({ onNavigate, initialUser, initialMemberships, initialInstituteId }: {
  onNavigate?: () => void;
  initialUser?: User;
  initialMemberships?: Membership[];
  initialInstituteId?: string | null;
}) {
  const pathname = usePathname();
  const storeMembership = useActiveMembership();
  const storeMemberships = useAuth((s) => s.memberships);
  const storeUser = useAuth((s) => s.user);
  const router = useRouter();
  // SSR seed: correct sidebar on first paint, before zustand rehydrates.
  const memberships = storeMemberships.length ? storeMemberships : initialMemberships ?? [];
  const membership = storeMembership
    ?? memberships.find((m) => m.instituteId === initialInstituteId)
    ?? memberships[0] ?? null;
  const user = storeUser ?? initialUser ?? null;
  const setActiveInstitute = useAuth((s) => s.setActiveInstitute);
  const qc = useQueryClient();
  const role = membership?.role ?? null;
  const isSuperAdmin = Boolean(user?.isSuperAdmin);
  const storeActiveInstituteId = useAuth((s) => s.activeInstituteId);
  // PR5 item 1: a Super Admin has no memberships, so the switcher used to
  // list nothing and the header said "No institute". Super Admins enter an
  // institute from /app/super-admin; here we list every institute and show
  // the entered one, reusing the cached super-admin list query.
  const saInstitutes = useQuery({
    queryKey: ["super-admin", "institutes"],
    queryFn: () => api<{ id: string; name: string; slug: string; plan?: string }[]>("/super-admin/institutes"),
    enabled: isSuperAdmin,
  });
  const saCurrent = useQuery({
    queryKey: ["institute", "current", storeActiveInstituteId],
    queryFn: () => api<{ id: string; name: string; slug: string; plan?: string }>("/institutes/current"),
    enabled: isSuperAdmin && Boolean(storeActiveInstituteId),
  });
  const saInstitute = saCurrent.data ?? null;
  const displayName = membership?.institute?.name ?? saInstitute?.name
    ?? (isSuperAdmin ? "No institute selected" : "Apex");
  const displayPlan = membership?.institute?.plan ?? saInstitute?.plan;
  const displayRole = role ?? (isSuperAdmin ? "Super Admin" : null);

  const visible = (item: NavItem) =>
    item.roles === "SUPER" ? Boolean(user?.isSuperAdmin)
    : item.roles === "ALL" ? Boolean(role || user?.isSuperAdmin)
    : role ? item.roles.includes(role) : false;

  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      <div className="flex h-16 items-center px-5">
        <Link href="/app/dashboard" onClick={onNavigate}><Logo light /></Link>
      </div>
      <div className="px-4 pb-4">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="flex w-full items-center gap-3 rounded-xl bg-white/10 px-3 py-2.5 text-left hover:bg-white/15">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gold font-bold text-gold-foreground">
                {initials(displayName)}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold">{displayName}</span>
                <span className="block text-xs text-sidebar-muted">
                  {displayRole ? titleCase(displayRole) : "—"}
                  {displayPlan ? ` · ${displayPlan}` : ""}
                </span>
              </span>
              <ChevronDown className="h-4 w-4 shrink-0 opacity-70" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuLabel>Switch institute</DropdownMenuLabel>
            {isSuperAdmin ? (
              (saInstitutes.data ?? []).map((inst) => (
                <DropdownMenuItem key={inst.id} onClick={async () => {
                  await setActiveInstitute(inst.id);
                  await qc.invalidateQueries().catch(() => undefined);
                  router.refresh(); // re-run SSR seed for the new tenant
                  toast.success(`Switched to ${inst.name}`);
                  onNavigate?.();
                }}>
                  <Building2 /> <span className="flex-1 truncate">{inst.name}</span>
                  {inst.id === (storeActiveInstituteId ?? initialInstituteId) ? <Badge variant="secondary">Viewing</Badge> : null}
                </DropdownMenuItem>
              ))
            ) : (
              memberships.map((m) => (
                <DropdownMenuItem key={m.instituteId} onClick={async () => {
                  await setActiveInstitute(m.instituteId);
                  await qc.invalidateQueries().catch(() => undefined);
                  router.refresh(); // re-run SSR seed for the new tenant
                  toast.success(`Switched to ${m.institute.name}`);
                  onNavigate?.();
                }}>
                  <Building2 /> <span className="flex-1 truncate">{m.institute.name}</span>
                  <Badge variant="secondary">{titleCase(m.role)}</Badge>
                </DropdownMenuItem>
              ))
            )}
            <DropdownMenuSeparator />
            {freeOwnedMembership(memberships, user?.isSuperAdmin) ? (
              <DropdownMenuItem asChild>
                <Link href="/app/billing" onClick={onNavigate}><Crown /> Upgrade to Pro to add another institute</Link>
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem asChild><Link href="/onboarding"><Building2 /> Create new institute</Link></DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {membership?.institute?.plan?.toUpperCase() === "FREE" && (role === "OWNER" || role === "ADMIN") ? (
          <Link href="/app/billing" onClick={onNavigate}
            className="mt-3 flex items-center gap-2 rounded-xl border border-gold/50 bg-gold/10 px-3 py-2 text-xs font-medium text-amber-200 hover:bg-gold/20">
            <Crown className="h-4 w-4" /> Free plan · Upgrade to Pro for unlimited students
          </Link>
        ) : null}
      </div>
      <nav className="flex-1 space-y-5 overflow-y-auto px-3 pb-6">
        {NAV.map((group) => {
          const items = group.items.filter(visible);
          if (items.length === 0) return null;
          return (
            <div key={group.section}>
              <p className="px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-sidebar-muted">{group.section}</p>
              <ul className="space-y-0.5">
                {items.map((item) => {
                  const active = pathname === item.href || pathname.startsWith(item.href + "/");
                  return (
                    <li key={item.href}>
                      <Link href={item.href} onClick={onNavigate}
                        className={cn("flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                          active ? "bg-primary text-white shadow" : "text-indigo-100 hover:bg-white/10")}>
                        <item.icon className={cn("h-4.5 w-4.5 shrink-0", active ? "text-gold" : "")} />
                        {item.label}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </nav>
    </div>
  );
}

export function AppShell({ children, initialUser, initialMemberships, initialInstituteId }: {
  children: React.ReactNode;
  initialUser?: User;
  initialMemberships?: Membership[];
  initialInstituteId?: string | null;
}) {
  const router = useRouter();
  const storeUser = useAuth((s) => s.user);
  const storeMemberships = useAuth((s) => s.memberships);
  const storeActiveInstituteId = useAuth((s) => s.activeInstituteId);
  const logout = useAuth((s) => s.logout);
  const [mobileOpen, setMobileOpen] = React.useState(false);
  const user = storeUser ?? initialUser ?? null;

  // Seed the client store from the SSR session (e.g. localStorage was
  // cleared but the httpOnly cookie session is still valid). The access
  // token itself is never sent to the client; api() transparently refreshes
  // it via the refresh cookie on the first 401 if zustand has none.
  React.useEffect(() => {
    if (!initialUser) return;
    const s = useAuth.getState();
    if (s.user?.id !== initialUser.id || (s.memberships.length === 0 && (initialMemberships?.length ?? 0) > 0)) {
      useAuth.setState({
        user: initialUser,
        memberships: initialMemberships ?? s.memberships,
        activeInstituteId: s.activeInstituteId ?? initialInstituteId ?? null,
      });
    }
  }, [initialUser, initialMemberships, initialInstituteId]);

  const pathname = usePathname();
  const memberships = storeMemberships.length ? storeMemberships : initialMemberships ?? [];
  const activeMembership =
    memberships.find((m) => m.instituteId === (storeActiveInstituteId ?? initialInstituteId)) ??
    memberships[0] ?? null;
  const allowed = routeAllowed(pathname, activeMembership?.role ?? null, Boolean(user?.isSuperAdmin));
  React.useEffect(() => {
    if (!allowed) router.replace("/app/dashboard");
  }, [allowed, router]);
  const mustChange = Boolean((storeUser ?? initialUser)?.mustChangePassword);
  React.useEffect(() => {
    if (mustChange && pathname !== "/app/profile") {
      router.replace("/app/profile?forcePassword=1");
      toast.error("Please set a new password to continue.");
    }
  }, [mustChange, pathname, router]);

  if (!allowed) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3" role="status" aria-busy="true">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Redirecting to your dashboard…</p>
      </div>
    );
  }

  async function doLogout() {
    try { await api("/auth/logout", { method: "POST", body: {}, tenant: false }); } catch { /* local logout anyway */ }
    await logout(); // also clears the SSR session cookie
    router.push("/login");
    router.refresh();
    toast.success("Logged out");
  }

  return (
    <div className="flex min-h-screen">
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-72 lg:block">
        <SidebarContent initialUser={initialUser} initialMemberships={initialMemberships} initialInstituteId={initialInstituteId} />
      </aside>
      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="w-72 border-none p-0">
          <SheetTitle className="sr-only">Navigation</SheetTitle>
          <SidebarContent onNavigate={() => setMobileOpen(false)} initialUser={initialUser} initialMemberships={initialMemberships} initialInstituteId={initialInstituteId} />
        </SheetContent>
      </Sheet>
      <div className="flex min-w-0 flex-1 flex-col lg:pl-72">
        <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b bg-background/90 px-4 backdrop-blur sm:px-6">
          <Button variant="ghost" size="icon" className="lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Open menu">
            <Menu />
          </Button>
          <GlobalSearch />
          <div className="ml-auto flex items-center gap-1">
            <ThemeToggle />
            <NotificationsBell />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="ml-1 flex items-center gap-2.5 rounded-full py-1 pl-1 pr-2 hover:bg-secondary">
                  <Avatar className="h-9 w-9">
                    {user?.avatarUrl ? <AuthenticatedAvatarImage src={user.avatarUrl} alt={user.name} /> : null}
                    <AvatarFallback>{initials(user?.name)}</AvatarFallback>
                  </Avatar>
                  <span className="hidden text-left sm:block">
                    <span className="block max-w-36 truncate text-sm font-semibold leading-tight">{user?.name ?? "User"}</span>
                    <span className="block max-w-36 truncate text-xs text-muted-foreground">{user?.email}</span>
                  </span>
                  <ChevronDown className="h-4 w-4 opacity-60" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuLabel>{user?.name}</DropdownMenuLabel>
                <DropdownMenuItem asChild><Link href="/app/profile"><UserCircle /> Profile &amp; push</Link></DropdownMenuItem>
                <DropdownMenuItem asChild><Link href="/pwa-guide"><Bell /> Install mobile app</Link></DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={doLogout}><LogOut /> Log out</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">{children}</main>
      </div>
    </div>
  );
}

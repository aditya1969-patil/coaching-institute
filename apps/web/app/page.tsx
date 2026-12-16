import Link from "next/link";
import type { Metadata } from "next";
import {
  ArrowRight, Award, BellRing, BookOpen, CalendarCheck, ClipboardList, CreditCard,
  FileQuestion, GraduationCap, IndianRupee, LayoutDashboard, Megaphone, ShieldCheck,
  Smartphone, Sparkles, UserCheck, Users, Wallet,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { MarketingFooter, MarketingHeader } from "@/components/marketing";
import { serverFetch } from "@/lib/server-api";

const FEATURES = [
  { icon: UserCheck, title: "Enquiry to admission CRM", body: "Capture walk-in and website enquiries, schedule follow-ups, and convert to admission with fee plan and batch in one click." },
  { icon: CalendarCheck, title: "Clash-free timetable", body: "Weekly batch timetable with automatic teacher, room and batch clash detection before a slot is saved." },
  { icon: Wallet, title: "Fees, instalments & receipts", body: "Instalment plans, partial collection, dues list, discount approvals, reminders and printable receipts. Online pay via Razorpay." },
  { icon: ClipboardList, title: "Attendance in seconds", body: "Mark a whole batch present/absent/late; absent students and parents get notified instantly. Low-attendance alerts built in." },
  { icon: FileQuestion, title: "Tests with negative marking", body: "Question bank by subject and chapter, timed online tests with a question palette, auto-grading, ranks and percentile." },
  { icon: BookOpen, title: "Study material & homework", body: "Chapter-wise PDFs, videos and notes, homework submission and grading, and a doubt desk answered by teachers." },
  { icon: BellRing, title: "Realtime for everyone", body: "Announcements, fee reminders and result alerts reach students and parents live — no refresh, plus push notifications." },
  { icon: ShieldCheck, title: "Least-privilege roles", body: "Owner, admin, receptionist, teacher, student and parent each see only what their job needs. Strict institute-wise data isolation." },
];

const ROLES = [
  { icon: LayoutDashboard, role: "Owner / Admin", body: "Collections, dues, admissions and attendance reports with CSV export, branding, plans and audit log." },
  { icon: Megaphone, role: "Receptionist", body: "Front desk: enquiries, admissions, fee collection with receipts, visitor log and query desk — nothing else." },
  { icon: GraduationCap, role: "Teacher", body: "Own batches, attendance, tests and question bank, materials, homework grading and doubt replies." },
  { icon: BookOpen, role: "Student", body: "Timetable, materials, homework, timed tests with ranks, results, fees and certificates." },
  { icon: Users, role: "Parent", body: "Child's attendance, fees due, test results and announcements — even for siblings in one login." },
];

export const metadata: Metadata = {
  title: "ApexLearn — Coaching Institute Management + LMS",
  description:
    "Multi-tenant SaaS for coaching institutes: enquiries, admissions, batches, clash-free timetable, fees, attendance, tests with ranks, study material and parent updates.",
};

// SSG + ISR: the page is prerendered at build and refreshed at most every
// 5 minutes. If the API is unreachable at build time the stats fall back to
// "—" instead of failing the build; ISR fills them in once the API is up.
export const revalidate = 300;

export default async function LandingPage() {
  const stats = await serverFetch<{ institutes?: number; students?: number; teachers?: number }>(
    "/public/platform/stats",
    { revalidate: 300 },
  );
  return (
    <div className="min-h-screen">
      <MarketingHeader />
      <section className="bg-gradient-to-br from-[#EEF2FF] via-background to-[#FEF3C7] dark:from-[#1E1B4B] dark:via-background dark:to-[#2A2110]">
        <div className="mx-auto max-w-7xl px-4 py-16 sm:px-6 lg:py-24">
          <div className="max-w-3xl">
            <Badge variant="gold" className="mb-4"><Sparkles className="mr-1 h-3.5 w-3.5" /> Multi-tenant SaaS for coaching institutes</Badge>
            <h1 className="text-4xl font-extrabold tracking-tight sm:text-5xl">
              Run your entire coaching institute from <span className="text-primary">one dashboard</span>
            </h1>
            <p className="mt-5 text-lg text-muted-foreground">
              Enquiries, admissions, batches, clash-free timetable, fee instalments, attendance,
              JEE/NEET pattern tests with ranks, study material and parent updates — with a public
              page for your institute and an installable mobile app.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Button size="lg" asChild><Link href="/register">Create your institute <ArrowRight /></Link></Button>
              <Button size="lg" variant="outline" asChild><Link href="/i/apex-academy">See Apex Academy demo</Link></Button>
            </div>
            <div className="mt-10 flex flex-wrap gap-8 text-sm">
              <div><p className="text-2xl font-bold">{stats?.institutes ?? "—"}</p><p className="text-muted-foreground">Institutes onboard</p></div>
              <div><p className="text-2xl font-bold">{stats?.students ?? "—"}</p><p className="text-muted-foreground">Students learning</p></div>
              <div><p className="text-2xl font-bold">{stats?.teachers ?? "—"}</p><p className="text-muted-foreground">Teachers teaching</p></div>
            </div>
          </div>
        </div>
      </section>

      <section id="features" className="mx-auto max-w-7xl px-4 py-16 sm:px-6">
        <h2 className="text-3xl font-bold tracking-tight">Everything an institute runs on</h2>
        <p className="mt-2 max-w-2xl text-muted-foreground">Eight core modules, designed with real front-desk, classroom and parent workflows — not a generic ERP.</p>
        <div className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {FEATURES.map((f) => (
            <Card key={f.title} className="transition-shadow hover:shadow-md">
              <CardHeader>
                <span className="mb-2 flex h-11 w-11 items-center justify-center rounded-xl bg-secondary text-primary"><f.icon className="h-6 w-6" /></span>
                <CardTitle className="text-base">{f.title}</CardTitle>
              </CardHeader>
              <CardContent><p className="text-sm text-muted-foreground">{f.body}</p></CardContent>
            </Card>
          ))}
        </div>
      </section>

      <section id="roles" className="bg-secondary/50 py-16">
        <div className="mx-auto max-w-7xl px-4 sm:px-6">
          <h2 className="text-3xl font-bold tracking-tight">A workspace for every role</h2>
          <p className="mt-2 max-w-2xl text-muted-foreground">Least-privilege by design: the receptionist never sees marks, teachers never see fee reports, parents see only their children.</p>
          <div className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-5">
            {ROLES.map((r) => (
              <Card key={r.role}>
                <CardHeader>
                  <r.icon className="mb-2 h-7 w-7 text-gold" />
                  <CardTitle className="text-base">{r.role}</CardTitle>
                </CardHeader>
                <CardContent><p className="text-sm text-muted-foreground">{r.body}</p></CardContent>
              </Card>
            ))}
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-7xl px-4 py-16 sm:px-6">
        <div className="grid items-center gap-10 lg:grid-cols-2">
          <div>
            <Badge variant="secondary" className="mb-3"><Smartphone className="mr-1 h-3.5 w-3.5" /> Installable PWA</Badge>
            <h2 className="text-3xl font-bold tracking-tight">An app on every phone — no app store needed</h2>
            <p className="mt-3 text-muted-foreground">
              Students and parents install ApexLearn straight from the browser on Android and iPhone.
              Offline cache for materials and timetable, plus push notifications for fees, absence and results.
            </p>
            <Button className="mt-6" variant="outline" asChild><Link href="/pwa-guide">iPhone install guide</Link></Button>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {[
              { icon: IndianRupee, t: "Free to start", b: "Up to 50 students free forever. Pro is a flat monthly price per institute — no per-student charges." },
              { icon: CreditCard, t: "Razorpay ready", b: "Online fee payment and plan upgrades with signature-verified checkout. Cards never touch your server." },
              { icon: Award, t: "Certificates", b: "Issue course-completion certificates students can verify and share." },
              { icon: ShieldCheck, t: "Tenant isolation", b: "Every query is scoped to your institute. Another institute can never see your students or fees." },
            ].map((x) => (
              <Card key={x.t}>
                <CardHeader><x.icon className="mb-2 h-6 w-6 text-primary" /><CardTitle className="text-base">{x.t}</CardTitle></CardHeader>
                <CardContent><p className="text-sm text-muted-foreground">{x.b}</p></CardContent>
              </Card>
            ))}
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-7xl px-4 pb-20 sm:px-6">
        <div className="rounded-3xl bg-gradient-to-br from-[#4338CA] to-[#312E81] px-6 py-14 text-center text-white">
          <h2 className="text-3xl font-bold">Admissions season is coming. Be ready.</h2>
          <p className="mx-auto mt-3 max-w-xl text-indigo-200">Create your institute in two minutes, invite your staff, and take your first enquiry today.</p>
          <div className="mt-8 flex flex-wrap justify-center gap-3">
            <Button size="lg" variant="gold" asChild><Link href="/register">Start free <ArrowRight /></Link></Button>
            <Button size="lg" variant="outline" className="border-white/40 bg-transparent text-white hover:bg-white/10" asChild><Link href="/pricing">See pricing</Link></Button>
          </div>
        </div>
      </section>
      <MarketingFooter />
    </div>
  );
}

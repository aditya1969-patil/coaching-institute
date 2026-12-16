import type { Metadata } from "next";
import Link from "next/link";
import { Check, Crown, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { MarketingFooter, MarketingHeader } from "@/components/marketing";

const PLANS = [
  {
    name: "Free", price: "₹0", period: "forever", icon: Sparkles, highlight: false,
    blurb: "For a new institute getting its first batches running.",
    features: ["Up to 50 current students", "1 institute per owner", "Enquiries & admissions CRM", "Courses, batches & timetable", "Fee instalments & receipts", "Attendance & announcements", "Public institute page", "Installable PWA"],
    cta: "Start free",
  },
  {
    name: "Pro", price: "₹1,999", period: "per month / institute", icon: Crown, highlight: true,
    blurb: "For growing institutes that need tests, reports and scale.",
    features: ["Unlimited students & staff", "Everything in Free", "Online tests, question bank, ranks & percentile", "Study material, homework & doubt desk", "Reports with CSV export & audit log", "Online fee payment (Razorpay)", "Discount approvals & fee reminders", "Certificates & push notifications", "Priority support"],
    cta: "Start with Pro",
  },
];

export const metadata: Metadata = {
  title: "Pricing",
  description: "Free up to 50 students. Pro is a flat ₹1,999/month per institute — never per student.",
};

// Fully static (SSG): no data fetching, prerendered at build time.
export default function PricingPage() {
  return (
    <div className="min-h-screen">
      <MarketingHeader />
      <main className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
        <div className="text-center">
          <h1 className="text-4xl font-extrabold tracking-tight">Simple, honest pricing</h1>
          <p className="mx-auto mt-3 max-w-2xl text-muted-foreground">
            One flat price per institute — never per student. The Free plan blocks new admissions
            past 50 students with an upgrade prompt; your existing data is never locked.
          </p>
        </div>
        <div className="mt-12 grid gap-6 md:grid-cols-2">
          {PLANS.map((p) => (
            <Card key={p.name} className={p.highlight ? "border-gold shadow-lg ring-1 ring-gold" : ""}>
              <CardHeader>
                <div className="flex items-center justify-between">
                  <CardTitle className="flex items-center gap-2 text-xl"><p.icon className="h-6 w-6 text-gold" /> {p.name}</CardTitle>
                  {p.highlight ? <Badge variant="gold">Most popular</Badge> : null}
                </div>
                <p className="pt-3"><span className="text-4xl font-extrabold">{p.price}</span> <span className="text-sm text-muted-foreground">{p.period}</span></p>
                <p className="text-sm text-muted-foreground">{p.blurb}</p>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2.5 text-sm">
                  {p.features.map((f) => (
                    <li key={f} className="flex gap-2"><Check className="mt-0.5 h-4 w-4 shrink-0 text-success" /> {f}</li>
                  ))}
                </ul>
                <Button className="mt-8 w-full" variant={p.highlight ? "gold" : "outline"} size="lg" asChild>
                  <Link href="/register">{p.cta}</Link>
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
        <p className="mt-10 text-center text-sm text-muted-foreground">
          Pro is billed monthly via Razorpay (UPI, cards, net-banking). Cancel anytime — Pro stays
          active till the period ends, then you return to Free with all data intact.
        </p>
      </main>
      <MarketingFooter />
    </div>
  );
}

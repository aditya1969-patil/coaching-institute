"use client";
import * as React from "react";
import { toast } from "sonner";
import { Check, Crown, Sparkles } from "lucide-react";
import { ErrorState, LoadingCards, PageHeader, StatCard } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api, ApiError } from "@/lib/api";
import { invalidateAndWait, useOne } from "@/lib/hooks";
import { useQueryClient } from "@tanstack/react-query";
import { useActiveMembership } from "@/lib/store";
import { fmtDate, inr } from "@/lib/utils";

interface Billing {
  plan?: string; status?: string; planExpiresAt?: string | null; expiresAt?: string | null;
  studentCount?: number; studentLimit?: number | null; priceInr?: number;
}

declare global { interface Window { Razorpay?: new (opts: Record<string, unknown>) => { open: () => void } } }

const FREE_FEATURES = ["Up to 50 current students", "Enquiries, admissions, batches, timetable", "Fees, attendance, announcements", "Public institute page + PWA"];
const PRO_FEATURES = ["Unlimited students & staff", "Online tests, ranks & question bank", "Material, homework, doubt desk", "Reports, CSV export, audit log", "Online fee payment & certificates"];

export default function BillingPage() {
  const qc = useQueryClient();
  const membership = useActiveMembership();
  const billing = useOne<Billing>(["billing", "current"], "/billing/current");
  const [busy, setBusy] = React.useState(false);
  const plan = (billing.data?.plan ?? membership?.institute?.plan ?? "FREE").toUpperCase();
  const isPro = plan === "PRO";
  const expires = billing.data?.planExpiresAt ?? billing.data?.expiresAt ?? membership?.institute?.planExpiresAt;
  const price = billing.data?.priceInr ?? 1999;

  async function upgrade() {
    setBusy(true);
    try {
      const order = await api<{ mock?: boolean; orderId?: string; id?: string; amount?: number; currency?: string; keyId?: string }>(
        "/billing/upgrade/order", { method: "POST", body: {} },
      );
      if (order.mock || !order.keyId) {
        toast.info("Razorpay is not configured on the server yet (test keys missing in API .env). Add RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET to enable checkout.");
        return;
      }
      if (!window.Razorpay) {
        await new Promise<void>((resolve, reject) => {
          const script = document.createElement("script");
          script.src = "https://checkout.razorpay.com/v1/checkout.js";
          script.onload = () => resolve();
          script.onerror = () => reject(new Error("Could not load Razorpay checkout"));
          document.body.appendChild(script);
        });
      }
      const rzp = new window.Razorpay!({
        key: order.keyId, amount: order.amount, currency: order.currency ?? "INR",
        order_id: order.orderId ?? order.id, name: "ApexLearn Pro",
        description: "Pro plan — 30 days, unlimited students",
        handler: async (response: Record<string, string>) => {
          try {
            await api("/billing/verify", { body: response });
            // Screen first (plan card updates), popup after.
            await invalidateAndWait(qc, [["billing"], ["institute"]]);
            toast.success("Welcome to Pro! Unlimited students unlocked for 30 days.");
          } catch (e) {
            toast.error(e instanceof ApiError ? e.message : "Payment verification failed");
          }
        },
      });
      rzp.open();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not start checkout");
    } finally { setBusy(false); }
  }

  return (
    <div>
      <PageHeader title="Plan & Billing" description="One flat price per institute. Existing data is never locked on downgrade." />
      {billing.isLoading ? <LoadingCards cards={3} />
      : billing.isError ? <ErrorState message={(billing.error as Error)?.message} onRetry={() => billing.refetch()} />
      : (
        <>
          <div className="mb-6 grid gap-4 sm:grid-cols-3">
            <StatCard label="Current plan" value={plan} icon={isPro ? <Crown /> : <Sparkles />}
              sub={isPro && expires ? `Active till ${fmtDate(expires)}` : "Free forever, up to 50 students"} />
            <StatCard label="Students" value={billing.data?.studentCount ?? "—"}
              sub={isPro ? "Unlimited on Pro" : `of ${billing.data?.studentLimit ?? 50} on Free`} />
            <StatCard label="Pro price" value={`${inr(price)}/month`} sub="Via Razorpay · UPI, cards, net-banking" />
          </div>

          <div className="grid gap-6 md:grid-cols-2">
            <Card className={!isPro ? "ring-1 ring-primary" : ""}>
              <CardHeader>
                <div className="flex items-center justify-between">
                  <CardTitle className="flex items-center gap-2"><Sparkles className="h-5 w-5 text-primary" /> Free</CardTitle>
                  {!isPro ? <Badge>Current plan</Badge> : null}
                </div>
                <p className="pt-2"><span className="text-3xl font-extrabold">₹0</span> <span className="text-sm text-muted-foreground">forever</span></p>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2.5 text-sm">
                  {FREE_FEATURES.map((f) => <li key={f} className="flex gap-2"><Check className="mt-0.5 h-4 w-4 shrink-0 text-success" /> {f}</li>)}
                </ul>
              </CardContent>
            </Card>
            <Card className={isPro ? "border-gold ring-1 ring-gold" : "border-gold/60"}>
              <CardHeader>
                <div className="flex items-center justify-between">
                  <CardTitle className="flex items-center gap-2"><Crown className="h-5 w-5 text-gold" /> Pro</CardTitle>
                  {isPro ? <Badge variant="gold">Current plan</Badge> : <Badge variant="gold">Recommended</Badge>}
                </div>
                <p className="pt-2"><span className="text-3xl font-extrabold">{inr(price)}</span> <span className="text-sm text-muted-foreground">per month / institute</span></p>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2.5 text-sm">
                  {PRO_FEATURES.map((f) => <li key={f} className="flex gap-2"><Check className="mt-0.5 h-4 w-4 shrink-0 text-success" /> {f}</li>)}
                </ul>
                <Button variant="gold" size="lg" className="mt-7 w-full" loading={busy} onClick={upgrade}>
                  {isPro ? "Extend Pro by 30 days" : "Upgrade to Pro"}
                </Button>
                <p className="mt-3 text-center text-xs text-muted-foreground">
                  Secure Razorpay checkout — card details never touch our server. Signature-verified on the API.
                </p>
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}

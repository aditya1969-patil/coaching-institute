"use client";
import * as React from "react";
import { toast } from "sonner";
import { BellRing, CreditCard, IndianRupee, Percent, Printer, Receipt, Wallet } from "lucide-react";
import {
  EmptyState, ErrorState, Field, LoadingRows, PageHeader, SearchInput, SelectField, StatCard, StatusBadge,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiError } from "@/lib/api";
import { invalidateAndWait, useApiMutation, useList, useOne } from "@/lib/hooks";
import { useQueryClient } from "@tanstack/react-query";
import { useRole } from "@/lib/store";
import { fmtDate, fmtDateTime, inr, titleCase } from "@/lib/utils";

interface Installment {
  id: string; amount: number; paidAmount?: number; balance?: number; dueDate: string; status: string;
  studentId?: string; student?: { id: string; name?: string; user?: { name: string; email: string } }; studentName?: string;
}
interface Payment {
  id: string; amount: number; method: string; receiptNumber?: string | null; createdAt: string; note?: string | null;
  student?: { name?: string; user?: { name: string } }; studentName?: string;
}
interface DiscountRequest {
  id: string; amount: number; reason?: string | null; status: string; createdAt: string;
  student?: { name?: string; user?: { name: string } }; studentName?: string; studentId?: string;
}
interface Student { id: string; name?: string; email?: string; user?: { name: string; email: string } }

const instName = (i: Installment) => i.student?.user?.name ?? i.student?.name ?? i.studentName ?? "Student";
const balanceOf = (i: Installment) => i.balance ?? Math.max(0, i.amount - (i.paidAmount ?? 0));

declare global { interface Window { Razorpay?: new (opts: Record<string, unknown>) => { open: () => void } } }

export default function FeesPage() {
  const qc = useQueryClient();
  const role = useRole();
  const isAdmin = role === "OWNER" || role === "ADMIN";
  const canCollect = isAdmin || role === "RECEPTIONIST";
  const isPayer = role === "STUDENT" || role === "PARENT";
  const [status, setStatus] = React.useState("ALL");
  const [search, setSearch] = React.useState("");
  const [collecting, setCollecting] = React.useState<Installment | null>(null);
  const [receiptId, setReceiptId] = React.useState<string | null>(null);
  const [discountOpen, setDiscountOpen] = React.useState(false);

  const installments = useList<Installment>(
    ["fees", status],
    status === "ALL" ? "/fees/installments" : `/fees/installments?status=${status}`,
  );
  const duesQuery = useOne<{ totalDue: number; totalRemaining: number; overdueCount: number; count: number; installments: Installment[] }>(["dues"], "/fees/dues");
  const dues = { data: duesQuery.data?.installments, isLoading: duesQuery.isLoading, isError: duesQuery.isError, error: duesQuery.error, refetch: duesQuery.refetch };
  const payments = useList<Payment>(["payments"], "/fees/payments", canCollect);
  const discounts = useList<DiscountRequest>(["fees", "discounts"], "/fees/discount-requests", canCollect);

  const remind = useApiMutation(
    (id: string) => api(`/fees/remind/${id}`, { method: "POST", body: {} }),
    { success: "Fee reminder sent to student and parent" },
  );
  const decideDiscount = useApiMutation(
    (v: { id: string; status: string }) => api(`/fees/discount-requests/${v.id}`, { method: "PATCH", body: { status: v.status } }),
    { invalidate: [["fees"], ["dues"]], success: "Discount request updated" },
  );

  const rows = (installments.data ?? []).filter((i) => instName(i).toLowerCase().includes(search.toLowerCase()));
  // Backend is the source of truth: totalDue = outstanding (due + overdue
  // balances only), totalRemaining also includes future instalments.
  const duesTotal = duesQuery.data?.totalDue ?? (dues.data ?? []).reduce((s, d) => s + balanceOf(d), 0);
  const totalRemaining = duesQuery.data?.totalRemaining;
  const collectedTotal = (payments.data ?? []).reduce((s, p) => s + p.amount, 0);

  async function payOnline(inst: Installment) {
    try {
      const order = await api<{ mock?: boolean; orderId?: string; id?: string; amount?: number; currency?: string; keyId?: string }>(
        `/fees/installments/${inst.id}/order`, { method: "POST", body: {} },
      );
      if (order.mock || !order.keyId) {
        toast.info("Online payment is not configured yet (Razorpay keys missing). Please pay at the institute office.");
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
        order_id: order.orderId ?? order.id, name: "Institute Fees",
        handler: async (response: Record<string, string>) => {
          try {
            await api("/fees/verify-payment", { body: { ...response, installmentId: inst.id } });
            // Refresh instalments/dues/payments before the popup, or the
            // paid instalment keeps showing as due behind the toast.
            await invalidateAndWait(qc, [["fees"], ["dues"], ["payments"]]);
            toast.success("Payment successful. Receipt is available in Payments.");
          } catch (e) {
            toast.error(e instanceof ApiError ? e.message : "Payment verification failed");
          }
        },
      });
      rzp.open();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not start online payment");
    }
  }

  return (
    <div>
      <PageHeader title="Fees" description={isPayer ? "Your instalments, dues and online payment." : "Instalments, dues, collection, receipts and discount approvals."}
        action={canCollect ? <Button variant="outline" onClick={() => setDiscountOpen(true)}><Percent /> Request discount</Button> : undefined} />

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <StatCard label="Outstanding dues" value={inr(duesTotal)} icon={<Wallet />} sub={`${(dues.data ?? []).length} instalments due or overdue${totalRemaining !== undefined ? ` · ${inr(totalRemaining)} total remaining incl. future` : ""}`} />
        <StatCard label="Collected (listed payments)" value={canCollect ? inr(collectedTotal) : "—"} icon={<IndianRupee />} sub={canCollect ? `${(payments.data ?? []).length} payments` : "Visible to office staff"} />
        <StatCard label="Pending discounts" value={canCollect ? (discounts.data ?? []).filter((d) => d.status === "PENDING").length : "—"} icon={<Percent />} sub={isAdmin ? "Waiting for your approval" : "Owner/Admin approves"} />
      </div>

      <Tabs defaultValue="installments">
        <TabsList className="flex-wrap">
          <TabsTrigger value="installments">Instalments</TabsTrigger>
          <TabsTrigger value="dues">Dues</TabsTrigger>
          {canCollect ? <TabsTrigger value="payments">Payments &amp; receipts</TabsTrigger> : null}
          {canCollect ? <TabsTrigger value="discounts">Discount requests</TabsTrigger> : null}
        </TabsList>

        <TabsContent value="installments">
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <SearchInput value={search} onChange={setSearch} placeholder="Search student…" />
            <div className="w-48">
              <SelectField value={status} onChange={setStatus} placeholder="All statuses"
                options={[{ value: "ALL", label: "All statuses" }, ...["PENDING", "PARTIALLY_PAID", "PAID", "OVERDUE"].map((s) => ({ value: s, label: titleCase(s) }))]} />
            </div>
          </div>
          <InstallmentTable rows={rows} loading={installments.isLoading} error={installments.isError ? (installments.error as Error)?.message : null}
            onRetry={() => installments.refetch()} canCollect={canCollect} isPayer={isPayer}
            onCollect={setCollecting} onRemind={(id) => remind.mutate(id)} reminding={remind.isPending} onPayOnline={payOnline} />
        </TabsContent>

        <TabsContent value="dues">
          <InstallmentTable rows={dues.data ?? []} loading={dues.isLoading} error={dues.isError ? (dues.error as Error)?.message : null}
            onRetry={() => dues.refetch()} canCollect={canCollect} isPayer={isPayer}
            onCollect={setCollecting} onRemind={(id) => remind.mutate(id)} reminding={remind.isPending} onPayOnline={payOnline}
            emptyTitle="No dues" emptyDescription="No instalment is due yet. Future instalments appear under Instalments." />
        </TabsContent>

        {canCollect ? (
          <TabsContent value="payments">
            {payments.isLoading ? <LoadingRows />
            : payments.isError ? <ErrorState message={(payments.error as Error)?.message} onRetry={() => payments.refetch()} />
            : (payments.data ?? []).length === 0 ? <EmptyState title="No payments yet" description="Collected fees will appear here with receipt numbers." />
            : (
              <Card><CardContent className="p-0"><Table>
                <TableHeader><TableRow><TableHead>Receipt</TableHead><TableHead>Student</TableHead><TableHead>Amount</TableHead><TableHead>Method</TableHead><TableHead>When</TableHead><TableHead className="text-right">Receipt</TableHead></TableRow></TableHeader>
                <TableBody>
                  {(payments.data ?? []).map((p) => (
                    <TableRow key={p.id}>
                      <TableCell className="font-mono text-xs">{p.receiptNumber ?? p.id.slice(0, 8)}</TableCell>
                      <TableCell className="font-semibold">{p.student?.user?.name ?? p.student?.name ?? p.studentName ?? "Student"}</TableCell>
                      <TableCell className="font-semibold">{inr(p.amount)}</TableCell>
                      <TableCell><Badge variant="secondary">{titleCase(p.method)}</Badge></TableCell>
                      <TableCell>{fmtDateTime(p.createdAt)}</TableCell>
                      <TableCell className="text-right">
                        <Button size="sm" variant="outline" onClick={() => setReceiptId(p.id)}><Receipt /> View</Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table></CardContent></Card>
            )}
          </TabsContent>
        ) : null}

        {canCollect ? (
          <TabsContent value="discounts">
            {discounts.isLoading ? <LoadingRows />
            : discounts.isError ? <ErrorState message={(discounts.error as Error)?.message} onRetry={() => discounts.refetch()} />
            : (discounts.data ?? []).length === 0 ? <EmptyState title="No discount requests" description="Reception can request a discount; Owner/Admin approves it." />
            : (
              <Card><CardContent className="p-0"><Table>
                <TableHeader><TableRow><TableHead>Student</TableHead><TableHead>Amount</TableHead><TableHead>Reason</TableHead><TableHead>Status</TableHead><TableHead>Requested</TableHead><TableHead className="text-right">Decision</TableHead></TableRow></TableHeader>
                <TableBody>
                  {(discounts.data ?? []).map((d) => (
                    <TableRow key={d.id}>
                      <TableCell className="font-semibold">{d.student?.user?.name ?? d.student?.name ?? d.studentName ?? "Student"}</TableCell>
                      <TableCell className="font-semibold">{inr(d.amount)}</TableCell>
                      <TableCell className="max-w-56 truncate">{d.reason ?? "—"}</TableCell>
                      <TableCell><StatusBadge status={d.status} /></TableCell>
                      <TableCell>{fmtDate(d.createdAt)}</TableCell>
                      <TableCell className="text-right">
                        {d.status === "PENDING" && isAdmin ? (
                          <div className="flex justify-end gap-2">
                            <Button size="sm" loading={decideDiscount.isPending} onClick={() => decideDiscount.mutate({ id: d.id, status: "APPROVED" })}>Approve</Button>
                            <Button size="sm" variant="outline" loading={decideDiscount.isPending} onClick={() => decideDiscount.mutate({ id: d.id, status: "REJECTED" })}>Reject</Button>
                          </div>
                        ) : d.status === "PENDING" ? <span className="text-xs text-muted-foreground">Awaiting Owner/Admin</span> : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table></CardContent></Card>
            )}
          </TabsContent>
        ) : null}
      </Tabs>

      {collecting ? <CollectDialog installment={collecting} onClose={() => setCollecting(null)} onReceipt={setReceiptId} /> : null}
      {receiptId ? <ReceiptDialog paymentId={receiptId} onClose={() => setReceiptId(null)} /> : null}
      <DiscountDialog open={discountOpen} onOpenChange={setDiscountOpen} />
    </div>
  );
}

function InstallmentTable({ rows, loading, error, onRetry, canCollect, isPayer, onCollect, onRemind, reminding, onPayOnline, emptyTitle, emptyDescription }: {
  rows: Installment[]; loading: boolean; error: string | null; onRetry: () => void;
  canCollect: boolean; isPayer: boolean; onCollect: (i: Installment) => void;
  onRemind: (id: string) => void; reminding: boolean; onPayOnline: (i: Installment) => void;
  emptyTitle?: string; emptyDescription?: string;
}) {
  if (loading) return <LoadingRows />;
  if (error) return <ErrorState message={error} onRetry={onRetry} />;
  if (rows.length === 0) return <EmptyState title={emptyTitle ?? "No instalments"} description={emptyDescription ?? "Fee plans are created at admission."} />;
  return (
    <Card><CardContent className="p-0"><Table>
      <TableHeader><TableRow>
        <TableHead>Student</TableHead><TableHead>Instalment</TableHead><TableHead>Paid</TableHead>
        <TableHead>Balance</TableHead><TableHead>Due date</TableHead><TableHead>Status</TableHead>
        <TableHead className="text-right">Actions</TableHead>
      </TableRow></TableHeader>
      <TableBody>
        {rows.map((i) => {
          const balance = balanceOf(i);
          // Status is derived by the backend (due today = due, not overdue);
          // do not recompute it from the clock here.
          const overdue = i.status === "OVERDUE";
          return (
            <TableRow key={i.id}>
              <TableCell className="font-semibold">{instName(i)}</TableCell>
              <TableCell>{inr(i.amount)}</TableCell>
              <TableCell>{inr(i.paidAmount ?? i.amount - balance)}</TableCell>
              <TableCell className="font-semibold">{inr(balance)}</TableCell>
              <TableCell className={overdue ? "font-semibold text-destructive" : ""}>{fmtDate(i.dueDate)}</TableCell>
              <TableCell><StatusBadge status={i.status} /></TableCell>
              <TableCell>
                <div className="flex justify-end gap-1.5">
                  {canCollect && balance > 0 ? (
                    <>
                      <Button size="sm" onClick={() => onCollect(i)}><IndianRupee /> Collect</Button>
                      <Button size="sm" variant="outline" loading={reminding} onClick={() => onRemind(i.id)}><BellRing /> Remind</Button>
                    </>
                  ) : null}
                  {isPayer && balance > 0 ? (
                    <Button size="sm" variant="gold" onClick={() => onPayOnline(i)}><CreditCard /> Pay online</Button>
                  ) : null}
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table></CardContent></Card>
  );
}

function CollectDialog({ installment, onClose, onReceipt }: {
  installment: Installment; onClose: () => void; onReceipt: (id: string) => void;
}) {
  const balance = balanceOf(installment);
  const [amount, setAmount] = React.useState(String(balance));
  const [method, setMethod] = React.useState("UPI");
  const [note, setNote] = React.useState("");
  const collect = useApiMutation(
    () => api<{ id?: string; payment?: { id: string }; receiptNumber?: string }>(
      `/fees/installments/${installment.id}/collect`,
      { body: { amount: Number(amount), method, note: note || undefined } },
    ),
    {
      invalidate: [["fees"], ["dues"], ["payments"]],
      onSuccess: (data) => {
        onClose();
        const pid = data?.payment?.id ?? data?.id;
        if (pid) onReceipt(pid);
        toast.success(`Collected ${inr(Number(amount))}${data?.receiptNumber ? ` · Receipt ${data.receiptNumber}` : ""}`);
      },
    },
  );
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Collect fees — {instName(installment)}</DialogTitle>
          <DialogDescription>Balance {inr(balance)} · due {fmtDate(installment.dueDate)}. Partial payment is allowed.</DialogDescription>
        </DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          const amt = Number(amount);
          if (!(amt > 0)) return toast.error("Enter an amount greater than zero");
          if (amt > balance) return toast.error(`Amount cannot exceed the balance of ${inr(balance)}`);
          collect.mutate(undefined as never);
        }}>
          <Field label="Amount (₹)"><Input type="number" min={1} max={balance} value={amount} onChange={(e) => setAmount(e.target.value)} required /></Field>
          <Field label="Method">
            <SelectField value={method} onChange={setMethod}
              options={["CASH", "UPI", "CARD", "ONLINE"].map((m) => ({ value: m, label: titleCase(m) }))} />
          </Field>
          <Field label="Note (optional)"><Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Paid by parent at office" /></Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={collect.isPending}>Collect &amp; generate receipt</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ReceiptDialog({ paymentId, onClose }: { paymentId: string; onClose: () => void }) {
  const receipt = useOne<Record<string, unknown>>(["fees", "receipt", paymentId], `/fees/receipts/${paymentId}`);
  const r = (receipt.data ?? {}) as Record<string, never> & { [k: string]: unknown };
  const payment = (r.payment ?? r) as Record<string, unknown>;
  const student = (r.student ?? payment.student ?? {}) as Record<string, unknown>;
  const institute = (r.institute ?? {}) as Record<string, unknown>;
  const studentName = String((student.user as Record<string, unknown>)?.name ?? student.name ?? payment.studentName ?? "Student");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>Fee receipt</DialogTitle></DialogHeader>
        {receipt.isLoading ? <p className="text-sm text-muted-foreground">Loading receipt…</p>
        : receipt.isError ? <ErrorState message={(receipt.error as Error)?.message} onRetry={() => receipt.refetch()} />
        : (
          <div className="rounded-xl border-2 border-dashed p-5" id="receipt-print">
            <div className="flex items-start justify-between">
              <div>
                <p className="text-lg font-bold">{String(institute.name ?? "Institute")}</p>
                <p className="text-xs text-muted-foreground">{String(institute.city ?? "")}</p>
              </div>
              <Badge variant="gold">PAID</Badge>
            </div>
            <div className="mt-5 space-y-2 text-sm">
              <div className="flex justify-between"><span className="text-muted-foreground">Receipt no.</span><span className="font-mono font-semibold">{String(payment.receiptNumber ?? paymentId.slice(0, 8))}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Student</span><span className="font-semibold">{studentName}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Date</span><span>{fmtDateTime(String(payment.createdAt ?? ""))}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Method</span><span>{titleCase(String(payment.method ?? ""))}</span></div>
              {payment.note ? <div className="flex justify-between"><span className="text-muted-foreground">Note</span><span>{String(payment.note)}</span></div> : null}
              <div className="flex justify-between border-t pt-3 text-base"><span className="font-semibold">Amount received</span><span className="font-extrabold">{inr(Number(payment.amount ?? 0))}</span></div>
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Close</Button>
          <Button onClick={() => window.print()}><Printer /> Print</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DiscountDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [search, setSearch] = React.useState("");
  const [studentId, setStudentId] = React.useState("");
  const [amount, setAmount] = React.useState("");
  const [reason, setReason] = React.useState("");
  const students = useList<Student>(["students", "discount", search], `/students${search ? `?search=${encodeURIComponent(search)}` : ""}`, open);
  const create = useApiMutation(
    () => api("/fees/discount-requests", { body: { studentId, amount: Number(amount), reason } }),
    { invalidate: [["fees"]], success: "Discount requested — Owner/Admin will review it", onSuccess: () => onOpenChange(false) },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Request a fee discount</DialogTitle>
          <DialogDescription>Approved discounts are applied to the student&apos;s pending instalments.</DialogDescription>
        </DialogHeader>
        <form method="post" className="space-y-4" onSubmit={(e) => {
          e.preventDefault();
          if (!studentId) return toast.error("Select a student");
          if (!(Number(amount) > 0)) return toast.error("Enter the discount amount");
          if (reason.trim().length < 3) return toast.error("Give a short reason");
          create.mutate(undefined as never);
        }}>
          <Field label="Find student"><SearchInput value={search} onChange={setSearch} /></Field>
          <Field label="Student">
            <SelectField value={studentId} onChange={setStudentId} placeholder="Select student"
              options={(students.data ?? []).map((s) => ({ value: s.id, label: `${s.user?.name ?? s.name} · ${s.user?.email ?? s.email ?? ""}` }))} />
          </Field>
          <Field label="Discount amount (₹)"><Input type="number" min={1} value={amount} onChange={(e) => setAmount(e.target.value)} required /></Field>
          <Field label="Reason"><Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Sibling discount, merit scholarship…" /></Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" loading={create.isPending}>Send request</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

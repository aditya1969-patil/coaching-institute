"use client";
import * as React from "react";
import { toast } from "sonner";
import { CalendarCheck, Check, Printer, Wallet } from "lucide-react";
import {
  EmptyState, ErrorState, ExportButton, Field, LoadingRows, PageHeader, SelectField, StatCard,
} from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";
import { useApiMutation, useList, useOne } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { cn, inr, instituteCalendarDate } from "@/lib/utils";

const STATUSES = ["PRESENT", "ABSENT", "LEAVE", "HALF_DAY"] as const;
type StaffStatus = (typeof STATUSES)[number];
const STATUS_LABEL: Record<string, string> = { PRESENT: "Present", ABSENT: "Absent", LEAVE: "Leave", HALF_DAY: "Half day" };

interface DayRow { user: { id: string; name: string; email: string; phone?: string | null }; role: string; record: { id: string; status: string; note?: string | null } | null }
interface SummaryRow { user: { id: string; name: string; email: string }; role: string; presentDays: number; halfDays: number; absentDays: number; leaveDays: number; percentage: number | null }
interface StructureRow { user: { id: string; name: string; email: string }; role: string; structure: { baseSalary: number; allowances: number; deductions: number; note?: string | null } | null }
interface Payslip {
  id: string; userId: string; month: string; baseSalary: number; allowances: number; fixedDeductions: number;
  workingDays: number; paidLeaveDays: number; presentDays: number; halfDays: number; absentDays: number;
  leaveDays: number; unpaidDays: number; perDayRate: number; attendanceDeduction: number; gross: number;
  netPay: number; status: string; paidAt?: string | null; paidMethod?: string | null; paidNote?: string | null;
  user: { id: string; name: string; email: string };
}

const monthNow = () => instituteCalendarDate(new Date()).slice(0, 7);

export default function StaffPage() {
  const role = useRole();
  const isAdmin = role === "OWNER" || role === "ADMIN";
  const [tab, setTab] = React.useState<"attendance" | "payroll" | "mine">("attendance");
  return (
    <div>
      <PageHeader
        title="Staff & Payroll"
        description="Staff attendance, salary structures and monthly payslips. Only marked absences, excess leave and half-days deduct from pay — unmarked days never cut salary."
      />
      <div className="mb-4 flex gap-2">
        {([["attendance", "Attendance"], ["payroll", "Payroll"], ["mine", "My record"]] as const).map(([k, label]) => (
          <Button key={k} variant={tab === k ? "default" : "outline"} size="sm" onClick={() => setTab(k)}>{label}</Button>
        ))}
      </div>
      {tab === "attendance" && <AttendanceTab isAdmin={isAdmin} />}
      {tab === "payroll" && (isAdmin ? <PayrollTab /> : <MyPayslips />)}
      {tab === "mine" && <MyRecord />}
    </div>
  );
}

function AttendanceTab({ isAdmin }: { isAdmin: boolean }) {
  const [date, setDate] = React.useState(instituteCalendarDate(new Date()));
  const [month, setMonth] = React.useState(monthNow());
  const [edits, setEdits] = React.useState<Record<string, StaffStatus>>({});
  const day = useList<DayRow>(["staff-day", date], `/staff/attendance?date=${date}`);
  const summary = useOne<{ month: string; holidays: number; staff: SummaryRow[] }>(["staff-summary", month], `/staff/attendance/summary?month=${month}`);
  const checkIn = useApiMutation(() => api("/staff/attendance/check-in", { method: "POST", body: {} }), {
    invalidate: [["staff-day"], ["staff-summary"]], success: "Checked in — have a good day",
  });
  const save = useApiMutation(
    () => api("/staff/attendance", {
      method: "POST",
      body: {
        date,
        records: (day.data ?? []).map((r) => ({ userId: r.user.id, status: edits[r.user.id] ?? (r.record?.status as StaffStatus) ?? "PRESENT" })),
      },
    }),
    { invalidate: [["staff-day"], ["staff-summary"]], success: "Attendance saved", onSuccess: () => setEdits({}) },
  );
  const rows = day.data ?? [];
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle className="flex items-center gap-2"><CalendarCheck className="h-5 w-5" /> Mark attendance</CardTitle>
          <Button size="sm" variant="outline" onClick={() => checkIn.mutate(undefined as never)} loading={checkIn.isPending}>
            <Check /> Check in today
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <Field label="Date"><Input type="date" value={date} onChange={(e) => { setDate(e.target.value); setEdits({}); }} /></Field>
            <p className="text-xs text-muted-foreground">Future dates cannot be marked. Institute holidays block marking — remove the holiday first if the institute was open.</p>
          </div>
          {day.isLoading ? <LoadingRows /> : day.isError ? <ErrorState message={(day.error as Error)?.message} onRetry={() => day.refetch()} />
          : rows.length === 0 ? <EmptyState title="No staff members" description="Invite staff from Members & Staff first." />
          : (
            <>
              <Table>
                <TableHeader><TableRow><TableHead>Staff</TableHead><TableHead>Role</TableHead><TableHead>Status</TableHead><TableHead>Marked</TableHead></TableRow></TableHeader>
                <TableBody>
                  {rows.map((r) => {
                    const val = edits[r.user.id] ?? (r.record?.status as StaffStatus) ?? "PRESENT";
                    return (
                      <TableRow key={r.user.id}>
                        <TableCell><p className="font-semibold">{r.user.name}</p><p className="text-xs text-muted-foreground">{r.user.email}</p></TableCell>
                        <TableCell>{r.role}</TableCell>
                        <TableCell>
                          <SelectField
                            value={val}
                            onChange={(v) => setEdits((e) => ({ ...e, [r.user.id]: v as StaffStatus }))}
                            options={STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] }))}
                          />
                        </TableCell>
                        <TableCell>{r.record ? <Badge variant="gold">{STATUS_LABEL[r.record.status] ?? r.record.status}</Badge> : <span className="text-sm text-muted-foreground">Not marked</span>}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
              <Button onClick={() => save.mutate(undefined as never)} loading={save.isPending} disabled={!isAdmin}>Save attendance</Button>
              {!isAdmin && <p className="text-xs text-muted-foreground">Only Owner/Admin mark other staff — use the check-in button for yourself.</p>}
            </>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>Monthly summary</CardTitle>
          <ExportButton path={`/staff/attendance/export?month=${month}`} filename={`staff-attendance-${month}.csv`} />
        </CardHeader>
        <CardContent className="space-y-4">
          <Field label="Month"><Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></Field>
          {summary.isLoading ? <LoadingRows /> : summary.isError ? <ErrorState message={(summary.error as Error)?.message} onRetry={() => summary.refetch()} />
          : (
            <>
              <p className="text-sm text-muted-foreground">{summary.data?.holidays ?? 0} institute holiday(s) in {month} — holidays never count against attendance or pay.</p>
              <Table>
                <TableHeader><TableRow><TableHead>Staff</TableHead><TableHead>Present</TableHead><TableHead>Half day</TableHead><TableHead>Absent</TableHead><TableHead>Leave</TableHead><TableHead>%</TableHead></TableRow></TableHeader>
                <TableBody>
                  {(summary.data?.staff ?? []).map((s) => (
                    <TableRow key={s.user.id}>
                      <TableCell><p className="font-semibold">{s.user.name}</p><p className="text-xs text-muted-foreground">{s.role}</p></TableCell>
                      <TableCell>{s.presentDays}</TableCell><TableCell>{s.halfDays}</TableCell>
                      <TableCell>{s.absentDays}</TableCell><TableCell>{s.leaveDays}</TableCell>
                      <TableCell>{s.percentage === null ? "No data yet" : `${s.percentage}%`}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function PayrollTab() {
  const [month, setMonth] = React.useState(monthNow());
  const policyQ = useOne<{ paidLeaveDays: number; workingDays: number }>(["payroll-policy"], "/staff/payroll/policy");
  // Policy form: start from the server value; local edits overlay it.
  // (No useEffect sync — that triggers the cascading-render lint rule.)
  const [policyEdit, setPolicyEdit] = React.useState<{ paidLeaveDays: number; workingDays: number } | null>(null);
  const policy = policyEdit ?? policyQ.data ?? { paidLeaveDays: 1, workingDays: 26 };
  const structures = useList<StructureRow>(["staff-structures"], "/staff/payroll/structures");
  const payslips = useList<Payslip>(["payslips", month], `/staff/payroll/payslips?month=${month}`);
  const [editUser, setEditUser] = React.useState<StructureRow | null>(null);
  const [viewSlip, setViewSlip] = React.useState<Payslip | null>(null);
  const [paySlip, setPaySlip] = React.useState<Payslip | null>(null);
  const savePolicy = useApiMutation(
    () => api("/staff/payroll/policy", { method: "PATCH", body: policy }),
    { invalidate: [["payroll-policy"]], success: "Payroll policy saved", onSuccess: () => setPolicyEdit(null) },
  );
  const generate = useApiMutation(
    () => api<{ generated: Payslip[]; skipped: string[] }>("/staff/payroll/generate", { method: "POST", body: { month } }),
    {
      invalidate: [["payslips"]],
      success: "Payslips generated",
      onSuccess: (d) => { if (d.skipped?.length) toast.info(d.skipped.join("; ")); },
    },
  );
  return (
    <div className="space-y-6">
      <div className="grid gap-4 md:grid-cols-3">
        <StatCard label="Payslips this month" value={payslips.data?.length ?? 0} sub={`${month} · generated + paid`} icon={<Wallet className="h-4 w-4" />} />
        <StatCard label="Total net pay" value={inr((payslips.data ?? []).reduce((s, p) => s + p.netPay, 0))} sub="Sum of generated payslips" icon={<Wallet className="h-4 w-4" />} />
        <StatCard label="Paid" value={(payslips.data ?? []).filter((p) => p.status === "PAID").length} sub="Marked paid this month" icon={<Check className="h-4 w-4" />} />
      </div>
      <Card>
        <CardHeader><CardTitle>Payroll policy</CardTitle></CardHeader>
        <CardContent className="flex flex-wrap items-end gap-4">
          <Field label="Paid leave days / month" hint="Leave up to this many days is paid"><Input type="number" min={0} max={31} value={policy.paidLeaveDays} onChange={(e) => setPolicyEdit({ ...policy, paidLeaveDays: Number(e.target.value) })} /></Field>
          <Field label="Working days / month" hint="Per-day rate = base salary ÷ this"><Input type="number" min={1} max={31} value={policy.workingDays} onChange={(e) => setPolicyEdit({ ...policy, workingDays: Number(e.target.value) })} /></Field>
          <Button onClick={() => savePolicy.mutate(undefined as never)} loading={savePolicy.isPending}>Save policy</Button>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>Salary structures</CardTitle>
          <ExportButton path={`/staff/payroll/export?month=${month}`} filename={`payslips-${month}.csv`} />
        </CardHeader>
        <CardContent>
          {structures.isLoading ? <LoadingRows /> : structures.isError ? <ErrorState message={(structures.error as Error)?.message} onRetry={() => structures.refetch()} />
          : (structures.data ?? []).length === 0 ? <EmptyState title="No staff members" description="Invite staff from Members & Staff first." />
          : (
            <Table>
              <TableHeader><TableRow><TableHead>Staff</TableHead><TableHead>Base salary</TableHead><TableHead>Allowances</TableHead><TableHead>Fixed deductions</TableHead><TableHead>Action</TableHead></TableRow></TableHeader>
              <TableBody>
                {(structures.data ?? []).map((s) => (
                  <TableRow key={s.user.id}>
                    <TableCell><p className="font-semibold">{s.user.name}</p><p className="text-xs text-muted-foreground">{s.role}</p></TableCell>
                    <TableCell>{s.structure ? inr(s.structure.baseSalary) : "—"}</TableCell>
                    <TableCell>{s.structure ? inr(s.structure.allowances) : "—"}</TableCell>
                    <TableCell>{s.structure ? inr(s.structure.deductions) : "—"}</TableCell>
                    <TableCell><Button size="sm" variant="outline" onClick={() => setEditUser(s)}>{s.structure ? "Edit salary" : "Set salary"}</Button></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <CardTitle>Payslips</CardTitle>
          <div className="flex items-center gap-2">
            <Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="w-44" />
            <Button onClick={() => generate.mutate(undefined as never)} loading={generate.isPending}>Generate {month}</Button>
          </div>
        </CardHeader>
        <CardContent>
          {payslips.isLoading ? <LoadingRows /> : payslips.isError ? <ErrorState message={(payslips.error as Error)?.message} onRetry={() => payslips.refetch()} />
          : (payslips.data ?? []).length === 0 ? <EmptyState title="No payslips yet" description="Set salary structures, then generate this month's payslips. Staff without a salary structure are listed as skipped." />
          : (
            <Table>
              <TableHeader><TableRow><TableHead>Staff</TableHead><TableHead>Net pay</TableHead><TableHead>Breakdown</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Action</TableHead></TableRow></TableHeader>
              <TableBody>
                {(payslips.data ?? []).map((p) => (
                  <TableRow key={p.id}>
                    <TableCell><p className="font-semibold">{p.user.name}</p><p className="text-xs text-muted-foreground">{p.month}</p></TableCell>
                    <TableCell className="font-semibold">{inr(p.netPay)}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">Gross {inr(p.gross)} − deductions {inr(p.fixedDeductions + p.attendanceDeduction)}</TableCell>
                    <TableCell>{p.status === "PAID" ? <Badge variant="gold">Paid {p.paidMethod ? `· ${p.paidMethod}` : ""}</Badge> : <Badge>Generated</Badge>}</TableCell>
                    <TableCell className="text-right">
                      <Button size="sm" variant="outline" className="mr-2" onClick={() => setViewSlip(p)}>View</Button>
                      {p.status !== "PAID" && <Button size="sm" onClick={() => setPaySlip(p)}>Mark paid</Button>}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <p className="mt-3 text-xs text-muted-foreground">Record-keeping only — no money moves here. Generating again updates a GENERATED payslip (attendance may have changed); a PAID payslip is never rewritten.</p>
        </CardContent>
      </Card>
      {editUser && <SalaryDialog row={editUser} onClose={() => setEditUser(null)} />}
      {viewSlip && <PayslipDialog slip={viewSlip} onClose={() => setViewSlip(null)} />}
      {paySlip && <PayDialog slip={paySlip} onClose={() => setPaySlip(null)} />}
    </div>
  );
}

function SalaryDialog({ row, onClose }: { row: StructureRow; onClose: () => void }) {
  const [form, setForm] = React.useState({
    baseSalary: row.structure?.baseSalary ?? 0,
    allowances: row.structure?.allowances ?? 0,
    deductions: row.structure?.deductions ?? 0,
    note: row.structure?.note ?? "",
  });
  const save = useApiMutation(
    () => api(`/staff/payroll/structures/${row.user.id}`, { method: "PATCH", body: form }),
    { invalidate: [["staff-structures"]], success: "Salary saved", onSuccess: onClose },
  );
  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader><DialogTitle>Salary — {row.user.name}</DialogTitle></DialogHeader>
        <div className="space-y-4">
          <Field label="Base salary (₹ / month)"><Input type="number" min={0} value={form.baseSalary} onChange={(e) => setForm((f) => ({ ...f, baseSalary: Number(e.target.value) }))} /></Field>
          <Field label="Allowances (₹ / month)"><Input type="number" min={0} value={form.allowances} onChange={(e) => setForm((f) => ({ ...f, allowances: Number(e.target.value) }))} /></Field>
          <Field label="Fixed deductions (₹ / month)" hint="PF, advance, etc. — attendance deduction is computed separately"><Input type="number" min={0} value={form.deductions} onChange={(e) => setForm((f) => ({ ...f, deductions: Number(e.target.value) }))} /></Field>
          <Field label="Note"><Input value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} /></Field>
          <p className="text-xs text-muted-foreground">Changing this affects future payslips only — generated payslips keep their snapshot.</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={() => save.mutate(undefined as never)} loading={save.isPending}>Save salary</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PayslipDialog({ slip, onClose }: { slip: Payslip; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>Payslip — {slip.user.name} · {slip.month}</DialogTitle></DialogHeader>
        <div className="space-y-2 text-sm" id="payslip-print">
          <Row k="Base salary" v={inr(slip.baseSalary)} />
          <Row k="Allowances" v={inr(slip.allowances)} />
          <Row k="Gross" v={inr(slip.gross)} bold />
          <Row k="Fixed deductions" v={`− ${inr(slip.fixedDeductions)}`} />
          <Row k="Attendance deduction" v={`− ${inr(slip.attendanceDeduction)}`} hint={`${slip.presentDays} present · ${slip.halfDays} half-day · ${slip.absentDays} absent · ${slip.leaveDays} leave (${slip.paidLeaveDays} paid) · ${slip.unpaidDays} unpaid days × ${inr(slip.perDayRate)}/day`} />
          <Row k="Net pay" v={inr(slip.netPay)} bold />
          <Row k="Status" v={slip.status === "PAID" ? `Paid${slip.paidAt ? ` on ${slip.paidAt.slice(0, 10)}` : ""}${slip.paidMethod ? ` · ${slip.paidMethod}` : ""}` : "Generated — not yet paid"} />
          {slip.paidNote && <Row k="Note" v={slip.paidNote} />}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => window.print()}><Printer /> Print</Button>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Row({ k, v, hint, bold }: { k: string; v: string; hint?: string; bold?: boolean }) {
  return (
    <div className={cn("flex items-baseline justify-between gap-4 border-b pb-2", bold && "font-semibold")}>
      <span>{k}{hint && <span className="block text-xs font-normal text-muted-foreground">{hint}</span>}</span>
      <span>{v}</span>
    </div>
  );
}

function PayDialog({ slip, onClose }: { slip: Payslip; onClose: () => void }) {
  const [method, setMethod] = React.useState("CASH");
  const [note, setNote] = React.useState("");
  const pay = useApiMutation(
    () => api(`/staff/payroll/payslips/${slip.id}/pay`, { method: "PATCH", body: { method, note: note || undefined } }),
    { invalidate: [["payslips"]], success: "Salary marked paid", onSuccess: onClose },
  );
  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader><DialogTitle>Mark salary paid — {slip.user.name}</DialogTitle></DialogHeader>
        <div className="space-y-4">
          <p className="text-sm">Net pay <span className="font-semibold">{inr(slip.netPay)}</span> for {slip.month}. This only records the payment — no money moves through the app.</p>
          <Field label="Payment method">
            <SelectField value={method} onChange={setMethod} options={["CASH", "UPI", "BANK_TRANSFER"].map((m) => ({ value: m, label: m }))} />
          </Field>
          <Field label="Note (optional)"><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Bank transfer ref" /></Field>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button onClick={() => pay.mutate(undefined as never)} loading={pay.isPending}>Mark paid</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MyPayslips() {
  const [month, setMonth] = React.useState(monthNow());
  const slips = useList<Payslip>(["payslips", month], `/staff/payroll/payslips?month=${month}`);
  const [viewSlip, setViewSlip] = React.useState<Payslip | null>(null);
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle>My payslips</CardTitle>
        <Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="w-44" />
      </CardHeader>
      <CardContent>
        {slips.isLoading ? <LoadingRows /> : slips.isError ? <ErrorState message={(slips.error as Error)?.message} onRetry={() => slips.refetch()} />
        : (slips.data ?? []).length === 0 ? <EmptyState title="No payslips yet" description="Your payslips appear here once the institute generates them." />
        : (
          <Table>
            <TableHeader><TableRow><TableHead>Month</TableHead><TableHead>Net pay</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Action</TableHead></TableRow></TableHeader>
            <TableBody>
              {(slips.data ?? []).map((p) => (
                <TableRow key={p.id}>
                  <TableCell className="font-semibold">{p.month}</TableCell>
                  <TableCell>{inr(p.netPay)}</TableCell>
                  <TableCell>{p.status === "PAID" ? <Badge variant="gold">Paid</Badge> : <Badge>Generated</Badge>}</TableCell>
                  <TableCell className="text-right"><Button size="sm" variant="outline" onClick={() => setViewSlip(p)}>View</Button></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
      {viewSlip && <PayslipDialog slip={viewSlip} onClose={() => setViewSlip(null)} />}
    </Card>
  );
}

function MyRecord() {
  const [month, setMonth] = React.useState(monthNow());
  const mine = useOne<{ month: string; user: { name: string }; role: string; presentDays: number; halfDays: number; absentDays: number; leaveDays: number; percentage: number | null; records: { id: string; date: string; status: string; note?: string | null }[] }>(["staff-my", month], `/staff/attendance/my?month=${month}`);
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>My attendance</CardTitle>
          <Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="w-44" />
        </CardHeader>
        <CardContent>
          {mine.isLoading ? <LoadingRows /> : mine.isError ? <ErrorState message={(mine.error as Error)?.message} onRetry={() => mine.refetch()} />
          : (
            <>
              <div className="mb-4 grid gap-3 sm:grid-cols-4">
                <StatCard label="Present" value={mine.data?.presentDays ?? 0} icon={<CalendarCheck className="h-4 w-4" />} />
                <StatCard label="Half days" value={mine.data?.halfDays ?? 0} icon={<CalendarCheck className="h-4 w-4" />} />
                <StatCard label="Absent" value={mine.data?.absentDays ?? 0} icon={<CalendarCheck className="h-4 w-4" />} />
                <StatCard label="Attendance" value={mine.data?.percentage === null || mine.data?.percentage === undefined ? "No data yet" : `${mine.data.percentage}%`} icon={<CalendarCheck className="h-4 w-4" />} />
              </div>
              <Table>
                <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Status</TableHead><TableHead>Note</TableHead></TableRow></TableHeader>
                <TableBody>
                  {(mine.data?.records ?? []).map((r) => (
                    <TableRow key={r.id}>
                      <TableCell>{r.date.slice(0, 10)}</TableCell>
                      <TableCell>{STATUS_LABEL[r.status] ?? r.status}</TableCell>
                      <TableCell>{r.note ?? "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {(mine.data?.records ?? []).length === 0 && <p className="mt-3 text-sm text-muted-foreground">No attendance marked for this month yet.</p>}
            </>
          )}
        </CardContent>
      </Card>
      <MyPayslips />
    </div>
  );
}

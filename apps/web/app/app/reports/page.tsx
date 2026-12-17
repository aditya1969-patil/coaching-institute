"use client";
import * as React from "react";
import {
  Bar, BarChart, CartesianGrid, Line, LineChart,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { CalendarCheck, GraduationCap, IndianRupee, UserCheck, Wallet } from "lucide-react";
import { EmptyState, ErrorState, ExportButton, LoadingCards, PageHeader, StatCard } from "@/components/common";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useOne } from "@/lib/hooks";
import { useRole } from "@/lib/store";
import { inr, titleCase } from "@/lib/utils";

interface MonthAmount { month: string; amount: number }
interface NamedAmount { course?: string; batch?: string; method?: string; amount: number }
interface FeesReport {
  collectedInRange: number; paymentsInRange: number; outstanding: number; totalRemaining: number;
  collectionsByMonth: MonthAmount[]; collectionsByCourse: NamedAmount[];
  collectionsByBatch: NamedAmount[]; collectionsByMethod: NamedAmount[];
  duesAging: { bucket: string; amount: number; count: number }[];
}
interface EnquiriesReport {
  totalInRange: number; converted: number; conversionPercent: number | null;
  admissionsInRange: number;
  admissionsByMonth: { month: string; admissions: number }[];
  byStatus: { status: string; count: number }[];
  bySource: { source: string; total: number; converted: number; conversionPercent: number | null }[];
}
interface StrengthReport {
  totalStudents: number; unassigned: number;
  byCourse: { course: string; students: number }[];
  byBatch: { batch: string; course: string; students: number }[];
}
interface AcademicsReport {
  attendance: {
    percent: number | null; total: number; present: number;
    byBatch: { batch: string; total: number; present: number; percent: number | null }[];
    byMonth: { month: string; percent: number | null; total: number }[];
    lowestStudents: { student: string; percent: number | null }[];
  };
  tests: {
    byBatch: { batch: string; attempts: number; averagePercent: number }[];
    topStudents: { student: string; averagePercent: number }[];
    bottomStudents: { student: string; averagePercent: number }[];
  };
  homework: {
    submitted: number; expected: number; completionPercent: number | null; graded: number;
    byBatch: { batch: string; assigned: number; expected: number; submitted: number; completionPercent: number | null }[];
  };
}
interface ReportPayload {
  range?: { from: string; to: string };
  fees?: FeesReport; enquiries?: EnquiriesReport;
  strength?: StrengthReport; academics?: AcademicsReport;
}

function Section({ title, exportType, exportName, range, children }: {
  title: string; exportType?: string; exportName?: string;
  range: string; children: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle>{title}</CardTitle>
        {exportType ? (
          <ExportButton path={`/reports/export?type=${exportType}${range}`} filename={exportName ?? "report.csv"} label="CSV" />
        ) : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function SimpleTable({ head, rows, empty }: { head: string[]; rows: React.ReactNode[][]; empty: string }) {
  if (!rows.length) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <Table>
      <TableHeader><TableRow>{head.map((h) => <TableHead key={h}>{h}</TableHead>)}</TableRow></TableHeader>
      <TableBody>
        {rows.map((r, i) => (
          <TableRow key={i}>{r.map((c, j) => <TableCell key={j}>{c}</TableCell>)}</TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

const pct = (v: unknown) => (v === null || v === undefined ? "No data yet" : `${v}%`);

export default function ReportsPage() {
  const role = useRole();
  const [from, setFrom] = React.useState("");
  const [to, setTo] = React.useState("");
  const params = new URLSearchParams({
    ...(from ? { from } : {}), ...(to ? { to } : {}),
  }).toString();
  const range = params ? `&${params}` : "";
  const report = useOne<ReportPayload>(["reports", "full", from, to], `/reports/full${params ? `?${params}` : ""}`);
  const r = report.data ?? {};
  const fees = r.fees;
  const enq = r.enquiries;
  const strength = r.strength;
  const acad = r.academics;
  const description =
    role === "TEACHER" ? "Attendance, tests and homework for your batches."
    : role === "RECEPTIONIST" ? "Fee collections, dues, enquiries and student strength."
    : "Collections, dues, admissions, attendance and academics.";

  return (
    <div>
      <PageHeader title="Reports" description={description} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="text-sm text-muted-foreground">From</label>
        <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-40" aria-label="Report from date" />
        <label className="text-sm text-muted-foreground">To</label>
        <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="w-40" aria-label="Report to date" />
        {r.range ? (
          <span className="text-sm text-muted-foreground">
            Showing {r.range.from} to {r.range.to} (dues &amp; strength are as of today)
          </span>
        ) : null}
      </div>
      {report.isLoading ? <LoadingCards />
      : report.isError ? <ErrorState message={(report.error as Error)?.message} onRetry={() => report.refetch()} />
      : !fees && !enq && !acad && !strength ? (
        <EmptyState title="No reports available" description="Reports appear here as institute data grows." />
      ) : (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {strength ? <StatCard label="Students" value={strength.totalStudents ?? "—"} icon={<GraduationCap />} sub={strength.unassigned ? `${strength.unassigned} without a batch` : undefined} /> : null}
            {fees ? <StatCard label="Collected (range)" value={inr(fees.collectedInRange)} icon={<IndianRupee />} sub={`${fees.paymentsInRange} payments`} /> : null}
            {fees ? <StatCard label="Outstanding dues" value={inr(fees.outstanding)} icon={<Wallet />} sub={`${inr(fees.totalRemaining)} total remaining incl. future`} /> : null}
            {enq ? <StatCard label="Admissions (range)" value={enq.admissionsInRange ?? "—"} icon={<UserCheck />} sub={enq.conversionPercent !== null && enq.conversionPercent !== undefined ? `${enq.conversionPercent}% enquiry conversion` : undefined} /> : null}
            {acad ? <StatCard label="Attendance (range)" value={pct(acad.attendance.percent)} icon={<CalendarCheck />} sub={acad.attendance.total ? `${acad.attendance.present} of ${acad.attendance.total} present` : undefined} /> : null}
          </div>

          {fees ? (
            <div className="grid gap-4 lg:grid-cols-2">
              <Section title="Fee collections by month" exportType="report-fees-monthly" exportName="fees-by-month.csv" range={range}>
                {fees.collectionsByMonth.some((c) => c.amount > 0) ? (
                  <div className="h-64"><ResponsiveContainer width="100%" height="100%">
                    <BarChart data={fees.collectionsByMonth}>
                      <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                      <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                      <YAxis tick={{ fontSize: 12 }} tickFormatter={(v: number) => `₹${v / 1000}k`} />
                      <Tooltip formatter={(v) => inr(Number(v))} />
                      <Bar dataKey="amount" fill="#4338CA" radius={[6, 6, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer></div>
                ) : <p className="text-sm text-muted-foreground">No collections in this range yet.</p>}
              </Section>
              <Section title="Dues aging (as of today)" exportType="report-dues-aging" exportName="dues-aging.csv" range={range}>
                <SimpleTable head={["Bucket", "Amount", "Installments"]}
                  rows={fees.duesAging.map((d) => [d.bucket, inr(d.amount), d.count])}
                  empty="No dues data yet." />
              </Section>
              <Section title="Collections by course" exportType="report-fees-course" exportName="fees-by-course.csv" range={range}>
                <SimpleTable head={["Course", "Collected"]}
                  rows={fees.collectionsByCourse.map((c) => [c.course, inr(c.amount)])}
                  empty="No collections in this range yet." />
              </Section>
              <Section title="Collections by batch" exportType="report-fees-batch" exportName="fees-by-batch.csv" range={range}>
                <SimpleTable head={["Batch", "Collected"]}
                  rows={fees.collectionsByBatch.map((c) => [c.batch, inr(c.amount)])}
                  empty="No collections in this range yet." />
                {fees.collectionsByMethod.length ? (
                  <p className="mt-3 text-sm text-muted-foreground">
                    By method: {fees.collectionsByMethod.map((m) => `${titleCase(m.method)} ${inr(m.amount)}`).join(" · ")}
                  </p>
                ) : null}
              </Section>
            </div>
          ) : null}

          {enq ? (
            <div className="grid gap-4 lg:grid-cols-2">
              <Section title="Admissions by month" exportType="report-admissions-monthly" exportName="admissions-by-month.csv" range={range}>
                {enq.admissionsByMonth.some((c) => c.admissions > 0) ? (
                  <div className="h-64"><ResponsiveContainer width="100%" height="100%">
                    <LineChart data={enq.admissionsByMonth}>
                      <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                      <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                      <YAxis tick={{ fontSize: 12 }} allowDecimals={false} />
                      <Tooltip />
                      <Line type="monotone" dataKey="admissions" stroke="#D97706" strokeWidth={3} dot={{ fill: "#D97706" }} />
                    </LineChart>
                  </ResponsiveContainer></div>
                ) : <p className="text-sm text-muted-foreground">No admissions in this range yet.</p>}
                <p className="mt-3 text-sm text-muted-foreground">
                  Enquiries: {enq.totalInRange} · Converted: {enq.converted}
                  {enq.byStatus.length ? ` · ${enq.byStatus.map((s) => `${titleCase(s.status)} ${s.count}`).join(" · ")}` : ""}
                </p>
              </Section>
              <Section title="Enquiries by source" exportType="report-enquiries-source" exportName="enquiries-by-source.csv" range={range}>
                <SimpleTable head={["Source", "Enquiries", "Converted", "Conversion"]}
                  rows={enq.bySource.map((s) => [titleCase(s.source), s.total, s.converted, pct(s.conversionPercent)])}
                  empty="No enquiries in this range yet." />
              </Section>
            </div>
          ) : null}

          {strength ? (
            <Section title="Student strength by batch (as of today)" exportType="report-strength-batch" exportName="strength-by-batch.csv" range={range}>
              <SimpleTable head={["Batch", "Course", "Students"]}
                rows={strength.byBatch.map((b) => [b.batch, b.course, b.students])}
                empty="No batches yet." />
              {strength.byCourse.length ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  By course: {strength.byCourse.map((c) => `${c.course} ${c.students}`).join(" · ")}
                </p>
              ) : null}
            </Section>
          ) : null}

          {acad ? (
            <div className="grid gap-4 lg:grid-cols-2">
              <Section title="Attendance by batch" exportType="report-attendance-batch" exportName="attendance-by-batch.csv" range={range}>
                <SimpleTable head={["Batch", "Present", "Total", "Attendance"]}
                  rows={acad.attendance.byBatch.map((b) => [b.batch, b.present, b.total, pct(b.percent)])}
                  empty="No attendance marked in this range yet." />
              </Section>
              <Section title="Attendance trend by month" exportType="report-attendance-monthly" exportName="attendance-by-month.csv" range={range}>
                {acad.attendance.byMonth.some((m) => m.total > 0) ? (
                  <div className="h-64"><ResponsiveContainer width="100%" height="100%">
                    <LineChart data={acad.attendance.byMonth}>
                      <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                      <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                      <YAxis tick={{ fontSize: 12 }} domain={[0, 100]} tickFormatter={(v: number) => `${v}%`} />
                      <Tooltip formatter={(v) => (v === null ? "No data" : `${v}%`)} />
                      <Line type="monotone" dataKey="percent" stroke="#4338CA" strokeWidth={3} connectNulls={false} dot={{ fill: "#4338CA" }} />
                    </LineChart>
                  </ResponsiveContainer></div>
                ) : <p className="text-sm text-muted-foreground">No attendance marked in this range yet.</p>}
                {acad.attendance.lowestStudents.length ? (
                  <p className="mt-3 text-sm text-muted-foreground">
                    Lowest attendance: {acad.attendance.lowestStudents.slice(0, 5)
                      .map((s) => `${s.student} ${pct(s.percent)}`).join(" · ")}
                  </p>
                ) : null}
              </Section>
              <Section title="Test performance by batch" exportType="report-tests-batch" exportName="tests-by-batch.csv" range={range}>
                <SimpleTable head={["Batch", "Attempts", "Average"]}
                  rows={acad.tests.byBatch.map((b) => [b.batch, b.attempts, pct(b.averagePercent)])}
                  empty="No submitted tests in this range yet." />
                {acad.tests.topStudents.length ? (
                  <p className="mt-3 text-sm text-muted-foreground">
                    Top: {acad.tests.topStudents.map((s) => `${s.student} ${s.averagePercent}%`).join(" · ")}
                    <br />
                    Needs support: {acad.tests.bottomStudents.map((s) => `${s.student} ${s.averagePercent}%`).join(" · ")}
                  </p>
                ) : null}
              </Section>
              <Section title="Homework completion by batch" exportType="report-homework-batch" exportName="homework-by-batch.csv" range={range}>
                <SimpleTable head={["Batch", "Assigned", "Submitted", "Expected", "Completion"]}
                  rows={acad.homework.byBatch.map((b) => [b.batch, b.assigned, b.submitted, b.expected, pct(b.completionPercent)])}
                  empty="No homework assigned in this range yet." />
                <p className="mt-3 text-sm text-muted-foreground">
                  Overall: {acad.homework.submitted} of {acad.homework.expected} expected submissions
                  ({pct(acad.homework.completionPercent)}), {acad.homework.graded} graded.
                </p>
              </Section>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

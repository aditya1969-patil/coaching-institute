"use client";
import * as React from "react";
import { toast } from "sonner";
import {
  Bar, BarChart, CartesianGrid, Cell, Line, LineChart, Pie, PieChart,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { CalendarCheck, Download, GraduationCap, IndianRupee, UserCheck, Wallet } from "lucide-react";
import { EmptyState, ErrorState, LoadingCards, PageHeader, StatCard } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api, ApiError, asList } from "@/lib/api";
import { useOne } from "@/lib/hooks";
import { inr } from "@/lib/utils";

type Rec = { [k: string]: unknown };
const num = (v: unknown) => Number(v ?? 0) || 0;
const str = (v: unknown) => (typeof v === "string" ? v : "");

async function downloadCsv(type: "fees" | "students" | "attendance") {
  try {
    const blob = await api<Blob>(`/reports/export?type=${type}`, { raw: true });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${type}-report.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success(`${type} report downloaded`);
  } catch (e) {
    toast.error(e instanceof ApiError ? e.message : "Export failed");
  }
}

export default function ReportsPage() {
  const overview = useOne<Rec>(["reports", "overview"], "/reports/overview");
  const o = overview.data ?? {};
  const collections = asList<Rec>(o.collectionsByMonth ?? o.monthlyCollections ?? []).map((c) => ({
    month: str(c.month ?? c.label), amount: num(c.amount ?? c.total ?? c.collected),
  }));
  const admissions = asList<Rec>(o.admissionsByMonth ?? []).map((c) => ({
    month: str(c.month ?? c.label), admissions: num(c.count ?? c.admissions),
  }));
  const enquiryFunnel = asList<Rec>(o.enquiriesByStatus ?? []).map((c) => ({
    status: str(c.status ?? c.label), count: num(c.count),
  }));
  const feeSplit = [
    { name: "Collected", value: num(o.totalCollected ?? o.collections) },
    { name: "Outstanding", value: num(o.totalDues ?? o.dues) },
  ].filter((x) => x.value > 0);
  const hasCharts = collections.length + admissions.length + enquiryFunnel.length + feeSplit.length > 0;

  return (
    <div>
      <PageHeader title="Reports" description="Collections, dues, admissions and attendance — Owner/Admin only."
        action={
          <>
            <Button variant="outline" onClick={() => downloadCsv("fees")}><Download /> Fees CSV</Button>
            <Button variant="outline" onClick={() => downloadCsv("students")}><Download /> Students CSV</Button>
            <Button variant="outline" onClick={() => downloadCsv("attendance")}><Download /> Attendance CSV</Button>
          </>
        } />
      {overview.isLoading ? <LoadingCards />
      : overview.isError ? <ErrorState message={(overview.error as Error)?.message} onRetry={() => overview.refetch()} />
      : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <StatCard label="Students" value={num(o.totalStudents ?? o.students) || "—"} icon={<GraduationCap />} />
            <StatCard label="Collected" value={inr(num(o.totalCollected ?? o.collections))} icon={<IndianRupee />} />
            <StatCard label="Outstanding dues" value={inr(num(o.totalDues ?? o.dues))} icon={<Wallet />} sub={o.totalRemaining !== undefined ? `${inr(num(o.totalRemaining))} total remaining incl. future` : undefined} />
            <StatCard label="Admissions" value={num(o.totalAdmissions ?? o.admissions) || "—"} icon={<UserCheck />} />
            <StatCard label="Attendance" value={o.attendancePercent !== undefined && o.attendancePercent !== null ? `${num(o.attendancePercent).toFixed(0)}%` : "No data yet"} icon={<CalendarCheck />} />
          </div>

          {!hasCharts ? (
            <div className="mt-6"><EmptyState title="Charts will appear as data grows" description="Collections, admissions and enquiry funnel charts populate from live institute data." /></div>
          ) : (
            <div className="mt-6 grid gap-4 lg:grid-cols-2">
              {collections.length > 0 ? (
                <Card><CardHeader><CardTitle>Fee collections by month</CardTitle></CardHeader><CardContent>
                  <div className="h-72"><ResponsiveContainer width="100%" height="100%">
                    <BarChart data={collections}>
                      <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                      <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                      <YAxis tick={{ fontSize: 12 }} tickFormatter={(v: number) => `₹${v / 1000}k`} />
                      <Tooltip formatter={(v) => inr(Number(v))} />
                      <Bar dataKey="amount" fill="#4338CA" radius={[6, 6, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer></div>
                </CardContent></Card>
              ) : null}
              {admissions.length > 0 ? (
                <Card><CardHeader><CardTitle>Admissions trend</CardTitle></CardHeader><CardContent>
                  <div className="h-72"><ResponsiveContainer width="100%" height="100%">
                    <LineChart data={admissions}>
                      <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                      <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                      <YAxis tick={{ fontSize: 12 }} allowDecimals={false} />
                      <Tooltip />
                      <Line type="monotone" dataKey="admissions" stroke="#D97706" strokeWidth={3} dot={{ fill: "#D97706" }} />
                    </LineChart>
                  </ResponsiveContainer></div>
                </CardContent></Card>
              ) : null}
              {feeSplit.length > 0 ? (
                <Card><CardHeader><CardTitle>Collected vs due</CardTitle></CardHeader><CardContent>
                  <div className="h-72"><ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={feeSplit} dataKey="value" nameKey="name" innerRadius={65} outerRadius={100} paddingAngle={3} label>
                        <Cell fill="#4338CA" /><Cell fill="#D97706" />
                      </Pie>
                      <Tooltip formatter={(v) => inr(Number(v))} />
                    </PieChart>
                  </ResponsiveContainer></div>
                </CardContent></Card>
              ) : null}
              {enquiryFunnel.length > 0 ? (
                <Card><CardHeader><CardTitle>Enquiry funnel</CardTitle></CardHeader><CardContent>
                  <div className="h-72"><ResponsiveContainer width="100%" height="100%">
                    <BarChart data={enquiryFunnel} layout="vertical">
                      <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                      <XAxis type="number" tick={{ fontSize: 12 }} allowDecimals={false} />
                      <YAxis type="category" dataKey="status" tick={{ fontSize: 12 }} width={110} />
                      <Tooltip />
                      <Bar dataKey="count" fill="#818CF8" radius={[0, 6, 6, 0]} />
                    </BarChart>
                  </ResponsiveContainer></div>
                </CardContent></Card>
              ) : null}
            </div>
          )}
        </>
      )}
    </div>
  );
}

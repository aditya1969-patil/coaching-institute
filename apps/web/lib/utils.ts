import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * ONE institute timezone for every calendar-day decision (PR6 item 7).
 * Must stay in sync with INSTITUTE_TIME_ZONE in packages/shared — the web
 * app does not depend on the shared package, so the constant is mirrored.
 * All display formatting and "today" derivations use it, never the
 * viewer's device timezone, so dashboard/timetable/attendance agree.
 */
export const INSTITUTE_TIME_ZONE = "Asia/Kolkata";

const instituteParts = new Intl.DateTimeFormat("en-CA", {
  timeZone: INSTITUTE_TIME_ZONE,
  year: "numeric", month: "2-digit", day: "2-digit",
});

/** Institute calendar date (YYYY-MM-DD) containing instant `d`. */
export function instituteCalendarDate(d: Date = new Date()): string {
  const parts = Object.fromEntries(
    instituteParts.formatToParts(d).map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Day of week (0=Sunday) in the institute timezone. */
export function instituteDayOfWeek(d: Date = new Date()): number {
  const [y, m, day] = instituteCalendarDate(d).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, day)).getUTCDay();
}

export const inr = (n: number | string | null | undefined) =>
  "₹" + Number(n ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 0 });

export const fmtDate = (d?: string | null) =>
  d ? new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: INSTITUTE_TIME_ZONE }) : "—";

export const fmtDateTime = (d?: string | null) =>
  d ? new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: INSTITUTE_TIME_ZONE }) : "—";

export const initials = (name?: string | null) =>
  (name ?? "?").split(" ").map((s) => s[0]).slice(0, 2).join("").toUpperCase();

const ACRONYMS = new Set(["UPI", "NEFT", "RTGS", "IMPS", "EMI", "GST", "PDF", "SMS", "OTP", "ID"]);
export const titleCase = (s?: string | null) =>
  (s ?? "")
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    // "Upi" -> "UPI" (PR7 wording sweep): known acronyms stay uppercase.
    .replace(/\b[A-Za-z]+\b/g, (w) => (ACRONYMS.has(w.toUpperCase()) ? w.toUpperCase() : w));

/** "Room 101" stays "Room 101"; bare "101" becomes "Room 101" (never "Room Room 101"). */
export const roomLabel = (room?: string | null) =>
  !room ? "" : /^room\b/i.test(room.trim()) ? room.trim() : `Room ${room.trim()}`;

/**
 * First meaningful name token for greetings: skips honorifics so
 * "Mr. Sharma" greets "Sharma", not "Mr." (PR7 wording sweep).
 */
export const greetingName = (name?: string | null) => {
  const tokens = (name ?? "").trim().split(/\s+/).filter(Boolean);
  const honorifics = new Set(["mr", "mrs", "ms", "miss", "dr", "shri", "smt", "prof"]);
  const first = tokens.find((tok) => !honorifics.has(tok.toLowerCase().replace(/\.$/, "")));
  return first ?? "there";
};

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const DAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

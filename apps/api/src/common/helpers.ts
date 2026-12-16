import { createHash, createHmac, randomBytes } from 'crypto';
import { requireSecret } from './env';

export const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
/**
 * Refresh tokens are stored as HMAC-SHA256 keyed by JWT_REFRESH_SECRET, so a
 * DB leak alone cannot be used to verify refresh tokens, and rotating the
 * secret revokes every refresh token. (Pre-fix plain-sha256 rows simply stop
 * matching: those sessions must log in again once.)
 */
export const refreshTokenHash = (v: string) =>
  createHmac('sha256', requireSecret('JWT_REFRESH_SECRET')).update(v).digest('hex');
export const randomToken = () => randomBytes(32).toString('hex');
export const slugify = (v: string) =>
  v.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'institute';
export const overlaps = (aStart: string, aEnd: string, bStart: string, bEnd: string) =>
  aStart < bEnd && bStart < aEnd;
export const receiptNo = () =>
  `RCPT-${new Date().getFullYear()}-${randomBytes(4).toString('hex').toUpperCase()}`;
export const certificateNo = () => `CERT-${randomBytes(5).toString('hex').toUpperCase()}`;
export function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return '';
  const headers = Object.keys(rows[0]);
  const esc = (v: unknown) => {
    let s = String(v ?? '');
    // CSV/formula injection (INJ-08): a cell starting with = + - @ (or tab/CR
    // before one) is executed as a formula by Excel/Sheets. Prefix with an
    // apostrophe so it renders as text.
    if (/^[\t\r]*[=+\-@]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  return [headers.join(','), ...rows.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\n');
}

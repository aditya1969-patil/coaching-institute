import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from './realtime.gateway';
import { PushService } from './push.service';

@Injectable()
export class NotificationsService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private push: PushService,
  ) {}
  async notify(userIds: string[], instituteId: string | null, title: string, body?: string, link?: string, type = 'INFO') {
    const unique = [...new Set(userIds.filter(Boolean))];
    const created = [];
    for (const userId of unique) {
      const n = await this.prisma.notification.create({
        data: { userId, instituteId, title, body, link, type },
      });
      created.push(n);
      this.realtime.notifyUser(userId, n);
      void this.push.sendToUser(userId, title, body ?? '', link);
    }
    return created;
  }
  async notifyRoles(instituteId: string, roles: string[], title: string, body?: string, link?: string, type = 'INFO') {
    const members = await this.prisma.membership.findMany({
      where: { instituteId, status: 'ACTIVE', role: { in: roles as any } },
      select: { userId: true },
    });
    return this.notify(members.map((m) => m.userId), instituteId, title, body, link, type);
  }
  async parentsOf(instituteId: string, childId: string): Promise<string[]> {
    const links = await this.prisma.parentChild.findMany({
      where: { instituteId, childId, status: 'ACTIVE' },
    });
    return links.map((l) => l.parentId);
  }
}

@Injectable()
export class AuditService {
  constructor(private prisma: PrismaService) {}
  async log(instituteId: string | null, actorId: string | null, action: string, resource: string, resourceId?: string, metadata?: any) {
    try {
      const clean = sanitizeAuditMetadata(metadata);
      await this.prisma.auditLog.create({
        data: {
          instituteId, actorId, action, resource, resourceId,
          // Every entry carries a human-readable summary so the audit page
          // never shows a bare "—" (PR7 features chunk 2). Callers may pass
          // metadata.summary explicitly; otherwise one is derived here.
          metadata: { ...(clean ?? {}), summary: clean?.summary ?? auditSummary(action, resource, clean) },
        },
      });
    } catch {
      /* audit must never break the mutation */
    }
  }
}

const SECRET_KEY = /pass(word)?|token|secret|otp|hash|credential|api[_-]?key|authorization|cookie/i;

/** Strip secret-looking keys (recursively) before anything reaches the log. */
export function sanitizeAuditMetadata(value: any): any {
  if (Array.isArray(value)) return value.map(sanitizeAuditMetadata);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY.test(k)) continue;
      out[k] = sanitizeAuditMetadata(v);
    }
    return out;
  }
  return value;
}

const ACTION_VERB: Record<string, string> = {
  CREATE: 'Created', UPDATE: 'Updated', DELETE: 'Deleted', ADMIT: 'Admitted',
  CONVERT: 'Converted enquiry to admission', INVITE: 'Invited', COLLECT: 'Collected fees',
  ADJUST: 'Adjusted installment', REMIND: 'Sent fee reminder', TRANSFER: 'Transferred student',
  DEACTIVATE: 'Deactivated', REACTIVATE: 'Reactivated', REVOKE: 'Revoked certificate',
  GRADE: 'Graded submission', MARK: 'Marked attendance', OFFLINE_MARKS: 'Entered offline marks',
  UPGRADE: 'Upgraded plan', SUPER_ADMIN_UPDATE: 'Super Admin updated institute',
  PARENT_LINK_ACCEPT: 'Parent accepted child link', PARENT_LINK_DECLINE: 'Parent declined child link',
  DISCOUNT_REQUEST: 'Requested discount', DISCOUNT_APPROVED: 'Approved discount',
  DISCOUNT_REJECTED: 'Rejected discount', WAIVE_LATE_FEE: 'Waived late fee',
  FOLLOW_UP: 'Logged enquiry follow-up', LOGIN: 'Logged in', LOGOUT: 'Logged out',
  PASSWORD_CHANGE: 'Changed password', PASSWORD_RESET: 'Reset password',
};

const inr = (n: unknown) => `₹${Number(n).toLocaleString('en-IN')}`;

/**
 * Readable one-line detail for an audit entry, derived from action +
 * resource + metadata. Used at write time (stored as metadata.summary)
 * and at read time for rows written before summaries existed, so old
 * entries stop showing "—" too.
 */
export function auditSummary(action: string, resource: string, metadata?: any): string {
  const m = metadata && typeof metadata === 'object' ? metadata : {};
  if (typeof m.summary === 'string' && m.summary.trim()) return m.summary.trim();
  const act = action || 'UPDATE';
  const verb = ACTION_VERB[act] ?? act.replace(/_/g, ' ').toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());
  const parts: string[] = [verb];
  const label = m.name ?? m.title ?? m.studentName ?? m.email;
  if (label) parts.push(`“${label}”`);
  else if (!ACTION_VERB[act] && resource) parts.push(resource);
  if (m.role) parts.push(`as ${String(m.role).toLowerCase()}`);
  if (m.amount !== undefined && m.amount !== null) parts.push(inr(m.amount));
  if (m.receiptNo) parts.push(`receipt ${m.receiptNo}`);
  if (m.fromBatch || m.toBatch) parts.push(`${m.fromBatch ?? '?'} → ${m.toBatch ?? '?'}`);
  if (m.before && m.after && typeof m.before === 'object' && typeof m.after === 'object') {
    const changes = Object.keys(m.after)
      .filter((k) => JSON.stringify(m.before[k]) !== JSON.stringify(m.after[k]))
      .map((k) => `${k}: ${m.before[k] ?? '—'} → ${m.after[k] ?? '—'}`);
    if (changes.length) parts.push(`(${changes.join(', ')})`);
  } else if (Array.isArray(m.changedFields) && m.changedFields.length) {
    parts.push(`(${m.changedFields.join(', ')})`);
  }
  if (m.count !== undefined && m.count !== null) parts.push(`for ${m.count} students`);
  if (m.score !== undefined && m.score !== null) parts.push(`score ${m.score}`);
  if (m.plan) parts.push(`plan ${m.plan}`);
  if (m.status && action === 'SUPER_ADMIN_UPDATE') parts.push(`status ${m.status}`);
  if (m.reason) parts.push(`— ${m.reason}`);
  return parts.join(' ');
}

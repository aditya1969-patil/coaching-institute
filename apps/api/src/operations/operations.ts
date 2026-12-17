import {
  BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException,
  Get, HttpException, HttpStatus, Injectable, NotFoundException, Param, Patch, Post,
  Query, Req, Res, UnauthorizedException, UploadedFile, UseGuards, UseInterceptors,
  Headers,
} from '@nestjs/common';
import multer, { memoryStorage } from 'multer';
import { Observable } from 'rxjs';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Transform } from 'class-transformer';
import { IsEnum, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { createHmac, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { v2 as cloudinary } from 'cloudinary';
import { attendancePercentage, feeDayStart, feeDueCutoff, instituteCalendarDate, InstituteStatus, Plan, Role } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser, NoTenant, Public, RequestUser, Roles, Tenant, TenantContext } from '../common/decorators';
import { SuperAdminGuard } from '../common/guards';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService } from '../core/notifications.service';

const Trim = () =>
  Transform(({ value }: any) => (typeof value === 'string' ? value.trim() : value));
const PHONE_RE = /^\+?[0-9][0-9\s-]{6,14}$/;
export function assertPhone(phone?: string) {
  if (!phone) return;
  const digits = phone.replace(/\D/g, '');
  if (!PHONE_RE.test(phone) || digits.length < 7 || digits.length > 15) {
    throw new BadRequestException('phone must be a valid phone number');
  }
}
function page(limit?: string, offset?: string, def = 100, max = 100) {
  const l = limit === undefined ? def : Number(limit);
  const o = offset === undefined ? 0 : Number(offset);
  if (!Number.isInteger(l) || l < 1 || !Number.isInteger(o) || o < 0) {
    throw new BadRequestException('limit/offset must be positive integers');
  }
  return { take: Math.min(l, max), skip: Math.min(o, 100_000) };
}

export class VisitorDto {
  @IsOptional() @Trim() @IsString() @MaxLength(200) name?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(500) purpose?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(200) whomToMeet?: string;
  @IsOptional() @IsString() @MaxLength(64) checkedOutAt?: string;
}
export class PushSubscribeDto {
  @IsObject() subscription!: { endpoint: string; keys: Record<string, string> };
  @IsOptional() @Trim() @IsString() @MaxLength(64) instituteId?: string;
}
export class SuperAdminInstituteDto {
  @IsOptional() @IsEnum(Plan) plan?: Plan;
  @IsOptional() @IsEnum(InstituteStatus) status?: InstituteStatus;
}

@Injectable()
export class OperationsService {
  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
    private audit: AuditService,
  ) {}

  // Visitors
  visitors(t: TenantContext, limit?: string, offset?: string) {
    return this.prisma.visitor.findMany({
      where: { instituteId: t.instituteId },
      orderBy: { checkedInAt: 'desc' },
      ...page(limit, offset, 200),
    });
  }
  async createVisitor(t: TenantContext, user: RequestUser, dto: VisitorDto) {
    if (!dto.name) throw new BadRequestException('name is required');
    assertPhone(dto.phone);
    const v = await this.prisma.visitor.create({
      data: { instituteId: t.instituteId, name: dto.name, phone: dto.phone || null, purpose: dto.purpose, whomToMeet: dto.whomToMeet },
    });
    this.realtime.changed(t.instituteId, 'visitors', 'created', v.id);
    await this.audit.log(t.instituteId, user.id, 'CREATE', 'visitor', v.id);
    return v;
  }
  async updateVisitor(t: TenantContext, id: string, dto: VisitorDto) {
    const v = await this.prisma.visitor.findFirst({ where: { id, instituteId: t.instituteId } });
    if (!v) throw new NotFoundException('Visitor not found');
    if (dto.name !== undefined && !dto.name) throw new BadRequestException('name must not be empty');
    assertPhone(dto.phone);
    // FORM-17: checkout must be a sane date — not in the future (2099),
    // not before check-in, not absurdly after it.
    const checkedOutAt = dto.checkedOutAt ? new Date(dto.checkedOutAt) : new Date();
    if (Number.isNaN(checkedOutAt.getTime())) throw new BadRequestException('Invalid checkedOutAt');
    if (checkedOutAt.getTime() > Date.now() + 5 * 60_000) {
      throw new BadRequestException('checkedOutAt cannot be in the future');
    }
    if (checkedOutAt.getTime() < v.checkedInAt.getTime()) {
      throw new BadRequestException('checkedOutAt cannot be before check-in');
    }
    if (checkedOutAt.getTime() > v.checkedInAt.getTime() + 30 * 24 * 3600 * 1000) {
      throw new BadRequestException('checkedOutAt is too far after check-in');
    }
    const updated = await this.prisma.visitor.update({
      where: { id },
      data: {
        name: dto.name, phone: dto.phone, purpose: dto.purpose, whomToMeet: dto.whomToMeet,
        checkedOutAt,
      },
    });
    this.realtime.changed(t.instituteId, 'visitors', 'updated', id);
    return updated;
  }

  // Notifications
  async notifications(instituteId: string | null, user: RequestUser, limit?: string, offset?: string) {
    const where = {
      userId: user.id,
      ...(instituteId ? { OR: [{ instituteId }, { instituteId: null }] } : {}),
    };
    const [rows, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, ...page(limit, offset) }),
      this.prisma.notification.count({ where: { ...where, isRead: false } }),
    ]);
    return { notifications: rows, unreadCount };
  }
  async markRead(instituteId: string | null, user: RequestUser, id: string) {
    const n = await this.prisma.notification.findFirst({ where: { id, userId: user.id } });
    if (!n) throw new NotFoundException('Notification not found');
    const updated = await this.prisma.notification.update({ where: { id }, data: { isRead: true } });
    if (instituteId) this.realtime.changed(instituteId, 'notifications', 'updated', id);
    return updated;
  }
  async markAllRead(instituteId: string | null, user: RequestUser) {
    await this.prisma.notification.updateMany({
      where: {
        userId: user.id, isRead: false,
        ...(instituteId ? { OR: [{ instituteId }, { instituteId: null }] } : {}),
      },
      data: { isRead: true },
    });
    if (instituteId) this.realtime.changed(instituteId, 'notifications', 'updated');
    return { message: 'All notifications marked read' };
  }

  // Reports (receptionist blocked at route level). PERF-03: every figure is
  // aggregated in the DB — no loading all payments/installments/attendance.
  async overview(t: TenantContext) {
    const now = new Date();
    // Month boundaries in the institute timezone (PR6 item 7), not server
    // local time: IST midnight is 18:30 UTC the previous day.
    const [iy, im] = instituteCalendarDate(now).split('-').map(Number);
    const IST_OFFSET_MS = 5.5 * 3600 * 1000;
    const monthStart = new Date(Date.UTC(iy, im - 1, 1) - IST_OFFSET_MS);
    const sixMonthsAgo = new Date(Date.UTC(iy, im - 6, 1) - IST_OFFSET_MS);
    const [
      totalAgg, monthAgg, monthlyRows, duesRows,
      students, teachers, batches, enquiries, attendanceGrouped, recentAdmissions,
    ] = await Promise.all([
      this.prisma.payment.aggregate({ where: { instituteId: t.instituteId }, _sum: { amount: true } }),
      this.prisma.payment.aggregate({
        where: { instituteId: t.instituteId, createdAt: { gte: monthStart } },
        _sum: { amount: true },
      }),
      this.prisma.$queryRaw<{ month: string; total: bigint }[]>`
        SELECT to_char("createdAt" AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS "month", SUM("amount") AS "total"
        FROM "Payment"
        WHERE "instituteId" = ${t.instituteId} AND "createdAt" >= ${sixMonthsAgo}
        GROUP BY 1 ORDER BY 1`,
      // Outstanding dues = balances due today or earlier only; future
      // installments count towards totalRemaining, never towards dues.
      // Overdue = balance > 0 and due date strictly before today (derived,
      // not the stale stored status).
      this.prisma.$queryRaw<{ dues: bigint | null; totalRemaining: bigint | null; overdue: bigint }[]>`
        SELECT
          SUM(CASE WHEN "dueDate" < ${feeDueCutoff(now)}
                   THEN GREATEST("amount" - "paidAmount", 0) ELSE 0 END) AS "dues",
          SUM(GREATEST("amount" - "paidAmount", 0)) AS "totalRemaining",
          COUNT(CASE WHEN "dueDate" < ${feeDayStart(now)} AND "amount" > "paidAmount"
                     THEN 1 END) AS "overdue"
        FROM "FeeInstallment"
        WHERE "instituteId" = ${t.instituteId} AND "status"::text NOT IN ('PAID', 'WAIVED')`,
      this.prisma.membership.count({ where: { instituteId: t.instituteId, role: 'STUDENT', status: 'ACTIVE' } }),
      this.prisma.membership.count({ where: { instituteId: t.instituteId, role: 'TEACHER', status: 'ACTIVE' } }),
      this.prisma.batch.count({ where: { instituteId: t.instituteId, isActive: true } }),
      this.prisma.enquiry.count({ where: { instituteId: t.instituteId, status: 'NEW' } }),
      this.prisma.attendanceRecord.groupBy({
        by: ['status'], where: { instituteId: t.instituteId }, _count: true,
      }),
      this.prisma.membership.count({
        where: { instituteId: t.instituteId, role: 'STUDENT', createdAt: { gte: monthStart } },
      }),
    ]);
    const monthlyByKey = new Map(monthlyRows.map((r) => [r.month, Number(r.total)]));
    const monthly: { month: string; amount: number }[] = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(Date.UTC(iy, im - 1 - i, 1));
      const key = d.toISOString().slice(0, 7);
      monthly.push({
        month: d.toLocaleString('en-IN', { month: 'short', timeZone: 'UTC' }),
        amount: monthlyByKey.get(key) ?? 0,
      });
    }
    const attendanceTotal = attendanceGrouped.reduce((s, g) => s + g._count, 0);
    const attendanceAbsent = attendanceGrouped.find((g) => g.status === 'ABSENT')?._count ?? 0;
    const attendancePresent = attendanceTotal - attendanceAbsent;
    const attendancePct = attendancePercentage(attendanceTotal, attendancePresent);
    return {
      students, teachers, batches, newEnquiries: enquiries,
      admissionsThisMonth: recentAdmissions,
      totalCollected: totalAgg._sum.amount ?? 0,
      collectedThisMonth: monthAgg._sum.amount ?? 0,
      totalDues: Number(duesRows[0]?.dues ?? 0),
      totalRemaining: Number(duesRows[0]?.totalRemaining ?? 0),
      overdueInstallments: Number(duesRows[0]?.overdue ?? 0),
      attendancePercentage: attendancePct,
      attendancePercent: attendancePct,
      totalStudents: students,
      collectionsByMonth: monthly,
      monthlyCollections: monthly,
    };
  }

  async exportCsv(t: TenantContext, type: string): Promise<string> {
    const CAP = 10_000;
    if (type === 'fees') {
      const rows = await this.prisma.payment.findMany({
        where: { instituteId: t.instituteId }, orderBy: { createdAt: 'desc' }, take: CAP,
      });
      const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.studentId))] } }, select: { id: true, name: true } });
      const byId = new Map(users.map((u) => [u.id, u.name]));
      return toSafeCsv(rows.map((r) => ({
        receiptNo: r.receiptNo, student: byId.get(r.studentId) ?? '', amount: r.amount,
        method: r.method, date: r.createdAt.toISOString(),
      })));
    }
    if (type === 'students') {
      const members = await this.prisma.membership.findMany({
        where: { instituteId: t.instituteId, role: 'STUDENT' }, include: { user: true }, take: CAP,
      });
      return toSafeCsv(members.map((m) => ({
        name: m.user.name, email: m.user.email, phone: m.user.phone ?? '', status: m.status,
        joinedAt: m.createdAt.toISOString(),
      })));
    }
    if (type === 'attendance') {
      const rows = await this.prisma.attendanceRecord.findMany({
        where: { instituteId: t.instituteId },
        include: { session: { include: { batch: { select: { name: true } } } } },
        orderBy: { createdAt: 'desc' }, take: CAP,
      });
      const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.studentId))] } }, select: { id: true, name: true } });
      const byId = new Map(users.map((u) => [u.id, u.name]));
      return toSafeCsv(rows.map((r) => ({
        student: byId.get(r.studentId) ?? '', batch: r.session.batch.name,
        date: r.session.date.toISOString().slice(0, 10), status: r.status,
      })));
    }
    throw new BadRequestException('type must be fees, students or attendance');
  }

  auditList(t: TenantContext, limit?: string, offset?: string) {
    return this.prisma.auditLog.findMany({
      where: { instituteId: t.instituteId },
      include: { actor: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'desc' },
      ...page(limit, offset, 200),
    });
  }

  // Push (PWA-05/06, FORM-24): endpoint must be https with real keys, the
  // institute must be one the user belongs to, and an endpoint owned by
  // another user is never silently reassigned (hijack).
  async subscribe(user: RequestUser, dto: PushSubscribeDto) {
    const endpoint = dto.subscription?.endpoint;
    const keys = dto.subscription?.keys;
    if (!endpoint || typeof endpoint !== 'string' || endpoint.length > 2048) {
      throw new BadRequestException('subscription.endpoint is required');
    }
    let url: URL;
    try { url = new URL(endpoint); } catch { throw new BadRequestException('subscription.endpoint must be a URL'); }
    if (url.protocol !== 'https:') throw new BadRequestException('subscription.endpoint must be https');
    if (!keys || typeof keys.p256dh !== 'string' || !keys.p256dh || keys.p256dh.length > 512 ||
        typeof keys.auth !== 'string' || !keys.auth || keys.auth.length > 512) {
      throw new BadRequestException('subscription.keys.p256dh and keys.auth are required');
    }
    if (dto.instituteId) {
      const member = await this.prisma.membership.findFirst({
        where: { instituteId: dto.instituteId, userId: user.id, status: 'ACTIVE' },
      });
      if (!member && !user.isSuperAdmin) {
        throw new ForbiddenException('You are not a member of this institute');
      }
    }
    const existing = await this.prisma.pushSubscription.findUnique({ where: { endpoint } });
    if (existing && existing.userId !== user.id) {
      throw new ConflictException('This push endpoint is already registered to another account');
    }
    const sub = await this.prisma.pushSubscription.upsert({
      where: { endpoint },
      create: { userId: user.id, instituteId: dto.instituteId, endpoint, keys: keys as any },
      update: { instituteId: dto.instituteId, keys: keys as any },
    });
    return { message: 'Subscribed', id: sub.id };
  }
  async unsubscribe(user: RequestUser, endpoint?: string) {
    if (endpoint !== undefined && (typeof endpoint !== 'string' || endpoint.length > 2048)) {
      throw new BadRequestException('Invalid endpoint');
    }
    await this.prisma.pushSubscription.deleteMany({ where: { userId: user.id, ...(endpoint ? { endpoint } : {}) } });
    return { message: 'Unsubscribed' };
  }

  // Super admin
  async superInstitutes(limit?: string, offset?: string) {
    const rows = await this.prisma.institute.findMany({ orderBy: { createdAt: 'desc' }, ...page(limit, offset) });
    const counts = await this.prisma.membership.groupBy({
      by: ['instituteId'], where: { role: 'STUDENT', status: 'ACTIVE' }, _count: true,
    });
    const byId = new Map(counts.map((c) => [c.instituteId, c._count]));
    const owners = await this.prisma.user.findMany({
      where: { id: { in: rows.map((r) => r.ownerId) } }, select: { id: true, name: true, email: true },
    });
    const ownerById = new Map(owners.map((o) => [o.id, o]));
    return rows.map((r) => ({ ...r, studentCount: byId.get(r.id) ?? 0, owner: ownerById.get(r.ownerId) ?? null }));
  }
  async superUpdateInstitute(user: RequestUser, id: string, dto: SuperAdminInstituteDto) {
    const inst = await this.prisma.institute.findUnique({ where: { id } });
    if (!inst) throw new NotFoundException('Institute not found');
    const updated = await this.prisma.institute.update({
      where: { id },
      data: {
        ...(dto.plan ? { plan: dto.plan as any, planExpiresAt: dto.plan === Plan.PRO ? new Date(Date.now() + 30 * 864e5) : null } : {}),
        ...(dto.status ? { status: dto.status as any } : {}),
      },
    });
    this.realtime.changed(id, 'institute', 'updated', id);
    // DATA-09: platform actions must be attributable to the acting admin.
    await this.audit.log(id, user.id, 'SUPER_ADMIN_UPDATE', 'institute', id, dto as any);
    return updated;
  }
  async superStats() {
    const [institutes, proInstitutes, users, students, revenue] = await Promise.all([
      this.prisma.institute.count(),
      this.prisma.institute.count({ where: { plan: 'PRO' } }),
      this.prisma.user.count(),
      this.prisma.membership.count({ where: { role: 'STUDENT', status: 'ACTIVE' } }),
      this.prisma.instituteSubscription.aggregate({ where: { status: 'ACTIVE' }, _sum: { amount: true } }),
    ]);
    return {
      institutes, proInstitutes, freeInstitutes: institutes - proInstitutes,
      users, students,
      subscriptionRevenue: revenue._sum.amount ?? 0,
    };
  }
}

/**
 * CSV with formula-injection escaping (INJ-08): a cell whose first
 * non-space character is =, +, -, @, | or % gets a leading apostrophe so
 * spreadsheet apps treat it as text, not a formula.
 */
export function toSafeCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return '';
  const headers = Object.keys(rows[0]);
  const esc = (v: unknown) => {
    let s = String(v ?? '');
    if (/^\s*[=+\-@|%]/.test(s) || /^[\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  return [headers.join(','), ...rows.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\n');
}

/* ------------------------------------------------------------------ */
/* Uploads (UPL-03/05/06/10/11, RBAC-26, FORM-23)                      */
/*                                                                     */
/* - Staff-only POST (students upload only via homework submit).      */
/* - 10MB cap, magic-byte sniffing: extension must match real content */
/*   (HTML/script/exe/svg/zip disguises are rejected).                 */
/* - Random storage name + sidecar metadata binding file->institute.  */
/* - Download is authenticated: signed short-lived token OR bearer    */
/*   JWT of an ACTIVE member of the owning institute. There is no     */
/*   public static route for these files (main.ts must not serve      */
/*   /uploads — see Part A contract).                                  */
/* - Cloudinary (when configured): authenticated delivery type,       */
/*   signed private download URL, never a public secure_url.          */
/* ------------------------------------------------------------------ */

export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const uploadDir = join(process.cwd(), 'uploads');
if (!existsSync(uploadDir)) mkdirSync(uploadDir, { recursive: true });

interface Sniffed { ext: string; contentType: string; kind: 'image' | 'video' | 'raw' }
const SNIFFED: Record<string, Sniffed> = {
  pdf: { ext: 'pdf', contentType: 'application/pdf', kind: 'raw' },
  png: { ext: 'png', contentType: 'image/png', kind: 'image' },
  jpg: { ext: 'jpg', contentType: 'image/jpeg', kind: 'image' },
  webp: { ext: 'webp', contentType: 'image/webp', kind: 'image' },
  gif: { ext: 'gif', contentType: 'image/gif', kind: 'image' },
  doc: { ext: 'doc', contentType: 'application/msword', kind: 'raw' },
  xls: { ext: 'xls', contentType: 'application/vnd.ms-excel', kind: 'raw' },
  ppt: { ext: 'ppt', contentType: 'application/vnd.ms-powerpoint', kind: 'raw' },
  docx: { ext: 'docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'raw' },
  xlsx: { ext: 'xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'raw' },
  pptx: { ext: 'pptx', contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', kind: 'raw' },
  txt: { ext: 'txt', contentType: 'text/plain; charset=utf-8', kind: 'raw' },
  mp4: { ext: 'mp4', contentType: 'video/mp4', kind: 'video' },
  mp3: { ext: 'mp3', contentType: 'audio/mpeg', kind: 'video' },
};

/** Detect the real type from magic bytes; null = reject (incl. zip/exe/html/svg). */
export function sniffUpload(buf: Buffer): Sniffed | null {
  if (!buf.length) return null;
  const head = buf.subarray(0, 16);
  const ascii = (from: number, to: number) => buf.subarray(from, to).toString('latin1');
  const bytes = (...bs: number[]) => bs.every((b, i) => head[i] === b);
  if (ascii(0, 5) === '%PDF-') return SNIFFED.pdf;
  if (bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return SNIFFED.png;
  if (bytes(0xff, 0xd8, 0xff)) return SNIFFED.jpg;
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return SNIFFED.webp;
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return SNIFFED.gif;
  if (bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) {
    // Legacy OLE container (doc/xls/ppt share it); exact ext checked by caller.
    return { ext: 'ole', contentType: 'application/octet-stream', kind: 'raw' };
  }
  if (bytes(0x50, 0x4b, 0x03, 0x04)) {
    // ZIP container: only genuine Office documents pass; plain .zip is
    // rejected (no content scan / zip-bomb policy — UPL-11 decision).
    if (!buf.includes('[Content_Types].xml')) return null;
    if (buf.includes('word/')) return SNIFFED.docx;
    if (buf.includes('xl/')) return SNIFFED.xlsx;
    if (buf.includes('ppt/')) return SNIFFED.pptx;
    return null;
  }
  if (ascii(4, 8) === 'ftyp') return SNIFFED.mp4;
  if (ascii(0, 3) === 'ID3' || (head[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(head[1]))) return SNIFFED.mp3;
  // Plain text: no NUL bytes, and not markup/script in disguise.
  const sample = buf.subarray(0, 65536);
  if (!sample.includes(0)) {
    const text = sample.toString('utf8').replace(/^﻿/, '');
    const lower = text.toLowerCase();
    if (!/^\s*</.test(text) && !lower.includes('<script') && !lower.includes('<html') &&
        !lower.includes('<?php') && !text.startsWith('#!')) {
      return SNIFFED.txt;
    }
  }
  return null;
}

export function assertUploadContent(file: Express.Multer.File): Sniffed {
  if (!file?.buffer?.length) throw new BadRequestException('No file uploaded (field name: file)');
  if (file.size > UPLOAD_MAX_BYTES) throw new BadRequestException('File must be 10MB or smaller');
  const claimed = extname(file.originalname).toLowerCase().replace('.', '').replace('jpeg', 'jpg');
  const sniffed = sniffUpload(file.buffer);
  const oleExts = ['doc', 'xls', 'ppt'];
  if (!sniffed || (sniffed.ext === 'ole' ? !oleExts.includes(claimed) : sniffed.ext !== claimed)) {
    throw new BadRequestException(
      'File content does not match its type. Upload a real PDF, image, document, audio or video file (zip/html/svg/exe are not allowed).',
    );
  }
  return sniffed.ext === 'ole' ? SNIFFED[claimed] : sniffed;
}

// Per-user upload quota (in-memory; per-instance). Route throttling adds an
// IP-level cap on top (UPL-05).
const quotaByUser = new Map<string, { windowStart: number; count: number; bytes: number }>();
export function assertUploadQuota(userId: string, size: number) {
  const now = Date.now();
  const cur = quotaByUser.get(userId);
  const entry = !cur || now - cur.windowStart > 3600_000 ? { windowStart: now, count: 0, bytes: 0 } : cur;
  if (entry.count >= 30 || entry.bytes + size > 100 * 1024 * 1024) {
    throw new HttpException('Upload quota exceeded (30 files / 100MB per hour). Try again later.', HttpStatus.TOO_MANY_REQUESTS);
  }
  entry.count += 1;
  entry.bytes += size;
  quotaByUser.set(userId, entry);
}

// Signed download tokens (HMAC, short-lived). Key derives from the JWT
// secret; if it is unset an ephemeral per-process key is used so tokens
// still verify within this instance but never fall back to a known value.
const ephemeralSecret = randomBytes(32).toString('hex');
const signingKey = () =>
  createHash('sha256').update(`${process.env.JWT_ACCESS_SECRET || ephemeralSecret}|upload-download`).digest();
const b64url = (b: Buffer) => b.toString('base64url');
export const DOWNLOAD_TOKEN_TTL_SECONDS = 3600;
export function signDownloadToken(filename: string, instituteId: string): string {
  const payload = b64url(Buffer.from(JSON.stringify({
    f: filename, i: instituteId, exp: Math.floor(Date.now() / 1000) + DOWNLOAD_TOKEN_TTL_SECONDS,
  })));
  const sig = b64url(createHmac('sha256', signingKey()).update(payload).digest());
  return `${payload}.${sig}`;
}
function verifyDownloadToken(token: string, filename: string, instituteId: string): boolean {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const expected = createHmac('sha256', signingKey()).update(payload).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.f === filename && data.i === instituteId && data.exp > Date.now() / 1000;
  } catch {
    return false;
  }
}

/** Verify an HS256 access JWT manually (download route is @Public so the
 *  signed-token path works; bearer path re-checks membership itself). */
function verifyAccessToken(token: string): { id: string; isSuperAdmin: boolean } | null {
  const secret = process.env.JWT_ACCESS_SECRET;
  if (!secret) return null; // fail closed; no known fallback secret
  const [header, payload, sig] = token.split('.');
  if (!header || !payload || !sig) return null;
  try {
    if (JSON.parse(Buffer.from(header, 'base64url').toString('utf8')).alg !== 'HS256') return null;
    const expected = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
    const given = Buffer.from(sig, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.sub || (data.exp && data.exp <= Date.now() / 1000)) return null;
    return { id: data.sub, isSuperAdmin: !!data.isSuperAdmin };
  } catch {
    return null;
  }
}

interface UploadMeta {
  instituteId: string;
  uploadedById: string;
  originalName: string;
  contentType: string;
  size: number;
  createdAt: string;
  cloudinary?: { publicId: string; resourceType: string; format: string };
}

const FILENAME_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.[a-z0-9]{2,5}$/;

export interface StoredUpload {
  filename: string;
  /** Bare authenticated path — store THIS in fileUrl fields; it never expires. */
  path: string;
  /** Signed URL valid for DOWNLOAD_TOKEN_TTL_SECONDS (for immediate display). */
  signedPath: string;
  originalName: string;
  size: number;
  contentType: string;
  expiresIn: number;
}

/** Validate + store an uploaded file for an institute. Shared by the staff
 *  /uploads endpoint and the student homework-submit endpoint. */
export async function storeUpload(
  file: Express.Multer.File,
  instituteId: string,
  userId: string,
): Promise<StoredUpload> {
  const sniffed = assertUploadContent(file);
  assertUploadQuota(userId, file.size);
  const filename = `${randomUUID()}.${sniffed.ext}`;
  const meta: UploadMeta = {
    instituteId, uploadedById: userId,
    originalName: file.originalname.slice(0, 255),
    contentType: sniffed.contentType, size: file.size,
    createdAt: new Date().toISOString(),
  };
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
  if (CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET) {
    cloudinary.config({ cloud_name: CLOUDINARY_CLOUD_NAME, api_key: CLOUDINARY_API_KEY, api_secret: CLOUDINARY_API_SECRET });
    const publicId = `coaching-institute/${instituteId}/${filename.replace(/\.[^.]+$/, '')}`;
    // Authenticated delivery: the asset is NOT publicly reachable; access is
    // only via short-lived signed URLs minted by the download route.
    await new Promise<void>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { public_id: publicId, resource_type: sniffed.kind as any, type: 'authenticated', overwrite: false },
        (err: any) => (err ? reject(err) : resolve()),
      );
      stream.end(file.buffer);
    });
    meta.cloudinary = { publicId, resourceType: sniffed.kind, format: sniffed.ext };
  } else {
    await writeFile(join(uploadDir, filename), file.buffer);
  }
  await writeFile(join(uploadDir, `${filename}.meta.json`), JSON.stringify(meta));
  return {
    filename,
    path: `/api/v1/uploads/${filename}`,
    signedPath: `/api/v1/uploads/${filename}?token=${signDownloadToken(filename, instituteId)}`,
    originalName: meta.originalName, size: file.size,
    contentType: sniffed.contentType, expiresIn: DOWNLOAD_TOKEN_TTL_SECONDS,
  };
}

async function readUploadMeta(filename: string): Promise<UploadMeta | null> {
  try {
    return JSON.parse(await readFile(join(uploadDir, `${filename}.meta.json`), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Multipart single-file interceptor: memory storage so content can be
 * sniffed before anything hits disk, 10MB cap, and Multer errors mapped to
 * 413/400 instead of leaking as 500.
 */
@Injectable()
class UploadInterceptor {
  private upload = multer({
    storage: memoryStorage(),
    limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 10, fieldSize: 64 * 1024 },
  }).single('file');
  intercept(ctx: any, next: any) {
    const req = ctx.switchToHttp().getRequest();
    const res = ctx.switchToHttp().getResponse();
    return new Observable((subscriber) => {
      this.upload(req, res, (err: any) => {
        if (err) {
          subscriber.error(
            err.code === 'LIMIT_FILE_SIZE'
              ? new HttpException('File must be 10MB or smaller', HttpStatus.PAYLOAD_TOO_LARGE)
              : new BadRequestException('Invalid file upload'),
          );
          return;
        }
        next.handle().subscribe(subscriber);
      });
    });
  }
}
export const uploadInterceptor = () => UploadInterceptor;

@ApiTags('operations')
@ApiBearerAuth()
@Controller()
export class OperationsController {
  constructor(private svc: OperationsService, private prisma: PrismaService) {}

  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Get('visitors')
  visitors(@Tenant() t: TenantContext, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.visitors(t, l, o); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Post('visitors') createVisitor(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @Body() d: VisitorDto) { return this.svc.createVisitor(t, u, d); }
  @Roles(Role.OWNER, Role.ADMIN, Role.RECEPTIONIST) @Patch('visitors/:id') updateVisitor(@Tenant() t: TenantContext, @Param('id') id: string, @Body() d: VisitorDto) { return this.svc.updateVisitor(t, id, d); }

  // NoTenant: notifications are user-scoped; a super admin has no institute.
  // The optional X-Institute-Id header only narrows to that institute + global.
  @NoTenant() @Get('notifications') notifications(@Headers('x-institute-id') iid: string | undefined, @CurrentUser() u: RequestUser, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.notifications(iid ?? null, u, l, o); }
  @NoTenant() @Patch('notifications/read-all') markAll(@Headers('x-institute-id') iid: string | undefined, @CurrentUser() u: RequestUser) { return this.svc.markAllRead(iid ?? null, u); }
  @NoTenant() @Patch('notifications/:id/read') markRead(@Headers('x-institute-id') iid: string | undefined, @CurrentUser() u: RequestUser, @Param('id') id: string) { return this.svc.markRead(iid ?? null, u, id); }

  @Roles(Role.OWNER, Role.ADMIN) @Get('reports/overview') overview(@Tenant() t: TenantContext) { return this.svc.overview(t); }
  @Roles(Role.OWNER, Role.ADMIN) @Get('reports/export')
  async exportCsv(@Tenant() t: TenantContext, @Query('type') type: string, @Res() res: any) {
    const csv = await this.svc.exportCsv(t, type ?? 'students');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${(type ?? 'export').replace(/[^a-z]/g, '')}.csv"`);
    res.send(csv);
  }

  @Roles(Role.OWNER, Role.ADMIN) @Get('audit')
  audit(@Tenant() t: TenantContext, @Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.auditList(t, l, o); }

  // RBAC-26: students/parents cannot use the generic upload endpoint.
  // Student homework files go through POST /homework/:id/submit (multipart).
  @Roles(Role.OWNER, Role.ADMIN, Role.TEACHER, Role.RECEPTIONIST)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('uploads')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(uploadInterceptor())
  async upload(@Tenant() t: TenantContext, @CurrentUser() u: RequestUser, @UploadedFile() file: Express.Multer.File, @Req() req: any) {
    if (!file) throw new BadRequestException('No file uploaded (field name: file)');
    const stored = await storeUpload(file, t.instituteId, u.id);
    const base = `${req.protocol}://${req.get('host')}`;
    return {
      // url = signed, short-lived (immediate display/download).
      // path = bare authenticated path to persist in fileUrl fields; mint a
      // fresh signed URL later via GET /uploads/:file/sign or fetch with
      // Authorization + X-Institute-Id headers.
      url: `${base}${stored.signedPath}`,
      path: stored.path,
      filename: stored.filename,
      originalName: stored.originalName,
      size: stored.size,
      contentType: stored.contentType,
      expiresIn: stored.expiresIn,
    };
  }

  /** Mint a fresh signed download URL for a file of the caller's institute. */
  @Get('uploads/:file/sign')
  async signUpload(@Tenant() t: TenantContext, @Param('file') file: string, @Req() req: any) {
    if (!FILENAME_RE.test(file)) throw new NotFoundException('File not found');
    const meta = await readUploadMeta(file);
    if (!meta || meta.instituteId !== t.instituteId) throw new NotFoundException('File not found');
    const base = `${req.protocol}://${req.get('host')}`;
    return {
      url: `${base}/api/v1/uploads/${file}?token=${signDownloadToken(file, t.instituteId)}`,
      expiresIn: DOWNLOAD_TOKEN_TTL_SECONDS,
    };
  }

  /**
   * Authenticated download (UPL-06). @Public only so the signed-token path
   * works from a plain link; authorization is enforced here: either a valid
   * short-lived token bound to this file+institute, or a bearer JWT whose
   * user is an ACTIVE member of the owning institute.
   */
  @Public() @Get('uploads/:file')
  async download(@Param('file') file: string, @Query('token') token: string | undefined, @Req() req: any, @Res() res: any) {
    if (!FILENAME_RE.test(file)) throw new NotFoundException('File not found');
    const meta = await readUploadMeta(file);
    if (!meta) throw new NotFoundException('File not found');
    let authorized = !!token && verifyDownloadToken(token, file, meta.instituteId);
    if (!authorized) {
      const auth = req.headers.authorization as string | undefined;
      const user = auth?.startsWith('Bearer ') ? verifyAccessToken(auth.slice(7)) : null;
      if (user?.isSuperAdmin) {
        authorized = true;
      } else if (user) {
        const member = await this.prisma.membership.findFirst({
          where: { instituteId: meta.instituteId, userId: user.id, status: 'ACTIVE' },
        });
        authorized = !!member;
      }
    }
    if (!authorized) throw new UnauthorizedException('Authentication required to download this file');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    if (meta.cloudinary) {
      const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
      cloudinary.config({ cloud_name: CLOUDINARY_CLOUD_NAME, api_key: CLOUDINARY_API_KEY, api_secret: CLOUDINARY_API_SECRET });
      const signed = (cloudinary.utils as any).private_download_url(
        meta.cloudinary.publicId, meta.cloudinary.format,
        {
          resource_type: meta.cloudinary.resourceType, type: 'authenticated',
          expires_at: Math.floor(Date.now() / 1000) + DOWNLOAD_TOKEN_TTL_SECONDS,
          attachment: true,
        },
      );
      return res.redirect(302, signed);
    }
    const data = await readFile(join(uploadDir, file)).catch(() => null);
    if (!data) throw new NotFoundException('File not found');
    res.setHeader('Content-Type', meta.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${meta.originalName.replace(/["\r\n]/g, '')}"`,
    );
    return res.send(data);
  }

  @Public() @Get('push/vapid-public-key')
  vapid() { return { publicKey: process.env.VAPID_PUBLIC_KEY || null, configured: !!process.env.VAPID_PUBLIC_KEY }; }
  @NoTenant() @Post('push/subscribe') subscribe(@CurrentUser() u: RequestUser, @Body() d: PushSubscribeDto) { return this.svc.subscribe(u, d); }
  @NoTenant() @Delete('push/subscribe') unsubscribe(@CurrentUser() u: RequestUser, @Body() d: any) { return this.svc.unsubscribe(u, d?.endpoint); }

  @NoTenant() @UseGuards(SuperAdminGuard) @Get('super-admin/institutes')
  superInstitutes(@Query('limit') l?: string, @Query('offset') o?: string) { return this.svc.superInstitutes(l, o); }
  @NoTenant() @UseGuards(SuperAdminGuard) @Patch('super-admin/institutes/:id')
  superUpdate(@CurrentUser() u: RequestUser, @Param('id') id: string, @Body() d: SuperAdminInstituteDto) { return this.svc.superUpdateInstitute(u, id, d); }
  @NoTenant() @UseGuards(SuperAdminGuard) @Get('super-admin/stats') superStats() { return this.svc.superStats(); }
}

@ApiTags('health')
@Controller()
export class HealthController {
  @Public() @Get('health') health() { return { status: 'ok', service: 'coaching-api', time: new Date().toISOString() }; }
}

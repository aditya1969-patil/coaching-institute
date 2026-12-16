import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import * as webPush from 'web-push';
import { PrismaService } from '../prisma/prisma.service';

export interface PushSubscribeInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  instituteId?: string;
}

const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

/** Validate a web-push subscription payload (FORM-24). Throws 400 on bad shape. */
export function validatePushSubscription(dto: unknown): PushSubscribeInput {
  const d = (dto ?? {}) as Record<string, any>;
  const endpoint = d.endpoint;
  if (typeof endpoint !== 'string' || endpoint.length > 2048) {
    throw new BadRequestException('endpoint must be a valid https URL');
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new BadRequestException('endpoint must be a valid https URL');
  }
  if (url.protocol !== 'https:') {
    throw new BadRequestException('endpoint must be a valid https URL');
  }
  const keys = d.keys;
  if (!keys || typeof keys !== 'object') {
    throw new BadRequestException('keys.p256dh and keys.auth are required');
  }
  const { p256dh, auth } = keys as Record<string, unknown>;
  if (
    typeof p256dh !== 'string' ||
    p256dh.length < 20 ||
    p256dh.length > 200 ||
    !BASE64URL.test(p256dh)
  ) {
    throw new BadRequestException('keys.p256dh is invalid');
  }
  if (typeof auth !== 'string' || auth.length < 10 || auth.length > 100 || !BASE64URL.test(auth)) {
    throw new BadRequestException('keys.auth is invalid');
  }
  const instituteId =
    d.instituteId === undefined || d.instituteId === null ? undefined : String(d.instituteId);
  if (instituteId !== undefined && (instituteId.length === 0 || instituteId.length > 100)) {
    throw new BadRequestException('instituteId is invalid');
  }
  return { endpoint, keys: { p256dh, auth }, instituteId };
}

@Injectable()
export class PushService {
  private logger = new Logger('Push');
  constructor(private prisma: PrismaService) {
    const pub = process.env.VAPID_PUBLIC_KEY;
    const priv = process.env.VAPID_PRIVATE_KEY;
    if (pub && priv) {
      webPush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', pub, priv);
    }
  }
  get configured() {
    return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
  }

  /**
   * Subscribe (PWA-05/06, FORM-24): validates endpoint/keys, refuses to
   * reassign another user's endpoint (409 hijack guard), and checks the
   * caller is an ACTIVE member of instituteId when one is supplied.
   * The HTTP route lives in operations.ts and must delegate here.
   */
  async subscribe(userId: string, dto: unknown) {
    const { endpoint, keys, instituteId } = validatePushSubscription(dto);
    if (instituteId) {
      const membership = await this.prisma.membership.findUnique({
        where: { userId_instituteId: { userId, instituteId } },
      });
      if (!membership || membership.status !== 'ACTIVE') {
        throw new ForbiddenException('You are not a member of this institute');
      }
    }
    const existing = await this.prisma.pushSubscription.findUnique({ where: { endpoint } });
    if (existing && existing.userId !== userId) {
      throw new ConflictException('This push endpoint is registered to another account');
    }
    const sub = existing
      ? await this.prisma.pushSubscription.update({
          where: { id: existing.id },
          data: { keys, instituteId: instituteId ?? existing.instituteId },
        })
      : await this.prisma.pushSubscription.create({
          data: { userId, endpoint, keys, instituteId },
        });
    return { id: sub.id, endpoint: sub.endpoint, instituteId: sub.instituteId };
  }

  async unsubscribe(userId: string, endpoint?: string) {
    await this.prisma.pushSubscription.deleteMany({
      where: { userId, ...(endpoint ? { endpoint } : {}) },
    });
    return { message: 'Unsubscribed' };
  }

  /** PWA-07: logout removes every push subscription for the user. */
  async deleteForUser(userId: string) {
    await this.prisma.pushSubscription.deleteMany({ where: { userId } }).catch(() => undefined);
  }

  async sendToUser(userId: string, title: string, body: string, link?: string) {
    if (!this.configured) return;
    const subs = await this.prisma.pushSubscription.findMany({ where: { userId } });
    await Promise.allSettled(
      subs.map(async (s) => {
        try {
          await webPush.sendNotification(
            { endpoint: s.endpoint, keys: s.keys as { p256dh: string; auth: string } },
            JSON.stringify({ title, body, link }),
          );
        } catch (e: any) {
          if (e?.statusCode === 404 || e?.statusCode === 410) {
            await this.prisma.pushSubscription.delete({ where: { id: s.id } }).catch(() => undefined);
          } else this.logger.warn(`push failed: ${e?.message}`);
        }
      }),
    );
  }
}

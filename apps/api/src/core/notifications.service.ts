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
      await this.prisma.auditLog.create({
        data: { instituteId, actorId, action, resource, resourceId, metadata },
      });
    } catch {
      /* audit must never break the mutation */
    }
  }
}

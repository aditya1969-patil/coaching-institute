import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../prisma/prisma.service';
import { requireSecret } from '../common/env';

const REVALIDATE_MS = 60_000;

@Injectable()
export class RealtimeService {
  server: Server | null = null;
  constructor(private prisma: PrismaService) {}

  changed(instituteId: string, resource: string, action: 'created' | 'updated' | 'deleted', id?: string) {
    this.server?.to(`institute:${instituteId}`).emit('resource:changed', { resource, action, id, instituteId });
  }
  notifyUser(userId: string, notification: unknown) {
    this.server?.to(`user:${userId}`).emit('notification:new', notification);
  }

  /** Rooms a socket should be in right now, from ACTIVE memberships only. */
  async desiredRooms(userId: string): Promise<Set<string>> {
    const memberships = await this.prisma.membership.findMany({
      where: { userId, status: 'ACTIVE' },
      select: { instituteId: true, role: true },
    });
    const rooms = new Set<string>([`user:${userId}`]);
    for (const m of memberships) {
      rooms.add(`institute:${m.instituteId}`);
      rooms.add(`role:${m.instituteId}:${m.role}`);
    }
    return rooms;
  }

  /** Prune rooms the user no longer belongs to and join current ones (RT-06). */
  async syncSocketRooms(client: Socket, userId: string) {
    const desired = await this.desiredRooms(userId);
    for (const room of [...client.rooms]) {
      if (room === client.id) continue;
      if (!desired.has(room)) await client.leave(room);
    }
    for (const room of desired) {
      if (!client.rooms.has(room)) await client.join(room);
    }
  }

  /** Re-sync every live socket of a user (call after membership role/status change). */
  async syncUserRooms(userId: string) {
    if (!this.server) return;
    const sockets = await this.server.in(`user:${userId}`).fetchSockets().catch(() => []);
    for (const s of sockets as unknown as Socket[]) {
      await this.syncSocketRooms(s, userId).catch(() => undefined);
    }
  }

  /** Evict a user from one institute's rooms immediately (deactivation, RT-06). */
  async evictFromInstitute(userId: string, instituteId: string) {
    if (!this.server) return;
    const sockets = await this.server.in(`user:${userId}`).fetchSockets().catch(() => []);
    for (const s of sockets as unknown as Socket[]) {
      for (const room of [...s.rooms]) {
        if (room === `institute:${instituteId}` || room.startsWith(`role:${instituteId}:`)) {
          await Promise.resolve(s.leave(room)).catch(() => undefined);
        }
      }
    }
  }

  /** Disconnect every socket of a user (logout / token revocation). */
  async evictUser(userId: string) {
    if (!this.server) return;
    const sockets = await this.server.in(`user:${userId}`).fetchSockets().catch(() => []);
    for (const s of sockets as unknown as Socket[]) s.disconnect(true);
  }
}

@WebSocketGateway({
  cors: {
    origin: [
      process.env.CLIENT_URL || 'http://localhost:3000',
      'http://localhost:3000',
      'http://127.0.0.1:3000',
    ],
    credentials: true,
  },
})
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() server!: Server;
  private logger = new Logger('Realtime');
  constructor(
    private jwt: JwtService,
    private prisma: PrismaService,
    private realtime: RealtimeService,
  ) {}
  afterInit(server: Server) {
    this.realtime.server = server;
  }

  /**
   * Verify signature AND that the token version is still current (AUTH-16).
   * Never throws: a bad/expired token is an ordinary unauthenticated
   * connection, not an error. Before this, verifyAsync's throw escaped into
   * Nest's WsExceptionsHandler, which logs an "authorization error" on the
   * server for every unauthenticated socket attempt (PR5 item 4).
   */
  private async authenticate(client: Socket): Promise<{ userId: string; tokenVersion: number } | null> {
    const token =
      (client.handshake.auth?.token as string) ||
      (client.handshake.headers.authorization?.replace('Bearer ', '') ?? '');
    if (!token) return null;
    try {
      const payload = await this.jwt.verifyAsync(token, {
        secret: requireSecret('JWT_ACCESS_SECRET'),
      });
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: { id: true, tokenVersion: true, mustChangePassword: true },
      });
      if (!user || payload.tv !== user.tokenVersion || user.mustChangePassword) return null;
      return { userId: user.id, tokenVersion: user.tokenVersion };
    } catch {
      return null;
    }
  }

  async handleConnection(client: Socket) {
    try {
      const auth = await this.authenticate(client);
      if (!auth) {
        // Silent disconnect: no exception, no server log spam. The client
        // only connects when it holds a token (providers.tsx) and caps
        // reconnection, so this is a stale/expired token, not a storm.
        client.disconnect(true);
        return;
      }
      client.data.userId = auth.userId;
      // Token version captured at connect: the revalidate tick below must
      // NOT re-verify the handshake token — an access token lives 1h, so a
      // long-lived socket would be kicked every hour even though the user
      // is still signed in (their client holds a refreshed token).
      client.data.tokenVersion = auth.tokenVersion;
      await this.realtime.syncSocketRooms(client, auth.userId);
      // Periodic re-validation: membership removal / logout / password reset
      // take effect on live sockets within a minute even without an event.
      // Checks the DB user + captured tokenVersion, not the (now stale)
      // handshake token.
      client.data.revalidate = setInterval(() => {
        void (async () => {
          try {
            const user = await this.prisma.user.findUnique({
              where: { id: auth.userId },
              select: { id: true, tokenVersion: true, mustChangePassword: true },
            });
            if (!user || user.tokenVersion !== client.data.tokenVersion || user.mustChangePassword) {
              client.disconnect(true);
              return;
            }
            await this.realtime.syncSocketRooms(client, auth.userId);
          } catch {
            client.disconnect(true);
          }
        })();
      }, REVALIDATE_MS);
      if (typeof client.data.revalidate?.unref === 'function') client.data.revalidate.unref();
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    if (client.data.revalidate) clearInterval(client.data.revalidate);
  }

  @SubscribeMessage('join')
  async onJoin(@ConnectedSocket() client: Socket, @MessageBody() body: { instituteId?: string }) {
    const userId = client.data.userId as string | undefined;
    if (!userId) return { ok: false };
    // Membership is re-checked against the DB on every join; rooms for
    // institutes the user no longer belongs to are pruned, never added.
    await this.realtime.syncSocketRooms(client, userId);
    if (body?.instituteId && !client.rooms.has(`institute:${body.instituteId}`)) {
      return { ok: false };
    }
    return { ok: true };
  }
}

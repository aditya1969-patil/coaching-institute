import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway, RealtimeService } from './realtime.gateway';
import { MailService } from './mail.service';
import { PushService } from './push.service';
import { AuditService, NotificationsService } from './notifications.service';
import { JobsService } from './jobs.service';
import { requireSecret } from '../common/env';

@Global()
@Module({
  imports: [
    // registerAsync: the secret is read at Nest init (after ConfigModule has
    // loaded .env), and requireSecret throws naming the variable if it is
    // missing/weak — there is no fallback secret (AUTH-20).
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: requireSecret('JWT_ACCESS_SECRET'),
        signOptions: { expiresIn: '1h' },
      }),
    }),
  ],
  providers: [
    PrismaService,
    RealtimeService,
    RealtimeGateway,
    MailService,
    PushService,
    NotificationsService,
    AuditService,
    JobsService,
  ],
  exports: [PrismaService, RealtimeService, MailService, PushService, NotificationsService, AuditService, JwtModule],
})
export class CoreModule {}

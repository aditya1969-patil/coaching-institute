import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { CoreModule } from './core/core.module';
import { AuthModule } from './auth/auth.module';
import { InstitutesModule } from './institutes/institutes.module';
import { MembersModule } from './members/members.module';
import { AcademicsModule } from './academics/academics.module';
import { TimetableModule } from './timetable/timetable.module';
import { EnquiriesModule } from './enquiries/enquiries.module';
import { FeesModule } from './fees/fees.module';
import { AttendanceModule } from './attendance/attendance.module';
import { StaffModule } from './staff/staff.module';
import { TestsModule } from './tests/tests.module';
import { LearningModule } from './learning/learning.module';
import { OperationsModule } from './operations/operations.module';
import { JwtAuthGuard, MustChangePasswordGuard, RolesGuard, TenantGuard } from './common/guards';
import { AllExceptionsFilter } from './common/http-exception.filter';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    LoggerModule.forRoot({
      pinoHttp: {
        level: process.env.LOG_LEVEL || 'info',
        redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
        autoLogging: process.env.NODE_ENV !== 'test',
      },
    }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }]),
    ScheduleModule.forRoot(),
    CoreModule,
    AuthModule,
    InstitutesModule,
    MembersModule,
    AcademicsModule,
    TimetableModule,
    EnquiriesModule,
    FeesModule,
    AttendanceModule,
    StaffModule,
    TestsModule,
    LearningModule,
    OperationsModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: MustChangePasswordGuard },
    { provide: APP_GUARD, useClass: TenantGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}

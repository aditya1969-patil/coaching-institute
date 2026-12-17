import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { instituteCalendarDate, installmentBalance, isInstallmentOverdue } from '@coaching/shared';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from './notifications.service';
import { MailService } from './mail.service';

/** In-process scheduled jobs (no Redis/BullMQ by design). */
@Injectable()
export class JobsService {
  private logger = new Logger('Jobs');
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private mail: MailService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async cleanupOtps() {
    try {
      await this.prisma.otpCode.deleteMany({ where: { expiresAt: { lt: new Date() } } });
      await this.prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    } catch (e) {
      this.logger.warn(`otp cleanup skipped: ${(e as Error).message}`);
    }
  }

  // Hourly, not daily-9AM: on a free-tier host that sleeps, a single daily
  // cron instant is routinely missed, so students/parents got no fee-due
  // notifications at all (PR7 item 5). The per-day dedupe below keeps it to
  // one reminder per installment per institute day.
  @Cron(CronExpression.EVERY_HOUR)
  async feeReminders() {
    try {
      const soon = new Date(Date.now() + 3 * 24 * 3600 * 1000);
      const due = await this.prisma.feeInstallment.findMany({
        where: { status: { in: ['PENDING', 'PARTIALLY_PAID', 'OVERDUE'] }, dueDate: { lte: soon } },
        take: 500,
      });
      for (const inst of due) {
        if (installmentBalance(inst) <= 0) continue;
        // Due today is not overdue: only mark OVERDUE once the due date's
        // calendar day has fully passed.
        if (isInstallmentOverdue(inst) && inst.status !== 'OVERDUE') {
          await this.prisma.feeInstallment.update({ where: { id: inst.id }, data: { status: 'OVERDUE' } });
        }
        const parents = await this.notifications.parentsOf(inst.instituteId, inst.studentId);
        const body = `₹${installmentBalance(inst)} due by ${inst.dueDate.toDateString()}`;
        const already = await this.prisma.notification.findFirst({
          where: {
            userId: inst.studentId, instituteId: inst.instituteId, type: 'FEE', body,
            createdAt: { gte: new Date(`${instituteCalendarDate()}T00:00:00+05:30`) },
          },
          select: { id: true },
        });
        if (already) continue;
        await this.notifications.notify(
          [inst.studentId, ...parents],
          inst.instituteId,
          'Fee payment due',
          body,
          '/app/fees',
          'FEE',
        );
        const student = await this.prisma.user.findUnique({ where: { id: inst.studentId } });
        if (student) {
          await this.mail.sendGeneric(student.email, 'Fee payment due', `₹${installmentBalance(inst)} is due by ${inst.dueDate.toDateString()}.`);
        }
      }
    } catch (e) {
      this.logger.warn(`fee reminders skipped: ${(e as Error).message}`);
    }
  }
}

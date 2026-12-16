import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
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

  @Cron(CronExpression.EVERY_DAY_AT_9AM)
  async feeReminders() {
    try {
      const soon = new Date(Date.now() + 3 * 24 * 3600 * 1000);
      const due = await this.prisma.feeInstallment.findMany({
        where: { status: { in: ['PENDING', 'PARTIALLY_PAID', 'OVERDUE'] }, dueDate: { lte: soon } },
        take: 500,
      });
      for (const inst of due) {
        if (inst.dueDate < new Date() && inst.status !== 'OVERDUE') {
          await this.prisma.feeInstallment.update({ where: { id: inst.id }, data: { status: 'OVERDUE' } });
        }
        const parents = await this.notifications.parentsOf(inst.instituteId, inst.studentId);
        await this.notifications.notify(
          [inst.studentId, ...parents],
          inst.instituteId,
          'Fee payment due',
          `₹${inst.amount - inst.paidAmount} due by ${inst.dueDate.toDateString()}`,
          '/app/fees',
          'FEE',
        );
        const student = await this.prisma.user.findUnique({ where: { id: inst.studentId } });
        if (student) {
          await this.mail.sendGeneric(student.email, 'Fee payment due', `₹${inst.amount - inst.paidAmount} is due by ${inst.dueDate.toDateString()}.`);
        }
      }
    } catch (e) {
      this.logger.warn(`fee reminders skipped: ${(e as Error).message}`);
    }
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { feeDueCutoff, instituteCalendarDate, instituteDayStart, installmentBalance, isInstallmentOverdue } from '@coaching/shared';
import { accrueLateFees } from '../common/late-fee';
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
  // Hourly auto-close (PR7 chunk 3): PUBLISHED tests past their endsAt
  // become CLOSED so answer review + final rank unlock. Reads already
  // treat an expired test as closed (testWindow), so a sleeping host only
  // delays the stored status, never the behaviour.
  @Cron(CronExpression.EVERY_HOUR)
  async closeExpiredTests() {
    try {
      const res = await this.prisma.test.updateMany({
        where: { status: 'PUBLISHED', endsAt: { lt: new Date() } },
        data: { status: 'CLOSED' },
      });
      if (res.count) this.logger.log(`auto-closed ${res.count} expired test(s)`);
    } catch (e) {
      this.logger.warn(`test auto-close skipped: ${(e as Error).message}`);
    }
  }

  /**
   * Late-fee accrual (chunk 5): hourly so a sleeping host still charges
   * on the right institute day. Stored + idempotent (see common/late-fee).
   */
  @Cron(CronExpression.EVERY_HOUR)
  async lateFeeAccrual(now = new Date()) {
    try {
      const changed = await accrueLateFees(this.prisma, now);
      if (changed) this.logger.log(`late fee accrued on ${changed} instalment(s)`);
      return changed;
    } catch (e) {
      this.logger.warn(`late fee accrual skipped: ${(e as Error).message}`);
      return 0;
    }
  }

  /**
   * Enquiry follow-up reminders (chunk 5): hourly; an enquiry whose
   * follow-up date is today or past (institute calendar) and still open
   * reminds its assignee once per institute day (lastFollowUpReminderAt
   * dedupe). Unassigned enquiries remind Owner/Admin/Receptionist roles.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async enquiryFollowUpReminders(now = new Date()) {
    try {
      const todayStart = instituteDayStart(now);
      const due = await this.prisma.enquiry.findMany({
        where: {
          status: { in: ['NEW', 'CONTACTED', 'VISIT_SCHEDULED'] },
          followUpAt: { lt: feeDueCutoff(now) },
          OR: [{ lastFollowUpReminderAt: null }, { lastFollowUpReminderAt: { lt: todayStart } }],
        },
        select: { id: true, instituteId: true, name: true, phone: true, followUpAt: true, assignedToId: true },
        take: 500,
      });
      let sent = 0;
      for (const e of due) {
        // Atomic per-day claim so parallel runs cannot double-remind.
        const claimed = await this.prisma.enquiry.updateMany({
          where: {
            id: e.id,
            OR: [{ lastFollowUpReminderAt: null }, { lastFollowUpReminderAt: { lt: todayStart } }],
          },
          data: { lastFollowUpReminderAt: now },
        });
        if (claimed.count === 0) continue;
        const overdue = e.followUpAt !== null && e.followUpAt.getTime() < todayStart.getTime();
        const title = overdue ? 'Enquiry follow-up overdue' : 'Enquiry follow-up due today';
        const body = `Follow up with ${e.name} (${e.phone})${e.followUpAt ? ` — was due ${e.followUpAt.toISOString().slice(0, 10)}` : ''}.`;
        if (e.assignedToId) {
          await this.notifications.notify([e.assignedToId], e.instituteId, title, body, '/app/enquiries', 'ENQUIRY_FOLLOW_UP');
        } else {
          await this.notifications.notifyRoles(e.instituteId, ['OWNER', 'ADMIN', 'RECEPTIONIST'], title, body, '/app/enquiries', 'ENQUIRY_FOLLOW_UP');
        }
        sent += 1;
      }
      if (sent) this.logger.log(`enquiry follow-up reminders sent: ${sent}`);
      return sent;
    } catch (e) {
      this.logger.warn(`enquiry follow-up reminders skipped: ${(e as Error).message}`);
      return 0;
    }
  }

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

  /**
   * Homework due reminders (PR7 chunk 4): hourly like fee reminders, so a
   * sleeping free-tier host still catches the day. Two kinds per homework
   * per student — DAY_BEFORE (due tomorrow, institute date) and DUE_TODAY
   * (due today) — only for students who have NOT submitted. The
   * HomeworkReminderLog unique row is the dedupe key: the in-app
   * notification is created exactly once per kind; if the email channel
   * fails or EmailJS is unconfigured, emailDelivered stays false and a
   * later hourly run retries ONLY the email (honest failure handling,
   * PR5). Channels: in-app + email. WhatsApp/SMS need a paid provider
   * account + keys from the owner — add that channel in
   * sendHomeworkReminderEmail's sibling when keys exist; never fake-send.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async homeworkReminders(now = new Date()) {
    try {
      const today = instituteDayStart(now);
      const tomorrow = new Date(today.getTime() + 24 * 3600 * 1000);
      const dayAfter = new Date(today.getTime() + 2 * 24 * 3600 * 1000);
      const due = await this.prisma.homework.findMany({
        where: { deletedAt: null, dueAt: { gte: today, lt: dayAfter } },
        include: {
          institute: { select: { id: true, name: true, homeworkRemindersEnabled: true } },
          batch: { select: { id: true, name: true } },
          subject: { select: { name: true } },
          submissions: { select: { studentId: true } },
        },
        take: 500,
      });
      let sent = 0;
      for (const hw of due) {
        if (hw.institute && hw.institute.homeworkRemindersEnabled === false) continue;
        const kind = hw.dueAt && hw.dueAt.getTime() < tomorrow.getTime() ? 'DUE_TODAY' : 'DAY_BEFORE';
        const submitted = new Set(hw.submissions.map((x) => x.studentId));
        let studentIds: string[] = [];
        if (hw.batchId) {
          const enr = await this.prisma.enrollment.findMany({
            where: { instituteId: hw.instituteId, batchId: hw.batchId }, select: { studentId: true },
          });
          studentIds = enr.map((e) => e.studentId);
        } else {
          const members = await this.prisma.membership.findMany({
            where: { instituteId: hw.instituteId, role: 'STUDENT', status: 'ACTIVE' }, select: { userId: true },
          });
          studentIds = members.map((m) => m.userId);
        }
        // Only ACTIVE student members get reminded (deactivated = gone).
        const active = await this.prisma.membership.findMany({
          where: { instituteId: hw.instituteId, role: 'STUDENT', status: 'ACTIVE', userId: { in: studentIds } },
          select: { userId: true },
        });
        const targets = active.map((m) => m.userId).filter((id) => !submitted.has(id));
        for (const studentId of targets) {
          const existing = await this.prisma.homeworkReminderLog.findUnique({
            where: { homeworkId_studentId_kind: { homeworkId: hw.id, studentId, kind } },
          });
          if (existing?.emailDelivered) continue;
          const parents = await this.notifications.parentsOf(hw.instituteId, studentId);
          const dueLabel = kind === 'DUE_TODAY' ? 'due today' : 'due tomorrow';
          const subjectLabel = hw.subject?.name ? `${hw.subject.name}: ` : '';
          const body = `${subjectLabel}"${hw.title}" is ${dueLabel} (${hw.dueAt?.toISOString().slice(0, 10)}). Please submit it on time.`;
          if (!existing) {
            await this.notifications.notify(
              [studentId, ...parents], hw.instituteId,
              kind === 'DUE_TODAY' ? 'Homework due today' : 'Homework due tomorrow',
              body, '/app/homework', 'HOMEWORK_REMINDER',
            );
          }
          const emailDelivered = await this.sendHomeworkReminderEmail(
            [studentId, ...parents],
            kind === 'DUE_TODAY' ? 'Homework due today' : 'Homework due tomorrow',
            body,
          );
          if (existing) {
            if (emailDelivered) {
              await this.prisma.homeworkReminderLog.update({
                where: { id: existing.id }, data: { emailDelivered: true },
              });
            }
          } else {
            await this.prisma.homeworkReminderLog.create({
              data: { instituteId: hw.instituteId, homeworkId: hw.id, studentId, kind, emailDelivered },
            });
            sent += 1;
          }
        }
      }
      if (sent) this.logger.log(`homework reminders sent: ${sent}`);
      return sent;
    } catch (e) {
      this.logger.warn(`homework reminders skipped: ${(e as Error).message}`);
      return 0;
    }
  }

  /** Email channel. Returns true only when EmailJS accepted every mail. */
  private async sendHomeworkReminderEmail(userIds: string[], subject: string, body: string): Promise<boolean> {
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(userIds)] } }, select: { email: true },
    });
    // Generated logins (.local) have no real inbox — never mail them.
    const emails = users.map((u) => u.email).filter((e) => e && !e.endsWith('.local'));
    if (!emails.length) return true; // nothing deliverable; do not retry forever
    let allDelivered = true;
    for (const email of emails) {
      const res = await this.mail.sendGeneric(email, subject, body);
      if (!res.delivered) allDelivered = false;
    }
    return allDelivered;
  }
}

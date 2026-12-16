import { Injectable, Logger } from '@nestjs/common';

/** Mask an email for logs: a***@example.com (PRIV-07 — never log secrets). */
export function maskEmail(email: string): string {
  const [local, domain] = String(email).split('@');
  if (!domain) return '***';
  return `${(local || '*').slice(0, 1)}***@${domain}`;
}

/**
 * EmailJS server-side REST.
 *
 * PRIV-07: this service NEVER logs OTP codes, temporary passwords, reset
 * links, message bodies or full recipient addresses — only that an email was
 * queued/sent to a masked address. When EmailJS is not configured the email
 * is dropped (logged as queued/not-configured), so local dev must configure
 * EmailJS to receive OTP/reset mail; seed/demo accounts are pre-verified.
 */
@Injectable()
export class MailService {
  private logger = new Logger('Mail');
  private configured() {
    return !!(
      process.env.EMAILJS_SERVICE_ID &&
      process.env.EMAILJS_PUBLIC_KEY &&
      process.env.EMAILJS_PRIVATE_KEY
    );
  }
  private async send(
    templateId: string | undefined,
    params: Record<string, string>,
    recipient: string,
    subject: string,
  ) {
    if (!this.configured() || !templateId) {
      this.logger.log(
        `email queued to ${maskEmail(recipient)} subject="${subject}" (EmailJS not configured, not delivered)`,
      );
      return { delivered: false, fallback: true };
    }
    try {
      const res = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          service_id: process.env.EMAILJS_SERVICE_ID,
          template_id: templateId,
          user_id: process.env.EMAILJS_PUBLIC_KEY,
          accessToken: process.env.EMAILJS_PRIVATE_KEY,
          template_params: params,
        }),
      });
      if (!res.ok) throw new Error(`EmailJS responded ${res.status}`);
      this.logger.log(`email sent to ${maskEmail(recipient)} subject="${subject}"`);
      return { delivered: true, fallback: false };
    } catch (e) {
      // Status only — provider error bodies can echo template params (secrets).
      this.logger.warn(
        `email failed to ${maskEmail(recipient)} subject="${subject}": ${(e as Error).message}`,
      );
      return { delivered: false, fallback: true };
    }
  }
  sendOtp(email: string, otp: string) {
    return this.send(
      process.env.EMAILJS_TEMPLATE_OTP,
      { to_email: email, email, otp, subject: 'Your verification code' },
      email,
      'Your verification code',
    );
  }
  sendGeneric(email: string, subject: string, message: string, actionLink = '') {
    return this.send(
      process.env.EMAILJS_TEMPLATE_GENERIC,
      { to_email: email, email, subject, message, action_link: actionLink },
      email,
      subject,
    );
  }
}

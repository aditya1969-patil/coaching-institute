import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { MailService } from '../core/mail.service';
import { PushService } from '../core/push.service';
import { RealtimeService } from '../core/realtime.gateway';
import { AuditService } from '../core/notifications.service';
import { randomToken, refreshTokenHash, sha256 } from '../common/helpers';
import { isHttpUrl, isValidPhone } from '../common/validators';

export const publicUser = (u: any) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  phone: u.phone ?? null,
  avatarUrl: u.avatarUrl ?? null,
  isSuperAdmin: u.isSuperAdmin,
  emailVerified: u.emailVerified,
  mustChangePassword: !!u.mustChangePassword,
});

// Compared against when the account does not exist, so login timing does not
// reveal whether an email is registered.
const DUMMY_HASH = '$2b$10$hByC04giveK5U8HIZmuH4em8ysWfSNHHN3IaPyJJXzYQ5jnTgO/IS';
const LOCK_THRESHOLD = 5;
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000;

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private mail: MailService,
    private push: PushService,
    private realtime: RealtimeService,
    private audit: AuditService,
  ) {}

  async memberships(userId: string) {
    const rows = await this.prisma.membership.findMany({
      where: { userId, status: 'ACTIVE' },
      include: { institute: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((m) => ({
      id: m.id,
      instituteId: m.instituteId,
      role: m.role,
      status: m.status,
      institute: {
        id: m.institute.id,
        name: m.institute.name,
        slug: m.institute.slug,
        plan: m.institute.plan,
        logoUrl: m.institute.logoUrl,
        primaryColor: m.institute.primaryColor,
      },
    }));
  }

  /**
   * Issue an access token (carrying the user's current tokenVersion) plus a
   * refresh token in a rotation family. Reuse of a rotated refresh token
   * revokes the whole family (AUTH-18).
   */
  async issueTokens(user: any, familyId: string = randomUUID()) {
    const fresh =
      user.tokenVersion === undefined
        ? await this.prisma.user.findUnique({
            where: { id: user.id },
            select: { tokenVersion: true },
          })
        : user;
    const accessToken = await this.jwt.signAsync(
      {
        sub: user.id,
        email: user.email,
        name: user.name,
        isSuperAdmin: user.isSuperAdmin,
        tv: fresh?.tokenVersion ?? 0,
      },
      // Secret comes from JwtModule, which requireSecret()s it at boot.
      { expiresIn: '1h' },
    );
    const refreshToken = randomToken();
    const record = await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: refreshTokenHash(refreshToken),
        familyId,
        expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      },
    });
    return { accessToken, refreshToken, refreshRecordId: record.id };
  }

  async authPayload(user: any) {
    const { accessToken, refreshToken } = await this.issueTokens(user);
    return {
      body: { accessToken, user: publicUser(user), memberships: await this.memberships(user.id) },
      refreshToken,
    };
  }

  /** Bump tokenVersion: every outstanding access token stops working. */
  private async revokeAccessTokens(userId: string) {
    await this.prisma.user.update({
      where: { id: userId },
      data: { tokenVersion: { increment: 1 } },
    });
  }

  /**
   * OTP-01 (PR5 item 3): MailService reports whether EmailJS actually
   * accepted the mail ({ delivered }). Callers used to ignore that and
   * always claim "OTP sent", even when EmailJS was unconfigured or down.
   * Returns true only when the provider accepted the mail. NOTE: "accepted"
   * means EmailJS returned 200 (queued for delivery) — inbox delivery
   * itself cannot be verified from here, so messages must say "sent", never
   * "delivered to your inbox".
   */
  private async createOtp(userId: string, email: string): Promise<boolean> {
    const otp = String(randomInt(100000, 1000000)); // CSPRNG, not Math.random
    // verifyOtp only ever checks the newest VERIFY record, so issuing a new
    // OTP implicitly invalidates earlier ones.
    await this.prisma.otpCode.create({
      data: { userId, codeHash: sha256(otp), purpose: 'VERIFY', expiresAt: new Date(Date.now() + 10 * 60 * 1000) },
    });
    const sent = await this.mail.sendOtp(email, otp);
    return sent?.delivered === true;
  }

  async register(dto: { name: string; email: string; password: string }) {
    const email = dto.email.toLowerCase().trim();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing?.emailVerified) {
      throw new ConflictException('An account with this email already exists. Please log in.');
    }
    if (existing) {
      // AUTH-10: re-registering an unverified email must NOT overwrite the
      // original password/name — anyone can submit this form for someone
      // else's email. Only resend the OTP to the mailbox owner. If the owner
      // forgot the original password, the reset flow covers it after verify.
      const sent = await this.createOtp(existing.id, email);
      if (!sent) {
        throw new HttpException(
          'We could not send the verification email. Please try again in a moment — your account details were not changed.',
          HttpStatus.BAD_GATEWAY,
        );
      }
      return { message: 'OTP sent to your email', email };
    }
    const user = await this.prisma.user.create({
      data: {
        name: dto.name.trim(),
        email,
        passwordHash: await bcrypt.hash(dto.password, 10),
        emailVerified: false,
      },
    });
    const sent = await this.createOtp(user.id, email);
    if (!sent) {
      // Account is created and the OTP record exists; only the email failed.
      // 502 (not 500) so the client can say "email failed, retry" — the user
      // can retry registration (existing-unverified path resends) or Resend.
      throw new HttpException(
        'We could not send the verification email. Your account was created — please try resending the code.',
        HttpStatus.BAD_GATEWAY,
      );
    }
    return { message: 'OTP sent to your email', email };
  }

  async verifyOtp(dto: { email: string; otp: string }) {
    const email = dto.email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) throw new BadRequestException('Invalid OTP');
    const record = await this.prisma.otpCode.findFirst({
      where: { userId: user.id, purpose: 'VERIFY', usedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!record) throw new BadRequestException('OTP expired. Please request a new one.');
    if (record.attempts >= 5) throw new BadRequestException('Too many attempts. Request a new OTP.');
    if (record.codeHash !== sha256(dto.otp)) {
      await this.prisma.otpCode.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
      throw new BadRequestException('Invalid OTP');
    }
    await this.prisma.otpCode.update({ where: { id: record.id }, data: { usedAt: new Date() } });
    const verified = await this.prisma.user.update({ where: { id: user.id }, data: { emailVerified: true } });
    return this.authPayload(verified);
  }

  async resendOtp(emailRaw: string) {
    const email = emailRaw.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (user && !user.emailVerified) {
      const sent = await this.createOtp(user.id, email);
      if (!sent) {
        throw new HttpException(
          'We could not send the OTP email. Please check your connection and try again in a moment.',
          HttpStatus.BAD_GATEWAY,
        );
      }
      return { message: 'A new OTP has been sent to your email', email };
    }
    return { message: 'If the account exists and is unverified, an OTP has been sent', email };
  }

  async login(dto: { email: string; password: string }) {
    const email = dto.email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email } });
    // Per-account lockout/backoff (RATE-07): IP throttling alone does not stop
    // credential stuffing spread across IPs.
    if (user?.lockedUntil && user.lockedUntil > new Date()) {
      throw new HttpException(
        'Too many failed login attempts. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const passwordOk = await bcrypt.compare(dto.password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !user.passwordHash || !passwordOk) {
      if (user) {
        const failed = user.failedLoginCount + 1;
        const data: { failedLoginCount: number; lockedUntil?: Date } = { failedLoginCount: failed };
        if (failed >= LOCK_THRESHOLD) {
          // 5th failure locks 5 min, then doubling per failure, capped 60 min.
          const minutes = Math.min(5 * 2 ** (failed - LOCK_THRESHOLD), 60);
          data.lockedUntil = new Date(Date.now() + minutes * 60 * 1000);
        }
        await this.prisma.user.update({ where: { id: user.id }, data }).catch(() => undefined);
      }
      throw new UnauthorizedException('Invalid email or password');
    }
    if (user.failedLoginCount > 0 || user.lockedUntil) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { failedLoginCount: 0, lockedUntil: null },
      });
      user.failedLoginCount = 0;
      user.lockedUntil = null;
    }
    if (!user.emailVerified) throw new UnauthorizedException('Please verify your email with the OTP first');
    await this.audit.log(null, user.id, 'LOGIN', 'auth', user.id, { name: user.name, email: user.email, method: 'password' });
    return this.authPayload(user);
  }

  async refresh(refreshToken: string | undefined) {
    if (!refreshToken) throw new UnauthorizedException('Missing refresh token');
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: refreshTokenHash(refreshToken) },
      include: { user: true },
    });
    if (!record) throw new UnauthorizedException('Invalid refresh token');
    if (record.revokedAt) {
      if (record.replacedById) {
        // AUTH-18 reuse detection: an already-rotated token was presented
        // again — treat as theft and revoke the entire family plus every
        // outstanding access token for the user.
        await this.prisma.refreshToken.updateMany({
          where: {
            userId: record.userId,
            ...(record.familyId ? { familyId: record.familyId } : { id: record.id }),
            revokedAt: null,
          },
          data: { revokedAt: new Date() },
        });
        await this.revokeAccessTokens(record.userId).catch(() => undefined);
        await this.realtime.evictUser(record.userId).catch(() => undefined);
      }
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (record.expiresAt < new Date()) throw new UnauthorizedException('Invalid refresh token');
    // Rotation within the same family; link old -> new for reuse detection.
    const tokens = await this.issueTokens(record.user, record.familyId ?? randomUUID());
    await this.prisma.refreshToken.update({
      where: { id: record.id },
      data: { revokedAt: new Date(), replacedById: tokens.refreshRecordId },
    });
    return {
      body: {
        accessToken: tokens.accessToken,
        user: publicUser(record.user),
        memberships: await this.memberships(record.user.id),
      },
      refreshToken: tokens.refreshToken,
    };
  }

  /**
   * Logout (AUTH-16/PWA-07): revoke all refresh tokens, bump tokenVersion so
   * the access token dies immediately, delete push subscriptions, and
   * disconnect live sockets. Identifies the user from the refresh cookie, or
   * from a still-valid access token when no cookie is present.
   */
  async logout(refreshToken: string | undefined, accessToken?: string) {
    let userId: string | null = null;
    if (refreshToken) {
      const record = await this.prisma.refreshToken.findUnique({
        where: { tokenHash: refreshTokenHash(refreshToken) },
        select: { userId: true },
      });
      userId = record?.userId ?? null;
    }
    if (!userId && accessToken) {
      try {
        const payload = await this.jwt.verifyAsync(accessToken);
        userId = payload.sub ?? null;
      } catch {
        userId = null;
      }
    }
    if (userId) {
      await this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.revokeAccessTokens(userId).catch(() => undefined);
      await this.push.deleteForUser(userId);
      await this.realtime.evictUser(userId).catch(() => undefined);
    }
    return { message: 'Logged out' };
  }

  async forgotPassword(emailRaw: string) {
    const email = emailRaw.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (user) {
      // OTP-01 note: unlike register/resend, this message stays deliberately
      // generic — reporting a mail failure here would reveal whether the
      // email is registered (enumeration). The failure is still logged
      // server-side by MailService (masked address) for ops to see.
      const token = randomToken();
      await this.prisma.otpCode.updateMany({
        where: { userId: user.id, purpose: 'RESET', usedAt: null },
        data: { usedAt: new Date() },
      });
      await this.prisma.otpCode.create({
        data: { userId: user.id, codeHash: sha256(token), purpose: 'RESET', expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
      });
      const link = `${process.env.CLIENT_URL || 'http://localhost:3000'}/forgot-password?token=${token}`;
      await this.mail.sendGeneric(email, 'Reset your password', 'Click the link to reset your password (valid 1 hour).', link);
    }
    return { message: 'If the account exists, a reset link has been sent' };
  }

  async resetPassword(dto: { token: string; password: string }) {
    const record = await this.prisma.otpCode.findFirst({
      where: { codeHash: sha256(dto.token), purpose: 'RESET', usedAt: null, expiresAt: { gt: new Date() } },
    });
    if (!record) throw new BadRequestException('Invalid or expired reset link');
    await this.prisma.user.update({
      where: { id: record.userId },
      data: {
        passwordHash: await bcrypt.hash(dto.password, 10),
        emailVerified: true,
        mustChangePassword: false,
        failedLoginCount: 0,
        lockedUntil: null,
        tokenVersion: { increment: 1 },
      },
    });
    await this.prisma.otpCode.update({ where: { id: record.id }, data: { usedAt: new Date() } });
    await this.prisma.refreshToken.updateMany({
      where: { userId: record.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.realtime.evictUser(record.userId).catch(() => undefined);
    await this.audit.log(null, record.userId, 'PASSWORD_RESET', 'auth', record.userId);
    return { message: 'Password reset successful. Please log in.' };
  }

  /**
   * Change password (also the temp-password forced-change endpoint, ENQ-11).
   * Returns a fresh token pair: tokenVersion is bumped so every other
   * session's access token dies, and other refresh tokens are revoked.
   */
  async changePassword(userId: string, dto: { currentPassword: string; newPassword: string }) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('User not found');
    if (!user.passwordHash || !(await bcrypt.compare(dto.currentPassword, user.passwordHash))) {
      throw new BadRequestException('Current password is incorrect');
    }
    if (await bcrypt.compare(dto.newPassword, user.passwordHash)) {
      throw new BadRequestException('New password must be different from the current password');
    }
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        passwordHash: await bcrypt.hash(dto.newPassword, 10),
        mustChangePassword: false,
        failedLoginCount: 0,
        lockedUntil: null,
        tokenVersion: { increment: 1 },
      },
    });
    await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.audit.log(null, userId, 'PASSWORD_CHANGE', 'auth', userId, { name: updated.name, email: updated.email });
    return this.authPayload(updated);
  }

  async googleLogin(profile: { googleId: string; email: string; name: string; avatarUrl?: string }) {
    const email = profile.email?.toLowerCase().trim();
    if (!email) throw new BadRequestException('Google account has no email address');
    let user = await this.prisma.user.findFirst({
      where: { OR: [{ googleId: profile.googleId }, { email }] },
    });
    if (!user) {
      user = await this.prisma.user.create({
        data: {
          name: profile.name,
          email,
          googleId: profile.googleId,
          avatarUrl: profile.avatarUrl && isHttpUrl(profile.avatarUrl) ? profile.avatarUrl : null,
          emailVerified: true,
        },
      });
    } else if (!user.googleId) {
      // Linking Google to an existing password account: Google proves mailbox
      // ownership. If the account was never email-verified, its password may
      // have been set by someone else pre-registering this email (AUTH-10
      // pattern) — drop that password and kill its sessions.
      const unverified = !user.emailVerified;
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: {
          googleId: profile.googleId,
          emailVerified: true,
          ...(unverified
            ? { passwordHash: null, tokenVersion: { increment: 1 } }
            : {}),
        },
      });
      if (unverified) {
        await this.prisma.refreshToken.updateMany({
          where: { userId: user.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
    }
    await this.audit.log(null, user.id, 'LOGIN', 'auth', user.id, { name: user.name, email: user.email, method: 'google' });
    return this.authPayload(user);
  }

  /**
   * One-time code that lets the web app finish Google sign-in same-origin.
   * The API refresh cookie is cross-site (Render vs Vercel) and browsers may
   * block it, which left Google users with an account but no session. Only
   * the sha256 hash is stored; the code expires in 2 minutes and any prior
   * unused code for the user is invalidated.
   */
  async createGoogleExchangeCode(userId: string): Promise<string> {
    const code = randomBytes(32).toString('base64url');
    await this.prisma.otpCode.updateMany({
      where: { userId, purpose: 'GOOGLE_EXCHANGE', usedAt: null },
      data: { usedAt: new Date() },
    });
    await this.prisma.otpCode.create({
      data: {
        userId,
        codeHash: sha256(code),
        purpose: 'GOOGLE_EXCHANGE',
        expiresAt: new Date(Date.now() + 2 * 60 * 1000),
      },
    });
    return code;
  }

  /** Exchange a one-time Google sign-in code for a full session payload. */
  async exchangeGoogleCode(code: string) {
    const invalid = () =>
      new UnauthorizedException('Invalid or expired Google sign-in code. Please try again.');
    const record = await this.prisma.otpCode.findFirst({
      where: {
        codeHash: sha256(code),
        purpose: 'GOOGLE_EXCHANGE',
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
    if (!record) throw invalid();
    // Atomic single-use: only the request that flips usedAt from null wins,
    // so the same code can never be exchanged twice, even concurrently.
    const claimed = await this.prisma.otpCode.updateMany({
      where: { id: record.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (claimed.count !== 1) throw invalid();
    const user = await this.prisma.user.findUnique({ where: { id: record.userId } });
    if (!user) throw invalid();
    return this.authPayload(user);
  }

  async updateMe(userId: string, dto: { name?: string; phone?: string; avatarUrl?: string }) {
    const data: Record<string, string | null> = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim().replace(/\s+/g, ' ');
      if (name.length < 2 || name.length > 100 || /[<>]/.test(name)) {
        throw new BadRequestException('name must be 2-100 characters');
      }
      data.name = name;
    }
    if (dto.phone !== undefined) {
      const phone = dto.phone.trim();
      if (phone !== '' && !isValidPhone(phone)) {
        throw new BadRequestException('phone must be a valid phone number (7-15 digits)');
      }
      data.phone = phone === '' ? null : phone;
    }
    if (dto.avatarUrl !== undefined) {
      const avatarUrl = dto.avatarUrl.trim();
      if (avatarUrl !== '' && !isHttpUrl(avatarUrl)) {
        throw new BadRequestException('avatarUrl must be a valid http(s) URL');
      }
      data.avatarUrl = avatarUrl === '' ? null : avatarUrl;
    }
    await this.prisma.user.update({ where: { id: userId }, data });
    return this.me(userId);
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('User not found');
    return { user: publicUser(user), memberships: await this.memberships(userId) };
  }
}

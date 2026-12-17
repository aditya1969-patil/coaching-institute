import { Body, Controller, Get, HttpException, HttpStatus, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { CurrentUser, NoTenant, Public, RequestUser } from '../common/decorators';
import { isUploadPath, NAME_REGEX, Trim, TrimCollapse } from '../common/validators';

export class RegisterDto {
  @TrimCollapse() @IsString() @MinLength(2) @MaxLength(100) @Matches(NAME_REGEX, { message: 'name contains invalid characters' }) name!: string;
  @Trim() @IsEmail() @MaxLength(254) email!: string;
  @IsString() @MinLength(8) @MaxLength(128) password!: string;
}
export class VerifyOtpDto {
  @Trim() @IsEmail() @MaxLength(254) email!: string;
  @Trim() @IsString() @Matches(/^\d{6}$/, { message: 'otp must be 6 digits' }) otp!: string;
}
export class EmailDto {
  @Trim() @IsEmail() @MaxLength(254) email!: string;
}
export class LoginDto {
  @Trim() @IsEmail() @MaxLength(254) email!: string;
  @IsString() @MinLength(1) @MaxLength(128) password!: string;
}
export class ResetDto {
  @IsString() @MaxLength(256) token!: string;
  @IsString() @MinLength(8) @MaxLength(128) password!: string;
}
export class ChangePasswordDto {
  @IsString() @MinLength(1) @MaxLength(128) currentPassword!: string;
  @IsString() @MinLength(8) @MaxLength(128) newPassword!: string;
}
export class GoogleExchangeDto {
  @Trim() @IsString() @MinLength(1) @MaxLength(256) code!: string;
}
export class UpdateMeDto {
  @IsOptional() @TrimCollapse() @IsString() @MinLength(2) @MaxLength(100) @Matches(NAME_REGEX, { message: 'name contains invalid characters' }) name?: string;
  // Empty string clears the field; otherwise it must be a real phone number.
  @IsOptional() @Trim() @Matches(/^$|^\+?[0-9][0-9\s-]{5,18}[0-9]$/, { message: 'phone must be a valid phone number (7-15 digits)' }) @MaxLength(20) phone?: string;
  @IsOptional() @Trim() @MaxLength(2048) avatarUrl?: string;
}

function setRefreshCookie(res: Response, token: string) {
  const sameSite = (process.env.COOKIE_SAMESITE || (process.env.NODE_ENV === 'production' ? 'none' : 'lax')) as any;
  res.cookie('refreshToken', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production' || sameSite === 'none',
    sameSite,
    maxAge: 30 * 24 * 3600 * 1000,
    path: '/',
  });
}

class GoogleGuard extends AuthGuard('google') {
  canActivate(ctx: any) {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      throw new HttpException('Google login is not configured on this server', HttpStatus.NOT_IMPLEMENTED);
    }
    return super.canActivate(ctx);
  }
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private auth: AuthService) {}

  @Public() @Throttle({ default: { limit: 10, ttl: 60_000 } }) @Post('register') register(@Body() dto: RegisterDto) { return this.auth.register(dto); }
  @Public() @Throttle({ default: { limit: 5, ttl: 60_000 } }) @Post('resend-otp') resend(@Body() dto: EmailDto) { return this.auth.resendOtp(dto.email); }
  @Public() @Throttle({ default: { limit: 5, ttl: 60_000 } }) @Post('forgot-password') forgot(@Body() dto: EmailDto) { return this.auth.forgotPassword(dto.email); }
  @Public() @Throttle({ default: { limit: 10, ttl: 60_000 } }) @Post('reset-password') reset(@Body() dto: ResetDto) { return this.auth.resetPassword(dto); }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('verify-otp')
  async verify(@Body() dto: VerifyOtpDto, @Res({ passthrough: true }) res: Response) {
    const { body, refreshToken } = await this.auth.verifyOtp(dto);
    setRefreshCookie(res, refreshToken);
    return body;
  }

  @Public()
  // Per-IP throttle plus per-account lockout in AuthService.login (RATE-06/07).
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('login')
  async login(@Body() dto: LoginDto, @Res({ passthrough: true }) res: Response) {
    const { body, refreshToken } = await this.auth.login(dto);
    setRefreshCookie(res, refreshToken);
    return body;
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('refresh')
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { body, refreshToken } = await this.auth.refresh((req as any).cookies?.refreshToken);
    setRefreshCookie(res, refreshToken);
    return body;
  }

  @Public()
  @Post('logout')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    const out = await this.auth.logout((req as any).cookies?.refreshToken, bearer);
    // Clear with the same attributes used when setting, else browsers keep it.
    const sameSite = (process.env.COOKIE_SAMESITE || (process.env.NODE_ENV === 'production' ? 'none' : 'lax')) as any;
    res.clearCookie('refreshToken', {
      path: '/', httpOnly: true, sameSite,
      secure: process.env.NODE_ENV === 'production' || sameSite === 'none',
    });
    return out;
  }

  @NoTenant()
  @ApiBearerAuth()
  @Get('me')
  me(@CurrentUser() user: RequestUser) { return this.auth.me(user.id); }

  @NoTenant()
  @ApiBearerAuth()
  @Patch('me')
  updateMe(@CurrentUser() user: RequestUser, @Body() dto: UpdateMeDto) {
    // avatarUrl scheme is enforced in the service (empty string = clear).
    if (dto.avatarUrl && dto.avatarUrl.trim() !== '' && !isUploadPath(dto.avatarUrl.trim())) {
      const probe = { avatarUrl: dto.avatarUrl };
      // Reuse the shared validator logic via a direct check:
      try {
        const u = new URL(probe.avatarUrl.trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
      } catch {
        throw new HttpException('avatarUrl must be a valid http(s) URL', HttpStatus.BAD_REQUEST);
      }
    }
    return this.auth.updateMe(user.id, dto);
  }

  /**
   * Forced temp-password change (ENQ-11) and normal password change.
   * Allowed through MustChangePasswordGuard. Returns a fresh
   * { accessToken, user, memberships } body and sets a new refresh cookie;
   * all other sessions are revoked.
   */
  @NoTenant()
  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('change-password')
  async changePassword(
    @CurrentUser() user: RequestUser,
    @Body() dto: ChangePasswordDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { body, refreshToken } = await this.auth.changePassword(user.id, dto);
    setRefreshCookie(res, refreshToken);
    return body;
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('google/exchange')
  async googleExchange(@Body() dto: GoogleExchangeDto, @Res({ passthrough: true }) res: Response) {
    const { body, refreshToken } = await this.auth.exchangeGoogleCode(dto.code);
    setRefreshCookie(res, refreshToken);
    return body;
  }

  @Public()
  @UseGuards(GoogleGuard)
  @Get('google')
  google() { return { message: 'Redirecting to Google' }; }

  @Public()
  @UseGuards(GoogleGuard)
  @Get('google/callback')
  async googleCallback(@Req() req: Request, @Res() res: Response) {
    const profile = (req as any).user;
    const { body, refreshToken } = await this.auth.googleLogin(profile);
    // AUTH-21: no token in the URL (history/logs/referrer leak). The code
    // below is NOT a token: it is a one-time exchange code (OAuth
    // authorization-code pattern) — hashed at rest, single-use, 2-minute
    // expiry — which the web callback page exchanges same-origin via its
    // BFF for { accessToken, user, memberships } plus a first-party refresh
    // cookie. The API-origin refresh cookie is still set as a legacy
    // fallback, but browsers may block it cross-site (Render vs Vercel),
    // which is exactly why the exchange code exists.
    setRefreshCookie(res, refreshToken);
    const code = await this.auth.createGoogleExchangeCode(body.user.id);
    const client = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
    res.redirect(`${client}/auth/callback?code=${encodeURIComponent(code)}`);
  }
}

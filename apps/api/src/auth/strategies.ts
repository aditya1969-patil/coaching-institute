import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Strategy as GoogleStrategy, Profile } from 'passport-google-oauth20';
import { PrismaService } from '../prisma/prisma.service';
import { requireSecret } from '../common/env';
import { RequestUser } from '../common/decorators';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private prisma: PrismaService;
  constructor(prisma: PrismaService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      // No fallback secret: boot fails naming the variable (AUTH-20).
      secretOrKey: requireSecret('JWT_ACCESS_SECRET'),
    });
    this.prisma = prisma;
  }

  /**
   * The DB is the source of truth, not the token claims: tokenVersion must
   * match (logout / password reset / refresh-reuse bump it, revoking every
   * outstanding access token — AUTH-16), and isSuperAdmin /
   * mustChangePassword are read fresh so stale claims cannot persist.
   * Tokens issued before this fix carry no `tv` and are rejected.
   */
  async validate(payload: any): Promise<RequestUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        name: true,
        isSuperAdmin: true,
        tokenVersion: true,
        mustChangePassword: true,
      },
    });
    if (!user || payload.tv !== user.tokenVersion) {
      throw new UnauthorizedException('Invalid or expired token');
    }
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      isSuperAdmin: user.isSuperAdmin,
      mustChangePassword: user.mustChangePassword,
    };
  }
}

@Injectable()
export class GoogleOAuthStrategy extends PassportStrategy(GoogleStrategy, 'google') {
  constructor() {
    super({
      clientID: process.env.GOOGLE_CLIENT_ID || 'not-configured',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || 'not-configured',
      callbackURL: process.env.GOOGLE_CALLBACK_URL || 'http://localhost:4000/api/v1/auth/google/callback',
      scope: ['email', 'profile'],
    });
  }
  validate(_at: string, _rt: string, profile: Profile) {
    return {
      googleId: profile.id,
      email: profile.emails?.[0]?.value ?? '',
      name: profile.displayName,
      avatarUrl: profile.photos?.[0]?.value,
    };
  }
}

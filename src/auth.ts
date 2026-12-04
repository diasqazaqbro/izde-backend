import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  Body,
  type CanActivate,
  Controller,
  type ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectDataSource } from '@nestjs/typeorm';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import argon2 from 'argon2';
import type { Request, Response } from 'express';
import { DataSource, MoreThan } from 'typeorm';
import {
  ACCESS,
  CurrentUser,
  Public,
  SignedIn,
  type Access,
  type AuthedRequest,
  type SessionUser,
} from './access.js';
import { config } from './config.js';
import { Session, UniversityDomain, User } from './entities.js';
import { credentials, registration } from './schemas.js';

export const SESSION_COOKIE = 'izde_sid';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
// Per client IP (Express req.ip behind the Next.js proxy, see main.ts).
export const AUTH_LIMIT = { default: { limit: 10, ttl: 10 * 60 * 1000 } };

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

function readCookie(req: Request, name: string) {
  for (const part of (req.headers.cookie ?? '').split(/;\s*/)) {
    if (part.startsWith(`${name}=`)) return part.slice(name.length + 1);
  }
  return undefined;
}

export function toMe(user: User): SessionUser {
  const u = user.university;
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    universityId: user.universityId,
    university: u ? { name: u.name, slug: u.slug, status: u.status } : null,
  };
}

@Injectable()
export class AuthService {
  // Verifying against this when the email is unknown makes both failures take the same time.
  private readonly dummyHash = argon2.hash(randomBytes(16).toString('hex'));

  constructor(@InjectDataSource() private readonly db: DataSource) {}

  hashPassword(password: string) {
    return argon2.hash(password);
  }

  async userFromRequest(req: Request): Promise<SessionUser | null> {
    const token = readCookie(req, SESSION_COOKIE);
    if (!token || token.length > 100) return null;
    const session = await this.db.getRepository(Session).findOne({
      where: { id: hashToken(token), expiresAt: MoreThan(new Date()) },
      relations: { user: { university: true } },
    });
    return session ? toMe(session.user) : null;
  }

  async startSession(res: Response, userId: string) {
    const token = randomBytes(32).toString('base64url');
    await this.db.getRepository(Session).insert({
      id: hashToken(token),
      userId,
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    });
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.cookieSecure,
      path: '/',
      maxAge: SESSION_TTL_MS,
    });
  }

  async endSession(req: Request, res: Response) {
    const token = readCookie(req, SESSION_COOKIE);
    if (token) await this.db.getRepository(Session).delete({ id: hashToken(token) });
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  async checkPassword(email: string, password: string): Promise<User | null> {
    const user = await this.db.getRepository(User).findOne({
      where: { email },
      select: { id: true, passwordHash: true },
    });
    const ok = await argon2.verify(user?.passwordHash ?? (await this.dummyHash), password);
    return user && ok ? user : null;
  }
}

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
  ) {}

  async canActivate(ctx: ExecutionContext) {
    const access = this.reflector.getAllAndOverride<Access | undefined>(ACCESS, [ctx.getHandler(), ctx.getClass()]);
    if (access === 'public') return true;
    if (!access) throw new ForbiddenException({ code: 'forbidden' });

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const user = await this.auth.userFromRequest(req);
    if (!user) throw new UnauthorizedException({ code: 'signed_out' });
    req.user = user;
    if (access === 'signed-in') return true;

    if (!access.includes(user.role)) throw new ForbiddenException({ code: 'forbidden' });
    if (user.role !== 'superadmin' && user.university?.status !== 'active') {
      throw new ForbiddenException({ code: 'pending' });
    }
    return true;
  }
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @InjectDataSource() private readonly db: DataSource,
  ) {}

  @Post('login')
  @HttpCode(200)
  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle(AUTH_LIMIT)
  async login(
    @Body({ schema: credentials }) body: { email: string; password: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = await this.auth.checkPassword(body.email, body.password);
    // One answer for "no such email" and "wrong password"
    if (!user) throw new UnauthorizedException({ code: 'bad_credentials' });
    await this.auth.startSession(res, user.id);
    return this.me(user.id);
  }

  @Post('register')
  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle(AUTH_LIMIT)
  async register(
    @Body({ schema: registration }) body: { email: string; password: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const domain = body.email.slice(body.email.lastIndexOf('@') + 1);
    const found = await this.db
      .getRepository(UniversityDomain)
      .findOne({ where: { domain }, relations: { university: true } });
    // Same answer for an unknown domain and a university that is not approved yet
    if (found?.university.status !== 'active') throw new BadRequestException({ code: 'domain_not_allowed' });

    const { id } = await this.db.getRepository(User).save({
      email: body.email,
      passwordHash: await this.auth.hashPassword(body.password),
      role: 'student',
      universityId: found.universityId,
    });
    await this.auth.startSession(res, id);
    return this.me(id);
  }

  @Post('logout')
  @HttpCode(204)
  @Public()
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.endSession(req, res);
  }

  @Get('me')
  @SignedIn()
  getMe(@CurrentUser() user: SessionUser) {
    return user;
  }

  private async me(id: string) {
    return toMe(await this.db.getRepository(User).findOneOrFail({ where: { id }, relations: { university: true } }));
  }
}

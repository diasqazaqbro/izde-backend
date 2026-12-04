import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import { Public, Roles } from './access.js';
import { AUTH_LIMIT, AuthService, toMe } from './auth.js';
import { University, UniversityDomain, User } from './entities.js';
import * as s from './schemas.js';
import { z } from 'zod';

const application = z.strictObject({
  name: z.string().trim().min(2).max(200),
  slug: s.slug,
  domain: s.domain,
  email: s.email,
  password: s.newPassword,
});

@Controller()
export class UniversitiesController {
  constructor(
    private readonly auth: AuthService,
    @InjectDataSource() private readonly db: DataSource,
  ) {}

  // A university applies: it starts as pending with its first domain and its admin, who is signed in right away.
  @Post('universities')
  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle(AUTH_LIMIT)
  async apply(@Body({ schema: application }) body: z.infer<typeof application>, @Res({ passthrough: true }) res: Response) {
    if (s.RESERVED_SLUGS.has(body.slug)) throw new BadRequestException({ code: 'slug_taken' });
    if (!body.email.endsWith(`@${body.domain}`)) throw new BadRequestException({ code: 'email_domain' });
    const passwordHash = await this.auth.hashPassword(body.password);

    const user = await this.db.transaction(async (m) => {
      const uni = await m.save(University, { name: body.name, slug: body.slug, status: 'pending' });
      await m.save(UniversityDomain, { universityId: uni.id, domain: body.domain });
      return m.save(User, { email: body.email, passwordHash, role: 'admin', universityId: uni.id, university: uni });
    });
    await this.auth.startSession(res, user.id);
    return toMe(user);
  }

  // Public page /<slug>: pending and unknown universities look the same.
  @Get('universities/:slug')
  @Public()
  async bySlug(@Param('slug', { schema: z.string().max(40) }) slug: string) {
    const uni = await this.db.getRepository(University).findOneBy({ slug: slug.toLowerCase(), status: 'active' });
    if (!uni) throw new NotFoundException({ code: 'not_found' });
    return { name: uni.name, slug: uni.slug };
  }

  @Get('superadmin/universities')
  @Roles('superadmin')
  async list() {
    // ponytail: three small queries grouped in memory; paginate when there are hundreds of universities
    const [unis, domains, admins] = await Promise.all([
      this.db.getRepository(University).find({ order: { createdAt: 'DESC' } }),
      this.db.getRepository(UniversityDomain).find({ order: { domain: 'ASC' } }),
      this.db.getRepository(User).find({ where: { role: 'admin' }, order: { email: 'ASC' } }),
    ]);
    return unis.map((u) => ({
      id: u.id,
      name: u.name,
      slug: u.slug,
      status: u.status,
      createdAt: u.createdAt,
      domains: domains.filter((d) => d.universityId === u.id).map((d) => d.domain),
      admins: admins.filter((a) => a.universityId === u.id).map((a) => a.email),
    }));
  }

  @Post('superadmin/universities/:id/approve')
  @HttpCode(204)
  @Roles('superadmin')
  async approve(@Param('id', ParseUUIDPipe) id: string) {
    const { affected } = await this.db.getRepository(University).update({ id }, { status: 'active' });
    if (!affected) throw new NotFoundException({ code: 'not_found' });
  }
}

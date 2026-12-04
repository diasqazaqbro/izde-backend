import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import { CurrentUser, Roles, tenant, type SessionUser } from './access.js';
import { UNIVERSITY_ROLES, UniversityDomain, User } from './entities.js';
import * as s from './schemas.js';

// The university admin's cabinet. Every query is scoped by the university from the session,
// and a record of another university answers 404, as if it did not exist.

const roleChange = z.strictObject({ role: z.enum(UNIVERSITY_ROLES) });
const newDomain = z.strictObject({ domain: s.domain });

@Controller('admin')
@Roles('admin')
export class AdminController {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  @Get('users')
  users(@CurrentUser() me: SessionUser) {
    return this.db.getRepository(User).find({
      where: { universityId: tenant(me) },
      select: { id: true, email: true, role: true, createdAt: true },
      order: { email: 'ASC' },
    });
  }

  @Patch('users/:id')
  @HttpCode(204)
  async setRole(
    @CurrentUser() me: SessionUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: roleChange }) body: z.infer<typeof roleChange>,
  ) {
    if (id === me.id) throw new BadRequestException({ code: 'self' }); // an admin cannot lock themselves out
    const { affected } = await this.db.getRepository(User).update({ id, universityId: tenant(me) }, { role: body.role });
    if (!affected) throw new NotFoundException({ code: 'not_found' });
  }

  @Delete('users/:id')
  @HttpCode(204)
  async deleteUser(@CurrentUser() me: SessionUser, @Param('id', ParseUUIDPipe) id: string) {
    if (id === me.id) throw new BadRequestException({ code: 'self' });
    const { affected } = await this.db.getRepository(User).delete({ id, universityId: tenant(me) });
    if (!affected) throw new NotFoundException({ code: 'not_found' });
  }

  @Get('domains')
  domains(@CurrentUser() me: SessionUser) {
    return this.db.getRepository(UniversityDomain).find({
      where: { universityId: tenant(me) },
      select: { id: true, domain: true },
      order: { domain: 'ASC' },
    });
  }

  @Post('domains')
  async addDomain(@CurrentUser() me: SessionUser, @Body({ schema: newDomain }) body: z.infer<typeof newDomain>) {
    const { id, domain } = await this.db
      .getRepository(UniversityDomain)
      .save({ universityId: tenant(me), domain: body.domain });
    return { id, domain };
  }

  @Delete('domains/:id')
  @HttpCode(204)
  async deleteDomain(@CurrentUser() me: SessionUser, @Param('id', ParseUUIDPipe) id: string) {
    const { affected } = await this.db.getRepository(UniversityDomain).delete({ id, universityId: tenant(me) });
    if (!affected) throw new NotFoundException({ code: 'not_found' });
  }
}

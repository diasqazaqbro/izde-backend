import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminController } from './admin.js';
import { AccessGuard, AUTH_LIMIT, AuthController, AuthService } from './auth.js';
import { dataSourceOptions } from './data-source.js';
import { DocumentsController } from './documents.js';
import { Embedder } from './embed.js';
import { UniversitiesController } from './universities.js';

@Module({
  imports: [
    TypeOrmModule.forRoot(dataSourceOptions),
    // Used only by the routes with ThrottlerGuard (sign-in, registration, applications); in memory, one process.
    // "ip" counts per client address, "email" per address typed into the form: the second one holds even when
    // the client address cannot be trusted (see docs/SECURITY.md).
    ThrottlerModule.forRoot([
      { name: 'ip', ...AUTH_LIMIT },
      { name: 'email', ...AUTH_LIMIT, getTracker: (req) => String(req.body?.email ?? '').trim().toLowerCase().slice(0, 254) },
    ]),
  ],
  controllers: [AuthController, UniversitiesController, AdminController, DocumentsController],
  providers: [AuthService, Embedder, { provide: APP_GUARD, useClass: AccessGuard }],
})
export class AppModule {}

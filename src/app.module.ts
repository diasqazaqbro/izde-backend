import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminController } from './admin.js';
import { AccessGuard, AuthController, AuthService } from './auth.js';
import { dataSourceOptions } from './data-source.js';
import { DocumentsController } from './documents.js';
import { UniversitiesController } from './universities.js';

@Module({
  imports: [
    TypeOrmModule.forRoot(dataSourceOptions),
    // Limits are set per route with @Throttle (sign-in, registration, applications); in memory, one process.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 60 }]),
  ],
  controllers: [AuthController, UniversitiesController, AdminController, DocumentsController],
  providers: [AuthService, { provide: APP_GUARD, useClass: AccessGuard }],
})
export class AppModule {}

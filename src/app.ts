import {
  type ArgumentsHost,
  BadRequestException,
  Catch,
  ConflictException,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import { BaseExceptionFilter, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { QueryFailedError } from 'typeorm';
import { AppModule } from './app.module.js';
import { config } from './config.js';

// Unique constraints (named in the migration) become error codes the frontend translates.
const UNIQUE: Record<string, string> = {
  university_slug_key: 'slug_taken',
  university_domain_domain_key: 'domain_taken',
  user_email_key: 'email_taken',
};

@Catch(QueryFailedError)
class UniqueViolationFilter extends BaseExceptionFilter {
  catch(e: QueryFailedError & { driverError?: { code?: string; constraint?: string } }, host: ArgumentsHost) {
    const { code, constraint } = e.driverError ?? {};
    const known = code === '23505' && constraint ? UNIQUE[constraint] : undefined;
    super.catch(known ? new ConflictException({ code: known }) : e, host);
  }
}

export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn'] });
  // The browser talks to Next.js, which proxies /api here with X-Forwarded-For. Trusting one hop makes req.ip
  // the last address in it. Next keeps a client-sent X-Forwarded-For, so in production a reverse proxy in front
  // must overwrite it; the per-email limit (app.module.ts) does not depend on it.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req: { method: string; headers: Record<string, string | undefined> }, res: any, next: () => void) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // CSRF: on top of SameSite=Lax, a browser request that changes something must come from the frontend
    const origin = req.headers.origin;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && origin && origin !== config.frontendOrigin) {
      return res.status(403).json({ code: 'bad_origin' });
    }
    next();
  });
  app.useGlobalPipes(
    new StandardSchemaValidationPipe({
      exceptionFactory: (issues) =>
        new BadRequestException({
          code: 'invalid',
          fields: [...new Set(issues.map((i) => i.path?.map((p) => (typeof p === 'object' ? p.key : p)).join('.')))],
        }),
    }),
  );
  app.useGlobalFilters(new UniqueViolationFilter(app.getHttpAdapter()));
  return app;
}

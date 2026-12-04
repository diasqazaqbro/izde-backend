import { createParamDecorator, type ExecutionContext, ForbiddenException, SetMetadata } from '@nestjs/common';
import type { Request } from 'express';
import type { Role } from './entities.js';

// Every route handler declares who may call it; AccessGuard (auth.ts) checks it on each request.
// A handler without a declaration answers 403, so a new endpoint is closed until someone opens it on purpose.
export type Access = 'public' | 'signed-in' | Role[];
export const ACCESS = 'access';

/** No session needed. */
export const Public = () => SetMetadata(ACCESS, 'public');
/** Any session, including the admin of a university that is still pending. */
export const SignedIn = () => SetMetadata(ACCESS, 'signed-in');
/** One of these roles, and the university must be active (the superadmin has none). */
export const Roles = (...roles: Role[]) => SetMetadata(ACCESS, roles);

export interface SessionUser {
  id: string;
  email: string;
  role: Role;
  universityId: string | null; // the only source of the tenant for every query
  university: { name: string; slug: string; status: 'pending' | 'active' } | null;
}

export type AuthedRequest = Request & { user?: SessionUser };

export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthedRequest>().user!,
);

/** universityId of a university user; route guards make sure it exists. */
export function tenant(user: SessionUser): string {
  if (!user.universityId) throw new ForbiddenException({ code: 'forbidden' });
  return user.universityId;
}

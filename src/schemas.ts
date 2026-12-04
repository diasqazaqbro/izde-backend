import { z } from 'zod';

// Request schemas are strict: an unknown key (say, universityId) is a 400, never silently used.

export const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const newPassword = z.string().min(8).max(128); // the cap keeps argon2 cheap on huge inputs
export const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
export const slug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/);

// Top-level pages of the frontend: /<slug> must not shadow them.
export const RESERVED_SLUGS = new Set([
  'admin',
  'api',
  'chat',
  'connect',
  'docs',
  'login',
  'pending',
  'pricing',
  'register',
  'search',
  'superadmin',
]);

export const credentials = z.strictObject({ email, password: z.string().min(1).max(128) });
export const registration = z.strictObject({ email, password: newPassword });

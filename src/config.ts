import { fileURLToPath } from 'node:url';

// One .env at the repo root serves docker compose and the backend (src/ and dist/ are both two levels below it).
try {
  process.loadEnvFile(fileURLToPath(new URL('../../.env', import.meta.url)));
} catch {
  // no .env: the variables come from the environment
}

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`${name} is not set, see .env.example`);
  return value;
}

const test = process.env.NODE_ENV === 'test';

export const config = {
  db: {
    host: env('POSTGRES_HOST', 'localhost'),
    port: Number(env('POSTGRES_PORT', '5433')),
    username: env('POSTGRES_USER'),
    password: env('POSTGRES_PASSWORD'),
    database: env('POSTGRES_DB') + (test ? '_test' : ''),
  },
  port: Number(env('BACKEND_PORT', '4000')),
  frontendOrigin: env('FRONTEND_ORIGIN', 'http://localhost:3000'),
  cookieSecure: env('COOKIE_SECURE', 'false') === 'true',
  // the ML service (ml/); tests run a fake one on this port (test/fake-ml.ts)
  mlUrl: test ? 'http://127.0.0.1:4101' : env('ML_URL', 'http://127.0.0.1:8000'),
  uploadDir: fileURLToPath(new URL(test ? '../uploads/test' : '../uploads', import.meta.url)),
};

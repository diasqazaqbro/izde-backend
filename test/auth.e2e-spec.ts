import type { DataSource } from 'typeorm';
import { User } from '../src/entities.js';
import { makeUniversity, startApp } from './helpers.js';

let ctx: Awaited<ReturnType<typeof startApp>>;
let db: DataSource;
let ip = 0;
// Rate limits count per client address; give each test its own (the app trusts one proxy hop, like Next.js).
const fresh = () => `10.0.0.${++ip}`;

beforeAll(async () => {
  ctx = await startApp();
  db = ctx.db;
});
afterAll(() => ctx.app.close());

function cookieOf(res: { headers: Record<string, unknown> }) {
  const raw = ([] as string[]).concat((res.headers['set-cookie'] as string[]) ?? []).find((c) => c.startsWith('izde_sid='));
  return raw?.split(';')[0];
}

describe('university application', () => {
  const form = (slug: string) => ({
    name: 'Test University',
    slug,
    domain: `${slug}.test`,
    email: `rector@${slug}.test`,
    password: 'long-enough-1',
  });

  it('creates a pending university, its domain and a signed-in admin', async () => {
    const res = await ctx.http().post('/universities').set('X-Forwarded-For', fresh()).send(form('apply-ok')).expect(201);
    expect(res.body).toMatchObject({ role: 'admin', university: { slug: 'apply-ok', status: 'pending' } });
    const cookie = cookieOf(res)!;
    expect(res.headers['set-cookie'][0]).toMatch(/HttpOnly/);
    expect(res.headers['set-cookie'][0]).toMatch(/SameSite=Lax/);
    expect(res.body).not.toHaveProperty('passwordHash');
    await ctx.http().get('/auth/me').set('Cookie', cookie).expect(200);
    // the public page stays hidden until approval
    await ctx.http().get('/universities/apply-ok').expect(404);
    const stored = await db.getRepository(User).findOne({ where: { email: 'rector@apply-ok.test' }, select: { passwordHash: true } });
    expect(stored!.passwordHash).toMatch(/^\$argon2/);
  });

  it('rejects taken and reserved addresses, a taken domain and a foreign email', async () => {
    await ctx.http().post('/universities').set('X-Forwarded-For', fresh()).send(form('apply-dup')).expect(201);
    const send = (body: object) => ctx.http().post('/universities').set('X-Forwarded-For', fresh()).send(body);

    expect((await send({ ...form('apply-dup'), domain: 'other.test', email: 'a@other.test' }).expect(409)).body.code).toBe('slug_taken');
    expect((await send({ ...form('apply-dup2'), domain: 'apply-dup.test', email: 'b@apply-dup.test' }).expect(409)).body.code).toBe('domain_taken');
    expect((await send({ ...form('admin'), domain: 'adm.test', email: 'a@adm.test' }).expect(400)).body.code).toBe('slug_taken');
    expect((await send({ ...form('apply-x'), email: 'rector@gmail.com' }).expect(400)).body.code).toBe('email_domain');
    expect((await send({ ...form('apply-y'), password: 'short' }).expect(400)).body).toMatchObject({ code: 'invalid', fields: ['password'] });
    await send({ ...form('apply-z'), status: 'active' }).expect(400);
  });
});

describe('registration', () => {
  it('signs up a student of the university that owns the email domain', async () => {
    const { uni, domain } = await makeUniversity(db);
    const res = await ctx
      .http()
      .post('/auth/register')
      .set('X-Forwarded-For', fresh())
      .send({ email: `Student@${domain.domain}`, password: 'long-enough-1' })
      .expect(201);
    expect(res.body).toMatchObject({ email: `student@${domain.domain}`, role: 'student', universityId: uni.id });
    expect(cookieOf(res)).toBeDefined();
  });

  it('gives one answer for an unknown domain and a pending university', async () => {
    const { domain } = await makeUniversity(db, 'pending');
    const unknown = await ctx
      .http()
      .post('/auth/register')
      .set('X-Forwarded-For', fresh())
      .send({ email: 'someone@nowhere.test', password: 'long-enough-1' })
      .expect(400);
    const pending = await ctx
      .http()
      .post('/auth/register')
      .set('X-Forwarded-For', fresh())
      .send({ email: `someone@${domain.domain}`, password: 'long-enough-1' })
      .expect(400);
    expect(unknown.body).toEqual({ code: 'domain_not_allowed' });
    expect(pending.body).toEqual(unknown.body);
  });

  it('does not take a role or a university from the client', async () => {
    const { domain } = await makeUniversity(db);
    for (const extra of [{ role: 'admin' }, { universityId: '00000000-0000-0000-0000-000000000000' }]) {
      await ctx
        .http()
        .post('/auth/register')
        .set('X-Forwarded-For', fresh())
        .send({ email: `x@${domain.domain}`, password: 'long-enough-1', ...extra })
        .expect(400);
    }
  });

  it('refuses a second account with the same email', async () => {
    const { admin } = await makeUniversity(db);
    const res = await ctx
      .http()
      .post('/auth/register')
      .set('X-Forwarded-For', fresh())
      .send({ email: admin.user.email, password: 'long-enough-1' })
      .expect(409);
    expect(res.body.code).toBe('email_taken');
  });
});

describe('sign-in', () => {
  async function registered() {
    const { domain } = await makeUniversity(db);
    const email = `s@${domain.domain}`;
    await ctx.http().post('/auth/register').set('X-Forwarded-For', fresh()).send({ email, password: 'right-password' }).expect(201);
    return email;
  }

  it('answers the same for an unknown email and a wrong password', async () => {
    const email = await registered();
    const wrong = await ctx.http().post('/auth/login').set('X-Forwarded-For', fresh()).send({ email, password: 'nope' });
    const unknown = await ctx
      .http()
      .post('/auth/login')
      .set('X-Forwarded-For', fresh())
      .send({ email: 'ghost@nowhere.test', password: 'nope' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  it('signs in, and sign-out ends the session on the server', async () => {
    const email = await registered();
    const res = await ctx
      .http()
      .post('/auth/login')
      .set('X-Forwarded-For', fresh())
      .send({ email: email.toUpperCase(), password: 'right-password' })
      .expect(200);
    const cookie = cookieOf(res)!;
    await ctx.http().get('/auth/me').set('Cookie', cookie).expect(200);
    await ctx.http().post('/auth/logout').set('Cookie', cookie).expect(204);
    await ctx.http().get('/auth/me').set('Cookie', cookie).expect(401);
  });

  it('limits attempts per client address', async () => {
    const addr = fresh();
    const login = (email: string) => ctx.http().post('/auth/login').set('X-Forwarded-For', addr).send({ email, password: 'x' });
    for (let i = 0; i < 10; i++) await login(`ip${i}@b.test`).expect(401);
    await login('ip10@b.test').expect(429);
    // another client is not affected
    await ctx.http().post('/auth/login').set('X-Forwarded-For', fresh()).send({ email: 'ip11@b.test', password: 'x' }).expect(401);
  });

  it('limits attempts per email, whatever address the client claims', async () => {
    const login = () => ctx.http().post('/auth/login').set('X-Forwarded-For', fresh()).send({ email: 'Target@b.test', password: 'x' });
    for (let i = 0; i < 10; i++) await login().expect(401);
    await login().expect(429);
  });

  it('limits registration too', async () => {
    const addr = fresh();
    for (let i = 0; i < 10; i++) {
      await ctx.http().post('/auth/register').set('X-Forwarded-For', addr).send({ email: 'a@nowhere.test', password: 'long-enough-1' }).expect(400);
    }
    await ctx.http().post('/auth/register').set('X-Forwarded-For', addr).send({ email: 'a@nowhere.test', password: 'long-enough-1' }).expect(429);
  });
});

describe('requests from other sites', () => {
  it('refuses a change sent from a foreign origin', async () => {
    const res = await ctx
      .http()
      .post('/auth/login')
      .set('Origin', 'https://evil.test')
      .send({ email: 'a@b.test', password: 'x' })
      .expect(403);
    expect(res.body.code).toBe('bad_origin');
    await ctx.http().post('/auth/logout').set('Origin', 'http://localhost:3000').expect(204);
  });
});

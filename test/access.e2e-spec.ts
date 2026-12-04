import { PATH_METADATA } from '@nestjs/common/constants.js';
import { Reflector } from '@nestjs/core';
import type { DataSource } from 'typeorm';
import { ACCESS } from '../src/access.js';
import { AdminController } from '../src/admin.js';
import { AuthController } from '../src/auth.js';
import { DocumentsController } from '../src/documents.js';
import { University } from '../src/entities.js';
import { UniversitiesController } from '../src/universities.js';
import { makeUniversity, makeUser, startApp } from './helpers.js';

let ctx: Awaited<ReturnType<typeof startApp>>;
let db: DataSource;

beforeAll(async () => {
  ctx = await startApp();
  db = ctx.db;
});
afterAll(() => ctx.app.close());

it('every route declares who may call it', () => {
  const reflector = new Reflector();
  let routes = 0;
  for (const controller of [AuthController, UniversitiesController, AdminController, DocumentsController]) {
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler: unknown = Object.getOwnPropertyDescriptor(controller.prototype, name)?.value;
      if (name === 'constructor' || typeof handler !== 'function' || Reflect.getMetadata(PATH_METADATA, handler) === undefined) continue;
      const access = reflector.getAllAndOverride(ACCESS, [handler, controller]);
      expect(access, `${controller.name}.${name}`).toBeDefined();
      routes++;
    }
  }
  expect(routes).toBeGreaterThanOrEqual(23); // the walk above really found the routes
});

describe('roles', () => {
  it('a guest gets 401 everywhere but the public routes', async () => {
    for (const path of ['/auth/me', '/admin/users', '/admin/documents', '/search?q=x', '/superadmin/universities']) {
      await ctx.http().get(path).expect(401);
    }
  });

  it('students and staff search but do not reach the cabinet', async () => {
    const { uni } = await makeUniversity(db);
    for (const role of ['student', 'staff'] as const) {
      const { cookie } = await makeUser(db, role, uni.id);
      await ctx.http().get('/search').query({ q: 'x' }).set('Cookie', cookie).expect(200);
      for (const path of ['/admin/users', '/admin/domains', '/admin/documents', '/superadmin/universities']) {
        await ctx.http().get(path).set('Cookie', cookie).expect(403);
      }
      await ctx.http().post('/admin/domains').set('Cookie', cookie).send({ domain: 'x.test' }).expect(403);
    }
  });

  it('a university admin does not reach the superadmin panel', async () => {
    const { admin } = await makeUniversity(db);
    await ctx.http().get('/superadmin/universities').set('Cookie', admin.cookie).expect(403);
  });

  it('the superadmin has no university: no cabinet and no search', async () => {
    const { cookie } = await makeUser(db, 'superadmin', null);
    await ctx.http().get('/superadmin/universities').set('Cookie', cookie).expect(200);
    await ctx.http().get('/admin/users').set('Cookie', cookie).expect(403);
    await ctx.http().get('/search').query({ q: 'x' }).set('Cookie', cookie).expect(403);
  });

  it('the admin of a pending university only sees its own status until approval', async () => {
    const { uni, admin } = await makeUniversity(db, 'pending');
    const me = await ctx.http().get('/auth/me').set('Cookie', admin.cookie).expect(200);
    expect(me.body.university.status).toBe('pending');
    const res = await ctx.http().get('/admin/users').set('Cookie', admin.cookie).expect(403);
    expect(res.body.code).toBe('pending');
    await ctx.http().get('/search').query({ q: 'x' }).set('Cookie', admin.cookie).expect(403);

    const { cookie: superadmin } = await makeUser(db, 'superadmin', null);
    await ctx.http().post(`/superadmin/universities/${uni.id}/approve`).set('Cookie', superadmin).expect(204);
    await ctx.http().get('/admin/users').set('Cookie', admin.cookie).expect(200);
  });

  it('a role change applies to the next request', async () => {
    const { uni, admin } = await makeUniversity(db);
    const staff = await makeUser(db, 'staff', uni.id);
    await ctx.http().patch(`/admin/users/${staff.user.id}`).set('Cookie', admin.cookie).send({ role: 'admin' }).expect(204);
    await ctx.http().get('/admin/users').set('Cookie', staff.cookie).expect(200);
  });
});

describe('superadmin', () => {
  it('lists applications with domains and admins and approves them', async () => {
    const { uni, domain, admin } = await makeUniversity(db, 'pending');
    const { cookie } = await makeUser(db, 'superadmin', null);
    const res = await ctx.http().get('/superadmin/universities').set('Cookie', cookie).expect(200);
    const row = res.body.find((u: University) => u.id === uni.id);
    expect(row).toMatchObject({ status: 'pending', domains: [domain.domain], admins: [admin.user.email] });
    await ctx.http().post(`/superadmin/universities/${uni.id}/approve`).set('Cookie', cookie).expect(204);
    expect((await db.getRepository(University).findOneByOrFail({ id: uni.id })).status).toBe('active');
    await ctx.http().post('/superadmin/universities/not-a-uuid/approve').set('Cookie', cookie).expect(400);
  });
});

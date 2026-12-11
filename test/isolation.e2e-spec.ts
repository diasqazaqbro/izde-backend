import type { DataSource } from 'typeorm';
import { Document, User, UniversityDomain } from '../src/entities.js';
import { makeDoc, makePdf, makeUniversity, makeUser, startApp } from './helpers.js';

// The main rule: the university always comes from the session. An admin of A neither sees nor changes
// users, domains and documents of B, and search never returns B's documents, even by direct API calls.

let ctx: Awaited<ReturnType<typeof startApp>>;
let db: DataSource;
let a: Awaited<ReturnType<typeof makeUniversity>>;
let b: Awaited<ReturnType<typeof makeUniversity>>;
let studentA: Awaited<ReturnType<typeof makeUser>>;
let studentB: Awaited<ReturnType<typeof makeUser>>;
let docA: Document;
let docB: Document;

beforeAll(async () => {
  ctx = await startApp();
  db = ctx.db;
  a = await makeUniversity(db);
  b = await makeUniversity(db);
  studentA = await makeUser(db, 'student', a.uni.id);
  studentB = await makeUser(db, 'student', b.uni.id);
  // the same rare word in both universities
  docA = await makeDoc(db, a.uni.id, 'Zebracorn rules of university A', { title: 'A rules' });
  docB = await makeDoc(db, b.uni.id, 'Zebracorn rules of university B', { title: 'B rules', fileKey: 'b.pdf' });
});
afterAll(() => ctx.app.close());

const asAdminA = () => ({ Cookie: a.admin.cookie });

describe('users', () => {
  it('lists only users of the own university', async () => {
    const res = await ctx.http().get('/admin/users').set(asAdminA()).expect(200);
    const emails = res.body.map((u: User) => u.email);
    expect(emails).toContain(studentA.user.email);
    expect(emails).not.toContain(studentB.user.email);
    expect(emails).not.toContain(b.admin.user.email);
  });

  it('cannot change the role of a user of another university', async () => {
    await ctx.http().patch(`/admin/users/${studentB.user.id}`).set(asAdminA()).send({ role: 'admin' }).expect(404);
    expect((await db.getRepository(User).findOneByOrFail({ id: studentB.user.id })).role).toBe('student');
  });

  it('cannot delete a user of another university', async () => {
    await ctx.http().delete(`/admin/users/${b.admin.user.id}`).set(asAdminA()).expect(404);
    expect(await db.getRepository(User).existsBy({ id: b.admin.user.id })).toBe(true);
  });

  it('changes and deletes users of the own university', async () => {
    const staff = await makeUser(db, 'student', a.uni.id);
    await ctx.http().patch(`/admin/users/${staff.user.id}`).set(asAdminA()).send({ role: 'staff' }).expect(204);
    expect((await db.getRepository(User).findOneByOrFail({ id: staff.user.id })).role).toBe('staff');
    await ctx.http().delete(`/admin/users/${staff.user.id}`).set(asAdminA()).expect(204);
    // the deleted user's session is gone with them
    await ctx.http().get('/auth/me').set('Cookie', staff.cookie).expect(401);
  });

  it('cannot promote anyone to superadmin or touch itself', async () => {
    await ctx.http().patch(`/admin/users/${studentA.user.id}`).set(asAdminA()).send({ role: 'superadmin' }).expect(400);
    await ctx.http().patch(`/admin/users/${a.admin.user.id}`).set(asAdminA()).send({ role: 'student' }).expect(400);
    await ctx.http().delete(`/admin/users/${a.admin.user.id}`).set(asAdminA()).expect(400);
  });
});

describe('domains', () => {
  it('lists only domains of the own university', async () => {
    const res = await ctx.http().get('/admin/domains').set(asAdminA()).expect(200);
    expect(res.body.map((d: UniversityDomain) => d.domain)).toEqual([a.domain.domain]);
  });

  it('cannot delete a domain of another university', async () => {
    await ctx.http().delete(`/admin/domains/${b.domain.id}`).set(asAdminA()).expect(404);
    expect(await db.getRepository(UniversityDomain).existsBy({ id: b.domain.id })).toBe(true);
  });

  it('rejects universityId from the client and adds domains to the own university only', async () => {
    await ctx
      .http()
      .post('/admin/domains')
      .set(asAdminA())
      .send({ domain: 'sneaky.test', universityId: b.uni.id })
      .expect(400);
    expect(await db.getRepository(UniversityDomain).existsBy({ domain: 'sneaky.test' })).toBe(false);

    const res = await ctx.http().post('/admin/domains').set(asAdminA()).send({ domain: 'Mail.A-Uni.test' }).expect(201);
    expect(res.body.domain).toBe('mail.a-uni.test');
    const saved = await db.getRepository(UniversityDomain).findOneByOrFail({ id: res.body.id });
    expect(saved.universityId).toBe(a.uni.id);
  });

  it('cannot take a domain that another university has', async () => {
    const res = await ctx.http().post('/admin/domains').set(asAdminA()).send({ domain: b.domain.domain }).expect(409);
    expect(res.body.code).toBe('domain_taken');
  });
});

describe('documents', () => {
  it('lists only documents of the own university', async () => {
    const res = await ctx.http().get('/admin/documents').set(asAdminA()).expect(200);
    const ids = res.body.map((d: Document) => d.id);
    expect(ids).toContain(docA.id);
    expect(ids).not.toContain(docB.id);
    expect(res.body[0]).not.toHaveProperty('text');
    expect(res.body[0]).not.toHaveProperty('fileKey');
  });

  it('cannot edit, replace or delete a document of another university', async () => {
    await ctx.http().patch(`/admin/documents/${docB.id}`).set(asAdminA()).send({ title: 'mine' }).expect(404);
    await ctx
      .http()
      .put(`/admin/documents/${docB.id}/file`)
      .set(asAdminA())
      .attach('file', makePdf(['Replaced by A']), 'x.pdf')
      .expect(404);
    await ctx.http().delete(`/admin/documents/${docB.id}`).set(asAdminA()).expect(404);
    const still = await db.getRepository(Document).findOneByOrFail({ id: docB.id });
    expect(still.title).toBe('B rules');
    expect(still.fileKey).toBe('b.pdf');
  });

  it('cannot open the card or the file of a document of another university', async () => {
    await ctx.http().get(`/documents/${docB.id}`).set('Cookie', studentA.cookie).expect(404);
    await ctx.http().get(`/documents/${docB.id}/file`).set('Cookie', studentA.cookie).expect(404);
    await ctx.http().get(`/documents/${docB.id}`).set(asAdminA()).expect(404);
  });

  it('rejects universityId in a document edit', async () => {
    await ctx
      .http()
      .patch(`/admin/documents/${docA.id}`)
      .set(asAdminA())
      .send({ universityId: b.uni.id })
      .expect(400);
    expect((await db.getRepository(Document).findOneByOrFail({ id: docA.id })).universityId).toBe(a.uni.id);
  });
});

describe('search', () => {
  it("returns only fragments of the searcher's university, by words and by vectors", async () => {
    for (const mode of ['keyword', 'semantic', 'hybrid']) {
      for (const cookie of [studentA.cookie, a.admin.cookie]) {
        const res = await ctx.http().get('/search').query({ q: 'zebracorn', mode }).set('Cookie', cookie).expect(200);
        expect(res.body.hits.map((h: { doc: Document }) => h.doc.id)).toEqual([docA.id]);
      }
      const resB = await ctx.http().get('/search').query({ q: 'zebracorn', mode }).set('Cookie', studentB.cookie).expect(200);
      expect(resB.body.hits.map((h: { doc: Document }) => h.doc.id)).toEqual([docB.id]);
    }
  });

  it('opens a fragment only through a document of the own university', async () => {
    await ctx.http().get(`/documents/${docB.id}`).query({ chunk: 0 }).set('Cookie', studentA.cookie).expect(404);
  });

  it('does not accept a university in the query', async () => {
    await ctx
      .http()
      .get('/search')
      .query({ q: 'zebracorn', universityId: b.uni.id })
      .set('Cookie', studentA.cookie)
      .expect(400);
  });

  it('counts only the own documents in the filter options', async () => {
    await makeDoc(db, b.uni.id, 'text of B', { type: 'code', year: 2001, department: 'Dept of B' });
    const res = await ctx.http().get('/search/meta').set('Cookie', studentA.cookie).expect(200);
    expect(res.body.types).not.toContain('code');
    expect(res.body.years).not.toContain(2001);
    expect(res.body.departments).not.toContain('Dept of B');
  });
});

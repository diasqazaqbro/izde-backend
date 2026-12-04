import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import { config } from '../src/config.js';
import { Document } from '../src/entities.js';
import { makeDocx, makePdf, makeUniversity, makeUser, startApp } from './helpers.js';

let ctx: Awaited<ReturnType<typeof startApp>>;
let db: DataSource;
let uni: Awaited<ReturnType<typeof makeUniversity>>;
let student: Awaited<ReturnType<typeof makeUser>>;

beforeAll(async () => {
  ctx = await startApp();
  db = ctx.db;
  uni = await makeUniversity(db);
  student = await makeUser(db, 'student', uni.uni.id);
});
afterAll(() => ctx.app.close());

const upload = (file: Buffer, name: string) =>
  ctx.http().post('/admin/documents').set('Cookie', uni.admin.cookie).attach('file', file, name);
const search = (query: Record<string, string>) =>
  ctx.http().get('/search').query(query).set('Cookie', student.cookie).expect(200);

describe('upload', () => {
  it('extracts the text of a PDF; the word is found with a highlighted fragment', async () => {
    const res = await upload(makePdf(['Students may retake the final examination once.', 'Second line about libraries.']), 'Exam_Rules.pdf').expect(201);
    expect(res.body).toMatchObject({ title: 'Exam Rules', status: 'ready', error: null, hasFile: true });

    const found = await search({ q: 'retakes' });
    expect(found.body.hits).toHaveLength(1);
    const snippet: string[] = found.body.hits[0].snippet;
    expect(snippet.filter((_, i) => i % 2 === 1)).toEqual(['retake']); // odd parts are matches
    expect(snippet.join('')).toContain('Students may retake the final examination');

    const card = await ctx.http().get(`/documents/${res.body.id}`).query({ q: 'libraries' }).set('Cookie', student.cookie).expect(200);
    expect(card.body.doc.id).toBe(res.body.id);
    expect(card.body.fragments.flat()).toContain('libraries');

    const file = await ctx.http().get(`/documents/${res.body.id}/file`).set('Cookie', student.cookie).expect(200);
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(file.headers['content-disposition']).toBe("inline; filename*=UTF-8''Exam%20Rules.pdf");
    expect(file.headers['x-content-type-options']).toBe('nosniff');
  });

  it('extracts the text of a DOCX and keeps a Cyrillic file name as the title', async () => {
    const res = await upload(await makeDocx(['Правила пересдачи экзаменов', 'Студент может пересдать экзамен']), 'Правила_пересдачи.docx').expect(201);
    expect(res.body).toMatchObject({ title: 'Правила пересдачи', status: 'ready' });
    expect((await search({ q: 'пересдать' })).body.hits.map((h: { doc: Document }) => h.doc.id)).toContain(res.body.id);
  });

  it('marks a scan without text and a broken file as failed, with the reason', async () => {
    expect((await upload(makePdf([]), 'scan.pdf').expect(201)).body).toMatchObject({ status: 'failed', error: 'no_text' });
    const broken = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2000, 7)]);
    expect((await upload(broken, 'broken.pdf').expect(201)).body).toMatchObject({ status: 'failed', error: 'broken' });
  });

  it('checks the type by content, not by name, and the size', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    expect((await upload(png, 'photo.pdf').expect(400)).body.code).toBe('file_type');
    expect((await upload(Buffer.from('<script>alert(1)</script>'), 'x.docx').expect(400)).body.code).toBe('file_type');
    await upload(Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(20 * 1024 * 1024)]), 'big.pdf').expect(413);
    await ctx.http().post('/admin/documents').set('Cookie', uni.admin.cookie).expect(400);
  });

  it('is for admins only', async () => {
    await ctx.http().post('/admin/documents').set('Cookie', student.cookie).attach('file', makePdf(['x']), 'x.pdf').expect(403);
  });
});

describe('a record without a file', () => {
  it('is not searchable until a file is attached', async () => {
    const doc = await db.getRepository(Document).save({
      universityId: uni.uni.id,
      title: 'Academic Policy quokka',
      status: 'failed',
      error: 'no_file',
      fileKey: null,
    } as Document);
    expect((await search({ q: 'quokka' })).body.hits).toHaveLength(0);

    const res = await ctx
      .http()
      .put(`/admin/documents/${doc.id}/file`)
      .set('Cookie', uni.admin.cookie)
      .attach('file', makePdf(['The quokka clause of the academic policy.']), 'policy.pdf')
      .expect(200);
    expect(res.body).toMatchObject({ id: doc.id, title: 'Academic Policy quokka', status: 'ready', hasFile: true });
    expect((await search({ q: 'quokka' })).body.hits).toHaveLength(1);
  });
});

describe('fields and filters', () => {
  it('edits the optional fields and filters search by them', async () => {
    const { body: doc } = await upload(makePdf(['Wombat regulation text for filters.']), 'w.pdf').expect(201);
    const edit = await ctx
      .http()
      .patch(`/admin/documents/${doc.id}`)
      .set('Cookie', uni.admin.cookie)
      .send({ code: 'P-1', type: 'regulation', year: 2024, department: 'Registrar', lang: 'en', sourceUrl: 'https://example.edu/w.pdf' })
      .expect(200);
    expect(edit.body).toMatchObject({ code: 'P-1', type: 'regulation', year: 2024, department: 'Registrar' });

    expect((await search({ q: 'wombat', type: 'regulation', year: '2024', dept: 'Registrar' })).body.hits).toHaveLength(1);
    expect((await search({ q: 'wombat', type: 'policy' })).body.hits).toHaveLength(0);
    expect((await search({ q: 'wombat', year: '2023' })).body.hits).toHaveLength(0);

    const meta = await ctx.http().get('/search/meta').set('Cookie', student.cookie).expect(200);
    expect(meta.body).toMatchObject({ types: ['regulation'], years: [2024], departments: ['Registrar'] });

    // empty strings clear a field
    const cleared = await ctx.http().patch(`/admin/documents/${doc.id}`).set('Cookie', uni.admin.cookie).send({ code: '', department: ' ' }).expect(200);
    expect(cleared.body).toMatchObject({ code: null, department: null });
  });

  it('accepts only https source links and sane values', async () => {
    const { body: doc } = await upload(makePdf(['Some text for validation checks.']), 'v.pdf').expect(201);
    const patch = (body: object) => ctx.http().patch(`/admin/documents/${doc.id}`).set('Cookie', uni.admin.cookie).send(body);
    for (const sourceUrl of ['javascript:alert(1)', 'http://example.edu/x.pdf', 'data:text/html,hi']) {
      await patch({ sourceUrl }).expect(400);
    }
    await patch({ title: '' }).expect(400);
    await patch({ year: 99999 }).expect(400);
    await patch({ type: 'secret' }).expect(400);
    await patch({ status: 'ready' }).expect(400);
  });
});

describe('search input', () => {
  it('rejects an empty or too long query and survives search syntax', async () => {
    await ctx.http().get('/search').query({ q: '' }).set('Cookie', student.cookie).expect(400);
    await ctx.http().get('/search').query({ q: 'a'.repeat(501) }).set('Cookie', student.cookie).expect(400);
    for (const q of ['"unclosed', 'a & | !', "'; DROP TABLE document; --", 'the of and']) {
      expect((await search({ q })).body.hits).toEqual([]);
    }
  });
});

describe('delete', () => {
  it('removes the record and the file on disk', async () => {
    const { body: doc } = await upload(makePdf(['Temporary document text here.']), 't.pdf').expect(201);
    const { fileKey } = await db.getRepository(Document).findOneByOrFail({ id: doc.id });
    expect(existsSync(join(config.uploadDir, fileKey!))).toBe(true);
    await ctx.http().delete(`/admin/documents/${doc.id}`).set('Cookie', uni.admin.cookie).expect(204);
    expect(existsSync(join(config.uploadDir, fileKey!))).toBe(false);
    await ctx.http().get(`/documents/${doc.id}`).set('Cookie', student.cookie).expect(404);
  });
});

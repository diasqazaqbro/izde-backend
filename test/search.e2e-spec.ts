import type { DataSource, EntityManager } from 'typeorm';
import { config } from '../src/config.js';
import { searchChunks } from '../src/documents.js';
import { embedPending } from '../src/embed.js';
import { Document } from '../src/entities.js';
import { makeDoc, makePdf, makeUniversity, makeUser, startApp } from './helpers.js';

// Search by fragments in three modes, with the fake ML service from fake-ml.ts.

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

type Hit = { doc: Document; chunk: number; snippet: string[] };
const search = (query: Record<string, string | number>, cookie = student.cookie) =>
  ctx.http().get('/search').query(query).set('Cookie', cookie);
const hits = async (query: Record<string, string | number>): Promise<Hit[]> => (await search(query).expect(200)).body.hits;
const marks = (h: Hit) => h.snippet.filter((_, i) => i % 2 === 1);
// numbered items long enough to land in separate fragments
const items = (...bodies: string[]) =>
  bodies.map((b, i) => `${i + 1}. Пункт ${i + 1}\n${b} ${Array.from({ length: 150 }, (_, j) => `слово${i}x${j}`).join(' ')}.`).join('\n');

describe('modes', () => {
  let doc: Document;
  beforeAll(async () => {
    doc = await makeDoc(db, uni.uni.id, items('Книги в библиотеке выдаются на две недели.', 'Студент может пересдать итоговый экзамен один раз.'), {
      title: 'Правила обучения',
    });
  });

  it('returns the whole fragment and its place in every mode', async () => {
    for (const mode of ['keyword', 'semantic', 'hybrid']) {
      const [top] = await hits({ q: 'пересдать экзамен', mode });
      expect(top.doc.id).toBe(doc.id);
      expect(top.chunk).toBe(1);
      expect(top.snippet.join('')).toMatch(/^2\. Пункт 2\nСтудент может пересдать итоговый экзамен один раз\. слово1x0 .* слово1x149\.$/s);
    }
  });

  it('highlights only the words of the query that are in the text', async () => {
    const [top] = await hits({ q: 'пересдать экзамен зимой', mode: 'hybrid' });
    expect(marks(top)).toEqual(['пересдать', 'экзамен']);
    // the keyword mode needs every word
    expect(await hits({ q: 'пересдать экзамен зимой', mode: 'keyword' })).toEqual([]);
  });

  it('opens the card on the fragment', async () => {
    const card = await ctx.http().get(`/documents/${doc.id}`).query({ q: 'пересдать зимой', chunk: 1 }).set('Cookie', student.cookie).expect(200);
    expect(card.body.chunk.index).toBe(1);
    expect(card.body.chunk.snippet.join('')).toContain('Студент может пересдать итоговый экзамен один раз.');
    expect(card.body.chunk.snippet.filter((_: string, i: number) => i % 2 === 1)).toEqual(['пересдать']);
    const none = await ctx.http().get(`/documents/${doc.id}`).query({ chunk: 99 }).set('Cookie', student.cookie).expect(200);
    expect(none.body.chunk).toBeNull();
  });

  it('finds a fragment by the title of its document, also after a rename', async () => {
    expect((await hits({ q: 'правила обучения библиотеке', mode: 'keyword' })).map((h) => h.chunk)).toEqual([0]);
    await ctx.http().patch(`/admin/documents/${doc.id}`).set('Cookie', uni.admin.cookie).send({ title: 'Устав кенгуру' }).expect(200);
    expect(await hits({ q: 'правила обучения библиотеке', mode: 'keyword' })).toEqual([]);
    expect((await hits({ q: 'кенгуру библиотеке', mode: 'keyword' })).map((h) => h.chunk)).toEqual([0]);
  });

  it('rejects an unknown mode', async () => {
    await search({ q: 'x', mode: 'llm' }).expect(400);
  });
});

describe('fragments per document', () => {
  it('shows at most three of one document; perDoc lifts the cap', async () => {
    const doc = await makeDoc(db, uni.uni.id, items(...Array.from({ length: 5 }, () => 'Квокка живёт в Австралии.')));
    for (const mode of ['keyword', 'semantic', 'hybrid']) {
      const capped = (await hits({ q: 'квокка', mode })).filter((h) => h.doc.id === doc.id);
      expect(capped.map((h) => h.chunk)).toHaveLength(3);
      const all = (await hits({ q: 'квокка', mode, perDoc: 20 })).filter((h) => h.doc.id === doc.id);
      expect(all.map((h) => h.chunk).sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4]);
    }
  });
});

describe('vectors of another university', () => {
  // pgvector 0.8 stops an HNSW scan after hnsw.ef_search = 40 candidates and filters by university after that. Here
  // another university owns 100 fragments nearer to the query than all of ours; without the iterative scan our
  // university would get nothing.
  it('do not crowd out our results: the HNSW scan goes on past the filter', async () => {
    const [near, own] = [await makeUniversity(db), await makeUniversity(db)];
    let seed = 7; // deterministic noise: real embeddings are spread out, identical vectors make a degenerate graph
    const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    const vector = (base: number[] | null, scale: number) => {
      const v = Array.from({ length: 384 }, (_, k) => (base?.[k] ?? 0) + scale * noise());
      const norm = Math.hypot(...v);
      return v.map((x) => x / norm);
    };
    const q = vector(null, 1);
    const insert = async (universityId: string, vectors: number[][]) => {
      const doc = await db.getRepository(Document).save({ universityId, title: 'v', status: 'ready', text: 'v', fileKey: null } as Document);
      await db.query(
        `INSERT INTO document_chunk ("documentId", "universityId", "index", text, search, embedding)
         SELECT $1, $2, i - 1, 'v', ''::tsvector, e::vector FROM unnest($3::text[]) WITH ORDINALITY AS x (e, i)`,
        [doc.id, universityId, vectors.map((v) => JSON.stringify(v))],
      );
      return doc.id;
    };
    await insert(near.uni.id, Array.from({ length: 100 }, () => vector(q, 0.05)));
    const ours: string[] = [];
    for (let i = 0; i < 3; i++) ours.push(await insert(own.uni.id, [vector(null, 1)]));

    const found = await db.transaction(async (m) => {
      // make the planner take the HNSW index, as it does on a big table, and check that it does
      await m.query('SET LOCAL enable_seqscan = off');
      await m.query('SET LOCAL enable_sort = off');
      const p = { universityId: own.uni.id, q: 'v', mode: 'semantic' as const, vector: q, perDoc: 3 };
      const explain = { query: (sql: string, params?: unknown[]) => m.query(sql.startsWith('SET') ? sql : `EXPLAIN ${sql}`, params) };
      const plan = (await searchChunks(explain as EntityManager, p)) as unknown as { 'QUERY PLAN': string }[];
      expect(plan.map((r) => r['QUERY PLAN']).join('\n')).toContain('document_chunk_embedding_idx');
      return searchChunks(m, p);
    });
    expect(found.map((r) => r.id).sort()).toEqual([...ours].sort());
  });
});

describe('without the ML service', () => {
  it('searches by words, explains the search by meaning, and adds the vectors later', async () => {
    const url = config.mlUrl;
    config.mlUrl = 'http://127.0.0.1:9'; // nothing listens there
    let id: string;
    try {
      const res = await ctx
        .http()
        .post('/admin/documents')
        .set('Cookie', uni.admin.cookie)
        .attach('file', makePdf(['The platypus clause of the academic policy.']), 'platypus.pdf')
        .expect(201);
      expect(res.body.status).toBe('processing');
      id = res.body.id;
      expect((await hits({ q: 'platypus', mode: 'keyword' })).map((h) => h.doc.id)).toEqual([id]);
      for (const mode of ['semantic', 'hybrid']) {
        expect((await search({ q: 'platypus', mode }).expect(503)).body).toEqual({ code: 'ml_unavailable' });
      }
    } finally {
      config.mlUrl = url;
    }
    await embedPending(db); // what Embedder runs every minute
    expect((await db.getRepository(Document).findOneByOrFail({ id })).status).toBe('ready');
    expect((await hits({ q: 'platypus', mode: 'semantic' }))[0].doc.id).toBe(id);
  });

  it('cuts and embeds documents that have text but no fragments, as after the migration', async () => {
    const doc = await db.getRepository(Document).save({
      universityId: uni.uni.id,
      title: 'Old',
      status: 'processing',
      text: 'An old document about the echidna.',
      fileKey: null,
    } as Document);
    await embedPending(db);
    expect((await db.getRepository(Document).findOneByOrFail({ id: doc.id })).status).toBe('ready');
    expect((await hits({ q: 'echidna', mode: 'hybrid' }))[0].doc.id).toBe(doc.id);
  });
});

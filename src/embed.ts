import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';
import { chunk } from './chunk.js';
import { config } from './config.js';

// Fragments and their vectors (docs/ML.md). A document with text is searchable by words at once; it becomes
// "ready" when every fragment has a vector. Until the ML service answers it stays "processing", and Embedder
// below retries every minute.

const BATCH = 64; // passages per request to the ML service
// The keyword search of a fragment covers the title of its document too, as the document search did before.
const SEARCH = (text: string) => `to_tsvector('russian', d.title || ' ' || ${text})`;

export class MlUnavailable extends Error {}

/** Vectors from the ML service (ml/app.py); it adds the "query: " or "passage: " prefix the model needs. */
export async function embed(texts: string[], type: 'query' | 'passage'): Promise<number[][]> {
  let vectors: unknown;
  try {
    const res = await fetch(`${config.mlUrl}/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts, type }),
      signal: AbortSignal.timeout(type === 'query' ? 10_000 : 120_000),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    ({ vectors } = (await res.json()) as { vectors: unknown });
  } catch (e) {
    throw new MlUnavailable(`${config.mlUrl}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!Array.isArray(vectors) || vectors.length !== texts.length) throw new MlUnavailable('unexpected answer');
  return vectors as number[][];
}

/** Replaces the fragments of a document, without vectors. Call it in the transaction that writes the text. */
export async function writeChunks(m: EntityManager, documentId: string, text: string) {
  await m.query(`DELETE FROM document_chunk WHERE "documentId" = $1`, [documentId]);
  await m.query(
    `INSERT INTO document_chunk ("documentId", "universityId", "index", text, search)
     SELECT d.id, d."universityId", x.i - 1, x.t, ${SEARCH('x.t')}
     FROM document d, unnest($2::text[]) WITH ORDINALITY AS x (t, i)
     WHERE d.id = $1`,
    [documentId, chunk(text)],
  );
}

/** After a new title: the keyword search of the fragments includes it. */
export function retitleChunks(db: DataSource, documentId: string) {
  return db.query(
    `UPDATE document_chunk c SET search = ${SEARCH('c.text')} FROM document d WHERE d.id = c."documentId" AND d.id = $1`,
    [documentId],
  );
}

/** Computes the missing vectors of a document and marks it "ready". Throws MlUnavailable. */
export async function embedDocument(db: DataSource, documentId: string) {
  for (;;) {
    const rows: { id: string; text: string }[] = await db.query(
      `SELECT id, text FROM document_chunk WHERE "documentId" = $1 AND embedding IS NULL ORDER BY "index" LIMIT ${BATCH}`,
      [documentId],
    );
    if (!rows.length) break;
    const vectors = await embed(
      rows.map((r) => r.text),
      'passage',
    );
    await db.query(
      `UPDATE document_chunk c SET embedding = v.e::vector FROM unnest($1::uuid[], $2::text[]) AS v (id, e) WHERE c.id = v.id`,
      [rows.map((r) => r.id), vectors.map((v) => JSON.stringify(v))],
    );
  }
  // Not if a new file was uploaded meanwhile: its text is not there yet, or its fragments still lack vectors.
  await db.query(
    `UPDATE document d SET status = 'ready'
     WHERE d.id = $1 AND d.status = 'processing' AND d.text IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM document_chunk c WHERE c."documentId" = d.id AND c.embedding IS NULL)`,
    [documentId],
  );
}

/** Cuts (when not yet cut, e.g. after the migration) and embeds every document waiting for vectors. */
export async function embedPending(db: DataSource) {
  const docs: { id: string }[] = await db.query(
    `SELECT id FROM document WHERE status = 'processing' AND text IS NOT NULL ORDER BY "createdAt"`,
  );
  for (const { id } of docs) {
    await db.transaction(async (m) => {
      // the lock waits for an upload writing this document; the queries after it see what the upload wrote
      const [doc]: { text: string | null }[] = await m.query(`SELECT text FROM document WHERE id = $1 FOR UPDATE`, [id]);
      const [{ cut }]: { cut: boolean }[] = await m.query(
        `SELECT EXISTS (SELECT 1 FROM document_chunk WHERE "documentId" = $1) AS cut`,
        [id],
      );
      if (doc?.text && !cut) await writeChunks(m, id, doc.text);
    });
    await embedDocument(db, id);
  }
}

// ponytail: an in-process timer, one backend; a queue when there are several instances
@Injectable()
export class Embedder implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Embedder');
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private down = false; // warn once per outage, not every minute

  constructor(@InjectDataSource() private readonly db: DataSource) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => this.tick(), 60_000);
    this.tick();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.running;
  }

  private tick() {
    this.running ??= embedPending(this.db)
      .then(() => {
        this.down = false;
      })
      .catch((e: unknown) => {
        if (!(e instanceof MlUnavailable)) return this.log.error(e);
        if (!this.down) this.log.warn(`ML service unavailable, vectors wait: ${e.message}`);
        this.down = true;
      })
      .finally(() => {
        this.running = undefined;
      });
  }
}

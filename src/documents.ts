import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  ServiceUnavailableException,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Response } from 'express';
import { DataSource, type EntityManager, IsNull, Not } from 'typeorm';
import { z } from 'zod';
import { CurrentUser, Roles, tenant, type SessionUser } from './access.js';
import { config } from './config.js';
import { DOC_TYPES, Document, DocumentChunk, LANGS } from './entities.js';
import { embed, embedDocument, MlUnavailable, retitleChunks, writeChunks } from './embed.js';
import { extract, MAX_UPLOAD_BYTES, MIME, sniff, type FileKind } from './extract.js';

const MAX_HITS = 20;
const PER_DOC = 3; // fragments of one document in the results, so that one document does not fill the page
const CANDIDATES = 50; // from each ranked list before the fusion
const RRF_K = 60; // Reciprocal Rank Fusion: score = sum of 1 / (60 + rank) over the lists, k from the original paper
const COLUMNS = ['id', 'title', 'code', 'type', 'year', 'department', 'lang', 'sourceUrl', 'fileKey', 'status', 'error', 'createdAt']
  .map((c) => `d."${c}"`)
  .join(', ');
const HIGHLIGHT = "StartSel=\uE000, StopSel=\uE001, FragmentDelimiter=\uE002, MinWords=15, MaxWords=35, ShortWord=2";
const HIGHLIGHT_ALL = 'StartSel=\uE000, StopSel=\uE001, HighlightAll=true'; // the whole fragment, matches marked
// Every word of $2 must be in the text: the keyword search, as before.
const ALL_WORDS = `websearch_to_tsquery('russian', $2)`;
// Any word of $2: a question in one's own words rarely has all of its words in the text. Also highlights only the
// words that are there.
const ANY_WORD = `CAST(replace(plainto_tsquery('russian', $2)::text, ' & ', ' | ') AS tsquery)`; // CAST: allowed in FROM

export const SEARCH_MODES = ['keyword', 'semantic', 'hybrid'] as const;
type Mode = (typeof SEARCH_MODES)[number];

// Never sends the text or the file name on disk.
export function toDoc(d: Document) {
  return {
    id: d.id,
    title: d.title,
    code: d.code,
    type: d.type,
    year: d.year,
    department: d.department,
    lang: d.lang,
    sourceUrl: d.sourceUrl,
    status: d.status,
    error: d.error,
    hasFile: d.fileKey !== null,
    createdAt: d.createdAt,
  };
}

// ts_headline marks matches with \uE000…\uE001; split into [plain, match, plain, …] for the UI to render as text.
const parts = (snippet: string) => snippet.split(/[\uE000\uE001]/);

// An empty or blank string clears an optional field.
const nullable = <T extends z.ZodType>(s: T) =>
  z.preprocess((v) => (typeof v === 'string' && !v.trim() ? null : v), s.nullable());
const fields = z
  .strictObject({
    title: z.string().trim().min(1).max(300),
    code: nullable(z.string().trim().max(50)),
    type: nullable(z.enum(DOC_TYPES)),
    year: nullable(z.number().int().min(1900).max(2100)),
    department: nullable(z.string().trim().max(200)),
    lang: nullable(z.enum(LANGS)),
    sourceUrl: nullable(z.url({ protocol: /^https$/ }).max(2000)),
  })
  .partial();

const searchQuery = z.strictObject({
  q: z.string().trim().min(1).max(500),
  mode: z.enum(SEARCH_MODES).default('keyword'),
  type: z.enum(DOC_TYPES).optional(),
  year: z.coerce.number().int().min(1900).max(2100).optional(),
  dept: z.string().max(200).optional(),
  perDoc: z.coerce.number().int().min(1).max(MAX_HITS).default(PER_DOC), // the quality check (ml/eval) lifts the cap
});
const cardQuery = z.strictObject({
  q: z.string().trim().max(500).optional(),
  chunk: z.coerce.number().int().min(0).max(1_000_000).optional(), // the fragment a search result points to
});

/**
 * Up to MAX_HITS fragments of the university's documents, best first, at most perDoc from one document.
 * keyword: all the words, ranked by ts_rank. semantic: the nearest vectors. hybrid: both lists (any word instead of
 * all) fused by Reciprocal Rank Fusion. Run it in a transaction: SET LOCAL holds until its end.
 */
export async function searchChunks(
  m: EntityManager,
  p: { universityId: string; q: string; mode: Mode; vector: number[] | null; perDoc: number; type?: string; year?: number; dept?: string },
): Promise<(Document & { chunk: number; snippet: string })[]> {
  const words = p.mode === 'keyword' ? ALL_WORDS : ANY_WORD;
  const lists = {
    sem: 'SELECT id, row_number() OVER (ORDER BY dist) AS r FROM sem',
    kw: 'SELECT id, r FROM kw',
  };
  const used = p.mode === 'keyword' ? [lists.kw] : p.mode === 'semantic' ? [lists.sem] : [lists.sem, lists.kw];
  // pgvector 0.8 cuts the HNSW scan at hnsw.ef_search (40) candidates and filters after it, so a university whose
  // fragments lie farther than another's would get fewer results or none. The iterative scan goes on until the LIMIT
  // is filled; relaxed order is re-sorted by distance in "sem" above.
  if (p.mode !== 'keyword') await m.query(`SET LOCAL hnsw.iterative_scan = relaxed_order`);
  return m.query(
    `WITH docs AS (
       SELECT id FROM document
       WHERE "universityId" = $1 AND ($3::varchar IS NULL OR type = $3) AND ($4::smallint IS NULL OR year = $4)
         AND ($5::varchar IS NULL OR department = $5)
     ),
     sem AS MATERIALIZED (
       SELECT c.id, c.embedding <=> $6::vector AS dist FROM document_chunk c
       WHERE c."universityId" = $1 AND c."documentId" IN (SELECT id FROM docs)
       ORDER BY dist LIMIT ${CANDIDATES}
     ),
     kw AS (
       SELECT c.id, row_number() OVER (ORDER BY ts_rank(c.search, q) DESC, c."documentId", c."index") AS r
       FROM document_chunk c, ${words} q
       WHERE c."universityId" = $1 AND c."documentId" IN (SELECT id FROM docs) AND c.search @@ q
       ORDER BY r LIMIT ${CANDIDATES}
     ),
     fused AS (
       SELECT id, sum(1.0 / (${RRF_K} + r)) AS score FROM (${used.join(' UNION ALL ')}) l GROUP BY id
     ),
     capped AS (
       SELECT f.id, f.score, row_number() OVER (PARTITION BY c."documentId" ORDER BY f.score DESC, c."index") AS n
       FROM fused f JOIN document_chunk c USING (id)
     )
     SELECT ${COLUMNS}, c."index" AS chunk, ts_headline('russian', c.text, ${words}, $7) AS snippet
     FROM capped x JOIN document_chunk c USING (id) JOIN document d ON d.id = c."documentId"
     WHERE x.n <= $8
     ORDER BY x.score DESC, c."documentId", c."index"
     LIMIT ${MAX_HITS}`,
    [p.universityId, p.q, p.type ?? null, p.year ?? null, p.dept ?? null, p.vector && JSON.stringify(p.vector), HIGHLIGHT_ALL, p.perDoc],
  );
}

const upload = FileInterceptor('file', {
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 0 },
  defParamCharset: 'utf8', // Cyrillic file names arrive as UTF-8
} as Parameters<typeof FileInterceptor>[1]);

function titleFrom(name: string) {
  return name.slice(0, name.length - extname(name).length).replace(/_+/g, ' ').trim().slice(0, 300) || 'document';
}

@Controller()
export class DocumentsController {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  private get docs() {
    return this.db.getRepository(Document);
  }

  private async own(me: SessionUser, id: string) {
    const doc = await this.docs.findOneBy({ id, universityId: tenant(me) });
    if (!doc) throw new NotFoundException({ code: 'not_found' });
    return doc;
  }

  // ---- the university admin's cabinet

  @Get('admin/documents')
  @Roles('admin')
  async list(@CurrentUser() me: SessionUser) {
    return (await this.docs.find({ where: { universityId: tenant(me) }, order: { createdAt: 'DESC' } })).map(toDoc);
  }

  @Post('admin/documents')
  @Roles('admin')
  @UseInterceptors(upload)
  async create(@CurrentUser() me: SessionUser, @UploadedFile() file?: Express.Multer.File) {
    const kind = this.check(file);
    const doc = await this.docs.save({
      universityId: tenant(me),
      title: titleFrom(file!.originalname),
      status: 'processing',
      fileKey: null,
    });
    return toDoc(await this.attach(doc, file!.buffer, kind));
  }

  // Attaches or replaces the file of an existing record, e.g. the seeded documents that have none.
  @Put('admin/documents/:id/file')
  @Roles('admin')
  @UseInterceptors(upload)
  async replaceFile(
    @CurrentUser() me: SessionUser,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    const kind = this.check(file);
    return toDoc(await this.attach(await this.own(me, id), file!.buffer, kind));
  }

  @Patch('admin/documents/:id')
  @Roles('admin')
  async update(
    @CurrentUser() me: SessionUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: fields }) body: z.infer<typeof fields>,
  ) {
    const doc = await this.own(me, id);
    const saved = await this.docs.save(Object.assign(doc, body));
    if (body.title !== undefined) await retitleChunks(this.db, id);
    return toDoc(saved);
  }

  @Delete('admin/documents/:id')
  @HttpCode(204)
  @Roles('admin')
  async remove(@CurrentUser() me: SessionUser, @Param('id', ParseUUIDPipe) id: string) {
    const doc = await this.own(me, id);
    await this.docs.delete({ id: doc.id });
    if (doc.fileKey) await rm(join(config.uploadDir, doc.fileKey), { force: true });
  }

  private check(file?: Express.Multer.File): FileKind {
    const kind = file && sniff(file.buffer);
    if (!kind) throw new BadRequestException({ code: 'file_type' });
    return kind;
  }

  // ponytail: text and vectors are made inside the upload request; move them to a queue if large files make requests slow
  private async attach(doc: Document, buf: Buffer, kind: FileKind) {
    const old = doc.fileKey;
    const fileKey = `${randomUUID()}.${kind}`;
    await mkdir(config.uploadDir, { recursive: true });
    await writeFile(join(config.uploadDir, fileKey), buf);
    await this.db.transaction(async (m) => {
      await m.update(Document, { id: doc.id }, { fileKey, status: 'processing', error: null, text: null });
      await m.delete(DocumentChunk, { documentId: doc.id });
    });
    if (old) await rm(join(config.uploadDir, old), { force: true });

    const result = await extract(buf, kind);
    if ('error' in result) {
      await this.docs.update({ id: doc.id }, { status: 'failed', error: result.error });
      return this.docs.findOneByOrFail({ id: doc.id });
    }
    try {
      await this.db.transaction(async (m) => {
        await m.update(Document, { id: doc.id }, { text: result.text });
        await writeChunks(m, doc.id, result.text);
      });
    } catch (e) {
      // the generated tsvector of the whole document has a 1 MB limit
      if ((e as { driverError?: { code?: string } }).driverError?.code !== '54000') throw e;
      await this.docs.update({ id: doc.id }, { status: 'failed', error: 'too_large', text: null });
      return this.docs.findOneByOrFail({ id: doc.id });
    }
    try {
      await embedDocument(this.db, doc.id);
    } catch (e) {
      // stays "processing": searchable by words now, Embedder (embed.ts) adds the vectors when the ML service is back
      if (!(e instanceof MlUnavailable)) throw e;
    }
    return this.docs.findOneByOrFail({ id: doc.id });
  }

  // ---- search for everyone in the university

  // Fragments with the document and the place: { hits: [{ doc, chunk, snippet }] }. 503 ml_unavailable when the
  // ML service does not answer; the keyword mode does not need it.
  @Get('search')
  @Roles('admin', 'staff', 'student')
  async search(@CurrentUser() me: SessionUser, @Query({ schema: searchQuery }) query: z.infer<typeof searchQuery>) {
    const universityId = tenant(me);
    let vector: number[] | null = null;
    if (query.mode !== 'keyword') {
      try {
        [vector] = await embed([query.q], 'query');
      } catch (e) {
        if (e instanceof MlUnavailable) throw new ServiceUnavailableException({ code: 'ml_unavailable' });
        throw e;
      }
    }
    const rows = await this.db.transaction((m) => searchChunks(m, { ...query, universityId, vector }));
    return { hits: rows.map((r) => ({ doc: toDoc(r), chunk: r.chunk, snippet: parts(r.snippet) })) };
  }

  // Filter options: only values that are filled in on documents with text (searchable by words at least).
  @Get('search/meta')
  @Roles('admin', 'staff', 'student')
  async meta(@CurrentUser() me: SessionUser) {
    const ready = await this.docs.find({
      where: { universityId: tenant(me), text: Not(IsNull()) },
      select: { type: true, year: true, department: true },
    });
    const uniq = <T>(values: (T | null)[]) =>
      [...new Set(values.filter((v): v is T => v !== null))].sort((a, b) =>
        String(a).localeCompare(String(b), 'ru', { numeric: true }),
      );
    return {
      ready: ready.length,
      types: uniq(ready.map((d) => d.type)),
      years: uniq(ready.map((d) => d.year)).reverse(),
      departments: uniq(ready.map((d) => d.department)),
    };
  }

  // Document card: the record, the fragment a search result points to (whole, the words of the query that are in it
  // highlighted) and, for a query, up to five fragments with all of its words.
  @Get('documents/:id')
  @Roles('admin', 'staff', 'student')
  async card(
    @CurrentUser() me: SessionUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query({ schema: cardQuery }) query: z.infer<typeof cardQuery>,
  ) {
    const doc = await this.own(me, id);
    const q = query.q ?? '';
    const [found]: { snippet: string }[] =
      query.chunk === undefined
        ? []
        : await this.db.query(
            `SELECT ts_headline('russian', text, ${ANY_WORD}, $3) AS snippet FROM document_chunk WHERE "documentId" = $1 AND "index" = $4`,
            [doc.id, q, HIGHLIGHT_ALL, query.chunk],
          );
    const chunk = found ? { index: query.chunk!, snippet: parts(found.snippet) } : null;
    if (!q) return { doc: toDoc(doc), chunk, fragments: [] };
    const [row]: { matched: boolean; headline: string }[] = await this.db.query(
      `SELECT d.search @@ q AS matched, ts_headline('russian', coalesce(d.text, ''), q, $3 || ', MaxFragments=5') AS headline
       FROM document d, websearch_to_tsquery('russian', $2) q
       WHERE d.id = $1`,
      [doc.id, q, HIGHLIGHT],
    );
    const fragments = row.matched ? row.headline.split('\uE002').map(parts) : [];
    return { doc: toDoc(doc), chunk, fragments };
  }

  @Get('documents/:id/file')
  @Roles('admin', 'staff', 'student')
  async file(
    @CurrentUser() me: SessionUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const doc = await this.own(me, id);
    if (!doc.fileKey) throw new NotFoundException({ code: 'not_found' });
    const kind = doc.fileKey.endsWith('.pdf') ? 'pdf' : 'docx';
    const name = encodeURIComponent(`${doc.title}.${kind}`);
    res.set({
      'Content-Type': MIME[kind],
      // a PDF opens in the browser's viewer, a DOCX downloads
      'Content-Disposition': `${kind === 'pdf' ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`,
      'Cache-Control': 'private, no-store',
    });
    return new StreamableFile(createReadStream(join(config.uploadDir, doc.fileKey)));
  }
}

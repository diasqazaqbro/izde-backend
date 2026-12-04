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
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import { CurrentUser, Roles, tenant, type SessionUser } from './access.js';
import { config } from './config.js';
import { DOC_TYPES, Document, LANGS } from './entities.js';
import { extract, MAX_UPLOAD_BYTES, MIME, sniff, type FileKind } from './extract.js';

const MAX_HITS = 20;
const COLUMNS = ['id', 'title', 'code', 'type', 'year', 'department', 'lang', 'sourceUrl', 'fileKey', 'status', 'error', 'createdAt']
  .map((c) => `d."${c}"`)
  .join(', ');
const HIGHLIGHT = "StartSel=\uE000, StopSel=\uE001, FragmentDelimiter=\uE002, MinWords=15, MaxWords=35, ShortWord=2";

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
  type: z.enum(DOC_TYPES).optional(),
  year: z.coerce.number().int().min(1900).max(2100).optional(),
  dept: z.string().max(200).optional(),
});
const cardQuery = z.strictObject({ q: z.string().trim().max(500).optional() });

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
    return toDoc(await this.docs.save(Object.assign(doc, body)));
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

  // ponytail: text is extracted inside the upload request; move it to a queue if large files make requests slow
  private async attach(doc: Document, buf: Buffer, kind: FileKind) {
    const old = doc.fileKey;
    const fileKey = `${randomUUID()}.${kind}`;
    await mkdir(config.uploadDir, { recursive: true });
    await writeFile(join(config.uploadDir, fileKey), buf);
    await this.docs.update({ id: doc.id }, { fileKey, status: 'processing', error: null, text: null });
    if (old) await rm(join(config.uploadDir, old), { force: true });

    const result = await extract(buf, kind);
    const done =
      'text' in result
        ? { status: 'ready' as const, error: null, text: result.text }
        : { status: 'failed' as const, error: result.error, text: null };
    try {
      await this.docs.update({ id: doc.id }, done);
    } catch {
      // the generated tsvector has a 1 MB limit
      await this.docs.update({ id: doc.id }, { status: 'failed', error: 'too_large', text: null });
    }
    return this.docs.findOneByOrFail({ id: doc.id });
  }

  // ---- search for everyone in the university

  @Get('search')
  @Roles('admin', 'staff', 'student')
  async search(@CurrentUser() me: SessionUser, @Query({ schema: searchQuery }) query: z.infer<typeof searchQuery>) {
    const rows: (Document & { snippet: string })[] = await this.db.query(
      `SELECT ${COLUMNS}, ts_headline('russian', coalesce(d.text, ''), q, $6 || ', MaxFragments=1') AS snippet
       FROM (
         SELECT ${COLUMNS}, d.text, ts_rank(d.search, q) AS rank, q
         FROM document d, websearch_to_tsquery('russian', $1) q
         WHERE d."universityId" = $2 AND d.status = 'ready' AND d.search @@ q
           AND ($3::varchar IS NULL OR d.type = $3)
           AND ($4::smallint IS NULL OR d.year = $4)
           AND ($5::varchar IS NULL OR d.department = $5)
         ORDER BY rank DESC, d."createdAt" DESC
         LIMIT ${MAX_HITS}
       ) d
       ORDER BY d.rank DESC, d."createdAt" DESC`,
      [query.q, tenant(me), query.type ?? null, query.year ?? null, query.dept ?? null, HIGHLIGHT],
    );
    return { hits: rows.map((r) => ({ doc: toDoc(r), snippet: parts(r.snippet) })) };
  }

  // Filter options: only values that are filled in on documents ready for search.
  @Get('search/meta')
  @Roles('admin', 'staff', 'student')
  async meta(@CurrentUser() me: SessionUser) {
    const ready = await this.docs.find({
      where: { universityId: tenant(me), status: 'ready' },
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

  // Document card: the record and, for a query, up to five highlighted fragments.
  @Get('documents/:id')
  @Roles('admin', 'staff', 'student')
  async card(
    @CurrentUser() me: SessionUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query({ schema: cardQuery }) query: z.infer<typeof cardQuery>,
  ) {
    const doc = await this.own(me, id);
    if (!query.q) return { doc: toDoc(doc), fragments: [] };
    const [row]: { matched: boolean; headline: string }[] = await this.db.query(
      `SELECT d.search @@ q AS matched, ts_headline('russian', coalesce(d.text, ''), q, $3 || ', MaxFragments=5') AS headline
       FROM document d, websearch_to_tsquery('russian', $2) q
       WHERE d.id = $1`,
      [doc.id, query.q, HIGHLIGHT],
    );
    const fragments = row.matched && doc.status === 'ready' ? row.headline.split('\uE002').map(parts) : [];
    return { doc: toDoc(doc), fragments };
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

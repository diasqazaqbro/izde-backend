import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import JSZip from 'jszip';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createApp } from '../src/app.js';
import { embedDocument, writeChunks } from '../src/embed.js';
import { Document, type Role, Session, University, UniversityDomain, User } from '../src/entities.js';

export async function startApp() {
  const app: INestApplication = await createApp();
  await app.init();
  return { app, http: () => request(app.getHttpServer()), db: app.get(DataSource) };
}

// Signs a user in by writing a session row directly, so tests do not spend the sign-in rate limit.
export async function sessionFor(db: DataSource, userId: string) {
  const token = randomBytes(32).toString('base64url');
  await db.getRepository(Session).insert({
    id: createHash('sha256').update(token).digest('hex'),
    userId,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return `izde_sid=${token}`;
}

export async function makeUser(db: DataSource, role: Role, universityId: string | null, email?: string) {
  const user = await db.getRepository(User).save({
    email: email ?? `${role}-${randomUUID().slice(0, 8)}@x.test`,
    passwordHash: 'not-used',
    role,
    universityId,
  });
  return { user, cookie: await sessionFor(db, user.id) };
}

export async function makeUniversity(db: DataSource, status: 'pending' | 'active' = 'active') {
  const slug = `u-${randomUUID().slice(0, 8)}`;
  const uni = await db.getRepository(University).save({ name: `Uni ${slug}`, slug, status });
  const domain = await db.getRepository(UniversityDomain).save({ universityId: uni.id, domain: `${slug}.test` });
  const admin = await makeUser(db, 'admin', uni.id, `admin@${slug}.test`);
  return { uni, domain, admin };
}

// A document with text, cut into fragments with vectors from the fake ML service: "ready", as after an upload.
export async function makeDoc(db: DataSource, universityId: string, text: string, extra: Partial<Document> = {}) {
  const doc = await db.getRepository(Document).save({
    universityId,
    title: 'Doc',
    status: 'processing',
    text,
    fileKey: null,
    ...extra,
  } as Document);
  await db.transaction((m) => writeChunks(m, doc.id, text));
  await embedDocument(db, doc.id);
  return db.getRepository(Document).findOneByOrFail({ id: doc.id });
}

// A one-page PDF with ASCII lines in Helvetica; no lines gives a page without a text layer, like a scan.
export function makePdf(lines: string[]) {
  const content = `BT /F1 12 Tf 72 720 Td ${lines
    .map((l, i) => `${i ? '0 -16 Td ' : ''}(${l.replace(/[()\\]/g, '\\$&')}) Tj`)
    .join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

export async function makeDocx(paragraphs: string[]) {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
      .map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`)
      .join('')}</w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

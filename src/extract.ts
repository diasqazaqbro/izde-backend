import mammoth from 'mammoth';
import { extractText as pdfText, getDocumentProxy } from 'unpdf';

export type FileKind = 'pdf' | 'docx';
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MIME: Record<FileKind, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

// The type comes from the bytes, not from the name or the browser's MIME type.
export function sniff(buf: Buffer): FileKind | null {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  // A DOCX is a ZIP whose entry names (stored uncompressed) include word/document.xml
  if (buf.subarray(0, 4).toString('latin1') === 'PK\x03\x04' && buf.includes('word/document.xml')) return 'docx';
  return null;
}

// \uE000–\uE002 mark highlights in search snippets (documents.ts) and NUL cannot be stored in PostgreSQL text.
export function clean(text: string) {
  return text
    // oxlint-disable-next-line no-control-regex -- NUL is exactly what has to go
    .replace(/[\u0000\uE000-\uE002]/g, '')
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

// ponytail: fewer than 20 letters or digits means a scan without a text layer; tune if real PDFs fall through
const MIN_TEXT = 20;

export async function extract(buf: Buffer, kind: FileKind): Promise<{ text: string } | { error: 'no_text' | 'broken' }> {
  let raw: string;
  try {
    raw =
      kind === 'pdf'
        ? (await pdfText(await getDocumentProxy(new Uint8Array(buf)), { mergePages: true })).text
        : (await mammoth.extractRawText({ buffer: buf })).value;
  } catch {
    return { error: 'broken' };
  }
  const text = clean(raw);
  return (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < MIN_TEXT ? { error: 'no_text' } : { text };
}

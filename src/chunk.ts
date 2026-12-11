// Fragments for the search by meaning (docs/ML.md). PDF text arrives line by line, without blank lines between
// paragraphs, so a block is a numbered item or heading with the lines that follow it: "2.1 Академический…",
// "1.3. …", "8. NON-ACADEMIC". The capital letter after the number tells an item from a wrapped line that happens
// to start with a number ("12 (двенадцати) месяцев").
export const ITEM = /^\d{1,3}(\.\d{1,3})*\.?\s+[\p{Lu}«"]/u;
// ponytail: limits measured in words, not model tokens; docs/ML.md has the share of fragments the model truncates
export const MAX_WORDS = 200;
export const OVERLAP_WORDS = 40;

const count = (s: string) => s.split(/\s+/).filter(Boolean).length;
const sentences = (s: string) => s.split(/(?<=[.!?;])\s+/).filter(Boolean);

function byWords(s: string, max: number) {
  const w = s.split(/\s+/).filter(Boolean);
  return Array.from({ length: Math.ceil(w.length / max) }, (_, i) => w.slice(i * max, (i + 1) * max).join(' '));
}

// Packs parts in order into groups of up to max words; a part longer than max stays alone.
function pack(parts: string[], max: number, sep: string) {
  const out: string[] = [];
  for (const p of parts) {
    const last = out.at(-1);
    if (last !== undefined && count(last) + count(p) <= max) out[out.length - 1] = last + sep + p;
    else out.push(p);
  }
  return out;
}

// The last whole sentences of a fragment, up to OVERLAP_WORDS words; none if the last sentence is longer.
function tail(text: string) {
  const out: string[] = [];
  for (const s of sentences(text).reverse()) {
    if (count(out.join(' ')) + count(s) > OVERLAP_WORDS) break;
    out.unshift(s);
  }
  return out.join(' ');
}

/**
 * Splits a document into fragments of up to MAX_WORDS words plus the overlap: whole items where they fit, an item
 * longer than MAX_WORDS by sentences. Every fragment after the first starts with the end of the previous one.
 */
export function chunk(text: string): string[] {
  const lines = text.split('\n');
  const seen = new Map<string, number>();
  for (const l of lines) seen.set(l, (seen.get(l) ?? 0) + 1);
  const blocks: string[] = [];
  for (const line of lines) {
    // page numbers and running headers or footers repeated on many pages ("АО «МУИТ»", "R-22, I-02, 18.11.2020")
    if (!line.trim() || /^\d+$/.test(line) || seen.get(line)! >= 3) continue;
    if (blocks.length && !ITEM.test(line)) blocks[blocks.length - 1] += '\n' + line;
    else blocks.push(line);
  }
  const pieces = blocks.flatMap((b) =>
    count(b) <= MAX_WORDS ? [b] : pack(sentences(b).flatMap((s) => byWords(s, MAX_WORDS)), MAX_WORDS, ' '),
  );
  return pack(pieces, MAX_WORDS, '\n').map((c, i, all) => (i ? [tail(all[i - 1]), c].filter(Boolean).join(' ') : c));
}

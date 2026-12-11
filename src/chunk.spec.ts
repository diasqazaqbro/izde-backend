import { chunk, ITEM, MAX_WORDS, OVERLAP_WORDS } from './chunk.js';

const words = (n: number, w = 'слово') => Array.from({ length: n }, () => w).join(' ');
const count = (s: string) => s.split(/\s+/).filter(Boolean).length;

describe('chunk', () => {
  it('keeps numbered items whole and packs them up to the limit', () => {
    const items = Array.from({ length: 6 }, (_, i) => `${i + 1}.1 Пункт ${i}\n${words(60)} ${i}.`);
    const chunks = chunk(items.join('\n'));
    expect(chunks.length).toBeGreaterThan(1);
    for (const item of items) expect(chunks.some((c) => c.includes(item))).toBe(true);
    for (const c of chunks) expect(count(c)).toBeLessThanOrEqual(MAX_WORDS + OVERLAP_WORDS);
  });

  it('starts a fragment with the last sentence of the previous one', () => {
    const [first, second] = chunk(`1. Первый\n${words(150)}. Хвост первого пункта.\n2. Второй\n${words(150)}.`);
    expect(first.endsWith('Хвост первого пункта.')).toBe(true);
    expect(second.startsWith('Хвост первого пункта. 2. Второй')).toBe(true);
  });

  it('cuts an item longer than the limit by sentences', () => {
    const sentence = `${words(30)}.`;
    const chunks = chunk(`3.2 Длинный пункт ${Array.from({ length: 20 }, () => sentence).join(' ')}`);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(count(c)).toBeLessThanOrEqual(MAX_WORDS + OVERLAP_WORDS);
      expect(c.endsWith('.')).toBe(true);
    }
  });

  it('cuts a sentence without punctuation by words and keeps every word', () => {
    const text = Array.from({ length: 700 }, (_, i) => `w${i}`).join(' ');
    const joined = chunk(text).join(' ');
    for (let i = 0; i < 700; i++) expect(joined).toContain(`w${i}`);
  });

  it('drops page numbers and lines repeated on many pages', () => {
    const page = (n: number) => `АО «МУИТ»\nR-22, I-02, 18.11.2020\n${n}\n${n}.1 Пункт ${n} о сроках.`;
    expect(chunk([1, 2, 3].map(page).join('\n'))).toEqual(['1.1 Пункт 1 о сроках.\n2.1 Пункт 2 о сроках.\n3.1 Пункт 3 о сроках.']);
  });

  it('starts a block at a numbered item or heading, not at a wrapped line with a number', () => {
    for (const line of ['2.1 Академический отпуск', '1.3. Академический', '8. NON-ACADEMIC ACTIVITY', '10 «Положение»']) {
      expect(ITEM.test(line)).toBe(true);
    }
    for (const line of ['12 (двенадцати) месяцев', '15 weeks, winter and summer', '2020 года №152', 'АО «МУИТ»']) {
      expect(ITEM.test(line)).toBe(false);
    }
  });
});

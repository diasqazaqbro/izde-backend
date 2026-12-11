import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { config } from '../src/config.js';

// A stand-in for ml/app.py in the API tests: no model, the same answer every time. The first five letters of a
// word pick one of 384 dimensions, so texts that share words are close and texts without common words are far.
export function fakeVector(text: string) {
  const v = Array.from({ length: 384 }, () => 0);
  for (const w of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
    v[createHash('md5').update(w.slice(0, 5)).digest().readUInt16BE(0) % 384] += 1;
  }
  if (!v.some(Boolean)) v[0] = 1;
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}

export function startFakeMl() {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      const { texts } = JSON.parse(body) as { texts: string[] };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ model: 'fake', vectors: texts.map(fakeVector) }));
    });
  });
  const { port } = new URL(config.mlUrl);
  return new Promise<() => void>((resolve) => server.listen(Number(port), '127.0.0.1', () => resolve(() => server.close())));
}

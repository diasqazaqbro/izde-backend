import dataSource from './data-source.js';
import { embed, embedDocument, writeChunks } from './embed.js';

// npm run embed: cuts every document with text again and computes all its vectors, e.g. after a change of the
// chunker (chunk.ts) or of EMBED_MODEL. Needs the ML service (ml/). The search keeps working meanwhile.

await dataSource.initialize(); // runs pending migrations
await embed(['проверка'], 'query'); // fails at once if the ML service is not running
const docs: { id: string; title: string }[] = await dataSource.query(
  `SELECT id, title FROM document WHERE text IS NOT NULL ORDER BY "createdAt"`,
);
for (const [i, { id, title }] of docs.entries()) {
  await dataSource.transaction(async (m) => {
    const [doc]: { text: string | null }[] = await m.query(`SELECT text FROM document WHERE id = $1 FOR UPDATE`, [id]);
    if (!doc?.text) return; // a new file is being uploaded
    await m.query(`UPDATE document SET status = 'processing' WHERE id = $1`, [id]);
    await writeChunks(m, id, doc.text);
  });
  await embedDocument(dataSource, id);
  console.log(`${i + 1}/${docs.length} ${title}`);
}
await dataSource.destroy();

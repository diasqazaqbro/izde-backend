import type { MigrationInterface, QueryRunner } from 'typeorm';

// Fragments of documents with vectors for the search by meaning (docs/ML.md).
export class Chunks1796947200000 implements MigrationInterface {
  name = 'Chunks1796947200000';

  async up(q: QueryRunner) {
    await q.query(`
      CREATE EXTENSION IF NOT EXISTS vector;

      -- lets a fragment reference its document and university together, so the two can never disagree
      ALTER TABLE document ADD CONSTRAINT document_id_university_key UNIQUE (id, "universityId");

      CREATE TABLE document_chunk (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "documentId" uuid NOT NULL,
        "universityId" uuid NOT NULL,
        "index" integer NOT NULL CHECK ("index" >= 0),
        text text NOT NULL,
        -- intfloat/multilingual-e5-small; another length of vector needs a migration
        embedding vector(384),
        -- the title and the text of the fragment, written by the backend (documents.ts) because a generated
        -- column cannot read the title from another table
        search tsvector NOT NULL,
        FOREIGN KEY ("documentId", "universityId") REFERENCES document (id, "universityId") ON DELETE CASCADE,
        UNIQUE ("documentId", "index")
      );
      CREATE INDEX ON document_chunk ("universityId");
      CREATE INDEX document_chunk_search_idx ON document_chunk USING gin (search);
      CREATE INDEX document_chunk_embedding_idx ON document_chunk USING hnsw (embedding vector_cosine_ops);

      -- "ready" now means the fragments have vectors; the backend cuts and embeds these documents in the background
      UPDATE document SET status = 'processing' WHERE status = 'ready';
    `);
  }

  async down(q: QueryRunner) {
    await q.query(`
      DROP TABLE document_chunk;
      ALTER TABLE document DROP CONSTRAINT document_id_university_key;
      UPDATE document SET status = 'ready' WHERE status = 'processing' AND text IS NOT NULL;
    `);
  }
}

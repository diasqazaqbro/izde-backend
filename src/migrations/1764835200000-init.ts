import type { MigrationInterface, QueryRunner } from 'typeorm';

// Constraint names matter: src/app.ts turns unique violations into error codes by name.
export class Init1764835200000 implements MigrationInterface {
  name = 'Init1764835200000';

  async up(q: QueryRunner) {
    await q.query(`
      CREATE TABLE university (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name varchar(200) NOT NULL,
        slug varchar(40) NOT NULL CONSTRAINT university_slug_key UNIQUE,
        status varchar(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active')),
        "createdAt" timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE university_domain (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "universityId" uuid NOT NULL REFERENCES university (id) ON DELETE CASCADE,
        domain varchar(253) NOT NULL CONSTRAINT university_domain_domain_key UNIQUE CHECK (domain = lower(domain))
      );
      CREATE INDEX ON university_domain ("universityId");

      CREATE TABLE "user" (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email varchar(254) NOT NULL CONSTRAINT user_email_key UNIQUE CHECK (email = lower(email)),
        "passwordHash" text NOT NULL,
        role varchar(20) NOT NULL CHECK (role IN ('superadmin', 'admin', 'staff', 'student')),
        "universityId" uuid REFERENCES university (id) ON DELETE CASCADE,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        -- only the Izde superadmin has no university
        CHECK ((role = 'superadmin') = ("universityId" IS NULL))
      );
      CREATE INDEX ON "user" ("universityId");

      CREATE TABLE session (
        id char(64) PRIMARY KEY,
        "userId" uuid NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
        "expiresAt" timestamptz NOT NULL
      );
      CREATE INDEX ON session ("userId");

      CREATE TABLE document (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "universityId" uuid NOT NULL REFERENCES university (id) ON DELETE CASCADE,
        title varchar(300) NOT NULL,
        code varchar(50),
        type varchar(20) CHECK (type IN ('policy', 'regulation', 'rules', 'guide', 'code', 'other')),
        year smallint,
        department varchar(200),
        lang varchar(2) CHECK (lang IN ('ru', 'kk', 'en')),
        "sourceUrl" varchar(2000),
        "fileKey" varchar(100),
        status varchar(12) NOT NULL CHECK (status IN ('processing', 'ready', 'failed')),
        error varchar(20),
        text text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        -- 'russian' stems Cyrillic words with the Russian stemmer and Latin words with the English one
        search tsvector GENERATED ALWAYS AS (to_tsvector('russian', title || ' ' || coalesce(text, ''))) STORED
      );
      CREATE INDEX ON document ("universityId");
      CREATE INDEX document_search_idx ON document USING gin (search);
    `);
  }

  async down(q: QueryRunner) {
    await q.query(`DROP TABLE document, session, "user", university_domain, university`);
  }
}

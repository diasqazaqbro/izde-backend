import { rm } from 'node:fs/promises';
import { DataSource } from 'typeorm';

// Recreates the test database from scratch; the app runs the migrations when a test starts it.
export default async function setup() {
  process.env.NODE_ENV = 'test';
  const { config } = await import('../src/config.js');
  const { database } = config.db;
  const main = new DataSource({ type: 'postgres', ...config.db, database: database.replace(/_test$/, '') });
  await main.initialize();
  await main.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await main.query(`CREATE DATABASE "${database}"`);
  await main.destroy();
  await rm(config.uploadDir, { recursive: true, force: true });
}

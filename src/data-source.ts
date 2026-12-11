import { DataSource, type DataSourceOptions } from 'typeorm';
import { config } from './config.js';
import { ENTITIES } from './entities.js';
import { Init1764835200000 } from './migrations/1764835200000-init.js';
import { Chunks1796947200000 } from './migrations/1796947200000-chunks.js';

export const dataSourceOptions: DataSourceOptions = {
  type: 'postgres',
  ...config.db,
  entities: ENTITIES,
  migrations: [Init1764835200000, Chunks1796947200000],
  migrationsRun: true, // pending migrations run on start; synchronize stays off
  synchronize: false,
};

// For the TypeORM CLI (`npx typeorm migration:show -d dist/data-source.js`). Migrations are written by hand,
// see CLAUDE.md: `migration:generate` cannot diff the generated `search` column.
export default new DataSource(dataSourceOptions);

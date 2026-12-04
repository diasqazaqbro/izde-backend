import { DataSource, type DataSourceOptions } from 'typeorm';
import { config } from './config.js';
import { ENTITIES } from './entities.js';
import { Init1764835200000 } from './migrations/1764835200000-init.js';

export const dataSourceOptions: DataSourceOptions = {
  type: 'postgres',
  ...config.db,
  entities: ENTITIES,
  migrations: [Init1764835200000],
  migrationsRun: true, // pending migrations run on start; synchronize stays off
  synchronize: false,
};

// For the TypeORM CLI, e.g. `npx typeorm migration:generate -d dist/data-source.js src/migrations/<name>`.
export default new DataSource(dataSourceOptions);

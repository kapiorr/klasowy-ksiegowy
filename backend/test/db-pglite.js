// Zamiennik src/db.js na czas testów: Postgres w pamięci (PGlite) z prawdziwym init.sql
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';

const pg = await PGlite.create({ extensions: { uuid_ossp } });
const schemat = fs.readFileSync(new URL('../init.sql', import.meta.url), 'utf8')
  .replace('CREATE EXTENSION IF NOT EXISTS pg_stat_statements;', '');
await pg.exec(schemat);

const query = async (sql, params) => {
  const r = await pg.query(sql, params);
  return { ...r, rowCount: r.affectedRows || r.rows.length };
};
export default { query, connect: async () => ({ query, release() {} }) };

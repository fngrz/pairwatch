import pg from 'pg';
import { migrate } from '../src/store/pg.js';

/** `npm -w server run migrate` — apply pending server/migrations/*.sql. */
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set (see .env.example)');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url });
try {
  const applied = await migrate(pool, (m) => console.log(m));
  console.log(applied.length ? `${applied.length} migration(s) applied` : 'schema is up to date');
} finally {
  await pool.end();
}

export default async function setup() {
  process.env.DATABASE_URL =
    process.env.TEST_DATABASE_URL ?? 'postgres://fairline:fairline@localhost:54329/fairline_test';
  const { migrate } = await import('../src/migrate.js');
  const { pool } = await import('../src/db.js');
  await migrate();
  await pool.end();
}

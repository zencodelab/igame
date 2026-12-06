import { config } from './config.js';
import { pool } from './db.js';
import { migrate } from './migrate.js';
import { buildApp } from './app.js';
import { CrashEngine } from './crashEngine.js';
import { seedDemo } from './seed-demo.js';

const applied = await migrate();
if (applied.length) console.log(`migrations applied: ${applied.join(', ')}`);
if (config.seedDemo && (await seedDemo())) console.log('demo accounts created');

const crash = config.crash.enabled ? new CrashEngine() : undefined;
const app = await buildApp({ crash, logger: true });
if (crash) await crash.start();
await app.listen({ port: config.port, host: '0.0.0.0' });

const shutdown = async () => {
  await crash?.stop();
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

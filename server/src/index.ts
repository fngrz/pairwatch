import { config } from './config.js';
import { startServer } from './server.js';
import { SimDataSource } from './datasource/sim.js';
import { LiveDataSource } from './datasource/live.js';
import type { DataSource } from './datasource/index.js';
import { MemoryStore, type SnapshotStore } from './store/index.js';
import { PgStore } from './store/pg.js';
import { Collector } from './collector/index.js';

// Third-party libs (notably @solana/web3.js) can throw unhandled errors on
// transient RPC failures (429s). Log and survive instead of crashing.
process.on('unhandledRejection', (reason) => {
  console.error('[mpamm] unhandled rejection (swallowed):', reason instanceof Error ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[mpamm] uncaught exception (swallowed):', err.message);
});

async function main(): Promise<void> {
  // Live (real chain + CEX references) by default; the simulator is an explicit opt-in.
  // A live boot failure is fatal — we never silently serve simulated data in
  // production. A process supervisor should restart the service.
  const source: DataSource = config.source === 'sim' ? new SimDataSource() : new LiveDataSource();

  // Bind the port up front so a dev proxy / client can connect immediately —
  // endpoints serve empty snapshots during the (multi-second) live warm-up, then
  // the WS stream + snapshot refetch fill them in. (No connect-refused window.)
  // Ticks live in PostgreSQL for the live source. The simulator keeps its
  // fabricated ticks in memory and NEVER touches the database, so simulated
  // rows cannot end up next to real ones.
  let store: SnapshotStore;
  if (config.source === 'sim') store = new MemoryStore();
  else {
    if (!config.databaseUrl) throw new Error('DATABASE_URL is not set — the live source stores its snapshots in PostgreSQL (see .env.example). Set DATA_SOURCE=sim to run without a database.');
    store = new PgStore(config.databaseUrl);
  }
  await store.init();
  const collector = new Collector(source, store, { tickOnBoot: config.tickOnBoot });

  const server = startServer(source, store);

  const shutdown = () => {
    console.log('\n[mpamm] shutting down');
    collector.stop();
    source.stop();
    void store.close().catch(() => undefined);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  console.log(`[mpamm] warming up ${source.mode} source…`);
  await source.start();
  console.log(`[mpamm] ${source.mode} source ready`);
  await collector.start();
  console.log('[mpamm] snapshot collector running — one tick every quarter hour UTC');
}

main().catch((e) => {
  console.error('[mpamm] fatal:', e);
  process.exit(1);
});

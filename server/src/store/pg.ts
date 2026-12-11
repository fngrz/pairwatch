import pg from 'pg';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { BenchRole, BenchQuote, ChainId, SnapshotQuote, TickChain, TickInfo } from '@shared';
import { CEX_FEE_SCHEDULE, CEX_FEE_TIERS, REF_SOURCES } from '@shared';
import type { HistoryRow, SnapshotStore, TickWrite } from './index.js';

/**
 * PostgreSQL snapshot store (schema: server/migrations/*.sql).
 *
 * numeric/bigint/timestamptz come back from `pg` as strings/Dates — every read
 * goes through the row mappers below so nothing downstream sees a string where
 * the shared contract says number.
 */

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

/** apply every migration file not yet recorded, in name order, one
 *  transaction each. Safe to run at every boot. */
export async function migrate(pool: pg.Pool, log: (m: string) => void = () => undefined): Promise<string[]> {
  await pool.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  const done = new Set((await pool.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name));
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
      await client.query('insert into schema_migrations (name) values ($1)', [f]);
      await client.query('commit');
      applied.push(f);
      log(`migration applied: ${f}`);
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      throw new Error(`migration ${f} failed: ${(e as Error).message}`);
    } finally {
      client.release();
    }
  }
  return applied;
}

const num = (v: unknown): number | null => (v == null ? null : Number(v));
const ms = (v: unknown): number | null => (v == null ? null : (v as Date).getTime());
const iso = (t: number | null): string | null => (t == null ? null : new Date(t).toISOString());

function tickRow(r: any): TickInfo {
  return { tickTs: ms(r.tick_ts)!, startedAt: ms(r.started_at)!, finishedAt: ms(r.finished_at), complete: r.complete, refReadAt: ms(r.ref_read_at) };
}
function quoteRow(r: any): SnapshotQuote {
  return {
    chain: r.chain as ChainId, venueId: r.venue_id, venueKind: r.venue_kind, market: r.market,
    sizeUsd: Number(r.size_usd), side: r.side,
    px: num(r.px), refMid: num(r.ref_mid), costBps: num(r.cost_bps), filledFull: r.filled_full, feeBps: num(r.fee_bps),
    gasUsed: num(r.gas_used), gasUsd: num(r.gas_usd), gasBps: num(r.gas_bps), blockNumber: num(r.block_number),
    method: r.method, status: r.status, reason: r.reason,
    ...(r.route ? { route: r.route } : {}),
    ...(r.role && r.role !== 'venue' ? { role: r.role } : {}),
    ...(r.verify_bps != null ? { verifyBps: Number(r.verify_bps) } : {}),
    ...(r.verify_delay_ms != null ? { verifyDelayMs: Number(r.verify_delay_ms) } : {}),
    ...(r.verify_net_bps != null ? { verifyNetBps: Number(r.verify_net_bps) } : {}),
  };
}

const QUOTE_COLS = 'tick_ts, chain, venue_id, venue_kind, market, size_usd, side, px, ref_mid, cost_bps, filled_full, fee_bps, gas_used, gas_usd, gas_bps, block_number, method, status, reason, route, role, verify_bps, verify_delay_ms, verify_net_bps';

export class PgStore implements SnapshotStore {
  private pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 4 });
    // an idle client erroring (server restart) must not crash the process
    this.pool.on('error', (e) => console.warn(`[mpamm] postgres pool error: ${e.message}`));
  }

  async init(): Promise<void> {
    await migrate(this.pool, (m) => console.log(`[mpamm] ${m}`));
    await this.syncCexFees();
  }

  /** `cex_fees` mirrors the code's own schedule: rewritten whole at every boot. */
  private async syncCexFees(): Promise<void> {
    const rows = REF_SOURCES.flatMap((ex) => CEX_FEE_TIERS.map((tier) => ({ ex, tier, s: CEX_FEE_SCHEDULE[ex] })));
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query('delete from cex_fees');
      for (const { ex, tier, s } of rows) {
        await client.query('insert into cex_fees (exchange, tier, taker_bps, volume, source, read_on, confirmed) values ($1,$2,$3,$4,$5,$6,$7)',
          [ex, tier, s.tiers[tier].bps, s.tiers[tier].volume, s.source, s.readOn, s.confirmed]);
      }
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      console.warn(`[mpamm] could not write cex_fees: ${(e as Error).message}`);
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> { await this.pool.end(); }

  async beginTick(tickTs: number, startedAt: number): Promise<void> {
    await this.pool.query(
      `insert into ticks (tick_ts, started_at) values ($1, $2)
       on conflict (tick_ts) do update set started_at = excluded.started_at where not ticks.complete`,
      [iso(tickTs), iso(startedAt)],
    );
  }

  async writeTick(t: TickWrite): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `insert into ticks (tick_ts, started_at) values ($1, $2) on conflict (tick_ts) do nothing`,
        [iso(t.tickTs), iso(t.startedAt)],
      );
      // a re-run of the same tick replaces it wholesale
      await client.query('delete from quotes where tick_ts = $1', [iso(t.tickTs)]);
      await client.query('delete from tick_chains where tick_ts = $1', [iso(t.tickTs)]);
      for (const c of t.chains) {
        await client.query(
          'insert into tick_chains (tick_ts, chain, block_number, block_ts, status, reason, rpc_calls, ref_ts, refs) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [iso(t.tickTs), c.chain, c.blockNumber, iso(c.blockTs), c.status, c.reason, c.rpcCalls, iso(c.refTs ?? null), c.refs ? JSON.stringify(c.refs) : null],
        );
      }
      // comparison rows share the table; `role` keeps them out of every venue read
      const all: SnapshotQuote[] = [...t.rows, ...((t.bench ?? []) as unknown as SnapshotQuote[])];
      if (all.length) {
        const col = <K extends keyof SnapshotQuote>(k: K) => all.map((r) => r[k]);
        await client.query(
          `insert into quotes (${QUOTE_COLS})
           select $1::timestamptz, * from unnest(
             $2::text[], $3::text[], $4::text[], $5::text[], $6::numeric[], $7::text[], $8::numeric[], $9::numeric[],
             $10::numeric[], $11::boolean[], $12::numeric[], $13::bigint[], $14::numeric[], $15::numeric[], $16::bigint[],
             $17::text[], $18::text[], $19::text[], $20::jsonb[], $21::text[], $22::numeric[], $23::integer[], $24::numeric[])`,
          [
            iso(t.tickTs), col('chain'), col('venueId'), col('venueKind'), col('market'), col('sizeUsd'), col('side'),
            col('px'), col('refMid'), col('costBps'), col('filledFull'), col('feeBps'), col('gasUsed'), col('gasUsd'),
            col('gasBps'), col('blockNumber'), col('method'), col('status'), col('reason'),
            all.map((r) => (r.route?.length ? JSON.stringify(r.route) : null)),
            all.map((r) => r.role ?? 'venue'), all.map((r) => r.verifyBps ?? null),
            all.map((r) => r.verifyDelayMs ?? null), all.map((r) => r.verifyNetBps ?? null),
          ],
        );
      }
      await client.query(
        'update ticks set started_at = $2, finished_at = $3, ref_read_at = $4, complete = true where tick_ts = $1',
        [iso(t.tickTs), iso(t.startedAt), iso(t.finishedAt), iso(t.refReadAt)],
      );
      await client.query('commit');
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async hasCompleteTick(tickTs: number): Promise<boolean> {
    return (await this.tick(tickTs))?.complete ?? false;
  }

  async latestCompleteTick(): Promise<TickInfo | null> {
    const r = await this.pool.query('select * from ticks where complete order by tick_ts desc limit 1');
    return r.rows[0] ? tickRow(r.rows[0]) : null;
  }

  async tick(tickTs: number): Promise<TickInfo | null> {
    const r = await this.pool.query('select * from ticks where tick_ts = $1', [iso(tickTs)]);
    return r.rows[0] ? tickRow(r.rows[0]) : null;
  }

  async ticks(from: number, to: number): Promise<TickInfo[]> {
    const r = await this.pool.query('select * from ticks where complete and tick_ts between $1 and $2 order by tick_ts', [iso(from), iso(to)]);
    return r.rows.map(tickRow);
  }

  async chains(tickTs: number): Promise<TickChain[]> {
    const r = await this.pool.query('select * from tick_chains where tick_ts = $1 order by chain', [iso(tickTs)]);
    return r.rows.map((c: any) => ({
      chain: c.chain as ChainId, blockNumber: num(c.block_number), blockTs: ms(c.block_ts),
      status: c.status, reason: c.reason, rpcCalls: num(c.rpc_calls),
      refTs: ms(c.ref_ts), refs: c.refs ?? null,
    }));
  }

  async rows(tickTs: number, markets?: readonly string[]): Promise<SnapshotQuote[]> {
    const r = markets
      ? await this.pool.query(`select ${QUOTE_COLS} from quotes where tick_ts = $1 and role = 'venue' and market = any($2)`, [iso(tickTs), markets])
      : await this.pool.query(`select ${QUOTE_COLS} from quotes where tick_ts = $1 and role = 'venue'`, [iso(tickTs)]);
    return r.rows.map(quoteRow);
  }

  async bench(from: number, to: number, role?: BenchRole): Promise<BenchQuote[]> {
    const r = await this.pool.query(
      `select q.* from quotes q join ticks t using (tick_ts)
       where t.complete and q.role <> 'venue' and ($3::text is null or q.role = $3) and q.tick_ts between $1 and $2 order by q.tick_ts`,
      [iso(from), iso(to), role ?? null],
    );
    return r.rows.map((row: any) => ({ ...quoteRow(row), tickTs: ms(row.tick_ts)! }) as BenchQuote);
  }

  async history(markets: readonly string[], sizeUsd: number | null, from: number, to: number): Promise<HistoryRow[]> {
    const r = await this.pool.query(
      `select q.* from quotes q join ticks t using (tick_ts)
       where t.complete and q.role = 'venue' and q.market = any($1) and ($2::numeric is null or q.size_usd = $2) and q.tick_ts between $3 and $4
       order by q.tick_ts`,
      [markets, sizeUsd, iso(from), iso(to)],
    );
    return r.rows.map((row: any) => ({ ...quoteRow(row), tickTs: ms(row.tick_ts)! }));
  }
}

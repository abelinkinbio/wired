import { toRow } from './logic.ts';
import type { GrindIn, GrindRow } from './types.ts';

const MERGE_WINDOW_MS = 180_000;

export function validateGrind(x: unknown): GrindIn | null {
  if (!x || typeof x !== 'object') return null;
  const g = x as Record<string, unknown>;
  const num = (k: string) => (typeof g[k] === 'number' && Number.isFinite(g[k] as number) ? (g[k] as number) : undefined);
  if (typeof g.id !== 'string' || g.id.length < 4 || g.id.length > 80) return null;
  const endedAt = num('endedAt');
  if (endedAt == null || endedAt < 1_700_000_000_000 || endedAt > Date.now() + 86_400_000) return null;
  const source = g.source;
  if (source !== 'local-wss' && source !== 'sync-cloud' && source !== 'local-db' && source !== 'manual' && source !== 'backfill') return null;
  return {
    id: g.id,
    source,
    endedAt,
    startedAt: num('startedAt'),
    successful: typeof g.successful === 'boolean' ? g.successful : undefined,
    doseMg: num('doseMg'),
    doseTargetMg: num('doseTargetMg'),
    grindMs: num('grindMs'),
    grindTargetMs: num('grindTargetMs'),
    ddDum: num('ddDum'),
    ddTargetUm: num('ddTargetUm'),
    motorTempC: num('motorTempC'),
    cloudUuid: typeof g.cloudUuid === 'string' ? g.cloudUuid.slice(0, 80) : undefined,
    beanId: typeof g.beanId === 'string' ? g.beanId.slice(0, 80) : undefined,
    decaf: typeof g.decaf === 'boolean' ? g.decaf : undefined,
    raw: g.raw,
  };
}

const COLS = `id, cloud_uuid, ts, started_ts, tz, local_date, local_hour, quarter, source,
  is_decaf, counts_as_coffee, bean_id, successful,
  dose_mg, dose_target_mg, grind_ms, grind_target_ms, dd_dum, dd_target_um, motor_temp_c,
  caffeine_mg_est, raw_json`;

function bindings(r: GrindRow) {
  const b = (v: boolean | undefined) => (v == null ? null : v ? 1 : 0);
  return [
    r.id, r.cloudUuid ?? null, r.endedAt, r.startedAt ?? null, r.tz, r.localDate, r.localHour, r.quarter, r.source,
    b(r.isDecaf), b(r.countsAsCoffee), r.beanId ?? null, b(r.successful),
    r.doseMg ?? null, r.doseTargetMg ?? null, r.grindMs ?? null, r.grindTargetMs ?? null,
    r.ddDum ?? null, r.ddTargetUm ?? null, r.motorTempC ?? null, r.caffeineMgEst,
    r.raw == null ? null : JSON.stringify(r.raw).slice(0, 8000),
  ];
}

export async function storeGrind(env: Env, g: GrindIn): Promise<{ result: 'inserted' | 'merged' | 'duplicate'; localDate: string }> {
  const row = toRow(g, { tz: env.TZ, caffeineMgPerG: Number(env.CAFFEINE_MG_PER_G_DOSE) });

  const existing = await env.DB.prepare('SELECT id FROM grinds WHERE id = ?').bind(row.id).first();
  if (existing) return { result: 'duplicate', localDate: row.localDate };

  // Sync-cloud enrichment is optional and off by default. When a cloud row arrives
  // near a local one, fold the metrics into the local row instead of counting twice.
  const otherSource = g.source === 'sync-cloud' ? 'local-wss' : g.source === 'local-wss' ? 'sync-cloud' : null;
  if (otherSource) {
    const twin = await env.DB.prepare(
      `SELECT id FROM grinds WHERE source = ? AND cloud_uuid IS NULL AND ABS(ts - ?) < ? ORDER BY ABS(ts - ?) LIMIT 1`,
    ).bind(otherSource, row.endedAt, MERGE_WINDOW_MS, row.endedAt).first<{ id: string }>();
    if (twin) {
      const cloudFirst = g.source === 'sync-cloud';
      await env.DB.prepare(
        `UPDATE grinds SET
           cloud_uuid = COALESCE(?, cloud_uuid),
           started_ts = COALESCE(started_ts, ?),
           dose_mg = COALESCE(?, dose_mg), dose_target_mg = COALESCE(?, dose_target_mg),
           grind_ms = COALESCE(?, grind_ms), grind_target_ms = COALESCE(?, grind_target_ms),
           dd_dum = COALESCE(?, dd_dum), dd_target_um = COALESCE(?, dd_target_um),
           successful = COALESCE(?, successful), motor_temp_c = COALESCE(?, motor_temp_c),
           is_decaf = COALESCE(?, is_decaf), bean_id = COALESCE(bean_id, ?), counts_as_coffee = ?
         WHERE id = ?`,
      ).bind(
        cloudFirst ? (g.cloudUuid ?? g.id) : null, row.startedAt ?? null,
        row.doseMg ?? null, row.doseTargetMg ?? null, row.grindMs ?? null, row.grindTargetMs ?? null,
        row.ddDum ?? null, row.ddTargetUm ?? null,
        row.successful == null ? null : row.successful ? 1 : 0, row.motorTempC ?? null,
        row.decaf == null ? null : row.decaf ? 1 : 0, row.beanId ?? null, row.countsAsCoffee ? 1 : 0, twin.id,
      ).run();
      await env.DB.prepare(
        `UPDATE grinds SET caffeine_mg_est = CASE WHEN is_decaf = 1 OR counts_as_coffee = 0 THEN 0
           ELSE ROUND(COALESCE(dose_mg, 18000) / 1000.0 * ?) END WHERE id = ?`,
      ).bind(Number(env.CAFFEINE_MG_PER_G_DOSE), twin.id).run();
      return { result: 'merged', localDate: row.localDate };
    }
  }

  const placeholders = COLS.split(',').map(() => '?').join(',');
  await env.DB.prepare(`INSERT OR IGNORE INTO grinds (${COLS}) VALUES (${placeholders})`).bind(...bindings(row)).run();
  return { result: 'inserted', localDate: row.localDate };
}

export async function purgeCaches(env: Env, localDate: string) {
  const year = localDate.slice(0, 4);
  await env.CACHE.delete(`heatmap:${year}`);
}

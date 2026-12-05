// Pure functions. No Cloudflare imports so they unit-test under plain node.
import type { GrindIn, GrindRow, PublicStatus } from './types.ts';

export function localParts(ts: number, tz: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ts));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

export function quarterOf(localDate: string): string {
  const [y, m] = localDate.split('-').map(Number);
  return `${y}-Q${Math.floor((m - 1) / 3) + 1}`;
}

export function longestStreak(dates: string[]): number {
  let best = 0, cur = 0, last = 0;
  for (const d of dates) {
    const t = Date.parse(d);
    cur = last && t - last === 86_400_000 ? cur + 1 : 1;
    best = Math.max(best, cur);
    last = t;
  }
  return best;
}

const MIN_REAL_DOSE_MG = 5_000; // under 5 g = purge / aborted, not a coffee

/** Last grinder sample stays visible across one 15-minute poll, plus slack. */
export const STATE_FRESH_MS = 20 * 60_000;

/** One preset. Decaf is a hopper flag. A short dose or a failed grind is not a coffee. */
export function toRow(g: GrindIn, opts: { tz: string; caffeineMgPerG: number }): GrindRow {
  const { date, hour } = localParts(g.endedAt, opts.tz);
  const isDecaf = g.decaf ?? false;
  const dosedEnough = g.doseMg == null || g.doseMg >= MIN_REAL_DOSE_MG;
  const countsAsCoffee = g.successful !== false && dosedEnough;
  const doseG = (g.doseMg ?? 18_000) / 1000;
  return {
    ...g,
    tz: opts.tz,
    localDate: date,
    localHour: hour,
    quarter: quarterOf(date),
    isDecaf,
    countsAsCoffee,
    caffeineMgEst: isDecaf || !countsAsCoffee ? 0 : Math.round(doseG * opts.caffeineMgPerG),
  };
}

/** "Has Abe had caffeine in the last N minutes?" Only regular, real coffees count. */
export function computeStatus(input: {
  now: number;
  windowMinutes: number;
  lastCoffeeAt: number | null;
  grindsToday: number;
  grinderState: PublicStatus['grinderState'];
  bridgeOnline: boolean;
}): PublicStatus {
  const windowMs = input.windowMinutes * 60_000;
  const expiresAt = input.lastCoffeeAt == null ? null : input.lastCoffeeAt + windowMs;
  return {
    caffeinated: expiresAt != null && input.now < expiresAt,
    windowMinutes: input.windowMinutes,
    lastCoffeeAt: input.lastCoffeeAt,
    expiresAt,
    grindsToday: input.grindsToday,
    grinderState: input.grinderState,
    bridgeOnline: input.bridgeOnline,
    updatedAt: input.now,
  };
}

/** A cached status stays usable for the rest of the Lisbon day. The clock can clear a stale "yes". */
export function cachedStatus(status: PublicStatus, now: number, tz: string): PublicStatus | null {
  if (localParts(status.updatedAt, tz).date !== localParts(now, tz).date) return null;
  if (status.expiresAt != null && now >= status.expiresAt && status.caffeinated) {
    return { ...status, caffeinated: false };
  }
  return status;
}

/** Fail-closed remote-start gate. Returns null when OK, else the refusal reason. */
export function remoteStartRefusal(input: {
  mode: 'off' | 'dry-run' | 'live';
  bridgeOnline: boolean;
  grinderState: PublicStatus['grinderState'];
  stateAgeMs: number | null;
  loadCellG: number | null;
  requirePortafilterWeight: boolean;
  minPortafilterG: number;
  nowHour: number;
}): string | null {
  if (input.mode === 'off') return 'remote start is switched off';
  if (!input.bridgeOnline) return 'bridge is offline';
  if (input.stateAgeMs == null || input.stateAgeMs > 5_000) return 'grinder state is stale';
  if (input.grinderState !== 'idle') return `grinder is ${input.grinderState}, not idle`;
  if (input.requirePortafilterWeight) {
    if (input.loadCellG == null) return 'no load-cell reading, cannot confirm a portafilter is in place';
    if (input.loadCellG < input.minPortafilterG) return 'no portafilter detected on the load cell';
  }
  if (input.nowHour < 5 || input.nowHour >= 11) return 'outside the morning window (05:00 to 11:00)';
  return null;
}

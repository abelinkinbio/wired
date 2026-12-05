/**
 * Bindings come from worker-configuration.d.ts (`npm run types`).
 * A grind as the bridge reports it. One preset: dose, time, setting, decaf, success, timestamps.
 */
export interface GrindIn {
  id: string;
  source: 'local-wss' | 'sync-cloud' | 'local-db' | 'manual' | 'backfill';
  endedAt: number;
  startedAt?: number;
  successful?: boolean;
  doseMg?: number;
  doseTargetMg?: number;
  grindMs?: number;
  grindTargetMs?: number;
  /** Burr gap in 0.1 µm (grinder field `ddValueDum`). This is the grind setting. */
  ddDum?: number;
  ddTargetUm?: number;
  motorTempC?: number;
  cloudUuid?: string;
  /** Hopper label. Optional. There is no recipe-slot or drinker map. */
  beanId?: string;
  /** Hopper flag. Decaf stays out of the status pill and estimates 0 mg caffeine. */
  decaf?: boolean;
  raw?: unknown;
}

export type GrindMessage = { kind: 'grind'; grind: GrindIn };

export interface GrindRow extends GrindIn {
  tz: string;
  localDate: string;
  localHour: number;
  quarter: string;
  isDecaf: boolean;
  countsAsCoffee: boolean;
  caffeineMgEst: number;
}

export interface PublicStatus {
  caffeinated: boolean;
  windowMinutes: number;
  lastCoffeeAt: number | null;
  expiresAt: number | null;
  grindsToday: number;
  grinderState: 'idle' | 'grinding' | 'unknown';
  bridgeOnline: boolean;
  updatedAt: number;
}

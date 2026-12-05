-- D1 schema for is-abe-caffeinated.
-- One preset, one hopper. No recipe-slot or drinker mapping.
-- Local files only until Abe applies them to a real database.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS grinds (
  id               TEXT PRIMARY KEY,
  cloud_uuid       TEXT,
  ts               INTEGER NOT NULL,            -- unix ms UTC, grind end
  started_ts       INTEGER,
  tz               TEXT NOT NULL DEFAULT 'Europe/Lisbon',
  local_date       TEXT NOT NULL,               -- YYYY-MM-DD in Europe/Lisbon
  local_hour       INTEGER NOT NULL,
  quarter          TEXT NOT NULL,               -- e.g. 2026-Q4
  source           TEXT NOT NULL CHECK (source IN ('local-wss','sync-cloud','local-db','manual','backfill')),

  is_decaf         INTEGER NOT NULL DEFAULT 0,  -- hopper flag, not a grinder sensor
  counts_as_coffee INTEGER NOT NULL DEFAULT 1,  -- 0 for a purge or a failed grind
  bean_id          TEXT,
  successful       INTEGER,

  dose_mg          INTEGER,
  dose_target_mg   INTEGER,
  grind_ms         INTEGER,
  grind_target_ms  INTEGER,
  dd_dum           INTEGER,                     -- burr setting, 0.1 µm (ddValueDum)
  dd_target_um     INTEGER,
  motor_temp_c     REAL,

  caffeine_mg_est  REAL,                        -- rough estimate; 0 for decaf
  raw_json         TEXT,
  created_at       INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

CREATE INDEX IF NOT EXISTS idx_grinds_date    ON grinds (local_date);
CREATE INDEX IF NOT EXISTS idx_grinds_ts      ON grinds (ts);
CREATE INDEX IF NOT EXISTS idx_grinds_quarter ON grinds (quarter);

CREATE TABLE IF NOT EXISTS beans (
  id          TEXT PRIMARY KEY,
  roaster     TEXT,
  name        TEXT,
  is_decaf    INTEGER NOT NULL DEFAULT 0,
  roast_date  TEXT,
  opened_on   TEXT,
  finished_on TEXT,
  bag_g       INTEGER,
  notes       TEXT
);

CREATE TABLE IF NOT EXISTS grinder_events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      INTEGER NOT NULL,
  kind    TEXT NOT NULL,
  detail  TEXT
);
CREATE INDEX IF NOT EXISTS idx_gevents_ts ON grinder_events (ts);

-- Audit rows for the remote-start state machine. The machine ships switched off.
CREATE TABLE IF NOT EXISTS commands (
  id         TEXT PRIMARY KEY,
  ts         INTEGER NOT NULL,
  action     TEXT NOT NULL,
  stage      TEXT NOT NULL,
  mode       TEXT NOT NULL,
  actor      TEXT,
  detail     TEXT
);

-- Heatmap: every real coffee, decaf included. The status pill ignores decaf.
CREATE VIEW IF NOT EXISTS v_daily AS
SELECT local_date,
       COUNT(*) AS coffees,
       SUM(CASE WHEN is_decaf = 0 THEN 1 ELSE 0 END) AS regular,
       SUM(is_decaf) AS decaf,
       ROUND(SUM(dose_mg) / 1000.0, 1) AS grams,
       ROUND(SUM(caffeine_mg_est), 0) AS caffeine_mg_est
FROM grinds
WHERE counts_as_coffee = 1
GROUP BY local_date;

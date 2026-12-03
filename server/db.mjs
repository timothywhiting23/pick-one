/**
 * Persistence. One SQLite file, no ORM, no native build step.
 *
 * Only COMPLETED tournaments ever reach this module: an in-progress bracket lives in
 * server memory and is thrown away if the player walks off. That is what makes
 * "incomplete tournaments never affect community statistics" a structural guarantee
 * instead of a WHERE clause.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tournaments (
  id            TEXT PRIMARY KEY,
  player        TEXT NOT NULL,
  category_id   TEXT NOT NULL,
  category_name TEXT NOT NULL,
  item_count    INTEGER NOT NULL,
  matchup_count INTEGER NOT NULL,
  bracket_json  TEXT NOT NULL,
  picks_json    TEXT NOT NULL,
  champion_id   TEXT NOT NULL,
  champion_name TEXT NOT NULL,
  champion_logo TEXT,
  completed_at  TEXT NOT NULL,
  result_token  TEXT NOT NULL,
  request_key   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS tournaments_request_key
  ON tournaments(request_key) WHERE request_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS tournaments_category ON tournaments(category_id, completed_at);

-- One row per played head-to-head. The runner-up is stored explicitly so a
-- historical result stays readable even if the category config changes later.
CREATE TABLE IF NOT EXISTS matchups (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  category_id   TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  round         INTEGER NOT NULL,
  round_label   TEXT NOT NULL,
  winner_id     TEXT NOT NULL,
  winner_name   TEXT NOT NULL,
  loser_id      TEXT NOT NULL,
  loser_name    TEXT NOT NULL,
  UNIQUE (tournament_id, seq)
);
CREATE INDEX IF NOT EXISTS matchups_category ON matchups(category_id);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', '1')").run();
  return db;
}

/**
 * Write a finished tournament. Idempotent: the unique key on (id) plus the
 * explicit transaction means a retried submission (double-tap on the final pick,
 * a resend after a flaky network) contributes exactly once.
 * @returns {boolean} true when this call inserted the tournament
 */
export function saveTournament(db, t) {
  const insertTournament = db.prepare(`
    INSERT OR IGNORE INTO tournaments
      (id, player, category_id, category_name, item_count, matchup_count,
       bracket_json, picks_json, champion_id, champion_name, champion_logo,
       completed_at, result_token, request_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMatchup = db.prepare(`
    INSERT OR IGNORE INTO matchups
      (tournament_id, category_id, seq, round, round_label,
       winner_id, winner_name, loser_id, loser_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    const result = insertTournament.run(
      t.id,
      t.player,
      t.categoryId,
      t.categoryName,
      t.itemCount,
      t.matchupCount,
      JSON.stringify(t.bracket),
      JSON.stringify(t.matchups),
      t.champion.id,
      t.champion.name,
      t.champion.logo || null,
      t.completedAt,
      t.resultToken,
      t.requestKey || null,
    );
    if (Number(result.changes) === 0) {
      db.exec('COMMIT');
      return false;
    }
    for (const m of t.matchups) {
      insertMatchup.run(
        t.id,
        t.categoryId,
        m.seq,
        m.round,
        m.roundLabel,
        m.winner.id,
        m.winner.name,
        m.loser.id,
        m.loser.name,
      );
    }
    db.exec('COMMIT');
    return true;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getTournament(db, id) {
  const row = db.prepare('SELECT * FROM tournaments WHERE id = ?').get(id);
  return row ? { ...row } : null;
}

export function countTournaments(db, categoryId = null) {
  const row = categoryId
    ? db.prepare('SELECT COUNT(*) AS n FROM tournaments WHERE category_id = ?').get(categoryId)
    : db.prepare('SELECT COUNT(*) AS n FROM tournaments').get();
  return Number(row.n);
}

export function getMatchups(db, categoryId) {
  return db
    .prepare('SELECT winner_id, loser_id FROM matchups WHERE category_id = ? ORDER BY id')
    .all(categoryId)
    .map((r) => ({ ...r }));
}

export function getChampionCounts(db, categoryId) {
  const out = new Map();
  const rows = db
    .prepare('SELECT champion_id, COUNT(*) AS n FROM tournaments WHERE category_id = ? GROUP BY champion_id')
    .all(categoryId);
  for (const r of rows) out.set(r.champion_id, Number(r.n));
  return out;
}

export function getPlayerTournaments(db, player, limit = 10) {
  return db
    .prepare(
      `SELECT id, category_id, champion_name, completed_at
         FROM tournaments WHERE lower(player) = lower(?) ORDER BY completed_at DESC LIMIT ?`,
    )
    .all(player, limit)
    .map((r) => ({ ...r }));
}

export function getRecentTournaments(db, categoryId, limit = 20) {
  return db
    .prepare(
      `SELECT id, player, champion_id, champion_name, champion_logo, completed_at
         FROM tournaments WHERE category_id = ? ORDER BY completed_at DESC LIMIT ?`,
    )
    .all(categoryId, limit)
    .map((r) => ({ ...r }));
}

/** Stamp used to decide when a cached ranking is stale. */
export function rankingsStamp(db, categoryId) {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS n, COALESCE(MAX(completed_at), '') AS last FROM tournaments WHERE category_id = ?",
    )
    .get(categoryId);
  return `${Number(row.n)}:${row.last}`;
}

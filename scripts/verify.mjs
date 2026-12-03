#!/usr/bin/env node
/**
 * The gate: `npm run verify`.
 *
 * Spawns the real server against a throwaway database, drives complete tournaments
 * through the public HTTP API, then re-derives the headline numbers from the SQLite
 * file with **python3** (a different implementation of the same arithmetic) so a
 * bug in the app's aggregation cannot pass by agreeing with itself.
 *
 * Prints ALL CHECKS PASSED — N passed, 0 failed and exits non-zero on the first
 * failure. Run it after every edit.
 */
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';

import { computeRatings } from '../server/rankings.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.VERIFY_PORT || 8976);
const BASE = `http://127.0.0.1:${PORT}`;
const DB = join(tmpdir(), `pick-one-verify-${Date.now()}.db`);

let passed = 0;
const failures = [];

function step(label, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${label}`);
  } catch (err) {
    failures.push(`${label}: ${err.message}`);
    console.log(`  ✗ ${label}\n      ${err.message}`);
  }
}

function eq(actual, expected, label = 'value') {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function ok(cond, label = 'condition') {
  if (!cond) throw new Error(`${label} did not hold`);
}
function near(actual, expected, tolerance, label = 'value') {
  if (Math.abs(actual - expected) > tolerance) {
    throw new Error(`${label}: expected ~${expected} (±${tolerance}), got ${actual}`);
  }
}

const post = async (path, body) => {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const get = async (path) => {
  const res = await fetch(BASE + path);
  const text = await res.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, text };
};

async function waitForHealth(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('server never answered /api/health');
}

async function playToEnd(game, choose) {
  let state = game;
  let guard = 0;
  while (guard++ < 1000) {
    const cur = state.current;
    if (!cur) throw new Error('live tournament with no current matchup');
    const winner = choose(cur);
    const res = await post(`/api/play/${state.id}/pick`, { seq: cur.seq, winner: winner.id });
    eq(res.status, 200, `pick response for seq ${cur.seq}`);
    if (res.body.complete) return res.body;
    state = res.body;
  }
  throw new Error('tournament never finished');
}

const pickB = (cur) => cur.b;
const pickA = (cur) => cur.a;
const pickAlternate = (cur) => (cur.seq % 2 ? cur.a : cur.b);

/** Re-derive counts straight from the SQLite file, using python3. */
function pythonExport(categoryId) {
  const code = `
import sqlite3, sys, json
db = sqlite3.connect(sys.argv[1])
cat = sys.argv[2]
rows = db.execute("select winner_id, loser_id from matchups where category_id = ?", (cat,)).fetchall()
tournaments = db.execute("select count(*) from tournaments where category_id = ?", (cat,)).fetchone()[0]
wins, games = {}, {}
for w, l in rows:
    wins[w] = wins.get(w, 0) + 1
    games[w] = games.get(w, 0) + 1
    games[l] = games.get(l, 0) + 1
champs = {}
for (cid,) in db.execute("select champion_id from tournaments where category_id = ?", (cat,)).fetchall():
    champs[cid] = champs.get(cid, 0) + 1
print(json.dumps({"tournaments": tournaments, "matchups": len(rows), "wins": wins, "games": games, "champs": champs}))
`;
  const out = spawnSync('python3', ['-c', code, DB, categoryId], { encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`python3 export failed: ${out.stderr}`);
  return JSON.parse(out.stdout);
}

async function main() {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PICKONE_DB: DB, PICKONE_PORT: String(PORT), PICKONE_LOG: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d;
  });

  const cleanup = () => {
    child.kill('SIGTERM');
    for (const s of ['', '-wal', '-shm']) {
      try {
        rmSync(DB + s);
      } catch {
        /* ignore */
      }
    }
  };

  try {
    await waitForHealth();
    console.log('\nPick One — verification gate\n');

    const cats = await get('/api/categories');
    step('five categories served', () => {
      eq(cats.status, 200, 'status');
      eq(cats.body.categories.length, 5, 'category count');
      const sizes = Object.fromEntries(cats.body.categories.map((c) => [c.id, c.count]));
      eq(sizes['fast-food'], 32, 'fast food size');
      eq(sizes.soda, 32, 'soda size');
      eq(sizes.streaming, 16, 'streaming size');
      eq(sizes.airlines, 16, 'airlines size');
      eq(sizes.universities, 67, 'universities size');
      eq(
        cats.body.categories.find((c) => c.id === 'universities').question,
        'Which university do you like more?',
        'university question',
      );
    });

    step('no community data on the public category list', () => {
      ok(cats.body.categories.every((c) => !('items' in c)), 'category list leaked items');
      ok(cats.body.categories.every((c) => !('leader' in c)), 'category list leaked a leader');
    });

    const shell = await get('/');
    step('app shell is served', () => {
      eq(shell.status, 200, 'status');
      ok(shell.text.includes('Pick One'), 'title missing from the shell');
      ok(shell.text.includes('/app.js'), 'app script missing from the shell');
    });

    const locked = await get('/api/categories/fast-food/community');
    step('rankings locked before finishing', () => {
      eq(locked.body.locked, true, 'locked flag');
      ok(!locked.body.community, 'community table returned to an unfinished player');
    });

    // ---------------------------------------------------------------- tournaments
    const fast = (await post('/api/play', { player: 'Verify Bot', categoryId: 'fast-food' })).body;
    step('32-item tournament starts with 31 matchups', () => {
      eq(fast.totalMatchups, 31, 'total matchups');
      eq(fast.played, 0, 'matchups played');
      ok(fast.current.a.id !== fast.current.b.id, 'matchup offered the same item twice');
    });

    const badPick = await post(`/api/play/${fast.id}/pick`, { seq: fast.current.seq, winner: 'ghost-item' });
    step('a winner outside the matchup is rejected', () => {
      eq(badPick.status, 400, 'status');
      eq(badPick.body.code, 'invalid_winner', 'code');
      const count = pythonExport('fast-food');
      eq(count.matchups, 0, 'a rejected pick must not be recorded');
    });

    const fastDone = await playToEnd(fast, pickB);
    step('32-item tournament completes with 31 recorded matchups', () => {
      eq(fastDone.complete, true, 'complete flag');
      eq(fastDone.tournament.matchups.length, 31, 'matchup rows returned');
      eq(fastDone.tournament.matchupCount, 31, 'matchupCount');
      eq(fastDone.tournament.matchups.at(-1).winner.id, fastDone.tournament.champion.id, 'final winner is champion');
      eq(fastDone.tournament.matchups.at(-1).roundLabel, 'Final', 'last round label');
      ok(fastDone.token && fastDone.token.length === 32, 'result token');
    });

    const streaming = (await post('/api/play', { player: 'Verify Bot', categoryId: 'streaming' })).body;
    const streamingDone = await playToEnd(streaming, pickA);
    step('16-item tournament completes with 15 matchups', () => {
      eq(streamingDone.tournament.matchups.length, 15, 'matchup rows');
      eq(streamingDone.community.tournaments, 1, 'community tournaments');
    });

    const uni = (await post('/api/play', { player: 'Verify Bot', categoryId: 'universities' })).body;
    step('67-item tournament pads with 61 byes and 66 matchups', () => {
      eq(uni.totalMatchups, 66, 'total matchups');
      eq(uni.bracket.byes, 61, 'byes');
      eq(uni.bracket.rounds[0].matches.filter((m) => !m.isBye).length, 3, 'play-in matchups');
    });
    const uniDone = await playToEnd(uni, pickAlternate);
    step('67-item tournament completes with 66 unique matchups', () => {
      eq(uniDone.tournament.matchups.length, 66, 'matchup rows');
      eq(new Set(uniDone.tournament.matchups.map((m) => m.seq)).size, 66, 'duplicate seq numbers');
      ok(uniDone.community.items.length === 67, 'community should rank all 67 schools');
    });

    // Abandoned bracket: started, one pick, never finished.
    const before = (await get('/api/health')).body.tournaments;
    const abandoned = (await post('/api/play', { player: 'Quitter', categoryId: 'soda' })).body;
    await post(`/api/play/${abandoned.id}/pick`, { seq: abandoned.current.seq, winner: abandoned.current.a.id });
    await post('/api/play', { player: 'Quitter', categoryId: 'airlines' });
    const after = (await get('/api/health')).body.tournaments;
    step('incomplete brackets never reach the database', () => {
      eq(after, before, 'tournament count after abandoning two brackets');
      const soda = pythonExport('soda');
      eq(soda.tournaments, 0, 'soda tournaments recorded');
      eq(soda.matchups, 0, 'soda matchups recorded');
    });

    // ------------------------------------------------------------ cross-language
    const exported = pythonExport('fast-food');
    const community = (await get(`/api/categories/fast-food/community?token=${fastDone.token}`)).body.community;
    step('python3 recount agrees with the API (wins, games, champions)', () => {
      eq(community.tournaments, exported.tournaments, 'tournament count');
      eq(community.matchups, exported.matchups, 'matchup count');
      for (const row of community.items) {
        const appearances = exported.games[row.id] || 0;
        const wins = exported.wins[row.id] || 0;
        eq(row.wins, wins, `wins for ${row.id}`);
        eq(row.losses, appearances - wins, `losses for ${row.id}`);
        eq(row.games, appearances, `appearances for ${row.id}`);
        eq(row.championships, exported.champs[row.id] || 0, `titles for ${row.id}`);
      }
    });

    step('every matchup contributes exactly two appearances', () => {
      const games = community.items.reduce((sum, r) => sum + r.games, 0);
      eq(games, exported.matchups * 2, 'total appearances');
      const totalWins = community.items.reduce((sum, r) => sum + r.wins, 0);
      eq(totalWins, exported.matchups, 'total wins');
    });

    step('ratings are centred and finite', () => {
      const mean = community.items.reduce((s, r) => s + r.rating, 0) / community.items.length;
      near(mean, 1500, 2, 'mean rating');
      ok(community.items.every((r) => Number.isFinite(r.rating)), 'non-finite rating');
      ok(community.items.every((r) => Number.isInteger(r.rank)), 'non-integer rank');
    });

    step('rankings are byte-identical when the rows are read in reverse order', () => {
      const db = new DatabaseSync(DB, { readOnly: true });
      const rows = db.prepare('SELECT winner_id, loser_id FROM matchups WHERE category_id = ? ORDER BY id').all('fast-food');
      db.close();
      const ids = community.items.map((r) => r.id);
      const forward = computeRatings(ids, rows);
      const backward = computeRatings(ids, [...rows].reverse());
      const shuffled = computeRatings(ids, [...rows].sort(() => 0.5 - Math.random()));
      for (const id of ids) {
        eq(backward.get(id).rating, forward.get(id).rating, `rating for ${id} (reversed)`);
        eq(shuffled.get(id).rating, forward.get(id).rating, `rating for ${id} (shuffled)`);
      }
    });

    const shared = await get(`/api/results/${fastDone.tournament.id}`);
    step('a shared result link hides community rankings', () => {
      eq(shared.status, 200, 'status');
      eq(shared.body.community, null, 'community leaked to a shared link');
      eq(shared.body.tournament.matchups.length, 31, 'shared matchup list');
    });

    const own = await get(`/api/results/${fastDone.tournament.id}?token=${fastDone.token}`);
    step('the finisher sees community rankings on their own result', () => {
      ok(own.body.community, 'community missing for the finisher');
      eq(own.body.community.items.length, 32, 'ranked items');
    });

    // Retried final pick must not create a second tournament.
    const retry = await post(`/api/play/${fast.id}/pick`, { seq: 31, winner: fastDone.tournament.champion.id });
    const afterRetry = (await get('/api/health')).body.tournaments;
    step('a retried final pick is recorded exactly once', () => {
      eq(retry.status, 200, 'retry status');
      eq(retry.body.tournament.id, fastDone.tournament.id, 'retry returned a different tournament');
      eq(afterRetry, before, 'tournament count after retry');
    });

    step('ownership of the record is idempotent at the database layer', () => {
      const db = new DatabaseSync(DB, { readOnly: true });
      const n = db.prepare('SELECT COUNT(*) AS n FROM tournaments WHERE id = ?').get(fastDone.tournament.id).n;
      const m = db.prepare('SELECT COUNT(*) AS n FROM matchups WHERE tournament_id = ?').get(fastDone.tournament.id).n;
      db.close();
      eq(Number(n), 1, 'duplicate tournament row');
      eq(Number(m), 31, 'duplicate matchup rows');
    });

    const replay = (await post('/api/play', { player: 'Verify Bot', categoryId: 'fast-food' })).body;
    const replayDone = await playToEnd(replay, pickA);
    step('replaying a category is unlimited and counted separately', () => {
      eq(replayDone.community.tournaments, 2, 'tournament count after replay');
      eq(replayDone.community.matchups, 62, 'matchup count after replay');
      const titles = replayDone.community.items.reduce((s, r) => s + r.championships, 0);
      eq(titles, 2, 'championship tally');
    });

    const badCat = await post('/api/play', { player: 'X', categoryId: 'bogus' });
    const missing = await get('/api/results/00000000-0000-4000-8000-000000000000');
    step('bad input is rejected cleanly', () => {
      eq(badCat.status, 404, 'unknown category status');
      eq(missing.status, 404, 'unknown result status');
    });

    const noName = await post('/api/play', { player: '', categoryId: 'soda' });
    step('a tournament cannot start without a name', () => {
      eq(noName.status, 400, 'status');
      eq(noName.body.code, 'invalid_player', 'code');
    });
  } finally {
    cleanup();
  }

  console.log('');
  if (failures.length) {
    console.log(`FAILED — ${passed} passed, ${failures.length} failed`);
    for (const f of failures) console.log(`  · ${f}`);
    if (stderr.trim()) console.log(`\nserver stderr:\n${stderr.trim()}`);
    process.exit(1);
  }
  console.log(`ALL CHECKS PASSED — ${passed} passed, 0 failed`);
}

main().catch((err) => {
  console.error('verify crashed:', err);
  process.exit(1);
});

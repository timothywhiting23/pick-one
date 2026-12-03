/**
 * End-to-end API tests: spawn the real server against a throwaway database and
 * drive complete tournaments through HTTP, exactly as the browser does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8975;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = join(tmpdir(), `pick-one-test-${Date.now()}.db`);
let child;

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
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

async function waitForHealth(timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('server did not become healthy');
}

/**
 * Play a bracket to the end. `choose` picks a side deterministically.
 * Returns the completion payload.
 */
async function playToEnd(game, choose = (cur) => cur.b) {
  let state = game;
  let guard = 0;
  while (guard++ < 500) {
    const cur = state.current;
    assert.ok(cur, 'a live tournament must have a current matchup');
    const winner = choose(cur);
    const res = await post(`/api/play/${state.id}/pick`, { seq: cur.seq, winner: winner.id });
    assert.equal(res.status, 200, `pick failed: ${JSON.stringify(res.body)}`);
    if (res.body.complete) return res.body;
    assert.ok(res.body.played > state.played, 'progress did not advance');
    state = res.body;
  }
  throw new Error('tournament never finished');
}

test.before(async () => {
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PICKONE_DB: DB, PICKONE_PORT: String(PORT), PICKONE_LOG: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  await waitForHealth();
});

test.after(() => {
  child?.kill('SIGTERM');
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      rmSync(DB + suffix);
    } catch {
      /* ignore */
    }
  }
});

test('all five categories are served with the right sizes', async () => {
  const { status, body } = await get('/api/categories');
  assert.equal(status, 200);
  const byId = Object.fromEntries(body.categories.map((c) => [c.id, c]));
  assert.deepEqual(Object.keys(byId).sort(), ['airlines', 'fast-food', 'soda', 'streaming', 'universities']);
  assert.equal(byId['fast-food'].count, 32);
  assert.equal(byId.soda.count, 32);
  assert.equal(byId.streaming.count, 16);
  assert.equal(byId.airlines.count, 16);
  assert.equal(byId.universities.count, 67);
  assert.equal(byId.universities.question, 'Which university do you like more?');
  // Matchup counts are n-1 for every bracket shape.
  assert.equal(byId['fast-food'].matchups, 31);
  assert.equal(byId.universities.matchups, 66);
  // No community data leaks through the category list.
  assert.ok(body.categories.every((c) => !('items' in c) && !('leader' in c)));
});

test('a tournament requires a name and a real category', async () => {
  const noName = await post('/api/play', { player: '   ', categoryId: 'soda' });
  assert.equal(noName.status, 400);
  assert.equal(noName.body.code, 'invalid_player');

  const badCat = await post('/api/play', { player: 'Tim', categoryId: 'nope' });
  assert.equal(badCat.status, 404);
  assert.equal(badCat.body.code, 'unknown_category');

  const longName = await post('/api/play', { player: 'x'.repeat(80), categoryId: 'soda' });
  assert.equal(longName.status, 201, 'a long name is trimmed rather than rejected');
});

test('a 32-item tournament plays through all 31 matchups', async () => {
  const started = await post('/api/play', { player: 'Test Player', categoryId: 'fast-food' });
  assert.equal(started.status, 201);
  const game = started.body;
  assert.equal(game.totalMatchups, 31);
  assert.equal(game.played, 0);
  assert.equal(game.bracket.rounds.length, 5);
  assert.ok(game.current.a.id !== game.current.b.id, 'a matchup must offer two different items');

  // Wrong winner is refused, and nothing is recorded.
  const bad = await post(`/api/play/${game.id}/pick`, { seq: game.current.seq, winner: 'not-an-item' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'invalid_winner');

  // Out-of-order picks are refused.
  const later = game.bracket.rounds[0].matches.find((m) => m.seq === 5);
  const outOfOrder = await post(`/api/play/${game.id}/pick`, { seq: later.seq, winner: later.a.id });
  assert.equal(outOfOrder.status, 400);
  assert.equal(outOfOrder.body.code, 'out_of_order');

  const done = await playToEnd(game);
  assert.equal(done.complete, true);
  assert.equal(done.tournament.matchupCount, 31);
  assert.equal(done.tournament.matchups.length, 31);
  assert.equal(done.tournament.matchups.at(-1).winner.id, done.tournament.champion.id);
  assert.ok(done.token);
  assert.equal(done.community.tournaments, 1);
  assert.equal(done.community.matchups, 31);
  assert.equal(done.community.items.length, 32);

  // A retried final pick returns the same result and does not double-record.
  const retry = await post(`/api/play/${game.id}/pick`, {
    seq: 31,
    winner: done.tournament.champion.id,
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.tournament.id, done.tournament.id);
  const health = await get('/api/health');
  assert.equal(health.body.tournaments, 1, 'a retried submission must not create a second tournament');

  // Remember it for the later ranking assertions.
  globalThis.__first = done;
});

test('incomplete brackets never reach the database', async () => {
  const before = (await get('/api/health')).body.tournaments;
  const a = (await post('/api/play', { player: 'Quitter', categoryId: 'airlines' })).body;
  await post(`/api/play/${a.id}/pick`, { seq: a.current.seq, winner: a.current.a.id });
  const b = (await post('/api/play', { player: 'Switcher', categoryId: 'soda' })).body;
  // Switching category abandons the first bracket; neither is finished.
  const c = (await post('/api/play', { player: 'Switcher', categoryId: 'fast-food' })).body;
  const after = (await get('/api/health')).body.tournaments;
  assert.equal(after, before, 'abandoned brackets must not appear in the database');
  assert.ok(b.id !== c.id);
});

test('results are shareable without leaking community rankings', async () => {
  const { tournament, token } = globalThis.__first;

  const shared = await get(`/api/results/${tournament.id}`);
  assert.equal(shared.status, 200);
  assert.equal(shared.body.tournament.champion.name, tournament.champion.name);
  assert.equal(shared.body.tournament.matchups.length, 31);
  assert.equal(shared.body.community, null, 'a shared link must not expose community rankings');

  const owner = await get(`/api/results/${tournament.id}?token=${token}`);
  assert.ok(owner.body.community, 'the player who finished can see the community table');

  const missing = await get('/api/results/00000000-0000-4000-8000-000000000000');
  assert.equal(missing.status, 404);
});

test('the community table is locked until you finish that category', async () => {
  const locked = await get('/api/categories/fast-food/community');
  assert.equal(locked.body.locked, true);
  assert.ok(!('community' in locked.body) || locked.body.community === undefined);
  assert.equal(typeof locked.body.tournaments, 'number');

  const token = globalThis.__first.token;
  const unlocked = await get(`/api/categories/fast-food/community?token=${token}`);
  assert.equal(unlocked.body.locked, false);
  assert.equal(unlocked.body.community.items.length, 32);
  assert.equal(unlocked.body.community.tournaments, 1);

  // A token for another category does not unlock this one.
  const wrong = await get(`/api/categories/soda/community?token=${token}`);
  assert.equal(wrong.body.locked, true);
});

test('rankings accumulate across tournaments and stay deterministic', async () => {
  const second = await post('/api/play', { player: 'Second Player', categoryId: 'fast-food' });
  const done = await playToEnd(second.body, (cur) => cur.a);

  assert.equal(done.community.tournaments, 2);
  assert.equal(done.community.matchups, 62);
  const rows = done.community.items;
  assert.equal(rows.length, 32);
  assert.equal(rows[0].rank, 1);
  assert.ok(rows.every((r) => Number.isFinite(r.rating)));
  assert.ok(rows.every((r) => r.games === r.wins + r.losses));
  // Ranks are dense from 1..32 and sorted by rating.
  assert.deepEqual(rows.map((r) => r.rank), Array.from({ length: 32 }, (_, i) => i + 1));
  for (let i = 1; i < rows.length; i += 1) assert.ok(rows[i - 1].rating >= rows[i].rating);

  // The same data read again gives byte-identical ratings.
  const again = await get(`/api/categories/fast-food/community?token=${done.token}`);
  assert.deepEqual(
    again.body.community.items.map((r) => [r.id, r.rating]),
    rows.map((r) => [r.id, r.rating]),
  );

  globalThis.__second = done;
});

test('a 67-item category completes with byes and 66 matchups', async () => {
  const started = await post('/api/play', { player: 'School Fan', categoryId: 'universities' });
  assert.equal(started.status, 201);
  const game = started.body;
  assert.equal(game.totalMatchups, 66);
  assert.equal(game.bracket.byes, 61);
  const playIn = game.bracket.rounds[0].matches.filter((m) => !m.isBye);
  assert.equal(playIn.length, 3, '67 items means 3 play-in matchups and 61 byes');

  const done = await playToEnd(game, (cur) => cur.a);
  assert.equal(done.tournament.matchups.length, 66);
  assert.equal(new Set(done.tournament.matchups.map((m) => m.seq)).size, 66);
  assert.equal(done.community.tournaments, 1);
  assert.equal(done.community.items.length, 67);
  // Every school's first-round bye still shows up as a real championship path.
  const champPath = done.tournament.matchups.filter((m) => m.winner.id === done.tournament.champion.id);
  assert.ok(champPath.length >= 6);
});

test('unknown routes and bad methods are handled', async () => {
  assert.equal((await get('/api/nope')).status, 404);
  const badJson = await fetch(`${BASE}/api/play`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{oops',
  });
  assert.equal(badJson.status, 400);
  // The app shell is served for client-side routes.
  const shell = await get('/r/anything');
  assert.equal(shell.status, 200);
});

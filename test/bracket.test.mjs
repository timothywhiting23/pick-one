import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildBracket,
  applyPick,
  currentMatch,
  champion,
  countPlayed,
  nextPowerOfTwo,
  roundLabel,
  playedMatchups,
  PickError,
} from '../server/bracket.mjs';

const items = (n) => Array.from({ length: n }, (_, i) => ({ id: `item-${i + 1}`, name: `Item ${i + 1}` }));

/** Deterministic rng so a bracket is reproducible in tests. */
function seeded(seed = 1) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function playAll(bracket, choose) {
  for (let guard = 0; guard < 10_000; guard += 1) {
    const match = currentMatch(bracket);
    if (!match) return;
    applyPick(bracket, match.seq, choose(match));
  }
  throw new Error('tournament never finished');
}

test('nextPowerOfTwo', () => {
  assert.equal(nextPowerOfTwo(2), 2);
  assert.equal(nextPowerOfTwo(3), 4);
  assert.equal(nextPowerOfTwo(8), 8);
  assert.equal(nextPowerOfTwo(9), 16);
  assert.equal(nextPowerOfTwo(67), 128);
});

for (const n of [8, 16, 32]) {
  test(`${n}-item bracket has ${n - 1} matchups and no byes`, () => {
    const bracket = buildBracket(items(n), seeded(n));
    assert.equal(bracket.size, n);
    assert.equal(bracket.byes, 0);
    assert.equal(bracket.totalMatchups, n - 1);
    assert.equal(bracket.rounds.length, Math.log2(n));
    assert.equal(bracket.rounds[0].length, n / 2);
    assert.equal(bracket.rounds.at(-1).length, 1);
    assert.ok(bracket.rounds.every((r) => r.every((m) => !m.isBye)));
  });
}

test('round labels read like a real bracket', () => {
  const bracket = buildBracket(items(32), seeded(3));
  assert.equal(roundLabel(bracket, 0), 'Round of 32');
  assert.equal(roundLabel(bracket, 2), 'Quarterfinals');
  assert.equal(roundLabel(bracket, 3), 'Semifinals');
  assert.equal(roundLabel(bracket, 4), 'Final');
});

test('every item appears exactly once in round one', () => {
  for (const n of [8, 16, 32, 67]) {
    const bracket = buildBracket(items(n), seeded(n));
    const seen = [];
    for (const m of bracket.rounds[0]) {
      if (m.a) seen.push(m.a.id);
      if (m.b) seen.push(m.b.id);
    }
    assert.equal(seen.length, n, `n=${n}`);
    assert.equal(new Set(seen).size, n, `n=${n} has duplicates`);
  }
});

test('non-power-of-two sizes get the right number of byes', () => {
  for (const n of [3, 5, 6, 7, 9, 12, 67]) {
    const bracket = buildBracket(items(n), seeded(n));
    const expectedSize = nextPowerOfTwo(n);
    assert.equal(bracket.size, expectedSize, `n=${n}`);
    assert.equal(bracket.byes, expectedSize - n, `n=${n}`);
    assert.equal(bracket.totalMatchups, n - 1, `n=${n}: a bracket has n-1 real matchups`);
    const byeCount = bracket.rounds[0].filter((m) => m.isBye).length;
    assert.equal(byeCount, expectedSize - n, `n=${n} bye count`);
  }
});

test('a bye never faces another bye, and byes only exist in round one', () => {
  for (const n of [3, 5, 9, 17, 33, 67]) {
    const bracket = buildBracket(items(n), seeded(n + 100));
    for (const m of bracket.rounds[0]) {
      assert.ok(!(m.a === null && m.b === null), `n=${n} has an empty first-round pairing`);
      if (m.isBye) assert.ok(m.a && !m.b, 'a bye holds exactly one item');
    }
    for (let r = 1; r < bracket.rounds.length; r += 1) {
      for (const m of bracket.rounds[r]) {
        assert.equal(m.isBye, false, `n=${n} round ${r} has a bye`);
        // Slots fill in as the feeding matchups are played; a deep round can be
        // entirely empty before play, which is why only byes are asserted here.
      }
    }
  }
});

test('67 items → 3 play-in matches, 61 byes, 66 matchups', () => {
  const bracket = buildBracket(items(67), seeded(67));
  const playIn = bracket.rounds[0].filter((m) => !m.isBye);
  assert.equal(playIn.length, 3);
  assert.equal(bracket.byes, 61);
  assert.equal(bracket.totalMatchups, 66);
  assert.equal(roundLabel(bracket, 0), 'Play-in');
  assert.equal(roundLabel(bracket, 1), 'Round of 64');
});

test('pairings are randomised, and a seeded rng is reproducible', () => {
  const a = buildBracket(items(32), seeded(1));
  const b = buildBracket(items(32), seeded(2));
  const spoken = (br) => br.rounds[0].map((m) => `${m.a.id}|${m.b ? m.b.id : 'bye'}`).join(',');
  assert.notEqual(spoken(a), spoken(b), 'two shuffles produced identical pairings');

  const c = buildBracket(items(32), seeded(1));
  assert.equal(spoken(a), spoken(c), 'the same seed must produce the same bracket');

  // Bye positions are randomised too, not always at the top of the bracket.
  const byPattern = new Set();
  for (let s = 1; s <= 12; s += 1) {
    const br = buildBracket(items(12), seeded(s));
    byPattern.add(br.rounds[0].map((m) => (m.isBye ? 'B' : 'M')).join(''));
  }
  assert.ok(byPattern.size > 1, 'bye placement never varies');
});

test('the winner advances into the correct parent slot', () => {
  const bracket = buildBracket(items(8), seeded(9));
  const first = bracket.rounds[0][0];
  applyPick(bracket, first.seq, first.a.id);
  assert.equal(bracket.rounds[1][0].a.id, first.a.id);
  const second = bracket.rounds[0][1];
  applyPick(bracket, second.seq, second.b.id);
  assert.equal(bracket.rounds[1][0].b.id, second.b.id);
  // The next matchup is still in round one: the other half is undecided.
  assert.equal(currentMatch(bracket).round, 0);

  applyPick(bracket, bracket.rounds[0][2].seq, bracket.rounds[0][2].a.id);
  applyPick(bracket, bracket.rounds[0][3].seq, bracket.rounds[0][3].a.id);
  assert.equal(currentMatch(bracket).round, 1);
  assert.ok(bracket.rounds[1].every((m) => m.a && m.b), 'round two should be fully populated');
});

test('picks are validated: winner must be in the matchup, and order is enforced', () => {
  const bracket = buildBracket(items(8), seeded(4));
  const earlier = bracket.rounds[0][0];
  const later = bracket.rounds[0][3];

  assert.throws(() => applyPick(bracket, earlier.seq, 'item-999'), (err) => err instanceof PickError && err.code === 'invalid_winner');
  assert.throws(() => applyPick(bracket, earlier.seq, null), (err) => err.code === 'invalid_winner');
  assert.throws(() => applyPick(bracket, later.seq, later.a.id), (err) => err.code === 'out_of_order');
  assert.throws(() => applyPick(bracket, 999, 'x'), (err) => err.code === 'unknown_match');

  applyPick(bracket, earlier.seq, earlier.a.id);
  // Replaying the same pick is a no-op (retry-safe), a different winner is refused.
  assert.equal(applyPick(bracket, earlier.seq, earlier.a.id).winner.id, earlier.a.id);
  assert.throws(() => applyPick(bracket, earlier.seq, earlier.b.id), (err) => err.code === 'already_decided');
});

test('a full tournament produces one champion and n-1 played matchups', () => {
  for (const n of [8, 16, 32, 67]) {
    const bracket = buildBracket(items(n), seeded(n + 7));
    playAll(bracket, (m) => m.a.id);
    assert.equal(countPlayed(bracket), n - 1);
    assert.equal(currentMatch(bracket), null);
    const champ = champion(bracket);
    assert.ok(champ, 'no champion');
    assert.equal(champ.id, bracket.rounds.at(-1)[0].winner.id);
    const played = playedMatchups(bracket);
    assert.equal(played.length, n - 1);
    // The champion won every matchup it took part in, and lost none.
    const champMatches = played.filter((m) => m.winner.id === champ.id || m.loser.id === champ.id);
    assert.ok(champMatches.every((m) => m.winner.id === champ.id));
    // A champion that drew a first-round bye plays one fewer matchup.
    const rounds = Math.log2(nextPowerOfTwo(n));
    assert.ok(
      champMatches.length === rounds || champMatches.length === rounds - 1,
      `champion played ${champMatches.length} matchups in a ${rounds}-round bracket`,
    );
    // Nobody appears on both sides of the same matchup.
    assert.ok(played.every((m) => m.winner.id !== m.loser.id));
  }
});

test('the champion follows from the picks, never from chance', () => {
  const bracket = buildBracket(items(16), seeded(11));
  // Always pick the item that sorts last — deterministic given the pairings.
  playAll(bracket, (m) => (m.a.id > m.b.id ? m.a.id : m.b.id));
  const champA = champion(bracket).id;

  const again = buildBracket(items(16), seeded(11));
  playAll(again, (m) => (m.a.id > m.b.id ? m.a.id : m.b.id));
  assert.equal(champion(again).id, champA, 'same bracket + same picks must yield the same champion');

  // Flipping one early pick can change the winner; rerun with the opposite rule.
  const flipped = buildBracket(items(16), seeded(11));
  playAll(flipped, (m) => (m.a.id > m.b.id ? m.b.id : m.a.id));
  assert.notEqual(champion(flipped).id, champA);
});

test('the bracket is rejected when it is malformed', () => {
  assert.throws(() => buildBracket([{ id: 'a', name: 'A' }], seeded(1)), RangeError);
  assert.throws(() => buildBracket([{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }], seeded(1)), /duplicate/);
  assert.throws(() => buildBracket([{ name: 'no id' }, { id: 'b', name: 'B' }], seeded(1)), TypeError);
});

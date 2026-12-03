/**
 * Bracket generation and play logic.
 *
 * Supports any item count (not only powers of two) by padding the first round with
 * byes: with n items the bracket is the next power of two >= n, and the surplus slots
 * are filled with byes so that no first-round pairing can ever be bye-vs-bye.
 *
 * Every match is a single head-to-head between two items; the winner advances to a
 * fixed parent slot, so the shape of the bracket (and therefore the champion) is a
 * pure function of the pairings plus the picks. Nothing about advancement is random.
 */

export function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/** Fisher–Yates. Accepts an injectable rng so tests are deterministic. */
export function shuffle(list, rng = Math.random) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const MIN_ITEMS = 2;

/**
 * Build a fresh randomized bracket.
 * @param {Array<{id:string,name:string}>} items
 * @param {() => number} rng
 */
export function buildBracket(items, rng = Math.random) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  if (items.length < MIN_ITEMS) throw new RangeError(`need at least ${MIN_ITEMS} items`);
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || !item.id) throw new TypeError('every item needs an id');
    if (seen.has(item.id)) throw new Error(`duplicate item id: ${item.id}`);
    seen.add(item.id);
  }

  const size = nextPowerOfTwo(items.length);
  const byes = size - items.length;
  const shuffled = shuffle(items, rng);

  // Round-one pairings: `byes` pairs hold one item + an empty slot, the rest hold two.
  const pairs = [];
  let cursor = 0;
  for (let i = 0; i < size / 2; i += 1) {
    if (i < byes) pairs.push([shuffled[cursor++], null]);
    else pairs.push([shuffled[cursor++], shuffled[cursor++]]);
  }
  // Byes land in random bracket positions rather than always at the top.
  const ordered = shuffle(pairs, rng);

  const rounds = [
    ordered.map(([a, b], slot) => ({
      round: 0,
      slot,
      a,
      b,
      winner: b ? null : a,
      isBye: !b,
    })),
  ];

  // Build the tree: parent slot floor(slot/2) in the next round.
  while (rounds[rounds.length - 1].length > 1) {
    const prev = rounds[rounds.length - 1];
    const round = rounds.length;
    const next = [];
    for (let i = 0; i < prev.length; i += 2) {
      next.push({
        round,
        slot: i / 2,
        a: prev[i].winner,
        b: prev[i + 1].winner,
        winner: null,
        isBye: false,
      });
    }
    rounds.push(next);
  }

  // Play order: round by round, top to bottom, skipping byes. 1-based sequence numbers.
  let seq = 0;
  for (const round of rounds) {
    for (const match of round) {
      if (match.isBye) {
        match.seq = null;
      } else {
        seq += 1;
        match.seq = seq;
      }
    }
  }

  const bracket = { size, byes, totalMatchups: seq, rounds };
  // A bye-only first round (possible for n=3..) leaves the winner already in place;
  // propagate immediately so the tree is always consistent.
  return bracket;
}

/** Flat list of playable (non-bye) matches in play order. */
export function playOrder(bracket) {
  const list = [];
  for (const round of bracket.rounds) for (const match of round) if (!match.isBye) list.push(match);
  return list;
}

export function findMatch(bracket, seq) {
  for (const round of bracket.rounds) for (const match of round) if (match.seq === seq) return match;
  return null;
}

/** The match the player must answer next, or null when the bracket is finished. */
export function currentMatch(bracket) {
  for (const round of bracket.rounds) {
    for (const match of round) {
      if (!match.isBye && !match.winner) return match;
    }
  }
  return null;
}

export function countPlayed(bracket) {
  let played = 0;
  for (const round of bracket.rounds) for (const match of round) if (!match.isBye && match.winner) played += 1;
  return played;
}

export function champion(bracket) {
  const final = bracket.rounds[bracket.rounds.length - 1][0];
  return final && final.b ? final.winner || null : null;
}

export class PickError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Record a pick. The winner must be one of the two items in the CURRENT match —
 * this is what makes a client-submitted bracket incapable of inventing a champion.
 */
export function applyPick(bracket, seq, winnerId) {
  const match = findMatch(bracket, seq);
  if (!match) throw new PickError('unknown_match', `no matchup #${seq} in this bracket`);
  if (match.winner) {
    if (match.winner.id === winnerId) return match; // idempotent retry of the same pick
    throw new PickError('already_decided', `matchup #${seq} is already decided`);
  }
  const next = currentMatch(bracket);
  if (!next || next.seq !== match.seq) {
    throw new PickError('out_of_order', `matchup #${seq} is not the current matchup`);
  }
  if (!winnerId || (winnerId !== match.a?.id && winnerId !== match.b?.id)) {
    throw new PickError('invalid_winner', 'winner must be one of the two items in the matchup');
  }
  const winner = winnerId === match.a.id ? match.a : match.b;
  const loser = winnerId === match.a.id ? match.b : match.a;
  match.winner = winner;
  match.loser = loser;

  if (match.round + 1 < bracket.rounds.length) {
    const parent = bracket.rounds[match.round + 1][Math.floor(match.slot / 2)];
    if (match.slot % 2 === 0) parent.a = winner;
    else parent.b = winner;
  }
  return match;
}

/** Round label for display, derived from how many items are alive in that round. */
export function roundLabel(bracket, round) {
  const matches = bracket.rounds[round];
  const alive = matches.length * 2;
  if (matches.some((m) => m.isBye)) return 'Play-in';
  if (alive === 2) return 'Final';
  if (alive === 4) return 'Semifinals';
  if (alive === 8) return 'Quarterfinals';
  return `Round of ${alive}`;
}

/** Strip internal fields and hand the client everything it needs to draw the bracket. */
export function serializeBracket(bracket) {
  return {
    size: bracket.size,
    byes: bracket.byes,
    totalMatchups: bracket.totalMatchups,
    rounds: bracket.rounds.map((round, index) => ({
      index,
      label: roundLabel(bracket, index),
      matches: round.map((m) => ({
        round: m.round,
        slot: m.slot,
        seq: m.seq,
        isBye: m.isBye,
        a: m.a ? { id: m.a.id, name: m.a.name, logo: m.a.logo || null, meta: m.a.meta || null } : null,
        b: m.b ? { id: m.b.id, name: m.b.name, logo: m.b.logo || null, meta: m.b.meta || null } : null,
        winnerId: m.winner ? m.winner.id : null,
        loserId: m.loser ? m.loser.id : null,
      })),
    })),
  };
}

/** Every played matchup, flattened, in play order (used for results). */
export function playedMatchups(bracket) {
  return playOrder(bracket)
    .filter((m) => m.winner)
    .map((m) => ({
      seq: m.seq,
      round: m.round + 1,
      roundLabel: roundLabel(bracket, m.round),
      winner: { id: m.winner.id, name: m.winner.name, logo: m.winner.logo || null },
      loser: { id: m.loser.id, name: m.loser.name, logo: m.loser.logo || null },
    }));
}

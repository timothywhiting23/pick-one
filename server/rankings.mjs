/**
 * Community rankings.
 *
 * METHODOLOGY — Bradley–Terry strength model, fitted with the MM (minorization–
 * maximization) algorithm. Chosen over Elo on purpose: Elo ratings depend on the
 * order games are processed in, so replaying the same data in a different order
 * gives different numbers. Bradley–Terry is fitted to the *aggregate* head-to-head
 * tallies, which makes the result identical no matter what order the database rows
 * arrive in, and deterministic run to run.
 *
 *   p_i  ∝  strength of item i ("probability it beats an average item")
 *   P(i beats j) = p_i / (p_i + p_j)
 *
 * Fit: start every p_i at 1, then iterate
 *   p_i  ←  (wins_i + 0.5) / Σ_j ( n_ij / (p_i + p_j) )
 * where n_ij is the number of games between i and j and the 0.5 is a Jeffreys prior
 * so an item that has never won still gets a finite rating. 400 deterministic
 * iterations (no early exit, no randomness) are plenty for this data size.
 *
 * Ratings are then mapped onto a familiar 1500-centred Elo-like scale:
 *   rating_i = 1500 + 400 · log10( p_i / geomean(p) )
 * so "1 rating point ≈ 1 point of a 400-point Elo curve" and a 100-point gap means
 * the higher item wins about 64% of the time.
 */
const ITERATIONS = 400;
const BASE = 1500;
const SCALE = 400;

export function computeRatings(itemIds, matches) {
  const ids = [...itemIds].sort();
  const index = new Map(ids.map((id, i) => [id, i]));
  const n = ids.length;
  const wins = new Array(n).fill(0);
  const games = new Array(n).fill(0);
  const pairCount = new Map();

  for (const m of matches) {
    const w = index.get(m.winner_id);
    const l = index.get(m.loser_id);
    if (w === undefined || l === undefined || w === l) continue;
    wins[w] += 1;
    games[w] += 1;
    games[l] += 1;
    const key = w < l ? `${w}-${l}` : `${l}-${w}`;
    pairCount.set(key, (pairCount.get(key) || 0) + 1);
  }

  const neighbours = ids.map(() => []);
  for (const [key, count] of [...pairCount.entries()].sort()) {
    const [i, j] = key.split('-').map(Number);
    neighbours[i].push([j, count]);
    neighbours[j].push([i, count]);
  }

  let p = new Array(n).fill(1);
  for (let iter = 0; iter < ITERATIONS; iter += 1) {
    const next = new Array(n).fill(0);
    for (let i = 0; i < n; i += 1) {
      let denom = 0;
      for (const [j, count] of neighbours[i]) denom += count / (p[i] + p[j]);
      next[i] = denom > 0 ? (wins[i] + 0.5) / denom : 1;
    }
    // Normalise each sweep to keep the magnitude in a sane numeric range.
    const scale = Math.exp(next.reduce((s, v) => s + Math.log(Math.max(v, 1e-12)), 0) / n);
    p = next.map((v) => Math.max(v / (scale || 1), 1e-12));
  }

  const meanLog = p.reduce((s, v) => s + Math.log(Math.max(v, 1e-12)), 0) / n;
  const ratings = new Map();
  for (let i = 0; i < n; i += 1) {
    ratings.set(ids[i], {
      rating: Math.round((BASE + SCALE * (Math.log(Math.max(p[i], 1e-12)) - meanLog)) * 10) / 10,
      wins: wins[i],
      losses: games[i] - wins[i],
      games: games[i],
    });
  }
  return ratings;
}

/**
 * Build the community table for one category.
 * @param {object} args
 * @param {Array<{id,name,logo,meta}>} args.items  current category items
 * @param {Array} args.matches                      completed matchups (a_id/b_id/winner_id)
 * @param {Map<string, number>} args.champions      champion id -> count
 * @param {number} args.tournaments                 completed tournaments in this category
 */
export function buildCommunity({ items, matches, champions, tournaments }) {
  const ratings = computeRatings(items.map((i) => i.id), matches);
  const rows = items.map((item) => {
    const r = ratings.get(item.id) || { rating: BASE, wins: 0, losses: 0, games: 0 };
    const titles = champions.get(item.id) || 0;
    return {
      id: item.id,
      name: item.name,
      logo: item.logo || null,
      meta: item.meta || null,
      rating: r.rating,
      wins: r.wins,
      losses: r.losses,
      games: r.games,
      winPct: r.games ? Math.round((r.wins / r.games) * 1000) / 10 : 0,
      championships: titles,
      championPct: tournaments ? Math.round((titles / tournaments) * 1000) / 10 : 0,
    };
  });

  rows.sort(
    (a, b) => b.rating - a.rating || b.wins - a.wins || a.name.localeCompare(b.name),
  );
  rows.forEach((row, i) => {
    row.rank = i + 1;
  });

  return {
    tournaments,
    matchups: matches.length,
    items: rows,
    topChampions: rows
      .filter((r) => r.championships > 0)
      .sort((a, b) => b.championships - a.championships || a.rank - b.rank)
      .slice(0, 10)
      .map((r) => ({ id: r.id, name: r.name, logo: r.logo, championships: r.championships, championPct: r.championPct })),
    methodology: {
      name: 'Bradley–Terry',
      description:
        'Every matchup from every completed tournament is counted equally. Ratings are fitted to the aggregate head-to-head tallies, so they are deterministic and independent of the order results were recorded in. Higher rating = the item wins more often against the field.',
      scale: '1500 = average item. A 100-point gap = the higher-rated item wins about 64% of the time.',
      iterations: ITERATIONS,
    },
  };
}

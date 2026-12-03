# Pick One

A head-to-head preference tournament. Two choices, you pick one, repeat until a champion is left —
then the finished bracket feeds a community ranking of what people actually prefer.

Live at **https://pickone.timwhiting.org**

Five categories ship today: Fast Food (32), Soda (32), Streaming (16), Airlines (16) and the 67
football-playing Power Four schools (Big Ten 18, Big 12 16, SEC 16, ACC 17).

## Stack

- **Node 24, zero dependencies.** `node:http` + `node:sqlite` + `node:crypto`, no `npm install`,
  no build step, no framework. The whole app is source files you can read.
- **SQLite** (`data/pick-one.db`, WAL mode) for completed tournaments — it survives deploys and
  restarts because it is a file on disk, not memory.
- **Vanilla ES modules** on the client, one stylesheet. Logos are self-hosted (SVG for schools,
  PNG favicons for brands) and downloaded at build time, not hot-linked.
- Server-authoritative gameplay: the bracket is generated and advanced on the server, so the
  client cannot submit a fake champion.
- Every item has a logo file: 163 items, 163 logos, no monograms in the shipped set. The two hero
  logos on a matchup load eagerly (a lazily-loaded image is never requested in a backgrounded
  tab, which is what makes a phone screenshot look like a missing logo); bracket dots and list
  thumbnails stay lazy.

## Run it

```bash
node server.mjs                      # http://127.0.0.1:8964
PICKONE_PORT=9000 node server.mjs    # different port
PICKONE_DB=/tmp/test.db node server.mjs
```

`./start.sh` starts it detached with a PID file (and restarts it safely), which is what the
post-restart hook on the host calls.

## Tests

```bash
npm test        # 24 unit + API tests (node:test, no framework)
npm run verify  # the gate: full user flow over HTTP + cross-language recount
```

`npm run verify` spawns the server against a throwaway database, drives complete 16-, 32- and
67-item tournaments through the real API, then re-derives wins/losses/titles from the SQLite file
with **python3** so the app's arithmetic cannot agree with itself. It also asserts that ratings are
identical when the matchup rows are read in reverse and shuffled order. It prints
`ALL CHECKS PASSED — N passed, 0 failed` and exits non-zero on failure.

## How a tournament works

1. `POST /api/play` with a name and a category → the server shuffles the category's items and
   builds a bracket of the next power of two ≥ n, filling the surplus slots with byes. With 67
   items that is 128 slots, 61 byes, 3 play-in matchups and 66 real matchups. A bye never faces
   another bye, and byes only exist in the first round.
2. `POST /api/play/:id/pick` with the matchup number and the winner. The server rejects a pick that
   is not the *current* matchup (`out_of_order`), a winner that is not one of the two items
   (`invalid_winner`), or a re-decision of a settled matchup (`already_decided`). The winner is
   advanced into its fixed parent slot — nothing about advancement is random.
3. The last pick finalises the tournament: the champion is whatever the player's picks produced.

In-progress brackets live in server memory only, and are dropped after six idle hours. Nothing is
written to the database until a bracket is finished, which is why an abandoned bracket cannot
affect the community numbers — it does not exist there.

## Data model

```sql
tournaments(id PK, player, category_id, category_name, item_count, matchup_count,
            bracket_json, picks_json, champion_id, champion_name, champion_logo,
            completed_at, result_token, request_key)
matchups(id PK, tournament_id FK, category_id, seq, round, round_label,
         winner_id, winner_name, loser_id, loser_name, UNIQUE(tournament_id, seq))
```

- `bracket_json` / `picks_json` snapshot the *names and logos* as they were at the time of play, so a
  historical result stays readable even after the category config changes.
- `saveTournament()` writes the tournament and its matchups in one `BEGIN IMMEDIATE` transaction with
  `INSERT OR IGNORE` on the primary key, and reports whether it inserted. A retried final submission
  therefore contributes exactly once; the finished bracket is kept in memory briefly so the retry
  even gets the identical response back.

## Community rankings

**Bradley–Terry**, fitted with the MM algorithm (`server/rankings.mjs`):

```
P(i beats j) = p_i / (p_i + p_j)
p_i ← (wins_i + 0.5) / Σ_j ( n_ij / (p_i + p_j) )    400 fixed iterations, no randomness
rating_i = 1500 + 400 · log10( p_i / geomean(p) )
```

Chosen over Elo deliberately: Elo depends on the order games are processed, so the same data
replayed in a different order gives different numbers. Bradley–Terry is fitted to the *aggregate*
head-to-head tallies, which makes it deterministic and order-independent — verified in
`npm run verify` by recomputing with reversed and shuffled rows.

Every completed bracket counts equally, one player may contribute as many as they like, and each
row shows its game count (`g`) next to the rating so a 2-game rating is not mistaken for a verdict.
`1500` is an average item; a 100-point gap means the higher-rated item wins about 64% of the time.

## Editing categories

`config/categories.js` is the single source of truth. Add a category by appending an object; add an
item by adding `{ id, name, domain }` (brands) or `{ id, name, domain, ncaa, meta }` (schools).
Bracket size follows `items.length` automatically. Then:

```bash
node scripts/fetch-logos.mjs        # brand favicons into public/logos
python3 scripts/prepare-logos.py    # flatten rasters onto a readable plate
python3 scripts/fetch-brand-logos.py # proper per-brand marks from Wikimedia
npm run verify                      # proves nothing broke
bash start.sh                       # restart so the new config is loaded
```

**The favicon pass is not enough on its own.** Parent companies serve one shared icon from
every brand domain — coca-cola.com, sprite.com, fanta.com, fresca.com and barqs.com all return
the *same* image, so eleven sodas rendered identically — and big brands often only publish a
16 px icon. `scripts/fetch-brand-logos.py` holds an explicit `item id -> Wikimedia file` map for
those cases (vector wordmarks, crisp at any size). Add an entry there when a brand's own site has
nothing usable. Every logo URL carries a `?v=` stamp from the newest file mtime, so swapping an
asset busts the service worker cache instead of leaving returning visitors on the old icon.

`id` is permanent — it keys every historical record. Renaming `name` is safe; changing `id` orphans
that item's history. Items without a logo render as a coloured monogram, so a missing asset is never
a broken image.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/categories` | category list with sizes and completed-bracket counts (no rankings) |
| POST | `/api/play` | start a bracket `{player, categoryId}` |
| POST | `/api/play/:id/pick` | record a pick `{seq, winner}`; returns the next matchup or the finished result |
| GET | `/api/results/:id` | a finished bracket (personal only) — safe to share |
| GET | `/api/results/:id?token=…` | the same, plus community rankings for the finisher |
| GET | `/api/categories/:id/community?token=…` | community table (locked without a completion token) |
| GET | `/api/health` | uptime, tournament count, active brackets |

Rate limits: 60 bracket starts/min and 1200 picks/min per IP.

## Design notes

- Mobile-first, two stacked choice cards on a phone and side-by-side on desktop; choices are
  ≥168 px tall, all controls ≥44 px, keyboard `1`/`2` picks.
- The bracket view is a real tree: each round is an absolutely-positioned column with matches
  centred over their two children, horizontally scrollable, current matchup highlighted and
  auto-scrolled into view.
- Confetti and win animations respect `prefers-reduced-motion`.
- A missing logo falls back to a monogram via a capture-phase `error` listener (no inline handlers,
  so the CSP stays strict).
- `beforeunload` and a confirm dialog warn before abandoning an active bracket.

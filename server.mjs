/**
 * Pick One — server.
 *
 * Zero dependencies: node:http + node:sqlite + node:crypto. Start with
 *   PICKONE_PORT=8964 node server.mjs
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { allCategorySummaries, getCategory, categorySummary } from './config/categories.js';
import {
  buildBracket,
  applyPick,
  currentMatch,
  countPlayed,
  champion,
  roundLabel,
  serializeBracket,
  playedMatchups,
  PickError,
} from './server/bracket.mjs';
import {
  openDb,
  saveTournament,
  getTournament,
  getMatchups,
  getChampionCounts,
  countTournaments,
  rankingsStamp,
  getPlayerTournaments,
} from './server/db.mjs';
import { buildCommunity } from './server/rankings.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC = join(ROOT, 'public');
const PORT = Number(process.env.PICKONE_PORT || 8964);
const DB_PATH = process.env.PICKONE_DB || join(ROOT, 'data', 'pick-one.db');
const MAX_BODY = 16 * 1024;
const ACTIVE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ACTIVE = 5000;
const NAME_MAX = 24;

mkdirSync(join(ROOT, 'data'), { recursive: true });
const db = openDb(DB_PATH);

/* ---------------------------------------------------------------- logo manifest */

let logoExtensions = {};
const manifestPath = join(PUBLIC, 'logos', 'manifest.json');
if (existsSync(manifestPath)) {
  try {
    logoExtensions = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    console.warn('[pick-one] logo manifest unreadable:', err.message);
    logoExtensions = {};
  }
}

/**
 * Cache-busting stamp for logo URLs: the newest mtime in public/logos, computed once
 * at boot. A swapped logo therefore changes its URL, which matters because the
 * service worker serves /logos/* cache-first — without this, a returning visitor
 * keeps the old icon.
 */
function logoStamp() {
  try {
    const dir = join(PUBLIC, 'logos');
    let newest = 0;
    for (const file of readdirSync(dir)) {
      const info = statSync(join(dir, file));
      if (info.mtimeMs > newest) newest = info.mtimeMs;
    }
    return Math.floor(newest).toString(36).slice(-7);
  } catch {
    return '1';
  }
}
const LOGO_VERSION = logoStamp();

function logoFor(id) {
  const ext = logoExtensions[id];
  return ext ? `/logos/${id}.${ext}?v=${LOGO_VERSION}` : null;
}

function categoryItems(category) {
  return category.items.map((item) => ({
    id: item.id,
    name: item.name,
    meta: item.meta || null,
    logo: logoFor(item.id),
  }));
}

/* ------------------------------------------------------------------- active games */

/** In-progress brackets live here only. No resume, nothing written until the final. */
const active = new Map(); // id -> { id, player, categoryId, bracket, createdAt }

function sweepActive() {
  const cutoff = Date.now() - ACTIVE_TTL_MS;
  for (const [id, game] of active) if (game.createdAt < cutoff) active.delete(id);
  while (active.size > MAX_ACTIVE) {
    const oldest = active.keys().next().value;
    active.delete(oldest);
  }
}
setInterval(sweepActive, 10 * 60 * 1000).unref();

/* ----------------------------------------------------------------- ranking cache */

const communityCache = new Map(); // categoryId -> { stamp, data }

function communityFor(categoryId) {
  const category = getCategory(categoryId);
  if (!category) return null;
  const stamp = rankingsStamp(db, categoryId);
  const hit = communityCache.get(categoryId);
  if (hit && hit.stamp === stamp) return hit.data;
  const data = buildCommunity({
    items: categoryItems(category),
    matches: getMatchups(db, categoryId),
    champions: getChampionCounts(db, categoryId),
    tournaments: countTournaments(db, categoryId),
  });
  communityCache.set(categoryId, { stamp, data });
  return data;
}

/* ------------------------------------------------------------------- utils */

const nowIso = () => new Date().toISOString();

function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[<>&"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
  return cleaned.length >= 1 ? cleaned : null;
}

function itemView(item) {
  return item
    ? { id: item.id, name: item.name, logo: item.logo || null, meta: item.meta || null }
    : null;
}

function stateFor(game) {
  const category = getCategory(game.categoryId);
  const current = currentMatch(game.bracket);
  const played = countPlayed(game.bracket);
  return {
    id: game.id,
    player: game.player,
    category: category ? categorySummary(category) : { id: game.categoryId, name: game.categoryName },
    totalMatchups: game.bracket.totalMatchups,
    played,
    current: current
      ? {
          seq: current.seq,
          round: current.round + 1,
          roundLabel: roundLabel(game.bracket, current.round),
          a: itemView(current.a),
          b: itemView(current.b),
        }
      : null,
    bracket: serializeBracket(game.bracket),
    complete: !current,
  };
}

function resultFor(row) {
  const bracket = JSON.parse(row.bracket_json);
  const matchups = JSON.parse(row.picks_json);
  return {
    id: row.id,
    player: row.player,
    category: { id: row.category_id, name: row.category_name, itemCount: row.item_count },
    champion: { id: row.champion_id, name: row.champion_name, logo: row.champion_logo || null },
    matchupCount: row.matchup_count,
    completedAt: row.completed_at,
    bracket,
    matchups,
  };
}

/* ------------------------------------------------------------------- http helpers */

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const type = typeof body === 'string' || Buffer.isBuffer(body) ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8';
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(res.req.method === 'HEAD' ? undefined : payload);
}

const json = (res, status, obj, headers = {}) => send(res, status, JSON.stringify(obj), headers);

function badRequest(res, message, status = 400, code = 'bad_request') {
  json(res, status, { error: message, code });
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) {
      const err = new Error('body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const err = new Error('invalid JSON body');
    err.status = 400;
    throw err;
  }
}

/* ------------------------------------------------------------------- rate limits */

const buckets = new Map(); // key -> { count, reset }
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.reset < now) {
    bucket = { count: 0, reset: now + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count <= limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k);
}, 5 * 60 * 1000).unref();

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

/* ------------------------------------------------------------------- API */

async function handleApi(req, res, url) {
  const path = url.pathname;

  if (path === '/api/health') {
    return json(res, 200, {
      ok: true,
      uptime: Math.round(process.uptime()),
      tournaments: countTournaments(db),
      active: active.size,
      categories: allCategorySummaries().length,
    });
  }

  if (path === '/api/categories') {
    const list = allCategorySummaries().map((c) => ({
      ...c,
      tournaments: countTournaments(db, c.id),
    }));
    return json(res, 200, { categories: list });
  }

  const categoryMatch = path.match(/^\/api\/categories\/([a-z0-9-]+)$/);
  if (categoryMatch) {
    const category = getCategory(categoryMatch[1]);
    if (!category) return badRequest(res, 'unknown category', 404, 'unknown_category');
    return json(res, 200, {
      category: { ...categorySummary(category), tournaments: countTournaments(db, category.id) },
    });
  }

  // Start a tournament
  if (path === '/api/play' && req.method === 'POST') {
    if (!rateLimit(`play:${clientIp(req)}`, 60, 60_000)) {
      return badRequest(res, 'too many tournaments started — give it a minute', 429, 'rate_limited');
    }
    const body = await readJson(req);
    const player = cleanName(body.player);
    if (!player) return badRequest(res, 'please enter your name (1–24 characters)', 400, 'invalid_player');
    const category = getCategory(body.categoryId);
    if (!category) return badRequest(res, 'unknown category', 404, 'unknown_category');

    const items = categoryItems(category);
    const game = {
      id: randomUUID(),
      player,
      categoryId: category.id,
      categoryName: category.name,
      bracket: buildBracket(items),
      createdAt: Date.now(),
    };
    sweepActive();
    active.set(game.id, game);
    return json(res, 201, stateFor(game));
  }

  // A pick
  const pickMatch = path.match(/^\/api\/play\/([0-9a-f-]{36})\/pick$/);
  if (pickMatch && req.method === 'POST') {
    if (!rateLimit(`pick:${clientIp(req)}`, 1200, 60_000)) {
      return badRequest(res, 'too many picks', 429, 'rate_limited');
    }
    const game = active.get(pickMatch[1]);
    if (!game) {
      return badRequest(
        res,
        'that bracket is no longer active — start a new one',
        410,
        'expired',
      );
    }
    // A retried final pick (double tap, flaky network, back-and-forward) must return
    // the same finished result rather than creating a second record.
    if (game.resultPayload) return json(res, 200, game.resultPayload);
    const body = await readJson(req);
    const seq = Number(body.seq);
    if (!Number.isInteger(seq) || seq < 1) return badRequest(res, 'invalid matchup number', 400, 'invalid_seq');

    try {
      applyPick(game.bracket, seq, body.winner);
    } catch (err) {
      if (err instanceof PickError) {
        const status = err.code === 'already_decided' ? 409 : 400;
        return json(res, status, { error: err.message, code: err.code, state: stateFor(game) });
      }
      throw err;
    }

    const champ = champion(game.bracket);
    if (!champ) return json(res, 200, stateFor(game));

    // Finished: write it once, then hand back the personal + community view.
    const resultToken = randomBytes(16).toString('hex');
    const record = {
      id: game.id,
      player: game.player,
      categoryId: game.categoryId,
      categoryName: game.categoryName,
      itemCount: getCategory(game.categoryId)?.items.length ?? 0,
      matchupCount: game.bracket.totalMatchups,
      bracket: serializeBracket(game.bracket),
      matchups: playedMatchups(game.bracket),
      champion: { id: champ.id, name: champ.name, logo: champ.logo || null },
      completedAt: nowIso(),
      resultToken,
    };
    const inserted = saveTournament(db, record);

    const personal = {
      id: record.id,
      player: record.player,
      category: { id: record.categoryId, name: record.categoryName, itemCount: record.itemCount },
      champion: record.champion,
      matchupCount: record.matchupCount,
      completedAt: record.completedAt,
      bracket: record.bracket,
      matchups: record.matchups,
      recorded: inserted,
    };
    const payload = {
      complete: true,
      tournament: personal,
      community: communityFor(game.categoryId),
      token: resultToken,
    };
    // Keep the finished bracket around briefly so a retry is answered identically;
    // the sweep drops it like any other idle entry.
    game.resultPayload = payload;
    game.completedAt = Date.now();
    return json(res, 200, payload);
  }

  // Shared results (personal bracket only — never community)
  const resultMatch = path.match(/^\/api\/results\/([0-9a-f-]{36})$/);
  if (resultMatch) {
    const row = getTournament(db, resultMatch[1]);
    if (!row) return badRequest(res, 'result not found', 404, 'not_found');
    const payload = { tournament: resultFor(row), community: null };
    const token = url.searchParams.get('token');
    if (token && token === row.result_token) {
      payload.community = communityFor(row.category_id);
      payload.playerHistory = getPlayerTournaments(db, row.player, 5);
    }
    return json(res, 200, payload);
  }

  // Community table — unlocked by a completion token for this category.
  const communityMatch = path.match(/^\/api\/categories\/([a-z0-9-]+)\/community$/);
  if (communityMatch) {
    const category = getCategory(communityMatch[1]);
    if (!category) return badRequest(res, 'unknown category', 404, 'unknown_category');
    const token = url.searchParams.get('token') || '';
    const unlocked = token
      ? Boolean(
          db
            .prepare('SELECT 1 AS ok FROM tournaments WHERE result_token = ? AND category_id = ? LIMIT 1')
            .get(token, category.id),
        )
      : false;
    const data = communityFor(category.id);
    if (!unlocked) {
      return json(res, 200, {
        locked: true,
        tournaments: data.tournaments,
        matchups: data.matchups,
        message: 'Finish a bracket in this category to unlock the community rankings.',
      });
    }
    return json(res, 200, { locked: false, community: data });
  }

  return badRequest(res, 'not found', 404, 'not_found');
}

/* ------------------------------------------------------------------- static */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = normalize(join(PUBLIC, rel));
  if (!target.startsWith(PUBLIC + sep) && target !== PUBLIC) {
    return send(res, 403, 'forbidden');
  }

  try {
    const info = await stat(target);
    if (!info.isFile()) throw new Error('not a file');
    const body = await readFile(target);
    const ext = extname(target).toLowerCase();
    const etag = `"${createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'no-cache', ...SECURITY_HEADERS });
      return res.end();
    }
    return send(res, 200, body, {
      'content-type': MIME[ext] || 'application/octet-stream',
      // Revalidate rather than trust a stale copy: logo files are edited in place
      // when a brand changes and a week-long cache hides the fix from the user.
      'cache-control': 'no-cache',
      etag,
      ...SECURITY_HEADERS,
    });
  } catch {
    // Client-side routes (/r/<id>) fall back to the app shell.
    if (req.method === 'GET' || req.method === 'HEAD') {
      try {
        const shell = await readFile(join(PUBLIC, 'index.html'));
        return send(res, 200, shell, {
          'content-type': MIME['.html'],
          'cache-control': 'no-cache',
          ...SECURITY_HEADERS,
        });
      } catch {
        return send(res, 500, 'app shell missing');
      }
    }
    return send(res, 404, 'not found');
  }
}

/* ------------------------------------------------------------------- server */

const server = createServer(async (req, res) => {
  const started = Date.now();
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return send(res, 400, 'bad request');
  }

  try {
    if (url.pathname.startsWith('/api/')) {
      if (!rateLimit(`api:${clientIp(req)}`, 600, 60_000)) {
        return badRequest(res, 'slow down', 429, 'rate_limited');
      }
      await handleApi(req, res, url);
    } else {
      await serveStatic(req, res, url);
    }
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[pick-one] ${req.method} ${url.pathname}`, err);
    if (!res.headersSent) badRequest(res, status >= 500 ? 'something went wrong' : err.message, status);
    else res.end();
  } finally {
    if (process.env.PICKONE_LOG !== '0') {
      console.log(`${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`);
    }
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[pick-one] listening on :${PORT} (db: ${DB_PATH})`);
  console.log(`[pick-one] ${allCategorySummaries().length} categories, ${countTournaments(db)} completed tournaments`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`[pick-one] ${signal} — closing`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

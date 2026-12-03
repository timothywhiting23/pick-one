/**
 * Pick One — client.
 * Vanilla ES modules, no build step. Renders into #app; all state is in memory
 * (a bracket is deliberately not resumable) except the player name and the
 * per-category result tokens that unlock community rankings on this device.
 */

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
const ACCENTS = ['#ff5f6d', '#ffb444', '#46e0ff', '#a06bff', '#3ddc97'];
const NAME_MAX = 24;

const store = {
  get player() {
    return localStorage.getItem('pickone.player') || '';
  },
  set player(value) {
    try {
      localStorage.setItem('pickone.player', value);
    } catch {
      /* private mode */
    }
  },
  tokens() {
    try {
      return JSON.parse(localStorage.getItem('pickone.tokens') || '{}');
    } catch {
      return {};
    }
  },
  tokenFor(categoryId) {
    return this.tokens()[categoryId] || null;
  },
  setToken(categoryId, token) {
    try {
      const all = this.tokens();
      all[categoryId] = token;
      localStorage.setItem('pickone.tokens', JSON.stringify(all));
    } catch {
      /* ignore */
    }
  },
};

const state = {
  categories: [],
  categoriesError: null,
  player: store.player,
  game: null,
  result: null,
  shared: false,
  busy: false,
  tab: 'personal',
  wanted: new URLSearchParams(location.search).get('c'),
};

/* ------------------------------------------------------------------ helpers */

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function initials(name) {
  const words = String(name || '?').replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

/** Monogram fallback used whenever a logo file is missing or fails to load. */
function monoHtml(item) {
  return `<span class="mono">${esc(initials(item && item.name))}</span>`;
}

function logoHtml(item, className = 'logo', eager = false) {
  if (!item) return `<span class="${className}">${monoHtml({ name: '?' })}</span>`;
  if (item.logo) {
    // Hero logos load eagerly: they are the two images the player is looking at, and a
    // lazily-loaded image is not requested at all while the tab is backgrounded.
    const load = eager ? 'eager' : 'lazy';
    return `<span class="${className}"><img src="${esc(item.logo)}" alt="" loading="${load}" decoding="async" data-name="${esc(item.name)}" /></span>`;
  }
  return `<span class="${className}">${monoHtml(item)}</span>`;
}

function miniLogo(item) {
  return logoHtml(item, 'mini-dot');
}

function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.add('on');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toastEl.classList.remove('on'), 2600);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.code = data.code;
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
}

function go(path, replace = false) {
  if (replace) history.replaceState({}, '', path);
  else history.pushState({}, '', path);
  render();
}

/* ------------------------------------------------------------------ views */

function renderHome() {
  const wanted = state.wanted;
  const cards = state.categories
    .map((c, i) => {
      const accent = ACCENTS[i % ACCENTS.length];
      return `
      <button class="cat-card${wanted === c.id ? ' wanted' : ''}" data-action="start" data-cat="${esc(c.id)}" style="--accent:${accent}">
        <span class="cat-emoji" aria-hidden="true">${esc(c.icon)}</span>
        <span class="cat-name">${esc(c.name)}</span>
        <span class="cat-meta">${c.count} choices · ${c.matchups} matchups</span>
        <span class="cat-play" aria-hidden="true">Play →</span>
      </button>`;
    })
    .join('');

  const totalTournaments = state.categories.reduce((sum, c) => sum + (c.tournaments || 0), 0);

  app.innerHTML = `
    <header class="hero">
      <div class="wordmark" aria-label="Pick One"><span>PICK</span><span>ONE</span></div>
      <p class="tagline">Two choices. You pick one. Repeat until a champion is left standing.</p>
    </header>

    <section class="name-card" id="name-card">
      <label for="player-name">Your name</label>
      <div class="row">
        <input id="player-name" type="text" maxlength="${NAME_MAX}" placeholder="e.g. Tim" autocomplete="nickname"
          value="${esc(state.player)}" aria-describedby="name-help" />
      </div>
      <span class="sr-only" id="name-help">Shown next to your champion in the community results.</span>
    </section>

    ${state.categoriesError ? `<div class="panel empty">Could not load categories: ${esc(state.categoriesError)}</div>` : ''}

    <section class="cat-grid" aria-label="Categories">${cards}</section>

    <div class="home-foot">
      <button class="ghost-btn" data-action="share-home">🔗 Share Pick One</button>
      <span>${totalTournaments} completed ${totalTournaments === 1 ? 'bracket' : 'brackets'} so far</span>
    </div>
    <p class="brand-line">pickone.timwhiting.org</p>
  `;

  const input = document.getElementById('player-name');
  input.addEventListener('input', () => {
    state.player = input.value.slice(0, NAME_MAX);
    store.player = state.player;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = state.wanted ? state.categories.find((c) => c.id === state.wanted) : state.categories[0];
      if (first) startTournament(first.id);
    }
  });
  if (wanted && !input.value) input.focus({ preventScroll: true });
}

function choiceHtml(item, seq, key) {
  return `
    <button class="choice" data-action="pick" data-seq="${seq}" data-id="${esc(item.id)}">
      <span class="choice-key" aria-hidden="true">${key}</span>
      ${logoHtml(item, 'logo', true)}
      <span class="choice-name">${esc(item.name)}</span>
      ${item.meta ? `<span class="choice-meta">${esc(item.meta)}</span>` : ''}
    </button>`;
}

function renderPlay() {
  const g = state.game;
  if (!g) return go('/', true);
  const cur = g.current;
  if (!cur) return;
  const pct = Math.round((g.played / g.totalMatchups) * 100);

  app.innerHTML = `
    <div class="play">
      <div class="play-top">
        <button class="icon-btn" data-action="quit" aria-label="Quit this bracket">✕</button>
        <div class="play-cat"><span aria-hidden="true">${esc(g.category.icon || '🎯')}</span>${esc(g.category.short || g.category.name)}</div>
        <div class="play-count">Matchup <b>${g.played + 1}</b> of ${g.totalMatchups}</div>
      </div>
      <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="${g.totalMatchups}"
           aria-valuenow="${g.played}" aria-label="Tournament progress">
        <i style="width:${pct}%"></i>
      </div>

      <p class="question">${esc(g.category.question || 'Which do you like more?')}</p>
      ${g.category.note ? `<p class="question-note">${esc(g.category.note)}</p>` : ''}

      <div class="duel" id="duel">
        ${choiceHtml(cur.a, cur.seq, 1)}
        <div class="vs" aria-hidden="true">VS</div>
        ${choiceHtml(cur.b, cur.seq, 2)}
      </div>

      <p class="play-hint">${esc(cur.roundLabel)} · tap a choice (or press 1 / 2)</p>
      <div style="height:56px"></div>
    </div>
    <button class="bracket-fab" data-action="bracket">▤ View Bracket</button>
  `;

  document.title = `${g.category.name} — Pick One`;
}

/* ------------------------------------------------------------ bracket sheet */

const MATCH_H = 48;
const MATCH_GAP = 6;

function matchHtml(match, top, currentSeq) {
  const isCurrent = match.seq && match.seq === currentSeq;
  const row = (item, side) => {
    if (!item) {
      return `<div class="match-row bye"><span class="dot"></span><span class="nm">—</span></div>`;
    }
    const won = match.winnerId === item.id;
    const lost = match.winnerId && match.winnerId !== item.id;
    return `<div class="match-row${won ? ' win' : ''}${lost ? ' lose' : ''}">
      <span class="dot">${item.logo ? `<img src="${esc(item.logo)}" alt="" loading="lazy" data-name="${esc(item.name)}" />` : `<span class="mono" style="font-size:7px">${esc(initials(item.name))}</span>`}</span>
      <span class="nm">${esc(item.name)}</span>
    </div>`;
  };
  const tag = match.isBye ? `<span class="match-tag">bye</span>` : '';
  return `<div class="match${isCurrent ? ' current' : ''}" style="top:${top}px;height:${MATCH_H - 2}px">
    ${row(match.a, 'a')}${match.b ? row(match.b, 'b') : tag}
  </div>`;
}

function bracketMarkup(bracket, currentSeq) {
  const rounds = bracket.rounds;
  const pitch = MATCH_H + MATCH_GAP;
  const tops = [rounds[0].matches.map((_, i) => i * pitch)];
  for (let r = 1; r < rounds.length; r += 1) {
    tops[r] = rounds[r].matches.map((m, s) => (tops[r - 1][2 * s] + tops[r - 1][2 * s + 1]) / 2);
  }
  const height = (rounds[0].matches.length - 1) * pitch + MATCH_H;

  const cols = rounds
    .map(
      (round, r) => `
      <div class="round-col">
        <h3>${esc(round.label)}</h3>
        <div class="round-canvas" style="height:${height}px">
          ${round.matches.map((m, i) => matchHtml(m, tops[r][i], currentSeq)).join('')}
        </div>
      </div>`,
    )
    .join('');

  return `<div class="rounds" id="rounds">${cols}</div>
    <div class="bracket-legend">
      <span><b>Gold</b> = current matchup</span>
      <span><b>Green bar</b> = winner</span>
      <span>Scroll sideways for later rounds →</span>
    </div>`;
}

function openBracket() {
  if (!state.game) return;
  const g = state.game;
  const wrap = document.createElement('div');
  wrap.className = 'sheet-wrap';
  wrap.id = 'bracket-sheet';
  wrap.innerHTML = `
    <div class="sheet" role="dialog" aria-modal="true" aria-label="Tournament bracket">
      <div class="sheet-head">
        <h2>${esc(g.category.name)} bracket</h2>
        <button class="ghost-btn" data-action="close-bracket">Back to game</button>
      </div>
      <div class="sheet-body">${bracketMarkup(g.bracket, g.current ? g.current.seq : null)}</div>
    </div>`;
  document.body.appendChild(wrap);
  document.body.style.overflow = 'hidden';
  const current = wrap.querySelector('.match.current');
  if (current) {
    const body = wrap.querySelector('.sheet-body');
    body.scrollTop = Math.max(0, current.offsetTop - 90);
    const rounds = wrap.querySelector('#rounds');
    const col = current.closest('.round-col');
    if (col && rounds) rounds.scrollLeft = Math.max(0, col.offsetLeft - 12);
  }
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap) closeBracket();
  });
  // Focus trap courtesy of the close button.
  wrap.querySelector('[data-action="close-bracket"]').focus({ preventScroll: true });
}

function closeBracket() {
  const wrap = document.getElementById('bracket-sheet');
  if (wrap) wrap.remove();
  document.body.style.overflow = '';
}

/* ---------------------------------------------------------------- results */

function pathItems(tournament) {
  const champ = tournament.champion;
  return tournament.matchups.filter((m) => m.winner.id === champ.id);
}

function allMatchups(tournament) {
  const byRound = new Map();
  for (const m of tournament.matchups) {
    if (!byRound.has(m.roundLabel)) byRound.set(m.roundLabel, []);
    byRound.get(m.roundLabel).push(m);
  }
  return [...byRound.entries()]
    .map(
      ([label, list]) => `
      <div class="panel">
        <h3>${esc(label)}</h3>
        <div class="path">
          ${list
            .map(
              (m) => `<div class="path-item">
                <span class="rd">${esc(m.roundLabel)} · matchup ${m.seq}</span>
                <span class="duo"><span class="win-side"><b class="w">${esc(m.winner.name)}</b></span><span class="lose-side"><span class="sep">beat</span><span class="l">${esc(m.loser.name)}</span></span></span>
              </div>`,
            )
            .join('')}
        </div>
      </div>`,
    )
    .join('');
}

function communityMarkup(community, championId, tournamentId, categoryId) {
  if (!community || !community.tournaments) {
    return `<div class="panel empty">No completed brackets in this category yet — you might be first. Rankings appear as soon as a few people finish.</div>`;
  }
  const mine = community.items.find((i) => i.id === championId);
  const rows = community.items
    .map(
      (item) => `
      <div class="comm-row${item.id === championId ? ' mine' : ''}">
        <span class="rank">${item.rank}</span>
        ${miniLogo(item)}
        <span class="nm">${esc(item.name)}${item.meta ? `<small>${esc(item.meta)}</small>` : ''}</span>
        <span class="val"><b>${Math.round(item.rating)}</b>${item.wins}-${item.losses} · ${item.games}g</span>
      </div>`,
    )
    .join('');

  return `
    <div class="comm-head">
      <div>
        <div class="big">${community.tournaments}</div>
        <div class="sub">${community.tournaments === 1 ? 'bracket' : 'brackets'} · ${community.matchups} matchups</div>
      </div>
      ${mine ? `<div class="comm-rank">Your champion<strong>#${mine.rank} of ${community.items.length}</strong></div>` : ''}
    </div>

    ${
      mine
        ? `<div class="stat-row" style="margin-bottom:14px">
            <div class="stat"><b>#${mine.rank}</b><span>Rank</span></div>
            <div class="stat"><b>${Math.round(mine.rating)}</b><span>Rating</span></div>
            <div class="stat"><b>${mine.winPct}%</b><span>Win rate</span></div>
            <div class="stat"><b>${mine.championships}</b><span>Titles</span></div>
          </div>`
        : ''
    }

    <div class="panel" style="padding:10px">
      <div class="comm-list" style="max-height:520px;overflow:auto">${rows}</div>
    </div>

    <details class="method">
      <summary>How these rankings are calculated</summary>
      <p><b>${esc(community.methodology.name)}</b> — ${esc(community.methodology.description)}</p>
      <p>${esc(community.methodology.scale)}</p>
      <p>Every completed bracket counts equally, and one player can contribute as many as they like.
      The <b>g</b> next to each row is the number of matchups behind that rating: read a 2-game rating
      as a hint, not a verdict. Ratings are recomputed from the aggregate matchups, so processing
      order never changes them.</p>
    </details>

    <div class="result-actions">
      <button class="ghost-btn" data-action="copy" data-copy="/r/${esc(tournamentId)}">🔗 Share your bracket</button>
      <button class="ghost-btn" data-action="share-category" data-cat="${esc(categoryId)}">📣 Challenge a friend</button>
    </div>
  `;
}

function renderResults() {
  const t = state.result.tournament;
  const community = state.result.community;
  const shared = state.shared;
  const path = pathItems(t);
  const champ = t.champion;
  const date = new Date(t.completedAt);
  const dateLabel = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const shortDate = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

  const tabs =
    !shared && community
      ? `<div class="tabs" role="tablist">
          <button class="tab" role="tab" aria-selected="${state.tab === 'personal'}" data-action="tab" data-tab="personal">Your bracket</button>
          <button class="tab" role="tab" aria-selected="${state.tab === 'community'}" data-action="tab" data-tab="community">Community</button>
        </div>`
      : '';

  const personal = `
    <div class="panel">
      <h3>Path to the championship</h3>
      <div class="path">
        ${path
          .map(
            (m) => `<div class="path-item">
              <span class="rd">${esc(m.roundLabel)}</span>
              <span class="duo"><span class="win-side">${miniLogo(m.winner)}<b class="w">${esc(m.winner.name)}</b></span><span class="lose-side"><span class="sep">beat</span><span class="l">${esc(m.loser.name)}</span></span></span>
            </div>`,
          )
          .join('')}
      </div>
    </div>
    <div class="stat-row" style="margin-bottom:16px">
      <div class="stat"><b>${t.matchupCount}</b><span>Matchups</span></div>
      <div class="stat"><b>${path.length}</b><span>Champion wins</span></div>
      <div class="stat"><b>${esc(shortDate)}</b><span>Completed</span></div>
    </div>
    <details class="method" style="margin-bottom:16px">
      <summary>See the full bracket</summary>
      <div style="overflow:auto;margin-top:10px">${bracketMarkup(t.bracket, null)}</div>
    </details>
    <details class="method">
      <summary>Every matchup (${t.matchups.length})</summary>
      <div style="margin-top:10px">${allMatchups(t)}</div>
    </details>
  `;

  const communityPanel =
    !shared && community
      ? communityMarkup(community, champ.id, t.id, t.category.id)
      : `<div class="panel empty">
          ${shared ? 'Community rankings unlock for whoever finishes their own bracket in this category.' : 'The community table is unavailable right now.'}
        </div>`;

  app.innerHTML = `
    <div class="champ-hero">
      <div class="confetti" id="confetti" aria-hidden="true"></div>
      <div class="crown">🏆 Champion</div>
      <div class="champ-logo">${logoHtml(champ, 'logo', true)}</div>
      <div class="champ-name">${esc(champ.name)}</div>
      <div class="champ-sub">${esc(t.player)}'s pick in ${esc(t.category.name)} · ${esc(dateLabel)}</div>
    </div>

    ${tabs}
    <div id="tab-body">${state.tab === 'community' && !shared ? communityPanel : personal}</div>

    ${shared ? `<div class="panel share-note">
      <b>This is ${esc(t.player)}'s bracket.</b>
      Finish your own ${esc(t.category.name)} bracket to unlock the community rankings.
    </div>` : ''}

    <div class="result-actions" style="margin-top:18px">
      <button class="primary-btn" data-action="play-again" data-cat="${esc(t.category.id)}">Play ${esc(t.category.name)} again</button>
      <button class="ghost-btn" data-action="home">All categories</button>
    </div>
    <p class="brand-line">Pick One · pickone.timwhiting.org</p>
  `;

  document.title = `${t.player}'s ${t.category.name} champion — Pick One`;
  if (!shared) startConfetti();
}

function startConfetti() {
  const host = document.getElementById('confetti');
  if (!host) return;
  const colors = ['#ff3d7f', '#ffc247', '#46e0ff', '#3ddc97', '#8b5cff', '#ffffff'];
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 46; i += 1) {
    const bit = document.createElement('i');
    const left = Math.random() * 100;
    const delay = Math.random() * 0.9;
    const duration = 1.8 + Math.random() * 1.6;
    bit.style.left = `${left}%`;
    bit.style.background = colors[i % colors.length];
    bit.style.animationDelay = `${delay}s`;
    bit.style.animationDuration = `${duration}s`;
    bit.style.transform = `rotate(${Math.random() * 180}deg)`;
    frag.appendChild(bit);
  }
  host.appendChild(frag);
  setTimeout(() => {
    host.innerHTML = '';
  }, 4200);
}

/* ------------------------------------------------------------------ actions */

async function startTournament(categoryId) {
  const name = (state.player || '').trim();
  if (!name) {
    const card = document.getElementById('name-card');
    if (card) {
      card.classList.remove('nudge');
      void card.offsetWidth;
      card.classList.add('nudge');
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      document.getElementById('player-name')?.focus({ preventScroll: true });
    }
    showToast('Add your name first');
    return;
  }
  if (state.busy) return;
  state.busy = true;
  try {
    const game = await api('/api/play', {
      method: 'POST',
      body: JSON.stringify({ player: name, categoryId }),
    });
    state.game = game;
    state.wanted = null;
    go('/play');
  } catch (err) {
    showToast(err.message);
  } finally {
    state.busy = false;
  }
}

async function pick(seq, id, button) {
  if (state.busy || !state.game) return;
  state.busy = true;
  const duel = document.getElementById('duel');
  if (duel) {
    duel.classList.add('locked');
    const buttons = [...duel.querySelectorAll('.choice')];
    for (const b of buttons) {
      if (b.dataset.id === id) b.classList.add('chosen');
      else b.classList.add('faded');
    }
  }
  try {
    const data = await api(`/api/play/${state.game.id}/pick`, {
      method: 'POST',
      body: JSON.stringify({ seq, winner: id }),
    });
    await wait(230);
    if (data.complete) {
      state.result = data;
      state.shared = false;
      state.tab = 'personal';
      state.game = null;
      store.setToken(data.tournament.category.id, data.token);
      state.busy = false;
      go(`/r/${data.tournament.id}`, true);
      return;
    }
    state.game = data;
    state.busy = false;
    render();
  } catch (err) {
    state.busy = false;
    if (err.code === 'expired') {
      state.game = null;
      showToast('That bracket timed out — start a new one');
      go('/', true);
      return;
    }
    showToast(err.message);
    if (err.payload?.state) {
      state.game = err.payload.state;
      render();
    } else if (button) {
      button.classList.remove('chosen');
      document.querySelectorAll('.choice.faded').forEach((el) => el.classList.remove('faded'));
      document.getElementById('duel')?.classList.remove('locked');
    }
  }
}

function quitBracket() {
  const ok = window.confirm(
    'Leave this bracket? Unfinished brackets are thrown away and do not count toward the community rankings.',
  );
  if (!ok) return;
  state.game = null;
  go('/', true);
}

async function copyLink(path) {
  const url = new URL(path, location.origin).toString();
  try {
    if (navigator.share) {
      await navigator.share({ title: 'Pick One', url });
      return;
    }
    await navigator.clipboard.writeText(url);
    showToast('Link copied');
  } catch {
    window.prompt('Copy this link:', url);
  }
}

async function shareCategory(categoryId) {
  const id = categoryId || state.result?.tournament?.category?.id;
  if (!id) return copyLink('/');
  const url = new URL(`/?c=${id}`, location.origin).toString();
  const category = state.categories.find((c) => c.id === id);
  try {
    if (navigator.share) {
      await navigator.share({ title: `Pick One — ${category ? category.name : id}`, url });
      return;
    }
    await navigator.clipboard.writeText(url);
    showToast('Category link copied');
  } catch {
    window.prompt('Copy this link:', url);
  }
}

function switchTab(tab) {
  state.tab = tab;
  renderResults();
}

/* ------------------------------------------------------------------ router */

async function loadShared(id) {
  app.innerHTML = `<div class="loading-wrap"><div class="spinner"></div></div>`;
  try {
    let data = await api(`/api/results/${id}`);
    // If this device finished this category, use the stored completion token so the
    // owner still sees the community table after a reload. A stranger's link does not,
    // which is exactly the privacy rule.
    if (!data.community) {
      for (const token of Object.values(store.tokens())) {
        if (!token) continue;
        try {
          const withToken = await api(`/api/results/${id}?token=${encodeURIComponent(token)}`);
          if (withToken.community) {
            data = withToken;
            break;
          }
        } catch {
          /* wrong category — try the next one */
        }
      }
    }
    state.result = data;
    // "shared" means "opened without the owner's completion token" — that is what
    // hides the community table. An owner reloading their own result keeps it.
    state.shared = !data.community;
    state.tab = 'personal';
    renderResults();
  } catch (err) {
    app.innerHTML = `
      <div class="panel empty">
        <p>That bracket could not be found.</p>
        <p style="margin-top:14px"><button class="primary-btn" data-action="home">Go to Pick One</button></p>
      </div>`;
  }
}

function render() {
  closeBracket();
  const path = location.pathname;
  if (path.startsWith('/r/')) {
    const id = path.slice(3);
    if (!state.result || state.result.tournament.id !== id) {
      loadShared(id);
      return;
    }
    renderResults();
    return;
  }
  if (path === '/play' && state.game) {
    renderPlay();
    return;
  }
  if (path === '/play') {
    history.replaceState({}, '', '/');
    renderHome();
    return;
  }
  renderHome();
}

/* ------------------------------------------------------------------ events */

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  switch (action) {
    case 'start':
      startTournament(el.dataset.cat);
      break;
    case 'pick':
      pick(Number(el.dataset.seq), el.dataset.id, el);
      break;
    case 'bracket':
      openBracket();
      break;
    case 'close-bracket':
      closeBracket();
      break;
    case 'quit':
      quitBracket();
      break;
    case 'home':
      if (state.game) {
        if (!window.confirm('Leave this bracket? Unfinished brackets are thrown away.')) return;
        state.game = null;
      }
      state.result = null;
      state.shared = false;
      go('/', true);
      break;
    case 'play-again':
      state.result = null;
      state.shared = false;
      startTournament(el.dataset.cat);
      break;
    case 'tab':
      switchTab(el.dataset.tab);
      break;
    case 'share-home':
      copyLink('/');
      break;
    case 'share-category':
      shareCategory(el.dataset.cat);
      break;
    case 'copy':
      copyLink(el.dataset.copy);
      break;
    default:
      break;
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (document.getElementById('bracket-sheet')) closeBracket();
    return;
  }
  if (!state.game || !location.pathname.startsWith('/play')) return;
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  if (document.getElementById('bracket-sheet')) return;
  const cur = state.game.current;
  if (!cur) return;
  if (e.key === '1') {
    e.preventDefault();
    const btn = document.querySelector('.choice[data-id="' + CSS.escape(cur.a.id) + '"]');
    if (btn) pick(cur.seq, cur.a.id, btn);
  } else if (e.key === '2') {
    e.preventDefault();
    const btn = document.querySelector('.choice[data-id="' + CSS.escape(cur.b.id) + '"]');
    if (btn) pick(cur.seq, cur.b.id, btn);
  }
});

// Logo fallback: any broken logo becomes a monogram, so no item ever renders blank.
document.addEventListener(
  'error',
  (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    if (!img.dataset.name) return;
    const mono = document.createElement('span');
    mono.className = 'mono';
    mono.textContent = initials(img.dataset.name);
    img.replaceWith(mono);
  },
  true,
);

window.addEventListener('popstate', () => {
  if (state.game && !location.pathname.startsWith('/play')) {
    // Back button out of an active bracket: confirm like the quit button.
    const ok = window.confirm('Leave this bracket? Unfinished brackets are thrown away.');
    if (!ok) {
      history.pushState({}, '', '/play');
      return;
    }
    state.game = null;
  }
  render();
});

window.addEventListener('beforeunload', (e) => {
  if (state.game) {
    e.preventDefault();
    e.returnValue = '';
  }
});

/* ------------------------------------------------------------------ boot */

(async function boot() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  try {
    const data = await api('/api/categories');
    state.categories = data.categories;
  } catch (err) {
    state.categoriesError = err.message;
  }
  if (!state.categories.length && !state.categoriesError) {
    state.categoriesError = 'no categories available';
  }
  render();
})();

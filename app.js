(() => {
  'use strict';

  const STORAGE_KEY = 'commander-roulette:v1';
  const COLOR_HEX = { W: '#f3e6b8', U: '#3d8bd9', B: '#9a7bb3', R: '#e0533f', G: '#3faa68', C: '#b9b4ad' };
  const SLOT_GAP = 18;     // px between cards on the slot reel (matches CSS)
  const CAROUSEL_W = 130;  // px card width on the carousel (matches CSS)
  const MIN_CAROUSEL_SLOTS = 8;

  const $ = (s, el = document) => el.querySelector(s);
  const uid = () => Math.random().toString(36).slice(2, 10);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Fair random using the browser's crypto RNG.
  function randInt(n) {
    const max = Math.floor(0x100000000 / n) * n;
    const a = new Uint32Array(1);
    do crypto.getRandomValues(a); while (a[0] >= max);
    return a[0] % n;
  }
  const pick = arr => arr[randInt(arr.length)];

  // ---------- State ----------
  function defaultState() {
    return {
      players: [{ id: 'p1', name: 'Chris' }, { id: 'p2', name: 'Diana' }],
      decks: (window.SEED_DECKS || []).map(seedToDeck),
      settings: { mode: 'slot', noDuplicates: true, sound: true, filters: { colors: [], preconOnly: false, hidePrecons: false } },
      history: [],
    };
  }
  function seedToDeck(d) {
    const players = d.players || ['p1', 'p2'];
    return {
      id: uid(), name: d.name || d.commander, commander: d.commander, partner: d.partner || '',
      theme: d.theme || '', precon: !!d.precon, pools: { p1: players.includes('p1'), p2: players.includes('p2') },
      card: null, partnerCard: null,
    };
  }
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORAGE_KEY));
      if (s && Array.isArray(s.decks)) {
        const def = defaultState();
        // Migrate the old placeholder names to the real ones.
        const renamed = { Me: 'Chris', Wife: 'Diana' };
        if (Array.isArray(s.players)) s.players.forEach(p => { if (renamed[p.name]) p.name = renamed[p.name]; });
        return { ...def, ...s, settings: { ...def.settings, ...s.settings } };
      }
    } catch (e) { /* fall through */ }
    return defaultState();
  }
  function save() { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }

  let state = load();
  const runtime = {};
  let busy = false;

  function initRuntime() {
    const last = state.history[0]?.picks || {};
    state.players.forEach(p => {
      const id = last[p.id]?.id;
      runtime[p.id] = { current: deckById(id) ? id : null, angle: 0, slots: [], step: 0, r: 0, scale: 1 };
    });
  }

  const deckById = id => state.decks.find(d => d.id === id);
  // Filters narrow both the Deck Pool list and what a spin can pick.
  const filtersActive = () => state.settings.filters.colors.length > 0 || state.settings.filters.preconOnly || state.settings.filters.hidePrecons;
  const passesFilters = d => {
    const f = state.settings.filters;
    if (f.preconOnly && !d.precon) return false;
    if (f.hidePrecons && d.precon) return false;
    if (f.colors.length && !f.colors.every(c => colorsOf(d).includes(c))) return false; // has every ticked colour
    return true;
  };
  const poolFor = pid => state.decks.filter(d => d.pools[pid] && passesFilters(d));
  const playerName = pid => state.players.find(p => p.id === pid)?.name || pid;
  const colorsOf = d => {
    const set = new Set([...(d.card?.colors || []), ...(d.partnerCard?.colors || [])]);
    return ['W', 'U', 'B', 'R', 'G'].filter(c => set.has(c));
  };
  const glowFor = d => { const c = colorsOf(d); return COLOR_HEX[c[0] || 'C'] || '#e8b64c'; };
  const gradientFor = d => {
    const c = colorsOf(d).map(x => COLOR_HEX[x]);
    if (!c.length) return 'linear-gradient(160deg,#4a4452,#1d1a22)';
    if (c.length === 1) c.push('#1d1a22');
    return `linear-gradient(160deg,${c.join(',')})`;
  };
  const MANA_NAME = { W: 'White', U: 'Blue', B: 'Black', R: 'Red', G: 'Green', C: 'Colorless' };
  const manaIcon = c => `<img class="mana" src="https://svgs.scryfall.io/card-symbols/${c}.svg" alt="${c}" title="${MANA_NAME[c]}" draggable="false">`;
  const pips = d => (colorsOf(d).length ? colorsOf(d) : ['C']).map(manaIcon).join('');

  // ---------- Scryfall ----------
  async function fetchCard(name) {
    const r = await fetch('https://api.scryfall.com/cards/named?fuzzy=' + encodeURIComponent(name));
    if (!r.ok) throw new Error('Card not found: ' + name);
    const c = await r.json();
    const face = c.image_uris ? c : (c.card_faces || [])[0];
    if (!face?.image_uris) throw new Error('No image for ' + name);
    return {
      name: c.name, image: face.image_uris.normal, art: face.image_uris.art_crop,
      colors: c.color_identity || [], typeLine: c.type_line, uri: c.scryfall_uri,
    };
  }

  let fetchChain = Promise.resolve();
  function queue(fn) {
    fetchChain = fetchChain.then(fn).catch(console.error).then(() => sleep(110)); // be polite to Scryfall
    return fetchChain;
  }
  function hydrate(deck) {
    return queue(async () => {
      if (deck.commander && !deck.card) {
        try { deck.card = await fetchCard(deck.commander); deck.cardError = false; }
        catch { deck.cardError = true; }
      }
      if (deck.partner && !deck.partnerCard) {
        try { deck.partnerCard = await fetchCard(deck.partner); deck.partnerError = false; }
        catch { deck.partnerError = true; }
      }
      save(); renderDecks(); renderAllMachines(); renderAllResults();
    });
  }

  // ---------- Sound ----------
  let actx;
  function audio() {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    return actx;
  }
  function tone(freq, start, dur, type = 'triangle', vol = 0.08) {
    const a = audio(), o = a.createOscillator(), g = a.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(vol, a.currentTime + start);
    g.gain.exponentialRampToValueAtTime(0.0001, a.currentTime + start + dur);
    o.connect(g).connect(a.destination);
    o.start(a.currentTime + start); o.stop(a.currentTime + start + dur + 0.02);
  }
  let lastTick = 0;
  function tick() {
    if (!state.settings.sound) return;
    const now = performance.now();
    if (now - lastTick < 28) return;
    lastTick = now;
    tone(1000 + Math.random() * 300, 0, 0.035, 'square', 0.03);
  }
  function clunk() { if (state.settings.sound) { tone(140, 0, 0.18, 'sine', 0.2); tone(90, 0.02, 0.2, 'sine', 0.15); } }
  function fanfare() {
    if (!state.settings.sound) return;
    [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.09, 0.35, 'triangle', 0.07));
    tone(1319, 0.36, 0.6, 'triangle', 0.05);
  }

  // Watches an animating element and ticks whenever a new card passes the payline.
  function trackTicks(indexFn, duration) {
    const end = performance.now() + duration + 100;
    let last = indexFn();
    (function loop() {
      const i = indexFn();
      if (i !== last) { tick(); last = i; }
      if (performance.now() < end) requestAnimationFrame(loop);
    })();
  }

  // ---------- Card element ----------
  function cardEl(deck) {
    const d = document.createElement('div');
    d.className = 'mtg-card';
    if (!deck) {
      d.classList.add('back');
      d.innerHTML = '<span>?</span>';
      return d;
    }
    d.style.setProperty('--glow', glowFor(deck));
    if (deck.card?.image) {
      const img = new Image();
      img.src = deck.card.image; img.alt = deck.card.name; img.draggable = false;
      d.appendChild(img);
    } else {
      d.classList.add('placeholder');
      d.style.background = gradientFor(deck);
      d.innerHTML = `<div class="ph-name">${esc(deck.name)}</div><div class="ph-cmd">${esc(deck.commander)}</div>`;
    }
    return d;
  }

  // ---------- Stage ----------
  const machineEl = pid => $(`.player[data-player="${pid}"] .machine`);
  const resultEl = pid => $(`.player[data-player="${pid}"] .result`);

  function buildStage() {
    const stage = $('#stage');
    stage.innerHTML = '';
    state.players.forEach((p, i) => {
      const col = document.createElement('div');
      col.className = 'player';
      col.dataset.player = p.id;
      col.innerHTML = `
        <input class="player-name" maxlength="20" value="${esc(p.name)}" aria-label="Player name" title="Click to rename">
        <div class="machine"></div>
        <div class="result" aria-live="polite"></div>
        <div class="player-foot"><span class="pool-count"></span><button type="button" class="btn ghost small respin">Re-spin</button></div>`;
      stage.appendChild(col);
      if (i === 0) {
        const c = document.createElement('div');
        c.className = 'center';
        c.innerHTML = '<div class="vs">VS</div><button type="button" id="btn-spin" class="spin-btn"><span>SPIN</span></button>';
        stage.appendChild(c);
      }
    });
  }

  function renderAllMachines() { if (!busy) state.players.forEach(p => renderMachine(p.id)); }
  function renderMachine(pid) {
    const m = machineEl(pid);
    const keepWin = m.classList.contains('win');
    m.className = 'machine mode-' + state.settings.mode + (keepWin ? ' win' : '');
    if (state.settings.mode === 'slot') buildSlotIdle(pid);
    else buildCarousel(pid);
    const n = poolFor(pid).length;
    $(`.player[data-player="${pid}"] .pool-count`).textContent = `${n} deck${n === 1 ? '' : 's'} in pool`;
  }

  // --- Slot reel ---
  function slotGeometry(win, strip) {
    const cardH = strip.firstChild.offsetHeight;
    const itemH = cardH + SLOT_GAP;
    const top = (win.clientHeight - cardH) / 2;
    return { itemH, offset: i => top - i * itemH, indexAt: y => Math.round((top - y) / itemH) };
  }
  function buildSlotIdle(pid) {
    const m = machineEl(pid);
    m.innerHTML = '<div class="reel-window"><div class="strip"></div><div class="payline"></div></div>';
    const win = $('.reel-window', m), strip = $('.strip', m);
    strip.appendChild(cardEl(deckById(runtime[pid].current)));
    strip.style.transform = `translate3d(0,${slotGeometry(win, strip).offset(0)}px,0)`;
  }
  function spinSlot(pid, deck, duration, order) {
    const pool = poolFor(pid);
    const m = machineEl(pid);
    m.innerHTML = '<div class="reel-window"><div class="strip"></div><div class="payline"></div></div>';
    const win = $('.reel-window', m), strip = $('.strip', m);

    const items = [deckById(runtime[pid].current) || null];
    const fillers = 26 + order * 9;
    let prev = items[0];
    for (let i = 0; i < fillers; i++) {
      let d = pick(pool);
      if (pool.length > 1) while (d === prev) d = pick(pool);
      items.push(d); prev = d;
    }
    const target = items.length;
    items.push(deck, pick(pool), pick(pool));
    items.forEach(d => strip.appendChild(cardEl(d)));

    const g = slotGeometry(win, strip);
    strip.style.transition = 'none';
    strip.style.transform = `translate3d(0,${g.offset(0)}px,0)`;
    void strip.offsetHeight; // commit start position before animating
    strip.style.transition = `transform ${duration}ms cubic-bezier(.12,.7,.18,1)`;
    strip.style.transform = `translate3d(0,${g.offset(target)}px,0)`;
    m.classList.add('spinning');
    trackTicks(() => g.indexAt(new DOMMatrixReadOnly(getComputedStyle(strip).transform).m42), duration);

    return waitTransition(strip, duration).then(() => {
      m.classList.remove('spinning');
      strip.children[target].classList.add('landed');
      win.classList.add('clunk');
    });
  }

  // --- 3D carousel ---
  function ringTransform(rt, angle) {
    return `scale3d(${rt.scale},${rt.scale},${rt.scale}) translateZ(${-rt.r}px) rotateY(${angle}deg)`;
  }
  function buildCarousel(pid, showWinner = true) {
    const rt = runtime[pid];
    const pool = poolFor(pid);
    const m = machineEl(pid);
    if (!pool.length) {
      m.innerHTML = '<div class="carousel empty"><div class="mtg-card back"><span>?</span></div></div>';
      rt.slots = [];
      return;
    }
    m.innerHTML = '<div class="carousel"><div class="ring"></div></div>';
    const ring = $('.ring', m);
    const slots = [];
    while (slots.length < MIN_CAROUSEL_SLOTS || slots.length < pool.length) slots.push(...pool);
    const n = slots.length, step = 360 / n;
    const r = Math.round((CAROUSEL_W + 18) / 2 / Math.tan(Math.PI / n));
    const avail = Math.min(440, (m.parentElement.clientWidth || 440) - 40);
    rt.scale = Math.min(1, avail / (2 * r + CAROUSEL_W));
    slots.forEach((d, i) => {
      const el = cardEl(d);
      el.style.transform = `rotateY(${i * step}deg) translateZ(${r}px)`;
      ring.appendChild(el);
    });
    let idx = slots.findIndex(d => d.id === rt.current);
    if (idx < 0) idx = 0;
    Object.assign(rt, { slots, step, r, angle: -idx * step });
    ring.style.transition = 'none';
    ring.style.transform = ringTransform(rt, rt.angle);
    if (rt.current && slots[idx].id === rt.current) {
      ring.children[idx].classList.add('landed');
      if (showWinner) showCarouselWinner(pid, slots[idx], false);
    }
  }
  // The ring shrinks as the pool grows, so the winner is shown at full slot-card size in front of it.
  function showCarouselWinner(pid, deck, animate) {
    const car = $('.carousel', machineEl(pid));
    if (!car) return;
    const el = cardEl(deck);
    el.classList.add('landed', 'carousel-winner');
    if (animate) el.classList.add('pop');
    car.appendChild(el);
    car.classList.add('has-winner');
  }
  function spinCarousel(pid, deck, duration) {
    buildCarousel(pid, false);
    const rt = runtime[pid];
    const m = machineEl(pid), ring = $('.ring', m);
    ring.querySelectorAll('.landed').forEach(el => el.classList.remove('landed'));
    const candidates = rt.slots.map((d, i) => (d.id === deck.id ? i : -1)).filter(i => i >= 0);
    const idx = pick(candidates);
    const desired = -idx * rt.step;
    const base = rt.angle - 360 * 3; // at least three full turns
    const target = desired + 360 * Math.floor((base - desired) / 360);
    void ring.offsetHeight;
    ring.style.transition = `transform ${duration}ms cubic-bezier(.1,.6,.16,1)`;
    ring.style.transform = ringTransform(rt, target);
    rt.angle = target;
    m.classList.add('spinning');
    const n = rt.slots.length;
    trackTicks(() => {
      const mx = new DOMMatrixReadOnly(getComputedStyle(ring).transform);
      const a = Math.atan2(-mx.m13, mx.m11) * 180 / Math.PI;
      return ((Math.round(-a / rt.step) % n) + n) % n;
    }, duration);
    return waitTransition(ring, duration).then(() => {
      m.classList.remove('spinning');
      ring.children[idx].classList.add('landed');
      showCarouselWinner(pid, deck, true);
    });
  }

  function waitTransition(el, duration) {
    return new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; el.removeEventListener('transitionend', onEnd); resolve(); } };
      const onEnd = e => { if (e.target === el) finish(); };
      el.addEventListener('transitionend', onEnd);
      setTimeout(finish, duration + 300); // safety net
    });
  }

  // ---------- Results ----------
  function renderAllResults() { if (!busy) state.players.forEach(p => renderResult(p.id)); }
  function renderResult(pid, animate) {
    const el = resultEl(pid);
    const d = deckById(runtime[pid].current);
    if (!d) {
      el.innerHTML = `<div class="result-hint">${poolFor(pid).length ? 'Press spin to choose a deck' : 'No decks in this pool yet'}</div>`;
      return;
    }
    const cmd = [d.card?.name || d.commander, d.partner && (d.partnerCard?.name || d.partner)].filter(Boolean).join(' & ');
    el.innerHTML = `
      <div class="result-name">${esc(d.name)}${d.precon ? ' <span class="precon-tag">Precon</span>' : ''}</div>
      <div class="result-cmd">${pips(d)} <span>${esc(cmd)}</span></div>
      ${d.theme ? `<div class="result-theme">${esc(d.theme)}</div>` : ''}
      ${d.partnerCard?.image ? `<img class="result-partner" src="${esc(d.partnerCard.image)}" alt="${esc(d.partnerCard.name)}">` : ''}`;
    if (animate) { el.classList.remove('reveal'); void el.offsetWidth; el.classList.add('reveal'); }
  }

  function celebrate(pid, deck) {
    const m = machineEl(pid);
    m.style.setProperty('--glow', glowFor(deck));
    m.classList.remove('win'); void m.offsetWidth; m.classList.add('win');
    const colors = colorsOf(deck).map(c => COLOR_HEX[c]);
    colors.push('#e8b64c', '#fff3c4');
    for (let i = 0; i < 44; i++) {
      const s = document.createElement('span');
      s.className = 'spark';
      const a = Math.random() * Math.PI * 2, dist = 120 + Math.random() * 170;
      s.style.setProperty('--c', pick(colors));
      s.style.setProperty('--dx', `${Math.cos(a) * dist}px`);
      s.style.setProperty('--dy', `${Math.sin(a) * dist - 40}px`);
      s.style.setProperty('--rot', `${Math.random() * 720 - 360}deg`);
      s.style.animationDelay = `${Math.random() * 120}ms`;
      m.appendChild(s);
      setTimeout(() => s.remove(), 1700);
    }
  }

  // ---------- Spin ----------
  async function spin(pids) {
    if (busy) return;
    const active = state.players.map(p => p.id).filter(id => pids.includes(id) && poolFor(id).length);
    if (!active.length) { toast('Add some decks to the pool first!'); return; }
    if (active.length < pids.length) toast(`${pids.filter(p => !active.includes(p)).map(playerName).join(', ')} has no decks in their pool${filtersActive() ? ' that match the filters' : ''}`);

    setBusy(true);
    const picks = {};
    const fixed = state.players.filter(p => !active.includes(p.id)).map(p => runtime[p.id].current).filter(Boolean);
    // Smallest pool picks first so "no duplicates" never strands someone with nothing.
    [...active].sort((a, b) => poolFor(a).length - poolFor(b).length).forEach(pid => {
      let pool = poolFor(pid);
      if (state.settings.noDuplicates) {
        const taken = [...fixed, ...Object.values(picks).map(d => d.id)];
        const free = pool.filter(d => !taken.includes(d.id));
        if (free.length) pool = free;
      }
      picks[pid] = pick(pool);
    });

    active.forEach(pid => {
      machineEl(pid).classList.remove('win');
      resultEl(pid).innerHTML = '<div class="result-hint shuffling">Shuffling…</div>';
    });

    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    await Promise.all(active.map((pid, i) => {
      const dur = reduce ? 700 : 3400 + i * 1100;
      const run = state.settings.mode === 'slot' ? spinSlot(pid, picks[pid], dur, i) : spinCarousel(pid, picks[pid], dur);
      return run.then(() => {
        runtime[pid].current = picks[pid].id;
        clunk();
        renderResult(pid, true);
        celebrate(pid, picks[pid]);
      });
    }));
    fanfare();

    state.history.unshift({
      at: Date.now(),
      picks: Object.fromEntries(state.players.map(p => {
        const d = deckById(runtime[p.id].current);
        return [p.id, d ? { id: d.id, name: d.name } : null];
      })),
    });
    state.history = state.history.slice(0, 15);
    save();
    renderHistory();
    setBusy(false);
  }

  function setBusy(b) {
    busy = b;
    document.querySelectorAll('#btn-spin, .respin, .segmented button').forEach(el => { el.disabled = b; });
  }

  // ---------- Deck pool UI ----------
  let editingId = null;

  function renderDecks() {
    const grid = $('#deck-grid');
    if (!state.decks.length) {
      grid.innerHTML = '<p class="empty">No decks yet. Add your first commander above.</p>';
      $('#filter-count').textContent = '';
      return;
    }
    const shown = state.decks.filter(passesFilters);
    $('#filter-count').textContent = filtersActive() ? `Showing ${shown.length} of ${state.decks.length} decks. Spins only pick from these.` : '';
    if (!shown.length) {
      grid.innerHTML = '<p class="empty">No decks match these filters.</p>';
      return;
    }
    grid.innerHTML = shown.map(d => {
      const cmdName = d.card?.name || d.commander;
      const partnerName = d.partner ? (d.partnerCard?.name || d.partner) : '';
      const art = d.card?.art ? `background-image:url('${esc(d.card.art)}')` : `background:${gradientFor(d)}`;
      const warn = (d.cardError || d.partnerError)
        ? `<div class="warn">⚠ Couldn't find ${esc(d.cardError ? d.commander : d.partner)} on Scryfall. Check the spelling.</div>` : '';
      const chips = state.players.map(p =>
        `<button type="button" class="chip ${d.pools[p.id] ? 'on' : ''}" data-act="toggle" data-pid="${p.id}" aria-pressed="${!!d.pools[p.id]}">${d.pools[p.id] ? '✓' : '+'} ${esc(p.name)}</button>`
      ).join('');
      return `
        <article class="deck-tile ${editingId === d.id ? 'editing' : ''}" data-id="${d.id}">
          <div class="deck-art" style="${art}" tabindex="0" role="button" aria-label="View full card for ${esc(d.name)}">${d.precon ? '<span class="precon-badge" title="Unchanged preconstructed deck">Precon</span>' : ''}<div class="pips">${pips(d)}</div></div>
          <div class="deck-body">
            <h3>${esc(d.name)}</h3>
            <div class="cmd">${esc(cmdName)}${partnerName ? ` &amp; ${esc(partnerName)}` : ''}</div>
            ${d.theme ? `<p class="theme">${esc(d.theme)}</p>` : ''}
            ${warn}
            <div class="chips">${chips}</div>
            <div class="tile-actions">
              <button type="button" class="link" data-act="edit">Edit</button>
              <button type="button" class="link danger" data-act="delete">Remove</button>
            </div>
          </div>
        </article>`;
    }).join('');
  }

  function renderHistory() {
    const ol = $('#history');
    if (!state.history.length) { ol.innerHTML = '<li class="empty">No games yet.</li>'; return; }
    const fmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    ol.innerHTML = state.history.map(h => {
      const parts = state.players.map(p => `<b>${esc(p.name)}</b> ${esc(h.picks[p.id]?.name || '—')}`);
      return `<li><time>${fmt.format(h.at)}</time><span>${parts.join(' <em>vs</em> ')}</span></li>`;
    }).join('');
  }

  function renderSettings() {
    document.querySelectorAll('.segmented button').forEach(b => b.classList.toggle('active', b.dataset.mode === state.settings.mode));
    $('#opt-nodupe').checked = state.settings.noDuplicates;
    const f = state.settings.filters;
    document.querySelectorAll('#filters input[data-color]').forEach(i => { i.checked = f.colors.includes(i.dataset.color); });
    $('#filter-precon').checked = f.preconOnly;
    $('#filter-noprecon').checked = !!f.hidePrecons;
    $('#btn-clear-filters').hidden = !filtersActive();
    $('#btn-sound').textContent = state.settings.sound ? '🔊' : '🔇';
  }

  // Scryfall's 'large' image is sharper than the 'normal' one stored for the reels.
  const largeImage = url => url.replace('/normal/', '/large/');
  function openCardView(deck) {
    const cards = [[deck.card, deck.commander], deck.partner ? [deck.partnerCard, deck.partner] : null].filter(Boolean);
    $('#card-view-body').innerHTML = `
      <h3>${esc(deck.name)}${deck.precon ? ' <span class="precon-tag">Precon</span>' : ''}</h3>
      <div class="card-view-cards">${cards.map(([c, name]) => c?.image
        ? `<a href="${esc(c.uri)}" target="_blank" rel="noopener" title="Open on Scryfall"><img src="${esc(largeImage(c.image))}" alt="${esc(c.name)}"></a>`
        : `<div class="card-view-missing">No image found for ${esc(name)}</div>`).join('')}</div>
      ${deck.theme ? `<p class="result-theme">${esc(deck.theme)}</p>` : ''}`;
    $('#card-view').showModal();
  }
  function resetForm() {
    editingId = null;
    $('#deck-form').reset();
    $('#btn-save').textContent = 'Add deck';
    $('#btn-cancel').hidden = true;
  }

  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
  }

  function renderAll() {
    renderSettings(); renderDecks(); renderHistory(); renderAllMachines(); renderAllResults();
  }

  // ---------- Events ----------
  function bindEvents() {
    $('#stage').addEventListener('click', e => {
      if (e.target.closest('#btn-spin')) spin(state.players.map(p => p.id));
      const respin = e.target.closest('.respin');
      if (respin) spin([respin.closest('.player').dataset.player]);
    });
    $('#stage').addEventListener('input', e => {
      if (!e.target.classList.contains('player-name')) return;
      const p = state.players.find(x => x.id === e.target.closest('.player').dataset.player);
      p.name = e.target.value.trim() || p.id;
      save(); renderDecks(); renderHistory();
    });

    document.querySelector('.segmented').addEventListener('click', e => {
      const b = e.target.closest('button[data-mode]');
      if (!b || busy) return;
      state.settings.mode = b.dataset.mode;
      save(); renderSettings(); renderAllMachines();
    });
    // Filters
    document.querySelectorAll('#filters input[data-color]').forEach(i => { i.insertAdjacentHTML('afterend', manaIcon(i.dataset.color)); });
    const applyFilters = () => { save(); renderSettings(); renderDecks(); renderAllMachines(); renderAllResults(); };
    $('#filters').addEventListener('change', e => {
      const f = state.settings.filters;
      if (e.target.dataset.color) f.colors = [...document.querySelectorAll('#filters input[data-color]:checked')].map(i => i.dataset.color);
      // "Precons only" and "Hide precons" can't both be on: ticking one unticks the other.
      else if (e.target.id === 'filter-precon') { f.preconOnly = e.target.checked; if (f.preconOnly) f.hidePrecons = false; }
      else if (e.target.id === 'filter-noprecon') { f.hidePrecons = e.target.checked; if (f.hidePrecons) f.preconOnly = false; }
      applyFilters();
    });
    $('#btn-clear-filters').addEventListener('click', () => { state.settings.filters = { colors: [], preconOnly: false, hidePrecons: false }; applyFilters(); });
    $('#opt-nodupe').addEventListener('change', e => { state.settings.noDuplicates = e.target.checked; save(); });
    $('#btn-sound').addEventListener('click', () => { state.settings.sound = !state.settings.sound; save(); renderSettings(); });

    document.addEventListener('keydown', e => {
      if (e.code !== 'Space' || e.repeat) return;
      if ($('#card-view').open) return;
      if (e.target.closest('input, textarea, button, select, label')) return;
      e.preventDefault();
      spin(state.players.map(p => p.id));
    });

    // Full card view
    const view = $('#card-view');
    view.addEventListener('click', e => { if (e.target === view || e.target.closest('.card-view-close')) view.close(); });
    $('#deck-grid').addEventListener('keydown', e => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('deck-art')) { e.preventDefault(); const d = deckById(e.target.closest('.deck-tile').dataset.id); if (d) openCardView(d); }
    });

    // Deck form
    $('#deck-form').addEventListener('submit', e => {
      e.preventDefault();
      const f = new FormData(e.target);
      const data = {
        name: f.get('name').trim(), commander: f.get('commander').trim(),
        partner: f.get('partner').trim(), theme: f.get('theme').trim(),
        precon: f.get('precon') === 'on',
      };
      if (!data.commander) return;
      if (!data.name) data.name = data.commander;
      let deck;
      if (editingId && (deck = deckById(editingId))) {
        if (deck.commander !== data.commander) { deck.card = null; deck.cardError = false; }
        if (deck.partner !== data.partner) { deck.partnerCard = null; deck.partnerError = false; }
        Object.assign(deck, data);
        toast(`Updated ${data.name}`);
      } else {
        deck = { id: uid(), ...data, pools: Object.fromEntries(state.players.map(p => [p.id, true])), card: null, partnerCard: null };
        state.decks.push(deck);
        toast(`Added ${data.name}`);
      }
      save(); resetForm(); renderAll(); hydrate(deck);
    });
    $('#btn-cancel').addEventListener('click', () => { resetForm(); renderDecks(); });

    // Commander name autocomplete
    let acTimer;
    $('#deck-form').addEventListener('input', e => {
      if (!['commander', 'partner'].includes(e.target.name)) return;
      clearTimeout(acTimer);
      const q = e.target.value.trim();
      if (q.length < 3) return;
      acTimer = setTimeout(async () => {
        try {
          const r = await fetch('https://api.scryfall.com/cards/autocomplete?q=' + encodeURIComponent(q));
          const j = await r.json();
          $('#cmd-suggest').innerHTML = (j.data || []).map(n => `<option value="${esc(n)}">`).join('');
        } catch { /* offline: no suggestions */ }
      }, 250);
    });

    // Deck tiles
    $('#deck-grid').addEventListener('click', e => {
      const tile = e.target.closest('.deck-tile');
      if (!tile) return;
      const deck = deckById(tile.dataset.id);
      if (!deck) return;
      const btn = e.target.closest('[data-act]');
      if (!btn) { openCardView(deck); return; } // clicking anywhere else on the tile shows the full card
      if (btn.dataset.act === 'toggle') {
        deck.pools[btn.dataset.pid] = !deck.pools[btn.dataset.pid];
        save(); renderDecks(); renderAllMachines(); renderAllResults();
      } else if (btn.dataset.act === 'edit') {
        editingId = deck.id;
        const form = $('#deck-form');
        ['name', 'commander', 'partner', 'theme'].forEach(k => { form.elements[k].value = deck[k] || ''; });
        form.elements.precon.checked = !!deck.precon;
        $('#btn-save').textContent = 'Save changes';
        $('#btn-cancel').hidden = false;
        renderDecks();
        form.scrollIntoView({ behavior: 'smooth', block: 'center' });
        form.elements.name.focus();
      } else if (btn.dataset.act === 'delete') {
        if (!confirm(`Remove "${deck.name}" from your decks?`)) return;
        state.decks = state.decks.filter(d => d !== deck);
        if (editingId === deck.id) resetForm();
        save(); renderAll();
      }
    });

    // Backup / restore
    $('#btn-export').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify({ players: state.players, decks: state.decks, settings: state.settings }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'commander-decks.json';
      a.click();
      URL.revokeObjectURL(a.href);
    });
    $('#file-import').addEventListener('change', async e => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (!Array.isArray(data.decks)) throw new Error('missing decks');
        if (!confirm(`Replace your current decks with ${data.decks.length} deck(s) from this file?`)) return;
        state.decks = data.decks;
        if (Array.isArray(data.players)) state.players = data.players;
        if (data.settings) state.settings = { ...state.settings, ...data.settings };
        save(); buildStage(); initRuntime(); renderAll();
        state.decks.forEach(d => { if (!d.card) hydrate(d); });
        toast('Decks imported');
      } catch (err) {
        toast("That file doesn't look like a deck export");
      }
    });
    $('#btn-reset').addEventListener('click', () => {
      const n = (window.SEED_DECKS || []).length;
      if (!confirm(`Replace your current decks with the ${n} deck(s) in the starter list? (History is kept.)`)) return;
      state.decks = (window.SEED_DECKS || []).map(seedToDeck);
      save(); initRuntime(); renderAll();
      state.decks.forEach(hydrate);
    });
    $('#btn-clear-history').addEventListener('click', () => {
      if (!state.history.length || !confirm('Clear matchup history?')) return;
      state.history = [];
      save(); renderHistory();
    });

    let resizeTimer;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(renderAllMachines, 200); // card size changes at the phone breakpoint
    });
  }

  // ---------- Boot ----------
  buildStage();
  initRuntime();
  bindEvents();
  renderAll();
  state.decks.forEach(d => { if (!d.card || (d.partner && !d.partnerCard)) hydrate(d); });
})();

// ==UserScript==
// @name         Triangulet Pack Opener v2
// @namespace    vanta.tpo
// @version      2.2.0
// @description  Serial capsule opener: adaptive rate control, retry/backoff, persistent collection stats, real UI.
// @author       VANTA
// @match        *://triangulet2.com/*
// @match        *://*.triangulet2.com/*
// @match        *://triangulet.com/*
// @match        *://*.triangulet.com/*
// @run-at       document-idle
// @noframes
// @grant        unsafeWindow
// ==/UserScript==

(function () {
  'use strict';

  const PAGE = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;

  const CFG = {
    defaultRate: 6,
    minRate: 1,
    maxRate: 20,
    logCap: 1500,
    domLogRows: 120,
    saveDebounceMs: 400,
    maxBackoffMs: 20000,
  };

  const RARITY = {
    Common:    { color: '#9aa0a6', rank: 0 },
    Uncommon:  { color: '#4caf50', rank: 1 },
    Rare:      { color: '#2196f3', rank: 2 },
    Epic:      { color: '#f44336', rank: 3 },
    Legendary: { color: '#ff9800', rank: 4 },
    Chroma:    { color: '#add8e6', rank: 5 },
    Mystical:  { color: '#9370db', rank: 6 },
  };

  const STORE_KEY = 'tpo.v2.state';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /* ---------------- rate limiter ---------------- */

  class RateLimiter {
    constructor(rps) {
      this.base = 1000 / rps;
      this.interval = this.base;
      this.next = 0;
    }
    setRate(rps) {
      this.base = 1000 / Math.max(CFG.minRate, Math.min(CFG.maxRate, rps));
      this.interval = Math.min(this.interval, this.base);
    }
    penalize() { this.interval = Math.min(this.interval * 1.5, 4000); }
    recover() { this.interval = Math.max(this.base, this.interval * 0.98); }
    async wait() {
      const now = performance.now();
      const t = Math.max(now, this.next);
      this.next = t + this.interval;
      if (t > now) await sleep(t - now);
    }
  }

  /* ---------------- api ---------------- */

  class Api {
    token() {
      let g = null;
      try {
        const evalFn = PAGE.eval || window.eval;
        g = evalFn('(typeof triangulet !== "undefined" && triangulet) ? triangulet : null');
      } catch (e) {
        console.warn('[TPO] eval token read failed:', e);
      }
      if (!g) {
        try { g = PAGE.triangulet; } catch {}
      }

      let t = g && (g.tokenraw || g.token);

      if (!t) {
        const keys = ['token', 'triangulet_token', 'authToken', 'tokenraw'];
        for (const k of keys) {
          try {
            const v = localStorage.getItem(k);
            if (v) { t = v; break; }
          } catch {}
        }
      }

      if (!t) {
        throw Object.assign(new Error('not logged in (triangulet.tokenraw missing)'), { fatal: true });
      }
      return t;
    }

    async request(path, opts = {}) {
      let res;
      try {
        res = await fetch(path, {
          ...opts,
          cache: 'no-store',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            authorization: this.token(),
            ...(opts.headers || {}),
          },
        });
      } catch (e) {
        throw Object.assign(new Error('network: ' + e.message), { transient: true });
      }

      if (res.status === 401 || res.status === 403) {
        throw Object.assign(new Error('auth rejected (' + res.status + ')'), { fatal: true, status: res.status });
      }

      if (res.status === 429 || res.status >= 500) {
        const ra = res.headers.get('Retry-After');
        const err = Object.assign(new Error('HTTP ' + res.status), { status: res.status });
        err.retryAfter = ra != null && ra !== '' ? Number(ra) * 1000 : null;
        throw err;
      }

      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw Object.assign(new Error('non-JSON response (' + res.status + ')'), { status: res.status });
      }

      if (data && data.error) {
        throw Object.assign(new Error(String(data.error)), { fatal: true });
      }
      return data;
    }

    async packs() {
      const json = await this.request('/data/trians', { method: 'GET' });
      const caps = (json && (json.ValuesnCapsules || (json.values && json.values.capsules) || json.capsules)) || [];
      return caps.map((x) => (typeof x === 'string' ? x : x && x.name)).filter(Boolean);
    }

    async open(capsule) {
      const r = await this.request('/api/open', {
        method: 'POST',
        body: JSON.stringify({ capsule }),
      });
      if (r && r.trian == null) {
        throw Object.assign(new Error('response has no trian'), { transient: true });
      }
      return r;
    }
  }

  /* ---------------- store ---------------- */

  class Store {
    constructor(key, logCap) {
      this.key = key;
      this.logCap = logCap;
      this.data = this.load();
      this.flat = new Map();
      this.saveTimer = 0;
      this.rebuildFlat();
    }

    defaults() {
      return { version: 2, capsule: null, opened: 0, uniques: 0, collected: {}, logs: [], best: null };
    }

    static migrateLegacy() {
      try {
        const raw = localStorage.getItem('autoOpenState');
        if (!raw) return null;
        const old = JSON.parse(raw);
        const out = {
          version: 2,
          capsule: old.packChoice || null,
          opened: old.opened | 0,
          uniques: 0,
          collected: old.collected || {},
          logs: [],
          best: null,
        };
        for (const l of old.logs || []) out.logs.push({ n: l.name, r: l.rarity, t: Date.now() });
        return out;
      } catch {
        return null;
      }
    }

    load() {
      let parsed = null;
      try {
        const raw = localStorage.getItem(this.key);
        if (raw) parsed = JSON.parse(raw);
      } catch {}
      if (!parsed) parsed = Store.migrateLegacy();
      const d = Object.assign(this.defaults(), parsed || {});
      if (!d.collected || typeof d.collected !== 'object') d.collected = {};
      if (!Array.isArray(d.logs)) d.logs = [];
      return d;
    }

    rebuildFlat() {
      this.flat.clear();
      for (const [rar, map] of Object.entries(this.data.collected)) {
        for (const [name, count] of Object.entries(map)) {
          const cur = this.flat.get(name) || { count: 0, rarity: rar };
          cur.count += count;
          this.flat.set(name, cur);
        }
      }
    }

    record(name, rarity, isNew) {
      const bag = (this.data.collected[rarity] ||= {});
      const count = (bag[name] = (bag[name] || 0) + 1);
      this.data.opened++;
      if (isNew) this.data.uniques++;

      const log = { n: name, r: rarity, t: Date.now() };
      this.data.logs.push(log);
      if (this.data.logs.length > this.logCap) {
        this.data.logs.splice(0, this.data.logs.length - this.logCap);
      }

      const prev = this.flat.get(name);
      if (prev) prev.count++;
      else this.flat.set(name, { count: 1, rarity });

      const rank = (RARITY[rarity] && RARITY[rarity].rank) ?? -1;
      const bestRank = this.data.best ? ((RARITY[this.data.best.r] || {}).rank ?? -1) : -1;
      if (rank > bestRank) this.data.best = { n: name, r: rarity, t: log.t };

      this.scheduleSave();
      return { name, rarity, count, opened: this.data.opened };
    }

    rarityTotals() {
      const out = {};
      for (const [rar, map] of Object.entries(this.data.collected)) {
        let n = 0;
        for (const v of Object.values(map)) n += v;
        out[rar] = n;
      }
      return out;
    }

    scheduleSave() {
      if (this.saveTimer) return;
      this.saveTimer = setTimeout(() => {
        this.saveTimer = 0;
        this.save();
      }, CFG.saveDebounceMs);
    }

    save() {
      try {
        localStorage.setItem(this.key, JSON.stringify(this.data));
      } catch {}
    }

    reset() {
      this.data = this.defaults();
      this.flat.clear();
      this.save();
    }
  }

  /* ---------------- ui ---------------- */

  const CSS = `
#tpo-root{position:fixed;top:12px;right:12px;width:322px;z-index:2147483000;
  font:12px/1.35 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#e8e8e8;
  background:rgba(14,14,16,.95);border:1px solid #2a2a30;border-radius:10px;
  box-shadow:0 12px 40px rgba(0,0,0,.55);backdrop-filter:blur(6px);user-select:none}
#tpo-root.collapsed #tpo-body{display:none}
#tpo-head{display:flex;align-items:center;justify-content:space-between;padding:9px 10px;
  border-bottom:1px solid #23232a;cursor:grab;letter-spacing:.09em;font-size:10.5px;color:#b9b9c2}
#tpo-head:active{cursor:grabbing}
#tpo-collapse{background:#23232a;border:0;color:#cfcfd6;width:20px;height:20px;border-radius:5px;cursor:pointer;line-height:1}
#tpo-body{padding:10px;display:flex;flex-direction:column;gap:8px}
.tpo-row{display:flex;gap:6px;align-items:center}
.tpo-row label{font-size:9.5px;letter-spacing:.08em;color:#77777f;min-width:52px}
#tpo-pack,#tpo-target{flex:1;background:#1b1b20;border:1px solid #2e2e36;color:#e8e8e8;
  border-radius:6px;padding:5px 7px;font:inherit;min-width:0}
#tpo-target{max-width:58px;text-align:center}
.tpo-btn{flex:1;background:#1f1f25;border:1px solid #33333c;color:#dcdce3;border-radius:6px;
  padding:6px 8px;font:inherit;letter-spacing:.06em;cursor:pointer;transition:background .12s,border-color .12s}
.tpo-btn:hover{background:#282830;border-color:#44444f}
.tpo-btn.primary{background:#2b1f3a;border-color:#6d4fa3;color:#d9c8ff}
.tpo-btn.primary:hover{background:#35254a}
.tpo-btn.danger{color:#ff9b9b;border-color:#4a2a2a}
.tpo-btn.danger:hover{background:#2c1a1a}
#tpo-status{font-size:10.5px;color:#8a8a93;min-height:15px;word-break:break-word}
#tpo-status.warn{color:#e0b060}
#tpo-status.err{color:#ff8080}
#tpo-status.ok{color:#7fd08a}
.tpo-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;padding:7px 0;
  border-top:1px solid #1f1f25;border-bottom:1px solid #1f1f25}
.tpo-grid>div{display:flex;flex-direction:column;gap:1px}
.tpo-grid b{font-size:13px;font-weight:600;color:#f0f0f5}
.tpo-grid span{font-size:8.5px;letter-spacing:.08em;color:#6e6e77}
#tpo-best{font-size:10.5px;color:#c9b6f0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tpo-bars{display:flex;flex-direction:column;gap:3px}
.tpo-bar{display:grid;grid-template-columns:70px 1fr 34px;gap:5px;align-items:center;font-size:9.5px}
.tpo-bar i{font-style:normal;color:#77777f;letter-spacing:.04em}
.tpo-bar u{display:block;height:4px;border-radius:2px;background:#1d1d23;overflow:hidden;text-decoration:none}
.tpo-bar u b{display:block;height:100%;width:0;border-radius:2px;transition:width .18s linear}
.tpo-bar em{font-style:normal;text-align:right;color:#9a9aa3}
#tpo-log{max-height:132px;overflow-y:auto;border-top:1px solid #1f1f25;padding-top:5px;
  display:flex;flex-direction:column;gap:2px;scrollbar-width:thin;scrollbar-color:#33333c transparent}
#tpo-log::-webkit-scrollbar{width:6px}
#tpo-log::-webkit-scrollbar-thumb{background:#33333c;border-radius:3px}
.tpo-logrow{display:flex;justify-content:space-between;gap:6px;font-size:10px;padding:1px 2px;border-radius:3px}
.tpo-logrow.fresh{animation:tpo-flash .5s ease-out}
.tpo-logrow .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tpo-logrow .x{color:#6e6e77;flex-shrink:0}
@keyframes tpo-flash{0%{background:rgba(147,112,219,.35)}100%{background:transparent}}
`;

  class UI {
    constructor() {
      this.root = null;
      this.refs = {};
      this.logRows = 0;
      this.onToggle = null;
      this.onStop = null;
      this.onExport = null;
      this.onReset = null;
      this.onPackChange = null;
      this.onSetToken = null;
    }

    mount() {
      if (document.getElementById('tpo-root')) return;

      const style = document.createElement('style');
      style.id = 'tpo-style';
      style.textContent = CSS;
      document.head.appendChild(style);

      const root = el('div');
      root.id = 'tpo-root';

      const head = el('div');
      head.id = 'tpo-head';
      head.appendChild(el('span', null, 'TRIANGULET // OPENER'));
      const collapse = el('button', null, '\u2212');
      collapse.id = 'tpo-collapse';
      collapse.title = 'collapse';
      collapse.addEventListener('click', (e) => {
        e.stopPropagation();
        root.classList.toggle('collapsed');
        collapse.textContent = root.classList.contains('collapsed') ? '+' : '\u2212';
      });
      head.appendChild(collapse);
      root.appendChild(head);

      const body = el('div');
      body.id = 'tpo-body';

      const packRow = el('div', 'tpo-row');
      packRow.appendChild(el('label', null, 'CAPSULE'));
      const select = el('select');
      select.id = 'tpo-pack';
      select.addEventListener('change', () => this.onPackChange && this.onPackChange(select.value));
      packRow.appendChild(select);
      body.appendChild(packRow);

      const targetRow = el('div', 'tpo-row');
      targetRow.appendChild(el('label', null, 'TARGET'));
      const target = el('input');
      target.id = 'tpo-target';
      target.type = 'number';
      target.min = '0';
      target.step = '1';
      target.value = '0';
      targetRow.appendChild(target);
      targetRow.appendChild(el('span', null, '0 = unlimited'));
      body.appendChild(targetRow);

      const btnRow = el('div', 'tpo-row');
      const toggle = el('button', 'tpo-btn primary', 'START');
      toggle.id = 'tpo-toggle';
      toggle.addEventListener('click', () => this.onToggle && this.onToggle());
      const stop = el('button', 'tpo-btn danger', 'STOP');
      stop.id = 'tpo-stop';
      stop.addEventListener('click', () => this.onStop && this.onStop());
      btnRow.appendChild(toggle);
      btnRow.appendChild(stop);
      body.appendChild(btnRow);

      const status = el('div', null, 'idle');
      status.id = 'tpo-status';
      body.appendChild(status);

      const tokenRow = el('div', 'tpo-row');
      tokenRow.appendChild(el('label', null, 'TOKEN'));
      const tokenInput = el('input');
      tokenInput.id = 'tpo-token';
      tokenInput.type = 'password';
      tokenInput.placeholder = 'paste token if auto-detect fails';
      tokenInput.style.flex = '1';
      tokenInput.style.background = '#1b1b20';
      tokenInput.style.border = '1px solid #2e2e36';
      tokenInput.style.color = '#e8e8e8';
      tokenInput.style.borderRadius = '6px';
      tokenInput.style.padding = '5px 7px';
      tokenInput.style.font = 'inherit';
      const tokenSet = el('button', 'tpo-btn', 'SET');
      tokenSet.addEventListener('click', () => this.onSetToken && this.onSetToken(tokenInput.value.trim()));
      tokenRow.appendChild(tokenInput);
      tokenRow.appendChild(tokenSet);
      body.appendChild(tokenRow);

      const grid = el('div', 'tpo-grid');
      const mk = (id, label) => {
        const d = el('div');
        const b = el('b', null, '0');
        b.id = id;
        d.appendChild(b);
        d.appendChild(el('span', null, label));
        return d;
      };
      grid.appendChild(mk('tpo-opened', 'opened'));
      grid.appendChild(mk('tpo-unique', 'new'));
      grid.appendChild(mk('tpo-rate', '0.0'));
      grid.appendChild(mk('tpo-rate-label', '/sec'));
      body.appendChild(grid);

      const best = el('div', null, 'best: \u2014');
      best.id = 'tpo-best';
      body.appendChild(best);

      const bars = el('div', 'tpo-bars');
      const barRefs = {};
      for (const rar of Object.keys(RARITY)) {
        const row = el('div', 'tpo-bar');
        row.appendChild(el('i', null, rar));
        const track = el('u');
        const fill = el('b');
        fill.style.background = RARITY[rar].color;
        track.appendChild(fill);
        row.appendChild(track);
        const count = el('em', null, '0');
        row.appendChild(count);
        bars.appendChild(row);
        barRefs[rar] = { fill, count };
      }
      body.appendChild(bars);

      const exportRow = el('div', 'tpo-row');
      const exp = el('button', 'tpo-btn', 'EXPORT JSON');
      exp.addEventListener('click', () => this.onExport && this.onExport());
      const reset = el('button', 'tpo-btn danger', 'RESET');
      reset.addEventListener('click', () => this.onReset && this.onReset());
      exportRow.appendChild(exp);
      exportRow.appendChild(reset);
      body.appendChild(exportRow);

      const log = el('div');
      log.id = 'tpo-log';
      body.appendChild(log);

      root.appendChild(body);
      document.documentElement.appendChild(root);

      this.root = root;
      this.refs = { select, target, toggle, stop, status, best, log, barRefs, tokenInput, tokenSet };
      this.makeDraggable(head, root);

      document.addEventListener('keydown', (e) => {
        if (!e.altKey || !e.shiftKey) return;
        const k = e.key.toLowerCase();
        if (k === 'o') { e.preventDefault(); this.onToggle && this.onToggle(); }
        else if (k === 's') { e.preventDefault(); this.onStop && this.onStop(); }
        else if (k === 'h') { e.preventDefault(); root.classList.toggle('collapsed'); }
      });
    }

    makeDraggable(handle, root) {
      let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;

      handle.addEventListener('pointerdown', (e) => {
        if (e.target && e.target.id === 'tpo-collapse') return;
        dragging = true;
        sx = e.clientX; sy = e.clientY;
        const r = root.getBoundingClientRect();
        ox = r.left; oy = r.top;
        root.style.left = r.left + 'px';
        root.style.top = r.top + 'px';
        root.style.right = 'auto';
        handle.setPointerCapture(e.pointerId);
      });

      handle.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const nx = Math.max(0, Math.min(window.innerWidth - 60, ox + e.clientX - sx));
        const ny = Math.max(0, Math.min(window.innerHeight - 30, oy + e.clientY - sy));
        root.style.left = nx + 'px';
        root.style.top = ny + 'px';
      });

      handle.addEventListener('pointerup', (e) => {
        dragging = false;
        try { handle.releasePointerCapture(e.pointerId); } catch {}
      });
    }

    setPacks(names, selected) {
      const sel = this.refs.select;
      sel.textContent = '';
      if (!names.length) {
        const o = el('option', null, '\u2014 waiting for packs \u2014');
        o.value = '';
        o.disabled = true;
        sel.appendChild(o);
        return;
      }
      for (const n of names) {
        const o = el('option', null, n);
        o.value = n;
        sel.appendChild(o);
      }
      if (selected && names.includes(selected)) sel.value = selected;
    }

    setStatus(text, kind) {
      const s = this.refs.status;
      s.textContent = text;
      s.className = kind || '';
    }

    setToggle(mode) {
      const t = this.refs.toggle;
      if (mode === 'running') t.textContent = 'PAUSE';
      else if (mode === 'paused') t.textContent = 'RESUME';
      else t.textContent = 'START';
    }

    render(store, rate, sessionOpened) {
      const d = store.data;
      document.getElementById('tpo-opened').textContent = d.opened.toLocaleString();
      document.getElementById('tpo-unique').textContent = d.uniques.toLocaleString();
      document.getElementById('tpo-rate').textContent = rate.toFixed(1);

      const b = d.best;
      this.refs.best.textContent = b ? 'best: ' + b.n + ' \u00b7 ' + b.r : 'best: \u2014';
      if (b) this.refs.best.style.color = (RARITY[b.r] || {}).color || '#c9b6f0';

      const totals = store.rarityTotals();
      const denom = Math.max(1, d.opened);
      for (const rar of Object.keys(RARITY)) {
        const n = totals[rar] || 0;
        const ref = this.refs.barRefs[rar];
        ref.count.textContent = n.toLocaleString();
        ref.fill.style.width = Math.min(100, (n / denom) * 100).toFixed(2) + '%';
      }
    }

    pushLog(name, rarity, count, isNew) {
      const log = this.refs.log;
      const row = el('div', 'tpo-logrow fresh');
      const nm = el('span', 'nm');
      const rar = el('span', null, rarity + ' ');
      rar.style.color = (RARITY[rarity] || {}).color || '#8a8a93';
      const label = el('span', null, name + (isNew ? ' \u2726' : ''));
      label.style.color = (RARITY[rarity] || {}).color || '#e8e8e8';
      nm.appendChild(rar);
      nm.appendChild(label);
      const x = el('span', 'x', '\u00d7' + count);
      row.appendChild(nm);
      row.appendChild(x);
      log.insertBefore(row, log.firstChild);

      this.logRows++;
      while (log.children.length > CFG.domLogRows) {
        log.removeChild(log.lastChild);
        this.logRows--;
      }
      setTimeout(() => row.classList.remove('fresh'), 600);
    }

    clearLog() {
      this.refs.log.textContent = '';
      this.logRows = 0;
    }
  }

  /* ---------------- engine ---------------- */

  class Engine {
    constructor(api, store, ui) {
      this.api = api;
      this.store = store;
      this.ui = ui;
      this.limiter = new RateLimiter(CFG.defaultRate);
      this.state = 'idle';
      this.sessionStart = 0;
      this.sessionOpened = 0;
      this.pullTimes = [];
      this.retries = 0;
      this.targetOpens = 0;
      this.capsule = null;
    }

    start() {
      if (this.state === 'running' || this.state === 'paused') return;
      const pack = this.ui.refs.select.value;
      if (!pack) {
        this.ui.setStatus('select a capsule first', 'err');
        return;
      }
      const rawTarget = parseInt(this.ui.refs.target.value, 10);
      this.targetOpens = Number.isFinite(rawTarget) && rawTarget > 0 ? rawTarget : 0;
      this.capsule = pack;
      this.store.data.capsule = pack;
      this.store.save();
      this.run();
    }

    pause() {
      if (this.state !== 'running') return;
      this.state = 'paused';
      this.ui.setToggle('paused');
      this.ui.setStatus('paused', 'warn');
    }

    resume() {
      if (this.state !== 'paused') return;
      this.state = 'running';
      this.ui.setToggle('running');
      this.ui.setStatus('running', 'ok');
    }

    stop() {
      if (this.state === 'idle') return;
      this.state = 'stopping';
      this.ui.setStatus('stopping\u2026', 'warn');
    }

    async run() {
      this.state = 'running';
      this.sessionStart = performance.now();
      this.sessionOpened = 0;
      this.pullTimes = [];
      this.retries = 0;
      this.ui.setToggle('running');
      this.ui.setStatus('running \u00b7 ' + this.capsule, 'ok');

      while (this.state === 'running' || this.state === 'paused') {
        while (this.state === 'paused') await sleep(120);
        if (this.state !== 'running') break;

        if (this.targetOpens > 0 && this.sessionOpened >= this.targetOpens) {
          this.ui.setStatus('target reached \u00b7 ' + this.sessionOpened, 'ok');
          break;
        }

        await this.limiter.wait();
        if (this.state !== 'running') break;

        let res;
        try {
          res = await this.openWithRetry();
        } catch (e) {
          this.ui.setStatus('stopped: ' + e.message, 'err');
          break;
        }
        if (!res) break;

        this.onPull(res);
      }

      this.state = 'idle';
      this.ui.setToggle(false);
      this.store.save();
      if (this.ui.refs.status.className !== 'err') {
        this.ui.setStatus('idle \u00b7 ' + this.sessionOpened + ' this session');
      }
    }

    async openWithRetry() {
      let attempt = 0;
      for (;;) {
        if (this.state !== 'running' && this.state !== 'paused') return null;
        while (this.state === 'paused') await sleep(120);
        if (this.state !== 'running') return null;

        try {
          return await this.api.open(this.capsule);
        } catch (e) {
          if (e.fatal) throw e;
          attempt++;
          this.retries++;

          const backoff = Math.min(CFG.maxBackoffMs, 400 * Math.pow(2, Math.min(attempt, 5)));
          const delay = Number.isFinite(e.retryAfter) && e.retryAfter != null
            ? e.retryAfter
            : backoff * (0.6 + Math.random() * 0.4);

          if (e.status === 429) this.limiter.penalize();
          this.ui.setStatus('retry ' + attempt + ' in ' + Math.round(delay) + 'ms \u00b7 ' + e.message, 'warn');

          let waited = 0;
          while (waited < delay) {
            if (this.state === 'stopping' || this.state === 'idle') return null;
            const step = Math.min(100, delay - waited);
            await sleep(step);
            waited += step;
          }
        }
      }
    }

    onPull(r) {
      const rarity = String(r.rarity || 'Unknown');
      const name = String(r.trian);
      const isNew = !!r.new;

      const rec = this.store.record(name, rarity, isNew);
      this.sessionOpened++;
      this.pullTimes.push(performance.now());
      const cutoff = performance.now() - 10000;
      while (this.pullTimes.length && this.pullTimes[0] < cutoff) this.pullTimes.shift();
      this.limiter.recover();

      const elapsedSec = Math.max(1, (performance.now() - this.sessionStart) / 1000);
      const rate = this.pullTimes.length / Math.min(10, elapsedSec);

      this.ui.render(this.store, rate, this.sessionOpened);
      this.ui.pushLog(name, rarity, rec.count, isNew);
      this.ui.setStatus('running \u00b7 ' + this.capsule + ' \u00b7 retries ' + this.retries, 'ok');

      if (this.targetOpens > 0 && this.sessionOpened >= this.targetOpens) {
        this.state = 'idle';
      }
    }
  }

  /* ---------------- boot ---------------- */

  function exportJson(store) {
    const blob = new Blob([JSON.stringify(store.data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'triangulet-opener-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  async function loadPacks(api, store, ui) {
    try {
      const packs = await api.packs();
      ui.setPacks(packs, store.data.capsule);
      ui.setStatus(packs.length ? 'ready \u00b7 ' + packs.length + ' capsules' : 'no capsules returned', packs.length ? 'ok' : 'err');
      return packs.length > 0;
    } catch (e) {
      ui.setPacks([], null);
      ui.setStatus(e.fatal ? 'not logged in \u2014 log in, then wait' : 'pack list failed: ' + e.message, 'err');
      return false;
    }
  }

  async function boot() {
    const api = new Api();
    const store = new Store(STORE_KEY, CFG.logCap);
    const ui = new UI();
    const engine = new Engine(api, store, ui);

    ui.mount();

    ui.onToggle = () => {
      if (engine.state === 'running') engine.pause();
      else if (engine.state === 'paused') engine.resume();
      else engine.start();
    };
    ui.onStop = () => engine.stop();
    ui.onPackChange = (v) => { if (v) { store.data.capsule = v; store.scheduleSave(); } };
    ui.onExport = () => exportJson(store);
    ui.onReset = () => {
      if (!confirm('Reset collection stats and history?')) return;
      engine.stop();
      store.reset();
      ui.clearLog();
      ui.render(store, 0, 0);
      ui.setStatus('state cleared', 'warn');
    };
    ui.onSetToken = (val) => {
      if (!val) return ui.setStatus('token empty', 'err');
      try {
        const evalFn = PAGE.eval || window.eval;
        evalFn('window.__tpo_manual_token = ' + JSON.stringify(val));
        const g = evalFn('(typeof triangulet !== "undefined" && triangulet) ? triangulet : null');
        if (g) {
          g.tokenraw = val;
          g.token = val;
        }
        PAGE.__tpo_manual_token = val;
        ui.setStatus('token set manually', 'ok');
        loadPacks(api, store, ui);
      } catch (e) {
        ui.setStatus('token set failed: ' + e.message, 'err');
      }
    };

    ui.render(store, 0, 0);

    const ok = await loadPacks(api, store, ui);
    if (!ok) {
      const poll = setInterval(async () => {
        try { api.token(); } catch { return; }
        clearInterval(poll);
        await loadPacks(api, store, ui);
      }, 2000);
    }

    window.addEventListener('beforeunload', () => store.save());
    PAGE.__tpo = { api, store, ui, engine };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
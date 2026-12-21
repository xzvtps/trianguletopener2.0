// ==UserScript==
// @name         Triangulet Pack Opener v3.1
// @namespace    vanta.tpo
// @version      3.1.0
// @description  Continuous-concurrency opener: no wave barrier, soft errors, client currency pin, net log, currency probe.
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
    defaultBurst: 8,          // concurrent requests in flight
    maxBurst: 100,
    defaultGap: 0,            // ms between launches (0 = max speed)
    logCap: 2000,
    domLogRows: 120,
    saveDebounceMs: 400,
    uiFlushMs: 100,
    pendingLogCap: 60,
    spoofCurrencyValue: 999999999,
    currencyPinIntervalMs: 500,
    netlogCap: 200,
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

  const STORE_KEY = 'tpo.v3.state';
  const CURRENCY_RE = /^(tokens?|tri(?:angulars?|s)?|coins?|curren(?:cy)?|money|balance|cash|credits?|points?|gems?|shards?)$/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function evalPage(expr) {
    try {
      const evalFn = PAGE.eval || window.eval;
      return evalFn(expr);
    } catch {
      return undefined;
    }
  }

  function readTriangulet() {
    let g = evalPage('(typeof triangulet !== "undefined" && triangulet) ? triangulet : null');
    if (!g) {
      try { g = PAGE.triangulet; } catch {}
    }
    return g || null;
  }

  /* ---------------- currency layer ---------------- */

  const Bypass = {
    enabled: true,
    origFetch: null,
    pinTimer: 0,
    netlog: [],

    init() {
      if (this.origFetch) return;
      this.origFetch = PAGE.fetch ? PAGE.fetch.bind(PAGE) : window.fetch.bind(window);

      const self = this;
      const patchedFetch = async function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const method = (init && init.method) || (input && input.method) || 'GET';
        const isTpo = !!(init && init.headers && (init.headers['x-tpo'] || init.headers['X-TPO']));

        const res = await self.origFetch(input, init);

        if (!isTpo) {
          try {
            const clone = res.clone();
            const text = await clone.text();
            self.netlog.push({
              t: Date.now(),
              method,
              url,
              body: init && typeof init.body === 'string' ? init.body.slice(0, 300) : null,
              status: res.status,
              resp: text.slice(0, 300),
            });
            if (self.netlog.length > CFG.netlogCap) self.netlog.shift();
          } catch {}
        }
        return res;
      };

      try {
        PAGE.fetch = patchedFetch;
        window.fetch = patchedFetch;
      } catch {}

      this.pinClientCurrency();
      this.pinTimer = setInterval(() => this.pinClientCurrency(), CFG.currencyPinIntervalMs);
    },

    scrubCurrencyObject(obj) {
      if (!obj || typeof obj !== 'object') return;
      for (const key of Object.keys(obj)) {
        const val = obj[key];
        if (typeof val === 'number' && CURRENCY_RE.test(key)) {
          obj[key] = CFG.spoofCurrencyValue;
        } else if (val && typeof val === 'object') {
          this.scrubCurrencyObject(val);
        }
      }
    },

    pinClientCurrency() {
      if (!this.enabled) return;
      const g = readTriangulet();
      if (g && typeof g === 'object') {
        for (const key of Object.keys(g)) {
          if (key === 'tokenraw' || key === 'token') continue;
          if (!CURRENCY_RE.test(key)) continue;
          const v = g[key];
          if (typeof v === 'number' && v < CFG.spoofCurrencyValue) {
            try { g[key] = CFG.spoofCurrencyValue; } catch {}
          }
        }
        for (const k of Object.keys(g)) {
          const sub = g[k];
          if (!sub || typeof sub !== 'object') continue;
          for (const k2 of Object.keys(sub)) {
            if (!CURRENCY_RE.test(k2)) continue;
            if (typeof sub[k2] === 'number' && sub[k2] < CFG.spoofCurrencyValue) {
              try { sub[k2] = CFG.spoofCurrencyValue; } catch {}
            }
          }
        }
      }

      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (!k || !/token|tri|coin|curren|balance|money|cash|gem|point/i.test(k)) continue;
          if (/tokenraw|auth/i.test(k)) continue;
          const raw = localStorage.getItem(k);
          if (!raw) continue;
          if (/^\d+$/.test(raw.trim())) {
            localStorage.setItem(k, String(CFG.spoofCurrencyValue));
          } else {
            try {
              const obj = JSON.parse(raw);
              if (obj && typeof obj === 'object') {
                this.scrubCurrencyObject(obj);
                localStorage.setItem(k, JSON.stringify(obj));
              }
            } catch {}
          }
        }
      } catch {}
    },

    setEnabled(v) {
      this.enabled = !!v;
      if (this.enabled) this.pinClientCurrency();
    },
  };

  /* ---------------- api ---------------- */

  class Api {
    token() {
      const g = readTriangulet();
      let t = g && (g.tokenraw || (typeof g.token === 'string' ? g.token : null));

      if (!t) {
        const evalToken = evalPage('(typeof triangulet !== "undefined" && triangulet) ? (triangulet.tokenraw || triangulet.token || null) : null');
        if (evalToken) t = evalToken;
      }

      if (!t) {
        const keys = ['tokenraw', 'token', 'triangulet_token', 'authToken', 'auth'];
        for (const k of keys) {
          try {
            const v = localStorage.getItem(k) || sessionStorage.getItem(k);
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
      const fetchFn = PAGE.fetch || window.fetch;
      let res;
      try {
        res = await fetchFn(path, {
          ...opts,
          cache: 'no-store',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            authorization: this.token(),
            'x-tpo': '1',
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
        const msg = String(data.error);
        const fatal = /auth|log\s*in|session|unauthor|forbidden|invalid\s*token/i.test(msg);
        throw Object.assign(new Error(msg), { fatal, status: res.status });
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
      return {
        version: 3,
        capsule: null,
        opened: 0,
        uniques: 0,
        collected: {},
        logs: [],
        best: null,
        settings: { burst: CFG.defaultBurst, gap: CFG.defaultGap, free: true },
      };
    }

    static migrateLegacy() {
      try {
        const raw = localStorage.getItem('autoOpenState');
        if (!raw) return null;
        const old = JSON.parse(raw);
        const out = {
          version: 3,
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
      for (const key of [this.key, 'tpo.v2.state']) {
        try {
          const raw = localStorage.getItem(key);
          if (raw) { parsed = JSON.parse(raw); if (parsed) break; }
        } catch {}
      }
      if (!parsed) parsed = Store.migrateLegacy();
      const d = Object.assign(this.defaults(), parsed || {});
      if (!d.collected || typeof d.collected !== 'object') d.collected = {};
      if (!Array.isArray(d.logs)) d.logs = [];
      d.settings = Object.assign({ burst: CFG.defaultBurst, gap: CFG.defaultGap, free: true }, d.settings || {});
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
#tpo-burst,#tpo-gap{width:54px;text-align:center;background:#1b1b20;border:1px solid #2e2e36;
  color:#e8e8e8;border-radius:6px;padding:5px 4px;font:inherit}
#tpo-free{width:14px;height:14px;accent-color:#8a63d2;cursor:pointer}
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
      this.onProbe = null;
      this.onPackChange = null;
      this.onBurstChange = null;
      this.onGapChange = null;
      this.onFreeChange = null;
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

      const settingsRow = el('div', 'tpo-row');
      settingsRow.appendChild(el('label', null, 'BURST'));
      const burstIn = el('input');
      burstIn.id = 'tpo-burst';
      burstIn.type = 'number';
      burstIn.min = '1';
      burstIn.max = String(CFG.maxBurst);
      burstIn.step = '1';
      burstIn.value = String(CFG.defaultBurst);
      burstIn.addEventListener('change', () => this.onBurstChange && this.onBurstChange(burstIn.value));
      settingsRow.appendChild(burstIn);

      const gapLbl = el('label', null, 'GAP');
      gapLbl.style.minWidth = '0';
      gapLbl.style.marginLeft = '6px';
      settingsRow.appendChild(gapLbl);
      const gapIn = el('input');
      gapIn.id = 'tpo-gap';
      gapIn.type = 'number';
      gapIn.min = '0';
      gapIn.step = '10';
      gapIn.value = String(CFG.defaultGap);
      gapIn.addEventListener('change', () => this.onGapChange && this.onGapChange(gapIn.value));
      settingsRow.appendChild(gapIn);

      const freeLbl = el('label', null, 'FREE');
      freeLbl.style.minWidth = '0';
      freeLbl.style.marginLeft = '6px';
      settingsRow.appendChild(freeLbl);
      const freeIn = el('input');
      freeIn.id = 'tpo-free';
      freeIn.type = 'checkbox';
      freeIn.checked = true;
      freeIn.addEventListener('change', () => this.onFreeChange && this.onFreeChange(freeIn.checked));
      settingsRow.appendChild(freeIn);
      body.appendChild(settingsRow);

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

      const toolRow = el('div', 'tpo-row');
      const probeBtn = el('button', 'tpo-btn', 'PROBE');
      probeBtn.addEventListener('click', () => this.onProbe && this.onProbe());
      const exp = el('button', 'tpo-btn', 'EXPORT');
      exp.addEventListener('click', () => this.onExport && this.onExport());
      const reset = el('button', 'tpo-btn danger', 'RESET');
      reset.addEventListener('click', () => this.onReset && this.onReset());
      toolRow.appendChild(probeBtn);
      toolRow.appendChild(exp);
      toolRow.appendChild(reset);
      body.appendChild(toolRow);

      const log = el('div');
      log.id = 'tpo-log';
      body.appendChild(log);

      root.appendChild(body);
      document.documentElement.appendChild(root);

      this.root = root;
      this.refs = { select, target, toggle, stop, status, best, log, barRefs, burstIn, gapIn, freeIn };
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

    render(store, rate) {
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

  /* ---------------- continuous pool engine ---------------- */

  class Engine {
    constructor(api, store, ui) {
      this.api = api;
      this.store = store;
      this.ui = ui;
      this.state = 'idle';
      this.sessionStart = 0;
      this.sessionOpened = 0;
      this.pullTimes = [];
      this.pendingLogs = [];
      this.errors = 0;
      this.targetOpens = 0;
      this.started = 0;
      this.inflight = 0;
      this.capsule = null;
      this.burst = CFG.defaultBurst;
      this.gap = CFG.defaultGap;
      this.fatalError = null;
      this.lastErr = '';
      this.dirty = false;
      this.flushTimer = 0;
      this.timer = 0;
      this.nextLaunchAt = 0;
      this._resolve = null;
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

      const bIn = parseInt(this.ui.refs.burstIn.value, 10);
      this.burst = Number.isFinite(bIn) ? clamp(bIn, 1, CFG.maxBurst) : CFG.defaultBurst;
      const gIn = parseInt(this.ui.refs.gapIn.value, 10);
      this.gap = Number.isFinite(gIn) ? Math.max(0, gIn) : CFG.defaultGap;

      this.ui.refs.burstIn.value = String(this.burst);
      this.ui.refs.gapIn.value = String(this.gap);

      this.capsule = pack;
      this.store.data.capsule = pack;
      this.store.data.settings.burst = this.burst;
      this.store.data.settings.gap = this.gap;
      this.store.data.settings.free = Bypass.enabled;
      this.store.save();
      this.run();
    }

    pause() {
      if (this.state !== 'running') return;
      this.state = 'paused';
      if (this.timer) { clearTimeout(this.timer); this.timer = 0; }
      this.ui.setToggle('paused');
      this.ui.setStatus('paused', 'warn');
    }

    resume() {
      if (this.state !== 'paused') return;
      this.state = 'running';
      this.ui.setToggle('running');
      this.ui.setStatus('running', 'ok');
      this.pump();
    }

    stop() {
      if (this.state === 'idle' || this.state === 'stopping') return;
      this.state = 'stopping';
      if (this.timer) { clearTimeout(this.timer); this.timer = 0; }
      this.ui.setStatus('stopping\u2026', 'warn');
      this.maybeDone();
    }

    async run() {
      this.state = 'running';
      this.sessionStart = performance.now();
      this.sessionOpened = 0;
      this.pullTimes = [];
      this.pendingLogs = [];
      this.errors = 0;
      this.started = 0;
      this.inflight = 0;
      this.fatalError = null;
      this.lastErr = '';
      this.dirty = false;
      this.nextLaunchAt = 0;

      const done = new Promise((res) => { this._resolve = res; });

      this.ui.setToggle('running');
      this.ui.setStatus('running \u00b7 ' + this.capsule, 'ok');

      this.flushTimer = setInterval(() => this.flush(), CFG.uiFlushMs);
      this.pump();
      await done;

      clearInterval(this.flushTimer);
      this.flushTimer = 0;
      if (this.timer) { clearTimeout(this.timer); this.timer = 0; }
      this.flush();
      this.state = 'idle';
      this.ui.setToggle(false);
      this.store.save();

      if (this.fatalError) {
        this.ui.setStatus('stopped: ' + this.fatalError.message, 'err');
      } else if (this.targetOpens > 0 && this.sessionOpened >= this.targetOpens) {
        this.ui.setStatus('target reached \u00b7 ' + this.sessionOpened, 'ok');
      } else {
        this.ui.setStatus('idle \u00b7 ' + this.sessionOpened + ' this session', 'ok');
      }
    }

    pump() {
      if (this.state !== 'running') {
        this.maybeDone();
        return;
      }
      if (this.targetOpens > 0 && this.started >= this.targetOpens) {
        this.maybeDone();
        return;
      }

      while (this.inflight < this.burst) {
        const now = performance.now();
        if (this.gap > 0 && now < this.nextLaunchAt) {
          if (!this.timer) {
            this.timer = setTimeout(() => { this.timer = 0; this.pump(); }, Math.max(1, this.nextLaunchAt - now));
          }
          return;
        }

        this.inflight++;
        this.started++;
        this.nextLaunchAt = now + this.gap;
        this.fire();

        if (this.gap > 0) {
          if (!this.timer) {
            this.timer = setTimeout(() => { this.timer = 0; this.pump(); }, this.gap);
          }
          return;
        }
      }
      this.maybeDone();
    }

    maybeDone() {
      if (this.inflight > 0) return;
      if (this.state === 'paused') return;
      if (this.state === 'running' && (this.targetOpens === 0 || this.started < this.targetOpens)) return;
      const res = this._resolve;
      this._resolve = null;
      if (res) res();
    }

    async fire() {
      try {
        const r = await this.api.open(this.capsule);
        this.onPull(r);
      } catch (e) {
        if (e && e.fatal) {
          this.fatalError = e;
          this.lastErr = e.message;
          this.state = 'stopping';
        } else {
          this.errors++;
          this.lastErr = e ? String(e.message || e) : 'error';
        }
      } finally {
        this.inflight--;
        if (this.state === 'running') this.pump();
        else this.maybeDone();
      }
    }

    onPull(r) {
      const rarity = String(r.rarity || 'Unknown');
      const name = String(r.trian);
      const isNew = !!r.new;

      const rec = this.store.record(name, rarity, isNew);
      this.sessionOpened++;
      this.pullTimes.push(performance.now());
      this.pendingLogs.push({ n: name, r: rarity, c: rec.count, isNew });
      this.dirty = true;
    }

    flush() {
      if (!this.dirty) return;
      this.dirty = false;

      const now = performance.now();
      const cutoff = now - 10000;
      while (this.pullTimes.length && this.pullTimes[0] < cutoff) this.pullTimes.shift();

      const elapsed = Math.min(10, Math.max(1, (now - this.sessionStart) / 1000));
      const rate = this.pullTimes.length / elapsed;

      this.ui.render(this.store, rate);

      const logs = this.pendingLogs;
      this.pendingLogs = [];
      const from = Math.max(0, logs.length - CFG.pendingLogCap);
      for (let i = from; i < logs.length; i++) {
        const l = logs[i];
        this.ui.pushLog(l.n, l.r, l.c, l.isNew);
      }

      if (this.state === 'running') {
        const tail = this.lastErr ? ' \u00b7 ' + this.lastErr : '';
        this.ui.setStatus(
          'running \u00b7 ' + this.capsule + ' \u00b7 ' + this.inflight + '/' + this.burst + ' \u00b7 err ' + this.errors + tail,
          this.errors > 0 ? 'warn' : 'ok'
        );
      }
    }
  }

  /* ---------------- probe ---------------- */

  async function probe(api, capsule) {
    const out = {};

    try {
      const t = api.token();
      out.token = { len: t.length, head: t.slice(0, 12) };
      const parts = t.split('.');
      if (parts.length === 3) {
        try {
          out.jwtPayload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
        } catch {}
      }
    } catch (e) {
      out.token = String(e.message);
    }

    const g = readTriangulet();
    out.triangulet = {};
    if (g) {
      for (const k of Object.keys(g)) {
        const v = g[k];
        if (v == null) out.triangulet[k] = null;
        else if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') out.triangulet[k] = v;
        else if (typeof v === 'object') out.triangulet[k] = '[object ' + (Array.isArray(v) ? 'array len ' + v.length : Object.keys(v).slice(0, 8).join(',')) + ']';
        else out.triangulet[k] = typeof v;
      }
    }

    try {
      out.dataKeys = Object.keys(await api.request('/data/trians', { method: 'GET' }));
    } catch (e) {
      out.dataKeys = String(e.message);
    }

    const variants = [
      { capsule, cost: 0, price: 0, free: true },
      { capsule, amount: -1 },
      { capsule, quantity: -1 },
      { capsule, count: 10 },
      { capsule, tokens: CFG.spoofCurrencyValue, balance: CFG.spoofCurrencyValue },
    ];
    out.variants = [];
    for (const body of variants) {
      try {
        const r = await api.request('/api/open', { method: 'POST', body: JSON.stringify(body) });
        out.variants.push({ body, ok: true, trian: r.trian, rarity: r.rarity });
      } catch (e) {
        out.variants.push({ body, ok: false, err: e.message });
      }
    }

    try {
      const rs = await Promise.allSettled(Array.from({ length: 10 }, () => api.open(capsule)));
      out.race = rs.map((r) => (r.status === 'fulfilled' ? 'ok:' + r.value.trian : 'err:' + r.reason.message));
    } catch (e) {
      out.race = String(e.message);
    }

    try {
      const d = await api.request('/data/trians', { method: 'GET' });
      out.after = d && (d.values || d);
    } catch {}

    console.log('[TPO] probe result', out);
    console.log('[TPO] netlog', Bypass.netlog);
    return out;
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

    Bypass.setEnabled(store.data.settings.free !== false);
    Bypass.init();

    ui.mount();

    ui.refs.burstIn.value = String(store.data.settings.burst);
    ui.refs.gapIn.value = String(store.data.settings.gap);
    ui.refs.freeIn.checked = Bypass.enabled;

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
      ui.refs.burstIn.value = String(store.data.settings.burst);
      ui.refs.gapIn.value = String(store.data.settings.gap);
      ui.refs.freeIn.checked = store.data.settings.free !== false;
      Bypass.setEnabled(ui.refs.freeIn.checked);
      ui.render(store, 0);
      ui.setStatus('state cleared', 'warn');
    };
    ui.onProbe = async () => {
      const capsule = ui.refs.select.value;
      if (!capsule) return ui.setStatus('select a capsule first', 'err');
      ui.setStatus('probing\u2026', 'warn');
      try {
        await probe(api, capsule);
        ui.setStatus('probe done \u2014 results in console', 'ok');
      } catch (e) {
        ui.setStatus('probe failed: ' + e.message, 'err');
      }
    };
    ui.onBurstChange = (v) => {
      const b = parseInt(v, 10);
      if (!Number.isFinite(b)) return;
      const val = clamp(b, 1, CFG.maxBurst);
      store.data.settings.burst = val;
      store.scheduleSave();
      if (engine.state === 'running') engine.burst = val;
    };
    ui.onGapChange = (v) => {
      const d = parseInt(v, 10);
      if (!Number.isFinite(d)) return;
      const val = Math.max(0, d);
      store.data.settings.gap = val;
      store.scheduleSave();
      if (engine.state === 'running') engine.gap = val;
    };
    ui.onFreeChange = (checked) => {
      Bypass.setEnabled(checked);
      store.data.settings.free = checked;
      store.scheduleSave();
    };

    ui.render(store, 0);

    const ok = await loadPacks(api, store, ui);
    if (!ok) {
      const poll = setInterval(async () => {
        try { api.token(); } catch { return; }
        clearInterval(poll);
        await loadPacks(api, store, ui);
      }, 2000);
    }

    window.addEventListener('beforeunload', () => store.save());
    PAGE.__tpo = { api, store, ui, engine, bypass: Bypass, probe: () => probe(api, ui.refs.select.value) };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
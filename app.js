/* Seam — offline image stitcher.
 *
 * Model: an ordered list of placed images ("items"), each with an x/y position in
 * full-resolution pixels. Later items sit on top of earlier ones.
 *   row     items chain left to right; moving one moves the ones after it
 *   column  same, top to bottom
 *   free    every item moves on its own
 * Each item can have a mask (a canvas whose alpha says which pixels show).
 * Alignment and difference detection run in align.js, in a worker when the browser allows.
 */
(() => {
  'use strict';

  // ---------- helpers ----------
  const $ = (s, r = document) => r.querySelector(s);
  const h = (tag, attrs = {}, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'style') Object.assign(el.style, v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(kid));
    }
    return el;
  };
  let seq = 0;
  const newId = (p) => p + (++seq).toString(36) + Math.random().toString(36).slice(2, 5);
  const ICON = {
    x: '<svg viewBox="0 0 12 12"><path d="M2 2l8 8M10 2l-8 8"/></svg>',
    trash: '<svg viewBox="0 0 20 20"><path d="M4 6h12M8 6V4h4v2M6 6l1 11h6l1-11"/></svg>',
    target: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6"/><path d="M10 1v5M10 14v5M1 10h5M14 10h5"/></svg>',
  };

  // ---------- state ----------
  const state = {
    images: new Map(),     // imageId -> { id, name, w, h, url, img }
    order: [],             // library order
    items: [],             // { id, imageId, x, y, match: { refId, ratio } | null }
    mode: 'row',
    sel: null,
    tool: 'move',
    brush: { size: 60, soft: 0.5 },
    autoAlign: true,
    showDiff: true,
    zoom: 'fit',
    out: { format: 'image/png', quality: 0.92, scale: 1, bg: 'transparent', bgColor: '#ffffff', name: 'stitched' },
  };
  const masks = new Map();   // itemId -> canvas (alpha = visibility), created on first edit
  const pairs = new Map();   // `${topId}|${botId}` -> { topId, botId, sig, res, regByLabel, overlay }
  const tiles = new Map();   // itemId -> { el, canvas, z, imageId }
  const hist = { past: [], future: [] };
  let view = null;           // { b: bbox, z }

  const img = (it) => state.images.get(it.imageId);
  const itemById = (id) => state.items.find((i) => i.id === id) || null;
  const isChain = () => state.mode !== 'free';
  function bbox(items = state.items) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of items) {
      const im = img(it);
      x0 = Math.min(x0, it.x); y0 = Math.min(y0, it.y);
      x1 = Math.max(x1, it.x + im.w); y1 = Math.max(y1, it.y + im.h);
    }
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
  }
  function overlapRect(a, b) {
    const A = img(a), B = img(b);
    const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
    const x1 = Math.min(a.x + A.w, b.x + B.w), y1 = Math.min(a.y + A.h, b.y + B.h);
    return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1, area: (x1 - x0) * (y1 - y0) } : null;
  }
  function normalizePositions() {
    if (!state.items.length) return;
    const b = bbox();
    for (const it of state.items) { it.x -= b.x0; it.y -= b.y0; }
  }

  // ---------- history ----------
  const snap = () => JSON.stringify({ mode: state.mode, items: state.items, sel: state.sel });
  function pushEntry(e) {
    hist.past.push(e);
    if (hist.past.length > 150) hist.past.shift();
    hist.future = [];
    updateUndo();
  }
  const pushState = () => pushEntry({ type: 'state', data: snap() });
  /** Run an async change as one undo step: the state before it, plus any mask edits it makes. */
  let opEntries = null;
  async function operation(fn, before = null) {
    const entries = [{ type: 'state', data: before ?? snap() }];
    opEntries = entries;
    try { await fn(); }
    finally {
      opEntries = null;
      pushEntry(entries.length === 1 ? entries[0] : { type: 'group', entries });
      rebuildAllOverlays();
    }
  }
  const pushMaskEntry = (e) => (opEntries ? opEntries.push(e) : pushEntry(e));
  function applyEntry(e) {
    if (e.type === 'group') return { type: 'group', entries: e.entries.slice().reverse().map(applyEntry) };
    if (e.type === 'state') {
      const inv = { type: 'state', data: snap() };
      const o = JSON.parse(e.data);
      state.mode = o.mode; state.items = o.items; state.sel = o.sel;
      for (const it of state.items) if (!state.order.includes(it.imageId)) state.order.push(it.imageId);
      return inv;
    }
    const m = masks.get(e.itemId);
    const ctx = m.getContext('2d');
    const { x, y, w, h: hh } = e.rect;
    const cur = ctx.getImageData(x, y, w, hh);
    ctx.putImageData(e.data, x, y);
    redrawTile(e.itemId);
    return { type: 'mask', itemId: e.itemId, rect: e.rect, data: cur };
  }
  function undo() { const e = hist.past.pop(); if (!e) return; hist.future.push(applyEntry(e)); afterHistory(); }
  function redo() { const e = hist.future.pop(); if (!e) return; hist.past.push(applyEntry(e)); afterHistory(); }
  function afterHistory() {
    saveSettings();
    if (state.sel && !itemById(state.sel)) state.sel = null;
    syncModeUI();
    render();
    rebuildAllOverlays();
    scheduleDiffs();
  }
  function updateUndo() {
    $('#undoBtn').disabled = !hist.past.length;
    $('#redoBtn').disabled = !hist.future.length;
  }

  // ---------- aligner (worker with main-thread fallback) ----------
  const aligner = (() => {
    let worker = null, core = null, n = 0;
    const pending = new Map(), prepared = new Map();
    function useMain() {
      if (core) return;
      core = SeamAlignCore(null);
      prepared.clear();
      if (worker) { worker.terminate(); worker = null; }
      for (const p of pending.values()) p.reject(new Error('fallback'));
      pending.clear();
    }
    try {
      // The worker gets the core and the embedded WebAssembly module, nothing else.
      const src = `var SEAM_WASM_B64 = ${JSON.stringify(SEAM_WASM_B64)};\n${SeamAlignCore.toString()}\nSeamAlignCore(self);`;
      worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      worker.onmessage = (e) => {
        const p = pending.get(e.data.id);
        if (!p) return;
        pending.delete(e.data.id);
        if (e.data.ok) p.resolve(e.data.r); else p.reject(new Error(e.data.err));
      };
      worker.onerror = (e) => { e.preventDefault?.(); useMain(); };
    } catch { useMain(); }

    function raw(op, args, transfer = []) {
      if (worker) {
        return new Promise((resolve, reject) => {
          const id = ++n;
          pending.set(id, { resolve, reject });
          worker.postMessage({ id, op, args }, transfer);
        });
      }
      return core.ready.then(() => new Promise((resolve, reject) => setTimeout(() => {
        try { resolve(core[op](...args)); } catch (err) { reject(err); }
      }, 0)));
    }
    function ensure(imageId) {
      if (!prepared.has(imageId)) {
        const im = state.images.get(imageId);
        const c = document.createElement('canvas');
        c.width = im.w; c.height = im.h;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(im.img, 0, 0);
        const data = ctx.getImageData(0, 0, im.w, im.h).data;
        const p = raw('prepare', [imageId, im.w, im.h, data.buffer], [data.buffer]);
        p.catch(() => prepared.delete(imageId));
        prepared.set(imageId, p);
      }
      return prepared.get(imageId);
    }
    async function call(op, imageIds, args) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          for (const id of imageIds) await ensure(id);
          return await raw(op, args);
        } catch (err) {
          if (err.message === 'fallback' && attempt === 0) continue;
          throw err;
        }
      }
    }
    // A worker that never answers (some file:// setups) falls back to the main thread.
    if (worker) {
      const guard = setTimeout(useMain, 2000);
      raw('ping', []).then(() => clearTimeout(guard), () => {});
    }
    return {
      call,
      forget(id) { prepared.delete(id); raw('forget', [id]).catch(() => {}); },
      get where() { return worker ? 'worker' : 'main thread'; },
    };
  })();

  let busyCount = 0;
  async function busy(fn) {
    busyCount++;
    $('#busy').hidden = false;
    try { return await fn(); }
    finally { if (--busyCount === 0) $('#busy').hidden = true; }
  }
  const align = (op, ref, it, extra) => aligner.call(op, [ref.imageId, it.imageId], [ref.imageId, it.imageId, ...extra]);

  // ---------- placement ----------
  /** Decide where `it` goes, given the items already placed before it. */
  async function placeItem(it, placed) {
    if (!placed.length) { it.x = 0; it.y = 0; it.match = null; if (isChain()) applySeam(it, null, null); return; }
    if (state.mode === 'free') {
      let best = null;
      if (state.autoAlign) {
        for (const other of placed) {
          const r = await align('alignGlobal', other, it, ['free']).catch(() => null);
          if (r && r.found && (!best || r.S > best.r.S)) best = { other, r };
        }
      }
      if (best) {
        it.x = best.other.x + best.r.dx; it.y = best.other.y + best.r.dy;
        it.match = { refId: best.other.id, ratio: best.r.ratio };
      } else {
        const b = bbox(placed);
        it.x = b.x1; it.y = b.y0;
        it.match = state.autoAlign ? { refId: null, ratio: null } : null;
      }
      return;
    }
    const prev = placed[placed.length - 1];
    const r = state.autoAlign ? await align('alignGlobal', prev, it, [state.mode]).catch(() => null) : null;
    if (r && r.found) {
      it.x = prev.x + r.dx; it.y = prev.y + r.dy;
      it.match = { refId: prev.id, ratio: r.ratio };
      await autoSeam(it, prev, r);
    } else {
      applySeam(it, null, null);
      const p = img(prev);
      if (state.mode === 'row') { it.x = prev.x + p.w; it.y = prev.y; }
      else { it.x = prev.x; it.y = prev.y + p.h; }
      it.match = state.autoAlign ? { refId: prev.id, ratio: null } : null;
    }
  }

  async function addToLayout(imageIds) {
    if (!imageIds.length) return;
    await operation(() => busy(async () => {
      for (const imageId of imageIds) {
        // Place first, then add: no temporary overlap at (0, 0) for anything to react to.
        const it = { id: newId('n'), imageId, x: 0, y: 0, match: null, seam: null };
        await placeItem(it, state.items.slice());
        state.items.push(it);
        normalizePositions();
        render();
      }
    }));
    scheduleDiffs();
  }

  /** Re-place every image in order. `before` is the snapshot undo returns to (defaults to now). */
  async function realignAll(before = null) {
    await operation(async () => {
      if (state.items.length < 2) return;
      await busy(async () => {
        const placed = [];
        for (const it of state.items) { await placeItem(it, placed); placed.push(it); }
      });
    }, before);
    normalizePositions();
    render();
    scheduleDiffs();
  }

  /** Move an item; in row and column modes the items after it follow. */
  function moveBy(it, dx, dy) {
    const list = isChain() ? state.items.slice(state.items.indexOf(it)) : [it];
    for (const o of list) { o.x += dx; o.y += dy; }
  }

  /** After a manual move: find the closest good match from where it was dropped. */
  async function snapAfterMove(it) {
    let ref = null;
    const idx = state.items.indexOf(it);
    if (isChain()) { if (idx > 0) ref = state.items[idx - 1]; }
    else {
      let bestArea = 0;
      for (const o of state.items) {
        if (o === it) continue;
        const r = overlapRect(o, it);
        if (r && r.area > bestArea) { bestArea = r.area; ref = o; }
      }
    }
    if (!ref) return;
    const r = await busy(() => align('alignLocal', ref, it, [it.x - ref.x, it.y - ref.y, 64])).catch(() => null);
    if (!r || !r.found) {
      it.match = { refId: ref.id, ratio: null };
      if (isChain()) applySeam(it, null, null);
      toast('No matching overlap near there. The image stays where you dropped it.');
      return;
    }
    moveBy(it, ref.x + r.dx - it.x, ref.y + r.dy - it.y);
    it.match = { refId: ref.id, ratio: r.ratio };
    await autoSeam(it, ref, r);
  }

  async function findBestPosition(it) {
    const idx = state.items.indexOf(it);
    if (idx < 0) return;
    await operation(() => busy(async () => {
      if (isChain()) {
        if (idx === 0) return;
        const before = { x: it.x, y: it.y };
        await placeItem(it, state.items.slice(0, idx));
        const dx = it.x - before.x, dy = it.y - before.y;
        it.x = before.x; it.y = before.y;
        moveBy(it, dx, dy);
      } else {
        await placeItem(it, state.items.filter((o) => o !== it));
      }
    }));
    normalizePositions();
    render();
    scheduleDiffs();
  }

  // ---------- differences ----------
  let diffTimer = 0, diffGen = 0;
  function scheduleDiffs() { clearTimeout(diffTimer); diffTimer = setTimeout(computeDiffs, 120); }
  const pairSig = (top, bot) => `${top.imageId}|${bot.imageId}|${bot.x - top.x}|${bot.y - top.y}`;

  async function computeDiffs() {
    const gen = ++diffGen;
    const keep = new Set();
    const items = state.items.slice();
    for (let j = 1; j < items.length; j++) {
      for (let i = 0; i < j; i++) {
        const top = items[j], bot = items[i];
        if (!overlapRect(top, bot)) continue;
        const key = `${top.id}|${bot.id}`;
        keep.add(key);
        const sig = pairSig(top, bot);
        if (pairs.get(key)?.sig === sig) continue;
        const res = await aligner.call('diff', [top.imageId, bot.imageId], [top.imageId, bot.imageId, bot.x - top.x, bot.y - top.y]).catch(() => null);
        if (gen !== diffGen) return;
        const p = { key, topId: top.id, botId: bot.id, sig, res, regByLabel: new Map() };
        if (res) for (const r of res.regions) p.regByLabel.set(r.label, r);
        pairs.set(key, p);
        buildOverlay(p);
        drawOverlay();
      }
    }
    for (const k of [...pairs.keys()]) if (!keep.has(k)) pairs.delete(k);
    linkSections();
    for (const p of pairs.values()) if (pairIsCurrent(p)) buildOverlay(p);
    drawOverlay();
    renderInspector();
  }
  /** World-space box of a section. */
  function regionWorld(p, r) {
    const top = itemById(p.topId), { res } = p, k = 2 ** res.lv;
    return { x0: top.x + (res.x0 + r.bbox[0]) * k, y0: top.y + (res.y0 + r.bbox[1]) * k,
             x1: top.x + (res.x0 + r.bbox[2] + 1) * k, y1: top.y + (res.y0 + r.bbox[3] + 1) * k };
  }
  /** Sections of pairs sharing a top image: one at least 75% inside another joins it
   *  (drawn and counted once; switching the bigger one switches both). */
  function linkSections() {
    const all = [];
    for (const p of pairs.values()) {
      if (!pairIsCurrent(p)) continue;
      for (const r of p.res.regions) { r.parent = null; r.children = []; const w = regionWorld(p, r); all.push({ p, r, w, a: (w.x1 - w.x0) * (w.y1 - w.y0) }); }
    }
    all.sort((u, v) => u.a - v.a);
    for (let i = 0; i < all.length; i++) {
      const u = all[i];
      for (let j = all.length - 1; j > i; j--) {
        const v = all[j];
        if (v.p === u.p || v.p.topId !== u.p.topId || v.r.parent) continue;
        const ix = Math.max(0, Math.min(u.w.x1, v.w.x1) - Math.max(u.w.x0, v.w.x0));
        const iy = Math.max(0, Math.min(u.w.y1, v.w.y1) - Math.max(u.w.y0, v.w.y0));
        if (ix * iy >= 0.75 * u.a) { u.r.parent = { p: v.p, r: v.r }; v.r.children.push({ p: u.p, r: u.r }); break; }
      }
    }
  }
  const visibleRegions = (p) => p.res.regions.filter((r) => !r.parent);

  function pairIsCurrent(p) {
    const top = itemById(p.topId), bot = itemById(p.botId);
    return top && bot && p.res && pairSig(top, bot) === p.sig && state.items.indexOf(top) > state.items.indexOf(bot);
  }

  /** Is the image underneath showing in this region (top image hidden there)? Read from the top's mask. */
  function regionShowsBottom(p, reg) {
    const m = masks.get(p.topId);
    if (!m) return false;
    const { res } = p, k = 2 ** res.lv;
    const [bx0, by0, bx1, by1] = reg.bbox;
    const x = Math.floor((res.x0 + bx0) * k), y = Math.floor((res.y0 + by0) * k);
    const w = Math.max(1, Math.ceil((bx1 - bx0 + 1) * k)), hh = Math.max(1, Math.ceil((by1 - by0 + 1) * k));
    const data = m.getContext('2d', { willReadFrequently: true }).getImageData(x, y, w, hh).data;
    let sum = 0, cnt = 0;
    const stride = Math.max(1, Math.floor(Math.sqrt(reg.area) / 8));
    for (let ly = by0; ly <= by1; ly += stride) for (let lx = bx0; lx <= bx1; lx += stride) {
      if (res.labels[ly * res.w + lx] !== reg.label) continue;
      const mx = Math.min(w - 1, Math.floor((lx - bx0) * k + k / 2)), my = Math.min(hh - 1, Math.floor((ly - by0) * k + k / 2));
      sum += data[(my * w + mx) * 4 + 3]; cnt++;
    }
    return cnt > 0 && sum / cnt < 128;
  }

  function buildOverlay(p) {
    p.overlay = null;
    const { res } = p;
    if (!res || !res.regions.length) return;
    const showsBottom = new Map();
    for (const r of res.regions) showsBottom.set(r.label, regionShowsBottom(p, r));
    const c = document.createElement('canvas');
    c.width = res.w; c.height = res.h;
    const ctx = c.getContext('2d');
    const id = ctx.createImageData(res.w, res.h);
    const d = id.data;
    const isRect = new Set(res.regions.filter((r) => r.rect || r.parent).map((r) => r.label));
    const W = res.w, L = res.labels;
    for (let i = 0; i < L.length; i++) {
      const l = L[i];
      if (!l || isRect.has(l)) continue;
      const x = i % W;
      const edge = x === 0 || x === W - 1 || i < W || i >= L.length - W || L[i - 1] !== l || L[i + 1] !== l || L[i - W] !== l || L[i + W] !== l;
      const c = showsBottom.get(l) ? SEC_BOT : SEC_TOP;
      const o = i * 4;
      d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; d[o + 3] = edge ? 230 : 55;
    }
    ctx.putImageData(id, 0, 0);
    p.overlay = c;
    p.showsBottom = showsBottom;
  }
  const SEC_TOP = [226, 85, 58], SEC_BOT = [52, 120, 220];
  function rebuildAllOverlays() { for (const p of pairs.values()) if (pairIsCurrent(p)) buildOverlay(p); drawOverlay(); }

  /** Show the top image (false) or the one underneath (true) in the given regions. */
  function setRegions(p, regs, showBottom, entries = null) {
    if (!regs.length) return;
    const top = itemById(p.topId);
    const m = getMask(top);
    const ctx = m.getContext('2d', { willReadFrequently: true });
    const { res } = p, k = 2 ** res.lv, pad = 4;
    let ux0 = Infinity, uy0 = Infinity, ux1 = -Infinity, uy1 = -Infinity;
    for (const r of regs) {
      ux0 = Math.min(ux0, r.bbox[0]); uy0 = Math.min(uy0, r.bbox[1]);
      ux1 = Math.max(ux1, r.bbox[2]); uy1 = Math.max(uy1, r.bbox[3]);
    }
    const rx = Math.max(0, Math.floor((res.x0 + ux0) * k) - pad), ry = Math.max(0, Math.floor((res.y0 + uy0) * k) - pad);
    const rect = { x: rx, y: ry, w: Math.min(m.width, Math.ceil((res.x0 + ux1 + 1) * k) + pad) - rx, h: Math.min(m.height, Math.ceil((res.y0 + uy1 + 1) * k) + pad) - ry };
    const entry = { type: 'mask', itemId: top.id, rect, data: ctx.getImageData(rect.x, rect.y, rect.w, rect.h) };
    if (entries) entries.push(entry); else pushEntry(entry);

    const bw = ux1 - ux0 + 1, bh = uy1 - uy0 + 1;
    const rc = document.createElement('canvas');
    rc.width = bw; rc.height = bh;
    const rctx = rc.getContext('2d');
    const id = rctx.createImageData(bw, bh);
    const want = new Set(regs.map((r) => r.label));
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      if (want.has(res.labels[(uy0 + y) * res.w + ux0 + x])) {
        const o = (y * bw + x) * 4;
        id.data[o] = id.data[o + 1] = id.data[o + 2] = id.data[o + 3] = 255;
      }
    }
    rctx.putImageData(id, 0, 0);
    ctx.save();
    ctx.globalCompositeOperation = showBottom ? 'destination-out' : 'source-over';
    ctx.filter = `blur(${Math.max(1, k * 0.75)}px)`;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(rc, (res.x0 + ux0) * k, (res.y0 + uy0) * k, bw * k, bh * k);
    ctx.restore();
    redrawTile(top.id);
    for (const q of pairs.values()) if (q.topId === top.id && pairIsCurrent(q)) buildOverlay(q);
    drawOverlay();
  }
  /** Prefer one item everywhere it differs from its neighbours. */
  function preferItem(it, other, mine) {
    const entries = [];
    for (const p of pairs.values()) {
      if (!pairIsCurrent(p)) continue;
      if (other && !((p.topId === it.id && p.botId === other.id) || (p.botId === it.id && p.topId === other.id))) continue;
      if (p.topId !== it.id && p.botId !== it.id) continue;
      const showBottom = p.topId === it.id ? !mine : mine;
      setRegions(p, p.res.regions, showBottom, entries);
    }
    if (entries.length) pushEntry({ type: 'group', entries });
    renderInspector();
  }

  // ---------- masks & brush ----------
  function getMask(it) {
    let m = masks.get(it.id);
    if (!m) {
      const im = img(it);
      m = document.createElement('canvas');
      m.width = im.w; m.height = im.h;
      const ctx = m.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, im.w, im.h);
      masks.set(it.id, m);
    }
    return m;
  }

  let stroke = null;
  function brushStamp(it, wx, wy) {
    const m = getMask(it);
    const ctx = m.getContext('2d', { willReadFrequently: true });
    const lx = wx - it.x, ly = wy - it.y, r = state.brush.size / 2;
    const g = ctx.createRadialGradient(lx, ly, r * (1 - state.brush.soft) * 0.999, lx, ly, r);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.save();
    ctx.globalCompositeOperation = state.tool === 'hide' ? 'destination-out' : 'source-over';
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(lx, ly, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    const d = stroke.dirty;
    d.x0 = Math.min(d.x0, lx - r); d.y0 = Math.min(d.y0, ly - r);
    d.x1 = Math.max(d.x1, lx + r); d.y1 = Math.max(d.y1, ly + r);
  }
  function brushTo(wx, wy) {
    const { it, last } = stroke;
    const dist = Math.hypot(wx - last.x, wy - last.y);
    const step = Math.max(1, state.brush.size / 6);
    const n = Math.max(1, Math.ceil(dist / step));
    for (let i = 1; i <= n; i++) brushStamp(it, last.x + ((wx - last.x) * i) / n, last.y + ((wy - last.y) * i) / n);
    stroke.last = { x: wx, y: wy };
    if (!stroke.raf) stroke.raf = requestAnimationFrame(() => { if (stroke) { stroke.raf = 0; redrawTile(it.id); } });
  }
  function endStroke() {
    if (!stroke) return;
    const { it, before, dirty } = stroke;
    const m = getMask(it);
    const x = Math.max(0, Math.floor(dirty.x0)), y = Math.max(0, Math.floor(dirty.y0));
    const w = Math.min(m.width, Math.ceil(dirty.x1)) - x, hh = Math.min(m.height, Math.ceil(dirty.y1)) - y;
    if (w > 0 && hh > 0) {
      pushEntry({ type: 'mask', itemId: it.id, rect: { x, y, w, h: hh }, data: before.getContext('2d').getImageData(x, y, w, hh) });
    }
    if (stroke.raf) cancelAnimationFrame(stroke.raf);
    stroke = null;
    redrawTile(it.id);
    for (const p of pairs.values()) if (p.topId === it.id && pairIsCurrent(p)) buildOverlay(p);
    drawOverlay();
    renderInspector();
  }

  // ---------- automatic seam (row and column modes) ----------
  const SEAM_FEATHER = 3;
  /** Hide the part of `it` before `pos` (rows for axis 'v', columns for 'h'), in its own pixels.
   *  pos null removes the automatic seam. Brush edits in the old seam area are reset. */
  function applySeam(it, axis, pos, record = true) {
    const old = it.seam;
    if (!old && pos == null) return;
    const im = img(it), m = getMask(it);
    const ctx = m.getContext('2d', { willReadFrequently: true });
    const len = (a) => (a === 'v' ? im.h : im.w);
    const reach = Math.min(len(axis || old.axis), Math.ceil(Math.max(old ? old.pos : 0, pos ?? 0) + SEAM_FEATHER + 1));
    const vert = (axis || old.axis) === 'v';
    const rect = vert ? { x: 0, y: 0, w: im.w, h: Math.max(1, reach) } : { x: 0, y: 0, w: Math.max(1, reach), h: im.h };
    if (record) pushMaskEntry({ type: 'mask', itemId: it.id, rect, data: ctx.getImageData(rect.x, rect.y, rect.w, rect.h) });
    ctx.save();
    if (old) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = '#fff';
      if (old.axis === 'v') ctx.fillRect(0, 0, im.w, Math.min(im.h, old.pos + SEAM_FEATHER + 1));
      else ctx.fillRect(0, 0, Math.min(im.w, old.pos + SEAM_FEATHER + 1), im.h);
    }
    if (pos != null) {
      const p = Math.max(0, Math.min(len(axis), pos));
      const g = axis === 'v' ? ctx.createLinearGradient(0, p - SEAM_FEATHER, 0, p + SEAM_FEATHER)
                             : ctx.createLinearGradient(p - SEAM_FEATHER, 0, p + SEAM_FEATHER, 0);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = g;
      if (axis === 'v') ctx.fillRect(0, 0, im.w, p + SEAM_FEATHER);
      else ctx.fillRect(0, 0, p + SEAM_FEATHER, im.h);
    }
    ctx.restore();
    it.seam = pos == null ? null : { axis, pos: Math.round(pos) };
    redrawTile(it.id);
  }
  /** Cut between `prev` and `it` through the middle of their matched band, avoiding text. */
  async function autoSeam(it, prev, r) {
    if (!isChain() || !r.box) return;
    const axis = state.mode === 'column' ? 'v' : 'h';
    const cut = await aligner.call('seam', [prev.imageId, it.imageId], [prev.imageId, it.imageId, r.dx, r.dy, axis, r.box]).catch(() => null);
    if (cut == null) return;
    applySeam(it, axis, axis === 'v' ? cut - r.dy : cut - r.dx);
  }

  // ---------- intake ----------
  async function addFiles(fileList) {
    const all = [...fileList];
    const files = all.filter((f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(f.name));
    const ids = [];
    for (const f of files) {
      const url = URL.createObjectURL(f);
      const im = new Image();
      try {
        await new Promise((res, rej) => { im.onload = res; im.onerror = rej; im.src = url; });
        if (!im.naturalWidth) throw new Error('empty');
      } catch {
        URL.revokeObjectURL(url);
        toast(`Could not read ${f.name}. Use PNG, JPEG, WebP, GIF or AVIF.`);
        continue;
      }
      const id = newId('i');
      state.images.set(id, { id, name: f.name || 'pasted image', w: im.naturalWidth, h: im.naturalHeight, url, img: im });
      state.order.push(id);
      ids.push(id);
    }
    if (all.length && !files.length) toast('Those files are not images.');
    return ids;
  }
  async function importAndPlace(fileList) {
    const ids = await addFiles(fileList);
    renderLibrary();
    await addToLayout(ids);
  }
  function removeFromLibrary(imageId) {
    pushState();
    state.order = state.order.filter((i) => i !== imageId);
    state.items = state.items.filter((it) => it.imageId !== imageId);
    if (state.sel && !itemById(state.sel)) state.sel = null;
    normalizePositions();
    render();
    scheduleDiffs();
  }
  async function removeItem(it) {
    await operation(async () => {
      const idx = state.items.indexOf(it);
      state.items.splice(idx, 1);
      if (isChain() && idx < state.items.length) {
        const next = state.items[idx];
        applySeam(next, null, null);
        if (idx > 0) {
          // Close the gap: the next image attaches to the previous one, aligned if they overlap.
          const prev = state.items[idx - 1], im = img(prev);
          const before = { x: next.x, y: next.y };
          next.x = state.mode === 'row' ? prev.x + im.w : prev.x;
          next.y = state.mode === 'row' ? prev.y : prev.y + im.h;
          await placeItem(next, state.items.slice(0, idx));
          const dx = next.x - before.x, dy = next.y - before.y;
          next.x = before.x; next.y = before.y;
          moveBy(next, dx, dy);
        } else next.match = null;
      }
      state.sel = null;
    });
    normalizePositions();
    render();
    scheduleDiffs();
  }
  async function moveInOrder(it, delta) {
    await moveTo(it, state.items.indexOf(it) + delta);
  }
  /** Move `it` to index `j`. Row and column modes re-chain and realign everything (one undo). */
  async function moveTo(it, j) {
    const i = state.items.indexOf(it);
    if (i < 0 || j < 0 || j >= state.items.length || i === j) return;
    const before = snap();
    state.items.splice(i, 1);
    state.items.splice(j, 0, it);
    if (!isChain()) {
      pushEntry({ type: 'state', data: before });
      render(); scheduleDiffs();
      return;
    }
    await realignAll(before);
  }

  // ---------- zoom ----------
  const stage = $('#stage');
  const comp = $('#comp');
  const narrow = () => window.matchMedia('(max-width: 720px)').matches;
  function fitZoom(b) {
    const cs = getComputedStyle($('#stageInner'));
    const padW = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const padH = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const aw = Math.max(50, stage.clientWidth - padW), ah = Math.max(50, stage.clientHeight - padH);
    // On a phone the stitched result is the preview: fill the width and scroll along it.
    if (narrow() && state.mode === 'column') return Math.min(aw / b.w, 1);
    if (narrow() && state.mode === 'row') return Math.min(ah / b.h, 1);
    return Math.min(aw / b.w, ah / b.h, 1);
  }
  const currentZoom = (b) => (state.zoom === 'fit' ? fitZoom(b) : state.zoom);
  function setZoom(z) {
    if (!state.items.length) return;
    state.zoom = z === 'fit' ? 'fit' : Math.min(8, Math.max(0.02, z));
    renderStage();
  }
  const stepZoom = (f) => { if (state.items.length) setZoom(currentZoom(bbox()) * f); };

  // ---------- rendering ----------
  function render() {
    renderLibrary();
    renderLayers();
    renderStage();
    renderInspector();
    renderOutputInfo();
    updateUndo();
  }

  function renderLibrary() {
    const uses = new Map();
    for (const it of state.items) uses.set(it.imageId, (uses.get(it.imageId) || 0) + 1);
    $('#thumbs').replaceChildren(...state.order.map((id) => {
      const im = state.images.get(id);
      const n = uses.get(id) || 0;
      return h('li', {
        class: 'thumb' + (n ? ' is-used' : ''), tabindex: '0',
        title: `${im.name}\n${im.w} × ${im.h} px\nDouble-click or press Enter to add it again`,
        ondblclick: () => addToLayout([id]),
        onkeydown: (e) => { if (e.key === 'Enter') addToLayout([id]); },
      },
      h('img', { src: im.url, alt: im.name }),
      n ? h('span', { class: 'uses', title: `Used ${n}× in the layout`, text: String(n) }) : null,
      h('button', { class: 'rm', 'aria-label': `Remove ${im.name}`, title: 'Remove from images and layout', html: ICON.x,
        onclick: (e) => { e.stopPropagation(); removeFromLibrary(id); } }));
    }));
    $('#libHint').textContent = state.order.length ? 'Double-click an image to add it to the layout again.' : 'Images you add appear here.';
  }

  const matchText = (it) => {
    if (!it.match) return '';
    return it.match.ratio == null ? 'no match' : `${Math.round(it.match.ratio * 100)}%`;
  };
  /* Layers list: first to last in Row and Column modes, top to bottom of the stack in Free mode.
   * Reorder by dragging a row's handle (mouse or touch) or with its arrows; up in the list is
   * always up on screen. */
  function renderLayers() {
    const ol = $('#layers');
    $('#layersHint').hidden = state.items.length < 2;
    if (!state.items.length) { ol.replaceChildren(h('p', { class: 'empty-list', text: 'Placed images show up here, first to last.' })); return; }
    const n = state.items.length, free = state.mode === 'free';
    const shown = free ? state.items.slice().reverse() : state.items.slice();
    ol.replaceChildren(...shown.map((it, d) => {
      const im = img(it);
      const mt = matchText(it);
      const select_ = h('button', { class: 'row' + (it.id === state.sel ? ' is-sel' : ''), title: im.name, onclick: () => select(it.id) },
        h('span', { class: 'num', text: String(state.items.indexOf(it) + 1) }),
        h('img', { class: 'mini', src: im.url, alt: '' }),
        h('span', { class: 'name', text: im.name }),
        mt ? h('span', { class: 'badge' + (it.match.ratio == null ? ' bad' : ''), text: mt, title: it.match.ratio == null ? 'No overlap found; placed next to the previous image' : 'How well the overlap matches' }) : null);
      const handle = h('span', { class: 'handle', title: 'Drag to change the order', 'aria-hidden': 'true',
        html: '<svg viewBox="0 0 20 20"><path d="M5 6h10M5 10h10M5 14h10"/></svg>' });
      handle.addEventListener('pointerdown', (e) => startLayerDrag(e, it));
      const step = (dd) => moveToShown(it, d + dd);
      return h('li', { class: 'layer', 'data-id': it.id }, handle, select_,
        h('span', { class: 'arrows' },
          h('button', { class: 'arrow', 'aria-label': `Move ${im.name} up`, title: 'Move up', disabled: d === 0, onclick: () => step(-1),
            html: '<svg viewBox="0 0 20 20"><path d="m5 12 5-5 5 5"/></svg>' }),
          h('button', { class: 'arrow', 'aria-label': `Move ${im.name} down`, title: 'Move down', disabled: d === n - 1, onclick: () => step(1),
            html: '<svg viewBox="0 0 20 20"><path d="m5 8 5 5 5-5"/></svg>' })));
    }));
  }
  /** Put `it` at position `d` of the list as shown (Free mode shows the stack reversed). */
  function moveToShown(it, d) {
    const n = state.items.length;
    if (d < 0 || d >= n) return;
    moveTo(it, state.mode === 'free' ? n - 1 - d : d);
  }
  let layerDrag = null;
  function startLayerDrag(e, it) {
    if (e.button !== 0) return;
    e.preventDefault();
    const ol = $('#layers');
    const li = ol.querySelector(`[data-id="${it.id}"]`);
    li.setPointerCapture?.(e.pointerId);
    li.classList.add('dragging');
    layerDrag = { it, li, target: null };
    const move = (ev) => {
      // Final position = number of other rows whose middle is above the pointer.
      const rows = [...ol.querySelectorAll('li.layer')].filter((r) => r !== li);
      let t = 0;
      for (const r of rows) { const b = r.getBoundingClientRect(); if (ev.clientY > b.top + b.height / 2) t++; }
      layerDrag.target = t;
      rows.forEach((r, k) => { r.classList.toggle('drop-before', k === t); r.classList.toggle('drop-after', t === rows.length && k === rows.length - 1); });
    };
    const up = () => {
      li.removeEventListener('pointermove', move);
      li.removeEventListener('pointerup', up);
      li.removeEventListener('pointercancel', up);
      ol.querySelectorAll('li.layer').forEach((r) => r.classList.remove('drop-before', 'drop-after', 'dragging'));
      const { target } = layerDrag;
      layerDrag = null;
      if (target != null) moveToShown(it, target);
    };
    li.addEventListener('pointermove', move);
    li.addEventListener('pointerup', up);
    li.addEventListener('pointercancel', up);
  }

  function redrawTile(itemId) {
    const t = tiles.get(itemId), it = itemById(itemId);
    if (!t || !it) return;
    const im = img(it);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let cw = Math.max(1, Math.round(im.w * t.z * dpr)), ch = Math.max(1, Math.round(im.h * t.z * dpr));
    const cap = Math.sqrt(16e6 / (cw * ch));
    if (cap < 1) { cw = Math.max(1, Math.floor(cw * cap)); ch = Math.max(1, Math.floor(ch * cap)); }
    const c = t.canvas;
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, cw, ch);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(im.img, 0, 0, cw, ch);
    const m = masks.get(itemId);
    if (m) {
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(m, 0, 0, cw, ch);
      ctx.globalCompositeOperation = 'source-over';
    }
  }

  function placeTileEl(t, it) {
    const { b, z } = view;
    const im = img(it);
    Object.assign(t.el.style, { left: `${(it.x - b.x0) * z}px`, top: `${(it.y - b.y0) * z}px`, width: `${im.w * z}px`, height: `${im.h * z}px` });
  }

  let overlayEl = null, cursorEl = null;
  function renderStage() {
    stage.classList.toggle('is-empty', !state.items.length);
    stage.classList.toggle('gutter-v', isChain() && state.mode === 'column' && state.items.length > 1);
    stage.classList.toggle('gutter-h', isChain() && state.mode === 'row' && state.items.length > 1);
    stage.classList.toggle('tool-hide', state.tool === 'hide');
    stage.classList.toggle('tool-reveal', state.tool === 'reveal');
    if (!state.items.length) {
      comp.replaceChildren(); tiles.clear(); view = null;
      $('#zoomVal').textContent = 'Fit';
      return;
    }
    const b = bbox(), z = currentZoom(b);
    view = { b, z };
    comp.style.width = `${b.w * z}px`;
    comp.style.height = `${b.h * z}px`;
    comp.classList.toggle('has-bg', state.out.bg === 'color' || state.out.format === 'image/jpeg');
    comp.style.setProperty('--comp-bg', state.out.bgColor);
    const seen = new Set();
    state.items.forEach((it, idx) => {
      let t = tiles.get(it.id);
      if (!t || t.imageId !== it.imageId) {
        const canvas = h('canvas');
        t = { el: h('div', { class: 'tile', 'data-id': it.id }, canvas), canvas, z: -1, imageId: it.imageId };
        tiles.set(it.id, t);
      }
      t.el.classList.toggle('is-sel', it.id === state.sel);
      t.el.title = img(it).name;
      t.el.style.zIndex = String(idx + 1);
      placeTileEl(t, it);
      if (t.z !== z) { t.z = z; redrawTile(it.id); }
      comp.append(t.el);
      seen.add(it.id);
    });
    for (const [id, t] of tiles) if (!seen.has(id)) { t.el.remove(); tiles.delete(id); }
    if (!overlayEl) overlayEl = h('canvas', { class: 'overlay' });
    if (!cursorEl) cursorEl = h('div', { class: 'brush-cursor' });
    comp.append(overlayEl, cursorEl);
    comp.querySelectorAll('.seam-line, .seam-chip').forEach((el) => el.remove());
    if (isChain()) {
      const v = state.mode === 'column';
      state.items.forEach((it, i) => {
        if (i === 0) return;
        const at = (seamWorld(it) - (v ? b.y0 : b.x0)) * z;
        comp.append(h('div', { class: `seam-line ${v ? 'v' : 'h'}`, style: v ? { top: `${at}px` } : { left: `${at}px` } }),
          h('button', { class: `seam-chip ${v ? 'v' : 'h'}`, style: v ? { top: `${at}px` } : { left: `${at}px` },
            title: `Adjust the seam above ${img(it).name}`, onclick: () => openAdjust(it) }, 'Adjust'));
      });
    }
    drawOverlay();
    $('#zoomVal').textContent = state.zoom === 'fit' ? `Fit ${Math.round(z * 100)}%` : `${Math.round(z * 100)}%`;
  }

  function drawOverlay() {
    if (!overlayEl || !view) return;
    const { b, z } = view;
    const W = Math.min(8192, Math.max(1, Math.round(b.w * z))), H = Math.min(8192, Math.max(1, Math.round(b.h * z)));
    if (overlayEl.width !== W || overlayEl.height !== H) { overlayEl.width = W; overlayEl.height = H; }
    overlayEl.style.width = `${b.w * z}px`;
    overlayEl.style.height = `${b.h * z}px`;
    const ctx = overlayEl.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    if (!state.showDiff || dragging) return;
    ctx.imageSmoothingEnabled = false;
    const sx = W / (b.w * z), sy = H / (b.h * z);
    for (const p of pairs.values()) {
      if (!p.overlay || !pairIsCurrent(p)) continue;
      const top = itemById(p.topId), { res } = p, k = 2 ** res.lv;
      const ox = (top.x - b.x0 + res.x0 * k) * z * sx, oy = (top.y - b.y0 + res.y0 * k) * z * sy;
      ctx.drawImage(p.overlay, ox, oy, res.w * k * z * sx, res.h * k * z * sy);
      // Rectangular sections: light fill, crisp outline.
      for (const r of res.regions) {
        if (!r.rect || r.parent) continue;
        const c = p.showsBottom?.get(r.label) ? SEC_BOT : SEC_TOP;
        const x = ox + r.bbox[0] * k * z * sx, y = oy + r.bbox[1] * k * z * sy;
        const w = (r.bbox[2] - r.bbox[0] + 1) * k * z * sx, hh = (r.bbox[3] - r.bbox[1] + 1) * k * z * sy;
        ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},0.18)`;
        ctx.fillRect(x, y, w, hh);
        ctx.strokeStyle = `rgba(${c[0]},${c[1]},${c[2]},0.95)`;
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(x + 1, y + 1, Math.max(0, w - 2), Math.max(0, hh - 2));
        ctx.setLineDash([]);
      }
    }
  }

  function hitRegion(wx, wy) {
    const list = [...pairs.values()].filter(pairIsCurrent)
      .sort((p, q) => state.items.indexOf(itemById(q.topId)) - state.items.indexOf(itemById(p.topId)));
    for (const p of list) {
      const top = itemById(p.topId), { res } = p, k = 2 ** res.lv;
      const lx = Math.floor((wx - top.x) / k) - res.x0, ly = Math.floor((wy - top.y) / k) - res.y0;
      if (lx < 0 || ly < 0 || lx >= res.w || ly >= res.h) continue;
      const reg = p.regByLabel.get(res.labels[ly * res.w + lx]);
      if (reg) return reg.parent ? { p: reg.parent.p, reg: reg.parent.r } : { p, reg };
    }
    return null;
  }

  // ---------- inspector ----------
  function renderInspector() {
    const box = $('#inspector');
    const it = state.sel ? itemById(state.sel) : null;
    const legend = h('div', { class: 'legend' },
      h('span', {}, h('i', { class: 'sw-top' }), 'Differs, the image on top shows'),
      h('span', {}, h('i', { class: 'sw-bot' }), 'Differs, the image underneath shows'));
    const plural = (n) => `${n} section${n > 1 ? 's' : ''} differ${n > 1 ? '' : 's'}`;
    if (!it) {
      const count = [...pairs.values()].filter(pairIsCurrent).reduce((n, p) => n + visibleRegions(p).length, 0);
      box.replaceChildren(
        h('div', { class: 'sect-head' }, h('h2', { text: 'Selection' })),
        h('div', { class: 'inspector-empty' },
          h('p', { text: state.items.length ? (count ? `${plural(count)} where images overlap. Click one to switch which image shows there.` : 'Click an image to see how it lines up with its neighbours.') : 'Add images and they line up where they overlap.' }),
          state.items.length && count ? legend : null,
          h('ul', { class: 'tips' },
            h('li', { text: 'Coloured boxes are sections that differ between overlapping images. Click one to switch which image shows there.' }),
            h('li', { text: 'Drag an image to adjust it. It settles on the nearest match. Hold Alt to drop it exactly where you let go.' }),
            h('li', { text: 'Hide and Reveal paint on the selected image, so the one underneath shows through.' }),
            h('li', { text: 'Arrow keys nudge the selection by 1 px, or 10 px with Shift.' }),
            h('li', { text: 'V move, H hide, R reveal, [ ] brush size, D differences.' }))));
      return;
    }
    const im = img(it);
    const idx = state.items.indexOf(it);
    const ref = it.match?.refId ? itemById(it.match.refId) : null;
    const b = bbox();
    const parts = [
      h('div', { class: 'sect-head' }, h('h2', { text: im.name, title: im.name, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } })),
      h('dl', { class: 'facts' },
        h('dt', { text: 'Size' }), h('dd', { text: `${im.w} × ${im.h} px` }),
        h('dt', { text: 'Position' }), h('dd', { text: `${it.x - b.x0}, ${it.y - b.y0}` }),
        it.match ? h('dt', { text: 'Overlap' }) : null,
        it.match ? h('dd', { class: it.match.ratio == null ? 'match-bad' : 'match-good',
          text: it.match.ratio == null ? 'None found' : `${Math.round(it.match.ratio * 100)}% match${ref ? ` with ${img(ref).name}` : ''}` }) : null),
    ];

    const mine = [...pairs.values()].filter((p) => pairIsCurrent(p) && (p.topId === it.id || p.botId === it.id) && visibleRegions(p).length);
    if (mine.length) {
      parts.push(legend);
      const list = h('div', { class: 'pairs' });
      for (const p of mine) {
        const other = itemById(p.topId === it.id ? p.botId : p.topId);
        const n = visibleRegions(p).length;
        list.append(h('div', { class: 'pair' },
          h('p', { text: `${plural(n)} from ${img(other).name}` }),
          h('div', { class: 'btn-row' },
            h('button', { class: 'btn btn-small', onclick: () => preferItem(it, other, true) }, 'Use this image'),
            h('button', { class: 'btn btn-small', onclick: () => preferItem(it, other, false) }, `Use ${img(other).name.length > 14 ? 'the other' : img(other).name}`))));
      }
      parts.push(list);
    }

    const labels = state.mode === 'row' ? ['Move left', 'Move right'] : state.mode === 'column' ? ['Move up', 'Move down'] : ['Send backward', 'Bring forward'];
    parts.push(
      h('div', { class: 'field' }, h('span', { class: 'label', text: 'Order' }),
        h('div', { class: 'btn-row' },
          h('button', { class: 'btn', disabled: idx === 0, onclick: () => moveInOrder(it, -1) }, labels[0]),
          h('button', { class: 'btn', disabled: idx === state.items.length - 1, onclick: () => moveInOrder(it, 1) }, labels[1]))),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn', html: ICON.target + 'Find best position', disabled: isChain() ? idx === 0 : state.items.length < 2,
          title: 'Search the whole overlap again, ignoring where it is now', onclick: () => findBestPosition(it) }),
        masks.has(it.id) ? h('button', { class: 'btn', onclick: () => clearMask(it) }, 'Show all of it') : null,
        h('button', { class: 'btn btn-danger', html: ICON.trash + 'Remove', onclick: () => removeItem(it) })),
    );
    box.replaceChildren(...parts.filter(Boolean));
  }
  function clearMask(it) {
    const m = masks.get(it.id);
    if (!m) return;
    const ctx = m.getContext('2d', { willReadFrequently: true });
    pushEntry({ type: 'mask', itemId: it.id, rect: { x: 0, y: 0, w: m.width, h: m.height }, data: ctx.getImageData(0, 0, m.width, m.height) });
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, m.width, m.height);
    redrawTile(it.id);
    rebuildAllOverlays();
    renderInspector();
  }

  // ---------- output ----------
  const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
  function outputSize() {
    if (!state.items.length) return null;
    const b = bbox(), s = state.out.scale;
    return { w: Math.max(1, Math.round(b.w * s)), h: Math.max(1, Math.round(b.h * s)) };
  }
  function renderOutputInfo() {
    const s = outputSize();
    const has = !!s;
    for (const id of ['exportBtn', 'exportTop', 'copyBtn']) $('#' + id).disabled = !has;
    $('#outSize').innerHTML = has ? `<b>${s.w.toLocaleString()} × ${s.h.toLocaleString()}</b> px` : '';
    $('#fileExt').textContent = EXT[state.out.format];
    $('#qualityField').hidden = state.out.format === 'image/png';
    $('#bgNote').hidden = state.out.format !== 'image/jpeg' || state.out.bg === 'color';
    const warn = $('#sizeWarn');
    warn.hidden = true;
    if (has) {
      const area = s.w * s.h;
      if (area > 268e6 || Math.max(s.w, s.h) > 32767) {
        warn.hidden = false;
        warn.textContent = 'Too large for the browser to export. Lower the size.';
      } else if (Math.max(s.w, s.h) > 16384 || area > 120e6) {
        warn.hidden = false;
        warn.textContent = 'Very large. Firefox and Safari may fail to export this; lower the size if it does.';
      }
    }
  }
  /** Draw the composition's world rectangle `r` at `scale`, masks applied. Only the visible part
   *  of each image is composited, so small views of large layouts stay cheap. */
  function renderRegion(r, scale, solidBg) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(r.w * scale));
    c.height = Math.max(1, Math.round(r.h * scale));
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('canvas');
    ctx.imageSmoothingQuality = 'high';
    if (solidBg) { ctx.fillStyle = solidBg; ctx.fillRect(0, 0, c.width, c.height); }
    for (const it of state.items) {
      const im = img(it), m = masks.get(it.id);
      const sx = Math.max(0, Math.floor(r.x - it.x)), sy = Math.max(0, Math.floor(r.y - it.y));
      const ex = Math.min(im.w, Math.ceil(r.x + r.w - it.x)), ey = Math.min(im.h, Math.ceil(r.y + r.h - it.y));
      if (ex <= sx || ey <= sy) continue;
      const sw = ex - sx, sh = ey - sy;
      let src = im.img, ox = sx, oy = sy;
      if (m) {
        const t = document.createElement('canvas');
        t.width = sw; t.height = sh;
        const tc = t.getContext('2d');
        tc.drawImage(im.img, sx, sy, sw, sh, 0, 0, sw, sh);
        tc.globalCompositeOperation = 'destination-in';
        tc.drawImage(m, sx, sy, sw, sh, 0, 0, sw, sh);
        src = t; ox = 0; oy = 0;
      }
      ctx.drawImage(src, ox, oy, sw, sh, Math.round((it.x + sx - r.x) * scale), Math.round((it.y + sy - r.y) * scale), Math.round(sw * scale), Math.round(sh * scale));
    }
    return c;
  }
  function renderCanvas(format) {
    const b = bbox();
    const solid = state.out.bg === 'color' || format === 'image/jpeg' ? state.out.bgColor : null;
    return renderRegion({ x: b.x0, y: b.y0, w: b.w, h: b.h }, state.out.scale, solid);
  }

  // ---------- seam adjustment (row and column modes) ----------
  /** Where the seam before `it` sits, in world coordinates along the chain axis. */
  function seamWorld(it) {
    const v = state.mode === 'column';
    const pos = it.seam && it.seam.axis === (v ? 'v' : 'h') ? it.seam.pos : 0;
    return v ? it.y + pos : it.x + pos;
  }
  const adj = { it: null, entries: null };
  function openAdjust(it) {
    if (!isChain() || state.items.indexOf(it) < 1) return;
    const v = state.mode === 'column';
    adj.it = it;
    // Everything changed in this view (moves and the cut) becomes one undo step on Done.
    adj.entries = [{ type: 'state', data: snap() }];
    opEntries = adj.entries;
    const steps = [-10, -1, 1, 10];
    const arrow = (d) => (v ? (d < 0 ? '↑' : '↓') : (d < 0 ? '←' : '→'));
    for (const box of document.querySelectorAll('.adj-btns')) {
      const target = box.dataset.target;
      box.replaceChildren(...steps.map((d) => h('button', { class: 'btn', onclick: () => nudge(target, d) }, `${arrow(d)} ${Math.abs(d)} px`)));
    }
    const i = state.items.indexOf(it);
    $('#adjTitle').textContent = `Seam ${i} of ${state.items.length - 1}`;
    $('#adjImageLabel').textContent = v ? 'Lower image' : 'Right image';
    $('#adjust').hidden = false;
    document.body.classList.remove('sheet-left', 'sheet-right');
    requestAnimationFrame(drawAdjust);
  }
  function nudge(target, d, frozen = null, record = true) {
    const it = adj.it, v = state.mode === 'column';
    if (target === 'image') moveBy(it, v ? 0 : d, v ? d : 0);
    else {
      const im = img(it), axis = v ? 'v' : 'h';
      const cur = it.seam && it.seam.axis === axis ? it.seam.pos : 0;
      applySeam(it, axis, Math.max(0, Math.min(v ? im.h : im.w, cur + d)), record);
    }
    drawAdjust(frozen);
  }
  /** Draw the area around the seam. `frozen` keeps the previous framing (during a drag, so the
   *  content stays under the finger); otherwise the view centres on the cut. */
  function drawAdjust(frozen = null) {
    const it = adj.it;
    if (!it) return;
    const v = state.mode === 'column', b = bbox();
    const viewEl = $('#adjView'), cv = $('#adjCanvas');
    const W = viewEl.clientWidth, H = viewEl.clientHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const s = frozen ? frozen.s : v ? W / b.w : H / b.h;
    const at = seamWorld(it);
    let r;
    if (frozen) r = frozen.r;
    else if (v) {
      const wh = Math.min(b.h, H / s);
      const y = Math.max(b.y0, Math.min(b.y1 - wh, at - wh / 2));
      r = { x: b.x0, y, w: b.w, h: wh };
    } else {
      const ww = Math.min(b.w, W / s);
      const x = Math.max(b.x0, Math.min(b.x1 - ww, at - ww / 2));
      r = { x, y: b.y0, w: ww, h: b.h };
    }
    const out = renderRegion(r, s * dpr, null);
    cv.width = out.width; cv.height = out.height;
    cv.style.width = `${out.width / dpr}px`; cv.style.height = `${out.height / dpr}px`;
    const ctx = cv.getContext('2d');
    ctx.drawImage(out, 0, 0);
    // The cut, drawn as a thin line so the content on both sides stays readable.
    ctx.strokeStyle = 'rgba(243,200,67,.95)';
    ctx.lineWidth = Math.max(1, dpr);
    ctx.setLineDash([8 * dpr, 6 * dpr]);
    ctx.beginPath();
    const p = (at - (v ? r.y : r.x)) * s * dpr;
    if (v) { ctx.moveTo(0, p); ctx.lineTo(cv.width, p); } else { ctx.moveTo(p, 0); ctx.lineTo(p, cv.height); }
    ctx.stroke();
    adj.frame = { r, s, cut: p / dpr };
    const prev = state.items[state.items.indexOf(it) - 1];
    const ov = overlapRect(prev, it);
    const overlap = ov ? (v ? ov.y1 - ov.y0 : ov.x1 - ov.x0) : 0;
    const cut = it.seam ? it.seam.pos : 0;
    const n = state.items.indexOf(it) + 1;
    $('#adjInfo').textContent = overlap ? `Overlap ${overlap} px, cut ${cut} px into image ${n}` : `Images ${n - 1} and ${n} do not overlap.`;
  }
  function closeAdjust(keep) {
    const entries = adj.entries;
    opEntries = null;
    $('#adjust').hidden = true;
    adj.it = null; adj.entries = null;
    if (!entries) return;
    if (keep) {
      if (entries.length > 1 || entries[0].data !== snap()) pushEntry(entries.length === 1 ? entries[0] : { type: 'group', entries });
    } else applyEntry({ type: 'group', entries });   // cancel: put everything back
    normalizePositions();
    render();
    rebuildAllOverlays();
    scheduleDiffs();
  }
  // Dragging in the seam view: near the cut line it moves the cut, elsewhere the lower (right)
  // image with the ones after it. The framing is frozen while dragging.
  {
    const cv = $('#adjCanvas');
    let drag = null;
    const along = (e) => {
      const rc = cv.getBoundingClientRect();
      return state.mode === 'column' ? e.clientY - rc.top : e.clientX - rc.left;
    };
    const nearCut = (e) => adj.frame && Math.abs(along(e) - adj.frame.cut) < 22;
    cv.addEventListener('pointerdown', (e) => {
      if (!adj.it || !adj.frame) return;
      e.preventDefault();
      drag = { target: nearCut(e) ? 'cut' : 'image', start: along(e), applied: 0, frame: adj.frame };
      if (drag.target === 'cut') {
        // One undo snapshot of the mask for the whole drag, not one per pixel step.
        const m = getMask(adj.it);
        pushMaskEntry({ type: 'mask', itemId: adj.it.id, rect: { x: 0, y: 0, w: m.width, h: m.height },
          data: m.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, m.width, m.height) });
      }
      cv.setPointerCapture(e.pointerId);
      cv.classList.add('dragging');
    });
    cv.addEventListener('pointermove', (e) => {
      if (!drag) { cv.style.cursor = !adj.frame ? '' : nearCut(e) ? (state.mode === 'column' ? 'row-resize' : 'col-resize') : 'grab'; return; }
      const d = Math.round((along(e) - drag.start) / drag.frame.s);
      if (d === drag.applied) return;
      nudge(drag.target, d - drag.applied, drag.frame, false);
      drag.applied = d;
    });
    const end = () => { if (!drag) return; drag = null; cv.classList.remove('dragging'); drawAdjust(); };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
  }
  $('#adjDone').addEventListener('click', () => closeAdjust(true));
  $('#adjBack').addEventListener('click', () => closeAdjust(false));
  $('#adjSnap').addEventListener('click', async () => {
    if (!adj.it) return;
    await snapAfterMove(adj.it);
    drawAdjust();
  });
  window.addEventListener('resize', () => { if (adj.it) drawAdjust(); });

  const toBlob = (c, type, q) => new Promise((res) => c.toBlob(res, type, q));
  const fmtBytes = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`);
  async function exportImage() {
    if (!state.items.length) return;
    const fmt = state.out.format;
    try {
      const blob = await toBlob(renderCanvas(fmt), fmt, state.out.quality);
      if (!blob) throw new Error('blob');
      if (blob.type !== fmt) toast(`This browser cannot write ${fmt.split('/')[1].toUpperCase()}; saved as PNG.`);
      const name = (state.out.name.trim() || 'stitched') + (EXT[blob.type] || '.png');
      const a = h('a', { href: URL.createObjectURL(blob), download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast(`Downloaded ${name} (${fmtBytes(blob.size)})`);
    } catch {
      toast('Export failed: the image is too large for this browser. Lower the size and try again.');
    }
  }
  async function copyImage() {
    if (!state.items.length) return;
    try {
      const blob = await toBlob(renderCanvas('image/png'), 'image/png');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      toast('Copied to clipboard as PNG');
    } catch {
      toast('Copy is blocked here. Use Download image instead.');
    }
  }

  // ---------- selection ----------
  function select(id) {
    state.sel = id;
    for (const [tid, t] of tiles) t.el.classList.toggle('is-sel', tid === id);
    renderLayers();
    renderInspector();
  }

  // ---------- pointer: move, click regions, paint ----------
  let dragging = null;
  function worldPoint(e) {
    const r = comp.getBoundingClientRect();
    return { x: (e.clientX - r.left) / view.z + view.b.x0, y: (e.clientY - r.top) / view.z + view.b.y0 };
  }
  function topItemAt(wx, wy) {
    for (let i = state.items.length - 1; i >= 0; i--) {
      const it = state.items[i], im = img(it);
      if (wx >= it.x && wy >= it.y && wx < it.x + im.w && wy < it.y + im.h) return it;
    }
    return null;
  }
  function updateCursor(e) {
    if (!cursorEl || !view) return;
    if (state.tool === 'move') { cursorEl.style.display = 'none'; return; }
    const r = comp.getBoundingClientRect();
    const d = state.brush.size * view.z;
    Object.assign(cursorEl.style, { display: 'block', left: `${e.clientX - r.left}px`, top: `${e.clientY - r.top}px`, width: `${d}px`, height: `${d}px` });
  }

  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !view || e.target.closest('.empty-card, .seam-chip')) return;
    const pt = worldPoint(e);
    if (state.tool !== 'move') {
      let it = state.sel ? itemById(state.sel) : null;
      if (!it) { it = topItemAt(pt.x, pt.y); if (it) select(it.id); }
      if (!it) { toast('Select an image to paint on first.'); return; }
      const m = getMask(it);
      const before = document.createElement('canvas');
      before.width = m.width; before.height = m.height;
      before.getContext('2d').drawImage(m, 0, 0);
      stroke = { it, before, last: pt, dirty: { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }, raf: 0 };
      brushStamp(it, pt.x, pt.y);
      redrawTile(it.id);
      stage.setPointerCapture(e.pointerId);
      return;
    }
    const tileEl = e.target.closest('.tile');
    const it = tileEl ? itemById(tileEl.dataset.id) : null;
    if (!it) { select(null); return; }
    const list = isChain() ? state.items.slice(state.items.indexOf(it)) : [it];
    // On touch screens a finger scrolls the preview; a tap selects. Seams are adjusted with buttons.
    const touch = e.pointerType === 'touch';
    dragging = { it, list, orig: list.map((o) => ({ x: o.x, y: o.y })), sx: e.clientX, sy: e.clientY, pt, moved: false, touch };
    if (!touch) stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener('pointermove', (e) => {
    updateCursor(e);
    if (stroke) { brushTo(...Object.values(worldPoint(e))); return; }
    if (!dragging || dragging.touch) return;
    let dx = (e.clientX - dragging.sx) / view.z, dy = (e.clientY - dragging.sy) / view.z;
    if (!dragging.moved) {
      if (Math.hypot(e.clientX - dragging.sx, e.clientY - dragging.sy) < 4) return;
      dragging.moved = true;
      dragging.before = snap();
      select(dragging.it.id);
      drawOverlay();
    }
    if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
    dragging.list.forEach((o, i) => {
      o.x = Math.round(dragging.orig[i].x + dx);
      o.y = Math.round(dragging.orig[i].y + dy);
      const t = tiles.get(o.id);
      if (t) placeTileEl(t, o);
    });
  });

  stage.addEventListener('pointerup', async (e) => {
    if (stroke) { endStroke(); return; }
    if (!dragging) return;
    const d = dragging;
    dragging = null;
    if (!d.moved) {
      const hit = state.showDiff ? hitRegion(d.pt.x, d.pt.y) : null;
      if (hit) {
        const showBottom = !hit.p.showsBottom?.get(hit.reg.label);
        const entries = [];
        setRegions(hit.p, [hit.reg], showBottom, entries);
        for (const c of hit.reg.children || []) setRegions(c.p, [c.r], showBottom, entries);
        pushEntry(entries.length === 1 ? entries[0] : { type: 'group', entries });
      }
      select(d.it.id);
      return;
    }
    const alt = e.altKey;
    await operation(async () => { if (state.autoAlign && !alt) await snapAfterMove(d.it); }, d.before);
    normalizePositions();
    for (const t of tiles.values()) t.el.classList.add('settle');
    render();
    setTimeout(() => { for (const t of tiles.values()) t.el.classList.remove('settle'); }, 220);
    scheduleDiffs();
  });
  stage.addEventListener('pointercancel', () => { if (stroke) endStroke(); dragging = null; render(); });
  stage.addEventListener('pointerleave', () => { if (cursorEl) cursorEl.style.display = 'none'; });

  stage.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey) || !state.items.length) return;
    e.preventDefault();
    stepZoom(e.deltaY < 0 ? 1.1 : 1 / 1.1);
  }, { passive: false });

  // ---------- files in ----------
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    stage.classList.add('is-drop');
  });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) stage.classList.remove('is-drop'); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    stage.classList.remove('is-drop');
    importAndPlace(e.dataTransfer.files);
  });
  for (const id of ['fileInput', 'fileInput2', 'fileInput3']) {
    $('#' + id).addEventListener('change', async (e) => { const f = [...e.target.files]; e.target.value = ''; await importAndPlace(f); });
  }
  window.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); importAndPlace(files); }
  });

  // ---------- saved settings ----------
  /* The app's own state is the source of truth for every control. Browsers restore form fields
   * when a tab is reopened, which made the mode buttons disagree with the actual mode; controls
   * now carry autocomplete="off" and are set from the saved settings at startup. */
  const SETTINGS_KEY = 'seam.settings.v1';
  function loadSettings() {
    let o = null;
    try { o = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null'); } catch { o = null; }
    if (o && typeof o === 'object') {
      if (['row', 'column', 'free'].includes(o.mode)) state.mode = o.mode;
      if (typeof o.autoAlign === 'boolean') state.autoAlign = o.autoAlign;
      if (typeof o.showDiff === 'boolean') state.showDiff = o.showDiff;
      if (o.out && typeof o.out === 'object') Object.assign(state.out, o.out);
      if (o.brush && typeof o.brush === 'object') Object.assign(state.brush, o.brush);
    } else if (narrow()) {
      state.showDiff = false;   // on a phone the first view is the plain result
    }
  }
  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ mode: state.mode, autoAlign: state.autoAlign, showDiff: state.showDiff, out: state.out, brush: state.brush }));
    } catch { /* private mode or storage full: settings just are not remembered */ }
  }
  function syncControls() {
    syncModeUI();
    $('#autoAlign').checked = state.autoAlign;
    $('#showDiff').checked = state.showDiff;
    $('#fmt').value = state.out.format;
    $('#quality').value = Math.round(state.out.quality * 100);
    $('#qualityVal').textContent = $('#quality').value;
    $('#scale').value = String(state.out.scale);
    document.querySelector(`input[name=bg][value=${state.out.bg}]`).checked = true;
    $('#bgColor').value = state.out.bgColor;
    $('#fileName').value = state.out.name;
    $('#brushSize').value = state.brush.size; $('#brushSizeVal').textContent = state.brush.size;
    $('#brushSoft').value = Math.round(state.brush.soft * 100);
    document.querySelector('input[name=tool][value=move]').checked = true;
  }

  // ---------- mobile panels ----------
  function setSheet(which) {
    const cur = document.body.classList.contains(`sheet-${which}`);
    document.body.classList.remove('sheet-left', 'sheet-right');
    if (which && !cur) document.body.classList.add(`sheet-${which}`);
    for (const b of document.querySelectorAll('.mbtn[data-sheet]')) b.classList.toggle('on', document.body.classList.contains(`sheet-${b.dataset.sheet}`));
  }
  for (const b of document.querySelectorAll('.mbtn[data-sheet]')) b.addEventListener('click', () => setSheet(b.dataset.sheet));
  $('#scrim').addEventListener('click', () => setSheet(null));

  // ---------- controls ----------
  function syncModeUI() {
    document.querySelector(`input[name=mode][value=${state.mode}]`).checked = true;
  }
  function setTool(t) {
    state.tool = t;
    document.querySelector(`input[name=tool][value=${t}]`).checked = true;
    $('#brushOpts').hidden = t === 'move';
    if (t === 'move' && cursorEl) cursorEl.style.display = 'none';
    renderStage();
  }
  document.querySelectorAll('input[name=mode]').forEach((r) => r.addEventListener('change', async () => {
    const from = state.mode;
    if (r.value === from) return;
    const saveAfter = () => saveSettings();
    setTimeout(saveAfter, 0);
    if (r.value === 'free') {
      pushState();
      state.mode = 'free';
      render();
      return;
    }
    // Row and column re-chain every image in the new direction; one undo restores the old layout.
    const before = snap();
    state.mode = r.value;
    await realignAll(before);
  }));
  document.querySelectorAll('input[name=tool]').forEach((r) => r.addEventListener('change', () => setTool(r.value)));
  $('#autoAlign').addEventListener('change', (e) => { state.autoAlign = e.target.checked; saveSettings(); });
  $('#realignBtn').addEventListener('click', () => realignAll());
  $('#showDiff').addEventListener('change', (e) => { state.showDiff = e.target.checked; saveSettings(); drawOverlay(); });
  $('#brushSize').addEventListener('input', (e) => { state.brush.size = +e.target.value; $('#brushSizeVal').textContent = e.target.value; saveSettings(); });
  $('#brushSoft').addEventListener('input', (e) => { state.brush.soft = e.target.value / 100; saveSettings(); });
  $('#undoBtn').addEventListener('click', undo);
  $('#redoBtn').addEventListener('click', redo);
  $('#zoomIn').addEventListener('click', () => stepZoom(1.25));
  $('#zoomOut').addEventListener('click', () => stepZoom(1 / 1.25));
  $('#zoomVal').addEventListener('click', () => setZoom('fit'));
  new ResizeObserver(() => { if (state.zoom === 'fit') renderStage(); }).observe(stage);

  $('#fmt').addEventListener('change', (e) => { state.out.format = e.target.value; saveSettings(); renderStage(); renderOutputInfo(); });
  $('#quality').addEventListener('input', (e) => { state.out.quality = e.target.value / 100; $('#qualityVal').textContent = e.target.value; saveSettings(); });
  $('#scale').addEventListener('change', (e) => { state.out.scale = +e.target.value; saveSettings(); renderOutputInfo(); });
  document.querySelectorAll('input[name=bg]').forEach((r) => r.addEventListener('change', () => { state.out.bg = r.value; saveSettings(); renderStage(); renderOutputInfo(); }));
  $('#bgColor').addEventListener('input', (e) => {
    state.out.bgColor = e.target.value;
    if (state.out.bg !== 'color') { state.out.bg = 'color'; document.querySelector('input[name=bg][value=color]').checked = true; }
    saveSettings(); renderStage(); renderOutputInfo();
  });
  $('#fileName').addEventListener('input', (e) => { state.out.name = e.target.value; saveSettings(); });
  $('#exportBtn').addEventListener('click', exportImage);
  $('#exportTop').addEventListener('click', exportImage);
  $('#copyBtn').addEventListener('click', copyImage);

  let nudgeTimer = 0;
  window.addEventListener('keydown', (e) => {
    // The seam view is modal: only Escape (cancel) reaches past it.
    if (adj.it) { if (e.key === 'Escape') closeAdjust(false); return; }
    const typing = e.target.matches('input, select, textarea');
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === 'z') { if (typing && e.target.type === 'text') return; e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && key === 'y') { e.preventDefault(); redo(); return; }
    if (mod && key === 's') { e.preventDefault(); exportImage(); return; }
    if (mod && key === '0') { e.preventDefault(); setZoom('fit'); return; }
    if (mod && (key === '+' || key === '=')) { e.preventDefault(); stepZoom(1.25); return; }
    if (mod && key === '-') { e.preventDefault(); stepZoom(1 / 1.25); return; }
    if (typing || mod) return;
    const it = state.sel ? itemById(state.sel) : null;
    if ((key === 'delete' || key === 'backspace') && it) { e.preventDefault(); removeItem(it); }
    else if (key === 'escape') { if (adj.it) closeAdjust(false); else select(null); }
    else if (key === 'v') setTool('move');
    else if (key === 'h') setTool('hide');
    else if (key === 'r') setTool('reveal');
    else if (key === 'd') { state.showDiff = !state.showDiff; $('#showDiff').checked = state.showDiff; saveSettings(); drawOverlay(); }
    else if (key === '[' || key === ']') {
      state.brush.size = Math.max(4, Math.min(400, Math.round(state.brush.size * (key === ']' ? 1.2 : 1 / 1.2))));
      $('#brushSize').value = state.brush.size; $('#brushSizeVal').textContent = state.brush.size;
    } else if (it && e.key.startsWith('Arrow')) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      if (!nudgeTimer) pushState();
      clearTimeout(nudgeTimer);
      nudgeTimer = setTimeout(() => { nudgeTimer = 0; }, 600);
      moveBy(it, dx, dy);
      normalizePositions();
      renderStage(); renderInspector();
      scheduleDiffs();
    }
  });

  // ---------- toast ----------
  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 3600);
  }

  loadSettings();
  syncControls();
  render();

  // For the console and tests.
  window.seam = { state, pairs, masks, aligner, renderCanvas, realignAll, addToLayout };
})();

/* Seam alignment core.
 *
 * Self-contained so it can run in a Web Worker (its source is stringified into a blob)
 * or on the main thread as a fallback. Call SeamAlignCore(self) inside a worker,
 * SeamAlignCore(null) to get the API directly.
 *
 * Per image we build a pyramid. Each level stores, per pixel, quantised OKLab values:
 *   hp  lightness minus its local mean, divided by the local contrast: shadows, brightness
 *       and contrast changes cancel out (the idea behind normalised cross-correlation)
 *   qa, qb  chroma (absolute)
 *   ql  blurred lightness (absolute), used only to flag large real changes
 *   W   texture weight from the lightness gradient: flat areas carry no evidence
 * A slight blur at every level absorbs anti-aliasing and mild blur differences.
 *
 * Pixel match score s = 1 / (1 + ΔE² / σ²), where ΔE is the OKLab distance on (hp, a, b).
 * An offset's score is Σ w·(2s − 1) over textured pixels: matches add, mismatches subtract,
 * flat pixels are neutral. A larger matching common area therefore wins, and small
 * changed spots only cost a little.
 */
function SeamAlignCore(scope) {
  'use strict';

  const SIG = 0.05;                          // OKLab distance where a pixel counts as half a match
  const HP_SCALE = 40, HP_SIG = 0.6;         // hp is in local-contrast units, stored ×40
  const KH = 1 / (HP_SCALE * HP_SCALE * HP_SIG * HP_SIG);
  const KC = 1 / (255 * 255 * SIG * SIG);    // a, b are stored ×255
  // Absolute changes count as real even on flat areas. Lightness gets a wide margin so
  // shadows pass; colour (chroma) changes are caught much earlier.
  const ABS_L = 0.35, ABS_C2 = 0.08 * 0.08;
  const W_MIN = 25;                          // texture weight (0–255) for a pixel to be sampled
  const MAX_SAMPLES = 40000;
  const cache = new Map();

  const lin = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    lin[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function toOklab(rgba, n) {
    const L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n), V = new Uint8Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = lin[rgba[p]], g = lin[rgba[p + 1]], b = lin[rgba[p + 2]];
      const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
      const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
      const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
      L[i] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
      A[i] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
      B[i] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
      V[i] = rgba[p + 3] >= 128 ? 1 : 0;
    }
    return { L, A, B, V };
  }

  function blurBox(src, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    const d = 2 * r + 1;
    for (let y = 0; y < h; y++) {
      const o = y * w;
      let acc = 0;
      for (let x = -r; x <= r; x++) acc += src[o + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[o + x] = acc / d;
        acc += src[o + Math.min(w - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = acc / d;
        acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
    return out;
  }

  const q8 = (v) => (v > 127 ? 127 : v < -127 ? -127 : Math.round(v));

  function makeLevel(w, h, L, A, B, V) {
    const n = w * h;
    const Lb = blurBox(L, w, h, 1), Ab = blurBox(A, w, h, 1), Bb = blurBox(B, w, h, 1);
    const Lm = blurBox(L, w, h, 6);
    const L2 = new Float32Array(n);
    for (let i = 0; i < n; i++) L2[i] = Lb[i] * Lb[i];
    const L2m = blurBox(L2, w, h, 6);
    const hp = new Int8Array(n), qa = new Int8Array(n), qb = new Int8Array(n);
    const ql = new Uint8Array(n), W = new Uint8Array(n);
    let count = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const sd = Math.sqrt(Math.max(0, L2m[i] - Lm[i] * Lm[i]));
        hp[i] = q8(((Lb[i] - Lm[i]) / (sd + 0.03)) * HP_SCALE);
        qa[i] = q8(Ab[i] * 255);
        qb[i] = q8(Bb[i] * 255);
        ql[i] = Math.max(0, Math.min(255, Math.round(Lb[i] * 255)));
        if (!V[i]) continue;
        const gx = Lb[x < w - 1 ? i + 1 : i] - Lb[x > 0 ? i - 1 : i];
        const gy = Lb[y < h - 1 ? i + w : i] - Lb[y > 0 ? i - w : i];
        W[i] = Math.min(255, Math.round((Math.sqrt(gx * gx + gy * gy) / 0.06) * 255));
        if (W[i] > W_MIN) count++;
      }
    }
    const take = Math.min(count, MAX_SAMPLES);
    const sx = new Int32Array(take), sy = new Int32Array(take);
    const step = count / Math.max(1, take);
    let k = 0, seen = 0, next = 0;
    for (let i = 0; i < n && k < take; i++) {
      if (W[i] <= W_MIN) continue;
      if (seen >= next) { sx[k] = i % w; sy[k] = (i / w) | 0; k++; next += step; }
      seen++;
    }
    // Cell grid used to find the largest connected matching area for an offset.
    const cs = Math.max(1, Math.floor(Math.log2(Math.min(w, h) / 24)));
    const cols = (w >> cs) + 1, rows = (h >> cs) + 1;
    let sumW = 0;
    for (let i = 0; i < take; i++) sumW += W[sy[i] * w + sx[i]] / 255;
    return { w, h, hp, qa, qb, ql, W, V, sx, sy, cs, cols, rows, sumW,
      cellS: new Float32Array(cols * rows), cellT: new Float32Array(cols * rows) };
  }

  function down(w, h, L, A, B, V) {
    const w2 = Math.max(1, w >> 1), h2 = Math.max(1, h >> 1);
    const n = w2 * h2;
    const L2 = new Float32Array(n), A2 = new Float32Array(n), B2 = new Float32Array(n), V2 = new Uint8Array(n);
    for (let y = 0; y < h2; y++) {
      const ya = 2 * y, yb = Math.min(h - 1, ya + 1);
      for (let x = 0; x < w2; x++) {
        const xa = 2 * x, xb = Math.min(w - 1, xa + 1);
        const i00 = ya * w + xa, i01 = ya * w + xb, i10 = yb * w + xa, i11 = yb * w + xb, o = y * w2 + x;
        L2[o] = (L[i00] + L[i01] + L[i10] + L[i11]) / 4;
        A2[o] = (A[i00] + A[i01] + A[i10] + A[i11]) / 4;
        B2[o] = (B[i00] + B[i01] + B[i10] + B[i11]) / 4;
        V2[o] = V[i00] + V[i01] + V[i10] + V[i11] >= 2 ? 1 : 0;
      }
    }
    return { w: w2, h: h2, L: L2, A: A2, B: B2, V: V2 };
  }

  function prepare(id, w, h, buffer) {
    const rgba = new Uint8ClampedArray(buffer);
    let { L, A, B, V } = toOklab(rgba, w * h);
    const levels = [makeLevel(w, h, L, A, B, V)];
    let cw = w, ch = h;
    while (Math.max(cw, ch) > 32 && Math.min(cw, ch) > 8) {
      const d = down(cw, ch, L, A, B, V);
      ({ L, A, B, V } = d);
      cw = d.w; ch = d.h;
      levels.push(makeLevel(cw, ch, L, A, B, V));
    }
    cache.set(id, { w, h, levels });
    return { levels: levels.length };
  }

  /* Score of B placed at (dx, dy) in A's coordinates.
   * Contributions are gathered per cell of A's grid, then blob() picks the best matching band.
   * Returns the area's score; its weight goes to lastT, its bounding box (A coords) to lastBox. */
  let lastT = 0, lastBox = null, lastAllT = 0;
  // Unrelated detail agrees a little by chance (more at coarse levels). Subtracting this makes
  // chance agreement count against a band, so long weakly similar bands cannot win.
  const BIAS = 0.35;
  function evalOffset(a, b, dx, dy) {
    const { cs, cols, cellS, cellT } = a;
    cellS.fill(0); cellT.fill(0);
    const aw = a.w, bw = b.w, bh = b.h, ah = a.h;
    for (let k = 0; k < a.sx.length; k++) {
      const x = a.sx[k], y = a.sy[k], bx = x - dx, by = y - dy;
      if (bx < 0 || by < 0 || bx >= bw || by >= bh) continue;
      const j = by * bw + bx;
      if (!b.V[j]) continue;
      const i = y * aw + x;
      const dh = a.hp[i] - b.hp[j], da = a.qa[i] - b.qa[j], db = a.qb[i] - b.qb[j];
      const s = 1 / (1 + dh * dh * KH + (da * da + db * db) * KC);
      const wt = (a.W[i] > b.W[j] ? a.W[i] : b.W[j]) / 255;
      const c = (y >> cs) * cols + (x >> cs);
      cellS[c] += wt * (2 * s - 1 - BIAS); cellT[c] += wt;
    }
    for (let k = 0; k < b.sx.length; k++) {
      const x = b.sx[k], y = b.sy[k], ax = x + dx, ay = y + dy;
      if (ax < 0 || ay < 0 || ax >= aw || ay >= ah) continue;
      const i = ay * aw + ax;
      if (!a.V[i]) continue;
      const j = y * bw + x;
      const dh = a.hp[i] - b.hp[j], da = a.qa[i] - b.qa[j], db = a.qb[i] - b.qb[j];
      const s = 1 / (1 + dh * dh * KH + (da * da + db * db) * KC);
      const wt = (a.W[i] > b.W[j] ? a.W[i] : b.W[j]) / 255;
      const c = (ay >> cs) * cols + (ax >> cs);
      cellS[c] += wt * (2 * s - 1 - BIAS); cellT[c] += wt;
    }
    return blob(a, dx, dy, b);
  }

  /* Best contiguous band of cell rows (and of cell columns), maximum-sum: mismatches inside the
   * band count against it, but a fixed header, footer or sidebar at the band's ends is left out.
   * The better of the two bands is the matched area. */
  const bandRows = new Float32Array(4096), bandRowsT = new Float32Array(4096);
  function blob(a, dx, dy, b) {
    const { cols, cellS, cellT, cs } = a;
    const cx0 = Math.max(0, dx) >> cs, cy0 = Math.max(0, dy) >> cs;
    const cx1 = (Math.min(a.w, dx + b.w) - 1) >> cs, cy1 = (Math.min(a.h, dy + b.h) - 1) >> cs;
    let best = -Infinity, bestT = 0, bestBox = null, allT = 0;
    for (const vertical of [true, false]) {
      const n0 = vertical ? cy0 : cx0, n1 = vertical ? cy1 : cx1;
      const m0 = vertical ? cx0 : cy0, m1 = vertical ? cx1 : cy1;
      for (let t = n0; t <= n1; t++) {
        let S = 0, T = 0;
        for (let u = m0; u <= m1; u++) { const c = vertical ? t * cols + u : u * cols + t; S += cellS[c]; T += cellT[c]; }
        bandRows[t - n0] = S; bandRowsT[t - n0] = T;
      }
      let run = 0, runT = 0, start = n0;
      for (let t = n0; t <= n1; t++) {
        if (run <= 0) { run = 0; runT = 0; start = t; }
        run += bandRows[t - n0]; runT += bandRowsT[t - n0];
        if (run > best) {
          best = run; bestT = runT;
          bestBox = vertical
            ? [cx0 << cs, start << cs, Math.min(a.w, (cx1 + 1) << cs), Math.min(a.h, (t + 1) << cs)]
            : [start << cs, cy0 << cs, Math.min(a.w, (t + 1) << cs), Math.min(a.h, (cy1 + 1) << cs)];
        }
      }
      if (vertical) for (let t = 0; t <= n1 - n0; t++) allT += bandRowsT[t];
    }
    lastT = bestT; lastBox = bestBox; lastAllT = allT;
    return best > 0 ? best : 0;
  }

  function overlapArea(a, b, dx, dy) {
    const ow = Math.min(a.w, dx + b.w) - Math.max(0, dx);
    const oh = Math.min(a.h, dy + b.h) - Math.max(0, dy);
    return ow > 0 && oh > 0 ? ow * oh : 0;
  }

  function getPair(aId, bId) {
    const PA = cache.get(aId), PB = cache.get(bId);
    if (!PA || !PB) throw new Error('not prepared');
    return { PA, PB, nLv: Math.min(PA.levels.length, PB.levels.length) };
  }

  /** Walk from level k0 to full resolution, testing ±2 px at each level.
   *  With a hint, near-best positions closest to the hint win (minimal movement). */
  const allowed = (constraint, dx, dy) => !(constraint === 'row' && dx < 1) && !(constraint === 'column' && dy < 1);
  function refine(PA, PB, k0, dx, dy, hint, constraint) {
    let S = 0, T = 0;
    for (let k = k0 - 1; k >= 0; k--) {
      dx *= 2; dy *= 2;
      const a = PA.levels[k], b = PB.levels[k];
      const evals = [];
      let max = -Infinity;
      for (let oy = -2; oy <= 2; oy++) for (let ox = -2; ox <= 2; ox++) {
        if (!overlapArea(a, b, dx + ox, dy + oy) || !allowed(constraint, dx + ox, dy + oy)) continue;
        const s = evalOffset(a, b, dx + ox, dy + oy);
        evals.push({ dx: dx + ox, dy: dy + oy, S: s, T: lastT });
        if (s > max) max = s;
      }
      if (!evals.length) break;
      let pick;
      if (hint && max > 0) {
        const hx = hint.dx / 2 ** k, hy = hint.dy / 2 ** k;
        pick = evals.filter((e) => e.S >= 0.97 * max)
          .reduce((p, e) => (Math.hypot(e.dx - hx, e.dy - hy) < Math.hypot(p.dx - hx, p.dy - hy) ? e : p));
      } else pick = evals.reduce((p, e) => (e.S > p.S ? e : p));
      ({ dx, dy, S, T } = pick);
    }
    // Final score and matched area at full resolution.
    S = evalOffset(PA.levels[0], PB.levels[0], dx, dy); T = lastT;
    return { dx, dy, S, T, box: lastBox, allT: lastAllT };
  }

  /** A match needs a matched band that is clean (ratio) and large compared with the images'
   *  detail (minShare of the smaller image's total). Real overlaps measured 0.29–0.38, chance
   *  matches (shifted footers, similar text lines) 0.05–0.09. A search started from where the
   *  person dropped the image accepts smaller overlaps, since the drop already says where. */
  function verdict(r, PA, PB, minShare = 0.15) {
    const ratio = r.T > 0 ? r.S / r.T + BIAS : 0;
    const share = r.S / Math.max(1, Math.min(PA.levels[0].sumW, PB.levels[0].sumW));
    return { dx: r.dx, dy: r.dy, S: r.S, ratio, share, box: r.box, coverage: r.allT > 0 ? r.T / r.allT : 0,
      found: share >= minShare && ratio > 0.6 };
  }

  /** A copy of a level with at most n samples, for the exhaustive pass. */
  function thin(l, n) {
    if (l.sx.length <= n) return l;
    const step = l.sx.length / n, sx = new Int32Array(n), sy = new Int32Array(n);
    for (let k = 0; k < n; k++) { const i = Math.floor(k * step); sx[k] = l.sx[i]; sy[k] = l.sy[i]; }
    return { ...l, sx, sy };
  }

  /** Every offset in a range at one level; returns up to 10 distinct best candidates. */
  function scan(PA, PB, nLv, rangeOf) {
    const COARSE_SAMPLES = 5000, BUDGET = 1.2e8;
    // Finest level whose exhaustive scan fits the budget.
    let c = nLv - 1;
    for (let k = nLv - 1; k >= 0; k--) {
      const r = rangeOf(PA.levels[k], PB.levels[k]);
      const offsets = (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1);
      const samples = Math.min(PA.levels[k].sx.length, COARSE_SAMPLES) + Math.min(PB.levels[k].sx.length, COARSE_SAMPLES);
      if (offsets * samples > BUDGET) break;
      c = k;
    }
    const a = thin(PA.levels[c], COARSE_SAMPLES), b = thin(PB.levels[c], COARSE_SAMPLES);
    const r = rangeOf(a, b);
    const minArea = Math.max(4, 0.03 * Math.min(a.w * a.h, b.w * b.h));
    const cands = [];
    for (let dy = r.y0; dy <= r.y1; dy++) for (let dx = r.x0; dx <= r.x1; dx++) {
      if (overlapArea(a, b, dx, dy) < minArea) continue;
      const s = evalOffset(a, b, dx, dy);
      if (s > 0) cands.push({ dx, dy, S: s });
    }
    cands.sort((p, q) => q.S - p.S);
    const picked = [];
    for (const cd of cands) {
      if (picked.length >= 10) break;
      if (picked.every((p) => Math.abs(p.dx - cd.dx) > 2 || Math.abs(p.dy - cd.dy) > 2)) picked.push(cd);
    }
    return { c, picked };
  }

  /** Full search. constraint: 'row' (B starts right of A), 'column' (B starts below A) or 'free'. */
  function alignGlobal(aId, bId, constraint) {
    const { PA, PB, nLv } = getPair(aId, bId);
    const full = (a, b) => ({
      x0: constraint === 'row' ? 1 : -(b.w - 1), x1: a.w - 1,
      y0: constraint === 'column' ? 1 : -(b.h - 1), y1: a.h - 1,
    });
    // Scrolling captures barely drift sideways, so chain modes first try a narrow cross range,
    // which lets the scan run at a finer level.
    const passes = [];
    if (constraint === 'column') passes.push((a, b) => { const f = full(a, b), m = Math.max(2, Math.round(a.w * 0.06)); return { ...f, x0: -m, x1: m }; });
    if (constraint === 'row') passes.push((a, b) => { const f = full(a, b), m = Math.max(2, Math.round(a.h * 0.06)); return { ...f, y0: -m, y1: m }; });
    passes.push(full);
    let best = null;
    for (const rangeOf of passes) {
      const { c, picked } = scan(PA, PB, nLv, rangeOf);
      for (const p of picked) {
        const r = refine(PA, PB, c, p.dx, p.dy, null, constraint);
        if (!best || r.S > best.S) best = r;
      }
      if (best && verdict(best, PA, PB).found) break;
    }
    if (!best) return { found: false, dx: 0, dy: 0, S: 0, ratio: 0 };
    return verdict(best, PA, PB);
  }

  /** Search near a hint (B's offset where the person dropped it). Prefers the closest good match. */
  function alignLocal(aId, bId, hx, hy, radius) {
    const { PA, PB, nLv } = getPair(aId, bId);
    radius = radius || 64;
    const k = Math.min(nLv - 1, 3);
    const a = PA.levels[k], b = PB.levels[k], sc = 2 ** k;
    const cx = Math.round(hx / sc), cy = Math.round(hy / sc), R = Math.max(2, Math.ceil(radius / sc));
    const evals = [];
    let max = -Infinity;
    for (let dy = cy - R; dy <= cy + R; dy++) for (let dx = cx - R; dx <= cx + R; dx++) {
      if (!overlapArea(a, b, dx, dy)) continue;
      const s = evalOffset(a, b, dx, dy);
      evals.push({ dx, dy, S: s });
      if (s > max) max = s;
    }
    if (!evals.length || max <= 0) {
      if (radius < 600) return alignLocal(aId, bId, hx, hy, radius * 3);
      return { found: false, dx: hx, dy: hy, S: 0, ratio: 0 };
    }
    const hxs = hx / sc, hys = hy / sc;
    const start = evals.filter((e) => e.S >= 0.9 * max)
      .reduce((p, e) => (Math.hypot(e.dx - hxs, e.dy - hys) < Math.hypot(p.dx - hxs, p.dy - hys) ? e : p));
    const r = refine(PA, PB, k, start.dx, start.dy, { dx: hx, dy: hy }, 'free');
    const v = verdict(r, PA, PB, 0.05);
    if (!v.found && radius < 600) return alignLocal(aId, bId, hx, hy, radius * 3);
    return v;
  }

  /** Per-pixel comparison of the overlap with B at (dx, dy) in A's full-res coordinates.
   *  Returns labelled difference regions in A's coordinates at pyramid level lv. */
  function diff(aId, bId, dx, dy) {
    const { PA, PB, nLv } = getPair(aId, bId);
    const fullOw = Math.min(PA.w, dx + PB.w) - Math.max(0, dx);
    const fullOh = Math.min(PA.h, dy + PB.h) - Math.max(0, dy);
    if (fullOw <= 0 || fullOh <= 0) return null;
    // Half resolution at least: mild blur between captures mostly disappears there.
    let lv = Math.min(1, nLv - 1);
    while (lv < nLv - 1 && (fullOw * fullOh) / 4 ** lv > 4e6) lv++;
    const a = PA.levels[lv], b = PB.levels[lv];
    const sdx = Math.round(dx / 2 ** lv), sdy = Math.round(dy / 2 ** lv);
    const x0 = Math.max(0, sdx), y0 = Math.max(0, sdy);
    const x1 = Math.min(a.w, sdx + b.w), y1 = Math.min(a.h, sdy + b.h);
    const ow = x1 - x0, oh = y1 - y0;
    if (ow <= 0 || oh <= 0) return null;

    const flags = new Uint8Array(ow * oh);
    const M = 7;
    let S = 0, T = 0;
    for (let y = y0; y < y1; y++) {
      const by = y - sdy;
      if (by < 0 || by >= b.h) continue;
      for (let x = x0; x < x1; x++) {
        const bx = x - sdx;
        if (bx < 0 || bx >= b.w) continue;
        const i = y * a.w + x, j = by * b.w + bx;
        if (!a.V[i] || !b.V[j]) continue;
        const dh = a.hp[i] - b.hp[j], da = a.qa[i] - b.qa[j], db = a.qb[i] - b.qb[j];
        const s = 1 / (1 + dh * dh * KH + (da * da + db * db) * KC);
        const wt = (a.W[i] > b.W[j] ? a.W[i] : b.W[j]) / 255;
        S += wt * (2 * s - 1); T += wt;
        const dl = (a.ql[i] - b.ql[j]) / 255, ca = da / 255, cb = db / 255;
        // Near an image border the local-contrast window is cut off, so only absolute changes count there.
        const inner = x >= M && y >= M && x < a.w - M && y < a.h - M && bx >= M && by >= M && bx < b.w - M && by < b.h - M;
        const o = (y - y0) * ow + (x - x0);
        if ((inner && wt > 0.15 && s < 0.35) || Math.abs(dl) > ABS_L || ca * ca + cb * cb > ABS_C2) flags[o] = 1;
        else if (inner && wt > 0.15) flags[o] = s >= 0.6 ? 2 : 3;   // 2: textured and matching, 3: textured, unsure
      }
    }
    const { labels, regions } = sections(a, b, sdx, sdy, x0, y0, ow, oh, flags, lv);
    return { lv, x0, y0, w: ow, h: oh, labels, regions, ratio: T > 0 ? S / T : 0 };
  }

  /* Group per-pixel differences into sections: whole parts of the overlap that differ.
   *  1. Cells of ~8 px are matching (textured, similar), differing, or neutral (blank or unsure).
   *  2. Differing cells grow through neutral cells, never through matching ones, then shrink
   *     back (a closing), so nearby differences merge into one blob without eating matched content.
   *  3. Each blob's edges snap to the strongest straight edge nearby in either image (the bottom of
   *     a toolbar, the side of a card); a blob that mostly fills its box becomes that rectangle.
   *  Returns a label map over the overlap (at level lv) and one region per section. */
  function sections(a, b, sdx, sdy, x0, y0, ow, oh, flags, lv) {
    const C = Math.max(2, Math.round(8 / 2 ** lv));
    const cw = Math.ceil(ow / C), ch = Math.ceil(oh / C), nc = cw * ch;
    const nT = new Uint32Array(nc), nM = new Uint32Array(nc), nD = new Uint32Array(nc);
    for (let py = 0; py < oh; py++) for (let px = 0; px < ow; px++) {
      const f = flags[py * ow + px];
      if (!f) continue;
      const c = ((py / C) | 0) * cw + ((px / C) | 0);
      if (f === 1) nD[c]++; else { nT[c]++; if (f === 2) nM[c]++; }
    }
    const DIFF = 2, MATCH = 1, area = C * C;
    const st = new Uint8Array(nc);
    for (let c = 0; c < nc; c++) {
      if (nD[c] >= Math.max(2, 0.08 * area)) st[c] = DIFF;
      else if (nD[c] === 0 && nT[c] >= 0.15 * area && nM[c] >= 0.6 * nT[c]) st[c] = MATCH;
    }
    // Only solid matching areas stop differences from joining; thin lines of matching cells
    // (a shared edge, a border strip) do not. Opening: shrink the matching set by 1, grow it back.
    {
      let m = new Uint8Array(nc);
      for (let c = 0; c < nc; c++) if (st[c] === MATCH) m[c] = 1;
      const orig = m.slice();
      const step = (src, grow) => {
        const out = src.slice();
        for (let c = 0; c < nc; c++) {
          const cx = c % cw, cy = (c / cw) | 0;
          const nbs = [cx > 0 ? c - 1 : -1, cx < cw - 1 ? c + 1 : -1, cy > 0 ? c - cw : -1, cy < ch - 1 ? c + cw : -1];
          if (grow) { if (!src[c] && orig[c] && nbs.some((q) => q >= 0 && src[q])) out[c] = 1; }
          else if (src[c] && nbs.some((q) => q >= 0 && !src[q])) out[c] = 0;
        }
        return out;
      };
      m = step(step(m, false), true);
      for (let c = 0; c < nc; c++) if (st[c] === MATCH && !m[c]) st[c] = 0;
    }
    const R = Math.max(2, Math.min(12, Math.round(Math.max(cw, ch) * 0.05)));
    let set = new Uint8Array(nc);
    for (let c = 0; c < nc; c++) if (st[c] === DIFF) set[c] = 1;
    const nb = (c, fn) => {
      const cx = c % cw, cy = (c / cw) | 0;
      if (cx > 0) fn(c - 1); if (cx < cw - 1) fn(c + 1);
      if (cy > 0) fn(c - cw); if (cy < ch - 1) fn(c + cw);
    };
    for (let r = 0; r < R; r++) {
      const next = set.slice();
      for (let c = 0; c < nc; c++) {
        if (set[c] || st[c] === MATCH) continue;
        let hit = false; nb(c, (q) => { if (set[q]) hit = true; });
        if (hit) next[c] = 1;
      }
      set = next;
    }
    for (let r = 0; r < R; r++) {
      const next = set.slice();
      for (let c = 0; c < nc; c++) {
        if (!set[c] || st[c] === DIFF) continue;
        // The overlap's own border counts as inside, so sections touching it keep their extent.
        let out = false; nb(c, (q) => { if (!set[q]) out = true; });
        if (out) next[c] = 0;
      }
      set = next;
    }

    // Blobs (8-connected).
    const lab = new Int32Array(nc);
    const blobs = [];
    const stack = [];
    for (let c0 = 0; c0 < nc; c0++) {
      if (!set[c0] || lab[c0]) continue;
      const id = blobs.length + 1;
      let n = 0, bx0 = cw, by0 = ch, bx1 = 0, by1 = 0;
      lab[c0] = id; stack.push(c0);
      while (stack.length) {
        const c = stack.pop(), cx = c % cw, cy = (c / cw) | 0;
        n++;
        if (cx < bx0) bx0 = cx; if (cx > bx1) bx1 = cx; if (cy < by0) by0 = cy; if (cy > by1) by1 = cy;
        for (let yy = Math.max(0, cy - 1); yy <= Math.min(ch - 1, cy + 1); yy++)
          for (let xx = Math.max(0, cx - 1); xx <= Math.min(cw - 1, cx + 1); xx++) {
            const q = yy * cw + xx;
            if (set[q] && !lab[q]) { lab[q] = id; stack.push(q); }
          }
      }
      blobs.push({ id, n, bx0, by0, bx1, by1 });
    }

    // Edge strength between pixel rows py-1 and py (or columns), in either image, over a span.
    const qlA = (px, py) => a.ql[(y0 + py) * a.w + x0 + px];
    const qlB = (px, py) => b.ql[(y0 + py - sdy) * b.w + x0 + px - sdx];
    const rowEdge = (py, p0, p1) => {
      let e = 0;
      for (let px = p0; px < p1; px++) e += Math.max(Math.abs(qlA(px, py) - qlA(px, py - 1)), Math.abs(qlB(px, py) - qlB(px, py - 1)));
      return e / Math.max(1, p1 - p0);
    };
    const colEdge = (px, p0, p1) => {
      let e = 0;
      for (let py = p0; py < p1; py++) e += Math.max(Math.abs(qlA(px, py) - qlA(px - 1, py)), Math.abs(qlB(px, py) - qlB(px - 1, py)));
      return e / Math.max(1, p1 - p0);
    };
    const EDGE_MIN = 6;  // mean lightness step (0–255) that counts as a border
    const snap = (pos, lim, span0, span1, edgeFn) => {
      const w = 2 * C;
      if (pos <= w) return 0;
      if (pos >= lim - w) return lim;
      let best = pos, bestE = EDGE_MIN;
      for (let p = Math.max(1, pos - w); p <= Math.min(lim - 1, pos + w); p++) {
        const e = edgeFn(p, span0, span1);
        if (e > bestE) { bestE = e; best = p; }
      }
      return best;
    };

    // Sections: snapped rectangles for blobs that mostly fill their box, raw blobs otherwise.
    let secs = [];
    for (const bl of blobs) {
      if (bl.n < 3) continue;
      let rx0 = bl.bx0 * C, ry0 = bl.by0 * C, rx1 = Math.min(ow, (bl.bx1 + 1) * C), ry1 = Math.min(oh, (bl.by1 + 1) * C);
      ry0 = snap(ry0, oh, rx0, rx1, rowEdge); ry1 = snap(ry1, oh, rx0, rx1, rowEdge);
      rx0 = snap(rx0, ow, ry0, ry1, colEdge); rx1 = snap(rx1, ow, ry0, ry1, colEdge);
      // Reach the overlap's edge when nothing but blank cells lies between (a full-width bar).
      const blankStrip = (cx0, cy0, cx1, cy1) => {
        for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) if (st[cy * cw + cx] === MATCH) return false;
        return true;
      };
      const cy0 = (ry0 / C) | 0, cy1 = Math.max(cy0, Math.ceil(ry1 / C) - 1);
      const cx0 = (rx0 / C) | 0, cx1 = Math.max(cx0, Math.ceil(rx1 / C) - 1);
      // Only across a gap small next to the section itself: a toolbar's margin, not open space.
      const W0 = rx1 - rx0, H0 = ry1 - ry0;
      if (rx0 > 0 && rx0 <= W0 * 0.2 && blankStrip(0, cy0, cx0, cy1)) rx0 = 0;
      if (rx1 < ow && ow - rx1 <= W0 * 0.2 && blankStrip(cx1, cy0, cw - 1, cy1)) rx1 = ow;
      if (ry0 > 0 && ry0 <= H0 * 0.2 && blankStrip(cx0, 0, cx1, cy0)) ry0 = 0;
      if (ry1 < oh && oh - ry1 <= H0 * 0.2 && blankStrip(cx0, cy1, cx1, ch - 1)) ry1 = oh;
      if (rx1 <= rx0 || ry1 <= ry0) continue;
      const fill = bl.n / ((bl.bx1 - bl.bx0 + 1) * (bl.by1 - bl.by0 + 1));
      secs.push({ blobs: [bl.id], rect: fill >= 0.55, x0: rx0, y0: ry0, x1: rx1, y1: ry1 });
    }
    // Merge a section into another when at least 75% of it lies inside the other. The other is
    // grown by the piece's own thickness first, so a sliver touching a section's side counts.
    const areaOf = (r) => (r.x1 - r.x0) * (r.y1 - r.y0);
    const inter = (p, q) => {
      const m = Math.min(p.x1 - p.x0, p.y1 - p.y0);
      return Math.max(0, Math.min(p.x1, q.x1 + m) - Math.max(p.x0, q.x0 - m)) * Math.max(0, Math.min(p.y1, q.y1 + m) - Math.max(p.y0, q.y0 - m));
    };
    for (let merged = true; merged;) {
      merged = false;
      for (let i = 0; i < secs.length && !merged; i++) for (let j = 0; j < secs.length && !merged; j++) {
        if (i === j) continue;
        const p = secs[i], q = secs[j];
        if (inter(p, q) < 0.75 * areaOf(p)) continue;
        secs[j] = { blobs: p.blobs.concat(q.blobs), rect: p.rect || q.rect,
          x0: Math.min(p.x0, q.x0), y0: Math.min(p.y0, q.y0), x1: Math.max(p.x1, q.x1), y1: Math.max(p.y1, q.y1) };
        secs.splice(i, 1);
        merged = true;
      }
    }
    secs.sort((p, q) => (q.x1 - q.x0) * (q.y1 - q.y0) - (p.x1 - p.x0) * (p.y1 - p.y0));
    secs = secs.slice(0, 200);

    // Rasterise: rectangles fill their box; blobs fill their cells.
    const labels = new Int32Array(ow * oh);
    const regions = [];
    secs.forEach((sc, k) => {
      const label = k + 1;
      const own = new Set(sc.blobs);
      let n = 0, mx0 = ow, my0 = oh, mx1 = 0, my1 = 0;
      for (let py = sc.y0; py < sc.y1; py++) for (let px = sc.x0; px < sc.x1; px++) {
        const o = py * ow + px;
        if (labels[o]) continue;
        if (!sc.rect && !own.has(lab[((py / C) | 0) * cw + ((px / C) | 0)])) continue;
        labels[o] = label; n++;
        if (px < mx0) mx0 = px; if (px > mx1) mx1 = px; if (py < my0) my0 = py; if (py > my1) my1 = py;
      }
      if (n) regions.push({ label, area: n, bbox: [mx0, my0, mx1, my1], rect: sc.rect });
    });
    return { labels, regions };
  }


  /** Where to cut between A (underneath) and B (on top, at dx, dy): the row (axis 'v') or column
   *  (axis 'h') inside the matched box with the least difference, preferring blank space so the
   *  cut avoids text. Returned in A's full-resolution coordinates. */
  function seam(aId, bId, dx, dy, axis, box) {
    const { PA, PB } = getPair(aId, bId);
    const a = PA.levels[0], b = PB.levels[0];
    const ox0 = Math.max(0, dx), oy0 = Math.max(0, dy);
    const ox1 = Math.min(a.w, dx + b.w), oy1 = Math.min(a.h, dy + b.h);
    const V = axis === 'v';
    let lo = V ? Math.max(oy0, box[1]) : Math.max(ox0, box[0]);
    let hi = V ? Math.min(oy1, box[3]) : Math.min(ox1, box[2]);
    const span = hi - lo;
    if (span <= 2) return Math.round((lo + hi) / 2);
    lo += Math.floor(span * 0.1); hi -= Math.floor(span * 0.1);
    const mid = (lo + hi) / 2;
    let best = lo, bestCost = Infinity;
    for (let t = lo; t < hi; t++) {
      let cost = 0;
      const u0 = V ? ox0 : oy0, u1 = V ? ox1 : oy1;
      for (let u = u0; u < u1; u++) {
        const x = V ? u : t, y = V ? t : u;
        const i = y * a.w + x, j = (y - dy) * b.w + (x - dx);
        const dh = a.hp[i] - b.hp[j], da = a.qa[i] - b.qa[j], db = a.qb[i] - b.qb[j];
        const s = 1 / (1 + dh * dh * KH + (da * da + db * db) * KC);
        const wt = (a.W[i] > b.W[j] ? a.W[i] : b.W[j]) / 255;
        cost += wt * (1 - s) * 4 + wt * 0.5 + Math.abs(a.ql[i] - b.ql[j]) / 255;
      }
      cost = cost / (u1 - u0) + Math.abs(t - mid) / (hi - lo + 1) * 0.02;
      if (cost < bestCost) { bestCost = cost; best = t; }
    }
    return best;
  }

  const api = {
    seam,
    info: (id) => ({ sumW: cache.get(id).levels[0].sumW, samples: cache.get(id).levels[0].sx.length }),
    score: (aId, bId, k, dx, dy) => { const { PA, PB } = getPair(aId, bId); const S = evalOffset(PA.levels[k], PB.levels[k], dx, dy); return { S, T: lastT, allT: lastAllT, box: lastBox }; },
    ping: () => 'pong',
    prepare,
    alignGlobal,
    alignLocal,
    diff,
    forget: (id) => { cache.delete(id); return true; },
  };

  if (scope) {
    scope.onmessage = (e) => {
      const { id, op, args } = e.data;
      try {
        const r = api[op](...args);
        scope.postMessage({ id, ok: true, r }, r && r.labels ? [r.labels.buffer] : []);
      } catch (err) {
        scope.postMessage({ id, ok: false, err: String((err && err.message) || err) });
      }
    };
  }
  return api;
}

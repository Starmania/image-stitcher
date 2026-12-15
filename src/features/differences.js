/**
 * Differences between overlapping items, shown as sections.
 *
 * Every pair of overlapping items (`top` drawn over `bottom`) is compared by the aligner, which
 * returns a label map and a list of sections (see aligner/core.js `diff`). A section shows the
 * top image or, when the top's mask hides it, the image underneath; switching a section edits
 * the top's mask. Sections of pairs sharing a top image that lie at least 75% inside another
 * are folded into it, so each problem is shown and counted once.
 */
import { compareItems } from '../aligner/index.js';
import { record } from '../model/history.js';
import { itemById, masks, overlapRect, pairs, state } from '../model/state.js';
import { renderInspector } from '../ui/inspector.js';
import { drawOverlay, redrawTile } from '../ui/stage.js';
import { getMask, maskEntry } from './masks.js';

/** Overlay colours: the top image shows, the image underneath shows. */
export const SECTION_COLORS = { top: [226, 85, 58], bottom: [52, 120, 220] };

/** Delay before comparing after a change, so quick successive changes compare once. */
const COMPARE_DELAY_MS = 120;
/** Edge padding when switching a section, in pixels. */
const SWITCH_PADDING = 4;

let compareTimer = 0;
let generation = 0;

const pairKey = (top, bottom) => `${top.id}|${bottom.id}`;
/** What a comparison depends on: both images and their relative position. */
const comparedLayout = (top, bottom) => ({
  topImageId: top.imageId,
  bottomImageId: bottom.imageId,
  dx: bottom.x - top.x,
  dy: bottom.y - top.y,
});

/** Whether a comparison was made for `top` and `bottom` as they are now. */
const comparedAsNow = (pair, top, bottom) =>
  pair.compared.topImageId === top.imageId &&
  pair.compared.bottomImageId === bottom.imageId &&
  pair.compared.dx === bottom.x - top.x &&
  pair.compared.dy === bottom.y - top.y;

/** Compare again soon (debounced). */
export function scheduleDiffs() {
  clearTimeout(compareTimer);
  compareTimer = setTimeout(computeDiffs, COMPARE_DELAY_MS);
}

/** Compare every overlapping pair whose position changed; drop pairs that no longer overlap. */
async function computeDiffs() {
  const run = ++generation;
  const keep = new Set();
  const items = state.items.slice();
  for (let j = 1; j < items.length; j++) {
    for (let i = 0; i < j; i++) {
      const top = items[j];
      const bottom = items[i];
      if (!overlapRect(top, bottom)) continue;
      const key = pairKey(top, bottom);
      keep.add(key);
      const existing = pairs.get(key);
      if (existing && comparedAsNow(existing, top, bottom)) continue;
      // Record the layout before the async call: items may move while it runs.
      const compared = comparedLayout(top, bottom);
      const res = await compareItems(top, bottom).catch(() => null);
      if (run !== generation) return; // a newer comparison started
      const pair = { key, topId: top.id, bottomId: bottom.id, compared, res, byLabel: new Map() };
      for (const region of res?.regions ?? []) pair.byLabel.set(region.label, region);
      pairs.set(key, pair);
      buildOverlay(pair);
      drawOverlay();
    }
  }
  for (const key of [...pairs.keys()]) if (!keep.has(key)) pairs.delete(key);
  linkSections();
  rebuildAllOverlays();
  renderInspector();
}

/** Whether a stored comparison still matches the layout. */
export function pairIsCurrent(pair) {
  const top = itemById(pair.topId);
  const bottom = itemById(pair.bottomId);
  return (
    top &&
    bottom &&
    pair.res &&
    comparedAsNow(pair, top, bottom) &&
    state.items.indexOf(top) > state.items.indexOf(bottom)
  );
}

export const currentPairs = () => [...pairs.values()].filter(pairIsCurrent);

/** Sections to show for a pair: those not folded into another. */
export const visibleSections = (pair) => pair.res.regions.filter((region) => !region.parent);

/** Level-to-world scale of a comparison. */
const scaleOf = (res) => 2 ** res.lv;

/** A section's box in world coordinates. */
function sectionWorld(pair, region) {
  const top = itemById(pair.topId);
  const { res } = pair;
  const k = scaleOf(res);
  const [bx0, by0, bx1, by1] = region.bbox;
  return {
    x0: top.x + (res.x0 + bx0) * k,
    y0: top.y + (res.y0 + by0) * k,
    x1: top.x + (res.x0 + bx1 + 1) * k,
    y1: top.y + (res.y0 + by1 + 1) * k,
  };
}

/**
 * Fold sections of pairs sharing a top image: one at least 75% inside another becomes its
 * child (drawn and counted once; switching the parent switches it too).
 */
function linkSections() {
  const all = [];
  for (const pair of currentPairs()) {
    for (const region of pair.res.regions) {
      region.parent = null;
      region.children = [];
      const box = sectionWorld(pair, region);
      all.push({ pair, region, box, area: (box.x1 - box.x0) * (box.y1 - box.y0) });
    }
  }
  all.sort((u, v) => u.area - v.area);
  for (let i = 0; i < all.length; i++) {
    const small = all[i];
    for (let j = all.length - 1; j > i; j--) {
      const big = all[j];
      if (big.pair === small.pair || big.pair.topId !== small.pair.topId || big.region.parent) {
        continue;
      }
      const ix = Math.max(
        0,
        Math.min(small.box.x1, big.box.x1) - Math.max(small.box.x0, big.box.x0),
      );
      const iy = Math.max(
        0,
        Math.min(small.box.y1, big.box.y1) - Math.max(small.box.y0, big.box.y0),
      );
      if (ix * iy >= 0.75 * small.area) {
        small.region.parent = { pair: big.pair, region: big.region };
        big.region.children.push({ pair: small.pair, region: small.region });
        break;
      }
    }
  }
}

/** Whether the image underneath shows in a section (the top's mask hides it there). */
function showsBottom(pair, region) {
  const mask = masks.get(pair.topId);
  if (!mask) return false;
  const { res } = pair;
  const k = scaleOf(res);
  const [bx0, by0, bx1, by1] = region.bbox;
  const x = Math.floor((res.x0 + bx0) * k);
  const y = Math.floor((res.y0 + by0) * k);
  const w = Math.max(1, Math.ceil((bx1 - bx0 + 1) * k));
  const h = Math.max(1, Math.ceil((by1 - by0 + 1) * k));
  const alpha = mask.getContext('2d', { willReadFrequently: true }).getImageData(x, y, w, h).data;
  // Average the mask over a sample of the section's own pixels.
  let sum = 0;
  let count = 0;
  const stride = Math.max(1, Math.floor(Math.sqrt(region.area) / 8));
  for (let ly = by0; ly <= by1; ly += stride) {
    for (let lx = bx0; lx <= bx1; lx += stride) {
      if (res.labels[ly * res.w + lx] !== region.label) continue;
      const mx = Math.min(w - 1, Math.floor((lx - bx0) * k + k / 2));
      const my = Math.min(h - 1, Math.floor((ly - by0) * k + k / 2));
      sum += alpha[(my * w + mx) * 4 + 3];
      count++;
    }
  }
  return count > 0 && sum / count < 128;
}

/**
 * Prepare a pair's overlay: which image each section shows, and a canvas with the
 * non-rectangular sections (rectangles are drawn as vectors by ui/stage.js).
 */
function buildOverlay(pair) {
  pair.overlay = null;
  const { res } = pair;
  if (!res || !res.regions.length) return;
  pair.showsBottom = new Map(
    res.regions.map((region) => [region.label, showsBottom(pair, region)]),
  );
  const canvas = document.createElement('canvas');
  canvas.width = res.w;
  canvas.height = res.h;
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(res.w, res.h);
  const data = image.data;
  const skip = new Set(res.regions.filter((r) => r.rect || r.parent).map((r) => r.label));
  const { w: W, labels: L } = res;
  for (let i = 0; i < L.length; i++) {
    const label = L[i];
    if (!label || skip.has(label)) continue;
    const x = i % W;
    const edge =
      x === 0 ||
      x === W - 1 ||
      i < W ||
      i >= L.length - W ||
      L[i - 1] !== label ||
      L[i + 1] !== label ||
      L[i - W] !== label ||
      L[i + W] !== label;
    const color = pair.showsBottom.get(label) ? SECTION_COLORS.bottom : SECTION_COLORS.top;
    const o = i * 4;
    data[o] = color[0];
    data[o + 1] = color[1];
    data[o + 2] = color[2];
    data[o + 3] = edge ? 230 : 55;
  }
  ctx.putImageData(image, 0, 0);
  pair.overlay = canvas;
}

export function rebuildAllOverlays() {
  for (const pair of currentPairs()) buildOverlay(pair);
  drawOverlay();
}

/** Rebuild the overlays of pairs where `itemId` is on top (its mask changed). */
export function refreshOverlaysOf(itemId) {
  for (const pair of currentPairs()) if (pair.topId === itemId) buildOverlay(pair);
  drawOverlay();
}

/**
 * Show the top image (`bottom` false) or the one underneath (true) in the given sections of a
 * pair, by editing the top's mask. The undo entry goes to `entries` if given, else is recorded.
 */
function setSections(pair, regions, bottom, entries = null) {
  if (!regions.length) return;
  const top = itemById(pair.topId);
  const mask = getMask(top);
  const { res } = pair;
  const k = scaleOf(res);
  let ux0 = Infinity;
  let uy0 = Infinity;
  let ux1 = -Infinity;
  let uy1 = -Infinity;
  for (const { bbox } of regions) {
    ux0 = Math.min(ux0, bbox[0]);
    uy0 = Math.min(uy0, bbox[1]);
    ux1 = Math.max(ux1, bbox[2]);
    uy1 = Math.max(uy1, bbox[3]);
  }
  const rx = Math.max(0, Math.floor((res.x0 + ux0) * k) - SWITCH_PADDING);
  const ry = Math.max(0, Math.floor((res.y0 + uy0) * k) - SWITCH_PADDING);
  const rect = {
    x: rx,
    y: ry,
    w: Math.min(mask.width, Math.ceil((res.x0 + ux1 + 1) * k) + SWITCH_PADDING) - rx,
    h: Math.min(mask.height, Math.ceil((res.y0 + uy1 + 1) * k) + SWITCH_PADDING) - ry,
  };
  const entry = maskEntry(top, rect);
  if (entries) entries.push(entry);
  else record(entry);

  // The sections' shape, at comparison resolution, drawn scaled (and softened) into the mask.
  const bw = ux1 - ux0 + 1;
  const bh = uy1 - uy0 + 1;
  const shape = document.createElement('canvas');
  shape.width = bw;
  shape.height = bh;
  const shapeCtx = shape.getContext('2d');
  const pixels = shapeCtx.createImageData(bw, bh);
  const wanted = new Set(regions.map((r) => r.label));
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (wanted.has(res.labels[(uy0 + y) * res.w + ux0 + x]))
        pixels.data.fill(255, (y * bw + x) * 4, (y * bw + x) * 4 + 4);
    }
  }
  shapeCtx.putImageData(pixels, 0, 0);
  const ctx = mask.getContext('2d', { willReadFrequently: true });
  ctx.save();
  ctx.globalCompositeOperation = bottom ? 'destination-out' : 'source-over';
  ctx.filter = `blur(${Math.max(1, k * 0.75)}px)`;
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(shape, (res.x0 + ux0) * k, (res.y0 + uy0) * k, bw * k, bh * k);
  ctx.restore();
  redrawTile(top.id);
  refreshOverlaysOf(top.id);
}

/** The visible section at world point (wx, wy), topmost first, or null. */
function sectionAt(wx, wy) {
  const byStack = currentPairs().sort(
    (p, q) => state.items.indexOf(itemById(q.topId)) - state.items.indexOf(itemById(p.topId)),
  );
  for (const pair of byStack) {
    const top = itemById(pair.topId);
    const { res } = pair;
    const k = scaleOf(res);
    const lx = Math.floor((wx - top.x) / k) - res.x0;
    const ly = Math.floor((wy - top.y) / k) - res.y0;
    if (lx < 0 || ly < 0 || lx >= res.w || ly >= res.h) continue;
    const region = pair.byLabel.get(res.labels[ly * res.w + lx]);
    if (region) return region.parent ?? { pair, region };
  }
  return null;
}

/** Switch the section at a world point (and the sections folded into it); one undo step. */
export function toggleSectionAt(point) {
  const hit = sectionAt(point.x, point.y);
  if (!hit) return false;
  const bottom = !hit.pair.showsBottom?.get(hit.region.label);
  const entries = [];
  setSections(hit.pair, [hit.region], bottom, entries);
  for (const child of hit.region.children ?? [])
    setSections(child.pair, [child.region], bottom, entries);
  record(entries.length === 1 ? entries[0] : { type: 'group', entries });
  return true;
}

/** Use `item` (or `other`, when `mine` is false) in every section the two differ in. */
export function preferItem(item, other, mine) {
  const entries = [];
  for (const pair of currentPairs()) {
    const involved =
      (pair.topId === item.id && pair.bottomId === other.id) ||
      (pair.bottomId === item.id && pair.topId === other.id);
    if (!involved) continue;
    const bottom = pair.topId === item.id ? !mine : mine;
    setSections(pair, pair.res.regions, bottom, entries);
  }
  if (entries.length) record({ type: 'group', entries });
  renderInspector();
}

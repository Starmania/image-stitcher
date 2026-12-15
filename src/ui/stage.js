/**
 * The stage: the layout drawn at the current zoom, with section overlays, seam markers and the
 * brush cursor. Each item is a positioned tile holding a canvas with its mask applied.
 */
import { pairIsCurrent, SECTION_COLORS } from '../features/differences.js';
import {
  bbox,
  chainAxis,
  imageOf,
  isChain,
  itemById,
  masks,
  pairs,
  seamWorld,
  state,
} from '../model/state.js';
import { $, $$, h } from '../util/dom.js';
import { isNarrow, pixelRatio } from '../util/viewport.js';
import { openAdjust } from './adjust.js';

/** Largest tile canvas, in pixels; bigger tiles are drawn at reduced resolution. */
const MAX_TILE_PIXELS = 16e6;
/** Largest overlay canvas side, in pixels. */
const MAX_OVERLAY_SIDE = 8192;
const MIN_ZOOM = 0.02;
const MAX_ZOOM = 8;

let stage = null;
let comp = null;
let overlay = null;
let cursor = null;
/** Item id → { el, canvas, zoom, imageId }. */
const tiles = new Map();
/** The current framing: layout box and zoom, or null when empty. */
let view = null;
/** Overlays are hidden while an item is dragged. */
let overlaySuspended = false;

export function initStage() {
  stage = $('#stage');
  comp = $('#comp');
  overlay = h('canvas', { class: 'overlay' });
  cursor = h('div', { class: 'brush-cursor' });
  new ResizeObserver(() => {
    if (state.zoom === 'fit') renderStage();
  }).observe(stage);
}

export const stageElement = () => stage;
export const getView = () => view;
export const tileOf = (itemId) => tiles.get(itemId);
export const allTiles = () => tiles.values();

export function setOverlaySuspended(suspended) {
  overlaySuspended = suspended;
  drawOverlay();
}

// ---------- zoom ----------

/** The zoom that fits the layout; on phones, chain modes fill the width (or height) and scroll. */
function fitZoom(box) {
  const style = getComputedStyle($('#stageInner'));
  const padW = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const padH = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const availW = Math.max(50, stage.clientWidth - padW);
  const availH = Math.max(50, stage.clientHeight - padH);
  if (isNarrow() && state.mode === 'column') return Math.min(availW / box.w, 1);
  if (isNarrow() && state.mode === 'row') return Math.min(availH / box.h, 1);
  return Math.min(availW / box.w, availH / box.h, 1);
}

const currentZoom = (box) => (state.zoom === 'fit' ? fitZoom(box) : state.zoom);

/** Set the zoom: 'fit' or a scale. */
export function setZoom(zoom) {
  if (!state.items.length) return;
  state.zoom = zoom === 'fit' ? 'fit' : Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
  renderStage();
}

/** Multiply the current zoom by `factor`. */
export function stepZoom(factor) {
  if (state.items.length) setZoom(currentZoom(bbox()) * factor);
}

// ---------- tiles ----------

/** Redraw an item's tile at the current zoom, with its mask applied. */
export function redrawTile(itemId) {
  const tile = tiles.get(itemId);
  const item = itemById(itemId);
  if (!tile || !item) return;
  const image = imageOf(item);
  const ratio = pixelRatio();
  let w = Math.max(1, Math.round(image.w * tile.zoom * ratio));
  let h_ = Math.max(1, Math.round(image.h * tile.zoom * ratio));
  const shrink = Math.sqrt(MAX_TILE_PIXELS / (w * h_));
  if (shrink < 1) {
    w = Math.max(1, Math.floor(w * shrink));
    h_ = Math.max(1, Math.floor(h_ * shrink));
  }
  const canvas = tile.canvas;
  if (canvas.width !== w || canvas.height !== h_) {
    canvas.width = w;
    canvas.height = h_;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h_);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image.img, 0, 0, w, h_);
  const mask = masks.get(itemId);
  if (mask) {
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(mask, 0, 0, w, h_);
    ctx.globalCompositeOperation = 'source-over';
  }
}

/** Position a tile element for `item` in the current view. */
export function placeTile(tile, item) {
  const { box, zoom } = view;
  const image = imageOf(item);
  Object.assign(tile.el.style, {
    left: `${(item.x - box.x0) * zoom}px`,
    top: `${(item.y - box.y0) * zoom}px`,
    width: `${image.w * zoom}px`,
    height: `${image.h * zoom}px`,
  });
}

/** Mark the selected tile. */
export function markSelected(id) {
  for (const [tileId, tile] of tiles) tile.el.classList.toggle('is-sel', tileId === id);
}

// ---------- rendering ----------

export function renderStage() {
  const chainOfTwo = isChain() && state.items.length > 1;
  stage.classList.toggle('is-empty', !state.items.length);
  stage.classList.toggle('gutter-v', chainOfTwo && state.mode === 'column');
  stage.classList.toggle('gutter-h', chainOfTwo && state.mode === 'row');
  stage.classList.toggle('tool-hide', state.tool === 'hide');
  stage.classList.toggle('tool-reveal', state.tool === 'reveal');
  if (!state.items.length) {
    comp.replaceChildren();
    tiles.clear();
    view = null;
    $('#zoomVal').textContent = 'Fit';
    return;
  }
  const box = bbox();
  const zoom = currentZoom(box);
  view = { box, zoom };
  comp.style.width = `${box.w * zoom}px`;
  comp.style.height = `${box.h * zoom}px`;
  comp.classList.toggle('has-bg', state.out.bg === 'color' || state.out.format === 'image/jpeg');
  comp.style.setProperty('--comp-bg', state.out.bgColor);
  renderTiles(zoom);
  comp.append(overlay, cursor);
  renderSeamMarkers(box, zoom);
  drawOverlay();
  const percent = `${Math.round(zoom * 100)}%`;
  $('#zoomVal').textContent = state.zoom === 'fit' ? `Fit ${percent}` : percent;
}

function renderTiles(zoom) {
  const seen = new Set();
  state.items.forEach((item, index) => {
    let tile = tiles.get(item.id);
    if (!tile || tile.imageId !== item.imageId) {
      const canvas = h('canvas');
      const el = h('div', { class: 'tile', 'data-id': item.id }, canvas);
      tile = { el, canvas, zoom: -1, imageId: item.imageId };
      tiles.set(item.id, tile);
    }
    tile.el.classList.toggle('is-sel', item.id === state.sel);
    tile.el.title = imageOf(item).name;
    tile.el.style.zIndex = String(index + 1);
    placeTile(tile, item);
    if (tile.zoom !== zoom) {
      tile.zoom = zoom;
      redrawTile(item.id);
    }
    comp.append(tile.el);
    seen.add(item.id);
  });
  for (const [id, tile] of tiles) {
    if (seen.has(id)) continue;
    tile.el.remove();
    tiles.delete(id);
  }
}

/** In chain modes, a line and an Adjust button at every seam. */
function renderSeamMarkers(box, zoom) {
  $$('.seam-line, .seam-chip', comp).forEach((el) => el.remove());
  if (!isChain()) return;
  const axis = chainAxis();
  state.items.forEach((item, index) => {
    if (index === 0) return;
    const at = (seamWorld(item) - (axis === 'v' ? box.y0 : box.x0)) * zoom;
    const position = axis === 'v' ? { top: `${at}px` } : { left: `${at}px` };
    comp.append(
      h('div', { class: `seam-line ${axis}`, style: position }),
      h(
        'button',
        {
          class: `seam-chip ${axis}`,
          style: position,
          title: `Adjust the seam before ${imageOf(item).name}`,
          onclick: () => openAdjust(item),
        },
        'Adjust',
      ),
    );
  });
}

/** Draw the section overlays (non-rectangular from their canvas, rectangles as vectors). */
export function drawOverlay() {
  if (!view) return;
  const { box, zoom } = view;
  const W = Math.min(MAX_OVERLAY_SIDE, Math.max(1, Math.round(box.w * zoom)));
  const H = Math.min(MAX_OVERLAY_SIDE, Math.max(1, Math.round(box.h * zoom)));
  if (overlay.width !== W || overlay.height !== H) {
    overlay.width = W;
    overlay.height = H;
  }
  overlay.style.width = `${box.w * zoom}px`;
  overlay.style.height = `${box.h * zoom}px`;
  const ctx = overlay.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  if (!state.showDiff || overlaySuspended) return;
  ctx.imageSmoothingEnabled = false;
  const sx = W / (box.w * zoom);
  const sy = H / (box.h * zoom);
  for (const pair of pairs.values()) {
    if (!pair.overlay || !pairIsCurrent(pair)) continue;
    const top = itemById(pair.topId);
    const { res } = pair;
    const k = 2 ** res.lv;
    const ox = (top.x - box.x0 + res.x0 * k) * zoom * sx;
    const oy = (top.y - box.y0 + res.y0 * k) * zoom * sy;
    ctx.drawImage(pair.overlay, ox, oy, res.w * k * zoom * sx, res.h * k * zoom * sy);
    for (const region of res.regions) {
      if (!region.rect || region.parent) continue;
      const [r, g, b] = pair.showsBottom?.get(region.label)
        ? SECTION_COLORS.bottom
        : SECTION_COLORS.top;
      const [bx0, by0, bx1, by1] = region.bbox;
      const x = ox + bx0 * k * zoom * sx;
      const y = oy + by0 * k * zoom * sy;
      const w = (bx1 - bx0 + 1) * k * zoom * sx;
      const hh = (by1 - by0 + 1) * k * zoom * sy;
      ctx.fillStyle = `rgba(${r},${g},${b},0.18)`;
      ctx.fillRect(x, y, w, hh);
      ctx.strokeStyle = `rgba(${r},${g},${b},0.95)`;
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(x + 1, y + 1, Math.max(0, w - 2), Math.max(0, hh - 2));
      ctx.setLineDash([]);
    }
  }
}

// ---------- pointer helpers ----------

/** The world point under a pointer event. */
export function worldPoint(event) {
  const rect = comp.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) / view.zoom + view.box.x0,
    y: (event.clientY - rect.top) / view.zoom + view.box.y0,
  };
}

/** The topmost item at a world point, or null. */
export function topItemAt(wx, wy) {
  for (let i = state.items.length - 1; i >= 0; i--) {
    const item = state.items[i];
    const image = imageOf(item);
    if (wx >= item.x && wy >= item.y && wx < item.x + image.w && wy < item.y + image.h) return item;
  }
  return null;
}

/** Show the brush outline under the pointer while a brush tool is active. */
export function updateBrushCursor(event) {
  if (!view) return;
  if (state.tool === 'move' || !event) {
    cursor.style.display = 'none';
    return;
  }
  const rect = comp.getBoundingClientRect();
  const size = `${state.brush.size * view.zoom}px`;
  Object.assign(cursor.style, {
    display: 'block',
    left: `${event.clientX - rect.left}px`,
    top: `${event.clientY - rect.top}px`,
    width: size,
    height: size,
  });
}

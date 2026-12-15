/**
 * Item masks and the Hide / Reveal brush.
 *
 * A mask is a canvas the size of the item's image; its alpha says which pixels show (opaque
 * white = shown). Masks are created on the first edit, so untouched items have none.
 */
import { recordMask, record } from '../model/history.js';
import { imageOf, masks, state } from '../model/state.js';
import { renderInspector } from '../ui/inspector.js';
import { redrawTile } from '../ui/stage.js';
import { refreshOverlaysOf, rebuildAllOverlays } from './differences.js';

/** The item's mask, created fully visible on first use. */
export function getMask(item) {
  let mask = masks.get(item.id);
  if (!mask) {
    const image = imageOf(item);
    mask = document.createElement('canvas');
    mask.width = image.w;
    mask.height = image.h;
    const ctx = mask.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, image.w, image.h);
    masks.set(item.id, mask);
  }
  return mask;
}

/** The mask's pixels in `rect`, as an undo entry for `item`. */
export function maskEntry(item, rect) {
  const ctx = getMask(item).getContext('2d', { willReadFrequently: true });
  return {
    type: 'mask',
    itemId: item.id,
    rect,
    data: ctx.getImageData(rect.x, rect.y, rect.w, rect.h),
  };
}

/** Make the whole item visible again (one undo step). */
export function clearMask(item) {
  const mask = masks.get(item.id);
  if (!mask) return;
  record(maskEntry(item, { x: 0, y: 0, w: mask.width, h: mask.height }));
  const ctx = mask.getContext('2d', { willReadFrequently: true });
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, mask.width, mask.height);
  redrawTile(item.id);
  rebuildAllOverlays();
  renderInspector();
}

// ---------- brush ----------

/** The stroke in progress: its item, the mask before it, the last point and the dirty area. */
let stroke = null;

export const isPainting = () => stroke !== null;

/** Paint one dab at world point (wx, wy): hides with the Hide tool, reveals with Reveal. */
function dab(wx, wy) {
  const { item, dirty } = stroke;
  const ctx = getMask(item).getContext('2d', { willReadFrequently: true });
  const x = wx - item.x;
  const y = wy - item.y;
  const r = state.brush.size / 2;
  const gradient = ctx.createRadialGradient(x, y, r * (1 - state.brush.soft) * 0.999, x, y, r);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.save();
  ctx.globalCompositeOperation = state.tool === 'hide' ? 'destination-out' : 'source-over';
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  dirty.x0 = Math.min(dirty.x0, x - r);
  dirty.y0 = Math.min(dirty.y0, y - r);
  dirty.x1 = Math.max(dirty.x1, x + r);
  dirty.y1 = Math.max(dirty.y1, y + r);
}

/** Start painting on `item` at world point `point`. */
export function startStroke(item, point) {
  const mask = getMask(item);
  // A copy of the mask before the stroke, for the undo entry of the area it touches.
  const before = document.createElement('canvas');
  before.width = mask.width;
  before.height = mask.height;
  before.getContext('2d').drawImage(mask, 0, 0);
  stroke = {
    item,
    before,
    last: point,
    dirty: { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity },
    frame: 0,
  };
  dab(point.x, point.y);
  redrawTile(item.id);
}

/** Continue the stroke to world point `point`, with dabs close enough to look continuous. */
export function continueStroke(point) {
  const { item, last } = stroke;
  const distance = Math.hypot(point.x - last.x, point.y - last.y);
  const steps = Math.max(1, Math.ceil(distance / Math.max(1, state.brush.size / 6)));
  for (let i = 1; i <= steps; i++) {
    dab(last.x + ((point.x - last.x) * i) / steps, last.y + ((point.y - last.y) * i) / steps);
  }
  stroke.last = point;
  if (!stroke.frame) {
    stroke.frame = requestAnimationFrame(() => {
      if (!stroke) return;
      stroke.frame = 0;
      redrawTile(item.id);
    });
  }
}

/** Finish the stroke: one undo entry for the touched area, then refresh what depends on it. */
export function endStroke() {
  if (!stroke) return;
  const { item, before, dirty, frame } = stroke;
  const mask = getMask(item);
  const x = Math.max(0, Math.floor(dirty.x0));
  const y = Math.max(0, Math.floor(dirty.y0));
  const w = Math.min(mask.width, Math.ceil(dirty.x1)) - x;
  const h = Math.min(mask.height, Math.ceil(dirty.y1)) - y;
  if (w > 0 && h > 0) {
    const data = before.getContext('2d').getImageData(x, y, w, h);
    recordMask({ type: 'mask', itemId: item.id, rect: { x, y, w, h }, data });
  }
  if (frame) cancelAnimationFrame(frame);
  stroke = null;
  redrawTile(item.id);
  refreshOverlaysOf(item.id);
  renderInspector();
}

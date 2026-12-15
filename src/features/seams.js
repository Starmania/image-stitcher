/**
 * Automatic seams in row and column modes.
 *
 * Each later image is hidden (through its mask) before a cut placed inside the band where it
 * matches the previous image, in blank space so text is not sliced. That keeps a later
 * screenshot's fixed header from covering the content it overlaps. The cut is recorded on the
 * item as `seam: { axis, pos }`, in the item's own pixels.
 */
import { findSeam } from '../aligner/index.js';
import { recordMask } from '../model/history.js';
import { chainAxis, imageOf, isChain } from '../model/state.js';
import { redrawTile } from '../ui/stage.js';
import { getMask, maskEntry } from './masks.js';

/** Half the width of the soft edge along a cut, in pixels. */
const FEATHER = 3;

/**
 * Hide the part of `item` before `pos` along `axis` ('v': rows, 'h': columns). `pos` null
 * removes the seam. The old seam area is made visible again first, which resets brush edits
 * there. With `record` false the caller has saved the mask for undo already.
 */
export function applySeam(item, axis, pos, record = true) {
  const old = item.seam;
  if (!old && pos == null) return;
  const image = imageOf(item);
  const mask = getMask(item);
  const ctx = mask.getContext('2d', { willReadFrequently: true });
  const vertical = (axis || old.axis) === 'v';
  const length = vertical ? image.h : image.w;
  const reach = Math.min(length, Math.ceil(Math.max(old ? old.pos : 0, pos ?? 0) + FEATHER + 1));
  const rect = vertical
    ? { x: 0, y: 0, w: image.w, h: Math.max(1, reach) }
    : { x: 0, y: 0, w: Math.max(1, reach), h: image.h };
  if (record) recordMask(maskEntry(item, rect));

  ctx.save();
  if (old) {
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#fff';
    const end = old.pos + FEATHER + 1;
    if (old.axis === 'v') ctx.fillRect(0, 0, image.w, Math.min(image.h, end));
    else ctx.fillRect(0, 0, Math.min(image.w, end), image.h);
  }
  if (pos != null) {
    const p = Math.max(0, Math.min(length, pos));
    const gradient = vertical
      ? ctx.createLinearGradient(0, p - FEATHER, 0, p + FEATHER)
      : ctx.createLinearGradient(p - FEATHER, 0, p + FEATHER, 0);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = gradient;
    if (vertical) ctx.fillRect(0, 0, image.w, p + FEATHER);
    else ctx.fillRect(0, 0, p + FEATHER, image.h);
  }
  ctx.restore();
  item.seam = pos == null ? null : { axis, pos: Math.round(pos) };
  redrawTile(item.id);
}

/** Cut between `prev` and `item` through the matched band of `verdict` (see aligner/core.js). */
export async function autoSeam(item, prev, verdict) {
  if (!isChain() || !verdict.box) return;
  const axis = chainAxis();
  const { dx, dy, box } = verdict;
  const cut = await findSeam(prev, item, dx, dy, axis, box).catch(() => null);
  if (cut == null) return;
  applySeam(item, axis, axis === 'v' ? cut - dy : cut - dx);
}

/** Move the cut of `item` by `delta` pixels along the chain axis, within the image. */
export function moveCut(item, delta, record = true) {
  const axis = chainAxis();
  const image = imageOf(item);
  const current = item.seam && item.seam.axis === axis ? item.seam.pos : 0;
  const length = axis === 'v' ? image.h : image.w;
  applySeam(item, axis, Math.max(0, Math.min(length, current + delta)), record);
}

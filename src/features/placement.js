/**
 * Placing items: where a new image goes, realigning, snapping after a drag, reordering and
 * removing. Every change here is one undo step.
 */
import { alignGlobal, alignLocal } from '../aligner/index.js';
import { operation, record, recordState, snapshot } from '../model/history.js';
import {
  bbox,
  imageOf,
  isChain,
  itemById,
  moveBy,
  newId,
  normalizePositions,
  overlapRect,
  state,
} from '../model/state.js';
import { render } from '../ui/render.js';
import { busy } from '../ui/status.js';
import { toast } from '../ui/toast.js';
import { scheduleDiffs } from './differences.js';
import { applySeam, autoSeam } from './seams.js';

/** How far (in pixels) a search after a drag looks around the drop point at first. */
const SNAP_RADIUS = 64;

/** Re-render and recompare after the layout changed. */
function afterLayoutChange() {
  normalizePositions();
  render();
  scheduleDiffs();
}

/** Decide where `item` goes, given the items `placed` before it. */
async function placeItem(item, placed) {
  if (!placed.length) {
    item.x = 0;
    item.y = 0;
    item.match = null;
    if (isChain()) applySeam(item, null, null);
    return;
  }
  if (state.mode === 'free') {
    await placeFree(item, placed);
    return;
  }
  const prev = placed[placed.length - 1];
  const verdict = state.autoAlign
    ? await alignGlobal(prev, item, state.mode).catch(() => null)
    : null;
  if (verdict?.found) {
    item.x = prev.x + verdict.dx;
    item.y = prev.y + verdict.dy;
    item.match = { refId: prev.id, ratio: verdict.ratio };
    await autoSeam(item, prev, verdict);
    return;
  }
  // No match: edge to edge after the previous image.
  applySeam(item, null, null);
  const prevImage = imageOf(prev);
  item.x = state.mode === 'row' ? prev.x + prevImage.w : prev.x;
  item.y = state.mode === 'row' ? prev.y : prev.y + prevImage.h;
  item.match = state.autoAlign ? { refId: prev.id, ratio: null } : null;
}

/** Free mode: the best match against any placed item, else to the right of everything. */
async function placeFree(item, placed) {
  let best = null;
  if (state.autoAlign) {
    for (const other of placed) {
      const verdict = await alignGlobal(other, item, 'free').catch(() => null);
      if (verdict?.found && (!best || verdict.score > best.verdict.score))
        best = { other, verdict };
    }
  }
  if (best) {
    item.x = best.other.x + best.verdict.dx;
    item.y = best.other.y + best.verdict.dy;
    item.match = { refId: best.other.id, ratio: best.verdict.ratio };
    return;
  }
  const box = bbox(placed);
  item.x = box.x1;
  item.y = box.y0;
  item.match = state.autoAlign ? { refId: null, ratio: null } : null;
}

/** Re-place `item` among `placed`, moving the items after it along (chain modes). */
async function replaceInChain(item, placed) {
  const before = { x: item.x, y: item.y };
  await placeItem(item, placed);
  const dx = item.x - before.x;
  const dy = item.y - before.y;
  item.x = before.x;
  item.y = before.y;
  moveBy(item, dx, dy);
}

/** Add library images to the end of the layout, each placed as it arrives. */
export async function addToLayout(imageIds) {
  if (!imageIds.length) return;
  await operation(() =>
    busy(async () => {
      for (const imageId of imageIds) {
        // Place first, then add: no temporary overlap at (0, 0) for anything to react to.
        const item = { id: newId('n'), imageId, x: 0, y: 0, match: null, seam: null };
        await placeItem(item, state.items.slice());
        state.items.push(item);
        normalizePositions();
        render();
      }
    }),
  );
  scheduleDiffs();
}

/** Re-place every item in order. `before` is the snapshot undo returns to (default: now). */
export async function realignAll(before = null) {
  await operation(async () => {
    if (state.items.length < 2) return;
    await busy(async () => {
      const placed = [];
      for (const item of state.items) {
        await placeItem(item, placed);
        placed.push(item);
      }
    });
  }, before);
  afterLayoutChange();
}

/**
 * After a manual move: find the closest good match from where `item` was dropped; returns
 * whether one was found. Only `item` (and, in chain modes, the items after it) moves. With
 * `reseam` false the cut is left to the caller and nothing changes when no match is found.
 */
export async function snapAfterMove(item, { reseam = true } = {}) {
  const index = state.items.indexOf(item);
  let ref = null;
  if (isChain()) {
    if (index > 0) ref = state.items[index - 1];
  } else {
    let bestArea = 0;
    for (const other of state.items) {
      const overlap = other === item ? null : overlapRect(other, item);
      if (overlap && overlap.area > bestArea) {
        bestArea = overlap.area;
        ref = other;
      }
    }
  }
  if (!ref) return false;
  const verdict = await busy(() =>
    alignLocal(ref, item, item.x - ref.x, item.y - ref.y, SNAP_RADIUS),
  ).catch(() => null);
  if (!verdict?.found) {
    toast('No matching overlap near there. The image stays where you dropped it.');
    if (!reseam) return false;
    item.match = { refId: ref.id, ratio: null };
    if (isChain()) applySeam(item, null, null);
    return false;
  }
  moveBy(item, ref.x + verdict.dx - item.x, ref.y + verdict.dy - item.y);
  item.match = { refId: ref.id, ratio: verdict.ratio };
  if (reseam) await autoSeam(item, ref, verdict);
  return true;
}

/** Search the whole overlap again for `item`, ignoring where it is now. */
export async function findBestPosition(item) {
  const index = state.items.indexOf(item);
  if (index < 0) return;
  await operation(() =>
    busy(async () => {
      if (!isChain())
        await placeItem(
          item,
          state.items.filter((other) => other !== item),
        );
      else if (index > 0) await replaceInChain(item, state.items.slice(0, index));
    }),
  );
  afterLayoutChange();
}

/** Move `item` to position `index`; chain modes then realign everything (one undo step). */
export async function moveTo(item, index) {
  const from = state.items.indexOf(item);
  if (from < 0 || index < 0 || index >= state.items.length || from === index) return;
  const before = snapshot();
  state.items.splice(from, 1);
  state.items.splice(index, 0, item);
  if (isChain()) {
    await realignAll(before);
    return;
  }
  record({ type: 'state', data: before });
  render();
  scheduleDiffs();
}

/** Move `item` by `delta` positions in the order. */
export const moveInOrder = (item, delta) => moveTo(item, state.items.indexOf(item) + delta);

/** Remove an item; in chain modes the next one attaches to the previous, aligned if they overlap. */
export async function removeItem(item) {
  await operation(async () => {
    const index = state.items.indexOf(item);
    state.items.splice(index, 1);
    if (isChain() && index < state.items.length) {
      const next = state.items[index];
      applySeam(next, null, null);
      if (index > 0) {
        await replaceInChain(next, state.items.slice(0, index));
      } else {
        next.match = null;
      }
    }
    state.sel = null;
  });
  afterLayoutChange();
}

/** Remove a library image and every item showing it. */
export function removeFromLibrary(imageId) {
  recordState();
  state.order = state.order.filter((id) => id !== imageId);
  state.items = state.items.filter((item) => item.imageId !== imageId);
  if (state.sel && !itemById(state.sel)) state.sel = null;
  afterLayoutChange();
}

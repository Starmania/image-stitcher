/**
 * The seam view (row and column modes): both images around one seam, full screen.
 *
 * The cut line stays at the centre of the view; the images slide under it. Drag the upper or
 * lower image (or use its buttons) to move it; the cut is wherever the two meet at the line.
 * Snap moves the lower image to the nearest match, leaving the upper one in place. Done keeps
 * everything as one undo step, Back puts it back.
 */
import { renderRegion } from '../features/export.js';
import { rebuildAllOverlays, scheduleDiffs } from '../features/differences.js';
import { maskEntry } from '../features/masks.js';
import { snapAfterMove } from '../features/placement.js';
import { moveCut } from '../features/seams.js';
import {
  apply,
  record,
  recordMask,
  snapshot,
  startCollecting,
  stopCollecting,
} from '../model/history.js';
import {
  bbox,
  chainAxis,
  imageOf,
  isChain,
  moveBy,
  normalizePositions,
  overlapRect,
  seamWorld,
  state,
} from '../model/state.js';
import { $, $$, h } from '../util/dom.js';
import { pixelRatio } from '../util/viewport.js';
import { render } from './render.js';

const NUDGE_STEPS = [-10, -1, 1, 10];

/** The open session: the item after the seam, its undo entries, and the scale of the view. */
let session = null;

export const isAdjustOpen = () => session !== null;

export function initAdjust() {
  $('#adjDone').addEventListener('click', () => closeAdjust(true));
  $('#adjBack').addEventListener('click', () => closeAdjust(false));
  $('#adjSnap').addEventListener('click', snap);
  window.addEventListener('resize', () => {
    if (session) draw();
  });
  initDragging();
}

/** Open the view for the seam before `item`. */
export function openAdjust(item) {
  if (!isChain() || state.items.indexOf(item) < 1) return;
  session = { item, entries: startCollecting(), scale: 1 };
  const vertical = chainAxis() === 'v';
  const arrow = (delta) => (vertical ? (delta < 0 ? '↑' : '↓') : delta < 0 ? '←' : '→');
  for (const group of $$('.adj-btns')) {
    const target = group.dataset.target;
    group.replaceChildren(
      ...NUDGE_STEPS.map((delta) =>
        h(
          'button',
          { class: 'btn', onclick: () => move(target, delta) },
          `${arrow(delta)} ${Math.abs(delta)} px`,
        ),
      ),
    );
  }
  const index = state.items.indexOf(item);
  $('#adjTitle').textContent = `Seam ${index} of ${state.items.length - 1}`;
  $('#adjUpperLabel').textContent = vertical ? 'Upper image' : 'Left image';
  $('#adjLowerLabel').textContent = vertical ? 'Lower image' : 'Right image';
  $('#adjust').hidden = false;
  document.body.classList.remove('sheet-left', 'sheet-right');
  requestAnimationFrame(() => draw());
}

/** Keep (`keep` true) or cancel everything changed since the view opened. */
export function closeAdjust(keep) {
  const { entries } = session;
  stopCollecting();
  session = null;
  $('#adjust').hidden = true;
  if (keep) {
    const changed = entries.length > 1 || entries[0].data !== snapshot();
    if (changed) record(entries.length === 1 ? entries[0] : { type: 'group', entries });
  } else {
    apply({ type: 'group', entries });
  }
  normalizePositions();
  render();
  rebuildAllOverlays();
  scheduleDiffs();
}

/**
 * Move the upper or lower image by `delta` pixels along the chain, keeping the cut line where
 * it is on screen.
 *
 * Lower: the lower image (with the ones after it) moves, and the cut moves the other way inside
 * it, so the line stays put. Upper: in a chain, moving the upper image would carry everything
 * after it along, so the lower images move the other way instead; the view follows the cut, so
 * on screen the lower image stays still and the upper one moves. `recordCut` false means the
 * caller saved the mask for undo already.
 */
function move(target, delta, recordCut = true) {
  const { item } = session;
  const vertical = chainAxis() === 'v';
  const along = (d) => (vertical ? [0, d] : [d, 0]);
  if (target === 'lower') {
    moveBy(item, ...along(delta));
    moveCut(item, -delta, recordCut);
  } else {
    moveBy(item, ...along(-delta));
  }
  draw();
}

/**
 * Move the lower image to the nearest match, leaving the upper one still on screen: the cut
 * keeps its place relative to the upper image instead of being chosen again.
 */
async function snap() {
  if (!session) return;
  const { item } = session;
  const cutBefore = seamWorld(item);
  if (await snapAfterMove(item, { reseam: false })) moveCut(item, cutBefore - seamWorld(item));
  draw();
}

/** Draw the area around the seam, with the cut line at the centre of the view. */
function draw() {
  const { item } = session;
  const vertical = chainAxis() === 'v';
  const box = bbox();
  const view = $('#adjView');
  const canvas = $('#adjCanvas');
  const ratio = pixelRatio();
  const scale = vertical ? view.clientWidth / box.w : view.clientHeight / box.h;
  const at = seamWorld(item);
  // Centred on the cut even near the ends of the layout (empty space shows there).
  const rect = vertical
    ? { x: box.x0, y: at - view.clientHeight / scale / 2, w: box.w, h: view.clientHeight / scale }
    : { x: at - view.clientWidth / scale / 2, y: box.y0, w: view.clientWidth / scale, h: box.h };
  const result = renderRegion(rect, scale * ratio, null);
  canvas.width = result.width;
  canvas.height = result.height;
  canvas.style.width = `${result.width / ratio}px`;
  canvas.style.height = `${result.height / ratio}px`;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(result, 0, 0);

  // The cut: a thin dashed line through the centre, so content on both sides stays readable.
  const centre = (vertical ? canvas.height : canvas.width) / 2;
  ctx.strokeStyle = 'rgba(243,200,67,.95)';
  ctx.lineWidth = Math.max(1, ratio);
  ctx.setLineDash([8 * ratio, 6 * ratio]);
  ctx.beginPath();
  if (vertical) {
    ctx.moveTo(0, centre);
    ctx.lineTo(canvas.width, centre);
  } else {
    ctx.moveTo(centre, 0);
    ctx.lineTo(centre, canvas.height);
  }
  ctx.stroke();
  session.scale = scale;
  $('#adjInfo').textContent = describe(item, vertical);
}

function describe(item, vertical) {
  const index = state.items.indexOf(item);
  const overlap = overlapRect(state.items[index - 1], item);
  const length = overlap ? (vertical ? overlap.y1 - overlap.y0 : overlap.x1 - overlap.x0) : 0;
  const n = index + 1;
  if (!length) return `Images ${n - 1} and ${n} do not overlap.`;
  return `Overlap ${length} px, cut ${item.seam ? item.seam.pos : 0} px into image ${n}`;
}

/** Drag in the view: the image on the pointer's side of the cut line follows it. */
function initDragging() {
  const canvas = $('#adjCanvas');
  let drag = null;
  const along = (event) => {
    const rect = canvas.getBoundingClientRect();
    return chainAxis() === 'v' ? event.clientY - rect.top : event.clientX - rect.left;
  };
  const centre = () => {
    const rect = canvas.getBoundingClientRect();
    return (chainAxis() === 'v' ? rect.height : rect.width) / 2;
  };

  canvas.addEventListener('pointerdown', (event) => {
    if (!session) return;
    event.preventDefault();
    const target = along(event) < centre() ? 'upper' : 'lower';
    drag = { target, start: along(event), applied: 0 };
    if (target === 'lower') {
      // Moving the lower image moves its cut: one undo snapshot of the mask for the whole drag.
      const { w, h: height } = imageOf(session.item); // a mask is its image's size
      recordMask(maskEntry(session.item, { x: 0, y: 0, w, h: height }));
    }
    canvas.setPointerCapture(event.pointerId);
    canvas.classList.add('dragging');
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const moved = Math.round((along(event) - drag.start) / session.scale);
    if (moved === drag.applied) return;
    move(drag.target, moved - drag.applied, false);
    drag.applied = moved;
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    canvas.classList.remove('dragging');
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
}

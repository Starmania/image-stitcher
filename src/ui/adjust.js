/**
 * The seam view (row and column modes): both images around one seam, full screen. Drag either
 * image or the cut, or nudge the lower (right) image and the cut with the buttons; Snap finds the nearest match; Done keeps it all as
 * one undo step and Back puts everything back.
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
/** How close (screen pixels) to the cut line a drag grabs the cut instead of the image. */
const CUT_GRAB_DISTANCE = 22;

/** The open session: the item after the seam, its undo entries, and the last framing. */
let session = null;

export const isAdjustOpen = () => session !== null;

export function initAdjust() {
  $('#adjDone').addEventListener('click', () => closeAdjust(true));
  $('#adjBack').addEventListener('click', () => closeAdjust(false));
  $('#adjSnap').addEventListener('click', async () => {
    if (!session) return;
    await snapAfterMove(session.item);
    draw();
  });
  window.addEventListener('resize', () => {
    if (session) draw();
  });
  initDragging();
}

/** Open the view for the seam before `item`. */
export function openAdjust(item) {
  if (!isChain() || state.items.indexOf(item) < 1) return;
  session = { item, entries: startCollecting(), frame: null };
  const vertical = chainAxis() === 'v';
  const arrow = (delta) => (vertical ? (delta < 0 ? '↑' : '↓') : delta < 0 ? '←' : '→');
  for (const group of $$('.adj-btns')) {
    const target = group.dataset.target;
    group.replaceChildren(
      ...NUDGE_STEPS.map((delta) =>
        h(
          'button',
          { class: 'btn', onclick: () => nudge(target, delta) },
          `${arrow(delta)} ${Math.abs(delta)} px`,
        ),
      ),
    );
  }
  const index = state.items.indexOf(item);
  $('#adjTitle').textContent = `Seam ${index} of ${state.items.length - 1}`;
  $('#adjImageLabel').textContent = vertical ? 'Lower image' : 'Right image';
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

/** Move the image (with the ones after it) or the cut by `delta` pixels along the chain. */
/**
 * Move by `delta` pixels along the chain: the lower image (with the ones after it), the upper
 * image, or the cut. In a chain, moving the upper image would move everything after it too, so
 * the lower images move the other way instead; during a drag the frozen framing follows them,
 * which keeps the lower image still on screen while the upper one follows the pointer.
 */
function nudge(target, delta, frozen = null, recordCut = true) {
  const { item } = session;
  const vertical = chainAxis() === 'v';
  const along = (d) => [vertical ? 0 : d, vertical ? d : 0];
  if (target === 'lower') {
    moveBy(item, ...along(delta));
  } else if (target === 'upper') {
    moveBy(item, ...along(-delta));
    if (frozen) {
      if (vertical) frozen.rect.y -= delta;
      else frozen.rect.x -= delta;
    }
  } else {
    moveCut(item, delta, recordCut);
  }
  draw(frozen);
}

/**
 * Draw the area around the seam. `frozen` keeps a previous framing (during a drag, so the
 * content stays under the finger); otherwise the view centres on the cut.
 */
function draw(frozen = null) {
  const { item } = session;
  const vertical = chainAxis() === 'v';
  const box = bbox();
  const view = $('#adjView');
  const canvas = $('#adjCanvas');
  const ratio = pixelRatio();
  const scale = frozen
    ? frozen.scale
    : vertical
      ? view.clientWidth / box.w
      : view.clientHeight / box.h;
  const at = seamWorld(item);
  let rect = frozen?.rect;
  if (!rect && vertical) {
    const height = Math.min(box.h, view.clientHeight / scale);
    const y = Math.max(box.y0, Math.min(box.y1 - height, at - height / 2));
    rect = { x: box.x0, y, w: box.w, h: height };
  } else if (!rect) {
    const width = Math.min(box.w, view.clientWidth / scale);
    const x = Math.max(box.x0, Math.min(box.x1 - width, at - width / 2));
    rect = { x, y: box.y0, w: width, h: box.h };
  }
  const result = renderRegion(rect, scale * ratio, null);
  canvas.width = result.width;
  canvas.height = result.height;
  canvas.style.width = `${result.width / ratio}px`;
  canvas.style.height = `${result.height / ratio}px`;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(result, 0, 0);

  // The cut, a thin dashed line so the content on both sides stays readable.
  const cut = (at - (vertical ? rect.y : rect.x)) * scale * ratio;
  ctx.strokeStyle = 'rgba(243,200,67,.95)';
  ctx.lineWidth = Math.max(1, ratio);
  ctx.setLineDash([8 * ratio, 6 * ratio]);
  ctx.beginPath();
  if (vertical) {
    ctx.moveTo(0, cut);
    ctx.lineTo(canvas.width, cut);
  } else {
    ctx.moveTo(cut, 0);
    ctx.lineTo(cut, canvas.height);
  }
  ctx.stroke();
  session.frame = { rect, scale, cut: cut / ratio };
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

/** Drag in the view: near the cut line it moves the cut, elsewhere the image under the pointer. */
function initDragging() {
  const canvas = $('#adjCanvas');
  let drag = null;
  const along = (event) => {
    const rect = canvas.getBoundingClientRect();
    return chainAxis() === 'v' ? event.clientY - rect.top : event.clientX - rect.left;
  };
  const nearCut = (event) =>
    session?.frame && Math.abs(along(event) - session.frame.cut) < CUT_GRAB_DISTANCE;

  canvas.addEventListener('pointerdown', (event) => {
    if (!session?.frame) return;
    event.preventDefault();
    // What is under the pointer moves: the cut line, or the image on that side of it.
    const position = along(event);
    const target = nearCut(event) ? 'cut' : position < session.frame.cut ? 'upper' : 'lower';
    drag = { target, start: position, applied: 0 };
    // A copy: moving the upper image shifts this framing during the drag.
    drag.frame = { ...session.frame, rect: { ...session.frame.rect } };
    if (drag.target === 'cut') {
      // One undo snapshot of the whole mask for the drag, not one per pixel step.
      const { w, h: height } = imageOf(session.item); // a mask is its image's size
      recordMask(maskEntry(session.item, { x: 0, y: 0, w, h: height }));
    }
    canvas.setPointerCapture(event.pointerId);
    canvas.classList.add('dragging');
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!drag) {
      const cutCursor = chainAxis() === 'v' ? 'row-resize' : 'col-resize';
      canvas.style.cursor = !session?.frame ? '' : nearCut(event) ? cutCursor : 'grab';
      return;
    }
    const moved = Math.round((along(event) - drag.start) / drag.frame.scale);
    if (moved === drag.applied) return;
    nudge(drag.target, moved - drag.applied, drag.frame, false);
    drag.applied = moved;
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    canvas.classList.remove('dragging');
    if (session) draw();
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
}

/**
 * Pointer input on the stage: drag items (snapping when released), click sections to switch
 * them, paint with the brush, zoom with Ctrl+wheel. On touch screens a finger scrolls the
 * preview and a tap selects; seams are adjusted in the seam view instead.
 */
import { scheduleDiffs, toggleSectionAt } from '../features/differences.js';
import { continueStroke, endStroke, isPainting, startStroke } from '../features/masks.js';
import { snapAfterMove } from '../features/placement.js';
import { operation, snapshot } from '../model/history.js';
import { isChain, itemById, normalizePositions, state } from '../model/state.js';
import { render, select } from './render.js';
import {
  allTiles,
  getView,
  placeTile,
  setOverlaySuspended,
  stageElement,
  stepZoom,
  tileOf,
  topItemAt,
  updateBrushCursor,
  worldPoint,
} from './stage.js';
import { toast } from './toast.js';

/** Pointer travel (screen pixels) before a press becomes a drag. */
const DRAG_THRESHOLD = 4;
/** Duration of the settle animation after a drop, in ms. */
const SETTLE_MS = 220;

/** The item drag in progress, or null. */
let drag = null;

export function initStageInput() {
  const stage = stageElement();
  stage.addEventListener('pointerdown', onPointerDown);
  stage.addEventListener('pointermove', onPointerMove);
  stage.addEventListener('pointerup', onPointerUp);
  stage.addEventListener('pointercancel', () => {
    if (isPainting()) endStroke();
    drag = null;
    setOverlaySuspended(false);
    render();
  });
  stage.addEventListener('pointerleave', () => updateBrushCursor(null));
  stage.addEventListener(
    'wheel',
    (event) => {
      if (!(event.ctrlKey || event.metaKey) || !state.items.length) return;
      event.preventDefault();
      stepZoom(event.deltaY < 0 ? 1.1 : 1 / 1.1);
    },
    { passive: false },
  );
}

function onPointerDown(event) {
  if (event.button !== 0 || !getView() || event.target.closest('.empty-card, .seam-chip')) return;
  const point = worldPoint(event);
  if (state.tool !== 'move') {
    startPainting(event, point);
    return;
  }
  const tileEl = event.target.closest('.tile');
  const item = tileEl ? itemById(tileEl.dataset.id) : null;
  if (!item) {
    select(null);
    return;
  }
  const moving = isChain() ? state.items.slice(state.items.indexOf(item)) : [item];
  const touch = event.pointerType === 'touch';
  drag = {
    item,
    moving,
    origins: moving.map(({ x, y }) => ({ x, y })),
    startX: event.clientX,
    startY: event.clientY,
    point,
    moved: false,
    touch,
    before: null,
  };
  if (!touch) stageElement().setPointerCapture(event.pointerId);
}

/** Paint on the selected item (or the one under the pointer). */
function startPainting(event, point) {
  let item = state.sel ? itemById(state.sel) : null;
  if (!item) {
    item = topItemAt(point.x, point.y);
    if (item) select(item.id);
  }
  if (!item) {
    toast('Select an image to paint on first.');
    return;
  }
  startStroke(item, point);
  stageElement().setPointerCapture(event.pointerId);
}

function onPointerMove(event) {
  updateBrushCursor(event);
  if (isPainting()) {
    continueStroke(worldPoint(event));
    return;
  }
  if (!drag || drag.touch) return;
  const { zoom } = getView();
  let dx = (event.clientX - drag.startX) / zoom;
  let dy = (event.clientY - drag.startY) / zoom;
  if (!drag.moved) {
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < DRAG_THRESHOLD)
      return;
    drag.moved = true;
    drag.before = snapshot();
    select(drag.item.id);
    setOverlaySuspended(true);
  }
  // Shift keeps the move on one axis.
  if (event.shiftKey) {
    if (Math.abs(dx) > Math.abs(dy)) dy = 0;
    else dx = 0;
  }
  drag.moving.forEach((item, i) => {
    item.x = Math.round(drag.origins[i].x + dx);
    item.y = Math.round(drag.origins[i].y + dy);
    const tile = tileOf(item.id);
    if (tile) placeTile(tile, item);
  });
}

async function onPointerUp(event) {
  if (isPainting()) {
    endStroke();
    return;
  }
  if (!drag) return;
  const done = drag;
  drag = null;
  if (!done.moved) {
    // A click: switch the section under it (when shown), and select the item.
    if (state.showDiff) toggleSectionAt(done.point);
    select(done.item.id);
    return;
  }
  setOverlaySuspended(false);
  // Alt drops exactly where released; otherwise snap to the closest match.
  const snap = state.autoAlign && !event.altKey;
  await operation(async () => {
    if (snap) await snapAfterMove(done.item);
  }, done.before);
  normalizePositions();
  for (const tile of allTiles()) tile.el.classList.add('settle');
  render();
  setTimeout(() => {
    for (const tile of allTiles()) tile.el.classList.remove('settle');
  }, SETTLE_MS);
  scheduleDiffs();
}

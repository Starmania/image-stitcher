/** Keyboard shortcuts. The seam view is modal: only Escape (cancel) reaches past it. */
import { exportImage } from '../features/export.js';
import { scheduleDiffs } from '../features/differences.js';
import { removeItem } from '../features/placement.js';
import { recordState, redo, undo } from '../model/history.js';
import { itemById, moveBy, normalizePositions, state } from '../model/state.js';
import { closeAdjust, isAdjustOpen } from './adjust.js';
import { renderInspector } from './inspector.js';
import { afterHistoryChange, select } from './render.js';
import { setZoom, renderStage, stepZoom } from './stage.js';
import { setBrushSize, setShowDiff, setTool } from './toolbar.js';

/** Arrow-key nudges this close together share one undo step. */
const NUDGE_GROUP_MS = 600;
const BRUSH_STEP = 1.2;
const ZOOM_STEP = 1.25;
const TOOL_KEYS = { v: 'move', h: 'hide', r: 'reveal' };

let nudgeTimer = 0;

export function initKeyboard() {
  window.addEventListener('keydown', onKeyDown);
}

function onKeyDown(event) {
  if (isAdjustOpen()) {
    if (event.key === 'Escape') closeAdjust(false);
    return;
  }
  const typing = event.target.matches('input, select, textarea');
  const modifier = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (modifier) {
    handleModified(event, key, typing);
    return;
  }
  if (typing) return;
  const item = state.sel ? itemById(state.sel) : null;
  if ((key === 'delete' || key === 'backspace') && item) {
    event.preventDefault();
    removeItem(item);
  } else if (key === 'escape') {
    select(null);
  } else if (TOOL_KEYS[key]) {
    setTool(TOOL_KEYS[key]);
  } else if (key === 'd') {
    setShowDiff(!state.showDiff);
  } else if (key === '[' || key === ']') {
    setBrushSize(state.brush.size * (key === ']' ? BRUSH_STEP : 1 / BRUSH_STEP));
  } else if (item && event.key.startsWith('Arrow')) {
    event.preventDefault();
    nudgeSelection(item, event);
  }
}

/** Ctrl/Cmd shortcuts: undo, redo, export, zoom. */
function handleModified(event, key, typing) {
  const shortcuts = {
    z: () => (event.shiftKey ? redo() : undo()) && afterHistoryChange(),
    y: () => redo() && afterHistoryChange(),
    s: () => exportImage(),
    0: () => setZoom('fit'),
    '+': () => stepZoom(ZOOM_STEP),
    '=': () => stepZoom(ZOOM_STEP),
    '-': () => stepZoom(1 / ZOOM_STEP),
  };
  if (!shortcuts[key]) return;
  // Undo inside a text field belongs to the field.
  if (key === 'z' && typing && event.target.type === 'text') return;
  event.preventDefault();
  shortcuts[key]();
}

/** Arrow keys move the selection by 1 px (10 with Shift), without snapping. */
function nudgeSelection(item, event) {
  const step = event.shiftKey ? 10 : 1;
  const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
  const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
  if (!nudgeTimer) recordState();
  clearTimeout(nudgeTimer);
  nudgeTimer = setTimeout(() => {
    nudgeTimer = 0;
  }, NUDGE_GROUP_MS);
  moveBy(item, dx, dy);
  normalizePositions();
  renderStage();
  renderInspector();
  scheduleDiffs();
}

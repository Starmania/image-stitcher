/** The top bar: undo/redo, mode, auto-align, tools and brush, differences and zoom. */
import { realignAll } from '../features/placement.js';
import { recordState, redo, snapshot, undo } from '../model/history.js';
import { saveSettings } from '../model/settings.js';
import { state } from '../model/state.js';
import { $, $$ } from '../util/dom.js';
import { syncOutputControls } from './output-panel.js';
import { afterHistoryChange, render } from './render.js';
import { drawOverlay, renderStage, setZoom, stepZoom, updateBrushCursor } from './stage.js';

const ZOOM_STEP = 1.25;
const BRUSH_MIN = 4;
const BRUSH_MAX = 400;

export function initToolbar() {
  $('#undoBtn').addEventListener('click', () => undo() && afterHistoryChange());
  $('#redoBtn').addEventListener('click', () => redo() && afterHistoryChange());
  for (const radio of $$('input[name=mode]'))
    radio.addEventListener('change', () => setMode(radio.value));
  for (const radio of $$('input[name=tool]'))
    radio.addEventListener('change', () => setTool(radio.value));
  $('#autoAlign').addEventListener('change', (event) => {
    state.autoAlign = event.target.checked;
    saveSettings();
  });
  $('#realignBtn').addEventListener('click', () => realignAll());
  $('#showDiff').addEventListener('change', (event) => setShowDiff(event.target.checked));
  $('#brushSize').addEventListener('input', (event) => setBrushSize(Number(event.target.value)));
  $('#brushSoft').addEventListener('input', (event) => {
    state.brush.soft = event.target.value / 100;
    saveSettings();
  });
  $('#zoomIn').addEventListener('click', () => stepZoom(ZOOM_STEP));
  $('#zoomOut').addEventListener('click', () => stepZoom(1 / ZOOM_STEP));
  $('#zoomVal').addEventListener('click', () => setZoom('fit'));
}

/** Set every control from the state (at startup, so nothing restored by the browser wins). */
export function syncControls() {
  syncModeControl();
  $('#autoAlign').checked = state.autoAlign;
  $('#showDiff').checked = state.showDiff;
  $('#brushSize').value = state.brush.size;
  $('#brushSizeVal').textContent = state.brush.size;
  $('#brushSoft').value = Math.round(state.brush.soft * 100);
  $('input[name=tool][value=move]').checked = true;
  syncOutputControls();
}

export function syncModeControl() {
  $(`input[name=mode][value=${state.mode}]`).checked = true;
}

/**
 * Switch layout mode. Row and column re-chain every image in the new direction; free keeps the
 * positions. Either way one undo restores the previous layout.
 */
async function setMode(mode) {
  if (mode === state.mode) return;
  if (mode === 'free') {
    recordState();
    state.mode = 'free';
    saveSettings();
    render();
    return;
  }
  const before = snapshot();
  state.mode = mode;
  saveSettings();
  await realignAll(before);
}

export function setTool(tool) {
  state.tool = tool;
  $(`input[name=tool][value=${tool}]`).checked = true;
  $('#brushOpts').hidden = tool === 'move';
  if (tool === 'move') updateBrushCursor(null);
  renderStage();
}

export function setShowDiff(show) {
  state.showDiff = show;
  $('#showDiff').checked = show;
  saveSettings();
  drawOverlay();
}

export function setBrushSize(size) {
  state.brush.size = Math.max(BRUSH_MIN, Math.min(BRUSH_MAX, Math.round(size)));
  $('#brushSize').value = state.brush.size;
  $('#brushSizeVal').textContent = state.brush.size;
  saveSettings();
}

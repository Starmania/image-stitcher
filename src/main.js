/**
 * Seam: an offline image stitcher. Entry point: wires the modules together and starts.
 *
 * Layout of the source (see README.md for more):
 *   model/      state, undo history, saved settings (no DOM)
 *   aligner/    the WebAssembly kernels, run in a worker
 *   features/   placement, seams, differences, masks, file intake, export
 *   ui/         one module per part of the screen
 */
import { startAligner, aligner } from './aligner/index.js';
import { rebuildAllOverlays, scheduleDiffs } from './features/differences.js';
import { addToLayout, realignAll } from './features/placement.js';
import { renderCanvas } from './features/export.js';
import { configureHistory } from './model/history.js';
import { loadSettings } from './model/settings.js';
import { masks, pairs, state } from './model/state.js';
import { initAdjust } from './ui/adjust.js';
import { initFileDrop } from './ui/file-drop.js';
import { initKeyboard } from './ui/keyboard.js';
import { initOutputPanel } from './ui/output-panel.js';
import { render, updateUndoButtons } from './ui/render.js';
import { initSheets } from './ui/sheets.js';
import { initStage, redrawTile } from './ui/stage.js';
import { initStageInput } from './ui/stage-input.js';
import { initToolbar, syncControls } from './ui/toolbar.js';
import { isNarrow } from './util/viewport.js';

startAligner();
configureHistory({
  onMaskRestored: redrawTile,
  onStackChanged: updateUndoButtons,
  onOperationEnd: rebuildAllOverlays,
});
loadSettings({ narrow: isNarrow() });

initStage();
initStageInput();
initToolbar();
initOutputPanel();
initAdjust();
initKeyboard();
initSheets();
initFileDrop();

syncControls();
render();
scheduleDiffs();

/** Handle for the browser console and the end-to-end tests; not used by the app itself. */
window.seam = { state, pairs, masks, aligner, renderCanvas, realignAll, addToLayout };

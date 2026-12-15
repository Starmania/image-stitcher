/** Re-rendering coordination: everything that shows state, and selection. */
import { rebuildAllOverlays, scheduleDiffs } from '../features/differences.js';
import { canRedo, canUndo } from '../model/history.js';
import { saveSettings } from '../model/settings.js';
import { itemById, state } from '../model/state.js';
import { $ } from '../util/dom.js';
import { renderInspector } from './inspector.js';
import { renderLayers } from './layers.js';
import { renderLibrary } from './library.js';
import { renderOutputInfo } from './output-panel.js';
import { markSelected, renderStage } from './stage.js';
import { syncModeControl } from './toolbar.js';

/** Re-render every part of the screen. */
export function render() {
  renderLibrary();
  renderLayers();
  renderStage();
  renderInspector();
  renderOutputInfo();
  updateUndoButtons();
}

export function updateUndoButtons() {
  $('#undoBtn').disabled = !canUndo();
  $('#redoBtn').disabled = !canRedo();
}

/** Select an item (or nothing, with null). */
export function select(id) {
  state.sel = id;
  markSelected(id);
  renderLayers();
  renderInspector();
}

/** After undo or redo replaced the state: bring everything in line with it. */
export function afterHistoryChange() {
  saveSettings();
  if (state.sel && !itemById(state.sel)) state.sel = null;
  syncModeControl();
  render();
  rebuildAllOverlays();
  scheduleDiffs();
}

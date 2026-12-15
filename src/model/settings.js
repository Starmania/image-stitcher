/**
 * Settings remembered between visits: mode, auto-align, differences, export options, brush.
 *
 * The app's own state is the source of truth for every control. Browsers restore form fields
 * when a tab is reopened, which once made the mode buttons disagree with the actual mode; the
 * controls carry autocomplete="off" and are set from these settings at startup instead.
 */
import { state } from './state.js';

const STORAGE_KEY = 'seam.settings.v1';
const MODES = ['row', 'column', 'free'];

/** The saved settings object, or null when there is none or it cannot be read. */
function readSaved() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
  } catch {
    return null;
  }
}

/** Apply saved settings to `state`. With none saved, phones start with differences hidden. */
export function loadSettings({ narrow }) {
  const saved = readSaved();
  if (!saved || typeof saved !== 'object') {
    // On a phone the first view should be the plain result.
    if (narrow) state.showDiff = false;
    return;
  }
  if (MODES.includes(saved.mode)) state.mode = saved.mode;
  if (typeof saved.autoAlign === 'boolean') state.autoAlign = saved.autoAlign;
  if (typeof saved.showDiff === 'boolean') state.showDiff = saved.showDiff;
  if (saved.out && typeof saved.out === 'object') Object.assign(state.out, saved.out);
  if (saved.brush && typeof saved.brush === 'object') Object.assign(state.brush, saved.brush);
}

export function saveSettings() {
  const { mode, autoAlign, showDiff, out, brush } = state;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ mode, autoAlign, showDiff, out, brush }));
  } catch {
    // Private browsing or full storage: settings are simply not remembered.
  }
}

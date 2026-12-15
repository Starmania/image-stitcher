/** The Export panel: format, quality, size, background, file name, and the export actions. */
import { copyImage, exportImage, FILE_EXTENSIONS, outputSize } from '../features/export.js';
import { saveSettings } from '../model/settings.js';
import { state } from '../model/state.js';
import { $, $$ } from '../util/dom.js';
import { renderStage } from './stage.js';

/** Above these, the browser cannot export at all. */
const HARD_MAX_SIDE = 32767;
const HARD_MAX_AREA = 268e6;
/** Above these, Firefox and Safari may fail. */
const SOFT_MAX_SIDE = 16384;
const SOFT_MAX_AREA = 120e6;

export function initOutputPanel() {
  const changed = (redrawStage = false) => {
    saveSettings();
    if (redrawStage) renderStage();
    renderOutputInfo();
  };
  $('#fmt').addEventListener('change', (event) => {
    state.out.format = event.target.value;
    changed(true);
  });
  $('#quality').addEventListener('input', (event) => {
    state.out.quality = event.target.value / 100;
    $('#qualityVal').textContent = event.target.value;
    saveSettings();
  });
  $('#scale').addEventListener('change', (event) => {
    state.out.scale = Number(event.target.value);
    changed();
  });
  for (const radio of $$('input[name=bg]')) {
    radio.addEventListener('change', () => {
      state.out.bg = radio.value;
      changed(true);
    });
  }
  $('#bgColor').addEventListener('input', (event) => {
    state.out.bgColor = event.target.value;
    // Picking a colour means using it.
    if (state.out.bg !== 'color') {
      state.out.bg = 'color';
      $('input[name=bg][value=color]').checked = true;
    }
    changed(true);
  });
  $('#fileName').addEventListener('input', (event) => {
    state.out.name = event.target.value;
    saveSettings();
  });
  $('#exportBtn').addEventListener('click', exportImage);
  $('#exportTop').addEventListener('click', exportImage);
  $('#copyBtn').addEventListener('click', copyImage);
}

/** Set the panel's controls from `state.out`. */
export function syncOutputControls() {
  $('#fmt').value = state.out.format;
  $('#quality').value = Math.round(state.out.quality * 100);
  $('#qualityVal').textContent = $('#quality').value;
  $('#scale').value = String(state.out.scale);
  $(`input[name=bg][value=${state.out.bg}]`).checked = true;
  $('#bgColor').value = state.out.bgColor;
  $('#fileName').value = state.out.name;
}

/** Size readout, enabled actions, format-dependent fields and size warnings. */
export function renderOutputInfo() {
  const size = outputSize();
  for (const id of ['exportBtn', 'exportTop', 'copyBtn']) $(`#${id}`).disabled = !size;
  $('#outSize').innerHTML = size
    ? `<b>${size.w.toLocaleString()} × ${size.h.toLocaleString()}</b> px`
    : '';
  $('#fileExt').textContent = FILE_EXTENSIONS[state.out.format];
  $('#qualityField').hidden = state.out.format === 'image/png';
  $('#bgNote').hidden = state.out.format !== 'image/jpeg' || state.out.bg === 'color';
  const warning = $('#sizeWarn');
  warning.hidden = true;
  if (!size) return;
  const side = Math.max(size.w, size.h);
  const area = size.w * size.h;
  if (area > HARD_MAX_AREA || side > HARD_MAX_SIDE) {
    warning.hidden = false;
    warning.textContent = 'Too large for the browser to export. Lower the size.';
  } else if (side > SOFT_MAX_SIDE || area > SOFT_MAX_AREA) {
    warning.hidden = false;
    warning.textContent =
      'Very large. Firefox and Safari may fail to export this; lower the size if it does.';
  }
}

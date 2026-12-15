/** On phones, the Images and Settings panels open as bottom sheets from the bottom bar. */
import { $, $$ } from '../util/dom.js';

export function initSheets() {
  for (const button of $$('.mbtn[data-sheet]')) {
    button.addEventListener('click', () => toggleSheet(button.dataset.sheet));
  }
  $('#scrim').addEventListener('click', () => toggleSheet(null));
}

/** Open sheet `which` ('left' or 'right'), or close it if it is open; null closes all. */
function toggleSheet(which) {
  const body = document.body;
  const wasOpen = which && body.classList.contains(`sheet-${which}`);
  body.classList.remove('sheet-left', 'sheet-right');
  if (which && !wasOpen) body.classList.add(`sheet-${which}`);
  for (const button of $$('.mbtn[data-sheet]')) {
    button.classList.toggle('on', body.classList.contains(`sheet-${button.dataset.sheet}`));
  }
}

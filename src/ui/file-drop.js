/** Getting images in: drop anywhere, paste, or the file pickers. */
import { importAndPlace } from '../features/intake.js';
import { $ } from '../util/dom.js';
import { stageElement } from './stage.js';

const FILE_INPUTS = ['#fileInput', '#fileInput2', '#fileInput3'];

const hasFiles = (event) => event.dataTransfer && [...event.dataTransfer.types].includes('Files');

export function initFileDrop() {
  const stage = stageElement();
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    stage.classList.add('is-drop');
  });
  window.addEventListener('dragleave', (event) => {
    if (!event.relatedTarget) stage.classList.remove('is-drop');
  });
  window.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    stage.classList.remove('is-drop');
    importAndPlace(event.dataTransfer.files);
  });
  for (const selector of FILE_INPUTS) {
    $(selector).addEventListener('change', async (event) => {
      const files = [...event.target.files];
      event.target.value = ''; // so picking the same file again still fires
      await importAndPlace(files);
    });
  }
  window.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files || [])];
    if (!files.length) return;
    event.preventDefault();
    importAndPlace(files);
  });
}

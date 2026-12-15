/** Short status messages at the bottom of the screen. */
import { $ } from '../util/dom.js';

const VISIBLE_MS = 3600;
let hideTimer = 0;

/** Show `message` for a few seconds, replacing any message still visible. */
export function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => el.classList.remove('show'), VISIBLE_MS);
}

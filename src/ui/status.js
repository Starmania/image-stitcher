/** The "Aligning…" indicator, shown while any long operation runs. */
import { $ } from '../util/dom.js';

let running = 0;

/** Run `task` (async) with the indicator visible; nested calls share one indicator. */
export async function busy(task) {
  running++;
  $('#busy').hidden = false;
  try {
    return await task();
  } finally {
    if (--running === 0) $('#busy').hidden = true;
  }
}

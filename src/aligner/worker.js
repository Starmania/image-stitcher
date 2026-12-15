/**
 * The aligner worker: runs the alignment core off the page's thread.
 *
 * Messages in: { id, op, args }, where op names a core function. Messages out:
 * { id, ok: true, r } or { id, ok: false, err }. Comparison label maps are transferred, not
 * copied. The build embeds this whole file (with the WebAssembly bytes) into the page bundle,
 * which starts it from a blob URL so the app also works from file://.
 */
import wasmBytes from './seam_align.wasm';
import { createAlignCore } from './core.js';

const core = createAlignCore(wasmBytes);

self.onmessage = async (event) => {
  const { id, op, args } = event.data;
  try {
    await core.ready;
    const r = core[op](...args);
    self.postMessage({ id, ok: true, r }, r && r.labels ? [r.labels.buffer] : []);
  } catch (err) {
    self.postMessage({ id, ok: false, err: String(err?.message ?? err) });
  }
};

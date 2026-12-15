/**
 * The page's side of the aligner: sends operations to the worker, prepares images on demand,
 * and falls back to running the core on the page when no worker can start or answer.
 */
import wasmBytes from './seam_align.wasm';
import { createAlignCore } from './core.js';

/* global __WORKER_SOURCE__ */
/** The bundled worker (worker.js), injected by scripts/build.mjs. */
const WORKER_SOURCE = __WORKER_SOURCE__;
/** A worker that does not answer this soon is assumed broken (some file:// setups). */
const PING_TIMEOUT_MS = 2000;

/**
 * @param {{ pixelsOf: (imageId: string) => { w: number, h: number, buffer: ArrayBuffer } }} options
 *   `pixelsOf` returns an image's RGBA pixels; the buffer is transferred to the worker.
 */
export function createAligner({ pixelsOf }) {
  let worker = null;
  let core = null; // the on-page fallback
  let nextId = 0;
  const pending = new Map();
  const prepared = new Map(); // image id → promise of its preparation

  function useMainThread() {
    if (core) return;
    core = createAlignCore(wasmBytes);
    prepared.clear();
    if (worker) {
      worker.terminate();
      worker = null;
    }
    for (const request of pending.values()) request.reject(new Error('fallback'));
    pending.clear();
  }

  try {
    const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
    worker = new Worker(url);
    worker.onmessage = ({ data }) => {
      const request = pending.get(data.id);
      if (!request) return;
      pending.delete(data.id);
      if (data.ok) request.resolve(data.r);
      else request.reject(new Error(data.err));
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      useMainThread();
    };
  } catch {
    useMainThread();
  }

  /** Run one core operation, in the worker or on the page. */
  function send(op, args, transfer = []) {
    if (worker) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, op, args }, transfer);
      });
    }
    // Yield first, so the page can paint before a long call.
    return core.ready.then(
      () =>
        new Promise((resolve, reject) =>
          setTimeout(() => {
            try {
              resolve(core[op](...args));
            } catch (err) {
              reject(err);
            }
          }, 0),
        ),
    );
  }

  /** Prepare an image once; later calls share the same promise. */
  function ensurePrepared(imageId) {
    if (!prepared.has(imageId)) {
      const { w, h, buffer } = pixelsOf(imageId);
      const preparation = send('prepare', [imageId, w, h, buffer], [buffer]);
      preparation.catch(() => prepared.delete(imageId));
      prepared.set(imageId, preparation);
    }
    return prepared.get(imageId);
  }

  /** Run `op` once the images it reads are prepared; retries once after a fallback. */
  async function call(op, imageIds, args) {
    for (let attempt = 0; ; attempt++) {
      try {
        for (const id of imageIds) await ensurePrepared(id);
        return await send(op, args);
      } catch (err) {
        if (err.message !== 'fallback' || attempt > 0) throw err;
      }
    }
  }

  if (worker) {
    const guard = setTimeout(useMainThread, PING_TIMEOUT_MS);
    send('ping', []).then(
      () => clearTimeout(guard),
      () => {},
    );
  }

  return {
    call,
    forget(imageId) {
      prepared.delete(imageId);
      send('forget', [imageId]).catch(() => {});
    },
    /** Where alignment runs: 'worker' or 'main thread' (for diagnostics and tests). */
    get where() {
      return worker ? 'worker' : 'main thread';
    },
  };
}

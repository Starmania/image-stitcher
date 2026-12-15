/**
 * The alignment core: a thin wrapper over the WebAssembly kernels (wasm/src).
 *
 * Each image's pyramid stays in WebAssembly memory under a handle; every operation is a single
 * call, so one user action does not bounce between JS and WebAssembly. This module only loads
 * the module, keeps the handles and turns results into JS objects. It runs in the aligner
 * worker (see worker.js) or, as a fallback, on the page.
 */

/**
 * @typedef {object} Verdict
 * @property {boolean} found  whether the match is real (clean and large enough)
 * @property {number} dx  B's offset in A's coordinates (the hint when nothing was found)
 * @property {number} dy
 * @property {number} score  weighted score of the matched band
 * @property {number} ratio  how clean the band is (0–1)
 * @property {number} share  band score relative to the smaller image's detail
 * @property {number} coverage  band weight relative to the whole overlap
 * @property {number[]} [box]  matched band [x0, y0, x1, y1] in A's coordinates
 */

/**
 * @typedef {object} Comparison  differences of one overlap, at pyramid level `lv`
 * @property {number} lv
 * @property {number} x0  overlap origin in A's coordinates at level lv
 * @property {number} y0
 * @property {number} w
 * @property {number} h
 * @property {Int32Array} labels  section label per overlap pixel (0 = none)
 * @property {{ label: number, area: number, bbox: number[], rect: boolean }[]} regions
 * @property {number} ratio
 */

const CONSTRAINTS = { free: 0, row: 1, column: 2 };
const DEFAULT_LOCAL_RADIUS = 64;

/** Load the kernels from `wasmBytes`; wait for `api.ready` before calling anything else. */
export function createAlignCore(wasmBytes) {
  let ex = null; // WebAssembly exports
  let out = 0; // 16 f64 of scratch for results, 8-byte aligned
  const handles = new Map();

  const ready = WebAssembly.instantiate(wasmBytes, {}).then(({ instance }) => {
    ex = instance.exports;
    out = (ex.alloc(16 * 8 + 8) + 7) & ~7;
  });
  const results = (n) => new Float64Array(ex.memory.buffer, out, n);
  const handleOf = (id) => {
    const handle = handles.get(id);
    if (handle === undefined) throw new Error('not prepared');
    return handle;
  };

  /** Build image `id`'s pyramid from RGBA pixels (`buffer`, w × h × 4 bytes). */
  function prepare(id, w, h, buffer) {
    const pixels = new Uint8Array(buffer);
    const ptr = ex.alloc(pixels.length);
    new Uint8Array(ex.memory.buffer, ptr, pixels.length).set(pixels);
    if (handles.has(id)) ex.forget(handles.get(id));
    handles.set(id, ex.prepare(ptr, w, h));
    ex.dealloc(ptr, pixels.length);
    return { levels: levelInfo(id).levels };
  }

  function levelInfo(id, level = 0) {
    ex.level_info(handleOf(id), level, out);
    const [w, h, levels, sumW, qlPtr, fullW, fullH] = results(7);
    return { w, h, levels, sumW, qlPtr, fullW, fullH };
  }

  /** @returns {Verdict} */
  function readVerdict() {
    const o = results(12);
    const verdict = {
      found: o[0] === 1,
      dx: o[1],
      dy: o[2],
      score: o[3],
      ratio: o[4],
      share: o[5],
      coverage: o[6],
    };
    if (o[11] === 1) verdict.box = [o[7], o[8], o[9], o[10]];
    return verdict;
  }

  /**
   * Full search for B against A. `constraint`: 'row' (B starts right of A), 'column' (B starts
   * below A) or 'free'.
   */
  function alignGlobal(aId, bId, constraint) {
    ex.align_global(handleOf(aId), handleOf(bId), CONSTRAINTS[constraint] ?? 0, out);
    return readVerdict();
  }

  /** Search near a hint (B's offset where the person dropped it); the closest good match wins. */
  function alignLocal(aId, bId, hintX, hintY, radius = DEFAULT_LOCAL_RADIUS) {
    ex.align_local(handleOf(aId), handleOf(bId), hintX, hintY, radius, out);
    return readVerdict();
  }

  /** Where to cut between A (underneath) and B (on top, at dx, dy), in A's coordinates. */
  function seam(aId, bId, dx, dy, axis, box) {
    const vertical = axis === 'v' ? 0 : 1;
    return ex.seam(handleOf(aId), handleOf(bId), dx, dy, vertical, ...box);
  }

  /**
   * Compare the overlap with B at (dx, dy) in A's full-res coordinates and group the
   * differences into sections.
   * @returns {Comparison | null}
   */
  function diff(aId, bId, dx, dy) {
    ex.diff_sections(handleOf(aId), handleOf(bId), dx, dy, out);
    const o = results(11).slice();
    if (o[0] !== 1) return null;
    const [, lv, x0, y0, w, h, score, total, labelsPtr, regionsPtr, count] = o;
    const memory = ex.memory.buffer;
    const labels = new Int32Array(memory, labelsPtr, w * h).slice();
    const flat = new Float64Array(memory, regionsPtr, count * 7);
    const regions = [];
    for (let k = 0; k < count; k++) {
      const [label, area, bx0, by0, bx1, by1, rect] = flat.subarray(k * 7, k * 7 + 7);
      regions.push({ label, area, bbox: [bx0, by0, bx1, by1], rect: rect === 1 });
    }
    return { lv, x0, y0, w, h, labels, regions, ratio: total > 0 ? score / total : 0 };
  }

  function forget(id) {
    if (handles.has(id)) {
      ex.forget(handles.get(id));
      handles.delete(id);
    }
    return true;
  }

  return {
    ready,
    ping: () => 'pong',
    prepare,
    alignGlobal,
    alignLocal,
    seam,
    diff,
    forget,
    /** Detail total of image `id` (for calibrating match thresholds). */
    info: (id) => ({ sumW: levelInfo(id).sumW }),
  };
}

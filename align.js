/* Seam alignment core.
 *
 * The pixel work runs in WebAssembly (wasm/src/lib.rs, embedded by build-wasm.sh as
 * SEAM_WASM_B64 in align-wasm.js). Each image's pyramid stays in WebAssembly memory and every
 * operation is a single call, so one user action does not bounce between JS and WebAssembly.
 * This file loads the module, keeps one handle per image and turns results into JS objects.
 *
 * Call SeamAlignCore(self) inside a worker, SeamAlignCore(null) to get the API directly;
 * wait for api.ready before calling it. SEAM_WASM_B64 must be defined in the same scope.
 *
 * How matching works (details in lib.rs):
 *   per pixel, quantised OKLab with lightness normalised by local contrast (shadows, brightness
 *   and contrast changes cancel out), plus a texture weight so blank areas carry no evidence;
 *   pixel match s = 1 / (1 + ΔE² / σ²); an offset's score sums w·(2s − 1 − bias) per cell and
 *   keeps the best contiguous band of rows or columns, so fixed headers, footers or a changed
 *   spot at the band's ends do not count against the match.
 */
function SeamAlignCore(scope) {
  'use strict';

  let ex = null;          // WebAssembly exports
  let out = 0;            // 16 f64 of scratch for results
  const handles = new Map();
  const ready = (async () => {
    const bin = atob(SEAM_WASM_B64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const { instance } = await WebAssembly.instantiate(bytes, {});
    ex = instance.exports;
    out = (ex.alloc(16 * 8 + 8) + 7) & ~7;
  })();
  const res = (n) => new Float64Array(ex.memory.buffer, out, n);
  const handle = (id) => {
    const h = handles.get(id);
    if (h === undefined) throw new Error('not prepared');
    return h;
  };

  function prepare(id, w, h, buffer) {
    const src = new Uint8Array(buffer);
    const p = ex.alloc(src.length);
    new Uint8Array(ex.memory.buffer, p, src.length).set(src);
    if (handles.has(id)) ex.forget(handles.get(id));
    handles.set(id, ex.prepare(p, w, h));
    ex.dealloc(p, src.length);
    return { levels: info(id).levels };
  }
  function info(id, k = 0) {
    ex.level_info(handle(id), k, out);
    const o = res(7);
    return { w: o[0], h: o[1], levels: o[2], sumW: o[3], qlPtr: o[4], fullW: o[5], fullH: o[6] };
  }
  function verdictOut(o) {
    const r = { found: o[0] === 1, dx: o[1], dy: o[2], S: o[3], ratio: o[4], share: o[5], coverage: o[6] };
    if (o[11] === 1) r.box = [o[7], o[8], o[9], o[10]];
    return r;
  }

  /** Full search. constraint: 'row' (B starts right of A), 'column' (B starts below A) or 'free'. */
  function alignGlobal(aId, bId, constraint) {
    ex.align_global(handle(aId), handle(bId), constraint === 'row' ? 1 : constraint === 'column' ? 2 : 0, out);
    return verdictOut(res(12));
  }
  /** Search near a hint (B's offset where the person dropped it). Prefers the closest good match. */
  function alignLocal(aId, bId, hx, hy, radius) {
    ex.align_local(handle(aId), handle(bId), hx, hy, radius || 64, out);
    return verdictOut(res(12));
  }
  /** Where to cut between A (underneath) and B (on top, at dx, dy), in A's coordinates. */
  function seam(aId, bId, dx, dy, axis, box) {
    return ex.seam(handle(aId), handle(bId), dx, dy, axis === 'v' ? 0 : 1, box[0], box[1], box[2], box[3]);
  }
  /** Compare the overlap with B at (dx, dy) in A's full-res coordinates and group the
   *  differences into sections (one WebAssembly call). Labels and regions are in A's
   *  coordinates at pyramid level lv. */
  function diff(aId, bId, dx, dy) {
    ex.diff_sections(handle(aId), handle(bId), dx, dy, out);
    const o = res(11).slice();
    if (o[0] !== 1) return null;
    const [, lv, x0, y0, ow, oh, S, T, labelsPtr, regionsPtr, count] = o;
    const buf = ex.memory.buffer;
    const labels = new Int32Array(buf, labelsPtr, ow * oh).slice();
    const flat = new Float64Array(buf, regionsPtr, count * 7);
    const regions = [];
    for (let k = 0; k < count; k++) {
      const f = flat.subarray(k * 7, k * 7 + 7);
      regions.push({ label: f[0], area: f[1], bbox: [f[2], f[3], f[4], f[5]], rect: f[6] === 1 });
    }
    return { lv, x0, y0, w: ow, h: oh, labels, regions, ratio: T > 0 ? S / T : 0 };
  }

  const api = {
    ready,
    ping: () => 'pong',
    prepare,
    alignGlobal,
    alignLocal,
    seam,
    diff,
    info: (id) => ({ sumW: info(id).sumW }),
    forget: (id) => { if (handles.has(id)) { ex.forget(handles.get(id)); handles.delete(id); } return true; },
  };

  if (scope) {
    scope.onmessage = async (e) => {
      const { id, op, args } = e.data;
      try {
        await ready;
        const r = api[op](...args);
        scope.postMessage({ id, ok: true, r }, r && r.labels ? [r.labels.buffer] : []);
      } catch (err) {
        scope.postMessage({ id, ok: false, err: String((err && err.message) || err) });
      }
    };
  }
  return api;
}

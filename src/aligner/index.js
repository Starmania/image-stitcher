/**
 * The app's aligner, plus helpers that phrase alignment requests in terms of layout items.
 * `startAligner` must run once at startup, before any request.
 */
import { state } from '../model/state.js';
import { createAligner } from './client.js';

let instance = null;

/** Read an image's RGBA pixels from the decoded <img>. */
function pixelsOf(imageId) {
  const image = state.images.get(imageId);
  const canvas = document.createElement('canvas');
  canvas.width = image.w;
  canvas.height = image.h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image.img, 0, 0);
  return { w: image.w, h: image.h, buffer: ctx.getImageData(0, 0, image.w, image.h).data.buffer };
}

export function startAligner() {
  instance = createAligner({ pixelsOf });
}

/** The running aligner (see aligner/client.js). */
export const aligner = {
  call: (op, imageIds, args) => instance.call(op, imageIds, args),
  forget: (imageId) => instance.forget(imageId),
  get where() {
    return instance.where;
  },
};

/** Full search for `item` against `ref`; see core.js `alignGlobal`. */
export const alignGlobal = (ref, item, constraint) =>
  aligner.call('alignGlobal', [ref.imageId, item.imageId], [ref.imageId, item.imageId, constraint]);

/** Search for `item` near offset (dx, dy) from `ref`; see core.js `alignLocal`. */
export const alignLocal = (ref, item, dx, dy, radius) =>
  aligner.call(
    'alignLocal',
    [ref.imageId, item.imageId],
    [ref.imageId, item.imageId, dx, dy, radius],
  );

/** The cut between `prev` and `item` (at dx, dy from it) inside the matched box. */
export const findSeam = (prev, item, dx, dy, axis, box) =>
  aligner.call(
    'seam',
    [prev.imageId, item.imageId],
    [prev.imageId, item.imageId, dx, dy, axis, box],
  );

/** Compare `top` (A) with `bottom` (B) where they overlap; see core.js `diff`. */
export const compareItems = (top, bottom) =>
  aligner.call(
    'diff',
    [top.imageId, bottom.imageId],
    [top.imageId, bottom.imageId, bottom.x - top.x, bottom.y - top.y],
  );

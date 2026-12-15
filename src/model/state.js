/**
 * Application state and the geometry helpers built on it.
 *
 * The layout is an ordered list of placed images ("items"), each with an x/y position in
 * full-resolution pixels; later items sit on top of earlier ones.
 *   row     items chain left to right; moving one moves the ones after it
 *   column  the same, top to bottom
 *   free    every item moves on its own
 * The same library image can be placed more than once. Each item may have a mask (a canvas
 * whose alpha says which of its pixels show).
 */

/**
 * @typedef {{ id: string, name: string, w: number, h: number, url: string, img: HTMLImageElement }} LibraryImage
 * @typedef {{ axis: 'v' | 'h', pos: number }} Seam  Cut inside the item, in its own pixels.
 * @typedef {{ refId: string | null, ratio: number | null }} Match  ratio null: no overlap found.
 * @typedef {{ id: string, imageId: string, x: number, y: number, match: Match | null, seam: Seam | null }} Item
 */

export const state = {
  /** @type {Map<string, LibraryImage>} */
  images: new Map(),
  /** Library order of image ids. */
  order: [],
  /** @type {Item[]} */
  items: [],
  /** @type {'row' | 'column' | 'free'} */
  mode: 'row',
  /** Selected item id, or null. */
  sel: null,
  /** @type {'move' | 'hide' | 'reveal'} */
  tool: 'move',
  brush: { size: 60, soft: 0.5 },
  autoAlign: true,
  showDiff: true,
  /** 'fit' or a scale (1 = one output pixel per screen pixel at 100% export size). */
  zoom: 'fit',
  out: {
    format: 'image/png',
    quality: 0.92,
    scale: 1,
    bg: 'transparent',
    bgColor: '#ffffff',
    name: 'stitched',
  },
};

/** Item id → mask canvas (alpha = visibility), created on the first edit. */
export const masks = new Map();

/** `${topId}|${bottomId}` → compared overlap of two items (see features/differences.js). */
export const pairs = new Map();

let idCounter = 0;
/** A short id, unique for this session. */
export const newId = (prefix) =>
  prefix + (++idCounter).toString(36) + Math.random().toString(36).slice(2, 5);

/** The library image an item shows. */
export const imageOf = (item) => state.images.get(item.imageId);

export const itemById = (id) => state.items.find((item) => item.id === id) || null;

/** Row and column modes chain items; free mode does not. */
export const isChain = () => state.mode !== 'free';

/** The chain axis: 'v' for column mode (vertical stacking), 'h' for row mode. */
export const chainAxis = () => (state.mode === 'column' ? 'v' : 'h');

/** Bounding box of `items`, in world pixels. */
export function bbox(items = state.items) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const item of items) {
    const image = imageOf(item);
    x0 = Math.min(x0, item.x);
    y0 = Math.min(y0, item.y);
    x1 = Math.max(x1, item.x + image.w);
    y1 = Math.max(y1, item.y + image.h);
  }
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}

/** Where two items overlap, in world pixels, or null. */
export function overlapRect(a, b) {
  const A = imageOf(a);
  const B = imageOf(b);
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + A.w, b.x + B.w);
  const y1 = Math.min(a.y + A.h, b.y + B.h);
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1, area: (x1 - x0) * (y1 - y0) } : null;
}

/** Shift every item so the layout starts at (0, 0). */
export function normalizePositions() {
  if (!state.items.length) return;
  const box = bbox();
  for (const item of state.items) {
    item.x -= box.x0;
    item.y -= box.y0;
  }
}

/** Move an item; in row and column modes the items after it follow. */
export function moveBy(item, dx, dy) {
  const moved = isChain() ? state.items.slice(state.items.indexOf(item)) : [item];
  for (const other of moved) {
    other.x += dx;
    other.y += dy;
  }
}

/** Where the seam before `item` sits, in world coordinates along the chain axis. */
export function seamWorld(item) {
  const vertical = state.mode === 'column';
  const pos = item.seam && item.seam.axis === chainAxis() ? item.seam.pos : 0;
  return vertical ? item.y + pos : item.x + pos;
}

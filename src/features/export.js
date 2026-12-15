/** Drawing the stitched result: export to a file, copy to the clipboard, previews. */
import { bbox, imageOf, masks, state } from '../model/state.js';
import { h } from '../util/dom.js';
import { toast } from '../ui/toast.js';

export const FILE_EXTENSIONS = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

/** Size of the exported image, or null when the layout is empty. */
export function outputSize() {
  if (!state.items.length) return null;
  const box = bbox();
  const scale = state.out.scale;
  return { w: Math.max(1, Math.round(box.w * scale)), h: Math.max(1, Math.round(box.h * scale)) };
}

/**
 * Draw the world rectangle `rect` ({ x, y, w, h }) at `scale`, masks applied, over `background`
 * (a CSS colour, or null for transparent). Only the visible part of each image is composited,
 * so small views of large layouts stay cheap.
 */
export function renderRegion(rect, scale, background) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(rect.w * scale));
  canvas.height = Math.max(1, Math.round(rect.h * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas too large');
  ctx.imageSmoothingQuality = 'high';
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  for (const item of state.items) {
    const image = imageOf(item);
    const mask = masks.get(item.id);
    const sx = Math.max(0, Math.floor(rect.x - item.x));
    const sy = Math.max(0, Math.floor(rect.y - item.y));
    const ex = Math.min(image.w, Math.ceil(rect.x + rect.w - item.x));
    const ey = Math.min(image.h, Math.ceil(rect.y + rect.h - item.y));
    if (ex <= sx || ey <= sy) continue;
    const sw = ex - sx;
    const sh = ey - sy;
    let source = image.img;
    let ox = sx;
    let oy = sy;
    if (mask) {
      const masked = document.createElement('canvas');
      masked.width = sw;
      masked.height = sh;
      const mctx = masked.getContext('2d');
      mctx.drawImage(image.img, sx, sy, sw, sh, 0, 0, sw, sh);
      mctx.globalCompositeOperation = 'destination-in';
      mctx.drawImage(mask, sx, sy, sw, sh, 0, 0, sw, sh);
      source = masked;
      ox = 0;
      oy = 0;
    }
    ctx.drawImage(
      source,
      ox,
      oy,
      sw,
      sh,
      Math.round((item.x + sx - rect.x) * scale),
      Math.round((item.y + sy - rect.y) * scale),
      Math.round(sw * scale),
      Math.round(sh * scale),
    );
  }
  return canvas;
}

/** The whole result at the export size; JPEG always gets the background colour. */
export function renderCanvas(format) {
  const box = bbox();
  const solid = state.out.bg === 'color' || format === 'image/jpeg';
  const rect = { x: box.x0, y: box.y0, w: box.w, h: box.h };
  return renderRegion(rect, state.out.scale, solid ? state.out.bgColor : null);
}

const toBlob = (canvas, type, quality) =>
  new Promise((resolve) => canvas.toBlob(resolve, type, quality));
const formatBytes = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`);

/** Download the result in the chosen format. */
export async function exportImage() {
  if (!state.items.length) return;
  const format = state.out.format;
  try {
    const blob = await toBlob(renderCanvas(format), format, state.out.quality);
    if (!blob) throw new Error('no blob');
    if (blob.type !== format) {
      toast(`This browser cannot write ${format.split('/')[1].toUpperCase()}; saved as PNG.`);
    }
    const name = (state.out.name.trim() || 'stitched') + (FILE_EXTENSIONS[blob.type] || '.png');
    const link = h('a', { href: URL.createObjectURL(blob), download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 4000);
    toast(`Downloaded ${name} (${formatBytes(blob.size)})`);
  } catch {
    toast('Export failed: the image is too large for this browser. Lower the size and try again.');
  }
}

/** Copy the result to the clipboard as PNG (needs a secure context). */
export async function copyImage() {
  if (!state.items.length) return;
  try {
    const blob = await toBlob(renderCanvas('image/png'), 'image/png');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast('Copied to clipboard as PNG');
  } catch {
    toast('Copy is blocked here. Use Download image instead.');
  }
}

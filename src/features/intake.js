/** Reading image files into the library, then onto the layout. */
import { newId, state } from '../model/state.js';
import { renderLibrary } from '../ui/library.js';
import { toast } from '../ui/toast.js';
import { addToLayout } from './placement.js';

const IMAGE_NAME = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;

/** Decode `file` into an <img>, or reject. */
function decode(file, url) {
  const img = new Image();
  return new Promise((resolve, reject) => {
    img.onload = () => (img.naturalWidth ? resolve(img) : reject(new Error('empty image')));
    img.onerror = reject;
    img.src = url;
  });
}

/** Add image files to the library; returns the new image ids (unreadable files are skipped). */
export async function addFiles(fileList) {
  const all = [...fileList];
  const files = all.filter((f) => f.type.startsWith('image/') || IMAGE_NAME.test(f.name));
  const ids = [];
  for (const file of files) {
    const url = URL.createObjectURL(file);
    let img;
    try {
      img = await decode(file, url);
    } catch {
      URL.revokeObjectURL(url);
      toast(`Could not read ${file.name}. Use PNG, JPEG, WebP, GIF or AVIF.`);
      continue;
    }
    const id = newId('i');
    const name = file.name || 'pasted image';
    state.images.set(id, { id, name, w: img.naturalWidth, h: img.naturalHeight, url, img });
    state.order.push(id);
    ids.push(id);
  }
  if (all.length && !files.length) toast('Those files are not images.');
  return ids;
}

/** Add files to the library and place them on the layout. */
export async function importAndPlace(fileList) {
  const ids = await addFiles(fileList);
  renderLibrary();
  await addToLayout(ids);
}

/**
 * Synthetic test images, drawn into RGBA buffers without a browser.
 *
 * `page()` is a long "web page" of text lines and coloured cards; crops of it stand in for
 * scrolling screenshots, with optional changes (a shadow, a blur, a changed spot) or a fixed
 * header and footer like a phone app's toolbars.
 */

/** A seeded pseudo-random generator, so every run draws the same images. */
function random(seed) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

/** An RGBA image with a fill colour. */
export function image(w, h, [r, g, b] = [255, 255, 255]) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([r, g, b, 255], i * 4);
  return { w, h, data };
}

/** Fill a rectangle (clipped to the image). */
export function rect(img, x, y, w, h, [r, g, b]) {
  for (let yy = Math.max(0, y); yy < Math.min(img.h, y + h); yy++) {
    for (let xx = Math.max(0, x); xx < Math.min(img.w, x + w); xx++) {
      img.data.set([r, g, b], (yy * img.w + xx) * 4);
    }
  }
}

/** A tall page of dark "text" lines (glyph boxes) and pale cards on white. */
export function page(w = 1000, h = 2600, seed = 7) {
  const rnd = random(seed);
  const img = image(w, h);
  for (let y = 20; y < h - 40; y += 26) {
    if (rnd() < 0.12) {
      rect(img, 40, y, w - 80, 90, [230 - rnd() * 60, 235, 250 - rnd() * 40].map(Math.round));
      y += 100;
      continue;
    }
    const end = 300 + rnd() * (w - 350);
    for (let x = 40; x < end;) {
      const glyph = 4 + Math.floor(rnd() * 9);
      rect(img, x, y + Math.floor(rnd() * 4), glyph, 10 + Math.floor(rnd() * 6), [30, 30, 40]);
      x += glyph + 2 + (rnd() < 0.15 ? 8 : 0);
    }
  }
  return img;
}

/** Rows `y0` to `y0 + h` of `src`, as a new image. */
export function crop(src, y0, h) {
  const out = image(src.w, h);
  out.data.set(src.data.subarray(y0 * src.w * 4, (y0 + h) * src.w * 4));
  return out;
}

/** Darken the top `rows` rows, strongest at the top (like a toolbar's shadow). */
export function shadow(img, rows, strength = 0.25) {
  for (let y = 0; y < rows; y++) {
    const k = 1 - strength * (1 - y / rows);
    for (let x = 0; x < img.w; x++) {
      const o = (y * img.w + x) * 4;
      for (let c = 0; c < 3; c++) img.data[o + c] *= k;
    }
  }
}

/** A light horizontal blur (1-2-1). */
export function blur(img) {
  const src = img.data.slice();
  for (let y = 0; y < img.h; y++) {
    for (let x = 1; x < img.w - 1; x++) {
      for (let c = 0; c < 3; c++) {
        const o = (y * img.w + x) * 4 + c;
        img.data[o] = (src[o - 4] + 2 * src[o] + src[o + 4]) / 4;
      }
    }
  }
}

/**
 * A phone-app screenshot: `content` rows from `scroll`, under a fixed header and above a fixed
 * footer that are identical in every screenshot.
 */
export function appScreen(content, scroll, { height = 900, header = 120, footer = 140 } = {}) {
  const screen = crop(content, scroll, height);
  rect(screen, 0, 0, screen.w, header, [40, 44, 52]);
  for (let x = 30; x < screen.w - 60; x += 90) rect(screen, x, 40, 40, 40, [200, 200, 210]);
  rect(screen, 0, height - footer, screen.w, footer, [210, 220, 240]);
  for (let x = 60; x < screen.w - 100; x += 240)
    rect(screen, x, height - 100, 160, 56, [90, 110, 160]);
  return screen;
}

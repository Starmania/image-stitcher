/**
 * The alignment core on synthetic screenshots: finding offsets despite shadows, blur and a
 * changed spot; rejecting images that do not overlap; reporting differences as sections; and
 * coping with fixed headers and footers.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { createAlignCore } from '../../src/aligner/core.js';
import { appScreen, blur, crop, page, rect, shadow } from './synthetic.js';

let core;
const prepare = (id, img) => core.prepare(id, img.w, img.h, img.data.slice().buffer);

beforeAll(async () => {
  const wasm = await readFile(new URL('../../src/aligner/seam_align.wasm', import.meta.url));
  core = createAlignCore(wasm);
  await core.ready;

  const doc = page();
  // B: the same page scrolled 600 px, with a shadow, a blur and a red badge in the overlap.
  const b = crop(doc, 600, 900);
  shadow(b, 120);
  rect(b, 700, 150, 80, 40, [220, 40, 40]);
  blur(b);
  prepare('a', crop(doc, 0, 900));
  prepare('b', b);
  prepare('unrelated', crop(doc, 1800, 700));

  // Phone-app captures: fixed header and footer, content scrolled 500 px between them.
  const content = page(1000, 4000, 11);
  prepare('app1', appScreen(content, 0));
  prepare('app2', appScreen(content, 500));
});

describe('alignment', () => {
  test('finds the scroll offset in column mode', () => {
    const v = core.alignGlobal('a', 'b', 'column');
    expect(v.found).toBe(true);
    expect([v.dx, v.dy]).toEqual([0, 600]);
    expect(v.ratio).toBeGreaterThan(0.9);
  });

  test('finds the same offset without a direction constraint', () => {
    const v = core.alignGlobal('a', 'b', 'free');
    expect([v.found, v.dx, v.dy]).toEqual([true, 0, 600]);
  });

  test('settles on the nearest match from a rough drop point', () => {
    for (const [hx, hy] of [
      [9, 640],
      [-20, 560],
    ]) {
      const v = core.alignLocal('a', 'b', hx, hy, 64);
      expect([v.found, v.dx, v.dy]).toEqual([true, 0, 600]);
    }
  });

  test('rejects images that do not overlap', () => {
    expect(core.alignGlobal('a', 'unrelated', 'column').found).toBe(false);
    expect(core.alignGlobal('a', 'unrelated', 'free').found).toBe(false);
    expect(core.alignLocal('a', 'unrelated', 0, 700, 64).found).toBe(false);
  });

  test('ignores a fixed header and footer that do not scroll', () => {
    const v = core.alignGlobal('app1', 'app2', 'column');
    expect([v.found, v.dx, v.dy]).toEqual([true, 0, 500]);
    // The matched band excludes the header of app2 and the footer of app1.
    const [, top, , bottom] = v.box;
    expect(top).toBeGreaterThanOrEqual(500 + 100);
    expect(bottom).toBeLessThanOrEqual(900 - 120);
  });

  test('cuts inside the matched band', () => {
    const v = core.alignGlobal('app1', 'app2', 'column');
    const cut = core.seam('app1', 'app2', v.dx, v.dy, 'v', v.box);
    expect(cut).toBeGreaterThan(v.box[1]);
    expect(cut).toBeLessThan(v.box[3]);
  });
});

describe('differences', () => {
  test('reports the changed spot as one section, not the shadow or blur', () => {
    // Compare with B on top, as the app does: A sits at (0, -600) from B.
    const diff = core.diff('b', 'a', 0, -600);
    expect(diff.regions).toHaveLength(1);
    const k = 2 ** diff.lv;
    const [x0, y0, x1, y1] = diff.regions[0].bbox.map(
      (v, i) => v * k + (i % 2 ? diff.y0 : diff.x0) * k,
    );
    // The badge is at x 700–780, y 150–190 in B.
    expect(x0).toBeLessThanOrEqual(700);
    expect(x1).toBeGreaterThanOrEqual(770);
    expect(y0).toBeLessThanOrEqual(150);
    expect(y1).toBeGreaterThanOrEqual(185);
  });

  test('groups a fixed header and footer into two whole sections', () => {
    const diff = core.diff('app2', 'app1', 0, -500);
    expect(diff.regions).toHaveLength(2);
    expect(diff.regions.every((r) => r.rect)).toBe(true);
  });

  test('finds nothing when images match exactly', () => {
    const diff = core.diff('a', 'a', 0, 0);
    expect(diff.regions).toHaveLength(0);
  });
});

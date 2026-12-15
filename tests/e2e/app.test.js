/**
 * End-to-end tests of the built site (dist/), in Chromium driven by puppeteer-core with real
 * mouse input. Run with `bun run test:e2e` (builds first). Set CHROME_PATH if Chromium is not
 * on PATH as `chromium`.
 *
 * Each test opens a fresh page with saved settings cleared, adds three generated screenshots of
 * one long page (scrolled by 600 and 1250 px, the middle one with a shadow and a red badge) in
 * column mode, and checks one behaviour.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, rm } from 'node:fs/promises';
import puppeteer from 'puppeteer-core';

const root = new URL('../..', import.meta.url).pathname;
const SITE = `file://${root}dist/index.html`;
// Kept inside the repository: snap-packaged Chromium cannot read /tmp.
const PROFILE = `${root}.cache/e2e-profile`;
const CHROME =
  process.env.CHROME_PATH ||
  ['chromium', 'chromium-browser', 'google-chrome'].map((name) => Bun.which(name)).find(Boolean);

let browser;

beforeAll(async () => {
  await rm(PROFILE, { recursive: true, force: true });
  await mkdir(PROFILE, { recursive: true });
  browser = await puppeteer.launch({
    executablePath: CHROME,
    userDataDir: PROFILE,
    headless: true,
    args: [
      '--allow-file-access-from-files',
      '--no-first-run',
      // CI runners (recent Ubuntu) do not allow Chrome's sandbox.
      ...(process.env.CI ? ['--no-sandbox'] : []),
    ],
  });
});

afterAll(async () => {
  await browser?.close();
});

/** A fresh page on the site, with default settings. `noWorker` forces the on-page fallback. */
async function openSite({ noWorker = false } = {}) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  if (noWorker) await page.evaluateOnNewDocument(() => (window.Worker = undefined));
  await page.goto(SITE);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForFunction(() => window.seam);
  return page;
}

/** Add the three generated screenshots in column mode and wait for alignment and sections. */
async function addScreenshots(page) {
  await page.click('input[name=mode][value=column]');
  await page.evaluate(async () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const doc = document.createElement('canvas');
    doc.width = 1000;
    doc.height = 2600;
    const g = doc.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, 1000, 2600);
    for (let y = 20; y < 2560; y += 26) {
      if (rnd() < 0.12) {
        g.fillStyle = `rgb(${230 - rnd() * 60},235,${250 - rnd() * 40})`;
        g.fillRect(40, y, 920, 90);
        y += 100;
        continue;
      }
      g.fillStyle = '#1e1e28';
      const end = 300 + rnd() * 650;
      for (let x = 40; x < end;) {
        const w = 4 + Math.floor(rnd() * 9);
        g.fillRect(x, y + Math.floor(rnd() * 4), w, 10 + Math.floor(rnd() * 6));
        x += w + 2 + (rnd() < 0.15 ? 8 : 0);
      }
    }
    const shot = (top, name, extra) =>
      new Promise((resolve) => {
        const c = document.createElement('canvas');
        c.width = 1000;
        c.height = 900;
        const ctx = c.getContext('2d');
        ctx.drawImage(doc, 0, -top);
        extra?.(ctx);
        c.toBlob((b) => resolve(new File([b], name, { type: 'image/png' })));
      });
    const files = [
      await shot(0, 'top.png'),
      await shot(600, 'middle.png', (ctx) => {
        const shade = ctx.createLinearGradient(0, 0, 0, 120);
        shade.addColorStop(0, 'rgba(0,0,0,.25)');
        shade.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = shade;
        ctx.fillRect(0, 0, 1000, 120);
        ctx.fillStyle = '#dc2828';
        ctx.fillRect(700, 150, 80, 40);
      }),
      await shot(1250, 'bottom.png'),
    ];
    const transfer = new DataTransfer();
    files.forEach((f) => transfer.items.add(f));
    const input = document.getElementById('fileInput');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
  });
  await settled(page, 3);
  await page.waitForFunction(() => window.seam.pairs.size >= 2, { timeout: 30000 });
}

/** Wait until `count` items are placed and nothing is aligning. */
const settled = (page, count) =>
  page.waitForFunction(
    (n) => window.seam.state.items.length === n && document.getElementById('busy').hidden,
    { timeout: 60000 },
    count,
  );

const positions = (page) =>
  page.evaluate(() => window.seam.state.items.map((item) => [item.x, item.y]));

/** Screen coordinates of world point (wx, wy) on the stage. */
const toScreen = (page, wx, wy) =>
  page.evaluate(
    (x, y) => {
      const r = document.getElementById('comp').getBoundingClientRect();
      const zoom = r.width / 1000;
      return [r.left + x * zoom, r.top + y * zoom, zoom];
    },
    wx,
    wy,
  );

/** The exported image's pixel at world point (x, y), as "r.g.b.a". */
const exportedPixel = (page, x, y) =>
  page.evaluate(
    (px, py) =>
      [
        ...window.seam.renderCanvas('image/png').getContext('2d').getImageData(px, py, 1, 1).data,
      ].join('.'),
    x,
    y,
  );

async function drag(page, from, to, { alt = false } = {}) {
  await page.mouse.move(...from);
  if (alt) await page.keyboard.down('Alt');
  await page.mouse.down();
  for (let k = 1; k <= 6; k++) {
    await page.mouse.move(
      from[0] + ((to[0] - from[0]) * k) / 6,
      from[1] + ((to[1] - from[1]) * k) / 6,
    );
  }
  await page.mouse.up();
  if (alt) await page.keyboard.up('Alt');
}

describe('stitching', () => {
  test('places screenshots where they overlap, in the worker', async () => {
    const page = await openSite();
    await addScreenshots(page);
    expect(await positions(page)).toEqual([
      [0, 0],
      [0, 600],
      [0, 1250],
    ]);
    expect(await page.evaluate(() => window.seam.aligner.where)).toBe('worker');
    await page.close();
  });

  test('works on the main thread when no worker can start', async () => {
    const page = await openSite({ noWorker: true });
    await addScreenshots(page);
    expect(await positions(page)).toEqual([
      [0, 0],
      [0, 600],
      [0, 1250],
    ]);
    expect(await page.evaluate(() => window.seam.aligner.where)).toBe('main thread');
    await page.close();
  });
});

describe('moving images', () => {
  test('a dragged image settles back on the match; Alt drops it where released', async () => {
    const page = await openSite();
    await addScreenshots(page);
    const [x, y, zoom] = await toScreen(page, 500, 1700);
    await drag(page, [x, y], [x + 40 * zoom, y - 60 * zoom]);
    await settled(page, 3);
    expect((await positions(page))[2]).toEqual([0, 1250]);

    await drag(page, [x, y], [x + 40 * zoom, y - 60 * zoom], { alt: true });
    await settled(page, 3);
    const [bx, by] = (await positions(page))[2];
    expect(Math.abs(bx - 40)).toBeLessThanOrEqual(1);
    expect(Math.abs(by - 1190)).toBeLessThanOrEqual(1);
    await page.close();
  });

  test('a layer row dragged by its handle changes the order', async () => {
    const page = await openSite();
    await addScreenshots(page);
    const handle = await page.$('#layers li.layer:nth-child(3) .handle');
    const first = await page.$('#layers li.layer:nth-child(1)');
    const from = await handle.boundingBox();
    const to = await first.boundingBox();
    await drag(
      page,
      [from.x + from.width / 2, from.y + from.height / 2],
      [from.x + from.width / 2, to.y + 4],
    );
    await settled(page, 3);
    const names = await page.evaluate(() =>
      window.seam.state.items.map((item) => window.seam.state.images.get(item.imageId).name),
    );
    expect(names).toEqual(['bottom.png', 'top.png', 'middle.png']);
    await page.close();
  });
});

describe('differences', () => {
  test('clicking the changed spot switches it to the other image; undo restores it', async () => {
    const page = await openSite();
    await addScreenshots(page);
    // The badge is at (740, 770) in the layout: red in middle.png only.
    expect(await exportedPixel(page, 740, 770)).toBe('220.40.40.255');
    const [x, y] = await toScreen(page, 740, 770);
    await page.mouse.click(x, y);
    expect(await exportedPixel(page, 740, 770)).not.toBe('220.40.40.255');
    await page.click('#undoBtn');
    expect(await exportedPixel(page, 740, 770)).toBe('220.40.40.255');
    await page.close();
  });
});

/** The first seam: offset of the lower image from the upper one, and the cut inside it. */
const firstSeam = (page) =>
  page.evaluate(() => {
    const [upper, lower] = window.seam.state.items;
    return { offset: lower.y - upper.y, cut: lower.seam?.pos ?? 0 };
  });

describe('seam view', () => {
  test('buttons move either image under a fixed cut line; Done is one undo step', async () => {
    const page = await openSite();
    await addScreenshots(page);
    const before = await firstSeam(page);
    await page.click('.seam-chip');
    await page.click('.adj-btns[data-target=lower] .btn:nth-child(2)'); // lower ↑ 1 px
    await page.click('.adj-btns[data-target=upper] .btn:nth-child(4)'); // upper ↓ 10 px
    await page.click('#adjDone');
    // Both close the gap; only moving the lower image shifts the cut inside it.
    expect(await firstSeam(page)).toEqual({ offset: before.offset - 11, cut: before.cut + 1 });
    await page.click('#undoBtn');
    expect(await firstSeam(page)).toEqual(before);

    await page.click('.seam-chip');
    await page.click('.adj-btns[data-target=lower] .btn:nth-child(1)'); // lower ↑ 10 px
    await page.click('#adjBack');
    expect(await firstSeam(page)).toEqual(before);
    await page.close();
  });

  test('Snap moves the lower image back to the match and leaves the upper one', async () => {
    const page = await openSite();
    await addScreenshots(page);
    const before = await firstSeam(page);
    await page.click('.seam-chip');
    await page.click('.adj-btns[data-target=lower] .btn:nth-child(4)'); // lower ↓ 10 px
    expect((await firstSeam(page)).offset).toBe(before.offset + 10);
    await page.click('#adjSnap');
    await page.waitForFunction(() => document.getElementById('busy').hidden);
    // Back at the match, with the cut line at the same place on the upper image.
    expect(await firstSeam(page)).toEqual(before);
    await page.click('#adjBack');
    await page.close();
  });

  test('dragging moves the image on that side of the line', async () => {
    const page = await openSite();
    await addScreenshots(page);
    const start = await firstSeam(page);
    await page.click('.seam-chip');
    const box = await (await page.$('#adjCanvas')).boundingBox();
    const x = box.x + box.width / 2;
    const line = box.y + box.height / 2;

    await drag(page, [x, line - 120], [x, line - 80]); // the upper image, down
    const upperMoved = await firstSeam(page);
    expect(upperMoved.offset).toBeLessThan(start.offset);
    expect(upperMoved.cut).toBe(start.cut);

    await drag(page, [x, line + 60], [x, line + 100]); // the lower image, down
    const lowerMoved = await firstSeam(page);
    const moved = lowerMoved.offset - upperMoved.offset;
    expect(moved).toBeGreaterThan(0);
    expect(lowerMoved.cut).toBe(upperMoved.cut - moved); // the line stayed put

    await page.click('#adjBack');
    expect(await firstSeam(page)).toEqual(start);
    await page.close();
  });
});

describe('settings', () => {
  test('the chosen mode is used after the page is opened again', async () => {
    const page = await openSite();
    await page.click('input[name=mode][value=column]');
    await page.reload();
    await page.waitForFunction(() => window.seam);
    const mode = await page.evaluate(() => ({
      radio: document.querySelector('input[name=mode]:checked').value,
      state: window.seam.state.mode,
    }));
    expect(mode).toEqual({ radio: 'column', state: 'column' });
    await page.close();
  });
});

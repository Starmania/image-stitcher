/**
 * Build the site into dist/: index.html, app.css and app.js.
 *
 * The aligner worker is bundled first (with the WebAssembly bytes inlined) and injected into
 * app.js as a string, so the page can start it from a blob URL: the site needs no server and
 * works from file://. Run with --watch to rebuild on every change under src/.
 */
import { copyFile, mkdir } from 'node:fs/promises';
import { watch } from 'node:fs';
import * as esbuild from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const src = `${root}src`;
const dist = `${root}dist`;
const common = {
  bundle: true,
  logLevel: 'warning',
  loader: { '.wasm': 'binary' },
  target: 'es2022',
};

async function build() {
  const started = performance.now();
  await mkdir(dist, { recursive: true });
  const worker = await esbuild.build({
    ...common,
    entryPoints: [`${src}/aligner/worker.js`],
    format: 'iife',
    minify: true,
    write: false,
  });
  await Promise.all([
    esbuild.build({
      ...common,
      entryPoints: [`${src}/main.js`],
      outfile: `${dist}/app.js`,
      format: 'iife',
      sourcemap: 'linked',
      define: { __WORKER_SOURCE__: JSON.stringify(worker.outputFiles[0].text) },
    }),
    esbuild.build({
      ...common,
      entryPoints: [`${src}/styles/main.css`],
      outfile: `${dist}/app.css`,
    }),
    copyFile(`${src}/index.html`, `${dist}/index.html`),
  ]);
  console.log(`built dist/ in ${Math.round(performance.now() - started)} ms`);
}

await build();

if (process.argv.includes('--watch')) {
  let timer = 0;
  watch(src, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => build().catch((err) => console.error(err.message)), 100);
  });
  console.log('watching src/ for changes');
}

/**
 * Compile the Rust kernels (wasm/) and copy the module to src/aligner/seam_align.wasm.
 * The compiled module is committed, so building the site does not need a Rust toolchain;
 * run this after changing wasm/src. Needs `rustup target add wasm32-unknown-unknown`.
 */
import { copyFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;
const result = spawnSync(
  'cargo',
  [
    'build',
    '--release',
    '--target',
    'wasm32-unknown-unknown',
    '--manifest-path',
    `${root}wasm/Cargo.toml`,
  ],
  {
    stdio: 'inherit',
    env: { ...process.env, RUSTFLAGS: '-C target-feature=+simd128,+bulk-memory' },
  },
);
if (result.status !== 0) process.exit(result.status ?? 1);

const built = `${root}wasm/target/wasm32-unknown-unknown/release/seam_align.wasm`;
const target = `${root}src/aligner/seam_align.wasm`;
await copyFile(built, target);
console.log(`src/aligner/seam_align.wasm: ${(await stat(target)).size} bytes`);

# Seam

An offline image stitcher. Drop overlapping screenshots or photos; they line up where they
overlap, in a row, a column or freely. Everything runs in the browser: images never leave the
device. Differences between overlapping images are shown as sections you can switch, and each
image has a mask you can paint (Hide / Reveal).

## Using it

Build once, then open `dist/index.html` directly (`file://` works) or serve `dist/`:

```sh
bun install
bun run build          # → dist/index.html, dist/app.js, dist/app.css
python3 -m http.server -d dist 8080
```

## Scripts

| Command              | What it does                                                              |
| -------------------- | ------------------------------------------------------------------------- |
| `bun run build`      | Bundle `src/` into `dist/` (esbuild).                                     |
| `bun run dev`        | Build, then rebuild on every change under `src/`.                         |
| `bun run build:wasm` | Compile the Rust kernels into `src/aligner/seam_align.wasm` (needs Rust). |
| `bun run test`       | Core tests on generated images (no browser).                              |
| `bun run test:e2e`   | Build, then drive the site in Chromium with real mouse input.             |
| `bun run lint`       | ESLint and Prettier checks.                                               |
| `bun run format`     | Format JS, CSS and Rust.                                                  |
| `bun run check:rust` | `rustfmt` and `clippy -D warnings` on the kernels.                        |

For profiling, `cargo run --release --example bench --manifest-path wasm/Cargo.toml -- <dir>`
times the kernels natively on raw RGBA files `g1.rgba` and `g2.rgba` (1220 × 2712) in `<dir>`.

The compiled `seam_align.wasm` is committed, so building the site does not need Rust. Rebuild it
after changing `wasm/src` (`rustup target add wasm32-unknown-unknown` once). End-to-end tests
look for `chromium`, `chromium-browser` or `google-chrome` on `PATH`; set `CHROME_PATH` otherwise.

## How it is organised

```
src/
  main.js            entry point: wires the modules together
  index.html         page structure (controls carry autocomplete="off": state is the truth)
  model/             no DOM
    state.js         items, library, settings in memory; geometry helpers
    history.js       undo/redo entries (state snapshots, mask pixels, groups)
    settings.js      what is remembered between visits
  aligner/
    core.js          wrapper over the WebAssembly kernels (handles, results as JS objects)
    worker.js        runs the core in a worker
    client.js        page side: sends work to the worker, prepares images, falls back to
                     running the core on the page if no worker starts
    index.js         the app's aligner and item-level helpers (alignGlobal, compareItems, …)
    seam_align.wasm  compiled kernels (from wasm/)
  features/          behaviour, no layout of its own
    placement.js     where images go: add, realign, snap after a drag, reorder, remove
    seams.js         automatic cuts between chained images
    differences.js   comparing overlaps, sections and switching them
    masks.js         masks and the Hide / Reveal brush
    intake.js        reading files into the library
    export.js        drawing the result: download, clipboard, previews
  ui/                one module per part of the screen, each with an init…() and render…()
  styles/            CSS by area, bundled from main.css
  util/              DOM and viewport helpers
wasm/src/            Rust kernels (see lib.rs for the overview, params.rs for tuning)
tests/unit/          core tests on synthetic images
tests/e2e/           browser tests of the built site
scripts/             build scripts
```

`model/` and `aligner/` never import the UI. `features/` and `ui/` do import each other: a
feature refreshes the views it changes (`render`, `redrawTile`, …) and the views call features.
These imports are only used inside functions, never while modules load, so the cycles are
harmless. Undo history reports back through hooks (`configureHistory`) instead of importing the
UI.

## How matching works

The kernels (Rust, compiled to WebAssembly) keep a pyramid per image. Per pixel they store
OKLab colour with lightness normalised by local contrast, so shadows, brightness and contrast
changes cancel out, plus a texture weight so blank areas carry no evidence. Scoring an offset
sums per-cell matches and keeps the best contiguous band of rows or columns, so a fixed header
or footer at the ends of the overlap does not count against it. A coarse exhaustive scan finds
candidates, which are refined down the pyramid. Every user action is one call into
WebAssembly. Details are in `wasm/src/lib.rs` and the module headers; thresholds and their
rationale are in `wasm/src/params.rs` and next to the code that uses them.

## Conventions

- Plain JavaScript modules with JSDoc where a type is not obvious; Rust 2021 with `clippy -D
warnings`. Prettier (100 columns, single quotes) and rustfmt decide formatting.
- Every file starts with a comment saying what it is for. Comments explain why, not what.
- Names say what things are: `item` for a placed image, `image` for a library image,
  `verdict` for an alignment result, `pair` for two overlapping items, `section` for a part of
  an overlap that differs.
- Modules stay small (about 300 lines at most) and do nothing when imported; `main.js` calls
  each module's `init…()`.
- Tuning numbers are named constants next to the code that uses them, with the reason.
- Commit messages follow `<type>(<scope>): <summary>` with a body explaining why.

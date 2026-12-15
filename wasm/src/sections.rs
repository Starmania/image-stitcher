//! Grouping per-pixel differences into sections: whole parts of the overlap that differ.
//!
//! 1. Cells of ~8 px are classed matching (textured, similar), differing, or neutral (blank or
//!    unsure).
//! 2. Thin lines of matching cells are dropped (an opening), so only solid matching areas block.
//! 3. Differing cells grow through neutral cells, never through matching ones, then shrink back
//!    (a closing), so nearby differences merge into one blob without eating matched content.
//! 4. Blob edges snap to the strongest straight edge nearby in either image; a blob that mostly
//!    fills its box becomes that rectangle, reaching the overlap's edge across a small blank margin.
//! 5. A section at least 75% inside another (grown by the piece's own thickness) merges into it.

use crate::diff::Overlap;
use crate::pyramid::Level;

const NEUTRAL: u8 = 0;
const MATCH: u8 = 1;
const DIFF: u8 = 2;
/// Mean lightness step (0–255) along a row or column that counts as a border.
const EDGE_MIN: f64 = 6.0;
/// At most this many sections are reported per overlap.
const MAX_SECTIONS: usize = 200;

/// The overlap divided into square cells of `size` pixels.
struct Grid {
    size: i32,
    cols: i32,
    rows: i32,
}

impl Grid {
    fn len(&self) -> usize {
        (self.cols * self.rows) as usize
    }
    /// The 4-connected neighbours of cell `c`.
    fn neighbours(&self, c: usize) -> impl Iterator<Item = usize> {
        let (cx, cy, cols) = (
            c as i32 % self.cols,
            c as i32 / self.cols,
            self.cols as usize,
        );
        [
            (cx > 0).then(|| c - 1),
            (cx < self.cols - 1).then(|| c + 1),
            (cy > 0).then(|| c - cols),
            (cy < self.rows - 1).then(|| c + cols),
        ]
        .into_iter()
        .flatten()
    }
}

/// A connected group of differing cells, with its bounding box in cells.
struct Blob {
    id: i32,
    cells: i32,
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
}

/// A section in overlap pixels; `rect` sections fill their box, others only their blobs' cells.
struct Section {
    blobs: Vec<i32>,
    rect: bool,
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
}

impl Section {
    fn area(&self) -> i32 {
        (self.x1 - self.x0) * (self.y1 - self.y0)
    }
}

/// Group the flagged pixels of overlap `ov` (see `diff::compare`) into sections.
///
/// Fills `labels` (ow × oh, 0 = none) and `regions` (label, area, x0, y0, x1, y1, rect per region).
pub(crate) fn group(
    a: &Level,
    b: &Level,
    ov: &Overlap,
    flags: &[u8],
    labels: &mut Vec<i32>,
    regions: &mut Vec<f64>,
) {
    let size = ((8.0 / (1 << ov.lv) as f64 + 0.5).floor() as i32).max(2);
    let grid = Grid {
        size,
        cols: (ov.ow + size - 1) / size,
        rows: (ov.oh + size - 1) / size,
    };
    let mut state = classify(&grid, ov, flags);
    open_matching(&grid, &mut state);
    let set = close_differences(&grid, &state);
    let (cell_blob, blobs) = find_blobs(&grid, &set);
    let edges = Edges { a, b, ov };
    let mut sections: Vec<Section> = blobs
        .iter()
        .filter(|bl| bl.cells >= 3)
        .filter_map(|bl| to_section(&grid, &state, &edges, bl))
        .collect();
    merge_contained(&mut sections);
    sections.sort_by_key(|s| std::cmp::Reverse(s.area()));
    sections.truncate(MAX_SECTIONS);
    rasterise(&grid, ov, &sections, &cell_blob, labels, regions);
}

/// Step 1: count differing, textured and matching pixels per cell and class each cell.
fn classify(grid: &Grid, ov: &Overlap, flags: &[u8]) -> Vec<u8> {
    let n = grid.len();
    let (mut textured, mut matching, mut differing) = (vec![0u32; n], vec![0u32; n], vec![0u32; n]);
    for py in 0..ov.oh {
        let row = (py / grid.size) * grid.cols;
        for px in 0..ov.ow {
            let c = (row + px / grid.size) as usize;
            match flags[(py * ov.ow + px) as usize] {
                1 => differing[c] += 1,
                2 => {
                    textured[c] += 1;
                    matching[c] += 1;
                }
                3 => textured[c] += 1,
                _ => {}
            }
        }
    }
    let area = (grid.size * grid.size) as f64;
    (0..n)
        .map(|c| {
            let (t, m, d) = (textured[c] as f64, matching[c] as f64, differing[c] as f64);
            if d >= (0.08 * area).max(2.0) {
                DIFF
            } else if d == 0.0 && t >= 0.15 * area && m >= 0.6 * t {
                MATCH
            } else {
                NEUTRAL
            }
        })
        .collect()
}

/// Step 2: drop matching cells that are not part of a solid matching area (shrink the matching
/// set by one cell, grow it back within the original), so thin shared edges do not block.
fn open_matching(grid: &Grid, state: &mut [u8]) {
    let orig: Vec<bool> = state.iter().map(|&s| s == MATCH).collect();
    let shrunk: Vec<bool> = (0..grid.len())
        .map(|c| orig[c] && grid.neighbours(c).all(|q| orig[q]))
        .collect();
    for c in 0..grid.len() {
        let kept = shrunk[c] || (orig[c] && grid.neighbours(c).any(|q| shrunk[q]));
        if orig[c] && !kept {
            state[c] = NEUTRAL;
        }
    }
}

/// Step 3: differing cells grow through neutral cells (never matching ones), then shrink back,
/// keeping every originally differing cell. The grow distance scales with the overlap.
fn close_differences(grid: &Grid, state: &[u8]) -> Vec<bool> {
    let reach = ((grid.cols.max(grid.rows) as f64 * 0.05 + 0.5).floor() as i32).clamp(2, 12);
    let mut set: Vec<bool> = state.iter().map(|&s| s == DIFF).collect();
    for _ in 0..reach {
        set = (0..grid.len())
            .map(|c| set[c] || (state[c] != MATCH && grid.neighbours(c).any(|q| set[q])))
            .collect();
    }
    for _ in 0..reach {
        set = (0..grid.len())
            .map(|c| set[c] && (state[c] == DIFF || grid.neighbours(c).all(|q| set[q])))
            .collect();
    }
    set
}

/// Step 4a: 8-connected groups of cells in `set`. Returns each cell's blob id (0 = none).
fn find_blobs(grid: &Grid, set: &[bool]) -> (Vec<i32>, Vec<Blob>) {
    let mut cell_blob = vec![0i32; grid.len()];
    let mut blobs = Vec::new();
    let mut stack = Vec::new();
    for start in 0..grid.len() {
        if !set[start] || cell_blob[start] != 0 {
            continue;
        }
        let id = blobs.len() as i32 + 1;
        let mut blob = Blob {
            id,
            cells: 0,
            x0: grid.cols,
            y0: grid.rows,
            x1: 0,
            y1: 0,
        };
        cell_blob[start] = id;
        stack.push(start);
        while let Some(c) = stack.pop() {
            let (cx, cy) = (c as i32 % grid.cols, c as i32 / grid.cols);
            blob.cells += 1;
            blob.x0 = blob.x0.min(cx);
            blob.x1 = blob.x1.max(cx);
            blob.y0 = blob.y0.min(cy);
            blob.y1 = blob.y1.max(cy);
            for yy in (cy - 1).max(0)..=(cy + 1).min(grid.rows - 1) {
                for xx in (cx - 1).max(0)..=(cx + 1).min(grid.cols - 1) {
                    let q = (yy * grid.cols + xx) as usize;
                    if set[q] && cell_blob[q] == 0 {
                        cell_blob[q] = id;
                        stack.push(q);
                    }
                }
            }
        }
        blobs.push(blob);
    }
    (cell_blob, blobs)
}

/// Edge strength between neighbouring rows or columns, in either image, over the overlap.
struct Edges<'a> {
    a: &'a Level,
    b: &'a Level,
    ov: &'a Overlap,
}

impl Edges<'_> {
    fn lightness(&self, px: i32, py: i32) -> (i32, i32) {
        let Overlap {
            x0, y0, sdx, sdy, ..
        } = *self.ov;
        let qa = self.a.ql[((y0 + py) * self.a.w + x0 + px) as usize] as i32;
        let qb = self.b.ql[((y0 + py - sdy) * self.b.w + x0 + px - sdx) as usize] as i32;
        (qa, qb)
    }
    /// Mean step between pixel rows `py - 1` and `py` (or columns, when `vertical_edge`),
    /// over positions `p0..p1` along the edge.
    fn strength(&self, at: i32, p0: i32, p1: i32, vertical_edge: bool) -> f64 {
        let mut sum = 0i64;
        for p in p0..p1 {
            let (here, before) = if vertical_edge {
                ((at, p), (at - 1, p))
            } else {
                ((p, at), (p, at - 1))
            };
            let (a1, b1) = self.lightness(here.0, here.1);
            let (a0, b0) = self.lightness(before.0, before.1);
            sum += (a1 - a0).abs().max((b1 - b0).abs()) as i64;
        }
        sum as f64 / (p1 - p0).max(1) as f64
    }
    /// Move an edge at `pos` (limit `lim`) to the strongest border within two cells, or to the
    /// overlap's own edge when that close to it.
    fn snap(&self, pos: i32, lim: i32, span: (i32, i32), vertical_edge: bool, cell: i32) -> i32 {
        let reach = 2 * cell;
        if pos <= reach {
            return 0;
        }
        if pos >= lim - reach {
            return lim;
        }
        let (mut best, mut best_strength) = (pos, EDGE_MIN);
        for p in (pos - reach).max(1)..=(pos + reach).min(lim - 1) {
            let s = self.strength(p, span.0, span.1, vertical_edge);
            if s > best_strength {
                best_strength = s;
                best = p;
            }
        }
        best
    }
}

/// Step 4b: a blob's box, snapped to nearby borders and stretched to the overlap's edge across
/// a small blank margin (a toolbar's padding, not open space).
fn to_section(grid: &Grid, state: &[u8], edges: &Edges, bl: &Blob) -> Option<Section> {
    let (c, ow, oh) = (grid.size, edges.ov.ow, edges.ov.oh);
    let (mut x0, mut y0) = (bl.x0 * c, bl.y0 * c);
    let (mut x1, mut y1) = (ow.min((bl.x1 + 1) * c), oh.min((bl.y1 + 1) * c));
    y0 = edges.snap(y0, oh, (x0, x1), false, c);
    y1 = edges.snap(y1, oh, (x0, x1), false, c);
    x0 = edges.snap(x0, ow, (y0, y1), true, c);
    x1 = edges.snap(x1, ow, (y0, y1), true, c);

    let blank = |cx0: i32, cy0: i32, cx1: i32, cy1: i32| {
        (cy0..=cy1).all(|cy| (cx0..=cx1).all(|cx| state[(cy * grid.cols + cx) as usize] != MATCH))
    };
    let (cx0, cy0) = (x0 / c, y0 / c);
    let (cx1, cy1) = (cx0.max((x1 + c - 1) / c - 1), cy0.max((y1 + c - 1) / c - 1));
    let (w, h) = ((x1 - x0) as f64, (y1 - y0) as f64);
    if x0 > 0 && x0 as f64 <= w * 0.2 && blank(0, cy0, cx0, cy1) {
        x0 = 0;
    }
    if x1 < ow && (ow - x1) as f64 <= w * 0.2 && blank(cx1, cy0, grid.cols - 1, cy1) {
        x1 = ow;
    }
    if y0 > 0 && y0 as f64 <= h * 0.2 && blank(cx0, 0, cx1, cy0) {
        y0 = 0;
    }
    if y1 < oh && (oh - y1) as f64 <= h * 0.2 && blank(cx0, cy1, cx1, grid.rows - 1) {
        y1 = oh;
    }
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let fill = bl.cells as f64 / ((bl.x1 - bl.x0 + 1) * (bl.y1 - bl.y0 + 1)) as f64;
    Some(Section {
        blobs: vec![bl.id],
        rect: fill >= 0.55,
        x0,
        y0,
        x1,
        y1,
    })
}

/// Step 5: merge a section into another when at least 75% of it lies inside the other, grown
/// by the piece's own thickness (so a sliver touching a section's side counts as inside).
fn merge_contained(sections: &mut Vec<Section>) {
    let inside = |p: &Section, q: &Section| {
        let m = (p.x1 - p.x0).min(p.y1 - p.y0);
        let ix = (p.x1.min(q.x1 + m) - p.x0.max(q.x0 - m)).max(0);
        let iy = (p.y1.min(q.y1 + m) - p.y0.max(q.y0 - m)).max(0);
        (ix * iy) as f64 >= 0.75 * p.area() as f64
    };
    'restart: loop {
        for i in 0..sections.len() {
            for j in 0..sections.len() {
                if i == j || !inside(&sections[i], &sections[j]) {
                    continue;
                }
                let (p, q) = (&sections[i], &sections[j]);
                let merged = Section {
                    blobs: p.blobs.iter().chain(&q.blobs).copied().collect(),
                    rect: p.rect || q.rect,
                    x0: p.x0.min(q.x0),
                    y0: p.y0.min(q.y0),
                    x1: p.x1.max(q.x1),
                    y1: p.y1.max(q.y1),
                };
                sections[j] = merged;
                sections.remove(i);
                continue 'restart;
            }
        }
        return;
    }
}

/// Write the label map and the region list: rectangles fill their box, blob sections their
/// cells; a pixel belongs to the first (largest) section that claims it.
fn rasterise(
    grid: &Grid,
    ov: &Overlap,
    sections: &[Section],
    cell_blob: &[i32],
    labels: &mut Vec<i32>,
    regions: &mut Vec<f64>,
) {
    let (ow, oh) = (ov.ow, ov.oh);
    labels.clear();
    labels.resize((ow * oh) as usize, 0);
    regions.clear();
    for (k, sec) in sections.iter().enumerate() {
        let label = k as i32 + 1;
        let (mut n, mut x0, mut y0, mut x1, mut y1) = (0i64, ow, oh, 0, 0);
        for py in sec.y0..sec.y1 {
            for px in sec.x0..sec.x1 {
                let o = (py * ow + px) as usize;
                if labels[o] != 0 {
                    continue;
                }
                let blob = cell_blob[((py / grid.size) * grid.cols + px / grid.size) as usize];
                if !sec.rect && !sec.blobs.contains(&blob) {
                    continue;
                }
                labels[o] = label;
                n += 1;
                x0 = x0.min(px);
                x1 = x1.max(px);
                y0 = y0.min(py);
                y1 = y1.max(py);
            }
        }
        if n > 0 {
            let rect = if sec.rect { 1.0 } else { 0.0 };
            regions.extend([
                label as f64,
                n as f64,
                x0 as f64,
                y0 as f64,
                x1 as f64,
                y1 as f64,
                rect,
            ]);
        }
    }
}

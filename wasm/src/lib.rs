//! Seam alignment kernels, compiled to WebAssembly.
//!
//! Every image's pyramid lives in this module's memory. JS calls one export per user-level
//! operation (prepare an image, run a whole search, find a seam, compare an overlap), so a
//! single user action never bounces between JS and WebAssembly in a loop.
//!
//! The maths mirrors the description at the top of align.js: OKLab, lightness normalised by
//! local contrast, texture weights, score Σ w·(2s − 1 − BIAS) per cell, best contiguous band.

use std::collections::HashMap;

const SIG: f32 = 0.05;
const HP_SCALE: f32 = 40.0;
const HP_SIG: f32 = 0.6;
const KH: f32 = 1.0 / (HP_SCALE * HP_SCALE * HP_SIG * HP_SIG);
const KC: f32 = 1.0 / (255.0 * 255.0 * SIG * SIG);
const W_MIN: u8 = 25;
const MAX_SAMPLES: usize = 40000;
// Samples per image: the coarse scan only shortlists candidates and refinement only picks
// between neighbouring offsets, so both use a subset; final scores (match or not) use all.
const COARSE_SAMPLES: usize = 2500;
const REFINE_SAMPLES: usize = 8000;
const BUDGET: f64 = 1.2e8;
const BIAS: f32 = 0.35;
const ABS_L: f32 = 0.35;
const ABS_C2: f32 = 0.08 * 0.08;

/// Per pixel, one packed word: detail (hp, i8) | chroma a (i8) << 8 | chroma b (i8) << 16 |
/// texture weight (u8) << 24. One load per pixel and image in the hot loops instead of five.
/// hp = -128 (never produced by quantising) marks a transparent pixel.
const INVALID: u8 = 0x80;

/// Sample positions in raster order, with `row[y]` = index of the first sample on row y or
/// below, so a scan only walks the samples inside the overlap's rows.
struct Samples {
    sx: Vec<i32>,
    sy: Vec<i32>,
    row: Vec<u32>,
}
impl Samples {
    fn new(sx: Vec<i32>, sy: Vec<i32>, h: i32) -> Samples {
        let mut row = vec![0u32; h as usize + 1];
        let mut k = 0usize;
        for y in 0..=h {
            while k < sy.len() && sy[k] < y {
                k += 1;
            }
            row[y as usize] = k as u32;
        }
        Samples { sx, sy, row }
    }
    #[inline]
    fn rows(&self, y0: i32, y1: i32, h: i32) -> std::ops::Range<usize> {
        let a = self.row[y0.clamp(0, h) as usize] as usize;
        let b = self.row[y1.clamp(0, h) as usize] as usize;
        a..b.max(a)
    }
    fn len(&self) -> usize {
        self.sx.len()
    }
}

struct Level {
    w: i32,
    h: i32,
    px: Vec<u32>,
    ql: Vec<u8>,
    smp: Samples,
    cs: i32,
    cols: i32,
    rows: i32,
    sum_w: f64,
}

struct Pyr {
    w: i32,
    h: i32,
    levels: Vec<Level>,
}

static mut IMAGES: Vec<Option<Pyr>> = Vec::new();
static mut FLAGS: Vec<u8> = Vec::new();

#[allow(static_mut_refs)]
fn images() -> &'static mut Vec<Option<Pyr>> {
    unsafe { &mut IMAGES }
}
fn pyr(h: i32) -> &'static Pyr {
    images()[h as usize].as_ref().expect("image not prepared")
}

/// JS Math.round: halves round towards +infinity.
#[inline]
fn js_round(x: f64) -> i32 {
    (x + 0.5).floor() as i32
}

// ---------------------------------------------------------------- memory for JS

#[no_mangle]
pub extern "C" fn alloc(n: usize) -> *mut u8 {
    let mut v: Vec<u8> = Vec::with_capacity(n);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

#[no_mangle]
pub unsafe extern "C" fn dealloc(p: *mut u8, n: usize) {
    drop(Vec::from_raw_parts(p, 0, n));
}

// ---------------------------------------------------------------- preparation

/// Cube root for positive inputs: bit-level estimate, then two Newton steps.
#[inline]
fn cbrt(x: f32) -> f32 {
    if x <= 0.0 {
        return 0.0;
    }
    let mut y = f32::from_bits(x.to_bits() / 3 + 709_921_077);
    y = y - (y * y * y - x) / (3.0 * y * y);
    y = y - (y * y * y - x) / (3.0 * y * y);
    y
}

/// Box blur of radius r (clamped edges) from `src` into `out`, using `tmp` as the horizontal
/// pass. Buffers are reused between calls so large images do not keep mapping fresh memory.
fn blur_into(src: &[f32], w: usize, h: usize, r: usize, tmp: &mut Vec<f32>, out: &mut Vec<f32>) {
    tmp.resize(w * h, 0.0);
    out.resize(w * h, 0.0);
    let inv = 1.0 / (2 * r + 1) as f32;
    let ri = r as isize;
    for y in 0..h {
        let o = y * w;
        let row = &src[o..o + w];
        let trow = &mut tmp[o..o + w];
        let mut acc = 0f32;
        for x in -ri..=ri {
            acc += row[x.clamp(0, w as isize - 1) as usize];
        }
        for x in 0..w {
            trow[x] = acc * inv;
            acc += row[(x + r + 1).min(w - 1)] - row[(x as isize - ri).max(0) as usize];
        }
    }
    // Vertical pass, row by row so memory is read sequentially.
    let mut acc = vec![0f32; w];
    for y in -ri..=ri {
        let yy = y.clamp(0, h as isize - 1) as usize;
        for (a, v) in acc.iter_mut().zip(&tmp[yy * w..yy * w + w]) {
            *a += v;
        }
    }
    for y in 0..h {
        let o = y * w;
        for (d, a) in out[o..o + w].iter_mut().zip(&acc) {
            *d = a * inv;
        }
        let (add, sub) = ((y + r + 1).min(h - 1) * w, (y as isize - ri).max(0) as usize * w);
        for x in 0..w {
            acc[x] += tmp[add + x] - tmp[sub + x];
        }
    }
}

/// Scratch buffers for building levels, kept for the module's lifetime.
#[derive(Default)]
struct Work {
    tmp: Vec<f32>,
    lb: Vec<f32>,
    ab: Vec<f32>,
    bb: Vec<f32>,
    lm: Vec<f32>,
    l2: Vec<f32>,
    l2m: Vec<f32>,
}
static mut WORK: Option<Work> = None;
#[allow(static_mut_refs)]
fn work() -> &'static mut Work {
    unsafe { WORK.get_or_insert_with(Work::default) }
}

#[inline]
fn q8(v: f32) -> i8 {
    (v + 0.5).floor().clamp(-127.0, 127.0) as i32 as i8
}

const G: f32 = 255.0 / 0.06;

fn make_level(w: usize, h: usize, l: &[f32], a: &[f32], b: &[f32], v: &[u8]) -> Level {
    let n = w * h;
    let wk = work();
    blur_into(l, w, h, 1, &mut wk.tmp, &mut wk.lb);
    blur_into(a, w, h, 1, &mut wk.tmp, &mut wk.ab);
    blur_into(b, w, h, 1, &mut wk.tmp, &mut wk.bb);
    blur_into(l, w, h, 6, &mut wk.tmp, &mut wk.lm);
    wk.l2.clear();
    wk.l2.extend(wk.lb[..n].iter().map(|x| x * x));
    blur_into(&wk.l2, w, h, 6, &mut wk.tmp, &mut wk.l2m);
    let (lb, ab, bb, lm, l2m) = (&wk.lb[..n], &wk.ab[..n], &wk.bb[..n], &wk.lm[..n], &wk.l2m[..n]);
    let mut px = vec![0u32; n];
    let mut ql = vec![0u8; n];
    let mut wt = vec![0u8; n];
    // Branch-free, row by row, so the compiler can vectorise it. Neighbours for the gradient
    // come from the rows above and below (clamped at the image edge).
    for y in 0..h {
        let o = y * w;
        let (up, dn) = (y.saturating_sub(1) * w, (y + 1).min(h - 1) * w);
        let (lbr, lbu, lbd) = (&lb[o..o + w], &lb[up..up + w], &lb[dn..dn + w]);
        let (abr, bbr, lmr, l2r, vr) = (&ab[o..o + w], &bb[o..o + w], &lm[o..o + w], &l2m[o..o + w], &v[o..o + w]);
        let (pxr, qlr, wtr) = (&mut px[o..o + w], &mut ql[o..o + w], &mut wt[o..o + w]);
        // Interior pixels four at a time; x = 0 and the tail stay scalar.
        #[cfg(target_arch = "wasm32")]
        let done = unsafe { simd::level_row(lbr, lbu, lbd, abr, bbr, lmr, l2r, vr, pxr, qlr, wtr) };
        #[cfg(not(target_arch = "wasm32"))]
        let done = 1usize..1usize;
        for x in (0..w).filter(|x| !done.contains(x)) {
            let sd = (l2r[x] - lmr[x] * lmr[x]).max(0.0).sqrt();
            let hp = q8((lbr[x] - lmr[x]) / (sd + 0.03) * HP_SCALE) as u8 as u32;
            let qa = q8(abr[x] * 255.0) as u8 as u32;
            let qb = q8(bbr[x] * 255.0) as u8 as u32;
            qlr[x] = (lbr[x] * 255.0 + 0.5).floor().clamp(0.0, 255.0) as u8;
            let (xl, xr) = (x.saturating_sub(1), (x + 1).min(w - 1));
            let gx = lbr[xr] - lbr[xl];
            let gy = lbd[x] - lbu[x];
            let g = ((gx * gx + gy * gy).sqrt() * G + 0.5).floor().min(255.0) as u8;
            let ok = vr[x] != 0;
            let wv = if ok { g } else { 0 };
            wtr[x] = wv;
            pxr[x] = (if ok { hp } else { INVALID as u32 }) | qa << 8 | qb << 16 | (wv as u32) << 24;
        }
    }
    let count = wt.iter().filter(|&&g| g > W_MIN).count();
    // Same deterministic subsampling as the JS version.
    let take = count.min(MAX_SAMPLES);
    let mut sx = Vec::with_capacity(take);
    let mut sy = Vec::with_capacity(take);
    let step = count as f64 / (take.max(1)) as f64;
    let (mut seen, mut next) = (0f64, 0f64);
    for i in 0..n {
        if sx.len() >= take {
            break;
        }
        if wt[i] <= W_MIN {
            continue;
        }
        if seen >= next {
            sx.push((i % w) as i32);
            sy.push((i / w) as i32);
            next += step;
        }
        seen += 1.0;
    }
    // Cells sized for about a thousand per image: enough resolution for the band, few enough
    // that clearing and summing them stays cheap next to the sample comparisons.
    let cs = (((w * h) as f64 / 1000.0).sqrt().log2().ceil() as i32).max(1);
    let cols = ((w as i32) >> cs) + 1;
    let rows = ((h as i32) >> cs) + 1;
    let mut sum_w = 0f64;
    for k in 0..sx.len() {
        sum_w += wt[sy[k] as usize * w + sx[k] as usize] as f64 / 255.0;
    }
    let smp = Samples::new(sx, sy, h as i32);
    Level { w: w as i32, h: h as i32, px, ql, smp, cs, cols, rows, sum_w }
}

fn down(w: usize, h: usize, l: &[f32], a: &[f32], b: &[f32], v: &[u8]) -> (usize, usize, Vec<f32>, Vec<f32>, Vec<f32>, Vec<u8>) {
    let w2 = (w >> 1).max(1);
    let h2 = (h >> 1).max(1);
    let n = w2 * h2;
    let (mut l2, mut a2, mut b2, mut v2) = (vec![0f32; n], vec![0f32; n], vec![0f32; n], vec![0u8; n]);
    for y in 0..h2 {
        let ya = 2 * y;
        let yb = (ya + 1).min(h - 1);
        for x in 0..w2 {
            let xa = 2 * x;
            let xb = (xa + 1).min(w - 1);
            let (i00, i01, i10, i11) = (ya * w + xa, ya * w + xb, yb * w + xa, yb * w + xb);
            let o = y * w2 + x;
            l2[o] = (l[i00] + l[i01] + l[i10] + l[i11]) / 4.0;
            a2[o] = (a[i00] + a[i01] + a[i10] + a[i11]) / 4.0;
            b2[o] = (b[i00] + b[i01] + b[i10] + b[i11]) / 4.0;
            v2[o] = if v[i00] + v[i01] + v[i10] + v[i11] >= 2 { 1 } else { 0 };
        }
    }
    (w2, h2, l2, a2, b2, v2)
}

/// Build the pyramid from RGBA pixels. Returns a handle for later calls.
#[no_mangle]
pub unsafe extern "C" fn prepare(rgba: *const u8, w: i32, h: i32) -> i32 {
    let (w, h) = (w as usize, h as usize);
    let n = w * h;
    let px = std::slice::from_raw_parts(rgba, n * 4);
    let mut lin = [0f32; 256];
    for (i, v) in lin.iter_mut().enumerate() {
        let c = i as f32 / 255.0;
        *v = if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) };
    }
    let (mut l, mut a, mut b, mut v) = (vec![0f32; n], vec![0f32; n], vec![0f32; n], vec![0u8; n]);
    #[cfg(target_arch = "wasm32")]
    let start = simd::oklab(px, &lin, &mut l, &mut a, &mut b, &mut v);
    #[cfg(not(target_arch = "wasm32"))]
    let start = 0usize;
    for i in start..n {
        let p = i * 4;
        let (r, g, bb) = (lin[px[p] as usize], lin[px[p + 1] as usize], lin[px[p + 2] as usize]);
        let lc = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * bb);
        let mc = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * bb);
        let sc = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * bb);
        l[i] = 0.2104542553 * lc + 0.7936177850 * mc - 0.0040720468 * sc;
        a[i] = 1.9779984951 * lc - 2.4285922050 * mc + 0.4505937099 * sc;
        b[i] = 0.0259040371 * lc + 0.7827717662 * mc - 0.8086757660 * sc;
        v[i] = if px[p + 3] >= 128 { 1 } else { 0 };
    }
    let mut levels = vec![make_level(w, h, &l, &a, &b, &v)];
    let (mut cw, mut ch) = (w, h);
    while cw.max(ch) > 32 && cw.min(ch) > 8 {
        let d = down(cw, ch, &l, &a, &b, &v);
        cw = d.0;
        ch = d.1;
        l = d.2;
        a = d.3;
        b = d.4;
        v = d.5;
        levels.push(make_level(cw, ch, &l, &a, &b, &v));
    }
    let imgs = images();
    let pyr = Some(Pyr { w: w as i32, h: h as i32, levels });
    if let Some(slot) = imgs.iter().position(|s| s.is_none()) {
        imgs[slot] = pyr;
        slot as i32
    } else {
        imgs.push(pyr);
        (imgs.len() - 1) as i32
    }
}

#[no_mangle]
pub extern "C" fn forget(h: i32) {
    if let Some(slot) = images().get_mut(h as usize) {
        *slot = None;
    }
}

/// Facts about a level, for JS: [w, h, levelCount, sumW, qlPtr, fullW, fullH].
#[no_mangle]
pub unsafe extern "C" fn level_info(h: i32, k: i32, out: *mut f64) {
    let p = pyr(h);
    let l = &p.levels[k as usize];
    let o = std::slice::from_raw_parts_mut(out, 7);
    o[0] = l.w as f64;
    o[1] = l.h as f64;
    o[2] = p.levels.len() as f64;
    o[3] = l.sum_w;
    o[4] = l.ql.as_ptr() as usize as f64;
    o[5] = p.w as f64;
    o[6] = p.h as f64;
}

// ---------------------------------------------------------------- scoring

#[inline(always)]
fn valid(p: u32) -> bool {
    p as u8 != INVALID
}
#[inline(always)]
fn lane(p: u32, k: u32) -> i32 {
    (p >> (8 * k)) as u8 as i8 as i32
}
/// Pixel match s and texture weight for two packed pixels.
#[inline(always)]
fn score(p: u32, q: u32) -> (f32, f32) {
    let dh = lane(p, 0) - lane(q, 0);
    let da = lane(p, 1) - lane(q, 1);
    let db = lane(p, 2) - lane(q, 2);
    let s = 1.0 / (1.0 + (dh * dh) as f32 * KH + (da * da + db * db) as f32 * KC);
    let wt = (p >> 24).max(q >> 24) as f32 * (1.0 / 255.0);
    (s, wt)
}

#[derive(Clone, Copy)]
struct Eval {
    dx: i32,
    dy: i32,
    s: f64,
    t: f64,
    all_t: f64,
    bx: [i32; 4],
}

/// Reusable per-level scratch: cell sums and band rows.
struct Scratch {
    cell_s: Vec<f32>,
    cell_t: Vec<f32>,
    band: Vec<f64>,
    band_t: Vec<f64>,
}
impl Scratch {
    fn for_level(a: &Level) -> Scratch {
        let n = (a.cols * a.rows) as usize;
        let m = (a.cols + a.rows) as usize + 2;
        Scratch { cell_s: vec![0.0; n], cell_t: vec![0.0; n], band: vec![0.0; m], band_t: vec![0.0; m] }
    }
}

fn overlap_area(a: &Level, b: &Level, dx: i32, dy: i32) -> i64 {
    let ow = a.w.min(dx + b.w) - dx.max(0);
    let oh = a.h.min(dy + b.h) - dy.max(0);
    if ow > 0 && oh > 0 {
        ow as i64 * oh as i64
    } else {
        0
    }
}

/// Score of B at (dx, dy) in A's coordinates using the given sample sets: contributions are
/// summed per cell, then the best contiguous band of cell rows or columns is the matched area.
fn eval_offset(a: &Level, b: &Level, sa: &Samples, sb: &Samples, dx: i32, dy: i32, sc: &mut Scratch) -> Eval {
    let (cs, cols) = (a.cs, a.cols);
    let (aw, ah, bw, bh) = (a.w, a.h, b.w, b.h);
    // Overlap in A's coordinates; only its cells can receive contributions.
    let (ox0, oy0, ox1, oy1) = (dx.max(0), dy.max(0), aw.min(dx + bw), ah.min(dy + bh));
    let (cx0, cy0, cx1, cy1) = (ox0 >> cs, oy0 >> cs, (ox1 - 1) >> cs, (oy1 - 1) >> cs);
    for cy in cy0..=cy1 {
        let o = (cy * cols) as usize;
        sc.cell_s[o + cx0 as usize..=o + cx1 as usize].fill(0.0);
        sc.cell_t[o + cx0 as usize..=o + cx1 as usize].fill(0.0);
    }
    let (apx, bpx) = (&a.px[..], &b.px[..]);
    let (cell_s, cell_t) = (&mut sc.cell_s[..], &mut sc.cell_t[..]);
    // Samples are in raster order, so consecutive ones mostly land in the same cell: sum in
    // registers and write a cell only when the cell changes (no store-to-load chain per sample).
    let (mut cur, mut acc_s, mut acc_t) = (usize::MAX, 0f32, 0f32);
    macro_rules! add {
        ($c:expr, $s:expr, $w:expr) => {{
            let c = $c;
            if c != cur {
                if cur != usize::MAX {
                    *cell_s.get_unchecked_mut(cur) += acc_s;
                    *cell_t.get_unchecked_mut(cur) += acc_t;
                }
                cur = c;
                acc_s = 0.0;
                acc_t = 0.0;
            }
            acc_s += $w * (2.0 * $s - 1.0 - BIAS);
            acc_t += $w;
        }};
    }
    unsafe {
        for k in sa.rows(oy0, oy1, ah) {
            let (x, y) = (*sa.sx.get_unchecked(k), *sa.sy.get_unchecked(k));
            if x < ox0 || x >= ox1 {
                continue;
            }
            let q = *bpx.get_unchecked(((y - dy) * bw + (x - dx)) as usize);
            if !valid(q) {
                continue;
            }
            let (s, wt) = score(*apx.get_unchecked((y * aw + x) as usize), q);
            add!(((y >> cs) * cols + (x >> cs)) as usize, s, wt);
        }
        for k in sb.rows(oy0 - dy, oy1 - dy, bh) {
            let (x, y) = (*sb.sx.get_unchecked(k), *sb.sy.get_unchecked(k));
            let ax = x + dx;
            if ax < ox0 || ax >= ox1 {
                continue;
            }
            let ay = y + dy;
            let p = *apx.get_unchecked((ay * aw + ax) as usize);
            if !valid(p) {
                continue;
            }
            let (s, wt) = score(p, *bpx.get_unchecked((y * bw + x) as usize));
            add!(((ay >> cs) * cols + (ax >> cs)) as usize, s, wt);
        }
        if cur != usize::MAX {
            *cell_s.get_unchecked_mut(cur) += acc_s;
            *cell_t.get_unchecked_mut(cur) += acc_t;
        }
    }
    blob(a, cx0, cy0, cx1, cy1, dx, dy, sc)
}

/// Best contiguous band of cell rows (and of columns) by maximum sum.
fn blob(a: &Level, cx0: i32, cy0: i32, cx1: i32, cy1: i32, dx: i32, dy: i32, sc: &mut Scratch) -> Eval {
    let (cs, cols) = (a.cs, a.cols);
    let (nr, nc) = ((cy1 - cy0 + 1) as usize, (cx1 - cx0 + 1) as usize);
    // Row and column totals in one pass over the overlap's cells.
    let (rs, rest) = sc.band.split_at_mut(nr);
    let (rt, cs_t) = sc.band_t.split_at_mut(nr);
    let (cs_s, _) = rest.split_at_mut(nc);
    let (ct, _) = cs_t.split_at_mut(nc);
    rs.fill(0.0); rt.fill(0.0); cs_s.fill(0.0); ct.fill(0.0);
    for r in 0..nr {
        let o = ((cy0 as usize + r) * cols as usize) + cx0 as usize;
        let (mut s, mut t) = (0f64, 0f64);
        for u in 0..nc {
            let (vs, vt) = (sc.cell_s[o + u] as f64, sc.cell_t[o + u] as f64);
            s += vs;
            t += vt;
            cs_s[u] += vs;
            ct[u] += vt;
        }
        rs[r] = s;
        rt[r] = t;
    }
    let all_t: f64 = rt.iter().sum();
    let mut best = f64::NEG_INFINITY;
    let (mut best_t, mut bx) = (0f64, [0i32; 4]);
    for vertical in [true, false] {
        let (vals, ts, n0) = if vertical { (&rs[..], &rt[..], cy0) } else { (&cs_s[..], &ct[..], cx0) };
        let (mut run, mut run_t, mut start) = (0f64, 0f64, 0usize);
        for t in 0..vals.len() {
            if run <= 0.0 {
                run = 0.0;
                run_t = 0.0;
                start = t;
            }
            run += vals[t];
            run_t += ts[t];
            if run > best {
                best = run;
                best_t = run_t;
                let (s0, s1) = (n0 + start as i32, n0 + t as i32);
                bx = if vertical {
                    [cx0 << cs, s0 << cs, a.w.min((cx1 + 1) << cs), a.h.min((s1 + 1) << cs)]
                } else {
                    [s0 << cs, cy0 << cs, a.w.min((s1 + 1) << cs), a.h.min((cy1 + 1) << cs)]
                };
            }
        }
    }
    Eval { dx, dy, s: if best > 0.0 { best } else { 0.0 }, t: best_t, all_t, bx }
}

fn eval_full(a: &Level, b: &Level, dx: i32, dy: i32, sc: &mut Scratch) -> Eval {
    eval_offset(a, b, &a.smp, &b.smp, dx, dy, sc)
}

#[derive(Clone, Copy, PartialEq)]
enum Constraint {
    Free,
    Row,
    Column,
}
fn allowed(c: Constraint, dx: i32, dy: i32) -> bool {
    !(c == Constraint::Row && dx < 1) && !(c == Constraint::Column && dy < 1)
}

struct Verdict {
    e: Eval,
    ratio: f64,
    share: f64,
    found: bool,
}
fn verdict(e: Eval, pa: &Pyr, pb: &Pyr, min_share: f64) -> Verdict {
    let ratio = if e.t > 0.0 { e.s / e.t + BIAS as f64 } else { 0.0 };
    let share = e.s / pa.levels[0].sum_w.min(pb.levels[0].sum_w).max(1.0);
    Verdict { e, ratio, share, found: share >= min_share && ratio > 0.6 }
}

/// Walk candidates from level k0 to full resolution: ±2 px on the first step, ±1 px after,
/// halving the survivors each level, scoring each offset once per level.
fn refine(pa: &Pyr, pb: &Pyr, k0: usize, cands: &[(i32, i32)], hint: Option<(f64, f64)>, c: Constraint) -> Option<Eval> {
    let mut list: Vec<(i32, i32, f64)> = cands.iter().map(|&(x, y)| (x, y, f64::NEG_INFINITY)).collect();
    for k in (0..k0).rev() {
        let (a, b) = (&pa.levels[k], &pb.levels[k]);
        let mut sc = Scratch::for_level(a);
        let (sa, sb) = (thin(a, REFINE_SAMPLES), thin(b, REFINE_SAMPLES));
        let win = if k == k0 - 1 { 2 } else { 1 };
        let mut memo: HashMap<(i32, i32), f64> = HashMap::new();
        let mut next: Vec<(i32, i32, f64)> = Vec::new();
        for &(lx, ly, _) in &list {
            let (cx, cy) = (lx * 2, ly * 2);
            let mut evals: Vec<(i32, i32, f64)> = Vec::new();
            let mut max = f64::NEG_INFINITY;
            for oy in -win..=win {
                for ox in -win..=win {
                    let (dx, dy) = (cx + ox, cy + oy);
                    if overlap_area(a, b, dx, dy) == 0 || !allowed(c, dx, dy) {
                        continue;
                    }
                    let s = *memo.entry((dx, dy)).or_insert_with(|| eval_offset(a, b, &sa, &sb, dx, dy, &mut sc).s);
                    evals.push((dx, dy, s));
                    if s > max {
                        max = s;
                    }
                }
            }
            if evals.is_empty() {
                continue;
            }
            let pick = match hint {
                Some((hx, hy)) if max > 0.0 => {
                    let (hx, hy) = (hx / (1 << k) as f64, hy / (1 << k) as f64);
                    let dist = |e: &(i32, i32, f64)| ((e.0 as f64 - hx).powi(2) + (e.1 as f64 - hy).powi(2)).sqrt();
                    let mut p: Option<(i32, i32, f64)> = None;
                    for e in evals.iter().filter(|e| e.2 >= 0.97 * max) {
                        if p.map_or(true, |q| dist(e) < dist(&q)) {
                            p = Some(*e);
                        }
                    }
                    p.unwrap()
                }
                _ => {
                    let mut p = evals[0];
                    for e in &evals[1..] {
                        if e.2 > p.2 {
                            p = *e;
                        }
                    }
                    p
                }
            };
            if !next.iter().any(|n| n.0 == pick.0 && n.1 == pick.1) {
                next.push(pick);
            }
        }
        next.sort_by(|p, q| q.2.partial_cmp(&p.2).unwrap_or(std::cmp::Ordering::Equal));
        let keep = if k == 0 { 1 } else { ((list.len() + 1) / 2).max(1) };
        next.truncate(keep);
        if next.is_empty() {
            return None;
        }
        list = next;
    }
    let (dx, dy, _) = list[0];
    let mut sc = Scratch::for_level(&pa.levels[0]);
    Some(eval_full(&pa.levels[0], &pb.levels[0], dx, dy, &mut sc))
}

struct Range {
    x0: i32,
    x1: i32,
    y0: i32,
    y1: i32,
}

/// Up to `n` evenly spread samples of a level.
fn thin(l: &Level, n: usize) -> Samples {
    let s = &l.smp;
    if s.len() <= n {
        return Samples::new(s.sx.clone(), s.sy.clone(), l.h);
    }
    let step = s.len() as f64 / n as f64;
    let idx = (0..n).map(|k| (k as f64 * step).floor() as usize);
    Samples::new(idx.clone().map(|i| s.sx[i]).collect(), idx.map(|i| s.sy[i]).collect(), l.h)
}

/// Exhaustive scan at the finest level whose cost fits the budget; up to 10 distinct candidates.
fn scan(pa: &Pyr, pb: &Pyr, n_lv: usize, range_of: &dyn Fn(&Level, &Level) -> Range) -> (usize, Vec<(i32, i32)>) {
    let mut c = n_lv - 1;
    for k in (0..n_lv).rev() {
        let r = range_of(&pa.levels[k], &pb.levels[k]);
        let offsets = ((r.x1 - r.x0 + 1) as f64) * ((r.y1 - r.y0 + 1) as f64);
        let samples = (pa.levels[k].smp.len().min(COARSE_SAMPLES) + pb.levels[k].smp.len().min(COARSE_SAMPLES)) as f64;
        if offsets * samples > BUDGET {
            break;
        }
        c = k;
    }
    let (a, b) = (&pa.levels[c], &pb.levels[c]);
    let (sa, sb) = (thin(a, COARSE_SAMPLES), thin(b, COARSE_SAMPLES));
    let r = range_of(a, b);
    let min_area = (0.03 * ((a.w * a.h).min(b.w * b.h)) as f64).max(4.0);
    let mut sc = Scratch::for_level(a);
    let mut cands: Vec<(i32, i32, f64)> = Vec::new();
    for dy in r.y0..=r.y1 {
        for dx in r.x0..=r.x1 {
            if (overlap_area(a, b, dx, dy) as f64) < min_area {
                continue;
            }
            let e = eval_offset(a, b, &sa, &sb, dx, dy, &mut sc);
            if e.s > 0.0 {
                cands.push((dx, dy, e.s));
            }
        }
    }
    cands.sort_by(|p, q| q.2.partial_cmp(&p.2).unwrap_or(std::cmp::Ordering::Equal));
    let mut picked: Vec<(i32, i32)> = Vec::new();
    for &(dx, dy, _) in &cands {
        if picked.len() >= 10 {
            break;
        }
        if picked.iter().all(|p| (p.0 - dx).abs() > 2 || (p.1 - dy).abs() > 2) {
            picked.push((dx, dy));
        }
    }
    (c, picked)
}

unsafe fn write_verdict(out: *mut f64, v: &Verdict) {
    let o = std::slice::from_raw_parts_mut(out, 12);
    o[0] = if v.found { 1.0 } else { 0.0 };
    o[1] = v.e.dx as f64;
    o[2] = v.e.dy as f64;
    o[3] = v.e.s;
    o[4] = v.ratio;
    o[5] = v.share;
    o[6] = if v.e.all_t > 0.0 { v.e.t / v.e.all_t } else { 0.0 };
    for k in 0..4 {
        o[7 + k] = v.e.bx[k] as f64;
    }
    o[11] = 1.0;
}
unsafe fn write_none(out: *mut f64, dx: f64, dy: f64) {
    let o = std::slice::from_raw_parts_mut(out, 12);
    o.iter_mut().for_each(|x| *x = 0.0);
    o[1] = dx;
    o[2] = dy;
}

/// Full search for B against A. constraint: 0 free, 1 row (B right of A), 2 column (B below A).
/// Writes [found, dx, dy, S, ratio, share, coverage, box x0, y0, x1, y1, hasBox] to out.
#[no_mangle]
pub unsafe extern "C" fn align_global(ha: i32, hb: i32, constraint: i32, out: *mut f64) {
    let (pa, pb) = (pyr(ha), pyr(hb));
    let n_lv = pa.levels.len().min(pb.levels.len());
    let c = match constraint {
        1 => Constraint::Row,
        2 => Constraint::Column,
        _ => Constraint::Free,
    };
    let full = move |a: &Level, b: &Level| Range {
        x0: if c == Constraint::Row { 1 } else { -(b.w - 1) },
        x1: a.w - 1,
        y0: if c == Constraint::Column { 1 } else { -(b.h - 1) },
        y1: a.h - 1,
    };
    // Scrolling captures barely drift sideways: chain modes first scan a narrow cross range,
    // which fits a finer level in the budget.
    let narrow = move |a: &Level, b: &Level| {
        let f = full(a, b);
        if c == Constraint::Column {
            let m = js_round(a.w as f64 * 0.06).max(2);
            Range { x0: -m, x1: m, ..f }
        } else {
            let m = js_round(a.h as f64 * 0.06).max(2);
            Range { y0: -m, y1: m, ..f }
        }
    };
    let mut passes: Vec<&dyn Fn(&Level, &Level) -> Range> = Vec::new();
    if c != Constraint::Free {
        passes.push(&narrow);
    }
    passes.push(&full);
    let mut best: Option<Eval> = None;
    for range_of in passes {
        let (lv, picked) = scan(pa, pb, n_lv, range_of);
        if !picked.is_empty() {
            if let Some(r) = refine(pa, pb, lv, &picked, None, c) {
                if best.map_or(true, |b| r.s > b.s) {
                    best = Some(r);
                }
            }
        }
        if let Some(b) = best {
            if verdict(b, pa, pb, 0.15).found {
                break;
            }
        }
    }
    match best {
        Some(b) => write_verdict(out, &verdict(b, pa, pb, 0.15)),
        None => write_none(out, 0.0, 0.0),
    }
}

fn local(pa: &Pyr, pb: &Pyr, hx: f64, hy: f64, radius: f64) -> Option<Verdict> {
    let n_lv = pa.levels.len().min(pb.levels.len());
    let k = (n_lv - 1).min(3);
    let (a, b) = (&pa.levels[k], &pb.levels[k]);
    let s = (1 << k) as f64;
    let (cx, cy) = (js_round(hx / s), js_round(hy / s));
    let r = ((radius / s).ceil() as i32).max(2);
    let mut sc = Scratch::for_level(a);
    let mut evals: Vec<(i32, i32, f64)> = Vec::new();
    let mut max = f64::NEG_INFINITY;
    for dy in cy - r..=cy + r {
        for dx in cx - r..=cx + r {
            if overlap_area(a, b, dx, dy) == 0 {
                continue;
            }
            let e = eval_full(a, b, dx, dy, &mut sc);
            evals.push((dx, dy, e.s));
            if e.s > max {
                max = e.s;
            }
        }
    }
    if evals.is_empty() || max <= 0.0 {
        return if radius < 600.0 { local(pa, pb, hx, hy, radius * 3.0) } else { None };
    }
    let (hxs, hys) = (hx / s, hy / s);
    let dist = |e: &(i32, i32, f64)| ((e.0 as f64 - hxs).powi(2) + (e.1 as f64 - hys).powi(2)).sqrt();
    let mut start: Option<(i32, i32, f64)> = None;
    for e in evals.iter().filter(|e| e.2 >= 0.9 * max) {
        if start.map_or(true, |q| dist(e) < dist(&q)) {
            start = Some(*e);
        }
    }
    let st = start.unwrap();
    let res = refine(pa, pb, k, &[(st.0, st.1)], Some((hx, hy)), Constraint::Free)?;
    let v = verdict(res, pa, pb, 0.05);
    if !v.found && radius < 600.0 {
        return local(pa, pb, hx, hy, radius * 3.0);
    }
    Some(v)
}

/// Search near a hint: the closest good match to where the person dropped B.
#[no_mangle]
pub unsafe extern "C" fn align_local(ha: i32, hb: i32, hx: f64, hy: f64, radius: f64, out: *mut f64) {
    match local(pyr(ha), pyr(hb), hx, hy, radius) {
        Some(v) => write_verdict(out, &v),
        None => write_none(out, hx, hy),
    }
}

/// Row (axis 0, vertical stacking) or column (axis 1) inside the box with the least difference,
/// preferring blank space; in A's full-resolution coordinates.
#[no_mangle]
pub extern "C" fn seam(ha: i32, hb: i32, dx: i32, dy: i32, axis: i32, b0: i32, b1: i32, b2: i32, b3: i32) -> i32 {
    let (a, b) = (&pyr(ha).levels[0], &pyr(hb).levels[0]);
    let (ox0, oy0) = (dx.max(0), dy.max(0));
    let (ox1, oy1) = (a.w.min(dx + b.w), a.h.min(dy + b.h));
    let vert = axis == 0;
    let mut lo = if vert { oy0.max(b1) } else { ox0.max(b0) };
    let mut hi = if vert { oy1.min(b3) } else { ox1.min(b2) };
    let span = hi - lo;
    if span <= 2 {
        return js_round((lo + hi) as f64 / 2.0);
    }
    lo += (span as f64 * 0.1).floor() as i32;
    hi -= (span as f64 * 0.1).floor() as i32;
    let mid = (lo + hi) as f64 / 2.0;
    let (mut best, mut best_cost) = (lo, f64::INFINITY);
    let (u0, u1) = if vert { (ox0, ox1) } else { (oy0, oy1) };
    for t in lo..hi {
        let mut cost = 0f64;
        for u in u0..u1 {
            let (x, y) = if vert { (u, t) } else { (t, u) };
            let i = (y * a.w + x) as usize;
            let j = ((y - dy) * b.w + (x - dx)) as usize;
            let (s, wt) = score(a.px[i], b.px[j]);
            cost += (wt * (1.0 - s) * 4.0 + wt * 0.5) as f64 + (a.ql[i] as i32 - b.ql[j] as i32).abs() as f64 / 255.0;
        }
        cost = cost / (u1 - u0) as f64 + (t as f64 - mid).abs() / (hi - lo + 1) as f64 * 0.02;
        if cost < best_cost {
            best_cost = cost;
            best = t;
        }
    }
    best
}

/// Per-pixel comparison of the overlap with B at (dx, dy) in A's full-res coordinates.
/// Flags: 1 differs, 2 textured and matching, 3 textured and unsure, 0 blank.
/// Writes [ok, lv, x0, y0, w, h, sdx, sdy, S, T, flagsPtr] to out.
#[no_mangle]
pub unsafe extern "C" fn diff_flags(ha: i32, hb: i32, dx: i32, dy: i32, out: *mut f64) {
    let o = std::slice::from_raw_parts_mut(out, 11);
    o.iter_mut().for_each(|x| *x = 0.0);
    let (pa, pb) = (pyr(ha), pyr(hb));
    let n_lv = pa.levels.len().min(pb.levels.len());
    let full_ow = pa.w.min(dx + pb.w) - dx.max(0);
    let full_oh = pa.h.min(dy + pb.h) - dy.max(0);
    if full_ow <= 0 || full_oh <= 0 {
        return;
    }
    // Half resolution at least: mild blur between captures mostly disappears there.
    let mut lv = 1.min(n_lv - 1);
    while lv < n_lv - 1 && (full_ow as f64 * full_oh as f64) / 4f64.powi(lv as i32) > 4e6 {
        lv += 1;
    }
    let (a, b) = (&pa.levels[lv], &pb.levels[lv]);
    let f = (1 << lv) as f64;
    let (sdx, sdy) = (js_round(dx as f64 / f), js_round(dy as f64 / f));
    let (x0, y0) = (sdx.max(0), sdy.max(0));
    let (x1, y1) = (a.w.min(sdx + b.w), a.h.min(sdy + b.h));
    let (ow, oh) = (x1 - x0, y1 - y0);
    if ow <= 0 || oh <= 0 {
        return;
    }
    let flags = &mut *std::ptr::addr_of_mut!(FLAGS);
    flags.clear();
    flags.resize((ow * oh) as usize, 0);
    const M: i32 = 7;
    let (mut s_sum, mut t_sum) = (0f64, 0f64);
    for y in y0..y1 {
        let by = y - sdy;
        if by < 0 || by >= b.h {
            continue;
        }
        for x in x0..x1 {
            let bx = x - sdx;
            if bx < 0 || bx >= b.w {
                continue;
            }
            let (i, j) = ((y * a.w + x) as usize, (by * b.w + bx) as usize);
            let (p, q) = (a.px[i], b.px[j]);
            if !valid(p) || !valid(q) {
                continue;
            }
            let (s, wt) = score(p, q);
            s_sum += (wt * (2.0 * s - 1.0)) as f64;
            t_sum += wt as f64;
            let dl = (a.ql[i] as f32 - b.ql[j] as f32) / 255.0;
            let ca = (lane(p, 1) - lane(q, 1)) as f32 / 255.0;
            let cb = (lane(p, 2) - lane(q, 2)) as f32 / 255.0;
            // Near an image border the local-contrast window is cut off: only absolute changes count.
            let inner = x >= M && y >= M && x < a.w - M && y < a.h - M && bx >= M && by >= M && bx < b.w - M && by < b.h - M;
            let o_ = ((y - y0) * ow + (x - x0)) as usize;
            if (inner && wt > 0.15 && s < 0.35) || dl.abs() > ABS_L || ca * ca + cb * cb > ABS_C2 {
                flags[o_] = 1;
            } else if inner && wt > 0.15 {
                flags[o_] = if s >= 0.6 { 2 } else { 3 };
            }
        }
    }
    o[0] = 1.0;
    o[1] = lv as f64;
    o[2] = x0 as f64;
    o[3] = y0 as f64;
    o[4] = ow as f64;
    o[5] = oh as f64;
    o[6] = sdx as f64;
    o[7] = sdy as f64;
    o[8] = s_sum;
    o[9] = t_sum;
    o[10] = flags.as_ptr() as usize as f64;
}

/// WebAssembly SIMD (4 lanes) versions of the two per-pixel loops of preparation.
#[cfg(target_arch = "wasm32")]
mod simd {
    use super::*;
    use core::arch::wasm32::*;

    #[inline(always)]
    unsafe fn ld(s: &[f32], i: usize) -> v128 {
        v128_load(s.as_ptr().add(i) as *const v128)
    }
    /// Lanes of i32 (already clamped) to bytes; the low 4 bytes of the result.
    #[inline(always)]
    unsafe fn bytes(v: v128) -> v128 {
        let h = i16x8_narrow_i32x4(v, v);
        u8x16_narrow_i16x8(h, h)
    }
    #[inline(always)]
    unsafe fn round_clamp(v: v128, lo: f32, hi: f32) -> v128 {
        let f = f32x4_floor(f32x4_add(v, f32x4_splat(0.5)));
        i32x4_trunc_sat_f32x4(f32x4_min(f32x4_max(f, f32x4_splat(lo)), f32x4_splat(hi)))
    }

    /// Same maths as the scalar loop in make_level, for x in 1..(last multiple of 4 that keeps
    /// x + 1 inside the row). Returns the range it handled.
    pub unsafe fn level_row(lbr: &[f32], lbu: &[f32], lbd: &[f32], abr: &[f32], bbr: &[f32], lmr: &[f32], l2r: &[f32],
                            vr: &[u8], pxr: &mut [u32], qlr: &mut [u8], wtr: &mut [u8]) -> std::ops::Range<usize> {
        let w = lbr.len();
        if w < 6 {
            return 1..1;
        }
        let end = 1 + (w - 2) / 4 * 4;
        let (hps, c255, g, eps) = (f32x4_splat(HP_SCALE), f32x4_splat(255.0), f32x4_splat(G), f32x4_splat(0.03));
        let (m8, inv) = (i32x4_splat(255), i32x4_splat(INVALID as i32));
        let mut x = 1;
        while x < end {
            let (lb, lm) = (ld(lbr, x), ld(lmr, x));
            let sd = f32x4_sqrt(f32x4_max(f32x4_sub(ld(l2r, x), f32x4_mul(lm, lm)), f32x4_splat(0.0)));
            let hp = round_clamp(f32x4_mul(f32x4_div(f32x4_sub(lb, lm), f32x4_add(sd, eps)), hps), -127.0, 127.0);
            let qa = round_clamp(f32x4_mul(ld(abr, x), c255), -127.0, 127.0);
            let qb = round_clamp(f32x4_mul(ld(bbr, x), c255), -127.0, 127.0);
            let ql = round_clamp(f32x4_mul(lb, c255), 0.0, 255.0);
            let gx = f32x4_sub(ld(lbr, x + 1), ld(lbr, x - 1));
            let gy = f32x4_sub(ld(lbd, x), ld(lbu, x));
            let gm = round_clamp(f32x4_mul(f32x4_sqrt(f32x4_add(f32x4_mul(gx, gx), f32x4_mul(gy, gy))), g), 0.0, 255.0);
            let vv = u32x4_extend_low_u16x8(u16x8_extend_low_u8x16(v128_load32_zero(vr.as_ptr().add(x) as *const u32)));
            let ok = i32x4_ne(vv, i32x4_splat(0));
            let wv = v128_and(gm, ok);
            let lane0 = v128_and(v128_bitselect(hp, inv, ok), m8);
            let p = v128_or(v128_or(lane0, i32x4_shl(v128_and(qa, m8), 8)), v128_or(i32x4_shl(v128_and(qb, m8), 16), i32x4_shl(wv, 24)));
            v128_store(pxr.as_mut_ptr().add(x) as *mut v128, p);
            v128_store32_lane::<0>(bytes(ql), qlr.as_mut_ptr().add(x) as *mut u32);
            v128_store32_lane::<0>(bytes(wv), wtr.as_mut_ptr().add(x) as *mut u32);
            x += 4;
        }
        1..end
    }

    /// Cube root, 4 lanes: bit-level estimate then two Newton steps (as the scalar cbrt).
    #[inline(always)]
    unsafe fn cbrt4(x: v128) -> v128 {
        let pos = f32x4_gt(x, f32x4_splat(0.0));
        let xs = f32x4_max(x, f32x4_splat(1e-30));
        // bits / 3 via float (an estimate is all Newton needs).
        let third = i32x4_trunc_sat_f32x4(f32x4_mul(f32x4_convert_u32x4(xs), f32x4_splat(1.0 / 3.0)));
        let mut y = i32x4_add(third, i32x4_splat(709_921_077));
        for _ in 0..3 {
            let y2 = f32x4_mul(y, y);
            y = f32x4_sub(y, f32x4_div(f32x4_sub(f32x4_mul(y2, y), xs), f32x4_mul(f32x4_splat(3.0), y2)));
        }
        v128_and(y, pos)
    }

    /// sRGB to OKLab for whole groups of 4 pixels; returns the first pixel left for scalar code.
    pub unsafe fn oklab(px: &[u8], lin: &[f32; 256], l: &mut [f32], a: &mut [f32], b: &mut [f32], v: &mut [u8]) -> usize {
        let n = l.len();
        let end = n / 4 * 4;
        let s = |c: f32| f32x4_splat(c);
        let mut i = 0;
        while i < end {
            let p = i * 4;
            let mut r = [0f32; 4];
            let mut g = [0f32; 4];
            let mut bb = [0f32; 4];
            for k in 0..4 {
                r[k] = lin[px[p + 4 * k] as usize];
                g[k] = lin[px[p + 4 * k + 1] as usize];
                bb[k] = lin[px[p + 4 * k + 2] as usize];
                v[i + k] = (px[p + 4 * k + 3] >= 128) as u8;
            }
            let (r, g, bb) = (v128_load(r.as_ptr() as *const v128), v128_load(g.as_ptr() as *const v128), v128_load(bb.as_ptr() as *const v128));
            let mix = |c0: f32, c1: f32, c2: f32| f32x4_add(f32x4_add(f32x4_mul(r, s(c0)), f32x4_mul(g, s(c1))), f32x4_mul(bb, s(c2)));
            let lc = cbrt4(mix(0.4122214708, 0.5363325363, 0.0514459929));
            let mc = cbrt4(mix(0.2119034982, 0.6806995451, 0.1073969566));
            let sc = cbrt4(mix(0.0883024619, 0.2817188376, 0.6299787005));
            let out = |c0: f32, c1: f32, c2: f32| f32x4_add(f32x4_add(f32x4_mul(lc, s(c0)), f32x4_mul(mc, s(c1))), f32x4_mul(sc, s(c2)));
            v128_store(l.as_mut_ptr().add(i) as *mut v128, out(0.2104542553, 0.7936177850, -0.0040720468));
            v128_store(a.as_mut_ptr().add(i) as *mut v128, out(1.9779984951, -2.4285922050, 0.4505937099));
            v128_store(b.as_mut_ptr().add(i) as *mut v128, out(0.0259040371, 0.7827717662, -0.8086757660));
            i += 4;
        }
        end
    }
}

// ---------------------------------------------------------------- sections

static mut LABELS: Vec<i32> = Vec::new();
static mut REGIONS: Vec<f64> = Vec::new();

struct Sec {
    blobs: Vec<i32>,
    rect: bool,
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
}

/// Group per-pixel differences into sections: whole parts of the overlap that differ.
///  1. Cells of ~8 px are matching (textured, similar), differing, or neutral (blank or unsure).
///  2. Thin lines of matching cells are dropped (opening), so only solid matching areas block.
///  3. Differing cells grow through neutral cells, never through matching ones, then shrink back
///     (a closing), so nearby differences merge into one blob without eating matched content.
///  4. Blob edges snap to the strongest straight edge nearby in either image; a blob that mostly
///     fills its box becomes that rectangle, reaching the overlap's edge across a small blank margin.
///  5. A section at least 75% inside another (grown by the piece's own thickness) merges into it.
/// Fills LABELS (ow × oh, 0 = none) and REGIONS (label, area, x0, y0, x1, y1, rect per region).
fn sections(a: &Level, b: &Level, sdx: i32, sdy: i32, x0: i32, y0: i32, ow: i32, oh: i32, flags: &[u8], lv: usize) {
    let c_ = ((8.0 / (1 << lv) as f64 + 0.5).floor() as i32).max(2);
    let (cw, ch) = ((ow + c_ - 1) / c_, (oh + c_ - 1) / c_);
    let nc = (cw * ch) as usize;
    let (mut nt, mut nm, mut nd) = (vec![0u32; nc], vec![0u32; nc], vec![0u32; nc]);
    for py in 0..oh {
        let crow = (py / c_) * cw;
        for px in 0..ow {
            let f = flags[(py * ow + px) as usize];
            if f == 0 {
                continue;
            }
            let c = (crow + px / c_) as usize;
            if f == 1 {
                nd[c] += 1;
            } else {
                nt[c] += 1;
                if f == 2 {
                    nm[c] += 1;
                }
            }
        }
    }
    const DIFF: u8 = 2;
    const MATCH: u8 = 1;
    let area = (c_ * c_) as f64;
    let mut st = vec![0u8; nc];
    for c in 0..nc {
        if nd[c] as f64 >= (0.08 * area).max(2.0) {
            st[c] = DIFF;
        } else if nd[c] == 0 && nt[c] as f64 >= 0.15 * area && nm[c] as f64 >= 0.6 * nt[c] as f64 {
            st[c] = MATCH;
        }
    }
    let nbs = |c: usize| -> [Option<usize>; 4] {
        let (cx, cy) = (c as i32 % cw, c as i32 / cw);
        [
            (cx > 0).then(|| c - 1),
            (cx < cw - 1).then(|| c + 1),
            (cy > 0).then(|| c - cw as usize),
            (cy < ch - 1).then(|| c + cw as usize),
        ]
    };
    // Opening of the matching set: shrink by one cell, grow back within the original.
    {
        let orig: Vec<u8> = st.iter().map(|&s| (s == MATCH) as u8).collect();
        let mut m = orig.clone();
        let shrunk = {
            let mut o = m.clone();
            for c in 0..nc {
                if m[c] == 1 && nbs(c).iter().any(|q| matches!(q, Some(q) if m[*q] == 0)) {
                    o[c] = 0;
                }
            }
            o
        };
        m = shrunk.clone();
        for c in 0..nc {
            if shrunk[c] == 0 && orig[c] == 1 && nbs(c).iter().any(|q| matches!(q, Some(q) if shrunk[*q] == 1)) {
                m[c] = 1;
            }
        }
        for c in 0..nc {
            if st[c] == MATCH && m[c] == 0 {
                st[c] = 0;
            }
        }
    }
    let r_ = ((cw.max(ch) as f64 * 0.05 + 0.5).floor() as i32).clamp(2, 12);
    let mut set: Vec<u8> = st.iter().map(|&s| (s == DIFF) as u8).collect();
    for _ in 0..r_ {
        let mut next = set.clone();
        for c in 0..nc {
            if set[c] == 1 || st[c] == MATCH {
                continue;
            }
            if nbs(c).iter().any(|q| matches!(q, Some(q) if set[*q] == 1)) {
                next[c] = 1;
            }
        }
        set = next;
    }
    for _ in 0..r_ {
        let mut next = set.clone();
        for c in 0..nc {
            if set[c] == 0 || st[c] == DIFF {
                continue;
            }
            if nbs(c).iter().any(|q| matches!(q, Some(q) if set[*q] == 0)) {
                next[c] = 0;
            }
        }
        set = next;
    }

    // Blobs (8-connected): (id, cells, bx0, by0, bx1, by1).
    let mut lab = vec![0i32; nc];
    let mut blobs: Vec<(i32, i32, i32, i32, i32, i32)> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    for c0 in 0..nc {
        if set[c0] == 0 || lab[c0] != 0 {
            continue;
        }
        let id = blobs.len() as i32 + 1;
        let (mut n, mut bx0, mut by0, mut bx1, mut by1) = (0, cw, ch, 0, 0);
        lab[c0] = id;
        stack.push(c0);
        while let Some(c) = stack.pop() {
            let (cx, cy) = (c as i32 % cw, c as i32 / cw);
            n += 1;
            bx0 = bx0.min(cx);
            bx1 = bx1.max(cx);
            by0 = by0.min(cy);
            by1 = by1.max(cy);
            for yy in (cy - 1).max(0)..=(cy + 1).min(ch - 1) {
                for xx in (cx - 1).max(0)..=(cx + 1).min(cw - 1) {
                    let q = (yy * cw + xx) as usize;
                    if set[q] == 1 && lab[q] == 0 {
                        lab[q] = id;
                        stack.push(q);
                    }
                }
            }
        }
        blobs.push((id, n, bx0, by0, bx1, by1));
    }

    // Edge strength between pixel rows py-1 and py (or columns), in either image, over a span.
    let qa = |px: i32, py: i32| a.ql[((y0 + py) * a.w + x0 + px) as usize] as i32;
    let qb = |px: i32, py: i32| b.ql[((y0 + py - sdy) * b.w + x0 + px - sdx) as usize] as i32;
    let row_edge = |py: i32, p0: i32, p1: i32| -> f64 {
        let mut e = 0i64;
        for px in p0..p1 {
            e += (qa(px, py) - qa(px, py - 1)).abs().max((qb(px, py) - qb(px, py - 1)).abs()) as i64;
        }
        e as f64 / (p1 - p0).max(1) as f64
    };
    let col_edge = |px: i32, p0: i32, p1: i32| -> f64 {
        let mut e = 0i64;
        for py in p0..p1 {
            e += (qa(px, py) - qa(px - 1, py)).abs().max((qb(px, py) - qb(px - 1, py)).abs()) as i64;
        }
        e as f64 / (p1 - p0).max(1) as f64
    };
    const EDGE_MIN: f64 = 6.0;
    let snap = |pos: i32, lim: i32, s0: i32, s1: i32, edge: &dyn Fn(i32, i32, i32) -> f64| -> i32 {
        let w = 2 * c_;
        if pos <= w {
            return 0;
        }
        if pos >= lim - w {
            return lim;
        }
        let (mut best, mut best_e) = (pos, EDGE_MIN);
        for p in (pos - w).max(1)..=(pos + w).min(lim - 1) {
            let e = edge(p, s0, s1);
            if e > best_e {
                best_e = e;
                best = p;
            }
        }
        best
    };
    let blank_strip = |cx0: i32, cy0: i32, cx1: i32, cy1: i32| -> bool {
        for cy in cy0..=cy1 {
            for cx in cx0..=cx1 {
                if st[(cy * cw + cx) as usize] == MATCH {
                    return false;
                }
            }
        }
        true
    };

    let mut secs: Vec<Sec> = Vec::new();
    for &(id, n, bx0, by0, bx1, by1) in &blobs {
        if n < 3 {
            continue;
        }
        let (mut rx0, mut ry0, mut rx1, mut ry1) = (bx0 * c_, by0 * c_, ow.min((bx1 + 1) * c_), oh.min((by1 + 1) * c_));
        ry0 = snap(ry0, oh, rx0, rx1, &row_edge);
        ry1 = snap(ry1, oh, rx0, rx1, &row_edge);
        rx0 = snap(rx0, ow, ry0, ry1, &col_edge);
        rx1 = snap(rx1, ow, ry0, ry1, &col_edge);
        let (cy0, cx0) = (ry0 / c_, rx0 / c_);
        let cy1 = cy0.max((ry1 + c_ - 1) / c_ - 1);
        let cx1 = cx0.max((rx1 + c_ - 1) / c_ - 1);
        let (w0, h0) = ((rx1 - rx0) as f64, (ry1 - ry0) as f64);
        if rx0 > 0 && rx0 as f64 <= w0 * 0.2 && blank_strip(0, cy0, cx0, cy1) {
            rx0 = 0;
        }
        if rx1 < ow && (ow - rx1) as f64 <= w0 * 0.2 && blank_strip(cx1, cy0, cw - 1, cy1) {
            rx1 = ow;
        }
        if ry0 > 0 && ry0 as f64 <= h0 * 0.2 && blank_strip(cx0, 0, cx1, cy0) {
            ry0 = 0;
        }
        if ry1 < oh && (oh - ry1) as f64 <= h0 * 0.2 && blank_strip(cx0, cy1, cx1, ch - 1) {
            ry1 = oh;
        }
        if rx1 <= rx0 || ry1 <= ry0 {
            continue;
        }
        let fill = n as f64 / ((bx1 - bx0 + 1) * (by1 - by0 + 1)) as f64;
        secs.push(Sec { blobs: vec![id], rect: fill >= 0.55, x0: rx0, y0: ry0, x1: rx1, y1: ry1 });
    }
    let area_of = |r: &Sec| ((r.x1 - r.x0) * (r.y1 - r.y0)) as f64;
    let inter = |p: &Sec, q: &Sec| {
        let m = (p.x1 - p.x0).min(p.y1 - p.y0);
        let ix = (p.x1.min(q.x1 + m) - p.x0.max(q.x0 - m)).max(0);
        let iy = (p.y1.min(q.y1 + m) - p.y0.max(q.y0 - m)).max(0);
        (ix * iy) as f64
    };
    'merge: loop {
        for i in 0..secs.len() {
            for j in 0..secs.len() {
                if i == j || inter(&secs[i], &secs[j]) < 0.75 * area_of(&secs[i]) {
                    continue;
                }
                let (p, q) = (&secs[i], &secs[j]);
                let mut blobs = p.blobs.clone();
                blobs.extend(&q.blobs);
                secs[j] = Sec { blobs, rect: p.rect || q.rect, x0: p.x0.min(q.x0), y0: p.y0.min(q.y0), x1: p.x1.max(q.x1), y1: p.y1.max(q.y1) };
                secs.remove(i);
                continue 'merge;
            }
        }
        break;
    }
    secs.sort_by(|p, q| ((q.x1 - q.x0) * (q.y1 - q.y0)).cmp(&((p.x1 - p.x0) * (p.y1 - p.y0))));
    secs.truncate(200);

    let labels = unsafe { &mut *std::ptr::addr_of_mut!(LABELS) };
    let regions = unsafe { &mut *std::ptr::addr_of_mut!(REGIONS) };
    labels.clear();
    labels.resize((ow * oh) as usize, 0);
    regions.clear();
    for (k, sc) in secs.iter().enumerate() {
        let label = k as i32 + 1;
        let (mut n, mut mx0, mut my0, mut mx1, mut my1) = (0i64, ow, oh, 0, 0);
        for py in sc.y0..sc.y1 {
            for px in sc.x0..sc.x1 {
                let o = (py * ow + px) as usize;
                if labels[o] != 0 {
                    continue;
                }
                if !sc.rect && !sc.blobs.contains(&lab[((py / c_) * cw + px / c_) as usize]) {
                    continue;
                }
                labels[o] = label;
                n += 1;
                mx0 = mx0.min(px);
                mx1 = mx1.max(px);
                my0 = my0.min(py);
                my1 = my1.max(py);
            }
        }
        if n > 0 {
            regions.extend([label as f64, n as f64, mx0 as f64, my0 as f64, mx1 as f64, my1 as f64, sc.rect as i32 as f64]);
        }
    }
}

/// Compare the overlap and group the differences into sections, in one call.
/// Writes [ok, lv, x0, y0, w, h, S, T, labelsPtr, regionsPtr, regionCount] to out.
#[no_mangle]
pub unsafe extern "C" fn diff_sections(ha: i32, hb: i32, dx: i32, dy: i32, out: *mut f64) {
    diff_flags(ha, hb, dx, dy, out);
    let o = std::slice::from_raw_parts_mut(out, 11);
    if o[0] != 1.0 {
        return;
    }
    let lv = o[1] as usize;
    let (x0, y0, ow, oh, sdx, sdy) = (o[2] as i32, o[3] as i32, o[4] as i32, o[5] as i32, o[6] as i32, o[7] as i32);
    let (s_sum, t_sum) = (o[8], o[9]);
    let (a, b) = (&pyr(ha).levels[lv], &pyr(hb).levels[lv]);
    let flags = &*std::ptr::addr_of!(FLAGS);
    sections(a, b, sdx, sdy, x0, y0, ow, oh, flags, lv);
    let (labels, regions) = (&*std::ptr::addr_of!(LABELS), &*std::ptr::addr_of!(REGIONS));
    o[6] = s_sum;
    o[7] = t_sum;
    o[8] = labels.as_ptr() as usize as f64;
    o[9] = regions.as_ptr() as usize as f64;
    o[10] = (regions.len() / 7) as f64;
}

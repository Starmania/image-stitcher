//! Image pyramids: per pixel, packed OKLab-derived features at every halving, plus the
//! texture samples and cell grid used for scoring offsets.

// The OKLab matrices are the reference values, kept verbatim.
#![allow(clippy::excessive_precision)]

use crate::math::{cbrt, q8};
use crate::params::{G, HP_SCALE, MAX_SAMPLES, W_MIN};
use crate::pixel::INVALID;

/// Sample positions in raster order, with `row[y]` = index of the first sample on row y or
/// below, so a scan only walks the samples inside the overlap's rows.
pub(crate) struct Samples {
    pub(crate) sx: Vec<i32>,
    pub(crate) sy: Vec<i32>,
    pub(crate) row: Vec<u32>,
}
impl Samples {
    pub(crate) fn new(sx: Vec<i32>, sy: Vec<i32>, h: i32) -> Samples {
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
    pub(crate) fn rows(&self, y0: i32, y1: i32, h: i32) -> std::ops::Range<usize> {
        let a = self.row[y0.clamp(0, h) as usize] as usize;
        let b = self.row[y1.clamp(0, h) as usize] as usize;
        a..b.max(a)
    }
    pub(crate) fn len(&self) -> usize {
        self.sx.len()
    }
}

/// One row of inputs for building a level: blurred lightness of this row and its
/// neighbours, blurred chroma, local mean and mean square of lightness, and validity.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub(crate) struct RowIn<'a> {
    pub(crate) lb: &'a [f32],
    pub(crate) lb_up: &'a [f32],
    pub(crate) lb_down: &'a [f32],
    pub(crate) a: &'a [f32],
    pub(crate) b: &'a [f32],
    pub(crate) lm: &'a [f32],
    pub(crate) l2m: &'a [f32],
    pub(crate) valid: &'a [u8],
}

/// One row of outputs: packed pixels, quantised lightness and texture weight.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub(crate) struct RowOut<'a> {
    pub(crate) px: &'a mut [u32],
    pub(crate) ql: &'a mut [u8],
    pub(crate) wt: &'a mut [u8],
}

pub(crate) struct Level {
    pub(crate) w: i32,
    pub(crate) h: i32,
    pub(crate) px: Vec<u32>,
    pub(crate) ql: Vec<u8>,
    pub(crate) smp: Samples,
    pub(crate) cs: i32,
    pub(crate) cols: i32,
    pub(crate) rows: i32,
    pub(crate) sum_w: f64,
}

pub(crate) struct Pyr {
    pub(crate) w: i32,
    pub(crate) h: i32,
    pub(crate) levels: Vec<Level>,
}

/// Box blur of radius r (clamped edges) from `src` into `out`, using `tmp` as the horizontal
/// pass. Buffers are reused between calls so large images do not keep mapping fresh memory.
pub(crate) fn blur_into(
    src: &[f32],
    w: usize,
    h: usize,
    r: usize,
    tmp: &mut Vec<f32>,
    out: &mut Vec<f32>,
) {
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
        let (add, sub) = (
            (y + r + 1).min(h - 1) * w,
            (y as isize - ri).max(0) as usize * w,
        );
        for x in 0..w {
            acc[x] += tmp[add + x] - tmp[sub + x];
        }
    }
}

/// Scratch buffers for building levels, kept for the module's lifetime.
#[derive(Default)]
pub(crate) struct Work {
    pub(crate) tmp: Vec<f32>,
    pub(crate) lb: Vec<f32>,
    pub(crate) ab: Vec<f32>,
    pub(crate) bb: Vec<f32>,
    pub(crate) lm: Vec<f32>,
    pub(crate) l2: Vec<f32>,
    pub(crate) l2m: Vec<f32>,
}
pub(crate) static mut WORK: Option<Work> = None;
#[allow(static_mut_refs)]
pub(crate) fn work() -> &'static mut Work {
    unsafe { WORK.get_or_insert_with(Work::default) }
}

pub(crate) fn make_level(w: usize, h: usize, l: &[f32], a: &[f32], b: &[f32], v: &[u8]) -> Level {
    let n = w * h;
    let wk = work();
    blur_into(l, w, h, 1, &mut wk.tmp, &mut wk.lb);
    blur_into(a, w, h, 1, &mut wk.tmp, &mut wk.ab);
    blur_into(b, w, h, 1, &mut wk.tmp, &mut wk.bb);
    blur_into(l, w, h, 6, &mut wk.tmp, &mut wk.lm);
    wk.l2.clear();
    wk.l2.extend(wk.lb[..n].iter().map(|x| x * x));
    blur_into(&wk.l2, w, h, 6, &mut wk.tmp, &mut wk.l2m);
    let (lb, ab, bb, lm, l2m) = (
        &wk.lb[..n],
        &wk.ab[..n],
        &wk.bb[..n],
        &wk.lm[..n],
        &wk.l2m[..n],
    );
    let mut px = vec![0u32; n];
    let mut ql = vec![0u8; n];
    let mut wt = vec![0u8; n];
    // Branch-free, row by row, so the compiler can vectorise it. Neighbours for the gradient
    // come from the rows above and below (clamped at the image edge).
    for y in 0..h {
        let o = y * w;
        let (up, dn) = (y.saturating_sub(1) * w, (y + 1).min(h - 1) * w);
        let (lbr, lbu, lbd) = (&lb[o..o + w], &lb[up..up + w], &lb[dn..dn + w]);
        let (abr, bbr, lmr, l2r, vr) = (
            &ab[o..o + w],
            &bb[o..o + w],
            &lm[o..o + w],
            &l2m[o..o + w],
            &v[o..o + w],
        );
        let (pxr, qlr, wtr) = (&mut px[o..o + w], &mut ql[o..o + w], &mut wt[o..o + w]);
        // Interior pixels four at a time; x = 0 and the tail stay scalar.
        #[cfg(target_arch = "wasm32")]
        let done = {
            let row = RowIn {
                lb: lbr,
                lb_up: lbu,
                lb_down: lbd,
                a: abr,
                b: bbr,
                lm: lmr,
                l2m: l2r,
                valid: vr,
            };
            // SAFETY: every slice of `row` and the outputs holds exactly w elements.
            unsafe {
                crate::simd::level_row(
                    &row,
                    RowOut {
                        px: pxr,
                        ql: qlr,
                        wt: wtr,
                    },
                )
            }
        };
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
            pxr[x] =
                (if ok { hp } else { INVALID as u32 }) | qa << 8 | qb << 16 | (wv as u32) << 24;
        }
    }
    let count = wt.iter().filter(|&&g| g > W_MIN).count();
    // Same deterministic subsampling as the JS version.
    let take = count.min(MAX_SAMPLES);
    let mut sx = Vec::with_capacity(take);
    let mut sy = Vec::with_capacity(take);
    let step = count as f64 / (take.max(1)) as f64;
    let (mut seen, mut next) = (0f64, 0f64);
    for (i, &g) in wt.iter().enumerate() {
        if sx.len() >= take {
            break;
        }
        if g <= W_MIN {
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
    Level {
        w: w as i32,
        h: h as i32,
        px,
        ql,
        smp,
        cs,
        cols,
        rows,
        sum_w,
    }
}

pub(crate) fn down(
    w: usize,
    h: usize,
    l: &[f32],
    a: &[f32],
    b: &[f32],
    v: &[u8],
) -> (usize, usize, Vec<f32>, Vec<f32>, Vec<f32>, Vec<u8>) {
    let w2 = (w >> 1).max(1);
    let h2 = (h >> 1).max(1);
    let n = w2 * h2;
    let (mut l2, mut a2, mut b2, mut v2) =
        (vec![0f32; n], vec![0f32; n], vec![0f32; n], vec![0u8; n]);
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
            v2[o] = if v[i00] + v[i01] + v[i10] + v[i11] >= 2 {
                1
            } else {
                0
            };
        }
    }
    (w2, h2, l2, a2, b2, v2)
}

/// Build the pyramid of an RGBA image: OKLab conversion, then one level per halving.
pub(crate) fn build(px: &[u8], w: usize, h: usize) -> Pyr {
    let n = w * h;
    let mut lin = [0f32; 256];
    for (i, v) in lin.iter_mut().enumerate() {
        let c = i as f32 / 255.0;
        *v = if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        };
    }
    let (mut l, mut a, mut b, mut v) = (vec![0f32; n], vec![0f32; n], vec![0f32; n], vec![0u8; n]);
    #[cfg(target_arch = "wasm32")]
    // SAFETY: slices have matching lengths (n pixels, 4 bytes each in px).
    let start = unsafe { crate::simd::oklab(px, &lin, &mut l, &mut a, &mut b, &mut v) };
    #[cfg(not(target_arch = "wasm32"))]
    let start = 0usize;
    for i in start..n {
        let p = i * 4;
        let (r, g, bb) = (
            lin[px[p] as usize],
            lin[px[p + 1] as usize],
            lin[px[p + 2] as usize],
        );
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
    Pyr {
        w: w as i32,
        h: h as i32,
        levels,
    }
}

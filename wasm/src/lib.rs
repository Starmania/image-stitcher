//! Seam alignment kernels, compiled to WebAssembly.
//!
//! Every image's pyramid lives in this module's memory. JS calls one export per user-level
//! operation (prepare an image, run a search, find a seam, compare an overlap), so a single
//! user action never bounces between JS and WebAssembly in a loop.
//!
//! How matching works:
//! - per pixel, OKLab with lightness normalised by local contrast, so shadows, brightness and
//!   contrast changes cancel out, plus a texture weight so blank areas carry no evidence
//!   ([`pyramid`]);
//! - pixel match `s = 1 / (1 + ΔE² / σ²)` ([`pixel`]);
//! - an offset's score sums `w·(2s − 1 − BIAS)` per cell and keeps the best contiguous band of
//!   rows or columns, so fixed headers, footers or a changed spot at the band's ends do not
//!   count against the match ([`score`]);
//! - a coarse exhaustive scan, then refinement down the pyramid ([`search`]).
//!
//! Exports exchange plain numbers: results go to an `out` buffer of f64 allocated by JS, and
//! larger results (labels, regions) stay in module buffers that JS reads directly.

mod diff;
mod math;
mod params;
mod pixel;
mod pyramid;
mod score;
mod seam;
mod search;
mod sections;
#[cfg(target_arch = "wasm32")]
mod simd;

use pyramid::Pyr;
use search::{Constraint, Verdict};

// ---------------------------------------------------------------- registry and buffers

/// Prepared images, indexed by the handle returned from `prepare`.
static mut IMAGES: Vec<Option<Pyr>> = Vec::new();
/// Per-pixel difference flags of the last comparison.
static mut FLAGS: Vec<u8> = Vec::new();
/// Section labels and regions of the last comparison, read by JS after `diff_sections`.
static mut LABELS: Vec<i32> = Vec::new();
static mut REGIONS: Vec<f64> = Vec::new();

#[allow(static_mut_refs)]
fn images() -> &'static mut Vec<Option<Pyr>> {
    // SAFETY: the module runs on one thread and exports never hold references across calls.
    unsafe { &mut IMAGES }
}

fn pyr(handle: i32) -> &'static Pyr {
    images()[handle as usize]
        .as_ref()
        .expect("image not prepared")
}

/// # Safety
/// `out` must point to at least `n` writable f64 values.
unsafe fn out_slice<'a>(out: *mut f64, n: usize) -> &'a mut [f64] {
    std::slice::from_raw_parts_mut(out, n)
}

// ---------------------------------------------------------------- memory for JS

/// Allocate `n` bytes for JS to fill (image pixels).
#[no_mangle]
pub extern "C" fn alloc(n: usize) -> *mut u8 {
    let mut v: Vec<u8> = Vec::with_capacity(n);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// Free memory from `alloc`.
///
/// # Safety
/// `p` and `n` must come from one `alloc(n)` call, freed once.
#[no_mangle]
pub unsafe extern "C" fn dealloc(p: *mut u8, n: usize) {
    drop(Vec::from_raw_parts(p, 0, n));
}

// ---------------------------------------------------------------- images

/// Build the pyramid of `w × h` RGBA pixels at `rgba`; returns a handle for later calls.
///
/// # Safety
/// `rgba` must point to `w * h * 4` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn prepare(rgba: *const u8, w: i32, h: i32) -> i32 {
    let px = std::slice::from_raw_parts(rgba, (w * h * 4) as usize);
    let pyr = Some(pyramid::build(px, w as usize, h as usize));
    let imgs = images();
    match imgs.iter().position(|s| s.is_none()) {
        Some(slot) => {
            imgs[slot] = pyr;
            slot as i32
        }
        None => {
            imgs.push(pyr);
            (imgs.len() - 1) as i32
        }
    }
}

/// Free an image's pyramid; its handle may be reused.
#[no_mangle]
pub extern "C" fn forget(handle: i32) {
    if let Some(slot) = images().get_mut(handle as usize) {
        *slot = None;
    }
}

/// Facts about pyramid level `k`: `[w, h, levelCount, sumW, qlPtr, fullW, fullH]`.
///
/// # Safety
/// `out` must point to 7 writable f64 values.
#[no_mangle]
pub unsafe extern "C" fn level_info(handle: i32, k: i32, out: *mut f64) {
    let p = pyr(handle);
    let l = &p.levels[k as usize];
    let o = out_slice(out, 7);
    o.copy_from_slice(&[
        l.w as f64,
        l.h as f64,
        p.levels.len() as f64,
        l.sum_w,
        l.ql.as_ptr() as usize as f64,
        p.w as f64,
        p.h as f64,
    ]);
}

// ---------------------------------------------------------------- alignment

/// Writes `[found, dx, dy, S, ratio, share, coverage, box x0, y0, x1, y1, hasBox]`.
unsafe fn write_verdict(out: *mut f64, v: Option<&Verdict>, dx: f64, dy: f64) {
    let o = out_slice(out, 12);
    o.fill(0.0);
    match v {
        Some(v) => {
            o[0] = v.found as i32 as f64;
            o[1] = v.e.dx as f64;
            o[2] = v.e.dy as f64;
            o[3] = v.e.s;
            o[4] = v.ratio;
            o[5] = v.share;
            o[6] = if v.e.all_t > 0.0 {
                v.e.t / v.e.all_t
            } else {
                0.0
            };
            for k in 0..4 {
                o[7 + k] = v.e.bx[k] as f64;
            }
            o[11] = 1.0;
        }
        None => {
            o[1] = dx;
            o[2] = dy;
        }
    }
}

/// Full search for B against A. `constraint`: 0 free, 1 row (B right of A), 2 column (B below A).
/// Writes the verdict to `out` (see `write_verdict`).
///
/// # Safety
/// `out` must point to 12 writable f64 values.
#[no_mangle]
pub unsafe extern "C" fn align_global(ha: i32, hb: i32, constraint: i32, out: *mut f64) {
    let c = match constraint {
        1 => Constraint::Row,
        2 => Constraint::Column,
        _ => Constraint::Free,
    };
    let v = search::global(pyr(ha), pyr(hb), c);
    write_verdict(out, v.as_ref(), 0.0, 0.0);
}

/// Search near where the person dropped B (offset `hx, hy`); the closest good match wins.
///
/// # Safety
/// `out` must point to 12 writable f64 values.
#[no_mangle]
pub unsafe extern "C" fn align_local(
    ha: i32,
    hb: i32,
    hx: f64,
    hy: f64,
    radius: f64,
    out: *mut f64,
) {
    let v = search::local(pyr(ha), pyr(hb), hx, hy, radius);
    write_verdict(out, v.as_ref(), hx, hy);
}

/// Where to cut between A and B (at dx, dy) inside the matched box: a row for `axis` 0,
/// a column for 1. In A's full-resolution coordinates.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn seam(
    ha: i32,
    hb: i32,
    dx: i32,
    dy: i32,
    axis: i32,
    b0: i32,
    b1: i32,
    b2: i32,
    b3: i32,
) -> i32 {
    let (a, b) = (&pyr(ha).levels[0], &pyr(hb).levels[0]);
    seam::find(a, b, dx, dy, axis == 0, [b0, b1, b2, b3])
}

// ---------------------------------------------------------------- differences

/// Compare the overlap with B at (dx, dy) and group the differences into sections.
/// Writes `[ok, lv, x0, y0, w, h, S, T, labelsPtr, regionsPtr, regionCount]`; labels (w × h)
/// and regions (label, area, x0, y0, x1, y1, rect per region) stay in module buffers.
///
/// # Safety
/// `out` must point to 11 writable f64 values.
#[no_mangle]
pub unsafe extern "C" fn diff_sections(ha: i32, hb: i32, dx: i32, dy: i32, out: *mut f64) {
    let o = out_slice(out, 11);
    o.fill(0.0);
    let flags = &mut *std::ptr::addr_of_mut!(FLAGS);
    let (pa, pb) = (pyr(ha), pyr(hb));
    let Some(ov) = diff::compare(pa, pb, dx, dy, flags) else {
        return;
    };
    let labels = &mut *std::ptr::addr_of_mut!(LABELS);
    let regions = &mut *std::ptr::addr_of_mut!(REGIONS);
    let (a, b) = (&pa.levels[ov.lv], &pb.levels[ov.lv]);
    sections::group(a, b, &ov, flags, labels, regions);
    o.copy_from_slice(&[
        1.0,
        ov.lv as f64,
        ov.x0 as f64,
        ov.y0 as f64,
        ov.ow as f64,
        ov.oh as f64,
        ov.s,
        ov.t,
        labels.as_ptr() as usize as f64,
        regions.as_ptr() as usize as f64,
        (regions.len() / 7) as f64,
    ]);
}

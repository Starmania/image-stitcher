//! Per-pixel comparison of an overlap: which pixels differ, which match, which are blank.

use crate::math::js_round;
use crate::params::{ABS_C2, ABS_L};
use crate::pixel::{lane, score, valid};
use crate::pyramid::Pyr;

/// The compared overlap, at pyramid level `lv`, in A's coordinates at that level.
#[derive(Clone, Copy)]
pub(crate) struct Overlap {
    pub(crate) lv: usize,
    pub(crate) x0: i32,
    pub(crate) y0: i32,
    pub(crate) ow: i32,
    pub(crate) oh: i32,
    pub(crate) sdx: i32,
    pub(crate) sdy: i32,
    /// Weighted match sum and total weight over the overlap.
    pub(crate) s: f64,
    pub(crate) t: f64,
}

/// Flags per overlap pixel: 1 differs, 2 textured and matching, 3 textured and unsure, 0 blank.
/// B sits at (dx, dy) in A's full-resolution coordinates.
pub(crate) fn compare(
    pa: &Pyr,
    pb: &Pyr,
    dx: i32,
    dy: i32,
    flags: &mut Vec<u8>,
) -> Option<Overlap> {
    let n_lv = pa.levels.len().min(pb.levels.len());
    let full_ow = pa.w.min(dx + pb.w) - dx.max(0);
    let full_oh = pa.h.min(dy + pb.h) - dy.max(0);
    if full_ow <= 0 || full_oh <= 0 {
        return None;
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
        return None;
    }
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
            let inner = x >= M
                && y >= M
                && x < a.w - M
                && y < a.h - M
                && bx >= M
                && by >= M
                && bx < b.w - M
                && by < b.h - M;
            let o_ = ((y - y0) * ow + (x - x0)) as usize;
            if (inner && wt > 0.15 && s < 0.35) || dl.abs() > ABS_L || ca * ca + cb * cb > ABS_C2 {
                flags[o_] = 1;
            } else if inner && wt > 0.15 {
                flags[o_] = if s >= 0.6 { 2 } else { 3 };
            }
        }
    }
    Some(Overlap {
        lv,
        x0,
        y0,
        ow,
        oh,
        sdx,
        sdy,
        s: s_sum,
        t: t_sum,
    })
}

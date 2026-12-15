//! Choosing where to cut between two overlapping images.

use crate::math::js_round;
use crate::pixel::score;
use crate::pyramid::Level;

/// The row (vertical stacking) or column inside the matched box `[b0, b1, b2, b3]` with the
/// least difference, preferring blank space so the cut avoids text. In A's full-res coordinates.
pub(crate) fn find(
    a: &Level,
    b: &Level,
    dx: i32,
    dy: i32,
    vert: bool,
    [b0, b1, b2, b3]: [i32; 4],
) -> i32 {
    let (ox0, oy0) = (dx.max(0), dy.max(0));
    let (ox1, oy1) = (a.w.min(dx + b.w), a.h.min(dy + b.h));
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
            cost += (wt * (1.0 - s) * 4.0 + wt * 0.5) as f64
                + (a.ql[i] as i32 - b.ql[j] as i32).abs() as f64 / 255.0;
        }
        cost = cost / (u1 - u0) as f64 + (t as f64 - mid).abs() / (hi - lo + 1) as f64 * 0.02;
        if cost < best_cost {
            best_cost = cost;
            best = t;
        }
    }
    best
}

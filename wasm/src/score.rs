//! Scoring one offset: per-cell sums of pixel matches, then the best contiguous band.

use crate::params::BIAS;
use crate::pixel::{score, valid};
use crate::pyramid::{Level, Samples};

#[derive(Clone, Copy)]
pub(crate) struct Eval {
    pub(crate) dx: i32,
    pub(crate) dy: i32,
    pub(crate) s: f64,
    pub(crate) t: f64,
    pub(crate) all_t: f64,
    pub(crate) bx: [i32; 4],
}

/// Reusable per-level scratch: cell sums and band rows.
pub(crate) struct Scratch {
    pub(crate) cell_s: Vec<f32>,
    pub(crate) cell_t: Vec<f32>,
    pub(crate) band: Vec<f64>,
    pub(crate) band_t: Vec<f64>,
}
impl Scratch {
    pub(crate) fn for_level(a: &Level) -> Scratch {
        let n = (a.cols * a.rows) as usize;
        let m = (a.cols + a.rows) as usize + 2;
        Scratch {
            cell_s: vec![0.0; n],
            cell_t: vec![0.0; n],
            band: vec![0.0; m],
            band_t: vec![0.0; m],
        }
    }
}

pub(crate) fn overlap_area(a: &Level, b: &Level, dx: i32, dy: i32) -> i64 {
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
pub(crate) fn eval_offset(
    a: &Level,
    b: &Level,
    sa: &Samples,
    sb: &Samples,
    dx: i32,
    dy: i32,
    sc: &mut Scratch,
) -> Eval {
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
    blob(
        a,
        Cells {
            x0: cx0,
            y0: cy0,
            x1: cx1,
            y1: cy1,
        },
        dx,
        dy,
        sc,
    )
}

/// Inclusive range of grid cells covered by an overlap.
#[derive(Clone, Copy)]
pub(crate) struct Cells {
    pub(crate) x0: i32,
    pub(crate) y0: i32,
    pub(crate) x1: i32,
    pub(crate) y1: i32,
}

/// Best contiguous band of cell rows (and of columns) by maximum sum.
pub(crate) fn blob(a: &Level, cells: Cells, dx: i32, dy: i32, sc: &mut Scratch) -> Eval {
    let Cells {
        x0: cx0,
        y0: cy0,
        x1: cx1,
        y1: cy1,
    } = cells;
    let (cs, cols) = (a.cs, a.cols);
    let (nr, nc) = ((cy1 - cy0 + 1) as usize, (cx1 - cx0 + 1) as usize);
    // Row and column totals in one pass over the overlap's cells.
    let (rs, rest) = sc.band.split_at_mut(nr);
    let (rt, cs_t) = sc.band_t.split_at_mut(nr);
    let (cs_s, _) = rest.split_at_mut(nc);
    let (ct, _) = cs_t.split_at_mut(nc);
    rs.fill(0.0);
    rt.fill(0.0);
    cs_s.fill(0.0);
    ct.fill(0.0);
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
        let (vals, ts, n0) = if vertical {
            (&rs[..], &rt[..], cy0)
        } else {
            (&cs_s[..], &ct[..], cx0)
        };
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
                    [
                        cx0 << cs,
                        s0 << cs,
                        a.w.min((cx1 + 1) << cs),
                        a.h.min((s1 + 1) << cs),
                    ]
                } else {
                    [
                        s0 << cs,
                        cy0 << cs,
                        a.w.min((s1 + 1) << cs),
                        a.h.min((cy1 + 1) << cs),
                    ]
                };
            }
        }
    }
    Eval {
        dx,
        dy,
        s: if best > 0.0 { best } else { 0.0 },
        t: best_t,
        all_t,
        bx,
    }
}

pub(crate) fn eval_full(a: &Level, b: &Level, dx: i32, dy: i32, sc: &mut Scratch) -> Eval {
    eval_offset(a, b, &a.smp, &b.smp, dx, dy, sc)
}

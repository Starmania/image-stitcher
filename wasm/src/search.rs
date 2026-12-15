//! Searching for the offset of B against A: an exhaustive coarse scan, refinement down the
//! pyramid, and the verdict that decides whether a match is real.

use std::collections::HashMap;

use crate::math::js_round;
use crate::params::{BIAS, BUDGET, COARSE_SAMPLES, REFINE_SAMPLES};
use crate::pyramid::{Level, Pyr, Samples};
use crate::score::{eval_full, eval_offset, overlap_area, Eval, Scratch};

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Constraint {
    Free,
    Row,
    Column,
}
pub(crate) fn allowed(c: Constraint, dx: i32, dy: i32) -> bool {
    !(c == Constraint::Row && dx < 1) && !(c == Constraint::Column && dy < 1)
}

pub(crate) struct Verdict {
    pub(crate) e: Eval,
    pub(crate) ratio: f64,
    pub(crate) share: f64,
    pub(crate) found: bool,
}
pub(crate) fn verdict(e: Eval, pa: &Pyr, pb: &Pyr, min_share: f64) -> Verdict {
    let ratio = if e.t > 0.0 {
        e.s / e.t + BIAS as f64
    } else {
        0.0
    };
    let share = e.s / pa.levels[0].sum_w.min(pb.levels[0].sum_w).max(1.0);
    Verdict {
        e,
        ratio,
        share,
        found: share >= min_share && ratio > 0.6,
    }
}

/// Walk candidates from level k0 to full resolution: ±2 px on the first step, ±1 px after,
/// halving the survivors each level, scoring each offset once per level.
pub(crate) fn refine(
    pa: &Pyr,
    pb: &Pyr,
    k0: usize,
    cands: &[(i32, i32)],
    hint: Option<(f64, f64)>,
    c: Constraint,
) -> Option<Eval> {
    let mut list: Vec<(i32, i32, f64)> = cands
        .iter()
        .map(|&(x, y)| (x, y, f64::NEG_INFINITY))
        .collect();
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
                    let s = *memo
                        .entry((dx, dy))
                        .or_insert_with(|| eval_offset(a, b, &sa, &sb, dx, dy, &mut sc).s);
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
                    let dist = |e: &(i32, i32, f64)| {
                        ((e.0 as f64 - hx).powi(2) + (e.1 as f64 - hy).powi(2)).sqrt()
                    };
                    let mut p: Option<(i32, i32, f64)> = None;
                    for e in evals.iter().filter(|e| e.2 >= 0.97 * max) {
                        if p.is_none_or(|q| dist(e) < dist(&q)) {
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
        let keep = if k == 0 {
            1
        } else {
            list.len().div_ceil(2).max(1)
        };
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

/// Offsets range for a scan, chosen per level.
type RangeFn<'a> = &'a dyn Fn(&Level, &Level) -> Range;

pub(crate) struct Range {
    pub(crate) x0: i32,
    pub(crate) x1: i32,
    pub(crate) y0: i32,
    pub(crate) y1: i32,
}

/// Up to `n` evenly spread samples of a level.
pub(crate) fn thin(l: &Level, n: usize) -> Samples {
    let s = &l.smp;
    if s.len() <= n {
        return Samples::new(s.sx.clone(), s.sy.clone(), l.h);
    }
    let step = s.len() as f64 / n as f64;
    let idx = (0..n).map(|k| (k as f64 * step).floor() as usize);
    Samples::new(
        idx.clone().map(|i| s.sx[i]).collect(),
        idx.map(|i| s.sy[i]).collect(),
        l.h,
    )
}

/// Exhaustive scan at the finest level whose cost fits the budget; up to 10 distinct candidates.
pub(crate) fn scan(pa: &Pyr, pb: &Pyr, n_lv: usize, range_of: RangeFn) -> (usize, Vec<(i32, i32)>) {
    let mut c = n_lv - 1;
    for k in (0..n_lv).rev() {
        let r = range_of(&pa.levels[k], &pb.levels[k]);
        let offsets = ((r.x1 - r.x0 + 1) as f64) * ((r.y1 - r.y0 + 1) as f64);
        let samples = (pa.levels[k].smp.len().min(COARSE_SAMPLES)
            + pb.levels[k].smp.len().min(COARSE_SAMPLES)) as f64;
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
        if picked
            .iter()
            .all(|p| (p.0 - dx).abs() > 2 || (p.1 - dy).abs() > 2)
        {
            picked.push((dx, dy));
        }
    }
    (c, picked)
}

/// Full search for B against A. Chain modes first scan a narrow cross range (scrolling
/// captures barely drift sideways), which fits a finer level in the budget; then the full range.
pub(crate) fn global(pa: &Pyr, pb: &Pyr, c: Constraint) -> Option<Verdict> {
    let n_lv = pa.levels.len().min(pb.levels.len());
    let full = move |a: &Level, b: &Level| Range {
        x0: if c == Constraint::Row { 1 } else { -(b.w - 1) },
        x1: a.w - 1,
        y0: if c == Constraint::Column {
            1
        } else {
            -(b.h - 1)
        },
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
    let mut passes: Vec<RangeFn> = Vec::new();
    if c != Constraint::Free {
        passes.push(&narrow);
    }
    passes.push(&full);
    let mut best: Option<Eval> = None;
    for range_of in passes {
        let (lv, picked) = scan(pa, pb, n_lv, range_of);
        if !picked.is_empty() {
            if let Some(r) = refine(pa, pb, lv, &picked, None, c) {
                if best.is_none_or(|b| r.s > b.s) {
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
    best.map(|b| verdict(b, pa, pb, 0.15))
}

/// Search near a hint (B where the person dropped it): the closest good match wins.
pub(crate) fn local(pa: &Pyr, pb: &Pyr, hx: f64, hy: f64, radius: f64) -> Option<Verdict> {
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
        return if radius < 600.0 {
            local(pa, pb, hx, hy, radius * 3.0)
        } else {
            None
        };
    }
    let (hxs, hys) = (hx / s, hy / s);
    let dist =
        |e: &(i32, i32, f64)| ((e.0 as f64 - hxs).powi(2) + (e.1 as f64 - hys).powi(2)).sqrt();
    let mut start: Option<(i32, i32, f64)> = None;
    for e in evals.iter().filter(|e| e.2 >= 0.9 * max) {
        if start.is_none_or(|q| dist(e) < dist(&q)) {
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

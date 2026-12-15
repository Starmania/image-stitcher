//! WebAssembly SIMD (4 lanes) versions of the two per-pixel loops of preparation.

// The OKLab matrices are the reference values, kept verbatim.
#![allow(clippy::excessive_precision)]

use crate::params::{G, HP_SCALE};
use crate::pixel::INVALID;
use crate::pyramid::{RowIn, RowOut};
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
/// # Safety
/// Every slice in `row` and `out` must hold the same number of elements.
pub unsafe fn level_row(row: &RowIn, out: RowOut) -> std::ops::Range<usize> {
    let RowIn {
        lb: lbr,
        lb_up: lbu,
        lb_down: lbd,
        a: abr,
        b: bbr,
        lm: lmr,
        l2m: l2r,
        valid: vr,
    } = *row;
    let RowOut {
        px: pxr,
        ql: qlr,
        wt: wtr,
    } = out;
    let w = lbr.len();
    if w < 6 {
        return 1..1;
    }
    let end = 1 + (w - 2) / 4 * 4;
    let (hps, c255, g, eps) = (
        f32x4_splat(HP_SCALE),
        f32x4_splat(255.0),
        f32x4_splat(G),
        f32x4_splat(0.03),
    );
    let (m8, inv) = (i32x4_splat(255), i32x4_splat(INVALID as i32));
    let mut x = 1;
    while x < end {
        let (lb, lm) = (ld(lbr, x), ld(lmr, x));
        let sd = f32x4_sqrt(f32x4_max(
            f32x4_sub(ld(l2r, x), f32x4_mul(lm, lm)),
            f32x4_splat(0.0),
        ));
        let hp = round_clamp(
            f32x4_mul(f32x4_div(f32x4_sub(lb, lm), f32x4_add(sd, eps)), hps),
            -127.0,
            127.0,
        );
        let qa = round_clamp(f32x4_mul(ld(abr, x), c255), -127.0, 127.0);
        let qb = round_clamp(f32x4_mul(ld(bbr, x), c255), -127.0, 127.0);
        let ql = round_clamp(f32x4_mul(lb, c255), 0.0, 255.0);
        let gx = f32x4_sub(ld(lbr, x + 1), ld(lbr, x - 1));
        let gy = f32x4_sub(ld(lbd, x), ld(lbu, x));
        let gm = round_clamp(
            f32x4_mul(
                f32x4_sqrt(f32x4_add(f32x4_mul(gx, gx), f32x4_mul(gy, gy))),
                g,
            ),
            0.0,
            255.0,
        );
        let vv = u32x4_extend_low_u16x8(u16x8_extend_low_u8x16(v128_load32_zero(
            vr.as_ptr().add(x) as *const u32,
        )));
        let ok = i32x4_ne(vv, i32x4_splat(0));
        let wv = v128_and(gm, ok);
        let lane0 = v128_and(v128_bitselect(hp, inv, ok), m8);
        let p = v128_or(
            v128_or(lane0, i32x4_shl(v128_and(qa, m8), 8)),
            v128_or(i32x4_shl(v128_and(qb, m8), 16), i32x4_shl(wv, 24)),
        );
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
        y = f32x4_sub(
            y,
            f32x4_div(
                f32x4_sub(f32x4_mul(y2, y), xs),
                f32x4_mul(f32x4_splat(3.0), y2),
            ),
        );
    }
    v128_and(y, pos)
}

/// sRGB to OKLab for whole groups of 4 pixels; returns the first pixel left for scalar code.
pub unsafe fn oklab(
    px: &[u8],
    lin: &[f32; 256],
    l: &mut [f32],
    a: &mut [f32],
    b: &mut [f32],
    v: &mut [u8],
) -> usize {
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
        let (r, g, bb) = (
            v128_load(r.as_ptr() as *const v128),
            v128_load(g.as_ptr() as *const v128),
            v128_load(bb.as_ptr() as *const v128),
        );
        let mix = |c0: f32, c1: f32, c2: f32| {
            f32x4_add(
                f32x4_add(f32x4_mul(r, s(c0)), f32x4_mul(g, s(c1))),
                f32x4_mul(bb, s(c2)),
            )
        };
        let lc = cbrt4(mix(0.4122214708, 0.5363325363, 0.0514459929));
        let mc = cbrt4(mix(0.2119034982, 0.6806995451, 0.1073969566));
        let sc = cbrt4(mix(0.0883024619, 0.2817188376, 0.6299787005));
        let out = |c0: f32, c1: f32, c2: f32| {
            f32x4_add(
                f32x4_add(f32x4_mul(lc, s(c0)), f32x4_mul(mc, s(c1))),
                f32x4_mul(sc, s(c2)),
            )
        };
        v128_store(
            l.as_mut_ptr().add(i) as *mut v128,
            out(0.2104542553, 0.7936177850, -0.0040720468),
        );
        v128_store(
            a.as_mut_ptr().add(i) as *mut v128,
            out(1.9779984951, -2.4285922050, 0.4505937099),
        );
        v128_store(
            b.as_mut_ptr().add(i) as *mut v128,
            out(0.0259040371, 0.7827717662, -0.8086757660),
        );
        i += 4;
    }
    end
}

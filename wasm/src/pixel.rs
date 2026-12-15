//! Packed pixels and the per-pixel match score.

use crate::params::{KC, KH};

/// Per pixel, one packed word: detail (hp, i8) | chroma a (i8) << 8 | chroma b (i8) << 16 |
/// texture weight (u8) << 24. One load per pixel and image in the hot loops instead of five.
/// hp = -128 (never produced by quantising) marks a transparent pixel.
pub(crate) const INVALID: u8 = 0x80;

#[inline(always)]
pub(crate) fn valid(p: u32) -> bool {
    p as u8 != INVALID
}
#[inline(always)]
pub(crate) fn lane(p: u32, k: u32) -> i32 {
    (p >> (8 * k)) as u8 as i8 as i32
}
/// Pixel match s and texture weight for two packed pixels.
#[inline(always)]
pub(crate) fn score(p: u32, q: u32) -> (f32, f32) {
    let dh = lane(p, 0) - lane(q, 0);
    let da = lane(p, 1) - lane(q, 1);
    let db = lane(p, 2) - lane(q, 2);
    let s = 1.0 / (1.0 + (dh * dh) as f32 * KH + (da * da + db * db) as f32 * KC);
    let wt = (p >> 24).max(q >> 24) as f32 * (1.0 / 255.0);
    (s, wt)
}

//! Small numeric helpers shared by the kernels.

/// JS Math.round: halves round towards +infinity.
#[inline]
pub(crate) fn js_round(x: f64) -> i32 {
    (x + 0.5).floor() as i32
}

/// Cube root for positive inputs: bit-level estimate, then two Newton steps.
#[inline]
pub(crate) fn cbrt(x: f32) -> f32 {
    if x <= 0.0 {
        return 0.0;
    }
    let mut y = f32::from_bits(x.to_bits() / 3 + 709_921_077);
    y = y - (y * y * y - x) / (3.0 * y * y);
    y = y - (y * y * y - x) / (3.0 * y * y);
    y
}

#[inline]
pub(crate) fn q8(v: f32) -> i8 {
    (v + 0.5).floor().clamp(-127.0, 127.0) as i32 as i8
}

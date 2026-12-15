//! Tuning constants for matching and difference detection.
//!
//! Values were measured on real screenshots and on the synthetic pages in tests/unit; the
//! comments say what each one trades off.

pub(crate) const SIG: f32 = 0.05;
pub(crate) const HP_SCALE: f32 = 40.0;
pub(crate) const HP_SIG: f32 = 0.6;
pub(crate) const KH: f32 = 1.0 / (HP_SCALE * HP_SCALE * HP_SIG * HP_SIG);
pub(crate) const KC: f32 = 1.0 / (255.0 * 255.0 * SIG * SIG);
pub(crate) const W_MIN: u8 = 25;
pub(crate) const MAX_SAMPLES: usize = 40000;
// Samples per image: the coarse scan only shortlists candidates and refinement only picks
// between neighbouring offsets, so both use a subset; final scores (match or not) use all.
pub(crate) const COARSE_SAMPLES: usize = 2500;
pub(crate) const REFINE_SAMPLES: usize = 8000;
pub(crate) const BUDGET: f64 = 1.2e8;
pub(crate) const BIAS: f32 = 0.35;
/// Absolute changes count as real even on flat areas. Lightness gets a wide margin so
/// shadows pass; colour (chroma) changes are caught much earlier.
pub(crate) const ABS_L: f32 = 0.35;
pub(crate) const ABS_C2: f32 = 0.08 * 0.08;
/// Texture weight scale: a lightness gradient of 0.06 (OKLab) gives full weight.
pub(crate) const G: f32 = 255.0 / 0.06;

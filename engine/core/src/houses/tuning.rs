//! Live architectural proportion tuning (`HTUN` v1, #2580) carried as an optional 64-byte trailer
//! behind `WRL1`/`HSE1`/`ARC1` in the streamed place rules pack.
//!
//! When no `HTUN` section is present (or all fields sit at neutral defaults), [`HouseTuning::is_default`]
//! returns `true` and every builder takes its untouched default path so production and legacy builds stay
//! 100% bit-for-bit identical.

use std::cell::Cell;

pub const MAGIC_HTUN: &[u8; 4] = b"HTUN";
pub const HTUN_VERSION: u32 = 1;
pub const HTUN_BYTES: usize = 64;

/// Global architectural proportion & trim tuning knobs applied while raising whole buildings.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HouseTuning {
    /// Multiplier on upper-storey height (`1.0` default, clamped `0.75..=1.35`).
    pub storey_scale: f32,
    /// Multiplier on ground-storey height (`1.0` default, clamped `0.75..=1.40`).
    pub ground_scale: f32,
    /// Multiplier on upper window width (`1.0` default, clamped `0.65..=1.45`).
    pub win_w_scale: f32,
    /// Multiplier on upper window height (`1.0` default, clamped `0.65..=1.35`).
    pub win_h_scale: f32,
    /// Offset added to window sill height in quarter-cells (`0.0` default, clamped `-14.0..=18.0`; 1 q = 2.5 cm).
    pub sill_offset_q: f32,
    /// Multiplier on projecting bay window width (`1.0` default, clamped `0.75..=1.30`).
    pub bay_w_scale: f32,
    /// Multiplier on projecting bay window outward depth (`1.0` default, clamped `0.50..=1.60`).
    pub bay_out_scale: f32,
    /// Multiplier on cornice outward overhang (`1.0` default, clamped `0.40..=2.00`).
    pub cornice_out_scale: f32,
    /// Offset added to roof parapet height in quarter-cells (`0.0` default, clamped `-16.0..=40.0`).
    pub parapet_offset_q: f32,
    /// Optional brick tonal wear percentage override (`< 0.0` uses style default, else `0.0..=80.0`).
    pub brick_wear_pct: f32,
    /// Multiplier on window trim/casing projection relief (`1.0` default, clamped `0.50..=1.80`).
    pub win_trim_scale: f32,
    /// Multiplier on floor belt / stringcourse projection (`1.0` default, clamped `0.0..=2.0`).
    pub floor_belt_scale: f32,
}

impl Default for HouseTuning {
    fn default() -> Self {
        Self::DEFAULT
    }
}

impl HouseTuning {
    pub const DEFAULT: Self = Self {
        storey_scale: 1.0,
        ground_scale: 1.0,
        win_w_scale: 1.0,
        win_h_scale: 1.0,
        sill_offset_q: 0.0,
        bay_w_scale: 1.0,
        bay_out_scale: 1.0,
        cornice_out_scale: 1.0,
        parapet_offset_q: 0.0,
        brick_wear_pct: -1.0,
        win_trim_scale: 1.0,
        floor_belt_scale: 1.0,
    };

    /// True when every field is at its exact neutral default.
    #[inline]
    pub fn is_default(self) -> bool {
        self == Self::DEFAULT
    }

    /// Clamps every field to structurally safe bounds, replacing NaN/Inf with neutral defaults.
    pub fn clamped(self) -> Self {
        let fix = |v: f32, def: f32, lo: f32, hi: f32| {
            if v.is_finite() { v.clamp(lo, hi) } else { def }
        };
        let brick = if self.brick_wear_pct.is_finite() {
            if self.brick_wear_pct < 0.0 { -1.0 } else { self.brick_wear_pct.clamp(0.0, 80.0) }
        } else {
            -1.0
        };
        Self {
            storey_scale: fix(self.storey_scale, 1.0, 0.75, 1.35),
            ground_scale: fix(self.ground_scale, 1.0, 0.75, 1.40),
            win_w_scale: fix(self.win_w_scale, 1.0, 0.65, 1.45),
            win_h_scale: fix(self.win_h_scale, 1.0, 0.65, 1.35),
            sill_offset_q: fix(self.sill_offset_q, 0.0, -14.0, 18.0),
            bay_w_scale: fix(self.bay_w_scale, 1.0, 0.75, 1.30),
            bay_out_scale: fix(self.bay_out_scale, 1.0, 0.50, 1.60),
            cornice_out_scale: fix(self.cornice_out_scale, 1.0, 0.40, 2.00),
            parapet_offset_q: fix(self.parapet_offset_q, 0.0, -16.0, 40.0),
            brick_wear_pct: brick,
            win_trim_scale: fix(self.win_trim_scale, 1.0, 0.50, 1.80),
            floor_belt_scale: fix(self.floor_belt_scale, 1.0, 0.0, 2.0),
        }
    }

    /// Encodes this tuning struct into the canonical 64-byte `HTUN` v1 binary section.
    pub fn encode(self) -> [u8; HTUN_BYTES] {
        let t = self.clamped();
        let mut out = [0u8; HTUN_BYTES];
        out[0..4].copy_from_slice(MAGIC_HTUN);
        out[4..8].copy_from_slice(&HTUN_VERSION.to_le_bytes());
        let vals = [
            t.storey_scale,
            t.ground_scale,
            t.win_w_scale,
            t.win_h_scale,
            t.sill_offset_q,
            t.bay_w_scale,
            t.bay_out_scale,
            t.cornice_out_scale,
            t.parapet_offset_q,
            t.brick_wear_pct,
            t.win_trim_scale,
            t.floor_belt_scale,
        ];
        for (i, v) in vals.into_iter().enumerate() {
            let at = 12 + i * 4;
            out[at..at + 4].copy_from_slice(&v.to_le_bytes());
        }
        out
    }

    /// Decodes a leading `HTUN` v1 section and returns `(tuning, remaining_bytes)`.
    pub fn decode_prefix(bytes: &[u8]) -> Option<(Self, &[u8])> {
        if bytes.len() < HTUN_BYTES || &bytes[0..4] != MAGIC_HTUN {
            return None;
        }
        let ver = u32::from_le_bytes(bytes[4..8].try_into().ok()?);
        let flags = u32::from_le_bytes(bytes[8..12].try_into().ok()?);
        if ver != HTUN_VERSION || flags != 0 {
            return None;
        }
        let f = |idx: usize| -> Option<f32> {
            let at = 12 + idx * 4;
            Some(f32::from_le_bytes(bytes[at..at + 4].try_into().ok()?))
        };
        let raw = Self {
            storey_scale: f(0)?,
            ground_scale: f(1)?,
            win_w_scale: f(2)?,
            win_h_scale: f(3)?,
            sill_offset_q: f(4)?,
            bay_w_scale: f(5)?,
            bay_out_scale: f(6)?,
            cornice_out_scale: f(7)?,
            parapet_offset_q: f(8)?,
            brick_wear_pct: f(9)?,
            win_trim_scale: f(10)?,
            floor_belt_scale: f(11)?,
        };
        Some((raw.clamped(), &bytes[HTUN_BYTES..]))
    }

    #[inline]
    pub fn scale_i16(base: i16, factor: f32, lo: i16, hi: i16) -> i16 {
        if (factor - 1.0).abs() < 1e-4 {
            return base;
        }
        (f32::from(base) * factor).round().clamp(f32::from(lo), f32::from(hi)) as i16
    }

    #[inline]
    pub fn scale_q4(base: i16, factor: f32, lo: i16, hi: i16) -> i16 {
        if (factor - 1.0).abs() < 1e-4 {
            return base;
        }
        let v = ((f32::from(base) * factor) / 4.0).round() * 4.0;
        v.clamp(f32::from(lo), f32::from(hi)) as i16
    }
}

thread_local! {
    static CANDIDATE: Cell<Option<HouseTuning>> = const { Cell::new(None) };
    static ACTIVE: Cell<HouseTuning> = const { Cell::new(HouseTuning::DEFAULT) };
}

/// Returns the active thread-local architectural tuning applied when raising whole buildings.
#[inline]
pub fn active() -> HouseTuning {
    CANDIDATE.get().unwrap_or_else(|| ACTIVE.get())
}

/// Validate a proposed house under its own pack's tuning without committing
/// that tuning or depending on what the previous pack installed.
pub(crate) fn preview<T>(tuning: HouseTuning, build: impl FnOnce() -> T) -> T {
    struct Restore(Option<HouseTuning>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CANDIDATE.set(self.0);
        }
    }
    let _restore = Restore(CANDIDATE.replace(Some(tuning)));
    build()
}

/// Sets the active thread-local architectural tuning (clamped to safe bounds).
#[inline]
pub fn set(tuning: HouseTuning) {
    ACTIVE.with(|c| c.set(tuning.clamped()));
}

/// Resets architectural tuning back to neutral defaults.
#[inline]
pub fn reset() {
    ACTIVE.with(|c| c.set(HouseTuning::DEFAULT));
}

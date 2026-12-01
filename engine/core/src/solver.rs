//! What the contact solver remembers from one step to the next (#166): the push each lasting touch ended a step
//! with, kept by which two bodies and where on them, so that the next step starts from it (a warm start).
//!
//! The solver itself is `Bodies::step` in `bodies.rs`: sequential impulses, `bodies::ROUNDS` rounds a step, with
//! pushes kept as totals and held within their bounds. This file once also held a soft-step ("TGS-Soft") contact
//! solver, SIMD kernels and a bit-packed voxel probe that nothing called (#335); they are in the history before
//! this note, and what runs is described here and in `guide/engine-core.md`.
//!
//! Units follow `bodies.rs`: cells (0.1 m), seconds, kilograms.

use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};

/// Static world ground body ID used in [`ManifoldKey::body_b_id`].
pub const WORLD_BODY_ID: u32 = 0;

/// How much of the push a touch ended the last step with it starts the next with.
pub const DEFAULT_WARM_START_SCALE: f32 = 0.85;

// ── Fast deterministic hasher (no SipHash overhead in WASM) ─────────────────

#[derive(Default, Clone, Copy)]
struct FastMix(u64);

impl Hasher for FastMix {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }

    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = (self.0 ^ b as u64).wrapping_mul(0x100_0000_01b3);
        }
    }

    #[inline]
    fn write_u32(&mut self, v: u32) {
        self.0 = (self.0.rotate_left(23) ^ v as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }

    #[inline]
    fn write_u64(&mut self, v: u64) {
        self.0 = (self.0.rotate_left(29) ^ v).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }
}

type FastMap<K, V> = HashMap<K, V, BuildHasherDefault<FastMix>>;

// ── Persistent Contact Manifold Cache ───────────────────────────────────────

/// Persistent key for a contact point across steps.
///
/// `body_b_id == WORLD_BODY_ID` (`0`) denotes static world ground.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ManifoldKey {
    pub body_a_id: u32,
    pub body_b_id: u32,
    pub feature_key: u64,
}

impl ManifoldKey {
    #[inline]
    pub const fn new(body_a_id: u32, body_b_id: u32, feature_key: u64) -> Self {
        Self {
            body_a_id,
            body_b_id,
            feature_key,
        }
    }
}

/// Builds a deterministic persistent feature key from a collision sample point index
/// and quantized contact face/feature tag.
#[inline]
pub const fn make_feature_key(point_idx: u32, face_tag: u8) -> u64 {
    ((point_idx as u64) << 8) | (face_tag as u64)
}

/// Cached accumulated contact impulses stored across solver steps.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CachedImpulse {
    /// Accumulated normal impulse (`>= 0`).
    pub jn: f32,
    /// Accumulated tangent impulse along `t1`.
    pub jt1: f32,
    /// Accumulated tangent impulse along `t2`.
    pub jt2: f32,
    /// Tangent axis 1 from the step that stored this impulse.
    pub t1: [f32; 3],
    /// Tangent axis 2 from the step that stored this impulse.
    pub t2: [f32; 3],
    /// Step number when this contact was last active.
    pub last_step: u64,
}

/// Persistent contact manifold cache keyed by `(body_a_id, body_b_id, feature_key)`.
///
/// Stores accumulated normal & 2-axis tangent impulses for warm-starting the next step
/// and evicts stale contacts that have not been refreshed within `max_stale_steps`.
#[derive(Debug, Clone)]
pub struct ManifoldCache {
    /// Each kept push, and the step it was last started from (`warm`).
    entries: FastMap<ManifoldKey, (CachedImpulse, u64)>,
    max_stale_steps: u64,
    warm_hits: u64,
    warm_misses: u64,
}

impl Default for ManifoldCache {
    fn default() -> Self {
        Self::new()
    }
}

impl ManifoldCache {
    pub fn new() -> Self {
        Self::with_max_stale_steps(1)
    }

    pub fn with_max_stale_steps(max_stale_steps: u64) -> Self {
        Self {
            entries: FastMap::default(),
            max_stale_steps,
            warm_hits: 0,
            warm_misses: 0,
        }
    }

    #[inline]
    pub fn set_max_stale_steps(&mut self, max_stale_steps: u64) {
        self.max_stale_steps = max_stale_steps;
    }

    #[inline]
    pub fn max_stale_steps(&self) -> u64 {
        self.max_stale_steps
    }

    /// What is kept under a key, read without counting it or marking it started from.
    #[inline]
    pub fn get(&self, key: ManifoldKey) -> Option<CachedImpulse> {
        self.entries.get(&key).map(|e| e.0)
    }

    /// The push to start a touch from in step `step` (which is not 0): what is kept under its key, once a step.
    /// A second touch with the same key in that step gets nothing: two that share a key started from the one
    /// push each, and it went in twice over. Counted as a hit, or a miss when nothing is kept (`warm_hits`,
    /// `warm_misses`); a second asking in one step is not counted.
    #[inline]
    pub fn warm(&mut self, key: ManifoldKey, step: u64) -> Option<CachedImpulse> {
        match self.entries.get_mut(&key) {
            Some((_, warmed)) if *warmed == step => None,
            Some((impulse, warmed)) => {
                *warmed = step;
                self.warm_hits += 1;
                Some(*impulse)
            }
            None => {
                self.warm_misses += 1;
                None
            }
        }
    }

    #[inline]
    pub fn store(&mut self, key: ManifoldKey, impulse: CachedImpulse) {
        self.entries.insert(key, (impulse, 0));
    }

    /// Evicts entries not refreshed within `max_stale_steps` of `current_step`.
    /// Returns the number of evicted contacts.
    pub fn evict_stale(&mut self, current_step: u64) -> usize {
        let before = self.entries.len();
        let max_age = self.max_stale_steps;
        self.entries
            .retain(|_, v| current_step.saturating_sub(v.0.last_step) <= max_age);
        before - self.entries.len()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.warm_hits = 0;
        self.warm_misses = 0;
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// How many touches started a step from a kept push, and how many found none kept, since it was made or
    /// cleared.
    #[inline]
    pub fn warm_hits(&self) -> u64 {
        self.warm_hits
    }

    #[inline]
    pub fn warm_misses(&self) -> u64 {
        self.warm_misses
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kept(jn: f32, step: u64) -> CachedImpulse {
        CachedImpulse { jn, jt1: 0.0, jt2: 0.0, t1: [1.0, 0.0, 0.0], t2: [0.0, 0.0, 1.0], last_step: step }
    }

    /// A kept push is given out once a step, counted as a hit; nothing kept is a miss; what is not kept up goes.
    #[test]
    fn a_kept_push_is_started_from_once_a_step_and_goes_when_it_is_not_kept_up() {
        let mut cache = ManifoldCache::new();
        let key = ManifoldKey::new(7, WORLD_BODY_ID, make_feature_key(3, 2));
        assert_eq!(cache.warm(key, 1), None);
        assert_eq!((cache.warm_hits(), cache.warm_misses()), (0, 1));
        cache.store(key, kept(5.0, 1));
        assert_eq!(cache.warm(key, 2).map(|c| c.jn), Some(5.0));
        assert_eq!(cache.warm(key, 2), None, "a second touch with the same key in one step starts from nothing");
        assert_eq!((cache.warm_hits(), cache.warm_misses()), (1, 1));
        cache.store(key, kept(6.0, 2));
        assert_eq!(cache.warm(key, 3).map(|c| c.jn), Some(6.0));
        assert_eq!(cache.evict_stale(3), 0);
        assert_eq!(cache.evict_stale(4), 1, "not kept up for more than a step, it is dropped");
        assert!(cache.is_empty());
    }
}

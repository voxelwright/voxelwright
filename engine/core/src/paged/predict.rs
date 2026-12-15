//! Rollback-safe speculative opening overlay for resident L0 blast prediction (#1765).
//!
//! Keeps at most `PREDICT_RING_CAP` unacknowledged blast intents in submission order so local
//! collision queries (`Ground`) and the physics worker (`Bodies`) do not snag high-speed cars or
//! players on stale solid cells while the authoritative paged worker commits the blast.
//! Rejections and ring overflows roll back cleanly without mutating `Ground::edits`.

use crate::kinds::material;
use crate::scratch::{BLAST_I32_MAX_RADIUS, blast_cell_hits_i32, blast_max_reach_i32, lumps};
use crate::tree::Kind;

/// Maximum unacknowledged predicted blasts kept simultaneously (matches the GPU replay ring).
pub const PREDICT_RING_CAP: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PredictedBlast {
    pub intent: u32,
    pub centre: [i32; 3],
    pub radius: i32,
    pub seed: u32,
    /// Inclusive world-cell AABB low corner.
    pub lo: [i32; 3],
    /// Inclusive world-cell AABB high corner.
    pub hi: [i32; 3],
}

impl PredictedBlast {
    pub fn new(intent: u32, centre: [i32; 3], radius: i32) -> Option<Self> {
        if intent == 0 || radius <= 0 || radius > BLAST_I32_MAX_RADIUS {
            return None;
        }
        let reach = blast_max_reach_i32(radius);
        let lo = [
            centre[0].saturating_sub(reach),
            centre[1].saturating_sub(reach),
            centre[2].saturating_sub(reach),
        ];
        let hi = [
            centre[0].saturating_add(reach),
            centre[1].saturating_add(reach),
            centre[2].saturating_add(reach),
        ];
        Some(Self { intent, centre, radius, seed: lumps(&centre), lo, hi })
    }

    #[inline]
    pub fn contains(&self, x: i32, y: i32, z: i32) -> bool {
        x >= self.lo[0] && x <= self.hi[0]
            && y >= self.lo[1] && y <= self.hi[1]
            && z >= self.lo[2] && z <= self.hi[2]
    }

    #[inline]
    pub fn overlaps(&self, lo: [i32; 3], hi: [i32; 3]) -> bool {
        self.lo[0] <= hi[0] && self.hi[0] >= lo[0]
            && self.lo[1] <= hi[1] && self.hi[1] >= lo[1]
            && self.lo[2] <= hi[2] && self.hi[2] >= lo[2]
    }

    #[inline]
    pub fn carves(&self, x: i32, y: i32, z: i32, kind: Kind) -> bool {
        kind != 0
            && self.contains(x, y, z)
            && blast_cell_hits_i32([x, y, z], material(kind), self.centre, self.radius, self.seed)
    }
}

/// Bounded FIFO of unacknowledged local predicted blasts for rollback-safe collision queries.
#[derive(Clone, Debug, Default)]
pub struct PredictedOpenings {
    ring: Vec<PredictedBlast>,
    lo: [i32; 3],
    hi: [i32; 3],
    last_intent: u32,
}

impl PredictedOpenings {
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.ring.is_empty()
    }

    #[cfg(test)]
    #[inline]
    pub fn len(&self) -> usize {
        self.ring.len()
    }

    pub fn clear(&mut self) {
        self.ring.clear();
        self.lo = [0; 3];
        self.hi = [0; 3];
        self.last_intent = 0;
    }

    fn recompute_bounds(&mut self) {
        let Some(first) = self.ring.first() else {
            self.lo = [0; 3];
            self.hi = [0; 3];
            return;
        };
        let mut lo = first.lo;
        let mut hi = first.hi;
        for b in &self.ring[1..] {
            for a in 0..3 {
                lo[a] = lo[a].min(b.lo[a]);
                hi[a] = hi[a].max(b.hi[a]);
            }
        }
        self.lo = lo;
        self.hi = hi;
    }

    /// Pushes one monotonically sequenced predicted blast. Returns `false` (fail closed) on
    /// invalid radius, non-monotonic intent id, or replay-ring overflow.
    pub fn push(&mut self, intent: u32, centre: [i32; 3], radius: i32) -> bool {
        if self.ring.len() >= PREDICT_RING_CAP || intent <= self.last_intent {
            return false;
        }
        let Some(entry) = PredictedBlast::new(intent, centre, radius) else {
            return false;
        };
        if self.ring.is_empty() {
            self.lo = entry.lo;
            self.hi = entry.hi;
        } else {
            for a in 0..3 {
                self.lo[a] = self.lo[a].min(entry.lo[a]);
                self.hi[a] = self.hi[a].max(entry.hi[a]);
            }
        }
        self.last_intent = intent;
        self.ring.push(entry);
        true
    }

    /// Evicts all predicted blasts acknowledged by `acked_intent` without rolling back bodies.
    pub fn ack(&mut self, acked_intent: u32) {
        if self.ring.is_empty() || acked_intent == 0 {
            return;
        }
        let before = self.ring.len();
        self.ring.retain(|b| b.intent > acked_intent);
        if self.ring.len() != before {
            self.recompute_bounds();
        }
    }

    /// Rolls back `intent` (or all predicted openings when `intent == 0`), returning the
    /// inclusive world-cell AABB of the rolled-back region so trapped bodies can be rescued.
    pub fn rollback(&mut self, intent: u32) -> Option<([i32; 3], [i32; 3])> {
        if self.ring.is_empty() {
            return None;
        }
        if intent == 0 {
            let bounds = (self.lo, self.hi);
            self.ring.clear();
            self.lo = [0; 3];
            self.hi = [0; 3];
            return Some(bounds);
        }
        let pos = self.ring.iter().position(|b| b.intent == intent)?;
        let removed = self.ring.remove(pos);
        self.recompute_bounds();
        Some((removed.lo, removed.hi))
    }

    #[inline]
    pub fn may_hit(&self, x: i32, y: i32, z: i32) -> bool {
        !self.ring.is_empty()
            && x >= self.lo[0] && x <= self.hi[0]
            && y >= self.lo[1] && y <= self.hi[1]
            && z >= self.lo[2] && z <= self.hi[2]
    }

    #[inline]
    pub fn touches_box(&self, lo: [i32; 3], hi: [i32; 3]) -> bool {
        if self.ring.is_empty()
            || self.lo[0] > hi[0] || self.hi[0] < lo[0]
            || self.lo[1] > hi[1] || self.hi[1] < lo[1]
            || self.lo[2] > hi[2] || self.hi[2] < lo[2]
        {
            return false;
        }
        self.ring.iter().any(|b| b.overlaps(lo, hi))
    }

    #[inline]
    pub fn carves(&self, x: i32, y: i32, z: i32, kind: Kind) -> bool {
        if kind == 0 || !self.may_hit(x, y, z) {
            return false;
        }
        self.ring.iter().any(|b| b.carves(x, y, z, kind))
    }
}

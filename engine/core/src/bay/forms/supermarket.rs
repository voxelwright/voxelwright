//! The supermarket at the end of a block: one or two high storeys, a tall sign band over the whole glazed front, a big
//! portal raised at one end, a thin canopy over the pavement on slender hangers, panels of the accent beside the glass
//! and a stepped parapet. Bright and generous.

use super::commercial_row::{framed, raised, over_shop};
use super::parts;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&Supermarket);

struct Supermarket;

const CROWN: i32 = 4;
/// The pitch of the glazed bays, and how high the canopy is over the pavement.
const BAY: f32 = 56.0;
const CANOPY: i32 = 30;

impl Supermarket {
    /// The portal at one end: its middle and half its width, on walls long enough to have one.
    fn portal(b: &Building, long: f32) -> Option<(f32, f32)> {
        if long < 70.0 {
            return None;
        }
        let half = (long * 0.11).clamp(16.0, 30.0);
        Some((if b.arch.variant & 1 == 0 { half + 4.0 } else { long - half - 4.0 }, half))
    }

    fn in_portal(w: &Wall) -> Option<f32> {
        let (c, half) = Self::portal(w.b, w.long())?;
        let mu = w.along() - c;
        (mu.abs() < half).then_some(mu)
    }

    /// The sign band under the cornice, over the glass.
    fn sign(w: &Wall) -> (i32, i32) {
        let hi = w.eave - CROWN - 1;
        let tall = if w.b.arch.variant & 2 != 0 { 13 } else { 10 };
        (hi - tall, hi)
    }
}

impl Front for Supermarket {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(BAY);
        let (lo, _) = Self::sign(w);
        if let Some(mu) = Self::in_portal(w).filter(|_| w.p.shop.is_none() && !w.garage()) {
            // The portal is glazed from the pavement to its sign, through both storeys.
            let half = Self::portal(w.b, w.long()).map_or(10.0, |p| p.1) - 6.0;
            let foot = if w.floor() == 0 { 2 } else { 0 };
            return Some(Opening { index: 15, mu, half, foot, head: lo - 3 - w.bottom(), curve: Curve::Flat });
        }
        if w.floor() == 0 {
            if w.garage() || w.p.shop.is_some() {
                return None;
            }
            let head = (lo - 3 - w.bottom()).min(w.storey() + 40);
            // Glass between panels: wide where the store shows its aisles.
            let half = lot.wide * if w.b.arch.variant & 4 != 0 { 0.36 } else { 0.3 };
            return Some(Opening { index: lot.index, mu: lot.u - lot.wide * 0.5, half, foot: 3, head, curve: Curve::Flat });
        }
        // The upper storey is lit by a clerestory strip.
        Some(Opening { index: 16 + lot.index, mu: lot.u - lot.wide * 0.5, half: lot.wide * 0.4, foot: (lo - 16 - w.bottom()).min(w.storey() - 14), head: lo - 3 - w.bottom(), curve: Curve::Flat })
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        // Tall lights with a transom near the head.
        o.fy == o.eff_head - 6 || parts::grid(o, 12.0, 999.0)
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = w.down();
        if d < 0 {
            let top = -self.parapet(w.b, w.along(), w.long());
            return (d <= top + 1 || d == -1).then_some(s.trim);
        }
        if d < CROWN {
            return Some(s.trim);
        }
        let (lo, hi) = Self::sign(w);
        let lot = w.lot(BAY);
        if w.up >= lo && w.up <= hi {
            if Self::in_portal(w).is_some() {
                return Some(s.accent);
            }
            return framed(w, w.along(), 1.0, w.long() - 1.0, lo, hi).0;
        }
        if w.floor() == 0 && w.p.shop.is_none() && w.up < lo {
            // Panels of the accent beside the glass, boarded where the scheme is wood.
            let x = (lot.u - lot.wide * 0.5).abs();
            if x > lot.wide * 0.36 + 2.0 && x < lot.wide * 0.5 - 2.0 && w.street > 3 {
                return Some(if (w.along() as i32).rem_euclid(3) == 0 && w.b.arch.variant & 8 != 0 { s.trim } else { s.accent });
            }
            if w.street <= 3 {
                return Some(s.base);
            }
        }
        None
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() || over_shop(w) {
            return None;
        }
        let s = w.s;
        let d = w.down();
        let top = -self.parapet(w.b, w.along(), w.long());
        if d < top {
            return None;
        }
        if d <= top + 1 {
            return (w.far < 1.6).then_some(s.trim);
        }
        // The portal: a deep frame from over the pavement to the top of its tower.
        if let Some((c, half)) = Self::portal(w.b, w.long()) {
            let x = (w.along() - c).abs();
            // Its foot is level: on a hill it clears the highest pavement in front of it.
            let over = w.up - w.p.house.high - 26;
            if x < half + 3.0 && x > half - 4.0 && over >= 0 {
                return (w.far < 7.0).then_some(s.trim);
            }
            if x < half && d >= top && d <= top + 6 {
                return (w.far < 7.0).then_some(s.trim);
            }
            if x < half && (0..3).contains(&over) {
                return (w.far < 7.0).then_some(s.trim);
            }
            if x < half + 3.0 {
                return None;
            }
        }
        if (0..CROWN).contains(&d) {
            return (w.far < 2.0).then_some(s.trim);
        }
        let (lo, hi) = Self::sign(w);
        // Whole or not at all: on a hill the pavement would cut a low sign off part way.
        if let Some(k) = framed(w, w.along(), 1.0, w.long() - 1.0, lo, hi).1.filter(|_| lo >= w.p.house.high + 26) {
            return Some(k);
        }
        if w.p.shop.is_some() {
            return None;
        }
        // A thin canopy over the pavement, hung from the wall on slender rods.
        let over = w.street - CANOPY;
        // Not round the wall's end, where the pavement beside it may lie a step lower.
        if over == 0 && w.far < 10.0 && w.up < lo - 4 && w.end() > 0.5 {
            return Some(s.trim);
        }
        let rod = (w.along() + 14.0).rem_euclid(28.0) < 1.0;
        // Each row of a rod overlaps the one under it, so it is one piece from the wall to the canopy's edge.
        let line = 9.5 * (1.0 - (over - 1) as f32 / 12.0);
        (rod && over > 0 && over <= 12 && (w.far - line).abs() < 1.0 && w.up < lo).then_some(kind(STEEL, grey(11)))
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        if let Some((c, half)) = Self::portal(b, long) {
            let x = (u - c).abs();
            if x < half + 3.0 {
                return if x < half * 0.5 { 22 } else { 18 };
            }
        }
        raised(u, long, 3, 0, 5, 112.0, 160.0)
    }

    fn tallest_parapet(&self) -> i32 {
        22
    }
}

//! The brick or stucco apartment house of Nob Hill and the Tenderloin, 1907 to 1930: a rusticated stone base storey,
//! columns of stacked slanted bays between flat window bays, a belt under the top storey, a deep cornice on modillions
//! and a grand arched entry. The middle column is always flat, where the survey hangs a fire escape.
//!
//! This file also holds the pieces the downtown forms share: equal columns between solid corners, rustication.

use super::parts::{self, Bay, Brackets, Hood, Plan};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&ApartmentHouse);

struct ApartmentHouse;

/// One of `n` equal columns across a wall between two solid corners.
#[derive(Clone, Copy)]
pub(super) struct Column {
    pub(super) i: i32,
    pub(super) n: i32,
    /// Cells from the column's middle, and its width.
    pub(super) mu: f32,
    pub(super) each: f32,
}

/// Divides a wall between two solid corners `corner` cells wide into columns of about `pitch` cells; an odd number
/// when `odd`, so that one stands in the middle. None on a corner.
pub(super) fn columns(w: &Wall, pitch: f32, corner: f32, odd: bool) -> Option<Column> {
    let span = w.long() - 2.0 * corner;
    let u = w.along() - corner;
    if span < 4.0 || u < 0.0 || u >= span {
        return None;
    }
    let mut n = (span / pitch).round().max(1.0) as i32;
    if odd && n % 2 == 0 {
        n = if span / pitch > n as f32 { n + 1 } else { n - 1 };
    }
    let n = n.max(1);
    let (i, mu) = Wall::part(u, span, n);
    Some(Column { i, n, mu, each: span / n as f32 })
}

/// Rusticated stone: a sunk joint every `course` cells up and, staggered from course to course, every `block` along.
pub(super) fn joint(w: &Wall, course: i32, block: f32) -> bool {
    let row = w.up.div_euclid(course);
    let along = w.along() + if row & 1 == 1 { block * 0.5 } else { 0.0 };
    w.up.rem_euclid(course) == 0 || along.rem_euclid(block) < 1.0
}

/// A stone wall cut in joints, or plain where a shop's piers carry it. Bricks have joints of their own.
pub(super) fn base(w: &Wall, course: i32, block: f32) -> Option<Kind> {
    if w.p.shop.is_none() && material(w.s.base) != BRICK && w.far < 1.0 && joint(w, course, block) {
        return Some(0);
    }
    Some(w.s.base)
}

const CROWN: i32 = 13;

impl ApartmentHouse {
    fn column(w: &Wall) -> Option<Column> {
        if w.long() < 45.0 {
            return columns(w, 22.0, 5.0, true);
        }
        columns(w, 30.0, 7.0, true)
    }

    /// Bays stand in every other column, never the middle one.
    fn bay(w: &Wall, c: Column) -> Option<Bay> {
        if (c.i - c.n / 2).abs() % 2 == 0 || c.each < 22.0 || w.long() < 45.0 || w.b.has_surveyed_bays || w.first() + 30 > w.eave {
            return None;
        }
        let half = (c.each * 0.47).clamp(10.0, 17.0);
        let last = w.floors.last();
        // Some stop under the belt of the top storey, the others run up to the frieze.
        let to = if w.b.arch.variant & 1 == 1 && last >= 3 { w.floors.line(last) - 1 } else { w.floors.line(last + 1) - 2 };
        Some(Bay {
            plan: Plan::Slanted,
            half,
            face: half * 0.5,
            out: 7.0,
            from: w.first(),
            to,
            sill: 7,
            head: w.storey() - 6,
            belt: w.s.trim,
            panel: w.s.accent,
            post: w.s.trim,
        })
    }

    fn entry(w: &Wall, c: Column) -> bool {
        w.floor() == 0 && c.i == c.n / 2 && w.p.shop.is_none() && w.long() >= 45.0 && !w.garage()
    }

    fn entry_half(c: Column) -> f32 {
        (c.each * 0.28).clamp(5.0, 8.0)
    }
}

impl Front for ApartmentHouse {
    fn bay(&self, w: &Wall) -> Option<joinery::Projection> {
        let c = Self::column(w)?;
        Self::bay(w, c)?.planes(c.mu)
    }

    fn opening(&self, w: &Wall) -> Option<Opening> {
        let c = Self::column(w)?;
        let index = c.i * 4;
        if let Some(bay) = Self::bay(w, c).filter(|bay| c.mu.abs() < bay.half + 1.0) {
            if w.up >= bay.from && w.up <= bay.to {
                return None;
            }
            // A pair of windows under the bay in the base, and a pair of arched ones over it in the top storey.
            let (i, mu) = Wall::part(c.mu + bay.half, 2.0 * bay.half, 2);
            let top = w.up > bay.to;
            return Some(Opening {
                index: index + 1 + i,
                mu,
                half: if top { (bay.half * 0.5 - 2.5).max(3.5) } else { 4.0 },
                foot: if top { 6 } else { 9 },
                head: w.storey() - if top { 6 } else { 9 },
                curve: if top { Curve::Round } else { Curve::Flat },
            });
        }
        if Self::entry(w, c) {
            return Some(Opening { index, mu: c.mu, half: Self::entry_half(c), foot: 2, head: w.storey() - 3, curve: Curve::Round });
        }
        let top = w.last() && w.floors.last() >= 2;
        Some(Opening {
            index,
            mu: c.mu,
            half: (c.each * 0.2).clamp(4.0, 6.0),
            foot: if w.floor() == 0 { 9 } else { 6 },
            head: w.storey() - 6,
            curve: if !top {
                Curve::Flat
            } else if w.b.arch.variant & 2 == 0 {
                Curve::Round
            } else {
                Curve::Segmental
            },
        })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        if (8..CROWN).contains(&w.down()) {
            return Some(s.accent);
        }
        if w.up >= w.first() {
            return None;
        }
        if let Some(c) = Self::column(w).filter(|&c| Self::entry(w, c)) {
            // Voussoirs and jambs of dressed stone round the entry, and its keystone.
            let (half, head, fy) = (Self::entry_half(c), w.storey() - 3, w.fy());
            let spring = head - half as i32;
            let x = c.mu.abs();
            let ring = if fy >= spring {
                let r = (c.mu * c.mu + ((fy - spring) as f32).powi(2)).sqrt();
                r >= half && r < half + 3.5
            } else {
                fy >= 2 && x >= half && x < half + 2.5
            };
            if (x < 1.6 && (head..head + 5).contains(&fy)) || ring {
                return Some(s.trim);
            }
        }
        base(w, 6, 18.0)
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        if down <= CROWN {
            if down < -3 {
                return None;
            }
            let courses = [
                (-3, 1.6, s.trim),
                (-2, 0.0, s.trim),
                (0, 11.0, s.trim),
                (1, 10.0, s.trim),
                (3, 2.2, s.accent),
                (6, 2.6, s.trim),
                (8, 0.0, s.trim),
                (CROWN, 1.4, s.trim),
            ];
            let modillions = Brackets { pitch: 7.0, half: 1.3, from: 3, to: 5, reach: 8.5, kind: s.trim };
            let dentils = Brackets { pitch: 2.5, half: 0.6, from: 6, to: 7, reach: 3.6, kind: s.trim };
            return parts::cornice(w, 0.0, &[], Some(dentils)).or_else(|| parts::cornice(w, 0.0, &courses, Some(modillions)));
        }
        if !w.clear() || w.up < w.first() {
            return None;
        }
        if let Some(c) = Self::column(w) {
            if let Some(k) = Self::bay(w, c).and_then(|bay| bay.at(w, c.mu, c.i)) {
                return Some(k);
            }
        }
        // The cornice of the base, and the belt under the top storey.
        let rise = w.up - w.first();
        if (0..3).contains(&rise) && w.far < if rise == 2 { 2.8 } else { 1.8 } {
            return Some(s.trim);
        }
        if w.last() && w.floors.last() >= 3 && w.fy() < 2 && w.far < 1.6 {
            return Some(s.trim);
        }
        if let Some(o) = layout(self, w).filter(|o| o.floor > 0) {
            let hood = if o.curve != Curve::Flat { Hood::Label } else if w.b.arch.variant & 8 != 0 && o.floor == 1 { Hood::Pediment } else { Hood::Shelf };
            if let Some(k) = parts::casing(w, &o, hood, s.trim) {
                return Some(k);
            }
        }
        if (s.body & 15) as u8 == BRICK && w.b.arch.variant & 4 != 0 {
            return parts::quoins(w, s.trim);
        }
        None
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, _b: &Building, _u: f32, _long: f32) -> i32 {
        3
    }

    fn tallest_parapet(&self) -> i32 {
        3
    }
}

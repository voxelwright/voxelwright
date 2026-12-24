//! The Stick-Eastlake row house, 1880s: a square bay from the first floor to the cornice under a false gable, thin
//! strips of wood that divide the whole front into panels, sunbursts and lattices in some of them, thin brackets.
//!
//! The patterns the Victorian forms share (sunburst, lattice, fish-scale shingles, a gable's slope) live here too.

use super::parts::{self, Bay, Brackets, Hood, Plan};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&Stick);

struct Stick;

/// Rays fanning up from a point `dx` across and `dy` above it, `n` of them over the half circle.
pub(super) fn sunburst(dx: f32, dy: f32, n: f32) -> bool {
    let a = dy.max(0.0).atan2(dx) / core::f32::consts::PI * n;
    let r = (dx * dx + dy * dy).sqrt();
    r < 2.2 || (a - a.round()).abs() * r / n * 3.14 < 0.55
}

/// Strips crossing at 45 degrees every `pitch` cells.
pub(super) fn lattice(u: i32, v: i32, pitch: i32) -> bool {
    (u + v).rem_euclid(pitch) == 0 || (u - v).rem_euclid(pitch) == 0
}

/// Courses of round-butted shingles three cells high: the lower edge of each shingle is darker, every other course
/// set over by half a shingle.
pub(super) fn scales(u: i32, v: i32) -> bool {
    let row = v.div_euclid(3);
    let x = (u + row.rem_euclid(2) * 2).rem_euclid(4);
    let y = v.rem_euclid(3);
    y == 0 && x != 1 && x != 2 || y == 1 && x == 0
}

/// Which lot of a wall `u` cells along it is in, as `Wall::lot` divides it, from the wall's length alone.
pub(super) fn lot_of(u: f32, long: f32, wide: f32) -> Lot {
    let n = (long / wide).round().max(1.0);
    let each = long / n;
    let index = (u / each).floor().clamp(0.0, n - 1.0);
    Lot { index: index as i32, u: u - index * each, wide: each }
}

/// The bay's side: the right of the lot for some houses, the left for others, so a row is not one house copied.
pub(super) fn right(b: &Building, lot: Lot) -> bool {
    (i32::from(b.arch.variant) + lot.index) & 1 == 0
}

impl Stick {
    /// The square bay and the place along the lot it stands at.
    fn bay(w: &Wall, lot: Lot) -> Option<(Bay, f32)> {
        if lot.wide < 46.0 || w.b.has_surveyed_bays || w.first() + 30 > w.eave {
            return None;
        }
        let half = (lot.wide * 0.2).clamp(11.0, 16.0);
        let at = Self::centre(w.b, lot);
        let bay = Bay {
            plan: Plan::Square,
            half,
            face: half * 0.4,
            out: 8.0,
            from: w.first(),
            to: w.eave - Self::CROWN + 1,
            sill: 7,
            head: w.storey() - 7,
            belt: w.s.trim,
            panel: w.s.accent,
            post: w.s.trim,
        };
        Some((bay, lot.u - at))
    }

    fn centre(b: &Building, lot: Lot) -> f32 {
        let half = (lot.wide * 0.2).clamp(11.0, 16.0);
        if right(b, lot) { lot.wide - half - 6.0 } else { half + 6.0 }
    }

    /// The false gable over the bay: how many cells it rises over the cornice `mu` cells from the bay's middle.
    fn gable(b: &Building, lot: Lot, mu: f32) -> i32 {
        if lot.wide < 46.0 || b.has_surveyed_bays {
            return 0;
        }
        let half = (lot.wide * 0.2).clamp(11.0, 16.0) + 4.0;
        // Steep on some houses, a low pediment on others.
        let slope = if b.arch.variant & 2 == 0 { 0.8 } else { 0.5 };
        ((half - mu.abs()) * slope).max(0.0) as i32
    }

    const CROWN: i32 = 10;

    /// What pattern fills the panels of this house: 0 plain, 1 lattice, 2 sunburst.
    fn panels(b: &Building) -> u8 {
        [1, 2, 0, 2, 1, 2, 1, 0][usize::from(b.arch.variant & 7)]
    }
}

impl Front for Stick {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(76.0);
        let bay = Self::bay(w, lot);
        if let Some((bay, mu)) = bay.filter(|(bay, mu)| mu.abs() < bay.half + 1.0) {
            if w.up >= bay.from || w.garage() {
                return None;
            }
            let (i, mu) = Wall::part(mu + bay.half, 2.0 * bay.half, 2);
            return Some(Opening { index: lot.index * 8 + 2 + i, mu, half: 4.2, foot: 8, head: w.storey() - 9, curve: Curve::Flat });
        }
        let (index, mu, half) = if let Some((bay, _)) = bay {
            // One tall window over the door, in the middle of the wall beside the bay.
            let edge = Self::centre(w.b, lot);
            let (lo, hi) = if right(w.b, lot) { (0.0, edge - bay.half) } else { (edge + bay.half, lot.wide) };
            (0, lot.u - (lo + hi) * 0.5, if hi - lo > 34.0 { 5.4 } else { 4.4 })
        } else {
            let n = (lot.wide / 22.0).round().max(1.0) as i32;
            let (i, mu) = Wall::part(lot.u, lot.wide, n);
            (i, mu, 4.2)
        };
        Some(Opening { index: lot.index * 8 + index, mu, half, foot: 7, head: w.storey() - 7, curve: Curve::Flat })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        // A frieze of panels behind the brackets.
        if (2..Self::CROWN - 1).contains(&down) {
            return Some(s.accent);
        }
        if down < 0 || w.up < w.first() {
            return (w.p.shop.is_none() && w.up < w.first() && w.street <= 4).then_some(s.base);
        }
        let o = layout(self, w)?;
        let x = o.mu.abs();
        let style = Self::panels(w.b);
        if style == 0 || x > o.half + 2.5 {
            return None;
        }
        // The panel under each sill and the one over each head carry the pattern.
        let u = (o.mu + 64.0).floor() as i32;
        if o.fy >= 2 && o.fy < o.eff_foot - 3 {
            return match style {
                1 => lattice(u, o.fy, 4).then_some(s.accent),
                _ => sunburst(o.mu, (o.fy - 2) as f32, 7.0).then_some(s.accent),
            };
        }
        let over = o.fy - o.eff_head - 4;
        (over >= 0 && o.fy < w.storey() - 2 && x < o.half + 1.5).then(|| {
            if style == 2 { sunburst(o.mu, over as f32, 5.0) } else { lattice(u, over, 3) }
        }).filter(|&on| on).map(|_| s.accent)
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let lot = w.lot(76.0);
        let bay = Self::bay(w, lot);
        let mu = lot.u - Self::centre(w.b, lot);
        let out = bay.map_or(0.0, |(bay, mu)| bay.reach(mu));
        let down = w.down();
        // The false gable stands on the cornice over the bay, its face flush with the bay's front.
        let rise = -1 - down;
        if rise > 0 {
            let g = Self::gable(w.b, lot, mu);
            if rise > g || bay.is_none() {
                return None;
            }
            let front = bay.map_or(0.0, |(b, _)| b.out);
            if rise >= g - 1 {
                return (w.far < front + 2.2).then_some(s.trim);
            }
            if w.far >= front + 0.6 {
                return None;
            }
            // A sunburst on some, a king post and diagonal sticks on others.
            let on = if w.b.arch.variant & 4 == 0 {
                sunburst(mu, (rise - 1) as f32, 9.0)
            } else {
                mu.abs() < 0.8 || ((mu.abs() + rise as f32) as i32).rem_euclid(5) == 0
            };
            return Some(if rise == 1 { s.trim } else if on { s.accent } else { s.body });
        }
        if down < Self::CROWN {
            let courses = [(-1, 6.0, s.trim), (1, 4.5, s.trim), (2, 1.0, s.accent), (Self::CROWN - 2, 2.0, s.trim), (Self::CROWN, 0.0, s.trim)];
            let pitch = if w.b.arch.variant & 8 == 0 { 7.0 } else { 11.0 };
            let brackets = Brackets { pitch, half: 0.6, from: 2, to: Self::CROWN - 2, reach: 4.0, kind: s.trim };
            return parts::cornice(w, out, &courses, Some(brackets));
        }
        if !w.clear() {
            return None;
        }
        if let Some((bay, bmu)) = bay {
            if bay.reach(bmu) > 0.0 && w.up >= bay.from && w.up <= bay.to {
                // The bay's own panels under its windows take the house's pattern.
                let fy = w.fy();
                let sill = bay.sill.max(bay.from + 4 - w.bottom());
                let depth = bay.reach(bmu) - w.far;
                if fy >= 3 && fy < sill - 2 && (0.0..1.0).contains(&depth) && bmu.abs() < bay.half - 2.4 && w.up - bay.from > 4 {
                    let u = (bmu + 64.0).floor() as i32;
                    let on = match Self::panels(w.b) {
                        2 => sunburst(bmu - (bmu / bay.face).round() * bay.face, (fy - 3) as f32, 5.0),
                        _ => lattice(u, fy, 4),
                    };
                    return Some(if on { s.accent } else { s.body });
                }
                if let Some(k) = bay.at(w, bmu, lot.index) {
                    return Some(k);
                }
            }
        }
        if w.up < w.first() {
            return None;
        }
        let o = layout(self, w).filter(|o| o.floor > 0);
        if let Some(o) = &o {
            let hood = if w.b.arch.variant & 1 == 0 { Hood::Pediment } else { Hood::Shelf };
            if let Some(k) = parts::casing(w, o, hood, s.trim) {
                return Some(k);
            }
        }
        if w.far >= 1.0 {
            return None;
        }
        // The sticks: boards at the ends of each lot and at each floor, and a frame round each column of windows.
        let fy = w.fy();
        if lot.u < 2.0 || lot.wide - lot.u < 2.0 || fy <= 1 {
            return Some(s.trim);
        }
        let o = o?;
        let x = o.mu.abs();
        // A sill course and a head course run across the whole front.
        if fy == o.eff_foot - 3 || fy == o.eff_head + 3 || (x < o.half + 3.6 && x > o.half + 2.6) {
            return Some(s.trim);
        }
        None
    }

    fn crown(&self) -> i32 {
        Self::CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        let lot = lot_of(u, long, 76.0);
        1 + Self::gable(b, lot, lot.u - Self::centre(b, lot))
    }

    fn tallest_parapet(&self) -> i32 {
        17
    }
}

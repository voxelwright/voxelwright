//! The Queen Anne house, 1890s: a steep front gable full of shingles with a small attic window, a round or slanted bay
//! on one side, on some a round turret under a conical cap, bands of shingles between storeys, an arched window over
//! the porch and a spindle frieze under the cornice.

use super::parts::{self, Bay, Brackets, Hood, Plan};
use super::stick::{lot_of, right, scales};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&QueenAnne);

struct QueenAnne;

const CROWN: i32 = 9;

/// What stands on the bay side of a lot.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Corner {
    Turret,
    Round,
    Slanted,
}

fn corner(b: &Building) -> Corner {
    match b.arch.variant % 4 {
        0 | 3 => Corner::Turret,
        1 => Corner::Slanted,
        _ => Corner::Round,
    }
}

fn half(lot: Lot, c: Corner) -> f32 {
    match c {
        Corner::Turret => (lot.wide * 0.17).clamp(10.0, 13.0),
        _ => (lot.wide * 0.22).clamp(12.0, 17.0),
    }
}

/// The bay's middle along the lot.
fn centre(b: &Building, lot: Lot) -> f32 {
    let c = corner(b);
    let h = half(lot, c) + if c == Corner::Turret { 2.0 } else { 5.0 };
    if right(b, lot) { lot.wide - h } else { h }
}

/// Whether a lot is wide enough for the whole house: a narrow front keeps the gable, shingles and windows only.
fn full(b: &Building, lot: Lot) -> bool {
    lot.wide >= 46.0 && !b.has_surveyed_bays
}

/// The front gable: its middle along the lot and half its width. Over the bay, or over the other side of a turret.
fn gable_span(b: &Building, lot: Lot) -> (f32, f32) {
    if lot.wide < 24.0 {
        return (0.0, 0.0);
    }
    if !full(b, lot) {
        return (lot.wide * 0.5, lot.wide * 0.5 - 2.0);
    }
    let c = corner(b);
    let at = centre(b, lot);
    if c == Corner::Turret {
        let h = half(lot, c) + 2.0;
        let (lo, hi) = if right(b, lot) { (1.0, lot.wide - 2.0 * h - 1.0) } else { (2.0 * h + 1.0, lot.wide - 1.0) };
        ((lo + hi) * 0.5, (hi - lo) * 0.5)
    } else {
        (at, half(lot, c) + 5.0)
    }
}

/// How far the gable rises over the cornice `u` cells along the lot.
fn gable(b: &Building, lot: Lot, u: f32) -> i32 {
    let (at, h) = gable_span(b, lot);
    let slope = if b.arch.variant & 4 == 0 { 0.95 } else { 0.75 };
    ((h - (u - at).abs()) * slope).clamp(0.0, 30.0) as i32
}

/// The turret's conical cap, over the cornice.
fn cone(lot: Lot) -> i32 {
    (half(lot, Corner::Turret) * 2.0) as i32
}

impl QueenAnne {
    fn bay(w: &Wall, lot: Lot) -> Option<(Bay, f32)> {
        if !full(w.b, lot) || w.first() + 30 > w.eave {
            return None;
        }
        let c = corner(w.b);
        let h = half(lot, c);
        let bay = Bay {
            plan: if c == Corner::Slanted { Plan::Slanted } else { Plan::Round },
            half: h,
            face: h * 0.45,
            // The cornice round a turret stands 5 cells further out still.
            out: if c == Corner::Turret { 10.0 } else { 9.0 },
            from: w.first(),
            to: w.eave - CROWN + 1,
            sill: 7,
            head: w.storey() - 7,
            belt: w.s.trim,
            panel: w.s.accent,
            post: w.s.trim,
        };
        Some((bay, lot.u - centre(w.b, lot)))
    }
}

impl Front for QueenAnne {
    fn bay(&self, w: &Wall) -> Option<joinery::Projection> {
        let (bay, mu) = Self::bay(w, w.lot(76.0))?;
        bay.planes(mu)
    }

    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(76.0);
        let bay = Self::bay(w, lot);
        if let Some((bay, mu)) = bay.filter(|(bay, mu)| mu.abs() < bay.half + 1.0) {
            if w.up >= bay.from || w.garage() {
                return None;
            }
            let (i, mu) = Wall::part(mu + bay.half, 2.0 * bay.half, 2);
            return Some(Opening { index: lot.index * 8 + 2 + i, mu, half: 4.0, foot: 8, head: w.storey() - 9, curve: Curve::Segmental });
        }
        if let Some((bay, _)) = bay {
            let edge = centre(w.b, lot);
            let (lo, hi) = if right(w.b, lot) { (0.0, edge - bay.half) } else { (edge + bay.half, lot.wide) };
            let free = hi - lo;
            // A pair of windows where the wall beside the bay is wide; the highest storey's is arched.
            let (i, mu) = Wall::part(lot.u - lo, free, if free > 40.0 { 2 } else { 1 });
            let arched = w.last() && free <= 40.0;
            let half = if arched { 6.0 } else { 4.4 };
            return Some(Opening {
                index: lot.index * 8 + i,
                mu,
                half,
                foot: 7,
                head: w.storey() - 6,
                curve: if arched { Curve::Round } else { Curve::Flat },
            });
        }
        let n = (lot.wide / 22.0).round().max(1.0) as i32;
        let (i, mu) = Wall::part(lot.u, lot.wide, n);
        Some(Opening { index: lot.index * 8 + i, mu, half: 4.2, foot: 7, head: w.storey() - 7, curve: Curve::Flat })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        let lot = w.lot(76.0);
        let u = lot.u.floor() as i32;
        if down < -1 {
            // The gable's shingles, and a small attic window in it.
            let rise = -1 - down;
            let (at, _) = gable_span(w.b, lot);
            let mu = lot.u - at;
            let g = gable(w.b, lot, lot.u);
            if g >= 14 && rise >= 4 && rise <= 10 && mu.abs() < 3.5 - if rise >= 9 { 1.5 } else { 0.0 } {
                return Some(window_glass(w.b.seed, w.p.side.wrapping_sub(w.b.first as u32), 9, lot.index, false));
            }
            if g >= 14 && rise >= 3 && rise <= 12 && mu.abs() < 5.0 {
                return Some(s.trim);
            }
            return Some(if scales(u, rise) { s.trim } else { s.accent });
        }
        if (2..CROWN - 1).contains(&down) {
            return Some(s.accent);
        }
        if w.up < w.first() {
            return (w.p.shop.is_none() && w.street <= 4).then_some(s.base);
        }
        // A band of shingles over each storey's windows.
        let fy = w.fy();
        let st = w.storey();
        if fy >= st - 6 && fy < st - 1 && !w.last() {
            return Some(if scales(u, fy) { s.trim } else { s.accent });
        }
        None
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let lot = w.lot(76.0);
        let bay = Self::bay(w, lot);
        let down = w.down();
        let rise = -1 - down;
        let turret = corner(w.b) == Corner::Turret && bay.is_some();
        if rise > 0 {
            if let Some((bay, mu)) = bay.filter(|_| turret) {
                // The conical cap, a finial on its point.
                let h = cone(lot);
                let k = 1.0 - rise as f32 / h as f32;
                if mu.abs() < 0.8 && rise <= h + 3 && w.far < bay.out * 0.5 + 1.0 && w.far > bay.out * 0.5 - 1.0 {
                    return Some(s.trim);
                }
                if k > 0.0 && mu.abs() < bay.half * k + 1.0 {
                    let x = mu / (bay.half * k + 1.0);
                    let c = bay.out * 0.5;
                    let r = (bay.out * 0.5 + 1.0) * k;
                    let d = ((w.far - c) / r.max(0.5)).powi(2) + x * x;
                    if d < 1.0 {
                        return Some(if rise <= 1 { s.trim } else { s.roof });
                    }
                }
            }
            // The gable's raking cornice stands out over its shingles.
            let g = gable(w.b, lot, lot.u);
            return (rise <= g && rise >= g - 1 && w.far < 2.2).then_some(s.trim);
        }
        let out = bay.map_or(0.0, |(bay, mu)| bay.reach(mu));
        if down < CROWN {
            // A spindle frieze under the cornice: turned posts between two rails.
            if (3..CROWN - 2).contains(&down) && w.far >= 0.0 && w.far < out + 2.0 && w.far >= out + 1.0 && (lot.u as i32 & 1) == 0 {
                return Some(s.trim);
            }
            let courses = [(-1, 5.0, s.trim), (1, 3.5, s.trim), (2, 2.0, s.trim), (3, 0.0, s.accent), (CROWN - 2, 2.2, s.trim), (CROWN, 0.0, s.trim)];
            let brackets = Brackets { pitch: 14.0, half: 0.6, from: 2, to: CROWN - 2, reach: 3.5, kind: s.trim };
            return parts::cornice(w, out, &courses, Some(brackets));
        }
        if !w.clear() {
            return None;
        }
        if let Some((bay, mu)) = bay {
            if let Some(k) = bay.at(w, mu, lot.index) {
                return Some(k);
            }
        }
        if w.up < w.first() {
            return None;
        }
        if let Some(o) = layout(self, w).filter(|o| o.floor > 0) {
            let hood = match o.curve {
                Curve::Round => Hood::Label,
                _ if w.b.arch.variant & 2 == 0 => Hood::Pediment,
                _ => Hood::Shelf,
            };
            if let Some(k) = parts::casing(w, &o, hood, s.trim) {
                return Some(k);
            }
        }
        // Boards at the ends of each lot and at each floor; a short wall keeps the floor's only.
        let fy = w.fy();
        let ends = w.long() >= 24.0 && (lot.u < 2.0 || lot.wide - lot.u < 2.0);
        ((ends || fy <= 1) && w.far < 1.0).then_some(s.trim)
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        let lot = lot_of(u, long, 76.0);
        let mut rise = 1 + gable(b, lot, lot.u);
        if corner(b) == Corner::Turret && full(b, lot) {
            // A wall behind the cap, so that the cap has something to stand against.
            let c = corner(b);
            let mu = lot.u - centre(b, lot);
            let h = cone(lot) as f32;
            let back = (h * (1.0 - mu.abs() / (half(lot, c) + 1.0))).max(0.0) as i32;
            rise = rise.max(1 + back.min(h as i32));
        }
        rise
    }

    fn tallest_parapet(&self) -> i32 {
        31
    }
}

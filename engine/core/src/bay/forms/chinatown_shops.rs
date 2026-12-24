//! Chinatown's shops with rooms over them, built again from 1907 to 1920: brick over the shops, iron balconies across
//! the front, a tiled pent with upturned ends over the shops or under the parapet, and metalwork in the scheme's jade,
//! red and gold. `chinatown_association.rs` uses the pieces here.

use super::parts;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&ChinatownShops);

struct ChinatownShops;

/// A band of tiles that slopes down and out from the wall, `high` cells tall with its lower edge at `foot`, reaching
/// `reach` at the edge. Within a few cells of either end of its run (`end` away) the edge sweeps up and out.
pub(super) fn pent(w: &Wall, foot: i32, high: i32, reach: f32, end: f32) -> Option<Kind> {
    // A facet of an irregular wall is too short to carry one: it would break into pieces.
    if !w.clear() || w.long() < 40.0 {
        return None;
    }
    let sweep = (8.0 - end).max(0.0);
    let lift = ((sweep * sweep * 0.09).round() as i32).min(high - 1);
    let low = foot + lift;
    if w.up < low || w.up > foot + high {
        return None;
    }
    let t = (w.up - foot) as f32 / high.max(1) as f32;
    let edge = reach + sweep * 0.4;
    let r = 1.0 + (edge - 1.0) * (1.0 - t);
    if w.far >= r {
        return None;
    }
    // A gilt lip along the edge, a ridge of trim against the wall, tiles between.
    Some(if w.up == low && w.far >= r - 2.0 { w.s.trim } else if w.up == foot + high { w.s.trim } else { w.s.roof })
}

/// An iron railing on a slab `out` cells deep, its floor at `floor` on the building's scale and `high` cells tall.
pub(super) fn balcony(w: &Wall, floor: i32, out: f32, high: i32, end: f32) -> Option<Kind> {
    if !w.clear() || end < 1.0 || w.long() < 40.0 {
        return None;
    }
    let rise = w.up - floor;
    if !(0..=high).contains(&rise) || w.far >= out {
        return None;
    }
    let s = w.s;
    if rise <= 1 {
        return Some(if rise == 1 && w.far >= out - 1.0 { s.trim } else { s.base });
    }
    if w.far < out - 1.0 {
        return None;
    }
    // Balusters every other cell, a top rail, and a band of gilt rings at mid height.
    let bar = w.along().rem_euclid(2.0) < 1.0 || end < 2.0;
    let mid = rise == high / 2 + 1 && w.along().rem_euclid(4.0) < 3.0;
    if rise == high {
        Some(s.trim)
    } else if rise == high - 1 || bar {
        Some(s.accent)
    } else if mid {
        Some(s.trim)
    } else {
        None
    }
}

/// The lot a place on a wall is in, from the place alone, as `parapet` must work it out.
pub(super) fn lot_of(u: f32, long: f32) -> (f32, f32) {
    let n = (long / 76.0).round().max(1.0);
    let each = long / n;
    let i = (u / each).floor().clamp(0.0, n - 1.0);
    (u - i * each, each)
}

const CROWN: i32 = 8;

impl ChinatownShops {
    /// A pent over the shops on even variants, and balconies on the storeys above it.
    fn low_pent(w: &Wall) -> bool {
        w.b.arch.variant & 2 == 0 && w.p.shop.is_some()
    }

    /// How far a place on a storey's floor is into its balcony. A quarter of the buildings have none, a quarter one the
    /// width of each lot, a quarter one on every storey, and a quarter short ones in the middle of each lot.
    fn balcony_at(w: &Wall, floor: i32, lot: Lot) -> Option<f32> {
        let start = if Self::low_pent(w) { 2 } else { 1 };
        if floor < start || floor >= w.floors.last().max(2) {
            return None;
        }
        let end = lot.u.min(lot.wide - lot.u);
        match w.roll(41) % 4 {
            0 => None,
            1 => (floor == start).then_some(end),
            2 => Some(end),
            _ => Some(end - lot.wide * 0.26).filter(|&e| e >= 0.0),
        }
    }
}

impl Front for ChinatownShops {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(76.0);
        let v = w.b.arch.variant;
        let n = (lot.wide / 19.0).round().max(1.0) as i32;
        let (i, mu) = Wall::part(lot.u, lot.wide, n);
        let curve = match v >> 2 & 3 {
            0 => Curve::Round,
            1 if w.last() => Curve::Round,
            2 => Curve::Segmental,
            _ => Curve::Flat,
        };
        let foot = if Self::low_pent(w) && w.floor() == 1 { 9 } else { 6 };
        Some(Opening { index: lot.index * 8 + i, mu, half: (lot.wide / n as f32 * 0.24).clamp(2.6, 5.0), foot, head: w.storey() - 4, curve })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        // A coping and a frieze of jade tiles under the roof pent; piers in the trim between the lots.
        match down {
            ..=-1 => {
                let top = self.parapet(w.b, w.along(), w.long());
                return Some(if down <= 1 - top { s.trim } else { s.body });
            }
            7..=8 => return Some(s.trim),
            9..=10 => return Some(s.roof),
            _ => {}
        }
        let lot = w.lot(76.0);
        if w.up >= w.first() && (lot.u < 2.0 || lot.u > lot.wide - 2.0) && w.long() > 40.0 {
            return Some(s.trim);
        }
        None
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() || w.down() < -2 {
            return None;
        }
        let s = w.s;
        let lot = w.lot(76.0);
        let end = lot.u.min(lot.wide - lot.u);
        let down = w.down();
        if down <= CROWN {
            // The roof's pent under the parapet, its ends turned up at each lot.
            return pent(w, w.eave - CROWN + 1, CROWN - 1, 6.5, end).or_else(|| (down <= 0 && w.far < 1.5).then_some(s.trim));
        }
        let first = w.first();
        if Self::low_pent(w) {
            if let Some(k) = pent(w, first - 1, 5, 5.0, end) {
                return Some(k);
            }
        }
        let floor = w.floor();
        if let Some(k) = Self::balcony_at(w, floor, lot).and_then(|into| balcony(w, w.floors.line(floor), 4.5, 10, into)) {
            return Some(k);
        }
        if let Some(o) = layout(self, w).filter(|o| o.floor > 0) {
            let hood = if o.curve == Curve::Flat { parts::Hood::Shelf } else { parts::Hood::Label };
            if let Some(k) = parts::casing(w, &o, hood, s.trim) {
                return Some(k);
            }
        }
        None
    }

    fn crown(&self) -> i32 {
        CROWN + 3
    }

    fn parapet(&self, _b: &Building, u: f32, long: f32) -> i32 {
        // A raised panel in the middle of each lot whose ends flick up.
        let (lu, each) = lot_of(u, long);
        let d = (lu - each * 0.5).abs();
        let half = each * 0.24;
        if each < 40.0 || d >= half {
            3
        } else if d >= half - 2.0 {
            8
        } else {
            6
        }
    }

    fn tallest_parapet(&self) -> i32 {
        8
    }
}

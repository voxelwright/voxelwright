//! A Chinatown family or district association, 1907 to 1920: three to five storeys over a shop, the middle of the front
//! a stack of deep balconies between coloured columns, each under a tiled eave whose ends turn up, a great tiled eave
//! at the top and a small pavilion or a flagpole on the parapet. The richest front in Chinatown.

use super::chinatown_shops::{balcony, lot_of, pent};
use super::parts;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&ChinatownAssociation);

struct ChinatownAssociation;

const CROWN: i32 = 10;
/// How deep the balconies are.
const DEEP: f32 = 7.0;

impl ChinatownAssociation {
    /// The stack of balconies takes the middle of each lot, between brick piers. Returns how far this place is into it
    /// from its nearer end, and its width.
    fn loggia(w: &Wall, lot: Lot) -> Option<(f32, f32)> {
        if lot.wide < 40.0 || w.first() + 24 > w.eave - CROWN {
            return None;
        }
        let side = lot.wide * if w.b.arch.variant & 4 == 0 { 0.17 } else { 0.24 };
        let u = lot.u - side;
        let wide = lot.wide - 2.0 * side;
        (u >= 0.0 && u <= wide).then_some((u.min(wide - u), wide))
    }

    fn flagpole(b: &Building) -> bool {
        b.arch.variant & 1 != 0
    }
}

impl Front for ChinatownAssociation {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(76.0);
        let side = lot.wide * if w.b.arch.variant & 4 == 0 { 0.17 } else { 0.24 };
        let floor = w.floor();
        let curve = if w.b.arch.variant & 8 != 0 { Curve::Round } else { Curve::Segmental };
        if floor > 0 && Self::loggia(w, lot).is_some() {
            // Tall doors onto each balcony.
            let wide = lot.wide - 2.0 * side;
            let n = (wide / 15.0).round().max(1.0) as i32;
            let (i, mu) = Wall::part(lot.u - side, wide, n);
            return Some(Opening { index: lot.index * 8 + 2 + i, mu, half: (wide / n as f32 * 0.3).clamp(2.6, 4.6), foot: 3, head: w.storey() - 4, curve: Curve::Flat });
        }
        if lot.wide >= 40.0 && floor > 0 {
            // One narrow window in each pier.
            let (index, mu) = if lot.u < side { (0, lot.u - side * 0.5) } else { (1, lot.u - (lot.wide - side * 0.5)) };
            return Some(Opening { index: lot.index * 8 + index, mu, half: (side * 0.22).clamp(2.2, 3.4), foot: 7, head: w.storey() - 5, curve });
        }
        let n = (lot.wide / 19.0).round().max(1.0) as i32;
        let (i, mu) = Wall::part(lot.u, lot.wide, n);
        Some(Opening { index: lot.index * 8 + i, mu, half: (lot.wide / n as f32 * 0.24).clamp(2.4, 4.6), foot: 6, head: w.storey() - 4, curve })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        if down < 0 {
            let top = self.parapet(w.b, w.along(), w.long());
            if top >= 20 {
                return Some(kind(STEEL, grey(10)));
            }
            // The pavilion's roof and the parapet's coping are tiled.
            return Some(if down <= 2 - top { if top > 4 { s.roof } else { s.trim } } else { s.body });
        }
        match down {
            9..=10 => Some(s.accent),
            11..=12 => Some(s.trim),
            _ => None,
        }
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() || w.down() < -2 {
            return None;
        }
        let s = w.s;
        let lot = w.lot(76.0);
        let end = lot.u.min(lot.wide - lot.u);
        let down = w.down();
        if down < CROWN {
            // The great eave over the whole front, on red brackets.
            if let Some(k) = pent(w, w.eave - CROWN + 2, CROWN - 2, 9.0, end) {
                return Some(k);
            }
            let brackets = parts::Brackets { pitch: 8.0, half: 1.0, from: CROWN - 3, to: CROWN - 1, reach: 5.0, kind: s.accent };
            return parts::cornice(w, 0.0, &[(-2, 1.5, s.trim)], Some(brackets));
        }
        let first = w.first();
        let floor = w.floor();
        if let Some((into, _)) = Self::loggia(w, lot).filter(|_| w.up >= first) {
            let base = w.floors.line(floor);
            let storey = w.storey();
            let fy = w.up - base;
            // Under each storey's eave and under the great eave: a tiled lip whose ends turn up.
            if fy >= storey - 4 && floor < w.floors.last() {
                if let Some(k) = pent(w, base + storey - 4, 3, DEEP + 1.5, into) {
                    return Some(k);
                }
            }
            // Coloured columns at the ends and between, carrying the next slab.
            let column = into < 2.0 || (into - (into / 15.0).round() * 15.0).abs() < 1.0 && into > 6.0;
            if column && w.far >= DEEP - 2.5 && w.far < DEEP {
                return Some(if fy >= storey - 6 { s.trim } else { s.accent });
            }
            if let Some(k) = balcony(w, base, DEEP, 9, into + 1.0) {
                return Some(k);
            }
            // The side walls of the stack.
            if into < 1.0 && w.far < DEEP {
                return Some(s.body);
            }
            return None;
        }
        if let Some(o) = layout(self, w).filter(|o| o.floor > 0) {
            let hood = if o.curve == Curve::Flat { parts::Hood::Shelf } else { parts::Hood::Label };
            if let Some(k) = parts::casing(w, &o, hood, s.trim) {
                return Some(k);
            }
        }
        // A tiled pent over the shop, the whole width.
        if w.p.shop.is_some() {
            return pent(w, first - 1, 4, 4.5, end);
        }
        None
    }

    fn crown(&self) -> i32 {
        CROWN + 3
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        let (lu, each) = lot_of(u, long);
        let d = (lu - each * 0.5).abs();
        if each < 40.0 {
            return 3;
        }
        if Self::flagpole(b) {
            return match d {
                d if d < 0.6 => 28,
                d if d < 9.0 => 6,
                _ => 3,
            };
        }
        // A small pavilion: a hipped tiled roof whose corners fly up, over a raised panel.
        match d {
            d if d < 6.0 => 13,
            d if d < 10.0 => 11 - ((d - 6.0) * 0.5) as i32,
            d if d < 12.0 => 12,
            d if d < 14.0 => 6,
            _ => 3,
        }
    }

    fn tallest_parapet(&self) -> i32 {
        28
    }
}

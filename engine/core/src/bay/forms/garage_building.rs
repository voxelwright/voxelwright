//! The public garage and workshop, 1910 to 1930: brick piers, wide steel sash of small panes, a curved or stepped
//! parapet with a round plaque, and the wide door the survey placed.

use super::commercial_row::{crest, lot_of, over_shop};
use super::parts;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&GarageBuilding);

struct GarageBuilding;

const CROWN: i32 = 4;
const BAY: f32 = 48.0;

impl GarageBuilding {
    fn shape(b: &Building) -> u8 {
        if b.arch.variant & 1 == 0 { 1 } else { 0 }
    }

    /// The plaque: its middle along the wall and its height over the roof line, with its radius.
    fn plaque(long: f32) -> Option<(f32, i32, f32)> {
        (long >= 45.0).then_some((long * 0.5, 9, 3.6))
    }
}

impl Front for GarageBuilding {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        if w.floor() == 0 && (w.garage() || w.p.shop.is_some()) {
            return None;
        }
        let lot = w.lot(BAY);
        let half = lot.wide * 0.5 - 5.0;
        let (foot, head) = if w.floor() == 0 { (9, w.storey() - 4) } else { (6, w.storey() - 5) };
        Some(Opening { index: lot.index + 16 * w.floor().min(1), mu: lot.u - lot.wide * 0.5, half, foot, head, curve: if w.last() && w.b.arch.variant & 2 != 0 { Curve::Segmental } else { Curve::Flat } })
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        // Industrial steel sash: small panes, a pivoting middle row.
        parts::grid(o, 5.0, 5.5)
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = w.down();
        if d < 0 {
            let top = -self.parapet(w.b, w.along(), w.long());
            if d <= top + 1 {
                return Some(s.trim);
            }
            if let Some((c, y, r)) = Self::plaque(w.long()) {
                let (x, y) = (w.along() - c, (-d - y) as f32);
                let at = (x * x + y * y).sqrt();
                if at < r + 1.0 {
                    return Some(if at > r - 0.8 { s.trim } else { s.accent });
                }
            }
            // A soldier course at the foot of the parapet, a sunk panel in it.
            return if d == -1 || d == -2 { Some(s.trim) } else { None };
        }
        if d < CROWN {
            return Some(if d == 1 { s.accent } else { s.trim });
        }
        if w.p.shop.is_none() && w.street <= 4 {
            return Some(s.base);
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
            return (w.far < 1.5).then_some(s.trim);
        }
        if let Some((c, y, r)) = Self::plaque(w.long()) {
            let (x, y) = (w.along() - c, (-d - y) as f32);
            let at = (x * x + y * y).sqrt();
            if at < r + 1.0 && at > r - 0.8 {
                return (w.far < 1.0).then_some(s.trim);
            }
        }
        if (0..CROWN).contains(&d) {
            return (w.far < 1.6 && (d == 0 || (w.along() as i32).rem_euclid(3) == 0)).then_some(s.trim);
        }
        // Brick piers between the bays, from over the pavement to the parapet, with stone caps.
        let lot = w.lot(BAY);
        let x = lot.u.min(lot.wide - lot.u);
        if x < 3.5 && w.long() >= 30.0 {
            return (w.far < if d < 0 { 1.0 } else { 1.6 }).then_some(if d < CROWN + 1 { s.trim } else { s.body });
        }
        if d < 0 {
            return None;
        }
        if let Some(o) = layout(self, w) {
            if o.has_opening && o.fy == o.eff_foot - 1 && o.mu.abs() < o.half + 1.0 {
                return (w.far < 1.5).then_some(s.trim);
            }
        }
        None
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        if long < 45.0 {
            return 4;
        }
        let (_, lu, lw) = if long < 140.0 { (0, u, long) } else { lot_of(u, long, 96.0) };
        5 + crest(lu, lw, Self::shape(b), 11)
    }

    fn tallest_parapet(&self) -> i32 {
        16
    }
}

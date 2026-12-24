//! The motor row, 1910 to 1930: high glazed bays, round-arched or square, between ornate pale piers, a mezzanine
//! transom of small panes, a rich frieze under a bracketed cornice and a vertical sign pylon without letters. The
//! building makes the car in its window look expensive.

use super::commercial_row::{over_shop, tiles};
use super::parts::{self, Brackets, Hood};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&CarShowroom);

struct CarShowroom;

const CROWN: i32 = 10;
const BAY: f32 = 40.0;
/// Half the width of a pier between the glazed bays.
const PIER: f32 = 4.0;

impl CarShowroom {
    fn arched(b: &Building) -> bool {
        b.arch.variant & 1 != 0
    }

    /// The pylon at one end of a wall long enough: its place along the wall.
    fn pylon(b: &Building, long: f32) -> Option<f32> {
        (long >= 60.0).then_some(if b.arch.variant & 2 == 0 { 9.0 } else { long - 9.0 })
    }
}

impl Front for CarShowroom {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(BAY);
        let (i, mu) = (lot.index, lot.u - lot.wide * 0.5);
        if w.floor() == 0 {
            if w.garage() || w.p.shop.is_some() {
                return None;
            }
            let half = lot.wide * 0.5 - PIER;
            return Some(Opening { index: i, mu, half, foot: 3, head: w.storey() - 3, curve: if Self::arched(w.b) { Curve::Round } else { Curve::Flat } });
        }
        // Paired windows over each bay.
        let (j, mu) = Wall::part(lot.u, lot.wide, 2);
        Some(Opening { index: 16 + i * 2 + j, mu, half: (lot.wide * 0.17).clamp(4.6, 7.0), foot: 7, head: w.storey() - 6, curve: Curve::Flat })
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        if o.floor > 0 {
            return parts::sash(o);
        }
        // Small panes in the mezzanine transom, one great light under it with a slim mullion.
        let transom = o.eff_head - o.eff_foot - (o.half as i32 + 10).min(18);
        let fy = o.fy - o.eff_foot;
        if fy == transom {
            return true;
        }
        if fy > transom {
            return parts::grid(o, 6.5, 6.0);
        }
        o.mu.abs() < 0.6
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = w.down();
        if d < 0 {
            return (d <= -self.parapet(w.b, w.along(), w.long()) + 1).then_some(s.trim).or(Some(s.body));
        }
        if d <= 2 {
            return Some(s.trim);
        }
        if d < CROWN {
            // The frieze: a band of the accent set with medallions.
            let x = (w.along() + 4.0).rem_euclid(8.0) - 4.0;
            let y = d - (CROWN + 2) / 2;
            return Some(if x * x + (y * y) as f32 <= 3.0 { s.trim } else { s.accent });
        }
        let lot = w.lot(BAY);
        if w.floor() == 0 && (lot.u < PIER || lot.u > lot.wide - PIER) {
            return Some(s.trim);
        }
        if w.floor() > 0 && w.fy() < 6 && w.fy() > 0 {
            return tiles(w, w.along(), 2, w.bottom() + 1, w.bottom() + 5);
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
        // The pylon: a fin standing out from the wall, banded, from over the pavement to above the parapet.
        if let Some(at) = Self::pylon(w.b, w.long()) {
            let x = (w.along() - at).abs();
            if x < 2.5 && w.street >= 30 {
                let band = (w.up / 5) & 1 == 0;
                return (w.far < 9.0).then_some(if band && w.far > 2.0 { s.accent } else { s.trim });
            }
        }
        if d <= top + 1 {
            return (w.far < 1.6).then_some(s.trim);
        }
        if d < 0 {
            return None;
        }
        let courses = [(0, 5.0, s.trim), (2, 2.0, s.trim), (3, 0.8, s.trim), (CROWN, 0.0, s.trim)];
        let brackets = Brackets { pitch: 10.0, half: 1.2, from: 3, to: CROWN - 1, reach: 4.0, kind: s.trim };
        if d < CROWN {
            return parts::cornice(w, 0.0, &courses, Some(brackets));
        }
        let lot = w.lot(BAY);
        let x = lot.u.min(lot.wide - lot.u);
        if w.floor() == 0 {
            // The pale piers, with a capital and a base, and an archivolt round each arch.
            let fy = w.fy();
            let cap = w.storey() - 1 - fy;
            if x < PIER - 0.5 {
                return (w.far < if cap < 3 { 3.0 } else { 1.6 }).then_some(s.trim);
            }
            if let Some(o) = layout(self, w) {
                if o.curve == Curve::Round && o.mu.abs() < o.half + 1.5 && o.fy >= o.eff_head - o.half as i32 - 2 {
                    let inside = o.curve.holds(o.mu, o.half, o.eff_head - 1 - o.fy);
                    let outer = Curve::Round.holds(o.mu, o.half + 1.5, o.eff_head + 1 - o.fy);
                    return (!inside && outer && w.far < 1.2).then_some(s.trim);
                }
            }
            return None;
        }
        if x < 1.5 && w.far < 1.0 {
            return Some(s.trim);
        }
        if let Some(o) = layout(self, w).filter(|o| o.floor > 0) {
            if let Some(k) = parts::casing(w, &o, Hood::Pediment, s.trim) {
                return Some(k);
            }
        }
        (w.fy() == 0 && w.far < 1.5).then_some(s.trim)
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        match Self::pylon(b, long) {
            Some(at) if (u - at).abs() < 2.5 => 24,
            _ if long >= 45.0 && (u - long * 0.5).abs() < 12.0 => 8,
            _ => 4,
        }
    }

    fn tallest_parapet(&self) -> i32 {
        24
    }
}

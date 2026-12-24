//! The small one or two storey cottage of the Mission, Bernal and the Outer Mission, 1870s to 1900s: plain clapboard,
//! a flat false front with one small bracketed cornice or a low gable, two or three tall narrow windows.

use super::parts::{self, Brackets, Hood};
use super::stick::lot_of;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&WorkersCottage);

struct WorkersCottage;

const CROWN: i32 = 6;

/// A low gable on some cottages; a flat false front with a small cornice on the rest.
fn gabled(b: &Building) -> bool {
    b.arch.variant % 3 == 1
}

fn gable(b: &Building, lot: Lot) -> i32 {
    if !gabled(b) || lot.wide < 24.0 {
        return 0;
    }
    let h = lot.wide * 0.5 - 1.0;
    ((h - (lot.u - lot.wide * 0.5).abs()) * 0.4).clamp(0.0, 16.0) as i32
}

impl Front for WorkersCottage {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(70.0);
        // Two or three tall windows; the door's side keeps a wider pier.
        let n = if lot.wide >= 58.0 { 3 } else if lot.wide >= 30.0 { 2 } else { 1 };
        let (i, mu) = Wall::part(lot.u, lot.wide, n);
        let segmental = w.b.arch.variant & 4 != 0;
        Some(Opening {
            index: lot.index * 4 + i,
            mu,
            half: if lot.wide < 40.0 { 3.4 } else { 3.9 },
            foot: 7,
            head: w.storey() - 6,
            curve: if segmental { Curve::Segmental } else { Curve::Flat },
        })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        if down < -1 {
            return Some(s.body);
        }
        if !gabled(w.b) && (1..CROWN - 1).contains(&down) {
            return Some(s.accent);
        }
        if w.p.shop.is_none() && w.street <= 4 {
            return Some(s.base);
        }
        // A flat casing in the trim's colour round every window, where no moulding may stand out.
        let o = layout(self, w)?;
        let x = o.mu.abs();
        (o.has_opening && o.floor > 0 && x < o.half + 1.6 && o.fy >= o.eff_foot - 1 && o.fy <= o.eff_head + 1).then_some(s.trim)
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let lot = w.lot(70.0);
        let down = w.down();
        let rise = -1 - down;
        if rise > 0 {
            let g = gable(w.b, lot);
            return (rise <= g && rise >= g - 1 && w.far < 2.0).then_some(s.trim);
        }
        if down < CROWN {
            if gabled(w.b) {
                // A plain board under the gable.
                return (down <= 1 && w.far < 1.5).then_some(s.trim);
            }
            let courses = [(-1, 4.0, s.trim), (1, 2.5, s.trim), (2, 0.0, s.accent), (CROWN - 1, 1.2, s.trim), (CROWN, 0.0, s.trim)];
            let pitch = if w.b.arch.variant & 8 == 0 { 8.0 } else { 12.0 };
            let brackets = Brackets { pitch, half: 1.0, from: 2, to: CROWN - 1, reach: 3.0, kind: s.trim };
            return parts::cornice(w, 0.0, &courses, Some(brackets));
        }
        if !w.clear() {
            return None;
        }
        if let Some(o) = layout(self, w) {
            let hood = if w.b.arch.variant & 2 == 0 { Hood::Shelf } else { Hood::Pediment };
            if let Some(k) = parts::casing(w, &o, if o.curve == Curve::Flat { hood } else { Hood::Label }, s.trim) {
                return Some(k);
            }
        }
        // Corner boards.
        (w.long() >= 24.0 && (lot.u < 2.0 || lot.wide - lot.u < 2.0) && w.far < 1.0).then_some(s.trim)
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        let lot = lot_of(u, long, 70.0);
        // The false front rises a little over the roof behind it.
        if gabled(b) { 1 + gable(b, lot) } else { 3 }
    }

    fn tallest_parapet(&self) -> i32 {
        17
    }
}

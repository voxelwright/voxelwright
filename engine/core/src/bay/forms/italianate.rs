//! The Italianate row house and flats, 1870s and 1880s: a tall flat false front with a heavy bracketed cornice, one
//! slanted bay beside the door, and narrow windows under shelves and pediments.

use super::parts::{self, Bay, Brackets, Hood, Plan};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&Italianate);

struct Italianate;

impl Italianate {
    /// The bay stands over the garage. The survey's own entry is at the low end of the wall.
    fn bay(w: &Wall, lot: Lot) -> Option<(Bay, f32)> {
        if lot.wide < 46.0 || w.b.has_surveyed_bays || w.first() + 30 > w.eave {
            return None;
        }
        let half = (lot.wide * 0.29).clamp(13.0, 19.0);
        let bay = Bay {
            plan: Plan::Slanted,
            half,
            // Cheeks at 45 degrees step one cell for one cell, so their edges stay clean.
            face: half - 9.0,
            out: 9.0,
            from: w.first(),
            to: w.eave - 9,
            sill: 8,
            head: w.storey() - 5,
            belt: w.s.trim,
            panel: w.s.accent,
            post: w.s.trim,
        };
        Some((bay, lot.u - lot.wide * 0.655))
    }
}

impl Italianate {
    /// The curve over the windows: segmental at the top only, round throughout, or segmental throughout.
    fn head(w: &Wall) -> Curve {
        match w.b.arch.variant % 3 {
            0 if !w.last() => Curve::Flat,
            1 => Curve::Round,
            _ => Curve::Segmental,
        }
    }

    /// Brackets close together, wide apart, or in pairs.
    fn brackets(w: &Wall) -> Brackets {
        let s = w.s;
        match w.b.arch.variant >> 2 & 3 {
            0 => Brackets { pitch: 9.0, half: 1.2, from: 2, to: 8, reach: 6.0, kind: s.trim },
            1 => Brackets { pitch: 13.0, half: 1.7, from: 2, to: 8, reach: 6.5, kind: s.trim },
            2 => Brackets { pitch: 7.0, half: 0.8, from: 2, to: 7, reach: 5.0, kind: s.trim },
            _ => Brackets { pitch: 11.0, half: 2.2, from: 2, to: 8, reach: 6.0, kind: s.trim },
        }
    }

    /// A low arched nameboard over the middle of the cornice on some houses.
    fn crest(b: &Building, u: f32, long: f32) -> i32 {
        if b.arch.variant & 3 != 3 {
            return 0;
        }
        let lot = super::stick::lot_of(u, long, 76.0);
        let x = (lot.u - lot.wide * 0.5).abs() / (lot.wide * 0.22);
        if x >= 1.0 { 0 } else { (5.0 * (1.0 - x * x).sqrt()) as i32 }
    }
}

impl Front for Italianate {
    fn bay(&self, w: &Wall) -> Option<joinery::Projection> {
        let (bay, mu) = Self::bay(w, w.lot(76.0))?;
        bay.planes(mu)
    }

    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(76.0);
        let bay = Self::bay(w, lot);
        if let Some((bay, mu)) = bay.filter(|(bay, mu)| mu.abs() < bay.half + 1.0) {
            // The parlour's basement has a pair of windows where no car goes in.
            if w.up >= bay.from || w.garage() {
                return None;
            }
            let (i, mu) = Wall::part(mu + bay.half, 2.0 * bay.half, 2);
            return Some(Opening { index: lot.index * 8 + 2 + i, mu, half: 4.6, foot: 8, head: w.storey() - 8, curve: Curve::Segmental });
        }
        // One tall window over the door beside a bay, or an even row on a front without one.
        let (index, mu) = if bay.is_some() {
            let free = lot.wide * 0.655 - lot.wide * 0.29;
            (0, lot.u - free * 0.5)
        } else {
            Wall::part(lot.u, lot.wide, (lot.wide / 24.0).round().max(1.0) as i32)
        };
        Some(Opening {
            index: lot.index * 8 + index,
            mu,
            half: 4.6,
            foot: 6,
            head: w.storey() - 6,
            curve: Self::head(w),
        })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        // The frieze behind the brackets, and a dark line where the front leaves the pavement.
        let lot = w.lot(76.0);
        match w.down() {
            // A crest stands on some cornices: a panel framed in the trim.
            ..=-3 => Some(if w.down() == -2 - Self::crest(w.b, w.along(), w.long()) { w.s.trim } else { w.s.accent }),
            3..=8 if w.b.arch.variant & 1 == 1 && (lot.u - lot.wide * 0.5).abs() % 9.0 < 1.0 => Some(w.s.trim),
            3..=8 => Some(w.s.accent),
            // Rusticated: a groove every fourth course of the street storey.
            _ if w.p.shop.is_none() && w.up < w.first() && w.b.arch.variant & 4 != 0 && w.street > 5 && w.up % 5 == 0 && w.far < 1.0 => Some(0),
            9..=10 => Some(w.s.trim),
            _ if w.p.shop.is_none() && w.street <= 5 => Some(w.s.base),
            _ => None,
        }
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let lot = w.lot(76.0);
        let bay = Self::bay(w, lot);
        let out = bay.map_or(0.0, |(bay, mu)| bay.reach(mu));
        // The cornice breaks forward round the bay.
        let courses = [(-3, 9.0, s.trim), (-1, 8.0, s.trim), (0, 6.5, s.trim), (2, 1.2, s.accent), (9, 2.0, s.trim), (11, 0.0, s.trim)];
        let brackets = Self::brackets(w);
        if w.down() <= 10 {
            // The ends of the cornice turn on a console as deep as the cornice, over a pilaster.
            if w.down() >= 2 && w.down() <= 10 && (lot.u < 3.0 || lot.wide - lot.u < 3.0) && w.far < 4.0 - (w.down() - 2) as f32 * 0.35 {
                return Some(s.trim);
            }
            let crest = Self::crest(w.b, w.along(), w.long());
            if w.down() < -2 {
                return (crest > 0 && w.down() == -2 - crest && w.far < 1.5).then_some(s.trim);
            }
            return parts::cornice(w, out, &courses, Some(brackets));
        }
        if let Some((bay, mu)) = bay {
            if let Some(k) = bay.at(w, mu, lot.index) {
                return Some(k);
            }
        }
        if let Some(o) = layout(self, w).filter(|o| o.floor > 0) {
            let hood = if w.b.arch.variant & 1 == 0 { Hood::Pediment } else { Hood::Shelf };
            if let Some(k) = parts::casing(w, &o, if o.curve == Curve::Flat { hood } else { Hood::Label }, s.trim) {
                return Some(k);
            }
        }
        if w.up >= w.first() {
            if w.fy() == 0 && w.far < 1.5 {
                return Some(s.trim);
            }
            if w.b.arch.variant & 6 == 2 {
                return parts::quoins(w, s.trim);
            }
            // Pilasters at the ends of each lot.
            return ((lot.u < 2.5 || lot.wide - lot.u < 2.5) && w.far < 1.0).then_some(s.trim);
        }
        None
    }

    fn crown(&self) -> i32 {
        11
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        2 + Self::crest(b, u, long)
    }

    fn tallest_parapet(&self) -> i32 {
        7
    }
}

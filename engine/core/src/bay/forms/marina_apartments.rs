//! The corner apartment house of the Marina, 1920s and 1930s: three to five storeys of stucco, bays stacked the height
//! of the front, paired windows between them, moderne speed lines or Spanish tiles, and a shaped parapet with tile caps
//! over each bay.

use super::parts::{self, Hood, Plan};
use super::stucco_row::{lot_at, pent, shaped, Glazed, Shape};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&MarinaApartments);

struct MarinaApartments;

/// A bay and the wall either side of it.
const BAY_LOT: f32 = 66.0;

#[derive(Clone, Copy)]
struct Design {
    lot: Lot,
    bay: f32,
    half: f32,
    moderne: bool,
    curved: bool,
    short: bool,
}

impl Design {
    fn of(b: &Building, along: f32, long: f32) -> Self {
        let lot = lot_at(along, long, BAY_LOT);
        let v = u32::from(b.arch.variant);
        let short = lot.wide < 45.0;
        Self { lot, bay: lot.u - lot.wide * 0.5, half: (lot.wide * 0.25).clamp(12.0, 18.0), moderne: v & 1 == 1, curved: v & 2 == 0, short }
    }

    fn parapet(&self) -> i32 {
        if self.short {
            return 4;
        }
        let shape = if self.moderne { Shape::Steps(2) } else if self.curved { Shape::Curve } else { Shape::Steps(3) };
        shaped(shape, self.bay, self.half + 3.0, 4, 11)
    }

    fn glazed(&self, w: &Wall) -> Option<Glazed> {
        (!self.short && w.first() + 24 < w.eave).then(|| Glazed {
            plan: if self.moderne { Plan::Round } else { Plan::Square },
            half: self.half,
            out: if self.moderne { 7.0 } else { 5.0 },
            from: w.first(),
            to: w.eave - 4,
            sill: 7,
            head: w.storey() - 6,
            windows: if self.moderne { 3 } else { 2 },
            panes: 1,
            curve: Curve::Flat,
            twisted: false,
            frame: w.s.trim,
            panel: w.s.accent,
        })
    }
}

impl Front for MarinaApartments {
    fn bay(&self, w: &Wall) -> Option<joinery::Projection> {
        let d = Design::of(w.b, w.along(), w.long());
        d.glazed(w)?.planes(d.bay)
    }

    fn opening(&self, w: &Wall) -> Option<Opening> {
        let d = Design::of(w.b, w.along(), w.long());
        let index = d.lot.index * 8;
        if w.floor() == 0 && w.garage() {
            return None;
        }
        if w.floor() > 0 && d.glazed(w).is_some() && d.bay.abs() < d.half + 1.0 {
            return None;
        }
        if d.short {
            let (i, mu) = Wall::part(d.lot.u, d.lot.wide, (d.lot.wide / 20.0).round().max(1.0) as i32);
            return Some(Opening { index: index + i, mu, half: 4.2, foot: 7, head: w.storey() - 6, curve: Curve::Flat });
        }
        // A pair of windows on the wall either side of the bay.
        let x = d.bay.abs() - d.half;
        let free = d.lot.wide * 0.5 - d.half;
        let (i, mu) = Wall::part(x, free, 1);
        let top = w.floor() > 0 && w.last() && !d.moderne;
        Some(Opening { index: index + 2 + i + if d.bay < 0.0 { 0 } else { 3 }, mu, half: (free * 0.3).clamp(3.0, 6.0), foot: 7, head: w.storey() - 6, curve: if top { Curve::Round } else { Curve::Flat } })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = Design::of(w.b, w.along(), w.long());
        let rise = parapet_at(w.b, w.p);
        if rise > 0 && w.down() <= -rise + 1 {
            return Some(if d.moderne { s.trim } else { s.roof });
        }
        if d.moderne && w.up >= w.first() && (4..=10).contains(&w.down()) && w.down() % 3 == 1 && w.far < 1.0 {
            // Speed lines under the parapet.
            return Some(0);
        }
        if w.up < w.first() && w.p.shop.is_none() {
            return Some(s.base);
        }
        None
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() {
            return None;
        }
        let s = w.s;
        let d = Design::of(w.b, w.along(), w.long());
        let rise = parapet_at(w.b, w.p);
        let down = w.down();
        if let Some(g) = d.glazed(w) {
            if let Some(k) = g.at(w, d.bay, d.lot.index) {
                return Some(k);
            }
        }
        if rise > 0 && (down == -rise || down == -rise + 1) && w.far < 1.4 {
            return Some(if d.moderne { s.trim } else { s.roof });
        }
        if !d.moderne && !d.short {
            // A pent of tiles between the bays, over the last storey's windows.
            if d.bay.abs() > d.half + 1.0 {
                if let Some(k) = pent(w, 0, 4, 1.0, 4.5, 7.0, s) {
                    return Some(k);
                }
            }
        } else if (0..=1).contains(&down) && w.far < 1.8 {
            return Some(s.trim);
        }
        if w.up < w.first() {
            return None;
        }
        if w.fy() == 0 && w.far < 1.0 && down > 5 {
            return Some(s.trim);
        }
        let o = layout(self, w).filter(|o| o.floor > 0)?;
        parts::casing(w, &o, if o.curve == Curve::Round { Hood::Label } else if d.moderne { Hood::Shelf } else { Hood::Pediment }, s.trim)
    }

    fn crown(&self) -> i32 {
        5
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        Design::of(b, u, long).parapet()
    }

    fn tallest_parapet(&self) -> i32 {
        11
    }
}

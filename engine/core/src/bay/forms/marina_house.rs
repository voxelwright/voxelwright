//! The stucco house of the Marina and the Richmond, 1920s: two or three storeys over a garage, a wide shallow bay with
//! a run of arched or square windows and twisted columns between them, a tile-trimmed parapet or a pent of tiles, and an
//! iron balconet at the tall window over the entry.

use super::parts::{self, Hood, Plan};
use super::stucco_row::{balconet, lot_at, pent, shaped, Glazed, Shape};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&MarinaHouse);

struct MarinaHouse;

#[derive(Clone, Copy)]
struct Design {
    lot: Lot,
    /// The bay's middle, cells from this place, and half its width.
    bay: f32,
    half: f32,
    /// The tall window over the entry.
    side: f32,
    windows: i32,
    arched: bool,
    /// 0: a parapet with a coping of tiles, 1: a pent of tiles across the front, 2: a curved parapet over the bay.
    crown: u8,
    short: bool,
}

impl Design {
    fn of(b: &Building, along: f32, long: f32) -> Self {
        let lot = lot_at(along, long, 76.0);
        let v = u32::from(b.arch.variant) + lot.index as u32 * 5;
        let short = lot.wide < 45.0;
        let half = if short { lot.wide * 0.32 } else { (lot.wide * 0.34).clamp(18.0, 30.0) };
        Self {
            lot,
            bay: lot.u - if short { lot.wide * 0.5 } else { lot.wide * 0.6 },
            half,
            side: lot.u - lot.wide * 0.14,
            windows: if short { 2 } else if half > 24.0 { 4 } else { 3 },
            arched: v & 1 == 0,
            crown: (v / 2 % 3) as u8,
            short,
        }
    }

    fn parapet(&self) -> i32 {
        match self.crown {
            2 if !self.short => shaped(Shape::Curve, self.bay, self.half + 2.0, 5, 12),
            1 => 6,
            _ => 5,
        }
    }

    fn glazed(&self, w: &Wall) -> Option<Glazed> {
        (w.first() + 24 < w.eave).then(|| Glazed {
            plan: Plan::Slanted,
            half: self.half,
            out: 4.0,
            from: w.first(),
            to: w.eave - 4,
            sill: 7,
            head: w.storey() - 5,
            windows: self.windows,
            panes: 1,
            curve: if self.arched { Curve::Round } else { Curve::Flat },
            twisted: true,
            frame: w.s.trim,
            panel: w.s.accent,
        })
    }
}

impl Front for MarinaHouse {
    fn bay(&self, w: &Wall) -> Option<joinery::Projection> {
        let d = Design::of(w.b, w.along(), w.long());
        d.glazed(w)?.planes(d.bay)
    }

    fn opening(&self, w: &Wall) -> Option<Opening> {
        let d = Design::of(w.b, w.along(), w.long());
        let index = d.lot.index * 8;
        if w.floor() == 0 {
            if w.garage() {
                return None;
            }
            let (i, mu) = Wall::part(d.lot.u, d.lot.wide, (d.lot.wide / 26.0).round().max(1.0) as i32);
            return Some(Opening { index: index + 4 + i, mu, half: 4.5, foot: 8, head: w.storey() - 8, curve: Curve::Round });
        }
        if d.glazed(w).is_some() && d.bay.abs() < d.half + 1.0 {
            return None;
        }
        if d.bay.abs() < d.half + 1.0 {
            // No room for a bay: the same run of windows, flush.
            let (i, mu) = Wall::part(d.bay + d.half, 2.0 * d.half, d.windows);
            return Some(Opening { index: index + 1 + i, mu, half: (d.half / d.windows as f32 - 2.0).max(2.5), foot: 7, head: w.storey() - 6, curve: Curve::Round });
        }
        if d.short {
            return None;
        }
        Some(Opening { index, mu: d.side, half: 4.4, foot: 3, head: w.storey() - 6, curve: if d.arched { Curve::Round } else { Curve::Flat } })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = Design::of(w.b, w.along(), w.long());
        let rise = parapet_at(w.b, w.p);
        if rise > 0 && w.down() <= -rise + 1 {
            return Some(if d.crown == 1 { s.trim } else { s.roof });
        }
        if w.up < w.first() && w.p.shop.is_none() {
            // A rusticated street storey: a sunk joint every half metre.
            if w.up % 5 == 4 && w.far < 1.0 && w.street > 2 {
                return Some(0);
            }
            return Some(s.base);
        }
        // A band of the accent under the parapet.
        (2..=3).contains(&w.down()).then_some(s.accent)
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
            return Some(if d.crown == 1 { s.trim } else { s.roof });
        }
        if d.crown == 1 {
            if let Some(k) = pent(w, -rise + 2, 2, 1.5, 6.0, 8.0, s) {
                return Some(k);
            }
        } else if (0..=1).contains(&down) && w.far < 2.0 {
            return Some(s.trim);
        }
        if w.up < w.first() {
            return None;
        }
        if w.up - w.first() < 2 && w.far < 1.2 {
            return Some(s.trim);
        }
        let o = layout(self, w).filter(|o| o.floor > 0)?;
        if o.mu.abs() < o.half + 2.0 && w.last() && o.eff_foot <= 4 && o.half < 6.0 {
            if let Some(k) = balconet(w, o.mu, o.half, o.eff_foot, 3.5) {
                return Some(k);
            }
        }
        parts::casing(w, &o, if o.curve == Curve::Round { Hood::Label } else { Hood::Shelf }, s.trim)
    }

    fn crown(&self) -> i32 {
        4
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        Design::of(b, u, long).parapet()
    }

    fn tallest_parapet(&self) -> i32 {
        12
    }
}

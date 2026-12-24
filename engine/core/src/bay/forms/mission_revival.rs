//! Mission Revival, 1900s to 1930s: a curved espadaña gable over deep plain walls, a pent of red tiles on brackets,
//! round arched windows set deep, and a small quatrefoil window in the gable.

use super::stucco_row::{lot_at, pent, shaped, Shape};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&MissionRevival);

struct MissionRevival;

#[derive(Clone, Copy)]
struct Design {
    lot: Lot,
    /// Cells from the lot's middle.
    mid: f32,
    gable: f32,
    high: i32,
    /// A run of three arches on the last storey, or two single ones.
    arcade: bool,
    short: bool,
}

impl Design {
    fn of(b: &Building, along: f32, long: f32) -> Self {
        let lot = lot_at(along, long, 76.0);
        let v = u32::from(b.arch.variant) + lot.index as u32 * 3;
        let short = lot.wide < 45.0;
        let gable = lot.wide * 0.42;
        Self { lot, mid: lot.u - lot.wide * 0.5, gable, high: if short { 8 } else { (gable * 0.5) as i32 + (v & 3) as i32 }, arcade: v & 4 != 0, short }
    }

    fn parapet(&self) -> i32 {
        shaped(if self.short { Shape::Curve } else { Shape::Espadana }, self.mid, self.gable, 3, 3 + self.high)
    }

    /// Where the quatrefoil sits in the gable, cells under the roof line.
    fn quatrefoil(&self, w: &Wall) -> bool {
        if self.short || self.high < 14 {
            return false;
        }
        let (x, y) = (self.mid, (w.down() + self.high / 2 + 3) as f32);
        let lobe = |a: f32, b: f32| (x - a).powi(2) + (y - b).powi(2) < 3.4;
        lobe(1.7, 0.0) || lobe(-1.7, 0.0) || lobe(0.0, 1.7) || lobe(0.0, -1.7) || x * x + y * y < 2.5
    }
}

impl Front for MissionRevival {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let d = Design::of(w.b, w.along(), w.long());
        let index = d.lot.index * 8;
        if w.floor() == 0 && w.garage() {
            return None;
        }
        let n = if d.short { 1 } else if d.arcade && w.last() && w.floor() > 0 { 3 } else { 2 };
        let (i, mu) = if n == 3 {
            // Three arches together in the middle.
            let span = d.lot.wide * 0.48;
            if d.mid.abs() > span * 0.5 + 1.0 {
                return None;
            }
            Wall::part(d.mid + span * 0.5, span, 3)
        } else {
            Wall::part(d.lot.u, d.lot.wide, n)
        };
        let half = if n == 3 { d.lot.wide * 0.48 / 6.0 - 2.0 } else { (d.lot.wide / n as f32 * 0.16).clamp(4.0, 7.5) };
        Some(Opening { index: index + i, mu, half, foot: 7, head: w.storey() - 5, curve: Curve::Round })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = Design::of(w.b, w.along(), w.long());
        let rise = parapet_at(w.b, w.p);
        if rise > 0 && w.down() <= -rise + 1 {
            return Some(s.trim);
        }
        if d.quatrefoil(w) && rise > 0 {
            return Some(if w.far < 1.5 { 0 } else { kind(GLASS, grey(12)) });
        }
        if w.up < w.first() && w.p.shop.is_none() && w.street <= 5 {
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
        // The gable's coping, a little proud of its face.
        if rise > 0 && (down == -rise || down == -rise + 1) && w.far < 1.3 {
            return Some(s.trim);
        }
        if !d.short {
            if let Some(k) = pent(w, -1, 4, 1.5, 7.0, 10.0, s) {
                return Some(k);
            }
        }
        if w.up < w.first() {
            return None;
        }
        // Arches set deep: a plain reveal of the wall's own stucco round each, and a sill of tiles.
        let o = layout(self, w).filter(|o| o.floor > 0 && o.has_opening)?;
        let x = o.mu.abs();
        if o.fy == o.eff_foot - 1 && x < o.half + 1.5 && w.far < 2.0 {
            return Some(s.roof);
        }
        if (o.eff_foot..o.eff_head + 3).contains(&o.fy) && w.far < 2.6 {
            let inside = x < o.half && o.curve.holds(o.mu, o.half, o.eff_head - 1 - o.fy);
            let ring = x < o.half + 2.0 && o.curve.holds(o.mu, o.half + 2.0, o.eff_head + 1 - o.fy);
            if ring && !inside {
                return Some(s.body);
            }
        }
        None
    }

    fn crown(&self) -> i32 {
        6
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        Design::of(b, u, long).parapet()
    }

    fn tallest_parapet(&self) -> i32 {
        // The gable over the widest lot of 114 cells.
        3 + (114.0f32 * 0.42 * 0.5) as i32 + 3
    }
}

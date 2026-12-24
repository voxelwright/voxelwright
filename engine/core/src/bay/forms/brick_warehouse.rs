//! The brick warehouse of SoMa and the waterfront, 1880s to 1920s: brick piers that run up into a corbelled top and a
//! stepped parapet, segmental arched windows in pairs or threes between them, stone sills and iron tie plates.

use super::terraced_block::iron;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&BrickWarehouse);

struct BrickWarehouse;

/// A structural bay, pier to pier, and half a pier.
const BAY: f32 = 40.0;
const PIER: f32 = 3.0;

impl BrickWarehouse {
    fn windows(w: &Wall, lot: Lot) -> i32 {
        if lot.wide >= 34.0 && w.b.arch.variant & 1 != 0 { 3 } else { 2 }
    }

    /// How far this place is from the middle of the nearest pier.
    fn pier(lot: Lot) -> f32 {
        lot.u.min(lot.wide - lot.u)
    }
}

impl Front for BrickWarehouse {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(BAY);
        if w.floor() == 0 {
            // One wide arched opening a bay where no shop or loading door was surveyed.
            if w.p.shop.is_some() || w.garage() {
                return None;
            }
            return Some(Opening { index: lot.index * 4, mu: lot.u - lot.wide * 0.5, half: lot.wide * 0.5 - PIER - 3.0, foot: 6, head: w.storey() - 5, curve: Curve::Segmental });
        }
        let n = Self::windows(w, lot);
        let inner = lot.wide - 2.0 * PIER;
        let (i, mu) = Wall::part(lot.u - PIER, inner, n);
        let half = (inner / n as f32 * 0.5 - 2.0).max(3.0);
        Some(Opening { index: lot.index * 4 + i, mu, half, foot: 7, head: w.storey() - 5, curve: Curve::Segmental })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        if w.floor() == 0 {
            if w.p.shop.is_some() {
                return None;
            }
            // A stone plinth, and rusticated piers: a sunk joint every five courses.
            if w.street <= 4 {
                return Some(w.s.base);
            }
            let lot = w.lot(BAY);
            return (Self::pier(lot) < PIER && w.up % 5 == 0 && w.far < 1.0).then_some(0);
        }
        // A panel sunk under each window, between the sill and the floor.
        let o = layout(self, w)?;
        (o.has_opening && o.mu.abs() < o.half - 0.5 && o.fy >= 2 && o.fy < o.eff_foot - 2 && w.far < 1.0).then_some(0)
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() {
            return None;
        }
        let s = w.s;
        let lot = w.lot(BAY);
        let down = w.down();
        let along = w.along() as i32;
        if down < 0 {
            // A stone coping on the parapet.
            let top = w.eave + parapet_at(w.b, w.p);
            return (w.up >= top - 1 && w.far < 1.5).then_some(s.trim);
        }
        if down <= 9 {
            // The corbel table: courses that step out, blocks, then a row of dentils.
            let reach = match down {
                0..=1 => 3.0,
                2 => 2.2,
                3..=4 if along.rem_euclid(6) < 3 => 2.0,
                3..=5 => 1.0,
                6..=7 if along.rem_euclid(4) < 2 => 1.0,
                _ if Self::pier(lot) < PIER => 1.0,
                _ => 0.0,
            };
            return (w.far < reach).then_some(if down == 0 && w.b.arch.variant & 4 != 0 { s.trim } else { s.body });
        }
        let pier = Self::pier(lot);
        if w.up >= w.first() {
            // A stone string course over the street storey.
            if w.floor() == 1 && w.fy() <= 1 && w.far < 1.5 {
                return Some(s.trim);
            }
            // Iron tie plates on the piers at each floor: stars, or discs.
            let (dx, dy) = (pier as i32, w.fy() - 3);
            let star = if w.b.arch.variant & 2 == 0 {
                (dx == 0 && dy.abs() <= 1) || (dx <= 1 && dy == 0)
            } else {
                dx == 0 && dy.abs() <= 1
            };
            if star && w.floor() >= 1 && w.far < 2.0 && w.far >= 1.0 {
                return Some(iron());
            }
            // The piers stand a cell out.
            if pier < PIER && w.far < 1.0 {
                return Some(s.body);
            }
        }
        let o = layout(self, w).filter(|o| o.has_opening)?;
        let x = o.mu.abs();
        if o.fy == o.eff_foot - 1 {
            return (x < o.half + 1.5 && w.far < 1.5).then_some(s.trim);
        }
        // A ring of headers over the arch, with a stone key.
        let sag = (o.half * 0.35).max(2.0);
        let inside = o.fy < o.eff_head && o.curve.holds(o.mu, o.half, o.eff_head - 1 - o.fy);
        let ring = o.fy as f32 >= o.eff_head as f32 - sag - 2.0 && x < o.half + 2.0 && o.fy < o.eff_head + 2 && o.curve.holds(o.mu, o.half + 2.0, o.eff_head + 1 - o.fy);
        if ring && !inside {
            if x < 1.0 {
                return (w.far < 1.6).then_some(s.trim);
            }
            return (w.far < 1.0).then_some(if w.b.arch.variant & 8 != 0 { s.trim } else { s.body });
        }
        None
    }

    fn bar(&self, w: &Wall, o: &WindowBay) -> bool {
        // Steel sash in small panes, or wooden double-hung.
        if material(w.s.sash) == STEEL { parts::grid(o, 5.0, 6.0) } else { parts::sash(o) }
    }

    fn crown(&self) -> i32 {
        10
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        if long < 45.0 {
            return 3;
        }
        // Sections of the wall each step up to their middle, over whole bays.
        let sections = if b.arch.variant & 8 != 0 && long > 240.0 { (long / 160.0).round().max(1.0) } else { 1.0 };
        let each = long / sections;
        let bays = (each / BAY).round().max(1.0);
        let bay = ((u.rem_euclid(each)) / each * bays).floor().min(bays - 1.0);
        let off = (bay + 0.5 - bays * 0.5).abs() / bays;
        3 + if off < 0.3 { 4 } else { 0 } + if off < 0.12 && bays >= 3.0 { 4 } else { 0 }
    }

    fn tallest_parapet(&self) -> i32 {
        11
    }
}

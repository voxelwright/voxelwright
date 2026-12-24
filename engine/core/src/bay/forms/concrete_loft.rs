//! The daylight factory, 1910 to 1940: a plain concrete frame filled from column to column with steel sash in small
//! panes over low spandrels, under a simple moulded or moderne parapet.

use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&ConcreteLoft);

struct ConcreteLoft;

/// Half a column.
const COLUMN: f32 = 2.5;

impl ConcreteLoft {
    fn lot(w: &Wall) -> Lot {
        w.lot(52.0 + 6.0 * (w.b.arch.variant % 3) as f32)
    }

    fn moderne(w: &Wall) -> bool {
        w.b.arch.variant & 4 != 0
    }
}

impl Front for ConcreteLoft {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = Self::lot(w);
        let (foot, head) = if w.floor() == 0 {
            if w.p.shop.is_some() || w.garage() {
                return None;
            }
            (4, w.storey() - 4)
        } else {
            (6, w.storey() - 3)
        };
        Some(Opening { index: lot.index, mu: lot.u - lot.wide * 0.5, half: lot.wide * 0.5 - COLUMN - 1.0, foot, head, curve: Curve::Flat })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        if w.floor() == 0 && w.p.shop.is_none() && w.street <= 3 {
            return Some(w.s.base);
        }
        // Moderne: three grooves run along the parapet.
        (Self::moderne(w) && matches!(w.down(), 1 | 3 | 5) && w.far < 1.0).then_some(0)
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() {
            return None;
        }
        let s = w.s;
        let down = w.down();
        if down < 0 {
            let top = w.eave + parapet_at(w.b, w.p);
            return (w.up >= top - 1 && w.far < 1.5).then_some(s.trim);
        }
        if down <= 6 {
            // A moulded cornice, or the moderne parapet's plain band.
            let reach = if Self::moderne(w) { if down == 6 { 1.0 } else { 0.0 } } else {
                match down { 0..=1 => 0.0, 2 => 2.5, 3 => 1.6, 4 => 1.0, _ => 0.0 }
            };
            return (w.far < reach).then_some(s.trim);
        }
        let lot = Self::lot(w);
        let column = lot.u.min(lot.wide - lot.u) < COLUMN;
        if w.up >= w.first() && column {
            // Columns stand out, with a plain capital under the parapet.
            let cap = down <= 9;
            return (w.far < if cap { 2.0 } else { 1.0 }).then_some(s.body);
        }
        // A thin sill along each spandrel.
        if let Some(o) = layout(self, w).filter(|o| o.has_opening && o.floor > 0) {
            if o.fy == o.eff_foot - 1 && o.mu.abs() < o.half + 1.0 && w.far < 1.0 {
                return Some(s.trim);
            }
        }
        None
    }

    fn bar(&self, w: &Wall, o: &WindowBay) -> bool {
        // Steel sash in small panes, with a band of pivoting panes at the middle on some.
        let mid = (o.eff_head - o.eff_foot) / 2;
        let band = w.b.arch.variant & 2 != 0 && (o.fy - o.eff_foot - mid).abs() == 3;
        band || parts::grid(o, 5.5, 6.0)
    }

    fn crown(&self) -> i32 {
        7
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        // The moderne parapet rises over its middle third.
        if b.arch.variant & 4 != 0 && long >= 60.0 && (u / long - 0.5).abs() < 0.17 { 6 } else { 3 }
    }

    fn tallest_parapet(&self) -> i32 {
        6
    }
}

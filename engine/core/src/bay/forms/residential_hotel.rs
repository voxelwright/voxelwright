//! The brick residential hotel of the Tenderloin and the Sixth Street corridor, 1906 to 1925: even rows of single or
//! paired windows with stone lintels and sills over a rusticated or tiled base of shops, a corbelled brick or pressed
//! metal cornice, and on some a tall blade sign without letters on brackets.

use super::apartment_house::{base, columns, Column};
use super::parts::{self, Brackets};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&ResidentialHotel);

struct ResidentialHotel;

const CROWN: i32 = 10;

impl ResidentialHotel {
    fn pairs(w: &Wall) -> bool {
        w.b.arch.variant & 1 == 1 && w.long() >= 45.0
    }

    fn column(w: &Wall) -> Option<Column> {
        columns(w, if Self::pairs(w) { 34.0 } else { 19.0 }, 6.0, true)
    }

    /// The pressed-metal cornice on brackets, or else one of stepped brick on a corbel table.
    fn metal(b: &Building) -> bool {
        b.arch.variant & 8 != 0
    }

    /// The blade sign: where along the wall it hangs, its foot and its top.
    fn sign(w: &Wall) -> Option<(f32, i32, i32)> {
        if w.long() < 64.0 || w.roll(7) % 3 != 0 {
            return None;
        }
        let x = if w.roll(8) & 1 == 0 { 12.0 } else { w.long() - 12.0 };
        let foot = w.first() + 8;
        let top = (foot + 110).min(w.eave - CROWN - 6);
        (top - foot >= 40).then_some((x, foot, top))
    }
}

impl Front for ResidentialHotel {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let c = Self::column(w)?;
        let half = 4.4;
        let (index, mu) = if Self::pairs(w) {
            let right = c.mu >= 0.0;
            (c.i * 2 + right as i32, c.mu + if right { -(half + 1.6) } else { half + 1.6 })
        } else {
            (c.i, c.mu)
        };
        let street = w.floor() == 0;
        Some(Opening {
            index,
            mu,
            half,
            foot: if street { 10 } else { 8 },
            head: w.storey() - 7,
            curve: if w.b.arch.variant & 2 != 0 { Curve::Segmental } else { Curve::Flat },
        })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        if Self::metal(w.b) && (2..CROWN - 1).contains(&w.down()) {
            return Some(s.accent);
        }
        if w.up >= w.first() {
            return None;
        }
        // Glazed tiles in a fine grid, or rusticated stone.
        if w.b.arch.variant & 4 != 0 { base(w, 4, 4.0) } else { base(w, 5, 15.0) }
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        if down < CROWN {
            let top = self.parapet(w.b, 0.0, 0.0);
            if down < -top {
                return None;
            }
            return if Self::metal(w.b) {
                let courses = [(-2, 1.4, s.trim), (-1, 0.0, s.trim), (0, 7.5, s.trim), (1, 6.8, s.trim), (2, 1.2, s.accent), (CROWN - 2, 1.6, s.trim), (CROWN - 1, 0.0, s.trim)];
                let brackets = Brackets { pitch: 14.0, half: 1.6, from: 2, to: CROWN - 2, reach: 6.0, kind: s.trim };
                parts::cornice(w, 0.0, &courses, Some(brackets))
            } else {
                let courses = [(-4, 1.6, s.trim), (-3, 0.0, s.trim), (0, 3.4, s.body), (1, 2.6, s.body), (2, 1.8, s.body), (3, 1.0, s.body), (7, 1.2, s.trim), (8, 0.0, s.trim)];
                let corbels = Brackets { pitch: 5.0, half: 1.2, from: 3, to: 6, reach: 2.4, kind: s.body };
                parts::cornice(w, 0.0, &courses, Some(corbels))
            };
        }
        if !w.clear() || w.up < w.first() {
            return None;
        }
        if let Some((x, foot, top)) = Self::sign(w) {
            let dx = (w.along() - x).abs();
            if (foot..=top).contains(&w.up) && dx < 1.6 && (3.0..12.0).contains(&w.far) {
                let edge = w.far < 4.0 || w.far >= 11.0 || w.up - foot < 2 || top - w.up < 2;
                return Some(if edge { s.trim } else { s.accent });
            }
            if (w.up == foot + 3 || w.up == top - 3) && dx < 0.8 && w.far < 3.0 {
                return Some(kind(STEEL, grey(11)));
            }
            if w.up == top + 1 && dx < 2.2 && (2.5..12.5).contains(&w.far) {
                return Some(s.trim);
            }
        }
        // A stone belt over the shops.
        let rise = w.up - w.first();
        if (0..3).contains(&rise) && w.far < if rise == 2 { 2.8 } else { 2.0 } {
            return Some(s.trim);
        }
        let o = layout(self, w).filter(|o| o.floor > 0 && o.has_opening)?;
        let x = o.mu.abs();
        let over = o.fy - o.eff_head;
        let keystone = w.b.arch.variant & 4 == 0;
        if keystone && x < 1.3 && (0..=3).contains(&over) && w.far < 1.6 {
            return Some(s.trim);
        }
        if (0..=2).contains(&over) && x < o.half + 2.0 && w.far < 1.0 {
            return Some(s.trim);
        }
        if o.fy == o.eff_foot - 1 && x < o.half + 1.8 && w.far < 1.8 {
            return Some(s.trim);
        }
        None
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, _u: f32, _long: f32) -> i32 {
        if Self::metal(b) { 2 } else { 4 }
    }

    fn tallest_parapet(&self) -> i32 {
        4
    }
}

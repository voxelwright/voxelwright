//! The terracotta office building, 1900 to 1930, up to thirty storeys: a base of tall arched or framed openings over
//! two storeys, a shaft of piers with triple windows and recessed spandrels, and a capital of an arcade under a huge
//! cornice, all in pale terracotta or stone.

use super::apartment_house::{base, columns, Column};
use super::parts::{self, Brackets, Hood};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&TerracottaOffice);

struct TerracottaOffice;

const CROWN: i32 = 18;

impl TerracottaOffice {
    fn column(w: &Wall) -> Option<Column> {
        if w.long() < 45.0 {
            return columns(w, w.long(), 4.0, false);
        }
        columns(w, 44.0, 9.0, false)
    }

    fn pier(c: Column) -> f32 {
        (c.each * 0.24).clamp(5.0, 11.0)
    }

    /// The street storey and the one over it make the base. Without shops they share their openings.
    fn tall_base(w: &Wall) -> bool {
        w.p.shop.is_none() && w.floors.last() >= 3
    }

    fn arcade(w: &Wall) -> bool {
        w.last() && w.floors.last() >= 4
    }
}

impl Front for TerracottaOffice {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let c = Self::column(w)?;
        let half = c.each * 0.5 - Self::pier(c) * 0.5;
        let storey = w.storey();
        let two = Self::tall_base(w);
        let index = c.i * 4;
        Some(match w.floor() {
            0 => Opening { index, mu: c.mu, half: half - 2.0, foot: 6, head: if two { storey + 4 } else { storey - 6 }, curve: Curve::Flat },
            1 => Opening {
                index,
                mu: c.mu,
                half: half - 2.0,
                foot: if two { 0 } else { 6 },
                head: storey - 8,
                curve: if !two {
                    Curve::Segmental
                } else if w.b.arch.variant & 1 == 0 {
                    Curve::Round
                } else {
                    Curve::Flat
                },
            },
            _ if Self::arcade(w) => {
                let (i, mu) = Wall::part(c.mu + half, 2.0 * half, 3);
                Opening { index: index + i, mu, half: (half / 3.0 - 1.6).max(3.0), foot: 5, head: storey - 3, curve: Curve::Round }
            }
            _ => Opening { index, mu: c.mu, half, foot: 8, head: storey - 6, curve: Curve::Flat },
        })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        if (11..CROWN).contains(&down) {
            return Some(s.accent);
        }
        if w.up < w.first() && w.p.shop.is_some() {
            return Some(s.base);
        }
        let floor = w.floor();
        if floor <= 1 && w.floors.last() >= 3 {
            return base(w, 6, 22.0);
        }
        let c = Self::column(w)?;
        let half = c.each * 0.5 - Self::pier(c) * 0.5;
        // The spandrels sit back between the piers, so the shaft reads as tall stripes of window.
        if floor >= 2 && !Self::arcade(w) && c.mu.abs() < half {
            // A sunk panel framed in the body, its field a darker band of trim.
            let rim = c.mu.abs() > half - 1.5 || w.fy() < 2;
            return Some(if w.far < 1.0 { 0 } else if rim { s.body } else { s.trim });
        }
        None
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        // Where an opening runs through a floor, a bronze spandrel marks the floor line.
        if o.floor >= 1 && o.eff_foot <= 0 && o.fy < 3 {
            return true;
        }
        if o.half < 9.0 {
            return parts::sash(o);
        }
        // A wide fixed light between two narrow sashes, under a transom.
        let x = o.mu.abs();
        (x - o.half * 0.42).abs() < 0.8 || o.fy == o.eff_head - 6
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        if down <= CROWN {
            if down < -2 {
                return None;
            }
            // Round medallions in the frieze, between every other pair of modillions.
            if (12..=16).contains(&down) {
                let x = (w.along() - 8.0).rem_euclid(16.0) - 8.0;
                let y = (down - 14) as f32;
                if (x * x + y * y).sqrt() < 2.6 && w.far < 1.2 {
                    return Some(s.trim);
                }
            }
            let courses = [
                (-2, 1.5, s.trim),
                (-1, 0.0, s.trim),
                (0, 13.5, s.trim),
                (1, 12.5, s.trim),
                (2, 11.0, s.trim),
                (3, 2.0, s.accent),
                (8, 3.0, s.trim),
                (9, 2.2, s.trim),
                (11, 0.0, s.trim),
                (CROWN - 1, 1.6, s.trim),
            ];
            let modillions = Brackets { pitch: 8.0, half: 1.5, from: 3, to: 7, reach: 10.5, kind: s.trim };
            let dentils = Brackets { pitch: 2.6, half: 0.65, from: 9, to: 10, reach: 3.4, kind: s.trim };
            return parts::cornice(w, 0.0, &[], Some(dentils)).or_else(|| parts::cornice(w, 0.0, &courses, Some(modillions)));
        }
        if !w.clear() || w.up < w.first() {
            return None;
        }
        let last = w.floors.last();
        // A cornice over the base, and a belt under the capital.
        let over_base = w.up - w.floors.line(2);
        if last >= 3 && (0..4).contains(&over_base) && w.far < if over_base == 3 { 3.2 } else { 2.2 } {
            return Some(s.trim);
        }
        let over_shaft = w.up - w.floors.line(last);
        if last >= 4 && (0..2).contains(&over_shaft) && w.far < 2.0 {
            return Some(s.trim);
        }
        let o = layout(self, w).filter(|o| o.floor == 1 && o.curve != Curve::Flat)?;
        parts::casing(w, &o, Hood::Label, s.trim)
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, _b: &Building, _u: f32, _long: f32) -> i32 {
        2
    }

    fn tallest_parapet(&self) -> i32 {
        2
    }
}

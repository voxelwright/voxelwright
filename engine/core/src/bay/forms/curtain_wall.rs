//! The glass tower, from 1955 on: a crisp grid of mullions with spandrel bands, thin fins or deep sunshades on some,
//! a double-height lobby at the street and a band of louvres for the machines at the top.

use super::apartment_house::{columns, Column};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&CurtainWall);

struct CurtainWall;

const CROWN: i32 = 22;
/// Half the width of a mullion.
const MULLION: f32 = 0.7;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Shade {
    Flush,
    Fins,
    Blades,
    Crate,
}

impl CurtainWall {
    fn column(w: &Wall) -> Option<Column> {
        let module = [14.0, 15.0, 12.5, 16.0][(w.b.arch.variant >> 2 & 3) as usize];
        columns(w, module, 2.5, false)
    }

    fn shade(w: &Wall) -> Shade {
        if w.long() < 45.0 {
            return Shade::Flush;
        }
        [Shade::Flush, Shade::Fins, Shade::Blades, Shade::Crate][(w.b.arch.variant & 3) as usize]
    }

    fn lobby(w: &Wall) -> bool {
        w.p.shop.is_none() && w.floors.last() >= 3 && w.floor() <= 1
    }

    fn spandrel(w: &Wall) -> i32 {
        if w.b.arch.variant & 8 != 0 { 8 } else { 11 }
    }
}

impl Front for CurtainWall {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let c = Self::column(w)?;
        let storey = w.storey();
        let half = c.each * 0.5 - MULLION;
        let (foot, head) = if Self::lobby(w) {
            if w.floor() == 0 { (1, storey + 4) } else { (0, storey - 5) }
        } else {
            (Self::spandrel(w), storey - 2)
        };
        Some(Opening { index: c.i, mu: c.mu, half, foot, head, curve: Curve::Flat })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        if (0..CROWN).contains(&down) {
            // The plant behind louvres, under a metal coping.
            if down < 2 {
                return Some(s.sash);
            }
            return Some(if down % 2 == 0 && w.far < 1.0 { 0 } else { s.sash });
        }
        if w.up < w.first() && w.p.shop.is_some() {
            return Some(s.base);
        }
        let Some(c) = Self::column(w) else {
            return Some(s.sash);
        };
        if c.mu.abs() >= c.each * 0.5 - MULLION || Self::lobby(w) {
            return Some(s.sash);
        }
        Some(if w.b.arch.variant & 4 != 0 { s.accent } else { s.body })
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        // The lobby's tall glass has a floor line of metal where it passes the first floor.
        o.floor >= 1 && o.eff_foot <= 0 && o.fy < 2
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        if down < CROWN {
            return (down <= 1 && down >= -1 && w.far < 1.5).then_some(s.sash);
        }
        if !w.clear() || w.up < w.first() || Self::lobby(w) {
            return None;
        }
        let c = Self::column(w)?;
        let line = c.mu.abs() >= c.each * 0.5 - MULLION;
        let blade = w.fy() == w.storey() - 2;
        match Self::shade(w) {
            Shade::Flush => (line && w.far < 1.2).then_some(s.sash),
            Shade::Fins => (line && w.far < 4.5).then_some(s.trim),
            Shade::Blades => ((blade && w.far < 6.0) || (line && w.far < 1.2)).then_some(s.trim),
            Shade::Crate => ((blade || (line && c.i % 2 == 0)) && w.far < 4.0).then_some(s.trim),
        }
    }

    fn crown(&self) -> i32 {
        CROWN
    }
}

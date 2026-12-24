//! The new blocks of Mission Bay and SoMa, 2000s on: pale floor slabs that run past the glass on warm timber soffits,
//! balconies whose edges step in and out from storey to storey with rounded ends, and planters with green spilling over.
//!
//! The end of the file holds the pieces the other modern forms share (`modern_infill`, `midcentury_apartments`,
//! `concrete_loft`, `brick_warehouse`): the pale part of a scheme, iron, timber, leaves and plain mullions.

use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&TerracedBlock);

struct TerracedBlock;

/// A balcony bay along the wall: one deck a storey, each with its own length, depth and place.
const BAY: f32 = 84.0;

impl TerracedBlock {
    /// How far the slab of `floor` reaches at this place, and whether it is the planted middle of a deck.
    fn reach(w: &Wall, floor: i32) -> (f32, bool) {
        if floor < 1 || floor > w.floors.last() || w.floors.line(floor) < w.first() {
            return (0.0, false);
        }
        let lot = w.lot(BAY);
        let h = hash(lot.index, floor, w.roll(21));
        // The decks step in and out by storeys: deep, shallow, middling, in an order of each building's own.
        let depth = [13.0, 7.0, 10.0][((floor as u32 + w.roll(3)) % 3) as usize];
        let half = lot.wide * (0.22 + 0.05 * (h >> 4 & 3) as f32);
        let middle = lot.wide * (0.5 + 0.07 * ((h >> 8) % 5) as f32 - 0.14);
        let past = (lot.u - middle).abs() - half;
        if past <= 0.0 {
            return (depth, true);
        }
        // Rounded ends, and an edge of slab past the glass everywhere else.
        let round = if past < depth { (depth * depth - past * past).sqrt() } else { 0.0 };
        (round.max(1.8), false)
    }
}

impl Front for TerracedBlock {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(BAY);
        if w.floor() == 0 {
            if w.p.shop.is_some() || w.garage() {
                return None;
            }
            let (i, mu) = Wall::part(lot.u, lot.wide, 3);
            return Some(Opening { index: lot.index * 8 + i, mu, half: lot.wide / 6.0 - 3.0, foot: 4, head: w.storey() - 6, curve: Curve::Flat });
        }
        // Glass from an upstand to the soffit, between narrow piers. One part of each bay is a solid panel.
        let n = (lot.wide / 22.0).round().max(2.0) as i32;
        let (i, mu) = Wall::part(lot.u, lot.wide, n);
        if i == (w.roll(5) % n as u32) as i32 {
            return None;
        }
        Some(Opening { index: lot.index * 8 + i, mu, half: lot.wide / n as f32 / 2.0 - 1.5, foot: 6, head: w.storey() - 1, curve: Curve::Flat })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        if w.floor() == 0 && w.p.shop.is_none() {
            return Some(w.s.base);
        }
        // The solid panels are the warm accent: terracotta where the scheme has brick, its body otherwise. The narrow
        // piers between the glass are the slabs' pale concrete.
        if self.opening(w).is_some() {
            return Some(ivory(w.s));
        }
        Some([w.s.body, w.s.door, w.s.accent].into_iter().find(|&k| material(k) == BRICK).unwrap_or(w.s.body))
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() || w.up < w.first() {
            return None;
        }
        let slab = ivory(w.s);
        let down = w.down();
        // The roof's slab runs past everything below it.
        if down <= 2 {
            return (down >= 0 && w.far < 4.0).then(|| if down == 2 && w.far >= 1.0 { timber() } else { slab });
        }
        let (floor, fy) = (w.floor(), w.fy());
        let (reach, planted) = Self::reach(w, floor);
        if fy <= 2 {
            return (w.far < reach).then(|| if fy == 0 && w.far >= 1.0 { timber() } else { slab });
        }
        let cell = w.along() as i32;
        if reach >= 6.0 && w.far < reach {
            let edge = reach - w.far;
            if planted && edge <= 3.0 {
                // A planter on the deck's edge, and green over its lip.
                if fy <= 6 {
                    return Some(slab);
                }
                let tuft = hash(cell, floor, 0x7e4) % 7;
                return (fy <= 7 + (tuft as i32 % 3) && tuft != 0).then(|| leaves(tuft));
            }
            // Round the ends a low upstand, and bronze balusters on it: each stands on its own slab, so the curve
            // never leaves a piece of rail loose.
            if !planted && edge <= 1.5 {
                if fy <= 4 {
                    return Some(slab);
                }
                if fy <= 10 && cell % 2 == 0 {
                    return Some(kind(STEEL, colour(2, 9)));
                }
            }
        }
        // Green hangs from the planter above, one to four cells under its slab and joined to it.
        let (above, planted) = Self::reach(w, floor + 1);
        if planted && above >= 6.0 && w.far < above && above - w.far <= 1.6 {
            let h = hash(cell, floor, 0x1ea);
            let hang = 1 + (h % 4) as i32;
            if h >> 3 & 3 != 0 && fy >= w.storey() - hang {
                return Some(leaves(h >> 5));
            }
        }
        None
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        mullions(o, 14.0)
    }

    fn crown(&self) -> i32 {
        3
    }
}

/// Whether a kind's colour is pale: white to light grey, or a palest, pastel or dusty pale hue.
fn pale(k: Kind) -> bool {
    match (k >> 8) as u8 {
        c @ 1..=15 => c <= 4,
        c @ 16.. => matches!((c - 16) % 10, 0 | 1 | 7),
        _ => false,
    }
}

/// The pale concrete of a scheme, for slabs and fascias, or its accent where it has none.
pub(super) fn ivory(s: &Scheme) -> Kind {
    [s.accent, s.trim, s.body, s.base].into_iter().find(|&k| material(k) == CONCRETE && pale(k)).unwrap_or(s.accent)
}

/// A scheme's wood, for cladding, or its trim (dark metal) where it has none.
pub(super) fn cladding(s: &Scheme) -> Kind {
    [s.accent, s.door, s.body].into_iter().find(|&k| material(k) == WOOD).unwrap_or(s.trim)
}

/// Rails, tie plates and frames: no scheme has a part for iron.
pub(super) fn iron() -> Kind {
    kind(STEEL, grey(13))
}

/// The warm boards under a slab.
pub(super) fn timber() -> Kind {
    kind(WOOD, colour(2, 5))
}

/// Three greens, picked by a number.
pub(super) fn leaves(h: u32) -> Kind {
    kind(LEAVES, [colour(8, 6), colour(7, 5), colour(9, 9)][(h % 3) as usize])
}

/// A large window divided only by a mullion for about every `wide` cells.
pub(super) fn mullions(o: &WindowBay, wide: f32) -> bool {
    let span = 2.0 * o.half;
    let n = (span / wide).round().max(1.0);
    let across = (o.mu + o.half) / span * n;
    let nearest = across.round();
    nearest > 0.0 && nearest < n && (across - nearest).abs() * span / n < 0.6
}

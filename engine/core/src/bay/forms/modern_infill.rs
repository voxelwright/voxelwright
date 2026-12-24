//! Modern infill, from 1995 on, all over the city: an asymmetric composition of two or three volumes. A box bay clad in
//! wood or dark metal with large undivided windows set deep in it, beside a plain wall with a few flush windows, and on
//! some a tall slatted screen; a thin roof edge over all. The variants differ in how the volumes are arranged.

use super::terraced_block::{cladding, mullions};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&ModernInfill);

struct ModernInfill;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Box,
    Wall,
    Screen,
}

/// The volumes of a front, left to right, as shares of its width.
const PLANS: [&[(Role, f32)]; 4] = [
    &[(Role::Box, 0.45), (Role::Wall, 0.55)],
    &[(Role::Wall, 0.46), (Role::Box, 0.54)],
    &[(Role::Box, 0.38), (Role::Screen, 0.22), (Role::Wall, 0.4)],
    &[(Role::Wall, 0.32), (Role::Box, 0.4), (Role::Screen, 0.28)],
];

/// One volume at a place: what it is, which it is, how far from its middle and half its width.
#[derive(Clone, Copy)]
struct Part {
    role: Role,
    index: i32,
    mu: f32,
    half: f32,
}

impl ModernInfill {
    fn part(w: &Wall) -> Part {
        let lot = if w.long() < 130.0 { Lot { index: 0, u: w.along(), wide: w.long() } } else { w.lot(76.0) };
        let v = w.b.arch.variant as usize;
        let plan: &[(Role, f32)] = if lot.wide < 45.0 { &[(Role::Box, 0.6), (Role::Wall, 0.4)] } else { PLANS[(v + lot.index as usize) % 4] };
        let u = if v & 4 != 0 { lot.wide - lot.u } else { lot.u };
        let mut from = 0.0;
        for (i, &(role, share)) in plan.iter().enumerate() {
            let wide = share * lot.wide;
            if u < from + wide || i + 1 == plan.len() {
                let mu = u - from - wide * 0.5;
                return Part { role, index: lot.index * 4 + i as i32, mu: if v & 4 != 0 { -mu } else { mu }, half: wide * 0.5 };
            }
            from += wide;
        }
        Part { role: Role::Wall, index: 0, mu: 0.0, half: 1.0 }
    }

    /// The box's foot and top on the building's scale, and how far it stands out. On some it floats over the street
    /// storey and the next.
    fn span(w: &Wall) -> (i32, i32, f32) {
        let hover = w.b.arch.variant & 8 != 0 && w.floors.last() >= 3;
        let from = if hover { w.floors.line(2).max(w.first()) } else { w.first() };
        (from, w.eave - 3, 6.0 + 2.0 * (w.roll(7) % 4) as f32)
    }
}

impl Front for ModernInfill {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let part = Self::part(w);
        let floor = w.floor();
        if floor == 0 && (w.p.shop.is_some() || w.garage()) {
            return None;
        }
        let (from, ..) = Self::span(w);
        let index = part.index * 2;
        let (mu, half, foot, head) = match part.role {
            Role::Box if w.up >= from => return None,
            Role::Box => (part.mu, part.half - 3.0, 3, w.storey() - 2),
            Role::Screen => (part.mu, part.half - 3.0, 6, w.storey() - 2),
            Role::Wall if floor == 0 => (part.mu, part.half - 5.0, 4, w.storey() - 5),
            // The plain wall: a long low window, a tall slot near one edge, or a square off the middle.
            Role::Wall => match (w.b.arch.variant >> 1) % 3 {
                0 => (part.mu, part.half - 6.0, 11, w.storey() - 9),
                1 => (part.mu - part.half * 0.45, (part.half * 0.22).max(4.0), 3, w.storey() - 3),
                _ => (part.mu + part.half * 0.2, (part.half * 0.4).clamp(5.0, 10.0), 8, w.storey() - 8),
            },
        };
        Some(Opening { index, mu, half: half.max(3.0), foot, head, curve: Curve::Flat })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        if w.floor() == 0 && w.p.shop.is_none() {
            return Some(w.s.base);
        }
        None
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() || w.up < w.first() {
            return None;
        }
        let s = w.s;
        let down = w.down();
        // A thin roof edge.
        if down <= 1 {
            return (down >= 0 && w.far < 1.5).then_some(s.trim);
        }
        let part = Self::part(w);
        let clad = cladding(s);
        match part.role {
            Role::Box => {
                let (from, to, out) = Self::span(w);
                if w.up < from || w.up > to || w.far >= out {
                    return None;
                }
                let x = part.mu.abs();
                if x >= part.half - 3.0 || w.up < from + 3 || w.up > to - 3 || w.fy() <= 5 || (part.half > 16.0 && x < 1.0) {
                    return Some(clad);
                }
                // Glass set deep in the frame, the room behind it.
                let depth = out - w.far;
                if w.size == 1 && depth < 1.6 {
                    return None;
                }
                let side = w.p.side.wrapping_sub(w.b.first as u32);
                let floor = w.floor();
                if depth < 2.6 {
                    return Some(window_glass(w.b.seed, side, floor, part.index * 2 + 1, false));
                }
                let u = part.mu / (part.half - 3.0);
                let v = (w.fy() - 6) as f32 / (w.storey() - 6).max(1) as f32;
                let room = arch::InteriorStyle::for_window(w.b.seed, side, floor, part.index * 2 + 1);
                Some(arch::window_interior(room, w.b.seed, floor, part.index * 2 + 1, u, v, None))
            }
            // Upright slats a cell out, one in three.
            Role::Screen => (w.far < 1.0 && part.mu.abs() < part.half - 1.0 && (part.mu + part.half) as i32 % 3 == 0).then_some(clad),
            Role::Wall => None,
        }
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        mullions(o, 30.0)
    }

    fn crown(&self) -> i32 {
        2
    }
}

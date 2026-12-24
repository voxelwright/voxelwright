//! The apartment box of 1950 to 1975: smooth stucco over a recessed carport or a plain street storey, aluminium sliders
//! stacked in upright panels of another colour or texture, thin concrete balconies with iron rails, breeze-block screens,
//! and a starburst or a diamond on the plain panel of some.

use super::terraced_block::iron;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&MidcenturyApartments);

struct MidcenturyApartments;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Windows,
    Panel,
}

#[derive(Clone, Copy)]
struct Part {
    role: Role,
    index: i32,
    mu: f32,
    half: f32,
}

impl MidcenturyApartments {
    fn part(w: &Wall) -> Part {
        let lot = if w.long() < 45.0 { Lot { index: 0, u: w.along(), wide: w.long() } } else { w.lot(76.0) };
        let v = w.b.arch.variant;
        // Two stacks of windows round a plain panel, or the panel to one side.
        let shares: [f32; 3] = if lot.wide < 45.0 { [0.62, 0.38, 0.0] } else if v & 1 == 0 { [0.38, 0.24, 0.38] } else { [0.24, 0.38, 0.38] };
        let roles = if lot.wide < 45.0 || v & 1 == 0 { [Role::Windows, Role::Panel, Role::Windows] } else { [Role::Panel, Role::Windows, Role::Windows] };
        let u = if lot.index & 1 == 1 { lot.wide - lot.u } else { lot.u };
        let (a, b) = (shares[0] * lot.wide, (shares[0] + shares[1]) * lot.wide);
        let (i, from, to) = if u < a { (0, 0.0, a) } else if u < b || shares[2] == 0.0 { (1, a, b.max(a + 1.0)) } else { (2, b, lot.wide) };
        Part { role: roles[i], index: lot.index * 4 + i as i32, mu: u - (from + to) * 0.5, half: (to - from) * 0.5 }
    }

    /// A balcony on this stack of windows: every other stack, or all of them on some.
    fn balcony(w: &Wall, part: Part) -> bool {
        part.role == Role::Windows && (w.b.arch.variant & 8 != 0 || part.index & 1 == 0) && w.b.arch.variant & 2 == 0
    }
}

impl Front for MidcenturyApartments {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let part = Self::part(w);
        if w.floor() == 0 {
            if w.p.shop.is_some() || w.garage() {
                return None;
            }
            // A plain street storey: high windows.
            return Some(Opening { index: part.index, mu: part.mu, half: (part.half * 0.5).max(4.0), foot: 14, head: w.storey() - 6, curve: Curve::Flat });
        }
        if part.role == Role::Panel {
            return None;
        }
        Some(Opening { index: part.index, mu: part.mu, half: (part.half - 4.0).max(4.0), foot: 9, head: w.storey() - 7, curve: Curve::Flat })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let part = Self::part(w);
        if w.floor() == 0 {
            if w.p.shop.is_some() {
                return None;
            }
            // The carport is a shadow under the stucco, between square posts.
            if w.garage() && w.street > 2 && (part.mu.abs() > 3.0 || part.role == Role::Windows) && w.far < 3.0 {
                return Some(0);
            }
            return Some(s.base);
        }
        if w.up < w.first() {
            return None;
        }
        match part.role {
            // The stack of windows sits in a panel of the accent colour, reeded on some.
            Role::Windows if part.mu.abs() < part.half - 2.0 => {
                let reeded = w.b.arch.variant & 4 != 0 && (part.mu + part.half) as i32 % 2 == 0;
                Some(if reeded && w.far < 1.0 { 0 } else { s.accent })
            }
            // Breeze blocks: a square with a round hole, four to a module.
            Role::Panel if w.b.arch.variant & 2 != 0 && part.mu.abs() < part.half - 2.0 && w.down() > 4 => {
                let (i, j) = ((w.up.rem_euclid(6)) as f32 - 2.5, ((part.mu + part.half) as i32).rem_euclid(6) as f32 - 2.5);
                Some(if i * i + j * j < 3.3 && w.far < 2.0 { 0 } else { s.trim })
            }
            _ => None,
        }
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() || w.up < w.first() {
            return None;
        }
        let s = w.s;
        let down = w.down();
        // A thin fascia.
        if down <= 3 {
            return (down >= 0 && w.far < if down <= 1 { 2.0 } else { 1.0 }).then_some(s.trim);
        }
        let part = Self::part(w);
        if Self::balcony(w, part) {
            // A thin concrete slab and an iron rail.
            let (x, fy, edge) = (part.mu.abs(), w.fy(), part.half - 1.0);
            if x < edge && w.far < 6.0 {
                if fy <= 1 {
                    return Some(s.trim);
                }
                let rail = fy == 10 || (fy <= 10 && (part.mu as i32 % 5 == 0 || x >= edge - 1.0));
                if rail && (w.far >= 5.0 || x >= edge - 1.0) {
                    return Some(iron());
                }
            }
            return None;
        }
        if part.role == Role::Panel && w.b.arch.variant & 2 == 0 {
            // A starburst or a diamond in the middle of the plain panel, half way up the upper storeys.
            let (dx, dy) = (part.mu, (w.up - (w.first() + w.eave) / 2) as f32);
            if w.far >= 1.0 {
                return None;
            }
            let hit = if w.b.arch.variant & 4 == 0 {
                let r = (dx * dx + dy * dy).sqrt();
                let ray = (dy.atan2(dx) * 4.0 / std::f32::consts::PI).rem_euclid(1.0);
                let long = ((dy.atan2(dx) * 4.0 / std::f32::consts::PI).round() as i32).rem_euclid(2) == 0;
                r < 1.6 || (r < if long { 9.0 } else { 6.0 } && (ray.min(1.0 - ray) * r * 0.8) < 0.5)
            } else {
                let d = dx.abs() + dy.abs();
                (d >= 5.0 && d < 7.0) || d < 2.0
            };
            return (hit && part.half >= 8.0).then_some(s.trim);
        }
        None
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        // An aluminium slider: two leaves meeting in the middle, three on a wide one.
        let n = if o.half > 9.0 { 3.0 } else { 2.0 };
        let across = (o.mu + o.half) / (2.0 * o.half) * n;
        let nearest = across.round();
        nearest > 0.0 && nearest < n && (across - nearest).abs() * 2.0 * o.half / n < 0.6
    }

    fn crown(&self) -> i32 {
        4
    }
}

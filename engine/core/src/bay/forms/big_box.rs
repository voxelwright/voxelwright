//! The very large store in a city: a long wall broken into bays of panels, a huge deep portal with a bold plain sign
//! panel, clerestory strips, living-wall panels, and screens of fins in front of the parking levels.

use super::commercial_row::{framed, raised, over_shop};
use super::parts;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&BigBox);

struct BigBox;

const CROWN: i32 = 4;
const BAY: f32 = 60.0;

impl BigBox {
    /// The portal: its middle and half its width.
    fn portal(b: &Building, long: f32) -> Option<(f32, f32)> {
        if long < 90.0 {
            return None;
        }
        let half = (long * 0.12).clamp(22.0, 42.0);
        let at = [0.5, 0.3, 0.7, 0.5][usize::from(b.arch.variant & 3)];
        Some(((long * at).clamp(half + 8.0, long - half - 8.0), half))
    }

    fn in_portal(w: &Wall, more: f32) -> Option<f32> {
        let (c, half) = Self::portal(w.b, w.long())?;
        let mu = w.along() - c;
        (mu.abs() < half + more).then_some(mu)
    }

    /// Whether a bay is a living wall: every third, starting where the variant says.
    fn living(w: &Wall, lot: Lot) -> bool {
        w.long() >= 120.0 && (lot.index + i32::from(w.b.arch.variant >> 2 & 3)) % 3 == 0
    }
}

impl Front for BigBox {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        if w.floor() == 0 && (w.garage() || w.p.shop.is_some()) {
            return None;
        }
        let lot = w.lot(BAY);
        let mu = lot.u - lot.wide * 0.5;
        if let Some(m) = Self::in_portal(w, 0.0) {
            // Glass fills the portal up to its sign.
            let half = Self::portal(w.b, w.long()).map_or(10.0, |p| p.1) - 7.0;
            return (w.floor() == 0).then_some(Opening { index: 30, mu: m, half, foot: 2, head: w.storey() - 4, curve: Curve::Flat });
        }
        if Self::living(w, lot) && w.floor() > 0 {
            // The planted bays keep a slit of glass at each side.
            return Some(Opening { index: 16 * w.floor() + lot.index, mu: mu.abs() - lot.wide * 0.42, half: 2.5, foot: 4, head: w.storey() - 4, curve: Curve::Flat });
        }
        if w.last() {
            // A clerestory strip under the cornice.
            return Some(Opening { index: 16 * w.floor() + lot.index, mu, half: lot.wide * 0.42, foot: w.storey() - 13, head: w.storey() - 4, curve: Curve::Flat });
        }
        if w.floor() == 0 {
            return (lot.index & 1 == 0).then_some(Opening { index: lot.index, mu, half: lot.wide * 0.3, foot: 3, head: w.storey() - 5, curve: Curve::Flat });
        }
        // A parking level behind a screen.
        Some(Opening { index: 16 * w.floor() + lot.index, mu, half: lot.wide * 0.44, foot: 4, head: w.storey() - 4, curve: Curve::Flat })
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        parts::grid(o, 10.0, 999.0)
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = w.down();
        if let Some((c, half)) = Self::portal(w.b, w.long()) {
            // The bold plain sign panel in the head of the portal.
            let (lo, hi) = (w.eave - CROWN - 12, w.eave + 14);
            if let (Some(k), _) = framed(w, w.along() - c + half, 4.0, 2.0 * half - 4.0, lo, hi) {
                return Some(k);
            }
        }
        if d < 0 {
            let top = -self.parapet(w.b, w.along(), w.long());
            return (d <= top + 1).then_some(s.trim);
        }
        if d < CROWN {
            return Some(s.trim);
        }
        let lot = w.lot(BAY);
        if Self::living(w, lot) && w.up >= w.first() && d > CROWN + 2 && (lot.u - lot.wide * 0.5).abs() < lot.wide * 0.38 {
            // Leaves of three greens.
            let n = hash(w.along() as i32 / 2, w.up / 2, 0x51ec) % 3;
            return Some(kind(LEAVES, colour(7 + n as u8, 5 + (n & 1) as u8)));
        }
        if w.street <= 4 {
            return Some(s.base);
        }
        // Panels: a field of the accent framed by the body at each bay.
        let x = (lot.u - lot.wide * 0.5).abs();
        let field = x < lot.wide * 0.5 - 4.0 && x > lot.wide * 0.5 - 9.0;
        field.then_some(s.accent)
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() || over_shop(w) {
            return None;
        }
        let s = w.s;
        let d = w.down();
        let top = -self.parapet(w.b, w.along(), w.long());
        if d < top {
            return None;
        }
        // The portal: a frame ten cells deep round its glass and sign.
        if let Some(m) = Self::in_portal(w, 6.0) {
            let half = Self::portal(w.b, w.long()).map_or(10.0, |p| p.1);
            let side = m.abs() > half - 1.0;
            let head = d <= top + 6;
            return ((side || head) && w.far < 10.0).then_some(s.trim);
        }
        if d <= top + 1 {
            return (w.far < 1.5).then_some(s.trim);
        }
        if (0..CROWN).contains(&d) {
            return (w.far < 2.0).then_some(s.trim);
        }
        let lot = w.lot(BAY);
        let x = lot.u.min(lot.wide - lot.u);
        if x < 2.0 && w.long() >= 60.0 {
            return (w.far < 1.6).then_some(s.body);
        }
        // Fins in front of the parking levels.
        let floor = w.floor();
        if floor > 0 && !w.last() && !Self::living(w, lot) && (lot.u - lot.wide * 0.5).abs() < lot.wide * 0.46 {
            return ((w.along() as i32).rem_euclid(4) == 0 && w.far < 2.5).then_some(s.trim);
        }
        (w.fy() == 0 && floor > 0 && w.far < 1.2).then_some(s.trim)
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        if let Some((c, half)) = Self::portal(b, long) {
            if (u - c).abs() < half + 6.0 {
                return 24;
            }
        }
        raised(u, long, 3, 3, 4, BAY * 2.0, 9999.0)
    }

    fn tallest_parapet(&self) -> i32 {
        24
    }
}

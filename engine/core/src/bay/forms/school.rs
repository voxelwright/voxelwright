//! The school, 1910 to 1940: long and symmetrical, tall windows banked in threes, a projecting centre with an arched
//! entry and its ornament, brick or stucco under a dentilled cornice.

use super::commercial_row::tiles;
use super::parts;
use super::commercial_row::over_shop;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&School);

struct School;

const CROWN: i32 = 6;
const BANK: f32 = 46.0;
/// How far the centre stands out.
const OUT: f32 = 4.0;

impl School {
    /// Half the width of the centre, measured from the wall's middle, on walls long enough to have one.
    fn centre(long: f32) -> Option<f32> {
        (long >= 90.0).then_some((long * 0.1).clamp(18.0, 34.0))
    }

    /// Where along a symmetrical wall: cells from the middle.
    fn mid(w: &Wall) -> f32 {
        w.along() - w.long() * 0.5
    }
}

impl Front for School {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        if w.floor() == 0 && (w.garage() || w.p.shop.is_some()) {
            return None;
        }
        let m = Self::mid(w);
        if let Some(c) = Self::centre(w.long()).filter(|c| m.abs() < *c) {
            // The arched entry under three tall arched windows.
            if w.floor() == 0 {
                return Some(Opening { index: 30, mu: m, half: (c * 0.4).min(11.0), foot: 3, head: w.storey() - 3, curve: Curve::Round });
            }
            let (i, mu) = Wall::part(m + c, 2.0 * c, 3);
            return Some(Opening { index: 31 + i, mu, half: (c / 3.0 - 4.0).max(4.0), foot: 7, head: w.storey() - 5, curve: if w.last() { Curve::Round } else { Curve::Flat } });
        }
        // The wings mirror each other: banks of windows counted out from the middle.
        let x = m.abs() - Self::centre(w.long()).unwrap_or(0.0);
        let span = (w.long() * 0.5 - Self::centre(w.long()).unwrap_or(0.0)).max(1.0);
        let n = (span / BANK).round().max(1.0);
        let each = span / n;
        let i = (x / each).floor().clamp(0.0, n - 1.0);
        let mu = (x - (i + 0.5) * each) * m.signum();
        let half = if w.long() < 45.0 { (w.long() * 0.3).min(8.0) } else { each * 0.36 };
        Some(Opening { index: i as i32 + if m < 0.0 { 0 } else { 12 }, mu, half, foot: 6, head: w.storey() - 5, curve: Curve::Flat })
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        if o.curve == Curve::Round {
            return parts::grid(o, 5.0, 6.0);
        }
        // Three tall sashes in each bank with a transom of small panes over them.
        let x = (o.mu + o.half) / (2.0 * o.half) * 3.0;
        ((x - x.round()).abs() * 2.0 * o.half / 3.0 < 1.0 && x.round() > 0.0 && x.round() < 3.0)
            || o.fy == o.eff_head - 7
            || (o.fy > o.eff_head - 7 && parts::grid(o, 4.0, 99.0))
            || o.fy - o.eff_foot == (o.eff_head - 7 - o.eff_foot) / 2
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = w.down();
        if d < 0 {
            let top = -self.parapet(w.b, w.along(), w.long());
            if d <= top + 1 {
                return Some(s.trim);
            }
            if Self::centre(w.long()).is_some_and(|c| Self::mid(w).abs() < c - 3.0) {
                return tiles(w, Self::mid(w) + 64.0, 0, w.eave + 2, w.eave - top - 3);
            }
            return None;
        }
        if d < CROWN {
            return Some(if d >= 3 { s.accent } else { s.trim });
        }
        if w.street <= 6 {
            return Some(s.base);
        }
        if w.floor() > 0 && w.fy() == 0 {
            return Some(s.trim);
        }
        None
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
        let m = Self::mid(w);
        let centre = Self::centre(w.long()).filter(|c| m.abs() < *c + 0.5);
        // The centre stands out as a pavilion from over the pavement to its own raised parapet.
        let out = if centre.is_some() && w.up >= w.first().min(w.p.house.high + 30) { OUT } else { 0.0 };
        if d <= top + 1 {
            return (w.far < out + 1.6).then_some(s.trim);
        }
        if (0..CROWN).contains(&d) {
            let dentil = d != 2 || (w.along() as i32).rem_euclid(3) == 0;
            return (w.far < out + if d < 2 { 2.6 } else { 1.4 } && dentil).then_some(s.trim);
        }
        if let Some(o) = layout(self, w) {
            if o.has_opening && o.mu.abs() < o.half && (o.eff_foot..o.eff_head).contains(&o.fy) && o.curve.holds(o.mu, o.half, o.eff_head - 1 - o.fy) {
                // A deep reveal through the centre.
                return None;
            }
            // An archivolt with a keystone round the round heads.
            if o.has_opening && o.curve == Curve::Round && o.mu.abs() < o.half + 2.0 && o.fy >= o.eff_head - o.half as i32 - 2 && o.fy <= o.eff_head + 2 {
                let outer = Curve::Round.holds(o.mu, o.half + 2.0, o.eff_head + 2 - o.fy);
                let key = o.mu.abs() < 1.5 && o.fy >= o.eff_head - 1;
                if outer || key {
                    return (w.far < out + 1.3).then_some(if key { s.accent } else { s.trim });
                }
            }
            if o.has_opening && o.fy == o.eff_foot - 1 && o.mu.abs() < o.half + 1.0 && w.far < out + 1.4 {
                return Some(s.trim);
            }
        }
        if out > 0.0 {
            let edge = (m.abs() - centre.unwrap_or(0.0)).abs() < 2.5;
            return (w.far < out + if edge { 1.0 } else { 0.0 }).then_some(if edge { s.trim } else { s.body });
        }
        (w.fy() == 0 && w.floor() > 0 && w.far < 1.0).then_some(s.trim)
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, _b: &Building, u: f32, long: f32) -> i32 {
        match Self::centre(long) {
            Some(c) if (u - long * 0.5).abs() < c => if (u - long * 0.5).abs() < c * 0.4 { 14 } else { 11 },
            _ => 4,
        }
    }

    fn tallest_parapet(&self) -> i32 {
        14
    }
}

//! The church: a gable over the front or a square tower at one end, tall pointed or round windows with tracery,
//! buttresses between them, and on some a rose window in the gable.

use super::commercial_row::over_shop;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&Church);

struct Church;

const CROWN: i32 = 4;
const BAY: f32 = 30.0;

impl Church {
    fn tower(b: &Building, long: f32) -> Option<(f32, f32)> {
        if b.arch.variant & 1 == 0 || long < 60.0 {
            return None;
        }
        let half = (long * 0.13).clamp(12.0, 20.0);
        Some((if b.arch.variant & 4 == 0 { half } else { long - half }, half))
    }

    fn pointed(b: &Building) -> bool {
        b.arch.variant & 2 == 0
    }

    /// The gable's rise at `u`, where there is no tower.
    fn gable(u: f32, long: f32) -> i32 {
        let x = (u / long * 2.0 - 1.0).abs();
        ((1.0 - x) * (long * 0.3).min(24.0)) as i32
    }

    /// The rose window in the gable: its middle over the roof line and its radius.
    fn rose(w: &Wall) -> Option<(f32, f32)> {
        if Self::tower(w.b, w.long()).is_some() || w.b.arch.variant & 8 == 0 || w.long() < 50.0 {
            return None;
        }
        let rise = (w.long() * 0.3).min(24.0);
        let r = (rise * 0.28).clamp(3.5, 7.0);
        Some((rise * 0.38, r))
    }

    /// Buttresses between the bays.
    fn buttress(w: &Wall) -> bool {
        let lot = w.lot(BAY);
        w.long() >= 40.0 && (lot.u < 2.5 || lot.u > lot.wide - 2.5) && w.along() > 3.0 && w.along() < w.long() - 3.0
    }
}

impl Front for Church {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        if w.floor() == 0 && (w.garage() || w.p.shop.is_some()) {
            return None;
        }
        let lot = w.lot(BAY);
        let curve = Curve::Round;
        if let Some((c, half)) = Self::tower(w.b, w.long()) {
            let mu = w.along() - c;
            if mu.abs() < half {
                // A narrow belfry light high in the tower.
                return Some(Opening { index: 30, mu, half: (half * 0.3).max(3.0), foot: w.storey() / 2, head: w.storey() - 5, curve });
            }
        }
        let half = if w.long() < 45.0 { 4.5 } else { (lot.wide * 0.2).clamp(4.5, 7.5) };
        Some(Opening { index: lot.index, mu: lot.u - lot.wide * 0.5, half, foot: 8, head: w.storey() - 5, curve })
    }

    fn bar(&self, w: &Wall, o: &WindowBay) -> bool {
        // Pointed heads: the corners of a round head over its springing are stone. Tracery: a mullion, and two lancets
        // meeting under a ring.
        let below = o.eff_head - 1 - o.fy;
        let x = o.mu.abs();
        if Self::pointed(w.b) && (below as f32) < o.half * 1.6 {
            let edge = o.half * (1.0 - below as f32 / (o.half * 1.6));
            if x > o.half - edge.max(0.0) * 0.9 - 0.3 && x > 0.5 {
                return true;
            }
        }
        let ring = ((x * x + ((below as f32) - o.half * 1.1).powi(2)).sqrt() - o.half * 0.5).abs() < 0.6;
        (x < 0.6 && (below as f32) > o.half * 1.5) || ring || (o.fy - o.eff_foot) % 12 == 11
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = w.down();
        if d < 0 {
            let top = -self.parapet(w.b, w.along(), w.long());
            if d <= top + 1 {
                return Some(s.trim);
            }
            if let Some((y, r)) = Self::rose(w) {
                let (x, y) = (w.along() - w.long() * 0.5, -d as f32 - y);
                let at = (x * x + y * y).sqrt();
                if at < r + 1.5 {
                    if at > r - 0.7 || at < 1.2 {
                        return Some(s.trim);
                    }
                    // Spokes of tracery between coloured glass.
                    let a = y.atan2(x) * 8.0 / std::f32::consts::PI;
                    if (a - a.round()).abs() < 0.14 {
                        return Some(s.trim);
                    }
                    return Some(if w.far < 1.0 && w.size == 1 { 0 } else { kind(GLASS, colour((a.round() as i32).rem_euclid(3) as u8 * 8, 5)) });
                }
            }
            return None;
        }
        if d < CROWN {
            return Some(s.trim);
        }
        if w.street <= 4 {
            return Some(s.base);
        }
        // The wall is sunk between the buttresses and the band that carries each window, its label and its sill.
        let beside = layout(self, w).is_none_or(|o| o.mu.abs() > o.half + 2.5);
        (beside && !Self::buttress(w) && w.far < 1.0 && w.size == 1 && w.long() >= 40.0).then_some(0)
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
        if d <= top + 1 {
            return (w.far < 1.4).then_some(s.trim);
        }
        if let Some((c, half)) = Self::tower(w.b, w.long()) {
            // The tower's corners stand out like buttresses.
            let x = (w.along() - c).abs();
            if (x - half).abs() < 2.5 {
                return (w.far < 2.5).then_some(s.trim);
            }
        }
        if Self::buttress(w) && d > 3 {
            // Set back once halfway up.
            let reach = if w.fy() < w.storey() / 2 { 3.0 } else { 1.5 };
            return (w.far < reach).then_some(if w.fy() == w.storey() / 2 { s.trim } else { s.body });
        }
        if (0..CROWN).contains(&d) {
            return (w.far < 1.6).then_some(s.trim);
        }
        // A label over each arch.
        if let Some(o) = layout(self, w) {
            // Whole or not at all: on a hill the pavement would cut the lower ones off part way.
            let clear = w.bottom() + o.eff_head - o.half as i32 - 2 >= w.p.house.high + 26;
            if clear && o.has_opening && o.mu.abs() < o.half + 1.6 && o.fy >= o.eff_head - o.half as i32 - 2 && o.fy <= o.eff_head {
                let inside = Curve::Round.holds(o.mu, o.half, o.eff_head - 1 - o.fy);
                let outer = Curve::Round.holds(o.mu, o.half + 1.6, o.eff_head - o.fy);
                return (!inside && outer && w.far < 1.2).then_some(s.trim);
            }
            if o.has_opening && o.fy == o.eff_foot - 1 && o.mu.abs() < o.half + 1.0 {
                return (w.far < 1.5).then_some(s.trim);
            }
        }
        None
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        if long < 30.0 {
            return 2;
        }
        if let Some((c, half)) = Self::tower(b, long) {
            let x = (u - c).abs();
            if x < half {
                // Battlements on the tower.
                return if (u as i32).rem_euclid(6) < 3 { 25 } else { 21 };
            }
            return 3;
        }
        2 + Self::gable(u, long)
    }

    fn tallest_parapet(&self) -> i32 {
        25
    }
}


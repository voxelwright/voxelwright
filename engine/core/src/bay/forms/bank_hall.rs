//! The bank of 1905 to 1930: a stone temple front of tall engaged columns or pilasters on a rusticated plinth, a high
//! arched or square window in bronze between each pair, a heavy entablature and a pediment or an attic.

use super::apartment_house::base;
use super::parts::{self, Brackets};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&BankHall);

struct BankHall;

const CROWN: i32 = 16;
/// The flat pilasters at each end of the front.
const ANTA: f32 = 8.0;

/// The order of a front: how many bays between its end pilasters, their width, the columns' radius, where their shafts
/// start (over the plinth, clear of the pavement) and end (under the entablature).
#[derive(Clone, Copy)]
struct Order {
    n: i32,
    each: f32,
    r: f32,
    foot: i32,
    cap: i32,
    /// Over a tall front the order spans three storeys under an entablature of its own, with attic storeys above.
    tall: bool,
}

impl BankHall {
    fn order(w: &Wall) -> Order {
        let span = (w.long() - 2.0 * ANTA).max(1.0);
        let n = (span / 42.0).round().max(1.0) as i32;
        let each = span / n as f32;
        let last = w.floors.last();
        let tall = last >= 4;
        let cap = if tall { w.floors.line(3) - 10 } else { w.floors.line(last + 1) };
        Order { n, each, r: (each * 0.12).clamp(3.0, 5.5), foot: w.p.house.high + 27, cap, tall }
    }

    /// The bay this place is in and cells from its middle.
    fn bay(w: &Wall, o: Order) -> Option<(i32, f32)> {
        let u = w.along() - ANTA;
        let span = o.each * o.n as f32;
        (u >= 0.0 && u < span).then(|| Wall::part(u, span, o.n))
    }

    fn pediment(b: &Building, long: f32) -> bool {
        b.arch.variant & 1 == 0 && (45.0..=260.0).contains(&long)
    }
}

impl Front for BankHall {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let o = Self::order(w);
        let (j, mu) = Self::bay(w, o)?;
        let half = (o.each * 0.5 - o.r - 5.0).max(4.0);
        if w.up >= o.cap + if o.tall { 10 } else { 0 } {
            return Some(Opening { index: 16 + j, mu, half: (half * 0.6).max(4.0), foot: 7, head: w.storey() - 7, curve: Curve::Flat });
        }
        // One window through every storey of the order.
        let bottom = w.bottom();
        Some(Opening {
            index: j,
            mu,
            half,
            foot: w.p.house.high + 14 - bottom,
            head: o.cap - 6 - bottom,
            curve: if w.b.arch.variant & 2 != 0 { Curve::Round } else { Curve::Flat },
        })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        if down < 0 {
            let rise = self.parapet(w.b, w.along(), w.long());
            if Self::pediment(w.b, w.long()) && -down < rise - 3 && down < -1 {
                // The tympanum sits back inside its raking cornice.
                return Some(if w.far < 1.0 { 0 } else { s.accent });
            }
            return Some(s.trim);
        }
        if down < CROWN {
            return Some(if (5..=10).contains(&down) { s.accent } else { s.trim });
        }
        let o = Self::order(w);
        if w.up < o.foot {
            return base(w, 6, 20.0);
        }
        None
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        // Bronze: a grid of panes, and a spandrel panel where each floor passes behind the glass.
        (o.floor >= 1 && o.eff_foot < 0 && o.fy < 2) || parts::grid(o, 7.0, 10.0)
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let down = w.down();
        let o = Self::order(w);
        if down < 0 {
            let rise = self.parapet(w.b, w.along(), w.long());
            if -down > rise {
                return None;
            }
            let reach = if Self::pediment(w.b, w.long()) { if -down >= rise - 2 { 3.0 } else { 0.0 } } else if -down >= rise - 1 { 2.0 } else { 0.0 };
            return (w.far < reach).then_some(s.trim);
        }
        if down < CROWN {
            let r = o.r;
            let courses = [(0, r + 5.0, s.trim), (1, r + 4.4, s.trim), (2, r + 3.0, s.trim), (3, r + 2.0, s.trim), (5, r + 1.0, s.accent), (11, r + 1.8, s.trim), (13, r + 1.4, s.trim)];
            let dentils = Brackets { pitch: 2.5, half: 0.6, from: 3, to: 4, reach: r + 3.0, kind: s.trim };
            return parts::cornice(w, 0.0, &courses, Some(dentils));
        }
        if !w.clear() {
            return None;
        }
        // The entablature of a tall front's order.
        if o.tall && (o.cap..o.cap + 10).contains(&w.up) {
            let reach = if w.up >= o.cap + 7 { o.r + 3.5 } else { o.r + 1.5 };
            return (w.far < reach).then_some(s.trim);
        }
        if w.up < o.foot || w.up >= o.cap || o.cap - o.foot < 30 {
            return None;
        }
        if w.end() < ANTA - 1.0 {
            return (w.far < 2.0).then_some(s.trim);
        }
        let t = (w.along() - ANTA) / o.each;
        let k = t.round();
        if k < 1.0 || k > (o.n - 1) as f32 {
            return None;
        }
        let x = ((t - k) * o.each).abs();
        let (r, rise, fall) = (o.r, w.up - o.foot, o.cap - 1 - w.up);
        let pilaster = w.b.arch.variant & 4 != 0;
        let reach = if rise < 2 {
            if x < r + 1.8 { r * 0.6 + 1.6 } else { 0.0 }
        } else if rise < 4 {
            if x < r + 1.0 { r * 0.6 + 1.0 } else { 0.0 }
        } else if fall < 2 {
            if x < r + 2.0 { r * 0.6 + 2.0 } else { 0.0 }
        } else if fall < 5 {
            if x < r + 0.8 { r * 0.6 + 1.2 } else { 0.0 }
        } else if x >= r {
            0.0
        } else {
            // A fluted shaft, round or flat.
            let full = if pilaster { 1.8 } else { (r * r - x * x).sqrt() * 0.85 };
            let flute = w.size == 1 && ((x + 0.85) / 1.7).fract() < 0.4 && x < r - 0.8;
            full - if flute { 0.8 } else { 0.0 }
        };
        (w.far < reach).then_some(s.trim)
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        if long < 45.0 {
            return 3;
        }
        if Self::pediment(b, long) {
            return 3 + ((long * 0.5 - (u - long * 0.5).abs()) * 0.19).max(0.0) as i32;
        }
        9
    }

    fn tallest_parapet(&self) -> i32 {
        28
    }
}

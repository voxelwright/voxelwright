//! The one to three storey commercial building of a shopping street, 1900 to 1940: brick or stucco between piers, a
//! framed sign band over the shops, a clerestory of small panes, upper windows in a steady rhythm, and a patterned
//! parapet whose crest (stepped, curved or deco tiers) carries the type where the building has one storey only.
//!
//! The pieces the other commercial forms share (crests, sign bands, tiled panels, piers) live here too.

use super::parts::{self, Hood};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&CommercialRow);

struct CommercialRow;

/// Which of the lots of about `wide` cells a span of `long` is in, as `Wall::lot` divides it: index, place, width.
pub(super) fn lot_of(u: f32, long: f32, wide: f32) -> (i32, f32, f32) {
    let n = (long / wide).round().max(1.0);
    let each = long / n;
    let i = (u / each).floor().clamp(0.0, n - 1.0);
    (i as i32, u - i * each, each)
}

/// How far a crest rises over a parapet at `u` along a span `wide`: 0 stepped, 1 curved, 2 deco tiers with end fins,
/// 3 raised end piers and a low middle step.
pub(super) fn crest(u: f32, wide: f32, shape: u8, rise: i32) -> i32 {
    let x = (u / wide.max(1.0) * 2.0 - 1.0).abs();
    let r = rise as f32;
    let v = match shape & 3 {
        0 => if x < 0.16 { r } else if x < 0.38 { r * 0.55 } else { 0.0 },
        1 => if x < 0.62 { r * (1.0 - (x / 0.62).powi(2)).max(0.0).sqrt() } else { 0.0 },
        2 => if x < 0.1 { r } else if x < 0.22 { r * 0.7 } else if x < 0.36 { r * 0.4 } else if x > 0.95 { r * 0.45 } else { 0.0 },
        _ => if x > 0.93 { r * 0.5 } else if x < 0.24 { r * 0.3 } else { 0.0 },
    };
    v.round() as i32
}

/// A framed band from `lo` to `hi` (cells above the base) between `x0` and `x1` cells of a span: the frame stands a cell
/// out in trim, the field inside is sunk a cell in the accent. Returns (skin, relief) for this place.
pub(super) fn framed(w: &Wall, u: f32, x0: f32, x1: f32, lo: i32, hi: i32) -> (Option<Kind>, Option<Kind>) {
    if w.up < lo || w.up > hi || u < x0 || u > x1 {
        return (None, None);
    }
    let edge = w.up <= lo + 1 || w.up >= hi - 1 || u < x0 + 2.0 || u > x1 - 2.0;
    if edge {
        return (Some(w.s.trim), (w.far < 1.2).then_some(w.s.trim));
    }
    (Some(if w.far < 1.0 && w.size == 1 { 0 } else { w.s.accent }), None)
}

/// Tiles laid into a brick or stucco field: 0 diamonds, 1 a sunk panel with a border, 2 a checker band. `top` and `foot`
/// bound the field in cells above the base.
pub(super) fn tiles(w: &Wall, u: f32, pattern: u8, foot: i32, top: i32) -> Option<Kind> {
    let s = w.s;
    let (a, c) = ((u as i32).rem_euclid(8) - 4, (w.up - foot).rem_euclid(8) - 4);
    match pattern % 3 {
        0 => ((a.abs() + c.abs()) == 3 || (a == 0 && c == 0)).then_some(s.accent),
        1 => {
            if w.up == foot || w.up == top {
                Some(s.accent)
            } else if w.far < 1.0 && w.size == 1 {
                Some(0)
            } else {
                None
            }
        }
        _ => {
            let mid = (foot + top) / 2;
            ((w.up - mid).abs() <= 1 && ((u as i32 / 3) + w.up).rem_euclid(2) == 0).then_some(s.accent)
        }
    }
}

/// The parapet of the commercial forms: a plain height `base`, and a crest on each lot of about `lot` cells (one over a
/// wall shorter than `one`).
pub(super) fn raised(u: f32, long: f32, base: i32, shape: u8, rise: i32, lot: f32, one: f32) -> i32 {
    if long < 45.0 {
        return base;
    }
    let (_, lu, lw) = if long < one { (0, u, long) } else { lot_of(u, long, lot) };
    base + crest(lu, lw, shape, rise)
}

/// Whether a place is in front of a shop's own front, which nothing of a form's may touch.
pub(super) fn over_shop(w: &Wall) -> bool {
    w.p.shop.is_some_and(|s| w.up <= s.belt + 1)
}

impl CommercialRow {
    fn base(b: &Building) -> i32 {
        5 + i32::from(b.arch.variant & 1) * 3
    }

    fn shape(b: &Building) -> u8 {
        b.arch.variant >> 1 & 3
    }

    fn rise(b: &Building) -> i32 {
        7 + i32::from(b.arch.variant >> 3 & 1) * 4
    }

    /// The sign band: right over the shop on a wall with storeys above it, under the cornice on one of a single storey.
    fn sign(w: &Wall) -> Option<(i32, i32)> {
        let roof = w.eave - self::CROWN - 1;
        let (lo, hi) = if w.floors.last() == 0 {
            (roof - 8, roof)
        } else {
            let belt = w.p.shop.map(|s| s.belt)?;
            // A short storey over the shops keeps a slimmer band, so that its windows still fit.
            (belt + 1, belt + if w.floors.line(2).min(w.floors.top) - w.floors.line(1) >= 30 { 9 } else { 6 })
        };
        let floor = w.p.shop.map_or(w.p.house.high + 26, |s| s.belt + 1);
        (lo >= floor && hi - lo >= 5).then_some((lo.max(floor), hi.min(roof)))
    }

    /// The bays of upper windows in a lot, with a pier between each.
    fn bays(lot: Lot) -> i32 {
        if lot.wide < 45.0 { 1 } else { (lot.wide / 25.0).round().max(2.0) as i32 }
    }
}

const CROWN: i32 = 5;

impl Front for CommercialRow {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(76.0);
        let floor = w.floor();
        if floor == 0 {
            if w.garage() {
                return None;
            }
            let sign = Self::sign(w);
            if w.floors.last() == 0 {
                // One storey: a clerestory of small panes between the shop and the sign band.
                let lo = w.p.shop.map_or(w.p.house.high + 4, |s| s.belt + 3);
                let hi = sign.map_or(w.eave - CROWN - 2, |s| s.0 - 2);
                let n = (lot.wide / 19.0).round().max(1.0) as i32;
                let (i, mu) = Wall::part(lot.u, lot.wide, n);
                let half = lot.wide / n as f32 * 0.5 - 2.5;
                let tall = w.p.shop.is_none();
                return Some(Opening {
                    index: lot.index * 16 + 8 + i,
                    mu,
                    half,
                    foot: lo,
                    head: if tall { hi.min(lo + 30) } else { hi.min(lo + 12) },
                    curve: Curve::Flat,
                });
            }
            if w.p.shop.is_some() {
                return None;
            }
            // A street storey without a shop still has display windows.
            let n = (lot.wide / 30.0).round().max(1.0) as i32;
            let (i, mu) = Wall::part(lot.u, lot.wide, n);
            return Some(Opening { index: lot.index * 16 + 8 + i, mu, half: lot.wide / n as f32 * 0.5 - 4.0, foot: 6, head: w.storey() - 6, curve: Curve::Flat });
        }
        let n = Self::bays(lot);
        let (i, mu) = Wall::part(lot.u, lot.wide, n);
        let each = lot.wide / n as f32;
        let wide = w.b.arch.variant & 4 != 0;
        let half = if wide { (each * 0.38).clamp(5.0, 11.0) } else { (each * 0.3).clamp(4.6, 8.0) };
        let foot = match Self::sign(w) {
            Some((_, hi)) if floor == 1 && w.floors.last() > 0 => (hi + 3 - w.bottom()).max(7),
            _ => 7,
        };
        let curve = if w.last() && w.b.arch.variant & 8 != 0 { Curve::Segmental } else { Curve::Flat };
        Some(Opening { index: lot.index * 16 + i, mu, half, foot, head: w.storey() - if w.storey() < 30 { 3 } else { 6 }, curve })
    }

    fn bar(&self, w: &Wall, o: &WindowBay) -> bool {
        if o.floor == 0 {
            // Small panes in the clerestory, a transom over a display window.
            return if w.floors.last() == 0 && w.p.shop.is_some() {
                parts::grid(o, 4.2, 4.5)
            } else {
                o.fy == o.eff_head - 7 || parts::grid(o, 2.0 * o.half / 3.0, 99.0)
            };
        }
        if w.b.arch.variant & 4 != 0 {
            // The Chicago window: a wide fixed light between two narrow sashes.
            let x = o.mu.abs();
            return (x - o.half * 0.5).abs() < 0.6 || (x > o.half * 0.5 && o.fy - o.eff_foot == (o.eff_head - o.eff_foot) / 2) || o.fy == o.eff_head - 5;
        }
        parts::sash(o)
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = w.down();
        let v = w.b.arch.variant;
        let lot = w.lot(76.0);
        if d < 0 {
            let top = -self.parapet(w.b, w.along(), w.long());
            if d <= top + 1 || d == -1 {
                return Some(s.trim);
            }
            if w.long() >= 45.0 && (lot.u < 4.0 || lot.u > lot.wide - 4.0) {
                return None;
            }
            // The tiled field of the plain parapet, and the crest over it in the body with a trim line.
            let foot = w.eave + 2;
            let field = w.eave + Self::base(w.b) - 2;
            if w.up <= field {
                return tiles(w, lot.u, v >> 2, foot, field);
            }
            if Self::shape(w.b) == 2 && (lot.u - lot.wide * 0.5).abs() < lot.wide * 0.1 && (w.along() as i32).rem_euclid(4) == 0 {
                return Some(s.accent);
            }
            return None;
        }
        if d <= 1 {
            return Some(s.trim);
        }
        if d <= CROWN - 1 {
            return Some(s.accent);
        }
        if let Some((lo, hi)) = Self::sign(w) {
            let (k, _) = framed(w, lot.u, 3.0, lot.wide - 3.0, lo, hi);
            if k.is_some() {
                return k;
            }
        }
        if w.floor() > 0 && w.up < w.eave - CROWN {
            // A sunk spandrel panel under each upper window.
            if let Some(o) = layout(self, w) {
                if o.has_opening && o.mu.abs() < o.half && o.fy < o.eff_foot - 1 && o.fy >= o.eff_foot - 6 && o.fy > 1 {
                    return Some(if w.far < 1.0 && w.size == 1 { 0 } else { s.accent });
                }
            }
        }
        if w.p.shop.is_none() && w.street <= 5 {
            return Some(s.base);
        }
        None
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() || over_shop(w) {
            return None;
        }
        let s = w.s;
        let d = w.down();
        let lot = w.lot(76.0);
        let top = -self.parapet(w.b, w.along(), w.long());
        if d < top {
            return None;
        }
        // A coping over the parapet, a cornice of sheet metal and a row of dentils under it.
        if d <= top + 1 {
            return (w.far < 1.6).then_some(s.trim);
        }
        let pier = w.long() >= 45.0 && (lot.u < 3.5 || lot.u > lot.wide - 3.5);
        if d < 0 {
            return (pier && w.far < 1.2).then_some(s.trim);
        }
        match d {
            0..=1 => return (w.far < 3.0).then_some(s.trim),
            2 => return (w.far < 1.6 && (w.along() as i32).rem_euclid(4) < 2).then_some(s.trim),
            _ => {}
        }
        if let Some((lo, hi)) = Self::sign(w) {
            let (_, k) = framed(w, lot.u, 3.0, lot.wide - 3.0, lo, hi);
            if k.is_some() {
                return k;
            }
            if w.up > lo - 2 && w.up < lo && w.far < 1.0 {
                return Some(s.trim);
            }
        }
        let floor = w.floor();
        if floor == 0 || w.up < w.first() {
            return None;
        }
        // Piers between the bays of windows, and a sill and a shelf at each window.
        let n = Self::bays(lot);
        let (_, mu) = Wall::part(lot.u, lot.wide, n);
        let each = lot.wide / n as f32;
        if (pier || (mu.abs() > each * 0.5 - 2.5 && w.long() >= 45.0)) && w.far < 1.0 && d > CROWN {
            return Some(s.body);
        }
        if let Some(o) = layout(self, w).filter(|o| o.floor > 0) {
            let hood = if o.curve == Curve::Flat { Hood::Shelf } else { Hood::Label };
            if let Some(k) = parts::casing(w, &o, hood, s.trim) {
                return Some(k);
            }
        }
        (w.fy() == 0 && floor >= 2 && w.far < 1.0).then_some(s.trim)
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        raised(u, long, Self::base(b), Self::shape(b), Self::rise(b), 76.0, 110.0)
    }

    fn tallest_parapet(&self) -> i32 {
        8 + 11
    }
}

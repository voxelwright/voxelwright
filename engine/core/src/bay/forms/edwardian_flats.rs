//! Edwardian flats, 1900 to 1915, the city's commonest building: three storeys of flats, two round or slanted bays to
//! a lot with wide windows, plain wide casings, a panelled frieze under a deep plain cornice with a row of dentils, and
//! a rusticated street storey. Calmer and broader than the Victorians before it. `edwardian_shops.rs` puts the same
//! front over a row of shops.

use super::parts::{self, Bay, Brackets, Plan};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&Edwardian { shops: false });

/// One Edwardian front. Over shops its cornice is heavier, a belt runs over the shops and the corner may round.
pub(super) struct Edwardian {
    pub(super) shops: bool,
}

/// What a lot's bays are: the nearest one, how far this place is from its middle, and which it is.
type Near = (Bay, f32, i32, bool);

impl Edwardian {
    fn crown_of(&self) -> i32 {
        if self.shops { 16 } else { 13 }
    }

    /// The lot's bays. A wide lot has two with the stair hall between them, a narrow one a single bay beside the door.
    fn bay(&self, w: &Wall, lot: Lot) -> Option<Near> {
        let crown = self.crown_of();
        if lot.wide < 40.0 || w.b.has_surveyed_bays || w.first() + 30 > w.eave - crown {
            return None;
        }
        let v = i32::from(w.b.arch.variant);
        let plan = match w.roll(5) % 5 {
            0 | 1 => Plan::Round,
            2 | 3 => Plan::Slanted,
            _ => Plan::Square,
        };
        let two = lot.wide >= 64.0 && w.roll(3) % 4 != 0;
        let corner = self.shops && v % 4 == 0 && lot.index == 0 && w.long() >= 100.0;
        let (half, mu, which) = if corner {
            // A round bay turns the corner of a commercial block.
            let half = (lot.wide * 0.24).clamp(13.0, 17.0);
            (half, lot.u - half - 1.0, 0)
        } else if two {
            let half = (lot.wide * 0.17).clamp(10.5, 14.0);
            let (i, c) = if lot.u < lot.wide * 0.5 { (0, 0.255) } else { (1, 0.745) };
            (half, lot.u - lot.wide * c, i)
        } else {
            let half = (lot.wide * 0.3).clamp(12.0, 18.0);
            let c = if (v + lot.index) & 1 == 0 { 0.64 } else { 0.36 };
            (half, lot.u - lot.wide * c, 0)
        };
        let plan = if corner { Plan::Round } else { plan };
        let bay = Bay {
            plan,
            half,
            face: if plan == Plan::Square { half } else { half * 0.5 },
            out: if plan == Plan::Round { 8.0 } else { 7.5 },
            from: w.first(),
            to: w.eave - crown,
            sill: 7,
            head: w.storey() - 4,
            belt: w.s.trim,
            panel: w.s.accent,
            post: w.s.trim,
        };
        Some((bay, mu, which, two && !corner))
    }
}

/// Where the stiles of a panelled frieze stand: the pitch divides the wall so that both ends have one.
pub(super) fn stile(w: &Wall, pitch: f32, half: f32) -> bool {
    let inner = (w.long() - 2.0 * half).max(1.0);
    let n = (inner / pitch).round().max(1.0);
    let t = (w.along() - half) / inner * n;
    (t - t.round()).abs() * inner / n <= half
}

/// The plain wide casing of an Edwardian window: broad flat jambs, a sill on blocks and a head with a small cap.
/// `key` puts a keystone in the head.
pub(super) fn casing(w: &Wall, o: &WindowBay, key: bool, k: Kind) -> Option<Kind> {
    if !o.has_opening || w.up < w.first() || !w.clear() {
        return None;
    }
    let x = o.mu.abs();
    let over = o.fy - o.eff_head;
    let wide = o.half + 2.2;
    if o.fy == o.eff_foot - 1 {
        return (x <= wide + 0.8 && w.far < 2.0).then_some(k);
    }
    if o.fy == o.eff_foot - 2 {
        return ((x - o.half).abs() < 1.2 && w.far < 1.2).then_some(k);
    }
    if (o.eff_foot..o.eff_head).contains(&o.fy) {
        let open = x < o.half && o.curve.holds(o.mu, o.half, o.eff_head - 1 - o.fy);
        return (!open && x < wide && w.far < 1.0).then_some(k);
    }
    let reach = match over {
        0..=1 if key && x < 1.3 => 1.8,
        0..=1 if x < wide => 1.0,
        2 if x < wide + 0.8 => 1.9,
        _ => 0.0,
    };
    (w.far < reach).then_some(k)
}

impl Front for Edwardian {
    fn bay(&self, w: &Wall) -> Option<joinery::Projection> {
        let (bay, mu, ..) = Self::bay(self, w, w.lot(76.0))?;
        bay.planes(mu)
    }

    fn opening(&self, w: &Wall) -> Option<Opening> {
        let lot = w.lot(76.0);
        let near = self.bay(w, lot);
        let v = i32::from(w.b.arch.variant);
        if let Some((bay, mu, which, _)) = near.filter(|(bay, mu, _, _)| mu.abs() < bay.half + 1.0) {
            if w.up >= bay.from || w.garage() || w.p.shop.is_some() {
                return None;
            }
            // Under the bay, the street storey has a pair of windows where no car goes in.
            let (i, mu) = Wall::part(mu + bay.half, 2.0 * bay.half, 2);
            return Some(Opening { index: lot.index * 8 + 2 + which * 2 + i, mu, half: 4.2, foot: 9, head: w.storey() - 7, curve: Curve::Flat });
        }
        let curve = match v >> 1 & 3 {
            0 if w.last() => Curve::Segmental,
            3 => Curve::Segmental,
            _ => Curve::Flat,
        };
        let (index, mu, half) = match near {
            // A tall narrow stair-hall window between two bays, or over the door beside one.
            Some((_, _, _, true)) => (0, lot.u - lot.wide * 0.5, 3.4),
            Some((bay, mu, _, false)) => {
                let centre = lot.u - mu;
                let (lo, hi) = if centre > lot.wide * 0.5 { (0.0, centre - bay.half) } else { (centre + bay.half, lot.wide) };
                (0, lot.u - (lo + hi) * 0.5, ((hi - lo) * 0.5 - 4.0).clamp(2.6, 4.6))
            }
            // A short wall, or one too low for bays: an even row of broad windows.
            None => {
                let n = (lot.wide / 22.0).round().max(1.0) as i32;
                let (i, mu) = Wall::part(lot.u, lot.wide, n);
                (i, mu, (lot.wide / n as f32 * 0.3).clamp(2.6, 5.6))
            }
        };
        Some(Opening { index: lot.index * 8 + index, mu, half, foot: 7, head: w.storey() - 5, curve })
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let crown = self.crown_of();
        let down = w.down();
        let frieze = if self.shops { 5..=12 } else { 5..=10 };
        if frieze.contains(&down) {
            // Sunk panels between flat stiles.
            if down == *frieze.start() || down == *frieze.end() || stile(w, 14.0, 1.5) {
                return Some(s.trim);
            }
            return Some(if w.far < 1.0 { 0 } else { s.accent });
        }
        if (crown - 2..crown).contains(&down) {
            return Some(s.trim);
        }
        // The street storey of flats is rusticated stucco in the base colour, banded every half metre.
        if w.p.shop.is_none() && w.floor() == 0 && w.up < w.floors.line(1) {
            return Some(if w.up % 5 == 4 && w.far < 1.0 && w.street > 2 { 0 } else { s.base });
        }
        None
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() {
            return None;
        }
        let s = w.s;
        let v = i32::from(w.b.arch.variant);
        let lot = w.lot(76.0);
        let near = self.bay(w, lot);
        let out = near.map_or(0.0, |(bay, mu, _, _)| bay.reach(mu));
        let crown = self.crown_of();
        let down = w.down();
        if (-2..crown).contains(&down) {
            // The cornice and its frieze break forward round the bays.
            let heavy = if self.shops { 1.5 } else { 0.0 };
            let fstart = 5;
            let fend = crown - 3;
            if (2..=3).contains(&down) {
                let dentil = w.along().rem_euclid(3.0) < 1.6;
                let reach = out + if dentil { 4.0 + heavy } else { 2.6 + heavy };
                return (w.far < reach).then_some(s.trim);
            }
            if (fstart..=fend).contains(&down) {
                let consoles = self.shops || v & 4 != 0;
                if consoles && stile(w, 14.0, 1.2) && down <= fstart + 3 {
                    let reach = out + 3.5 - (down - fstart) as f32 * 0.6;
                    return (w.far < reach).then_some(s.trim);
                }
                if out <= 0.0 || w.far >= out + 0.5 {
                    return None;
                }
                if w.far < out - 0.6 {
                    return Some(s.body);
                }
                let frame = down == fstart || down == fend || stile(w, 14.0, 1.5);
                return Some(if frame { s.trim } else { s.accent });
            }
            let courses = [
                (-2, 6.0 + heavy, s.trim),
                (-1, 7.2 + heavy, s.trim),
                (1, 5.0 + heavy, s.trim),
                (4, 1.6 + heavy * 0.5, s.trim),
                (fend + 1, 1.5, s.trim),
                (crown - 1, 0.8, s.trim),
            ];
            let brackets = self.shops.then_some(Brackets { pitch: 14.0, half: 1.2, from: -1, to: 1, reach: 8.5, kind: s.trim });
            return parts::cornice(w, out, &courses, brackets);
        }
        if down < -2 {
            return None;
        }
        if let Some((bay, mu, which, _)) = near {
            if let Some(k) = bay.at(w, mu, lot.index * 2 + which) {
                return Some(k);
            }
        }
        let first = w.first();
        // Over shops, a continuous belt carries the bays and closes the shop fronts below.
        if self.shops && w.p.shop.is_some() && (first - 3..first).contains(&w.up) {
            let reach = if w.up == first - 1 { 2.8 } else { 1.8 };
            return (w.far < reach).then_some(if w.up == first - 2 { s.accent } else { s.trim });
        }
        if let Some(o) = layout(self, w).filter(|o| o.floor > 0) {
            if let Some(k) = casing(w, &o, v & 8 != 0 && w.last(), s.trim) {
                return Some(k);
            }
        }
        if w.up >= first {
            // A flat belt at each floor.
            if w.fy() <= 1 && w.far < if w.up < first + 2 { 1.6 } else { 1.0 } {
                return Some(s.trim);
            }
            return None;
        }
        None
    }

    fn crown(&self) -> i32 {
        self.crown_of()
    }

    fn parapet(&self, _b: &Building, _u: f32, _long: f32) -> i32 {
        2
    }

    fn tallest_parapet(&self) -> i32 {
        2
    }
}

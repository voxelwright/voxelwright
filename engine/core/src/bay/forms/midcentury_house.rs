//! The house of 1945 to 1975 on the southern and western hills: a flat roof behind a deep plain fascia, a big garage, a
//! wide band of aluminium windows, a panel of vertical boards or stone beside it, and a thin balcony. Simple and crisp.

use super::parts;
use super::stucco_row::lot_at;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&MidcenturyHouse);

struct MidcenturyHouse;

/// How deep the fascia stands out and how tall it is.
const FASCIA_OUT: f32 = 6.0;
const FASCIA: i32 = 6;

#[derive(Clone, Copy)]
struct Design {
    lot: Lot,
    /// The band of windows: its middle, cells from here, and half its width.
    band: f32,
    half: f32,
    /// The panel beside it.
    panel: f32,
    panel_half: f32,
    stone: bool,
    balcony: bool,
    short: bool,
}

impl Design {
    fn of(b: &Building, along: f32, long: f32) -> Self {
        let lot = lot_at(along, long, 76.0);
        let v = u32::from(b.arch.variant) + lot.index as u32 * 3;
        let short = lot.wide < 45.0;
        // The band stands over the garage, on one side or the other.
        let left = v & 1 == 0;
        let half = if short { lot.wide * 0.32 } else { (lot.wide * 0.3).clamp(10.0, 22.0) };
        let at = if short { 0.5 } else if left { 0.36 } else { 0.62 };
        let band = lot.u - lot.wide * at;
        let room = if short { 0.0 } else if left { lot.wide - (lot.wide * at + half) } else { lot.wide * at - half };
        let panel = if left { lot.u - (lot.wide - room * 0.5) } else { lot.u - room * 0.5 };
        Self { lot, band, half, panel, panel_half: (room * 0.5 - 1.0).max(0.0), stone: v & 2 != 0, balcony: v & 4 != 0, short }
    }
}

impl Front for MidcenturyHouse {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        let d = Design::of(w.b, w.along(), w.long());
        let index = d.lot.index * 8;
        if w.floor() == 0 && w.garage() {
            return None;
        }
        if d.band.abs() < d.half + 1.0 {
            return Some(Opening { index, mu: d.band, half: d.half, foot: if w.floor() == 0 { 9 } else { 6 }, head: w.storey() - 3, curve: Curve::Flat });
        }
        // A tall slot of glass in the panel by the door.
        if !d.short && d.panel_half >= 8.0 && (d.panel.abs()) < 3.5 && w.floor() > 0 {
            return Some(Opening { index: index + 1, mu: d.panel, half: 2.5, foot: 4, head: w.storey() - 3, curve: Curve::Flat });
        }
        None
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        // Slim aluminium mullions about every metre, and a fixed light over a sliding pane at the bottom.
        parts::grid(o, 10.0, 1000.0) || (o.half > 6.0 && o.fy - o.eff_foot == (o.eff_head - o.eff_foot) / 3)
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = Design::of(w.b, w.along(), w.long());
        if w.up < w.first() && w.p.shop.is_none() {
            return Some(s.base);
        }
        if !d.short && d.panel.abs() < d.panel_half && w.down() > FASCIA {
            if d.stone {
                // Stacked ledgestone: courses of long and short pieces.
                let course = w.up.div_euclid(3);
                let joint = w.up.rem_euclid(3) == 0 || (w.along() + (course * 7 % 11) as f32).rem_euclid(9.0) < 1.0;
                return Some(if joint { toned_grey(s.base) } else { s.base });
            }
            // Vertical boards with a shadow line between them: the door's wood, or the accent where the door is not wood.
            let boards = if material(s.door) == WOOD { s.door } else { s.accent };
            let a = w.along().rem_euclid(3.0);
            return Some(if a < 0.6 && w.far < 1.0 { 0 } else { boards });
        }
        None
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() {
            return None;
        }
        let s = w.s;
        let d = Design::of(w.b, w.along(), w.long());
        let down = w.down();
        // The fascia: a plain deep band at the roof's edge, with a thin drip under it.
        if (-1..FASCIA).contains(&down) && w.far < FASCIA_OUT {
            return Some(if down == FASCIA - 1 && w.far >= FASCIA_OUT - 1.0 { s.trim } else { s.accent });
        }
        if w.up < w.first() {
            return None;
        }
        // The floor line of the upper storeys, a crisp thin shelf.
        if w.up - w.first() < 1 && w.far < 1.5 {
            return Some(s.trim);
        }
        let o = layout(self, w).filter(|o| o.floor > 0)?;
        let x = o.mu.abs();
        if o.half > 6.0 {
            // A thin frame round the band.
            if x < o.half + 1.0 && (x >= o.half || o.fy == o.eff_head || o.fy == o.eff_foot - 1) && (o.eff_foot - 1..=o.eff_head).contains(&o.fy) && w.far < 1.2 {
                return Some(s.trim);
            }
            if d.balcony && w.last() {
                // A thin slab on the floor line and a rail of slim posts.
                let rise = o.fy;
                if x < o.half + 2.0 && w.far < 6.0 {
                    if rise == 0 || rise == 1 {
                        return Some(s.trim);
                    }
                    let edge = w.far >= 5.0 || x >= o.half + 1.0;
                    if edge && rise <= 10 && (rise == 10 || (o.mu + o.half).rem_euclid(6.0) < 1.0 || x >= o.half + 1.0) {
                        return Some(s.trim);
                    }
                }
            }
        }
        None
    }

    fn crown(&self) -> i32 {
        FASCIA + 1
    }

    fn parapet(&self, _b: &Building, _u: f32, _long: f32) -> i32 {
        1
    }

    fn tallest_parapet(&self) -> i32 {
        1
    }
}

/// The joints between stones: a darker tone of the stone itself.
fn toned_grey(k: Kind) -> Kind {
    super::stucco_row::toned(k, 9)
}

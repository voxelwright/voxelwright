//! The stucco row house of the Sunset, Parkside and Excelsior, 1920s to 1940s: one storey over a garage, a wide picture
//! window over the garage door, a small window over the tunnel entry, and on each house its own little costume: a strip
//! of Spanish tiles, a stepped or curved parapet, a half-timbered gable, a turret, or moderne grooves.
//!
//! The pieces the other stucco forms share live here too: pent roofs of clay tiles, shaped parapets, glazed bays with
//! a run of windows, iron balconets and the bars of a picture window.

use super::parts::{self, Hood, Plan};
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&StuccoRow);

// ── Shared pieces ──────────────────────────────────────────────────────────────────────────────────────────────────

/// Another tone of the same hue, for what a scheme has no part for: the shade between clay tiles.
pub(super) fn toned(k: Kind, tone: u8) -> Kind {
    let c = (k >> 8) as u8;
    if c == 0 {
        return k;
    }
    if c < 16 {
        // A grey: three steps darker.
        return kind(material(k), grey((c - 1 + 3).min(14)));
    }
    kind(material(k), 16 + (c - 16) / 10 * 10 + tone % 10)
}

/// The paint of a large plain piece, like the panel under a window: `k`, or a deeper tone of the body where `k` is as good
/// as black. A black line sharpens a front, and a black square reads as a hole in it.
pub(super) fn quiet(k: Kind, body: Kind) -> Kind {
    let c = (k >> 8) as u8;
    let black = if c < 16 { c > 9 } else { (c - 16) % 10 == 9 };
    if black { toned(body, 6) } else { k }
}

/// Wrought iron: railings, grilles, lamps.
pub(super) const IRON: Kind = kind(STEEL, grey(13));

/// The lot a place is in, as `Wall::lot` divides it, for `parapet`, which has no wall.
pub(super) fn lot_at(u: f32, long: f32, wide: f32) -> Lot {
    let n = (long / wide).round().max(1.0);
    let each = long / n;
    let index = (u / each).floor().clamp(0.0, n - 1.0);
    Lot { index: index as i32, u: u - index * each, wide: each }
}

/// Shapes a parapet takes over its middle, `x` cells from it, `half` either side: how far it rises over `base`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Shape {
    /// `n` steps up to the middle.
    Steps(i32),
    /// A round hump.
    Curve,
    /// A straight-sided gable.
    Gable,
    /// The mission gable: a short flat top, hollow shoulders, then a scroll down to the wall.
    Espadana,
}

pub(super) fn shaped(shape: Shape, x: f32, half: f32, base: i32, high: i32) -> i32 {
    let t = x.abs() / half.max(1.0);
    if t >= 1.0 {
        return base;
    }
    let lift = (high - base) as f32;
    let rise = match shape {
        Shape::Steps(n) => {
            let n = n.max(1) as f32;
            lift * ((1.0 - t) * n + 1.0).floor().min(n) / n
        }
        Shape::Curve => lift * (1.0 - t * t).sqrt(),
        Shape::Gable => lift * (1.0 - t),
        Shape::Espadana => {
            if t < 0.16 {
                lift
            } else if t < 0.62 {
                let s = (t - 0.16) / 0.46;
                lift * (1.0 - 0.45 * s * s.sqrt())
            } else {
                let s = (t - 0.62) / 0.38;
                lift * 0.55 * (1.0 - s * s).max(0.0).sqrt()
            }
        }
    };
    base + rise.round() as i32
}

/// Barrel tiles: a shadow between each row of them, and the round ends along their foot.
fn barrel(w: &Wall, k: Kind, foot: bool) -> Kind {
    let a = w.along().rem_euclid(4.0);
    if a < 1.0 || (foot && a > 3.2) { toned(k, 6) } else { k }
}

/// A pent roof of clay tiles against the wall, from `top` cells under the roof line (negative is over it) down to
/// `foot`, reaching `from` cells out at its top and `to` at its foot, on brackets every `pitch` cells.
pub(super) fn pent(w: &Wall, top: i32, foot: i32, from: f32, to: f32, pitch: f32, s: &Scheme) -> Option<Kind> {
    let down = w.down();
    if (top..=foot).contains(&down) {
        let reach = from + (to - from) * (down - top) as f32 / (foot - top).max(1) as f32;
        if w.far < reach {
            // A filled wedge: only its slope and its edge are seen.
            return Some(if down == foot { toned(s.roof, 6) } else { barrel(w, s.roof, down >= foot - 1) });
        }
        return None;
    }
    // Brackets under the eave of the tiles, tapering to the wall.
    if pitch > 0.0 && down > foot && down <= foot + 3 {
        let t = w.along().rem_euclid(pitch);
        let reach = to - 1.0 - (down - foot) as f32 * 1.4;
        if (t < 1.4) && w.far < reach {
            return Some(s.door);
        }
    }
    None
}

/// An iron balconet before a window: a stucco shelf at its sill on two corbels, a rail of bars on it.
pub(super) fn balconet(w: &Wall, mu: f32, half: f32, sill: i32, out: f32) -> Option<Kind> {
    let x = mu.abs();
    let fy = w.fy();
    if x > half + 1.5 || fy < sill - 4 || fy > sill + 8 || !w.clear() || w.far >= out {
        return None;
    }
    match fy - sill {
        -2..=-1 => Some(w.s.trim),
        -4..=-3 => ((x - half + 0.5).abs() < 1.2 && w.far < out * 0.5 * (fy - sill + 5) as f32).then_some(w.s.trim),
        0..=8 => {
            let edge = w.far >= out - 1.0 || x >= half + 0.5;
            let bar = (x * 2.0).round() as i32 % 3 == 0 || fy - sill == 8 || fy - sill == 1;
            (edge && bar).then_some(IRON)
        }
        _ => None,
    }
}

/// How a picture window is divided: `n` panes, the middle one widest when there are three, and a transom over the
/// side lights.
pub(super) fn panes(o: &WindowBay, n: i32) -> bool {
    let wide = 2.0 * o.half;
    let at = o.mu + o.half;
    let high = o.eff_head - o.eff_foot;
    let rail = (o.fy - o.eff_foot) == high * 7 / 10;
    let edges: &[f32] = if n >= 5 { &[0.2, 0.4, 0.6, 0.8] } else { &[0.22, 0.78] };
    let middle = (o.mu / o.half).abs() < if n >= 5 { 0.2 } else { 0.56 };
    edges.iter().any(|e| (at - e * wide).abs() < 0.6) || (rail && !middle)
}

/// A bay that stands out from the wall with a run of windows in it, its glass at its front.
#[derive(Clone, Copy)]
pub(super) struct Glazed {
    pub(super) plan: Plan,
    pub(super) half: f32,
    pub(super) out: f32,
    /// Its foot and top on the building's own scale, and its windows' sill and head from each floor.
    pub(super) from: i32,
    pub(super) to: i32,
    pub(super) sill: i32,
    pub(super) head: i32,
    /// Windows across its front, and the panes of each.
    pub(super) windows: i32,
    pub(super) panes: i32,
    pub(super) curve: Curve,
    /// Twisted columns between the windows, as the Marina's bays have.
    pub(super) twisted: bool,
    pub(super) frame: Kind,
    pub(super) panel: Kind,
}

impl Glazed {
    pub(super) fn reach(&self, mu: f32) -> f32 {
        let x = mu.abs();
        if x > self.half {
            return 0.0;
        }
        match self.plan {
            Plan::Square => self.out,
            Plan::Slanted => self.out * ((self.half - x) / self.out.max(1.0)).min(1.0),
            Plan::Round => self.out * (1.0 - (x / self.half).powi(2)).max(0.0).sqrt(),
        }
    }

    /// Where its flat faces stand, for the page.
    pub(super) fn planes(&self, mu: f32) -> Option<joinery::Projection> {
        let turn = if self.plan == Plan::Round { self.half * 0.8 / self.windows.max(1) as f32 } else { self.half - self.out };
        joinery::Projection::new(self.plan, mu, self.half, turn, self.out, self.from)
    }

    /// The span its windows share, either side of its middle.
    fn span(&self) -> f32 {
        match self.plan {
            Plan::Square => self.half - 1.3,
            Plan::Slanted => self.half - 1.3,
            Plan::Round => self.half * 0.8,
        }
    }

    pub(super) fn at(&self, w: &Wall, mu: f32, index: i32) -> Option<Kind> {
        let reach = self.reach(mu);
        if reach <= 0.0 || w.up < self.from || w.up > self.to || !w.clear() {
            return None;
        }
        let rise = w.up - self.from;
        let x = mu.abs();
        // Carried on a stepped moulding.
        if rise < 3 {
            let step = reach * (rise + 1) as f32 / 4.0 + 0.6;
            return (w.far < step.min(reach)).then_some(self.frame);
        }
        let depth = reach - w.far;
        let lip = |out: f32, k: Kind| (depth >= -out).then_some(k);
        if self.to - w.up <= 1 || rise == 3 {
            return lip(1.2, self.frame);
        }
        if depth < 0.0 {
            return None;
        }
        let fy = w.fy();
        let floor = w.floor();
        let bottom = w.bottom();
        let sill = self.sill.max(self.from + 5 - bottom);
        let head = self.head.min(self.to - 3 - bottom);
        let glazed = head - sill >= 8;
        if x >= self.half - 1.3 {
            return Some(self.frame);
        }
        if glazed && fy == sill - 1 {
            return lip(0.8, self.frame);
        }
        if !glazed || fy < sill || fy >= head {
            let inset = fy >= 2 && fy < sill - 2 && x < self.span() - 1.5 && depth < 1.0;
            return Some(if inset { quiet(self.panel, w.s.body) } else { w.s.body });
        }
        // Which window of the run, and where in it.
        let span = self.span();
        let (i, m) = Wall::part(mu + span, 2.0 * span, self.windows);
        let each = 2.0 * span / self.windows.max(1) as f32;
        let column = if self.twisted { 1.6 } else { 1.0 };
        let half = each * 0.5 - column;
        let below = head - 1 - fy;
        if x > span || m.abs() >= half || !self.curve.holds(m, half, below) {
            if self.twisted && m.abs() >= half {
                // A spiral: the light catches a band that climbs round the shaft.
                let turn = (fy + ((m.abs() - half) * 2.0) as i32).rem_euclid(4);
                return Some(if turn < 2 { self.frame } else { toned(self.frame, 7) });
            }
            return Some(if x > span { self.frame } else { w.s.body });
        }
        if w.size == 1 && depth < 0.9 {
            return Some(0);
        }
        let side = w.p.side.wrapping_sub(w.b.first as u32);
        let pane = index * 8 + i;
        if depth < if w.size == 1 { 2.0 } else { 2.7 } {
            let o = WindowBay {
                floor,
                fy,
                bay: pane,
                mu: m,
                half,
                bay_half_cap: half + 2.0,
                eff_foot: sill,
                eff_head: head,
                door: 0,
                window_side: side,
                has_opening: true,
                curve: self.curve,
            };
            if w.size == 1 && (if self.panes > 1 { panes(&o, self.panes) } else { parts::sash(&o) }) {
                return Some(w.s.sash);
            }
            return Some(window_glass(w.b.seed, side, floor, pane, false));
        }
        let u = m / half.max(1.0);
        let v = (fy - sill) as f32 / (head - sill).max(1) as f32;
        let room = arch::InteriorStyle::for_window(w.b.seed, side, floor, pane);
        Some(arch::window_interior(room, w.b.seed, floor, pane, u, v, None))
    }
}

// ── The row house ────────────────────────────────────────────────────────────────────────────────────────────────

struct StuccoRow;

/// Half the turret's width, and how far its top stands over the roof line.
const TURRET: f32 = 8.0;
const TURRET_TOP: i32 = 9;

/// The costumes a row house wears. Eight neighbours must look like eight siblings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Costume {
    Spanish,
    Stepped,
    Curved,
    Timbered,
    Turret,
    Moderne,
}

const COSTUMES: [Costume; 16] = {
    use Costume::*;
    [Spanish, Timbered, Moderne, Curved, Turret, Stepped, Turret, Stepped, Curved, Moderne, Curved, Turret, Moderne, Timbered, Spanish, Timbered]
};

/// One lot's design, from the building and the lot alone, so that every method agrees on it.
#[derive(Clone, Copy)]
struct Design {
    lot: Lot,
    costume: Costume,
    /// The picture window's middle, cells from this place, and half its width.
    pic: f32,
    pic_half: f32,
    /// The small window over the entry, cells from this place.
    side: f32,
    panes: i32,
    /// The picture window stands out in a shallow bay, or is flush with a balconet under it.
    bay: bool,
    arched: bool,
    /// A short wall: one window and a plain parapet.
    short: bool,
}

impl Design {
    fn of(b: &Building, along: f32, long: f32) -> Self {
        let lot = lot_at(along, long, 76.0);
        let v = u32::from(b.arch.variant) + lot.index as u32 * 7;
        let costume = COSTUMES[(v & 15) as usize];
        let short = lot.wide < 45.0;
        let pic_half = if short { (lot.wide * 0.28).clamp(4.0, 10.0) } else { (lot.wide * 0.19).clamp(11.0, 16.0) };
        let roll = b.seed.rotate_left(lot.index as u32 * 5 + 3) ^ v.wrapping_mul(0x9e37_79b9);
        Self {
            lot,
            costume,
            pic: lot.u - if short { lot.wide * 0.5 } else { lot.wide * 0.62 },
            pic_half,
            side: lot.u - lot.wide * 0.2,
            panes: if roll & 1 == 0 { 3 } else { 5 },
            bay: !short && costume != Costume::Moderne && (roll >> 3) % 3 != 0,
            arched: matches!(costume, Costume::Spanish | Costume::Curved) && roll & 4 != 0,
            short,
        }
    }

    fn parapet(&self) -> i32 {
        if self.short {
            return 3;
        }
        let w = self.lot.wide;
        let mid = self.lot.u - w * 0.5;
        match self.costume {
            Costume::Spanish => 7,
            Costume::Stepped => shaped(Shape::Steps(3), mid, w * 0.3, 3, 12),
            Costume::Curved => shaped(Shape::Curve, mid, w * 0.3, 3, 12),
            Costume::Timbered => shaped(Shape::Gable, self.pic, self.pic_half + 7.0, 3, 3 + (self.pic_half + 7.0) as i32),
            // The turret's own wall rises behind it to carry its cap.
            Costume::Turret if self.side.abs() < TURRET + 0.5 => TURRET_TOP,
            Costume::Turret => 3,
            Costume::Moderne => shaped(Shape::Steps(2), self.side, 6.0, 4, 11),
        }
    }

    /// Whether the picture window stands out: only where a storey is clear of the pavement.
    fn bay(&self, w: &Wall) -> bool {
        self.bay && w.first() + 24 < w.eave
    }

    fn picture(&self, w: &Wall) -> Glazed {
        let s = w.s;
        Glazed {
            plan: if self.costume == Costume::Timbered || self.pic_half < 13.0 { Plan::Square } else { Plan::Slanted },
            half: self.pic_half + 3.0,
            out: 5.0,
            from: w.first(),
            to: w.eave - 3,
            sill: 7,
            head: w.storey() - 6,
            windows: 1,
            panes: self.panes,
            curve: if self.arched { Curve::Segmental } else { Curve::Flat },
            twisted: false,
            frame: s.trim,
            panel: s.accent,
        }
    }

    fn turret(&self, w: &Wall) -> Option<Glazed> {
        (self.costume == Costume::Turret && !self.short && w.first() + 24 < w.eave).then(|| Glazed {
            plan: Plan::Round,
            half: TURRET,
            out: TURRET,
            from: w.first(),
            to: w.eave + TURRET_TOP,
            sill: 8,
            head: w.storey() - 7,
            windows: 3,
            panes: 1,
            curve: Curve::Round,
            twisted: false,
            frame: w.s.trim,
            panel: w.s.accent,
        })
    }
}

impl Front for StuccoRow {
    fn bay(&self, w: &Wall) -> Option<joinery::Projection> {
        let d = Design::of(w.b, w.along(), w.long());
        let turret = d.turret(w).filter(|t| d.side.abs() < t.half);
        match turret {
            Some(t) => t.planes(d.side),
            None => d.bay(w).then(|| d.picture(w)).and_then(|p| p.planes(d.pic)),
        }
    }

    fn opening(&self, w: &Wall) -> Option<Opening> {
        let d = Design::of(w.b, w.along(), w.long());
        let index = d.lot.index * 8;
        if w.floor() == 0 {
            if w.garage() {
                return None;
            }
            // A street storey without a garage: a pair of windows beside the door.
            let (i, mu) = Wall::part(d.lot.u, d.lot.wide, (d.lot.wide / 30.0).round().max(1.0) as i32);
            return Some(Opening { index: index + 4 + i, mu, half: 5.0, foot: 8, head: w.storey() - 9, curve: Curve::Flat });
        }
        let pic = d.picture(w);
        if d.bay(w) && d.pic.abs() < pic.half + 1.0 {
            return None;
        }
        if let Some(t) = d.turret(w) {
            if d.side.abs() < t.half + 1.0 {
                return None;
            }
        }
        if d.pic.abs() < d.pic_half + 2.0 {
            return Some(Opening {
                index,
                mu: d.pic,
                half: d.pic_half,
                foot: 7,
                head: w.storey() - 6,
                curve: if d.arched { Curve::Segmental } else { Curve::Flat },
            });
        }
        if d.short {
            return None;
        }
        let arch = matches!(d.costume, Costume::Spanish | Costume::Curved) || (d.costume == Costume::Stepped && w.last());
        Some(Opening { index: index + 1, mu: d.side, half: 4.2, foot: 9, head: w.storey() - 8, curve: if arch { Curve::Round } else { Curve::Flat } })
    }

    fn bar(&self, w: &Wall, o: &WindowBay) -> bool {
        if o.half >= 9.0 && o.floor > 0 {
            return panes(o, Design::of(w.b, w.along(), w.long()).panes);
        }
        parts::sash(o)
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = Design::of(w.b, w.along(), w.long());
        let down = w.down();
        let rise = parapet_at(w.b, w.p);
        // The coping of the parapet.
        if down <= -rise + 1 && rise > 0 {
            return Some(if matches!(d.costume, Costume::Curved | Costume::Spanish) { s.roof } else { s.trim });
        }
        match d.costume {
            Costume::Timbered if down < 6 && !d.short => {
                // Half timbering in the gable: posts, a rail and braces of the door's wood on the accent.
                let x = d.pic.abs();
                let post = (x.rem_euclid(7.0) < 1.2) || down == 5;
                let brace = ((x.rem_euclid(14.0)) - (down + 8).rem_euclid(14) as f32).abs() < 1.0;
                if x < d.pic_half + 7.0 && down <= 5 {
                    return Some(if post || brace { s.door } else { s.accent });
                }
            }
            Costume::Moderne if !d.short => {
                // Speed lines: three grooves that run the width of the front under the parapet.
                if (3..12).contains(&down) && down % 3 == 0 && w.far < 1.0 && d.side.abs() > 6.0 {
                    return Some(0);
                }
            }
            Costume::Stepped if !d.short => {
                // A diamond vent in the middle of the steps.
                let mid = d.lot.u - d.lot.wide * 0.5;
                if mid.abs() + (down + 5).abs() as f32 <= 3.0 {
                    return Some(if w.far < 1.0 { 0 } else { s.accent });
                }
            }
            _ => {}
        }
        if w.up < w.first() && w.p.shop.is_none() {
            // The street storey: a darker plinth and the base colour above it.
            return Some(if w.street <= 4 { toned(s.base, 8) } else { s.base });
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
        let rise = parapet_at(w.b, w.p);
        if let Some(t) = d.turret(w) {
            let r = t.reach(d.side);
            if r > 0.0 && w.up > t.to {
                // A cone of tiles on the turret.
                let h = (w.up - t.to) as f32;
                // A column is drawn only four cells over its wall: a squat cap.
                let left = 1.0 - h / 5.0;
                let x = d.side.abs();
                if left > 0.0 && x < t.half * left && w.far < t.out * left * (1.0 - (x / (t.half * left)).powi(2)).max(0.0).sqrt() {
                    return Some(if h as i32 == 1 { s.trim } else { barrel(w, s.roof, false) });
                }
                if w.up == t.to + 1 && x < t.half + 1.0 && w.far < t.reach(d.side) + 1.0 {
                    return Some(s.trim);
                }
                return None;
            }
            if let Some(k) = t.at(w, d.side, d.lot.index * 2 + 1) {
                return Some(k);
            }
        }
        // The coping stands a little proud of the parapet's face.
        if rise > 0 && (down == -rise || down == -rise + 1) && w.far < 1.3 {
            return Some(if matches!(d.costume, Costume::Curved | Costume::Spanish) { s.roof } else { s.trim });
        }
        let pic = d.picture(w);
        if d.bay(w) {
            if let Some(k) = pic.at(w, d.pic, d.lot.index * 2) {
                return Some(k);
            }
        }
        match d.costume {
            Costume::Spanish if !d.short => {
                if let Some(k) = pent(w, -rise + 2, 1, 1.5, 6.0, 9.0, s) {
                    return Some(k);
                }
            }
            Costume::Timbered if !d.short => {
                // A barge board along the gable's edge.
                let edge = -down - rise;
                if (-2..=0).contains(&edge) && d.pic.abs() < d.pic_half + 7.5 && w.far < 2.2 {
                    return Some(s.trim);
                }
            }
            Costume::Moderne if !d.short => {
                // A fin rises the height of the front beside the entry window.
                if (d.side - 6.0).abs() < 1.1 && w.up >= w.first() && down >= -rise && w.far < 3.0 {
                    return Some(s.trim);
                }
            }
            _ => {}
        }
        if w.up < w.first() {
            return None;
        }
        // The belt over the garage storey.
        if w.up - w.first() < 2 && w.far < 1.2 && down > 3 {
            return Some(s.trim);
        }
        if let Some(o) = layout(self, w).filter(|o| o.floor > 0) {
            if o.half >= 9.0 {
                // A flush picture window: a deep frame and a balconet before it.
                let x = o.mu.abs();
                if x < o.half + 2.0 && (o.eff_foot - 1..=o.eff_head).contains(&o.fy) && (x >= o.half || o.fy == o.eff_head || o.fy == o.eff_foot - 1) && w.far < 2.5 {
                    return Some(s.trim);
                }
                return balconet(w, o.mu, o.half, o.eff_foot, 3.5);
            }
            let hood = if o.curve == Curve::Round { Hood::Label } else { Hood::Shelf };
            return parts::casing(w, &o, hood, s.trim);
        }
        None
    }

    fn crown(&self) -> i32 {
        4
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        Design::of(b, u, long).parapet()
    }

    fn tallest_parapet(&self) -> i32 {
        // The half-timbered gable over the widest picture window.
        3 + 16 + 7
    }
}

//! Pieces that several forms share: bays, cornices, hoods, belts. Each is asked about one cell and answers with what
//! it puts there, so a form reads as a list of the things on its front.

use super::*;

/// The ordinary double-hung sash: a meeting rail, and a mullion for about every 1.1 m of width.
pub(in crate::bay) fn sash(o: &WindowBay) -> bool {
    let wide = 2.0 * o.half;
    let n = (wide / 11.0).round().max(1.0);
    let across = (o.mu + o.half) / wide * n;
    let nearest = across.round();
    (nearest > 0.0 && nearest < n && (across - nearest).abs() * wide / n < 0.6)
        || o.fy - o.eff_foot == (o.eff_head - o.eff_foot) / 2
}

/// A grid of panes about `wide` by `high` cells, as in a steel sash.
pub(in crate::bay) fn grid(o: &WindowBay, wide: f32, high: f32) -> bool {
    let line = |at: f32, span: f32, pitch: f32| {
        let n = (span / pitch).round().max(1.0);
        let t = at / span * n;
        t.round() > 0.0 && t.round() < n && (t - t.round()).abs() * span / n < 0.55
    };
    line(o.mu + o.half, 2.0 * o.half, wide)
        || line((o.fy - o.eff_foot) as f32 + 0.5, (o.eff_head - o.eff_foot) as f32, high)
}

/// One course of a cornice: how many cells below the roof line it starts, how far it stands out, what it is made of.
pub(in crate::bay) type Course = (i32, f32, Kind);

/// Brackets under a cornice, from one height to another, each `half` a width either side of its middle.
#[derive(Clone, Copy)]
pub(in crate::bay) struct Brackets {
    pub(in crate::bay) pitch: f32,
    pub(in crate::bay) half: f32,
    pub(in crate::bay) from: i32,
    pub(in crate::bay) to: i32,
    pub(in crate::bay) reach: f32,
    pub(in crate::bay) kind: Kind,
}

impl Brackets {
    /// The pitch divides the wall, so that both ends have a bracket. Each tapers towards its foot.
    fn at(&self, w: &Wall, out: f32) -> Option<Kind> {
        let down = w.down();
        if !(self.from..=self.to).contains(&down) {
            return None;
        }
        let inner = (w.long() - 2.0 * self.half).max(1.0);
        let n = (inner / self.pitch).round().max(1.0);
        let t = (w.along() - self.half) / inner * n;
        let taper = 1.0 - 0.6 * (down - self.from) as f32 / (self.to - self.from + 1) as f32;
        ((t - t.round()).abs() * inner / n <= self.half && w.far < out + self.reach * taper).then_some(self.kind)
    }
}

/// A cornice over the whole wall. `out` moves it with whatever it runs round, a bay for one.
pub(in crate::bay) fn cornice(w: &Wall, out: f32, courses: &[Course], brackets: Option<Brackets>) -> Option<Kind> {
    let down = w.down();
    if let Some(k) = brackets.and_then(|b| b.at(w, out)) {
        return Some(k);
    }
    // The last course at or above this height reaches down to the next one.
    let i = courses.iter().rposition(|c| c.0 <= down)?;
    let (_, reach, k) = courses[i];
    (reach > 0.0 && w.far < out + reach).then_some(k)
}

/// The plan of a bay that stands out from a wall.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::bay) enum Plan {
    /// Two cheeks at an angle, San Francisco's commonest.
    Slanted,
    Square,
    Round,
}

#[derive(Clone, Copy)]
pub(in crate::bay) struct Bay {
    pub(in crate::bay) plan: Plan,
    /// Half its width at the wall, half the width of its front, and how far it stands out.
    pub(in crate::bay) half: f32,
    pub(in crate::bay) face: f32,
    pub(in crate::bay) out: f32,
    /// Its foot and its top, on the building's own scale.
    pub(in crate::bay) from: i32,
    pub(in crate::bay) to: i32,
    /// Sill and head of its windows, from each floor.
    pub(in crate::bay) sill: i32,
    pub(in crate::bay) head: i32,
    /// The storey's belt, its panels under the windows and its corner posts.
    pub(in crate::bay) belt: Kind,
    pub(in crate::bay) panel: Kind,
    pub(in crate::bay) post: Kind,
}

impl Bay {
    /// How far the bay stands out `mu` cells from its middle.
    pub(in crate::bay) fn reach(&self, mu: f32) -> f32 {
        let x = mu.abs();
        if x > self.half {
            return 0.0;
        }
        match self.plan {
            Plan::Square => self.out,
            Plan::Slanted => {
                let cheek = (self.half - self.face).max(1.0);
                self.out * (1.0 - ((x - self.face) / cheek).clamp(0.0, 1.0))
            }
            Plan::Round => self.out * (1.0 - (x / self.half).powi(2)).max(0.0).sqrt(),
        }
    }

    /// Where its flat faces stand, for the page.
    pub(in crate::bay) fn planes(&self, mu: f32) -> Option<joinery::Projection> {
        let turn = if self.plan == Plan::Round { self.half * 0.42 } else { self.face };
        joinery::Projection::new(self.plan, mu, self.half, turn, self.out, self.from)
    }

    /// The bay's own cells: its foot, belts, posts, panels and windows. `index` tells its windows from their neighbours'.
    pub(in crate::bay) fn at(&self, w: &Wall, mu: f32, index: i32) -> Option<Kind> {
        let reach = self.reach(mu);
        if reach <= 0.0 || w.up < self.from || w.up > self.to || !w.clear() {
            return None;
        }
        let (x, rise) = (mu.abs(), w.up - self.from);
        // It is carried on a stepped moulding, and a shelf of cells under a shelf holds.
        if rise < 3 {
            let step = reach * (rise + 1) as f32 / 4.0 + 1.0;
            return (w.far < step.min(reach)).then_some(if rise == 1 { super::stucco_row::quiet(w.s.accent, w.s.body) } else { self.belt });
        }
        let depth = reach - w.far;
        let fy = w.fy();
        let floor = w.floor();
        let bottom = w.bottom();
        let sill = self.sill.max(self.from + 4 - bottom);
        let head = self.head.min(self.to - 3 - bottom);
        let glazed = head - sill >= 9;
        let lip = |out: f32, k: Kind| (depth >= -out).then_some(k);
        if fy == 0 || rise == 3 || self.to - w.up <= 1 {
            return lip(1.3, self.belt);
        }
        if glazed && (fy == sill - 1 || fy == head) {
            return lip(0.9, w.s.trim);
        }
        if depth < 0.0 {
            return None;
        }
        // Posts stand at the wall and where the cheeks turn. The rest of each side is its window.
        let turn = match self.plan {
            Plan::Round => (x - self.half * 0.42).abs() < 1.0,
            _ => (x - self.face).abs() < 1.3,
        };
        if turn || x >= self.half - 1.3 {
            return Some(self.post);
        }
        if !glazed || fy < sill || fy >= head {
            // A panel sunk in a frame of the body's colour under each window.
            let inset = fy >= 2 && fy < sill - 2 && (x - self.face).abs() > 2.4 && x < self.half - 2.4;
            return Some(if inset && depth < 1.0 { super::stucco_row::quiet(self.panel, w.s.body) } else { w.s.body });
        }
        if w.size == 1 && depth < 0.9 {
            return Some(0);
        }
        let side = w.p.side.wrapping_sub(w.b.first as u32);
        // Each of the three faces is a window of its own.
        let pane = index * 3 + if x < self.face { 0 } else if mu < 0.0 { 1 } else { 2 };
        if depth < if w.size == 1 { 2.3 } else { 2.7 } {
            if w.size == 1 && fy == (head + sill) / 2 {
                return Some(w.s.sash);
            }
            return Some(window_glass(w.b.seed, side, floor, pane, false));
        }
        let u = if x < self.face { mu / self.face } else { 2.0 * (x - self.face) / (self.half - self.face) - 1.0 };
        let v = (fy - sill) as f32 / (head - sill) as f32;
        let room = arch::InteriorStyle::for_window(w.b.seed, side, floor, pane);
        Some(arch::window_interior(room, w.b.seed, floor, pane, u, v, None))
    }
}

/// What stands over a window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::bay) enum Hood {
    /// A shelf on two ears.
    Shelf,
    /// A low triangle.
    Pediment,
    /// A curved label that follows an arched head.
    Label,
}

/// Casing, sill and hood round a window that is flush in the wall.
pub(in crate::bay) fn casing(w: &Wall, o: &WindowBay, hood: Hood, k: Kind) -> Option<Kind> {
    if !o.has_opening || w.up < w.first() || !w.clear() {
        return None;
    }
    let x = o.mu.abs();
    let over = o.fy - o.eff_head;
    if o.fy == o.eff_foot - 1 {
        return (x <= o.half + 1.6 && w.far < 1.9).then_some(k);
    }
    if (o.eff_foot..o.eff_head).contains(&o.fy) {
        let open = x < o.half && o.curve.holds(o.mu, o.half, o.eff_head - 1 - o.fy);
        return (!open && x < o.half + 1.6 && w.far < 1.0).then_some(k);
    }
    let reach = match hood {
        Hood::Shelf => match over {
            0 if x < o.half + 1.6 => 1.0,
            1 if x < o.half + 1.6 => 1.6,
            2 if x < o.half + 2.8 => 2.9,
            _ => 0.0,
        },
        Hood::Pediment => {
            let slope = ((o.half + 2.6 - x) * 0.55).floor() as i32;
            match over {
                0 if x < o.half + 1.6 => 1.0,
                1 if x < o.half + 2.8 => 2.9,
                2.. if over - 2 <= slope && x < o.half + 2.8 => if over - 2 == slope { 2.9 } else { 1.0 },
                _ => 0.0,
            }
        }
        Hood::Label => match over {
            0..=1 if x < o.half + 1.6 => 1.9,
            _ => 0.0,
        },
    };
    (w.far < reach).then_some(k)
}

/// Blocks that alternate long and short up each end of a wall.
pub(in crate::bay) fn quoins(w: &Wall, k: Kind) -> Option<Kind> {
    let course = w.up.div_euclid(4);
    let long = if course & 1 == 0 { 6.0 } else { 3.6 };
    (w.end() < long && w.up.rem_euclid(4) != 0 && w.far < 1.0).then_some(k)
}

//! The plan of a building of any outline and any height (#2580). A form (form.rs) says what upright masses it is made of, a
//! design (towers.rs) what its bays look like; this lays one on the other: floors, walls in bays, a street storey, crowns
//! and what stands on the roofs. A storey is told once and stands as often as there are storeys like it, so that a tower
//! of fifty costs what a house of three does.

use super::build::Builder;
use super::fittings::{DARK, PANE, SLAB};
use super::form::Edge;
use super::record::*;
use super::towers::{self, Crown, Design, Grid, Ground};
use super::*;
use crate::kinds::*;

/// An outside wall, and how deep the rooms behind it are open.
const THICK: i16 = 12;
const ROOM: i16 = 240;
/// How far in the glass stands where the pavement goes on under a building.
const WALK: i16 = 104;
/// The glass of a hall from afar, where its lamps are not seen: all of it lit of an evening, as the hall is.
const HALL_PANE: Kind = PANE + (3 << 8);
/// A mass within this of another's side stands on the same line.
const FLUSH: f32 = 10.0;

/// The heights of its floors. The street's is 0, and what the slope opens below it is under 0.
struct Floors {
    ground: i16,
    street: i16,
    storey: i16,
    /// How many there are over the street storey's floor: the roof is this one.
    top: i16,
}

impl Floors {
    fn lay(form: &Form, d: &Design, ground: i16) -> Self {
        let roof = form.volumes.iter().filter(|v| v.usage == Use::Rooms).map(|v| v.top * 4).max().unwrap_or(0).max(ground + 100);
        let high = roof - ground;
        let given = |n: i16| (high - d.street) / (n - 1).max(1);
        let n = match form.look.storeys as i16 {
            1 => 1,
            n if n > 1 && (100..=230).contains(&given(n)) => n,
            _ if high < d.street + d.storey * 2 / 3 => 1,
            _ => 1 + ((f32::from(high - d.street) / f32::from(d.storey)).round() as i16).max(1),
        };
        if n == 1 {
            return Self { ground, street: high, storey: d.storey, top: 1 };
        }
        let mut street = d.street.min(high - (n - 1) * 100).max(112);
        let storey = ((high - street) / (n - 1)) & !1;
        street = high - storey * (n - 1);
        Self { ground, street, storey, top: n }
    }

    fn at(&self, k: i16) -> i16 {
        if k <= 0 { self.ground + k * 132 } else { self.ground + self.street + (k - 1) * self.storey }
    }

    /// The floor nearest a height, no lower than the street storey's ceiling.
    fn near(&self, y: i16) -> i16 {
        (1..=self.top).min_by_key(|&k| (self.at(k) - y).abs()).unwrap_or(1)
    }
}

/// A mass as it is built: its roof, the roof it stands on, and the floors between.
struct Mass {
    ring: i16,
    usage: Use,
    /// Its deck and, for rooms, which floor that is.
    top: i16,
    deck: i16,
    foot: i16,
}

/// A stretch of a mass's side that is seen, from a roof beside it or from the ground (`from` None).
struct Wall {
    edge: Edge,
    span: [f32; 2],
    from: Option<i16>,
    mass: usize,
    /// It goes on up in the line of the wall under it.
    sheer: bool,
    /// Where along it nothing stands on the roof's edge.
    crowned: Vec<[f32; 2]>,
}

pub fn house(site: &Site) -> House {
    let plain;
    let form = match &site.form {
        Some(form) => form.as_ref(),
        None => {
            let high = site.eave_q().unwrap_or(150 + i16::from(site.floors) * 130);
            plain = Form::plain(site, high);
            &plain
        }
    };
    let d = towers::design(site, &form.look);
    let mut b = Builder::default();
    for ring in &form.rings {
        b.ring(ring.clone());
    }
    b.house.outline = Some(0);
    b.house.glass = d.glass;
    b.house.board = towers::darker(d.glass);
    let edges = form.rings[0].edges();
    let low = edges.iter().map(|e| e.ground[0]).fold(f32::INFINITY, f32::min).floor() as i16;
    // It is entered from its longest side on a street.
    let front = edges.iter().enumerate().max_by(|(_, p), (_, q)| (p.street, p.long).partial_cmp(&(q.street, q.long)).unwrap_or(std::cmp::Ordering::Equal));
    let (front, door) = front.map_or((0, 0.0), |(i, e)| (i, e.long * 0.5));
    let floors = Floors::lay(form, &d, (edges[front].ground_at(door) / 4.0).round() as i16 * 4);
    b.house.glass_from = floors.ground + floors.street;
    b.house.let_out = d.ground == Ground::Shops;
    let mut plan = Plan { site, d, floors, front, low, masses: Vec::new(), lines: Vec::new() };
    plan.masses(form);
    let walls = plan.walls(form);
    for i in 0..plan.masses.len() {
        plan.shell(&mut b, i);
        for wall in walls.iter().filter(|w| w.mass == i) {
            plan.wall(&mut b, wall);
        }
        plan.roof(&mut b, form, i);
    }
    plan.street(&mut b, &edges);
    let ([a0, o0], [a1, o1]) = form.rings[0].bounds();
    b.house.digs.push(Dig { lo: [a0, o0], hi: [a1, o1], y: plan.foot() + 8 });
    common::push_brick_skin(&mut b.house, d.body, site.wall_ci != 0);
    b.done(site, [0, 40, 0, 0])
}

struct Plan<'a> {
    site: &'a Site,
    d: Design,
    floors: Floors,
    /// The side it is entered from.
    front: usize,
    /// The lowest ground at its walls.
    low: i16,
    /// The lowest first.
    masses: Vec<Mass>,
    /// Where the bays of each line of wall fall: its way, how far in it is, a bay's start along it and a bay's width.
    lines: Vec<([f32; 2], f32, f32, i16)>,
}

impl Plan<'_> {
    /// Under everything: the ground its walls go down into.
    fn foot(&self) -> i16 {
        self.low.min(self.floors.ground) - 48
    }

    fn masses(&mut self, form: &Form) {
        self.masses = form.volumes.iter().map(|v| {
            let y = v.top * 4;
            let deck = if v.usage == Use::Rooms { self.floors.near(y) } else { 0 };
            Mass { ring: i16::from(v.ring), usage: v.usage, top: if deck > 0 { self.floors.at(deck) } else { y }, deck, foot: 0 }
        }).collect();
        self.masses.sort_by_key(|m| (m.top, m.usage as u8));
        for i in 0..self.masses.len() {
            // It stands on the highest roof that all of its corners are over.
            let ring = &form.rings[self.masses[i].ring as usize];
            let foot = self.masses[..i].iter().filter(|m| m.top < self.masses[i].top).filter(|m| {
                let under = &form.rings[m.ring as usize];
                ring.loops.iter().flatten().all(|c| under.deep(f32::from(c.at[0]), f32::from(c.at[1])) > -FLUSH)
            }).map(|m| m.top).max();
            self.masses[i].foot = foot.unwrap_or_else(|| self.foot());
        }
        // A plant room that sank into the storeys under it is seen by its own height at least.
        for i in 0..self.masses.len() {
            let m = &mut self.masses[i];
            if m.usage != Use::Rooms && m.foot > self.floors.ground {
                m.top = m.top.max(m.foot + 60);
            }
        }
    }

    fn walls(&self, form: &Form) -> Vec<Wall> {
        let mut out: Vec<Wall> = Vec::new();
        for (i, m) in self.masses.iter().enumerate() {
            for edge in form.rings[m.ring as usize].edges() {
                let mut cuts = vec![0.0, edge.long];
                for other in self.masses.iter().filter(|o| o.ring != m.ring) {
                    for e in form.rings[other.ring as usize].edges() {
                        let rel = [e.from[0] - edge.from[0], e.from[1] - edge.from[1]];
                        let (t, off) = (rel[0] * edge.way[0] + rel[1] * edge.way[1], rel[0] * edge.inward[0] + rel[1] * edge.inward[1]);
                        let (dt, dn) = (e.way[0] * edge.way[0] + e.way[1] * edge.way[1], e.way[0] * edge.inward[0] + e.way[1] * edge.inward[1]);
                        if off.abs() < FLUSH {
                            cuts.push(t);
                        }
                        if dn.abs() > 0.02 && (0.0..e.long).contains(&(-off / dn)) {
                            cuts.push(t - off / dn * dt);
                        }
                    }
                }
                cuts.retain(|t| (0.0..=edge.long).contains(t));
                cuts.sort_by(f32::total_cmp);
                cuts.dedup_by(|b, a| *b - *a < 6.0);
                let last = cuts.len() - 1;
                if last > 0 { cuts[last] = edge.long; }
                for pair in cuts.windows(2) {
                    let mid = edge.at((pair[0] + pair[1]) * 0.5);
                    let by = |n: f32| [mid[0] + edge.inward[0] * n, mid[1] + edge.inward[1] * n];
                    let (inside, outside) = (by(FLUSH), by(-FLUSH));
                    let holds = |o: &Mass, p: [f32; 2]| form.rings[o.ring as usize].holds(p);
                    let (lower, higher) = (&self.masses[..i], &self.masses[i + 1..]);
                    let same = lower.iter().any(|o| o.top == m.top && holds(o, inside));
                    if same || higher.iter().any(|o| holds(o, outside)) {
                        continue;
                    }
                    let from = lower.iter().filter(|o| holds(o, inside) || holds(o, outside)).map(|o| o.top).max();
                    if from.is_some_and(|y| y >= m.top) {
                        continue;
                    }
                    let rises = higher.iter().any(|o| o.usage != Use::Mast && holds(o, inside));
                    let span = [pair[0], pair[1]];
                    let joins = out.last_mut().filter(|w| w.mass == i && w.from == from && w.edge.from == edge.from && (w.span[1] - pair[0]).abs() < 1.0);
                    let wall = if let Some(wall) = joins {
                        wall.span[1] = pair[1];
                        wall
                    } else {
                        let sheer = !lower.iter().any(|o| holds(o, outside));
                        out.push(Wall { edge, span, from, mass: i, sheer, crowned: Vec::new() });
                        out.last_mut().unwrap()
                    };
                    if !rises {
                        match wall.crowned.last_mut().filter(|c| (c[1] - span[0]).abs() < 1.0) {
                            Some(c) => c[1] = span[1],
                            None => wall.crowned.push(span),
                        }
                    }
                }
            }
        }
        out
    }

    /// The upright skin of a mass, its floors, and what is not seen into.
    fn shell(&self, b: &mut Builder, i: usize) {
        let (d, m, f) = (&self.d, &self.masses[i], &self.floors);
        let body = if m.usage == Use::Rooms { d.body } else { d.plant };
        if m.usage == Use::Mast {
            return self.mast(b, m);
        }
        let y = [m.foot, m.top];
        b.within(body, m.ring, y, 0, FAR);
        b.within(0, m.ring, y, -THICK, NEAR);
        b.within(body, m.ring, y, THICK, NEAR);
        if m.usage == Use::Plant {
            b.within(d.plant, m.ring, y, -THICK, NEAR);
            return;
        }
        // The ground under it, the street's floor, and those the slope opens below.
        let grounded = m.foot < f.ground;
        let (board, white, stone) = (kind(CONCRETE, grey(5)), kind(PLASTER, grey(1)), kind(CONCRETE, colour(2, 8)));
        if grounded {
            let mut k = 0;
            while f.at(k) > self.low + 60 {
                k -= 1;
            }
            b.within(board, m.ring, [m.foot, f.at(k) - 4], -THICK, NEAR);
            for k in k..=0 {
                b.within(stone, m.ring, [f.at(k) - SLAB, f.at(k)], -THICK, NEAR);
            }
            b.within(kind(CONCRETE, colour(2, 7)), m.ring, [f.at(k), f.at(1)], -THICK - 360, NEAR);
        }
        // Over the street its glass is a mirror (`House::glass_from`), and its rooms are for who stands in them. From a block
        // away it is one dark mass behind the panes, by which the page tells which way each wall looks.
        let blind = f.at(1).max(m.foot);
        b.within(DARK, m.ring, [blind, m.top], -THICK, 1 << 1);
        let first = (1..=m.deck).find(|&k| f.at(k) > m.foot).unwrap_or(m.deck);
        let carpet = pick(self.site, 71, &[kind(PLASTER, grey(6)), kind(PLASTER, colour(13, 8)), kind(WOOD, colour(2, 8)), kind(PLASTER, colour(2, 9))]);
        let slab = b.part(format!("slab {}", m.ring), |b| {
            b.within(carpet, m.ring, [-SLAB, 0], -THICK, NEAREST);
            b.within(white, m.ring, [-SLAB, -4], -THICK, NEAREST);
        });
        b.stack(slab, [0.0, f32::from(f.at(first)), 0.0], 0, false, (m.deck - first).max(0) as u16, f.storey);
        let core = f.at(first).max(m.foot);
        b.within(kind(PLASTER, colour(2, 7)), m.ring, [core, m.top - SLAB], -THICK - ROOM, NEAREST);
    }

    /// A pole with a few rungs, never a block.
    fn mast(&self, b: &mut Builder, m: &Mass) {
        let ([a0, o0], [a1, o1]) = b.house_ring(m.ring).bounds();
        let (a, o, high) = ((a0 + a1) / 2, (o0 + o1) / 2, m.top - m.foot);
        let steel = kind(STEEL, grey(4));
        for (r, share) in [(5, 0.45), (3, 0.75), (2, 1.0)] {
            let y = [m.foot, m.foot + (f32::from(high) * share) as i16];
            b.put(Solid::new(steel, [a - r, a + r], y, [o - r, o + r]).form(ROUND, 0, 0).fine().seen(NEAR | 1 << 2));
        }
        let rungs = (high / 90).clamp(1, 12);
        for k in 0..rungs {
            let (y, r) = (m.foot + 40 + k * 60, 20 - k);
            if y < m.top - 20 {
                b.put(Solid::new(steel, [a - r, a + r], [y, y + 2], [o - 1, o + 1]).fine().seen(NEAR));
                b.put(Solid::new(steel, [a - 1, a + 1], [y + 20, y + 22], [o - r, o + r]).fine().seen(NEAR));
            }
        }
    }

    /// Where the bays of a wall fall: the start of the first along it, how many, and how wide. The same on every part of one
    /// line, so that a tower's windows stand over those of its base.
    fn rhythm(&mut self, wall: &Wall) -> Option<(f32, i16, i16)> {
        let (e, [t0, t1]) = (&wall.edge, wall.span);
        let along = |t: f32| { let p = e.at(t); p[0] * e.way[0] + p[1] * e.way[1] };
        let off = e.from[0] * e.inward[0] + e.from[1] * e.inward[1];
        // (Of glass from corner to corner, a pane may stand out by a frame's width sooner than a whole bay is lost.)
        let least = if self.d.corner <= 8 { -3.0 } else { f32::from(self.d.corner.min(16)) - 2.0 };
        if let Some(&(_, _, phase, m)) = self.lines.iter().find(|(way, at, ..)| way[0] * e.way[0] + way[1] * e.way[1] > 0.9998 && (at - off).abs() < FLUSH) {
            let (from, to, m_) = (along(t0) + least, along(t1) - least, f32::from(m));
            let first = phase + ((from - phase) / m_).ceil() * m_;
            let n = ((to - first) / m_).floor() as i16;
            return (n > 0).then_some((t0 + first - along(t0), n, m));
        }
        let long = t1 - t0;
        // The corner takes what is over, and shrinks before a bay is lost.
        // Where a wall only bends, as round a curve, there is none to speak of.
        let corner = |turn: f32| if turn.abs() < 0.4 { 2.0 } else { f32::from(self.d.corner).min(long * 0.12) };
        let ends = [corner(e.turns[0]), corner(e.turns[1])];
        let clear = long - ends[0].max(ends[1]) * 2.0;
        let bay = f32::from(self.d.bay);
        // (A corner cut off a building of glass is one pane.)
        if clear < if self.d.corner <= 8 { 20.0 } else { 40.0 } {
            return None;
        }
        let even = |n: f32| ((clear / n) as i16 & !1).min(self.d.bay * 3 / 2);
        let mut n = (clear / bay).round().max(1.0);
        if self.d.corner <= 8 {
            // A front that is window from corner to corner has nothing to take up what is over: as many bays as leave the least.
            let over = |n: f32| clear - n * f32::from(even(n));
            let (few, many) = ((clear / bay * 0.87).ceil().max(1.0) as i16, (clear / bay * 1.15).floor() as i16);
            for other in (few..=many).map(f32::from) {
                if over(other) + 0.5 < over(n) { n = other; }
            }
        }
        let m = even(n);
        let start = t0 + (long - n * f32::from(m)) * 0.5;
        self.lines.push((e.way, off, along(start), m));
        Some((start, n as i16, m))
    }

    fn wall(&mut self, b: &mut Builder, wall: &Wall) {
        let (e, [t0, t1]) = (wall.edge, wall.span);
        let long = t1 - t0;
        let rooms = self.masses[wall.mass].usage == Use::Rooms;
        if self.masses[wall.mass].usage == Use::Mast || long < 2.0 {
            return;
        }
        let bays = if rooms { self.rhythm(wall) } else { None };
        let (d, f, m) = (self.d, &self.floors, &self.masses[wall.mass]);
        let foot = wall.from.unwrap_or(self.foot());
        let at = e.at(0.0);
        b.along(at[0], 0.0, at[1], e.way, |b| {
            let (from, to) = (t0.round() as i16, t1.round() as i16);
            let face = b.face([from, to], [foot, m.top], 0, -1.0);
            b.house.faces.push(face);
            if b.slanted() {
                b.lattice([from, to], [-40, THICK + 2], [foot, m.top + 60]);
            }
            if !rooms {
                // Flush with the front it is that front's own high wall, not a room for machines.
                if !wall.sheer {
                    self.louvres(b, [from, to], [foot + 12, m.top - 14]);
                }
                return;
            }
            let ground = [e.ground_at(t0), e.ground_at(t1)];
            let highest = ground[0].max(ground[1]) as i16;
            // The first floor that is a storey like the rest: over the ground all along, or on the roof this wall begins at.
            let first = match wall.from {
                Some(y) => (1..=m.deck).find(|&k| f.at(k) >= y - 8).unwrap_or(m.deck),
                None => (1..m.deck).find(|&k| f.at(k) >= highest - 20).unwrap_or(m.deck),
            };
            let shown = if e.street { i16::MIN } else { e.blind as i16 };
            let open = (first..=m.deck).find(|&k| f.at(k) + f.storey / 2 > shown).unwrap_or(m.deck);
            let party = !e.street && e.blind > 0.0 && !d.sides_open;
            if wall.from.is_none() {
                self.street_storeys(b, &e, [t0, t1], bays, first, party);
            }
            if let Some((start, n, bay)) = bays {
                let [base_to, top_from] = [(1 + d.base_storeys).min(m.deck), (m.deck - d.top_storeys).max(1 + d.base_storeys)];
                // The top is a top where it is seen as one: with a roof's edge over it and a shaft under it.
                let least = first.max(open) + d.top_storeys + 2;
                let top_from = if wall.crowned.is_empty() || top_from < least { m.deck } else { top_from };
                // A round head belongs to the last storey only.
                let last = if d.top_grid.arch { (m.deck - 1).max(top_from) } else { top_from };
                let zones = [(d.base_grid, 1, base_to), (d.shaft, base_to, top_from), (Grid { arch: false, ..d.top_grid }, top_from, last), (d.top_grid, last, m.deck)];
                for (grid, from, to) in zones {
                    let mut grid = grid.within(bay);
                    if !e.street || n < 2 || bay < 80 {
                        grid.oriel = None;
                    }
                    let (from, to) = (from.max(open), to);
                    if from >= to {
                        continue;
                    }
                    if party {
                        // Over a neighbour's roof an old building has a plain wall and a few windows for light.
                        let plain = Grid { lights: 1, pier: bay * 2 - 44, sill: 34, head: 30, panel: None, fin: None, band: None, arch: false, ledge: None, oriel: None, rail: 50, ..d.shaft };
                        if n >= 4 {
                            let part = bays_of(b, &d, &plain, bay * 2, n / 2 - 1, f.storey, true);
                            b.stack(part, [start + f32::from(bay), f32::from(f.at(from)), 0.0], 0, false, (to - from) as u16, f.storey);
                        }
                        continue;
                    }
                    let part = bays_of(b, &d, &grid, bay, n, f.storey, true);
                    b.stack(part, [start, f32::from(f.at(from)), 0.0], 0, false, (to - from) as u16, f.storey);
                }
                if let Some((high, out)) = d.belt && !party {
                    for (k, on) in [(base_to, wall.from.is_none() && base_to > 1), (top_from, top_from < m.deck)] {
                        if on && k >= open && k < m.deck {
                            self.course(b, &e, wall.span, [f.at(k) - high, f.at(k)], out, d.trim);
                        }
                    }
                    if wall.from.is_none() && open <= 1 {
                        self.course(b, &e, wall.span, [f.at(1) - 16, f.at(1)], out + 4, d.trim);
                    }
                }
            }
            for &span in &wall.crowned {
                self.crown(b, &e, span, bays, m, party);
            }
        });
    }

    /// A moulding along a wall, mitred round the corners it reaches.
    fn course(&self, b: &mut Builder, e: &Edge, span: [f32; 2], y: [i16; 2], out: i16, k: Kind) {
        let [from, to] = mitred(e, span, out);
        b.put(Solid::new(k, [from, to], y, [-out, 2]).fine().seen(NEAR | 1 << 2));
        if out >= 8 {
            b.put(Solid::new(k, [from, to], y, [-out, 2]).seen(1 << 3));
        }
    }

    fn crown(&self, b: &mut Builder, e: &Edge, span: [f32; 2], bays: Option<(f32, i16, i16)>, m: &Mass, party: bool) {
        let d = &self.d;
        let crown = if m.deck == self.floors.top { d.crown } else { d.step };
        let y = m.top;
        match crown {
            Crown::Cornice(out) if !party => {
                // Frieze, bed mould, corona on its brackets, and the cap over it.
                let high = out * 5 / 4;
                for (low, up, share) in [(-high, -high + 3, 0.12), (-high + 8, -high / 2, 0.2), (-high / 2, -high / 4, 0.55), (-high / 4, 0, 0.9), (0, 4, 1.0)] {
                    self.course(b, e, span, [y + low, y + up], ((f32::from(out) * share).round() as i16).max(2), d.trim);
                }
                let [from, to] = mitred(e, span, out);
                b.put(Solid::new(d.trim, [from, to], [y - high / 2, y + 4], [-out, 2]).seen(FAR));
                let n = ((span[1] - span[0]) / 28.0) as i16;
                if out >= 20 && n > 1 {
                    let start = ((span[0] + span[1]) * 0.5) as i16 - n * 14;
                    b.put(Solid::new(d.trim, [start + 9, start + 19], [y - high + 4, y - high / 4], [-out * 7 / 10, 0]).fine().seen(NEAR).row(n, 28, 0));
                }
            }
            Crown::Screen(high) if m.deck == self.floors.top => {
                if let Some((start, n, bay)) = bays {
                    let part = bays_of(b, d, &Grid { sill: 8, head: 8, ..d.shaft }.within(bay), bay, n, high, false);
                    b.stand(part, start, f32::from(y), 0.0, 0, false);
                }
            }
            _ => {}
        }
    }

    /// Slats for the air to go through, on a wall with machines behind it.
    fn louvres(&self, b: &mut Builder, [from, to]: [i16; 2], y: [i16; 2]) {
        if to - from < 60 || y[1] - y[0] < 24 {
            return;
        }
        let dark = kind(STEEL, grey(11));
        let n = ((to - from - 16) / 120).max(1);
        let m = (to - from - 16) / n;
        for k in 0..((y[1] - y[0]) / 8).min(40) {
            let low = y[0] + k * 8;
            b.put(Solid::new(dark, [from + 14, from + 2 + m], [low, low + 4], [0, 3]).fine().seen(NEAR).row(n, m, 0));
        }
    }

    /// Deck, parapet and what stands on it.
    fn roof(&self, b: &mut Builder, form: &Form, i: usize) {
        let (d, m) = (&self.d, &self.masses[i]);
        if m.usage == Use::Mast {
            return;
        }
        let y = m.top;
        b.within(d.roof, m.ring, [y - SLAB, y], 0, ALL);
        b.within(if m.usage == Use::Rooms { d.body } else { d.plant }, m.ring, [y - SLAB, y], THICK, NEAR);
        // (In great cells the deck is as thick as one, or the dark behind the highest windows shows through it.)
        for level in 2..5u8 {
            b.within(d.roof, m.ring, [y - (4 << level), y], -(4 << level), 1 << level);
        }
        let topmost = m.usage == Use::Rooms && m.deck == self.floors.top;
        let crown = if topmost { d.crown } else { d.step };
        let edge = match crown {
            _ if m.usage != Use::Rooms => 8,
            Crown::Parapet(h) | Crown::Screen(h) => h,
            Crown::Cornice(_) => 26,
            Crown::Hip(pitch, high) => {
                b.hip(kind(ROOFING, colour(10, 8)), m.ring, [y, y + high], pitch, ALL);
                return;
            }
        };
        let screen = topmost && matches!(crown, Crown::Screen(_));
        b.within(if m.usage == Use::Rooms { d.body } else { d.plant }, m.ring, [y, y + edge], if screen { 6 } else { 10 }, NEAR);
        b.within(d.body, m.ring, [y, y + edge], 40, 1 << 2);
        if !screen {
            b.within(d.trim, m.ring, [y + edge - 3, y + edge], 12, NEAR);
        }
        if m.usage == Use::Rooms {
            self.machines(b, form, i);
        }
    }

    /// Fans, ducts, a tank, a stair's head: on the open part of a roof.
    fn machines(&self, b: &mut Builder, form: &Form, i: usize) {
        let m = &self.masses[i];
        let ring = &form.rings[m.ring as usize];
        let ([a0, o0], [a1, o1]) = ring.bounds();
        let y = m.top;
        let free = |a: f32, o: f32, r: f32| ring.deep(a, o) > r + 24.0
            && self.masses[i + 1..].iter().all(|h| form.rings[h.ring as usize].deep(a, o) < -(r + 16.0));
        let roll = |n: i32, what: i32| (crate::hash::hash3(n, what, i as i32, self.site.seed) >> 8) as f32 / (1u32 << 24) as f32;
        let (grey_, dark) = (kind(STEEL, grey(4)), kind(STEEL, grey(11)));
        let most = ((ring.area() / 90_000.0) as usize).clamp(1, 14);
        let mut stood: Vec<[f32; 3]> = Vec::new();
        for n in 0..most as i32 * 5 {
            if stood.len() == most {
                break;
            }
            let (a, o) = (f32::from(a0) + f32::from(a1 - a0) * roll(n, 1), f32::from(o0) + f32::from(o1 - o0) * roll(n, 2));
            let sort = (roll(n, 3) * 5.0) as u8;
            let r = [46.0, 60.0, 34.0, 26.0, 70.0][usize::from(sort)];
            if !free(a, o, r) || stood.iter().any(|s| (s[0] - a).hypot(s[1] - o) < s[2] + r) {
                continue;
            }
            stood.push([a, o, r]);
            let part = b.part(format!("machine {sort}"), |b| match sort {
                // A packaged air handler on its curb, and its fan.
                0 | 1 => {
                    let (l, w, h) = if sort == 0 { (40, 26, 52) } else { (54, 32, 64) };
                    b.put(Solid::new(dark, [-l, l], [0, 8], [-w, w]).seen(NEAR | 1 << 2));
                    b.put(Solid::new(grey_, [-l, l], [8, h], [-w, w]).seen(ALL));
                    b.put(Solid::new(dark, [-l + 6, -l + 10], [16, h - 8], [-w - 1, w + 1]).fine().seen(NEAR).row(l / 5, 8, 0));
                    b.put(Solid::new(dark, [-16, 16], [h, h + 6], [-16, 16]).form(ROUND, 3, 0).fine().seen(NEAR));
                }
                2 => {
                    b.put(Solid::new(grey_, [-24, 24], [0, 60], [-24, 24]).form(ROUND, 0, 0).seen(NEAR | 1 << 2));
                    b.put(Solid::new(0, [-18, 18], [40, 60], [-18, 18]).form(ROUND, 0, 0).seen(NEAR));
                }
                3 => {
                    for (x, h) in [(-14, 34), (0, 46), (12, 28)] {
                        b.put(Solid::new(grey_, [x - 3, x + 3], [0, h], [-3, 3]).form(ROUND, 0, 0).fine().seen(NEAR));
                    }
                }
                _ => {
                    b.put(Solid::new(grey_, [-64, 64], [12, 30], [-9, 9]).seen(NEAR | 1 << 2));
                    b.put(Solid::new(dark, [-60, -56], [0, 12], [-7, 7]).fine().seen(NEAR).row(4, 38, 0));
                }
            });
            b.stand(part, a.round(), f32::from(y), o.round(), if roll(n, 4) < 0.5 { 0 } else { 2 }, false);
        }
    }

    /// The storeys at the ground: shop fronts and doors where the street is, and plain wall where the hill or a neighbour is.
    fn street_storeys(&self, b: &mut Builder, e: &Edge, [t0, t1]: [f32; 2], bays: Option<(f32, i16, i16)>, first: i16, party: bool) {
        let (d, f) = (&self.d, &self.floors);
        let Some((start, n, bay)) = bays else { return };
        // The base's own stone, up to the first storey like the rest.
        if e.street && d.base != d.body {
            let top = f.at(first) - if d.belt.is_some() { 16 } else { 0 };
            let up = if d.base_storeys > 0 { f.at((1 + d.base_storeys).min(f.top)) } else { top };
            b.put(Solid::new(d.base, [t0.round() as i16, t1.round() as i16], [self.foot(), up], [0, THICK]).seen(0b11111));
        }
        if !e.street && (e.blind > 0.0 || party) {
            return;
        }
        if d.ground != Ground::Shops {
            return self.closed_ground(b, e, (start, n, bay), first);
        }
        // Several bays to a shop front: four to six metres, as posts stand.
        let whole = if d.to_ground { 1 } else { (190.0 / f32::from(bay)).round().max(1.0) as i16 };
        let fronts = (n / whole).max(1);
        let is_front = (e.long - self.front_long()).abs() < 0.5 && e.street;
        let door = if is_front { fronts / 2 } else { -1 };
        if d.to_ground && let Some((w, out, k)) = d.shaft.fin {
            let fin = Solid::new(k, [start as i16 - w / 2, start as i16 + w - w / 2], [self.foot(), f.at(first)], [-out, 2]).fine();
            b.put(fin.seen(NEAR | 1 << 2).row(n + 1, bay, 0));
        }
        for i in 0..fronts {
            let [x0, x1] = [i, i + 1].map(|i| start + f32::from(i * n / fronts) * f32::from(bay));
            let (g0, g1) = (e.ground_at(x0), e.ground_at(x1));
            let (low, high) = (g0.min(g1), g0.max(g1).ceil() as i16);
            let mut k = 0;
            while f.at(k) > low as i16 + 80 {
                k -= 1;
            }
            let street = k;
            for k in k..first {
                let (floor, over) = (f.at(k).max(high), f.at(k + 1) - SLAB - if k == 0 { 24 } else { 14 });
                let post = if d.base_storeys > 0 { 34 } else { 24 };
                let wide = ((x1 - x0) as i16 - post).max(30) & !1;
                if over - floor < 64 {
                    continue;
                }
                let mid = ((x0 + x1) * 0.5).round();
                let high = over - floor;
                if !e.street {
                    // Over a yard or a square: windows from the waist up, a bay each, and no way in.
                    let n = ((x1 - x0) / f32::from(bay)).round().max(1.0) as i16;
                    let (each, sill) = ((x1 - x0) / f32::from(n), 36);
                    let part = shop_front(b, d, (each as i16 - post).max(30) & !1, high - sill);
                    for j in 0..n {
                        b.stand(part, (x0 + each * (f32::from(j) + 0.5)).round(), f32::from(floor + sill), 0.0, 0, false);
                    }
                    continue;
                }
                let walk = d.open_street && k == 0 && e.long > 480.0;
                // One that is let to a shop, and where its glass is.
                let let_to = |b: &mut Builder, wide: i16, mid: f32, o: i16| {
                    if k == street && i != door && wide > 80 {
                        let front = b.face([mid as i16 - wide / 2, mid as i16 + wide / 2], [floor, over], o, -1.0);
                        b.house.fronts.push(front);
                    }
                };
                if walk {
                    // Between the posts it is open, and the glass is a walk's width in. Round an outer corner the walk goes on.
                    let open = b.part(format!("walk {wide} {high}"), |b| b.cut([-wide / 2, wide / 2], [0, high], [-1, THICK + 1]));
                    b.stand(open, mid, f32::from(floor), 0.0, 0, false);
                    let from = if i == 0 && e.turns[0] > 0.4 { x0.max(f32::from(WALK) + THICK as f32) } else { x0 };
                    let to = if i == fronts - 1 && e.turns[1] > 0.4 { x1.min(e.long - f32::from(WALK) - THICK as f32) } else { x1 };
                    let (wide, mid) = ((to - from) as i16 & !1, ((from + to) * 0.5).round());
                    let_to(b, wide, mid, WALK);
                    if wide > 40 {
                        let part = if i == door { entrance(b, d, wide.min(150), high) } else { shop_front(b, d, wide, high) };
                        if i == door && wide > 190 {
                            let side = (wide - 150) / 2 & !1;
                            let beside = shop_front(b, d, side, high);
                            for x in [mid - f32::from(75 + side / 2), mid + f32::from(75 + side / 2)] {
                                b.stand(beside, x, f32::from(floor), f32::from(WALK), 0, false);
                            }
                        }
                        b.stand(part, mid, f32::from(floor), f32::from(WALK), 0, false);
                        within(b, [from as i16, to as i16], [floor, floor + high], WALK);
                    }
                    continue;
                }
                let_to(b, wide, mid, 0);
                let part = if i == door && k == 0 { entrance(b, d, wide.min(150), high) } else { shop_front(b, d, wide, high) };
                b.stand(part, mid, f32::from(floor), 0.0, 0, false);
            }
        }
    }

    /// The storeys at the ground of a home or a workshop: doors where they are wanted and windows between them.
    fn closed_ground(&self, b: &mut Builder, e: &Edge, (start, n, bay): (f32, i16, i16), first: i16) {
        let (d, f, site) = (&self.d, &self.floors, self.site);
        let is_front = (e.long - self.front_long()).abs() < 0.5 && e.street;
        // The door of a house is beside its garage, that of a big block in the middle.
        let door = if !is_front { -1 } else if n > 4 { n / 2 } else if site.choice(71) < 0.5 { 0 } else { n - 1 };
        let car = |i: i16| match d.ground {
            Ground::Home { garage } => garage && e.street && i != door && if n > 4 { i % 3 == 1 } else if door == 0 { i == n - 1 } else { i == 0 },
            _ => e.street && i != door && (i + n / 2) % 3 == 0,
        };
        for i in 0..n {
            let x = start + f32::from(i * bay);
            let mid = (x + f32::from(bay) * 0.5).round();
            let (g0, g1) = (e.ground_at(x), e.ground_at(x + f32::from(bay)));
            let mut k = 0;
            while f.at(k) > g0.min(g1) as i16 + 60 {
                k -= 1;
            }
            let lowest = k;
            for k in k..first {
                let grade = g0.max(g1).ceil() as i16;
                let (floor, over) = (f.at(k).max(grade), f.at(k + 1));
                let h = over - floor;
                if h < 76 {
                    continue;
                }
                let level = (g1 - g0).abs() < 18.0;
                let part = if k == lowest && i == door {
                    house_door(b, d, bay, h)
                } else if k == lowest && level && car(i) {
                    car_door(b, d, bay, h, d.ground == Ground::Works)
                } else {
                    let sill = if d.ground == Ground::Works { (h / 2 - 10).max(40) } else { 36 };
                    let grid = Grid { sill, head: if h > 130 { h / 6 } else { 20 }, oriel: None, balcony: None, fin: None, ..d.shaft }.within(bay);
                    let part = bays_of(b, d, &grid, bay, 1, h, true);
                    b.stand(part, x.round(), f32::from(floor), 0.0, 0, false);
                    continue;
                };
                b.stand(part, mid, f32::from(floor), 0.0, 0, false);
            }
        }
    }

    fn front_long(&self) -> f32 {
        self.site.form.as_ref().and_then(|f| f.rings[0].edges().get(self.front).map(|e| e.long)).unwrap_or(f32::from(self.site.width))
    }

    /// The hall behind the door: a desk, and lamps in the ceiling along every street.
    fn street(&self, b: &mut Builder, edges: &[Edge]) {
        if self.d.ground != Ground::Shops {
            return;
        }
        let f = &self.floors;
        let ceiling = f.at(1) - SLAB;
        let lamp = kind(LAMP, colour(2, 0));
        let mut hung = 0;
        for (i, e) in edges.iter().enumerate().filter(|(_, e)| e.street && e.long > 120.0) {
            let n = ((e.long / 360.0).round() as i16).clamp(1, 8);
            // (Behind the glass, which may stand a walk's width in.)
            let deep = if self.d.open_street && e.long > 480.0 { f32::from(WALK) + 110.0 } else { 110.0 };
            for j in 0..n {
                let t = e.long * (f32::from(j) + 0.5) / f32::from(n);
                let p = e.at(t);
                let [a, o] = [0, 1].map(|k| (p[k] + e.inward[k] * deep).round());
                if hung < 24 {
                    b.put(Solid::new(lamp, [a as i16 - 10, a as i16 + 10], [ceiling - 3, ceiling], [o as i16 - 10, o as i16 + 10]).fine().seen(NEAR));
                    b.hall_lamp(a, f32::from(ceiling - 12), o, 0.5);
                    hung += 1;
                }
            }
            if i == self.front {
                let p = e.at(e.long * 0.5);
                let (stone, top) = (kind(CONCRETE, colour(2, 9)), kind(WOOD, colour(1, 6)));
                b.along(p[0] + e.inward[0] * 260.0, f32::from(f.ground), p[1] + e.inward[1] * 260.0, e.way, |b| {
                    b.put(Solid::new(stone, [-60, 60], [0, 40], [0, 24]).seen(NEAR));
                    b.put(Solid::new(top, [-62, 62], [40, 44], [-2, 28]).seen(NEAR));
                });
            }
        }
    }
}

fn pick<T: Copy>(site: &Site, what: u32, of: &[T]) -> T {
    of[((site.choice(what) * of.len() as f32) as usize).min(of.len() - 1)]
}

/// A stretch of wall let out at the building's corners by as much as a moulding `out` deep needs to meet the next side's.
fn mitred(e: &Edge, [t0, t1]: [f32; 2], out: i16) -> [i16; 2] {
    let more = |turn: f32| f32::from(out) * turn.clamp(0.0, 1.0);
    let from = if t0 < 1.0 { t0 - more(e.turns[0]) } else { t0 };
    let to = if t1 > e.long - 1.0 { t1 + more(e.turns[1]) } else { t1 };
    [from.round() as i16, to.round() as i16]
}

/// A window from afar: a pane as deep as a cell of each size, and the dark behind it.
fn far_pane(b: &mut Builder, a: [i16; 2], y: [i16; 2], pane: Solid) {
    b.put(Solid { kind: DARK, ..pane }.at(a, y, [0, 200]).seen(0b11100));
    for level in 2..5u8 {
        b.put(pane.at(a, y, [-2, 6 << level]).seen(1 << level));
    }
}

/// One storey of `n` bays, each `m` wide and `h` from floor to floor.
fn bays_of(b: &mut Builder, d: &Design, g: &Grid, m: i16, n: i16, h: i16, rooms: bool) -> u16 {
    let (d, g) = (*d, *g);
    b.part(format!("bays {g:?} {} {} {m} {n} {h} {rooms}", d.frame, d.body), |b| {
        let row = |s: Solid| s.row(n, m, 0);
        let lit = if rooms { ROOMLIT } else { 0 };
        let (y0, y1) = (g.sill, h - g.head);
        let (from, to) = (g.pier / 2, m - g.pier + g.pier / 2);
        if let Some((k, back)) = g.panel {
            if back > 0 {
                b.put(row(Solid::new(0, [from, to], [0, h], [-1, back]).fine().seen(NEAR)));
            }
            b.put(row(Solid::new(k, [from, to], [0, h], [back, back + 4]).fine().seen(NEAR)));
        }
        let wide = (to - from - g.gap * (g.lights - 1)) / g.lights;
        for j in 0..g.lights {
            let x = from + j * (wide + g.gap);
            let a = [x, x + wide];
            let hole = Solid::new(0, a, [y0, y1], [-1, THICK + 1]).fine().seen(NEAR);
            b.put(row(if g.arch { hole.form(ARCH, wide / 2, 0) } else { hole }));
            let s = g.sash;
            let glass = [g.set, g.set + 2];
            if s > 0 {
                b.put(row(Solid::new(d.frame, a, [y0, y1], [g.set - 1, g.set + 3]).fine().seen(NEAR)));
                b.put(row(Solid::new(0, [x + s, x + wide - s], [y0 + s, y1 - s], [g.set - 1, g.set + 3]).fine().seen(NEAR)));
            }
            let pane = Solid::new(PANE, [x + s, x + wide - s], [y0 + s, y1 - s], glass).fine();
            for (level, deep) in [(NEAREST, 2), (1 << 1, 4)] {
                let mut pane = row(pane.at(pane.a(), pane.y(), [g.set, g.set + deep]).seen(level));
                pane.flags |= lit;
                b.put(pane);
            }
            for i in 1..=g.bars {
                let at = x + (i32::from(wide) * i32::from(i) / i32::from(g.bars + 1)) as i16;
                b.put(row(Solid::new(d.frame, [at - 1, at + 1], [y0, y1], [g.set - 1, g.set + 3]).fine().seen(NEAR)));
                if let Some((w, out, k)) = g.rib {
                    b.put(row(Solid::new(k, [at - w / 2, at - w / 2 + w], [0, h], [-out, g.set]).fine().seen(NEAR)));
                }
            }
            if g.rail > 0 {
                let at = y0 + (i32::from(y1 - y0) * i32::from(g.rail) / 100) as i16;
                b.put(row(Solid::new(d.frame, a, [at - 1, at + 1], [g.set - 1, g.set + 3]).fine().seen(NEAR)));
            }
            if let Some(stone) = g.ledge {
                b.put(row(Solid::new(stone, [x - 4, x + wide + 4], [y0 - 5, y0], [-4, g.set]).fine().seen(NEAR)));
                b.put(row(Solid::new(stone, [x - 4, x + wide + 4], [y1, y1 + 8], [-1, 3]).fine().seen(NEAR)));
            }
        }
        far_bays(b, &d, &g, m, n, h, lit);
        if let Some((high, out, k)) = g.band {
            b.put(Solid::new(k, [0, n * m], [-high, 0], [-out, 2]).fine().seen(NEAR));
        }
        if let Some((w, out, k)) = g.fin {
            let fin = Solid::new(k, [-w / 2, w - w / 2], [0, h], [-out, 2]).fine();
            b.put(fin.seen(NEAR).row(n + 1, m, 0));
        }
        if let Some((every, out)) = g.oriel {
            oriel(b, &d, &g, [m, n, h], every, out, lit);
        }
        if let Some((every, out)) = g.balcony {
            let count = (n + every - 1) / every;
            let row = |s: Solid| s.row(count, m * every, 0);
            let (l, r) = (from - 10, to + 10);
            b.put(row(Solid::new(0, [from + 2, to - 2], [0, y0], [-1, THICK + 1]).fine().seen(NEAR)));
            b.put(row(Solid::new(PANE, [from + 2, to - 2], [0, y0], [g.set, g.set + 2]).fine().seen(NEAR)));
            b.put(row(Solid::new(d.body, [l, r], [-10, 0], [-out, 0]).seen(ALL)));
            let rail = if d.glass & 1 == 0 { kind(GLASS, OWN) } else { d.trim };
            b.put(row(Solid::new(rail, [l, r], [4, 40], [-out, -out + 2]).fine().seen(NEAR)));
            for x in [l, r - 2] {
                b.put(row(Solid::new(rail, [x, x + 2], [4, 40], [-out, 0]).fine().seen(NEAR)));
            }
            b.put(row(Solid::new(d.metal, [l - 1, r + 1], [40, 43], [-out - 1, -out + 3]).fine().seen(NEAR)));
            b.put(row(Solid::new(d.trim, [l, r], [0, 40], [-out, -out + 16]).seen(1 << 2)));
        }
    })
}

/// One storey of the windows that stand out over the street, in every so many bays: a box of the wall's own boards with a
/// sash in its front and a narrow one in each cheek.
fn oriel(b: &mut Builder, d: &Design, g: &Grid, [m, n, h]: [i16; 3], every: i16, out: i16, lit: u8) {
    let count = (n + every - 1) / every;
    let row = |s: Solid| s.row(count, m * every, 0);
    let (l, r) = (10, m - 10);
    let (y0, y1) = (g.sill - 4, h - g.head);
    let glass = |b: &mut Builder, a: [i16; 2], o: [i16; 2]| {
        let mut pane = row(Solid::new(PANE, a, [y0 + 2, y1 - 2], o).fine().seen(NEAR));
        pane.flags |= lit;
        b.put(pane);
    };
    // Its box, hollow, and open to the room.
    b.put(row(Solid::new(d.body, [l, r], [0, h], [-out, 0]).fine().seen(NEAR)));
    b.put(row(Solid::new(0, [l + 5, r - 5], [6, h - 6], [5 - out, THICK + 1]).fine().seen(NEAR)));
    // The front sash.
    let (a0, a1) = (l + 10, r - 10);
    b.put(row(Solid::new(d.trim, [a0 - 4, a1 + 4], [y0 - 4, y1 + 5], [-out - 1, 2 - out]).fine().seen(NEAR)));
    b.put(row(Solid::new(0, [a0, a1], [y0, y1], [-out - 1, 5 - out]).fine().seen(NEAR)));
    b.put(row(Solid::new(d.frame, [a0, a1], [y0, y1], [2 - out, 5 - out]).fine().seen(NEAR)));
    b.put(row(Solid::new(0, [a0 + 2, a1 - 2], [y0 + 2, y1 - 2], [2 - out, 5 - out]).fine().seen(NEAR)));
    glass(b, [a0 + 2, a1 - 2], [3 - out, 4 - out]);
    let mid = (y0 + y1) / 2;
    b.put(row(Solid::new(d.frame, [a0, a1], [mid - 1, mid + 1], [2 - out, 5 - out]).fine().seen(NEAR)));
    // The cheeks.
    for x in [[l - 1, l + 5], [r - 5, r + 1]] {
        b.put(row(Solid::new(0, x, [y0, y1], [9 - out, -7]).fine().seen(NEAR)));
        glass(b, [x[0] + 2, x[0] + 4], [9 - out, -7]);
    }
    // A moulding at each floor, which closes it above and below.
    b.put(row(Solid::new(d.trim, [l - 2, r + 2], [-3, 3], [-out - 2, 0]).fine().seen(NEAR)));
    b.put(row(Solid::new(d.trim, [l - 2, r + 2], [h - 3, h + 3], [-out - 2, 0]).fine().seen(NEAR)));
    b.put(row(Solid::new(d.body, [l, r], [0, h], [-out, 0]).seen(0b11100)));
    for level in 2..4u8 {
        let mut pane = row(Solid::new(PANE, [a0, a1], [y0, y1], [-out - 2, (6 << level) - out]).seen(1 << level));
        pane.flags |= lit;
        b.put(pane);
    }
}

/// How wide something `w` wide is drawn in cells `c` wide: at least one of them, so that no place misses it, or not at all.
fn at_least(w: i16, c: i16) -> i16 {
    if w * 2 >= c { w.max(c) } else { 0 }
}

/// The same storey in cells of 40 cm and up. What is thinner than a cell is met here and missed there, and a front of thin
/// uprights comes out as a comb with teeth gone: each line of it is a cell wide there, or left out.
fn far_bays(b: &mut Builder, d: &Design, g: &Grid, m: i16, n: i16, h: i16, lit: u8) {
    for level in 2..5u8 {
        let (c, bit) = (4i16 << level, 1 << level);
        // (Behind a screen on a roof there is no room to be dark.)
        let deep = if lit != 0 { 200 } else { c * 3 / 2 };
        let row = |s: Solid| s.seen(bit).row(n, m, 0);
        let post = match g.fin {
            Some((w, ..)) => w.max(g.pier).max(c),
            None => at_least(g.pier, c),
        };
        // (Where a bay is only two cells wide or three, an upright to each would be half the front.)
        let post = if m >= post * 3 { post } else { 0 };
        let (from, to) = (post / 2, m - post + post / 2);
        // The wall over a window and that under the next one up are one band of it.
        let solid = g.sill + g.head;
        let more = (at_least(solid, c) - solid) / 2;
        let y = [(g.sill + more).max(0), (h - g.head - more).min(h)];
        if let Some((k, _)) = g.panel {
            b.put(row(Solid::new(k, [from, to], [0, h], [0, deep.min(c + 90)])));
        }
        if g.lights > 4 {
            // Slats, and the dark between them.
            b.put(row(Solid::new(towers::toned(d.body, 2), [from, to], y, [0, c * 3 / 2])));
        } else {
            let gap = if g.lights > 1 { at_least(g.gap, c) } else { 0 };
            let wide = (to - from - gap * (g.lights - 1)) / g.lights;
            let (lights, wide) = if gap > 0 && wide >= c { (g.lights, wide) } else { (1, to - from) };
            for j in 0..lights {
                let x = from + j * (wide + gap);
                b.put(row(Solid::new(DARK, [x, x + wide], y, [0, deep])));
                let mut pane = row(Solid::new(PANE, [x, x + wide], y, [-2, 6 << level]));
                pane.flags |= lit;
                b.put(pane);
            }
        }
        if let Some((high, out, k)) = g.band && at_least(high, c) > 0 {
            b.put(Solid::new(k, [0, n * m], [-at_least(high, c), 0], [-out, c * 3 / 2]).seen(bit));
        }
        if let Some((_, out, k)) = g.fin && post > 0 {
            b.put(Solid::new(k, [-post / 2, post - post / 2], [0, h], [-out, c * 3 / 2]).seen(bit).row(n + 1, m, 0));
        }
    }
}

/// Tells the page of a wall set back into the building: its face, and the rows its quarter cells lie in.
fn within(b: &mut Builder, a: [i16; 2], y: [i16; 2], o: i16) {
    let face = b.face(a, y, o, -1.0);
    b.house.faces.push(face);
    if b.slanted() {
        b.lattice(a, [o - 6, o + THICK + 2], y);
    }
}

/// A front of glass on the pavement, its middle at 0.
fn shop_front(b: &mut Builder, d: &Design, w: i16, h: i16) -> u16 {
    let d = *d;
    b.part(format!("street front {w} {h} {}", d.metal), |b| {
        // The rail over the doors, where a shop's name stands (`House::fronts`): 2.9 m up.
        let (s, bar) = (w / 2, if h > 150 { 116 } else if h > 130 { h - 44 } else { h });
        b.cut([-s, s], [0, h], [-1, THICK + 1]);
        let kick = if h > 100 { 14 } else { 4 };
        b.put(Solid::new(d.trim, [-s, s], [0, kick], [2, THICK]).fine().seen(NEAR));
        b.put(Solid::new(d.metal, [-s, s], [kick, h], [5, 9]).fine().seen(NEAR));
        let n = (w / 64).max(1);
        let m = w / n;
        let x = -s + (w - n * m) / 2;
        for y in [[kick + 2, bar - 1], [bar + 2, h - 2]] {
            if y[1] - y[0] < 10 {
                continue;
            }
            b.put(Solid::new(0, [x + 2, x + m - 1], y, [5, 9]).fine().seen(NEAR).row(n, m, 0));
            b.put(Solid::new(PANE, [x + 2, x + m - 1], y, [6, 8]).fine().seen(NEAR).row(n, m, 0));
        }
        far_pane(b, [-s, s], [kick, h], Solid::new(HALL_PANE, [-s, s], [kick, h], [0, 0]));
    })
}

/// A garage door in sections, or a shop's that rolls up, its middle at 0.
fn car_door(b: &mut Builder, d: &Design, w: i16, h: i16, rolls: bool) -> u16 {
    let d = *d;
    b.part(format!("car door {w} {h} {rolls} {} {} {}", d.trim, d.metal, d.body), |b| {
        let (s, top) = if rolls { ((w - 44).min(156) / 2, (h - 24).min(156)) } else { ((w - 18).min(104) / 2, (h - 14).min(88)) };
        let leaf = if rolls { d.metal } else { towers::toned(d.trim, 1) };
        let dark = towers::toned(leaf, 1);
        b.put(Solid::new(d.trim, [-s - 5, s + 5], [0, top + 6], [-2, THICK]).fine().seen(NEAR));
        b.cut([-s, s], [0, top], [-3, THICK + 1]);
        b.put(Solid::new(leaf, [-s, s], [0, top], [6, 10]).fine().seen(NEAR));
        let step = if rolls { 6 } else { 22 };
        for y in (1..top / step).map(|i| i * step) {
            b.put(Solid::new(dark, [-s, s], [y, y + 1], [5, 7]).fine().seen(NEAR));
        }
        if !rolls {
            // Its panels, four across.
            let m = s / 2;
            for y in (0..top / step).map(|i| i * step) {
                b.put(Solid::new(dark, [-s + 5, -s + m - 4], [y + 6, y + 7], [5, 7]).fine().seen(NEAR).row(4, m, 0));
                b.put(Solid::new(dark, [-s + 5, -s + m - 4], [y + 17, y + 18], [5, 7]).fine().seen(NEAR).row(4, m, 0));
            }
        } else {
            b.put(Solid::new(d.metal, [-s - 3, s + 3], [top, top + 14], [-6, 4]).fine().seen(NEAR));
        }
        b.put(Solid::new(leaf, [-s, s], [0, top], [-1, THICK]).seen(0b11100));
    })
}

/// A front door in its own small porch: a step, a leaf with a light over it, a casing and a hood.
fn house_door(b: &mut Builder, d: &Design, w: i16, h: i16) -> u16 {
    let d = *d;
    b.part(format!("house door {w} {h} {} {} {} {}", d.door, d.trim, d.body, d.frame), |b| {
        let s = (w - 30).min(56) / 2;
        let head = (h - 14).min(104);
        let back = 34;
        b.put(Solid::new(d.trim, [-s - 7, s + 7], [0, head + 7], [-3, THICK]).fine().seen(NEAR));
        b.cut([-s, s], [0, head], [-4, back]);
        b.put(Solid::new(d.body, [-s - 4, s + 4], [0, head + 4], [back, back + 4]).fine().seen(NEAR));
        for x in [-s - 4, s] {
            b.put(Solid::new(d.body, [x, x + 4], [0, head + 4], [THICK, back + 1]).fine().seen(NEAR));
        }
        b.put(Solid::new(d.body, [-s - 4, s + 4], [head, head + 4], [THICK, back + 1]).fine().seen(NEAR));
        b.put(Solid::new(kind(CONCRETE, grey(5)), [-s, s], [0, 7], [2, back]).fine().seen(NEAR));
        let leaf = head.min(92) - 4;
        b.put(Solid::new(d.trim, [-21, 21], [7, leaf + 3], [back - 1, back + 2]).fine().seen(NEAR));
        b.put(Solid::new(d.door, [-18, 18], [7, leaf], [back - 3, back + 2]).fine().seen(NEAR));
        let dark = towers::toned(d.door, 1);
        for [y0, y1] in [[14, 38], [46, leaf - 6]] {
            b.put(Solid::new(dark, [-13, -2], [y0, y1], [back - 4, back - 2]).fine().seen(NEAR).row(2, 15, 0));
        }
        b.put(Solid::new(kind(STEEL, colour(3, 4)), [13, 15], [42, 45], [back - 6, back - 3]).fine().seen(NEAR));
        if head > 102 {
            b.put(Solid::new(PANE, [-18, 18], [leaf + 4, head - 2], [back - 2, back]).fine().seen(NEAR));
        }
        b.put(Solid::new(d.trim, [-s - 12, s + 12], [head + 7, head + 12], [-14, 2]).fine().seen(NEAR));
        b.put(Solid::new(kind(LAMP, colour(2, 0)), [s + 1, s + 5], [72, 82], [-7, -3]).fine().seen(NEAR));
        b.put(Solid::new(d.door, [-s, s], [0, head], [-1, THICK]).seen(0b11100));
    })
}

/// The way in: stone jambs, a flat hood, and glass doors set back.
fn entrance(b: &mut Builder, d: &Design, w: i16, h: i16) -> u16 {
    let d = *d;
    b.part(format!("way in {w} {h} {}", d.metal), |b| {
        let (s, back) = (w / 2, 34);
        let head = h.min(100);
        b.put(Solid::new(d.trim, [-s - 14, s + 14], [0, h + 14], [-4, THICK]).fine().seen(NEAR));
        b.cut([-s, s], [0, h], [-5, back + 6]);
        b.put(Solid::new(kind(CONCRETE, colour(2, 8)), [-s, s], [-4, 0], [-4, back + 6]).seen(NEAR));
        for x in [-s - 4, s] {
            b.put(Solid::new(d.trim, [x, x + 4], [0, h], [THICK, back + 6]).fine().seen(NEAR));
        }
        b.put(Solid::new(d.metal, [-s, s], [0, h], [back, back + 4]).fine().seen(NEAR));
        let n = (w / 42).max(2);
        let m = w / n;
        let x = -s + (w - n * m) / 2;
        for (y, deep) in [([4, head - 3], 0), ([head + 2, h - 3], 0)] {
            if y[1] - y[0] < 10 {
                continue;
            }
            b.put(Solid::new(0, [x + 2, x + m - 2], y, [back, back + 4]).fine().seen(NEAR).row(n, m, 0));
            b.put(Solid::new(PANE, [x + 2, x + m - 2], y, [back + 1 + deep, back + 3 + deep]).fine().seen(NEAR).row(n, m, 0));
        }
        b.put(Solid::new(kind(STEEL, grey(2)), [x + m - 6, x + m - 4], [34, 58], [back - 4, back - 2]).fine().seen(NEAR).row(n, m, 0));
        if h > 120 {
            b.put(Solid::new(d.metal, [-s - 10, s + 10], [head + 8, head + 14], [-52, 2]).fine().seen(NEAR));
            b.put(Solid::new(kind(LAMP, colour(2, 0)), [-s + 14, -s + 26], [head + 7, head + 8], [-34, -26]).fine().seen(NEAR).row(3, (w - 40) / 2, 0));
        }
        far_pane(b, [-s, s], [0, h], Solid::new(HALL_PANE, [-s, s], [0, h], [0, 0]));
    })
}

//! The plan of a building of any outline and any height (#2580). A form (form.rs) says what upright masses it is made of, a
//! design (towers.rs) what its bays look like; this lays one on the other: floors, walls in bays, a street storey, crowns
//! and what stands on the roofs. A storey is told once and stands as often as there are storeys like it, so that a tower
//! of fifty costs what a house of three does.

use std::cell::RefCell;

use super::build::Builder;
use super::common::{material_colour, round4};
use super::dress::{self, Dress};
use super::fittings::{DARK, PANE, SHOP_PANE, SLAB};
use super::form::Edge;
use super::furniture::pendant;
use super::heads::{Head, HeadSort, Roofs, far_head};
use super::premises::{self, Fit};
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
/// A shop's door on the street: its width, its height, and the least a street storey is high to have one.
const DOOR: i16 = 44;
const DOOR_HIGH: i16 = 84;
const WAY_IN: i16 = 92;
/// Sidewalk surface rise over bare-earth `Corner::ground` (1 cell ground top + 1 cell `PAVEMENT` kerb = 20 cm = 8 q).
const SIDEWALK: i16 = 8;
/// The floor of a hall, and of the walk under a building.
const PAVED: Kind = kind(CONCRETE, colour(2, 8));
const HALL_PANE: Kind = PANE + (3 << 8);
/// A mass within this of another's side stands on the same line.
const FLUSH: f32 = 10.0;
/// How thick the wall round a roof is.
pub(super) const EDGE: i16 = 10;

/// What it paves round its lot (`House::clears`: left, front, right, back). `HouseStore::paves` answers by this unbuilt.
pub(super) const CLEARS: [i16; 4] = [0, 40, 0, 0];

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
            plain = Form::plain(site, high_of(site));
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
    let mut plan = Plan::new(site, form, d);
    b.house.glass_from = plan.floors.ground + plan.floors.street;
    b.house.let_out = d.ground == Ground::Shops;
    if is_wall(&form.rings[0]) {
        b.house.let_out = false;
        plan.wall_alone(&mut b, form);
        return b.done(site, CLEARS);
    }
    plan.masses(form);
    let walls = plan.walls(form);
    // A mass that stands partly in a lower one, or beside another as high, is told in two: what of it is under that one's roof
    // comes first, and that one over it. Told after, its body stood behind the other's windows, and a wall 190 m high was
    // bare from top to bottom.
    let sunk: Vec<i16> = (0..plan.masses.len()).map(|i| plan.sunk(form, i)).collect();
    for (i, &y) in sunk.iter().enumerate() {
        if y > plan.masses[i].foot {
            plan.shell(&mut b, i, [plan.masses[i].foot, y]);
        }
    }
    for i in 0..plan.masses.len() {
        if sunk[i] < plan.masses[i].top {
            plan.shell(&mut b, i, [sunk[i], plan.masses[i].top]);
        }
        for wall in walls.iter().filter(|w| w.mass == i) {
            plan.wall(&mut b, wall);
        }
        plan.corner_shops(&mut b);
        plan.roof(&mut b, form, i);
    }
    let ([a0, o0], [a1, o1]) = form.rings[0].bounds();
    b.house.digs.push(Dig { lo: [a0, o0], hi: [a1, o1], y: plan.foot() + 8 });
    common::clad_body(&mut b.house, d.body, true);
    b.done(site, CLEARS)
}

/// Where the uprights of a building's fronts stand, for a page that draws them no wider than they are in cells that are.
pub(crate) struct Bars {
    /// How wide its piers are and its fins, where it has any (0: none), and whether the two are of one stuff.
    pier: i16,
    fin: i16,
    alike: bool,
    /// As [`Plan::lines`].
    lines: Vec<([f32; 2], f32, f32, i16)>,
    floors: Floors,
    drawn: Option<Lines>,
}

/// How many numbers the page is told of the lines of a building's fronts.
pub(crate) const LINES: usize = 6;

/// What the page draws of a front for itself, where the world's cells are greater than it is thick ([`Design::lined`]): in this
/// order (quarter cells, but heights: 10 cm over the sea)
/// - what a fin and the post of a bay are of, and the bars of its window: twelve bits of a kind each;
/// - how wide a fin is and how far out (5 bits each), the bars in a bay (3), how far those stand out (3), how wide the post is (6),
///   and a window's frame (2);
/// - the wall under a window and over it (7 bits each), the course at each floor (3), whether the frame of a window is all there is
///   to be seen of its edge (1), and how many storeys at the top have other windows (2);
/// - the floor over the street storey, and a storey;
/// - the top of a screen round the roof that goes on with the lines of the front, or 0.
struct Lines {
    packed: [u32; 3],
    /// Over its deck (0: no screen).
    screen: i16,
}

impl Lines {
    fn of(d: &Design) -> Option<Self> {
        if !d.lined() {
            return None;
        }
        let g = &d.shaft;
        let told = |k: Kind| u32::from(k & 15) | u32::from(k >> 8) << 4;
        let thin = g.pier <= 4;
        let post = if thin { g.pier + g.sash * 2 } else { g.pier };
        let (w, out) = g.fin.map_or((0, 0), |(w, out, _)| (w, out));
        let n = |v: i16| v.max(0) as u32;
        let frames = matches!(g.panel, Some((super::fittings::PANE, _)));
        Some(Self {
            packed: [
                told(if thin { d.frame } else { d.body }) | told(d.frame) << 12,
                n(w) | n(out) << 5 | n(g.bars.min(7)) << 10 | n(g.rib.map_or(0, |(_, out, _)| out).min(7)) << 13 | n(post) << 16 | n(g.sash.min(3)) << 22,
                n(g.sill.min(127)) | n(g.head.min(127)) << 7 | n(g.band.map_or(0, |(high, ..)| high).min(7)) << 14 | u32::from(frames) << 17 | n(d.top_storeys.min(3)) << 18,
            ],
            screen: if let Crown::Screen(high) = d.crown { high } else { 0 },
        })
    }
}

impl Bars {
    pub fn of(site: &Site) -> Option<Self> {
        let form = site.form.as_deref()?;
        let d = towers::design(site, &form.look);
        if d.tank || is_wall(form.rings.first()?) {
            return None;
        }
        let mut plan = Plan::new(site, form, d);
        plan.masses(form);
        let walls = plan.walls(form);
        // (In the order they are built in: the first on a line says where the bays of the rest of it fall.)
        for i in (0..plan.masses.len()).filter(|&i| plan.masses[i].usage == Use::Rooms).collect::<Vec<_>>() {
            for wall in walls.iter().filter(|w| w.mass == i && w.span[1] - w.span[0] >= 2.0) {
                plan.rhythm(wall);
            }
        }
        let fin = d.shaft.fin.map_or(0, |(w, ..)| w);
        let Plan { lines, floors, .. } = plan;
        Some(Self { pier: d.shaft.pier, fin, alike: d.shaft.fin.is_some_and(|(.., k)| k == d.body), lines, floors, drawn: Lines::of(&d) })
    }

    /// The deck a roof the survey has `top` over the building's foot is built at (10 cm).
    pub fn deck(&self, top: i32) -> i32 {
        (self.deck_q(top) + 2) >> 2
    }

    /// The same in quarter cells, as it is built.
    pub fn deck_q(&self, top: i32) -> i32 {
        i32::from(self.floors.at(self.floors.near((top * 4).clamp(i32::from(i16::MIN), i32::from(i16::MAX)) as i16)))
    }

    /// [`Lines`] as the page is told them, of a building whose foot is `foot` over the sea.
    pub fn told(&self, foot: i32) -> Option<[f32; LINES]> {
        let Lines { packed: [kinds, shape, storey], screen } = self.drawn.as_ref()?;
        let over = |y: i16| foot as f32 + f32::from(y) * 0.25;
        let f = &self.floors;
        Some([*kinds as f32, *shape as f32, *storey as f32, over(f.at(1)), f32::from(f.storey) * 0.25, if *screen > 0 { over(f.at(f.top) + screen) } else { 0.0 }])
    }

    /// The uprights of the wall from `from` to `to`, in one number under -3 that an f32 holds whole: 1 where the wall has a
    /// `crown`, 2 for fins, how far the first is past the wall's middle against its way in 256ths of a bay, half the bay and
    /// half their width (quarter cells).
    pub fn code(&self, from: [f32; 2], to: [f32; 2], crown: bool) -> Option<f32> {
        let long = (to[0] - from[0]).hypot(to[1] - from[1]);
        let way = [(to[0] - from[0]) / long, (to[1] - from[1]) / long];
        let off = way[0] * from[1] - way[1] * from[0];
        let &(.., phase, m) = self.lines.iter().find(|(w, at, ..)| w[0] * way[0] + w[1] * way[1] > 0.9998 && (at - off).abs() < FLUSH)?;
        let pier = self.pier.min(m / 3);
        let wide = if self.fin == 0 || self.alike { pier.max(self.fin) } else { self.fin };
        if !(8..=510).contains(&(m / 2)) || !(2..64).contains(&wide) {
            return None;
        }
        let middle = (from[0] + to[0]) * 0.5 * way[0] + (from[1] + to[1]) * 0.5 * way[1];
        let first = ((middle - phase) / f32::from(m)).rem_euclid(1.0);
        let code = u32::from(crown) | u32::from(self.fin > 0) << 1 | ((first * 256.0).round() as u32 & 255) << 2
            | (m as u32 / 2) << 10 | (wide as u32 / 2) << 19;
        Some(-(4.0 + code as f32))
    }
}

/// How high the wall round a roof goes on over it, and how thick: of a mass of rooms with this crown, or of a plant room (None).
/// (A screen of glass is thinner than a wall.)
pub(super) fn edge_of(crown: Option<Crown>, highest: bool) -> (i16, i16) {
    let high = match crown {
        None => 8,
        Some(Crown::Parapet(h) | Crown::Screen(h)) => h,
        Some(Crown::Cornice(_)) => 26,
        Some(Crown::Hip(..)) => 0,
    };
    (high, if highest && matches!(crown, Some(Crown::Screen(_))) { 6 } else { EDGE })
}

/// What a machine on a roof is as a box, by its sort: half its length and half its width, and from where to where over the roof.
/// Only of those longer than 2 m: the rest are pipes.
const fn boxed(sort: u8) -> Option<([i16; 2], [i16; 2])> {
    match sort {
        0 => Some(([40, 26], [0, 52])),
        1 => Some(([54, 32], [0, 64])),
        4 => Some(([64, 9], [12, 30])),
        _ => None,
    }
}

const MACHINE: Kind = kind(STEEL, grey(4));

/// What stands over the roofs of a building of this plan, for the page (`heads`). None of a yard's wall.
pub(super) fn roofs(site: &Site) -> Option<Roofs> {
    let plain;
    let form = match &site.form {
        Some(form) => form.as_ref(),
        None => {
            plain = Form::plain(site, high_of(site));
            &plain
        }
    };
    if is_wall(form.rings.first()?) {
        return None;
    }
    let mut plan = Plan::new(site, form, towers::design(site, &form.look));
    plan.masses(form);
    let mut machines = Vec::new();
    for (i, m) in plan.masses.iter().enumerate().filter(|(i, _)| plan.has_machines(*i)) {
        for s in plan.stood(form, i) {
            let Some(([long, wide], [low, high])) = boxed(s.sort) else { continue };
            let head = Head { thick: wide * 2, high: high - low, cap: MACHINE, body: if low == 0 { DARK_STEEL } else { MACHINE }, sort: HeadSort::Machine };
            machines.push(([s.a, s.o], if s.turned { [0.0, 1.0] } else { [1.0, 0.0] }, long, m.top + low, head));
        }
    }
    let d = &plan.d;
    Some(Roofs { cap: d.trim, body: d.body, plant: d.plant, sides: [None; 4], machines })
}

fn high_of(site: &Site) -> i16 {
    site.eave_q().unwrap_or(150 + i16::from(site.floors) * 130)
}

/// Whether an outline is nowhere wide enough to stand in, between walls: then it is a wall itself. A yard's, a shelter's, or
/// that of a basin: Bayview's clarifiers are rings 39 m across and half a metre thick.
pub(super) fn is_wall(ring: &Ring) -> bool {
    let round: f32 = ring.edges().iter().map(|e| e.long).sum();
    ring.area() * 2.0 < round * 48.0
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
    /// The fronts that meet another at a corner of the building, until both are known (`corner_shops`).
    corners: RefCell<Vec<Let>>,
}

/// A machine on a roof: where it was thrown, where it stands, and the room it takes.
struct Stood {
    at: [f32; 2],
    a: f32,
    o: f32,
    r: f32,
    sort: u8,
    /// Whether it is long the way `o` grows.
    turned: bool,
}

/// A front at the street that is let to a shop: between `x` along its side, its glass `wide` and `o` in from the wall.
#[derive(Clone, Copy)]
struct Let {
    edge: Edge,
    ring: i16,
    /// The number of its shop in the building, by which that is dressed and fitted out.
    unit: usize,
    x: [f32; 2],
    wide: i16,
    y: [i16; 2],
    /// Floor or roof deck level (`f.at(top_k + 1)`) above this front, bounding fascia bands (#3104).
    cap: i16,
    /// Outward projection of a 1st-floor belt course (`[cap - 16, cap]`) when present, else 0 (#3104).
    belt: i16,
    o: i16,
    /// Which end of its side it is at, where that is a square corner with another street.
    at: Option<End>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum End {
    First,
    Last,
}

impl Let {
    fn mid(&self) -> f32 {
        ((self.x[0] + self.x[1]) * 0.5).round()
    }

    fn corner(&self) -> [f32; 2] {
        self.edge.at(if self.at == Some(End::Last) { self.edge.long } else { 0.0 })
    }
}

impl<'a> Plan<'a> {
    fn new(site: &'a Site, form: &Form, d: Design) -> Self {
        let edges = form.rings[0].edges();
        let low = edges.iter().map(|e| e.ground[0]).fold(f32::INFINITY, f32::min).floor() as i16;
        // It is entered from its longest side on a street.
        let front = edges.iter().enumerate().max_by(|(_, p), (_, q)| (p.street, p.long).partial_cmp(&(q.street, q.long)).unwrap_or(std::cmp::Ordering::Equal));
        let (front, door) = front.map_or((0, 0.0), |(i, e)| (i, e.long * 0.5));
        let floors = Floors::lay(form, &d, (edges[front].ground_at(door) / 4.0).round() as i16 * 4);
        Self { site, d, floors, front, low, masses: Vec::new(), lines: Vec::new(), corners: RefCell::default() }
    }

    /// Under everything: the ground its walls go down into.
    fn foot(&self) -> i16 {
        self.low.min(self.floors.ground) - 48
    }

    /// A wall with no rooms in it, and the water it holds where it goes round some.
    fn wall_alone(&self, b: &mut Builder, form: &Form) {
        let foot = self.foot();
        // (Round but for the bridge to its middle, which is of one outline with it. A yard with a wall round it is no pool.)
        let pools: Vec<Ring> = form.rings[0].loops[1..].iter().filter_map(|l| Ring::new(vec![l.iter().rev().copied().collect()])).filter(|r| {
            let ([a0, o0], [a1, o1]) = r.bounds();
            let round = std::f32::consts::FRAC_PI_4 * f32::from(a1 - a0) * f32::from(o1 - o0);
            r.area() > 90_000.0 && (0.9..1.1).contains(&(r.area() / round))
        }).collect();
        let body = kind(CONCRETE, if pools.is_empty() { common::material_colour(self.d.body) } else { grey(4) });
        for v in form.volumes.iter().filter(|v| v.usage != Use::Mast) {
            let (ring, y) = (i16::from(v.ring), [foot, v.top * 4]);
            b.within(body, ring, y, 0, NEAR);
            // (Great cells miss it here and meet it there, so for them it is as thick as one, corner to corner, if there is
            // room for that in what it stands on.)
            let ([a0, o0], [a1, o1]) = form.rings[usize::from(v.ring)].bounds();
            let across = (a1 - a0).min(o1 - o0);
            let outer = form.rings[usize::from(v.ring)].loops[0].len();
            for e in form.rings[usize::from(v.ring)].edges().iter().take(outer) {
                let at = e.at(0.0);
                b.along(at[0], 0.0, at[1], e.way, |b| for level in 2..5 {
                    b.put(Solid::new(body, [0, e.long.ceil() as i16], y, [0, across.clamp(4 << level, 6 << level)]).seen(1 << level));
                });
            }
        }
        let top = form.volumes.iter().filter(|v| v.ring == 0).map(|v| v.top * 4).max().unwrap_or(0);
        for pool in pools {
            let ring = b.ring(pool);
            b.within(kind(WATER, colour(13, 5)), ring, [foot, top - 24], 0, ALL);
        }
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

    /// How high the part of a mass goes that another one, told before it, has round it: its foot where none has.
    fn sunk(&self, form: &Form, i: usize) -> i16 {
        let m = &self.masses[i];
        if m.usage == Use::Mast {
            return m.foot;
        }
        let ring = &form.rings[m.ring as usize];
        // (What only touches it does not count.)
        let within = |o: &Mass| {
            let round = &form.rings[o.ring as usize];
            ring.edges().iter().any(|e| [0.25, 0.5, 0.75].iter().any(|t| {
                let p = e.at(e.long * t);
                round.deep(p[0] + e.inward[0] * FLUSH, p[1] + e.inward[1] * FLUSH) > FLUSH
            }))
        };
        self.masses[..i].iter().filter(|o| o.top > m.foot && o.usage == Use::Rooms && within(o)).map(|o| o.top.min(m.top)).max().unwrap_or(m.foot)
    }

    /// The upright skin of a mass, its floors, and what is not seen into, from `low` to `high`.
    fn shell(&self, b: &mut Builder, i: usize, [low, high]: [i16; 2]) {
        let (d, m, f) = (&self.d, &self.masses[i], &self.floors);
        let body = if m.usage == Use::Rooms { d.body } else { d.plant };
        if m.usage == Use::Mast {
            return self.mast(b, m);
        }
        let y = [low, high];
        b.within(body, m.ring, y, 0, FAR);
        b.within(0, m.ring, y, -THICK, NEAR);
        b.within(body, m.ring, y, THICK, NEAR);
        if m.usage == Use::Plant {
            b.within(d.plant, m.ring, y, -THICK, NEAR);
            return;
        }
        // The ground under it, the street's floor, and those the slope opens below.
        let grounded = low < f.ground;
        let (board, white, stone) = (kind(CONCRETE, grey(5)), kind(PLASTER, grey(1)), kind(CONCRETE, colour(2, 8)));
        if grounded {
            let mut k = 0;
            while f.at(k) > self.low + 60 {
                k -= 1;
            }
            b.within(board, m.ring, [low, f.at(k) - 4], -THICK, NEAR);
            for k in k..=0 {
                b.within(stone, m.ring, [f.at(k) - SLAB, f.at(k)], -THICK, NEAR);
            }
            b.within(kind(CONCRETE, colour(2, 7)), m.ring, [f.at(k), f.at(1)], -THICK - 360, NEAR);
        }
        // Over the street its glass is a mirror (`House::glass_from`), and its rooms are for who stands in them. From a block
        // away it is one dark mass behind the panes, by which the page tells which way each wall looks.
        let deck = if high < m.top { f.near(high) } else { m.deck };
        let blind = f.at(1).max(low);
        b.within(DARK, m.ring, [blind, high], -THICK, 1 << 1);
        let first = (1..=deck).find(|&k| f.at(k) > low).unwrap_or(deck);
        let carpet = pick(self.site, 71, &[kind(PLASTER, grey(6)), kind(PLASTER, colour(13, 8)), kind(WOOD, colour(2, 8)), kind(PLASTER, colour(2, 9))]);
        let slab = b.part(format!("slab {}", m.ring), |b| {
            b.within(carpet, m.ring, [-SLAB, 0], -THICK, NEAREST);
            b.within(white, m.ring, [-SLAB, -4], -THICK, NEAREST);
        });
        b.stack(slab, [0.0, f32::from(f.at(first)), 0.0], 0, false, (deck - first).max(0) as u16, f.storey);
        let core = f.at(first).max(low);
        b.within(kind(PLASTER, colour(2, 7)), m.ring, [core, high - SLAB], -THICK - ROOM, NEAREST);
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

    /// How far apart the cells one sees of a wall stand along it, in 64ths of a cell: 64 where it runs with the world's own
    /// grid, 91 where it lies at half a right angle to it and shows the corners of its cells.
    fn skew(&self, e: &Edge) -> i16 {
        let (s, c) = (self.site.turn as f32 * 1e-6).sin_cos();
        let way = [e.way[0] * c - e.way[1] * s, e.way[0] * s + e.way[1] * c];
        ((64.0 / way[0].abs().max(way[1].abs()) - 0.05).ceil() as i16).clamp(64, 91)
    }

    fn wall(&mut self, b: &mut Builder, wall: &Wall) {
        let (e, [t0, t1]) = (wall.edge, wall.span);
        let long = t1 - t0;
        let rooms = self.masses[wall.mass].usage == Use::Rooms;
        if self.masses[wall.mass].usage == Use::Mast || long < 2.0 {
            return;
        }
        let bays = if rooms && !self.d.tank { self.rhythm(wall) } else { None };
        let (d, f, m, skew) = (self.d, &self.floors, &self.masses[wall.mass], self.skew(&e));
        let foot = wall.from.unwrap_or(self.foot());
        let at = e.at(0.0);
        b.along(at[0], 0.0, at[1], e.way, |b| {
            let (from, to) = (t0.round() as i16, t1.round() as i16);
            // (With its parapet, or that is a flight of steps along the head of a flat wall: from the street, and from the roof.)
            let face = b.face([from, to], [foot, m.top + self.edge(m).0], 0, -1.0);
            b.house.faces.push(face);
            if let (true, (edge, thick)) = (rooms, self.edge(m)) && edge > 12 {
                let back = b.face([from, to], [m.top, m.top + edge], thick, 1.0);
                b.house.faces.push(Face { indoors: false, ..back });
            }
            if b.slanted() {
                b.lattice([from, to], [-40, THICK + 2], [foot, m.top + 60]);
            }
            if !rooms {
                // Flush with the front it is that front's own high wall, not a room for machines.
                if !wall.sheer && !d.tank {
                    self.louvres(b, [from, to], [foot + 12, m.top - 14]);
                }
                return;
            }
            let ground = [e.ground_at(t0), e.ground_at(t1)];
            let highest = ground[0].max(ground[1]) as i16;
            // The first floor that is a storey like the rest: over the ground all along, or on the roof this wall begins at.
            let first = match wall.from {
                Some(y) => (1..=m.deck).find(|&k| f.at(k) >= y - 8).unwrap_or(m.deck),
                None => {
                    if e.street && d.ground == Ground::Shops && highest > f.ground + 16 {
                        // Advance `first` per uphill wall only when even reclaiming the frieze beam (`f.at(k) - SLAB - 4`)
                        // leaves less than `DOOR_HIGH` over the uphill sidewalk (`highest + SIDEWALK`), so sloped side streets
                        // keep their styled 2nd-floor windows whenever a full doorway fits beneath the belt course (#3104).
                        let target = highest.saturating_add(SIDEWALK + DOOR_HIGH);
                        (1..m.deck).find(|&k| f.at(k) - SLAB - 4 >= target).unwrap_or(m.deck)
                    } else {
                        (1..m.deck).find(|&k| f.at(k) >= highest - 20).unwrap_or(m.deck)
                    }
                }
            };
            let shown = if e.street { i16::MIN } else { e.blind as i16 };
            let open = (first..=m.deck).find(|&k| f.at(k) + f.storey / 2 > shown).unwrap_or(m.deck);
            let party = !e.street && e.blind > 0.0 && !d.sides_open;
            if wall.from.is_none() {
                self.street_storeys(b, &e, m, [t0, t1], bays, first, party);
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
                            let part = bays_of(b, &d, &plain, [bay * 2, n / 2 - 1, f.storey], true, skew, false);
                            b.stack(part, [start + f32::from(bay), f32::from(f.at(from)), 0.0], 0, false, (to - from) as u16, f.storey);
                        }
                        continue;
                    }
                    let part = bays_of(b, &d, &grid, [bay, n, f.storey], true, skew, d.lined());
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
            if d.ground == Ground::Works && e.street && !d.tank && wall.from.is_none() {
                self.shed_front(b, &e, m, wall.span, bays);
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
        let y = m.top;
        match self.crown_of(m) {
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
                    let part = bays_of(b, d, &Grid { sill: 8, head: 8, ..d.shaft }.within(bay), [bay, n, high], false, self.skew(e), d.lined());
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

    fn crown_of(&self, m: &Mass) -> Crown {
        if m.usage == Use::Rooms && m.deck == self.floors.top { self.d.crown } else { self.d.step }
    }

    /// How far the wall of a mass goes on over its deck, and how thick.
    fn edge(&self, m: &Mass) -> (i16, i16) {
        edge_of((m.usage == Use::Rooms).then(|| self.crown_of(m)), m.deck == self.floors.top)
    }

    /// Whether anything is put on a mass's roof.
    fn has_machines(&self, i: usize) -> bool {
        let m = &self.masses[i];
        m.usage == Use::Rooms && !self.d.tank && !matches!(self.crown_of(m), Crown::Hip(..))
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
        let crown = self.crown_of(m);
        if let (Use::Rooms, Crown::Hip(pitch, high)) = (m.usage, crown) {
            b.hip(kind(ROOFING, colour(10, 8)), m.ring, [y, y + high], pitch, ALL);
            return;
        }
        let rooms = m.usage == Use::Rooms;
        let (edge, thick) = self.edge(m);
        let body = if rooms { d.body } else { d.plant };
        let screen = thick < EDGE;
        b.within(body, m.ring, [y, y + edge], thick, NEAREST);
        if !screen {
            // (A cap of metal.)
            b.within(d.trim, m.ring, [y + edge - 3, y + edge], 12, NEAREST);
        }
        // From 50 m on the page draws it as thin and as high as it is (`heads`), wherever a look meets one of these.
        // (A screen's front is its glass, as far as its cells tell of it.)
        for level in 1..if screen { 3 } else { 5u8 } {
            let [deep, over] = far_head(level, thick);
            b.within(body, m.ring, [y, y + edge + over], deep, 1 << level);
            if !screen {
                b.within(d.trim, m.ring, [(y + edge + over - (4 << level)).max(y), y + edge + over], deep, 1 << level);
            }
        }
        if self.has_machines(i) {
            self.machines(b, form, i);
        }
    }

    /// Where the machines of a roof are, on the open part of it.
    fn stood(&self, form: &Form, i: usize) -> Vec<Stood> {
        let m = &self.masses[i];
        let ring = &form.rings[m.ring as usize];
        let ([a0, o0], [a1, o1]) = ring.bounds();
        let free = |a: f32, o: f32, r: f32| ring.deep(a, o) > r + 24.0
            && self.masses[i + 1..].iter().all(|h| form.rings[h.ring as usize].deep(a, o) < -(r + 16.0));
        let roll = |n: i32, what: i32| (crate::hash::hash3(n, what, i as i32, self.site.seed) >> 8) as f32 / (1u32 << 24) as f32;
        let most = ((ring.area() / 90_000.0) as usize).clamp(1, 14);
        let mut stood: Vec<Stood> = Vec::new();
        for n in 0..most as i32 * 5 {
            if stood.len() == most {
                break;
            }
            let (a, o) = (f32::from(a0) + f32::from(a1 - a0) * roll(n, 1), f32::from(o0) + f32::from(o1 - o0) * roll(n, 2));
            let sort = (roll(n, 3) * 5.0) as u8;
            let r = [46.0, 60.0, 34.0, 26.0, 70.0][usize::from(sort)];
            if !free(a, o, r) || stood.iter().any(|s| (s.at[0] - a).hypot(s.at[1] - o) < s.r + r) {
                continue;
            }
            stood.push(Stood { at: [a, o], a: a.round(), o: o.round(), r, sort, turned: roll(n, 4) >= 0.5 });
        }
        stood
    }

    /// Fans, ducts, a tank, a stair's head.
    fn machines(&self, b: &mut Builder, form: &Form, i: usize) {
        let (y, grey_, dark) = (self.masses[i].top, MACHINE, DARK_STEEL);
        for Stood { a, o, sort, turned, .. } in self.stood(form, i) {
            let part = b.part(format!("machine {sort}"), |b| match sort {
                // A packaged air handler on its curb, and its fan.
                0 | 1 => {
                    let ([l, w], [_, h]) = boxed(sort).unwrap_or_default();
                    b.put(Solid::new(dark, [-l, l], [0, 8], [-w, w]).seen(NEAR | 1 << 2));
                    b.put(Solid::new(grey_, [-l, l], [8, h], [-w, w]).seen(ALL));
                    // (Near by only: a cell of 20 cm that is told in quarters is not one the page draws the box in.)
                    b.put(Solid::new(dark, [-l + 6, -l + 10], [16, h - 8], [-w - 1, w + 1]).fine().seen(NEAREST).row(l / 5, 8, 0));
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
                    let ([l, w], y) = boxed(4).unwrap_or_default();
                    b.put(Solid::new(grey_, [-l, l], y, [-w, w]).seen(NEAR | 1 << 2));
                    b.put(Solid::new(dark, [-60, -56], [0, 12], [-7, 7]).fine().seen(NEAR).row(4, 38, 0));
                }
            });
            b.stand(part, a, f32::from(y), o, if turned { 2 } else { 0 }, false);
        }
    }

    /// The storeys at the ground: shop fronts and doors where the street is, and plain wall where the hill or a neighbour is.
    fn street_storeys(&self, b: &mut Builder, e: &Edge, m: &Mass, [t0, t1]: [f32; 2], bays: Option<(f32, i16, i16)>, first: i16, party: bool) {
        let (d, f, ring) = (&self.d, &self.floors, m.ring);
        let Some((start, n, bay)) = bays else { return };
        // The base's own stone, up to the first storey like the rest, or to the roof of what is lower than a base.
        if e.street && d.base != d.body {
            let top = f.at(first) - if d.belt.is_some() { 16 } else { 0 };
            let up = if d.base_storeys > 0 { f.at((1 + d.base_storeys).min(m.deck)) } else { top };
            b.put(Solid::new(d.base, [t0.round() as i16, t1.round() as i16], [self.foot(), up], [0, THICK]).seen(0b11111));
        }
        if d.ground == Ground::Works && e.street && !d.tank && self.site.choice(81) < 0.5 {
            let up = e.ground_at(t0).max(e.ground_at(t1)).ceil() as i16 + 38;
            b.put(Solid::new(towers::toned(d.body, 1), [t0.round() as i16, t1.round() as i16], [self.foot(), up.min(f.at(first))], [0, THICK]).seen(0b11111));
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
        let meets = b.house_ring(ring).meets(e);
        if d.to_ground && let Some((w, out, k)) = d.shaft.fin {
            let [small, great] = [8, 16].map(|c| across(c, self.skew(e)));
            for (level, w, back) in [(NEAREST, w, 2), (1 << 1, w.max(small), small), (1 << 2, w.max(great), great)] {
                let fin = Solid::new(k, [start as i16 - w / 2, start as i16 + w - w / 2], [self.foot(), f.at(first)], [-out, back]).fine();
                b.put(fin.seen(level).row(n + 1, bay, 0));
            }
        }
        for i in 0..fronts {
            let [x0, x1] = [i, i + 1].map(|i| start + f32::from(i * n / fronts) * f32::from(bay));
            let (g0, g1) = (e.ground_at(x0), e.ground_at(x1));
            let curb = if e.street { f32::from(SIDEWALK) } else { 0.0 };
            let low = g0.min(g1);
            let high = if e.street { round4(g0.max(g1) + curb - 2.5) } else { g0.max(g1).ceil() as i16 };
            let mut k = 0;
            while f.at(k) > low as i16 + 80 {
                k -= 1;
            }
            let street = k;
            let mut storeys = k..first;
            while let Some(k) = storeys.next() {
                let under = |k: i16| f.at(k + 1) - SLAB - if k == 0 { 24 } else { 14 };
                let (mut floor, mut over) = (f.at(k).max(high), under(k));
                let mut top_k = k;
                let mid = ((x0 + x1) * 0.5).round();
                let walk = e.street && d.open_street && k == 0 && e.long > 480.0;
                let way_in = e.street && i == door && k == street;
                if e.street && k == street {
                    // What is on the street is entered from it: its floor is the pavement's, whatever the storey's own.
                    // A lobby entrance takes the pavement at its own door (`mid`) rather than the bay's uphill end (#3104).
                    floor = if way_in && !walk { round4(e.ground_at(mid) + curb - 2.5) } else { high };
                    if over - floor < WAY_IN && k + 1 < first {
                        storeys.next();
                        top_k = k + 1;
                        over = under(top_k);
                    }
                    // When no storey above can be merged into, reclaim decorative frieze room up to
                    // `f.at(top_k + 1) - SLAB - 4` (clearing the 16 q belt course) so raising to sidewalk grade never
                    // blanks low buildings and uphill bays on taller ground storeys keep full `WAY_IN` headroom (#3104).
                    let want = if f.street >= 140 { WAY_IN } else { 64 };
                    if over - floor < want {
                        over = (floor + want).min(f.at(top_k + 1) - SLAB - 4).max(over);
                    }
                }
                let post = if d.base_storeys > 0 { 34 } else { 24 };
                let wide = ((x1 - x0) as i16 - post).max(30) & !1;
                if over - floor < 64 {
                    continue;
                }
                let cap = f.at(top_k + 1);
                let belt = if top_k == 0 && first <= 1 { d.belt.map_or(0, |(_, out)| out + 4) } else { 0 };
                let high = over - floor;
                if !e.street {
                    // Over a yard or a square: windows from the waist up, a bay each, and no way in.
                    let n = ((x1 - x0) / f32::from(bay)).round().max(1.0) as i16;
                    let (each, sill) = ((x1 - x0) / f32::from(n), 36);
                    let part = shop_front(b, d, (each as i16 - post).max(30) & !1, high - sill, None, 0);
                    for j in 0..n {
                        b.stand(part, (x0 + each * (f32::from(j) + 0.5)).round(), f32::from(floor + sill), 0.0, 0, false);
                    }
                    continue;
                }
                if walk {
                    // Between the posts it is open, and the glass is a walk's width in. Round an outer corner the walk goes on.
                    // (From afar the mass is solid up to its face, and that glass is within it: so the opening is told as glass.)
                    let open = b.part(format!("walk {wide} {high}"), |b| {
                        let span = [-wide / 2, wide / 2];
                        b.cut(span, [0, high], [-1, THICK + 1]);
                        far_pane(b, d, span, [0, high], Solid::new(HALL_PANE, span, [0, high], [0, 0]));
                    });
                    b.stand(open, mid, f32::from(floor), 0.0, 0, false);
                    if k == street {
                        // (Under the opening too: the wall's foot beside the walk's floor was a line of dark teeth.)
                        ground(b, [x0 as i16, x1 as i16], [floor, over], [THICK, WALK]);
                        b.put(Solid::new(PAVED, [mid as i16 - wide / 2, mid as i16 + wide / 2], [floor - SLAB, floor], [1, THICK]).seen(NEAR));
                    }
                    // A post stands where its glass meets the next side's.
                    let post = |b: &mut Builder, t: f32| {
                        b.put(Solid::new(d.metal, [t.round() as i16, t.round() as i16 + THICK], [floor, over], [WALK, WALK + THICK]).fine().seen(NEAR));
                    };
                    let (thick, [near, far]) = (f32::from(THICK), meets.map(|m| m * f32::from(WALK)));
                    let from = if i == 0 && e.turns[0] > 0.4 { post(b, near); x0.max(near + thick) } else { x0 };
                    let to = if i == fronts - 1 && e.turns[1] > 0.4 { post(b, e.long - far - thick); x1.min(e.long - far - thick) } else { x1 };
                    let (wide, mid) = ((to - from) as i16 & !1, ((from + to) * 0.5).round());
                    if k == street && i != door && wide > 80 {
                        self.let_front(b, e, ring, (i, fronts), [from, to], wide, [floor, over, cap, belt], WALK);
                    } else if wide > 40 {
                        self.hall(b, e, ring, i == door, [from, to], [floor, high], WALK);
                        let part = if i == door { entrance(b, d, wide.min(150), high) } else { shop_front(b, d, wide, high, None, 0) };
                        if i == door && wide > 190 {
                            let side = ((wide - 150) / 2) & !1;
                            let beside = shop_front(b, d, side, high, None, 0);
                            for x in [mid - f32::from(75 + side / 2), mid + f32::from(75 + side / 2)] {
                                b.stand(beside, x, f32::from(floor), f32::from(WALK), 0, false);
                            }
                        }
                        b.stand(part, mid, f32::from(floor), f32::from(WALK), 0, false);
                    }
                    if wide > 40 {
                        within(b, [from as i16, to as i16], [floor, floor + high], WALK);
                    }
                    continue;
                }
                if k == street && i != door && wide > 80 {
                    self.let_front(b, e, ring, (i, fronts), [x0, x1], wide, [floor, over, cap, belt], 0);
                    continue;
                }
                let grade = (g0.max(g1) + curb).ceil() as i16;
                let sill_rise = if k == street && !way_in { (grade - floor).max(0) } else { 0 };
                self.hall(b, e, ring, way_in, [x0, x1], [floor, high], 0);
                let part = if way_in { entrance(b, d, wide.min(150), high) } else { shop_front(b, d, wide, high, None, sill_rise) };
                b.stand(part, mid, f32::from(floor), 0.0, 0, false);
            }
        }
    }

    /// The storeys at the ground of a home or a workshop: doors where they are wanted and windows between them.
    fn closed_ground(&self, b: &mut Builder, e: &Edge, (start, n, bay): (f32, i16, i16), first: i16) {
        let (d, f, site) = (&self.d, &self.floors, self.site);
        let is_front = self.is_front(e);
        // The door of a house is beside its garage, that of a big block in the middle.
        let door = if !is_front { -1 } else if n > 4 { n / 2 } else if site.choice(71) < 0.5 { 0 } else { n - 1 };
        let car = |i: i16| match d.ground {
            Ground::Home { garage } => garage && e.street && i != door && if n > 4 { i % 3 == 1 } else if door == 0 { i == n - 1 } else { i == 0 },
            // A van gets into all but a few of them: beside the door, and at every third bay of a long front.
            _ if n < 2 || site.choice(85) > 0.88 => false,
            _ => e.street && i != door && if n > 4 { (i + n / 2 + 1) % 3 == 0 } else if door == 0 { i == n - 1 } else { i == 0 },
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
                let part = if k == lowest && i == door && d.ground == Ground::Works {
                    plain_door(b, d, h)
                } else if k == lowest && i == door {
                    house_door(b, d, bay, h)
                } else if k == lowest && level && car(i) {
                    let rolls = d.ground == Ground::Works;
                    let part = car_door(b, d, bay, h, rolls);
                    // (Its kerb is lowered: `bay::driveways`.)
                    b.stand_garage(part, mid, f32::from(floor), car_wide(bay, rolls));
                    continue;
                } else {
                    // (Light over the benches, or a wall of glass from the waist up.)
                    let sill = if d.ground != Ground::Works { 36 } else if site.choice(84) < 0.5 { (h / 2 - 10).max(40) } else { 44 };
                    let grid = Grid { sill, head: if h > 130 { h / 6 } else { 20 }, oriel: None, balcony: None, fin: None, ..d.shaft }.within(bay);
                    let part = bays_of(b, d, &grid, [bay, 1, h], true, self.skew(e), false);
                    b.stand(part, x.round(), f32::from(floor), 0.0, 0, false);
                    continue;
                };
                b.stand(part, mid, f32::from(floor), 0.0, 0, false);
            }
        }
    }

    /// What the front of a workshop has besides its openings: posts between its bays, a cap, a spout for the rain, and here and
    /// there a raised middle. Without them a street of sheds was a row of blank walls with a door each.
    fn shed_front(&self, b: &mut Builder, e: &Edge, m: &Mass, [t0, t1]: [f32; 2], bays: Option<(f32, i16, i16)>) {
        let (d, site) = (&self.d, self.site);
        let (from, to, top) = (t0.round() as i16, t1.round() as i16, m.top + self.edge(m).0);
        let brick = material(d.body) == BRICK;
        if let Some((start, n, bay)) = bays && site.choice(82) < 0.5 {
            let k = if brick { d.body } else { towers::toned(d.body, -1) };
            let post = Solid::new(k, [start as i16 - 11, start as i16 + 11], [self.foot(), top - 6], [-5, 1]).fine();
            b.put(post.seen(NEAR | 1 << 2).row(n + 1, bay, 0));
        }
        self.course(b, e, [t0, t1], [top - 6, top], 5, d.trim);
        if !brick && site.choice(83) < 0.4 {
            b.put(Solid::new(d.metal, [from, to], [top - 34, top - 22], [0, THICK]).seen(0b111));
        }
        if self.is_front(e) && to - from > 200 && m.deck == self.floors.top && site.choice(86) < 0.35 {
            let (mid, half, up) = ((from + to) / 2, (to - from) / 5, 22);
            b.put(Solid::new(d.body, [mid - half, mid + half], [top - 6, top + up], [0, 10]).seen(NEAR | 1 << 2));
            b.put(Solid::new(d.trim, [mid - half - 3, mid + half + 3], [top + up, top + up + 4], [-4, 12]).fine().seen(NEAR | 1 << 2));
            let face = b.face([mid - half, mid + half], [top, top + up], 0, -1.0);
            b.house.faces.push(face);
        }
        if to - from > 160 {
            let (steel, x) = (kind(STEEL, material_colour(d.body)), if site.choice(87) < 0.5 { from + 4 } else { to - 8 });
            let low = e.ground_at(f32::from(x)) as i16 + 3;
            b.put(Solid::new(steel, [x, x + 4], [low, m.top - 8], [-5, -1]).fine().seen(NEAR));
            b.put(Solid::new(steel, [x - 3, x + 7], [m.top - 8, m.top + 4], [-8, 0]).fine().seen(NEAR));
        }
    }

    fn is_front(&self, e: &Edge) -> bool {
        (e.long - self.front_long()).abs() < 0.5 && e.street
    }

    fn front_long(&self) -> f32 {
        self.site.form.as_ref().and_then(|f| f.rings[0].edges().get(self.front).map(|e| e.long)).unwrap_or(f32::from(self.site.width))
    }

    /// Whether its shops are joiners' work and their cloths hang over the pavement, as in an old street or a low one.
    fn joined(&self) -> bool {
        self.floors.top <= 4 || matches!(self.site.house_style(), HouseStyle::SteppedMasonry | HouseStyle::Edwardian
            | HouseStyle::VictorianFlat | HouseStyle::BrickCommercial | HouseStyle::StuccoApartment)
    }

    /// How deep a room behind the front between `x` can be and still be nearer to its own street than to any other side.
    fn room_behind(&self, b: &Builder, e: &Edge, ring: i16, x: [f32; 2], o: i16, most: i16) -> i16 {
        let ring = b.house_ring(ring);
        (1..=most / 30).rev().map(|n| n * 30).find(|deep| {
            let at = f32::from(o + THICK + deep);
            [x[0] + 2.0, (x[0] + x[1]) * 0.5, x[1] - 2.0].iter().all(|&t| {
                let p = e.at(t);
                ring.deep(p[0] + e.inward[0] * at, p[1] + e.inward[1] * at) > at - 3.0
            })
        }).unwrap_or(0)
    }

    /// The `i`th of the `n` fronts of a side, let to a shop. One at a square corner waits for its neighbour round that.
    #[expect(clippy::too_many_arguments)]
    fn let_front(&self, b: &mut Builder, e: &Edge, ring: i16, (i, n): (i16, i16), x: [f32; 2], wide: i16, [floor, over, cap, belt]: [i16; 4], o: i16) {
        let square = |turn: f32| turn > 0.994;
        let at = if n < 2 { None } else if i == 0 && square(e.turns[0]) { Some(End::First) } else if i == n - 1 && square(e.turns[1]) { Some(End::Last) } else { None };
        let number = |p: [f32; 2], i: i16| ((p[0] * 0.37 + p[1] * 0.73).abs() as usize % 61) * 13 + i as usize;
        let mut front = Let { edge: *e, ring, unit: number(e.from, i), x, wide, y: [floor, over], cap, belt, o, at };
        if at.is_some() {
            front.unit = number(front.corner(), 12);
            return self.corners.borrow_mut().push(front);
        }
        self.shop_alone(b, &front);
    }

    fn shop_alone(&self, b: &mut Builder, l: &Let) {
        let (span, deep) = self.shop_behind(b, l);
        // (With no room behind it a front is a window, and no way in.)
        let (door, floor) = self.front(b, l, (deep >= premises::LEAST).then_some(span));
        self.shop(b, l, span, deep, floor, door, [false; 2]);
    }

    /// The shops at the corners of a building look out on both streets: one room behind the last front of a side and the
    /// first of the next, with a door on the one. Where there is no other, a corner is a shop like the rest.
    fn corner_shops(&self, b: &mut Builder) {
        let mut waiting = self.corners.take();
        let on = |b: &mut Builder, e: &Edge, build: &dyn Fn(&mut Builder)| b.along(e.from[0], 0.0, e.from[1], e.way, |b| build(b));
        while let Some(one) = waiting.pop() {
            let mate = waiting.iter().position(|l| {
                let (p, q) = (l.corner(), one.corner());
                l.at != one.at && l.ring == one.ring && l.o == one.o && (p[0] - q[0]).hypot(p[1] - q[1]) < 2.0
            }).map(|i| waiting.remove(i));
            let Some(mate) = mate else {
                on(b, &one.edge, &|b| self.shop_alone(b, &one));
                continue;
            };
            let (last, first) = if one.at == Some(End::Last) { (one, mate) } else { (mate, one) };
            // Sides in order turn to the building's inside: what is along the next is into this one.
            let span = [last.x[0], last.edge.long - f32::from(first.o + THICK)];
            let deep = first.x[1] as i16 - last.o - THICK - 5;
            on(b, &last.edge, &|b| {
                let (door, floor) = self.front(b, &last, Some(span));
                self.shop(b, &last, span, deep, floor, door, [false, true]);
            });
            on(b, &first.edge, &|b| { self.front(b, &first, None); });
        }
    }

    /// The front of a shop: its glass, a door if it has one to the room it has over `entered`, the band with its name over that, and a cloth where the
    /// street has them. Answers where the door is from its middle, and the floor.
    fn front(&self, b: &mut Builder, l: &Let, entered: Option<[f32; 2]>) -> (Option<i16>, i16) {
        let (e, o, unit) = (&l.edge, l.o, l.unit);
        let (d, seed, fit) = self.tenant(unit);
        let own = if self.joined() { Design { metal: d.wood, trim: d.wood, ..self.d } } else { self.d };
        let grade = (e.ground_at(l.x[0]).max(e.ground_at(l.x[1])) + f32::from(SIDEWALK)).ceil() as i16;
        let (mid, half, [most, over]) = (l.mid(), l.wide / 2, l.y);
        // Its door is at the end that is higher up the street, or anywhere on a level one, and its floor at the door's. That
        // of a corner is at the corner, so that both its fronts are at the pavement there.
        let doors = entered.map(|x| x.map(|t| (t - mid) as i16)).unwrap_or([-half, half]);
        let ends = [doors[0], (doors[0] + doors[1]) / 2, doors[1]];
        let rise = e.ground_at(l.x[1]) - e.ground_at(l.x[0]);
        let door = match l.at {
            Some(End::First) => ends[0],
            Some(End::Last) => ends[2],
            None if o == 0 && rise.abs() > 2.0 => ends[if rise > 0.0 { 2 } else { 0 }],
            // (A narrow one's is at an end, or it would have two half windows.)
            None => ends[if l.wide < 210 { seed as usize % 2 * 2 } else { seed as usize % 3 }],
        };
        let door = door_near(l.wide, door, doors);
        let floor = if o == 0 {
            let at_door = e.ground_at(mid + f32::from(door)) + f32::from(SIDEWALK) - 2.5;
            round4(at_door).min(most)
        } else {
            most
        };
        let sill_rise = (grade - floor).max(0);
        let (high, mut at) = (over - floor, None);
        b.at(mid, 0.0, f32::from(o), 0, |b| {
            at = entered.map(|_| door);
            let part = shop_front(b, &own, l.wide, high, at, sill_rise);
            b.stand(part, 0.0, f32::from(floor), 0.0, 0, false);
            // Over the doors: on the rail under the upper lights, or on the beam where there are none.
            let rail = rail_of(high);
            let cap = if rail < high { over } else { (over + 24).min(l.cap) };
            let normal_band = dress::band(floor + rail - 4, cap);
            let band = normal_band.or_else(|| {
                if rail < high {
                    return None;
                }
                // Reclaimed fronts whose header sits within 16..19 q of `l.cap` still fit a 15..18 q
                // fascia band cleanly beneath the floor/deck above, anchored on the head rail (#3104).
                let from = (cap - 15) & !3;
                (cap - from >= 15 && from >= over - 2).then_some([from, cap])
            });
            let mut board = None;
            if let Some(band) = band {
                // When a reclaimed fascia rises into a projecting 1st-floor belt course (`[l.cap - 16, l.cap]`),
                // mount the fascia panel and signboard proud of the belt course so stone never buries them (#3104).
                let proud = if o == 0 && l.belt > 0 && band[1] > l.cap - 16 && l.cap - 16 - band[0] < 15 { l.belt } else { 0 };
                b.put(Solid::new(d.wood, [-half, half], band, [-proud - 2, 9]).fine().seen(NEAR));
                b.put(Solid::new(d.wood, [-half, half], band, [-proud - 1, THICK]).seen(1 << 2));
                for y in [band[0], band[1] - 2] {
                    b.put(Solid::new(d.light, [-half, half], [y, y + 2], [-proud - 4, 2]).fine().seen(NEAR));
                }
                if d.shade && o == 0 && proud == 0 && normal_band.is_some() && self.joined() && dress::clears(band[0], grade) {
                    dress::cloth(b, d.cloth, kind(STEEL, grey(11)), [-half, half], band[0], seed as u32);
                }
                if o == 0 {
                    board = dress::board(b, &d, [-half, half], band, -proud - 2, fit.name(unit), seed as u32);
                }
            }
            if o > 0 {
                // Behind a walk its own front is hidden by the posts to whoever comes along the street: the name is on the
                // beam between them.
                let top = (over + 18).min(l.cap);
                board = dress::board(b, &d, [-half, half], [top - 16, top], -o - 1, fit.name(unit), seed as u32);
            }
            b.front([-half, half], [floor, over], 0, board);
        });
        (at, floor)
    }

    /// How a shop is dressed, the roll its things are drawn by, and what it sells.
    fn tenant(&self, unit: usize) -> (Dress, i32, Fit) {
        let seed = (crate::hash::hash(self.site.seed as i32, unit as i32, 0x50F) & 0xFFFF) as i32;
        (Dress::of(self.site, unit, self.d.body, false), seed, Fit::of(self.site.house_trade(), self.site.choice(7000 + unit as u32)))
    }

    /// The most room there is for the shop behind a front: where that is, and how deep. Towards a corner that is not square
    /// its wall stands in from the end of its glass.
    fn shop_behind(&self, b: &Builder, l: &Let) -> ([f32; 2], i16) {
        let long = l.x[1] - l.x[0];
        let steps = || (0..5).map(|i| i as f32 * 0.1 * long);
        steps().flat_map(|from| steps().map(move |to| [l.x[0] + from, l.x[1] - to])).filter(|x| x[1] - x[0] >= long.min(100.0))
            .map(|x| (x, self.room_behind(b, &l.edge, l.ring, x, l.o, 210)))
            .max_by(|(x, a), (y, b)| ((x[1] - x[0]) * f32::from(*a)).total_cmp(&((y[1] - y[0]) * f32::from(*b)))).unwrap_or((l.x, 0))
    }

    /// The shop behind a front, between `span` along its side. `open` are the sides of it that are glass too.
    #[expect(clippy::too_many_arguments)]
    fn shop(&self, b: &mut Builder, l: &Let, span: [f32; 2], deep: i16, floor: i16, door: Option<i16>, open: [bool; 2]) {
        let (d, seed, fit) = self.tenant(l.unit);
        let (mid, over) = (l.mid(), l.y[1]);
        b.at(mid, 0.0, f32::from(l.o), 0, |b| {
            let [a, x] = [span, l.x].map(|x| x.map(|t| (t - mid).round() as i16));
            let deep = deep.max(24);
            ground(b, a, [floor, over], [THICK, THICK + deep]);
            // Where the glass goes on past the shop, a wall with nothing before it but the window's own depth.
            for a in [[x[0], a[0]], [a[1], x[1]]] {
                if a[1] - a[0] > 4 {
                    ground(b, a, [floor, over], [THICK, THICK + 12]);
                    b.put(Solid::new(premises::wall_of(seed), a, [floor, over], [THICK + 12, THICK + 16]).seen(NEAR));
                }
            }
            premises::shop(b, &d, fit, a, [THICK, THICK + deep], [floor, over - floor], door, open, seed);
            b.at(f32::from((a[0] + a[1]) / 2), 0.0, 0.0, 0, |b| hall_light(b, floor, over - floor, (THICK + deep / 2).min(70)));
        });
    }

    /// What is behind glass that is let to nobody: the hall of the building where its door is, and a lamp.
    #[expect(clippy::too_many_arguments)]
    fn hall(&self, b: &mut Builder, e: &Edge, ring: i16, door: bool, x: [f32; 2], [floor, high]: [i16; 2], o: i16) {
        if !e.street {
            return;
        }
        let mid = ((x[0] + x[1]) * 0.5).round();
        let deep = self.room_behind(b, e, ring, x, o, 330 - o);
        let d = Dress::of(self.site, 0, self.d.body, false);
        b.at(mid, 0.0, f32::from(o), 0, |b| {
            let a = [(x[0] - mid).round() as i16, (x[1] - mid).round() as i16];
            if door {
                ground(b, a, [floor, floor + high], [THICK, THICK + deep.max(48)]);
            }
            if door && deep >= 180 {
                premises::lobby(b, &d, a, [THICK, THICK + 360 - o], floor, self.site.seed as i32);
            }
            if deep > 0 {
                hall_light(b, floor, high, (THICK + deep / 2).min(110));
            }
        });
    }
}

/// A lamp on a long flex, low enough to light who stands under it. A building keeps no more than a street's worth.
fn hall_light(b: &mut Builder, floor: i16, high: i16, o: i16) {
    if b.house.lamps.iter().filter(|l| l.hall).count() >= 40 || high < 70 {
        return;
    }
    let y = high.min(124);
    let lamp = pendant(b, (high - y).clamp(8, 200), 20, kind(PLASTER, colour(3, 0)));
    b.stand(lamp, 0.0, f32::from(floor + high), f32::from(o), 0, false);
    b.hall_lamp(0.0, f32::from(floor + y - 14), f32::from(o), 0.5);
}

/// How high over the floor of a street front its rail is, under the upper lights: 2.9 m, or its head where it has none.
const fn rail_of(high: i16) -> i16 {
    if high > 150 { 116 } else if high > 130 { high - 44 } else { high }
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

/// How far in the glass goes in cells of a level, so that no front misses it: not through a building thinner than two of them.
fn glass_deep(d: &Design, level: u8) -> i16 {
    (6i16 << level).min(d.dark.max(4 << level))
}

/// A window from afar: a pane as deep as a cell of each size, and the dark behind it.
fn far_pane(b: &mut Builder, d: &Design, a: [i16; 2], y: [i16; 2], pane: Solid) {
    b.put(Solid { kind: DARK, ..pane }.at(a, y, [0, d.dark]).seen(0b11100));
    for level in 2..5u8 {
        b.put(pane.at(a, y, [-2, glass_deep(d, level)]).seen(1 << level));
    }
}

/// From slat to slat.
const SLAT: i16 = 18;

/// One storey of `n` bays, each `m` wide and `h` from floor to floor.
/// `lined`: what is thin of it is the page's to draw past the nearest cells ([`Lines`]), and is told to none of those here.
fn bays_of(b: &mut Builder, d: &Design, g: &Grid, [m, n, h]: [i16; 3], rooms: bool, skew: i16, lined: bool) -> u16 {
    let (d, g) = (*d, *g);
    b.part(format!("bays {g:?} {} {} {} {m} {n} {h} {rooms} {skew} {lined}", d.frame, d.body, d.dark), |b| {
        let near = if lined { NEAREST } else { NEAR };
        let row = |s: Solid| s.row(n, m, 0);
        let lit = if rooms { ROOMLIT } else { 0 };
        let (y0, y1) = (g.sill, h - g.head);
        let (from, to) = (g.pier / 2, m - g.pier + g.pier / 2);
        if let Some((k, back)) = g.panel {
            if back > 0 {
                b.put(row(Solid::new(0, [from, to], [0, h], [-1, back]).fine().seen(near)));
            }
            b.put(row(Solid::new(k, [from, to], [0, h], [back, back + 4]).fine().seen(near)));
        }
        if g.slats {
            b.put(row(Solid::new(0, [from, to], [y0, y1], [-1, g.set]).fine().seen(near)));
            b.put(row(Solid::new(DARK, [from, to], [y0, y1], [g.set, g.set + 4]).fine().seen(near)));
            let slats = ((to - from) / SLAT).max(1);
            for i in 0..slats {
                let mid = from + (2 * i + 1) * (to - from) / (2 * slats);
                b.put(row(Solid::new(towers::toned(d.body, 1), [mid - 3, mid + 4], [y0, y1], [1, g.set]).fine().seen(near)));
            }
        }
        let wide = (to - from - g.gap * (g.lights - 1)) / g.lights;
        for j in 0..if g.slats { 0 } else { g.lights } {
            let x = from + j * (wide + g.gap);
            let a = [x, x + wide];
            let hole = Solid::new(0, a, [y0, y1], [-1, THICK + 1]).fine().seen(near);
            b.put(row(if g.arch { hole.form(ARCH, wide / 2, 0) } else { hole }));
            let s = g.sash;
            let glass = [g.set, g.set + 2];
            if s > 0 {
                b.put(row(Solid::new(d.frame, a, [y0, y1], [g.set - 1, g.set + 3]).fine().seen(near)));
                b.put(row(Solid::new(0, [x + s, x + wide - s], [y0 + s, y1 - s], [g.set - 1, g.set + 3]).fine().seen(near)));
            }
            let pane = Solid::new(PANE, [x + s, x + wide - s], [y0 + s, y1 - s], glass).fine();
            for (level, deep) in [(NEAREST, 2), (near & 1 << 1, 4)] {
                let mut pane = row(pane.at(pane.a(), pane.y(), [g.set, g.set + deep]).seen(level));
                pane.flags |= lit;
                b.put(pane);
            }
            for i in 1..=g.bars {
                let at = x + (i32::from(wide) * i32::from(i) / i32::from(g.bars + 1)) as i16;
                b.put(row(Solid::new(d.frame, [at - 1, at + 1], [y0, y1], [g.set - 1, g.set + 3]).fine().seen(near)));
                if let Some((w, out, k)) = g.rib {
                    b.put(row(Solid::new(k, [at - w / 2, at - w / 2 + w], [0, h], [-out, g.set]).fine().seen(near)));
                }
            }
            if g.rail > 0 {
                let at = y0 + (i32::from(y1 - y0) * i32::from(g.rail) / 100) as i16;
                b.put(row(Solid::new(d.frame, a, [at - 1, at + 1], [g.set - 1, g.set + 3]).fine().seen(near)));
            }
            if let Some(stone) = g.ledge {
                b.put(row(Solid::new(stone, [x - 4, x + wide + 4], [y0 - 5, y0], [-4, g.set]).fine().seen(near)));
                b.put(row(Solid::new(stone, [x - 4, x + wide + 4], [y1, y1 + 8], [-1, 3]).fine().seen(near)));
            }
        }
        far_bays(b, &d, &g, [m, n, h], lit, skew, lined);
        if let Some((high, out, k)) = g.band {
            b.put(Solid::new(k, [0, n * m], [-high, 0], [-out, 2]).fine().seen(near));
        }
        if let Some((w, out, k)) = g.fin {
            // (In cells of 20 cm it is one of them wide, and goes one deep into the wall.)
            let cell = across(8, skew);
            for (level, w, back) in [(NEAREST, w, 2), (near & 1 << 1, w.max(cell), cell)] {
                let fin = Solid::new(k, [-w / 2, w - w / 2], [0, h], [-out, back]).fine();
                b.put(fin.seen(level).row(n + 1, m, 0));
            }
        }
        if let Some((every, out)) = g.oriel {
            oriel(b, &d, &g, [m, n, h], every, out, lit);
        }
        if let Some((every, out)) = g.balcony {
            let count = (n + every - 1) / every;
            let row = |s: Solid| s.row(count, m * every, 0);
            let (l, r) = (from - 10, to + 10);
            b.put(row(Solid::new(0, [from + 2, to - 2], [0, y0], [-1, THICK + 1]).fine().seen(near)));
            b.put(row(Solid::new(PANE, [from + 2, to - 2], [0, y0], [g.set, g.set + 2]).fine().seen(near)));
            b.put(row(Solid::new(d.body, [l, r], [-10, 0], [-out, 0]).seen(ALL)));
            let rail = if d.glass & 1 == 0 { kind(GLASS, OWN) } else { d.trim };
            b.put(row(Solid::new(rail, [l, r], [4, 40], [-out, -out + 2]).fine().seen(near)));
            for x in [l, r - 2] {
                b.put(row(Solid::new(rail, [x, x + 2], [4, 40], [-out, 0]).fine().seen(near)));
            }
            b.put(row(Solid::new(d.metal, [l - 1, r + 1], [40, 43], [-out - 1, -out + 3]).fine().seen(near)));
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

/// The least that cells `c` wide cannot miss of an upright, on a wall that shows them `Plan::skew` apart.
fn across(c: i16, skew: i16) -> i16 {
    (c * skew + 63) / 64
}

/// The same storey in cells of 40 cm and up. What is thinner than a cell is met here and missed there, and a front of thin
/// uprights comes out as a comb with teeth gone: each line of it is a cell wide there, or left out.
///
/// Of a front whose lines the page draws there is only the plain wall, in cells of 20 cm already. From 80 cm on it has its fins
/// all the same: the far skyline is made of those cells, and no page draws on it. (Where one does, it looks past them.)
fn far_bays(b: &mut Builder, d: &Design, g: &Grid, [m, n, h]: [i16; 3], lit: u8, skew: i16, lined: bool) {
    for level in if lined { 1..5u8 } else { 2..5 } {
        let (c, bit) = (4i16 << level, 1 << level);
        let cell = across(c, skew);
        // (Behind a screen on a roof there is no room to be dark.)
        // (A cell behind the glass and no more: 3 m of it went through the first upright of the next wall.)
        let deep = if lit != 0 { d.dark.min(glass_deep(d, level) + c) } else { c * 3 / 2 };
        let row = |s: Solid| s.seen(bit).row(n, m, 0);
        let least = match g.fin {
            Some((w, ..)) => w.max(g.pier).max(c),
            None => at_least(g.pier, c),
        };
        // (Where a bay is only two cells wide or three, an upright to each would be half the front.)
        let post = if least > 0 && m >= least * 3 && m * 5 >= least.max(cell) * 13 && !(lined && level < 3) { least.max(cell) } else { 0 };
        let (from, to) = (post / 2, m - post + post / 2);
        // The wall over a window and that under the next one up are one band of it.
        let solid = g.sill + g.head;
        let more = (at_least(solid, c) - solid) / 2;
        // (Slats run from floor to floor there: the narrow course between two storeys of them came and went with the cells' size.)
        let y = if g.slats { [0, h] } else { [(g.sill + more).max(0), (h - g.head - more).min(h)] };
        if let Some((k, _)) = g.panel {
            b.put(row(Solid::new(k, [from, to], [0, h], [0, deep.min(c + 90)])));
        }
        if g.slats {
            // Slats and the dark between them, as one.
            b.put(row(Solid::new(towers::toned(d.body, 2), [from, to], y, [0, c * 3 / 2])));
        } else {
            let gap = if g.lights > 1 && at_least(g.gap, c) > 0 { g.gap.max(cell) } else { 0 };
            let wide = (to - from - gap * (g.lights - 1)) / g.lights;
            let (lights, wide) = if gap > 0 && wide >= cell { (g.lights, wide) } else { (1, to - from) };
            for j in 0..lights {
                let x = from + j * (wide + gap);
                b.put(row(Solid::new(DARK, [x, x + wide], y, [0, deep])));
                let mut pane = row(Solid::new(PANE, [x, x + wide], y, [-2, glass_deep(d, level)]));
                pane.flags |= lit;
                b.put(pane);
            }
        }
        // Uprights that are too many for a bay each still stand at every second, third or tenth: at as many as are not a comb.
        // None at the ends, where half of it would hang in the air.
        let thinned = |b: &mut Builder, k: Kind, every: i16, o: [i16; 2]| {
            let lines = (n - 1) / every;
            if lines > 0 {
                let first = (n - (lines - 1) * every) / 2 * m;
                b.put(Solid::new(k, [first - cell / 2, first + cell - cell / 2], [0, h], o).seen(bit).row(lines, m * every, 0));
            }
        };
        // A skin of glass has them too, too thin to be metal from there: a line of the darker glass that is over the floors.
        if post == 0 && lit != 0 && !lined && g.fin.is_none() && g.panel.is_some_and(|(k, _)| k == PANE) {
            thinned(b, PANE, (cell * 7 + m - 1) / m, [-2, glass_deep(d, level)]);
        }
        if let Some((high, out, k)) = g.band && at_least(high, c) > 0 {
            b.put(Solid::new(k, [0, n * m], [-at_least(high, c), 0], [-out, c * 3 / 2]).seen(bit));
        }
        if let Some((_, out, k)) = g.fin.filter(|_| !lined || level > 2) {
            // (A line of cells is wider than the upright it stands for: the page draws no more of it than that, [`Bars`].)
            if post > 0 {
                b.put(Solid::new(k, [-post / 2, post - post / 2], [0, h], [-out, c * 3 / 2]).seen(bit).row(n + 1, m, 0));
            } else {
                thinned(b, k, (cell * 3 + m - 1) / m, [-out, c * 3 / 2]);
            }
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

/// Clears a room on the street of the storeys it cuts across, and lays it a floor: the building's own are level, the street
/// is not.
fn ground(b: &mut Builder, a: [i16; 2], [floor, over]: [i16; 2], o: [i16; 2]) {
    b.put(Solid::new(0, a, [floor, over], o).seen(NEAR));
    b.put(Solid::new(PAVED, a, [floor - SLAB, floor], o).seen(NEAR));
}

/// Where the door of a front `w` wide is, that is wanted at `door` and has the room behind `x` to open into: the middle of a
/// pane.
fn door_near(w: i16, door: i16, x: [i16; 2]) -> i16 {
    let (n, m, from) = panes(w);
    let at = |i: i16| from + i * m + m / 2;
    (0..n).min_by_key(|&i| {
        let out = (x[0] + DOOR / 2 + 6 - at(i)).max(at(i) + DOOR / 2 + 6 - x[1]).max(0);
        (out, (at(i) - door).abs())
    }).map_or(0, at)
}

/// The panes of a front `w` wide: how many, how wide each is, and where the first begins.
fn panes(w: i16) -> (i16, i16, i16) {
    let n = (w / 64).max(1);
    let m = w / n;
    (n, m, -(w / 2) + (w - n * m) / 2)
}

/// A front of glass on the pavement, its middle at 0. A shop's has a door in it that stands open.
/// `sill_rise` is how far the uphill sidewalk climbs above `floor` across this bay so the stall riser clears it (#3104).
fn shop_front(b: &mut Builder, d: &Design, w: i16, h: i16, door: Option<i16>, sill_rise: i16) -> u16 {
    let d = *d;
    let bar = rail_of(h);
    let kick = if sill_rise > 0 {
        (if h > 100 { 16 } else { 12 }).max(sill_rise + 12).min((bar - 14).max(12))
    } else if h > 100 {
        14
    } else {
        4
    };
    b.part(format!("street front {w} {h} {kick} {} {} {door:?}", d.metal, d.trim), |b| {
        let s = w / 2;
        b.cut([-s, s], [0, h], [-1, THICK + 1]);
        b.put(Solid::new(d.trim, [-s, s], [0, kick], [2, THICK]).fine().seen(NEAR));
        b.put(Solid::new(d.metal, [-s, s], [kick, h], [5, 9]).fine().seen(NEAR));
        let (n, m, x) = panes(w);
        for y in [[kick + 2, bar - 1], [bar + 2, h - 2]] {
            if y[1] - y[0] < 10 {
                continue;
            }
            b.put(Solid::new(0, [x + 2, x + m - 1], y, [5, 9]).fine().seen(NEAR).row(n, m, 0));
            b.put(Solid::new(SHOP_PANE, [x + 2, x + m - 1], y, [6, 8]).fine().seen(NEAREST).row(n, m, 0));
            b.put(Solid::new(PANE, [x + 2, x + m - 1], y, [6, 8]).fine().seen(1 << 1).row(n, m, 0));
        }
        if let Some(at) = door {
            let (l, r, top) = (at - DOOR / 2, at + DOOR / 2, DOOR_HIGH.min(h - 6));
            b.put(Solid::new(d.metal, [l - 3, r + 3], [0, top + 3], [4, 10]).fine().seen(NEAR));
            b.put(Solid::new(0, [l, r], [0, top], [-1, THICK + 1]).fine().seen(NEAR));
            // The leaf, folded back into the shop, and the sill it swings over.
            let leaf = [THICK - 2, THICK - 2 + DOOR - 4];
            b.put(Solid::new(d.metal, [l - 1, l + 2], [1, top], leaf).fine().seen(NEAR));
            b.put(Solid::new(0, [l - 1, l + 2], [10, top - 5], [leaf[0] + 4, leaf[1] - 4]).fine().seen(NEAR));
            b.put(Solid::new(SHOP_PANE, [l, l + 1], [10, top - 5], [leaf[0] + 4, leaf[1] - 4]).fine().seen(NEAREST));
            b.put(Solid::new(kind(STEEL, grey(2)), [l + 2, l + 4], [32, 52], [leaf[1] - 5, leaf[1] - 3]).fine().seen(NEAREST));
        }
        far_pane(b, &d, [-s, s], [kick, h], Solid::new(HALL_PANE, [-s, s], [kick, h], [0, 0]));
    })
}

/// How wide a car's door is in a bay `w` wide.
fn car_wide(w: i16, rolls: bool) -> i16 {
    (if rolls { (w - 34).min(156) } else { (w - 18).min(104) }) / 2 * 2
}

const DARK_STEEL: Kind = kind(STEEL, grey(11));

/// A garage door in sections, or a shop's that rolls up, its middle at 0.
fn car_door(b: &mut Builder, d: &Design, w: i16, h: i16, rolls: bool) -> u16 {
    let d = *d;
    b.part(format!("car door {w} {h} {rolls} {} {} {}", d.trim, d.metal, d.body), |b| {
        let (s, top) = (car_wide(w, rolls) / 2, if rolls { (h - 24).min(156) } else { (h - 14).min(88) });
        let leaf = if rolls { d.metal } else { towers::toned(d.trim, 1) };
        let dark = towers::toned(leaf, 1);
        b.put(Solid::new(d.trim, [-s - 5, s + 5], [0, top + 6], [-2, THICK]).fine().seen(NEAR));
        b.cut([-s, s], [0, top], [-3, THICK + 1]);
        b.put(Solid::new(leaf, [-s, s], [0, top], [6, 10]).fine().seen(NEAR));
        let step = if rolls { 6 } else { 22 };
        for y in (1..top / step).map(|i| i * step) {
            // (Flush: a ledge as thin as this is a row of bright dashes on any door that lies across the world's grid.)
            b.put(Solid::new(dark, [-s, s], [y, y + 1], [6, 8]).fine().seen(NEAR));
        }
        if !rolls {
            // Its panels, four across.
            let m = s / 2;
            for y in (0..top / step).map(|i| i * step) {
                b.put(Solid::new(dark, [-s + 5, -s + m - 4], [y + 6, y + 7], [6, 8]).fine().seen(NEAR).row(4, m, 0));
                b.put(Solid::new(dark, [-s + 5, -s + m - 4], [y + 17, y + 18], [6, 8]).fine().seen(NEAR).row(4, m, 0));
            }
        } else {
            // The box its shutter winds into, and a lamp over it on an arm.
            b.put(Solid::new(d.metal, [-s - 3, s + 3], [top, top + 14], [-6, 4]).fine().seen(NEAR));
            if h - top > 30 {
                b.put(Solid::new(DARK_STEEL, [-1, 1], [top + 24, top + 26], [-20, 0]).fine().seen(NEAR));
                b.put(Solid::new(DARK_STEEL, [-6, 6], [top + 20, top + 25], [-26, -14]).fine().seen(NEAR));
                b.put(Solid::new(kind(LAMP, colour(2, 0)), [-4, 4], [top + 19, top + 20], [-24, -16]).fine().seen(NEAR));
            }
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

/// The door of a workshop: a leaf of steel a hand's breadth into the wall, a light in it, a lintel, and a lamp beside.
fn plain_door(b: &mut Builder, d: &Design, h: i16) -> u16 {
    let d = *d;
    b.part(format!("plain door {h} {} {} {}", d.door, d.trim, d.body), |b| {
        let head = (h - 10).min(88);
        b.put(Solid::new(d.trim, [-26, 26], [head, head + 8], [-2, THICK]).fine().seen(NEAR));
        b.cut([-21, 21], [0, head], [-3, 8]);
        b.put(Solid::new(DARK_STEEL, [-21, 21], [0, head], [6, 10]).fine().seen(NEAR));
        b.put(Solid::new(kind(CONCRETE, grey(5)), [-21, 21], [0, 3], [-1, 8]).fine().seen(NEAR));
        b.put(Solid::new(d.door, [-18, 18], [4, head - 3], [5, 10]).fine().seen(NEAR));
        b.put(Solid::new(towers::toned(d.door, 1), [-16, 16], [6, 16], [4, 6]).fine().seen(NEAR));
        b.put(Solid::new(DARK_STEEL, [-9, 9], [54, 76], [4, 6]).fine().seen(NEAR));
        b.put(Solid::new(PANE, [-7, 7], [56, 74], [3, 5]).fine().seen(NEAR));
        b.put(Solid::new(kind(STEEL, grey(3)), [12, 15], [40, 44], [1, 5]).fine().seen(NEAR));
        b.put(Solid::new(DARK_STEEL, [28, 34], [head - 12, head - 2], [-6, 0]).fine().seen(NEAR));
        b.put(Solid::new(kind(LAMP, colour(2, 0)), [29, 33], [head - 14, head - 12], [-5, -1]).fine().seen(NEAR));
        b.put(Solid::new(d.door, [-21, 21], [0, head], [-1, THICK]).seen(0b11100));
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
        // One leaf stands open to the hall.
        let (l, leaf) = (x + n / 2 * m, [back + 3, back + m - 4]);
        b.put(Solid::new(0, [l + 1, l + m - 1], [0, head - 2], [back - 5, back + 5]).fine().seen(NEAR));
        b.put(Solid::new(d.metal, [l - 1, l + 2], [1, head - 3], leaf).fine().seen(NEAR));
        b.put(Solid::new(0, [l - 1, l + 2], [5, head - 7], [leaf[0] + 3, leaf[1] - 3]).fine().seen(NEAR));
        b.put(Solid::new(PANE, [l, l + 1], [5, head - 7], [leaf[0] + 3, leaf[1] - 3]).fine().seen(NEAREST));
        if h > 120 {
            b.put(Solid::new(d.metal, [-s - 10, s + 10], [head + 8, head + 14], [-52, 2]).fine().seen(NEAR));
            b.put(Solid::new(kind(LAMP, colour(2, 0)), [-s + 14, -s + 26], [head + 7, head + 8], [-34, -26]).fine().seen(NEAR).row(3, (w - 40) / 2, 0));
        }
        far_pane(b, &d, [-s, s], [0, h], Solid::new(HALL_PANE, [-s, s], [0, h], [0, 0]));
    })
}

//! Offline check of the outer walls of buildings with floor plans (#2580). It asks the game's own columns for their
//! cells and compares them with the plan. There is no second model of a wall here, so what it reports is in the world.
//!
//! Two faults matter. A room must not be open to the street, to a lower roof or to the building next door except at its
//! door, and a person has to fit through that. And a pane has to have the room behind it, not a wall. Only the shell is read: the wall, what projects from it
//! and the upper part of each drop in the roof, on every row the plan occupies. Rooms deeper in are never written out.

use super::admission::{self, SurveyTile};
use super::envelope::Rooms;
use super::*;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

/// The wall. Rooms start behind it.
const WALL: f32 = 3.0;
/// An old porch can be cut deeper than the wall (`stoop_alcove`).
const PORCH: f32 = 12.0;
/// No bay reaches this far into the street.
const REACH: f32 = 12.0;
/// A pane needs this much room behind it, cells. A cavity in front of another wall is no room.
const DEPTH: i32 = 8;
/// How far a line from a pane may go before it has found the room: the bay, the wall and a porch.
const LINE: f64 = 30.0;
/// Smaller scraps of glass beside a post are too small to judge.
const LEAST_PANE: usize = 6;
/// A wide pane is judged by every stretch of this width on every storey, so a good room cannot vouch for a closed one.
const WIDE: i32 = 12;
/// A stretch narrower than this, or with less glass, is only judged as part of its pane.
const NARROW: i32 = 5;
const ENOUGH: usize = 60;
/// Glass this close belongs to one pane, and drops in the roof this close to one riser.
const JOIN: i32 = 2;
/// Somebody in a doorway: what `walk-buildings.mjs` calls a way that is not tight. 50 cm wide, 1.8 m tall, and able to
/// step up 30 cm.
const PERSON: i32 = 2;
const TALL: i32 = 18;
const STEP: i32 = 3;
/// A solid projection at least this tall is a bay. Sills, hoods, awnings and cornices are lower.
const BAY: usize = 10;
/// Numbers of the rings of the setbacks and of the drops in the roof. The outline's own rings start at 0.
const TIERS: usize = 1 << 16;
const DROPS: usize = 1 << 17;
/// Keep each long wall of a crown together, separate from the four directions of a drop.
const CROWNS: usize = DROPS + 4;

/// What a cell is to somebody in the room behind the wall.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
enum Is {
    /// Deeper in the building. It is read only where a line from a pane goes.
    Unread,
    /// Air under the sky or above a roof.
    Open,
    /// Air outside the outline but near this building's wall. It may be in a bay.
    Beside,
    /// Air in the thickness of the wall, or in a porch.
    Recess,
    /// Air that the plan gives to a room.
    Room,
    /// Air of the street door.
    Door,
    /// Air in the building next door.
    Next,
    Glass,
    /// Solid because the plan has a partition, a slab or a stair there.
    Planned,
    /// Solid where the plan has air.
    Unplanned,
    /// Solid in the wall itself, in a bay or in a neighbour.
    Shell,
    /// No tile holds it. Only a line from a pane says so. Elsewhere it counts as solid.
    Unresolved,
}

const IN: u8 = 1;
const OUTSIDE: u8 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Fault {
    /// Air runs from a room to the outside, and not by the door.
    Hole,
    /// A pane, or a storey-high stretch of a wide one, has no room behind it.
    Blind,
    /// Nobody fits through the plan's door.
    Shut,
    /// Not proved to be a fault. A person has to look, or a tile is missing.
    Review,
}

/// One connected fault. Boxes are in absolute decimetres, both ends included.
#[derive(Clone, Debug, PartialEq)]
pub struct Finding {
    pub fault: Fault,
    /// Past a hole: `street`, `roof`, or `neighbour` for the next building and the air over it. Behind a pane: `wall`,
    /// `unplanned` for one where the plan has a room, `porch` for the back of an old entry, or `outside` where the
    /// building ends before there is depth for a room. At a door: `wall`, or `narrow` if some of it is open.
    /// To review: `partly` for glass that is mostly blocked, `planned` for a stretch with a planned wall right behind
    /// it, `unresolved` where no tile holds what decides it, `storey` for an upper floor of a glass building with no
    /// view, `landmark` where a landmark stands in the walls, and `windowless` where no pane was judged at all.
    pub what: &'static str,
    pub floor: i32,
    /// The glass, or the section of a leak halfway from the room to the outside, and the box round them.
    pub cells: usize,
    pub low: [i32; 3],
    pub high: [i32; 3],
    /// A cell of the glass, or the tightest place on the shortest way out, and the way into the building there.
    pub at: [i32; 3],
    pub inward: [f64; 2],
}

/// What was read of one building, so that nothing found can be told from nothing looked at.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Survey {
    /// A door on open ground needs a separate walk from a public kerb.
    pub yard: bool,
    pub floors: i32,
    /// Columns and cells of the shell.
    pub columns: usize,
    pub cells: usize,
    /// Columns beside the wall or a bay that no tile holds, and columns with a landmark in them.
    pub missing: usize,
    pub landmarks: usize,
    /// Panes that face the outside, those with a room behind them, and those that face planned walls or slabs.
    pub panes: usize,
    pub clear: usize,
    pub planned: usize,
    /// Panes with a room behind some of the glass, but not behind enough of it or not along the whole pane.
    pub partly: usize,
    /// Panes too small to judge, or hidden behind something from outside.
    pub skipped: usize,
    /// The walls themselves are glass, so a pane cannot be told from the wall around it.
    pub glass_walls: bool,
    pub findings: Vec<Finding>,
    /// What the cells alone cannot settle.
    pub reviews: Vec<Finding>,
}

/// How a piece of glass fails, the worst last.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(super) enum View {
    /// Some of the room shows, but more than half of the glass is blocked.
    Partly,
    /// The plan itself has a wall, a slab or a stair there.
    Planned,
    Unresolved,
    Blind,
}

/// What lies behind a piece of glass, cells.
#[derive(Clone, Copy, Default, Debug)]
pub(super) struct Tally {
    pub(super) all: usize,
    pub(super) clear: usize,
    pub(super) planned: usize,
    pub(super) unplanned: usize,
    pub(super) outside: usize,
    pub(super) unresolved: usize,
}

impl Tally {
    fn of(behind: impl Iterator<Item = Is>) -> Self {
        let mut t = Self::default();
        for is in behind {
            t.all += 1;
            match is {
                Is::Room => t.clear += 1,
                Is::Planned => t.planned += 1,
                Is::Unplanned => t.unplanned += 1,
                Is::Open => t.outside += 1,
                Is::Unresolved => t.unresolved += 1,
                _ => (),
            }
        }
        t
    }

    fn join(&mut self, o: &Self) {
        self.all += o.all;
        self.clear += o.clear;
        self.planned += o.planned;
        self.unplanned += o.unplanned;
        self.outside += o.outside;
        self.unresolved += o.unresolved;
    }

    /// Less than an eighth of the glass is a slit, not a view.
    fn shows(&self, clear: usize) -> bool {
        8 * clear >= self.all
    }

    /// None is a good window. A post or the end of a partition leaves most of one clear.
    pub(super) fn judge(&self) -> Option<View> {
        let blocked = |clear: usize| 2 * (clear + self.planned) < self.all;
        let most = self.clear + self.unresolved;
        if self.shows(self.clear) {
            return blocked(self.clear).then_some(if blocked(most) { View::Partly } else { View::Unresolved });
        }
        Some(if self.unresolved > 0 && self.shows(most) {
            View::Unresolved
        } else if 2 * self.planned >= self.all {
            View::Planned
        } else {
            View::Blind
        })
    }

    fn what(&self, view: View, porch: bool) -> &'static str {
        match view {
            View::Partly => "partly",
            View::Planned => "planned",
            View::Unresolved => "unresolved",
            View::Blind if porch => "porch",
            View::Blind if 2 * self.outside >= self.all => "outside",
            View::Blind if 2 * self.unplanned >= self.all - self.planned => "unplanned",
            View::Blind => "wall",
        }
    }
}

/// The way into the building at a cell, and where that is on the walls: which ring, and how far round it.
struct Way {
    inward: [f64; 2],
    ring: usize,
    round: i32,
}

/// One cell of the outer face of a pane.
struct Look {
    at: [i32; 3],
    behind: Is,
    ring: usize,
    round: i32,
    /// It looks along the inside of the next wall, as the last 30 cm of any wall do.
    corner: bool,
}

/// Which riser each of these looks is on. They are all on drops in the roof, on one storey of one pane. Two risers can face
/// the same way side by side, one behind the other, and a deck of glass makes them one pane. A riser that runs on in jogs
/// is still one. Those too small to judge get number 0 and are judged together.
fn risers(looks: &[Look], of: &[usize]) -> Vec<usize> {
    const NONE: usize = usize::MAX;
    let column = |n: usize| (looks[n].ring, looks[n].at[0], looks[n].at[2]);
    let around = |x: i32, z: i32| (z - JOIN..=z + JOIN).flat_map(move |z| (x - JOIN..=x + JOIN).map(move |x| (x, z)));
    // Straight pieces, each with its places along the wall.
    let mut piece: BTreeMap<_, _> = of.iter().map(|&n| (column(n), NONE)).collect();
    let mut pieces: Vec<(usize, BTreeSet<i32>)> = Vec::new();
    for &n in of {
        if piece[&column(n)] != NONE {
            continue;
        }
        let ring = looks[n].ring;
        let mut places = BTreeSet::new();
        let mut next = vec![column(n)];
        while let Some((_, x, z)) = next.pop() {
            for (x, z) in around(x, z) {
                if let Some(to) = piece.get_mut(&(ring, x, z))
                    && *to == NONE
                {
                    *to = pieces.len();
                    places.insert(if ring - DROPS < 2 { z } else { x });
                    next.push((ring, x, z));
                }
            }
        }
        pieces.push((ring, places));
    }
    // At a jog two pieces end at the same short wall between them. The next riser over the same stretch is not a jog.
    let mut meet = BTreeSet::new();
    for (&(ring, x, z), &p) in &piece {
        for (x, z) in around(x, z) {
            meet.extend((DROPS..CROWNS).filter(|&r| r != ring).filter_map(|r| piece.get(&(r, x, z))).map(|&between| (between, p)));
        }
    }
    let mut part_of: Vec<usize> = (0..pieces.len()).collect();
    let whole = |part_of: &[usize], mut p: usize| {
        while part_of[p] != p {
            p = part_of[p];
        }
        p
    };
    let meet: Vec<_> = meet.into_iter().collect();
    for ends in meet.chunk_by(|a, b| a.0 == b.0) {
        for (i, &(_, a)) in ends.iter().enumerate() {
            for &(_, b) in &ends[i + 1..] {
                let [a, b] = [a, b].map(|p| whole(&part_of, p));
                if a != b && pieces[a].0 == pieces[b].0 && pieces[a].1.intersection(&pieces[b].1).count() <= JOIN as usize {
                    let more = std::mem::take(&mut pieces[b].1);
                    pieces[a].1.extend(more);
                    part_of[b] = a;
                }
            }
        }
    }
    let riser: Vec<usize> = of.iter().map(|&n| whole(&part_of, piece[&column(n)])).collect();
    let mut cells = vec![0; pieces.len()];
    riser.iter().for_each(|&p| cells[p] += 1);
    let judged = |p: usize| {
        let places = &pieces[p].1;
        cells[p] >= ENOUGH && places.last().zip(places.first()).is_some_and(|(last, first)| last - first + 1 >= NARROW)
    };
    riser.into_iter().map(|p| if judged(p) { p + 1 } else { 0 }).collect()
}

/// The parts of one pane that fail by themselves, storey by storey and `WIDE` cells at a time along each wall.
fn stretches(looks: &[Look], floor_at: impl Fn(i32) -> i32) -> Vec<(View, Vec<usize>)> {
    let mut drops = BTreeMap::<i32, Vec<usize>>::new();
    for (n, l) in looks.iter().enumerate().filter(|(_, l)| (DROPS..CROWNS).contains(&l.ring)) {
        drops.entry(floor_at(l.at[1])).or_default().push(n);
    }
    let mut riser = vec![0; looks.len()];
    for of in drops.values() {
        of.iter().zip(risers(looks, of)).for_each(|(&n, r)| riser[n] = r);
    }
    let mut walls = BTreeMap::<(usize, usize, i32), BTreeMap<i32, Vec<usize>>>::new();
    for (n, l) in looks.iter().enumerate().filter(|(_, l)| !l.corner) {
        walls.entry((l.ring, riser[n], floor_at(l.at[1]))).or_default().entry(l.round).or_default().push(n);
    }
    let mut found = Vec::new();
    for columns in walls.values() {
        let (first, last) = (*columns.keys().next().unwrap(), *columns.keys().next_back().unwrap());
        let wide = (last - first + 1).min(WIDE);
        if wide < NARROW {
            continue;
        }
        let tallies: BTreeMap<i32, Tally> =
            columns.iter().map(|(&u, of)| (u, Tally::of(of.iter().map(|&n| looks[n].behind)))).collect();
        let mut marks = BTreeMap::<i32, View>::new();
        for start in first..=last - wide + 1 {
            let (mut sum, mut filled) = (Tally::default(), 0);
            for (_, t) in tallies.range(start..start + wide) {
                sum.join(t);
                filled += 1;
            }
            // Mullions leave gaps in the glass.
            if 4 * filled < 3 * wide || sum.all < ENOUGH {
                continue;
            }
            if let Some(view) = sum.judge() {
                for u in start..start + wide {
                    let mark = marks.entry(u).or_insert(view);
                    *mark = view.max(*mark);
                }
            }
        }
        let mut runs: Vec<(View, i32, i32)> = Vec::new();
        for (&u, &view) in &marks {
            match runs.last_mut() {
                Some((v, _, end)) if *v == view && *end + 1 == u => *end = u,
                _ => runs.push((view, u, u)),
            }
        }
        for (i, &(view, from, to)) in runs.iter().enumerate() {
            // Next to a closed stretch, some windows are half on it. That is the same fault.
            let worse = |n: Option<usize>| {
                n.and_then(|n| runs.get(n)).is_some_and(|&(v, a, c)| v > view && (c + 1 == from || to + 1 == a))
            };
            if view == View::Partly && to - from + 1 < WIDE && (worse(i.checked_sub(1)) || worse(Some(i + 1))) {
                continue;
            }
            found.push((view, columns.range(from..=to).flat_map(|(_, of)| of.iter().copied()).collect()));
        }
    }
    found
}

/// What two copies of a building must agree on.
fn layout(b: &Building) -> Option<(&plan::Plan, entrance::Entrance)> {
    let rooms = b.rooms()?;
    let mut door = rooms.door;
    door.for_comparison(b.first);
    Some((&rooms.plan, door))
}

/// Load the rules of a finished build, floor plans included, and the other files that `admission::prepare` takes.
/// Returns the keys of the planned buildings.
pub fn prepare(
    rules: Vec<u8>,
    kerb: Vec<u8>,
    spans: Vec<u8>,
    tunnels: Vec<u8>,
    marks: Vec<u8>,
    authored: &[u8],
    heroes: &[[i32; 5]],
) -> Result<Vec<u64>, &'static str> {
    admission::prepare(PlaceRules::default().encode_wrl1(), kerb, spans, tunnels, marks, authored, heroes)?;
    STATE.with(|st| *st.room.borrow_mut() = rules);
    if load_rules() < 0 {
        return Err("rules");
    }
    let keys: Vec<u64> = STATE.with(|st| st.forms.borrow().plans.iter().map(|p| p.key).collect());
    if keys.is_empty() { Err("no floor plans in these rules") } else { Ok(keys) }
}

/// Every tile with a copy of one building. Each column comes from the first tile that holds it, as in play.
pub struct Site(pub(super) Vec<Pack>);

impl Site {
    pub fn new(tiles: impl IntoIterator<Item = SurveyTile>) -> Self {
        Self(tiles.into_iter().map(|t| t.0).collect())
    }

    /// The same tiles in the same order.
    pub fn into_tiles(self) -> impl Iterator<Item = SurveyTile> {
        self.0.into_iter().map(SurveyTile)
    }

    /// Where a player can stand on each floor of the installed building,
    /// starting from the landing. Includes the shell above the last room.
    pub fn access(&self, key: u64) -> Result<floor_access::Inspection, &'static str> {
        floor_access::inspect(&self.0, key)
    }

    /// Err when there is no one building with rooms to look at: `missing`, `tunnel`, `unfitted` where a copy of the
    /// outline would stay closed in play, `duplicate-key` where one tile has two outlines in the same box, or
    /// `copy-layout` where two tiles have different rooms or doors.
    pub fn survey(&self, key: u64) -> Result<Survey, &'static str> {
        survey_with(&self.0, key, |c, x, y, z| kind_outside_tunnels(c, x, y, z, 1))
    }

    /// Two cuts through the world at a finding, for a person to look at: the row itself from above, north up, and the
    /// wall from the side, with the building to the right. They come straight from the cells, not from the verdict.
    /// `g` is glass, `#` anything else solid, `.` air in the building, `,` air in another and a space any air outside.
    pub fn cuts(&self, key: u64, [x, y, z]: [i32; 3], inward: [f64; 2]) -> [Vec<String>; 2] {
        let show = |x: i32, y: i32, z: i32| {
            let c = column(&self.0, x, z, 1);
            match (kind_outside_tunnels(&c, x, y, z, 1), &c.what) {
                (0, What::In(_, _, roof, _)) if y > roof.roof => ' ',
                (0, What::In(b, ..)) if crate::houses::record::key(b.low, b.high) == key => '.',
                (0, What::In(..)) => ',',
                (0, _) => ' ',
                (k, _) if material(k) == GLASS => 'g',
                _ => '#',
            }
        };
        let row = (z - 20..=z + 20).map(|c| (x - 30..=x + 30).map(|a| show(a, y, c)).collect()).collect();
        let along = |d: i32| {
            let at = |v: i32, n: f64| (f64::from(v) + 0.5 + n * f64::from(d)).floor() as i32;
            [at(x, inward[0]), at(z, inward[1])]
        };
        let side = (y - 16..=y + 16).rev().map(|h| (-20..=30).map(&along).map(|[a, c]| show(a, h, c)).collect()).collect();
        [row, side]
    }
}

/// The unit vector into the building from side `side` of a ring list. The first ring is the outer one.
fn inward(verts: &[[i32; 3]], side: usize) -> [f64; 2] {
    let ends = |i: usize| verts[i][2] & 4 != 0 || i + 1 == verts.len();
    let start = (0..side).rev().find(|&i| ends(i)).map_or(0, |i| i + 1);
    let end = (side..verts.len()).find(|&i| ends(i)).unwrap_or(side);
    let next = |i: usize| if i == end { start } else { i + 1 };
    let point = |i: usize| [0, 1].map(|k| f64::from(verts[i][k]));
    let area: f64 = (start..=end).map(|i| (point(i), point(next(i)))).map(|([x, z], [a, c])| x * c - z * a).sum();
    let turn = if start == 0 { area.signum() } else { -area.signum() };
    let ([x, z], [a, c]) = (point(side), point(next(side)));
    let long = (a - x).hypot(c - z);
    if long == 0.0 { [0.0; 2] } else { [-(c - z) / long * turn, (a - x) / long * turn] }
}

/// The first row of a column that a measured crown keeps from the rooms: the foot of the upper wall it stands in, or the
/// lid beside a step or under a slope. All of it from there to the roof is shell. No row where there is no crown.
pub(super) fn crown_shell(b: &Building, roof: &RoofColumn) -> i32 {
    if b.crown().is_some() { roof.lid.min(roof.step_below.saturating_add(1)) } else { i32::MAX }
}

struct Ring {
    foot: i32,
    top: i32,
    verts: Vec<[i32; 3]>,
    lengths: Vec<f32>,
}

/// The measured setbacks above the podium, each over its own rows. A crown has no rings and answers by `crown_shell`.
fn setbacks(b: &Building) -> Vec<Ring> {
    let Some(tower) = b.tower() else { return Vec::new() };
    let tiers = &tower.source.tiers;
    tiers
        .iter()
        .filter_map(|t| {
            let foot = tiers[t.parent?].top;
            let verts: Vec<_> = t.ring.iter().map(|&[x, z]| [x, z, 3]).collect();
            let lengths = wall_lengths(&verts).collect();
            Some(Ring { foot, top: t.top, verts, lengths })
        })
        .collect()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Owner {
    Mine,
    Beside,
    Next,
    Open,
    Missing,
}

#[derive(Clone, Copy)]
struct Lot {
    owner: Owner,
    /// The last solid row, or the most a wall beside it can rise to.
    roof: i32,
    /// Read every row here: it is in the wall, or next to it.
    wall: bool,
    /// From this row up it is the shell of a crown.
    shell: i32,
}

/// The rows read of one column.
#[derive(Clone, Copy)]
struct Strip {
    x: i32,
    z: i32,
    lo: i32,
    hi: i32,
    first: usize,
}

struct Shell {
    low: [i32; 2],
    wide: [i32; 2],
    rows: [i32; 2],
    lots: Vec<Lot>,
    /// One more than the strip's number, or 0.
    strip: Vec<u32>,
    strips: Vec<Strip>,
    is: Vec<Is>,
    marks: Vec<u8>,
}

const AROUND: [[i32; 3]; 6] = [[-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1], [0, -1, 0], [0, 1, 0]];

impl Shell {
    fn index(&self, x: i32, z: i32) -> Option<usize> {
        let [i, j] = [x - self.low[0], z - self.low[1]];
        ((0..self.wide[0]).contains(&i) && (0..self.wide[1]).contains(&j)).then(|| j as usize * self.wide[0] as usize + i as usize)
    }

    fn cell(&self, [x, y, z]: [i32; 3]) -> Option<usize> {
        let n = self.strip[self.index(x, z)?];
        let s = self.strips[(n as usize).checked_sub(1)?];
        (s.lo..=s.hi).contains(&y).then(|| s.first + (y - s.lo) as usize)
    }

    fn what(&self, at: [i32; 3]) -> Is {
        if let Some(i) = self.cell(at) {
            return self.is[i];
        }
        let Some(lot) = self.index(at[0], at[2]).map(|i| self.lots[i]) else { return Is::Open };
        match lot.owner {
            Owner::Missing => Is::Shell,
            _ if at[1] > lot.roof => Is::Open,
            Owner::Mine => Is::Unread,
            _ => Is::Shell,
        }
    }

    /// Spread a mark from cells that already have it, through air that `through` lets by.
    fn spread(&mut self, mut next: Vec<[i32; 3]>, mark: u8, through: impl Fn(Is, u8) -> bool) {
        while let Some(at) = next.pop() {
            for d in AROUND {
                let to = [0, 1, 2].map(|i| at[i] + d[i]);
                if let Some(i) = self.cell(to)
                    && self.marks[i] & mark == 0
                    && through(self.is[i], self.marks[i])
                {
                    self.marks[i] |= mark;
                    next.push(to);
                }
            }
        }
    }

    fn cells(&self) -> impl Iterator<Item = ([i32; 3], usize)> + '_ {
        self.strips.iter().flat_map(|s| (s.lo..=s.hi).map(move |y| ([s.x, y, s.z], s.first + (y - s.lo) as usize)))
    }

    /// Whether the outside is on the other side of any face of a cell.
    fn meets(&self, at: [i32; 3], test: impl Fn(Is, u8) -> bool) -> Option<[i32; 3]> {
        AROUND.into_iter().map(|d| [0, 1, 2].map(|i| at[i] + d[i])).find(|&to| {
            // Past the last row in play there is only the ceiling, never the sky.
            (self.rows[0]..=self.rows[1]).contains(&to[1]) && test(self.what(to), self.cell(to).map_or(0, |i| self.marks[i]))
        })
    }

    /// The shortest way through the air from a leak to a room and to the outside: its tightest cell, and the first cell
    /// past the end of it.
    fn way_out(&self, leak: &[[i32; 3]]) -> ([i32; 3], [i32; 3]) {
        let step = |at: [i32; 3], d: [i32; 3]| [0, 1, 2].map(|i| at[i] + d[i]);
        let walk = |ends: &dyn Fn([i32; 3]) -> Option<[i32; 3]>| {
            let mut from = HashMap::new();
            let mut next: VecDeque<_> = leak.iter().copied().collect();
            from.extend(leak.iter().map(|&at| (at, at)));
            while let Some(at) = next.pop_front() {
                if let Some(end) = ends(at) {
                    let mut way = vec![at];
                    while from[way.last().unwrap()] != *way.last().unwrap() {
                        way.push(from[way.last().unwrap()]);
                    }
                    return (way, Some(end));
                }
                for to in AROUND.map(|d| step(at, d)) {
                    if matches!(self.what(to), Is::Recess | Is::Beside) && !from.contains_key(&to) {
                        from.insert(to, at);
                        next.push_back(to);
                    }
                }
            }
            (Vec::new(), None)
        };
        let (mut way, _) = walk(&|at| (self.what(at) == Is::Room).then_some(at).or_else(|| self.meets(at, |is, _| is == Is::Room)));
        let (out, past) = walk(&|at| self.meets(at, |is, _| matches!(is, Is::Open | Is::Next)));
        way.extend(out);
        let room = |at: [i32; 3]| {
            let near = |d: i32| [d % 3 - 1, d / 3 % 3 - 1, d / 9 - 1];
            (0..27).filter(|&d| !matches!(self.what(step(at, near(d))), Is::Glass | Is::Planned | Is::Unplanned | Is::Shell)).count()
        };
        let tightest = way.into_iter().min_by_key(|&at| (room(at), at)).unwrap_or(leak[0]);
        (tightest, past.unwrap_or(leak[0]))
    }

    /// Sets of cells joined within `gap` of each other, in a stable order.
    fn groups(&self, of: &[[i32; 3]], gap: i32) -> Vec<Vec<[i32; 3]>> {
        let mut open = vec![false; self.is.len()];
        for &at in of {
            open[self.cell(at).unwrap()] = true;
        }
        let mut groups = Vec::new();
        for &at in of {
            if !std::mem::take(&mut open[self.cell(at).unwrap()]) {
                continue;
            }
            let mut group = vec![at];
            let mut n = 0;
            while let Some(&[x, y, z]) = group.get(n) {
                n += 1;
                for k in z - gap..=z + gap {
                    for i in x - gap..=x + gap {
                        for j in y - gap..=y + gap {
                            if let Some(c) = self.cell([i, j, k])
                                && std::mem::take(&mut open[c])
                            {
                                group.push([i, j, k]);
                            }
                        }
                    }
                }
            }
            group.sort_unstable();
            groups.push(group);
        }
        groups
    }
}

pub(super) fn survey_with(packs: &[Pack], key: u64, read: impl Fn(&Column, i32, i32, i32) -> Kind) -> Result<Survey, &'static str> {
    let same = |b: &Building| crate::houses::record::key(b.low, b.high) == key;
    let mut copies: Vec<(&Pack, &Building)> = Vec::new();
    for p in packs {
        let mut rows = p.buildings.iter().filter(|b| same(b));
        if let Some(b) = rows.next() {
            if rows.next().is_some() {
                return Err("duplicate-key");
            }
            copies.push((p, b));
        }
    }
    let &(home, b) = copies.first().ok_or("missing")?;
    if copies.iter().any(|(_, b)| !b.stands() || !b.has_rooms()) {
        return Err("unfitted");
    }
    if copies.iter().any(|(_, b)| b.over_tunnel()) {
        return Err("tunnel");
    }
    if copies.iter().any(|(_, o)| layout(o) != layout(b)) {
        return Err("copy-layout");
    }
    let plan = &b.rooms().unwrap().plan;
    let (floor, top) = (plan.floor_y(0).unwrap(), plan.top_floor());
    let rows = [floor + 1, (floor + 1..).find(|&y| !plan.occupied_at(y)).unwrap() - 1];
    let rings = setbacks(b);
    let mut out = Survey {
        floors: top + 1,
        glass_walls: material(b.wall) == GLASS || b.traits.effective_base_kind().is_some_and(|k| material(k) == GLASS),
        ..Default::default()
    };

    // Who has each column, and how high.
    let low = b.low.map(|v| v - OUT - 1);
    let wide = [0, 1].map(|i| b.high[i] - b.low[i] + 2 * OUT + 3);
    let mut shell = Shell { low, wide, rows, lots: Vec::new(), strip: Vec::new(), strips: Vec::new(), is: Vec::new(), marks: Vec::new() };
    for z in low[1]..low[1] + wide[1] {
        for x in low[0]..low[0] + wide[0] {
            let lot = |owner, roof, wall| Lot { owner, roof, wall, shell: i32::MAX };
            let held = pick(packs, x, z, 1).is_some();
            let c = column(packs, x, z, 1);
            shell.lots.push(match &c.what {
                _ if !held => lot(Owner::Missing, i32::MAX, false),
                What::In(o, face, roof, false) if same(o) => {
                    let upper = |r: &Ring| rows[1] > r.foot && Pack::ring_probe(&r.verts, &r.lengths, 0, x, z).far < WALL + 1.0;
                    let deep = if face.looks >> 24 & 8 != 0 { PORCH } else { WALL } + 1.5;
                    let shell = crown_shell(o, roof);
                    Lot { shell, ..lot(Owner::Mine, roof.roof, face.far < deep || rings.iter().any(upper)) }
                }
                What::By(o, face, roof, ..) if same(o) && face.far < REACH => lot(Owner::Beside, roof + 8, true),
                What::In(_, _, roof, _) => lot(Owner::Next, roof.roof, false),
                What::Mass(roof, ..) => lot(Owner::Next, *roof, false),
                _ => lot(Owner::Open, c.g + c.kerb, false),
            });
        }
    }

    // The rows to read of each: all of them in the wall, and elsewhere only where the roof next to it is lower. A crown
    // tells its own shell. There the last row of a room under it and beside it is read too, or a leak would end in cells
    // nobody looked at.
    shell.strip = vec![0; shell.lots.len()];
    for z in low[1] + 1..low[1] + wide[1] - 1 {
        for x in low[0] + 1..low[0] + wide[0] - 1 {
            let i = shell.index(x, z).unwrap();
            let lot = shell.lots[i];
            let beside = [[x - 1, z], [x + 1, z], [x, z - 1], [x, z + 1]].map(|[a, c]| shell.lots[shell.index(a, c).unwrap()]);
            let hi = lot.roof.min(rows[1]);
            let lo = match lot.owner {
                Owner::Missing => {
                    out.missing += usize::from(beside.iter().any(|l| l.owner == Owner::Mine));
                    continue;
                }
                Owner::Mine if lot.wall || beside.iter().any(|l| l.owner != Owner::Mine) => rows[0],
                Owner::Mine => {
                    let low = beside.iter().map(|l| l.roof).min().unwrap();
                    let step = if low < lot.roof - 1 { low + 1 } else { i32::MAX };
                    let shell = beside.iter().fold(lot.shell, |s, l| s.min(l.shell));
                    rows[0].max(step.min(shell - 1))
                }
                Owner::Beside => rows[0],
                _ if beside.iter().any(|l| l.owner == Owner::Mine) => rows[0],
                _ => continue,
            };
            if lo > hi {
                continue;
            }
            shell.strips.push(Strip { x, z, lo, hi, first: 0 });
            shell.strip[i] = shell.strips.len() as u32;
        }
    }

    // What one cell is, by the world and by the plan.
    let classify = |c: &Column, [x, y, z]: [i32; 3]| {
        let k = read(c, x, y, z);
        // Leaves can hang in front of a window. They are neither its wall nor its back.
        let air = k == 0 || material(k) == LEAVES;
        match &c.what {
            What::In(o, face, roof, false) if same(o) => {
                let Rooms { plan, door } = o.rooms().unwrap();
                let tower = o.tower().filter(|t| y > t.source.tiers[0].top);
                let crown = y >= crown_shell(o, roof);
                let upper = tower.is_some() || crown;
                // The wall of a setback is the tower's or the crown's own answer. Its plan is asked as deep in a room.
                let wall = match tower {
                    Some(t) => t.surface(o, roof.stack, x, y, z, 1, roof.roof).is_some(),
                    None => crown || face.far < WALL,
                };
                let planned = plan.cell(x, y, z, 1, if wall && !upper { face.far } else { f32::MAX });
                let way = wall && !upper && (planned == Some(0) || door.cell(face, x, y, z, 1, roof.street) == Some(0));
                let porch = face.looks >> 24 & 8 != 0 && face.far < PORCH && !upper;
                match (air, wall) {
                    (true, true) if way => Is::Door,
                    (true, false) if !porch && planned == Some(0) => Is::Room,
                    (true, _) => Is::Recess,
                    _ if material(k) == GLASS => Is::Glass,
                    (_, true) => Is::Shell,
                    _ if planned == Some(0) => Is::Unplanned,
                    _ if planned.is_some() => Is::Planned,
                    _ => Is::Shell,
                }
            }
            What::By(o, ..) if same(o) => if air { Is::Beside } else if material(k) == GLASS { Is::Glass } else { Is::Shell },
            What::In(..) | What::Mass(..) => if air { Is::Next } else { Is::Shell },
            _ => if air { Is::Open } else { Is::Shell },
        }
    };
    let mut first = 0;
    let mut landmarks = Vec::new();
    for n in 0..shell.strips.len() {
        shell.strips[n].first = first;
        let s = shell.strips[n];
        first += (s.hi - s.lo + 1) as usize;
        let c = column(packs, s.x, s.z, 1);
        if c.hero_n > 0 {
            landmarks.push([s.x, s.lo, s.z]);
        }
        for y in s.lo..=s.hi {
            shell.is.push(classify(&c, [s.x, y, s.z]));
        }
    }
    shell.marks = vec![0; shell.is.len()];
    (out.columns, out.cells, out.landmarks) = (shell.strips.len(), shell.is.len(), landmarks.len());

    let floor_at = |y: i32| (0..=top).rev().find(|&n| plan.floor_y(n).unwrap() <= y).unwrap_or(0);
    let survey_side = |x: i32, z: i32| {
        let (p, b) = pick(packs, x, z, 1).and_then(|p| Some((p, p.buildings.iter().find(|b| same(b))?))).unwrap_or((home, b));
        let (own, face) = (&p.verts[b.first..b.first + b.count], p.probe(b, x, z));
        let side = face.side as usize - b.first;
        Way { inward: inward(own, side), ring: own[..side].iter().filter(|v| v[2] & 4 != 0).count(), round: face.round as i32 }
    };
    // The way in through the exact wall a cell belongs to: the survey's side, a setback's side, a crown's front, or the
    // drop beside it. The shell beside a crown's lower steps is three cells thick, so the drop can be that far.
    let way_in = |shell: &Shell, [x, y, z]: [i32; 3]| {
        let lot = shell.index(x, z).map(|i| shell.lots[i]);
        if lot.is_some_and(|l| l.owner == Owner::Mine) {
            let near = rings
                .iter()
                .enumerate()
                .filter(|(_, r)| r.foot < y && y <= r.top)
                .map(|(n, r)| (Pack::ring_probe(&r.verts, &r.lengths, 0, x, z), n))
                .filter(|(p, _)| p.inside)
                .min_by(|(a, _), (c, _)| a.far.total_cmp(&c.far));
            if let Some((p, n)) = near {
                return Way { inward: inward(&rings[n].verts, p.side as usize), ring: TIERS + n, round: p.round as i32 };
            }
            let far = home.probe(b, x, z).far;
            // The nearer wall is the one that shows, as in play.
            if let Some(crown) = b.crown()
                && let Some(face) = crown.face(x, z, 1, b.storey).filter(|f| f.far < far && y > f.foot)
            {
                return Way { inward: crown.inward(&face), ring: CROWNS + face.side as usize, round: face.along as i32 };
            }
            if far >= WALL {
                let reach = if b.crown().is_some() { WALL as i32 } else { 1 };
                for off in 1..=reach {
                    let mut sum = [0.0; 2];
                    for [i, _, k] in &AROUND[..4] {
                        if shell.what([x + i * off, y, z + k * off]) == Is::Open {
                            sum = [sum[0] - f64::from(*i), sum[1] - f64::from(*k)];
                        }
                    }
                    let long = sum[0].hypot(sum[1]);
                    if long > 0.0 {
                        let (facing, round) = if sum[0].abs() > sum[1].abs() { (usize::from(sum[0] > 0.0), z) } else { (2 + usize::from(sum[1] > 0.0), x) };
                        return Way { inward: sum.map(|v| v / long), ring: DROPS + facing, round };
                    }
                }
            }
        }
        survey_side(x, z)
    };
    // Whether a cell looks along the inside of another wall instead of into the building.
    let corner = |[x, _, z]: [i32; 3], way: &Way| {
        let n = way.inward;
        let [x, z] = [(x, n[0]), (z, n[1])].map(|(v, n)| (f64::from(v) + 0.5 + n * f64::from(DEPTH)).floor() as i32);
        let (p, next) = if way.ring >= DROPS {
            return false;
        } else if way.ring >= TIERS {
            let r = &rings[way.ring - TIERS];
            let p = Pack::ring_probe(&r.verts, &r.lengths, 0, x, z);
            (p, inward(&r.verts, p.side as usize))
        } else {
            let p = home.probe(b, x, z);
            (p, inward(&home.verts[b.first..b.first + b.count], p.side as usize - b.first))
        };
        p.inside && p.far < WALL && (n[0] * next[0] + n[1] * next[1]).abs() < 0.5
    };
    let finding = |shell: &Shell, fault, what, cells: &[[i32; 3]]| {
        let at = cells[cells.len() / 2];
        Finding {
            fault,
            what,
            floor: floor_at(at[1]),
            cells: cells.len(),
            low: [0, 1, 2].map(|i| cells.iter().map(|c| c[i]).min().unwrap()),
            high: [0, 1, 2].map(|i| cells.iter().map(|c| c[i]).max().unwrap()),
            at,
            inward: way_in(shell, at).inward,
        }
    };

    // The outside reaches into the recesses of the windows and the porches. The rooms reach into the bays. Where both
    // reach the same air of a wall, or the outside touches a room, the wall is open.
    let mut from = Vec::new();
    for (at, i) in shell.cells().collect::<Vec<_>>() {
        if matches!(shell.is[i], Is::Beside | Is::Recess) && shell.meets(at, |is, _| is == Is::Open).is_some() {
            shell.marks[i] |= OUTSIDE;
            from.push(at);
        }
    }
    shell.spread(from, OUTSIDE, |is, _| matches!(is, Is::Beside | Is::Recess));
    let rooms: Vec<_> = shell.cells().filter(|&(_, i)| shell.is[i] == Is::Room).map(|(at, _)| at).collect();
    shell.spread(rooms, IN, |is, marks| is == Is::Recess || is == Is::Beside && marks & OUTSIDE == 0);
    // A bay can stand over the edge of the last tile. The tile past it is only missed where the bay reaches it: other
    // ground near the wall can end there.
    let bay = |x: i32, z: i32| {
        let Some(s) = shell.index(x, z).and_then(|i| (shell.strip[i] as usize).checked_sub(1)).map(|n| shell.strips[n]) else { return false };
        let of = s.first..s.first + (s.hi - s.lo + 1) as usize;
        if of.clone().any(|i| shell.is[i] == Is::Glass || shell.is[i] == Is::Beside && shell.marks[i] & IN != 0) {
            return true;
        }
        let c = column(packs, x, z, 1);
        if !matches!(c.what, What::By(.., None)) || c.hero_n > 0 || !c.fixtures.is_empty() || !c.bridges.is_empty() {
            return false;
        }
        let bare = (c.g + c.kerb + 1 - s.lo).clamp(0, s.hi - s.lo + 1) as usize;
        shell.is[of][bare..].split(|&is| is != Is::Shell).any(|run| run.len() >= BAY)
    };
    for z in low[1] + 1..low[1] + wide[1] - 1 {
        for x in low[0] + 1..low[0] + wide[0] - 1 {
            if shell.lots[shell.index(x, z).unwrap()].owner != Owner::Missing {
                continue;
            }
            let beside = [[x - 1, z], [x + 1, z], [x, z - 1], [x, z + 1]].map(|[a, c]| (a, c, shell.lots[shell.index(a, c).unwrap()].owner));
            // Those beside the wall itself are counted already.
            out.missing += usize::from(
                beside.iter().all(|l| l.2 != Owner::Mine) && beside.iter().any(|&(a, c, owner)| owner == Owner::Beside && bay(a, c)),
            );
        }
    }
    // A leak can fill a whole porch. Let both sides walk into it at one pace and report where they meet.
    let outer = |is: Is, marks: u8| is == Is::Open || is == Is::Beside && marks & OUTSIDE != 0;
    let mut met = vec![0u8; shell.is.len()];
    let mut next = VecDeque::new();
    let mut holes = Vec::new();
    for (at, i) in shell.cells() {
        let next_door = || shell.meets(at, |is, _| is == Is::Next).is_some();
        let both = shell.marks[i] == IN | OUTSIDE;
        match shell.is[i] {
            Is::Room if next_door() || shell.meets(at, outer).is_some() => holes.push(at),
            Is::Recess if both && shell.meets(at, outer).is_some() => {
                met[i] = OUTSIDE;
                next.push_back(at);
            }
            Is::Recess if both && shell.meets(at, |is, _| is == Is::Room).is_some() => {
                met[i] = IN;
                next.push_back(at);
            }
            Is::Recess if !both && shell.marks[i] == IN && next_door() => holes.push(at),
            _ => (),
        }
    }
    while let Some(at) = next.pop_front() {
        let side = met[shell.cell(at).unwrap()];
        for d in AROUND {
            let to = [0, 1, 2].map(|i| at[i] + d[i]);
            if let Some(i) = shell.cell(to)
                && shell.is[i] == Is::Recess
                && met[i] == 0
            {
                met[i] = side;
                next.push_back(to);
            }
        }
    }
    let inner = |to: [i32; 3]| shell.cell(to).is_some_and(|i| met[i] == IN || shell.is[i] == Is::Room);
    holes.extend(shell.cells().filter(|&(at, i)| met[i] == OUTSIDE && AROUND.iter().any(|d| inner([0, 1, 2].map(|i| at[i] + d[i])))).map(|(at, _)| at));
    holes.sort_unstable();
    for group in shell.groups(&holes, 1) {
        let (at, past) = shell.way_out(&group);
        let what = match shell.index(past[0], past[2]).map(|i| shell.lots[i].owner) {
            Some(Owner::Mine) => "roof",
            Some(Owner::Next) => "neighbour",
            _ => "street",
        };
        out.findings.push(Finding { at, inward: way_in(&shell, at).inward, ..finding(&shell, Fault::Hole, what, &group) });
    }

    // Cells deeper in the building than the shell, read where a line or a person goes.
    let deep = RefCell::new(HashMap::new());
    let resolve = |to: [i32; 3]| match shell.what(to) {
        Is::Unread => classify(deep.borrow_mut().entry([to[0], to[2]]).or_insert_with(|| column(packs, to[0], to[2], 1)), to),
        is => is,
    };
    let owner = |x: i32, z: i32| shell.index(x, z).map_or(Owner::Open, |i| shell.lots[i].owner);

    // Take somebody through the door, from the street side of the wall to the room behind all of it.
    let (side, [door_x, door_z]) = plan.entrance();
    let verts = &home.verts[b.first..b.first + b.count];
    // Even identical plans must agree on whether their wall needs a walk across the yard.
    let yard = |p: &Pack, b: &Building| {
        let outer = p.verts[b.first..b.first + b.count].split_inclusive(|v| v[2] & 4 != 0).next().ok_or("missing wall")?;
        Ok::<_, &'static str>(plan::other_side(outer, side))
    };
    out.yard = yard(home, b)?;
    for &(p, other) in &copies[1..] {
        if yard(p, other)? != out.yard {
            return Err("copy-door");
        }
    }
    let n = inward(verts, side);
    let near = |x: i32, z: i32| {
        let [i, k] = [f64::from(x - door_x), f64::from(z - door_z)];
        (i * n[1] - k * n[0]).abs() <= 9.0 && (-9.0..=22.0).contains(&(i * n[0] + k * n[1]))
    };
    let around: Vec<[i32; 2]> = (door_z - 24..=door_z + 24)
        .flat_map(|z| (door_x - 24..=door_x + 24).map(move |x| [x, z]))
        .filter(|&[x, z]| near(x, z))
        .collect();
    let stands = |[x, y, z]: [i32; 3], on: &dyn Fn([i32; 3], Is) -> bool| {
        (-PERSON..=PERSON)
            .flat_map(|k| (-PERSON..=PERSON).map(move |i| [i, k]))
            .filter(|[i, k]| i * i + k * k <= PERSON * PERSON)
            .all(|[i, k]| (y..y + TALL).map(|y| [x + i, y, z + k]).all(|to| on(to, resolve(to))))
    };
    let street = |to: [i32; 3], is: Is| {
        owner(to[0], to[2]) != Owner::Mine && (is == Is::Open || shell.cell(to).is_some_and(|i| shell.marks[i] & OUTSIDE != 0))
    };
    let air = |_: [i32; 3], is: Is| matches!(is, Is::Open | Is::Beside | Is::Recess | Is::Door | Is::Room);
    let feet = floor + 1..=floor + 1 + STEP;
    let mut next: Vec<[i32; 3]> =
        around.iter().flat_map(|&[x, z]| feet.clone().map(move |y| [x, y, z])).filter(|&at| stands(at, &street)).collect();
    let mut tried: HashSet<[i32; 3]> = next.iter().copied().collect();
    let mut enters = false;
    while let Some(at) = next.pop() {
        if stands(at, &|_, is| is == Is::Room) {
            enters = true;
            break;
        }
        for d in AROUND {
            let to = [0, 1, 2].map(|i| at[i] + d[i]);
            if near(to[0], to[2]) && feet.contains(&to[1]) && !tried.contains(&to) && stands(to, &air) {
                tried.insert(to);
                next.push(to);
            }
        }
    }
    let sill = [[door_x, floor + 1, door_z]];
    if !enters {
        let open: Vec<_> = shell.cells().filter(|&(_, i)| shell.is[i] == Is::Door).map(|(at, _)| at).collect();
        let (cells, what) = if open.is_empty() { (&sill[..], "wall") } else { (&open[..], "narrow") };
        if around.iter().any(|&[x, z]| owner(x, z) == Owner::Missing) {
            out.reviews.push(finding(&shell, Fault::Review, "unresolved", cells));
        } else {
            out.findings.push(finding(&shell, Fault::Shut, what, cells));
        }
    }

    // Follow each piece of glass straight in from its outer face.
    let line = |at: [i32; 3], n: [f64; 2]| {
        let mut room = 0;
        // How deep the building itself is on the line, at this row. A wall that ends it is its far side, not a wall in
        // a room.
        let mut built = 0;
        let mut last = at;
        let mut hit = None;
        for step in 1..=(LINE * 2.0) as i32 {
            let d = f64::from(step) * 0.5;
            let to = [(f64::from(at[0]) + 0.5 + n[0] * d).floor() as i32, at[1], (f64::from(at[2]) + 0.5 + n[1] * d).floor() as i32];
            if to == last {
                room += i32::from(room > 0);
                continue;
            }
            last = to;
            // Past the last tile, only the outline says whether the building goes on.
            if owner(to[0], to[2]) == Owner::Missing && (built == 0 || home.probe(b, to[0], to[2]).inside) {
                return hit.map_or(Is::Unresolved, |(behind, _)| behind);
            }
            match shell.index(to[0], to[2]).map(|i| shell.lots[i]) {
                Some(l) if l.owner == Owner::Mine && at[1] <= l.roof => built += 1,
                _ if built > 0 => return Is::Open,
                _ => (),
            }
            if let Some((behind, at)) = hit {
                if built > at + WALL as i32 {
                    return behind;
                }
                continue;
            }
            match resolve(to) {
                Is::Room | Is::Door => room += 1,
                Is::Glass | Is::Recess | Is::Beside => (),
                behind => hit = Some((behind, built)),
            }
            if room >= 2 * DEPTH {
                break;
            }
        }
        hit.map_or(if room > 0 { Is::Room } else { Is::Open }, |(behind, _)| behind)
    };
    let glass: Vec<_> = shell.cells().filter(|&(_, i)| shell.is[i] == Is::Glass).map(|(at, _)| at).collect();
    let porch = |&[x, y, z]: &[i32; 3]| {
        let (_, face) = pick(packs, x, z, 1).and_then(|p| p.building_idx(x, z))?;
        let upper = y >= shell.lots[shell.index(x, z)?].shell;
        Some(face.inside && face.far >= WALL && face.looks >> 24 & 8 != 0 && !upper)
    };
    let mut storeys = vec![Tally::default(); out.floors as usize];
    for group in shell.groups(&glass, JOIN) {
        let (mut seen, mut unknown) = (false, false);
        let mut looks = Vec::new();
        for &at in &group {
            let way = way_in(&shell, at);
            let n = way.inward;
            let out = [(f64::from(at[0]) + 0.5 - n[0]).floor() as i32, at[1], (f64::from(at[2]) + 0.5 - n[1]).floor() as i32];
            let before = shell.what(out);
            if before == Is::Glass {
                continue;
            }
            seen |= before == Is::Open || shell.cell(out).is_some_and(|i| shell.marks[i] & OUTSIDE != 0);
            unknown |= owner(out[0], out[2]) == Owner::Missing;
            let behind = line(at, n);
            looks.push(Look { at, behind, ring: way.ring, round: way.round, corner: behind != Is::Room && corner(at, &way) });
        }
        if !seen || looks.len() < LEAST_PANE {
            out.skipped += 1;
            if unknown && looks.len() >= LEAST_PANE {
                out.reviews.push(finding(&shell, Fault::Review, "unresolved", &group));
            }
            continue;
        }
        out.panes += 1;
        for l in looks.iter().filter(|l| !l.corner) {
            storeys[floor_at(l.at[1]) as usize].join(&Tally::of([l.behind].into_iter()));
        }
        let all = Tally::of(looks.iter().map(|l| l.behind));
        let whole = all.judge();
        let parts = stretches(&looks, floor_at);
        let blind = whole == Some(View::Blind) || parts.iter().any(|p| p.0 == View::Blind);
        match whole {
            Some(View::Planned) => out.planned += usize::from(!blind),
            Some(View::Blind | View::Unresolved) => (),
            _ => out.clear += usize::from(!blind),
        }
        out.partly += usize::from(all.clear > 0 && (whole == Some(View::Partly) || !parts.is_empty()));
        let mut report = |view: View, tally: Tally, cells: &[[i32; 3]]| {
            let what = tally.what(view, cells.iter().all(|at| porch(at) == Some(true)));
            if view == View::Blind {
                out.findings.push(finding(&shell, Fault::Blind, what, cells));
            } else {
                out.reviews.push(finding(&shell, Fault::Review, what, cells));
            }
        };
        let floors = group.iter().map(|at| floor_at(at[1]));
        let level = floors.clone().min() == floors.max();
        match whole {
            Some(View::Blind) if level || parts.is_empty() => report(View::Blind, all, &group),
            // Too narrow or too small for a stretch, so a post or the end of a partition can do this.
            Some(View::Planned) if parts.is_empty() => (),
            Some(View::Partly) if parts.is_empty() && all.all < ENOUGH => (),
            Some(view) if parts.is_empty() => report(view, all, &group),
            _ => {
                for (view, of) in parts {
                    let mut cells: Vec<_> = of.iter().map(|&n| looks[n].at).collect();
                    cells.sort_unstable();
                    report(view, Tally::of(of.iter().map(|&n| looks[n].behind)), &cells);
                }
            }
        }
    }

    // Every upper floor behind walls of glass has to have a view. One without any glass has no pane to be blind.
    if out.glass_walls {
        for n in 1..=top {
            let t = storeys[n as usize];
            let told = |f: &Finding| f.floor == n && matches!(f.fault, Fault::Blind | Fault::Review);
            if t.clear > 0 && t.shows(t.clear) || out.findings.iter().chain(&out.reviews).any(told) {
                continue;
            }
            let solid = |at: [i32; 3], i: usize| {
                floor_at(at[1]) == n && matches!(shell.is[i], Is::Glass | Is::Shell) && owner(at[0], at[2]) == Owner::Mine
            };
            let mut cells: Vec<_> = shell.cells().filter(|&(at, i)| solid(at, i)).map(|(at, _)| at).collect();
            cells.sort_unstable();
            let cells = if cells.is_empty() { vec![[door_x, plan.floor_y(n).unwrap() + 1, door_z]] } else { cells };
            out.reviews.push(finding(&shell, Fault::Review, "storey", &cells));
        }
    }
    if out.panes == 0 {
        out.reviews.push(finding(&shell, Fault::Review, "windowless", &sill));
    }
    if !landmarks.is_empty() {
        out.reviews.push(finding(&shell, Fault::Review, "landmark", &landmarks));
    }
    out.findings.sort_by_key(|f| (f.fault, f.low, f.high));
    out.reviews.sort_by_key(|f| (f.what, f.low, f.high));
    Ok(out)
}

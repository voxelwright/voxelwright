//! Offline check of the outer walls of buildings with floor plans (#2580). It asks the game's own columns for their
//! cells and compares them with the plan. There is no second model of a wall here, so what it reports is in the world.
//!
//! Two faults matter. A room must not be open to the street, to a lower roof or to the building next door except at its
//! door. And a pane has to have the room behind it, not a wall. Only the shell is read: the wall, what projects from it
//! and the upper part of each drop in the roof, on every row the plan occupies. Rooms deeper in are never written out.

use super::admission::{self, SurveyTile};
use super::envelope::Rooms;
use super::*;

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
}

const IN: u8 = 1;
const OUTSIDE: u8 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Fault {
    /// Air runs from a room to the outside, and not by the door.
    Hole,
    /// No part of a pane has a room behind it.
    Blind,
    /// The plan's door is solid.
    Shut,
}

/// One connected fault. Boxes are in absolute decimetres, both ends included.
#[derive(Clone, Debug, PartialEq)]
pub struct Finding {
    pub fault: Fault,
    /// Past a hole: `street`, `roof`, or `neighbour` for the next building and the air over it. Behind a pane: `wall`,
    /// `unplanned` for one where the plan has a room, `porch` for the back of an old entry, or `outside` where the
    /// building ends before there is depth for a room.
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
    pub floors: i32,
    /// Columns and cells of the shell.
    pub columns: usize,
    pub cells: usize,
    /// Columns no tile holds, and columns with a landmark in them.
    pub missing: usize,
    pub landmarks: usize,
    /// Panes that face the outside, those with some room behind them, and those that face only planned walls or slabs.
    pub panes: usize,
    pub clear: usize,
    pub planned: usize,
    /// Panes with room behind less than half of the glass. A post or a corner does that too, so they are only counted.
    pub partly: usize,
    /// Panes too small to judge, or hidden behind something from outside.
    pub skipped: usize,
    /// The walls themselves are glass, so a pane cannot be told from the wall around it.
    pub glass_walls: bool,
    pub findings: Vec<Finding>,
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

    /// Err when there is no building with rooms to look at: `missing`, `tunnel`, or `unfitted` where a copy of the
    /// outline would stay closed in play.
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
            let mut from = std::collections::HashMap::new();
            let mut next: std::collections::VecDeque<_> = leak.iter().copied().collect();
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
    let copies: Vec<(&Pack, &Building)> =
        packs.iter().filter_map(|p| Some((p, p.buildings.iter().find(|b| same(b))?))).collect();
    let &(home, b) = copies.first().ok_or("missing")?;
    if copies.iter().any(|(_, b)| !b.stands() || !b.has_rooms()) {
        return Err("unfitted");
    }
    if b.over_tunnel() {
        return Err("tunnel");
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
    for n in 0..shell.strips.len() {
        shell.strips[n].first = first;
        let s = shell.strips[n];
        first += (s.hi - s.lo + 1) as usize;
        let c = column(packs, s.x, s.z, 1);
        out.landmarks += usize::from(c.hero_n > 0);
        for y in s.lo..=s.hi {
            shell.is.push(classify(&c, [s.x, y, s.z]));
        }
    }
    shell.marks = vec![0; shell.is.len()];
    (out.columns, out.cells) = (shell.strips.len(), shell.is.len());

    let floor_at = |y: i32| (0..=top).rev().find(|&n| plan.floor_y(n).unwrap() <= y).unwrap_or(0);
    let survey_side = |x: i32, z: i32| {
        let (p, b) = pick(packs, x, z, 1).and_then(|p| Some((p, p.buildings.iter().find(|b| same(b))?))).unwrap_or((home, b));
        inward(&p.verts[b.first..b.first + b.count], p.probe(b, x, z).side as usize - b.first)
    };
    // The way in through the exact wall a cell belongs to: the survey's side, a setback's side, a crown's front, or the
    // drop beside it. The shell beside a crown's lower steps is three cells thick, so the drop can be that far.
    let way_in = |shell: &Shell, [x, y, z]: [i32; 3]| {
        let lot = shell.index(x, z).map(|i| shell.lots[i]);
        if lot.is_some_and(|l| l.owner == Owner::Mine) {
            let near = rings
                .iter()
                .filter(|r| r.foot < y && y <= r.top)
                .map(|r| (Pack::ring_probe(&r.verts, &r.lengths, 0, x, z), r))
                .filter(|(p, _)| p.inside)
                .min_by(|(a, _), (c, _)| a.far.total_cmp(&c.far));
            if let Some((p, r)) = near {
                return inward(&r.verts, p.side as usize);
            }
            let far = home.probe(b, x, z).far;
            // The nearer wall is the one that shows, as in play.
            if let Some(crown) = b.crown()
                && let Some(face) = crown.face(x, z, 1, b.storey).filter(|f| f.far < far && y > f.foot)
            {
                return crown.inward(&face);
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
                        return sum.map(|v| v / long);
                    }
                }
            }
        }
        survey_side(x, z)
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
            inward: way_in(shell, at),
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
    // A leak can fill a whole porch. Let both sides walk into it at one pace and report where they meet.
    let outer = |is: Is, marks: u8| is == Is::Open || is == Is::Beside && marks & OUTSIDE != 0;
    let mut met = vec![0u8; shell.is.len()];
    let mut next = std::collections::VecDeque::new();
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
        out.findings.push(Finding { at, inward: way_in(&shell, at), ..finding(&shell, Fault::Hole, what, &group) });
    }
    if !shell.is.contains(&Is::Door) {
        let [x, z] = plan.entrance().1;
        out.findings.push(finding(&shell, Fault::Shut, "wall", &[[x, floor + 1, z]]));
    }

    // Follow each piece of glass straight in from its outer face.
    let mut deep = std::collections::HashMap::new();
    let mut line = |at: [i32; 3], n: [f64; 2]| {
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
            let is = match shell.what(to) {
                Is::Unread => classify(deep.entry([to[0], to[2]]).or_insert_with(|| column(packs, to[0], to[2], 1)), to),
                is => is,
            };
            match is {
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
    for group in shell.groups(&glass, 2) {
        let mut seen = false;
        let mut behind = Vec::new();
        for &at in &group {
            let n = way_in(&shell, at);
            let out = [(f64::from(at[0]) + 0.5 - n[0]).floor() as i32, at[1], (f64::from(at[2]) + 0.5 - n[1]).floor() as i32];
            let before = shell.what(out);
            if before == Is::Glass {
                continue;
            }
            seen |= before == Is::Open || shell.cell(out).is_some_and(|i| shell.marks[i] & OUTSIDE != 0);
            behind.push(line(at, n));
        }
        if !seen || behind.len() < LEAST_PANE {
            out.skipped += 1;
            continue;
        }
        out.panes += 1;
        let count = |is: Is| behind.iter().filter(|&&b| b == is).count();
        let (clear, planned, unplanned) = (count(Is::Room), count(Is::Planned), count(Is::Unplanned));
        if clear > 0 {
            out.clear += 1;
            out.partly += usize::from(2 * (clear + planned) < behind.len());
        } else if 2 * planned >= behind.len() {
            out.planned += 1;
        } else {
            let porch = |&[x, y, z]: &[i32; 3]| {
                let (_, face) = pick(packs, x, z, 1).and_then(|p| p.building_idx(x, z))?;
                let upper = y >= shell.lots[shell.index(x, z)?].shell;
                Some(face.inside && face.far >= WALL && face.looks >> 24 & 8 != 0 && !upper)
            };
            let what = if group.iter().all(|at| porch(at) == Some(true)) {
                "porch"
            } else if 2 * count(Is::Open) >= behind.len() {
                "outside"
            } else if 2 * unplanned >= behind.len() - planned {
                "unplanned"
            } else {
                "wall"
            };
            out.findings.push(finding(&shell, Fault::Blind, what, &group));
        }
    }
    out.findings.sort_by_key(|f| (f.fault, f.low, f.high));
    Ok(out)
}

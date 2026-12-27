//! Optional `CRN1` rules section (#2580): measured tower roofs as a few level or sloped planes with shared walls,
//! where `TWR1` can only stack level tiers. Little endian, absolute world decimetres in memory.
//!
//! ```text
//! 'CRN1'  u32 crowns, ascending by key
//! crown   u64 key   i16 base   u16 root corners   u16 crop west   u16 crop north   u16 crop width   u16 crop depth
//!         u8 planes   u16 sides   u16 chains
//!         root corner  u16 x - west | flags << 11   u16 z - north            as in `TWR1`
//!         plane        i16 height at the crop's middle   i16 rise along x, z  1/8192 dm a half decimetre
//!         side         u16 z   u8 plane                                      the plane along the crop's west edge from z on
//!         chain        u8 plane   u8 plane   u16 points   point u16 x, u16 z  half metres from the crop's corner
//! ```
//! The crop's west and north are in half metres before the key's own corner, rounded down. A chain's first plane lies
//! towards +x of a wall that runs towards +z. The nearest wall towards -x names a column's plane.
//!
//! A row carries its building's exact ordered outline and base, so a changed survey drops the crown rather than bends
//! it. Decoding proves that every wall parts the two planes it names, with none missing, open or crossing. Any unsound row
//! refuses its whole section, and the encoder refuses whatever the decoder would.

use super::building_rules::{Tier, Tower, encode_towers};
use super::detail::Probe;
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::mem::size_of_val;

const CROWNS: &[u8; 4] = b"CRN1";
const MAX_CROWNS: usize = 1024;
const MAX_ROOT: usize = 512;
const MAX_PLANES: usize = 64;
const MAX_CHAINS: usize = 1024;
/// Points in one crown. A wall's number has to fit 16 bits.
const MAX_POINTS: usize = 4096;
/// Work and memory for a whole section: outline corners, chain points and index entries.
const MAX_CORNERS: usize = 1 << 15;
const MAX_ALL_POINTS: usize = 1 << 16;
const MAX_ENTRIES: usize = 1 << 19;
const CROWN_BYTES: usize = 25;
/// Half metres round the outline, and along a whole crop.
const MARGIN: i32 = 16;
const LONGEST: i32 = 512;
/// How far a roof may rise above its base, and how steep it may be: two up for one along.
const RISE: i32 = 4096;
const STEEP: i32 = 8192;
/// A wall this much above the deck at its foot can hold a storey, if the building's own are no taller. Lower ones are
/// parapets, kerbs and plant.
const TALL: i32 = 24;
/// It also needs this much building behind it and open air before it, in decimetres.
const DEEP: f32 = 15.0;
/// And a front this long. The ends of a thin screen are not.
const WIDE: f32 = 24.0;
/// Upper walls that stay this near one line, in half metres, are one front for its windows. A diagonal wall comes out of
/// the survey in jogs of up to two metres, and windows placed on each jog alone would find no room.
const STRAY: f32 = 3.0;
/// Half metres in a slab of the upper walls' index, and how far a wall is listed past its own ends.
const SLAB: i32 = 8;
const REACH: i32 = 5;
/// The coarsest cells with windows, as on every other wall.
const COARSEST: i32 = 8;

type Point = [i32; 2];

/// A roof plane. `top` is its height over the crop's middle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Plane {
    pub top: i32,
    pub slope: [i32; 2],
}

/// A line of walls between two planes, in half metres from the crop's corner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Chain {
    pub sides: [u8; 2],
    pub points: Vec<Point>,
}

/// One row as written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Crown {
    pub key: u64,
    pub base: i32,
    /// The survey's corners: x, z and the low three flags.
    pub root: Vec<[i32; 3]>,
    /// The crop's corner and size in half metres.
    pub origin: Point,
    pub size: Point,
    pub planes: Vec<Plane>,
    /// The plane along the crop's west edge from each z on.
    pub side: Vec<(i32, u8)>,
    pub chains: Vec<Chain>,
}

/// A wall that crosses at least one band, from its north end.
struct Wall {
    from: [i16; 2],
    to: [i16; 2],
    west: u8,
    east: u8,
}

/// A wall along x, which crosses no band, with the planes north and south of it.
struct Level {
    z: i32,
    from: i32,
    to: i32,
    sides: [u8; 2],
}

/// An upper wall, its higher plane towards +x when it runs towards +z.
struct Step {
    from: [i16; 2],
    to: [i16; 2],
    high: u8,
    low: u8,
    run: u16,
    /// Along the front, at either end.
    along: [f32; 2],
}

/// A front: the unit way along it and its length in decimetres.
struct Run {
    way: [f32; 2],
    long: f32,
}

/// Lists of numbers, one list a row.
struct Rows {
    from: Vec<u32>,
    items: Vec<u16>,
}

/// A checked crown, ready for lookups.
pub struct Shape {
    pub source: Crown,
    /// The lowest and highest roof on the building's own ground. No lookup leaves them.
    pub foot: i32,
    pub cap: i32,
    pub low: Point,
    pub high: Point,
    walls: Vec<Wall>,
    /// For every half metre of z, the walls that cross it from west to east, and the plane before the first.
    bands: Rows,
    west: Vec<u8>,
    steps: Vec<Step>,
    slabs: Rows,
    runs: Vec<Run>,
    /// The lowest roof just inside each side of the outline.
    eaves: Vec<i32>,
}

/// The upper wall a column stands behind.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Face {
    /// The deck below and the wall's own top beside this column. A sloped roof can go on rising behind it.
    pub foot: i32,
    pub top: i32,
    /// From the column's centre to the wall, and the nearest point on it.
    pub far: f32,
    pub on: [f32; 2],
    /// Along the whole front, which runs straight on through jogs and past the decks below it.
    pub along: f32,
    pub long: f32,
    pub side: u32,
}

impl Plane {
    /// The height at a point in half decimetres from the crop's corner.
    fn at(self, size: Point, p: Point) -> i32 {
        let rise: i32 = (0..2).map(|k| self.slope[k] * (p[k] - 5 * size[k])).sum();
        self.top + ((rise + 4096) >> 13)
    }
}

impl Wall {
    /// Where the wall crosses `z`, in half decimetres, as a fraction with a positive lower part.
    fn at(&self, z: i32) -> (i64, i64) {
        let [x, north, u, south] = [self.from[0], self.from[1], self.to[0], self.to[1]].map(i64::from);
        let tall = south - north;
        (10 * x * tall + (i64::from(z) - 10 * north) * (u - x), tall)
    }

    fn west_of(&self, [x, z]: Point) -> bool {
        let (n, d) = self.at(z);
        n <= i64::from(x) * d
    }

    fn against(&self, other: &Wall, z: i32) -> Ordering {
        let ((n, d), (m, e)) = (self.at(z), other.at(z));
        (n * e).cmp(&(m * d))
    }
}

impl Rows {
    /// Sorts `(row, item)` pairs into rows, or None once the section holds too many.
    fn new(rows: usize, pairs: &[(u16, u16)], room: &mut usize) -> Option<Rows> {
        *room = room.checked_sub(pairs.len())?;
        let mut from = vec![0u32; rows + 1];
        for &(row, _) in pairs {
            *from.get_mut(usize::from(row) + 1)? += 1;
        }
        for i in 0..rows {
            from[i + 1] += from[i];
        }
        let mut next = from.clone();
        let mut items = vec![0; pairs.len()];
        for &(row, item) in pairs {
            let at = &mut next[usize::from(row)];
            items[*at as usize] = item;
            *at += 1;
        }
        Some(Rows { from, items })
    }

    fn get(&self, row: usize) -> &[u16] {
        match (self.from.get(row), self.from.get(row + 1)) {
            (Some(&a), Some(&b)) => &self.items[a as usize..b as usize],
            _ => &[],
        }
    }
}

/// The unit way from one point to another and how far it is, or nothing at all.
fn line(from: [i16; 2], to: [i16; 2]) -> ([f32; 2], f32) {
    let d = [0, 1].map(|k| f32::from(to[k]) - f32::from(from[k]));
    let long = d[0].hypot(d[1]);
    (d.map(|v| if long > 0.0 { v / long } else { 0.0 }), long)
}

/// Whether one fraction is less than another. Both have positive lower parts.
fn before((n, d): (i64, i64), (m, e): (i64, i64)) -> bool {
    n * e < m * d
}

fn small(p: Point) -> [i16; 2] {
    p.map(|v| v as i16)
}

fn wide(p: [i16; 2]) -> Point {
    p.map(i32::from)
}

impl Crown {
    /// The building as `TWR1` would hold it without setbacks. Its own checks bind key, base and outline.
    pub fn slab(&self, top: i32) -> Tower {
        let tiers = vec![Tier { parent: None, top, ring: vec![] }];
        Tower { key: self.key, base: self.base, root: self.root.clone(), tiers }
    }

    fn points(&self) -> usize {
        self.chains.iter().map(|c| c.points.len()).sum()
    }

    /// Every number in range and every plane a real one. The map itself is checked while it is indexed.
    fn plain(&self) -> bool {
        let planes = self.planes.len();
        let known = |s: u8| usize::from(s) < planes;
        let within = |p: &Point| (0..2).all(|k| (0..=self.size[k]).contains(&p[k]));
        (1..=MAX_PLANES).contains(&planes)
            && self.chains.len() <= MAX_CHAINS
            && self.points() <= MAX_POINTS
            && self.base.checked_add(1).is_some_and(|top| encode_towers(&[self.slab(top)]).is_some())
            && self.size.iter().all(|s| (1..=LONGEST).contains(s))
            && self.planes.iter().all(|p| {
                i16::try_from(p.top).is_ok() && p.slope.iter().all(|s| (-STEEP..=STEEP).contains(s))
            })
            && self.side.first().is_some_and(|s| s.0 == 0)
            && self.side.windows(2).all(|s| s[0].0 < s[1].0 && s[0].1 != s[1].1)
            && self.side.iter().all(|s| s.0 < self.size[1] && known(s.1))
            && self.chains.iter().all(|c| {
                c.sides[0] != c.sides[1]
                    && c.sides.into_iter().all(known)
                    && c.points.len() > 1
                    && c.points.iter().all(within)
                    && c.points.windows(2).all(|w| w[0] != w[1])
            })
    }

    /// Checks the row and builds its index.
    pub fn shape(self) -> Option<Shape> {
        self.shape_within(&mut { MAX_ENTRIES })
    }

    fn shape_within(self, room: &mut usize) -> Option<Shape> {
        if !self.plain() {
            return None;
        }
        let side = |k: usize| self.root.iter().map(move |v| v[k]);
        let low = [side(0).min()?, side(1).min()?];
        let high = [side(0).max()?, side(1).max()?];
        // The crop holds the whole outline, and not much more.
        let sound = |k: usize| {
            let near = |v: i32| (0..=MARGIN).contains(&v);
            low[k].div_euclid(5).checked_sub(self.origin[k]).is_some_and(near)
                && near(self.origin[k] + self.size[k] - (high[k] + 4).div_euclid(5))
        };
        if !sound(0) || !sound(1) {
            return None;
        }
        let mut walls = vec![];
        let mut level = vec![];
        for c in &self.chains {
            for w in c.points.windows(2) {
                let ([a, b], [east, west]) = ([w[0], w[1]], c.sides);
                match a[1].cmp(&b[1]) {
                    Ordering::Less => walls.push(Wall { from: small(a), to: small(b), west, east }),
                    Ordering::Greater => walls.push(Wall { from: small(b), to: small(a), west: east, east: west }),
                    // Towards +x a chain's first plane lies to the north.
                    Ordering::Equal if a[0] < b[0] => level.push(Level { z: a[1], from: a[0], to: b[0], sides: [east, west] }),
                    Ordering::Equal => level.push(Level { z: a[1], from: b[0], to: a[0], sides: [west, east] }),
                }
            }
        }
        let rows = self.size[1] as usize;
        let mut crossings = vec![];
        for (i, w) in walls.iter().enumerate() {
            let span = w.from[1]..w.to[1];
            if crossings.len() + span.len() > *room {
                return None;
            }
            crossings.extend(span.map(|k| (k as u16, i as u16)));
        }
        let mut west = vec![0; rows];
        for (i, s) in self.side.iter().enumerate() {
            let end = self.side.get(i + 1).map_or(rows, |n| n.0 as usize);
            west[s.0 as usize..end].fill(s.1);
        }
        let mut shape = Shape {
            bands: Rows::new(rows, &crossings, room)?,
            slabs: Rows { from: vec![], items: vec![] },
            source: self, foot: i32::MIN, cap: i32::MAX, low, high, walls, west, steps: vec![], runs: vec![],
            eaves: vec![],
        };
        shape.sort_bands()?;
        shape.check_level(level)?;
        shape.raise(room)?;
        let mut range = (i32::MAX, i32::MIN);
        for z in low[1]..high[1] {
            for (a, b) in shape.own_spans(z) {
                let (l, h) = shape.range(z, a, b);
                range = (range.0.min(l), range.1.max(h));
            }
        }
        (shape.foot, shape.cap) = range;
        shape.eaves = shape.low_eaves();
        let base = shape.source.base;
        (shape.foot > base && shape.cap <= base + RISE).then_some(shape)
    }
}

impl Shape {
    /// Puts each band's walls in order from west to east. They may meet at a band's ends but not cross or run together,
    /// and two neighbours must name the same plane for the ground between them.
    fn sort_bands(&mut self) -> Option<()> {
        for k in 0..self.west.len() {
            let row = self.bands.from[k] as usize..self.bands.from[k + 1] as usize;
            let row = &mut self.bands.items[row];
            let wall = |i: u16| &self.walls[usize::from(i)];
            let north = 10 * k as i32;
            row.sort_unstable_by(|&a, &b| wall(a).against(wall(b), north + 5));
            let mut plane = self.west[k];
            for (i, &w) in row.iter().enumerate() {
                if wall(w).west != plane {
                    return None;
                }
                plane = wall(w).east;
                let Some(&next) = row.get(i + 1) else { continue };
                let order = |z: i32| wall(w).against(wall(next), z);
                if order(north + 5) != Ordering::Less || [north, north + 10].into_iter().any(|z| order(z) == Ordering::Greater) {
                    return None;
                }
            }
        }
        Some(())
    }

    /// Walks each line between two bands. Wherever their planes differ a wall has to run along it with those two planes,
    /// and nowhere else, so no wall is missing, left open or listed twice.
    fn check_level(&self, mut level: Vec<Level>) -> Option<()> {
        let [width, rows] = self.source.size;
        level.sort_unstable_by_key(|l| (l.z, l.from));
        let mut left = &level[..];
        for z in 1..rows {
            let mut bands = [z - 1, z].map(|k| (self.west[k as usize], self.bands.get(k as usize)));
            let here = left.partition_point(|l| l.z <= z);
            let (mut line, rest) = left.split_at(here);
            left = rest;
            let mut now = (0, 1);
            while before(now, (i64::from(10 * width), 1)) {
                let mut next = (i64::from(10 * width), 1);
                for (plane, walls) in &mut bands {
                    while let Some((&i, rest)) = walls.split_first() {
                        let wall = &self.walls[usize::from(i)];
                        let at = wall.at(10 * z);
                        if before(now, at) {
                            next = if before(at, next) { at } else { next };
                            break;
                        }
                        (*plane, *walls) = (wall.east, rest);
                    }
                }
                let planes = [bands[0].0, bands[1].0];
                let end = |v: i32| (i64::from(10 * v), 1);
                let sound = match line {
                    // This one starts here or runs on past here.
                    [l, ..] if !before(now, end(l.from)) => {
                        // Anything that starts before it ends lies on top of it.
                        if line.get(1).is_some_and(|m| m.from < l.to) || l.z != z {
                            return None;
                        }
                        if !before(next, end(l.to)) {
                            next = end(l.to);
                            line = &line[1..];
                        }
                        planes == l.sides
                    }
                    [l, ..] => {
                        next = if before(end(l.from), next) { end(l.from) } else { next };
                        planes[0] == planes[1]
                    }
                    [] => planes[0] == planes[1],
                };
                if !sound {
                    return None;
                }
                now = next;
            }
            if !line.is_empty() {
                return None;
            }
        }
        left.is_empty().then_some(())
    }

    /// Finds the upper walls and joins them into fronts.
    fn raise(&mut self, room: &mut usize) -> Option<()> {
        let c = &self.source;
        for chain in &c.chains {
            for w in chain.points.windows(2) {
                let drop = |p: Point| {
                    let [a, b] = chain.sides.map(|s| c.planes[usize::from(s)].at(c.size, p.map(|v| 10 * v)));
                    a - b
                };
                let [a, b] = [drop(w[0]), drop(w[1])];
                let mut add = |from, to, [high, low]: [u8; 2]| {
                    self.steps.push(Step { from: small(from), to: small(to), high, low, run: 0, along: [0.0; 2] });
                };
                if a.max(b) >= TALL {
                    add(w[0], w[1], chain.sides);
                }
                if a.min(b) <= -TALL {
                    add(w[1], w[0], [chain.sides[1], chain.sides[0]]);
                }
            }
        }
        let steps = &mut self.steps;
        let ways: Vec<_> = steps.iter().map(|s| line(s.from, s.to).0).collect();
        let mut starts: BTreeMap<[i16; 2], Vec<usize>> = BTreeMap::new();
        let mut ends = starts.clone();
        for (i, s) in steps.iter().enumerate() {
            starts.entry(s.from).or_default().push(i);
            ends.entry(s.to).or_default().push(i);
        }
        // Two walls join where each is the other's straightest way on.
        let turn = |i: usize, j: usize| ways[i][0] * ways[j][0] + ways[i][1] * ways[j][1];
        let best = |i: usize, all: Option<&Vec<usize>>| {
            all?.iter().copied().filter(|&j| j != i).max_by(|&a, &b| turn(i, a).total_cmp(&turn(i, b)).then(b.cmp(&a)))
        };
        let next: Vec<_> = (0..steps.len())
            .map(|i| best(i, starts.get(&steps[i].to)).filter(|&j| best(j, ends.get(&steps[j].from)) == Some(i)))
            .collect();
        let mut led = vec![None; steps.len()];
        next.iter().enumerate().for_each(|(i, j)| if let Some(j) = *j { led[j] = Some(turn(i, j)) });
        // Open walls first. What remains goes round in rings, each from its sharpest corner.
        let mut order: Vec<_> = (0..steps.len()).collect();
        order.sort_by(|&a, &b| led[a].unwrap_or(-2.0).total_cmp(&led[b].unwrap_or(-2.0)));
        let mut done = vec![false; steps.len()];
        for start in order {
            if done[start] {
                continue;
            }
            let mut path = vec![];
            let mut at = Some(start);
            while let Some(i) = at.filter(|&i| !done[i]) {
                done[i] = true;
                path.push(i);
                at = next[i];
            }
            let mut parts = vec![(0, path.len())];
            while let Some((first, end)) = parts.pop() {
                let (from, to) = (steps[path[first]].from, steps[path[end - 1]].to);
                let ([x, z], long) = line(from, to);
                let off = |p: [i16; 2]| [0, 1].map(|k| f32::from(p[k] - from[k]));
                // Where a ring closes on itself there is no line, only a point to be far from.
                let stray = |p: [i16; 2]| {
                    let [u, v] = off(p);
                    if long > 0.0 { (u * z - v * x).abs() } else { u.hypot(v) }
                };
                let corners = (first + 1..end).map(|i| (stray(steps[path[i]].from), i));
                let far = corners.max_by(|a, b| a.0.total_cmp(&b.0).then(b.1.cmp(&a.1)));
                if let Some((_, i)) = far.filter(|f| f.0 > STRAY || long == 0.0) {
                    parts.extend([(i, end), (first, i)]);
                    continue;
                }
                for &i in &path[first..end] {
                    let s = &mut steps[i];
                    s.run = self.runs.len() as u16;
                    s.along = [s.from, s.to].map(|p| {
                        let [u, v] = off(p);
                        5.0 * (u * x + v * z).clamp(0.0, long)
                    });
                }
                self.runs.push(Run { way: [x, z], long: 5.0 * long });
            }
        }
        let last = (c.size[1] - 1) / SLAB;
        let mut pairs = vec![];
        for (i, s) in steps.iter().enumerate().filter(|(_, s)| self.runs[usize::from(s.run)].long >= WIDE) {
            let [a, b] = [s.from[1].min(s.to[1]), s.from[1].max(s.to[1])].map(i32::from);
            pairs.extend((((a - REACH) / SLAB).max(0)..=((b + REACH) / SLAB).min(last)).map(|k| (k as u16, i as u16)));
        }
        self.slabs = Rows::new(last as usize + 1, &pairs, room)?;
        Some(())
    }

    /// The outline's own columns in one row, as first and last x.
    fn own_spans(&self, z: i32) -> Vec<(i32, i32)> {
        let mut cuts = vec![];
        self.each_edge(|[x, n], [u, s]| {
            let pz = f64::from(z) + 0.5;
            let [x, n, u, s] = [x, n, u, s].map(f64::from);
            if (n > pz) != (s > pz) {
                cuts.push((x + (pz - n) / (s - n) * (u - x) - 0.5).ceil() as i32);
            }
        });
        cuts.sort_unstable();
        cuts.as_chunks::<2>().0.iter().map(|&[a, b]| (a, b - 1)).filter(|(a, b)| a <= b).collect()
    }

    /// The survey crop turns corners in half metre jogs, so a side's first and last metre do not count.
    fn low_eaves(&self) -> Vec<i32> {
        let mut out = vec![];
        self.each_edge(|a, b| {
            let d = [0, 1].map(|k| (b[k] - a[k]) as f32);
            let long = d[0].hypot(d[1]).max(1.0);
            let at = |along: f32, deep: f32| {
                let way = [-d[1] / long, d[0] / long];
                [0, 1].map(|k| a[k] + (d[k] / long * along + way[k] * deep).floor() as i32)
            };
            let [x, z] = at(long / 2.0, 4.0);
            let deep = if self.owns(x, z) { 4.0 } else { -4.0 };
            let end = 10f32.min(long / 2.0);
            let n = ((long - 2.0 * end) / 5.0) as i32;
            let roofs = (0..=n).map(|i| at(end + 5.0 * i as f32, deep)).map(|[x, z]| self.elevation_at(x, z, 1));
            out.push(roofs.min().unwrap_or(self.foot));
        });
        out
    }

    fn each_edge(&self, mut f: impl FnMut(Point, Point)) {
        for ring in self.source.root.split_inclusive(|v| v[2] & 4 != 0) {
            for (i, a) in ring.iter().enumerate() {
                let b = ring[(i + 1) % ring.len()];
                f([a[0], a[1]], [b[0], b[1]]);
            }
        }
    }

    /// Whether the column's centre is inside the outline.
    pub fn owns(&self, x: i32, z: i32) -> bool {
        let (px, pz) = (f64::from(x) + 0.5, f64::from(z) + 0.5);
        let mut inside = false;
        self.each_edge(|a, b| {
            let [x, n, u, s] = [a[0], a[1], b[0], b[1]].map(f64::from);
            inside ^= (n > pz) != (s > pz) && px < x + (pz - n) / (s - n) * (u - x);
        });
        inside
    }

    /// Whether this is the building the crown was made for. The cook may extend a street across two edges in line, so
    /// paint and street flags do not count, as for `TWR1`.
    pub fn matches(&self, base: i32, verts: &[[i32; 3]]) -> bool {
        let root = &self.source.root;
        self.source.base == base
            && root.len() == verts.len()
            && root.iter().zip(verts).enumerate().all(|(i, (a, v))| {
                a[..2] == v[..2] && (i + 1 == verts.len() || (a[2] ^ v[2]) & 4 == 0)
            })
    }

    /// A column's centre in half decimetres from the crop's corner. Columns past the crop read its edge.
    fn within(&self, x: i32, z: i32) -> Point {
        let c = &self.source;
        let [x, z] = [(x, 0), (z, 1)].map(|(v, k)| {
            let start = 5 * c.origin[k];
            2 * (v.clamp(start, start + 5 * c.size[k] - 1) - start) + 1
        });
        [x, z]
    }

    fn plane(&self, p: Point) -> u8 {
        let band = (p[1] / 10) as usize;
        let row = self.bands.get(band);
        let n = row.partition_point(|&i| self.walls[usize::from(i)].west_of(p));
        n.checked_sub(1).map_or(self.west[band], |n| self.walls[usize::from(row[n])].east)
    }

    fn height(&self, plane: u8, p: Point) -> i32 {
        self.source.planes[usize::from(plane)].at(self.source.size, p)
    }

    /// The roof over a column that the original outline has already claimed. Cells of every size read the same point,
    /// the centre of the column they name, so no scale draws another roof.
    pub fn elevation_at(&self, x: i32, z: i32, _size: i32) -> i32 {
        let p = self.within(x, z);
        self.height(self.plane(p), p).clamp(self.foot, self.cap)
    }

    /// The lowest roof along one side of the outline, by its first corner. Trim and wall planes end there.
    pub fn side_eave(&self, corner: usize) -> Option<i32> {
        self.eaves.get(corner).copied()
    }

    /// How far a column's own plane falls to the next cell. That much of the riser between them is roof, not wall.
    pub fn fall(&self, x: i32, z: i32, size: i32) -> i32 {
        let slope = self.source.planes[usize::from(self.plane(self.within(x, z)))].slope;
        (slope[0].abs().max(slope[1].abs()) * 2 * size + 8191) >> 13
    }

    /// The lowest roof within a wall's thickness of an own column. Rooms keep below it, or the open air beside a step
    /// or a steep plane would show through. `far` is how far off the outline's wall is, which stands by itself.
    pub fn lid(&self, x: i32, z: i32, far: f32) -> i32 {
        let round = [[3, 0], [-3, 0], [0, 3], [0, -3], [2, 2], [2, -2], [-2, 2], [-2, -2]];
        let near = round.map(|[u, v]| [x + u, z + v]).into_iter().filter(|&[u, v]| far > 4.0 || self.owns(u, v));
        near.map(|[u, v]| self.elevation_at(u, v, 1)).fold(self.elevation_at(x, z, 1), i32::min)
    }

    /// Whether every column in a rectangle has at least this roof over it, walls included.
    pub(super) fn clears(&self, quad: [[f64; 2]; 4], least: i32) -> bool {
        let side = |k: usize| quad.iter().map(move |p| p[k]);
        let low = [0, 1].map(|k| side(k).fold(f64::INFINITY, f64::min).floor() as i32 - 3);
        let high = [0, 1].map(|k| side(k).fold(f64::NEG_INFINITY, f64::max).ceil() as i32 + 3);
        self.range_over(low, high).is_some_and(|r| r.0 >= least)
            || super::plan::columns(quad).all(|[x, z]| self.owns(x, z) && self.lid(x, z, 0.0) >= least)
    }

    /// Where a stair could stand under each large plane: the plane's most central column and its roof there. Only the
    /// native baker looks for them.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn cores(&self) -> Vec<(Point, i32)> {
        // Smaller planes than this, in half metres, cannot hold a stair and its landings.
        const ROOM: usize = 150;
        let mut cells = vec![vec![]; self.source.planes.len()];
        for z in (self.low[1] + 2..self.high[1]).step_by(5) {
            for (a, b) in self.own_spans(z) {
                for x in (a..=b).step_by(5) {
                    cells[usize::from(self.plane(self.within(x, z)))].push([x, z]);
                }
            }
        }
        let central = |cells: Vec<Point>| {
            let n = cells.len() as i64;
            let mid = [0, 1].map(|k| (cells.iter().map(|p| i64::from(p[k])).sum::<i64>() / n) as i32);
            let far = |p: &Point| i64::from(p[0] - mid[0]).pow(2) + i64::from(p[1] - mid[1]).pow(2);
            let p = cells.into_iter().min_by_key(|p| (far(p), *p))?;
            Some((p, self.elevation_at(p[0], p[1], 1)))
        };
        cells.into_iter().filter(|c| c.len() >= ROOM).filter_map(central).collect()
    }

    /// The lowest and highest roof over one row of columns. A plane is at its extremes where it starts and ends.
    fn range(&self, z: i32, first: i32, last: i32) -> (i32, i32) {
        let [[from, pz], [to, _]] = [self.within(first, z), self.within(last, z)];
        let mut out = (i32::MAX, i32::MIN);
        let mut at = from;
        let row = self.bands.get((pz / 10) as usize);
        let n = row.partition_point(|&i| self.walls[usize::from(i)].west_of([from, pz]));
        let ends = row[n..].iter().map(|&i| {
            // The last centre before the wall. Centres are odd.
            let (x, d) = self.walls[usize::from(i)].at(pz);
            let next = -(-(x - d)).div_euclid(2 * d);
            2 * next as i32 - 1
        });
        for end in ends.chain([to]) {
            let end = end.min(to);
            if end >= at {
                let plane = self.plane([at, pz]);
                for x in [at, end] {
                    let h = self.height(plane, [x, pz]);
                    out = (out.0.min(h), out.1.max(h));
                }
                at = end + 2;
            }
        }
        out
    }

    /// The lowest and highest roof over a box of columns, its far sides not included. A room under a slope has only the
    /// lowest one as headroom over its whole floor. None where the box is empty or leaves the crop.
    pub fn range_over(&self, low: Point, high: Point) -> Option<(i32, i32)> {
        let c = &self.source;
        let inside = |k: usize| low[k] >= 5 * c.origin[k] && low[k] < high[k] && high[k] <= 5 * (c.origin[k] + c.size[k]);
        if !inside(0) || !inside(1) {
            return None;
        }
        let all = (low[1]..high[1]).map(|z| self.range(z, low[0], high[0] - 1));
        let (l, h) = all.reduce(|a, b| (a.0.min(b.0), a.1.max(b.1)))?;
        Some((l.clamp(self.foot, self.cap), h.clamp(self.foot, self.cap)))
    }

    /// The nearest own column to one on or past the outline, and the unit step on into the building.
    pub fn project(&self, x: i32, z: i32) -> Option<(Point, [f32; 2])> {
        // Beyond this no bay or cornice belongs to the building, and far numbers would lose their fractions.
        if (0..2).any(|k| !(self.low[k] - 64..=self.high[k] + 64).contains(&[x, z][k])) {
            return None;
        }
        // From the outline's own corner, so that single precision keeps the fractions.
        let c = [x - self.low[0], z - self.low[1]].map(|v| v as f32 + 0.5);
        let mut best = (f32::MAX, [0.0; 2], [0.0; 2]);
        self.each_edge(|a, b| {
            let a = [0, 1].map(|k| (a[k] - self.low[k]) as f32);
            let d = [0, 1].map(|k| (b[k] - self.low[k]) as f32 - a[k]);
            let long = d[0].hypot(d[1]);
            if long > 0.0 {
                let t = (((c[0] - a[0]) * d[0] + (c[1] - a[1]) * d[1]) / (long * long)).clamp(0.0, 1.0);
                let on = [a[0] + d[0] * t, a[1] + d[1] * t];
                let far = (c[0] - on[0]).hypot(c[1] - on[1]);
                if far < best.0 {
                    best = (far, on, [d[1] / long, -d[0] / long]);
                }
            }
        });
        let (far, on, [nx, nz]) = best;
        let owns = self.owns(x, z);
        let sign = if owns { -1.0 } else { 1.0 };
        let direct = [0, 1].map(|k| sign * (on[k] - c[k]) / far.max(0.01));
        // The way through the wall first. Past a corner that can miss, and then the wall's own two sides are tried.
        let step = |[dx, dz]: [f32; 2]| {
            [1.0, 2.0].into_iter().find_map(|d| {
                let p = [self.low[0] + (on[0] + dx * d).floor() as i32, self.low[1] + (on[1] + dz * d).floor() as i32];
                self.owns(p[0], p[1]).then_some((p, [dx, dz]))
            })
        };
        let ways = if far > 0.01 { vec![direct, [nx, nz], [-nx, -nz]] } else { vec![[nx, nz], [-nx, -nz]] };
        let (p, inward) = ways.into_iter().find_map(step)?;
        Some((if owns { [x, z] } else { p }, inward))
    }

    /// The roof a wall ends at beside this column, and whether the building steps up again within 3.6 m behind it.
    pub fn eave(&self, x: i32, z: i32) -> Option<(i32, bool)> {
        let (p, inward) = self.project(x, z)?;
        let roof = self.elevation_at(p[0], p[1], 1);
        let stepped = [16.0, 36.0].into_iter().any(|d| {
            let [x, z] = [0, 1].map(|k| p[k] + (inward[k] * d).round() as i32);
            self.owns(x, z) && self.elevation_at(x, z, 1) > roof + 8
        });
        Some((roof, stepped))
    }

    /// The upper wall a column of the building stands behind, within three cells, where it rises a whole storey above
    /// the deck at its foot. None beside parapets, thin screens, narrow slots and the outline's own walls, and wherever
    /// windows are too fine to draw. A caller that also has the outline's wall in reach takes the nearer of the two above
    /// `foot`, and the outline's below it.
    pub fn face(&self, x: i32, z: i32, size: i32, storey: i32) -> Option<Face> {
        if !(1..=COARSEST).contains(&size) || self.steps.is_empty() {
            return None;
        }
        let c = &self.source;
        let half = self.within(x, z);
        let at = half.map(|v| v as f32 / 2.0);
        let start = c.origin.map(|v| 5 * v);
        let roof = self.elevation_at(x, z, size);
        let mut best: Option<Face> = None;
        for &i in self.slabs.get((half[1] / 10 / SLAB) as usize) {
            let s = &self.steps[usize::from(i)];
            let [a, b] = [s.from, s.to].map(|p| wide(p).map(|v| (5 * v) as f32));
            let d = [b[0] - a[0], b[1] - a[1]];
            let long = d[0].hypot(d[1]);
            let t = (((at[0] - a[0]) * d[0] + (at[1] - a[1]) * d[1]) / (long * long)).clamp(0.0, 1.0);
            let on = [a[0] + d[0] * t, a[1] + d[1] * t];
            let far = (at[0] - on[0]).hypot(at[1] - on[1]);
            if far >= best.map_or(3.0 * size as f32, |b| b.far) {
                continue;
            }
            let p = on.map(|v| (2.0 * v).round() as i32);
            let [top, foot] = [s.high, s.low].map(|s| self.height(s, p).clamp(self.foot, self.cap));
            if top.min(roof) - foot < storey.max(TALL) {
                continue;
            }
            let run = &self.runs[usize::from(s.run)];
            let inward = |[x, z]: [f32; 2]| [z, -x];
            let wall = inward([d[0] / long, d[1] / long]);
            let own = |inward: [f32; 2], d: f32| {
                let [x, z] = [0, 1].map(|k| start[k] + (on[k] + inward[k] * d).floor() as i32);
                self.owns(x, z).then(|| self.elevation_at(x, z, 1))
            };
            let deck = own(wall, -1.5).is_some();
            // Seen square to the front as well, or a thin screen and a narrow slot would pass where they end.
            let sound = |way| {
                own(way, -DEEP).is_none_or(|h| top - h >= TALL) && own(way, DEEP).is_some_and(|h| h - foot >= TALL)
            };
            if deck && sound(wall) && sound(inward(run.way)) {
                let on = [0, 1].map(|k| start[k] as f32 + on[k]);
                let along = s.along[0] + t * (s.along[1] - s.along[0]);
                best = Some(Face { foot, top, far, on, along, long: run.long, side: 512 + u32::from(s.run) });
            }
        }
        best
    }

    /// The unit way into the building behind a front. Its jogs do not turn it, as they do not turn its windows. Only the
    /// native wall check asks.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn inward(&self, face: &Face) -> [f64; 2] {
        let [x, z] = self.runs[(face.side - 512) as usize].way.map(f64::from);
        [z, 0.0 - x]
    }

    /// Bytes held beyond the shape itself.
    pub fn heap_bytes(&self) -> usize {
        let c = &self.source;
        let points: usize = c.chains.iter().map(|c| size_of_val(c.points.as_slice())).sum();
        let source = size_of_val(c.root.as_slice()) + size_of_val(c.planes.as_slice()) + size_of_val(c.side.as_slice());
        let index = [&self.bands, &self.slabs].map(|r| size_of_val(r.from.as_slice()) + size_of_val(r.items.as_slice()));
        source + points + size_of_val(c.chains.as_slice()) + index[0] + index[1] + self.west.len()
            + size_of_val(self.walls.as_slice()) + size_of_val(self.steps.as_slice()) + size_of_val(self.runs.as_slice())
            + size_of_val(self.eaves.as_slice())
    }

    /// Fronts of the upper walls and their lengths, before `face` has judged what lies behind and before them.
    pub fn fronts(&self) -> impl Iterator<Item = f32> + '_ {
        self.runs.iter().map(|r| r.long)
    }
}

impl Face {
    /// The wall as the window painter reads any other. Nothing about shops or houses applies this high.
    pub(super) fn probe(&self) -> Probe {
        Probe {
            inside: true, far: self.far, along: self.along, round: self.along, long: self.long,
            looks: 3, side: self.side, on: self.on, ..Probe::default()
        }
    }
}

/// Whether no building has both tiers and a crown. Both lists ascend by key.
pub fn apart(towers: &[Tower], crowns: &[Shape]) -> bool {
    crowns.iter().all(|c| towers.binary_search_by_key(&c.source.key, |t| t.key).is_err())
}

/// Bytes still to read. Every read is checked.
struct Wire<'a>(&'a [u8]);

impl Wire<'_> {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let (head, rest) = self.0.split_first_chunk()?;
        self.0 = rest;
        Some(*head)
    }

    fn u16(&mut self) -> Option<i32> {
        self.take().map(|b| i32::from(u16::from_le_bytes(b)))
    }

    fn i16(&mut self) -> Option<i32> {
        self.take().map(|b| i32::from(i16::from_le_bytes(b)))
    }

    /// A count, refused before any room is made where the rows cannot be there.
    fn count(&mut self, n: usize, most: usize, least_bytes: usize) -> Option<usize> {
        (n <= most && n * least_bytes <= self.0.len()).then_some(n)
    }

    fn counted(&mut self, most: usize, least_bytes: usize) -> Option<usize> {
        let n = self.u16()? as usize;
        self.count(n, most, least_bytes)
    }
}

/// The west and north corner in a key.
fn corner(key: u64) -> Point {
    [43, 22].map(|shift| (key >> shift & 0x1f_ffff) as i32 - (1 << 20))
}

fn read(wire: &mut Wire) -> Option<Crown> {
    let key = u64::from_le_bytes(wire.take()?);
    let [west, north] = corner(key);
    let base = wire.i16()?;
    let corners = wire.counted(MAX_ROOT, 4)?;
    let origin = [west.div_euclid(5) - wire.u16()?, north.div_euclid(5) - wire.u16()?];
    let size = [wire.u16()?, wire.u16()?];
    let [planes] = wire.take()?;
    let planes = wire.count(planes.into(), MAX_PLANES, 6)?;
    let sides = wire.counted(LONGEST as usize, 3)?;
    let chains = wire.counted(MAX_CHAINS, 12)?;
    let mut crown = Crown { key, base, root: vec![], origin, size, planes: vec![], side: vec![], chains: vec![] };
    for _ in 0..corners {
        let (x, z) = (wire.u16()?, wire.u16()?);
        // The flags' own range check refuses the two bits above them.
        crown.root.push([west + (x & 0x7ff), north + z, x >> 11]);
    }
    for _ in 0..planes {
        crown.planes.push(Plane { top: wire.i16()?, slope: [wire.i16()?, wire.i16()?] });
    }
    for _ in 0..sides {
        let z = wire.u16()?;
        let [plane] = wire.take()?;
        crown.side.push((z, plane));
    }
    let mut left = MAX_POINTS;
    for _ in 0..chains {
        let sides = wire.take()?;
        let n = wire.counted(left, 4)?;
        left -= n;
        let mut points = Vec::with_capacity(n);
        for _ in 0..n {
            points.push([wire.u16()?, wire.u16()?]);
        }
        crown.chains.push(Chain { sides, points });
    }
    Some(crown)
}

/// The whole section's limits.
struct Room {
    corners: usize,
    points: usize,
    entries: usize,
}

impl Room {
    fn new() -> Room {
        Room { corners: MAX_CORNERS, points: MAX_ALL_POINTS, entries: MAX_ENTRIES }
    }

    fn shape(&mut self, crown: Crown) -> Option<Shape> {
        self.corners = self.corners.checked_sub(crown.root.len())?;
        self.points = self.points.checked_sub(crown.points())?;
        crown.shape_within(&mut self.entries)
    }
}

/// Reads a leading `CRN1` section and returns what follows it.
pub fn decode_crowns(bytes: &[u8]) -> Option<(Vec<Shape>, &[u8])> {
    let mut wire = Wire(bytes);
    if wire.take::<4>()? != *CROWNS {
        return None;
    }
    let n = u32::from_le_bytes(wire.take()?) as usize;
    let n = wire.count(n, MAX_CROWNS, CROWN_BYTES)?;
    let mut out: Vec<Shape> = Vec::with_capacity(n);
    let mut room = Room::new();
    for _ in 0..n {
        let crown = read(&mut wire)?;
        if out.last().is_some_and(|p| p.source.key >= crown.key) {
            return None;
        }
        out.push(room.shape(crown)?);
    }
    Some((out, wire.0))
}

/// Writes a `CRN1` section, or None where `decode_crowns` would refuse it. Rows must already ascend by key.
pub fn encode_crowns<'a>(crowns: impl IntoIterator<Item = &'a Crown>) -> Option<Vec<u8>> {
    let mut out = [&CROWNS[..], &[0; 4]].concat();
    let mut room = Room::new();
    let (mut n, mut last) = (0u32, None);
    for c in crowns {
        if n as usize == MAX_CROWNS || last.is_some_and(|k| k >= c.key) {
            return None;
        }
        (n, last) = (n + 1, Some(c.key));
        room.shape(c.clone())?;
        let [west, north] = corner(c.key);
        out.extend(c.key.to_le_bytes());
        // The checks above keep every number within its field.
        let put = |out: &mut Vec<u8>, v: i32| out.extend((v as i16).to_le_bytes());
        let margin = [0, 1].map(|k| corner(c.key)[k].div_euclid(5) - c.origin[k]);
        for v in [c.base, c.root.len() as i32, margin[0], margin[1], c.size[0], c.size[1]] {
            put(&mut out, v);
        }
        out.push(c.planes.len() as u8);
        put(&mut out, c.side.len() as i32);
        put(&mut out, c.chains.len() as i32);
        for &[x, z, flags] in &c.root {
            put(&mut out, (x - west) | flags << 11);
            put(&mut out, z - north);
        }
        for p in &c.planes {
            [p.top, p.slope[0], p.slope[1]].into_iter().for_each(|v| put(&mut out, v));
        }
        for &(z, plane) in &c.side {
            put(&mut out, z);
            out.push(plane);
        }
        for chain in &c.chains {
            out.extend(chain.sides);
            put(&mut out, chain.points.len() as i32);
            chain.points.iter().flatten().for_each(|&v| put(&mut out, v));
        }
    }
    out[4..8].copy_from_slice(&n.to_le_bytes());
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::super::building_rules::{PlanRecord, decode_plans, decode_towers, encode_plans, outline};
    use super::*;
    use crate::houses::record;

    fn chain(sides: [u8; 2], points: &[Point]) -> Chain {
        Chain { sides, points: points.to_vec() }
    }

    /// A 20 x 12 m podium 10 m up with a courtyard, a repeated corner and street flags. On it a 10 x 8 m shaft with two
    /// pitches that meet in a ridge 49 m up, and a plant room one metre high.
    fn crown(x: i32, z: i32) -> Crown {
        let corners = [
            [0, 0, 3], [200, 0, 1], [200, 0, 1], [200, 120, 0], [0, 120, 5], [170, 50, 1], [170, 70, 1], [180, 70, 0], [180, 50, 4],
        ];
        Crown {
            key: record::key([x, z], [x + 200, z + 120]),
            base: 10,
            root: corners.map(|[u, v, f]| [x + u, z + v, f]).to_vec(),
            origin: [x.div_euclid(5) - 1, z.div_euclid(5) - 1],
            size: [42, 26],
            planes: [(100, 0), (500, 2048), (500, -2048), (110, 0)].map(|(top, s)| Plane { top, slope: [0, s] }).to_vec(),
            side: vec![(0, 0)],
            chains: vec![
                chain([0, 1], &[[11, 13], [11, 5], [31, 5], [31, 13]]),
                chain([0, 2], &[[31, 13], [31, 21], [11, 21], [11, 13]]),
                chain([1, 2], &[[11, 13], [31, 13]]),
                chain([0, 3], &[[3, 3], [7, 3], [7, 7], [3, 7], [3, 3]]),
            ],
        }
    }

    fn crowns() -> Vec<Crown> {
        let mut all = vec![crown(502_276, 666_151), crown(-700, -900), crown(1000, 2000)];
        all.sort_by_key(|c| c.key);
        all
    }

    fn one(change: impl FnOnce(&mut Crown)) -> bool {
        let mut c = crown(1000, 2000);
        change(&mut c);
        encode_crowns([&c]).is_some()
    }

    fn shape() -> Shape {
        crown(1000, 2000).shape().unwrap()
    }

    fn sources(shapes: Vec<Shape>) -> Vec<Crown> {
        shapes.into_iter().map(|s| s.source).collect()
    }

    #[test]
    fn a_section_reads_back_beside_the_other_two_in_any_order() {
        let all = crowns();
        let c = encode_crowns(&all).unwrap();
        assert_eq!(c.len(), 8 + 3 * (25 + 9 * 4 + 4 * 6 + 3 + 4 * 4 + 15 * 4));
        let slabs: Vec<_> = all.iter().map(|c| c.slab(100)).collect();
        let t = encode_towers(&slabs).unwrap();
        let plan = |c: &Crown| PlanRecord { key: c.key, outline: outline(&c.root), floor: 10, roof: 90, core: None };
        let plans: Vec<_> = all.iter().map(plan).collect();
        let p = encode_plans(&plans).unwrap();

        let joined = [&c[..], &p, &t].concat();
        let (got, rest) = decode_crowns(&joined).unwrap();
        assert!(!apart(&slabs, &got) && !apart(&slabs[2..], &got) && apart(&[], &got) && apart(&slabs, &[]));
        assert_eq!(sources(got), all);
        // The same buildings may have floor plans.
        let (got, rest) = decode_plans(rest).unwrap();
        assert_eq!((got, decode_towers(rest)), (plans, Some((slabs, &b""[..]))));

        let joined = [&p[..], &c, b"HTUN"].concat();
        let (got, rest) = decode_crowns(decode_plans(&joined).unwrap().1).unwrap();
        assert_eq!((sources(got), rest), (all, &b"HTUN"[..]));
        assert!(decode_crowns(&p).is_none() && decode_crowns(&t).is_none() && decode_towers(&c).is_none());
        assert!(decode_crowns(b"CRN1\0\0\0\0x").is_some_and(|(got, rest)| got.is_empty() && rest == b"x"));
    }

    #[test]
    fn every_truncation_is_refused() {
        let wire = encode_crowns(&crowns()).unwrap();
        assert!((0..wire.len()).all(|n| decode_crowns(&wire[..n]).is_none()));
    }

    /// Every value of every byte: refused, or a section that says exactly what its bytes say and answers anywhere.
    #[test]
    fn a_corrupt_byte_never_panics_or_decodes_loosely() {
        let mut wire = encode_crowns([&crown(1000, 2000)]).unwrap();
        let mut taken = 0;
        for i in 0..wire.len() {
            let was = wire[i];
            for v in 0..=255 {
                wire[i] = v;
                let Some((got, rest)) = decode_crowns(&wire) else { continue };
                taken += 1;
                assert_eq!([&encode_crowns(got.iter().map(|s| &s.source)).unwrap(), rest].concat(), wire, "byte {i} as {v}");
                for s in &got {
                    for x in [i32::MIN, 990, 1055, 1100, 1160, i32::MAX] {
                        for z in [i32::MIN, 2021, 2060, 2101, i32::MAX] {
                            assert!((s.foot..=s.cap).contains(&s.elevation_at(x, z, 1)));
                            s.face(x, z, 4, 36);
                            s.eave(x, z);
                        }
                    }
                }
            }
            wire[i] = was;
        }
        assert!(taken > wire.len(), "plane heights and flags have room to change");
    }

    #[test]
    fn counts_order_and_section_limits_hold() {
        for n in [1, MAX_CROWNS as u32 + 1, u32::MAX] {
            assert!(decode_crowns(&[&CROWNS[..], &n.to_le_bytes(), &[0; 24]].concat()).is_none());
        }
        let (a, b) = (crown(0, 0), crown(300, 0));
        assert!(encode_crowns([&a, &b]).is_some() && encode_crowns([&b, &a]).is_none() && encode_crowns([&a, &a]).is_none());
        let [w, v] = [&a, &b].map(|c| encode_crowns([c]).unwrap()[8..].to_vec());
        let file = |rows: [&[u8]; 2]| decode_crowns(&[&b"CRN1\x02\0\0\0"[..], rows[0], rows[1]].concat()).is_some();
        assert!(file([&w, &v]) && !file([&v, &w]) && !file([&w, &w]));

        // Any one budget ends a section on both sides.
        let many = |n: i32| (0..n).map(|i| crown(300 * i, 0)).collect::<Vec<_>>();
        let wire = encode_crowns(&many(MAX_CROWNS as i32)).unwrap();
        assert!(decode_crowns(&wire).is_some() && encode_crowns(&many(MAX_CROWNS as i32 + 1)).is_none());
        let entries = MAX_ENTRIES - {
            let mut room = MAX_ENTRIES;
            a.clone().shape_within(&mut room).unwrap();
            room
        };
        assert!(a.clone().shape_within(&mut { entries }).is_some() && a.shape_within(&mut { entries - 1 }).is_none());
    }

    #[test]
    fn a_crown_belongs_to_one_exact_outline() {
        assert!(one(|_| {}));
        assert!(!one(|c| c.key += 1) && !one(|c| c.root[3][1] += 1) && !one(|c| c.root[8][2] = 0) && !one(|c| c.root.clear()));
        assert!(!one(|c| c.root[0][0] = i32::MIN) && !one(|c| c.base = i32::MAX) && !one(|c| c.base = 100));
        assert!(!one(|c| c.origin[0] += 2) && !one(|c| c.origin[1] -= 40), "the crop leaves the outline");
        assert!(!one(|c| c.origin = [i32::MIN, i32::MAX]) && !one(|c| c.size = [i32::MAX, 0]) && !one(|c| c.size[0] = 40));

        let s = shape();
        let told = |change: fn(&mut Vec<[i32; 3]>)| {
            let mut v = s.source.root.clone();
            change(&mut v);
            s.matches(10, &v)
        };
        assert!(told(|_| {}) && told(|v| v.iter_mut().for_each(|c| c[2] ^= 0x703)), "paint and street flags");
        assert!(!s.matches(11, &s.source.root) && !told(|v| v[1][0] += 1) && !told(|v| v[4][2] ^= 4));
        assert!(!told(|v| { v.remove(1); }) && !told(|v| v[..5].rotate_left(1)));
    }

    /// The same roof said again, by hand.
    fn roof(x: i32, z: i32) -> i32 {
        let [u, v] = [x - 1000 + 5, z - 2000 + 5];
        if (55..155).contains(&u) && (25..105).contains(&v) {
            500 - ((2 * v + 1 - 130).abs() + 3) / 4
        } else if (15..35).contains(&u) && (15..35).contains(&v) {
            110
        } else {
            100
        }
    }

    #[test]
    fn every_column_reads_its_plane_at_every_size() {
        let s = shape();
        let (mut foot, mut cap) = (i32::MAX, i32::MIN);
        for z in 2000..2120 {
            for x in 1000..1200 {
                let h = s.elevation_at(x, z, 1);
                assert!((h - roof(x, z)).abs() <= 1, "{x},{z}: {h}");
                assert!([2, 4, 8, 20, 160].iter().all(|&size| s.elevation_at(x, z, size) == h));
                let court = (1170..1180).contains(&x) && (2050..2070).contains(&z);
                assert_eq!(s.owns(x, z), !court);
                (foot, cap) = (foot.min(h), cap.max(h));
            }
        }
        assert_eq!((s.foot, s.cap), (foot, cap));
        assert!(!s.owns(999, 2050) && !s.owns(1200, 2050) && !s.owns(1100, 1999) && !s.owns(i32::MAX, i32::MIN));
    }

    /// Random patchworks, every boundary a wall of its own.
    #[test]
    fn any_patchwork_reads_as_drawn() {
        let mut seed = 5u32;
        let mut dice = |n: u32| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 16) % n
        };
        for _ in 0..40 {
            let mut c = crown(1000, 2000);
            c.planes.truncate(4);
            for p in &mut c.planes {
                *p = Plane { top: 200 + dice(300) as i32, slope: [dice(900) as i32 - 450, dice(900) as i32 - 450] };
            }
            let [w, h] = c.size;
            let mut cells: Vec<u8> = vec![0; (w * h) as usize];
            for _ in 0..12 {
                let [x, z] = [dice(w as u32) as i32, dice(h as u32) as i32];
                let plane = dice(4) as u8;
                for z in z..(z + 6).min(h) {
                    for x in x..(x + 9).min(w) {
                        cells[(z * w + x) as usize] = plane;
                    }
                }
            }
            let cell = |x: i32, z: i32| cells[(z * w + x) as usize];
            c.side = (0..h).filter(|&z| z == 0 || cell(0, z) != cell(0, z - 1)).map(|z| (z, cell(0, z))).collect();
            c.chains.clear();
            for z in 0..h {
                for x in 0..w {
                    if x > 0 && cell(x, z) != cell(x - 1, z) {
                        c.chains.push(chain([cell(x, z), cell(x - 1, z)], &[[x, z], [x, z + 1]]));
                    }
                    if z > 0 && cell(x, z) != cell(x, z - 1) {
                        c.chains.push(chain([cell(x, z), cell(x, z - 1)], &[[x + 1, z], [x, z]]));
                    }
                }
            }
            let s = c.clone().shape().expect("a sound map");
            for z in 0..5 * h {
                for x in 0..5 * w {
                    let p = s.within(x + 5 * c.origin[0], z + 5 * c.origin[1]);
                    assert_eq!(s.plane(p), cell(x / 5, z / 5), "{x},{z}");
                }
            }
            // One wall the other way round, or gone, and the bands no longer agree.
            let i = dice(c.chains.len() as u32) as usize;
            let mut wrong = c.clone();
            wrong.chains[i].sides.reverse();
            assert!(wrong.shape().is_none());
            c.chains.remove(i);
            assert!(c.shape().is_none());
        }
    }

    #[test]
    fn walls_must_part_the_planes_they_name() {
        assert!(!one(|c| c.chains[0].sides = [0, 9]) && !one(|c| c.chains[0].sides = [1, 1]) && !one(|c| c.side[0].1 = 4));
        assert!(!one(|c| c.chains[2].sides = [2, 1]), "the ridge, which no band crosses");
        assert!(!one(|c| c.chains[2].points[1][0] = 33) && !one(|c| c.chains[2].points[0][1] = 14));
        assert!(!one(|c| { c.chains.remove(1); }), "an open shaft");
        assert!(!one(|c| c.chains[3].points = vec![[3, 3], [7, 3], [7, 7], [3, 7]]), "an open room");
        assert!(!one(|c| c.chains[0].points[1] = [6, 5]), "through the plant room");
        assert!(!one(|c| c.chains.push(c.chains[3].clone())) && !one(|c| c.chains.push(c.chains[2].clone())), "twice");
        assert!(!one(|c| c.chains[0].points[1] = [11, -1]) && !one(|c| c.chains[0].points[1] = [43, 5]), "off the crop");
        assert!(!one(|c| c.chains[0].points.truncate(1)) && !one(|c| c.chains[0].points.insert(1, [11, 13])));
        assert!(!one(|c| c.side.clear()) && !one(|c| c.side[0].0 = 1) && !one(|c| c.side.push((9, 0))) && !one(|c| c.side.push((9, 1))));
        assert!(!one(|c| c.planes.clear()) && !one(|c| c.planes.resize(MAX_PLANES + 1, c.planes[0])));
        // Two bow-tie walls that swap places inside one band.
        assert!(!one(|c| c.chains[3].points = vec![[3, 3], [7, 3], [3, 4], [7, 4], [3, 3]]));
    }

    #[test]
    fn heights_stay_plausible_over_the_buildings_own_ground() {
        assert!(!one(|c| c.planes[0].top = 10) && one(|c| c.planes[0].top = 11), "a roof under its base");
        assert!(!one(|c| c.planes[1].top = 10 + RISE + 40) && !one(|c| c.planes[1].top = i32::MIN));
        assert!(!one(|c| c.planes[1].slope[0] = STEEP + 1) && !one(|c| c.planes[1].slope[1] = i32::MIN));
        // This deck falls below the base past the outline only, where nobody may ask. A lookup there stays in range.
        let mut c = crown(1000, 2000);
        c.planes[0] = Plane { top: 100, slope: [3400, 0] };
        let s = c.shape().unwrap();
        assert!(s.foot > 10 && s.elevation_at(990, 2003, 1) == s.foot);
    }

    #[test]
    fn a_slanted_wall_cuts_columns_where_it_runs() {
        let mut c = crown(1000, 2000);
        c.side = vec![(0, 0), (4, 3)];
        c.chains = vec![chain([0, 3], &[[0, 4], [42, 23]])];
        let s = c.shape().unwrap();
        for z in 2000..2120 {
            for x in 1000..1200 {
                // Exact, in half decimetres.
                let [u, v] = [2 * (x - 995) + 1, 2 * (z - 1995) + 1];
                let north = (v - 40) * 42 <= 19 * u;
                assert_eq!(s.elevation_at(x, z, 1), if north { 100 } else { 110 }, "{x},{z}");
            }
        }
    }

    #[test]
    fn a_shaft_has_four_whole_fronts_and_a_plant_room_none() {
        let s = shape();
        let mut long: Vec<_> = s.fronts().map(|v| v.round() as i32).collect();
        long.sort_unstable();
        // West and east run on past the ridge, where one chain ends and the next begins.
        assert_eq!(long, [80, 80, 100, 100]);
        let mut sides = std::collections::BTreeSet::new();
        for size in [1, 2, 4, 8] {
            for z in 2000..2120 {
                for x in 1000..1200 {
                    let [u, v] = [x - 1050, z - 2020];
                    let edge = u.min(99 - u).min(v).min(79 - v);
                    let near = edge >= 0 && edge as f32 + 0.5 < 3.0 * size as f32;
                    let Some(f) = s.face(x, z, size, 36) else {
                        assert!(!near, "no wall at {x},{z} for {size}");
                        continue;
                    };
                    assert!(near && (f.far - edge as f32 - 0.5).abs() < 1e-3, "{x},{z} for {size}: {f:?}");
                    assert_eq!(f.foot, 100);
                    assert!((480..=500).contains(&f.top) && (f.top - s.elevation_at(x, z, 1)).abs() <= 13);
                    let round = if f.long == 100.0 { [u, 99 - u] } else { [v, 79 - v] };
                    assert!(round.iter().any(|&r| (f.along - r as f32 - 0.5).abs() < 1e-2), "{x},{z}: {f:?}");
                    sides.insert(f.side);
                    let p = f.probe();
                    assert!(p.inside && p.side == f.side && p.long == f.long && p.along == f.along && p.on == f.on);
                    let [i, j] = s.inward(&f);
                    let deep = (f64::from(x) + 0.5 - f64::from(f.on[0])) * i + (f64::from(z) + 0.5 - f64::from(f.on[1])) * j;
                    assert!((deep - f64::from(f.far)).abs() < 1e-3, "{x},{z}: {deep} behind {f:?}");
                }
            }
        }
        assert_eq!(sides.len(), 4);
        assert!(s.face(1050, 2060, 16, 36).is_none() && s.face(1050, 2060, 0, 36).is_none() && s.face(1050, 2060, i32::MIN, 36).is_none());
    }

    #[test]
    fn a_diagonal_wall_in_jogs_is_one_front() {
        let mut c = crown(1000, 2000);
        c.planes[1].slope = [0, 0];
        let jogs = (0..12).map(|i| [8 + 2 * i, 25 - 2 * i]);
        let mut points = vec![];
        for [x, z] in jogs {
            points.extend([[x, z], [x + 2, z]]);
        }
        points.insert(0, [8, 26]);
        points.push([32, 0]);
        c.side = vec![(0, 0)];
        c.chains = vec![chain([0, 1], &points)];
        let s = c.shape().unwrap();
        let long: Vec<_> = s.fronts().collect();
        assert!(long.len() == 1 && (long[0] - 5.0 * 24f32.hypot(26.0)).abs() < 0.1, "{long:?}");
        // Windows read one steady run of the wall from its foot to its end, jogs and returns alike.
        let mut along: Vec<f32> = (0..120 * 200)
            .filter_map(|i| s.face(1000 + i % 200, 2000 + i / 200, 1, 36))
            .map(|f| {
                let [x, z] = [1155.0 - f.on[0], f.on[1] - 1995.0];
                let on_line = (x * 24.0 + z * 26.0) / 24f32.hypot(26.0);
                assert!((f.along - on_line).abs() < 0.01 && f.side == 512, "{f:?}");
                f.along
            })
            .collect();
        along.sort_by(f32::total_cmp);
        assert!(along.len() > 400 && along.windows(2).all(|w| w[1] - w[0] < 2.0), "no gaps");
    }

    #[test]
    fn a_screen_a_slot_and_a_wall_past_the_outline_hold_no_windows() {
        let with = |change: fn(&mut Crown)| {
            let mut c = crown(1000, 2000);
            change(&mut c);
            c.shape().unwrap()
        };
        let count = |s: &Shape| (0..120 * 200).filter(|i| s.face(1000 + i % 200, 2000 + i / 200, 1, 36).is_some()).count();
        assert!(count(&shape()) > 1000);
        // One metre thick, however tall.
        let screen = with(|c| {
            c.planes[1].top = 300;
            c.planes[1].slope = [0, 0];
            c.chains = vec![chain([0, 1], &[[11, 5], [31, 5], [31, 7], [11, 7], [11, 5]])];
        });
        assert_eq!(count(&screen), 0);
        // A cut one metre wide through a tall roof.
        let slot = with(|c| {
            c.planes[0].top = 300;
            c.planes[3].top = 100;
            c.chains = vec![chain([0, 3], &[[11, 5], [31, 5], [31, 7], [11, 7], [11, 5]])];
        });
        assert_eq!(count(&slot), 0);
        // The shaft ends in line with the outline, so its north wall is the outline's to draw.
        let flush = with(|c| {
            c.chains[0].points = vec![[11, 13], [11, 1], [31, 1], [31, 13]];
        });
        assert!((1055..1145).all(|x| (2000..2003).all(|z| flush.face(x, z, 1, 36).is_none())));
        assert!(flush.face(1050, 2030, 1, 36).is_some());
        // A roof room 3 m wide: one decimetre short of a storey, then just enough. No building has storeys under 2.4 m.
        let step = |rise, storey| {
            let mut c = crown(1000, 2000);
            c.planes[3].top = 100 + rise;
            c.chains[3].points = vec![[3, 3], [9, 3], [9, 9], [3, 9], [3, 3]];
            c.shape().unwrap().face(1010, 2020, 1, storey).is_some()
        };
        assert!(!step(35, 36) && step(36, 36) && !step(TALL - 1, 0) && step(TALL, 0) && !step(36, i32::MAX));
    }

    #[test]
    fn a_room_has_the_headroom_of_its_lowest_corner() {
        let s = shape();
        for (low, high) in [([1060, 2025], [1140, 2095]), ([1060, 2025], [1100, 2050]), ([1040, 2040], [1060, 2070]), ([1100, 2059], [1101, 2060])] {
            let all = (low[1]..high[1]).flat_map(|z| (low[0]..high[0]).map(move |x| (x, z)));
            let heights: Vec<_> = all.map(|(x, z)| s.elevation_at(x, z, 1)).collect();
            assert_eq!(s.range_over(low, high), Some((*heights.iter().min().unwrap(), *heights.iter().max().unwrap())));
        }
        // Under the slope the back wall is lower than the ridge. A box over the shaft's edge has only the podium's.
        assert!(s.range_over([1060, 2025], [1140, 2060]).is_some_and(|(l, h)| l < 485 && h >= 499));
        assert_eq!(s.range_over([1040, 2040], [1060, 2070]).unwrap().0, 100);
        assert!(s.range_over([1060, 2030], [1060, 2040]).is_none() && s.range_over([900, 2030], [1060, 2040]).is_none());
        assert!(s.range_over([i32::MIN; 2], [i32::MAX; 2]).is_none());
    }

    #[test]
    fn a_column_past_the_outline_reads_the_roof_beside_it() {
        let s = shape();
        for (x, z, on, roof) in [(997, 2060, [1000, 2060], 100), (1203, 2060, [1200, 2060], 100), (1100, 2125, [1100, 2120], 100), (990, 1990, [1000, 2000], 100)] {
            let (p, inward) = s.project(x, z).unwrap();
            assert!(s.owns(p[0], p[1]) && (0..2).all(|k| (p[k] - on[k]).abs() <= 2), "{x},{z}: {p:?}");
            assert!((inward[0].hypot(inward[1]) - 1.0).abs() < 1e-5);
            assert_eq!(s.eave(x, z).unwrap().0, roof);
        }
        assert_eq!(s.project(1100, 2060).unwrap().0, [1100, 2060], "its own columns stay where they are");
        assert_eq!(s.project(1172, 2060).unwrap().0, [1169, 2060], "out of the courtyard");
        assert!(s.project(5000, 2060).is_none() && s.eave(i32::MIN, i32::MAX).is_none());
        // The shaft stands 5 m back from the west wall and 2 m from the north one.
        assert_eq!((s.eave(997, 2060).unwrap().1, s.eave(1100, 1997).unwrap().1), (false, true));
    }
}

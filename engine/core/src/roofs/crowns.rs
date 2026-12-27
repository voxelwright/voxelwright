//! Offline roof surfaces for towers that no stack of level decks represents (#2580): pitched, sloped and busy crowns.
//! The input is the 5 dm top grid of one building. The output is a map of few planes that share their edges.
//!
//! 1. Windows of the survey propose planes, level ones first. The plane that explains most of what is left goes next.
//! 2. Every sample picks a plane so that height misses plus the length of all edges is least (graph cuts, one plane
//!    against the rest at a time). An edge costs the same at any drop, so a tall step is never smoothed over. A miss
//!    beyond the survey's noise weighs triple for the next 8 dm, so decks a metre apart stay apart.
//! 3. Planes are fitted again to their samples. One that saves less than it costs joins a neighbour.
//! 4. Edges become chains of straight walls shared by both sides, so neighbours can neither overlap nor leave a gap.
//!
//! No step knows a building, and every height comes from samples on that plane.

use std::collections::BTreeMap;

type Point = [i32; 2];
type Ring = Vec<Point>;
type Result<T> = std::result::Result<T, &'static str>;

const NONE: i16 = i16::MIN;
/// A cell outside the building.
const OUT: u16 = u16::MAX;
const MAX_PLANES: usize = 64;
/// Six metres. A sample further off is hardly more wrong, so stray returns cannot buy a surface.
const CAP: i32 = 60;
/// What the survey's own noise may miss by.
const NOISE: i32 = 3;
/// What an edge between two samples must save, in decimetres over samples: side by side, then corner to corner.
/// Together they price a wall near 20 a half metre in any direction.
const EDGE: [i32; 2] = [8, 5];
/// What a plane must save to be kept, and a separate face of a plane that is kept anyway.
const PLANE: i64 = 600;
const FACE: i64 = 100;
/// What a slope must save over a level deck.
const SLOPE: i64 = 400;
/// Samples in the smallest surface that is proposed, 3 square metres.
const SEED: usize = 12;
/// Slopes are stored in this part of a decimetre for each half decimetre of ground.
const FINE: i32 = 8192;
const WAYS: [Point; 8] = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]];

pub struct Survey {
    pub base: i32,
    /// The outer wall, then courtyards.
    pub rings: Vec<Ring>,
    /// In samples, not decimetres.
    pub origin: Point,
    pub width: usize,
    /// `i16::MIN` where nothing was measured.
    pub heights: Vec<i16>,
    /// This building's own ground, measured or not. `prepare` fills it in.
    pub own: Vec<bool>,
}

/// `top` is the height at the middle of the crop, which may lie outside the surface.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Plane {
    pub top: i32,
    pub slope: [i16; 2],
}

/// An edge between two planes, in half metres from the crop's corner. Along +z, `sides[0]` lies towards +x.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Chain {
    pub sides: [u16; 2],
    pub points: Vec<Point>,
}

/// The whole roof. The outline is the building's own and is not repeated here.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Crown {
    pub origin: Point,
    pub size: Point,
    pub planes: Vec<Plane>,
    /// The plane on the crop's low x side from each z on, in half metres.
    pub side: Vec<(i32, u16)>,
    pub chains: Vec<Chain>,
}

fn cross([x, z]: Point, [u, v]: Point, [a, b]: Point) -> i64 {
    i64::from(u - x) * i64::from(b - z) - i64::from(v - z) * i64::from(a - x)
}

fn on(a: Point, b: Point, p: Point) -> bool {
    cross(a, b, p) == 0 && (0..2).all(|i| (a[i].min(b[i])..=a[i].max(b[i])).contains(&p[i]))
}

fn crosses(a: Point, b: Point, c: Point, d: Point) -> bool {
    cross(a, b, c).signum() * cross(a, b, d).signum() < 0 && cross(c, d, a).signum() * cross(c, d, b).signum() < 0
}

/// Even-odd over all rings.
fn inside(rings: &[Ring], [x, z]: [f64; 2]) -> bool {
    let mut hit = false;
    for (a, b) in rings.iter().flat_map(|r| r.iter().zip(r.iter().cycle().skip(1))) {
        let [[ax, az], [bx, bz]] = [a, b].map(|p| p.map(f64::from));
        if (az > z) != (bz > z) && x < ax + (z - az) * (bx - ax) / (bz - az) {
            hit = !hit;
        }
    }
    hit
}

/// The median, held within two decimetres of the commonest height in the densest 6 dm when those have two samples in
/// five. Parapets and plant pull a plain median off the deck.
fn level(sorted: &[i16]) -> i32 {
    let (mut deck, mut start) = (0..0, 0);
    for end in 0..sorted.len() {
        while sorted[end] - sorted[start] > 6 {
            start += 1;
        }
        if end + 1 - start > deck.len() {
            deck = start..end + 1;
        }
    }
    let all = sorted.get(sorted.len() / 2).map_or(0, |&v| i32::from(v));
    let dense = sorted[deck.clone()].chunk_by(|a, b| a == b).max_by_key(|c| c.len()).map_or(all, |c| i32::from(c[0]));
    if deck.len() * 5 >= sorted.len() * 2 { all.clamp(dense - 2, dense + 2) } else { all }
}

/// Weighted least squares for `h = c + a x + b z`.
fn solve(points: impl Iterator<Item = ([f64; 2], f64, f64)>) -> Option<[f64; 3]> {
    let mut m = [[0.0f64; 4]; 3];
    for ([x, z], h, w) in points {
        let row = [1.0, x, z, h];
        for i in 0..3 {
            for j in 0..4 {
                m[i][j] += w * row[i] * row[j];
            }
        }
    }
    for i in 0..3 {
        let pivot = (i..3).max_by(|&a, &b| m[a][i].abs().total_cmp(&m[b][i].abs()))?;
        m.swap(i, pivot);
        if m[i][i].abs() < 1e-6 {
            return None;
        }
        for k in 0..3 {
            if k != i {
                let f = m[k][i] / m[i][i];
                let row = m[i];
                m[k].iter_mut().zip(row).for_each(|(v, r)| *v -= f * r);
            }
        }
    }
    Some([0, 1, 2].map(|i| m[i][3] / m[i][i]))
}

/// The cheapest way to part two sets of cells: Dinic's flow over the grid and its diagonals.
struct Cut {
    wide: i32,
    room: Vec<[i32; 8]>,
    from: Vec<i32>,
    to: Vec<i32>,
    depth: Vec<u32>,
}

impl Cut {
    fn step(&self, i: usize, way: usize) -> usize {
        (i as i32 + WAYS[way][0] + self.wide * WAYS[way][1]) as usize
    }

    /// Marks what the source still reaches. False once the sink is cut off.
    fn flood(&mut self, cells: &[usize]) -> bool {
        self.depth.fill(0);
        let mut queue: Vec<usize> = cells.iter().copied().filter(|&i| self.from[i] > 0).collect();
        queue.iter().for_each(|&i| self.depth[i] = 1);
        let (mut at, mut open) = (0, false);
        while let Some(&i) = queue.get(at) {
            at += 1;
            open |= self.to[i] > 0;
            for way in 0..8 {
                if self.room[i][way] > 0 {
                    let j = self.step(i, way);
                    if self.depth[j] == 0 {
                        self.depth[j] = self.depth[i] + 1;
                        queue.push(j);
                    }
                }
            }
        }
        open
    }

    fn run(&mut self, cells: &[usize]) {
        let mut next = vec![0u8; self.room.len()];
        let mut path: Vec<(usize, usize)> = vec![];
        while self.flood(cells) {
            cells.iter().for_each(|&i| next[i] = 0);
            for &start in cells {
                path.clear();
                let mut at = start;
                while self.from[start] > 0 {
                    if self.to[at] > 0 {
                        let most = path.iter().map(|&(i, way)| self.room[i][way]).min().unwrap_or(i32::MAX);
                        let flow = most.min(self.from[start]).min(self.to[at]);
                        self.from[start] -= flow;
                        self.to[at] -= flow;
                        for &(i, way) in &path {
                            let j = self.step(i, way);
                            self.room[i][way] -= flow;
                            self.room[j][way ^ 1] += flow;
                        }
                        path.clear();
                        at = start;
                    } else if next[at] < 8 {
                        let way = usize::from(next[at]);
                        let ahead = self.room[at][way] > 0 && self.depth[self.step(at, way)] == self.depth[at] + 1;
                        if ahead {
                            path.push((at, way));
                            at = self.step(at, way);
                        } else {
                            next[at] += 1;
                        }
                    } else if let Some((i, _)) = path.pop() {
                        next[i] += 1;
                        at = i;
                    } else {
                        break;
                    }
                }
            }
        }
    }
}

impl Survey {
    /// A sample's middle in half decimetres.
    pub fn centre(&self, i: usize) -> Point {
        let cell = [i % self.width, i / self.width];
        [0, 1].map(|k| 10 * (self.origin[k] + cell[k] as i32) + 5)
    }

    pub fn samples(&self) -> impl Iterator<Item = usize> + '_ {
        (0..self.heights.len()).filter(|&i| self.heights[i] != NONE)
    }

    pub fn near(&self, i: usize, r: usize) -> impl Iterator<Item = usize> + '_ {
        let w = self.width;
        let (x, z) = (i % w, i / w);
        (z.saturating_sub(r)..=(z + r).min(self.heights.len() / w - 1))
            .flat_map(move |j| (x.saturating_sub(r)..=(x + r).min(w - 1)).map(move |k| j * w + k))
    }

    fn size(&self) -> Point {
        [self.width as i32, (self.heights.len() / self.width) as i32]
    }

    /// Keeps only samples that belong to this building alone.
    pub fn prepare(&mut self, neighbours: &[Vec<Ring>]) -> Result<()> {
        let far = |r: &Ring| r.iter().flatten().any(|v| v.unsigned_abs() > 10_000_000);
        if !(1..=512).contains(&self.width)
            || !self.heights.len().is_multiple_of(self.width)
            || !(1..=512).contains(&(self.heights.len() / self.width))
            || self.origin.iter().any(|v| v.unsigned_abs() > 2_000_000)
            || !(-5000..=20000).contains(&self.base)
            || !(1..=32).contains(&self.rings.len())
            || self.rings.iter().any(|r| r.len() < 3)
            || self.rings.iter().chain(neighbours.iter().flatten()).any(far)
        {
            return Err("invalid survey bounds");
        }
        let size = self.size();
        // A cell is left free all around, so every edge of the roof has two sides.
        let covered =
            |p: &Point| (0..2).all(|k| (5 * self.origin[k] + 5..=5 * (self.origin[k] + size[k]) - 5).contains(&p[k]));
        if !self.rings.iter().flatten().all(covered) {
            return Err("incomplete crop");
        }
        self.own = vec![false; self.heights.len()];
        for i in 0..self.heights.len() {
            let p = self.centre(i).map(|v| f64::from(v) / 2.0);
            self.own[i] = inside(&self.rings, p) && !neighbours.iter().any(|n| inside(n, p));
            if !self.own[i] || !(16..=4000).contains(&(i32::from(self.heights[i]) - self.base)) {
                self.heights[i] = NONE;
            }
        }
        // A blank over 16 square metres could hide a mass.
        let blank = |i: usize| self.own[i] && self.heights[i] == NONE;
        if (0..self.own.len()).any(|i| blank(i) && self.near(i, 4).filter(|&j| blank(j)).count() > 64) {
            return Err("unobserved roof");
        }
        let total = self.own.iter().filter(|&&v| v).count();
        if total < 36 || self.samples().count() * 10 < total * 9 {
            return Err("insufficient roof coverage");
        }
        Ok(())
    }

    /// Blanks 1 m squares every 3 m, starting `a` and `b` samples along, and returns what was there.
    pub fn hide(&mut self, a: i32, b: i32) -> Vec<(usize, i16)> {
        let falls = |v: i32, by: i32| ((v - 5) / 10 + by).rem_euclid(6) < 2;
        let hidden: Vec<(usize, i16)> = self
            .samples()
            .filter(|&i| falls(self.centre(i)[0], a) && falls(self.centre(i)[1], b))
            .map(|i| (i, self.heights[i]))
            .collect();
        hidden.iter().for_each(|&(i, _)| self.heights[i] = NONE);
        hidden
    }

    pub fn show(&mut self, hidden: Vec<(usize, i16)>) {
        hidden.into_iter().for_each(|(i, h)| self.heights[i] = h);
    }

    fn middle(&self) -> Point {
        let size = self.size();
        [0, 1].map(|k| 10 * self.origin[k] + 5 * size[k])
    }

    fn off(&self, plane: Plane, i: usize) -> i32 {
        if self.heights[i] == NONE {
            return 0;
        }
        (i32::from(self.heights[i]) - plane.at(self.middle(), self.centre(i))).abs().min(CAP)
    }

    /// What it costs to draw a sample on this plane. A metre is a real step, not noise, and has to outweigh the walls of a
    /// strip a metre wide. Past `CAP` the price still creeps up, so that a wall among scattered returns ends up between
    /// the high ones and the low ones and not wherever it is shortest.
    fn loss(&self, plane: Plane, i: usize) -> i32 {
        if self.heights[i] == NONE {
            return 0;
        }
        let off = (i32::from(self.heights[i]) - plane.at(self.middle(), self.centre(i))).abs();
        off.min(CAP) + (2 * (off - NOISE)).clamp(0, 16) + (off - CAP).max(0) / 8
    }

    fn error(&self, plane: Plane, cells: &[usize]) -> i64 {
        cells.iter().map(|&i| i64::from(self.loss(plane, i))).sum()
    }

    /// A plane through the given cells that ignores what stands on it, from a first guess.
    fn lean(&self, cells: &[usize], guess: Plane) -> Option<Plane> {
        let mid = self.middle();
        let every = cells.len().div_ceil(1500);
        let mut plane = guess;
        for round in 0..6 {
            let wide = [60.0, 40.0, 20.0, 10.0, 10.0, 10.0][round];
            let seen = cells.iter().step_by(every).filter(|&&i| self.heights[i] != NONE).filter_map(|&i| {
                let (p, h) = (self.centre(i), f64::from(self.heights[i]));
                let off = (h - f64::from(plane.at(mid, p))).abs();
                (off <= wide).then(|| ([0, 1].map(|k| f64::from(p[k] - mid[k])), h, 1.0 / off.max(1.0)))
            });
            let [c, a, b] = solve(seen)?;
            let slope = [a, b].map(|v| (v * f64::from(FINE)).round());
            if slope.iter().any(|v| v.abs() > 32_000.0) || c.abs() > 1e6 {
                return None;
            }
            plane = Plane { top: c.round() as i32, slope: slope.map(|v| v as i16) };
        }
        Some(plane)
    }

    /// Whether the roof itself climbs as the plane does. Under a plane laid across two decks each sample still has the
    /// height of its neighbours. Compares pairs of samples far enough apart for the plane to rise 4 dm, or 12 m apart if it rises 2 dm by then.
    fn climbs(&self, plane: Plane, cells: &[usize]) -> bool {
        let mid = self.middle();
        let steep = usize::from(plane.slope[1].unsigned_abs() > plane.slope[0].unsigned_abs());
        let rise = 10.0 * f64::from(plane.slope[steep]) / f64::from(FINE);
        let apart = ((4.0 / rise.abs()).ceil() as usize).clamp(3, 24);
        if rise.abs() * (apart as f64) < 2.0 {
            return false;
        }
        let mut mine = vec![false; self.own.len()];
        let fits = |i: usize| (i32::from(self.heights[i]) - plane.at(mid, self.centre(i))).abs() <= 10;
        cells.iter().filter(|&&i| self.heights[i] != NONE && fits(i)).for_each(|&i| mine[i] = true);
        let step = apart * [1, self.width][steep];
        let climb = rise * apart as f64;
        let (mut pairs, mut with) = (0, 0);
        for &i in cells.iter().filter(|&&i| mine[i] && mine.get(i + step) == Some(&true)) {
            let seen = f64::from(self.heights[i + step]) - f64::from(self.heights[i]);
            pairs += 1;
            with += usize::from((seen - climb).abs() < seen.abs());
        }
        pairs >= SEED && with * 5 >= pairs * 3
    }

    /// The best plane for these cells and its price. A slope must earn its place over a level deck.
    fn best(&self, cells: &[usize], guesses: &[Plane]) -> (Plane, i64) {
        let mut sorted: Vec<i16> = cells.iter().map(|&i| self.heights[i]).filter(|&h| h != NONE).collect();
        sorted.sort_unstable();
        let flat = Plane { top: level(&sorted), slope: [0; 2] };
        let mut best = (flat, self.error(flat, cells));
        for &guess in guesses.iter().chain([&flat]) {
            if let Some(plane) = self.lean(cells, guess) {
                let price = self.error(plane, cells) + SLOPE;
                if price < best.1 && self.climbs(plane, cells) {
                    best = (plane, price);
                }
            }
        }
        best
    }

    /// Planes read from windows of 3.5 and 6.5 m, in the order in which they explain the most new roof.
    fn seeds(&self, mut free: Vec<bool>) -> Vec<Plane> {
        let mid = self.middle();
        let mut queue: Vec<(usize, usize, Plane)> = vec![];
        for i in self.samples().filter(|&i| free[i] && (i % self.width).is_multiple_of(3) && (i / self.width).is_multiple_of(3)) {
            for r in [3, 6] {
                let window: Vec<usize> = self.near(i, r).filter(|&j| self.heights[j] != NONE).collect();
                let flat = Plane { top: self.heights[i].into(), slope: [0; 2] };
                let mut found = vec![flat];
                if let Some(plane) = self.lean(&window, flat) {
                    let hits = window.iter().filter(|&&j| self.off(plane, j) <= 4).count();
                    if hits * 5 >= window.len() * 3 {
                        found.push(plane);
                    }
                }
                queue.extend(found.into_iter().map(|p| (usize::MAX, i, p)));
            }
        }
        queue.sort_unstable();
        queue.dedup();
        let mut seen = vec![0u32; free.len()];
        let mut mark = 0;
        let mut planes = vec![];
        // What a plane explains only shrinks, so an old count is a ceiling and few need counting again.
        let mut heap: std::collections::BinaryHeap<_> = queue.into_iter().collect();
        while let Some((_, i, plane)) = heap.pop() {
            mark += 1;
            let part = self.patch(i, plane, mid, &free, &mut seen, mark);
            // A level deck is preferred over a slope that explains no more than a tenth more.
            let score = if plane.slope == [0; 2] { part.len() * 11 / 10 } else { part.len() };
            if part.len() < SEED {
                continue;
            }
            if heap.peek().is_some_and(|next| next.0 > score) {
                heap.push((score, i, plane));
                continue;
            }
            part.iter().for_each(|&j| free[j] = false);
            planes.push(self.best(&part, &[plane]).0);
            if planes.len() == 2 * MAX_PLANES {
                break;
            }
        }
        planes
    }

    /// The connected samples around `i` within 4 dm of the plane that no earlier plane explains.
    fn patch(&self, i: usize, plane: Plane, mid: Point, free: &[bool], seen: &mut [u32], mark: u32) -> Vec<usize> {
        let fits = |j: usize| {
            let off = i32::from(self.heights[j]) - plane.at(mid, self.centre(j));
            free[j] && self.heights[j] != NONE && off.abs() <= 4
        };
        let mut part = vec![];
        if fits(i) {
            part.push(i);
            seen[i] = mark;
        }
        let mut at = 0;
        while let Some(&j) = part.get(at) {
            at += 1;
            for k in [j - 1, j + 1, j - self.width, j + self.width] {
                if seen[k] != mark && fits(k) {
                    seen[k] = mark;
                    part.push(k);
                }
            }
        }
        part
    }

    /// Neighbours of a cell within the building and the price of an edge to each. `prepare` keeps the border free.
    fn beside(&self, i: usize) -> impl Iterator<Item = (usize, usize, i32)> + '_ {
        (0..8).filter_map(move |way| {
            let j = (i as i32 + WAYS[way][0] + self.width as i32 * WAYS[way][1]) as usize;
            self.own[j].then_some((way, j, EDGE[way / 4]))
        })
    }

    /// Height misses and edges over the building's cells.
    fn cost(&self, planes: &[Plane], labels: &[u16], cells: &[usize]) -> i64 {
        let ahead = |&(way, _, _): &(usize, usize, i32)| way % 2 == 0;
        let edges = |i: usize| self.beside(i).filter(ahead).filter(move |&(_, j, _)| labels[i] != labels[j]);
        let height = |i: usize| i64::from(self.loss(planes[usize::from(labels[i])], i));
        cells.iter().map(|&i| height(i) + edges(i).map(|e| i64::from(e.2)).sum::<i64>()).sum()
    }

    /// Lets one plane take whatever cells make the whole cheaper. True when it took any.
    fn expand(&self, planes: &[Plane], labels: &mut [u16], cells: &[usize], new: u16) -> bool {
        let n = labels.len();
        let (wide, depth) = (self.width as i32, vec![0; n]);
        let mut cut = Cut { wide, room: vec![[0; 8]; n], from: vec![0; n], to: vec![0; n], depth };
        for &i in cells {
            let old = labels[i];
            let mut change = self.loss(planes[usize::from(new)], i) - self.loss(planes[usize::from(old)], i);
            for (way, j, price) in self.beside(i) {
                let differ = |a: u16, b: u16| i32::from(a != b) * price;
                // Each pair is counted once, from its first cell. Its second cell takes back what the first one paid.
                if way % 2 == 0 {
                    let (stay, leave) = (differ(old, labels[j]), differ(new, labels[j]));
                    change += leave - stay;
                    cut.room[i][way] = differ(old, new) + leave - stay;
                } else {
                    change -= differ(new, old);
                }
            }
            (cut.from[i], cut.to[i]) = (change.max(0), (-change).max(0));
        }
        cut.run(cells);
        let mut other = labels.to_vec();
        cells.iter().filter(|&&i| cut.depth[i] == 0).for_each(|&i| other[i] = new);
        let better = self.cost(planes, &other, cells) < self.cost(planes, labels, cells);
        if better {
            labels.copy_from_slice(&other);
        }
        better
    }

    /// Connected cells of one plane, corner to corner not counted.
    fn faces(&self, labels: &[u16]) -> Vec<Vec<usize>> {
        let mut seen = vec![false; labels.len()];
        let mut faces = vec![];
        for start in (0..labels.len()).filter(|&i| labels[i] != OUT) {
            if seen[start] {
                continue;
            }
            seen[start] = true;
            let mut face = vec![start];
            let mut at = 0;
            while let Some(&i) = face.get(at) {
                at += 1;
                for j in [i - 1, i + 1, i - self.width, i + self.width] {
                    if !seen[j] && labels[j] == labels[start] {
                        seen[j] = true;
                        face.push(j);
                    }
                }
            }
            faces.push(face);
        }
        faces
    }

    /// Hands every face that saves less than its price to the neighbour that takes it cheapest.
    fn absorb(&self, planes: &[Plane], labels: &mut [u16]) -> bool {
        let mut any = false;
        let mut faces = self.faces(labels);
        faces.sort_by_key(Vec::len);
        for face in faces {
            let own = labels[face[0]];
            let whole = face.len() == labels.iter().filter(|&&l| l == own).count();
            // What the edges towards each neighbour cost now. They vanish towards the one that takes the face.
            let mut walls: BTreeMap<u16, i64> = BTreeMap::new();
            for (_, j, price) in face.iter().flat_map(|&i| self.beside(i)).filter(|e| labels[e.1] != own) {
                *walls.entry(labels[j]).or_default() += i64::from(price);
            }
            let now = self.error(planes[usize::from(own)], &face);
            let more = |l: u16, wall: i64| self.error(planes[usize::from(l)], &face) - now - wall;
            let least = walls.iter().map(|(&l, &wall)| (more(l, wall), l)).min();
            if let Some((_, l)) = least.filter(|m| m.0 < if whole { PLANE + FACE } else { FACE }) {
                face.iter().for_each(|&i| labels[i] = l);
                any = true;
            }
        }
        any
    }

    /// Fits every plane to its cells and drops those without any.
    fn refit(&self, planes: &mut Vec<Plane>, labels: &mut [u16]) {
        let mut cells = vec![vec![]; planes.len()];
        (0..labels.len()).filter(|&i| labels[i] != OUT).for_each(|i| cells[usize::from(labels[i])].push(i));
        let mut kept: Vec<Plane> = vec![];
        for (old, cells) in planes.iter().zip(&cells) {
            if cells.iter().any(|&i| self.heights[i] != NONE) {
                let new = self.best(cells, &[*old]).0;
                // Two sets that settle on one plane become one.
                let at = kept.iter().position(|&p| p == new).unwrap_or(kept.len());
                if at == kept.len() {
                    kept.push(new);
                }
                cells.iter().for_each(|&i| labels[i] = at as u16);
            } else {
                // Only unmeasured ground, which costs no error on any plane. The next expansion gives it to a neighbour.
                cells.iter().for_each(|&i| labels[i] = 0);
            }
        }
        *planes = kept;
    }

    /// Joins neighbours while one plane for both costs less than two and the edge between them.
    fn merge(&self, planes: &mut [Plane], labels: &mut [u16]) -> bool {
        let mut any = false;
        let mut known: BTreeMap<(u16, u16), (i64, Plane)> = BTreeMap::new();
        loop {
            let mut walls: BTreeMap<(u16, u16), i64> = BTreeMap::new();
            let mut cells = vec![vec![]; planes.len()];
            for i in (0..labels.len()).filter(|&i| labels[i] != OUT) {
                cells[usize::from(labels[i])].push(i);
                for (_, j, price) in self.beside(i).filter(|e| labels[e.1] > labels[i]) {
                    *walls.entry((labels[i], labels[j])).or_default() += i64::from(price);
                }
            }
            let mut least: Option<(i64, (u16, u16), Plane)> = None;
            for (&(a, b), wall) in &walls {
                let (more, plane) = *known.entry((a, b)).or_insert_with(|| {
                    let [p, q] = [a, b].map(usize::from);
                    let both = [cells[p].as_slice(), cells[q].as_slice()].concat();
                    let price = |p: Plane| if p.slope == [0; 2] { 0 } else { SLOPE };
                    let now = [p, q].iter().map(|&k| self.error(planes[k], &cells[k]) + price(planes[k])).sum::<i64>();
                    let (plane, cost) = self.best(&both, &[planes[p], planes[q]]);
                    (cost - now, plane)
                });
                let gain = more - wall - PLANE;
                if gain < 0 && least.is_none_or(|l| gain < l.0) {
                    least = Some((gain, (a, b), plane));
                }
            }
            let Some((_, (a, b), plane)) = least else { return any };
            planes[usize::from(a)] = plane;
            labels.iter_mut().filter(|l| **l == b).for_each(|l| *l = a);
            known.retain(|&(p, q), _| ![p, q].iter().any(|l| [a, b].contains(l)));
            any = true;
        }
    }

    /// Fits the roof. Ask `support` how well each face is measured.
    pub fn crown(&self) -> Result<Crown> {
        let mut planes = self.seeds(self.own.clone());
        if planes.is_empty() {
            return Err("no surface");
        }
        let cells: Vec<usize> = (0..self.own.len()).filter(|&i| self.own[i]).collect();
        let mut labels = vec![OUT; self.own.len()];
        for &i in &cells {
            labels[i] = (0..planes.len()).min_by_key(|&l| self.off(planes[l], i)).unwrap_or(0) as u16;
        }
        for round in 0..5 {
            // Samples a metre or more off propose again, now that their surroundings are settled.
            let mut fresh = 0;
            if round > 0 && planes.len() < MAX_PLANES {
                let missed = |i: usize| self.own[i] && self.off(planes[usize::from(labels[i])], i) > 10;
                let more = self.seeds((0..self.own.len()).map(missed).collect());
                fresh = more.len().min(MAX_PLANES - planes.len());
                planes.extend(more.into_iter().take(fresh));
            }
            let before = labels.clone();
            for _ in 0..4 {
                let mut any = false;
                for l in 0..planes.len() {
                    any |= self.expand(&planes, &mut labels, &cells, l as u16);
                }
                if !any {
                    break;
                }
            }
            self.refit(&mut planes, &mut labels);
            let fewer = self.merge(&mut planes, &mut labels) | self.absorb(&planes, &mut labels);
            self.refit(&mut planes, &mut labels);
            if !fewer && (fresh == 0 || round > 0 && labels == before) {
                break;
            }
        }
        if planes.len() > MAX_PLANES {
            return Err("too many surfaces");
        }
        self.trace(&planes, &labels)
    }

    /// Turns the labels into shared walls, each as straight as its cells allow.
    fn trace(&self, planes: &[Plane], labels: &[u16]) -> Result<Crown> {
        let mut full = labels.to_vec();
        self.spread(&mut full);
        let planes = planes.to_vec();
        let mut crown = Crown { origin: self.origin, size: self.size(), planes, side: vec![], chains: vec![] };
        for (z, row) in full.chunks(self.width).enumerate() {
            if crown.side.last().is_none_or(|s| s.1 != row[0]) {
                crown.side.push((z as i32, row[0]));
            }
        }
        let steps = chains(&full, self.width);
        let mut loose = vec![4; steps.len()];
        // Straight walls may cross where a surface is thin. Those go back towards the cells' own steps.
        for _ in 0..12 {
            crown.chains = steps
                .iter()
                .zip(&loose)
                .map(|(c, &most)| Chain { sides: c.sides, points: straight(&c.points, f64::from(most) / 4.0) })
                .collect();
            let mut bad = tangled(&crown.chains);
            for i in (0..full.len()).filter(|&i| self.own[i]) {
                let l = crown.surface(self.centre(i)).ok_or("lost surface")?;
                if !self.near(i, 1).any(|j| full[j] == l) {
                    let own = |c: &Chain| c.sides.contains(&l) || c.sides.contains(&full[i]);
                    bad.extend((0..steps.len()).filter(|&k| own(&steps[k])));
                }
            }
            if bad.is_empty() {
                return Ok(crown);
            }
            if bad.iter().all(|&k| loose[k] == 0) {
                break;
            }
            bad.iter().for_each(|&k| loose[k] = (loose[k] - 1).max(0));
        }
        Err("tangled edges")
    }

    /// Gives each cell off the roof the label of the nearest one on it.
    fn spread(&self, labels: &mut [u16]) {
        let mut queue: Vec<usize> = (0..labels.len()).filter(|&i| labels[i] != OUT).collect();
        let mut at = 0;
        while let Some(&i) = queue.get(at) {
            at += 1;
            for j in self.near(i, 1) {
                if labels[j] == OUT && (j % self.width == i % self.width || j / self.width == i / self.width) {
                    labels[j] = labels[i];
                    queue.push(j);
                }
            }
        }
    }

    /// The plane and the measured samples of every face, largest first.
    pub fn surfaces(&self, crown: &Crown) -> Vec<(u16, Vec<usize>)> {
        let label = |i: usize| if self.own[i] { crown.surface(self.centre(i)).unwrap_or(OUT) } else { OUT };
        let labels: Vec<u16> = (0..self.own.len()).map(label).collect();
        let measured = |f: Vec<usize>| (labels[f[0]], f.into_iter().filter(|&i| self.heights[i] != NONE).collect());
        let mut faces: Vec<(u16, Vec<usize>)> = self.faces(&labels).into_iter().map(measured).collect();
        faces.sort_by_key(|f| std::cmp::Reverse(f.1.len()));
        faces
    }
}

/// Walls between unlike cells, cut where three or more surfaces meet and at the crop's border.
fn chains(labels: &[u16], w: usize) -> Vec<Chain> {
    let h = labels.len() / w;
    let at = |x: i32, z: i32| labels[z as usize * w + x as usize];
    let ahead = [[1, 0], [0, 1], [-1, 0], [0, -1]];
    // The two cells beside a step from a corner, or none along the border and between equals.
    let sides = |[x, z]: Point, way: usize| {
        let ([u, v], [p, q]) = match way {
            0 => ([x, z - 1], [x, z]),
            1 => ([x, z], [x - 1, z]),
            2 => ([x - 1, z], [x - 1, z - 1]),
            _ => ([x - 1, z - 1], [x, z - 1]),
        };
        let inner = |x: i32, z: i32| (0..w as i32).contains(&x) && (0..h as i32).contains(&z);
        (inner(u, v) && inner(p, q)).then(|| [at(u, v), at(p, q)]).filter(|s| s[0] != s[1])
    };
    let key = |[x, z]: Point, way: usize| (z as usize * (w + 1) + x as usize) * 4 + way;
    let mut used = vec![false; (w + 1) * (h + 1) * 4];
    let mut out = vec![];
    let corners = || (0..=h as i32).flat_map(|z| (0..=w as i32).map(move |x| [x, z]));
    let ways = |p: Point| (0..4).filter(move |&way| sides(p, way).is_some());
    let joint = |p: Point| ways(p).count() != 2;
    let mut follow = |start: Point, first: usize, used: &mut Vec<bool>| {
        let Some(pair) = sides(start, first) else { return };
        let (mut p, mut way, mut points) = (start, first, vec![start]);
        loop {
            used[key(p, way)] = true;
            p = [p[0] + ahead[way][0], p[1] + ahead[way][1]];
            used[key(p, (way + 2) % 4)] = true;
            points.push(p);
            if p == start || joint(p) {
                break;
            }
            let back = (way + 2) % 4;
            let Some(next) = ways(p).find(|&n| n != back) else { break };
            way = next;
        }
        out.push(Chain { sides: pair, points });
    };
    for ends in [true, false] {
        for p in corners() {
            for way in 0..4 {
                if (!ends || joint(p)) && sides(p, way).is_some() && !used[key(p, way)] {
                    follow(p, way, &mut used);
                }
            }
        }
    }
    out
}

/// Drops corners while the wall stays within `most` samples of every step.
fn straight(points: &[Point], most: f64) -> Vec<Point> {
    fn part(points: &[Point], most: f64, out: &mut Vec<Point>) {
        let (Some(&a), Some(&b)) = (points.first(), points.last()) else { return };
        let long = f64::from((b[0] - a[0]).pow(2) + (b[1] - a[1]).pow(2)).sqrt();
        let off = |p: Point| match long {
            0.0 => f64::from((p[0] - a[0]).pow(2) + (p[1] - a[1]).pow(2)).sqrt(),
            _ => cross(a, b, p).abs() as f64 / long,
        };
        let far = (1..points.len() - 1).map(|i| (off(points[i]), i)).max_by(|p, q| p.0.total_cmp(&q.0).then(q.1.cmp(&p.1)));
        match far {
            Some((d, i)) if d > most + 1e-9 => {
                part(&points[..=i], most, out);
                part(&points[i..], most, out);
            }
            _ => out.push(b),
        }
    }
    let mut out = vec![points[0]];
    part(points, most, &mut out);
    out
}

/// Chains with a wall that crosses, touches or repeats another one.
fn tangled(chains: &[Chain]) -> std::collections::BTreeSet<usize> {
    let walls: Vec<(usize, Point, Point)> =
        chains.iter().enumerate().flat_map(|(i, c)| c.points.windows(2).map(move |w| (i, w[0], w[1]))).collect();
    let mut bad = std::collections::BTreeSet::new();
    for (k, &(i, a, b)) in walls.iter().enumerate() {
        for &(j, c, d) in &walls[k + 1..] {
            let apart = (0..2).any(|n| a[n].max(b[n]) < c[n].min(d[n]) || c[n].max(d[n]) < a[n].min(b[n]));
            let touch = |p: Point, a: Point, b: Point| p != a && p != b && on(a, b, p);
            if !apart
                && (crosses(a, b, c, d)
                    || [a, b].iter().any(|&p| touch(p, c, d))
                    || [c, d].iter().any(|&p| touch(p, a, b))
                    || (a, b) == (c, d)
                    || (a, b) == (d, c))
            {
                bad.extend([i, j]);
            }
        }
    }
    // A closed wall needs three corners.
    bad.extend((0..chains.len()).filter(|&i| {
        let p = &chains[i].points;
        p.first() == p.last() && p.len() < 4
    }));
    bad
}

impl Plane {
    /// The height at a point, both points in half decimetres.
    pub fn at(self, middle: Point, p: Point) -> i32 {
        let rise: i64 = (0..2).map(|k| i64::from(self.slope[k]) * i64::from(p[k] - middle[k])).sum();
        self.top + (rise + i64::from(FINE / 2)).div_euclid(i64::from(FINE)) as i32
    }
}

impl Crown {
    /// The plane over a point in half decimetres, whether or not the point is on the building.
    pub fn surface(&self, p: Point) -> Option<u16> {
        let [x, z] = [0, 1].map(|k| i64::from(p[k] - 10 * self.origin[k]));
        let mut best: Option<(f64, u16)> = None;
        for c in &self.chains {
            for w in c.points.windows(2) {
                let [[ax, az], [bx, bz]] = [w[0], w[1]].map(|p| p.map(|v| i64::from(v) * 10));
                if (az > z) != (bz > z) {
                    let at = ax as f64 + (z - az) as f64 * (bx - ax) as f64 / (bz - az) as f64;
                    if at <= x as f64 && best.is_none_or(|b| at > b.0) {
                        best = Some((at, c.sides[usize::from(bz < az)]));
                    }
                }
            }
        }
        best.map(|b| b.1).or_else(|| self.side.iter().rev().find(|s| i64::from(s.0) * 10 <= z).map(|s| s.1))
    }

    /// The roof's height at a point in half decimetres.
    pub fn height(&self, p: Point) -> Option<i32> {
        let middle = [0, 1].map(|k| 10 * self.origin[k] + 5 * self.size[k]);
        Some(self.planes.get(usize::from(self.surface(p)?))?.at(middle, p))
    }

    /// The proposed record: whole numbers, seven bits a byte, small ones first.
    pub fn encode(&self) -> Vec<u8> {
        fn put(out: &mut Vec<u8>, v: i32) {
            let mut v = ((v << 1) ^ (v >> 31)) as u32;
            while v > 127 {
                out.push(v as u8 | 128);
                v >>= 7;
            }
            out.push(v as u8);
        }
        let mut words = vec![self.origin[0], self.origin[1], self.size[0], self.size[1], self.planes.len() as i32];
        let mut last = 0;
        for p in &self.planes {
            words.extend([p.top - last, p.slope[0].into(), p.slope[1].into()]);
            last = p.top;
        }
        words.push(self.side.len() as i32);
        words.extend(self.side.iter().flat_map(|s| [s.0, s.1.into()]));
        words.push(self.chains.len() as i32);
        let mut at = [0, 0];
        for c in &self.chains {
            words.extend([c.sides[0].into(), c.sides[1].into(), c.points.len() as i32]);
            for p in &c.points {
                words.extend([p[0] - at[0], p[1] - at[1]]);
                at = *p;
            }
        }
        let mut out = vec![];
        words.into_iter().for_each(|v| put(&mut out, v));
        out
    }

    /// Reads a record and refuses one that is cut short, too long or out of bounds.
    pub fn decode(bytes: &[u8]) -> Option<Crown> {
        let mut bytes = bytes.iter();
        let mut next = || {
            let mut v = 0u32;
            for shift in [0, 7, 14, 21, 28] {
                let b = *bytes.next()?;
                v |= u32::from(b & 127) << shift;
                if b < 128 {
                    return Some((v >> 1) as i32 ^ -((v & 1) as i32));
                }
            }
            None
        };
        fn upto(v: Option<i32>, most: i32) -> Option<i32> {
            v.filter(|v| (0..=most).contains(v))
        }
        let origin = [next()?, next()?];
        let size = [upto(next(), 512)?, upto(next(), 512)?];
        if origin.iter().any(|v| v.unsigned_abs() > 2_000_000) || size.contains(&0) {
            return None;
        }
        let count = upto(next(), MAX_PLANES as i32)?;
        let mut last = 0i32;
        let mut planes = vec![];
        for _ in 0..count {
            last = last.checked_add(next()?).filter(|v| v.unsigned_abs() < 1_000_000)?;
            planes.push(Plane { top: last, slope: [i16::try_from(next()?).ok()?, i16::try_from(next()?).ok()?] });
        }
        let mut side = vec![];
        for _ in 0..upto(next(), size[1])? {
            side.push((upto(next(), size[1] - 1)?, upto(next(), count - 1)? as u16));
        }
        if side.first().is_none_or(|s| s.0 != 0) || side.windows(2).any(|s| s[1].0 <= s[0].0) {
            return None;
        }
        let mut at = [0i32, 0];
        let mut chains = vec![];
        for _ in 0..upto(next(), 4096)? {
            let sides = [upto(next(), count - 1)? as u16, upto(next(), count - 1)? as u16];
            let mut points = vec![];
            for _ in 0..upto(next(), 4096).filter(|&n| n > 1)? {
                at = [upto(at[0].checked_add(next()?), size[0])?, upto(at[1].checked_add(next()?), size[1])?];
                points.push(at);
            }
            chains.push(Chain { sides, points });
        }
        bytes.next().is_none().then_some(Crown { origin, size, planes, side, chains })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(x: i32, z: i32, u: i32, v: i32) -> Ring {
        vec![[x, z], [u, z], [u, v], [x, v]]
    }

    /// Samples `roof` over an outline, on ground at 0. Points are in decimetres.
    fn survey(rings: Vec<Ring>, roof: impl Fn(f64, f64) -> f64) -> Survey {
        let all = || rings.iter().flatten();
        let low = [0, 1].map(|k| all().map(|p| p[k]).min().unwrap().div_euclid(5) - 2);
        let high = [0, 1].map(|k| all().map(|p| p[k]).max().unwrap().div_euclid(5) + 3);
        let width = (high[0] - low[0]) as usize;
        let cells = width * (high[1] - low[1]) as usize;
        let mut s = Survey { base: 0, rings, origin: low, width, heights: vec![0; cells], own: vec![] };
        for i in 0..cells {
            let [x, z] = s.centre(i).map(|v| f64::from(v) / 2.0);
            s.heights[i] = roof(x, z).round() as i16;
        }
        s
    }

    /// Uneven returns of up to 2 dm, and a stray one 9 m up now and then.
    fn noisy(s: &mut Survey) {
        let mut seed = 7u32;
        for h in &mut s.heights {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            *h += ((seed >> 24) % 5) as i16 - 2 + if (seed >> 12).is_multiple_of(97) { 90 } else { 0 };
        }
    }

    fn fit(s: &mut Survey) -> Crown {
        s.prepare(&[]).unwrap();
        s.crown().unwrap()
    }

    /// Cells drawn more than `most` decimetres from the true roof.
    fn wrong(s: &Survey, crown: &Crown, most: f64, roof: impl Fn(f64, f64) -> f64) -> usize {
        let off = |&i: &usize| {
            let p = s.centre(i);
            let [x, z] = p.map(|v| f64::from(v) / 2.0);
            (f64::from(crown.height(p).unwrap()) - roof(x, z)).abs() > most
        };
        (0..s.own.len()).filter(|&i| s.own[i]).filter(off).count()
    }

    fn sloped(crown: &Crown) -> usize {
        crown.planes.iter().filter(|p| p.slope != [0; 2]).count()
    }

    /// Two pitches with a ridge at z = 100, a plant room through the ridge and a lower wing 40 m down.
    fn pitched(x: f64, z: f64) -> f64 {
        if x > 300.0 {
            600.0
        } else if (100.0..160.0).contains(&x) && (70.0..130.0).contains(&z) {
            1130.0
        } else {
            1080.0 - (z - 100.0).abs() * 0.8
        }
    }

    #[test]
    fn a_noisy_pitched_crown_keeps_its_slopes_and_its_tall_step() {
        let mut s = survey(vec![block(0, 0, 400, 200)], pitched);
        noisy(&mut s);
        let crown = fit(&mut s);
        assert_eq!((crown.planes.len(), sloped(&crown)), (4, 2), "{:?}", crown.planes);
        assert!(wrong(&s, &crown, 2.0, pitched) * 50 < s.samples().count());
        assert!(crown.encode().len() < 150);
        // Both pitches, the plant room and the wing, each in one piece.
        let faces: Vec<usize> = s.surfaces(&crown).iter().map(|f| f.1.len()).collect();
        assert_eq!((faces.len(), faces.iter().sum::<usize>()), (4, s.samples().count()));
    }

    #[test]
    fn a_turned_pitch_keeps_its_ridge() {
        let ring = [[0, 0], [320, 240], [200, 400], [-120, 160]].to_vec();
        // Across the building, in decimetres from its long wall. Its walls run along the 3-4-5 triangle.
        let roof = |x: f64, z: f64| 1000.0 - ((4.0 * z - 3.0 * x) / 5.0 - 100.0).abs() * 0.6;
        let mut s = survey(vec![ring], roof);
        noisy(&mut s);
        let crown = fit(&mut s);
        assert_eq!((crown.planes.len(), sloped(&crown)), (2, 2));
        // A straight wall may leave the ridge by half a metre, where the wrong pitch is 6 dm too high.
        assert!(wrong(&s, &crown, 2.0, roof) * 50 < s.samples().count());
        assert!(wrong(&s, &crown, 7.0, roof) <= 2);
    }

    #[test]
    fn stepped_decks_stay_level_however_well_a_slope_runs_through_them() {
        let steps = |x: f64, _: f64| 500.0 + (x / 60.0).floor() * 12.0;
        let mut s = survey(vec![block(0, 0, 360, 200)], steps);
        noisy(&mut s);
        let crown = fit(&mut s);
        assert_eq!((crown.planes.len(), sloped(&crown)), (6, 0));
        // A plane through all six would lie within 6 dm of every sample.
        let all: Vec<usize> = s.samples().collect();
        let ramp = s.lean(&all, Plane { top: 530, slope: [0; 2] }).unwrap();
        assert!(ramp.slope[0] > 500 && !s.climbs(ramp, &all));
    }

    #[test]
    fn a_drained_deck_is_one_gentle_slope_and_not_a_staircase() {
        let drain = |x: f64, _: f64| 700.0 + x * 0.04;
        let mut s = survey(vec![block(0, 0, 600, 200)], drain);
        noisy(&mut s);
        let crown = fit(&mut s);
        assert_eq!((crown.planes.len(), sloped(&crown)), (1, 1));
        assert_eq!(wrong(&s, &crown, 1.5, drain), 0);
    }

    #[test]
    fn noise_and_a_parapet_leave_one_level_deck() {
        let edge = |x: f64, z: f64| if x < 5.0 || z < 5.0 || x > 295.0 || z > 195.0 { 512.0 } else { 500.0 };
        let mut s = survey(vec![block(0, 0, 300, 200)], edge);
        noisy(&mut s);
        let crown = fit(&mut s);
        assert_eq!((crown.planes.len(), crown.chains.len(), sloped(&crown)), (1, 0, 0));
        assert!((499..=501).contains(&crown.planes[0].top));
    }

    /// Low ridges a metre wide and a metre high, like the ribs and kerbs of a real deck.
    #[test]
    fn a_strip_a_metre_high_is_not_flattened_into_its_deck() {
        let ribs = |x: f64, z: f64| if (40.0..260.0).contains(&x) && (z - 20.0).rem_euclid(60.0) < 10.0 { 510.0 } else { 500.0 };
        let mut s = survey(vec![block(0, 0, 300, 200)], ribs);
        noisy(&mut s);
        let crown = fit(&mut s);
        assert_eq!((crown.planes.len(), sloped(&crown)), (2, 0), "{:?}", crown.planes);
        assert!(wrong(&s, &crown, 3.0, ribs) * 100 < s.samples().count());
    }

    /// Stray returns, one to four samples each, from half a metre to 90 m off the deck.
    #[test]
    fn isolated_scars_leave_no_mark() {
        let mut s = survey(vec![block(0, 0, 300, 200)], |_, _| 500.0);
        for (k, off) in [5, -8, 12, 30, -40, 90, -200, 900].into_iter().enumerate() {
            let at = (k as i32 % 4 * 14 + 8) + (k as i32 / 4 * 18 + 10) * s.width as i32;
            let cells = [0, 1, s.width as i32, s.width as i32 + 1];
            cells[..k % 4 + 1].iter().for_each(|d| s.heights[(at + d) as usize] += off);
        }
        let crown = fit(&mut s);
        assert_eq!((crown.planes.as_slice(), crown.chains.len()), (&[Plane { top: 500, slope: [0; 2] }][..], 0));
    }

    /// Between a tower and its podium the returns fall over 3 m. The wall belongs halfway, and not a metre on, where the
    /// building is narrower and a wall costs less.
    #[test]
    fn a_wall_among_scattered_returns_stands_between_high_and_low() {
        let fall = |x: f64, z: f64| {
            let stray = (x * 7.0 + z * 13.0).rem_euclid(17.0) / 17.0 - 0.5;
            1500.0 - ((x - 150.0) / 30.0 + if (150.0..180.0).contains(&x) { stray / 2.0 } else { 0.0 }).clamp(0.0, 1.0) * 1000.0
        };
        let ring = vec![[0, 0], [175, 0], [175, 100], [300, 100], [300, 200], [0, 200]];
        let mut s = survey(vec![ring], fall);
        let crown = fit(&mut s);
        let wall = |z: i32| (0..60).find(|&k| crown.height([10 * k + 5, 10 * z + 5]).unwrap() < 1000);
        let walls: Vec<_> = (4..36).map(wall).collect();
        assert!(walls.iter().all(|w| w.is_some_and(|w| (32..=34).contains(&w))), "{walls:?} {:?}", crown.planes);
    }

    #[test]
    fn hidden_and_blank_samples_are_filled_from_their_own_surface() {
        let mut s = survey(vec![block(0, 0, 400, 200)], pitched);
        s.prepare(&[]).unwrap();
        let whole = s.crown().unwrap();
        assert_eq!(whole, s.crown().unwrap());
        let before = s.heights.clone();
        let hidden = s.hide(0, 0);
        assert!(hidden.len() * 8 > s.samples().count());
        let part = s.crown().unwrap();
        let off = |&&(i, h): &&(usize, i16)| (part.height(s.centre(i)).unwrap() - i32::from(h)).abs() > 10;
        assert!(hidden.iter().filter(off).count() * 20 < hidden.len());
        s.show(hidden);
        assert_eq!(s.heights, before);
    }

    #[test]
    fn ground_of_others_and_courtyards_take_no_part() {
        let yard: Ring = block(100, 60, 160, 120).into_iter().rev().collect();
        let tall = |x: f64, _: f64| if x > 250.0 { 2000.0 } else { 500.0 };
        let mut s = survey(vec![block(0, 0, 300, 200), yard], tall);
        s.prepare(&[vec![block(250, -50, 400, 250)]]).unwrap();
        let crown = s.crown().unwrap();
        assert_eq!(crown.planes, [Plane { top: 500, slope: [0; 2] }]);
        assert_eq!(s.samples().count(), 50 * 40 - 12 * 12);
    }

    /// Every way to give fifteen cells one of two planes, against the flow.
    #[test]
    fn an_expansion_finds_the_cheapest_of_all_labellings() {
        let mut s = survey(vec![block(0, 0, 25, 15)], |_, _| 500.0);
        s.own = vec![false; s.heights.len()];
        let cells: Vec<usize> =
            (0..s.heights.len()).filter(|&i| inside(&s.rings, s.centre(i).map(|v| f64::from(v) / 2.0))).collect();
        assert_eq!(cells.len(), 15);
        let planes = [500, 540].map(|top| Plane { top, slope: [0; 2] });
        let mut seed = 5u32;
        for _ in 0..12 {
            for &i in &cells {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                s.own[i] = true;
                s.heights[i] = 500 + ((seed >> 20) % 41) as i16;
            }
            let mut labels = vec![OUT; s.heights.len()];
            cells.iter().for_each(|&i| labels[i] = 0);
            let least = (0..1u32 << 15)
                .map(|m| {
                    let mut other = labels.clone();
                    cells.iter().enumerate().for_each(|(k, &i)| other[i] = (m >> k & 1) as u16);
                    s.cost(&planes, &other, &cells)
                })
                .min();
            s.expand(&planes, &mut labels, &cells, 1);
            assert_eq!(Some(s.cost(&planes, &labels, &cells)), least);
        }
    }

    #[test]
    fn walls_that_would_cross_return_to_the_steps_of_their_cells() {
        // A diagonal strip one cell wide between two surfaces.
        let w = 20;
        let labels: Vec<u16> = (0..w * w).map(|i| (i % w).cmp(&(i / w)) as i8 as i16 + 1).map(|v| v as u16).collect();
        let raw = chains(&labels, w);
        assert!(tangled(&raw).is_empty());
        let same = Chain { sides: [0, 1], points: vec![[0, 0], [9, 9]] };
        assert_eq!(tangled(&[same.clone(), same]).len(), 2);
        let cross = [[[0, 0], [8, 8]], [[0, 8], [8, 0]]].map(|p| Chain { sides: [0, 1], points: p.to_vec() });
        assert_eq!(tangled(&cross).len(), 2);
        assert_eq!(straight(&[[0, 0], [1, 0], [1, 1], [2, 1], [2, 2]], 1.0), [[0, 0], [2, 2]]);
    }

    #[test]
    fn a_record_reads_back_and_a_damaged_one_does_not() {
        let mut s = survey(vec![block(0, 0, 400, 200)], pitched);
        let crown = fit(&mut s);
        let bytes = crown.encode();
        assert_eq!(Crown::decode(&bytes), Some(crown));
        assert!((0..bytes.len()).all(|n| Crown::decode(&bytes[..n]).is_none()));
        assert_eq!(Crown::decode(&[bytes.as_slice(), &[0]].concat()), None);
        // No byte, whatever it is changed to, makes the reader panic or name a plane that is not there.
        for i in 0..bytes.len() {
            for flip in [1, 2, 64, 128, 255] {
                let mut other = bytes.clone();
                other[i] ^= flip;
                if let Some(c) = Crown::decode(&other) {
                    let spots = (0..c.size[0]).map(|k| [10 * (c.origin[0] + k) + 5, 10 * c.origin[1] + 5 * c.size[1]]);
                    assert!(spots.into_iter().all(|p| c.height(p).is_some()));
                }
            }
        }
    }

    #[test]
    fn malformed_surveys_are_refused() {
        let flat = || survey(vec![block(0, 0, 200, 200)], |_, _| 500.0);
        let refused = |change: fn(&mut Survey)| {
            let mut s = flat();
            change(&mut s);
            s.prepare(&[]).unwrap_err()
        };
        assert!(flat().prepare(&[]).is_ok());
        assert_eq!(refused(|s| s.width = 0), "invalid survey bounds");
        assert_eq!(refused(|s| s.heights.truncate(7)), "invalid survey bounds");
        assert_eq!(refused(|s| s.rings[0].truncate(2)), "invalid survey bounds");
        assert_eq!(refused(|s| s.rings[0][2] = [900, 900]), "incomplete crop");
        assert_eq!(refused(|s| s.origin[0] += 2), "incomplete crop");
        assert_eq!(refused(|s| s.heights.fill(0)), "unobserved roof");
        let holed = |s: &mut Survey| (0..s.heights.len()).step_by(5).for_each(|i| s.heights[i] = NONE);
        assert_eq!(refused(holed), "insufficient roof coverage");
    }
}

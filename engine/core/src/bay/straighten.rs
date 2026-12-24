//! Street fronts made straight (#2580).
//!
//! The survey traced buildings from above, so an outline steps out at every bay window and back at every light well. Only a
//! quarter of San Francisco's street fronts came in one piece, and a third of all street wall in pieces under 4 m. An
//! architectural form draws its own bays and recesses, and can only compose a front it is given whole. So a building with a
//! form of its own has each street front laid on one plane, and the ground and roof beside it are put right.
//!
//! No vertex is added or removed, because an edge's number is its name elsewhere. A straightened front is one edge followed
//! by edges of no length, which every reader already passes over.

use super::*;
use crate::houses::record::StreetLine;

/// How far apart the planes of one front may lie: a deep bay with its cornice.
const BAND: f32 = 16.0;
/// How much of a front must lie on a plane for the front to be laid there. The innermost such plane is the lot line, and
/// what stands out from it are bays.
const SHARE: f32 = 0.3;
/// The longest side of a bay or of a recess, and the most edges one front is made of.
const CHEEK: f32 = 24.0;
const MOST: usize = 32;

type Point = [f32; 2];

/// One street front: edges `from` to `from + edges`, counted round the ring, and the line they are laid on.
struct Front {
    from: usize,
    edges: usize,
    dir: Point,
    /// A point of the line.
    on: Point,
    looks: i32,
    long: f32,
}

fn sub(a: Point, b: Point) -> Point {
    [a[0] - b[0], a[1] - b[1]]
}

fn dot(a: Point, b: Point) -> f32 {
    a[0] * b[0] + a[1] * b[1]
}

fn cross(a: Point, b: Point) -> f32 {
    a[0] * b[1] - a[1] * b[0]
}

/// An edge of the ring as its start, its unit direction and its length.
fn edge(ring: &[[i32; 3]], i: usize) -> (Point, Point, f32) {
    let (a, c) = (ring[i % ring.len()], ring[(i + 1) % ring.len()]);
    let d = [(c[0] - a[0]) as f32, (c[1] - a[1]) as f32];
    let long = dot(d, d).sqrt();
    ([a[0] as f32, a[1] as f32], [d[0] / long.max(1e-3), d[1] / long.max(1e-3)], long)
}

/// Whether the edges from `from` make one front, and the plane it goes on. `inward` is +1 where the building lies to the left
/// of its edges.
fn front(ring: &[[i32; 3]], from: usize, edges: usize, inward: f32) -> Option<Front> {
    let street = |i: usize| ring[(from + i) % ring.len()][2] & 3 == 3;
    let mut faces = [(0.0f32, 0.0f32, 0usize); MOST];
    let (origin, _, _) = edge(ring, from);
    let dir = (0..edges).filter(|&i| street(i)).map(|i| edge(ring, from + i)).max_by(|a, b| a.2.total_cmp(&b.2))?.1;
    let normal = [-dir[1] * inward, dir[0] * inward];
    let (mut low, mut high, mut n, mut flat, mut span) = (0.0f32, 0.0f32, 0, 0.0f32, 0.0f32);
    for i in 0..edges {
        let (at, way, long) = edge(ring, from + i);
        let across = dot(way, dir);
        let off = dot(sub(at, origin), normal);
        let next = off + dot(way, normal) * long;
        low = low.min(off).min(next);
        high = high.max(off).max(next);
        if high - low > BAND || across * long < -1.5 {
            return None;
        }
        span += across * long;
        if across >= 0.978 && street(i) {
            faces[n] = ((off + next) * 0.5, long, from + i);
            n += 1;
            flat += long;
        } else if long > CHEEK || i == 0 || i + 1 == edges {
            return None;
        }
    }
    let faces = &faces[..n];
    if flat < span * 0.5 || n == 0 {
        return None;
    }
    let on_plane = |o: f32| faces.iter().filter(move |f| (f.0 - o).abs() <= 2.5);
    let deepest = faces.iter().filter(|f| on_plane(f.0).map(|g| g.1).sum::<f32>() >= flat * SHARE).max_by(|a, b| a.0.total_cmp(&b.0));
    let plane = deepest.or_else(|| faces.iter().max_by(|a, b| a.1.total_cmp(&b.1)))?.0;
    let weight: f32 = on_plane(plane).map(|f| f.1).sum();
    let off = on_plane(plane).map(|f| f.0 * f.1).sum::<f32>() / weight;
    // The longest wall says what the front looks at, and any wall's door, garage or canopy is the front's.
    let main = faces.iter().max_by(|a, b| a.1.total_cmp(&b.1))?;
    let mut looks = ring[main.2 % ring.len()][2];
    looks |= faces.iter().fold(0, |all, f| all | ring[f.2 % ring.len()][2] & (28 << 24));
    // Its eave is the one that half of the front lies under.
    let mut eaves: Vec<(i32, f32)> = faces.iter().map(|f| (ring[f.2 % ring.len()][2], f.1)).filter(|e| e.0 & 128 != 0).map(|(l, long)| (i32::from((l >> 8) as i16), long)).collect();
    eaves.sort_unstable_by_key(|e| e.0);
    let (half, mut under) = (eaves.iter().map(|e| e.1).sum::<f32>() * 0.5, 0.0);
    if let Some(&(eave, _)) = eaves.iter().find(|e| { under += e.1; under >= half }) {
        looks = looks & !0xff_ff00 | 128 | (eave & 0xffff) << 8;
    }
    Some(Front { from, edges, dir, on: [origin[0] + normal[0] * off, origin[1] + normal[1] * off], looks, long: span })
}

/// Where a line through `at` along `way` meets the front's line, or the nearest place of the line where they run together.
fn meet(f: &Front, at: Point, way: Point) -> Point {
    let c = cross(f.dir, way);
    let t = if c.abs() > 0.5 { cross(sub(at, f.on), way) / c } else { dot(sub(at, f.on), f.dir) };
    [f.on[0] + f.dir[0] * t, f.on[1] + f.dir[1] * t]
}

/// Lays the street fronts of one ring on their planes. Returns whether any moved.
fn straighten(ring: &mut [[i32; 3]]) -> bool {
    let n = ring.len();
    if n < 5 {
        return false;
    }
    let area: f32 = (0..n).map(|i| cross([ring[i][0] as f32 - ring[0][0] as f32, ring[i][1] as f32 - ring[0][1] as f32], [ring[(i + 1) % n][0] as f32 - ring[0][0] as f32, ring[(i + 1) % n][1] as f32 - ring[0][1] as f32])).sum();
    let inward = if area > 0.0 { 1.0 } else { -1.0 };
    let mut done = vec![false; n];
    let mut moved = false;
    loop {
        let mut best: Option<Front> = None;
        for from in 0..n {
            if done[from] || ring[from][2] & 3 != 3 || edge(ring, from).2 < 1.0 {
                continue;
            }
            for edges in 2..=(n - 2).min(MOST) {
                if done[(from + edges - 1) % n] {
                    break;
                }
                if let Some(f) = front(ring, from, edges, inward).filter(|f| best.as_ref().is_none_or(|b| f.long > b.long)) {
                    best = Some(f);
                }
            }
        }
        let Some(f) = best else { return moved };
        // Each end slides along the wall it meets, so that a party wall stays on its line and a corner stays a corner.
        let wall = |i: usize, step: usize| {
            (1..n).map(|k| (i + k * step) % n).map(|j| edge(ring, j)).find(|e| e.2 >= 1.0)
        };
        let to = (f.from + f.edges) % n;
        let (first, last) = (edge(ring, f.from).0, edge(ring, to).0);
        let start = wall(f.from, n - 1).map_or(first, |e| meet(&f, first, e.1));
        let end = wall(to + n - 1, 1).map_or(last, |e| meet(&f, last, e.1));
        let place = |p: Point| [p[0].round() as i32, p[1].round() as i32];
        let (start, end) = (place(start), place(end));
        for k in 0..f.edges {
            done[(f.from + k) % n] = true;
        }
        let slip = |a: [i32; 2], b: Point| (a[0] as f32 - b[0]).hypot(a[1] as f32 - b[1]);
        if slip(start, first) > BAND * 1.5 || slip(end, last) > BAND * 1.5 {
            continue;
        }
        // Edges of no length already gathered at an end go with it.
        let put = |ring: &mut [[i32; 3]], i: usize, step: usize, p: [i32; 2]| {
            let was = [ring[i][0], ring[i][1]];
            let mut j = i;
            for _ in 0..n {
                if [ring[j][0], ring[j][1]] != was {
                    break;
                }
                (ring[j][0], ring[j][1]) = (p[0], p[1]);
                j = (j + step) % n;
            }
        };
        put(ring, to, 1, end);
        put(ring, f.from, n - 1, start);
        for k in 1..f.edges {
            let v = &mut ring[(f.from + k) % n];
            *v = [end[0], end[1], v[2] & 4];
        }
        let v = &mut ring[f.from];
        v[2] = f.looks & !4 | v[2] & 4;
        moved = true;
    }
}

/// How far over its lot line a neighbour of a whole building may stand to be drawn back to it, how near the end of that
/// building's line it has to begin, and how far along the street it goes on, cells.
const OVER: f32 = 20.0;
const BESIDE: f32 = 20.0;
const ON: f32 = 600.0;

/// Draws a neighbour's street walls back to the line of a lot beside it. Returns whether any moved.
fn draw_back(verts: &mut [[i32; 3]], line: &StreetLine) -> bool {
    let at = |v: &[i32; 3]| {
        let d = sub([v[0] as f32, v[1] as f32], line.from);
        (dot(d, line.way), dot(d, line.inward))
    };
    let beside = |v: &[i32; 3]| {
        let (t, off) = at(v);
        (-OVER..BESIDE).contains(&off) && (t.abs() < BESIDE || (t - line.long).abs() < BESIDE)
    };
    if !verts.iter().any(beside) {
        return false;
    }
    let (mut start, mut moved) = (0, false);
    for end in 0..verts.len() {
        if verts[end][2] & 4 == 0 && end + 1 < verts.len() {
            continue;
        }
        let ring = &mut verts[start..=end];
        start = end + 1;
        let n = ring.len();
        for i in 0..n {
            let (t, off) = at(&ring[i]);
            // (A corner is of the wall that begins there, and of the one that ends there.)
            let street = [i, (i + n - 1) % n].iter().any(|&k| ring[k][2] & 3 == 3);
            if street && (-OVER..-1.0).contains(&off) && (-ON..line.long + ON).contains(&t) {
                ring[i][0] = (ring[i][0] as f32 - line.inward[0] * off).round() as i32;
                ring[i][1] = (ring[i][1] as f32 - line.inward[1] * off).round() as i32;
                moved = true;
            }
        }
    }
    moved
}

impl Pack {
    /// The survey traced buildings with their cornices and bays, a metre and more over their lots. Beside a building that
    /// stands on its true lot that shows as a blank wall over the pavement: its neighbours go back to the same line.
    pub(super) fn line_up(&mut self, lines: &[StreetLine]) {
        if lines.is_empty() {
            return;
        }
        for i in 0..self.buildings.len() {
            let b = &self.buildings[i];
            if b.special != 0 || !b.stands() {
                continue;
            }
            let own = b.first..b.first + b.count;
            let was = self.verts[own.clone()].to_vec();
            if lines.iter().fold(false, |moved, line| draw_back(&mut self.verts[own.clone()], line) || moved) {
                self.reshape(i, &was);
            }
        }
    }

    /// The lengths of a building's walls and the ground beside them, after its corners moved from `was`.
    fn reshape(&mut self, i: usize, was: &[[i32; 3]]) {
        let own = self.buildings[i].first..self.buildings[i].first + self.buildings[i].count;
        let lengths: Vec<f32> = wall_lengths(&self.verts[own.clone()]).collect();
        self.edge_len[own].copy_from_slice(&lengths);
        self.settle(i, was);
    }

    /// Straightens the street fronts of building `i` and settles the cells each front gained or gave up.
    pub(super) fn straighten_fronts(&mut self, i: usize) {
        let b = &self.buildings[i];
        let own = b.first..b.first + b.count;
        // A tenant's own span is measured along the edge it was surveyed on.
        if !self.segments_for(b.first, b.count).is_empty() {
            return;
        }
        let was = self.verts[own.clone()].to_vec();
        let mut start = own.start;
        let mut moved = false;
        for v in own.clone() {
            if self.verts[v][2] & 4 != 0 || v + 1 == own.end {
                moved |= straighten(&mut self.verts[start..=v]);
                start = v + 1;
            }
        }
        if !moved {
            return;
        }
        self.reshape(i, &was);
    }

    /// The half-metre cells under a front that moved: roof and wall where the building grew, the pavement in front of it
    /// where the building drew back.
    fn settle(&mut self, i: usize, was: &[[i32; 3]]) {
        let (step, tw) = (self.tstep, self.tw);
        if step <= 0 || self.class.is_empty() {
            return;
        }
        let b = &self.buildings[i];
        let now = &self.verts[b.first..b.first + b.count];
        let cell = |v: i32, o: i32| (v - o).div_euclid(step).clamp(0, tw - 1);
        let middle = |k: i32, j: i32| [self.tx0 + k * step + step / 2, self.tz0 + j * step + step / 2];
        let at = |k: i32, j: i32| (j * tw + k) as usize;
        let (mut grown, mut left) = (Vec::new(), Vec::new());
        for j in cell(b.low[1] - 8, self.tz0)..=cell(b.high[1] + 8, self.tz0) {
            for k in cell(b.low[0] - 8, self.tx0)..=cell(b.high[0] + 8, self.tx0) {
                let [x, z] = middle(k, j);
                match (within(was, x, z), within(now, x, z)) {
                    (false, true) => grown.push(at(k, j)),
                    (true, false) => left.push((k, j)),
                    _ => {}
                }
            }
        }
        let eave = b.eave_med.clamp(-32767, 32767) as i16;
        // The nearest ground that no building stood on, over the wall that moved.
        let ground: Vec<(usize, usize)> = left.iter().filter_map(|&(k, j)| {
            (1..=6i32).flat_map(|r| (-r..=r).flat_map(move |a| [[a, -r], [a, r], [-r, a], [r, a]]).map(move |d| (d[0] * d[0] + d[1] * d[1], d)))
                .filter(|&(_, d)| (0..tw).contains(&(k + d[0])) && (0..tw).contains(&(j + d[1])))
                .filter(|&(_, d)| self.class[at(k + d[0], j + d[1])] & BUILT == 0 && { let [x, z] = middle(k + d[0], j + d[1]); !within(was, x, z) })
                .min_by_key(|e| e.0)
                .map(|(_, d)| (at(k, j), at(k + d[0], j + d[1])))
        }).collect();
        for (to, from) in ground {
            self.class[to] = self.class[from];
            self.tint[to] = self.tint[from];
            self.top[to] = self.top[from];
        }
        for to in grown {
            self.class[to] |= BUILT;
            self.top[to] = eave;
        }
    }
}

/// Whether the middle of a cell is inside an outline. A ring inside a ring is a yard.
fn within(verts: &[[i32; 3]], x: i32, z: i32) -> bool {
    let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
    let (mut start, mut inside) = (0, false);
    for (i, a) in verts.iter().enumerate() {
        let last = a[2] & 4 != 0 || i + 1 == verts.len();
        let c = if last { verts[start] } else { verts[i + 1] };
        if last {
            start = i + 1;
        }
        let (ax, az, cx, cz) = (a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32);
        if (az > pz) != (cz > pz) && px < ax + (pz - az) / (cz - az) * (cx - ax) {
            inside = !inside;
        }
    }
    inside
}

#[cfg(test)]
#[path = "tests/straighten.rs"]
mod tests;

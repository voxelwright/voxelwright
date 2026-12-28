//! What stands beside a whole building's lot (#2580).
//!
//! The survey traced buildings from above, with their cornices and bays, so an outline goes over its lot. A building made from
//! rules stands on its true lot (`houses`). On tile load and live placement changes, its neighbours are drawn back to
//! the same lines and what the survey had of the building it replaces is cleared from the ground beside it.
//!
//! No corner is added or removed, because an edge's number is its name elsewhere.

use super::*;
use crate::houses::record::LotLine;

type Point = [f32; 2];

fn sub(a: Point, b: Point) -> Point {
    [a[0] - b[0], a[1] - b[1]]
}

fn dot(a: Point, b: Point) -> f32 {
    a[0] * b[0] + a[1] * b[1]
}

/// How far over a lot's street line a survey may have the walls beside it, how near the lot those begin, and how far
/// along the street they go, in cells.
const OVER: f32 = 20.0;
const BESIDE: f32 = 20.0;
const ON: f32 = 600.0;
/// A neighbour's side is the lot's own side though the survey has it this far off, or this far into the lot. Any further
/// off is a light well.
const SLOT: f32 = 12.0;
const LAP: f32 = 25.0;

fn along_and_inward(line: &LotLine, v: &[i32; 3]) -> (f32, f32) {
    let d = sub([v[0] as f32, v[1] as f32], line.from);
    (dot(d, line.way), dot(d, line.inward))
}

/// A street line can extend far down the block. An edge already flush with
/// another lot along that extension must stay there, even if it needed no fit.
fn opens_joint(a: &[i32; 3], ends: [&[i32; 3]; 2], pull: Point, lots: &[Vec<LotLine>]) -> bool {
    lots.iter().flatten().filter(|side| !side.street).any(|side| {
        let (t, d) = along_and_inward(side, a);
        d.abs() <= 1.0 && (d - dot(pull, side.inward)).abs() > 1.0
            && (-BESIDE..side.long + BESIDE).contains(&t) && ends.iter().any(|b| {
                let (u, e) = along_and_inward(side, b);
                e.abs() <= 1.0 && (t - u).abs() > 1.0 && t.min(u) < side.long - 1.0 && t.max(u) > 1.0
            })
    })
}

/// Moves a neighbour's walls to one line of a lot beside it: back to a street's, or up to the side they share. Returns
/// whether any moved.
fn fit_line(verts: &mut [[i32; 3]], line: &LotLine, shop_lengths: Option<&[f32]>, lots: &[Vec<LotLine>]) -> bool {
    let at = |v: &[i32; 3]| along_and_inward(line, v);
    let beside = |v: &[i32; 3]| {
        let (t, off) = at(v);
        (-OVER..BESIDE).contains(&off) && (t.abs() < BESIDE || (t - line.long).abs() < BESIDE)
    };
    if line.street && !verts.iter().any(beside) {
        return false;
    }
    let (mut start, mut moved) = (0, false);
    for end in 0..verts.len() {
        if verts[end][2] & 4 == 0 && end + 1 < verts.len() {
            continue;
        }
        let ring = &mut verts[start..=end];
        let lengths = shop_lengths.map(|all| &all[start..=end]);
        start = end + 1;
        let n = ring.len();
        let over = |v: &[i32; 3]| { let (t, off) = at(v); (-OVER..-1.0).contains(&off) && (-ON..line.long + ON).contains(&t) };
        // Directory signs need the surveyed shop wall behind them. Keep its returns with it, but a single
        // corner over a crossing street must not pin that street's garage or stoop. See Shop::layout.
        if line.street && let Some(lengths) = lengths && (0..n).any(|i| {
            let a = &ring[i];
            a[2] & 3 == 3 && a[2] >> 24 & 12 == 0 && lengths[i] >= 12.0 && over(a) && over(&ring[(i + 1) % n])
        }) {
            continue;
        }
        // Allow a cell for rounding at either end of the shared wall.
        let spans = |t: f32, u: f32| t.min(u) < line.long - 1.0 && t.max(u) > 1.0;
        let neighbours = |i: usize| [(i + n - 1) % n, (i + 1) % n];
        let mut stepped = false;
        if line.street {
            // A ring wholly on the street side has no overhang to draw back. The
            // exception is a corner where a wall continues through the rounded
            // endpoint and its street return goes around the corner.
            let across = ring.iter().all(|v| at(v).1 < -1.0);
            let mut street = false;
            let mut corner = false;
            for i in 0..n {
                let (a, b) = (&ring[i], &ring[(i + 1) % n]);
                if a[2] & 3 != 3 || !(over(a) || over(b)) {
                    continue;
                }
                street = true;
                let ((t, x), (u, y)) = (at(a), at(b));
                corner |= over(a) && over(b) && !spans(t, u) && (t - u).abs() > 1.0;
                // A splayed return may run beyond the pull strip. Allow rounding
                // and a small skew (one in twenty) on a straight street front.
                stepped |= x.max(y) <= 1.0 && (x - y).abs() > (0.05 * (t - u).abs()).max(1.0);
                // The returns of a projecting face can be blank. They come back
                // to the street or to another frontage close to the street.
                let returns = |j: usize, t: f32, off: f32| {
                    let (v, d) = at(&ring[j]);
                    d.abs() <= 1.0 || (d < BESIDE && d - off > (0.5 * (v - t).abs()).max(1.0))
                };
                stepped |= over(a) && over(b) && returns((i + n - 1) % n, t, x) && returns((i + 2) % n, u, y);
            }
            if !street || (across && !(corner && ring.iter().any(|v| spans(at(v).0, at(v).0) && over(v)))) {
                continue;
            }
            stepped &= !across;
        }
        // Judge both ends of each edge before moving either.
        let mut pulls = Vec::new();
        for i in 0..n {
            let (t, off) = at(&ring[i]);
            let moves = if line.street {
                // A party-wall lap at the end of a stepped front is not a wall
                // alongside this lot. Only pull the edge that actually runs along it.
                let margin = LAP.min(line.long * 0.25);
                let along = over(&ring[i]) && (!stepped || neighbours(i).iter().any(|&j| {
                    let (u, d) = at(&ring[j]);
                    t.min(u) < line.long - margin && t.max(u) > margin && d < -1.0
                }));
                along && ((-BESIDE..line.long + BESIDE).contains(&t)
                    || !opens_joint(&ring[i], neighbours(i).map(|j| &ring[j]), line.inward.map(|v| v * off), lots))
            } else {
                // Past the end of this side, a corner between two street faces
                // belongs to the projecting bay. Keep its return back to the
                // wall too, or a square bay acquires a diagonal cheek.
                let exposed = |j: usize| ring[j][2] & 3 == 3 && ring[(j + n - 1) % n][2] & 3 == 3;
                let tip = |j: usize| {
                    let (u, d) = at(&ring[j]);
                    (u < -1.0 || u > line.long + 1.0) && d < 0.0 && exposed(j)
                };
                let [a, b] = neighbours(i);
                let reaches = |j: usize| (-1.0..LAP).contains(&at(&ring[j]).1);
                let on_return = off < -1.0 && exposed(i) && ((tip(a) && reaches(b)) || (tip(b) && reaches(a)));
                // A return can run a little past the end of the shared wall. A lone
                // corner in that extension does not establish a shared wall.
                !tip(i) && !on_return
                    && off.abs() > 1.0 && (-SLOT..LAP).contains(&off) && (-BESIDE..line.long + BESIDE).contains(&t)
                    && (spans(t, t) || neighbours(i).iter().any(|&j| {
                        let (u, d) = at(&ring[j]);
                        (-SLOT..LAP).contains(&d) && spans(t, u)
                    }))
            };
            if moves {
                pulls.push((i, off));
            }
        }
        for (i, off) in pulls {
            ring[i][0] = (ring[i][0] as f32 - line.inward[0] * off).round() as i32;
            ring[i][1] = (ring[i][1] as f32 - line.inward[1] * off).round() as i32;
            moved = true;
        }
    }
    moved
}

/// Settle perpendicular sides first. A corner may have been drawn to
/// the end of either line, regardless of which side was visited first.
fn fit_sides(verts: &mut [[i32; 3]], survey: &[[i32; 3]], lot: &[LotLine]) -> bool {
    let mut moved = Vec::new();
    for line in lot {
        if !line.street && fit_line(verts, line, None, &[]) {
            moved.push(line);
        }
    }
    for &line in &moved {
        let at = |v: &[i32; 3]| along_and_inward(line, v);
        let last = |v: &[i32; 3]| v[2] & 4 != 0;
        for (ring, original) in verts.split_inclusive_mut(last).zip(survey.split_inclusive(last)) {
            let mut seal = Vec::new();
            for i in 0..ring.len() {
                if ring[i] != original[i] && at(&ring[i]).1.abs() <= 1.0 {
                    keep_return(ring, original, i, line, &mut seal);
                }
            }
            // Rounding outwards leaves isolated air columns on a diagonal.
            // Seal only the blank link, after finding returns at both ends.
            for j in seal {
                if at(&ring[j]).1 < 0.0 {
                    let axis = usize::from(line.inward[1].abs() > line.inward[0].abs());
                    ring[j][axis] += line.inward[axis].signum() as i32;
                }
            }
        }
    }
    !moved.is_empty()
}

/// A blank edge that folds flat on the shared line can take the turn
/// between the exposed wall and the party wall. Keep edge numbers intact.
fn keep_return(ring: &mut [[i32; 3]], original: &[[i32; 3]], i: usize, line: &LotLine, seal: &mut Vec<usize>) {
    let at = |v: &[i32; 3]| along_and_inward(line, v);
    let n = ring.len();
    let long = line.long;
    let (t, off) = at(&original[i]);
    for step in [1, n - 1] {
        // In either winding, walk from the exposed edge a–i onto the lot.
        let next = |j: usize| (j + step) % n;
        let looks = |j: usize| original[if step == 1 { j } else { next(j) }][2] & 3;
        let (a, b, c) = ((i + n - step) % n, next(i), next(next(i)));
        if looks(i) != 0 || looks(b) != 0 || ring[a] != original[a] {
            continue;
        }
        let (u, d) = at(&ring[a]);
        // A street face and a party wall can end at separate copies of
        // the same vertex. Extend just the blank link across the slot.
        if (-SLOT..-1.0).contains(&off) && looks(a) == 3 && d < off && (u - t).abs() < off - d
            && original[i][..2] == original[b][..2] && ring[i][..2] == ring[b][..2]
            && (at(&ring[i]).0 - t).abs() <= 1.0
            && at(&ring[c]).1.abs() <= 1.0 && (at(&ring[c]).0 - t).abs() > 1.0
        {
            ring[i] = original[i];
        } else {
            // A wall continues past the lot end. If the next blank step
            // closes up, turn there instead of swinging the whole wall.
            let (v, depth) = at(&ring[b]);
            let left = (-1.0..LAP).contains(&t) && u < -1.0 && v > t.max(0.0) + 1.0;
            let right = (-1.0..LAP).contains(&(long - t)) && u > long + 1.0 && v < t.min(long) - 1.0;
            if !(left || right) || !(1.0..LAP).contains(&off) || d <= 1.0 || depth.abs() > 1.0
                || (d - off).abs() > (t - u).abs()
                || original[b][..2] == original[c][..2] || ring[b][..2] != ring[c][..2]
            {
                continue;
            }
            let end = if left { 0.0 } else { long };
            // Only the outer two cells of the wall can cover a small lap.
            let lap = if left { t } else { long - t };
            let trim = if (0.0..=2.0).contains(&lap) { 0.0 } else { end - t };
            for axis in 0..2 {
                ring[i][axis] = (original[i][axis] as f32 + line.way[axis] * trim).round() as i32;
                ring[b][axis] = (line.from[axis] + line.way[axis] * end).round() as i32;
            }
        }
        seal.push(b);
        if looks(c) == 0 {
            seal.push(c);
        }
        return;
    }
}

/// Only the survey values overwritten after permanent place rules have been applied.
/// A sample may be written by several outlines, so restore writes in reverse order.
#[derive(Default)]
pub(super) struct LotEdits {
    eaves: Vec<(usize, i32)>,
    edges: Vec<(usize, [i32; 3], f32)>,
    cells: Vec<(u32, i16, u8, u8, u16)>,
    // A copied sidewalk over formerly unpaved ground may need lowering to
    // the door. An actual street under a projecting bay keeps its grade.
    uncovered: Vec<u64>,
    pub(super) bridge_walks: Vec<(u32, u8)>,
    pub(super) survey_bridges: Option<Vec<Skybridge>>,
}

impl LotEdits {
    pub(super) fn uncovered(&self, index: usize) -> bool {
        self.uncovered.get(index / 64).is_some_and(|word| word & (1 << (index % 64)) != 0)
    }

    pub(super) fn hide(&mut self, i: usize, b: &mut Building) {
        if b.stands() {
            self.eaves.push((i, b.eave_med));
            b.eave_med = i32::from(NONE);
        }
    }

    pub(super) fn changed_outline(&self) -> bool {
        !self.edges.is_empty() || !self.eaves.is_empty() || !self.cells.is_empty()
    }

    pub(super) fn heap_bytes(&self) -> usize {
        self.eaves.capacity() * size_of::<(usize, i32)>()
            + self.edges.capacity() * size_of::<(usize, [i32; 3], f32)>()
            + self.cells.capacity() * size_of::<(u32, i16, u8, u8, u16)>()
            + self.uncovered.capacity() * size_of::<u64>()
            + self.bridge_walks.capacity() * size_of::<(u32, u8)>()
            + self.survey_bridges.as_ref().map_or(0, |v| v.capacity() * size_of::<Skybridge>())
    }
}

impl Pack {
    fn save_cell(&mut self, i: usize) {
        self.lot_edits.cells.push((i as u32, self.top[i], self.class[i], self.tint[i], self.walls.get(i).copied().unwrap_or(0)));
    }

    fn undo_lots(&mut self) {
        walk_widths::undo(self);
        let edits = std::mem::take(&mut self.lot_edits);
        for (i, top, class, tint, wall) in edits.cells.into_iter().rev() {
            let i = i as usize;
            (self.top[i], self.class[i], self.tint[i]) = (top, class, tint);
            if let Some(w) = self.walls.get_mut(i) {
                *w = wall;
            }
        }
        for (i, corner, length) in edits.edges.into_iter().rev() {
            (self.verts[i], self.edge_len[i]) = (corner, length);
        }
        for (i, eave) in edits.eaves {
            self.buildings[i].eave_med = eave;
        }
    }

    /// The survey traced buildings with their cornices and bays, a metre and more over their lots, and the wall between two
    /// of them to a metre. Beside a building that stands on its true lot that shows as a blank wall over the pavement and as
    /// a slot between the two: its neighbours go back to the same line and up to the same side.
    pub(super) fn line_up(&mut self, lots: &[Vec<LotLine>]) {
        if lots.is_empty() {
            return;
        }
        for i in 0..self.buildings.len() {
            let b = &self.buildings[i];
            if b.special != 0 || !b.stands() {
                continue;
            }
            let own = b.first..b.first + b.count;
            let was = self.verts[own.clone()].to_vec();
            let shop_lengths = (b.ground_floor == 1 && b.storey <= 60).then(|| &self.edge_len[own.clone()]);
            let mut moved = false;
            // Settle shared sides before deciding which frontages extend past them.
            for lot in lots {
                moved |= fit_sides(&mut self.verts[own.clone()], &was, lot);
            }
            for line in lots.iter().flatten().filter(|l| l.street) {
                moved |= fit_line(&mut self.verts[own.clone()], line, shop_lengths, lots);
            }
            if moved {
                // (Its bounds are its name to the rest of the city, so it stays in them.)
                let (low, high) = (b.low, b.high);
                for v in &mut self.verts[own] {
                    (v[0], v[1]) = (v[0].clamp(low[0], high[0]), v[1].clamp(low[1], high[1]));
                }
                self.reshape(i, &was);
            }
        }
    }

    /// Takes away what the survey has of building `i`, that a whole one stands in for: the half-metre cells of it that are
    /// neither on a whole building's lot nor another's. One of them left behind is a post as high as its roof.
    pub(super) fn clear_outline(&mut self, i: usize, lots: &[Vec<LotLine>]) {
        // (A cell on the lot's edge has a part outside it.)
        let on_lot = |x: i32, z: i32| lots.iter().any(|lot| crate::houses::record::lot_depth(lot, [x as f32 + 0.5, z as f32 + 0.5]) > 4.0);
        let gone = &self.buildings[i];
        let was = self.verts[gone.first..gone.first + gone.count].to_vec();
        let near: Vec<&Building> = self.buildings.iter()
            .filter(|b| b.stands() && (0..2).all(|a| b.low[a] < gone.high[a] + 8 && b.high[a] > gone.low[a] - 8))
            .collect();
        let left = self.cells_about(i).into_iter()
            .filter(|&(_, [x, z])| within(&was, x, z) && !on_lot(x, z) && !near.iter().any(|b| self.point_inside(b, x, z)))
            .map(|(cell, _)| cell).collect();
        self.uncover(left, &was);
    }

    /// A coarse pack has the city as heights and no outlines. A cell of it that a whole building's wall runs through was as
    /// high as the building that stood there, and what of it is outside the wall was left as a post of the old one's paint.
    /// It takes after the nearest cell clear of every whole building: a neighbour's roof and wall, or the ground.
    pub(super) fn clear_coarse(&mut self, lots: &[Vec<LotLine>]) {
        if !self.is_coarse() {
            return;
        }
        let (step, tw) = (self.tstep, self.tw);
        // From a cell's middle to its corner.
        let half = step as f32 * std::f32::consts::FRAC_1_SQRT_2;
        let middle = |k: i32, j: i32| [(self.tx0 + k * step + step / 2) as f32 + 0.5, (self.tz0 + j * step + step / 2) as f32 + 0.5];
        let (mut touched, mut mixed) = (std::collections::HashSet::new(), Vec::new());
        for lot in lots {
            let Some([low, high]) = self.lot_cells(lot) else { continue };
            for (j, k) in (low[1]..=high[1]).flat_map(|j| (low[0]..=high[0]).map(move |k| (j, k))) {
                let depth = crate::houses::record::lot_depth(lot, middle(k, j));
                if depth > -half && touched.insert((k, j)) && depth < half {
                    mixed.push((k, j));
                }
            }
        }
        let at = |(k, j): (i32, i32)| (j * tw + k) as usize;
        let near: Vec<_> = mixed.into_iter().filter(|&c| self.class[at(c)] & (BUILT | CANOPY) == BUILT).map(|(k, j)| {
            let from = (-3..=3i32).flat_map(|dj| (-3..=3i32).map(move |dk| (dk * dk + dj * dj, (k + dk, j + dj))))
                .filter(|(_, c)| (0..tw).contains(&c.0) && (0..tw).contains(&c.1) && !touched.contains(c) && self.class[at(*c)] & CANOPY == 0)
                .min();
            (at((k, j)), from.map(|(_, c)| at(c)))
        }).collect();
        for (to, from) in near {
            self.save_cell(to);
            let Some(from) = from else {
                (self.class[to], self.top[to]) = (YARD, NONE);
                continue;
            };
            (self.class[to], self.tint[to], self.top[to], self.walls[to]) = (self.class[from], self.tint[from], self.top[from], self.walls[from]);
        }
    }

    fn is_coarse(&self) -> bool {
        self.buildings.is_empty() && self.tstep > 0 && !self.class.is_empty() && self.walls.len() == self.class.len()
    }

    /// The cells about a lot, the first and the last each way, if this pack has any of them.
    fn lot_cells(&self, lot: &[LotLine]) -> Option<[[i32; 2]; 2]> {
        let mut span = [[i32::MAX; 2], [i32::MIN; 2]];
        for l in lot {
            for a in 0..2 {
                for v in [l.from[a], l.from[a] + l.way[a] * l.long] {
                    (span[0][a], span[1][a]) = (span[0][a].min(v as i32), span[1][a].max(v as i32));
                }
            }
        }
        let cell = |v: i32, a: usize| (v - [self.tx0, self.tz0][a]).div_euclid(self.tstep);
        let low = [0, 1].map(|a| (cell(span[0][a], a) - 1).max(0));
        let high = [0, 1].map(|a| (cell(span[1][a], a) + 1).min(self.tw - 1));
        (!lot.is_empty() && low[0] <= high[0] && low[1] <= high[1]).then_some([low, high])
    }

    /// The lengths of a building's walls and the ground beside them, after its corners moved from `was`.
    fn reshape(&mut self, i: usize, was: &[[i32; 3]]) {
        let own = self.buildings[i].first..self.buildings[i].first + self.buildings[i].count;
        let lengths: Vec<f32> = wall_lengths(&self.verts[own.clone()]).collect();
        for ((k, &corner), length) in own.zip(was).zip(lengths) {
            if self.verts[k] != corner || self.edge_len[k] != length {
                self.lot_edits.edges.push((k, corner, self.edge_len[k]));
                self.edge_len[k] = length;
            }
        }
        self.settle(i, was);
    }

    /// The half-metre cells about building `i`, each with its middle.
    fn cells_about(&self, i: usize) -> Vec<([i32; 2], [i32; 2])> {
        let (step, tw, b) = (self.tstep, self.tw, &self.buildings[i]);
        if step <= 0 || self.class.is_empty() {
            return Vec::new();
        }
        let span = |a: usize, o: i32| [b.low[a] - 8, b.high[a] + 8].map(|v| (v - o).div_euclid(step).clamp(0, tw - 1));
        let ([k0, k1], [j0, j1]) = (span(0, self.tx0), span(1, self.tz0));
        (j0..=j1).flat_map(|j| (k0..=k1).map(move |k| [k, j]))
            .map(|[k, j]| ([k, j], [self.tx0 + k * step + step / 2, self.tz0 + j * step + step / 2])).collect()
    }

    /// The half-metre cells under a wall that moved: roof where the building grew, as high as its roof beside them, and the
    /// ground in front of it where the building drew back.
    fn settle(&mut self, i: usize, was: &[[i32; 3]]) {
        let b = &self.buildings[i];
        let now = &self.verts[b.first..b.first + b.count];
        let eave = b.eave_med.clamp(-32767, 32767) as i16;
        let cells = self.cells_about(i);
        let (Some(&([k0, j0], _)), Some(&([k1, _], _))) = (cells.first(), cells.last()) else { return };
        let row = k1 - k0 + 1;
        let stood: Vec<bool> = cells.iter().map(|&(_, [x, z])| within(was, x, z)).collect();
        let (mut grown, mut left) = (Vec::new(), Vec::new());
        for (&([k, j], [x, z]), &stood_here) in cells.iter().zip(&stood) {
            match (stood_here, within(now, x, z)) {
                (false, true) => {
                    let mut beside: Vec<i16> = (-4..=4).flat_map(|dj| (-4..=4).map(move |dk| [k + dk, j + dj]))
                        .filter(|&[k, j]| (k0..=k1).contains(&k) && stood.get(((j - j0) * row + k - k0) as usize) == Some(&true))
                        .map(|[k, j]| self.top[(j * self.tw + k) as usize]).filter(|&top| top != NONE).collect();
                    beside.sort_unstable();
                    grown.push(((j * self.tw + k) as usize, beside.get(beside.len() / 2).copied().unwrap_or(eave)));
                }
                (true, false) => left.push([k, j]),
                _ => {}
            }
        }
        self.uncover(left, was);
        for (to, roof) in grown {
            self.save_cell(to);
            self.class[to] |= BUILT;
            self.top[to] = roof;
        }
    }

    /// Lays on cells that a building of the outline `was` stood on the nearest ground that no building does.
    fn uncover(&mut self, left: Vec<[i32; 2]>, was: &[[i32; 3]]) {
        let tw = self.tw;
        let at = |[k, j]: [i32; 2]| (j * tw + k) as usize;
        let middle = |[k, j]: [i32; 2]| [self.tx0 + k * self.tstep + self.tstep / 2, self.tz0 + j * self.tstep + self.tstep / 2];
        let ground: Vec<(usize, Option<usize>)> = left.iter().map(|&[k, j]| {
            let from = (1..=6i32).flat_map(|r| (-r..=r).flat_map(move |a| [[a, -r], [a, r], [-r, a], [r, a]])).map(|d| (d[0] * d[0] + d[1] * d[1], [k + d[0], j + d[1]]))
                .filter(|(_, c)| c.iter().all(|v| (0..tw).contains(v)))
                .filter(|&(_, c)| self.class[at(c)] & BUILT == 0 && { let [x, z] = middle(c); !within(was, x, z) })
                .min_by_key(|e| e.0);
            (at([k, j]), from.map(|(_, c)| at(c)))
        }).collect();
        if !ground.is_empty() && self.lot_edits.uncovered.is_empty() {
            self.lot_edits.uncovered.resize(self.class.len().div_ceil(64), 0);
        }
        for (to, from) in ground {
            self.save_cell(to);
            if self.class[to] & BUILT != 0 || !matches!(self.class[to] & 7, ROAD | PAVEMENT) {
                self.lot_edits.uncovered[to / 64] |= 1 << (to % 64);
            }
            if let Some(from) = from {
                (self.class[to], self.tint[to], self.top[to]) = (self.class[from], self.tint[from], self.top[from]);
            } else {
                (self.class[to], self.top[to]) = (YARD, NONE);
            }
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

/// A change can touch a survey row by key even on a tile far from the new lot.
pub(super) struct ChangedLot {
    key: u64,
    low: Point,
    high: Point,
}

impl ChangedLot {
    fn new(key: u64, lines: Vec<LotLine>) -> Self {
        // A street needs a corner beside an endpoint before it can draw back
        // a longer wall. Other sides affect only the strip along the line.
        let pad = BESIDE + LAP;
        let mut low = [f32::INFINITY; 2];
        let mut high = [f32::NEG_INFINITY; 2];
        for l in lines {
            for a in 0..2 {
                let end = l.from[a] + l.way[a] * l.long;
                low[a] = low[a].min(end).min(l.from[a]);
                high[a] = high[a].max(end).max(l.from[a]);
            }
        }
        Self { key, low: low.map(|x| x - pad), high: high.map(|x| x + pad) }
    }

    /// Whether a coarse pack, which has no buildings to ask, has ground beside it.
    fn over(&self, p: &Pack) -> bool {
        let end = [p.tx0, p.tz0].map(|o| (o + p.tw * p.tstep + p.tstep) as f32);
        p.is_coarse() && (0..2).all(|a| end[a] >= self.low[a] && (([p.tx0, p.tz0][a] - p.tstep) as f32) <= self.high[a])
    }

    fn touches(&self, b: &Building) -> bool {
        self.key == crate::houses::record::key(b.low, b.high)
            || (0..2).all(|a| b.low[a] as f32 <= self.high[a] && b.high[a] as f32 >= self.low[a])
    }
}

/// Both sequences follow hero placement order since each line acts on the result of earlier lines.
/// A change of shop use or a file reorder between independent sources leaves the tile alone.
pub(super) fn changes<'a>(sites: impl DoubleEndedIterator<Item = &'a crate::houses::Site>) -> Vec<ChangedLot> {
    STATE.with(|st| {
        let mut changed = Vec::new();
        if st.packs.borrow().is_empty() {
            return changed;
        }
        let heroes = st.heroes.borrow();
        let mut old = heroes.iter().filter(|h| h.sort >= landmarks::HOUSES)
            .filter_map(|h| Some((landmarks::survey_lot(h.sort)?, h.at[1])));
        let mut new = sites.map(|s| ((s.key, s.lot_lines()), s.foot));
        // Skip a common suffix first so inserting or removing a wing does
        // not make every subsequent placement appear to have moved.
        let (old_tail, new_tail) = loop {
            let (from, to) = (old.next_back(), new.next_back());
            if from != to {
                break (from, to);
            }
            if from.is_none() {
                return changed;
            }
        };
        let mut old = old.chain(old_tail);
        let mut new = new.chain(new_tail);
        loop {
            let (from, to) = (old.next(), new.next());
            if from.is_none() && to.is_none() {
                break;
            }
            if from != to {
                for ((key, lines), _) in [from, to].into_iter().flatten() {
                    changed.push(ChangedLot::new(key, lines));
                }
            }
        }
        changed
    })
}

pub(super) fn refresh(changed: &[ChangedLot]) {
    if changed.is_empty() {
        return;
    }
    let sync = STATE.with(|st| {
        let mut packs = st.packs.borrow_mut();
        let affected: Vec<_> = packs.iter().enumerate().filter_map(|(i, p)| {
            (changed.iter().any(|lot| lot.over(p)) || p.buildings.iter().any(|b| changed.iter().any(|lot| lot.touches(b)))).then_some(i)
        }).collect();
        if affected.is_empty() {
            return false;
        }
        let mut bridges = Vec::new();
        for &i in &affected {
            let lines = house_lot_lines_for_pack(&packs[i]);
            let p = &mut packs[i];
            // A seam repair can outlive the neighbour that supplied it.
            undo_bridge_repairs(p);
            p.undo_lots();
            p.apply_lots(&lines);
            if p.tstep > 0 && p.tstep <= 10 && !p.class.is_empty() {
                bridges.extend(adjacent_skybridge_tiles(&packs, i, !lines.is_empty()));
            }
        }
        bridges.sort_unstable();
        bridges.dedup();
        refresh_skybridges(&mut packs, bridges);
        affected.iter().any(|&i| packs[i].gstep <= 10)
    });
    if sync {
        frontage::sync_fittings();
    }
}

#[cfg(test)]
#[path = "tests/lot_lines.rs"]
mod tests;

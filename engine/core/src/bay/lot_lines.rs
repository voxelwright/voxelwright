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
fn opens_joint(a: &[i32; 3], ends: [&[i32; 3]; 2], pull: Point, lots: &[Vec<LotLine>], near_ids: &[u32]) -> bool {
    near_ids.iter().flat_map(|&li| &lots[li as usize]).filter(|side| !side.street).any(|side| {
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
#[cfg(test)]
fn fit_line(verts: &mut [[i32; 3]], line: &LotLine, shop_lengths: Option<&[f32]>, lots: &[Vec<LotLine>]) -> bool {
    let all: Vec<u32> = (0..lots.len() as u32).collect();
    fit_line_near(verts, line, shop_lengths, lots, &all)
}

fn fit_line_near(verts: &mut [[i32; 3]], line: &LotLine, shop_lengths: Option<&[f32]>, lots: &[Vec<LotLine>], near_ids: &[u32]) -> bool {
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
                    || !opens_joint(&ring[i], neighbours(i).map(|j| &ring[j]), line.inward.map(|v| v * off), lots, near_ids))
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
        if !line.street && fit_line_near(verts, line, None, &[], &[]) {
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
    pub(super) eaves: Vec<(usize, i32)>,
    pub(super) edges: Vec<(usize, [i32; 3], f32)>,
    pub(super) cells: Vec<(u32, i16, u8, u8, u16)>,
    // A copied sidewalk over formerly unpaved ground may need lowering to
    // the door. An actual street under a projecting bay keeps its grade.
    pub(super) uncovered: Vec<u64>,
    /// Those of them that the sidewalks took in. They go with the sidewalks: another survey takes in others.
    pub(super) reclaimed: Vec<u32>,
    pub(super) bridge_walks: Vec<(u32, u8)>,
    pub(super) survey_bridges: Option<Vec<Skybridge>>,
}

impl LotEdits {
    /// Samples that a whole building's paving takes in though the survey had no part of a building there.
    pub(super) fn reclaim(&mut self, samples: &[u32], of: usize) {
        if samples.is_empty() {
            return;
        }
        if self.uncovered.is_empty() {
            self.uncovered.resize(of.div_ceil(64), 0);
        }
        for &k in samples {
            if !self.uncovered(k as usize) {
                self.uncovered[k as usize / 64] |= 1 << (k % 64);
                self.reclaimed.push(k);
            }
        }
    }

    pub(super) fn undo_reclaim(&mut self) {
        for k in self.reclaimed.drain(..) {
            self.uncovered[k as usize / 64] &= !(1 << (k % 64));
        }
    }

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
            + self.reclaimed.capacity() * size_of::<u32>()
            + self.bridge_walks.capacity() * size_of::<(u32, u8)>()
            + self.survey_bridges.as_ref().map_or(0, |v| v.capacity() * size_of::<Skybridge>())
    }
}

impl Pack {
    pub(super) fn save_cell(&mut self, i: usize) {
        self.lot_edits.cells.push((i as u32, self.top[i], self.class[i], self.tint[i], self.walls.get(i).copied().unwrap_or(0)));
    }

    pub(super) fn undo_lots(&mut self) {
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
}

/// Per-tile 2D spatial grid over `lots` so `line_up` and `clear_outline` inspect only
/// the 1–8 lots beside each building instead of scanning all ~2,000 lots in the tile (#2580).
pub(super) struct LotGrid {
    boxes: Vec<[f32; 4]>,
    bx0: i32,
    bz0: i32,
    bw: i32,
    bh: i32,
    buckets: Vec<Vec<u32>>,
}

const LOT_GRID_SHIFT: i32 = 8; // 256 cells = 25.6 m

impl LotGrid {
    pub(super) fn new(lots: &[Vec<LotLine>]) -> Self {
        let mut boxes = Vec::with_capacity(lots.len());
        let (mut min_bx, mut min_bz) = (i32::MAX, i32::MAX);
        let (mut max_bx, mut max_bz) = (i32::MIN, i32::MIN);
        for lot in lots {
            let mut b = [f32::INFINITY, f32::INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY];
            for l in lot {
                let x1 = l.from[0] + l.way[0] * l.long;
                let z1 = l.from[1] + l.way[1] * l.long;
                b[0] = b[0].min(l.from[0]).min(x1);
                b[1] = b[1].min(l.from[1]).min(z1);
                b[2] = b[2].max(l.from[0]).max(x1);
                b[3] = b[3].max(l.from[1]).max(z1);
            }
            if b[0] <= b[2] && b[1] <= b[3] {
                min_bx = min_bx.min((b[0].floor() as i32) >> LOT_GRID_SHIFT);
                min_bz = min_bz.min((b[1].floor() as i32) >> LOT_GRID_SHIFT);
                max_bx = max_bx.max((b[2].ceil() as i32) >> LOT_GRID_SHIFT);
                max_bz = max_bz.max((b[3].ceil() as i32) >> LOT_GRID_SHIFT);
            }
            boxes.push(b);
        }
        if boxes.len() < 16 || min_bx > max_bx || min_bz > max_bz {
            return Self { boxes, bx0: 0, bz0: 0, bw: 0, bh: 0, buckets: Vec::new() };
        }
        let bw = max_bx - min_bx + 1;
        let bh = max_bz - min_bz + 1;
        let total_cells = (bw as usize).saturating_mul(bh as usize);
        if total_cells > 16_384 {
            return Self { boxes, bx0: 0, bz0: 0, bw: 0, bh: 0, buckets: Vec::new() };
        }
        let mut buckets = vec![Vec::new(); total_cells];
        for (li, b) in boxes.iter().enumerate() {
            if b[0] > b[2] || b[1] > b[3] {
                continue;
            }
            let x0 = ((b[0].floor() as i32) >> LOT_GRID_SHIFT).max(min_bx);
            let x1 = ((b[2].ceil() as i32) >> LOT_GRID_SHIFT).min(max_bx);
            let z0 = ((b[1].floor() as i32) >> LOT_GRID_SHIFT).max(min_bz);
            let z1 = ((b[3].ceil() as i32) >> LOT_GRID_SHIFT).min(max_bz);
            for bz in z0..=z1 {
                let row = ((bz - min_bz) * bw) as usize;
                for bx in x0..=x1 {
                    buckets[row + (bx - min_bx) as usize].push(li as u32);
                }
            }
        }
        Self { boxes, bx0: min_bx, bz0: min_bz, bw, bh, buckets }
    }

    fn query(&self, x0: f32, z0: f32, x1: f32, z1: f32, out: &mut Vec<u32>) {
        out.clear();
        if self.boxes.is_empty() {
            return;
        }
        if self.buckets.is_empty() {
            for (li, b) in self.boxes.iter().enumerate() {
                if b[2] >= x0 && b[0] <= x1 && b[3] >= z0 && b[1] <= z1 {
                    out.push(li as u32);
                }
            }
            return;
        }
        let bx0 = ((x0.floor() as i32) >> LOT_GRID_SHIFT).max(self.bx0);
        let bx1 = ((x1.ceil() as i32) >> LOT_GRID_SHIFT).min(self.bx0 + self.bw - 1);
        let bz0 = ((z0.floor() as i32) >> LOT_GRID_SHIFT).max(self.bz0);
        let bz1 = ((z1.ceil() as i32) >> LOT_GRID_SHIFT).min(self.bz0 + self.bh - 1);
        if bx0 > bx1 || bz0 > bz1 {
            return;
        }
        for bz in bz0..=bz1 {
            let row = ((bz - self.bz0) * self.bw) as usize;
            for bx in bx0..=bx1 {
                for &li in &self.buckets[row + (bx - self.bx0) as usize] {
                    let b = self.boxes[li as usize];
                    if b[2] >= x0 && b[0] <= x1 && b[3] >= z0 && b[1] <= z1 {
                        out.push(li);
                    }
                }
            }
        }
        if bx0 != bx1 || bz0 != bz1 {
            out.sort_unstable();
            out.dedup();
        }
    }
}

impl Pack {
    /// Applies both `line_up` and `clear_outline` for `gone` buildings using one shared `LotGrid`
    /// so tile load stays O(buildings) instead of O(buildings × lots) on city-wide house packs (#2580).
    pub(super) fn apply_fine_lots(&mut self, lots: &[Vec<LotLine>], gone: &[usize]) {
        if lots.is_empty() && gone.is_empty() {
            return;
        }
        let grid = LotGrid::new(lots);
        let mut near_lots = Vec::new();
        self.line_up_indexed(lots, &grid, &mut near_lots);
        if gone.is_empty() {
            return;
        }
        let standing: Vec<usize> = self
            .buildings
            .iter()
            .enumerate()
            .filter_map(|(i, b)| b.stands().then_some(i))
            .collect();
        for &i in gone {
            self.clear_outline_indexed(i, lots, &grid, &standing, &mut near_lots);
        }
    }

    /// The survey traced buildings with their cornices and bays, a metre and more over their lots, and the wall between two
    /// of them to a metre. Beside a building that stands on its true lot that shows as a blank wall over the pavement and as
    /// a slot between the two: its neighbours go back to the same line and up to the same side.
    #[allow(dead_code)]
    pub(super) fn line_up(&mut self, lots: &[Vec<LotLine>]) {
        if lots.is_empty() {
            return;
        }
        let grid = LotGrid::new(lots);
        let mut near_lots = Vec::new();
        self.line_up_indexed(lots, &grid, &mut near_lots);
    }

    fn line_up_indexed(&mut self, lots: &[Vec<LotLine>], grid: &LotGrid, near_lots: &mut Vec<u32>) {
        if lots.is_empty() {
            return;
        }
        // `fit_sides` shifts by at most `LAP = 25`; `fit_line`'s `beside` and `opens_joint` require
        // endpoints within `OVER/BESIDE = 20`, so `PAD = 65` strictly encloses every lot that can match.
        const LINE_PAD: f32 = OVER + BESIDE + LAP;
        for i in 0..self.buildings.len() {
            let b = &self.buildings[i];
            if b.special != 0 || !b.stands() {
                continue;
            }
            grid.query(
                b.low[0] as f32 - LINE_PAD,
                b.low[1] as f32 - LINE_PAD,
                b.high[0] as f32 + LINE_PAD,
                b.high[1] as f32 + LINE_PAD,
                near_lots,
            );
            if near_lots.is_empty() {
                continue;
            }
            let own = b.first..b.first + b.count;
            let was = self.verts[own.clone()].to_vec();
            let shop_lengths = (b.ground_floor == 1 && b.storey <= 60).then(|| &self.edge_len[own.clone()]);
            let mut moved = false;
            // Settle shared sides before deciding which frontages extend past them.
            for &li in near_lots.iter() {
                moved |= fit_sides(&mut self.verts[own.clone()], &was, &lots[li as usize]);
            }
            for &li in near_lots.iter() {
                for line in lots[li as usize].iter().filter(|l| l.street) {
                    moved |= fit_line_near(&mut self.verts[own.clone()], line, shop_lengths, lots, near_lots);
                }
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
    #[allow(dead_code)]
    pub(super) fn clear_outline(&mut self, i: usize, lots: &[Vec<LotLine>]) {
        let grid = LotGrid::new(lots);
        let standing: Vec<usize> = self
            .buildings
            .iter()
            .enumerate()
            .filter_map(|(k, b)| b.stands().then_some(k))
            .collect();
        let mut near_lots = Vec::new();
        self.clear_outline_indexed(i, lots, &grid, &standing, &mut near_lots);
    }

    fn clear_outline_indexed(
        &mut self,
        i: usize,
        lots: &[Vec<LotLine>],
        grid: &LotGrid,
        standing: &[usize],
        near_lots: &mut Vec<u32>,
    ) {
        let gone = &self.buildings[i];
        let (gl0, gl1, gh0, gh1) = (gone.low[0], gone.low[1], gone.high[0], gone.high[1]);
        grid.query(gl0 as f32 - 4.0, gl1 as f32 - 4.0, gh0 as f32 + 4.0, gh1 as f32 + 4.0, near_lots);
        let was = self.verts[gone.first..gone.first + gone.count].to_vec();
        let near: Vec<&Building> = standing
            .iter()
            .map(|&k| &self.buildings[k])
            .filter(|b| b.low[0] < gh0 + 8 && b.high[0] > gl0 - 8 && b.low[1] < gh1 + 8 && b.high[1] > gl1 - 8)
            .collect();
        let on_lot = |x: i32, z: i32| {
            let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
            near_lots.iter().any(|&li| {
                let b = grid.boxes[li as usize];
                px >= b[0] && px <= b[2] && pz >= b[1] && pz <= b[3]
                    && crate::houses::record::lot_depth(&lots[li as usize], [px, pz]) > 4.0
            })
        };
        let (wx0, wz0, wx1, wz1) = verts_bbox(&was);
        let mut left = Vec::new();
        for (cell, [x, z]) in self.cells_about(i) {
            if x >= wx0 && x <= wx1 && z >= wz0 && z <= wz1
                && within(&was, x, z)
                && !on_lot(x, z)
                && !near.iter().any(|b| self.point_inside(b, x, z))
            {
                left.push(cell);
            }
        }
        self.uncover(left, &was);
    }

    /// A coarse pack has the city as heights and no outlines. A cell of it that a whole building's wall runs through was as
    /// high as the building that stood there, and what of it is outside the wall was left as a post of the old one's paint.
    /// It takes after the nearest cell clear of every whole building: a neighbour's roof and wall, or the ground.
    pub(super) fn clear_coarse(&mut self, lots: &[Vec<LotLine>]) {
        if !self.is_coarse() || lots.is_empty() {
            return;
        }
        let (step, tw) = (self.tstep, self.tw);
        let half = step as f32 * std::f32::consts::FRAC_1_SQRT_2;
        let middle = |k: i32, j: i32| [(self.tx0 + k * step + step / 2) as f32 + 0.5, (self.tz0 + j * step + step / 2) as f32 + 0.5];
        let mut touched = vec![0u64; ((tw * tw) as usize).div_ceil(64)];
        let mut mixed = Vec::new();
        for lot in lots {
            let Some([low, high]) = self.lot_cells(lot) else { continue };
            for j in low[1]..=high[1] {
                for k in low[0]..=high[0] {
                    let bit = (j * tw + k) as usize;
                    if (touched[bit >> 6] >> (bit & 63)) & 1 != 0 {
                        continue;
                    }
                    let depth = crate::houses::record::lot_depth(lot, middle(k, j));
                    if depth > -half {
                        touched[bit >> 6] |= 1u64 << (bit & 63);
                        if depth < half {
                            mixed.push((k, j));
                        }
                    }
                }
            }
        }
        self.finish_clear_coarse(&touched, mixed);
    }

    /// Zero-allocation coarse clearing directly from `HeroIndex` candidates: skips any house whose
    /// conservative cell box is already fully marked in the 8 KB `touched` bitset, avoiding 50k+
    /// `Vec<LotLine>` allocations, `sin_cos()`, and `lot_depth()` calls on city-scale L1/L2 tiles (#2580).
    pub(super) fn clear_coarse_from_index(&mut self) {
        if !self.is_coarse() || landmarks::house_count() == 0 {
            return;
        }
        let Some(candidates) = house_candidates_for_coarse_pack(self) else {
            let lots = landmarks::lot_lines();
            self.clear_coarse(&lots);
            return;
        };
        if candidates.is_empty() {
            return;
        }
        let (step, tw, tx0, tz0) = (self.tstep, self.tw, self.tx0, self.tz0);
        let half = step as f32 * std::f32::consts::FRAC_1_SQRT_2;
        let middle = |k: i32, j: i32| [(tx0 + k * step + step / 2) as f32 + 0.5, (tz0 + j * step + step / 2) as f32 + 0.5];
        let touched = std::cell::RefCell::new(vec![0u64; ((tw * tw) as usize).div_ceil(64)]);
        let mixed = std::cell::RefCell::new(Vec::new());
        landmarks::for_each_house_lot_lines_filtered(
            &candidates,
            |[lx, lz, hx, hz]| {
                let k0 = ((lx - tx0).div_euclid(step) - 1).max(0);
                let k1 = ((hx - tx0).div_euclid(step) + 1).min(tw - 1);
                let j0 = ((lz - tz0).div_euclid(step) - 1).max(0);
                let j1 = ((hz - tz0).div_euclid(step) + 1).min(tw - 1);
                if k0 > k1 || j0 > j1 {
                    return false;
                }
                let t = touched.borrow();
                for j in j0..=j1 {
                    let row = (j * tw) as usize;
                    for k in k0..=k1 {
                        let bit = row + k as usize;
                        if (t[bit >> 6] >> (bit & 63)) & 1 == 0 {
                            return true;
                        }
                    }
                }
                false
            },
            |lot| {
                let Some([low, high]) = self.lot_cells(lot) else { return };
                let mut t = touched.borrow_mut();
                let mut m = mixed.borrow_mut();
                for j in low[1]..=high[1] {
                    let row = (j * tw) as usize;
                    for k in low[0]..=high[0] {
                        let bit = row + k as usize;
                        if (t[bit >> 6] >> (bit & 63)) & 1 != 0 {
                            continue;
                        }
                        let depth = crate::houses::record::lot_depth(lot, middle(k, j));
                        if depth > -half {
                            t[bit >> 6] |= 1u64 << (bit & 63);
                            if depth < half {
                                m.push((k, j));
                            }
                        }
                    }
                }
            },
        );
        self.finish_clear_coarse(&touched.into_inner(), mixed.into_inner());
    }

    fn finish_clear_coarse(&mut self, touched: &[u64], mixed: Vec<(i32, i32)>) {
        if mixed.is_empty() {
            return;
        }
        let tw = self.tw;
        let at = |(k, j): (i32, i32)| (j * tw + k) as usize;
        let is_touched = |(k, j): (i32, i32)| {
            let bit = (j * tw + k) as usize;
            (touched[bit >> 6] >> (bit & 63)) & 1 != 0
        };
        let near: Vec<_> = mixed
            .into_iter()
            .filter(|&c| self.class[at(c)] & (BUILT | CANOPY) == BUILT)
            .map(|(k, j)| {
                let from = (-3..=3i32)
                    .flat_map(|dj| (-3..=3i32).map(move |dk| (dk * dk + dj * dj, (k + dk, j + dj))))
                    .filter(|(_, c)| (0..tw).contains(&c.0) && (0..tw).contains(&c.1) && !is_touched(*c) && self.class[at(*c)] & CANOPY == 0)
                    .min();
                (at((k, j)), from.map(|(_, c)| at(c)))
            })
            .collect();
        for (to, from) in near {
            self.save_cell(to);
            let Some(from) = from else {
                (self.class[to], self.top[to]) = (YARD, NONE);
                continue;
            };
            (self.class[to], self.tint[to], self.top[to], self.walls[to]) =
                (self.class[from], self.tint[from], self.top[from], self.walls[from]);
        }
        // (Each once, so in any order: `house_mass` looks one up.)
        self.lot_edits.cells.sort_unstable_by_key(|c| c.0);
    }

    /// The generated building that a coarse sample was made from, where `clear_coarse` took it off for the building itself
    /// to stand there. Cells too coarse for that (`landmarks::REALM_MOST`) have only the sample: a house was a stump in
    /// them, or nothing (#2844).
    pub(super) fn house_mass(&self, x: i32, z: i32, size: i32, g: i32) -> Option<(i32, u8, Kind)> {
        if !self.generated || size <= landmarks::REALM_MOST {
            return None;
        }
        let here = self.cell(x, z)? as u32;
        let cells = &self.lot_edits.cells;
        let &(_, top, class, tint, wall) = &cells[cells.binary_search_by_key(&here, |c| c.0).ok()?];
        (class & BUILT != 0 && i32::from(top) > g).then_some((i32::from(top), tint, wall as Kind))
    }

    pub(super) fn is_coarse(&self) -> bool {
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
        let (wx0, wz0, wx1, wz1) = verts_bbox(was);
        let (nx0, nz0, nx1, nz1) = verts_bbox(now);
        let stood: Vec<bool> = cells
            .iter()
            .map(|&(_, [x, z])| x >= wx0 && x <= wx1 && z >= wz0 && z <= wz1 && within(was, x, z))
            .collect();
        let (mut grown, mut left) = (Vec::new(), Vec::new());
        for (&([k, j], [x, z]), &stood_here) in cells.iter().zip(&stood) {
            let in_now = x >= nx0 && x <= nx1 && z >= nz0 && z <= nz1 && within(now, x, z);
            match (stood_here, in_now) {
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
        if left.is_empty() {
            return;
        }
        let tw = self.tw;
        let tstep = self.tstep;
        let tx0 = self.tx0;
        let tz0 = self.tz0;
        let half = tstep / 2;
        let (wx0, wz0, wx1, wz1) = verts_bbox(was);
        let at = |[k, j]: [i32; 2]| (j * tw + k) as usize;
        let mut ground: Vec<(usize, Option<usize>)> = Vec::with_capacity(left.len());
        for &[k, j] in &left {
            let mut best_d2 = i32::MAX;
            let mut best_cell: Option<usize> = None;
            for r in 1..=6i32 {
                // Any candidate in ring `r` or farther has `d^2 >= r^2`; since `min_by_key` keeps
                // the earliest hit on ties, once `best_d2 <= r^2` no outer ring can win.
                if best_d2 <= r * r {
                    break;
                }
                for a in -r..=r {
                    let d2 = a * a + r * r;
                    if d2 >= best_d2 {
                        continue;
                    }
                    for d in [[a, -r], [a, r], [-r, a], [r, a]] {
                        let ck = k + d[0];
                        let cj = j + d[1];
                        if ck < 0 || ck >= tw || cj < 0 || cj >= tw {
                            continue;
                        }
                        let ci = (cj * tw + ck) as usize;
                        if self.class[ci] & BUILT != 0 {
                            continue;
                        }
                        let x = tx0 + ck * tstep + half;
                        let z = tz0 + cj * tstep + half;
                        if x >= wx0 && x <= wx1 && z >= wz0 && z <= wz1 && within(was, x, z) {
                            continue;
                        }
                        best_d2 = d2;
                        best_cell = Some(ci);
                        // All 4 entries in this inner array share the same `d2`, so none can beat `best_d2`.
                        break;
                    }
                }
            }
            ground.push((at([k, j]), best_cell));
        }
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

/// Conservative integer bounding box `(min_x - 1, min_z - 1, max_x, max_z)` for `within(verts, x, z)`.
#[inline]
fn verts_bbox(verts: &[[i32; 3]]) -> (i32, i32, i32, i32) {
    let (mut x0, mut z0, mut x1, mut z1) = (i32::MAX, i32::MAX, i32::MIN, i32::MIN);
    for v in verts {
        x0 = x0.min(v[0]);
        z0 = z0.min(v[1]);
        x1 = x1.max(v[0]);
        z1 = z1.max(v[1]);
    }
    (x0.saturating_sub(1), z0.saturating_sub(1), x1, z1)
}

/// Whether the middle of a cell is inside an outline. A ring inside a ring is a yard.
#[inline]
fn within(verts: &[[i32; 3]], x: i32, z: i32) -> bool {
    let (px, pz) = (x as f32 + 0.5, z as f32 + 0.5);
    let (mut start, mut inside) = (0, false);
    let len = verts.len();
    for (i, a) in verts.iter().enumerate() {
        let last = a[2] & 4 != 0 || i + 1 == len;
        let c = if last { verts[start] } else { verts[i + 1] };
        if last {
            start = i + 1;
        }
        // For exact-f32 integers, `v as f32 > z as f32 + 0.5` iff `v > z`; skips float math on ~90% of edges.
        if (a[1] > z) != (c[1] > z) {
            let (ax, az, cx, cz) = (a[0] as f32, a[1] as f32, c[0] as f32, c[1] as f32);
            if px < ax + (pz - az) / (cz - az) * (cx - ax) {
                inside = !inside;
            }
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

/// Test helper matching `changes_raw` for an in-memory `&Site` sequence.
#[cfg(test)]
pub(super) fn changes<'a>(sites: impl DoubleEndedIterator<Item = &'a crate::houses::Site>) -> Vec<ChangedLot> {
    let owned: Vec<crate::houses::Site> = sites.cloned().collect();
    let raw = crate::houses::store::RawHouses::from_sites(&owned);
    changes_raw(&raw)
}

/// Both sequences follow hero placement order since each line acts on the result of earlier lines.
/// A change of shop use or a file reorder between independent sources leaves the tile alone.
pub(super) fn changes_raw(raw: &crate::houses::store::RawHouses) -> Vec<ChangedLot> {
    STATE.with(|st| {
        let mut changed = Vec::new();
        if st.packs.borrow().is_empty() {
            return changed;
        }
        let old_items: Vec<(u32, i32)> = if st.house_heroes_implicit.get() {
            (0..landmarks::house_count())
                .filter_map(landmarks::house_ordered_id_and_foot)
                .collect()
        } else {
            st.heroes
                .borrow()
                .iter()
                .filter(|h| h.sort >= landmarks::HOUSES)
                .map(|h| (h.sort, h.at[1]))
                .collect()
        };
        let mut old = old_items
            .into_iter()
            .filter_map(|(sort, foot)| Some((landmarks::survey_lot(sort)?, foot)));
        let mut new = (0..raw.len()).filter_map(|pos| {
            let idx = raw.order_idx(pos);
            Some((raw.survey_lot(idx)?, raw.foot(idx)))
        });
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
            let lines = if packs[i].is_coarse() {
                Vec::new()
            } else {
                house_lot_lines_for_pack(&packs[i])
            };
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

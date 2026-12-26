//! What stands beside a whole building's lot (#2580).
//!
//! The survey traced buildings from above, with their cornices and bays, so an outline goes over its lot. A building made from
//! rules stands on its true lot (`houses`): its neighbours are drawn back to the same lines when a tile loads, and what the
//! survey had of the building it replaces is cleared from the ground beside it.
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

/// Moves a neighbour's walls to one line of a lot beside it: back to a street's, or up to the side they share. Returns
/// whether any moved.
fn draw_back(verts: &mut [[i32; 3]], line: &LotLine) -> bool {
    let at = |v: &[i32; 3]| {
        let d = sub([v[0] as f32, v[1] as f32], line.from);
        (dot(d, line.way), dot(d, line.inward))
    };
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
        start = end + 1;
        let n = ring.len();
        let over = |v: &[i32; 3]| { let (t, off) = at(v); (-OVER..-1.0).contains(&off) && (-ON..line.long + ON).contains(&t) };
        // (A corner is of the wall that begins there, and of the one that ends there. Where one of them is over the street,
        // a blank return beside it goes too: left alone it would stand there by itself.)
        let street = (0..n).any(|i| over(&ring[i]) && [i, (i + n - 1) % n].iter().any(|&k| ring[k][2] & 3 == 3));
        for i in 0..n {
            let (t, off) = at(&ring[i]);
            let moves = if line.street {
                street && over(&ring[i])
            } else {
                off.abs() > 1.0 && (-SLOT..LAP).contains(&off) && (-BESIDE..line.long + BESIDE).contains(&t)
            };
            if moves {
                ring[i][0] = (ring[i][0] as f32 - line.inward[0] * off).round() as i32;
                ring[i][1] = (ring[i][1] as f32 - line.inward[1] * off).round() as i32;
                moved = true;
            }
        }
    }
    moved
}

impl Pack {
    /// The survey traced buildings with their cornices and bays, a metre and more over their lots, and the wall between two
    /// of them to a metre. Beside a building that stands on its true lot that shows as a blank wall over the pavement and as
    /// a slot between the two: its neighbours go back to the same line and up to the same side.
    pub(super) fn line_up(&mut self, lots: &[[LotLine; 4]]) {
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
            // (Every line has its turn: one that moved a wall does not spare it the next.)
            let mut moved = false;
            for line in lots.iter().flatten() {
                moved |= draw_back(&mut self.verts[own.clone()], line);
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
    pub(super) fn clear_outline(&mut self, i: usize, lots: &[[LotLine; 4]]) {
        let cells = self.cells_about(i);
        let (Some(&(_, low)), Some(&(_, high))) = (cells.first(), cells.last()) else { return };
        // Reject a lot if even the furthest cell in the inward direction of one side falls short.
        // Use the same half-cell offset and dot product at the extreme as at each cell, including on rotated lots.
        let inside = |l: &LotLine, [x, z]: [i32; 2]| dot(sub([x as f32 + 0.5, z as f32 + 0.5], l.from), l.inward) > 4.0;
        let local: Vec<_> = lots.iter().filter(|lot| lot.iter().all(|l| {
            inside(l, [0, 1].map(|a| if l.inward[a] < 0.0 { low[a] } else { high[a] }))
        })).collect();
        let on_lot = |p| local.iter().any(|lot| lot.iter().all(|l| inside(l, p)));
        let gone = &self.buildings[i];
        let was = self.verts[gone.first..gone.first + gone.count].to_vec();
        let near: Vec<&Building> = self.buildings.iter()
            .filter(|b| b.stands() && (0..2).all(|a| b.low[a] < gone.high[a] + 8 && b.high[a] > gone.low[a] - 8))
            .collect();
        let left = cells.into_iter()
            .filter(|&(_, [x, z])| within(&was, x, z) && !on_lot([x, z]) && !near.iter().any(|b| self.point_inside(b, x, z)))
            .map(|(cell, _)| cell).collect();
        self.uncover(left, &was);
    }

    /// The lengths of a building's walls and the ground beside them, after its corners moved from `was`.
    fn reshape(&mut self, i: usize, was: &[[i32; 3]]) {
        let own = self.buildings[i].first..self.buildings[i].first + self.buildings[i].count;
        let lengths: Vec<f32> = wall_lengths(&self.verts[own.clone()]).collect();
        self.edge_len[own].copy_from_slice(&lengths);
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
            self.class[to] |= BUILT;
            self.top[to] = roof;
        }
    }

    /// Lays on cells that a building of the outline `was` stood on the nearest ground that no building does.
    fn uncover(&mut self, left: Vec<[i32; 2]>, was: &[[i32; 3]]) {
        let tw = self.tw;
        let at = |[k, j]: [i32; 2]| (j * tw + k) as usize;
        let middle = |[k, j]: [i32; 2]| [self.tx0 + k * self.tstep + self.tstep / 2, self.tz0 + j * self.tstep + self.tstep / 2];
        let Some(&first) = left.first() else { return };
        // Neighbouring searches share most of their samples. Test each unbuilt cell against this outline at most once.
        let (mut low, mut high) = (first, first);
        for cell in &left {
            for a in 0..2 {
                low[a] = low[a].min(cell[a]);
                high[a] = high[a].max(cell[a]);
            }
        }
        let [k0, j0] = low.map(|v| v - SEARCH);
        let [width, height] = [0, 1].map(|a| high[a] - low[a] + 2 * SEARCH + 1);
        let mut outside = vec![None; (width * height) as usize];
        let mut eligible = |c @ [k, j]: [i32; 2]| {
            if !(0..tw).contains(&k) || !(0..tw).contains(&j) || self.class[at(c)] & BUILT != 0 {
                return false;
            }
            *outside[((j - j0) * width + k - k0) as usize].get_or_insert_with(|| {
                let [x, z] = middle(c);
                !within(was, x, z)
            })
        };
        // Finish choosing sources before changing any ground.
        let ground: Vec<_> = left.iter().map(|&c| (at(c), nearest_ground(c, &mut eligible).map(at))).collect();
        for (to, from) in ground {
            if let Some(from) = from {
                (self.class[to], self.tint[to], self.top[to]) = (self.class[from], self.tint[from], self.top[from]);
            } else {
                (self.class[to], self.top[to]) = (YARD, NONE);
            }
        }
    }
}

const SEARCH: i32 = 6;

/// Keep the first sample at equal distance, in ring order. A later ring can still beat an earlier corner.
fn nearest_ground([k, j]: [i32; 2], mut eligible: impl FnMut([i32; 2]) -> bool) -> Option<[i32; 2]> {
    let (mut best, mut from) = (i32::MAX, None);
    for r in 1..=SEARCH {
        if r * r >= best {
            break;
        }
        for a in -r..=r {
            let distance = r * r + a * a;
            if distance >= best {
                continue;
            }
            for [dx, dz] in [[a, -r], [a, r], [-r, a], [r, a]] {
                let c = [k + dx, j + dz];
                if eligible(c) {
                    (best, from) = (distance, Some(c));
                    break;
                }
            }
        }
    }
    from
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
#[path = "tests/lot_lines.rs"]
mod tests;

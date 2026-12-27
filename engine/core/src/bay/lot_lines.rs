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

/// Moves a neighbour's walls to one line of a lot beside it: back to a street's, or up to the side they share. Returns
/// whether any moved.
fn draw_back(verts: &mut [[i32; 3]], line: &LotLine, shop_lengths: Option<&[f32]>) -> bool {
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

/// Only the survey values overwritten after permanent place rules have been applied.
/// A sample may be written by several outlines, so restore writes in reverse order.
#[derive(Default)]
pub(super) struct LotEdits {
    eaves: Vec<(usize, i32)>,
    edges: Vec<(usize, [i32; 3], f32)>,
    cells: Vec<(u32, i16, u8, u8)>,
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
            + self.cells.capacity() * size_of::<(u32, i16, u8, u8)>()
            + self.uncovered.capacity() * size_of::<u64>()
            + self.bridge_walks.capacity() * size_of::<(u32, u8)>()
            + self.survey_bridges.as_ref().map_or(0, |v| v.capacity() * size_of::<Skybridge>())
    }
}

impl Pack {
    fn save_cell(&mut self, i: usize) {
        self.lot_edits.cells.push((i as u32, self.top[i], self.class[i], self.tint[i]));
    }

    fn undo_lots(&mut self) {
        walk_widths::undo(self);
        let edits = std::mem::take(&mut self.lot_edits);
        for (i, top, class, tint) in edits.cells.into_iter().rev() {
            let i = i as usize;
            (self.top[i], self.class[i], self.tint[i]) = (top, class, tint);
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
            let shop_lengths = (b.ground_floor == 1 && b.storey <= 60).then(|| &self.edge_len[own.clone()]);
            let mut moved = false;
            for line in lots.iter().flatten() {
                moved |= draw_back(&mut self.verts[own.clone()], line, shop_lengths);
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
        // (A cell on the lot's edge has a part outside it.)
        let on_lot = |x: i32, z: i32| lots.iter().any(|lot| lot.iter().all(|l| dot(sub([x as f32 + 0.5, z as f32 + 0.5], l.from), l.inward) > 4.0));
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
    fn new(key: u64, lines: [LotLine; 4]) -> Self {
        // A street needs a corner beside an endpoint before it can draw back
        // a longer wall. Other sides affect only the strip along the line.
        let pad = BESIDE + LAP;
        let mut low = lines[0].from;
        let mut high = low;
        for l in lines {
            for a in 0..2 {
                let end = l.from[a] + l.way[a] * l.long;
                low[a] = low[a].min(end);
                high[a] = high[a].max(end);
            }
        }
        Self { key, low: low.map(|x| x - pad), high: high.map(|x| x + pad) }
    }

    fn touches(&self, b: &Building) -> bool {
        self.key == crate::houses::record::key(b.low, b.high)
            || (0..2).all(|a| b.low[a] as f32 <= self.high[a] && b.high[a] as f32 >= self.low[a])
    }
}

/// Compare in placement order since each line acts on the result of earlier lines.
/// No tile scan or undo for a change of shop use on the same lots.
pub(super) fn changes(sites: &[crate::houses::Site]) -> Vec<ChangedLot> {
    STATE.with(|st| {
        let mut changed = Vec::new();
        if st.packs.borrow().is_empty() {
            return changed;
        }
        let heroes = st.heroes.borrow();
        let mut old = heroes.iter().filter(|h| h.sort >= landmarks::HOUSES)
            .filter_map(|h| Some((landmarks::survey_lot(h.sort)?, h.at[1])));
        let mut new = sites.iter().map(|s| ((s.key, s.lot_lines()), s.foot));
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
            p.buildings.iter().any(|b| changed.iter().any(|lot| lot.touches(b))).then_some(i)
        }).collect();
        if affected.is_empty() {
            return false;
        }
        let lines = landmarks::lot_lines();
        let mut bridges = Vec::new();
        for &i in &affected {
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

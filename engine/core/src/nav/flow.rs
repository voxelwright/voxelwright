//! Multi-threat panic flow fields over walkable nav tiles (#164).
//!
//! Uses a two-pass Safe-Boundary Dijkstra over walkable tile spans within the threat radii:
//! 1. Compute threat distance & local danger cost around all active threats (explosions, gunfire).
//! 2. Propagate escape cost inward from the safe outer frontier (or furthest corner if enclosed),
//!    penalizing proximity to threat cores so panicking crowds route cleanly *around* walls,
//!    craters, and explosions rather than dead-ending against obstacles.
//!
//! Sampling `FlowField::sample(x, y, z)` runs in O(1) per agent (hundreds of panicking NPCs
//! per tick with zero per-agent A* searches).

use crate::nav::heightfield::{
    DIR_OFFSETS, MOVE_DROP, MOVE_VAULT, MOVE_WALK, NAV_STEP, TILE_CELLS, VoxelSource,
    col_center, col_index, world_to_col, world_to_tile,
};
use crate::nav::tiles::{TileCache, edge_step_cost};
use std::cmp::Reverse;
use std::collections::BinaryHeap;

/// Maximum threat radius clamped per threat source (500 cells = 50 m).
const MAX_THREAT_RADIUS: f32 = 500.0;
/// Maximum flow bounding box width/height in nav tiles (12 * 6.4 m = 76.8 m across).
const MAX_FLOW_TILES_SIDE: i32 = 12;

#[derive(Clone, Copy, Debug)]
pub struct Threat {
    pub x: f32,
    pub y: f32,
    pub z: f32,
    pub radius: f32,
}

/// An escape field as it is sampled: the window of tiles it covers and one vector a span.
#[derive(Default)]
struct Field {
    /// Tile bounding box of the built flow field (`[tx0..tx0+grid_w, tz0..tz0+grid_h)`).
    tx0: i32,
    tz0: i32,
    grid_w: usize,
    grid_h: usize,
    /// Per-tile `(offset, generation)` into `vectors` (`(u32::MAX, 0)` if tile not included).
    tile_entries: Vec<(u32, u32)>,
    /// Unit escape vector `[dx, dz]` per dense span index (`[0.0, 0.0]` outside danger / safe).
    vectors: Vec<[f32; 2]>,
}

impl Field {
    fn clear(&mut self) {
        self.grid_w = 0;
        self.grid_h = 0;
        self.tile_entries.clear();
        self.vectors.clear();
    }
}

/// How far a field has been worked out (`FlowField::step`).
#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Stage {
    /// Nothing is being worked out.
    #[default]
    Rest,
    /// The threats have been told; the window is to be laid.
    Open,
    /// Reading the spans and edges of the window's tiles, from this one on.
    Gather(usize),
    /// Turning the edges round.
    Links,
    /// The way out spreads inwards from what is safe, or from a pocket's corner (so many pockets before).
    Flood(u32),
    /// A pocket no way out has reached gets its furthest corner as one.
    Pocket(u32),
    /// Adding up which way each span goes down, from this edge on.
    Slope(usize),
    Seal,
}

/// Built panic flow field ready for O(1) per-agent sampling, with reusable flat CSR scratch buffers
/// so repeated builds during explosions allocate zero nested `Vec`s.
///
/// It is worked out whole (`build`) or a slice at a time (`anew`, `add_threat`, `step`): the field round a shot in the street
/// has some 30,000 spans and took 3 to 5 ms of the frame the shot was fired in (#2590). Until a sliced one is whole, the one before serves.
#[derive(Default)]
pub struct FlowField {
    threats: Vec<Threat>,
    /// What is sampled, and what is being worked out.
    now: Field,
    next: Field,
    stage: Stage,
    /// Reusable output slot for WASM C-ABI `nav_flow_sample` / `nav_flow_vec_ptr`.
    pub last_vec: [f32; 2],
    // Reusable flat scratch buffers (zero per-call nested heap allocations).
    wx_arr: Vec<f32>,
    wy_arr: Vec<f32>,
    wz_arr: Vec<f32>,
    danger: Vec<f32>,
    is_safe: Vec<u8>,
    escape: Vec<f32>,
    raw_edges: Vec<(u32, u32, f32)>,
    rev_offsets: Vec<u32>,
    rev_cursor: Vec<u32>,
    rev_edges: Vec<(u32, f32)>,
    sum_x: Vec<f32>,
    sum_z: Vec<f32>,
    best_drop: Vec<f32>,
    best_dx: Vec<f32>,
    best_dz: Vec<f32>,
    heap: BinaryHeap<Reverse<(u32, u32)>>,
}

impl FlowField {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.threats.clear();
        self.now.clear();
        self.stage = Stage::Rest;
        self.last_vec = [0.0, 0.0];
    }

    /// Forgets the threats and begins another field (`add_threat`, then `step` until it is whole). The one there is serves until then.
    pub fn anew(&mut self) {
        self.threats.clear();
        self.stage = Stage::Open;
    }

    pub fn add_threat(&mut self, x: f32, y: f32, z: f32, radius: f32) {
        if !x.is_finite() || !y.is_finite() || !z.is_finite() || !radius.is_finite() || radius <= 0.0 {
            return;
        }
        let r = radius.clamp(NAV_STEP as f32, MAX_THREAT_RADIUS);
        self.threats.push(Threat { x, y, z, radius: r });
    }

    /// Builds the escape flow field for all registered threats, baking all missing tiles in the window.
    /// Returns number of walkable spans populated.
    pub fn build<S: VoxelSource>(&mut self, cache: &mut TileCache, src: &mut S) -> usize {
        self.build_budgeted(cache, src, usize::MAX)
    }

    /// Builds the escape flow field over cached tiles in the threat window while baking at most `max_bake`
    /// missing tiles (ordered nearest to any active threat) so main-thread crash/strike spikes never stall
    /// synchronously baking hundreds of cold tiles.
    pub fn build_budgeted<S: VoxelSource>(
        &mut self,
        cache: &mut TileCache,
        src: &mut S,
        max_bake: usize,
    ) -> usize {
        self.now.clear();
        self.stage = Stage::Rest;
        let Some([min_tx, max_tx, min_tz, max_tz]) = self.window() else { return 0 };

        // Bake up to `max_bake` missing tiles in the threat window, nearest-to-threat first.
        if max_bake == usize::MAX {
            for tz in min_tz..=max_tz {
                for tx in min_tx..=max_tx {
                    cache.ensure_tile(src, (tx, tz));
                }
            }
        } else if max_bake > 0 {
            let mut missing: Vec<((i32, i32), f32)> = Vec::new();
            for tz in min_tz..=max_tz {
                let cz = (tz * TILE_CELLS + TILE_CELLS / 2) as f32;
                for tx in min_tx..=max_tx {
                    if cache.get((tx, tz)).is_some() {
                        continue;
                    }
                    let cx = (tx * TILE_CELLS + TILE_CELLS / 2) as f32;
                    let mut best_d2 = f32::INFINITY;
                    for t in &self.threats {
                        let dx = cx - t.x;
                        let dz = cz - t.z;
                        best_d2 = best_d2.min(dx * dx + dz * dz);
                    }
                    missing.push(((tx, tz), best_d2));
                }
            }
            missing.sort_unstable_by(|a, b| a.1.total_cmp(&b.1));
            for (key, _) in missing.into_iter().take(max_bake) {
                cache.ensure_tile(src, key);
            }
        }

        self.stage = Stage::Open;
        self.step(cache, i64::MAX).unwrap_or(0)
    }

    /// The tiles the field covers, `[min_tx, max_tx, min_tz, max_tz]`; `None` without a threat.
    fn window(&self) -> Option<[i32; 4]> {
        if self.threats.is_empty() {
            return None;
        }
        // Compute tile bounding box covering every threat + 1-tile safe frontier margin.
        let mut min_tx = i32::MAX;
        let mut max_tx = i32::MIN;
        let mut min_tz = i32::MAX;
        let mut max_tz = i32::MIN;
        for t in &self.threats {
            let r = t.radius + TILE_CELLS as f32;
            min_tx = min_tx.min(world_to_tile((t.x - r).floor() as i32));
            max_tx = max_tx.max(world_to_tile((t.x + r).ceil() as i32));
            min_tz = min_tz.min(world_to_tile((t.z - r).floor() as i32));
            max_tz = max_tz.max(world_to_tile((t.z + r).ceil() as i32));
        }
        // Clamp span around the newest threat if threats are scattered very far apart.
        if let Some(newest) = self.threats.last() {
            if max_tx.saturating_sub(min_tx) >= MAX_FLOW_TILES_SIDE {
                let mid = world_to_tile(newest.x.floor() as i32);
                min_tx = mid - MAX_FLOW_TILES_SIDE / 2;
                max_tx = min_tx + MAX_FLOW_TILES_SIDE - 1;
            }
            if max_tz.saturating_sub(min_tz) >= MAX_FLOW_TILES_SIDE {
                let mid = world_to_tile(newest.z.floor() as i32);
                min_tz = mid - MAX_FLOW_TILES_SIDE / 2;
                max_tz = min_tz + MAX_FLOW_TILES_SIDE - 1;
            }
        }

        Some([min_tx, max_tx, min_tz, max_tz])
    }

    /// Goes on with the field being worked out, for about `budget` units (a span read, an edge followed: some 10 ns each).
    /// Once it is whole it takes the place of the one before: the spans it gives a way out, or `None` while there is more to do.
    /// In slices or at once, over the same tiles, it is the same field to the bit.
    pub fn step(&mut self, cache: &TileCache, budget: i64) -> Option<usize> {
        let mut left = budget;
        loop {
            match self.stage {
                Stage::Rest => return Some(0),
                Stage::Open => {
                    left -= self.open(cache);
                    if self.stage == Stage::Rest {
                        self.now.clear();
                        return Some(0);
                    }
                }
                Stage::Gather(tile) => {
                    left -= self.gather(cache, tile);
                    self.stage = if tile + 1 < self.next.tile_entries.len() { Stage::Gather(tile + 1) } else { Stage::Links };
                }
                Stage::Links => {
                    left -= self.link();
                    self.stage = Stage::Flood(0);
                }
                Stage::Flood(pockets) => {
                    if run_reverse_dijkstra(&self.rev_offsets, &self.rev_edges, &self.danger, &mut self.escape, &mut self.heap, &mut left) {
                        self.stage = Stage::Pocket(pockets);
                    }
                }
                Stage::Pocket(pockets) => {
                    left -= (self.spans() / 4) as i64;
                    self.stage = if pockets < 16 && self.pocket() { Stage::Flood(pockets + 1) } else { Stage::Slope(0) };
                }
                Stage::Slope(from) => {
                    let to = self.slope(from, left.max(1));
                    left -= (to - from) as i64;
                    self.stage = if to < self.raw_edges.len() { Stage::Slope(to) } else { Stage::Seal };
                }
                Stage::Seal => {
                    let active = self.seal();
                    std::mem::swap(&mut self.now, &mut self.next);
                    self.stage = Stage::Rest;
                    return Some(active);
                }
            }
            if left <= 0 {
                return None;
            }
        }
    }

    /// Lays the window over the tiles there are and makes room for their spans. Leaves the stage at rest where there is nothing to read.
    fn open(&mut self, cache: &TileCache) -> i64 {
        self.stage = Stage::Rest;
        self.next.clear();
        let Some([min_tx, max_tx, min_tz, max_tz]) = self.window() else { return 1 };
        let gw = (max_tx - min_tx + 1) as usize;
        let gh = (max_tz - min_tz + 1) as usize;
        self.next.tx0 = min_tx;
        self.next.tz0 = min_tz;
        self.next.grid_w = gw;
        self.next.grid_h = gh;
        self.next.tile_entries.resize(gw * gh, (u32::MAX, 0));

        // Assign dense span IDs across all cached tiles in the threat window.
        let mut total_spans = 0usize;
        for tz in min_tz..=max_tz {
            for tx in min_tx..=max_tx {
                if let Some(tile) = cache.get((tx, tz)) {
                    let gidx = (tz - min_tz) as usize * gw + (tx - min_tx) as usize;
                    self.next.tile_entries[gidx] = (total_spans as u32, tile.generation);
                    total_spans += tile.spans.len();
                }
            }
        }
        if total_spans == 0 {
            return 1;
        }

        // Reuse flat metadata & edge scratch buffers (zero nested Vec allocations).
        self.wx_arr.clear();
        self.wx_arr.resize(total_spans, f32::NAN);
        self.wy_arr.clear();
        self.wy_arr.resize(total_spans, 0.0);
        self.wz_arr.clear();
        self.wz_arr.resize(total_spans, 0.0);
        self.danger.clear();
        self.danger.resize(total_spans, 0.0);
        self.is_safe.clear();
        self.is_safe.resize(total_spans, 0);
        self.raw_edges.clear();
        self.rev_cursor.clear();
        self.rev_cursor.resize(total_spans, 0);
        self.stage = Stage::Gather(0);
        (total_spans / 4) as i64
    }

    /// Reads one tile of the window: where its spans are, how near danger, and the steps between them and over its borders.
    /// One baked anew since the window was laid is left out (its spans are others now), and so are the steps into it.
    fn gather(&mut self, cache: &TileCache, gidx: usize) -> i64 {
        let gw = self.next.grid_w;
        let (min_tx, min_tz) = (self.next.tx0, self.next.tz0);
        let (max_tx, max_tz) = (min_tx + gw as i32 - 1, min_tz + self.next.grid_h as i32 - 1);
        let (tx, tz) = (min_tx + (gidx % gw) as i32, min_tz + (gidx / gw) as i32);
        let (base, tile_gen) = self.next.tile_entries[gidx];
        if base == u32::MAX {
            return 1;
        }
        let tile = match cache.get((tx, tz)) {
            Some(tile) if tile.generation == tile_gen => tile,
            _ => {
                self.next.tile_entries[gidx] = (u32::MAX, 0);
                return 1;
            }
        };
        let edges = self.raw_edges.len();
        for sidx in 0..tile.spans.len() {
            let u = base as usize + sidx;
            let (wx, wy, wz) = tile.span_world(sidx as u16);
            let (fx, fy, fz) = (wx as f32, wy as f32, wz as f32);
            self.wx_arr[u] = fx;
            self.wy_arr[u] = fy;
            self.wz_arr[u] = fz;

            // Evaluate danger and safe-exit status across all threats.
            let mut safe_all = true;
            let mut pen = 0.0f32;
            for t in &self.threats {
                let dx = fx - t.x;
                let dz = fz - t.z;
                let dy = (fy - t.y) * 0.5;
                let d2 = dx * dx + dy * dy + dz * dz;
                if d2 < t.radius * t.radius {
                    safe_all = false;
                    let frac = 1.0 - (d2.sqrt() / t.radius);
                    // Strong quadratic threat core penalty keeps paths routing around blasts.
                    pen += frac * frac * 64.0;
                }
            }
            self.is_safe[u] = safe_all as u8;
            self.danger[u] = pen;

            let uy = tile.spans[sidx].y;
            // Intra-tile transitions (Walk, Vault, Drop — never Climb for panic crowds).
            for e in tile.span_edges(sidx as u16) {
                if !matches!(e.move_kind, MOVE_WALK | MOVE_VAULT | MOVE_DROP) {
                    continue;
                }
                let v = base + e.to_span as u32;
                let step = edge_step_cost(uy, &tile.spans[e.to_span as usize], e.move_kind);
                self.raw_edges.push((u as u32, v, step));
                self.rev_cursor[v as usize] += 1;
            }
        }
        // Cross-tile border transitions once per (tile, dir) in O(border_links) instead of O(spans * border_links).
        for dir in 0..4usize {
            if tile.border_links[dir].is_empty() {
                continue;
            }
            let (ox, oz) = DIR_OFFSETS[dir];
            let ntx = tx + ox;
            let ntz = tz + oz;
            if ntx < min_tx || ntx > max_tx || ntz < min_tz || ntz > max_tz {
                continue;
            }
            let ngidx = (ntz - min_tz) as usize * gw + (ntx - min_tx) as usize;
            let (nbase, ngen) = self.next.tile_entries[ngidx];
            if nbase == u32::MAX {
                continue;
            }
            let Some(ntile) = cache.get((ntx, ntz)).filter(|t| t.generation == ngen) else { continue };
            for &(fs, ts, mk) in &tile.border_links[dir] {
                if !matches!(mk, MOVE_WALK | MOVE_VAULT | MOVE_DROP) {
                    continue;
                }
                let u = base + fs as u32;
                let v = nbase + ts as u32;
                let uy = tile.spans[fs as usize].y;
                let step = edge_step_cost(uy, &ntile.spans[ts as usize], mk);
                self.raw_edges.push((u, v, step));
                self.rev_cursor[v as usize] += 1;
            }
        }
        (tile.spans.len() * 2 + self.raw_edges.len() - edges) as i64
    }

    /// Turns the edges round and starts the flood from every span that is safe.
    fn link(&mut self) -> i64 {
        let total_spans = self.spans();
        // Build flat CSR reverse adjacency in O(V + E).
        self.rev_offsets.clear();
        self.rev_offsets.reserve(total_spans + 1);
        let mut acc = 0u32;
        self.rev_offsets.push(0);
        for i in 0..total_spans {
            let deg = self.rev_cursor[i];
            self.rev_cursor[i] = acc;
            acc += deg;
            self.rev_offsets.push(acc);
        }
        self.rev_edges.resize(acc as usize, (0, 0.0));
        for &(u, v, step) in &self.raw_edges {
            let dst = self.rev_cursor[v as usize] as usize;
            self.rev_cursor[v as usize] += 1;
            self.rev_edges[dst] = (u, step);
        }

        // Pass 1: Safe-Boundary Dijkstra propagating escape integration cost inward from all safe spans.
        self.escape.clear();
        self.escape.resize(total_spans, f32::INFINITY);
        self.heap.clear();
        for u in 0..total_spans {
            if self.is_safe[u] != 0 {
                self.escape[u] = 0.0;
                self.heap.push(Reverse((0, u as u32)));
            }
        }
        (total_spans + self.raw_edges.len()) as i64
    }

    /// How many spans the window has.
    #[inline]
    fn spans(&self) -> usize {
        self.is_safe.len()
    }

    /// Enclosed rooms and pockets, or threats wider than the cached tiles: the furthest connected span no way out has reached yet,
    /// from the nearest threat, is taken for one (isolated 1-span specks are skipped). False where there is none left.
    fn pocket(&mut self) -> bool {
        let total_spans = self.spans();
        let mut best_u: Option<(usize, f32)> = None;
        for u in 0..total_spans {
            // (One without a place was in a tile left out, `gather`.)
            if self.escape[u].is_finite() || self.rev_offsets[u] == self.rev_offsets[u + 1] || self.wx_arr[u].is_nan() {
                continue;
            }
            let mut min_d2 = f32::INFINITY;
            for t in &self.threats {
                let dx = self.wx_arr[u] - t.x;
                let dz = self.wz_arr[u] - t.z;
                min_d2 = min_d2.min(dx * dx + dz * dz);
            }
            if best_u.is_none_or(|(_, bd2)| min_d2 > bd2) {
                best_u = Some((u, min_d2));
            }
        }
        let Some((seed, _)) = best_u else { return false };
        self.escape[seed] = 0.0;
        self.heap.push(Reverse((0, seed as u32)));
        true
    }

    /// Adds up the way down from each span over the edges from `from` on, `most` of them; where it stopped.
    fn slope(&mut self, from: usize, most: i64) -> usize {
        if from == 0 {
            let total_spans = self.spans();
            self.sum_x.clear();
            self.sum_x.resize(total_spans, 0.0);
            self.sum_z.clear();
            self.sum_z.resize(total_spans, 0.0);
            self.best_drop.clear();
            self.best_drop.resize(total_spans, 0.0);
            self.best_dx.clear();
            self.best_dx.resize(total_spans, 0.0);
            self.best_dz.clear();
            self.best_dz.resize(total_spans, 0.0);
        }
        let to = self.raw_edges.len().min(from.saturating_add(usize::try_from(most).unwrap_or(usize::MAX)));
        for &(u, v, _) in &self.raw_edges[from..to] {
            let ui = u as usize;
            if self.is_safe[ui] != 0 {
                continue;
            }
            let cu = self.escape[ui];
            let vi = v as usize;
            let cv = self.escape[vi];
            if !cu.is_finite() || !cv.is_finite() || cv >= cu {
                continue;
            }
            let drop = cu - cv;
            let dx = self.wx_arr[vi] - self.wx_arr[ui];
            let dz = self.wz_arr[vi] - self.wz_arr[ui];
            let len = (dx * dx + dz * dz).sqrt();
            if len < 1e-4 {
                continue;
            }
            let ux = dx / len;
            let uz = dz / len;
            self.sum_x[ui] += ux * drop;
            self.sum_z[ui] += uz * drop;
            if drop > self.best_drop[ui] {
                self.best_drop[ui] = drop;
                self.best_dx[ui] = ux;
                self.best_dz[ui] = uz;
            }
        }
        to
    }

    /// The unit vector of each span, into the field about to be served. Returns how many have one.
    fn seal(&mut self) -> usize {
        let total_spans = self.spans();
        self.next.vectors.clear();
        self.next.vectors.resize(total_spans, [0.0, 0.0]);
        let mut active = 0usize;
        for u in 0..total_spans {
            if self.is_safe[u] != 0 || !self.escape[u].is_finite() {
                continue;
            }
            let sx = self.sum_x[u];
            let sz = self.sum_z[u];
            let slen = (sx * sx + sz * sz).sqrt();
            if slen > 1e-4 {
                self.next.vectors[u] = [sx / slen, sz / slen];
                active += 1;
            } else if self.best_drop[u] > 0.0 {
                self.next.vectors[u] = [self.best_dx[u], self.best_dz[u]];
                active += 1;
            }
        }

        active
    }

    /// Samples the unit escape vector `[dx, dz]` at world fine-cell position `(x, y, z)` in O(1).
    /// Returns `Some([dx, dz])` if the position lies inside an active escape field, or `None` if safe/outside.
    pub fn sample(&self, cache: &TileCache, x: f32, y: f32, z: f32) -> Option<[f32; 2]> {
        if self.now.grid_w == 0 || self.now.grid_h == 0 || !x.is_finite() || !y.is_finite() || !z.is_finite() {
            return None;
        }
        let ix = x.floor() as i32;
        let iy = y.round() as i32;
        let iz = z.floor() as i32;
        let tx = world_to_tile(ix);
        let tz = world_to_tile(iz);
        if tx < self.now.tx0
            || tx >= self.now.tx0 + self.now.grid_w as i32
            || tz < self.now.tz0
            || tz >= self.now.tz0 + self.now.grid_h as i32
        {
            return None;
        }
        let gidx = (tz - self.now.tz0) as usize * self.now.grid_w + (tx - self.now.tx0) as usize;
        let (base, tile_gen) = self.now.tile_entries[gidx];
        if base == u32::MAX {
            return None;
        }
        let tile = cache.get((tx, tz))?;
        if tile.generation != tile_gen {
            return None;
        }
        let cx = world_to_col(ix);
        let cz = world_to_col(iz);

        if let Some(sp) = tile.nearest_span_in_col(cx, cz, iy, 24) {
            if let Some(v) = (base as usize)
                .checked_add(sp as usize)
                .and_then(|idx| self.now.vectors.get(idx))
                .copied()
            {
                if v[0] != 0.0 || v[1] != 0.0 {
                    return Some(v);
                }
            }
        }
        // Check immediate 4-connected neighbors if the exact column is inside a wall or lip of a crater.
        let mut best: Option<([f32; 2], f32)> = None;
        for &(ox, oz) in &DIR_OFFSETS {
            let nx = ix + ox * NAV_STEP;
            let nz = iz + oz * NAV_STEP;
            let ntx = world_to_tile(nx);
            let ntz = world_to_tile(nz);
            if ntx < self.now.tx0
                || ntx >= self.now.tx0 + self.now.grid_w as i32
                || ntz < self.now.tz0
                || ntz >= self.now.tz0 + self.now.grid_h as i32
            {
                continue;
            }
            let ngidx = (ntz - self.now.tz0) as usize * self.now.grid_w + (ntx - self.now.tx0) as usize;
            let (nbase, ngen) = self.now.tile_entries[ngidx];
            if nbase == u32::MAX {
                continue;
            }
            let Some(ntile) = cache.get((ntx, ntz)) else { continue };
            if ntile.generation != ngen {
                continue;
            }
            let ncx = world_to_col(nx);
            let ncz = world_to_col(nz);
            let (start, slice) = ntile.col_slice(col_index(ncx, ncz));
            for (i, sp) in slice.iter().enumerate() {
                if (sp.y - iy).abs() > 24 {
                    continue;
                }
                let Some(v) = (nbase as usize)
                    .checked_add(start as usize + i)
                    .and_then(|idx| self.now.vectors.get(idx))
                    .copied()
                else {
                    continue;
                };
                if v[0] == 0.0 && v[1] == 0.0 {
                    continue;
                }
                let wx = col_center(ntx, ncx) as f32;
                let wz = col_center(ntz, ncz) as f32;
                let d2 = (wx - x) * (wx - x) + (wz - z) * (wz - z);
                if best.is_none_or(|(_, bd2)| d2 < bd2) {
                    best = Some((v, d2));
                }
            }
        }
        best.map(|(v, _)| v)
    }
}

/// Spreads the way out from what is on the heap. True once it has been everywhere, false where `left` ran out first.
fn run_reverse_dijkstra(
    rev_offsets: &[u32],
    rev_edges: &[(u32, f32)],
    danger: &[f32],
    escape: &mut [f32],
    heap: &mut BinaryHeap<Reverse<(u32, u32)>>,
    left: &mut i64,
) -> bool {
    while let Some(Reverse((bits, v))) = heap.pop() {
        let dv = f32::from_bits(bits);
        let vi = v as usize;
        if dv > escape[vi] {
            continue;
        }
        let start = rev_offsets[vi] as usize;
        let end = rev_offsets[vi + 1] as usize;
        *left -= 2 + (end - start) as i64;
        for &(u, step) in &rev_edges[start..end] {
            let ui = u as usize;
            let nu = dv + step + danger[ui];
            if nu < escape[ui] {
                escape[ui] = nu;
                heap.push(Reverse((nu.to_bits(), u)));
            }
        }
        if *left <= 0 {
            return heap.is_empty();
        }
    }
    true
}

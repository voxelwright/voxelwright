//! Tiled destructible navmesh cache, dirty-tile invoker queue, region segmentation,
//! and HPA* cross-tile portal graph (#164).

use crate::bodies::Mix;
use crate::nav::heightfield::{
    DIR_NEG_X, DIR_NEG_Z, DIR_OFFSETS, DIR_POS_X, DIR_POS_Z, MOVE_CLIMB, MOVE_DROP, MOVE_NONE,
    MOVE_VAULT, MOVE_WALK, NAV_STEP, NavSpan, SPAN_RUBBLE, SpanEdge, TILE_CELLS, TILE_COL_COUNT,
    TILE_COLS, TileBuffers, TileExtract, GAP_PROBE_CELLS, RawHeightfield, SECTOR_CELLS, VoxelSource, classify_transition, col_center, col_index,
    move_allowed, opposite_dir, world_to_col, world_to_tile,
};
use std::collections::{BinaryHeap, HashMap, HashSet, VecDeque};
use std::cmp::Reverse;
use std::hash::BuildHasherDefault;

pub type TileKey = (i32, i32);
pub type NavMap<K, V> = HashMap<K, V, BuildHasherDefault<Mix>>;
pub type NavSet<K> = HashSet<K, BuildHasherDefault<Mix>>;

/// Maximum contiguous border columns merged into a single cross-tile portal (8 * 40 cm = 3.2 m).
const MAX_PORTAL_WIDTH: usize = 8;
/// Soft cap on cached nav tiles (512 tiles = ~21,000 m² of detailed 40 cm navmesh around the player).
pub const MAX_CACHED_TILES: usize = 512;
/// Maximum dirty box extent in tiles along one axis before restricting invalidation to cached tiles.
const MAX_DIRTY_SPAN: i32 = 48;
/// Maximum vertical height above a cached tile's highest walkable span where an edit can still affect navigation.
const MAX_EDIT_ABOVE_SPAN: i32 = 96;

/// Directed cross-tile portal endpoint stored on a tile's boundary.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BorderPortal {
    /// Local span index on this tile's border column.
    pub local_span: u16,
    /// Neighbor tile coordinate `(tx, tz)`.
    pub neighbor_tile: TileKey,
    /// Span index on the neighbor tile's facing border column.
    pub neighbor_span: u16,
    /// Cardinal direction from this tile to `neighbor_tile` (`0=+X, 1=-X, 2=+Z, 3=-Z`).
    pub dir: u8,
    /// Transition kind going FROM this tile TO `neighbor_tile` (`MOVE_*`, or `MOVE_NONE`).
    pub move_out: u8,
    /// Transition kind coming FROM `neighbor_tile` TO this tile (`MOVE_*`, or `MOVE_NONE`).
    pub move_in: u8,
    /// Number of contiguous border columns represented by this portal.
    pub width: u8,
    /// World center coordinates of the local portal anchor (fine cells).
    pub wx: i32,
    pub wy: i32,
    pub wz: i32,
}

/// Precomputed shortest-path cost between two portals on the same tile across movement tiers.
#[derive(Clone, Copy, Debug)]
pub struct IntraPortalLink {
    pub from_portal: u16,
    pub to_portal: u16,
    /// Cost using `MOVE_WALK` only (`f32::INFINITY` if unreachable).
    pub cost_walk: f32,
    /// Cost using `MOVE_WALK | MOVE_VAULT | MOVE_DROP`.
    pub cost_parkour: f32,
    /// Cost using all moves including `MOVE_CLIMB`.
    pub cost_climb: f32,
}

/// Complete baked navigation tile (6.4 m × 6.4 m, 16×16 multi-layer columns).
pub struct NavTile {
    pub tx: i32,
    pub tz: i32,
    /// Monotonic generation incremented on every rebake.
    pub generation: u32,
    /// `(start_index, count)` into `spans` for each column `cz * 16 + cx`.
    pub col_spans: [(u16, u8); TILE_COL_COUNT],
    pub spans: Vec<NavSpan>,
    pub edges: Vec<SpanEdge>,
    /// Number of walk-connected regions in this tile.
    pub region_count: u16,
    /// Outgoing/incoming border portals shared with existing cardinal neighbor tiles.
    pub portals: Vec<BorderPortal>,
    /// Precomputed intra-tile portal-to-portal abstract edges for HPA*.
    pub intra_links: Vec<IntraPortalLink>,
    /// Whether `intra_links` needs refreshing after a neighbor tile changed border portals.
    pub abstract_dirty: bool,
    /// Whether this tile has any non-walk intra-tile edges (fast-path skips redundant tiers).
    pub has_special_edges: bool,
    /// Direct border transition pairs cached per border edge for fast fine-level cross-tile stepping.
    /// Indexed by `dir` (`0..4`): entries are `(local_span, neighbor_span, move_out)`.
    pub border_links: [Vec<(u16, u16, u8)>; 4],
    /// Highest walkable span elevation in this tile (`i32::MIN` when the tile has no walkable spans).
    pub max_span_y: i32,
}

impl NavTile {
    /// Approximate heap bytes owned by this baked tile's vectors (#544).
    pub fn heap_bytes(&self) -> usize {
        self.spans.capacity() * std::mem::size_of::<NavSpan>()
            + self.edges.capacity() * std::mem::size_of::<SpanEdge>()
            + self.portals.capacity() * std::mem::size_of::<BorderPortal>()
            + self.intra_links.capacity() * std::mem::size_of::<IntraPortalLink>()
            + self.border_links.iter().map(|v| v.capacity() * std::mem::size_of::<(u16, u16, u8)>()).sum::<usize>()
    }

    #[inline]
    pub fn col_slice(&self, cidx: usize) -> (u16, &[NavSpan]) {
        let (start, count) = self.col_spans[cidx];
        (start, &self.spans[start as usize..start as usize + count as usize])
    }

    #[inline]
    pub fn span_edges(&self, span_idx: u16) -> &[SpanEdge] {
        let sp = &self.spans[span_idx as usize];
        let s = sp.edge_start as usize;
        &self.edges[s..s + sp.edge_count as usize]
    }

    /// World center `(wx, wy, wz)` of a local span.
    #[inline]
    pub fn span_world(&self, span_idx: u16) -> (i32, i32, i32) {
        let sp = &self.spans[span_idx as usize];
        let cx = (sp.col as usize) % TILE_COLS;
        let cz = (sp.col as usize) / TILE_COLS;
        (col_center(self.tx, cx), sp.y, col_center(self.tz, cz))
    }

    /// Finds the span in column `(cx, cz)` closest vertically to `target_y` within `max_dy`.
    #[inline]
    pub fn nearest_span_in_col(&self, cx: usize, cz: usize, target_y: i32, max_dy: i32) -> Option<u16> {
        let (start, slice) = self.col_slice(col_index(cx, cz));
        let mut best: Option<(u16, i32)> = None;
        for (i, sp) in slice.iter().enumerate() {
            let dy = (sp.y - target_y).abs();
            if dy <= max_dy && best.is_none_or(|(_, bdy)| dy < bdy) {
                best = Some((start + i as u16, dy));
            }
        }
        best.map(|(idx, _)| idx)
    }

    /// Recomputes `intra_links` between all border portals on this tile.
    pub fn refresh_intra_links(&mut self) {
        self.intra_links.clear();
        self.abstract_dirty = false;
        let np = self.portals.len();
        if np < 2 || self.spans.is_empty() {
            return;
        }
        let n_spans = self.spans.len();
        let mut dist_walk = vec![f32::INFINITY; n_spans];
        let mut dist_parkour = vec![f32::INFINITY; n_spans];
        let mut dist_climb = vec![f32::INFINITY; n_spans];
        let mut heap: BinaryHeap<Reverse<(u32, u16)>> = BinaryHeap::new();

        for i in 0..np {
            let src_span = self.portals[i].local_span;
            // Tier 0: Walk only.
            tile_dijkstra(self, src_span, crate::nav::heightfield::NAV_WALK_ONLY, &mut dist_walk, &mut heap);
            if self.has_special_edges {
                tile_dijkstra(
                    self,
                    src_span,
                    crate::nav::heightfield::NAV_ALLOW_VAULT | crate::nav::heightfield::NAV_ALLOW_DROP,
                    &mut dist_parkour,
                    &mut heap,
                );
                tile_dijkstra(
                    self,
                    src_span,
                    crate::nav::heightfield::NAV_ALLOW_VAULT
                        | crate::nav::heightfield::NAV_ALLOW_DROP
                        | crate::nav::heightfield::NAV_ALLOW_CLIMB,
                    &mut dist_climb,
                    &mut heap,
                );
            }
            for j in 0..np {
                if i == j {
                    continue;
                }
                let dst_span = self.portals[j].local_span as usize;
                let cw = dist_walk[dst_span];
                let (cp, cc) = if self.has_special_edges {
                    (dist_parkour[dst_span], dist_climb[dst_span])
                } else {
                    (cw, cw)
                };
                if cw.is_finite() || cp.is_finite() || cc.is_finite() {
                    self.intra_links.push(IntraPortalLink {
                        from_portal: i as u16,
                        to_portal: j as u16,
                        cost_walk: cw,
                        cost_parkour: cp,
                        cost_climb: cc,
                    });
                }
            }
        }
    }
}

/// Traversal cost of one cardinal step (`NAV_STEP = 4` cells) between two spans.
#[inline]
pub fn edge_step_cost(from_y: i32, to_span: &NavSpan, move_kind: u8) -> f32 {
    let dy = (to_span.y - from_y).abs() as f32;
    let base = NAV_STEP as f32 * if to_span.flags & SPAN_RUBBLE != 0 { 1.25 } else { 1.0 };
    match move_kind {
        MOVE_WALK => base + dy * 0.5,
        MOVE_VAULT => base + 28.0 + dy * 1.0,
        MOVE_DROP => base + 8.0 + dy * 1.2,
        MOVE_CLIMB => base + 40.0 + dy * 2.5,
        _ => f32::INFINITY,
    }
}

/// Fast intra-tile Dijkstra from `start_span` under movement capability `flags`.
pub fn tile_dijkstra(
    tile: &NavTile,
    start_span: u16,
    flags: u32,
    dist: &mut [f32],
    heap: &mut BinaryHeap<Reverse<(u32, u16)>>,
) {
    dist.fill(f32::INFINITY);
    heap.clear();
    let s = start_span as usize;
    if s >= dist.len() {
        return;
    }
    dist[s] = 0.0;
    heap.push(Reverse((0, start_span)));
    while let Some(Reverse((bits, u))) = heap.pop() {
        let d = f32::from_bits(bits);
        if d > dist[u as usize] {
            continue;
        }
        let uy = tile.spans[u as usize].y;
        for e in tile.span_edges(u) {
            if !move_allowed(e.move_kind, flags) {
                continue;
            }
            let v = e.to_span as usize;
            let nd = d + edge_step_cost(uy, &tile.spans[v], e.move_kind);
            if nd < dist[v] {
                dist[v] = nd;
                heap.push(Reverse((nd.to_bits(), e.to_span)));
            }
        }
    }
}

/// Assigns walk-connected region IDs to all spans in `spans`.
fn segment_regions(spans: &mut [NavSpan], edges: &[SpanEdge]) -> u16 {
    let mut region_id = 0u16;
    let mut queue: VecDeque<u16> = VecDeque::with_capacity(64);
    for i in 0..spans.len() {
        if spans[i].region != u16::MAX {
            continue;
        }
        let rid = region_id;
        region_id = region_id.saturating_add(1);
        spans[i].region = rid;
        queue.push_back(i as u16);
        while let Some(u) = queue.pop_front() {
            let start = spans[u as usize].edge_start as usize;
            let end = start + spans[u as usize].edge_count as usize;
            for e in &edges[start..end] {
                if e.move_kind == MOVE_WALK && spans[e.to_span as usize].region == u16::MAX {
                    spans[e.to_span as usize].region = rid;
                    queue.push_back(e.to_span);
                }
            }
        }
    }
    region_id
}

/// One direction's border links and portals, worked out against the neighbour as it stood (#974).
struct BorderOut {
    a_links: Vec<(u16, u16, u8)>,
    b_links: Vec<(u16, u16, u8)>,
    a_portals: Vec<BorderPortal>,
    b_portals: Vec<BorderPortal>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum PendingStage {
    Extract,
    Finish,
    Border(u8),
    Commit,
}

/// A tile being baked over several calls (#974). Readers never see it: the old tile (or none) stays in `tiles` until
/// `Commit` swaps it in with its neighbours' links in one step, exactly as `bake_tile` would at that moment.
struct PendingBake {
    key: TileKey,
    /// The key was dirty (a cached tile being rebaked) when the bake began; otherwise a cold tile.
    rebake: bool,
    /// An edit reached the tile or its border since the bake began: start again from the world as it now stands.
    stale: bool,
    stage: PendingStage,
    extract: Option<TileExtract>,
    tile: Option<NavTile>,
    /// Per direction: the neighbour's generation when its border was worked out (`None`: no neighbour), and the work.
    borders: [Option<(Option<u32>, Option<BorderOut>)>; 4],
}

/// Cells of the largest single unit of bake work (one sector's slab of an edited tile's cells); a call to `upkeep`
/// examines at most its budget plus this.
pub const MAX_UNIT_CELLS: i64 = SECTOR_CELLS;

/// Manages cached navigation tiles, dirty invalidation queue, edit Y-bounds, and cross-tile portals.
pub struct TileCache {
    pub tiles: NavMap<TileKey, NavTile>,
    dirty_queue: Vec<TileKey>,
    dirty_set: NavSet<TileKey>,
    /// Up to two pinned tiles (e.g., start & goal during `find_path`) immune to cache eviction.
    pinned: [Option<TileKey>; 2],
    generation: u32,
    /// The tile `upkeep` is baking a slice at a time, if any.
    pending: Option<PendingBake>,
    /// Shared scratch for edited tile bakes, one full slab plus packed scan data.
    buffers: TileBuffers,
    /// Cells examined by the last `upkeep` call (for its bound's check).
    pub last_upkeep_cells: i64,
}

impl Default for TileCache {
    fn default() -> Self {
        Self::new()
    }
}

impl TileCache {
    pub fn new() -> Self {
        Self {
            tiles: NavMap::default(),
            dirty_queue: Vec::new(),
            dirty_set: NavSet::default(),
            pinned: [None; 2],
            generation: 0,
            pending: None,
            buffers: TileBuffers::default(),
            last_upkeep_cells: 0,
        }
    }

    pub fn clear(&mut self) {
        self.tiles.clear();
        self.dirty_queue.clear();
        self.dirty_set.clear();
        self.pinned = [None; 2];
        self.generation = 0;
        self.pending = None;
        self.buffers = TileBuffers::default();
        self.last_upkeep_cells = 0;
    }

    #[inline]
    fn return_buffers(&mut self, buf: TileBuffers) {
        if buf.heap_bytes() > self.buffers.heap_bytes() {
            self.buffers = buf;
        }
    }

    /// Pins up to two tiles so `evict_furthest` never evicts them.
    #[inline]
    pub fn set_pinned(&mut self, pinned: [Option<TileKey>; 2]) {
        self.pinned = pinned;
    }

    /// Clears any pinned tiles.
    #[inline]
    pub fn clear_pinned(&mut self) {
        self.pinned = [None; 2];
    }

    #[inline]
    fn is_pinned(&self, key: TileKey) -> bool {
        self.pinned[0] == Some(key) || self.pinned[1] == Some(key)
    }

    #[inline]
    pub fn dirty_count(&self) -> usize {
        self.dirty_set.len()
    }

    #[inline]
    pub fn tile_count(&self) -> usize {
        self.tiles.len()
    }

    /// Total heap bytes held across cached nav tiles, queues, and reusable bake buffers (#544).
    pub fn heap_bytes(&self) -> usize {
        let tile_vecs: usize = self.tiles.values().map(NavTile::heap_bytes).sum();
        let map_bytes = self.tiles.capacity() * (std::mem::size_of::<(TileKey, NavTile)>() + 8);
        let dirty_bytes = self.dirty_queue.capacity() * std::mem::size_of::<TileKey>()
            + self.dirty_set.capacity() * (std::mem::size_of::<TileKey>() + 4);
        tile_vecs + map_bytes + dirty_bytes + self.buffers.heap_bytes()
    }

    #[inline]
    pub fn get(&self, key: TileKey) -> Option<&NavTile> {
        self.tiles.get(&key)
    }

    /// Marks already-cached nav tiles intersecting world fine-cell box `[lo..hi)` dirty, including
    /// a 1-tile border margin so cross-tile portals stay consistent. Unbaked cold tiles are never
    /// queued (they bake fresh when first needed), and edits strictly far above a tile's highest
    /// walkable span skip invalidation until falling debris actually reaches walkable elevation.
    pub fn mark_dirty_box(&mut self, lo: [i32; 3], hi: [i32; 3]) {
        if (self.tiles.is_empty() && self.pending.is_none()) || lo[0] >= hi[0] || lo[2] >= hi[2] {
            return;
        }
        let raw_tx0 = world_to_tile(lo[0]);
        let raw_tx1 = world_to_tile(hi[0].saturating_sub(1));
        let raw_tz0 = world_to_tile(lo[2]);
        let raw_tz1 = world_to_tile(hi[2].saturating_sub(1));

        let tx0 = raw_tx0.saturating_sub(1);
        let tx1 = raw_tx1.saturating_add(1);
        let tz0 = raw_tz0.saturating_sub(1);
        let tz1 = raw_tz1.saturating_add(1);

        let record_y = lo[1] < hi[1] && lo[1] > i32::MIN / 4 && hi[1] < i32::MAX / 4;

        // A tile being baked in slices whose cells (or border cells) this edit may reach starts again.
        if let Some(p) = self.pending.as_mut()
            && p.key.0 >= tx0
            && p.key.0 <= tx1
            && p.key.1 >= tz0
            && p.key.1 <= tz1
        {
            p.stale = true;
        }

        // Guard against unbounded/corrupt edit boxes (e.g. fuzz inputs spanning i32::MIN..i32::MAX)
        // and iterate cached tiles directly when the dirty box is larger than the cache.
        let box_w = tx1.saturating_sub(tx0);
        let box_h = tz1.saturating_sub(tz0);
        if box_w > MAX_DIRTY_SPAN || box_h > MAX_DIRTY_SPAN {
            let keys: Vec<TileKey> = self
                .tiles
                .iter()
                .filter_map(|(&key, tile)| {
                    if key.0 >= tx0
                        && key.0 <= tx1
                        && key.1 >= tz0
                        && key.1 <= tz1
                        && !(record_y
                            && tile.max_span_y != i32::MIN
                            && lo[1] > tile.max_span_y.saturating_add(MAX_EDIT_ABOVE_SPAN))
                    {
                        Some(key)
                    } else {
                        None
                    }
                })
                .collect();
            for key in keys {
                self.push_dirty(key);
            }
            return;
        }

        for tz in tz0..=tz1 {
            for tx in tx0..=tx1 {
                let key = (tx, tz);
                if let Some(tile) = self.tiles.get(&key) {
                    if record_y
                        && tile.max_span_y != i32::MIN
                        && lo[1] > tile.max_span_y.saturating_add(MAX_EDIT_ABOVE_SPAN)
                    {
                        continue;
                    }
                    self.push_dirty(key);
                }
            }
        }
    }

    #[inline]
    pub fn push_dirty(&mut self, key: TileKey) {
        if self.dirty_set.insert(key) {
            self.dirty_queue.push(key);
        }
    }

    /// Rebuilds one tile from `src`, segments regions, and updates cross-tile portals with existing neighbors.
    pub fn bake_tile<S: VoxelSource>(&mut self, src: &mut S, tx: i32, tz: i32) {
        let key = (tx, tz);
        if self.pending.as_ref().is_some_and(|p| p.key == key) {
            if let Some(mut p) = self.pending.take() {
                if let Some(mut e) = p.extract.take() {
                    let buf = e.take_buffers();
                    self.return_buffers(buf);
                }
            }
        }
        self.dirty_set.remove(&key);

        let buf = std::mem::take(&mut self.buffers);
        let mut e = TileExtract::new_with_buf(src, tx, tz, None, buf);
        let mut budget = i64::MAX;
        e.step(src, &mut budget);
        let returned = e.take_buffers();
        let raw = e.finish();
        self.return_buffers(returned);
        let mut tile = assemble_tile(raw);
        self.generation = self.generation.wrapping_add(1).max(1);
        tile.generation = self.generation;

        // Link borders with each existing cardinal neighbor tile.
        for dir in 0..4u8 {
            let (dx, dz) = DIR_OFFSETS[dir as usize];
            let nkey = (tx + dx, tz + dz);
            if let Some(mut neighbor) = self.tiles.remove(&nkey) {
                let (out, _) = border_out(src, &tile, &neighbor, dir);
                link_border(&mut tile, &mut neighbor, dir, out);
                self.tiles.insert(nkey, neighbor);
            }
        }

        // Leave `abstract_dirty = true` so intra-tile portal costs refresh lazily on HPA* queries,
        // keeping single-tile incremental rebake latency minimal (< 0.5 ms).
        self.tiles.insert(key, tile);

        if self.tiles.len() > MAX_CACHED_TILES {
            self.evict_furthest(tx, tz);
        }
    }

    /// The walkers' nav upkeep for one frame (#974): bakes the dirty tile nearest `(fx, fz)` (fine cells), else the
    /// nearest missing tile within `radius_tiles`, a slice at a time, examining about `budget` cells (at most
    /// `budget + MAX_UNIT_CELLS`). A tile becomes visible only when it is whole, exactly as `bake_tile` would make it
    /// then; until that call the old tile (or none) serves. Returns the tiles completed in this call.
    pub fn upkeep<S: VoxelSource>(&mut self, src: &mut S, fx: f32, fz: f32, radius_tiles: i32, budget: i64) -> usize {
        let mut left = budget;
        let mut done = 0usize;
        while left > 0 {
            if self.pending.is_none() && !self.start_next(fx, fz, radius_tiles) {
                break;
            }
            if self.step_pending(src, &mut left) {
                done += 1;
            }
        }
        self.last_upkeep_cells = budget - left;
        done
    }

    /// Whether a tile is being baked in slices.
    #[inline]
    pub fn pending_key(&self) -> Option<TileKey> {
        self.pending.as_ref().map(|p| p.key)
    }

    /// Whether the pending bake has read everything and only its commit is left.
    #[cfg(test)]
    pub fn pending_at_commit(&self) -> bool {
        self.pending.as_ref().is_some_and(|p| p.stage == PendingStage::Commit && !p.stale)
    }

    /// Picks the next tile for `upkeep`: the nearest dirty tile, else the nearest missing one round the eye.
    fn start_next(&mut self, fx: f32, fz: f32, radius_tiles: i32) -> bool {
        self.dirty_queue.retain(|k| self.dirty_set.contains(k));
        let (key, rebake) = if !self.dirty_queue.is_empty() {
            self.dirty_queue.sort_unstable_by(|&(ax, az), &(bx, bz)| {
                let da = tile_dist_sq(ax, az, fx, fz);
                let db = tile_dist_sq(bx, bz, fx, fz);
                db.total_cmp(&da)
            });
            // It stays queued and dirty until its bake commits, so a whole rebake can still find it.
            let Some(&key) = self.dirty_queue.last() else { return false };
            (key, true)
        } else {
            let Some(key) = self.nearest_missing(fx, fz, radius_tiles) else { return false };
            (key, false)
        };
        self.begin(key, rebake);
        true
    }

    fn begin(&mut self, key: TileKey, rebake: bool) {
        self.pending = Some(PendingBake {
            key,
            rebake,
            stale: true,
            stage: PendingStage::Extract,
            extract: None,
            tile: None,
            borders: [None, None, None, None],
        });
    }

    /// The tile not made yet that is nearest `(fx, fz)`, within `radius_tiles`.
    fn nearest_missing(&self, fx: f32, fz: f32, radius_tiles: i32) -> Option<TileKey> {
        let r = radius_tiles.clamp(0, 16);
        let cx = world_to_tile(fx.floor() as i32);
        let cz = world_to_tile(fz.floor() as i32);
        let mut best: Option<(TileKey, i32)> = None;
        for dz in -r..=r {
            for dx in -r..=r {
                let key = (cx + dx, cz + dz);
                let d2 = dx * dx + dz * dz;
                if !self.tiles.contains_key(&key) && best.is_none_or(|(_, b)| d2 < b) {
                    best = Some((key, d2));
                }
            }
        }
        best.map(|(key, _)| key)
    }

    /// Makes the tiles missing within `radius_tiles` of `(fx, fz)`, nearest first, for about `budget` cells (`upkeep`'s slices, and it
    /// first ends the one `upkeep` is at). False where none was missing: a tile a crash has changed is `upkeep`'s to make again.
    pub fn fill<S: VoxelSource>(&mut self, src: &mut S, fx: f32, fz: f32, radius_tiles: i32, budget: i64) -> bool {
        let mut left = budget;
        let mut any = false;
        while left > 0 {
            let Some(key) = self.nearest_missing(fx, fz, radius_tiles) else { break };
            any = true;
            if self.pending.is_none() {
                self.begin(key, false);
            }
            self.step_pending(src, &mut left);
        }
        any
    }

    /// One unit of the pending bake's work at a time until `left` is spent; returns `true` when it committed.
    fn step_pending<S: VoxelSource>(&mut self, src: &mut S, left: &mut i64) -> bool {
        while *left > 0 {
            let Some(p) = self.pending.as_mut() else { return false };
            let key = p.key;
            // Baked out of band (or evicted) since it began: nothing left to do.
            if (p.rebake && !self.dirty_set.contains(&key)) || (!p.rebake && self.tiles.contains_key(&key)) {
                if let Some(mut e) = p.extract.take() {
                    let buf = e.take_buffers();
                    self.return_buffers(buf);
                }
                self.pending = None;
                return false;
            }
            if p.stale {
                p.stale = false;
                p.stage = PendingStage::Extract;
                let prev_buf = p
                    .extract
                    .take()
                    .map(|mut e| e.take_buffers())
                    .filter(|v| v.heap_bytes() > 0)
                    .unwrap_or_else(|| std::mem::take(&mut self.buffers));
                p.extract = Some(TileExtract::new_with_buf(
                    src,
                    key.0,
                    key.1,
                    None,
                    prev_buf,
                ));
                p.tile = None;
                p.borders = [None, None, None, None];
            }
            match p.stage {
                PendingStage::Extract => {
                    let e = p.extract.as_mut().expect("pending extract");
                    if e.step(src, left) {
                        p.stage = PendingStage::Finish;
                    }
                }
                PendingStage::Finish => {
                    let mut e = p.extract.take().expect("pending extract");
                    let buf = e.take_buffers();
                    let raw = e.finish();
                    *left -= (raw.spans.len() + raw.edges.len()) as i64;
                    p.tile = Some(assemble_tile(raw));
                    p.stage = PendingStage::Border(0);
                    self.return_buffers(buf);
                }
                PendingStage::Border(dir) => {
                    let (dx, dz) = DIR_OFFSETS[dir as usize];
                    let nkey = (key.0 + dx, key.1 + dz);
                    let tile = p.tile.as_ref().expect("pending tile");
                    p.borders[dir as usize] = Some(match self.tiles.get(&nkey) {
                        Some(n) => {
                            let (out, pairs) = border_out(src, tile, n, dir);
                            // Border cells of an edited tile may have the world make a sector to read them.
                            let made = src.tile_edited(key.0, key.1) || src.tile_edited(nkey.0, nkey.1);
                            let probed = TILE_COLS as i64 + pairs * GAP_PROBE_CELLS;
                            *left -= if made { probed.max(SECTOR_CELLS) } else { probed };
                            (Some(n.generation), Some(out))
                        }
                        None => {
                            *left -= 1;
                            (None, None)
                        }
                    });
                    if dir < 3 {
                        p.stage = PendingStage::Border(dir + 1);
                    } else {
                        // The commit starts a call of its own: it may work a border out again (`commit`).
                        p.stage = PendingStage::Commit;
                        *left = (*left).min(0);
                    }
                }
                PendingStage::Commit => {
                    let p = self.pending.take().expect("pending bake");
                    *left -= self.commit(src, p);
                    return true;
                }
            }
        }
        false
    }

    /// Swaps a whole pending tile in, linking its borders as `bake_tile` does; a border whose neighbour changed since
    /// it was worked out is worked out again here. Returns the cells examined.
    fn commit<S: VoxelSource>(&mut self, src: &mut S, mut p: PendingBake) -> i64 {
        let key = p.key;
        let mut cells = 0i64;
        self.dirty_set.remove(&key);
        let mut tile = p.tile.take().expect("pending tile");
        self.generation = self.generation.wrapping_add(1).max(1);
        tile.generation = self.generation;
        for dir in 0..4u8 {
            let (dx, dz) = DIR_OFFSETS[dir as usize];
            let nkey = (key.0 + dx, key.1 + dz);
            if let Some(mut neighbor) = self.tiles.remove(&nkey) {
                let out = match p.borders[dir as usize].take() {
                    Some((Some(g), Some(out))) if g == neighbor.generation => out,
                    _ => {
                        let (out, pairs) = border_out(src, &tile, &neighbor, dir);
                        cells += TILE_COLS as i64 + pairs * GAP_PROBE_CELLS;
                        out
                    }
                };
                link_border(&mut tile, &mut neighbor, dir, out);
                self.tiles.insert(nkey, neighbor);
            }
        }
        self.tiles.insert(key, tile);
        if self.tiles.len() > MAX_CACHED_TILES {
            self.evict_furthest(key.0, key.1);
        }
        cells + 1
    }

    /// Sorts the dirty queue by squared distance to `(fx, fz)` (fine cells) and incrementally
    /// rebakes up to `max_tiles` nearest dirty tiles. Returns the number of tiles rebaked.
    pub fn rebake_budget<S: VoxelSource>(
        &mut self,
        src: &mut S,
        fx: f32,
        fz: f32,
        max_tiles: usize,
    ) -> usize {
        if max_tiles == 0 || self.dirty_queue.is_empty() {
            return 0;
        }
        // Drop any keys already baked out-of-band.
        self.dirty_queue.retain(|k| self.dirty_set.contains(k));
        if self.dirty_queue.is_empty() {
            return 0;
        }

        // Sort descending by squared distance so we can `pop()` nearest tiles in O(1).
        self.dirty_queue.sort_unstable_by(|&(ax, az), &(bx, bz)| {
            let da = tile_dist_sq(ax, az, fx, fz);
            let db = tile_dist_sq(bx, bz, fx, fz);
            db.total_cmp(&da)
        });

        let mut baked = 0usize;
        while baked < max_tiles {
            let Some(key) = self.dirty_queue.pop() else { break };
            if !self.dirty_set.remove(&key) {
                continue;
            }
            self.bake_tile(src, key.0, key.1);
            baked += 1;
        }
        baked
    }

    /// Ensures a single tile exists in cache; bakes it if absent.
    pub fn ensure_tile<S: VoxelSource>(&mut self, src: &mut S, key: TileKey) -> bool {
        if self.tiles.contains_key(&key) {
            return false;
        }
        self.bake_tile(src, key.0, key.1);
        true
    }

    /// Refreshes any tile whose `abstract_dirty` flag is set (needed before coarse HPA*).
    pub fn refresh_abstract_if_dirty(&mut self, key: TileKey) {
        if let Some(tile) = self.tiles.get_mut(&key) {
            if tile.abstract_dirty {
                tile.refresh_intra_links();
            }
        }
    }

    /// Snaps world coordinate `(wx, wy, wz)` to the nearest walkable `(TileKey, span_idx)` in cache.
    pub fn snap_to_span(&self, wx: f32, wy: f32, wz: f32) -> Option<(TileKey, u16)> {
        let ix = wx.floor() as i32;
        let iy = wy.round() as i32;
        let iz = wz.floor() as i32;
        let tx = world_to_tile(ix);
        let tz = world_to_tile(iz);
        let cx = world_to_col(ix);
        let cz = world_to_col(iz);

        // 1. Exact column within reasonable height window.
        if let Some(tile) = self.tiles.get(&(tx, tz)) {
            if let Some(sp) = tile.nearest_span_in_col(cx, cz, iy, 24) {
                return Some(((tx, tz), sp));
            }
        }

        // 2. Search expanding ring of columns up to radius 3 (1.2 m) for closest 3D span.
        let mut best: Option<(TileKey, u16, f32)> = None;
        for r in 1..=3i32 {
            for dz in -r..=r {
                for dx in -r..=r {
                    if dx.abs() != r && dz.abs() != r {
                        continue;
                    }
                    let gx = ix + dx * NAV_STEP;
                    let gz = iz + dz * NAV_STEP;
                    let nkey = (world_to_tile(gx), world_to_tile(gz));
                    let Some(tile) = self.tiles.get(&nkey) else { continue };
                    let (start, slice) = tile.col_slice(col_index(world_to_col(gx), world_to_col(gz)));
                    for (i, sp) in slice.iter().enumerate() {
                        let dy = (sp.y - iy) as f32;
                        if dy.abs() > 48.0 {
                            continue;
                        }
                        let sx = col_center(nkey.0, world_to_col(gx)) as f32;
                        let sz = col_center(nkey.1, world_to_col(gz)) as f32;
                        let d2 = (sx - wx) * (sx - wx) + (sz - wz) * (sz - wz) + dy * dy * 4.0;
                        if best.is_none_or(|(_, _, bd2)| d2 < bd2) {
                            best = Some((nkey, start + i as u16, d2));
                        }
                    }
                }
            }
            if best.is_some() {
                break;
            }
        }
        if let Some((k, sp, _)) = best {
            return Some((k, sp));
        }

        // 3. Last resort: any height in the exact column.
        if let Some(tile) = self.tiles.get(&(tx, tz)) {
            if let Some(sp) = tile.nearest_span_in_col(cx, cz, iy, i32::MAX / 2) {
                return Some(((tx, tz), sp));
            }
        }
        None
    }

    fn evict_furthest(&mut self, keep_tx: i32, keep_tz: i32) {
        self.trim_to(keep_tx, keep_tz, MAX_CACHED_TILES, MAX_CACHED_TILES - MAX_CACHED_TILES / 8, -1);
    }

    /// Before a phone warms the new neighborhood, discard old work that no longer serves the eye.
    pub(crate) fn keep_around(&mut self, tx: i32, tz: i32, radius: u32) {
        let outside = |(x, z): TileKey| x.abs_diff(tx) > radius || z.abs_diff(tz) > radius;
        if self.pending.as_ref().is_some_and(|p| outside(p.key) && !self.is_pinned(p.key)) {
            if let Some(mut extract) = self.pending.take().and_then(|p| p.extract) {
                self.return_buffers(extract.take_buffers());
            }
        }
        let old: Vec<_> = self.tiles.keys().copied().filter(|&key| outside(key) && !self.is_pinned(key)).collect();
        for key in old {
            self.evict_tile(key);
        }
        self.shrink_tables();
    }

    /// Eviction removes queued work as well as cached tiles and their portal links.
    pub(crate) fn trim_to(&mut self, keep_tx: i32, keep_tz: i32, cap: usize, target: usize, protect_d2: i64) {
        if self.tiles.len() <= cap {
            return;
        }
        let mut entries: Vec<(TileKey, i64)> = self
            .tiles
            .keys()
            .filter(|&&key| !self.is_pinned(key))
            .map(|&(tx, tz)| {
                let dx = tx as i64 - keep_tx as i64;
                let dz = tz as i64 - keep_tz as i64;
                ((tx, tz), dx * dx + dz * dz)
            })
            .collect();
        entries.sort_unstable_by_key(|&(_, d2)| std::cmp::Reverse(d2));
        let drop_n = self.tiles.len().saturating_sub(target);
        for &(key, d2) in entries.iter().take(drop_n) {
            if d2 <= protect_d2 {
                break;
            }
            self.evict_tile(key);
        }
        if !self.dirty_queue.is_empty() {
            self.dirty_queue.retain(|k| self.dirty_set.contains(k));
        }
        self.shrink_tables();
    }

    fn shrink_tables(&mut self) {
        if self.tiles.capacity() > self.tiles.len().saturating_mul(4).max(128) {
            self.tiles.shrink_to(self.tiles.len().max(64));
        }
        if self.dirty_set.capacity() > self.dirty_set.len().saturating_mul(4).max(64) {
            self.dirty_set.shrink_to(self.dirty_set.len().max(32));
        }
        if self.dirty_queue.capacity() > self.dirty_queue.len().saturating_mul(4).max(64) {
            self.dirty_queue.shrink_to(self.dirty_queue.len().max(32));
        }
    }

    fn evict_tile(&mut self, key: TileKey) {
        self.tiles.remove(&key);
        self.dirty_set.remove(&key);
        for dir in 0..4u8 {
            let (dx, dz) = DIR_OFFSETS[dir as usize];
            let nkey = (key.0 + dx, key.1 + dz);
            if let Some(n) = self.tiles.get_mut(&nkey) {
                let opp = opposite_dir(dir);
                n.portals.retain(|p| p.neighbor_tile != key);
                n.border_links[opp as usize].clear();
                n.abstract_dirty = true;
            }
        }
    }
}

#[inline]
fn tile_dist_sq(tx: i32, tz: i32, fx: f32, fz: f32) -> f32 {
    let cx = tx as f32 * TILE_CELLS as f32 + (TILE_CELLS as f32 * 0.5);
    let cz = tz as f32 * TILE_CELLS as f32 + (TILE_CELLS as f32 * 0.5);
    let dx = cx - fx;
    let dz = cz - fz;
    dx * dx + dz * dz
}

/// A baked tile from its extracted heightfield: regions segmented, flags and height found. Its `generation` is set by
/// whoever puts it in the cache.
fn assemble_tile(raw: RawHeightfield) -> NavTile {
    let mut spans = raw.spans;
    let edges = raw.edges;
    let region_count = segment_regions(&mut spans, &edges);
    let has_special_edges = edges.iter().any(|e| e.move_kind != MOVE_WALK);
    let max_span_y = spans.iter().map(|s| s.y).max().unwrap_or(i32::MIN);
    NavTile {
        tx: raw.tx,
        tz: raw.tz,
        generation: 0,
        col_spans: raw.col_spans,
        spans,
        edges,
        region_count,
        portals: Vec::new(),
        intra_links: Vec::new(),
        abstract_dirty: true,
        has_special_edges,
        border_links: [Vec::new(), Vec::new(), Vec::new(), Vec::new()],
        max_span_y,
    }
}

/// Puts one border's work on both tiles, first stripping `tile_b`'s stale links back to `tile_a`.
fn link_border(tile_a: &mut NavTile, tile_b: &mut NavTile, dir: u8, out: BorderOut) {
    let opp = opposite_dir(dir);
    let key_a = (tile_a.tx, tile_a.tz);
    tile_b.portals.retain(|p| p.neighbor_tile != key_a);
    tile_b.border_links[opp as usize].clear();
    tile_a.border_links[dir as usize].extend(out.a_links);
    tile_b.border_links[opp as usize].extend(out.b_links);
    tile_a.portals.extend(out.a_portals);
    tile_b.portals.extend(out.b_portals);
    tile_b.abstract_dirty = true;
}

/// Scans the shared 16-column border between `tile_a` and `tile_b` (with `tile_b` in direction `dir` from `tile_a`),
/// working out both fine `border_links` and merged coarse `BorderPortal`s for both tiles. Returns them and the span
/// pairs probed.
fn border_out<S: VoxelSource>(src: &mut S, tile_a: &NavTile, tile_b: &NavTile, dir: u8) -> (BorderOut, i64) {
    let opp = opposite_dir(dir);
    let key_a = (tile_a.tx, tile_a.tz);
    let key_b = (tile_b.tx, tile_b.tz);
    let mut out = BorderOut { a_links: Vec::new(), b_links: Vec::new(), a_portals: Vec::new(), b_portals: Vec::new() };
    let mut probed = 0i64;

    // Candidate border link along the 16 positions `p in 0..TILE_COLS`.
    #[derive(Clone, Copy)]
    struct Pair {
        pos: usize,
        span_a: u16,
        span_b: u16,
        reg_a: u16,
        reg_b: u16,
        move_ab: u8,
        move_ba: u8,
    }

    let mut pairs: Vec<Pair> = Vec::with_capacity(32);

    for p in 0..TILE_COLS {
        let (cxa, cza, cxb, czb) = match dir {
            DIR_POS_X => (TILE_COLS - 1, p, 0, p),
            DIR_NEG_X => (0, p, TILE_COLS - 1, p),
            DIR_POS_Z => (p, TILE_COLS - 1, p, 0),
            DIR_NEG_Z => (p, 0, p, TILE_COLS - 1),
            _ => unreachable!(),
        };
        let wx_a = col_center(tile_a.tx, cxa);
        let wz_a = col_center(tile_a.tz, cza);
        let wx_b = col_center(tile_b.tx, cxb);
        let wz_b = col_center(tile_b.tz, czb);

        let (sa0, na) = tile_a.col_spans[col_index(cxa, cza)];
        let (sb0, nb) = tile_b.col_spans[col_index(cxb, czb)];
        for ia in 0..na as u16 {
            let a_idx = sa0 + ia;
            let span_a = tile_a.spans[a_idx as usize];
            for ib in 0..nb as u16 {
                let b_idx = sb0 + ib;
                let span_b = tile_b.spans[b_idx as usize];
                probed += 1;
                let (ab, ba) = classify_transition(src, wx_a, wz_a, &span_a, wx_b, wz_b, &span_b);
                if ab == MOVE_NONE && ba == MOVE_NONE {
                    continue;
                }
                if ab != MOVE_NONE {
                    out.a_links.push((a_idx, b_idx, ab));
                }
                if ba != MOVE_NONE {
                    out.b_links.push((b_idx, a_idx, ba));
                }
                pairs.push(Pair {
                    pos: p,
                    span_a: a_idx,
                    span_b: b_idx,
                    reg_a: span_a.region,
                    reg_b: span_b.region,
                    move_ab: ab,
                    move_ba: ba,
                });
            }
        }
    }

    if pairs.is_empty() {
        return (out, probed);
    }

    // Group contiguous runs sharing `(reg_a, reg_b, move_ab, move_ba)` into compact portals.
    // Sort by group key then border position so multi-layer overlaps stay separated cleanly.
    pairs.sort_unstable_by_key(|p| (p.reg_a, p.reg_b, p.move_ab, p.move_ba, p.pos));

    let mut i = 0usize;
    while i < pairs.len() {
        let head = pairs[i];
        let mut j = i + 1;
        while j < pairs.len()
            && j - i < MAX_PORTAL_WIDTH
            && pairs[j].reg_a == head.reg_a
            && pairs[j].reg_b == head.reg_b
            && pairs[j].move_ab == head.move_ab
            && pairs[j].move_ba == head.move_ba
            && pairs[j].pos == pairs[j - 1].pos + 1
        {
            j += 1;
        }
        let mid = pairs[(i + j - 1) / 2];
        let width = (j - i) as u8;
        let (wxa, wya, wza) = tile_a.span_world(mid.span_a);
        let (wxb, wyb, wzb) = tile_b.span_world(mid.span_b);

        out.a_portals.push(BorderPortal {
            local_span: mid.span_a,
            neighbor_tile: key_b,
            neighbor_span: mid.span_b,
            dir,
            move_out: mid.move_ab,
            move_in: mid.move_ba,
            width,
            wx: wxa,
            wy: wya,
            wz: wza,
        });
        out.b_portals.push(BorderPortal {
            local_span: mid.span_b,
            neighbor_tile: key_a,
            neighbor_span: mid.span_a,
            dir: opp,
            move_out: mid.move_ba,
            move_in: mid.move_ab,
            width,
            wx: wxb,
            wy: wyb,
            wz: wzb,
        });

        i = j;
    }
    (out, probed)
}

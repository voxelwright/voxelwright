//! Spatial broadphase acceleration (`SpatialHash` + flat `DynamicBvh`) and Union-Find simulation
//! islands (`IslandSolver`) for rigid bodies (#166).
//!
//! Zero external crate dependencies; designed for deterministic, allocation-free reuse across
//! 120 Hz physics substeps in both native and `wasm32-unknown-unknown` builds.

/// Axis-aligned bounding box in world cell coordinates (1 cell = 10 cm).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Aabb {
    pub min: [f32; 3],
    pub max: [f32; 3],
}

impl Aabb {
    #[inline]
    pub const fn new(min: [f32; 3], max: [f32; 3]) -> Self {
        Self { min, max }
    }

    #[inline]
    pub fn from_center_radius(center: [f32; 3], radius: f32) -> Self {
        let r = radius.max(0.0);
        Self {
            min: [center[0] - r, center[1] - r, center[2] - r],
            max: [center[0] + r, center[1] + r, center[2] + r],
        }
    }

    #[inline]
    pub fn intersects(&self, other: &Aabb) -> bool {
        crate::simd::aabb_intersects_single(self.min, self.max, other.min, other.max)
    }

    #[inline]
    pub fn expand(&self, margin: f32) -> Aabb {
        Aabb {
            min: [self.min[0] - margin, self.min[1] - margin, self.min[2] - margin],
            max: [self.max[0] + margin, self.max[1] + margin, self.max[2] + margin],
        }
    }

    #[inline]
    pub fn union(&self, other: &Aabb) -> Aabb {
        let (min, max) = crate::simd::aabb_union_single(self.min, self.max, other.min, other.max);
        Aabb { min, max }
    }

    #[inline]
    pub fn centroid(&self) -> [f32; 3] {
        [
            0.5 * (self.min[0] + self.max[0]),
            0.5 * (self.min[1] + self.max[1]),
            0.5 * (self.min[2] + self.max[2]),
        ]
    }

    #[inline]
    pub fn contains(&self, other: &Aabb) -> bool {
        crate::simd::aabb_contains_single(self.min, self.max, other.min, other.max)
    }

    /// Half surface area (`dx*dy + dy*dz + dz*dx`), proportional to surface area for SAH costs.
    #[inline]
    pub fn surface_area(&self) -> f32 {
        let dx = (self.max[0] - self.min[0]).max(0.0);
        let dy = (self.max[1] - self.min[1]).max(0.0);
        let dz = (self.max[2] - self.min[2]).max(0.0);
        dx * dy + dy * dz + dz * dx
    }

    #[inline]
    pub fn shift_xz(&mut self, dx: f32, dz: f32) {
        self.min[0] += dx;
        self.max[0] += dx;
        self.min[2] += dz;
        self.max[2] += dz;
    }

    /// Expands this AABB by `margin` plus clamped motion prediction along `disp`.
    #[inline]
    pub fn fat(&self, margin: f32, disp: [f32; 3], predict: f32, max_ext: f32) -> Aabb {
        let mut min = [self.min[0] - margin, self.min[1] - margin, self.min[2] - margin];
        let mut max = [self.max[0] + margin, self.max[1] + margin, self.max[2] + margin];
        for a in 0..3 {
            let d = if disp[a].is_finite() {
                (disp[a] * predict).clamp(-max_ext, max_ext)
            } else {
                0.0
            };
            if d > 0.0 {
                max[a] += d;
            } else {
                min[a] += d;
            }
        }
        Aabb { min, max }
    }

    /// Slab-method ray-AABB intersection test.
    ///
    /// `inv_dir` is `[1.0 / dir[0], 1.0 / dir[1], 1.0 / dir[2]]`; non-finite components (rays
    /// parallel to an axis) are handled without NaN issues. Returns entry distance `t` in
    /// `[0.0, max_t]` (returning `0.0` when `origin` lies inside the box).
    #[inline]
    pub fn ray_hit(&self, origin: [f32; 3], inv_dir: [f32; 3], max_t: f32) -> Option<f32> {
        if max_t < 0.0 {
            return None;
        }
        let mut tmin = 0.0f32;
        let mut tmax = max_t;
        for a in 0..3 {
            let inv = inv_dir[a];
            if inv.is_finite() {
                let mut t0 = (self.min[a] - origin[a]) * inv;
                let mut t1 = (self.max[a] - origin[a]) * inv;
                if t0 > t1 {
                    core::mem::swap(&mut t0, &mut t1);
                }
                tmin = tmin.max(t0);
                tmax = tmax.min(t1);
                if tmin > tmax {
                    return None;
                }
            } else if origin[a] < self.min[a] || origin[a] > self.max[a] {
                return None;
            }
        }
        Some(tmin)
    }
}

/// Grid cell width for `SpatialHash`: 32 voxel cells = 3.2 m.
pub const HASH_CELL_SIZE: f32 = 32.0;
/// Bodies larger than 64 voxel cells (6.4 m) along any axis go into the overflow list.
pub const OVERFLOW_SPAN: f32 = 64.0;
/// Cap on hash grid cells touched per body before spilling into the overflow list.
const MAX_CELLS_PER_BODY: i64 = 27;
const INITIAL_BUCKETS: usize = 2048;
const EMPTY: u32 = u32::MAX;

#[derive(Clone, Copy, Debug)]
struct Item {
    index: usize,
    aabb: Aabb,
}

#[derive(Clone, Copy, Debug)]
struct BucketNode {
    slot: u32,
    next: u32,
}

#[inline]
fn cell_hash(gx: i32, gy: i32, gz: i32, mask: usize) -> usize {
    let h = (gx as u32).wrapping_mul(73_856_093)
        ^ (gy as u32).wrapping_mul(19_349_663)
        ^ (gz as u32).wrapping_mul(83_492_791);
    let h = h ^ (h >> 16);
    (h as usize) & mask
}

#[inline]
fn grid_coord(v: f32, inv_cell: f32) -> i32 {
    (v * inv_cell).floor() as i32
}

/// Fixed-cell spatial hash (32-cell = 3.2 m grid) with an overflow list for giant bodies (> 64
/// cells) and O(1) generation-stamped clearing.
pub struct SpatialHash {
    cell_size: f32,
    inv_cell: f32,
    items: Vec<Item>,
    overflow: Vec<u32>,
    /// Per-bucket `(stamp, head_node_idx)`.
    buckets: Vec<(u32, u32)>,
    bucket_mask: usize,
    stamp: u32,
    nodes: Vec<BucketNode>,
    active_buckets: Vec<u32>,
}

impl Default for SpatialHash {
    fn default() -> Self {
        Self::new()
    }
}

impl SpatialHash {
    pub fn new() -> Self {
        Self::with_cell_size(HASH_CELL_SIZE)
    }

    pub fn with_cell_size(cell_size: f32) -> Self {
        let cell_size = cell_size.max(1.0);
        Self {
            cell_size,
            inv_cell: 1.0 / cell_size,
            items: Vec::new(),
            overflow: Vec::new(),
            buckets: vec![(0, EMPTY); INITIAL_BUCKETS],
            bucket_mask: INITIAL_BUCKETS - 1,
            stamp: 1,
            nodes: Vec::new(),
            active_buckets: Vec::new(),
        }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.items.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn clear(&mut self) {
        self.items.clear();
        self.overflow.clear();
        self.nodes.clear();
        self.active_buckets.clear();
        self.stamp = self.stamp.wrapping_add(1);
        if self.stamp == 0 {
            self.buckets.fill((0, EMPTY));
            self.stamp = 1;
        }
    }

    pub fn insert(&mut self, index: usize, aabb: Aabb) {
        let slot = self.items.len() as u32;
        self.items.push(Item { index, aabb });
        self.insert_slot(slot, aabb);
    }

    fn insert_slot(&mut self, slot: u32, aabb: Aabb) {
        let giant = (0..3).any(|a| {
            !aabb.min[a].is_finite()
                || !aabb.max[a].is_finite()
                || (aabb.max[a] - aabb.min[a]) > OVERFLOW_SPAN
        });
        if giant {
            self.overflow.push(slot);
            return;
        }
        let lo = [
            grid_coord(aabb.min[0], self.inv_cell),
            grid_coord(aabb.min[1], self.inv_cell),
            grid_coord(aabb.min[2], self.inv_cell),
        ];
        let hi = [
            grid_coord(aabb.max[0], self.inv_cell),
            grid_coord(aabb.max[1], self.inv_cell),
            grid_coord(aabb.max[2], self.inv_cell),
        ];
        let dx = (hi[0] as i64 - lo[0] as i64 + 1).max(0);
        let dy = (hi[1] as i64 - lo[1] as i64 + 1).max(0);
        let dz = (hi[2] as i64 - lo[2] as i64 + 1).max(0);
        let count = dx.saturating_mul(dy).saturating_mul(dz);
        if count == 0 || count > MAX_CELLS_PER_BODY {
            self.overflow.push(slot);
            return;
        }
        let stamp = self.stamp;
        let mask = self.bucket_mask;
        for gz in lo[2]..=hi[2] {
            for gy in lo[1]..=hi[1] {
                for gx in lo[0]..=hi[0] {
                    let h = cell_hash(gx, gy, gz, mask);
                    let bucket = &mut self.buckets[h];
                    let head = if bucket.0 == stamp {
                        bucket.1
                    } else {
                        self.active_buckets.push(h as u32);
                        bucket.0 = stamp;
                        EMPTY
                    };
                    let node_idx = self.nodes.len() as u32;
                    self.nodes.push(BucketNode { slot, next: head });
                    bucket.1 = node_idx;
                }
            }
        }
    }

    /// Re-buckets only if the table load factor grew past 0.5; otherwise O(1).
    pub fn rebuild(&mut self) {
        if self.items.len() * 2 <= self.buckets.len() {
            return;
        }
        let new_len = (self.items.len() * 4).next_power_of_two().max(INITIAL_BUCKETS);
        self.buckets.resize(new_len, (0, EMPTY));
        self.buckets.fill((0, EMPTY));
        self.bucket_mask = new_len - 1;
        self.stamp = 1;
        self.overflow.clear();
        self.nodes.clear();
        self.active_buckets.clear();
        for slot in 0..self.items.len() {
            let aabb = self.items[slot].aabb;
            self.insert_slot(slot as u32, aabb);
        }
    }

    /// Emits all overlapping `(i, j)` pairs (`i < j`), sorted and deduplicated.
    pub fn query_pairs(&self, out: &mut Vec<(usize, usize)>) {
        out.clear();
        if self.items.len() < 2 {
            return;
        }
        for &b_idx in &self.active_buckets {
            let mut e1 = self.buckets[b_idx as usize].1;
            while e1 != EMPTY {
                let n1 = self.nodes[e1 as usize];
                let s1 = n1.slot as usize;
                let a = self.items[s1];
                let mut e2 = n1.next;
                while e2 != EMPTY {
                    let n2 = self.nodes[e2 as usize];
                    let s2 = n2.slot as usize;
                    if s1 != s2 {
                        let b = self.items[s2];
                        if a.aabb.intersects(&b.aabb) {
                            out.push(if a.index < b.index {
                                (a.index, b.index)
                            } else {
                                (b.index, a.index)
                            });
                        }
                    }
                    e2 = n2.next;
                }
                e1 = n1.next;
            }
        }
        for &o_slot in &self.overflow {
            let o = o_slot as usize;
            let a = self.items[o];
            for s in 0..self.items.len() {
                if s == o {
                    continue;
                }
                let b = self.items[s];
                if a.aabb.intersects(&b.aabb) {
                    out.push(if a.index < b.index {
                        (a.index, b.index)
                    } else {
                        (b.index, a.index)
                    });
                }
            }
        }
        out.sort_unstable();
        out.dedup();
    }

    /// Emits all body indices whose AABB intersects `aabb`, sorted and deduplicated.
    pub fn query_aabb(&self, aabb: Aabb, out: &mut Vec<usize>) {
        out.clear();
        if self.items.is_empty() {
            return;
        }
        let finite = (0..3).all(|a| aabb.min[a].is_finite() && aabb.max[a].is_finite());
        if !finite {
            for item in &self.items {
                if item.aabb.intersects(&aabb) {
                    out.push(item.index);
                }
            }
            out.sort_unstable();
            out.dedup();
            return;
        }
        let lo = [
            grid_coord(aabb.min[0], self.inv_cell),
            grid_coord(aabb.min[1], self.inv_cell),
            grid_coord(aabb.min[2], self.inv_cell),
        ];
        let hi = [
            grid_coord(aabb.max[0], self.inv_cell),
            grid_coord(aabb.max[1], self.inv_cell),
            grid_coord(aabb.max[2], self.inv_cell),
        ];
        let dx = (hi[0] as i64 - lo[0] as i64 + 1).max(0);
        let dy = (hi[1] as i64 - lo[1] as i64 + 1).max(0);
        let dz = (hi[2] as i64 - lo[2] as i64 + 1).max(0);
        let count = dx.saturating_mul(dy).saturating_mul(dz);
        if count == 0 || count > 64 {
            for item in &self.items {
                if item.aabb.intersects(&aabb) {
                    out.push(item.index);
                }
            }
        } else {
            let stamp = self.stamp;
            let mask = self.bucket_mask;
            for gz in lo[2]..=hi[2] {
                for gy in lo[1]..=hi[1] {
                    for gx in lo[0]..=hi[0] {
                        let h = cell_hash(gx, gy, gz, mask);
                        let bucket = self.buckets[h];
                        if bucket.0 != stamp {
                            continue;
                        }
                        let mut e = bucket.1;
                        while e != EMPTY {
                            let node = self.nodes[e as usize];
                            let item = self.items[node.slot as usize];
                            if item.aabb.intersects(&aabb) {
                                out.push(item.index);
                            }
                            e = node.next;
                        }
                    }
                }
            }
            for &o_slot in &self.overflow {
                let item = self.items[o_slot as usize];
                if item.aabb.intersects(&aabb) {
                    out.push(item.index);
                }
            }
        }
        out.sort_unstable();
        out.dedup();
    }

    /// Raycasts through the spatial hash (3D DDA up to 256 grid steps, falling back to linear scan
    /// for very long rays or small item counts). Output is sorted and deduplicated.
    pub fn raycast(&self, origin: [f32; 3], inv_dir: [f32; 3], max_t: f32, out: &mut Vec<usize>) {
        out.clear();
        if self.items.is_empty() || max_t < 0.0 {
            return;
        }
        if self.items.len() <= 64 || !max_t.is_finite() {
            for item in &self.items {
                if item.aabb.ray_hit(origin, inv_dir, max_t).is_some() {
                    out.push(item.index);
                }
            }
            out.sort_unstable();
            out.dedup();
            return;
        }
        let dir = [
            if inv_dir[0].is_finite() && inv_dir[0] != 0.0 { 1.0 / inv_dir[0] } else { 0.0 },
            if inv_dir[1].is_finite() && inv_dir[1] != 0.0 { 1.0 / inv_dir[1] } else { 0.0 },
            if inv_dir[2].is_finite() && inv_dir[2] != 0.0 { 1.0 / inv_dir[2] } else { 0.0 },
        ];
        let mut cell = [
            grid_coord(origin[0], self.inv_cell),
            grid_coord(origin[1], self.inv_cell),
            grid_coord(origin[2], self.inv_cell),
        ];
        let step = [
            if dir[0] > 0.0 { 1 } else if dir[0] < 0.0 { -1 } else { 0 },
            if dir[1] > 0.0 { 1 } else if dir[1] < 0.0 { -1 } else { 0 },
            if dir[2] > 0.0 { 1 } else if dir[2] < 0.0 { -1 } else { 0 },
        ];
        let mut t_max = [0.0f32; 3];
        let mut t_delta = [f32::INFINITY; 3];
        for a in 0..3 {
            if step[a] > 0 {
                let next_border = (cell[a] + 1) as f32 * self.cell_size;
                t_max[a] = (next_border - origin[a]) * inv_dir[a];
                t_delta[a] = self.cell_size * inv_dir[a].abs();
            } else if step[a] < 0 {
                let next_border = cell[a] as f32 * self.cell_size;
                t_max[a] = (next_border - origin[a]) * inv_dir[a];
                t_delta[a] = self.cell_size * inv_dir[a].abs();
            } else {
                t_max[a] = f32::INFINITY;
            }
        }
        let stamp = self.stamp;
        let mask = self.bucket_mask;
        let mut t = 0.0f32;
        let mut steps = 0usize;
        while t <= max_t {
            let h = cell_hash(cell[0], cell[1], cell[2], mask);
            let bucket = self.buckets[h];
            if bucket.0 == stamp {
                let mut e = bucket.1;
                while e != EMPTY {
                    let node = self.nodes[e as usize];
                    let item = self.items[node.slot as usize];
                    if item.aabb.ray_hit(origin, inv_dir, max_t).is_some() {
                        out.push(item.index);
                    }
                    e = node.next;
                }
            }
            steps += 1;
            if steps >= 256 {
                // Very long ray: fall back to checking all items rather than risking missed hits.
                out.clear();
                for item in &self.items {
                    if item.aabb.ray_hit(origin, inv_dir, max_t).is_some() {
                        out.push(item.index);
                    }
                }
                out.sort_unstable();
                out.dedup();
                return;
            }
            if t_max[0] <= t_max[1] && t_max[0] <= t_max[2] {
                t = t_max[0];
                cell[0] += step[0];
                t_max[0] += t_delta[0];
            } else if t_max[1] <= t_max[2] {
                t = t_max[1];
                cell[1] += step[1];
                t_max[1] += t_delta[1];
            } else {
                t = t_max[2];
                cell[2] += step[2];
                t_max[2] += t_delta[2];
            }
        }
        for &o_slot in &self.overflow {
            let item = self.items[o_slot as usize];
            if item.aabb.ray_hit(origin, inv_dir, max_t).is_some() {
                out.push(item.index);
            }
        }
        out.sort_unstable();
        out.dedup();
    }
}

/// Sentinel for an unassigned or null `DynamicBvh` proxy/node handle.
pub const NO_PROXY: u32 = u32::MAX;

/// Fat AABB margin in cells (10 cm) around dynamic leaves so jitter and slow steps avoid reinsertion.
const BVH_FAT_MARGIN: f32 = 1.0;
/// Velocity displacement lookahead multiplier for fat AABB expansion.
const BVH_DISP_PREDICT: f32 = 2.0;
/// Maximum velocity-prediction expansion along any single axis (cells).
const BVH_MAX_PREDICT: f32 = 16.0;

/// Observable counters on `DynamicBvh` for performance verification and zero-cost sleeping tests (#1496).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BvhStats {
    pub proxy_moves: u64,
    pub leaf_reinsertions: u64,
    pub tree_rotations: u64,
    pub active_queries: u64,
}

/// Incremental fat-AABB SAH dynamic binary tree (Box2D `b2DynamicTree` / Bullet `btDbvt` style, #1496).
///
/// Supports O(log N) incremental `create_proxy`, `destroy_proxy`, and `move_proxy` (O(1) no-op
/// while a body stays inside its fat AABB), AVL-style bottom-up height balancing, in-place origin
/// shifts, and zero-cost sleeping bodies via `query_active_pairs` (only awake bodies traverse the
/// tree). All nodes live in a flat `Vec` with a free list for zero-allocation steady-state steps.
/// Hot 32-byte BVH traversal node (4 nodes per 128-byte cache line on Apple Silicon, #1496).
///
/// For internal nodes, `left != NO_PROXY` and `right` are child indices.
/// For leaf nodes, `left == NO_PROXY` and `right` holds `user_index as u32`, so `query_active_pairs`
/// never touches cold metadata during tree traversal.
#[derive(Clone, Copy, Debug)]
#[repr(C, align(16))]
struct BvhHotNode {
    min: [f32; 3],
    left: u32,
    max: [f32; 3],
    right: u32,
}

impl BvhHotNode {
    #[inline]
    fn is_leaf(&self) -> bool {
        self.left == NO_PROXY
    }

    #[inline]
    fn aabb(&self) -> Aabb {
        Aabb { min: self.min, max: self.max }
    }

    #[inline]
    fn set_aabb(&mut self, aabb: Aabb) {
        self.min = aabb.min;
        self.max = aabb.max;
    }
}

/// Cold BVH node metadata touched only on proxy mutation, balancing, exact queries, or raycasts.
#[derive(Clone, Copy, Debug)]
struct BvhColdNode {
    /// Exact tight AABB for leaves (used by exact `query_aabb`, `raycast`, and batch `query_pairs`).
    tight_aabb: Aabb,
    /// Parent node index, or next free node index when `height < 0`.
    parent: u32,
    /// `0` for a live leaf, `> 0` for a live internal node, `-1` for a freed slot.
    height: i32,
    /// Current body index in `Bodies::list` (leaves only).
    user_index: usize,
    /// Stable body ID for sync validation (leaves only).
    body_id: u32,
}

pub struct DynamicBvh {
    hot: Vec<BvhHotNode>,
    cold: Vec<BvhColdNode>,
    root: u32,
    free_list: u32,
    leaf_count: usize,
    /// Dense list of live leaf node indices for O(N_leaves) full sweeps and origin shifts.
    leaves: Vec<u32>,
    /// Reverse index mapping `node_idx -> slot in leaves` (`NO_PROXY` for non-leaves).
    leaf_pos: Vec<u32>,
    stats: BvhStats,
}

impl Default for DynamicBvh {
    fn default() -> Self {
        Self::new()
    }
}

impl DynamicBvh {
    pub fn new() -> Self {
        Self {
            hot: Vec::new(),
            cold: Vec::new(),
            root: NO_PROXY,
            free_list: NO_PROXY,
            leaf_count: 0,
            leaves: Vec::new(),
            leaf_pos: Vec::new(),
            stats: BvhStats::default(),
        }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.leaf_count
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.leaf_count == 0
    }

    #[inline]
    pub fn stats(&self) -> BvhStats {
        self.stats
    }

    #[inline]
    pub fn reset_stats(&mut self) {
        self.stats = BvhStats::default();
    }

    pub fn clear(&mut self) {
        self.hot.clear();
        self.cold.clear();
        self.root = NO_PROXY;
        self.free_list = NO_PROXY;
        self.leaf_count = 0;
        self.leaves.clear();
        self.leaf_pos.clear();
    }

    /// Legacy batch insert helper (uses exact tight bounds with zero fat margin for unit-test parity).
    pub fn insert(&mut self, index: usize, aabb: Aabb) {
        let _ = self.create_proxy_with_margin(index, index as u32, aabb, [0.0; 3], 0.0);
    }

    /// No-op for incremental `DynamicBvh` (the tree is always balanced and query-ready on insert).
    pub fn rebuild(&mut self) {}

    fn alloc_node(&mut self) -> u32 {
        if self.free_list != NO_PROXY {
            let idx = self.free_list;
            let i = idx as usize;
            self.free_list = self.cold[i].parent;
            self.cold[i].parent = NO_PROXY;
            self.cold[i].height = 0;
            self.hot[i].left = NO_PROXY;
            self.hot[i].right = NO_PROXY;
            idx
        } else {
            let idx = self.hot.len() as u32;
            let zero = Aabb::new([0.0; 3], [0.0; 3]);
            self.hot.push(BvhHotNode {
                min: [0.0; 3],
                left: NO_PROXY,
                max: [0.0; 3],
                right: NO_PROXY,
            });
            self.cold.push(BvhColdNode {
                tight_aabb: zero,
                parent: NO_PROXY,
                height: 0,
                user_index: 0,
                body_id: 0,
            });
            self.leaf_pos.push(NO_PROXY);
            idx
        }
    }

    fn free_node(&mut self, idx: u32) {
        let i = idx as usize;
        self.hot[i].left = NO_PROXY;
        self.hot[i].right = NO_PROXY;
        let c = &mut self.cold[i];
        c.parent = self.free_list;
        c.height = -1;
        c.body_id = 0;
        self.free_list = idx;
    }

    /// Inserts a body proxy into the tree with fat AABB expansion and returns its stable `proxy_id`.
    pub fn create_proxy(
        &mut self,
        user_index: usize,
        body_id: u32,
        tight_aabb: Aabb,
        displacement: [f32; 3],
    ) -> u32 {
        self.create_proxy_with_margin(user_index, body_id, tight_aabb, displacement, BVH_FAT_MARGIN)
    }

    fn create_proxy_with_margin(
        &mut self,
        user_index: usize,
        body_id: u32,
        tight_aabb: Aabb,
        displacement: [f32; 3],
        margin: f32,
    ) -> u32 {
        let proxy = self.alloc_node();
        let fat = if margin > 0.0 {
            tight_aabb.fat(margin, displacement, BVH_DISP_PREDICT, BVH_MAX_PREDICT)
        } else {
            tight_aabb
        };
        let i = proxy as usize;
        self.hot[i] = BvhHotNode {
            min: fat.min,
            left: NO_PROXY,
            max: fat.max,
            right: user_index as u32,
        };
        let c = &mut self.cold[i];
        c.tight_aabb = tight_aabb;
        c.user_index = user_index;
        c.body_id = body_id;
        c.height = 0;
        c.parent = NO_PROXY;

        let slot = self.leaves.len() as u32;
        self.leaves.push(proxy);
        self.leaf_pos[i] = slot;
        self.leaf_count += 1;

        self.insert_leaf(proxy);
        proxy
    }

    /// Removes `proxy` from the tree in O(log N) and returns its node slots to the free list.
    pub fn destroy_proxy(&mut self, proxy: u32) {
        if !self.is_live_leaf(proxy) {
            return;
        }
        self.remove_leaf(proxy);
        let pos = self.leaf_pos[proxy as usize];
        if pos != NO_PROXY {
            let last_leaf = self.leaves.pop().unwrap();
            if (pos as usize) < self.leaves.len() {
                self.leaves[pos as usize] = last_leaf;
                self.leaf_pos[last_leaf as usize] = pos;
            }
            self.leaf_pos[proxy as usize] = NO_PROXY;
        }
        self.leaf_count = self.leaf_count.saturating_sub(1);
        self.free_node(proxy);
    }

    /// Incrementally updates a moving body's proxy. Returns `false` in O(1) if `tight_aabb` still
    /// lies inside the leaf's non-bloated fat AABB; otherwise reinserts the leaf in O(log N).
    pub fn move_proxy(
        &mut self,
        proxy: u32,
        tight_aabb: Aabb,
        displacement: [f32; 3],
    ) -> bool {
        if !self.is_live_leaf(proxy) {
            return false;
        }
        self.stats.proxy_moves += 1;
        let i = proxy as usize;
        self.cold[i].tight_aabb = tight_aabb;
        let required = tight_aabb.fat(0.0, displacement, 1.0, BVH_MAX_PREDICT);
        let fat = tight_aabb.fat(BVH_FAT_MARGIN, displacement, BVH_DISP_PREDICT, BVH_MAX_PREDICT);
        let cur_aabb = self.hot[i].aabb();
        // Fast O(1) path: stay in place only while BOTH current tight bounds AND this step's swept
        // displacement remain inside the stored fat box (without excess bloat), so sudden velocity
        // jumps or reversals immediately expand the leaf AABB for head-on swept CCD (#1496).
        if cur_aabb.contains(&required) {
            let huge = fat.expand(BVH_FAT_MARGIN * 3.0);
            if huge.contains(&cur_aabb) {
                return false;
            }
        }
        self.remove_leaf(proxy);
        self.hot[i].set_aabb(fat);
        self.insert_leaf(proxy);
        self.stats.leaf_reinsertions += 1;
        true
    }

    #[inline]
    pub fn is_live_leaf(&self, proxy: u32) -> bool {
        let i = proxy as usize;
        i < self.hot.len() && self.cold[i].height == 0 && self.hot[i].is_leaf()
    }

    #[inline]
    pub fn leaf_body_id(&self, proxy: u32) -> Option<u32> {
        self.is_live_leaf(proxy).then(|| self.cold[proxy as usize].body_id)
    }

    #[inline]
    pub fn leaf_tight_aabb(&self, proxy: u32) -> Option<Aabb> {
        self.is_live_leaf(proxy).then(|| self.cold[proxy as usize].tight_aabb)
    }

    #[inline]
    pub fn update_user_index(&mut self, proxy: u32, user_index: usize) {
        if self.is_live_leaf(proxy) {
            let i = proxy as usize;
            self.hot[i].right = user_index as u32;
            self.cold[i].user_index = user_index;
        }
    }

    /// Shifts every live node in-place along X and Z (used by `Bodies::recentre_on` without rebuilding).
    pub fn shift_xz(&mut self, dx: f32, dz: f32) {
        if dx == 0.0 && dz == 0.0 {
            return;
        }
        for i in 0..self.hot.len() {
            if self.cold[i].height >= 0 {
                self.hot[i].min[0] += dx;
                self.hot[i].max[0] += dx;
                self.hot[i].min[2] += dz;
                self.hot[i].max[2] += dz;
                if self.hot[i].is_leaf() {
                    self.cold[i].tight_aabb.shift_xz(dx, dz);
                }
            }
        }
    }

    fn insert_leaf(&mut self, leaf: u32) {
        if self.root == NO_PROXY {
            self.root = leaf;
            self.cold[leaf as usize].parent = NO_PROXY;
            return;
        }
        let leaf_aabb = self.hot[leaf as usize].aabb();
        // Greedy SAH best-sibling search.
        let mut index = self.root;
        while !self.hot[index as usize].is_leaf() {
            let n = self.hot[index as usize];
            let n_aabb = n.aabb();
            let area = n_aabb.surface_area();
            let combined_area = n_aabb.union(&leaf_aabb).surface_area();
            let cost = 2.0 * combined_area;
            let inheritance_cost = 2.0 * (combined_area - area);

            let left = n.left;
            let right = n.right;
            let cost_left = {
                let ln = &self.hot[left as usize];
                let la = ln.aabb();
                let a = leaf_aabb.union(&la).surface_area();
                if ln.is_leaf() {
                    a + inheritance_cost
                } else {
                    (a - la.surface_area()) + inheritance_cost
                }
            };
            let cost_right = {
                let rn = &self.hot[right as usize];
                let ra = rn.aabb();
                let a = leaf_aabb.union(&ra).surface_area();
                if rn.is_leaf() {
                    a + inheritance_cost
                } else {
                    (a - ra.surface_area()) + inheritance_cost
                }
            };

            if cost < cost_left && cost < cost_right {
                break;
            }
            index = if cost_left < cost_right { left } else { right };
        }

        let sibling = index;
        let old_parent = self.cold[sibling as usize].parent;
        let new_parent = self.alloc_node();
        let np = new_parent as usize;
        self.cold[np].parent = old_parent;
        self.cold[np].height = self.cold[sibling as usize].height + 1;
        let sib_aabb = self.hot[sibling as usize].aabb();
        self.hot[np].set_aabb(leaf_aabb.union(&sib_aabb));
        self.hot[np].left = sibling;
        self.hot[np].right = leaf;
        self.cold[sibling as usize].parent = new_parent;
        self.cold[leaf as usize].parent = new_parent;

        if old_parent != NO_PROXY {
            if self.hot[old_parent as usize].left == sibling {
                self.hot[old_parent as usize].left = new_parent;
            } else {
                self.hot[old_parent as usize].right = new_parent;
            }
        } else {
            self.root = new_parent;
        }

        self.refit_ancestors(self.cold[leaf as usize].parent);
    }

    fn remove_leaf(&mut self, leaf: u32) {
        if leaf == self.root {
            self.root = NO_PROXY;
            return;
        }
        let parent = self.cold[leaf as usize].parent;
        let grand_parent = self.cold[parent as usize].parent;
        let sibling = if self.hot[parent as usize].left == leaf {
            self.hot[parent as usize].right
        } else {
            self.hot[parent as usize].left
        };

        if grand_parent != NO_PROXY {
            if self.hot[grand_parent as usize].left == parent {
                self.hot[grand_parent as usize].left = sibling;
            } else {
                self.hot[grand_parent as usize].right = sibling;
            }
            self.cold[sibling as usize].parent = grand_parent;
            self.free_node(parent);
            self.refit_ancestors(grand_parent);
        } else {
            self.root = sibling;
            self.cold[sibling as usize].parent = NO_PROXY;
            self.free_node(parent);
        }
        self.cold[leaf as usize].parent = NO_PROXY;
    }

    fn refit_ancestors(&mut self, mut index: u32) {
        while index != NO_PROXY {
            index = self.balance(index);
            let i = index as usize;
            let left = self.hot[i].left as usize;
            let right = self.hot[i].right as usize;
            self.cold[i].height = 1 + self.cold[left].height.max(self.cold[right].height);
            let u = self.hot[left].aabb().union(&self.hot[right].aabb());
            self.hot[i].set_aabb(u);
            index = self.cold[i].parent;
        }
    }

    /// Performs an AVL-style left or right rotation if `i_a` is height-imbalanced by > 1.
    fn balance(&mut self, i_a: u32) -> u32 {
        let a_hot = self.hot[i_a as usize];
        let a_cold = self.cold[i_a as usize];
        if a_hot.is_leaf() || a_cold.height < 2 {
            return i_a;
        }
        let i_b = a_hot.left;
        let i_c = a_hot.right;
        let b_hot = self.hot[i_b as usize];
        let b_cold = self.cold[i_b as usize];
        let c_hot = self.hot[i_c as usize];
        let c_cold = self.cold[i_c as usize];
        let balance = c_cold.height - b_cold.height;

        if balance > 1 {
            // Rotate C up.
            let i_f = c_hot.left;
            let i_g = c_hot.right;
            let f_hot = self.hot[i_f as usize];
            let f_cold = self.cold[i_f as usize];
            let g_hot = self.hot[i_g as usize];
            let g_cold = self.cold[i_g as usize];

            self.hot[i_c as usize].left = i_a;
            self.cold[i_c as usize].parent = a_cold.parent;
            self.cold[i_a as usize].parent = i_c;

            if a_cold.parent != NO_PROXY {
                if self.hot[a_cold.parent as usize].left == i_a {
                    self.hot[a_cold.parent as usize].left = i_c;
                } else {
                    self.hot[a_cold.parent as usize].right = i_c;
                }
            } else {
                self.root = i_c;
            }

            if f_cold.height > g_cold.height {
                self.hot[i_c as usize].right = i_f;
                self.hot[i_a as usize].right = i_g;
                self.cold[i_g as usize].parent = i_a;
                let a_box = b_hot.aabb().union(&g_hot.aabb());
                self.hot[i_a as usize].set_aabb(a_box);
                self.hot[i_c as usize].set_aabb(a_box.union(&f_hot.aabb()));
                self.cold[i_a as usize].height = 1 + b_cold.height.max(g_cold.height);
                self.cold[i_c as usize].height = 1 + self.cold[i_a as usize].height.max(f_cold.height);
            } else {
                self.hot[i_c as usize].right = i_g;
                self.hot[i_a as usize].right = i_f;
                self.cold[i_f as usize].parent = i_a;
                let a_box = b_hot.aabb().union(&f_hot.aabb());
                self.hot[i_a as usize].set_aabb(a_box);
                self.hot[i_c as usize].set_aabb(a_box.union(&g_hot.aabb()));
                self.cold[i_a as usize].height = 1 + b_cold.height.max(f_cold.height);
                self.cold[i_c as usize].height = 1 + self.cold[i_a as usize].height.max(g_cold.height);
            }
            self.stats.tree_rotations += 1;
            return i_c;
        }

        if balance < -1 {
            // Rotate B up.
            let i_d = b_hot.left;
            let i_e = b_hot.right;
            let d_hot = self.hot[i_d as usize];
            let d_cold = self.cold[i_d as usize];
            let e_hot = self.hot[i_e as usize];
            let e_cold = self.cold[i_e as usize];

            self.hot[i_b as usize].left = i_a;
            self.cold[i_b as usize].parent = a_cold.parent;
            self.cold[i_a as usize].parent = i_b;

            if a_cold.parent != NO_PROXY {
                if self.hot[a_cold.parent as usize].left == i_a {
                    self.hot[a_cold.parent as usize].left = i_b;
                } else {
                    self.hot[a_cold.parent as usize].right = i_b;
                }
            } else {
                self.root = i_b;
            }

            if d_cold.height > e_cold.height {
                self.hot[i_b as usize].right = i_d;
                self.hot[i_a as usize].left = i_e;
                self.cold[i_e as usize].parent = i_a;
                let a_box = c_hot.aabb().union(&e_hot.aabb());
                self.hot[i_a as usize].set_aabb(a_box);
                self.hot[i_b as usize].set_aabb(a_box.union(&d_hot.aabb()));
                self.cold[i_a as usize].height = 1 + c_cold.height.max(e_cold.height);
                self.cold[i_b as usize].height = 1 + self.cold[i_a as usize].height.max(d_cold.height);
            } else {
                self.hot[i_b as usize].right = i_e;
                self.hot[i_a as usize].left = i_d;
                self.cold[i_d as usize].parent = i_a;
                let a_box = c_hot.aabb().union(&d_hot.aabb());
                self.hot[i_a as usize].set_aabb(a_box);
                self.hot[i_b as usize].set_aabb(a_box.union(&e_hot.aabb()));
                self.cold[i_a as usize].height = 1 + c_cold.height.max(d_cold.height);
                self.cold[i_b as usize].height = 1 + self.cold[i_a as usize].height.max(e_cold.height);
            }
            self.stats.tree_rotations += 1;
            return i_b;
        }

        i_a
    }

    /// Queries overlapping pairs ONLY for the supplied active `(body_index, query_aabb)` entries
    /// using 4-wide `f32x4` SIMD128 masked packet traversal over compact 32-byte `BvhHotNode`s (#1496).
    /// Sleeping bodies never enter `queries` and pay zero broadphase cost; active bodies still find
    /// any sleeping body they overlap so wake cascades trigger immediately.
    pub fn query_active_pairs(
        &mut self,
        queries: &[(usize, Aabb)],
        out: &mut Vec<(usize, usize)>,
    ) {
        out.clear();
        if self.root == NO_PROXY || self.leaf_count < 2 || queries.is_empty() {
            return;
        }
        self.stats.active_queries += queries.len() as u64;
        let root_node = self.hot[self.root as usize];
        let mut pstack = [(0u32, 0u8); 128];
        let mut poverflow: Vec<(u32, u8)> = Vec::new();

        // 4-wide SIMD query packet pass: each BVH node AABB is tested against 4 active queries at once.
        let chunks = queries.chunks_exact(4);
        let rem = chunks.remainder();
        for q4 in chunks {
            let pkt = crate::simd::AabbPacket4::from_mins_maxs(
                [q4[0].1.min, q4[1].1.min, q4[2].1.min, q4[3].1.min],
                [q4[0].1.max, q4[1].1.max, q4[2].1.max, q4[3].1.max],
            );
            let root_mask = pkt.intersects_node(root_node.min, root_node.max);
            if root_mask == 0 {
                continue;
            }
            let q_ids = [q4[0].0, q4[1].0, q4[2].0, q4[3].0];
            let mut sp = 1usize;
            pstack[0] = (self.root, root_mask);
            while sp > 0 || !poverflow.is_empty() {
                let (idx, mask) = if let Some(v) = poverflow.pop() {
                    v
                } else {
                    sp -= 1;
                    pstack[sp]
                };
                let node = self.hot[idx as usize];
                if node.is_leaf() {
                    let other = node.right as usize;
                    let mut m = mask;
                    while m != 0 {
                        let lane = m.trailing_zeros() as usize;
                        m &= m - 1;
                        let body_idx = q_ids[lane];
                        if other != body_idx {
                            out.push(if body_idx < other {
                                (body_idx, other)
                            } else {
                                (other, body_idx)
                            });
                        }
                    }
                } else {
                    let right = node.right;
                    let left = node.left;
                    let rn = self.hot[right as usize];
                    let r_mask = mask & pkt.intersects_node(rn.min, rn.max);
                    if r_mask != 0 {
                        if sp < pstack.len() {
                            pstack[sp] = (right, r_mask);
                            sp += 1;
                        } else {
                            poverflow.push((right, r_mask));
                        }
                    }
                    let ln = self.hot[left as usize];
                    let l_mask = mask & pkt.intersects_node(ln.min, ln.max);
                    if l_mask != 0 {
                        if sp < pstack.len() {
                            pstack[sp] = (left, l_mask);
                            sp += 1;
                        } else {
                            poverflow.push((left, l_mask));
                        }
                    }
                }
            }
        }

        // Tail 0..3 queries via single-AABB SIMD overlap.
        let mut stack = [0u32; 128];
        let mut overflow: Vec<u32> = Vec::new();
        for &(body_idx, qaabb) in rem {
            if !crate::simd::aabb_intersects_single(root_node.min, root_node.max, qaabb.min, qaabb.max) {
                continue;
            }
            let mut sp = 1usize;
            stack[0] = self.root;
            while sp > 0 || !overflow.is_empty() {
                let idx = if let Some(v) = overflow.pop() {
                    v
                } else {
                    sp -= 1;
                    stack[sp]
                };
                let node = self.hot[idx as usize];
                if node.is_leaf() {
                    let other = node.right as usize;
                    if other != body_idx {
                        out.push(if body_idx < other {
                            (body_idx, other)
                        } else {
                            (other, body_idx)
                        });
                    }
                } else {
                    let right = node.right;
                    let left = node.left;
                    let rn = self.hot[right as usize];
                    if crate::simd::aabb_intersects_single(rn.min, rn.max, qaabb.min, qaabb.max) {
                        if sp < stack.len() {
                            stack[sp] = right;
                            sp += 1;
                        } else {
                            overflow.push(right);
                        }
                    }
                    let ln = self.hot[left as usize];
                    if crate::simd::aabb_intersects_single(ln.min, ln.max, qaabb.min, qaabb.max) {
                        if sp < stack.len() {
                            stack[sp] = left;
                            sp += 1;
                        } else {
                            overflow.push(left);
                        }
                    }
                }
            }
        }
        out.sort_unstable();
        out.dedup();
    }

    /// Emits all overlapping tight-AABB `(i, j)` pairs (`i < j`), sorted and deduplicated,
    /// using 4-wide SIMD packet traversal across leaves.
    pub fn query_pairs(&self, out: &mut Vec<(usize, usize)>) {
        out.clear();
        if self.root == NO_PROXY || self.leaf_count < 2 {
            return;
        }
        let root_node = self.hot[self.root as usize];
        let mut pstack = [(0u32, 0u8); 128];
        let mut poverflow: Vec<(u32, u8)> = Vec::new();
        let chunks = self.leaves.chunks_exact(4);
        let rem = chunks.remainder();
        for l4 in chunks {
            let t0 = self.cold[l4[0] as usize].tight_aabb;
            let t1 = self.cold[l4[1] as usize].tight_aabb;
            let t2 = self.cold[l4[2] as usize].tight_aabb;
            let t3 = self.cold[l4[3] as usize].tight_aabb;
            let pkt = crate::simd::AabbPacket4::from_mins_maxs(
                [t0.min, t1.min, t2.min, t3.min],
                [t0.max, t1.max, t2.max, t3.max],
            );
            let root_mask = pkt.intersects_node(root_node.min, root_node.max);
            if root_mask == 0 {
                continue;
            }
            let u_ids = [
                self.cold[l4[0] as usize].user_index,
                self.cold[l4[1] as usize].user_index,
                self.cold[l4[2] as usize].user_index,
                self.cold[l4[3] as usize].user_index,
            ];
            let mut sp = 1usize;
            pstack[0] = (self.root, root_mask);
            while sp > 0 || !poverflow.is_empty() {
                let (idx, mask) = if let Some(v) = poverflow.pop() {
                    v
                } else {
                    sp -= 1;
                    pstack[sp]
                };
                let node = self.hot[idx as usize];
                if node.is_leaf() {
                    let other_tight = self.cold[idx as usize].tight_aabb;
                    let other_user = self.cold[idx as usize].user_index;
                    let mut m = mask & pkt.intersects_node(other_tight.min, other_tight.max);
                    while m != 0 {
                        let lane = m.trailing_zeros() as usize;
                        m &= m - 1;
                        if idx > l4[lane] {
                            let a_user = u_ids[lane];
                            out.push(if a_user < other_user {
                                (a_user, other_user)
                            } else {
                                (other_user, a_user)
                            });
                        }
                    }
                } else {
                    let right = node.right;
                    let left = node.left;
                    let rn = self.hot[right as usize];
                    let r_mask = mask & pkt.intersects_node(rn.min, rn.max);
                    if r_mask != 0 {
                        if sp < pstack.len() {
                            pstack[sp] = (right, r_mask);
                            sp += 1;
                        } else {
                            poverflow.push((right, r_mask));
                        }
                    }
                    let ln = self.hot[left as usize];
                    let l_mask = mask & pkt.intersects_node(ln.min, ln.max);
                    if l_mask != 0 {
                        if sp < pstack.len() {
                            pstack[sp] = (left, l_mask);
                            sp += 1;
                        } else {
                            poverflow.push((left, l_mask));
                        }
                    }
                }
            }
        }
        let mut stack = [0u32; 128];
        let mut overflow: Vec<u32> = Vec::new();
        for &leaf in rem {
            let a_cold = self.cold[leaf as usize];
            if !crate::simd::aabb_intersects_single(
                root_node.min,
                root_node.max,
                a_cold.tight_aabb.min,
                a_cold.tight_aabb.max,
            ) {
                continue;
            }
            let mut sp = 1usize;
            stack[0] = self.root;
            while sp > 0 || !overflow.is_empty() {
                let idx = if let Some(v) = overflow.pop() {
                    v
                } else {
                    sp -= 1;
                    stack[sp]
                };
                let node = self.hot[idx as usize];
                if node.is_leaf() {
                    if idx > leaf {
                        let c = self.cold[idx as usize];
                        if a_cold.tight_aabb.intersects(&c.tight_aabb) {
                            out.push(if a_cold.user_index < c.user_index {
                                (a_cold.user_index, c.user_index)
                            } else {
                                (c.user_index, a_cold.user_index)
                            });
                        }
                    }
                } else {
                    let right = node.right;
                    let left = node.left;
                    let rn = self.hot[right as usize];
                    if crate::simd::aabb_intersects_single(rn.min, rn.max, a_cold.tight_aabb.min, a_cold.tight_aabb.max) {
                        if sp < stack.len() {
                            stack[sp] = right;
                            sp += 1;
                        } else {
                            overflow.push(right);
                        }
                    }
                    let ln = self.hot[left as usize];
                    if crate::simd::aabb_intersects_single(ln.min, ln.max, a_cold.tight_aabb.min, a_cold.tight_aabb.max) {
                        if sp < stack.len() {
                            stack[sp] = left;
                            sp += 1;
                        } else {
                            overflow.push(left);
                        }
                    }
                }
            }
        }
        out.sort_unstable();
        out.dedup();
    }

    pub fn query_aabb(&self, aabb: Aabb, out: &mut Vec<usize>) {
        out.clear();
        if self.root == NO_PROXY || self.leaf_count == 0 {
            return;
        }
        let root_node = self.hot[self.root as usize];
        if !crate::simd::aabb_intersects_single(root_node.min, root_node.max, aabb.min, aabb.max) {
            return;
        }
        let mut stack = [0u32; 128];
        let mut overflow: Vec<u32> = Vec::new();
        let mut sp = 1usize;
        stack[0] = self.root;
        while sp > 0 || !overflow.is_empty() {
            let idx = if let Some(v) = overflow.pop() {
                v
            } else {
                sp -= 1;
                stack[sp]
            };
            let node = self.hot[idx as usize];
            if node.is_leaf() {
                let c = self.cold[idx as usize];
                if c.tight_aabb.intersects(&aabb) {
                    out.push(c.user_index);
                }
            } else {
                let right = node.right;
                let left = node.left;
                let rn = self.hot[right as usize];
                if crate::simd::aabb_intersects_single(rn.min, rn.max, aabb.min, aabb.max) {
                    if sp < stack.len() {
                        stack[sp] = right;
                        sp += 1;
                    } else {
                        overflow.push(right);
                    }
                }
                let ln = self.hot[left as usize];
                if crate::simd::aabb_intersects_single(ln.min, ln.max, aabb.min, aabb.max) {
                    if sp < stack.len() {
                        stack[sp] = left;
                        sp += 1;
                    } else {
                        overflow.push(left);
                    }
                }
            }
        }
        out.sort_unstable();
        out.dedup();
    }

    pub fn raycast(&self, origin: [f32; 3], inv_dir: [f32; 3], max_t: f32, out: &mut Vec<usize>) {
        out.clear();
        if self.root == NO_PROXY || self.leaf_count == 0 || max_t < 0.0 {
            return;
        }
        if self.hot[self.root as usize].aabb().ray_hit(origin, inv_dir, max_t).is_none() {
            return;
        }
        let mut stack = [0u32; 128];
        let mut overflow: Vec<u32> = Vec::new();
        let mut sp = 1usize;
        stack[0] = self.root;
        while sp > 0 || !overflow.is_empty() {
            let idx = if let Some(v) = overflow.pop() {
                v
            } else {
                sp -= 1;
                stack[sp]
            };
            let node = self.hot[idx as usize];
            if node.is_leaf() {
                let c = self.cold[idx as usize];
                if c.tight_aabb.ray_hit(origin, inv_dir, max_t).is_some() {
                    out.push(c.user_index);
                }
            } else {
                let right = node.right;
                let left = node.left;
                if self.hot[right as usize].aabb().ray_hit(origin, inv_dir, max_t).is_some() {
                    if sp < stack.len() {
                        stack[sp] = right;
                        sp += 1;
                    } else {
                        overflow.push(right);
                    }
                }
                if self.hot[left as usize].aabb().ray_hit(origin, inv_dir, max_t).is_some() {
                    if sp < stack.len() {
                        stack[sp] = left;
                        sp += 1;
                    } else {
                        overflow.push(left);
                    }
                }
            }
        }
        out.sort_unstable();
        out.dedup();
    }
}

/// Combined broadphase owning an incremental `DynamicBvh` (primary broadphase for active pair queries,
/// O(log N) AABB queries, and unbounded raycasts with zero cost for sleeping bodies, #1496) alongside
/// `SpatialHash` (retained for legacy batch callers and parity benchmarks).
#[derive(Default)]
pub struct Broadphase {
    pub hash: SpatialHash,
    pub bvh: DynamicBvh,
    bvh_ready: bool,
    /// Whether the hash has been filled by itself since the tree was (`clear_hash_only`): the tree then holds what
    /// was there before, and `rebuild` fills it again from the hash first.
    bvh_behind: bool,
}

impl Broadphase {
    pub fn new() -> Self {
        Self::default()
    }

    #[inline]
    pub fn len(&self) -> usize {
        if self.bvh_behind {
            self.hash.len()
        } else {
            self.bvh.len()
        }
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn clear(&mut self) {
        self.hash.clear();
        self.bvh.clear();
        self.bvh_ready = true;
        self.bvh_behind = false;
    }

    pub fn insert(&mut self, index: usize, aabb: Aabb) {
        self.hash.insert(index, aabb);
        self.bvh.insert(index, aabb);
        self.bvh_ready = true;
        self.bvh_behind = false;
    }

    /// Populates only the spatial hash (legacy batch path).
    pub fn clear_hash_only(&mut self) {
        self.hash.clear();
        self.bvh_ready = false;
        self.bvh_behind = true;
    }

    /// Puts one into the hash alone. The tree is behind from then on, as after `clear_hash_only`: rays are answered
    /// from the hash until `rebuild` has filled the tree from it again.
    #[inline]
    pub fn insert_hash_only(&mut self, index: usize, aabb: Aabb) {
        self.hash.insert(index, aabb);
        self.bvh_ready = false;
        self.bvh_behind = true;
    }

    #[inline]
    pub fn rebuild_hash(&mut self) {
        self.hash.rebuild();
    }

    /// Rebuilds the BVH from the hash if `clear_hash_only`/`insert_hash_only` was used; otherwise
    /// the incremental `DynamicBvh` is already current.
    pub fn rebuild(&mut self) {
        if self.bvh_behind {
            self.hash.rebuild();
            self.bvh.clear();
            for item in &self.hash.items {
                self.bvh.insert(item.index, item.aabb);
            }
            self.bvh_behind = false;
        }
        self.bvh_ready = true;
    }

    #[inline]
    pub fn query_pairs(&self, out: &mut Vec<(usize, usize)>) {
        if self.bvh_behind {
            self.hash.query_pairs(out);
        } else {
            self.bvh.query_pairs(out);
        }
    }

    #[inline]
    pub fn query_aabb(&self, aabb: Aabb, out: &mut Vec<usize>) {
        if self.bvh_behind {
            self.hash.query_aabb(aabb, out);
        } else {
            self.bvh.query_aabb(aabb, out);
        }
    }

    #[inline]
    pub fn raycast(&self, origin: [f32; 3], inv_dir: [f32; 3], max_t: f32, out: &mut Vec<usize>) {
        if self.bvh_ready && !self.bvh_behind {
            self.bvh.raycast(origin, inv_dir, max_t, out);
        } else {
            self.hash.raycast(origin, inv_dir, max_t, out);
        }
    }
}

/// Connected component of bodies in contact.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Island {
    pub members: Vec<usize>,
}

/// Union-Find (disjoint-set) solver with path compression and union by rank.
///
/// Reuses all internal buffers across steps so building islands performs zero allocations once warm.
#[derive(Default)]
pub struct IslandSolver {
    parent: Vec<usize>,
    rank: Vec<u8>,
    root_slot: Vec<usize>,
    islands: Vec<Island>,
    count: usize,
}

impl IslandSolver {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self, n: usize) {
        self.parent.clear();
        self.parent.extend(0..n);
        self.rank.clear();
        self.rank.resize(n, 0);
        self.count = 0;
    }

    #[inline]
    pub fn find(&mut self, x: usize) -> usize {
        let mut root = x;
        while self.parent[root] != root {
            root = self.parent[root];
        }
        let mut cur = x;
        while self.parent[cur] != root {
            let next = self.parent[cur];
            self.parent[cur] = root;
            cur = next;
        }
        root
    }

    #[inline]
    pub fn union(&mut self, a: usize, b: usize) {
        if a >= self.parent.len() || b >= self.parent.len() {
            return;
        }
        let ra = self.find(a);
        let rb = self.find(b);
        if ra == rb {
            return;
        }
        if self.rank[ra] < self.rank[rb] {
            self.parent[ra] = rb;
        } else if self.rank[ra] > self.rank[rb] {
            self.parent[rb] = ra;
        } else if ra < rb {
            self.parent[rb] = ra;
            self.rank[ra] = self.rank[ra].saturating_add(1);
        } else {
            self.parent[ra] = rb;
            self.rank[rb] = self.rank[rb].saturating_add(1);
        }
    }

    /// Groups indices `0..n` into deterministic connected islands.
    pub fn build_islands(&mut self, n: usize) -> &[Island] {
        let n = n.min(self.parent.len());
        self.root_slot.clear();
        self.root_slot.resize(n, usize::MAX);
        self.count = 0;
        for i in 0..n {
            let r = self.find(i);
            let slot = if self.root_slot[r] == usize::MAX {
                let s = self.count;
                self.count += 1;
                if s >= self.islands.len() {
                    self.islands.push(Island::default());
                } else {
                    self.islands[s].members.clear();
                }
                self.root_slot[r] = s;
                s
            } else {
                self.root_slot[r]
            };
            self.islands[slot].members.push(i);
        }
        &self.islands[..self.count]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic xorshift32 PRNG for reproducible tests without external crates.
    struct Rng(u32);
    impl Rng {
        fn next_u32(&mut self) -> u32 {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            self.0 = x;
            x
        }
        fn f32(&mut self, lo: f32, hi: f32) -> f32 {
            let t = (self.next_u32() as f64 / u32::MAX as f64) as f32;
            lo + t * (hi - lo)
        }
    }

    fn random_aabbs(count: usize, seed: u32, spread: f32) -> Vec<Aabb> {
        let mut rng = Rng(seed);
        (0..count)
            .map(|i| {
                let c = [rng.f32(-spread, spread), rng.f32(0.0, spread), rng.f32(-spread, spread)];
                // Include a mix of small, medium, and occasional giant (> 64 cells) boxes.
                let half = if i % 40 == 0 {
                    [rng.f32(35.0, 50.0), rng.f32(35.0, 50.0), rng.f32(35.0, 50.0)]
                } else {
                    [rng.f32(2.0, 14.0), rng.f32(2.0, 14.0), rng.f32(2.0, 14.0)]
                };
                Aabb::new(
                    [c[0] - half[0], c[1] - half[1], c[2] - half[2]],
                    [c[0] + half[0], c[1] + half[1], c[2] + half[2]],
                )
            })
            .collect()
    }

    #[test]
    fn broadphase_parity_with_brute_force_200_aabbs() {
        let boxes = random_aabbs(200, 0xA1B2_C3D4, 140.0);
        let mut expected = Vec::new();
        for i in 0..boxes.len() {
            for j in i + 1..boxes.len() {
                if boxes[i].intersects(&boxes[j]) {
                    expected.push((i, j));
                }
            }
        }
        assert!(expected.len() > 20, "test scene must have non-trivial overlaps, got {}", expected.len());

        let mut hash = SpatialHash::new();
        let mut bvh = DynamicBvh::new();
        let mut bp = Broadphase::new();
        for (i, &b) in boxes.iter().enumerate() {
            hash.insert(i, b);
            bvh.insert(i, b);
            bp.insert(i, b);
        }
        hash.rebuild();
        bvh.rebuild();
        bp.rebuild();

        let (mut hash_pairs, mut bvh_pairs, mut bp_pairs) = (Vec::new(), Vec::new(), Vec::new());
        hash.query_pairs(&mut hash_pairs);
        bvh.query_pairs(&mut bvh_pairs);
        bp.query_pairs(&mut bp_pairs);

        assert_eq!(hash_pairs, expected, "SpatialHash pairs must match brute-force O(N^2)");
        assert_eq!(bvh_pairs, expected, "DynamicBvh pairs must match brute-force O(N^2)");
        assert_eq!(bp_pairs, expected, "Broadphase pairs must match brute-force O(N^2)");

        // Also check AABB query parity on several query windows.
        let queries = [
            Aabb::new([-30.0, 0.0, -30.0], [30.0, 40.0, 30.0]),
            Aabb::new([40.0, 20.0, -80.0], [110.0, 90.0, 10.0]),
            Aabb::new([-500.0, -500.0, -500.0], [-450.0, -450.0, -450.0]),
        ];
        let (mut q_hash, mut q_bvh) = (Vec::new(), Vec::new());
        for q in queries {
            let exp: Vec<usize> = boxes
                .iter()
                .enumerate()
                .filter_map(|(i, b)| b.intersects(&q).then_some(i))
                .collect();
            hash.query_aabb(q, &mut q_hash);
            bvh.query_aabb(q, &mut q_bvh);
            assert_eq!(q_hash, exp, "SpatialHash query_aabb mismatch");
            assert_eq!(q_bvh, exp, "DynamicBvh query_aabb mismatch");
        }
    }

    #[test]
    fn broadphase_raycast_hits_intersected_and_skips_missed() {
        let boxes = [
            Aabb::new([10.0, 0.0, -2.0], [14.0, 4.0, 2.0]),   // 0: on +X ray
            Aabb::new([30.0, 1.0, -1.0], [36.0, 5.0, 1.0]),   // 1: on +X ray further out
            Aabb::new([20.0, 10.0, -2.0], [24.0, 14.0, 2.0]), // 2: above ray (missed)
            Aabb::new([-20.0, 0.0, -2.0], [-10.0, 4.0, 2.0]), // 3: behind ray (missed)
            Aabb::new([80.0, 0.0, -2.0], [84.0, 4.0, 2.0]),   // 4: beyond max_t (missed)
            Aabb::new([-1.0, 0.0, -1.0], [1.0, 4.0, 1.0]),    // 5: encloses origin (hit at t=0)
        ];

        let mut bp = Broadphase::new();
        for (i, &b) in boxes.iter().enumerate() {
            bp.insert(i, b);
        }
        bp.rebuild();

        let origin = [0.0, 2.0, 0.0];
        let dir = [1.0f32, 0.0, 0.0];
        let inv_dir = [1.0 / dir[0], 1.0 / dir[1], 1.0 / dir[2]];
        let max_t = 50.0;

        let mut bvh_hits = Vec::new();
        let mut hash_hits = Vec::new();
        bp.raycast(origin, inv_dir, max_t, &mut bvh_hits);
        bp.hash.raycast(origin, inv_dir, max_t, &mut hash_hits);

        assert_eq!(bvh_hits, vec![0, 1, 5], "BVH raycast must hit only intersected boxes within max_t");
        assert_eq!(hash_hits, vec![0, 1, 5], "SpatialHash raycast must match BVH raycast");

        // Diagonal ray test against 120 random AABBs verifying exact parity with brute-force.
        let rand_boxes = random_aabbs(120, 0x55AA_1234, 120.0);
        bp.clear();
        for (i, &b) in rand_boxes.iter().enumerate() {
            bp.insert(i, b);
        }
        bp.rebuild();
        let orig = [-120.0, 10.0, -120.0];
        let d = [0.6f32, 0.2, 0.7745967];
        let inv = [1.0 / d[0], 1.0 / d[1], 1.0 / d[2]];
        let expected: Vec<usize> = rand_boxes
            .iter()
            .enumerate()
            .filter_map(|(i, b)| b.ray_hit(orig, inv, 300.0).is_some().then_some(i))
            .collect();
        bp.raycast(orig, inv, 300.0, &mut bvh_hits);
        bp.hash.raycast(orig, inv, 300.0, &mut hash_hits);
        assert_eq!(bvh_hits, expected);
        assert_eq!(hash_hits, expected);
    }

    #[test]
    fn island_solver_groups_connected_components_deterministically() {
        let mut solver = IslandSolver::new();
        solver.reset(6);
        solver.union(0, 1);
        solver.union(1, 2);
        solver.union(3, 5);
        let islands = solver.build_islands(6);
        assert_eq!(islands.len(), 3);
        assert_eq!(islands[0].members, vec![0, 1, 2]);
        assert_eq!(islands[1].members, vec![3, 5]);
        assert_eq!(islands[2].members, vec![4]);
    }

    #[test]
    fn broadphase_1000_bodies_query_pairs_under_1ms() {
        // 1,000 realistic debris bodies in a demolition zone (32 m x 8 m x 32 m = 320 x 80 x 320 cells)
        // with hundreds of overlapping pairs plus occasional giant structural chunks.
        let mut rng = Rng(0xDEAD_BEEF);
        let boxes: Vec<Aabb> = (0..1000)
            .map(|i| {
                let c = [rng.f32(0.0, 320.0), rng.f32(0.0, 80.0), rng.f32(0.0, 320.0)];
                let half = if i % 100 == 0 {
                    [rng.f32(34.0, 42.0), rng.f32(34.0, 42.0), rng.f32(34.0, 42.0)]
                } else {
                    [rng.f32(3.0, 12.0), rng.f32(3.0, 12.0), rng.f32(3.0, 12.0)]
                };
                Aabb::new(
                    [c[0] - half[0], c[1] - half[1], c[2] - half[2]],
                    [c[0] + half[0], c[1] + half[1], c[2] + half[2]],
                )
            })
            .collect();

        let mut hash = SpatialHash::new();
        let mut pairs = Vec::with_capacity(2048);
        // Warm up allocations.
        for (i, &b) in boxes.iter().enumerate() {
            hash.insert(i, b);
        }
        hash.rebuild();
        hash.query_pairs(&mut pairs);
        assert!(pairs.len() > 200, "benchmark scene must exercise dense overlaps, got {}", pairs.len());

        // Measure 50 iterations of clear + insert + rebuild + query_pairs.
        let iters = 50u32;
        let t0 = std::time::Instant::now();
        for _ in 0..iters {
            hash.clear();
            for (i, &b) in boxes.iter().enumerate() {
                hash.insert(i, b);
            }
            hash.rebuild();
            hash.query_pairs(&mut pairs);
        }
        let avg_ms = t0.elapsed().as_secs_f64() * 1000.0 / iters as f64;
        eprintln!("broadphase 1000 bodies avg: {avg_ms:.3} ms ({} overlapping pairs)", pairs.len());
        #[cfg(not(debug_assertions))]
        assert!(avg_ms < 1.0, "1,000-body broadphase query_pairs took {avg_ms:.3} ms (>= 1.0 ms budget)");
    }

    /// The hash filled by itself (`clear_hash_only`, as a step does) and then `rebuild`: rays are answered from where
    /// things are, not from what the tree held before (#335).
    #[test]
    fn a_tree_built_after_the_hash_was_filled_alone_holds_what_the_hash_does() {
        let mut bp = Broadphase::new();
        bp.insert(0, Aabb::new([0.0, 0.0, 0.0], [2.0, 2.0, 2.0]));
        bp.rebuild();
        // It has moved a long way; only the hash is told.
        bp.clear_hash_only();
        bp.insert_hash_only(0, Aabb::new([100.0, 0.0, 0.0], [102.0, 2.0, 2.0]));
        bp.rebuild_hash();
        bp.rebuild();
        let mut hits = Vec::new();
        let down = [f32::INFINITY, -1.0, f32::INFINITY];
        bp.raycast([101.0, 10.0, 1.0], down, 20.0, &mut hits);
        assert_eq!(hits, vec![0], "a ray down onto where it is finds it");
        bp.raycast([1.0, 10.0, 1.0], down, 20.0, &mut hits);
        assert!(hits.is_empty(), "and one down onto where it was finds nothing: {hits:?}");
    }

    /// One put into the hash alone, with nothing cleared first (`insert_hash_only` by itself), is found by a ray at
    /// once and after `rebuild`. Only `clear_hash_only` said the tree was behind: the ray was answered from the tree
    /// as it had been, and `rebuild` built it again from what it held, without the newcomer (#354's review).
    #[test]
    fn what_is_put_into_the_hash_alone_is_found_by_a_ray_before_and_after_the_tree_is_built() {
        let mut bp = Broadphase::new();
        bp.insert(0, Aabb::new([0.0, 0.0, 0.0], [2.0, 2.0, 2.0]));
        bp.rebuild();
        bp.insert_hash_only(1, Aabb::new([100.0, 0.0, 0.0], [102.0, 2.0, 2.0]));
        bp.rebuild_hash();
        let mut hits = Vec::new();
        let down = [f32::INFINITY, -1.0, f32::INFINITY];
        bp.raycast([101.0, 10.0, 1.0], down, 20.0, &mut hits);
        assert_eq!(hits, vec![1], "a ray down onto the newcomer finds it before the tree is built again");
        bp.rebuild();
        bp.raycast([101.0, 10.0, 1.0], down, 20.0, &mut hits);
        assert_eq!(hits, vec![1], "and after");
        bp.raycast([1.0, 10.0, 1.0], down, 20.0, &mut hits);
        assert_eq!(hits, vec![0], "and the one that was there is there yet");
    }

    /// Regression (#1496 review): `move_proxy` must reinsert when a sudden velocity jump pushes the
    /// current-step swept displacement outside the old fat AABB, so head-on fast slabs never miss each other.
    #[test]
    fn move_proxy_expands_fat_box_on_sudden_head_on_acceleration() {
        let mut bvh = DynamicBvh::new();
        let a = Aabb::new([0.0, 0.0, 0.0], [1.0, 4.0, 4.0]);
        let b = Aabb::new([6.5, 0.0, 0.0], [7.5, 4.0, 4.0]); // 5.5 cells apart
        let pa = bvh.create_proxy(0, 1, a, [0.0; 3]);
        let pb = bvh.create_proxy(1, 2, b, [0.0; 3]);
        // Both suddenly accelerate head-on at 480 cells/s (4.0 cells/step at 120 Hz -> 8 cells closing).
        let moved_a = bvh.move_proxy(pa, a, [4.0, 0.0, 0.0]);
        let moved_b = bvh.move_proxy(pb, b, [-4.0, 0.0, 0.0]);
        assert!(moved_a && moved_b, "sudden head-on displacement must expand fat boxes");
        let queries = vec![
            (0usize, a.fat(0.15, [4.0, 0.0, 0.0], 1.0, 24.0)),
            (1usize, b.fat(0.15, [-4.0, 0.0, 0.0], 1.0, 24.0)),
        ];
        let mut pairs = Vec::new();
        bvh.query_active_pairs(&queries, &mut pairs);
        assert_eq!(pairs, vec![(0, 1)], "head-on fast slabs must be paired by incremental BVH");
    }

    /// Deterministic parity (#1496): 4-wide SIMD128 packet `DynamicBvh::query_active_pairs` must match
    /// brute-force O(N^2) fat-AABB overlap pairs identically across 256 mixed static/active boxes.
    #[test]
    fn simd_packet_query_active_pairs_matches_scalar_brute_force() {
        let boxes = random_aabbs(256, 0xCAFE_BABE, 160.0);
        let mut bvh = DynamicBvh::new();
        for (i, &b) in boxes.iter().enumerate() {
            let _ = bvh.create_proxy(i, (i + 1) as u32, b, [0.0; 3]);
        }
        // Query a non-multiple-of-4 subset (131 active bodies) to exercise both 4-wide packets and tail.
        let queries: Vec<(usize, Aabb)> = (0..131)
            .map(|i| {
                let idx = i * 2 % boxes.len();
                (idx, boxes[idx].expand(0.5))
            })
            .collect();
        let mut got = Vec::new();
        bvh.query_active_pairs(&queries, &mut got);

        let mut expected = Vec::new();
        for &(qi, qaabb) in &queries {
            for (j, _) in boxes.iter().enumerate() {
                if qi == j {
                    continue;
                }
                let node_aabb = bvh.hot[bvh.leaves[j] as usize].aabb();
                if qaabb.min[0] <= node_aabb.max[0]
                    && qaabb.max[0] >= node_aabb.min[0]
                    && qaabb.min[1] <= node_aabb.max[1]
                    && qaabb.max[1] >= node_aabb.min[1]
                    && qaabb.min[2] <= node_aabb.max[2]
                    && qaabb.max[2] >= node_aabb.min[2]
                {
                    expected.push(if qi < j { (qi, j) } else { (j, qi) });
                }
            }
        }
        expected.sort_unstable();
        expected.dedup();
        assert!(expected.len() > 40, "must test substantial active overlaps, got {}", expected.len());
        assert_eq!(got, expected, "4-wide SIMD packet query_active_pairs must match scalar brute-force");
    }

    /// Regression (#1496): a corrupted NaN leaf must never poison the BVH root via `Aabb::union` or
    /// hide valid overlapping pairs from `query_active_pairs` / `query_aabb`.
    #[test]
    fn nan_leaf_aabb_never_poisons_bvh_root_or_hides_valid_pairs() {
        let valid_a = Aabb::new([0.0, 0.0, 0.0], [2.0, 2.0, 2.0]);
        let valid_b = Aabb::new([1.0, 1.0, 1.0], [3.0, 3.0, 3.0]);
        let nan_box = Aabb::new([f32::NAN; 3], [f32::NAN; 3]);
        // `Aabb::union` must drop NaN symmetrically regardless of operand order.
        let u_lr = nan_box.union(&valid_a);
        let u_rl = valid_a.union(&nan_box);
        assert_eq!(u_lr.min, valid_a.min);
        assert_eq!(u_lr.max, valid_a.max);
        assert_eq!(u_rl.min, valid_a.min);
        assert_eq!(u_rl.max, valid_a.max);

        let mut bvh = DynamicBvh::new();
        let _ = bvh.create_proxy(0, 1, nan_box, [0.0; 3]);
        let _ = bvh.create_proxy(1, 2, valid_a, [0.0; 3]);
        let _ = bvh.create_proxy(2, 3, valid_b, [0.0; 3]);
        let queries = vec![(0, nan_box), (1, valid_a), (2, valid_b)];
        let mut pairs = Vec::new();
        bvh.query_active_pairs(&queries, &mut pairs);
        assert_eq!(pairs, vec![(1, 2)], "NaN leaf must not suppress valid pair (1, 2)");
        let mut hits = Vec::new();
        bvh.query_aabb(valid_a, &mut hits);
        hits.sort_unstable();
        assert_eq!(hits, vec![1, 2], "NaN leaf must not break query_aabb");
    }
}

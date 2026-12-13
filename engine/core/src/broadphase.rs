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
        self.min[0] <= other.max[0]
            && self.max[0] >= other.min[0]
            && self.min[1] <= other.max[1]
            && self.max[1] >= other.min[1]
            && self.min[2] <= other.max[2]
            && self.max[2] >= other.min[2]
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
        Aabb {
            min: [
                self.min[0].min(other.min[0]),
                self.min[1].min(other.min[1]),
                self.min[2].min(other.min[2]),
            ],
            max: [
                self.max[0].max(other.max[0]),
                self.max[1].max(other.max[1]),
                self.max[2].max(other.max[2]),
            ],
        }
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
        self.min[0] <= other.min[0]
            && self.min[1] <= other.min[1]
            && self.min[2] <= other.min[2]
            && self.max[0] >= other.max[0]
            && self.max[1] >= other.max[1]
            && self.max[2] >= other.max[2]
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
#[derive(Clone, Copy, Debug)]
struct BvhNode {
    /// Fat AABB for leaves (with margin & motion prediction); union of children for internals.
    aabb: Aabb,
    /// Exact tight AABB for leaves (used by exact `query_aabb`, `raycast`, and batch `query_pairs`).
    tight_aabb: Aabb,
    /// Parent node index, or next free node index when `height < 0`.
    parent: u32,
    left: u32,
    right: u32,
    /// `0` for a live leaf, `> 0` for a live internal node, `-1` for a freed slot.
    height: i32,
    /// Current body index in `Bodies::list` (leaves only).
    user_index: usize,
    /// Stable body ID for sync validation (leaves only).
    body_id: u32,
}

impl BvhNode {
    #[inline]
    fn is_leaf(&self) -> bool {
        self.left == NO_PROXY
    }
}

pub struct DynamicBvh {
    nodes: Vec<BvhNode>,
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
            nodes: Vec::new(),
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
        self.nodes.clear();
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
            self.free_list = self.nodes[idx as usize].parent;
            self.nodes[idx as usize].parent = NO_PROXY;
            self.nodes[idx as usize].left = NO_PROXY;
            self.nodes[idx as usize].right = NO_PROXY;
            self.nodes[idx as usize].height = 0;
            idx
        } else {
            let idx = self.nodes.len() as u32;
            let zero = Aabb::new([0.0; 3], [0.0; 3]);
            self.nodes.push(BvhNode {
                aabb: zero,
                tight_aabb: zero,
                parent: NO_PROXY,
                left: NO_PROXY,
                right: NO_PROXY,
                height: 0,
                user_index: 0,
                body_id: 0,
            });
            self.leaf_pos.push(NO_PROXY);
            idx
        }
    }

    fn free_node(&mut self, idx: u32) {
        let n = &mut self.nodes[idx as usize];
        n.parent = self.free_list;
        n.left = NO_PROXY;
        n.right = NO_PROXY;
        n.height = -1;
        n.body_id = 0;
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
        let node = &mut self.nodes[proxy as usize];
        node.aabb = fat;
        node.tight_aabb = tight_aabb;
        node.user_index = user_index;
        node.body_id = body_id;
        node.height = 0;
        node.left = NO_PROXY;
        node.right = NO_PROXY;
        node.parent = NO_PROXY;

        let slot = self.leaves.len() as u32;
        self.leaves.push(proxy);
        self.leaf_pos[proxy as usize] = slot;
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
        let node = &mut self.nodes[proxy as usize];
        node.tight_aabb = tight_aabb;
        let required = tight_aabb.fat(0.0, displacement, 1.0, BVH_MAX_PREDICT);
        let fat = tight_aabb.fat(BVH_FAT_MARGIN, displacement, BVH_DISP_PREDICT, BVH_MAX_PREDICT);
        // Fast O(1) path: stay in place only while BOTH current tight bounds AND this step's swept
        // displacement remain inside the stored fat box (without excess bloat), so sudden velocity
        // jumps or reversals immediately expand the leaf AABB for head-on swept CCD (#1496).
        if node.aabb.contains(&required) {
            let huge = fat.expand(BVH_FAT_MARGIN * 3.0);
            if huge.contains(&node.aabb) {
                return false;
            }
        }
        self.remove_leaf(proxy);
        self.nodes[proxy as usize].aabb = fat;
        self.insert_leaf(proxy);
        self.stats.leaf_reinsertions += 1;
        true
    }

    #[inline]
    pub fn is_live_leaf(&self, proxy: u32) -> bool {
        (proxy as usize) < self.nodes.len() && self.nodes[proxy as usize].height == 0 && self.nodes[proxy as usize].is_leaf()
    }

    #[inline]
    pub fn leaf_body_id(&self, proxy: u32) -> Option<u32> {
        self.is_live_leaf(proxy).then(|| self.nodes[proxy as usize].body_id)
    }

    #[inline]
    pub fn leaf_tight_aabb(&self, proxy: u32) -> Option<Aabb> {
        self.is_live_leaf(proxy).then(|| self.nodes[proxy as usize].tight_aabb)
    }

    #[inline]
    pub fn update_user_index(&mut self, proxy: u32, user_index: usize) {
        if self.is_live_leaf(proxy) {
            self.nodes[proxy as usize].user_index = user_index;
        }
    }

    /// Shifts every live node in-place along X and Z (used by `Bodies::recentre_on` without rebuilding).
    pub fn shift_xz(&mut self, dx: f32, dz: f32) {
        if dx == 0.0 && dz == 0.0 {
            return;
        }
        for node in &mut self.nodes {
            if node.height >= 0 {
                node.aabb.shift_xz(dx, dz);
                if node.is_leaf() {
                    node.tight_aabb.shift_xz(dx, dz);
                }
            }
        }
    }

    fn insert_leaf(&mut self, leaf: u32) {
        if self.root == NO_PROXY {
            self.root = leaf;
            self.nodes[leaf as usize].parent = NO_PROXY;
            return;
        }
        let leaf_aabb = self.nodes[leaf as usize].aabb;
        // Greedy SAH best-sibling search.
        let mut index = self.root;
        while !self.nodes[index as usize].is_leaf() {
            let n = self.nodes[index as usize];
            let area = n.aabb.surface_area();
            let combined_area = n.aabb.union(&leaf_aabb).surface_area();
            let cost = 2.0 * combined_area;
            let inheritance_cost = 2.0 * (combined_area - area);

            let left = n.left;
            let right = n.right;
            let cost_left = {
                let ln = &self.nodes[left as usize];
                let a = leaf_aabb.union(&ln.aabb).surface_area();
                if ln.is_leaf() {
                    a + inheritance_cost
                } else {
                    (a - ln.aabb.surface_area()) + inheritance_cost
                }
            };
            let cost_right = {
                let rn = &self.nodes[right as usize];
                let a = leaf_aabb.union(&rn.aabb).surface_area();
                if rn.is_leaf() {
                    a + inheritance_cost
                } else {
                    (a - rn.aabb.surface_area()) + inheritance_cost
                }
            };

            if cost < cost_left && cost < cost_right {
                break;
            }
            index = if cost_left < cost_right { left } else { right };
        }

        let sibling = index;
        let old_parent = self.nodes[sibling as usize].parent;
        let new_parent = self.alloc_node();
        self.nodes[new_parent as usize].parent = old_parent;
        self.nodes[new_parent as usize].aabb = leaf_aabb.union(&self.nodes[sibling as usize].aabb);
        self.nodes[new_parent as usize].height = self.nodes[sibling as usize].height + 1;
        self.nodes[new_parent as usize].left = sibling;
        self.nodes[new_parent as usize].right = leaf;
        self.nodes[sibling as usize].parent = new_parent;
        self.nodes[leaf as usize].parent = new_parent;

        if old_parent != NO_PROXY {
            if self.nodes[old_parent as usize].left == sibling {
                self.nodes[old_parent as usize].left = new_parent;
            } else {
                self.nodes[old_parent as usize].right = new_parent;
            }
        } else {
            self.root = new_parent;
        }

        self.refit_ancestors(self.nodes[leaf as usize].parent);
    }

    fn remove_leaf(&mut self, leaf: u32) {
        if leaf == self.root {
            self.root = NO_PROXY;
            return;
        }
        let parent = self.nodes[leaf as usize].parent;
        let grand_parent = self.nodes[parent as usize].parent;
        let sibling = if self.nodes[parent as usize].left == leaf {
            self.nodes[parent as usize].right
        } else {
            self.nodes[parent as usize].left
        };

        if grand_parent != NO_PROXY {
            if self.nodes[grand_parent as usize].left == parent {
                self.nodes[grand_parent as usize].left = sibling;
            } else {
                self.nodes[grand_parent as usize].right = sibling;
            }
            self.nodes[sibling as usize].parent = grand_parent;
            self.free_node(parent);
            self.refit_ancestors(grand_parent);
        } else {
            self.root = sibling;
            self.nodes[sibling as usize].parent = NO_PROXY;
            self.free_node(parent);
        }
        self.nodes[leaf as usize].parent = NO_PROXY;
    }

    fn refit_ancestors(&mut self, mut index: u32) {
        while index != NO_PROXY {
            index = self.balance(index);
            let left = self.nodes[index as usize].left;
            let right = self.nodes[index as usize].right;
            self.nodes[index as usize].height =
                1 + self.nodes[left as usize].height.max(self.nodes[right as usize].height);
            self.nodes[index as usize].aabb =
                self.nodes[left as usize].aabb.union(&self.nodes[right as usize].aabb);
            index = self.nodes[index as usize].parent;
        }
    }

    /// Performs an AVL-style left or right rotation if `i_a` is height-imbalanced by > 1.
    fn balance(&mut self, i_a: u32) -> u32 {
        let a = self.nodes[i_a as usize];
        if a.is_leaf() || a.height < 2 {
            return i_a;
        }
        let i_b = a.left;
        let i_c = a.right;
        let b = self.nodes[i_b as usize];
        let c = self.nodes[i_c as usize];
        let balance = c.height - b.height;

        if balance > 1 {
            // Rotate C up.
            let i_f = c.left;
            let i_g = c.right;
            let f = self.nodes[i_f as usize];
            let g = self.nodes[i_g as usize];

            self.nodes[i_c as usize].left = i_a;
            self.nodes[i_c as usize].parent = a.parent;
            self.nodes[i_a as usize].parent = i_c;

            if a.parent != NO_PROXY {
                if self.nodes[a.parent as usize].left == i_a {
                    self.nodes[a.parent as usize].left = i_c;
                } else {
                    self.nodes[a.parent as usize].right = i_c;
                }
            } else {
                self.root = i_c;
            }

            if f.height > g.height {
                self.nodes[i_c as usize].right = i_f;
                self.nodes[i_a as usize].right = i_g;
                self.nodes[i_g as usize].parent = i_a;
                self.nodes[i_a as usize].aabb = b.aabb.union(&g.aabb);
                self.nodes[i_c as usize].aabb = self.nodes[i_a as usize].aabb.union(&f.aabb);
                self.nodes[i_a as usize].height = 1 + b.height.max(g.height);
                self.nodes[i_c as usize].height = 1 + self.nodes[i_a as usize].height.max(f.height);
            } else {
                self.nodes[i_c as usize].right = i_g;
                self.nodes[i_a as usize].right = i_f;
                self.nodes[i_f as usize].parent = i_a;
                self.nodes[i_a as usize].aabb = b.aabb.union(&f.aabb);
                self.nodes[i_c as usize].aabb = self.nodes[i_a as usize].aabb.union(&g.aabb);
                self.nodes[i_a as usize].height = 1 + b.height.max(f.height);
                self.nodes[i_c as usize].height = 1 + self.nodes[i_a as usize].height.max(g.height);
            }
            self.stats.tree_rotations += 1;
            return i_c;
        }

        if balance < -1 {
            // Rotate B up.
            let i_d = b.left;
            let i_e = b.right;
            let d = self.nodes[i_d as usize];
            let e = self.nodes[i_e as usize];

            self.nodes[i_b as usize].left = i_a;
            self.nodes[i_b as usize].parent = a.parent;
            self.nodes[i_a as usize].parent = i_b;

            if a.parent != NO_PROXY {
                if self.nodes[a.parent as usize].left == i_a {
                    self.nodes[a.parent as usize].left = i_b;
                } else {
                    self.nodes[a.parent as usize].right = i_b;
                }
            } else {
                self.root = i_b;
            }

            if d.height > e.height {
                self.nodes[i_b as usize].right = i_d;
                self.nodes[i_a as usize].left = i_e;
                self.nodes[i_e as usize].parent = i_a;
                self.nodes[i_a as usize].aabb = c.aabb.union(&e.aabb);
                self.nodes[i_b as usize].aabb = self.nodes[i_a as usize].aabb.union(&d.aabb);
                self.nodes[i_a as usize].height = 1 + c.height.max(e.height);
                self.nodes[i_b as usize].height = 1 + self.nodes[i_a as usize].height.max(d.height);
            } else {
                self.nodes[i_b as usize].right = i_e;
                self.nodes[i_a as usize].left = i_d;
                self.nodes[i_d as usize].parent = i_a;
                self.nodes[i_a as usize].aabb = c.aabb.union(&d.aabb);
                self.nodes[i_b as usize].aabb = self.nodes[i_a as usize].aabb.union(&e.aabb);
                self.nodes[i_a as usize].height = 1 + c.height.max(d.height);
                self.nodes[i_b as usize].height = 1 + self.nodes[i_a as usize].height.max(e.height);
            }
            self.stats.tree_rotations += 1;
            return i_b;
        }

        i_a
    }

    /// Queries overlapping pairs ONLY for the supplied active `(body_index, query_aabb)` entries.
    /// Sleeping bodies never enter `queries` and pay zero broadphase cost; active bodies still find
    /// any sleeping body they overlap so wake cascades trigger immediately (#1496).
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
        let mut stack = [0u32; 128];
        let mut overflow: Vec<u32> = Vec::new();
        for &(body_idx, qaabb) in queries {
            if !self.nodes[self.root as usize].aabb.intersects(&qaabb) {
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
                let node = self.nodes[idx as usize];
                if node.is_leaf() {
                    let other = node.user_index;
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
                    if self.nodes[right as usize].aabb.intersects(&qaabb) {
                        if sp < stack.len() {
                            stack[sp] = right;
                            sp += 1;
                        } else {
                            overflow.push(right);
                        }
                    }
                    if self.nodes[left as usize].aabb.intersects(&qaabb) {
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

    /// Emits all overlapping tight-AABB `(i, j)` pairs (`i < j`), sorted and deduplicated.
    pub fn query_pairs(&self, out: &mut Vec<(usize, usize)>) {
        out.clear();
        if self.root == NO_PROXY || self.leaf_count < 2 {
            return;
        }
        let mut stack = [0u32; 128];
        let mut overflow: Vec<u32> = Vec::new();
        for &leaf in &self.leaves {
            let a = self.nodes[leaf as usize];
            if !self.nodes[self.root as usize].aabb.intersects(&a.tight_aabb) {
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
                let node = self.nodes[idx as usize];
                if node.is_leaf() {
                    if idx > leaf && a.tight_aabb.intersects(&node.tight_aabb) {
                        out.push(if a.user_index < node.user_index {
                            (a.user_index, node.user_index)
                        } else {
                            (node.user_index, a.user_index)
                        });
                    }
                } else {
                    let right = node.right;
                    let left = node.left;
                    if self.nodes[right as usize].aabb.intersects(&a.tight_aabb) {
                        if sp < stack.len() {
                            stack[sp] = right;
                            sp += 1;
                        } else {
                            overflow.push(right);
                        }
                    }
                    if self.nodes[left as usize].aabb.intersects(&a.tight_aabb) {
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
        if !self.nodes[self.root as usize].aabb.intersects(&aabb) {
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
            let node = self.nodes[idx as usize];
            if node.is_leaf() {
                if node.tight_aabb.intersects(&aabb) {
                    out.push(node.user_index);
                }
            } else {
                let right = node.right;
                let left = node.left;
                if self.nodes[right as usize].aabb.intersects(&aabb) {
                    if sp < stack.len() {
                        stack[sp] = right;
                        sp += 1;
                    } else {
                        overflow.push(right);
                    }
                }
                if self.nodes[left as usize].aabb.intersects(&aabb) {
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
        if self.nodes[self.root as usize].aabb.ray_hit(origin, inv_dir, max_t).is_none() {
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
            let node = self.nodes[idx as usize];
            if node.is_leaf() {
                if node.tight_aabb.ray_hit(origin, inv_dir, max_t).is_some() {
                    out.push(node.user_index);
                }
            } else {
                let right = node.right;
                let left = node.left;
                if self.nodes[right as usize].aabb.ray_hit(origin, inv_dir, max_t).is_some() {
                    if sp < stack.len() {
                        stack[sp] = right;
                        sp += 1;
                    } else {
                        overflow.push(right);
                    }
                }
                if self.nodes[left as usize].aabb.ray_hit(origin, inv_dir, max_t).is_some() {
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
}

//! Two-tier spatial hash index over authored landmarks and raw whole-building records (#2580).
//!
//! Replaces O(N) linear walks over city-scale hero lists (up to ~192,000 houses + ~20 authored
//! landmarks) with O(1) point queries and O(nearby) box queries while preserving the exact
//! ascending placement order for overlap resolution, without materializing a `Vec<Hero>` for
//! all whole buildings.

use std::cell::{Cell, RefCell, UnsafeCell};
use std::mem::{MaybeUninit, size_of};
use std::ops::Index;

use super::{Hero, Pack, STATE};
use crate::landmarks;

/// Spatial grid cell size = `512` cells (`51.2 m`): keeps San Francisco's entire spatial index
/// (buckets + CSR entries + per-hero AABBs) around ~6 MiB so phone workers stay under headroom
/// while `aabbs` rejects non-overlapping neighbours in L1/L2 without touching `REGISTRY`.
const CELL_SHIFT: i32 = 9;
/// Heroes wider or deeper than `2048` cells (`204.8 m`, e.g., suspension bridges) stay in `large`
/// so they never flood the fine grid.
const LARGE_SPAN: i32 = 2048;
/// Maximum fine buckets one hero may occupy before being routed to `large` (`4x4` = ~204 m).
const MAX_HERO_CELLS: usize = 16;
/// Hard cap on total CSR fine-grid references (`entries <= 4 MiB`). Past this bound, remaining
/// heroes route to `large` (4 bytes each) so adversarial rules can never cause multi-GiB allocation.
const MAX_TOTAL_CELL_REFS: usize = 1 << 20;
/// Hard cap on open-addressed hash table slots (`buckets <= 16 MiB`, <= 524,288 unique cells).
const MAX_BUCKETS: usize = 1 << 20;

const TEMP_CHUNK_LEN: usize = 256;

/// Stack-scoped view combining `BayState::heroes` (authored landmarks) with implicit whole houses
/// materialized on demand into pinned heap chunks for `collect_in_box` callers. The landmarks come first, whichever
/// of the two was loaded first: where they meet, the first answers, and a page and a server must have the same city (#2844).
pub(super) struct HeroCatalog<'a> {
    authored: &'a [Hero],
    /// Number of implicit whole houses sourced directly from `landmarks` (`0` when houses live in `authored`).
    implicit_houses: usize,
    /// Pinned 256-slot chunks holding materialized house `Hero`s for the lifetime of one `with_hero_index` call.
    chunks: RefCell<Vec<Box<[UnsafeCell<MaybeUninit<Hero>>; TEMP_CHUNK_LEN]>>>,
    temp_len: Cell<usize>,
}

impl<'a> HeroCatalog<'a> {
    #[inline]
    pub(super) fn new(authored: &'a [Hero], implicit_houses: usize) -> Self {
        Self {
            authored,
            implicit_houses,
            chunks: RefCell::new(Vec::new()),
            temp_len: Cell::new(0),
        }
    }

    #[cfg(test)]
    pub(super) fn from_slice(heroes: &'a [Hero]) -> Self {
        Self::new(heroes, 0)
    }

    #[inline]
    pub(super) fn logical_len(&self) -> usize {
        self.authored.len() + self.implicit_houses
    }

    #[inline]
    pub(super) fn authored_slice(&self) -> &'a [Hero] {
        self.authored
    }

    #[inline]
    pub(super) fn has_implicit_houses(&self) -> bool {
        self.implicit_houses > 0
    }

    #[inline]
    fn for_each_fast_aabb(&self, mut f: impl FnMut(usize, [i32; 4])) {
        for (i, h) in self.authored.iter().enumerate() {
            f(i, [h.low[0], h.low[1], h.high[0], h.high[1]]);
        }
        if self.implicit_houses > 0 {
            let first = self.authored.len();
            landmarks::for_each_house_fast_aabb_in_order(|rel, aabb| {
                f(first + rel, aabb);
            });
        }
    }

    #[inline]
    fn house_sort_of(&self, logical_idx: usize) -> Option<u32> {
        if let Some(h) = self.authored.get(logical_idx) {
            return (h.sort >= landmarks::HOUSES).then_some(h.sort);
        }
        let rel = logical_idx - self.authored.len();
        (rel < self.implicit_houses).then(|| landmarks::house_ordered_id(rel)).flatten()
    }

    #[inline]
    fn exact_hero_in_box(&self, logical_idx: usize, x0: i32, z0: i32, x1: i32, z1: i32) -> Option<Hero> {
        if let Some(h) = self.authored.get(logical_idx) {
            return (x1 >= h.low[0] && z1 >= h.low[1] && x0 <= h.high[0] && z0 <= h.high[1]).then_some(*h);
        }
        let rel = logical_idx - self.authored.len();
        if rel >= self.implicit_houses {
            return None;
        }
        let (sort, at, along, low, high) = landmarks::house_hero_in_box_by_order(rel, x0, z0, x1, z1)?;
        Some(Hero { sort, at, along, low, high })
    }

    #[cfg(test)]
    #[inline]
    fn exact_hero(&self, logical_idx: usize) -> Option<Hero> {
        if let Some(h) = self.authored.get(logical_idx) {
            return Some(*h);
        }
        let rel = logical_idx - self.authored.len();
        if rel >= self.implicit_houses {
            return None;
        }
        let (sort, at, along, low, high) = landmarks::house_exact_hero_by_order(rel)?;
        Some(Hero { sort, at, along, low, high })
    }

    #[inline]
    fn push_temp(&self, hero: Hero) -> usize {
        let t = self.temp_len.get();
        let chunk_idx = t / TEMP_CHUNK_LEN;
        let slot_idx = t % TEMP_CHUNK_LEN;
        {
            let mut chunks = self.chunks.borrow_mut();
            if chunk_idx >= chunks.len() {
                let chunk: Box<[UnsafeCell<MaybeUninit<Hero>>; TEMP_CHUNK_LEN]> =
                    Box::new(std::array::from_fn(|_| UnsafeCell::new(MaybeUninit::uninit())));
                chunks.push(chunk);
            }
            // SAFETY: `HeroCatalog` is `!Sync` (holds `RefCell`/`UnsafeCell`) and `slot_idx` at `t == temp_len`
            // has never been initialized or handed out as a shared reference. Writing through this slot's own
            // `UnsafeCell` does not alias or invalidate any existing `&Hero` references to slots `< t` in the
            // same or earlier pinned `Box` chunks.
            unsafe {
                (*chunks[chunk_idx][slot_idx].get()).write(hero);
            }
        }
        self.temp_len.set(t + 1);
        self.authored.len() + t
    }

    #[inline]
    fn materialize_index(&self, logical_idx: usize, hero: Hero) -> u32 {
        if logical_idx < self.authored.len() { logical_idx as u32 } else { self.push_temp(hero) as u32 }
    }

    #[inline]
    pub(super) fn get(&self, idx: usize) -> Option<&Hero> {
        if idx < self.authored.len() {
            return Some(&self.authored[idx]);
        }
        let t = idx - self.authored.len();
        if t >= self.temp_len.get() {
            return None;
        }
        let ptr = {
            let chunks = self.chunks.borrow();
            chunks[t / TEMP_CHUNK_LEN][t % TEMP_CHUNK_LEN].get().cast::<Hero>()
        };
        // SAFETY: `t < self.temp_len.get()` guarantees slot `t` was initialized by `push_temp` and is never
        // written again. Each chunk is a heap-allocated `Box` that stays at a stable address until `self` is
        // dropped, so the returned `&Hero` is valid for the entire lifetime of `&self`.
        Some(unsafe { &*ptr })
    }
}

impl Index<usize> for HeroCatalog<'_> {
    type Output = Hero;

    #[inline]
    fn index(&self, idx: usize) -> &Hero {
        self.get(idx).expect("HeroCatalog index out of bounds")
    }
}

#[derive(Clone, Copy)]
struct Bucket {
    key: u64,
    start: u32,
    /// `0` marks an empty slot (valid buckets always hold at least 1 hero index).
    len: u32,
}

impl Bucket {
    const EMPTY: Self = Self { key: 0, start: u32::MAX, len: 0 };
}

#[inline]
const fn cell_key(bx: i32, bz: i32) -> u64 {
    ((bx as u32) as u64) | (((bz as u32) as u64) << 32)
}

#[inline]
const fn bucket_hash(key: u64) -> usize {
    let mut h = key.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    h ^= h >> 30;
    h = h.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    (h ^ (h >> 27)) as usize
}

#[inline]
fn aabb_fine_cells(aabb: [i32; 4]) -> usize {
    let [lx, lz, hx, hz] = aabb;
    if hx.saturating_sub(lx) > LARGE_SPAN
        || hz.saturating_sub(lz) > LARGE_SPAN
        || lx > hx
        || lz > hz
    {
        return 0;
    }
    let bx0 = lx >> CELL_SHIFT;
    let bx1 = hx >> CELL_SHIFT;
    let bz0 = lz >> CELL_SHIFT;
    let bz1 = hz >> CELL_SHIFT;
    let nx = (i64::from(bx1) - i64::from(bx0) + 1).max(0) as usize;
    let nz = (i64::from(bz1) - i64::from(bz0) + 1).max(0) as usize;
    nx.saturating_mul(nz)
}

#[derive(Default)]
pub(super) struct HeroIndex {
    epoch: u32,
    len: usize,
    mask: usize,
    /// Conservative `[lx, lz, hx, hz]` world-cell AABB per logical hero index, populated once on
    /// `rebuild` so `at_point` and box queries reject non-overlapping bucket neighbours in L1/L2
    /// without touching `REGISTRY` or recomputing `fast_world_aabb`.
    aabbs: Vec<[i32; 4]>,
    buckets: Vec<Bucket>,
    /// CSR logical hero indices per bucket, each slice strictly sorted in ascending logical order.
    entries: Vec<u32>,
    /// Sorted ascending logical indices of large heroes (`span > LARGE_SPAN`).
    large: Vec<u32>,
    /// Sorted ascending indices into `BayState::heroes` (`authored`) for non-house heroes (`h.sort < HOUSES`).
    authored: Vec<u32>,
    /// Direct map `(sort - HOUSES) -> authored slice index` (`u32::MAX` if absent) ONLY for houses manually
    /// pushed via `bay::hero()`; empty when implicit houses come from `landmarks`.
    house_hero_idx: Vec<u32>,
}

impl HeroIndex {
    pub(super) fn clear(&mut self) {
        self.epoch = 0;
        self.len = 0;
        self.mask = 0;
        self.aabbs.clear();
        self.buckets.clear();
        self.entries.clear();
        self.large.clear();
        self.authored.clear();
        self.house_hero_idx.clear();
    }

    #[inline]
    pub(super) fn sync(&mut self, all: &HeroCatalog<'_>, epoch: u32) {
        let total = all.logical_len();
        if self.epoch == epoch && self.len == total {
            return;
        }
        self.rebuild(all, epoch);
    }

    fn rebuild(&mut self, all: &HeroCatalog<'_>, epoch: u32) {
        let total = all.logical_len();
        self.epoch = epoch;
        self.len = total;
        self.large.clear();
        self.authored.clear();
        self.house_hero_idx.clear();

        if total == 0 {
            self.mask = 0;
            self.aabbs.clear();
            self.buckets.clear();
            self.entries.clear();
            return;
        }

        let mut max_manual_house_idx: Option<usize> = None;
        for (ai, h) in all.authored_slice().iter().enumerate() {
            if let Some(hi) = h.sort.checked_sub(landmarks::HOUSES) {
                let hi = hi as usize;
                max_manual_house_idx = Some(max_manual_house_idx.map_or(hi, |m| m.max(hi)));
            } else {
                self.authored.push(ai as u32);
            }
        }
        if let Some(max_hi) = max_manual_house_idx {
            self.house_hero_idx.resize(max_hi + 1, u32::MAX);
            for (ai, h) in all.authored_slice().iter().enumerate() {
                if let Some(hi) = h.sort.checked_sub(landmarks::HOUSES) {
                    self.house_hero_idx[hi as usize] = ai as u32;
                }
            }
        }

        // Size bucket table conservatively (~total / 2 up to 131072 initially) so San Francisco's
        // ~46k occupied 51.2 m cells fit in one 2 MiB table with zero `grow_buckets` peak realloc.
        let init_cap = (total / 2).next_power_of_two().clamp(64, 131_072.min(MAX_BUCKETS));
        self.aabbs.clear();
        self.aabbs.resize(total, [i32::MAX, i32::MAX, i32::MIN, i32::MIN]);
        self.buckets.clear();
        self.buckets.resize(init_cap, Bucket::EMPTY);
        self.mask = init_cap - 1;
        let mut total_cell_refs = 0usize;
        let mut unique_cells = 0usize;

        // Pass 1: record `self.aabbs[i]`, route oversized/overflow heroes to `self.large`, and count buckets.
        all.for_each_fast_aabb(|i, aabb| {
            self.aabbs[i] = aabb;
            let cells = aabb_fine_cells(aabb);
            if cells == 0
                || cells > MAX_HERO_CELLS
                || total_cell_refs.saturating_add(cells) > MAX_TOTAL_CELL_REFS
                || unique_cells.saturating_add(cells) > MAX_BUCKETS / 2
            {
                self.large.push(i as u32);
                return;
            }
            total_cell_refs += cells;
            while (unique_cells + cells) * 2 > self.buckets.len() && self.buckets.len() < MAX_BUCKETS {
                self.grow_buckets();
            }
            let [lx, lz, hx, hz] = aabb;
            let bx0 = lx >> CELL_SHIFT;
            let bx1 = hx >> CELL_SHIFT;
            let bz0 = lz >> CELL_SHIFT;
            let bz1 = hz >> CELL_SHIFT;
            let mask = self.mask;
            for bz in bz0..=bz1 {
                for bx in bx0..=bx1 {
                    let key = cell_key(bx, bz);
                    let mut slot = bucket_hash(key) & mask;
                    loop {
                        let b = &mut self.buckets[slot];
                        if b.len == 0 {
                            b.key = key;
                            b.len = 1;
                            unique_cells += 1;
                            break;
                        }
                        if b.key == key {
                            b.len += 1;
                            break;
                        }
                        slot = (slot + 1) & mask;
                    }
                }
            }
        });

        if total_cell_refs == 0 {
            self.mask = 0;
            self.buckets.clear();
            self.buckets.shrink_to_fit();
            self.entries.clear();
            self.entries.shrink_to_fit();
            return;
        }

        // Prefix sum into CSR offsets; temporarily reset `len` to 0 as write cursor.
        let mut cursor = 0u32;
        for b in &mut self.buckets {
            if b.len != 0 {
                b.start = cursor;
                cursor += b.len;
                b.len = 0;
            }
        }

        // Pass 2: scatter logical indices straight from `self.aabbs` (zero `REGISTRY` / trig / form work).
        self.entries.clear();
        self.entries.resize(cursor as usize, 0);
        let mask = self.mask;
        let mut li = 0usize;
        for i in 0..total {
            if self.large.get(li) == Some(&(i as u32)) {
                li += 1;
                continue;
            }
            let [lx, lz, hx, hz] = self.aabbs[i];
            if lx > hx || lz > hz {
                continue;
            }
            let bx0 = lx >> CELL_SHIFT;
            let bx1 = hx >> CELL_SHIFT;
            let bz0 = lz >> CELL_SHIFT;
            let bz1 = hz >> CELL_SHIFT;
            for bz in bz0..=bz1 {
                for bx in bx0..=bx1 {
                    let key = cell_key(bx, bz);
                    let mut slot = bucket_hash(key) & mask;
                    loop {
                        let b = &mut self.buckets[slot];
                        if b.start != u32::MAX && b.key == key {
                            let dst = (b.start + b.len) as usize;
                            self.entries[dst] = i as u32;
                            b.len += 1;
                            break;
                        }
                        slot = (slot + 1) & mask;
                    }
                }
            }
        }
    }

    fn grow_buckets(&mut self) {
        let new_cap = (self.buckets.len() * 2).min(MAX_BUCKETS);
        let new_mask = new_cap - 1;
        let mut next = vec![Bucket::EMPTY; new_cap];
        for b in &self.buckets {
            if b.len == 0 {
                continue;
            }
            let mut slot = bucket_hash(b.key) & new_mask;
            while next[slot].len != 0 {
                slot = (slot + 1) & new_mask;
            }
            next[slot] = *b;
        }
        self.buckets = next;
        self.mask = new_mask;
    }

    #[inline]
    fn bucket_slice(&self, bx: i32, bz: i32) -> &[u32] {
        if self.buckets.is_empty() {
            return &[];
        }
        let key = cell_key(bx, bz);
        let mask = self.mask;
        let mut slot = bucket_hash(key) & mask;
        loop {
            let b = self.buckets[slot];
            if b.len == 0 {
                return &[];
            }
            if b.key == key {
                let start = b.start as usize;
                return &self.entries[start..start + b.len as usize];
            }
            slot = (slot + 1) & mask;
        }
    }

    /// Visits every hero whose AABB contains `(x, z)` in exact ascending logical order.
    /// Stops early if `visit` returns `false`. Zero heap allocations.
    #[inline]
    pub(super) fn at_point(&self, all: &HeroCatalog<'_>, x: i32, z: i32, mut visit: impl FnMut(&Hero) -> bool) {
        self.in_cell_box(all, [x, z, x, z], |_, h| visit(h));
    }

    /// `at_point` for a box that lies in one cell of the grid; `visit` is also given the hero's logical index.
    #[inline]
    fn in_cell_box(&self, all: &HeroCatalog<'_>, [x0, z0, x1, z1]: [i32; 4], mut visit: impl FnMut(usize, &Hero) -> bool) {
        #[cfg(test)]
        ASKED.set(ASKED.get() + 1);
        let cell = self.bucket_slice(x0 >> CELL_SHIFT, z0 >> CELL_SHIFT);
        let aabbs = &self.aabbs;
        let mut check = |idx: u32| -> bool {
            let i = idx as usize;
            let [lx, lz, hx, hz] = aabbs[i];
            if x1 < lx || z1 < lz || x0 > hx || z0 > hz {
                return true;
            }
            let Some(h) = all.exact_hero_in_box(i, x0, z0, x1, z1) else { return true };
            visit(i, &h)
        };
        if self.large.is_empty() {
            for &idx in cell {
                if !check(idx) {
                    return;
                }
            }
            return;
        }
        let (mut ci, mut li) = (0usize, 0usize);
        while ci < cell.len() || li < self.large.len() {
            let idx = match (cell.get(ci), self.large.get(li)) {
                (Some(&c), Some(&l)) => {
                    if c < l {
                        ci += 1;
                        c
                    } else {
                        li += 1;
                        l
                    }
                }
                (Some(&c), None) => {
                    ci += 1;
                    c
                }
                (None, Some(&l)) => {
                    li += 1;
                    l
                }
                (None, None) => break,
            };
            if !check(idx) {
                return;
            }
        }
    }

    /// Returns `true` if any hero overlapping `[x0..=x1] × [z0..=z1]` satisfies `pred`.
    pub(super) fn any_in_box(
        &self,
        all: &HeroCatalog<'_>,
        x0: i32,
        z0: i32,
        x1: i32,
        z1: i32,
        mut pred: impl FnMut(&Hero) -> bool,
    ) -> bool {
        let total = all.logical_len();
        if total == 0 || x1 < x0 || z1 < z0 {
            return false;
        }
        let aabbs = &self.aabbs;
        let mut matches = |idx: usize| -> bool {
            let [lx, lz, hx, hz] = aabbs[idx];
            if x1 < lx || z1 < lz || x0 > hx || z0 > hz {
                return false;
            }
            let Some(h) = all.exact_hero_in_box(idx, x0, z0, x1, z1) else { return false };
            pred(&h)
        };
        for &idx in &self.large {
            if matches(idx as usize) {
                return true;
            }
        }
        if self.buckets.is_empty() {
            return false;
        }
        let bx0 = x0 >> CELL_SHIFT;
        let bx1 = x1 >> CELL_SHIFT;
        let bz0 = z0 >> CELL_SHIFT;
        let bz1 = z1 >> CELL_SHIFT;
        let cells = (i64::from(bx1) - i64::from(bx0) + 1).saturating_mul(i64::from(bz1) - i64::from(bz0) + 1);
        if cells as usize > total {
            return (0..total).any(matches);
        }
        for bz in bz0..=bz1 {
            for bx in bx0..=bx1 {
                for &idx in self.bucket_slice(bx, bz) {
                    if matches(idx as usize) {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Visits every hero overlapping `[x0..=x1] × [z0..=z1]` without deduplicating multi-cell heroes
    /// (suitable for idempotent aggregations like min/max `span`).
    pub(super) fn for_each_in_box_unordered(
        &self,
        all: &HeroCatalog<'_>,
        x0: i32,
        z0: i32,
        x1: i32,
        z1: i32,
        mut visit: impl FnMut(&Hero),
    ) {
        let total = all.logical_len();
        if total == 0 || x1 < x0 || z1 < z0 {
            return;
        }
        let aabbs = &self.aabbs;
        let mut check = |idx: usize| {
            let [lx, lz, hx, hz] = aabbs[idx];
            if x1 < lx || z1 < lz || x0 > hx || z0 > hz {
                return;
            }
            if let Some(h) = all.exact_hero_in_box(idx, x0, z0, x1, z1) {
                visit(&h);
            }
        };
        for &idx in &self.large {
            check(idx as usize);
        }
        if self.buckets.is_empty() {
            return;
        }
        let bx0 = x0 >> CELL_SHIFT;
        let bx1 = x1 >> CELL_SHIFT;
        let bz0 = z0 >> CELL_SHIFT;
        let bz1 = z1 >> CELL_SHIFT;
        let cells = (i64::from(bx1) - i64::from(bx0) + 1).saturating_mul(i64::from(bz1) - i64::from(bz0) + 1);
        if cells as usize > total {
            for i in 0..total {
                check(i);
            }
            return;
        }
        for bz in bz0..=bz1 {
            for bx in bx0..=bx1 {
                for &idx in self.bucket_slice(bx, bz) {
                    check(idx as usize);
                }
            }
        }
    }

    /// Collects indices into `all` of all heroes overlapping `[x0..=x1] × [z0..=z1]` in exact
    /// ascending logical order, deduplicated.
    pub(super) fn collect_in_box(&self, all: &HeroCatalog<'_>, x0: i32, z0: i32, x1: i32, z1: i32, out: &mut Vec<u32>) {
        out.clear();
        let total = all.logical_len();
        if total == 0 || x1 < x0 || z1 < z0 {
            return;
        }
        let bx0 = x0 >> CELL_SHIFT;
        let bx1 = x1 >> CELL_SHIFT;
        let bz0 = z0 >> CELL_SHIFT;
        let bz1 = z1 >> CELL_SHIFT;
        let cells = (i64::from(bx1) - i64::from(bx0) + 1).saturating_mul(i64::from(bz1) - i64::from(bz0) + 1);

        let aabbs = &self.aabbs;
        let mut logical = Vec::new();
        if self.buckets.is_empty() || cells as usize > total {
            for (i, &[lx, lz, hx, hz]) in aabbs.iter().enumerate() {
                if x1 >= lx && z1 >= lz && x0 <= hx && z0 <= hz {
                    logical.push(i as u32);
                }
            }
        } else {
            for &idx in &self.large {
                let [lx, lz, hx, hz] = aabbs[idx as usize];
                if x1 >= lx && z1 >= lz && x0 <= hx && z0 <= hz {
                    logical.push(idx);
                }
            }
            for bz in bz0..=bz1 {
                for bx in bx0..=bx1 {
                    for &idx in self.bucket_slice(bx, bz) {
                        let [lx, lz, hx, hz] = aabbs[idx as usize];
                        if x1 >= lx && z1 >= lz && x0 <= hx && z0 <= hz {
                            logical.push(idx);
                        }
                    }
                }
            }
            if bx0 != bx1 || bz0 != bz1 || !self.large.is_empty() {
                logical.sort_unstable();
                logical.dedup();
            }
        }

        out.reserve(logical.len());
        for li in logical {
            if let Some(h) = all.exact_hero_in_box(li as usize, x0, z0, x1, z1) {
                out.push(all.materialize_index(li as usize, h));
            }
        }
    }

    /// Collects whole-building `sort` IDs whose conservative `fast_aabb` overlaps `[x0..=x1] × [z0..=z1]`
    /// in exact ascending logical placement order, without decoding `Site` or `Form` (`house_lot_lines_for_pack`).
    pub(super) fn collect_house_ids_in_box_fast(
        &self,
        all: &HeroCatalog<'_>,
        x0: i32,
        z0: i32,
        x1: i32,
        z1: i32,
        out: &mut Vec<u32>,
    ) {
        out.clear();
        let total = all.logical_len();
        if total == 0 || x1 < x0 || z1 < z0 {
            return;
        }
        let bx0 = x0 >> CELL_SHIFT;
        let bx1 = x1 >> CELL_SHIFT;
        let bz0 = z0 >> CELL_SHIFT;
        let bz1 = z1 >> CELL_SHIFT;
        let cells = (i64::from(bx1) - i64::from(bx0) + 1).saturating_mul(i64::from(bz1) - i64::from(bz0) + 1);
        let aabbs = &self.aabbs;

        let mut logical = Vec::new();
        if self.buckets.is_empty() || cells as usize > total {
            for (i, &[lx, lz, hx, hz]) in aabbs.iter().enumerate() {
                if x1 >= lx && z1 >= lz && x0 <= hx && z0 <= hz {
                    logical.push(i as u32);
                }
            }
        } else {
            for &idx in &self.large {
                let [lx, lz, hx, hz] = aabbs[idx as usize];
                if x1 >= lx && z1 >= lz && x0 <= hx && z0 <= hz {
                    logical.push(idx);
                }
            }
            for bz in bz0..=bz1 {
                for bx in bx0..=bx1 {
                    for &idx in self.bucket_slice(bx, bz) {
                        let [lx, lz, hx, hz] = aabbs[idx as usize];
                        if x1 >= lx && z1 >= lz && x0 <= hx && z0 <= hz {
                            logical.push(idx);
                        }
                    }
                }
            }
            if bx0 != bx1 || bz0 != bz1 || !self.large.is_empty() {
                logical.sort_unstable();
                logical.dedup();
            }
        }
        out.reserve(logical.len());
        for li in logical {
            if let Some(sort) = all.house_sort_of(li as usize) {
                out.push(sort);
            }
        }
    }

    /// Collects `(sort, fast_aabb)` for whole buildings overlapping `[x0..=x1] × [z0..=z1]` in exact
    /// ascending logical placement order, for zero-allocation coarse-tile clearing.
    pub(super) fn collect_house_candidates_in_box_fast(
        &self,
        all: &HeroCatalog<'_>,
        x0: i32,
        z0: i32,
        x1: i32,
        z1: i32,
        out: &mut Vec<(u32, [i32; 4])>,
    ) {
        out.clear();
        let total = all.logical_len();
        if total == 0 || x1 < x0 || z1 < z0 {
            return;
        }
        let bx0 = x0 >> CELL_SHIFT;
        let bx1 = x1 >> CELL_SHIFT;
        let bz0 = z0 >> CELL_SHIFT;
        let bz1 = z1 >> CELL_SHIFT;
        let cells = (i64::from(bx1) - i64::from(bx0) + 1).saturating_mul(i64::from(bz1) - i64::from(bz0) + 1);
        let aabbs = &self.aabbs;

        let mut logical = Vec::new();
        if self.buckets.is_empty() || cells as usize > total {
            for (i, &[lx, lz, hx, hz]) in aabbs.iter().enumerate() {
                if x1 >= lx && z1 >= lz && x0 <= hx && z0 <= hz {
                    logical.push(i as u32);
                }
            }
        } else {
            for &idx in &self.large {
                let [lx, lz, hx, hz] = aabbs[idx as usize];
                if x1 >= lx && z1 >= lz && x0 <= hx && z0 <= hz {
                    logical.push(idx);
                }
            }
            for bz in bz0..=bz1 {
                for bx in bx0..=bx1 {
                    for &idx in self.bucket_slice(bx, bz) {
                        let [lx, lz, hx, hz] = aabbs[idx as usize];
                        if x1 >= lx && z1 >= lz && x0 <= hx && z0 <= hz {
                            logical.push(idx);
                        }
                    }
                }
            }
            if bx0 != bx1 || bz0 != bz1 || !self.large.is_empty() {
                logical.sort_unstable();
                logical.dedup();
            }
        }
        out.reserve(logical.len());
        for li in logical {
            if let Some(sort) = all.house_sort_of(li as usize) {
                out.push((sort, aabbs[li as usize]));
            }
        }
    }

    #[inline]
    pub(super) fn authored(&self) -> &[u32] {
        &self.authored
    }

    #[inline]
    pub(super) fn house_hero_index(&self, sort: u32) -> Option<usize> {
        let hi = sort.checked_sub(landmarks::HOUSES)? as usize;
        let idx = *self.house_hero_idx.get(hi)?;
        (idx != u32::MAX).then_some(idx as usize)
    }

    pub(super) fn heap_bytes(&self) -> usize {
        self.aabbs.capacity() * size_of::<[i32; 4]>()
            + self.buckets.capacity() * size_of::<Bucket>()
            + self.entries.capacity() * size_of::<u32>()
            + self.large.capacity() * size_of::<u32>()
            + self.authored.capacity() * size_of::<u32>()
            + self.house_hero_idx.capacity() * size_of::<u32>()
    }
}

#[cfg(test)]
thread_local! {
    /// How often a cell of the grid was gone through.
    pub(super) static ASKED: Cell<usize> = const { Cell::new(0) };
}

/// Columns of a side of a tile of `NearTiles`, as a shift (1.6 m).
const NEAR_SHIFT: i32 = 4;
const NEAR_TILES_PHONE: usize = 1024;
const NEAR_TILES_DESKTOP: usize = 4096;
/// Heroes a tile may keep. Three meet behind a party wall at a corner; a tile with more is asked of the index.
pub(super) const NEAR_MOST: usize = 5;

#[derive(Clone, Copy)]
struct NearHero {
    hero: Hero,
    /// Its reach on the plan (`u0, w0, u1, w1`), if it is a house of the place's rules. A landmark's is asked for every
    /// time: its pack may load after it was placed.
    reach: Option<[f32; 4]>,
}

#[derive(Clone)]
struct NearTile {
    epoch: u32,
    at: [i32; 2],
    /// `None` where more reach it than are kept.
    n: Option<u8>,
    heroes: [Option<NearHero>; NEAR_MOST],
}

/// Which heroes reach each tile of 1.6 m that was asked about lately. A person's sight, a car's and a sound's all go
/// through the world cell by cell, and at each the index looked at every house of 51 m round it: in the generated city
/// that was a quarter of the page's whole frame (#2844). About 300 KB, taken by the first question in such a city.
#[derive(Default)]
pub(super) struct NearTiles(Vec<NearTile>);

impl NearTiles {
    pub(super) fn clear(&mut self) {
        self.0 = Vec::new();
    }

    pub(super) fn heap_bytes(&self) -> usize {
        self.0.capacity() * size_of::<NearTile>()
    }
}

/// Visits every hero that reaches `(x, z)` with its place in the hero's own frame (`Hero::local` of the cell's middle),
/// in placement order. `false`, and nothing visited, where the index has to be asked.
#[inline]
pub(super) fn near_heroes(x: i32, z: i32, half: f32, mut visit: impl FnMut(&Hero, f32, f32)) -> bool {
    let at = [x >> NEAR_SHIFT, z >> NEAR_SHIFT];
    let hash = bucket_hash(cell_key(at[0], at[1]));
    STATE.with(|st| {
        let epoch = st.hero_epoch.get();
        let want_len = if st.reuse_packs.get() { NEAR_TILES_PHONE } else { NEAR_TILES_DESKTOP };
        let mut tiles = st.near_tiles.borrow();
        let slot = if tiles.0.is_empty() { hash & (want_len - 1) } else { hash & (tiles.0.len() - 1) };
        let kept = tiles.0.get(slot).is_some_and(|t| t.epoch == epoch && t.at == at);
        if !kept {
            drop(tiles);
            keep_near(&mut st.near_tiles.borrow_mut(), want_len, hash, at, epoch);
            tiles = st.near_tiles.borrow();
        }
        let slot = hash & (tiles.0.len() - 1);
        let tile = &tiles.0[slot];
        let Some(n) = tile.n else { return false };
        for near in tile.heroes[..usize::from(n)].iter().flatten() {
            let h = &near.hero;
            if x < h.low[0] || z < h.low[1] || x > h.high[0] || z > h.high[1] {
                continue;
            }
            let Some(r) = near.reach.or_else(|| landmarks::reach(h.sort).map(plan_reach)) else { continue };
            let (u, w) = h.local(x, z, half);
            if u >= r[0] && u < r[2] && w >= r[1] && w < r[3] {
                visit(h, u, w);
            }
        }
        true
    })
}

fn plan_reach(r: [f32; 6]) -> [f32; 4] {
    [r[0], r[2], r[3], r[5]]
}

#[cold]
#[inline(never)]
fn keep_near(tiles: &mut NearTiles, want_len: usize, hash: usize, at: [i32; 2], epoch: u32) {
    if tiles.0.is_empty() {
        // No epoch is 0 (`bump_hero_epoch`).
        tiles.0 = vec![NearTile { epoch: 0, at: [0; 2], n: None, heroes: [None; NEAR_MOST] }; want_len];
    }
    let slot = hash & (tiles.0.len() - 1);
    let tile = &mut tiles.0[slot];
    (tile.epoch, tile.at) = (epoch, at);
    let (x0, z0) = (at[0] << NEAR_SHIFT, at[1] << NEAR_SHIFT);
    let last = (1 << NEAR_SHIFT) - 1;
    tile.n = with_hero_index(|all, idx| {
        let mut n = 0;
        idx.in_cell_box(all, [x0, z0, x0 + last, z0 + last], |i, h| {
            if n < NEAR_MOST {
                let ruled = i >= all.authored.len();
                tile.heroes[n] = Some(NearHero { hero: *h, reach: if ruled { landmarks::reach(h.sort).map(plan_reach) } else { None } });
            }
            n += 1;
            n <= NEAR_MOST
        });
        (n <= NEAR_MOST).then_some(n as u8)
    });
}

/// Runs `f` with the current `HeroCatalog` (authored landmarks + implicit raw houses) and an up-to-date `HeroIndex`.
#[inline]
pub(super) fn with_hero_index<R>(f: impl FnOnce(&HeroCatalog<'_>, &HeroIndex) -> R) -> R {
    STATE.with(|st| {
        let heroes = st.heroes.borrow();
        let implicit = if st.house_heroes_implicit.get() {
            landmarks::house_count()
        } else {
            0
        };
        let catalog = HeroCatalog::new(&heroes, implicit);
        let epoch = st.hero_epoch.get();
        {
            let mut idx = st.hero_index.borrow_mut();
            idx.sync(&catalog, epoch);
        }
        let idx = st.hero_index.borrow();
        f(&catalog, &idx)
    })
}

/// Materializes all active heroes (authored + implicit houses) in exact logical placement order (tests only).
#[cfg(test)]
pub(super) fn all_heroes_snapshot() -> Vec<Hero> {
    STATE.with(|st| {
        let heroes = st.heroes.borrow();
        let implicit = if st.house_heroes_implicit.get() {
            landmarks::house_count()
        } else {
            0
        };
        let catalog = HeroCatalog::new(&heroes, implicit);
        (0..catalog.logical_len())
            .filter_map(|i| catalog.exact_hero(i))
            .collect()
    })
}

/// Ensures fittings for all whole buildings overlapping `[x0..=x1] × [z0..=z1]` (padded for overhang)
/// are registered in `crate::fittings`, without building houses outside that box.
pub(crate) fn ensure_house_fittings_in(x0: i32, z0: i32, x1: i32, z1: i32) {
    if landmarks::house_count() == 0 {
        return;
    }
    const PAD: i32 = 32;
    let ids: Vec<u32> = with_hero_index(|heroes, idx| {
        let mut matched = Vec::new();
        idx.collect_in_box(
            heroes,
            x0.saturating_sub(PAD),
            z0.saturating_sub(PAD),
            x1.saturating_add(PAD),
            z1.saturating_add(PAD),
            &mut matched,
        );
        matched
            .into_iter()
            .filter_map(|i| {
                let sort = heroes[i as usize].sort;
                (sort >= landmarks::HOUSES).then_some(sort)
            })
            .collect()
    });
    for id in ids {
        landmarks::ensure_house_fittings(id);
    }
}

/// Whole-building `(id, fast_aabb)` candidates overlapping a coarse pack's ground grid,
/// returning `None` only when houses were registered without hero entries (fallback to `landmarks::lot_lines()`).
pub(super) fn house_candidates_for_coarse_pack(pack: &Pack) -> Option<Vec<(u32, [i32; 4])>> {
    if landmarks::house_count() == 0 {
        return Some(Vec::new());
    }
    let step = pack.tstep.max(1);
    let x0 = pack.tx0.saturating_sub(step);
    let z0 = pack.tz0.saturating_sub(step);
    let x1 = pack.tx0.saturating_add(pack.tw.saturating_mul(step)).saturating_add(step);
    let z1 = pack.tz0.saturating_add(pack.tw.saturating_mul(step)).saturating_add(step);
    with_hero_index(|heroes, idx| {
        let has_any = heroes.has_implicit_houses() || !idx.house_hero_idx.is_empty();
        if !has_any {
            return None;
        }
        let mut out = Vec::new();
        idx.collect_house_candidates_in_box_fast(heroes, x0, z0, x1, z1, &mut out);
        Some(out)
    })
}

/// Whole-building lot lines relevant to `pack` (padded by `lot_lines`'s `ON + BESIDE + LAP`),
/// in exact hero placement order, without building any house.
pub(super) fn house_lot_lines_for_pack(pack: &Pack) -> Vec<Vec<crate::houses::record::LotLine>> {
    if landmarks::house_count() == 0 {
        return Vec::new();
    }
    const LOT_PAD: i32 = 700;
    let wide = (pack.gw - 1) * pack.gstep;
    let mut x0 = pack.gx0;
    let mut z0 = pack.gz0;
    let mut x1 = pack.gx0 + wide;
    let mut z1 = pack.gz0 + wide;
    for b in &pack.buildings {
        x0 = x0.min(b.low[0]);
        z0 = z0.min(b.low[1]);
        x1 = x1.max(b.high[0]);
        z1 = z1.max(b.high[1]);
    }
    let (has_house_heroes, ids) = with_hero_index(|heroes, idx| {
        let has_any = heroes.has_implicit_houses() || !idx.house_hero_idx.is_empty();
        if !has_any {
            return (false, Vec::new());
        }
        let mut ids = Vec::new();
        idx.collect_house_ids_in_box_fast(
            heroes,
            x0.saturating_sub(LOT_PAD),
            z0.saturating_sub(LOT_PAD),
            x1.saturating_add(LOT_PAD),
            z1.saturating_add(LOT_PAD),
            &mut ids,
        );
        (true, ids)
    });
    if !has_house_heroes {
        return landmarks::lot_lines();
    }
    landmarks::lot_lines_for_ids(&ids)
}

thread_local! {
    static NEAR_HOUSES: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

/// Finds whole-building indices (`0..house_count`) whose reach overlaps `[x - radius, x + radius] × [z - radius, z + radius]`
/// (in world cells) without building any house. Writes indices to `houses_near_ptr()` and returns the count.
pub fn houses_near(x: i32, z: i32, radius: i32) -> usize {
    if radius < 0 || landmarks::house_count() == 0 {
        NEAR_HOUSES.with_borrow_mut(Vec::clear);
        return 0;
    }
    let x0 = x.saturating_sub(radius);
    let z0 = z.saturating_sub(radius);
    let x1 = x.saturating_add(radius);
    let z1 = z.saturating_add(radius);
    NEAR_HOUSES.with_borrow_mut(|out| {
        out.clear();
        with_hero_index(|heroes, idx| {
            let mut matched = Vec::new();
            idx.collect_in_box(heroes, x0, z0, x1, z1, &mut matched);
            out.reserve(matched.len());
            for i in matched {
                if let Some(hi) = heroes[i as usize].sort.checked_sub(landmarks::HOUSES) {
                    out.push(hi);
                }
            }
        });
        out.len()
    })
}

/// Pointer to the `u32` house indices written by the last `houses_near` call.
pub fn houses_near_ptr() -> *const u32 {
    NEAR_HOUSES.with_borrow(Vec::as_ptr)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wide_form_hero(i: u32) -> Hero {
        Hero {
            sort: landmarks::HOUSES + i,
            at: [250, 0, 250],
            along: [1.0, 0.0],
            low: [250, 250],
            high: [2200, 2200], // 195x195 m -> spans 5x5 = 25 fine buckets (> MAX_HERO_CELLS = 16)
        }
    }

    /// Item 6 regression: 524,288 valid 195x195 m forms at (250, 250) exceed `MAX_HERO_CELLS`
    /// and route to `large` while preserving exact ascending query order and bounded memory.
    #[test]
    fn hero_index_caps_allocation_for_many_wide_forms() {
        let mut idx = HeroIndex::default();
        let heroes: Vec<Hero> = (0..524_288u32).map(wide_form_hero).collect();
        let cat = HeroCatalog::from_slice(&heroes);
        idx.sync(&cat, 1);
        assert!(
            idx.heap_bytes() <= 16 << 20,
            "HeroIndex allocated {} MiB for 524,288 195x195m forms (cap: 16 MiB)",
            idx.heap_bytes() >> 20,
        );
        // Verify point query still returns matching heroes in strict ascending order.
        let mut first_five = Vec::new();
        idx.at_point(&cat, 500, 500, |h| {
            first_five.push(h.sort);
            first_five.len() < 5
        });
        assert_eq!(
            first_five,
            (0..5u32).map(|i| landmarks::HOUSES + i).collect::<Vec<_>>()
        );

        // Also test mixed fine + large + overflow heroes (> 1M small refs) stay <= 32 MiB.
        let small: Vec<Hero> = (0..300_000u32)
            .map(|i| {
                let x = ((i % 600) as i32) * 600;
                let z = ((i / 600) as i32) * 600;
                Hero {
                    sort: landmarks::HOUSES + i,
                    at: [x, 0, z],
                    along: [1.0, 0.0],
                    low: [x - 10, z - 10],
                    high: [x + 530, z + 530], // 4 fine buckets each => 1.2M > MAX_TOTAL_CELL_REFS
                }
            })
            .collect();
        let cat_small = HeroCatalog::from_slice(&small);
        idx.sync(&cat_small, 2);
        assert!(
            idx.heap_bytes() <= 32 << 20,
            "HeroIndex allocated {} MiB for 300k overflowing small heroes (cap: 32 MiB)",
            idx.heap_bytes() >> 20,
        );
        // Check a hero in fine and a hero spilled to large both resolve identically.
        for &probe_i in &[0usize, 100, 299_999] {
            let h = &small[probe_i];
            let mut found = false;
            idx.at_point(&cat_small, h.at[0], h.at[2], |hit| {
                if hit.sort == h.sort {
                    found = true;
                    return false;
                }
                true
            });
            assert!(found, "hero {probe_i} missing after ref-cap spill to large");
        }
    }
}

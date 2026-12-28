//! Two-tier spatial hash index over `BayState::heroes` (#2580).
//!
//! Replaces O(N) linear walks over city-scale hero lists (up to ~184,000 houses + ~20 authored
//! landmarks) with O(1) point queries and O(nearby) box queries while preserving the exact
//! ascending list order of `BayState::heroes` for overlap resolution.

use std::cell::RefCell;
use std::mem::size_of;

use super::{Hero, Pack, STATE};
use crate::landmarks;

/// Spatial grid cell size = `256` cells (`25.6 m`): a typical house spans 1–4 cells.
const CELL_SHIFT: i32 = 8;
/// Heroes wider or deeper than `2048` cells (`204.8 m`, e.g., suspension bridges) stay in `large`
/// so they never flood the fine grid.
const LARGE_SPAN: i32 = 2048;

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

#[derive(Default)]
pub(super) struct HeroIndex {
    epoch: u32,
    len: usize,
    mask: usize,
    buckets: Vec<Bucket>,
    /// CSR hero indices per bucket, each slice strictly sorted in ascending `heroes` list order.
    entries: Vec<u32>,
    /// Sorted ascending indices of large heroes (`span > LARGE_SPAN`).
    large: Vec<u32>,
    /// Sorted ascending indices of non-house heroes (`h.sort < landmarks::HOUSES`).
    authored: Vec<u32>,
    /// Direct map `(sort - HOUSES) -> hero index` (`u32::MAX` if absent) for O(1) `bay::stand`.
    house_hero_idx: Vec<u32>,
}

impl HeroIndex {
    pub(super) fn clear(&mut self) {
        self.epoch = 0;
        self.len = 0;
        self.mask = 0;
        self.buckets.clear();
        self.entries.clear();
        self.large.clear();
        self.authored.clear();
        self.house_hero_idx.clear();
    }

    #[inline]
    pub(super) fn sync(&mut self, heroes: &[Hero], epoch: u32) {
        if self.epoch == epoch && self.len == heroes.len() {
            return;
        }
        self.rebuild(heroes, epoch);
    }

    fn rebuild(&mut self, heroes: &[Hero], epoch: u32) {
        self.epoch = epoch;
        self.len = heroes.len();
        self.large.clear();
        self.authored.clear();
        self.house_hero_idx.clear();

        if heroes.is_empty() {
            self.mask = 0;
            self.buckets.clear();
            self.entries.clear();
            return;
        }

        let mut max_house_idx: Option<usize> = None;
        let mut total_cell_refs = 0usize;
        for (i, h) in heroes.iter().enumerate() {
            if let Some(hi) = h.sort.checked_sub(landmarks::HOUSES) {
                let hi = hi as usize;
                max_house_idx = Some(max_house_idx.map_or(hi, |m| m.max(hi)));
            } else {
                self.authored.push(i as u32);
            }
            if h.high[0].saturating_sub(h.low[0]) > LARGE_SPAN
                || h.high[1].saturating_sub(h.low[1]) > LARGE_SPAN
                || h.low[0] > h.high[0]
                || h.low[1] > h.high[1]
            {
                self.large.push(i as u32);
            } else {
                let bx0 = h.low[0] >> CELL_SHIFT;
                let bx1 = h.high[0] >> CELL_SHIFT;
                let bz0 = h.low[1] >> CELL_SHIFT;
                let bz1 = h.high[1] >> CELL_SHIFT;
                total_cell_refs += ((bx1 - bx0 + 1) as usize) * ((bz1 - bz0 + 1) as usize);
            }
        }

        if let Some(max_hi) = max_house_idx {
            self.house_hero_idx.resize(max_hi + 1, u32::MAX);
            for (i, h) in heroes.iter().enumerate() {
                if let Some(hi) = h.sort.checked_sub(landmarks::HOUSES) {
                    self.house_hero_idx[hi as usize] = i as u32;
                }
            }
        }

        if total_cell_refs == 0 {
            self.mask = 0;
            self.buckets.clear();
            self.entries.clear();
            return;
        }

        // Load factor <= 0.5 guarantees zero rehashes and short linear probes.
        let cap = (total_cell_refs.saturating_mul(2)).next_power_of_two().max(64);
        let mask = cap - 1;
        self.buckets.clear();
        self.buckets.resize(cap, Bucket::EMPTY);
        self.mask = mask;

        // Pass 1: count entries per unique grid cell.
        for h in heroes {
            if h.high[0].saturating_sub(h.low[0]) > LARGE_SPAN
                || h.high[1].saturating_sub(h.low[1]) > LARGE_SPAN
                || h.low[0] > h.high[0]
                || h.low[1] > h.high[1]
            {
                continue;
            }
            let bx0 = h.low[0] >> CELL_SHIFT;
            let bx1 = h.high[0] >> CELL_SHIFT;
            let bz0 = h.low[1] >> CELL_SHIFT;
            let bz1 = h.high[1] >> CELL_SHIFT;
            for bz in bz0..=bz1 {
                for bx in bx0..=bx1 {
                    let key = cell_key(bx, bz);
                    let mut slot = bucket_hash(key) & mask;
                    loop {
                        let b = &mut self.buckets[slot];
                        if b.len == 0 {
                            b.key = key;
                            b.len = 1;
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

        // Pass 2: scatter hero indices in ascending order so every bucket slice is sorted.
        self.entries.clear();
        self.entries.resize(cursor as usize, 0);
        for (i, h) in heroes.iter().enumerate() {
            if h.high[0].saturating_sub(h.low[0]) > LARGE_SPAN
                || h.high[1].saturating_sub(h.low[1]) > LARGE_SPAN
                || h.low[0] > h.high[0]
                || h.low[1] > h.high[1]
            {
                continue;
            }
            let bx0 = h.low[0] >> CELL_SHIFT;
            let bx1 = h.high[0] >> CELL_SHIFT;
            let bz0 = h.low[1] >> CELL_SHIFT;
            let bz1 = h.high[1] >> CELL_SHIFT;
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

    /// Visits every hero whose AABB contains `(x, z)` in exact ascending `heroes` list order.
    /// Stops early if `visit` returns `false`. Zero allocations.
    #[inline]
    pub(super) fn at_point(&self, heroes: &[Hero], x: i32, z: i32, mut visit: impl FnMut(&Hero) -> bool) {
        let cell = self.bucket_slice(x >> CELL_SHIFT, z >> CELL_SHIFT);
        if self.large.is_empty() {
            for &idx in cell {
                let h = &heroes[idx as usize];
                if x >= h.low[0] && z >= h.low[1] && x <= h.high[0] && z <= h.high[1] {
                    if !visit(h) {
                        return;
                    }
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
            let h = &heroes[idx as usize];
            if x >= h.low[0] && z >= h.low[1] && x <= h.high[0] && z <= h.high[1] {
                if !visit(h) {
                    return;
                }
            }
        }
    }

    /// Returns `true` if any hero overlapping `[x0..=x1] × [z0..=z1]` satisfies `pred`.
    pub(super) fn any_in_box(
        &self,
        heroes: &[Hero],
        x0: i32,
        z0: i32,
        x1: i32,
        z1: i32,
        mut pred: impl FnMut(&Hero) -> bool,
    ) -> bool {
        if heroes.is_empty() || x1 < x0 || z1 < z0 {
            return false;
        }
        for &idx in &self.large {
            let h = &heroes[idx as usize];
            if x1 >= h.low[0] && z1 >= h.low[1] && x0 <= h.high[0] && z0 <= h.high[1] && pred(h) {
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
        if cells as usize > heroes.len() {
            return heroes.iter().any(|h| {
                x1 >= h.low[0] && z1 >= h.low[1] && x0 <= h.high[0] && z0 <= h.high[1] && pred(h)
            });
        }
        for bz in bz0..=bz1 {
            for bx in bx0..=bx1 {
                for &idx in self.bucket_slice(bx, bz) {
                    let h = &heroes[idx as usize];
                    if x1 >= h.low[0] && z1 >= h.low[1] && x0 <= h.high[0] && z0 <= h.high[1] && pred(h) {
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
        heroes: &[Hero],
        x0: i32,
        z0: i32,
        x1: i32,
        z1: i32,
        mut visit: impl FnMut(&Hero),
    ) {
        if heroes.is_empty() || x1 < x0 || z1 < z0 {
            return;
        }
        for &idx in &self.large {
            let h = &heroes[idx as usize];
            if x1 >= h.low[0] && z1 >= h.low[1] && x0 <= h.high[0] && z0 <= h.high[1] {
                visit(h);
            }
        }
        if self.buckets.is_empty() {
            return;
        }
        let bx0 = x0 >> CELL_SHIFT;
        let bx1 = x1 >> CELL_SHIFT;
        let bz0 = z0 >> CELL_SHIFT;
        let bz1 = z1 >> CELL_SHIFT;
        let cells = (i64::from(bx1) - i64::from(bx0) + 1).saturating_mul(i64::from(bz1) - i64::from(bz0) + 1);
        if cells as usize > heroes.len() {
            for h in heroes {
                if x1 >= h.low[0] && z1 >= h.low[1] && x0 <= h.high[0] && z0 <= h.high[1] {
                    visit(h);
                }
            }
            return;
        }
        for bz in bz0..=bz1 {
            for bx in bx0..=bx1 {
                for &idx in self.bucket_slice(bx, bz) {
                    let h = &heroes[idx as usize];
                    if x1 >= h.low[0] && z1 >= h.low[1] && x0 <= h.high[0] && z0 <= h.high[1] {
                        visit(h);
                    }
                }
            }
        }
    }

    /// Collects indices of all heroes overlapping `[x0..=x1] × [z0..=z1]` in exact ascending list order, deduplicated.
    pub(super) fn collect_in_box(&self, heroes: &[Hero], x0: i32, z0: i32, x1: i32, z1: i32, out: &mut Vec<u32>) {
        out.clear();
        if heroes.is_empty() || x1 < x0 || z1 < z0 {
            return;
        }
        let bx0 = x0 >> CELL_SHIFT;
        let bx1 = x1 >> CELL_SHIFT;
        let bz0 = z0 >> CELL_SHIFT;
        let bz1 = z1 >> CELL_SHIFT;
        let cells = (i64::from(bx1) - i64::from(bx0) + 1).saturating_mul(i64::from(bz1) - i64::from(bz0) + 1);
        if self.buckets.is_empty() || cells as usize > heroes.len() {
            for (i, h) in heroes.iter().enumerate() {
                if x1 >= h.low[0] && z1 >= h.low[1] && x0 <= h.high[0] && z0 <= h.high[1] {
                    out.push(i as u32);
                }
            }
            return;
        }
        for &idx in &self.large {
            let h = &heroes[idx as usize];
            if x1 >= h.low[0] && z1 >= h.low[1] && x0 <= h.high[0] && z0 <= h.high[1] {
                out.push(idx);
            }
        }
        for bz in bz0..=bz1 {
            for bx in bx0..=bx1 {
                for &idx in self.bucket_slice(bx, bz) {
                    let h = &heroes[idx as usize];
                    if x1 >= h.low[0] && z1 >= h.low[1] && x0 <= h.high[0] && z0 <= h.high[1] {
                        out.push(idx);
                    }
                }
            }
        }
        if bx0 != bx1 || bz0 != bz1 || !self.large.is_empty() {
            out.sort_unstable();
            out.dedup();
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
        self.buckets.capacity() * size_of::<Bucket>()
            + self.entries.capacity() * size_of::<u32>()
            + self.large.capacity() * size_of::<u32>()
            + self.authored.capacity() * size_of::<u32>()
            + self.house_hero_idx.capacity() * size_of::<u32>()
    }
}

/// Runs `f` with the current `heroes` slice and an up-to-date `HeroIndex`.
#[inline]
pub(super) fn with_hero_index<R>(f: impl FnOnce(&[Hero], &HeroIndex) -> R) -> R {
    STATE.with(|st| {
        let heroes = st.heroes.borrow();
        let epoch = st.hero_epoch.get();
        {
            let mut idx = st.hero_index.borrow_mut();
            idx.sync(&heroes, epoch);
        }
        let idx = st.hero_index.borrow();
        f(&heroes, &idx)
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
        let has_any = !idx.house_hero_idx.is_empty();
        if !has_any {
            return (false, Vec::new());
        }
        let mut matched = Vec::new();
        idx.collect_in_box(
            heroes,
            x0.saturating_sub(LOT_PAD),
            z0.saturating_sub(LOT_PAD),
            x1.saturating_add(LOT_PAD),
            z1.saturating_add(LOT_PAD),
            &mut matched,
        );
        let ids: Vec<u32> = matched
            .into_iter()
            .filter_map(|i| {
                let sort = heroes[i as usize].sort;
                (sort >= landmarks::HOUSES).then_some(sort)
            })
            .collect();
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

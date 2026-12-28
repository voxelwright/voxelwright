//! On-demand whole-building store with compact resident records and an LRU byte-budgeted cache (#2580).
//!
//! Keeps city-scale building records (`Site` + conservative reach) resident without constructing any
//! [`House`] geometry until a query actually enters its reach. Built houses are held in an intrusive
//! doubly-linked LRU store capped to a strict heap byte budget, and eviction + rebuild produces a
//! byte-identical house.

use std::collections::HashMap;
use std::mem::size_of;

use crate::fittings::{Fitting, FittingKey, PlacedFitting};
use crate::houses::{House, Ring, ShopUse, Site, make, record::LotLine, tuning};
use crate::landmarks::HOUSES;

/// Default LRU byte budget for built houses per Wasm instance (24 MiB; adjusted per tier by `world_budget`).
pub const DEFAULT_BUDGET_BYTES: usize = 24 << 20;

const FLAG_LET_OUT: u8 = 1 << 0;
const FLAG_FITTINGS_REGISTERED: u8 = 1 << 1;
const FLAG_FAILED: u8 = 1 << 2;
const FLAG_GENERAL_PLAN: u8 = 1 << 3;
const NONE_SLOT: u32 = u32::MAX;
const META_BUDGET_MIN: usize = 2 << 20;
const META_BUDGET_MAX: usize = 16 << 20;
/// Cap on resident per-house metadata + registered fitting sets so driving across the city
/// unloads distant houses' fittings instead of growing `crate::fittings` without limit (#2580).
const MAX_META_ENTRIES: usize = 2_048;

struct HouseRecord {
    site: Site,
    wing_idx: u16,
    flags: u8,
    slot: u32,
    meta_slot: u32,
}

impl HouseRecord {
    #[inline]
    fn let_out(&self) -> bool {
        self.flags & FLAG_LET_OUT != 0
    }

    #[inline]
    fn uses_general_plan(&self) -> bool {
        self.flags & FLAG_GENERAL_PLAN != 0
    }

    #[inline]
    fn fittings_registered(&self) -> bool {
        self.flags & FLAG_FITTINGS_REGISTERED != 0
    }

    #[inline]
    fn failed(&self) -> bool {
        self.flags & FLAG_FAILED != 0
    }

    #[inline]
    fn fitting_key(&self) -> u64 {
        if self.wing_idx == 0 {
            self.site.key
        } else {
            self.site.key ^ u64::from(self.wing_idx).wrapping_mul(0x9E37_79B9_7F4A_7C15)
        }
    }
}

/// Small per-house query results kept apart from heavy voxel solids so lamp scans, storefront
/// reads, glazing checks, and column reach rejections never force a house rebuild (#2580).
struct HouseMeta {
    lamps: Box<[[f32; 4]]>,
    fronts: Box<[[f32; 9]]>,
    actual_reach: [f32; 6],
    glass: u8,
}

impl HouseMeta {
    fn from_house(house: &House) -> Self {
        const M: f32 = 1.0 / super::Q;
        let lamps: Box<[[f32; 4]]> = house
            .lamps
            .iter()
            .map(|lamp| {
                let [a, y, o] = lamp.at.map(|v| v * M);
                [
                    a + house.origin[0],
                    y,
                    o + house.origin[1],
                    if lamp.hall { 6.0 } else if lamp.out { 4.0 } else { 2.0 } + lamp.warm,
                ]
            })
            .collect();
        let fronts: Box<[[f32; 9]]> = house
            .fronts
            .iter()
            .map(|f| {
                let (f, board) = (&f.glass, f.board.map_or([f32::NAN; 3], |[a, y, o]| [a * M + house.origin[0], y * M, o * M + house.origin[1]]));
                let mid = [0, 1].map(|i| (f.from[i] + f.to[i]) * 0.5 * M + house.origin[i]);
                [
                    mid[0],
                    mid[1],
                    f.n[0],
                    f.n[1],
                    (f.to[0] - f.from[0]).hypot(f.to[1] - f.from[1]) * M,
                    f.y[0] * M,
                    board[0],
                    board[1],
                    board[2],
                ]
            })
            .collect();
        Self {
            lamps,
            fronts,
            actual_reach: house.reach(),
            glass: house.glass,
        }
    }

    #[inline]
    fn heap_bytes(&self) -> usize {
        size_of::<Self>()
            + self.lamps.len() * size_of::<[f32; 4]>()
            + self.fronts.len() * size_of::<[f32; 9]>()
    }
}

struct MetaSlot {
    house_idx: u32,
    bytes: usize,
    fitting_count: u32,
    prev: u32,
    next: u32,
    meta: Option<HouseMeta>,
}

struct CacheSlot {
    house_idx: u32,
    bytes: usize,
    prev: u32,
    next: u32,
    protected: bool,
    house: Option<House>,
}

fn hung_keyed(house: &House, site: &Site) -> Vec<(FittingKey, PlacedFitting)> {
    let turn = f64::from(site.turn) * 1e-6;
    let (s, c) = turn.sin_cos();
    let yaw = crate::fittings::radians_to_yaw16(-turn as f32);
    let fkey = if house.fitting_key != 0 { house.fitting_key } else { site.key };
    let mut out = Vec::with_capacity(house.fittings.len());
    for (n, f) in house.fittings.iter().enumerate() {
        let [a, y, o] = f.at.map(|v| f64::from(v) * 0.25);
        let [x, z] = site.corner.map(|v| f64::from(v) * 0.1);
        let Some(at) = crate::fittings::cells_to_pos32([x + a * c - o * s, f64::from(site.foot) + y, z + a * s + o * c]) else {
            continue;
        };
        let ord = n as u32;
        out.push(((fkey, ord), PlacedFitting::from_fitting(fkey, ord, f, at, yaw)));
    }
    out
}

#[inline]
fn house_column_presence(h: &House, u: f32, w: f32, s_m: f32) -> u8 {
    let r = h.reach();
    if u < r[0] || u >= r[3] || w < r[2] || w >= r[5] {
        return 0;
    }
    let (a, o) = h.at(u, w);
    let some = h.over(a, o);
    if !some.is_empty() {
        let bit = super::level(s_m * super::Q);
        let mut has_solid = false;
        h.each(
            some,
            (a, o),
            [f32::NEG_INFINITY, f32::INFINITY],
            bit,
            bit == super::NEAREST,
            |kind, _, _, _| {
                if kind != 0 {
                    has_solid = true;
                }
            },
        );
        if has_solid {
            return 3;
        }
    }
    if h.in_lot(u, w) {
        return 2;
    }
    if s_m <= 0.21 && h.fine_within((u, w), s_m * 0.75, [r[1], r[4]], s_m) {
        return 2;
    }
    if h.clears(u, w) {
        return 1;
    }
    0
}

#[inline]
fn house_cache_cost(h: &House) -> usize {
    size_of::<House>()
        + h.heap_bytes()
        + h.fittings.capacity() * size_of::<Fitting>()
        + h.rings.capacity() * size_of::<Ring>()
}

#[inline]
fn mix64(mut h: u64, v: u64) -> u64 {
    h ^= v;
    h = h.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    h ^ (h >> 31)
}

pub(crate) struct HouseStore {
    entries: Vec<HouseRecord>,
    /// Parallel hot reach array `[u0, y0, w0, u1, y1, w1]` (landmark-local metres).
    reaches: Vec<[f32; 6]>,
    /// Parallel landmark-local `(u, w)` origins (metres).
    origins: Vec<[f32; 2]>,
    /// Sorted deduplicated `Site::key` list for O(log N) `built_over`.
    sorted_keys: Vec<u64>,
    /// Deterministic 64-bit signature of every house's `(cell_x, cell_z, turn, width, depth, let_out)`.
    lot_sig: u64,
    /// Optional `HSU1` corner-shop override so eviction + rebuild reproduces the exact corner shops.
    fitted_shop: Option<(usize, [ShopUse; 3])>,
    /// `(fitting_key, count)` for houses whose fittings were registered without a `MetaSlot`.
    unslotted_fittings: Vec<(u64, u32)>,
    /// `(fitting_key, count)` for houses whose `MetaSlot` was LRU-evicted and whose fittings
    /// should be unloaded from `crate::fittings` outside the `REGISTRY` borrow (preserving damage).
    pending_unloaded_fittings: Vec<(u64, u32)>,
    // Scan-resistant 2-segment SLRU cache for built House solids:
    // - `protected` (75% of budget, LRU eviction -> demotes to probation)
    // - `probation` (remaining budget, MRU eviction on scan so cyclic sweeps keep the cached working set)
    slots: Vec<CacheSlot>,
    free_slots: Vec<u32>,
    prot_head: u32,
    prot_tail: u32,
    prot_bytes: usize,
    prob_head: u32,
    prob_tail: u32,
    used_bytes: usize,
    budget_bytes: usize,
    built_count: usize,
    total_builds: usize,
    failed_builds: usize,
    // Separate lightweight LRU cache for lamps/fronts/reach/glass (~0.6 KiB/tower).
    meta_slots: Vec<MetaSlot>,
    free_meta_slots: Vec<u32>,
    meta_head: u32,
    meta_tail: u32,
    meta_count: usize,
    meta_used_bytes: usize,
    meta_budget_bytes: usize,
}

impl Default for HouseStore {
    fn default() -> Self {
        Self::new(DEFAULT_BUDGET_BYTES)
    }
}

#[inline]
fn meta_budget_for(solids_budget: usize) -> usize {
    (solids_budget / 4).clamp(META_BUDGET_MIN, META_BUDGET_MAX)
}

impl HouseStore {
    pub(crate) fn new(budget_bytes: usize) -> Self {
        Self {
            entries: Vec::new(),
            reaches: Vec::new(),
            origins: Vec::new(),
            sorted_keys: Vec::new(),
            lot_sig: 0,
            fitted_shop: None,
            unslotted_fittings: Vec::new(),
            pending_unloaded_fittings: Vec::new(),
            slots: Vec::new(),
            free_slots: Vec::new(),
            prot_head: NONE_SLOT,
            prot_tail: NONE_SLOT,
            prot_bytes: 0,
            prob_head: NONE_SLOT,
            prob_tail: NONE_SLOT,
            used_bytes: 0,
            budget_bytes,
            built_count: 0,
            total_builds: 0,
            failed_builds: 0,
            meta_slots: Vec::new(),
            free_meta_slots: Vec::new(),
            meta_head: NONE_SLOT,
            meta_tail: NONE_SLOT,
            meta_count: 0,
            meta_used_bytes: 0,
            meta_budget_bytes: meta_budget_for(budget_bytes),
        }
    }

    #[inline]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    #[inline]
    fn idx_of(&self, id: u32) -> Option<usize> {
        let idx = id.checked_sub(HOUSES)? as usize;
        (idx < self.entries.len()).then_some(idx)
    }

    /// Clears all records, metadata cache, and cached houses, returning the `(fitting_key, count)` spans to remove from `crate::fittings`.
    pub(crate) fn clear(&mut self) -> Vec<(u64, u32)> {
        let mut to_remove = std::mem::take(&mut self.unslotted_fittings);
        to_remove.append(&mut self.pending_unloaded_fittings);
        for rec in &self.meta_slots {
            if rec.meta.is_some() && rec.fitting_count > 0 {
                if let Some(entry) = self.entries.get(rec.house_idx as usize) {
                    if entry.fittings_registered() {
                        to_remove.push((entry.fitting_key(), rec.fitting_count));
                    }
                }
            }
        }
        self.entries.clear();
        self.reaches.clear();
        self.origins.clear();
        self.sorted_keys.clear();
        self.lot_sig = 0;
        self.fitted_shop = None;
        self.slots.clear();
        self.free_slots.clear();
        self.prot_head = NONE_SLOT;
        self.prot_tail = NONE_SLOT;
        self.prot_bytes = 0;
        self.prob_head = NONE_SLOT;
        self.prob_tail = NONE_SLOT;
        self.used_bytes = 0;
        self.built_count = 0;
        self.total_builds = 0;
        self.failed_builds = 0;
        self.meta_slots.clear();
        self.free_meta_slots.clear();
        self.meta_head = NONE_SLOT;
        self.meta_tail = NONE_SLOT;
        self.meta_count = 0;
        self.meta_used_bytes = 0;
        to_remove
    }

    /// Drains fitting spans for houses evicted from `meta_slots` so the caller can remove them
    /// from `crate::fittings` outside the `REGISTRY` borrow.
    pub(crate) fn take_unloaded_fittings(&mut self) -> Vec<(u64, u32)> {
        std::mem::take(&mut self.pending_unloaded_fittings)
    }

    /// Replaces all resident house records without building any `House` (except caching/registering an
    /// already-validated `HSU1` fitted corner house if supplied). Returns:
    /// - placements `(id, cell_xz, foot, turn)` in input order
    /// - old `(fitting_key, count)` spans to remove from `crate::fittings`
    /// - any newly registered `PlacedFitting`s (only from `fitted`, empty otherwise).
    pub(crate) fn raise(
        &mut self,
        sites: &[Site],
        mut fitted: Option<(usize, [ShopUse; 3], House)>,
    ) -> (Vec<(u32, [i32; 2], i32, i32)>, Vec<(u64, u32)>, Vec<(FittingKey, PlacedFitting)>) {
        let old_fittings = self.clear();
        let n = sites.len();
        let mut stood = Vec::with_capacity(n);
        let mut new_fittings = Vec::new();
        if n == 0 {
            return (stood, old_fittings, new_fittings);
        }

        self.entries.reserve_exact(n);
        self.reaches.reserve_exact(n);
        self.origins.reserve_exact(n);
        let mut keys = Vec::with_capacity(n);
        let mut key_counts: HashMap<u64, u16> = HashMap::new();
        let active_tuning = tuning::active();
        let mut sig = 0x517C_C1B7_2722_0A95u64;

        for (i, site) in sites.iter().enumerate() {
            let id = HOUSES.wrapping_add(i as u32);
            let cell = site.corner.map(|v| v.div_euclid(10));
            let origin = site.origin();
            let reach = site.conservative_reach(origin, active_tuning);
            // (One with shops of its own fitted out lets none.)
            let let_out = site.let_out() && fitted.as_ref().is_none_or(|(at, ..)| *at != i);
            let general_plan = site.uses_general_plan();
            let wing_idx = {
                let entry = key_counts.entry(site.key).or_insert(0);
                let cur = *entry;
                *entry = entry.saturating_add(1);
                cur
            };
            let flags = (if let_out { FLAG_LET_OUT } else { 0 })
                | (if general_plan { FLAG_GENERAL_PLAN } else { 0 });
            self.entries.push(HouseRecord {
                site: site.clone(),
                wing_idx,
                flags,
                slot: NONE_SLOT,
                meta_slot: NONE_SLOT,
            });
            self.reaches.push(reach);
            self.origins.push(origin);
            keys.push(site.key);

            sig = mix64(sig, (cell[0] as u32 as u64) | ((cell[1] as u32 as u64) << 32));
            sig = mix64(sig, (site.turn as u32 as u64) | ((site.width as u16 as u64) << 32) | ((site.depth as u16 as u64) << 48));
            sig = mix64(sig, u64::from(let_out));

            stood.push((id, cell, site.foot, site.turn));
        }

        keys.sort_unstable();
        keys.dedup();
        keys.shrink_to_fit();
        self.sorted_keys = keys;
        self.lot_sig = sig;

        if let Some((idx, uses, mut house)) = fitted.take() {
            if let Some(entry) = self.entries.get_mut(idx) {
                self.fitted_shop = Some((idx, uses));
                let origin = self.origins[idx];
                let fkey = entry.fitting_key();
                house.origin = origin;
                house.key = entry.site.key;
                house.fitting_key = fkey;
                new_fittings.extend(hung_keyed(&house, &entry.site));
                entry.flags |= FLAG_FITTINGS_REGISTERED;
                let fitting_count = house.fittings.len() as u32;
                self.store_meta(idx, HouseMeta::from_house(&house), fitting_count);
                self.insert_cached(idx, house);
            }
        }

        (stood, old_fittings, new_fittings)
    }

    #[inline]
    pub(crate) fn reach(&self, id: u32) -> Option<[f32; 6]> {
        let idx = self.idx_of(id)?;
        self.reaches.get(idx).copied()
    }

    #[inline]
    pub(crate) fn built_over(&self, key: u64) -> bool {
        self.sorted_keys.binary_search(&key).is_ok()
    }

    #[inline]
    pub(crate) fn lot(&self, id: u32) -> Option<[f64; 2]> {
        let idx = self.idx_of(id)?;
        let s = &self.entries[idx].site;
        Some([f64::from(s.width) / 4.0, f64::from(s.depth) / 4.0])
    }

    #[inline]
    pub(crate) fn let_out(&self, id: u32) -> bool {
        self.idx_of(id).is_some_and(|idx| self.entries[idx].let_out())
    }

    #[inline]
    pub(crate) fn uses_general_plan(&self, id: u32) -> bool {
        self.idx_of(id).is_some_and(|idx| self.entries[idx].uses_general_plan())
    }

    #[inline]
    pub(crate) fn lot_sig(&self) -> u64 {
        self.lot_sig
    }

    #[inline]
    pub(crate) fn in_lot(&self, id: u32, u: f32, w: f32) -> bool {
        let Some(idx) = self.idx_of(id) else { return false };
        self.entries[idx].site.in_lot(self.origins[idx], u, w)
    }

    /// Fast pre-check before building for `apron_cap_at`: general-plan buildings (`outline.is_some()`) and interior columns never have an apron cap.
    #[inline]
    pub(crate) fn may_have_apron(&self, id: u32, u: f32, w: f32) -> bool {
        let Some(idx) = self.idx_of(id) else { return false };
        let rec = &self.entries[idx];
        if rec.uses_general_plan() {
            return false;
        }
        if (rec.site.streets & !rec.site.extras.wing_seams) == 0 {
            return false;
        }
        !rec.site.in_lot(self.origins[idx], u, w)
    }

    pub(crate) fn survey_lot(&self, id: u32) -> Option<(u64, Vec<LotLine>)> {
        let idx = self.idx_of(id)?;
        let s = &self.entries[idx].site;
        Some((s.key, s.lot_lines()))
    }

    /// All house lot lines in `(key, id)` placement order, without building any house.
    pub(crate) fn lot_lines(&self) -> Vec<Vec<LotLine>> {
        let mut order: Vec<(u64, usize)> = self
            .entries
            .iter()
            .enumerate()
            .map(|(i, e)| (e.site.key, i))
            .collect();
        order.sort_unstable();
        order.into_iter().map(|(_, i)| self.entries[i].site.lot_lines()).collect()
    }

    /// Lot lines for a specific list of house IDs (caller supplies them in hero placement order).
    pub(crate) fn lot_lines_for_ids(&self, ids: &[u32]) -> Vec<Vec<LotLine>> {
        ids.iter()
            .filter_map(|&id| self.idx_of(id).map(|i| self.entries[i].site.lot_lines()))
            .collect()
    }

    /// Runs `f` on the built `House` for `id`, building it on demand if not cached and updating LRU order.
    /// Strictly respects `budget_bytes` even if a single house exceeds `budget_bytes`.
    /// Returns `(result, new_fittings_to_register)` — caller registers any returned fittings outside `REGISTRY`.
    pub(crate) fn with_house<R>(&mut self, id: u32, f: impl FnOnce(&House) -> R) -> Option<(R, Vec<(FittingKey, PlacedFitting)>)> {
        let idx = self.idx_of(id)?;
        let slot = self.entries[idx].slot;
        if slot != NONE_SLOT {
            self.touch(slot);
            let mut new_fittings = Vec::new();
            let need_meta = !self.entries[idx].fittings_registered() || self.entries[idx].meta_slot == NONE_SLOT;
            if need_meta {
                let (meta, fcount) = {
                    let house = self.slots[slot as usize].house.as_ref()?;
                    if !self.entries[idx].fittings_registered() {
                        new_fittings.extend(hung_keyed(house, &self.entries[idx].site));
                    }
                    (HouseMeta::from_house(house), house.fittings.len() as u32)
                };
                self.entries[idx].flags |= FLAG_FITTINGS_REGISTERED;
                self.store_meta(idx, meta, fcount);
            } else {
                let mslot = self.entries[idx].meta_slot;
                self.touch_meta(mslot);
            }
            let house = self.slots[slot as usize].house.as_ref()?;
            return Some((f(house), new_fittings));
        }
        if self.entries[idx].failed() {
            return None;
        }

        let Some(mut house) = self.build_entry(idx) else {
            self.entries[idx].flags |= FLAG_FAILED;
            self.failed_builds += 1;
            return None;
        };

        let origin = self.origins[idx];
        let fkey = self.entries[idx].fitting_key();
        house.origin = origin;
        house.key = self.entries[idx].site.key;
        house.fitting_key = fkey;

        #[cfg(debug_assertions)]
        {
            debug_assert_eq!(house.let_out, self.entries[idx].let_out(), "let_out mismatch for house {idx}");
            let actual = house.reach();
            let bound = self.reaches[idx];
            debug_assert!(
                bound[0] <= actual[0] + 1e-3
                    && bound[1] <= actual[1] + 1e-3
                    && bound[2] <= actual[2] + 1e-3
                    && bound[3] >= actual[3] - 1e-3
                    && bound[4] >= actual[4] - 1e-3
                    && bound[5] >= actual[5] - 1e-3,
                "conservative reach {bound:?} does not enclose actual {actual:?} for house {idx} (style={}, form={})",
                self.entries[idx].site.style,
                self.entries[idx].site.form.is_some(),
            );
        }

        let mut new_fittings = Vec::new();
        let fitting_count = house.fittings.len() as u32;
        if !self.entries[idx].fittings_registered() {
            new_fittings.extend(hung_keyed(&house, &self.entries[idx].site));
            self.entries[idx].flags |= FLAG_FITTINGS_REGISTERED;
        }
        self.total_builds += 1;

        let cost = house_cache_cost(&house);
        self.store_meta(idx, HouseMeta::from_house(&house), fitting_count);
        if cost <= self.budget_bytes {
            let slot = self.insert_cached(idx, house).expect("cost <= budget_bytes fits after eviction");
            let h = self.slots[slot as usize].house.as_ref()?;
            Some((f(h), new_fittings))
        } else {
            // Respect strict byte budget: answer this query transiently and drop without storing.
            let res = f(&house);
            Some((res, new_fittings))
        }
    }

    /// Reads lightweight metadata (`lamps`, `fronts`, `glass`, `actual_reach`) for `id`, building
    /// transiently on a miss without evicting hot solids from the main cache.
    fn with_meta<R>(&mut self, id: u32, f: impl FnOnce(&HouseMeta) -> R) -> Option<(R, Vec<(FittingKey, PlacedFitting)>)> {
        let idx = self.idx_of(id)?;
        let mslot = self.entries[idx].meta_slot;
        if mslot != NONE_SLOT {
            self.touch_meta(mslot);
            let meta = self.meta_slots[mslot as usize].meta.as_ref()?;
            return Some((f(meta), Vec::new()));
        }
        // If solids are already cached, populate meta (and re-register unloaded fittings) without rebuilding.
        let slot = self.entries[idx].slot;
        if slot != NONE_SLOT {
            let mut new_fittings = Vec::new();
            let (meta, fcount) = {
                let house = self.slots[slot as usize].house.as_ref()?;
                if !self.entries[idx].fittings_registered() {
                    new_fittings.extend(hung_keyed(house, &self.entries[idx].site));
                }
                (HouseMeta::from_house(house), house.fittings.len() as u32)
            };
            self.entries[idx].flags |= FLAG_FITTINGS_REGISTERED;
            let res = f(&meta);
            self.store_meta(idx, meta, fcount);
            return Some((res, new_fittings));
        }
        if self.entries[idx].failed() {
            return None;
        }
        let Some(mut house) = self.build_entry(idx) else {
            self.entries[idx].flags |= FLAG_FAILED;
            self.failed_builds += 1;
            return None;
        };
        let origin = self.origins[idx];
        let fkey = self.entries[idx].fitting_key();
        house.origin = origin;
        house.key = self.entries[idx].site.key;
        house.fitting_key = fkey;

        let mut new_fittings = Vec::new();
        let fitting_count = house.fittings.len() as u32;
        if !self.entries[idx].fittings_registered() {
            new_fittings.extend(hung_keyed(&house, &self.entries[idx].site));
            self.entries[idx].flags |= FLAG_FITTINGS_REGISTERED;
        }
        self.total_builds += 1;

        let meta = HouseMeta::from_house(&house);
        let res = f(&meta);
        self.store_meta(idx, meta, fitting_count);
        // Only retain the built solids if there is free budget headroom; never evict hot solids for a metadata scan.
        let cost = house_cache_cost(&house);
        if self.used_bytes + cost <= self.budget_bytes {
            let _ = self.insert_cached(idx, house);
        }
        Some((res, new_fittings))
    }

    pub(crate) fn lamp(&mut self, id: u32, i: usize) -> (Option<[f32; 4]>, Vec<(FittingKey, PlacedFitting)>) {
        self.with_meta(id, |m| m.lamps.get(i).copied())
            .unwrap_or((None, Vec::new()))
    }

    pub(crate) fn house_front(&mut self, id: u32, k: usize) -> (Option<[f32; 9]>, Vec<(FittingKey, PlacedFitting)>) {
        self.with_meta(id, |m| m.fronts.get(k).copied())
            .unwrap_or((None, Vec::new()))
    }

    pub(crate) fn is_coated(&mut self, id: u32) -> (bool, Vec<(FittingKey, PlacedFitting)>) {
        let Some(idx) = self.idx_of(id) else { return (false, Vec::new()) };
        if !self.entries[idx].uses_general_plan() {
            return (false, Vec::new());
        }
        self.with_meta(id, |m| m.glass != 0)
            .unwrap_or((false, Vec::new()))
    }

    /// Ensures house `id`'s fittings have been collected if not already registered, touching
    /// its metadata slot so nearby houses' fittings stay warm in the LRU.
    pub(crate) fn ensure_fittings(&mut self, id: u32) -> Vec<(FittingKey, PlacedFitting)> {
        let Some(idx) = self.idx_of(id) else { return Vec::new() };
        if self.entries[idx].fittings_registered() {
            let mslot = self.entries[idx].meta_slot;
            if mslot != NONE_SLOT {
                self.touch_meta(mslot);
            }
            return Vec::new();
        }
        if self.entries[idx].failed() {
            return Vec::new();
        }
        self.with_meta(id, |_| ()).map_or_else(Vec::new, |(_, f)| f)
    }

    /// Evaluates what actually stands over column `(u, w)` (metres, cell size `s_m`) for house `id`:
    /// - `3`: actual solid geometry stands over `(u, w)` at `s_m`
    /// - `2`: inside the lot (`in_lot`, owns air / digs) or fine trim within `quarters` reach
    /// - `1`: outside the lot, only clears/aprons pavement (`clears`)
    /// - `0`: outside actual `House::reach()` or nothing stands/clears at `(u, w)`
    pub(crate) fn column_presence(&mut self, id: u32, u: f32, w: f32, s_m: f32) -> (u8, Vec<(FittingKey, PlacedFitting)>) {
        let Some(idx) = self.idx_of(id) else { return (0, Vec::new()) };
        let r = self.reaches[idx];
        if u < r[0] || u >= r[3] || w < r[2] || w >= r[5] {
            return (0, Vec::new());
        }
        // Fast reject via cached actual reach without rebuilding an evicted house.
        let mslot = self.entries[idx].meta_slot;
        if mslot != NONE_SLOT {
            if let Some(meta) = self.meta_slots[mslot as usize].meta.as_ref() {
                let ar = meta.actual_reach;
                if u < ar[0] || u >= ar[3] || w < ar[2] || w >= ar[5] {
                    return (0, Vec::new());
                }
            }
        }
        self.with_house(id, |h| house_column_presence(h, u, w, s_m))
            .unwrap_or((0, Vec::new()))
    }

    fn build_entry(&self, idx: usize) -> Option<House> {
        let site = &self.entries[idx].site;
        if !site.can_build() {
            return None;
        }
        if let Some((fitted_idx, uses)) = self.fitted_shop {
            if fitted_idx == idx {
                return House::brick_with_corner_shops(site, uses);
            }
        }
        Some(make(site))
    }

    #[inline]
    fn prot_limit(&self) -> usize {
        (self.budget_bytes * 3) / 4
    }

    fn link_prob_head(&mut self, slot: u32) {
        self.slots[slot as usize].protected = false;
        self.slots[slot as usize].prev = NONE_SLOT;
        self.slots[slot as usize].next = self.prob_head;
        if self.prob_head != NONE_SLOT {
            self.slots[self.prob_head as usize].prev = slot;
        } else {
            self.prob_tail = slot;
        }
        self.prob_head = slot;
    }

    fn link_prot_head(&mut self, slot: u32) {
        self.slots[slot as usize].protected = true;
        self.slots[slot as usize].prev = NONE_SLOT;
        self.slots[slot as usize].next = self.prot_head;
        if self.prot_head != NONE_SLOT {
            self.slots[self.prot_head as usize].prev = slot;
        } else {
            self.prot_tail = slot;
        }
        self.prot_head = slot;
    }

    fn unlink_slot(&mut self, slot: u32) {
        let prev = self.slots[slot as usize].prev;
        let next = self.slots[slot as usize].next;
        let protected = self.slots[slot as usize].protected;
        if prev != NONE_SLOT {
            self.slots[prev as usize].next = next;
        } else if protected {
            self.prot_head = next;
        } else {
            self.prob_head = next;
        }
        if next != NONE_SLOT {
            self.slots[next as usize].prev = prev;
        } else if protected {
            self.prot_tail = prev;
        } else {
            self.prob_tail = prev;
        }
        self.slots[slot as usize].prev = NONE_SLOT;
        self.slots[slot as usize].next = NONE_SLOT;
    }

    fn demote_prot_excess(&mut self, keep_slot: u32) {
        let limit = self.prot_limit();
        while self.prot_bytes > limit && self.prot_tail != NONE_SLOT && self.prot_tail != keep_slot {
            let tail = self.prot_tail;
            let bytes = self.slots[tail as usize].bytes;
            self.unlink_slot(tail);
            self.prot_bytes = self.prot_bytes.saturating_sub(bytes);
            self.link_prob_head(tail);
        }
    }

    fn insert_cached(&mut self, house_idx: usize, house: House) -> Option<u32> {
        let cost = house_cache_cost(&house);
        if cost > self.budget_bytes {
            return None;
        }
        while self.used_bytes + cost > self.budget_bytes {
            if !self.evict_one() {
                break;
            }
        }
        let slot = if let Some(s) = self.free_slots.pop() {
            self.slots[s as usize] = CacheSlot {
                house_idx: house_idx as u32,
                bytes: cost,
                prev: NONE_SLOT,
                next: NONE_SLOT,
                protected: false,
                house: Some(house),
            };
            s
        } else {
            let s = self.slots.len() as u32;
            self.slots.push(CacheSlot {
                house_idx: house_idx as u32,
                bytes: cost,
                prev: NONE_SLOT,
                next: NONE_SLOT,
                protected: false,
                house: Some(house),
            });
            s
        };
        self.link_prob_head(slot);
        self.entries[house_idx].slot = slot;
        self.used_bytes += cost;
        self.built_count += 1;
        Some(slot)
    }

    #[inline]
    fn touch(&mut self, slot: u32) {
        if self.slots[slot as usize].protected {
            if slot == self.prot_head {
                return;
            }
            self.unlink_slot(slot);
            self.link_prot_head(slot);
            return;
        }
        // Second hit while in probation promotes to protected (hot working set).
        let bytes = self.slots[slot as usize].bytes;
        self.unlink_slot(slot);
        self.prot_bytes += bytes;
        self.link_prot_head(slot);
        self.demote_prot_excess(slot);
    }

    /// Scan-resistant eviction: evicts MRU from probation (`prob_head`) first so cyclic scans
    /// larger than the cache keep earlier entries resident instead of thrashing 100%, falling
    /// back to protected LRU (`prot_tail`) when probation is empty.
    fn evict_one(&mut self) -> bool {
        let slot = if self.prob_head != NONE_SLOT {
            self.prob_head
        } else if self.prot_tail != NONE_SLOT {
            self.prot_tail
        } else {
            return false;
        };
        let protected = self.slots[slot as usize].protected;
        self.unlink_slot(slot);
        let rec = &mut self.slots[slot as usize];
        let house_idx = rec.house_idx as usize;
        let bytes = rec.bytes;
        rec.house = None;
        rec.bytes = 0;
        rec.protected = false;
        if let Some(entry) = self.entries.get_mut(house_idx) {
            entry.slot = NONE_SLOT;
        }
        if protected {
            self.prot_bytes = self.prot_bytes.saturating_sub(bytes);
        }
        self.used_bytes = self.used_bytes.saturating_sub(bytes);
        self.built_count = self.built_count.saturating_sub(1);
        self.free_slots.push(slot);
        true
    }

    fn store_meta(&mut self, house_idx: usize, meta: HouseMeta, fitting_count: u32) {
        let existing = self.entries[house_idx].meta_slot;
        if existing != NONE_SLOT {
            let old_bytes = self.meta_slots[existing as usize].bytes;
            let new_bytes = meta.heap_bytes();
            self.meta_slots[existing as usize].meta = Some(meta);
            self.meta_slots[existing as usize].bytes = new_bytes;
            self.meta_slots[existing as usize].fitting_count = fitting_count;
            self.meta_used_bytes = self.meta_used_bytes.saturating_sub(old_bytes) + new_bytes;
            self.touch_meta(existing);
            while (self.meta_used_bytes > self.meta_budget_bytes || self.meta_count > MAX_META_ENTRIES)
                && self.meta_tail != NONE_SLOT
                && self.meta_tail != existing
            {
                self.evict_meta_tail();
            }
            return;
        }
        let bytes = meta.heap_bytes();
        if bytes > self.meta_budget_bytes {
            if fitting_count > 0 {
                self.unslotted_fittings.push((self.entries[house_idx].fitting_key(), fitting_count));
            }
            return;
        }
        while (self.meta_used_bytes + bytes > self.meta_budget_bytes || self.meta_count >= MAX_META_ENTRIES)
            && self.meta_tail != NONE_SLOT
        {
            self.evict_meta_tail();
        }
        let slot = if let Some(s) = self.free_meta_slots.pop() {
            self.meta_slots[s as usize] = MetaSlot {
                house_idx: house_idx as u32,
                bytes,
                fitting_count,
                prev: NONE_SLOT,
                next: self.meta_head,
                meta: Some(meta),
            };
            s
        } else {
            let s = self.meta_slots.len() as u32;
            self.meta_slots.push(MetaSlot {
                house_idx: house_idx as u32,
                bytes,
                fitting_count,
                prev: NONE_SLOT,
                next: self.meta_head,
                meta: Some(meta),
            });
            s
        };
        if self.meta_head != NONE_SLOT {
            self.meta_slots[self.meta_head as usize].prev = slot;
        } else {
            self.meta_tail = slot;
        }
        self.meta_head = slot;
        self.entries[house_idx].meta_slot = slot;
        self.meta_count += 1;
        self.meta_used_bytes += bytes;
    }

    #[inline]
    fn touch_meta(&mut self, slot: u32) {
        if slot == self.meta_head {
            return;
        }
        let prev = self.meta_slots[slot as usize].prev;
        let next = self.meta_slots[slot as usize].next;
        if prev != NONE_SLOT {
            self.meta_slots[prev as usize].next = next;
        }
        if next != NONE_SLOT {
            self.meta_slots[next as usize].prev = prev;
        } else {
            self.meta_tail = prev;
        }
        self.meta_slots[slot as usize].prev = NONE_SLOT;
        self.meta_slots[slot as usize].next = self.meta_head;
        if self.meta_head != NONE_SLOT {
            self.meta_slots[self.meta_head as usize].prev = slot;
        }
        self.meta_head = slot;
    }

    fn evict_meta_tail(&mut self) {
        let slot = self.meta_tail;
        if slot == NONE_SLOT {
            return;
        }
        let prev = self.meta_slots[slot as usize].prev;
        if prev != NONE_SLOT {
            self.meta_slots[prev as usize].next = NONE_SLOT;
        } else {
            self.meta_head = NONE_SLOT;
        }
        self.meta_tail = prev;
        let rec = &mut self.meta_slots[slot as usize];
        let house_idx = rec.house_idx as usize;
        let bytes = rec.bytes;
        let fcount = rec.fitting_count;
        rec.meta = None;
        rec.bytes = 0;
        rec.fitting_count = 0;
        rec.prev = NONE_SLOT;
        rec.next = NONE_SLOT;
        if let Some(entry) = self.entries.get_mut(house_idx) {
            entry.meta_slot = NONE_SLOT;
            if entry.fittings_registered() {
                entry.flags &= !FLAG_FITTINGS_REGISTERED;
                if fcount > 0 {
                    self.pending_unloaded_fittings.push((entry.fitting_key(), fcount));
                }
            }
        }
        self.meta_count = self.meta_count.saturating_sub(1);
        self.meta_used_bytes = self.meta_used_bytes.saturating_sub(bytes);
        self.free_meta_slots.push(slot);
    }

    pub(crate) fn set_budget(&mut self, bytes: usize) {
        self.budget_bytes = bytes;
        self.meta_budget_bytes = meta_budget_for(bytes);
        self.demote_prot_excess(NONE_SLOT);
        while self.used_bytes > self.budget_bytes {
            if !self.evict_one() {
                break;
            }
        }
        while self.meta_used_bytes > self.meta_budget_bytes && self.meta_tail != NONE_SLOT {
            self.evict_meta_tail();
        }
    }

    #[inline]
    pub(crate) fn budget_bytes(&self) -> usize {
        self.budget_bytes
    }

    #[inline]
    pub(crate) fn cache_heap_bytes(&self) -> usize {
        self.used_bytes
    }

    #[inline]
    pub(crate) fn built_count(&self) -> usize {
        self.built_count
    }

    #[inline]
    pub(crate) fn total_builds(&self) -> usize {
        self.total_builds
    }

    #[inline]
    pub(crate) fn failed_builds(&self) -> usize {
        self.failed_builds
    }

    pub(crate) fn records_heap_bytes(&self) -> usize {
        let forms: usize = self
            .entries
            .iter()
            .filter_map(|e| e.site.form.as_deref())
            .map(|f| size_of::<super::Form>() + f.heap_bytes())
            .sum();
        self.entries.capacity() * size_of::<HouseRecord>()
            + self.reaches.capacity() * size_of::<[f32; 6]>()
            + self.origins.capacity() * size_of::<[f32; 2]>()
            + self.sorted_keys.capacity() * size_of::<u64>()
            + self.slots.capacity() * size_of::<CacheSlot>()
            + self.free_slots.capacity() * size_of::<u32>()
            + self.meta_slots.capacity() * size_of::<MetaSlot>()
            + self.free_meta_slots.capacity() * size_of::<u32>()
            + self.meta_used_bytes
            + self.unslotted_fittings.capacity() * size_of::<(u64, u32)>()
            + self.pending_unloaded_fittings.capacity() * size_of::<(u64, u32)>()
            + forms
    }

    pub(crate) fn total_heap_bytes(&self) -> usize {
        self.records_heap_bytes() + self.used_bytes
    }
}

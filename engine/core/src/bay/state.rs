//! Unified thread-local `BayState` for generic voxel-pack storage, caches, and mode flags (#1499).
//!
//! Consolidates the 19 previously scattered `thread_local!` statics into a single explicit struct
//! with atomic `clear()` and `reset()` operations.

use super::*;
use std::cell::{Cell, RefCell};

#[derive(Clone, Copy)]
pub(super) struct FootingEntry {
    pub(super) x: i32,
    pub(super) z: i32,
    pub(super) epoch: u32,
    pub(super) y: i32,
    pub(super) paved: bool,
}

impl FootingEntry {
    pub(super) const EMPTY: Self = Self { x: 0, z: 0, epoch: 0, y: 0, paved: false };
}

#[derive(Clone, Copy)]
pub(super) struct GroundEntry {
    pub(super) x: i32,
    pub(super) z: i32,
    pub(super) epoch: u32,
    pub(super) y: i32,
}

impl GroundEntry {
    pub(super) const EMPTY: Self = Self { x: 0, z: 0, epoch: 0, y: 0 };
}

#[derive(Clone, Copy)]
pub(super) struct UnderEntry {
    pub(super) x: i32,
    pub(super) y: i32,
    pub(super) z: i32,
    pub(super) depth: i32,
    pub(super) epoch: u32,
    pub(super) hit: i32,
}

impl UnderEntry {
    pub(super) const EMPTY: Self = Self { x: 0, y: 0, z: 0, depth: 0, epoch: 0, hit: i32::MIN };
}

/// Direct-mapped cache entry for `Pack::resolve_kerb_global` on L0 fine packs (`gstep == 10`, #2855).
/// `sdf = f32::NAN` represents `None`.
#[derive(Clone, Copy)]
pub(super) struct KerbEntry {
    pub(super) x: i32,
    pub(super) z: i32,
    pub(super) epoch: u32,
    pub(super) sdf: f32,
}

impl KerbEntry {
    pub(super) const EMPTY: Self = Self { x: 0, z: 0, epoch: 0, sdf: f32::NAN };
}

pub(super) const SOLID_CACHE_DESKTOP: usize = 8192;
pub(super) const SOLID_CACHE_PHONE: usize = 2048;
pub(super) const FOOTING_CACHE_DESKTOP: usize = 8192;
pub(super) const FOOTING_CACHE_PHONE: usize = 1024;
pub(super) const GROUND_CACHE_DESKTOP: usize = 2048;
pub(super) const GROUND_CACHE_PHONE: usize = 256;
pub(super) const UNDER_CACHE_DESKTOP: usize = 2048;
pub(super) const UNDER_CACHE_PHONE: usize = 256;
pub(super) const KERB_CACHE_DESKTOP: usize = 16384;
pub(super) const KERB_CACHE_PHONE: usize = 256;

#[derive(Clone, Copy)]
pub(super) struct SolidEntry {
    pub(super) x: i32,
    pub(super) z: i32,
    pub(super) epoch: u32,
    pub(super) top: i32,
    pub(super) g: i32,
    pub(super) ground: Kind,
    /// Lowest fixture cell in this column (`i32::MAX` when none; `i32::MIN` on non-open columns):
    /// queries below `ceil` hit the O(1) open-column path.
    pub(super) ceil: i32,
    /// Highest cell that could possibly be solid in this column (buildings, roofs, trees, fixtures):
    /// any query with `y > air_above` is guaranteed air.
    pub(super) air_above: i32,
}

impl SolidEntry {
    pub(super) const EMPTY: Self = Self { x: 0, z: 0, epoch: 0, top: 0, g: 0, ground: 0, ceil: 0, air_above: i32::MAX };
}

/// One cell of a column that `solid_cache` cannot answer (a building's, a tree's, the band over a kerb), as
/// `kind_single_miss` worked it out for this pack generation (#1924).
#[derive(Clone, Copy)]
pub(super) struct CellEntry {
    pub(super) x: i32,
    pub(super) z: i32,
    pub(super) epoch: u32,
    pub(super) y: i16,
    pub(super) kind: Kind,
}

impl CellEntry {
    pub(super) const EMPTY: Self = Self { x: 0, z: 0, epoch: 0, y: 0, kind: 0 };
}

/// Cells kept in `cell_cache`, in sets of `CELL_WAYS` (128 kB): several times what a car held against a wall asks of
/// a substep (about 1,200 cells in `bodies/tests/wedged.rs`).
pub(super) const CELL_CACHE: usize = 8192;
pub(super) const CELL_WAYS: usize = 4;

#[derive(Default)]
pub(super) struct SectorColCache {
    pub(super) low_x: i32,
    pub(super) low_z: i32,
    pub(super) lod: u32,
    pub(super) epoch: u32,
    pub(super) cols: Vec<OwnedColumn>,
    pub(super) kerbs: Vec<KerbEval>,
    pub(super) bridges: Vec<BridgeSegEval>,
    pub(super) piers: Vec<BridgePier>,
}

/// Consolidated per-thread state for the voxel-pack world source (`bay/`).
pub(super) struct BayState {
    pub(super) on: Cell<bool>,
    pub(super) packs: RefCell<Vec<Pack>>,
    pub(super) reuse_packs: Cell<bool>,
    pub(super) lean_recycle: Cell<bool>,
    pub(super) spare_packs: RefCell<Vec<Pack>>,
    pub(super) pack_gen: Cell<u32>,
    pub(super) room: RefCell<Vec<u8>>,
    pub(super) cooked: RefCell<Vec<u8>>,
    /// The pack `load` last took, until it is asked after (`came`): where its columns start and end, and its `gstep`.
    pub(super) came: Cell<Option<([i32; 2], [i32; 2], i32)>>,
    pub(super) heroes: RefCell<Vec<Hero>>,
    pub(super) hero_index: RefCell<HeroIndex>,
    pub(super) hero_epoch: Cell<u32>,
    pub(super) near_tiles: RefCell<super::hero_index::NearTiles>,
    /// When true, whole buildings registered by `load_rules()` are indexed directly from `landmarks`
    /// raw records instead of duplicating 192k `Hero` structs in `heroes` (#2580).
    pub(super) house_heroes_implicit: Cell<bool>,
    pub(super) landmarks: Cell<bool>,
    pub(super) fit_roofs: Cell<bool>,
    pub(super) marks: RefCell<Marks>,
    pub(super) kerbs: RefCell<Kerbs>,
    pub(super) bridges: RefCell<Bridges>,
    pub(super) bridges_loaded: Cell<bool>,
    pub(super) tunnels: RefCell<Tunnels>,
    pub(super) rules: RefCell<PlaceRules>,
    /// Their name by their bytes (`fit_cache::rules`), 0 where there are none.
    pub(super) rules_key: Cell<u64>,
    pub(super) sector_cols: RefCell<SectorColCache>,
    pub(super) solid_cache: RefCell<Vec<SolidEntry>>,
    pub(super) footing_cache: RefCell<Vec<FootingEntry>>,
    pub(super) ground_cache: RefCell<Vec<GroundEntry>>,
    pub(super) under_cache: RefCell<Vec<UnderEntry>>,
    pub(super) kerb_cache: RefCell<Vec<KerbEntry>>,
    pub(super) cell_cache: RefCell<Box<[CellEntry; CELL_CACHE]>>,
    /// Whole columns that single reads worked out (`with_kept_column`), by place; empty until the first is asked for.
    pub(super) kept_columns: RefCell<Vec<Option<KeptColumn>>>,
}

impl BayState {
    fn new() -> Self {
        Self {
            on: Cell::new(false),
            packs: RefCell::new(Vec::new()),
            reuse_packs: Cell::new(false),
            lean_recycle: Cell::new(false),
            spare_packs: RefCell::new(Vec::new()),
            pack_gen: Cell::new(1),
            room: RefCell::new(Vec::new()),
            cooked: RefCell::new(Vec::new()),
            came: Cell::new(None),
            heroes: RefCell::new(Vec::new()),
            hero_index: RefCell::new(HeroIndex::default()),
            hero_epoch: Cell::new(1),
            near_tiles: RefCell::new(super::hero_index::NearTiles::default()),
            house_heroes_implicit: Cell::new(false),
            landmarks: Cell::new(true),
            fit_roofs: Cell::new(true),
            marks: RefCell::new(Marks::default()),
            kerbs: RefCell::new(Kerbs::default()),
            bridges: RefCell::new(Bridges::default()),
            bridges_loaded: Cell::new(false),
            tunnels: RefCell::new(Tunnels::default()),
            rules: RefCell::new(PlaceRules::default()),
            rules_key: Cell::new(0),
            sector_cols: RefCell::new(SectorColCache::default()),
            solid_cache: RefCell::new(Vec::new()),
            footing_cache: RefCell::new(Vec::new()),
            ground_cache: RefCell::new(Vec::new()),
            under_cache: RefCell::new(Vec::new()),
            kerb_cache: RefCell::new(Vec::new()),
            cell_cache: RefCell::new(Box::new([CellEntry::EMPTY; CELL_CACHE])),
            kept_columns: RefCell::new(Vec::new()),
        }
    }

    #[inline]
    pub(super) fn solid_get(&self, x: i32, z: i32, epoch: u32) -> Option<SolidEntry> {
        let cache = self.solid_cache.borrow();
        let len = cache.len();
        if len == 0 {
            return None;
        }
        let idx = ((x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize) & (len - 1);
        let e = cache[idx];
        (e.epoch == epoch && e.x == x && e.z == z).then_some(e)
    }

    #[inline]
    pub(super) fn solid_put(&self, entry: SolidEntry) {
        let want = if self.reuse_packs.get() { SOLID_CACHE_PHONE } else { SOLID_CACHE_DESKTOP };
        let mut cache = self.solid_cache.borrow_mut();
        if cache.len() != want {
            *cache = vec![SolidEntry::EMPTY; want];
        }
        let idx = ((entry.x.wrapping_mul(73856093) ^ entry.z.wrapping_mul(19349663)) as usize) & (want - 1);
        cache[idx] = entry;
    }

    #[inline]
    pub(super) fn footing_get(&self, x: i32, z: i32, epoch: u32) -> Option<(i32, bool)> {
        let cache = self.footing_cache.borrow();
        let len = cache.len();
        if len == 0 {
            return None;
        }
        let idx = ((x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize) & (len - 1);
        let e = cache[idx];
        (e.epoch == epoch && e.x == x && e.z == z).then_some((e.y, e.paved))
    }

    #[inline]
    pub(super) fn footing_put(&self, entry: FootingEntry) {
        let want = if self.reuse_packs.get() { FOOTING_CACHE_PHONE } else { FOOTING_CACHE_DESKTOP };
        let mut cache = self.footing_cache.borrow_mut();
        if cache.len() != want {
            *cache = vec![FootingEntry::EMPTY; want];
        }
        let idx = ((entry.x.wrapping_mul(73856093) ^ entry.z.wrapping_mul(19349663)) as usize) & (want - 1);
        cache[idx] = entry;
    }

    #[inline]
    pub(super) fn ground_get(&self, x: i32, z: i32, epoch: u32) -> Option<i32> {
        let cache = self.ground_cache.borrow();
        let len = cache.len();
        if len == 0 {
            return None;
        }
        let idx = ((x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize) & (len - 1);
        let e = cache[idx];
        (e.epoch == epoch && e.x == x && e.z == z).then_some(e.y)
    }

    #[inline]
    pub(super) fn ground_put(&self, entry: GroundEntry) {
        let want = if self.reuse_packs.get() { GROUND_CACHE_PHONE } else { GROUND_CACHE_DESKTOP };
        let mut cache = self.ground_cache.borrow_mut();
        if cache.len() != want {
            *cache = vec![GroundEntry::EMPTY; want];
        }
        let idx = ((entry.x.wrapping_mul(73856093) ^ entry.z.wrapping_mul(19349663)) as usize) & (want - 1);
        cache[idx] = entry;
    }

    #[inline]
    pub(super) fn under_get(&self, x: i32, y: i32, z: i32, depth: i32, epoch: u32) -> Option<i32> {
        let cache = self.under_cache.borrow();
        let len = cache.len();
        if len == 0 {
            return None;
        }
        let idx = ((x.wrapping_mul(73856093) ^ y.wrapping_mul(19349663) ^ z.wrapping_mul(83492791) ^ depth.wrapping_mul(2654435761u32 as i32)) as usize) & (len - 1);
        let e = cache[idx];
        (e.epoch == epoch && e.x == x && e.y == y && e.z == z && e.depth == depth).then_some(e.hit)
    }

    #[inline]
    pub(super) fn under_put(&self, entry: UnderEntry) {
        let want = if self.reuse_packs.get() { UNDER_CACHE_PHONE } else { UNDER_CACHE_DESKTOP };
        let mut cache = self.under_cache.borrow_mut();
        if cache.len() != want {
            *cache = vec![UnderEntry::EMPTY; want];
        }
        let idx = ((entry.x.wrapping_mul(73856093) ^ entry.y.wrapping_mul(19349663) ^ entry.z.wrapping_mul(83492791) ^ entry.depth.wrapping_mul(2654435761u32 as i32)) as usize) & (want - 1);
        cache[idx] = entry;
    }

    #[inline]
    pub(super) fn resolve_kerb_cached(&self, p: &Pack, x: i32, z: i32, epoch: u32) -> Option<f32> {
        // Cache only L0 fine packs (`gstep == 10`) so coarse packs never alias fine coordinates.
        if p.gstep != 10 {
            return state_with_ref(&self.kerbs, |kb| p.resolve_kerb_global(kb, x, z));
        }
        let hash = (x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663)) as usize;
        {
            let cache = self.kerb_cache.borrow();
            let len = cache.len();
            if len > 0 {
                let e = cache[hash & (len - 1)];
                if e.epoch == epoch && e.x == x && e.z == z {
                    return (!e.sdf.is_nan()).then_some(e.sdf);
                }
            }
        }
        let res = state_with_ref(&self.kerbs, |kb| p.resolve_kerb_global(kb, x, z));
        let want = if self.reuse_packs.get() { KERB_CACHE_PHONE } else { KERB_CACHE_DESKTOP };
        let mut cache = self.kerb_cache.borrow_mut();
        if cache.len() != want {
            *cache = vec![KerbEntry::EMPTY; want];
        }
        cache[hash & (want - 1)] = KerbEntry { x, z, epoch, sdf: res.unwrap_or(f32::NAN) };
        res
    }

    #[inline]
    pub(super) fn bump_gen(&self) {
        let next = self.pack_gen.get().wrapping_add(1);
        self.pack_gen.set(if next == 0 { 1 } else { next });
    }

    #[inline]
    pub(super) fn bump_hero_epoch(&self) {
        let next = self.hero_epoch.get().wrapping_add(1);
        if next == 0 {
            // A tile kept in the first round would pass for one of the second.
            self.near_tiles.borrow_mut().clear();
        }
        self.hero_epoch.set(next.max(1));
    }

    /// Lets every loaded pack and overlay go, returning the world to the procedural town.
    pub(super) fn clear(&self) {
        *self.marks.borrow_mut() = Marks::default();
        self.packs.borrow_mut().clear();
        self.spare_packs.borrow_mut().clear();
        *self.kerbs.borrow_mut() = Kerbs::default();
        *self.bridges.borrow_mut() = Bridges::default();
        self.bridges_loaded.set(false);
        *self.tunnels.borrow_mut() = Tunnels::default();
        self.came.set(None);
        {
            let mut sc = self.sector_cols.borrow_mut();
            sc.cols.clear();
            sc.kerbs.clear();
            sc.bridges.clear();
            sc.piers.clear();
            sc.epoch = 0;
        }
        super::boundary::clear_partial_cols();
        self.kept_columns.borrow_mut().clear();
        self.on.set(false);
        crate::fittings::sync_city(Vec::new());
        self.bump_gen();
    }

    /// Atomically resets all `BayState` fields (including heroes, staging buffers, mode flags, and caches).
    pub(super) fn reset(&self) {
        self.clear();
        self.heroes.borrow_mut().clear();
        self.hero_index.borrow_mut().clear();
        self.near_tiles.borrow_mut().clear();
        self.house_heroes_implicit.set(false);
        self.bump_hero_epoch();
        *self.rules.borrow_mut() = PlaceRules::default();
        self.rules_key.set(0);
        crate::landmarks::clear();
        self.room.borrow_mut().clear();
        self.cooked.borrow_mut().clear();
        self.reuse_packs.set(false);
        self.lean_recycle.set(false);
        super::furniture::reset();
        crate::fittings::set_drawn(false);
        super::trees::set_trunks_drawn(false);
        self.landmarks.set(true);
        self.fit_roofs.set(true);
        self.solid_cache.borrow_mut().fill(SolidEntry::EMPTY);
        self.footing_cache.borrow_mut().fill(FootingEntry::EMPTY);
        self.ground_cache.borrow_mut().fill(GroundEntry::EMPTY);
        self.under_cache.borrow_mut().fill(UnderEntry::EMPTY);
        self.kerb_cache.borrow_mut().fill(KerbEntry::EMPTY);
        self.cell_cache.borrow_mut().fill(CellEntry::EMPTY);
        self.bump_gen();
    }
}

thread_local! {
    pub(super) static STATE: BayState = BayState::new();
}

#[inline]
pub(super) fn state_with_ref<T, R>(cell: &RefCell<T>, f: impl FnOnce(&T) -> R) -> R {
    f(&cell.borrow())
}

#[inline]
pub(super) fn state_with_mut<T, R>(cell: &RefCell<T>, f: impl FnOnce(&mut T) -> R) -> R {
    f(&mut cell.borrow_mut())
}

#[inline]
pub(super) fn bump_gen() {
    STATE.with(BayState::bump_gen);
}

/// Monotonic pack / overlay generation counter (`PACK_GEN`), bumped whenever packs or overlays change (#307).
#[inline]
pub(crate) fn pack_gen() -> u32 {
    STATE.with(|s| s.pack_gen.get())
}

#[inline]
pub(crate) fn bump_public_gen() {
    bump_gen();
}

/// Takes ownership of the staged byte buffer (`bay::room`) without reallocating on empty.
pub(crate) fn take_staged_room() -> Vec<u8> {
    STATE.with(|st| std::mem::take(&mut *st.room.borrow_mut()))
}

/// Takes streamed twin-bore tunnels (`TUN1`) in the staging room (`room`). Returns tunnel count, or `-1`.
pub fn load_tunnels() -> i32 {
    let bytes = STATE.with(|st| std::mem::take(&mut *st.room.borrow_mut()));
    let Some(parsed) = Tunnels::decode_tun1(&bytes) else {
        return -1;
    };
    let n = parsed.specs.len() as i32;
    STATE.with(|st| state_with_mut(&st.tunnels, |held| *held = parsed));
    bump_gen();
    n
}

pub fn tunnels_count() -> usize {
    STATE.with(|st| st.tunnels.borrow().specs.len())
}

/// Takes streamed place palette & facade override rules (`WRL1`) plus optional trailing sections
/// (`HSE1`, `HSX1/2`, `HSV1`, `HSU1`, `ARC1`, `HTUN`) in the staging room (`room`). Returns total wall overrides loaded, or `-1` on invalid bytes.
pub fn load_rules() -> i32 {
    let bytes = STATE.with(|st| std::mem::take(&mut *st.room.borrow_mut()));
    let base = bytes.as_ptr() as usize;
    let key = super::fit_cache::rules(&bytes);
    // Sections can follow WRL1 in any order. Validate all raw sections in place without decoding `Site`s or `Form`s.
    let Some((mut parsed, mut rest)) = PlaceRules::decode_wrl1_prefix(&bytes) else {
        return -1;
    };
    let mut tuning = crate::houses::tuning::HouseTuning::DEFAULT;
    let mut hse_range: Option<(usize, usize)> = None;
    let mut hsx_range: Option<(usize, usize, u8)> = None;
    let mut hsv_range: Option<(usize, usize, Vec<(u32, u32)>)> = None;
    let mut shops = None;
    let mut seen_hsx = false;
    let mut seen_arc1 = false;
    let mut seen_anc1 = false;
    let mut seen_pkl1 = false;
    let mut seen_htun = false;
    while !rest.is_empty() {
        let Some(magic) = rest.get(..4) else {
            return -1;
        };
        match magic {
            b"HSE1" if hse_range.is_none() => {
                let Some((count, next)) = crate::houses::record::validate_hse_section(rest) else {
                    return -1;
                };
                let body_off = (rest.as_ptr() as usize) - base + 8;
                hse_range = Some((body_off, count));
                rest = next;
            }
            b"HSX1" | b"HSX2" if !seen_hsx => {
                let Some((count, stride, next)) = crate::houses::record::validate_hsx_section(rest) else {
                    return -1;
                };
                let body_off = (rest.as_ptr() as usize) - base + 8;
                hsx_range = Some((body_off, count, stride));
                seen_hsx = true;
                rest = next;
            }
            b"HSV1" if hsv_range.is_none() => {
                let Some((index, sec_len, next)) = crate::houses::record::validate_hsv_section(rest) else {
                    return -1;
                };
                let sec_off = (rest.as_ptr() as usize) - base;
                hsv_range = Some((sec_off, sec_len, index));
                rest = next;
            }
            b"HSU1" if shops.is_none() => {
                let Some((request, next)) = crate::houses::record::ShopRequest::decode_prefix(rest) else {
                    return -1;
                };
                shops = Some(request);
                rest = next;
            }
            b"ARC1" if !seen_arc1 => {
                let Some((decoded, next)) = crate::place_rules::decode_arc1_prefix(rest) else {
                    return -1;
                };
                parsed.building_traits = decoded;
                seen_arc1 = true;
                rest = next;
            }
            b"ANC1" if !seen_anc1 => {
                let Some((decoded, next)) = crate::place_rules::decode_anc1_prefix(rest) else {
                    return -1;
                };
                parsed.anchor_houses = decoded;
                seen_anc1 = true;
                rest = next;
            }
            b"PKL1" if !seen_pkl1 => {
                let Some((decoded, next)) = crate::place_rules::decode_pkl1_prefix(rest) else {
                    return -1;
                };
                parsed.parking_lots = decoded;
                seen_pkl1 = true;
                rest = next;
            }
            b"HTUN" if !seen_htun => {
                let Some((decoded, next)) = crate::houses::tuning::HouseTuning::decode_prefix(rest) else {
                    return -1;
                };
                tuning = decoded;
                seen_htun = true;
                rest = next;
            }
            _ => return -1,
        }
    }

    let (hse_off, hse_count) = hse_range.unwrap_or((0, 0));
    let (hsx_off, hsx_stride) = match hsx_range {
        Some((off, n, stride)) => {
            if n != hse_count {
                return -1;
            }
            (off, stride)
        }
        None => (0, 0),
    };
    let (hsv_off, hsv_len, form_index) = match hsv_range {
        Some((off, len, index)) => {
            if index.last().is_some_and(|&(h, _)| (h as usize) >= hse_count) {
                return -1;
            }
            (off, len, index)
        }
        None => (0, 0, Vec::new()),
    };

    let (keys_sorted, key_order, fitted) = {
        let records = if hse_count > 0 {
            let end = hse_off + hse_count * crate::houses::record::HOUSE_BYTES;
            bytes[hse_off..end].as_chunks::<{ crate::houses::record::HOUSE_BYTES }>().0
        } else {
            &[][..]
        };
        let hsx_body = if hsx_stride > 0 {
            &bytes[hsx_off..hsx_off + hse_count * usize::from(hsx_stride)]
        } else {
            &[]
        };
        let hsv_section = if hsv_len > 0 {
            &bytes[hsv_off..hsv_off + hsv_len]
        } else {
            &[]
        };

        let mut keys_sorted = true;
        let mut prev_k = 0u64;
        let mut form_cur = 0usize;
        let mut has_explicit_plan = false;
        for (i, rec) in records.iter().enumerate() {
            let has_form = form_index.get(form_cur).is_some_and(|&(h, _)| h as usize == i);
            if has_form {
                form_cur += 1;
            }
            if !crate::houses::record::raw_planned(rec, has_form) {
                return -1;
            }
            let k = crate::houses::record::raw_key(rec);
            if i > 0 && k < prev_k {
                keys_sorted = false;
            }
            prev_k = k;
            if hsx_stride == 16 && crate::houses::record::raw_has_explicit_plan(hsx_body, hsx_stride, i) {
                has_explicit_plan = true;
            }
        }

        let decode_one = |i: usize| -> Option<crate::houses::Site> {
            let rec = records.get(i)?;
            let hsx_slice = if hsx_stride == 0 {
                &[]
            } else {
                let s = usize::from(hsx_stride);
                hsx_body.get(i * s..(i + 1) * s)?
            };
            let form = form_index
                .binary_search_by_key(&(i as u32), |&(h, _)| h)
                .ok()
                .and_then(|pos| crate::houses::record::decode_form_at(hsv_section, form_index[pos].1).map(|(_, f)| f));
            crate::houses::Site::decode_from_raw(rec, hsx_slice, hsx_stride, form)
        };

        // Validate explicit shop requests before replacing active rules or placements.
        let fitted = if let Some(request) = shops {
            let Some(i) = request.resolve_raw(records, hsx_body, hsx_stride) else {
                return -1;
            };
            let Some(site) = decode_one(i) else { return -1 };
            let Some(house) = crate::houses::tuning::preview(tuning, || {
                crate::houses::House::brick_with_corner_shops(&site, request.uses)
            }) else {
                return -1;
            };
            if house.hung(&site).count() != house.fittings.len() {
                return -1;
            }
            Some((i, request.uses, house))
        } else {
            None
        };

        let key_order = if keys_sorted {
            Vec::new()
        } else {
            let mut order: Vec<u32> = (0..hse_count as u32).collect();
            order.sort_by_key(|&i| crate::houses::record::raw_key(&records[i as usize]));
            order
        };

        if has_explicit_plan {
            let order_at = |pos: usize| if keys_sorted { pos } else { key_order[pos] as usize };
            let ok = crate::houses::tuning::preview(tuning, || {
                let mut pos = 0usize;
                while pos < hse_count {
                    let i0 = order_at(pos);
                    let k0 = crate::houses::record::raw_key(&records[i0]);
                    let mut end = pos + 1;
                    while end < hse_count && crate::houses::record::raw_key(&records[order_at(end)]) == k0 {
                        end += 1;
                    }
                    let group_len = end - pos;
                    for p in pos..end {
                        let i = order_at(p);
                        if !crate::houses::record::raw_has_explicit_plan(hsx_body, hsx_stride, i) {
                            continue;
                        }
                        if group_len != 1 {
                            return false;
                        }
                        let Some(site) = decode_one(i) else { return false };
                        if site.extras.single_home {
                            if !crate::houses::fits_single_home(&site) {
                                return false;
                            }
                        } else if site.extras.gable_rise_dm != 0 && !crate::houses::fits_measured_gable(&site) {
                            return false;
                        }
                    }
                    pos = end;
                }
                true
            });
            if !ok {
                return -1;
            }
        }

        (keys_sorted, key_order, fitted)
    };

    let raw = if hse_count > 0 {
        crate::houses::store::RawHouses {
            bytes,
            count: hse_count,
            hse_off,
            hsx_off,
            hsx_stride,
            hsv_off,
            hsv_len,
            form_index,
            keys_sorted,
            key_order,
            anchor_houses: parsed.anchor_houses.clone(),
        }
    } else {
        crate::houses::store::RawHouses::empty()
    };

    let old_drives = driveways::openings();
    let changed = lot_lines::changes_raw(&raw);
    crate::houses::tuning::set(tuning);
    STATE.with(|st| {
        let mut heroes = st.heroes.borrow_mut();
        heroes.retain(|h| h.sort < crate::landmarks::HOUSES);
        st.house_heroes_implicit.set(hse_count > 0);
        st.bump_hero_epoch();
    });
    crate::landmarks::raise_raw(raw, fitted);
    // What was asked of the index between the two was of the buildings before.
    STATE.with(BayState::bump_hero_epoch);
    let n = parsed.wall_overrides.len() as i32;
    STATE.with(|st| {
        st.rules_key.set(key);
        state_with_mut(&st.rules, |held| *held = parsed);
    });
    lot_lines::refresh(&changed);
    driveways::refresh(old_drives);
    bump_gen();
    n
}

/// Turns the Bay's named landmarks (heroes.rs) on or off. On by default.
pub fn landmarks(on: bool) {
    let old_drives = driveways::openings();
    STATE.with(|s| s.landmarks.set(on));
    driveways::refresh(old_drives);
    bump_gen();
}

/// Switches parametric roof fitting (#1108) on or off. On by default.
pub fn roofs(on: bool) {
    STATE.with(|s| s.fit_roofs.set(on));
    bump_gen();
}

/// Whether parametric roof fitting is active.
#[inline]
pub fn is_fit_roofs() -> bool {
    STATE.with(|s| s.fit_roofs.get())
}

/// Whether the Bay is active (packs loaded or `begin` called).
#[inline]
pub fn on() -> bool {
    STATE.with(|s| s.on.get())
}

/// The bounds and ground step of the pack `load` last took, cleared once read.
pub fn came() -> Option<([i32; 2], [i32; 2], i32)> {
    STATE.with(|s| s.came.take())
}

/// Number of packs currently held and their approximate heap footprint in bytes (#255 diagnostics).
pub fn packs_mem() -> (usize, usize) {
    STATE.with(|s| {
        let packs = s.packs.borrow();
        (packs.len(), packs.iter().map(Pack::heap_bytes).sum::<usize>())
    })
}

/// Phone page and mover replace their fine and medium tiles in small batches. Reuse their heap allocations
/// in the cooked reader so large rasters never have to find fresh contiguous space between small world objects.
pub fn reuse_packs(on: bool) {
    STATE.with(|s| {
        if s.reuse_packs.replace(on) != on {
            // The phone page and mover also keep smaller column caches.
            // Pre-allocate phone caches immediately (before first pack load) so they never fragment mid-heap,
            // and drop them when switching back to desktop so desktop reallocates full-size caches on demand.
            *s.kept_columns.borrow_mut() = Vec::new();
            if on {
                *s.solid_cache.borrow_mut() = vec![SolidEntry::EMPTY; SOLID_CACHE_PHONE];
                *s.footing_cache.borrow_mut() = vec![FootingEntry::EMPTY; FOOTING_CACHE_PHONE];
                *s.ground_cache.borrow_mut() = vec![GroundEntry::EMPTY; GROUND_CACHE_PHONE];
                *s.under_cache.borrow_mut() = vec![UnderEntry::EMPTY; UNDER_CACHE_PHONE];
                *s.kerb_cache.borrow_mut() = vec![KerbEntry::EMPTY; KERB_CACHE_PHONE];
            } else {
                *s.solid_cache.borrow_mut() = Vec::new();
                *s.footing_cache.borrow_mut() = Vec::new();
                *s.ground_cache.borrow_mut() = Vec::new();
                *s.under_cache.borrow_mut() = Vec::new();
                *s.kerb_cache.borrow_mut() = Vec::new();
            }
        }
        if !on {
            s.spare_packs.borrow_mut().clear();
        }
    });
}

/// Lean maker-worker recycle mode (#1613): caps `spare_packs` to 1 pack (3 MiB) so 2 phone maker workers
/// reuse their single active raster slot without hoarding 6 MiB of idle spare packs each.
pub fn set_lean_recycle(on: bool) {
    STATE.with(|s| {
        s.lean_recycle.set(on);
        if on {
            let mut pool = s.spare_packs.borrow_mut();
            while pool.len() > 1 {
                pool.remove(0);
            }
        }
    });
}

/// Drops idle scratch buffers and pooled spare packs in a lean maker worker (#1613).
pub fn trim_lean() {
    STATE.with(|s| {
        {
            let mut pool = s.spare_packs.borrow_mut();
            pool.clear();
            pool.shrink_to_fit();
        }
        {
            let mut room = s.room.borrow_mut();
            room.clear();
            room.shrink_to_fit();
        }
        {
            let mut cooked = s.cooked.borrow_mut();
            cooked.clear();
            cooked.shrink_to_fit();
        }
        {
            let mut sc = s.sector_cols.borrow_mut();
            sc.cols.clear();
            sc.cols.shrink_to_fit();
            sc.kerbs.clear();
            sc.kerbs.shrink_to_fit();
            sc.bridges.clear();
            sc.bridges.shrink_to_fit();
            sc.piers.clear();
            sc.piers.shrink_to_fit();
            sc.epoch = 0;
        }
    });
}

/// Approximate heap footprint of non-pack Bay state (`ROOM`, `MARKS`, `KERBS`, `HEROES`, `SECTOR_COLS`, caches, #541).
pub fn extra_mem_bytes() -> usize {
    STATE.with(|s| {
        let room = s.room.borrow().capacity();
        let cooked = s.cooked.borrow().capacity();
        let heroes = s.heroes.borrow().capacity() * std::mem::size_of::<Hero>()
            + s.hero_index.borrow().heap_bytes()
            + s.near_tiles.borrow().heap_bytes();
        let marks = {
            let m = s.marks.borrow();
            m.covers.capacity() * 16 + m.lines.bytes()
        } + road::field_bytes() + sidewalks::bytes();
        let kerbs = {
            let k = s.kerbs.borrow();
            k.verts.capacity() * 8
                + k.widths.capacity()
                + k.openings.bytes()
                + k.seams.bytes()
                + k.polys.capacity() * 8
                + k.bucket_offsets.capacity() * 4
                + k.bucket_segs.capacity() * 4
        };
        let sector_cols = {
            let sc = s.sector_cols.borrow();
            sc.cols.capacity() * std::mem::size_of::<OwnedColumn>()
                + sc.kerbs.capacity() * std::mem::size_of::<KerbEval>()
                + sc.bridges.capacity() * std::mem::size_of::<BridgeSegEval>()
                + sc.piers.capacity() * std::mem::size_of::<BridgePier>()
        };
        let caches = s.solid_cache.borrow().capacity() * std::mem::size_of::<SolidEntry>()
            + s.footing_cache.borrow().capacity() * std::mem::size_of::<FootingEntry>()
            + s.ground_cache.borrow().capacity() * std::mem::size_of::<GroundEntry>()
            + s.under_cache.borrow().capacity() * std::mem::size_of::<UnderEntry>()
            + s.kerb_cache.borrow().capacity() * std::mem::size_of::<KerbEntry>()
            + CELL_CACHE * std::mem::size_of::<CellEntry>()
            + s.kept_columns.borrow().capacity() * std::mem::size_of::<Option<KeptColumn>>();
        let spare: usize = s.spare_packs.borrow().iter().map(Pack::heap_bytes).sum();
        let tunnels = s.tunnels.borrow().heap_bytes();
        room + cooked + heroes + marks + kerbs + sector_cols + caches + spare + tunnels + landmarks::heap_bytes()
    })
}

/// Makes the world the Bay's before any pack has come: packs come and go as the eye moves (the page's bay.ts),
/// and where none is held yet there is water.
pub fn begin() {
    STATE.with(|s| {
        s.on.set(true);
        s.bump_gen();
    });
}

/// Lets every pack go: the world is the town's again.
pub fn clear() {
    STATE.with(BayState::clear);
}

/// Atomically resets all `BayState` (packs, overlays, heroes, staging buffers, mode flags, and caches).
pub fn reset() {
    STATE.with(BayState::reset);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bay_state_reset_is_atomic_and_restores_defaults() {
        begin();
        landmarks(false);
        roofs(false);
        reuse_packs(true);
        let gen_before = pack_gen();
        assert!(on());
        assert!(!is_fit_roofs());
        reset();
        assert!(!on());
        assert!(is_fit_roofs());
        assert_ne!(pack_gen(), gen_before);
        assert_eq!(packs_mem().0, 0);
        assert!(came().is_none());
    }
}

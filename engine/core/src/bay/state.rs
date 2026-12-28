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
    pub(super) landmarks: Cell<bool>,
    pub(super) fit_roofs: Cell<bool>,
    pub(super) marks: RefCell<Marks>,
    pub(super) kerbs: RefCell<Kerbs>,
    pub(super) bridges: RefCell<Bridges>,
    pub(super) bridges_loaded: Cell<bool>,
    pub(super) tunnels: RefCell<Tunnels>,
    pub(super) rules: RefCell<PlaceRules>,
    pub(super) forms: RefCell<envelope::Forms>,
    pub(super) sector_cols: RefCell<SectorColCache>,
    pub(super) solid_cache: RefCell<Box<[SolidEntry; 2048]>>,
    pub(super) footing_cache: RefCell<Box<[FootingEntry; 1024]>>,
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
            landmarks: Cell::new(true),
            fit_roofs: Cell::new(true),
            marks: RefCell::new(Marks::default()),
            kerbs: RefCell::new(Kerbs::default()),
            bridges: RefCell::new(Bridges::default()),
            bridges_loaded: Cell::new(false),
            tunnels: RefCell::new(Tunnels::default()),
            rules: RefCell::new(PlaceRules::default()),
            forms: RefCell::default(),
            sector_cols: RefCell::new(SectorColCache::default()),
            solid_cache: RefCell::new(Box::new([SolidEntry::EMPTY; 2048])),
            footing_cache: RefCell::new(Box::new([FootingEntry::EMPTY; 1024])),
            cell_cache: RefCell::new(Box::new([CellEntry::EMPTY; CELL_CACHE])),
            kept_columns: RefCell::new(Vec::new()),
        }
    }

    #[inline]
    pub(super) fn bump_gen(&self) {
        let next = self.pack_gen.get().wrapping_add(1);
        self.pack_gen.set(if next == 0 { 1 } else { next });
    }

    #[inline]
    pub(super) fn bump_hero_epoch(&self) {
        let next = self.hero_epoch.get().wrapping_add(1);
        self.hero_epoch.set(if next == 0 { 1 } else { next });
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
        self.bump_hero_epoch();
        *self.rules.borrow_mut() = PlaceRules::default();
        *self.forms.borrow_mut() = envelope::Forms::default();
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
/// (`HSE1`, `HSX1/2`, `HSV1`, `HSU1`, `ARC1`, `TWR1`, `CRN1`, `BPL1`, `HTUN`) in the staging room (`room`). Returns total wall overrides loaded, or `-1` on invalid bytes.
pub fn load_rules() -> i32 {
    let bytes = STATE.with(|st| std::mem::take(&mut *st.room.borrow_mut()));
    // Sections can follow WRL1 in any order. Resolve requests only after attaching all extras.
    let Some((mut parsed, mut rest)) = PlaceRules::decode_wrl1_prefix(&bytes) else {
        return -1;
    };
    let mut sites = Vec::new();
    let mut extras: Option<Vec<crate::houses::HouseExtras>> = None;
    let mut tuning = crate::houses::tuning::HouseTuning::DEFAULT;
    let mut records = None;
    let mut shops = None;
    let mut seen_hsx = false;
    let mut seen_arc1 = false;
    let mut towers = None;
    let mut crowns = None;
    let mut plans = None;
    let mut seen_htun = false;
    let mut forms_told = None;
    while !rest.is_empty() {
        let Some(magic) = rest.get(..4) else {
            return -1;
        };
        match magic {
            b"HSE1" if records.is_none() => {
                let Some((decoded, raw, next)) = crate::houses::record::decode_with_records(rest) else {
                    return -1;
                };
                sites = decoded;
                records = Some(raw);
                rest = next;
            }
            b"HSX1" | b"HSX2" if !seen_hsx => {
                let Some((decoded, next)) = crate::houses::record::decode_extras_prefix(rest) else {
                    return -1;
                };
                extras = Some(decoded);
                seen_hsx = true;
                rest = next;
            }
            b"HSV1" if forms_told.is_none() => {
                let Some((decoded, next)) = crate::houses::decode_forms(rest) else { return -1 };
                forms_told = Some(decoded);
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
            b"TWR1" if towers.is_none() => {
                let Some((rows, next)) = building_rules::decode_towers(rest) else { return -1 };
                towers = Some(rows);
                rest = next;
            }
            b"CRN1" if crowns.is_none() => {
                let Some((rows, next)) = crowns::decode_crowns(rest) else { return -1 };
                crowns = Some(rows);
                rest = next;
            }
            b"BPL1" if plans.is_none() => {
                let Some((rows, next)) = building_rules::decode_plans(rest) else { return -1 };
                plans = Some(rows);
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
    if crate::houses::record::attach(&mut sites, extras, forms_told).is_none() {
        return -1;
    }
    let has_explicit_plan = sites.iter().any(|site| site.extras.gable_rise_dm != 0 || site.extras.single_home);
    // Validate explicit plans before replacing active rules, placements,
    // outline suppression or registered fittings.
    let fitted = if let Some(request) = shops {
        let Some(i) = request.resolve(records.unwrap_or_default(), &sites) else { return -1 };
        let site = &sites[i];
        let Some(house) = crate::houses::tuning::preview(tuning, || {
            crate::houses::House::brick_with_corner_shops(site, request.uses)
        }) else { return -1 };
        if house.hung(site).count() != house.fittings.len() {
            return -1;
        }
        Some((i, request.uses, house))
    } else {
        None
    };
    // Register in file order for whole_house, fitted shops and sibling identities.
    // Place after authored landmarks, lowest survey key first at a shared edge.
    // The stable sort keeps each source's wings in their original sequence.
    let mut order: Vec<_> = (0..sites.len()).collect();
    order.sort_by_key(|&i| sites[i].key);
    if has_explicit_plan && !crate::houses::tuning::preview(tuning, || {
        order.chunk_by(|&a, &b| sites[a].key == sites[b].key).all(|group| {
            group.iter().all(|&i| {
                let site = &sites[i];
                if site.extras.single_home {
                    group.len() == 1 && crate::houses::fits_single_home(site)
                } else {
                    site.extras.gable_rise_dm == 0 || (group.len() == 1 && crate::houses::fits_measured_gable(site))
                }
            })
        })
    }) {
        return -1;
    }
    let mut forms = envelope::Forms::default();
    // One building has one measured roof.
    if !forms.set_roofs(towers.unwrap_or_default(), crowns.unwrap_or_default()) { return -1; }
    forms.plans = plans.unwrap_or_default();
    if sites.iter().any(|site| forms.owns(site.key)) { return -1; }
    let changed = lot_lines::changes(order.iter().map(|&i| &sites[i]));
    crate::houses::tuning::set(tuning);
    STATE.with(|st| {
        st.heroes.borrow_mut().retain(|h| h.sort < crate::landmarks::HOUSES);
        st.bump_hero_epoch();
    });
    let registered = crate::landmarks::raise_with_fitted(&sites, fitted);
    super::push_heroes_batch(order.into_iter().map(|i| registered[i]));
    let n = parsed.wall_overrides.len() as i32;
    STATE.with(|st| state_with_mut(&st.rules, |held| *held = parsed));
    lot_lines::refresh(&changed);
    // Ironwork is laid out against the doors and terraces of a resident tile, so a building that
    // gains or loses its form has to have it laid again (#2580).
    let sync = STATE.with(|st| {
        let mut current = st.forms.borrow_mut();
        let mut sync = false;
        if !forms.is_empty() || !current.is_empty() {
            let formed = |p: &Pack| p.gstep <= 10 && p.buildings.iter().any(|b| b.form.is_some());
            for pack in st.packs.borrow_mut().iter_mut() {
                let before = formed(pack);
                pack.apply_forms(&forms);
                sync |= before || formed(pack);
            }
            *current = forms;
        }
        sync
    });
    bump_gen();
    if sync {
        super::frontage::sync_fittings();
    }
    n
}

/// Turns the Bay's named landmarks (heroes.rs) on or off. On by default.
pub fn landmarks(on: bool) {
    STATE.with(|s| s.landmarks.set(on));
    envelope::refresh_coarse();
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
        (packs.len(), packs.iter().map(Pack::heap_bytes).sum::<usize>() + s.forms.borrow().heap_bytes())
    })
}

/// Phone page and mover replace their fine and medium tiles in small batches. Reuse their heap allocations
/// in the cooked reader so large rasters never have to find fresh contiguous space between small world objects.
pub fn reuse_packs(on: bool) {
    STATE.with(|s| {
        s.reuse_packs.set(on);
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
            + s.hero_index.borrow().heap_bytes();
        let marks = {
            let m = s.marks.borrow();
            m.covers.capacity() * 16 + m.lines.bytes()
        } + road::field_bytes() + sidewalks::bytes();
        let kerbs = {
            let k = s.kerbs.borrow();
            k.verts.capacity() * 8
                + k.widths.capacity()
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
        let caches = 2048 * std::mem::size_of::<SolidEntry>() + 1024 * std::mem::size_of::<FootingEntry>()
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

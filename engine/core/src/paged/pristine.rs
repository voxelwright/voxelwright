//! What a sector outside the resident ring held before any edit. Working it
//! out asks the survey and the landmarks for every column: 5 to 15 ms in a
//! detailed tower. A fire or a falling building writes to the same few
//! sectors hundreds of times, so the answer is kept until the survey changes
//! (#2443).
use super::{
    FastMap, Key,
    codec::*,
    mutation::{Image, attrs_from_tints, index, is_window},
};
use crate::{
    Scratch,
    kinds::FINE,
    tree::Kind,
    world_source::{self, PlaceOriginFrame, WorldSourceKind},
};
use std::cell::RefCell;

/// The bytes kept: a tenth of the arena the device opened, 11 MB of a phone's 112. A tower's sector is mostly air
/// and whole bricks, and takes about 100 KB. A burning tower was worked out 525 times with 24 MB, 2,262 with 12 and
/// 6,764 with 8, where rockets waited 3 s again (#2443).
const fn share(arena_words: usize) -> usize {
    let bytes = arena_words * 4 / 10;
    if bytes < 4 << 20 { 4 << 20 } else if bytes > 24 << 20 { 24 << 20 } else { bytes }
}

/// All that the answer depends on beside the key. The origin is asked for itself: `world_source::reset` moves it
/// without a new pack generation.
#[derive(Clone, Copy, PartialEq)]
struct Source {
    packs: u32,
    kind: WorldSourceKind,
    origin: PlaceOriginFrame,
}

impl Source {
    fn now() -> Self {
        Self { packs: crate::bay::pack_gen(), kind: world_source::active_kind(), origin: world_source::origin() }
    }
}

const TAG_WHOLE: u16 = 1 << 14;
const TAG_MIXED: u16 = 2 << 14;
const TAG_FINE: u16 = 3 << 14;
const IDX_MASK: u16 = 0x3fff;

enum KeptData {
    Uniform(Kind),
    Bricks {
        /// Bit `bz * 16 + bx` is set once all 16 vertical bricks in column `(bx, bz)` are populated.
        done_xz: [u64; 4],
        /// Bit `bz * 16 + bx` is set when column `(bx, bz)` matches coarse `bay::kind_single` with no fine edits.
        coarse_ok: [u64; 4],
        slot: Box<[u16; 4096]>,
        whole: Vec<(u16, Kind)>,
        mixed: Vec<(u16, [Kind; 64])>,
        fine: Vec<(u16, Image)>,
        /// Sparse per-brick coats of panes (`scratch::coat`). Empty (zero heap allocations) for untinted sectors.
        tints: FastMap<u16, [u16; 64]>,
    },
}

#[inline]
fn tints_bytes(tints: &FastMap<u16, [u16; 64]>) -> usize {
    tints.capacity() * (size_of::<(u16, [u16; 64])>() + 1)
}

fn extract_brick_tints(s: &Scratch, id: usize, cells: &[Kind; 64]) -> Option<[u16; 64]> {
    if !s.has_glass_tints() || (s.glass_tint_mid_mask(id >> 6) >> (id & 63)) & 1 == 0 {
        return None;
    }
    let mut out = [0u16; 64];
    let mut any = false;
    for (bit, &k) in cells.iter().enumerate() {
        if is_window(k) {
            let coat = s.coat(index(id, bit));
            if (1..242).contains(&(coat & 255)) {
                out[bit] = coat;
                any = true;
            }
        }
    }
    any.then_some(out)
}

pub(super) struct Kept {
    data: KeptData,
    bytes: usize,
    used: u64,
    /// Held as plain earth for no cell of it shows (#1654). An edit there needs the beds that are (#2540).
    unseen: bool,
}

#[inline]
fn fill_brick(s: &mut Scratch, id: usize, k: Kind) {
    let [x, y, z] = brick_xyz(id);
    for b in 0..4 {
        for c in 0..4 {
            let at = crate::tree::at(4 * x, 4 * y + b, 4 * z + c);
            s.cells[at..at + 4].fill(k);
        }
    }
}

/// Rubble floors live at once (`SLABS` on the page).
const FLOORS: usize = 16;

/// Shared 2-way set-associative survey solid-bit cache across all live floors (`4096 × 2 = 8192` columns
/// ≈ 622 KiB vs 4 MiB per-floor tables), hashed on `(x, z)` so all 16 `(x & 3, z & 3)` phases coexist
/// without colliding (#2443).
const SURVEY_SETS: usize = 4096;
const SURVEY_WAYS: usize = 2;
const SURVEY_COLS: usize = SURVEY_SETS * SURVEY_WAYS;

#[derive(Clone, Copy)]
struct SurveyCol {
    x: i32,
    z: i32,
    base_y: i32,
    asked: [u64; 4],
    solid: [u64; 4],
}

impl Default for SurveyCol {
    fn default() -> Self {
        Self { x: i32::MIN, z: i32::MIN, base_y: i32::MIN, asked: [0; 4], solid: [0; 4] }
    }
}

pub(super) struct SurveyCols {
    slots: Vec<SurveyCol>,
}

impl SurveyCols {
    fn new() -> Self {
        Self { slots: vec![SurveyCol::default(); SURVEY_COLS] }
    }

    #[inline]
    fn set_base(x: i32, z: i32) -> usize {
        let mut h = x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663);
        h ^= h >> 15;
        ((h as usize) & (SURVEY_SETS - 1)) * SURVEY_WAYS
    }

    #[inline]
    fn aligned_base(y: i32, hint_low: i32) -> i32 {
        let b = hint_low.wrapping_sub(48) & !63;
        if (y.wrapping_sub(b) as u32) < 256 { b } else { hint_low }
    }

    #[inline]
    pub fn asked_solid(&self, x: i32, z: i32, y: i32) -> Option<bool> {
        let base = Self::set_base(x, z);
        for way in 0..SURVEY_WAYS {
            let e = &self.slots[base + way];
            if e.x != x || e.z != z {
                continue;
            }
            let off = y.wrapping_sub(e.base_y) as u32;
            if off >= 256 {
                return None;
            }
            let w = (off >> 6) as usize;
            let bit = 1u64 << (off & 63);
            return (e.asked[w] & bit != 0).then_some(e.solid[w] & bit != 0);
        }
        None
    }

    #[inline]
    pub fn solid(
        &mut self,
        x: i32,
        z: i32,
        y: i32,
        hint_low: i32,
        survey: impl FnOnce() -> (bool, Option<(i32, u64, u64)>),
    ) -> bool {
        let base = Self::set_base(x, z);
        let slot_idx = if self.slots[base].x == x && self.slots[base].z == z {
            base
        } else if self.slots[base + 1].x == x && self.slots[base + 1].z == z {
            self.slots.swap(base, base + 1);
            base
        } else {
            self.slots[base + 1] = self.slots[base];
            self.slots[base] = SurveyCol { x, z, base_y: Self::aligned_base(y, hint_low), asked: [0; 4], solid: [0; 4] };
            base
        };
        let e = &mut self.slots[slot_idx];
        let mut off = y.wrapping_sub(e.base_y) as u32;
        if off >= 256 {
            let new_base = Self::aligned_base(y, hint_low);
            e.base_y = new_base;
            e.asked = [0; 4];
            e.solid = [0; 4];
            off = y.wrapping_sub(new_base) as u32;
        }
        if off >= 256 {
            return survey().0;
        }
        let w = (off >> 6) as usize;
        let bit = 1u64 << (off & 63);
        if e.asked[w] & bit == 0 {
            let (is_solid, slab_hint) = survey();
            if let Some((slab_y0, known, bits)) = slab_hint
                && (e.base_y & 63) == 0
                && let slab_off = slab_y0.wrapping_sub(e.base_y) as u32
                && slab_off < 256
                && (slab_off & 63) == 0
            {
                let sw = (slab_off >> 6) as usize;
                e.asked[sw] |= known;
                e.solid[sw] = (e.solid[sw] & !known) | (bits & known);
            }
            e.asked[w] |= bit;
            if is_solid {
                e.solid[w] |= bit;
            }
        }
        e.solid[w] & bit != 0
    }
}

/// Cached unedited base and last patched heights for one live rubble floor (`[x0, z0, base_y]`),
/// so repeated turns avoid re-evaluating 4,096 analytical Bay columns (#2443).
pub(super) struct FloorCells {
    pub base: Option<Box<[f32; 4096]>>,
    pub patched: Option<Box<[f32; 4096]>>,
    pub patched_store: u64,
    pub patched_rev: u64,
}

#[derive(Default)]
struct Pristine {
    source: Option<Source>,
    sectors: FastMap<(Key, bool), Kept>,
    floors: std::collections::VecDeque<([i32; 3], FloorCells)>,
    survey_cols: Option<SurveyCols>,
    bytes: usize,
    clock: u64,
}

thread_local! {
    static MOST: std::cell::Cell<usize> = const { std::cell::Cell::new(share(0)) };
    static PRISTINE: RefCell<Pristine> = Default::default();
}

impl Pristine {
    /// Forgets everything if the survey is not the one it came from.
    fn renew(&mut self) {
        let source = Some(Source::now());
        if self.source != source {
            *self = Self { source, ..Default::default() };
        }
    }

    fn evict(&mut self) {
        while self.bytes > MOST.get() && self.sectors.len() > 1 {
            let Some((&old, _)) = self.sectors.iter().min_by_key(|(_, k)| k.used) else { break };
            self.bytes -= self.sectors.remove(&old).map_or(0, |k| k.bytes);
        }
    }
}

impl Kept {
    fn uniform(k: Kind) -> Self {
        Self { data: KeptData::Uniform(k), bytes: size_of::<Self>(), used: 0, unseen: false }
    }

    fn empty_sparse() -> Self {
        Self {
            data: KeptData::Bricks {
                done_xz: [0; 4],
                coarse_ok: [0; 4],
                slot: Box::new([0u16; 4096]),
                whole: Vec::new(),
                mixed: Vec::new(),
                fine: Vec::new(),
                tints: FastMap::default(),
            },
            bytes: size_of::<Self>() + size_of::<[u16; 4096]>(),
            used: 0,
            unseen: false,
        }
    }

    fn of(s: &Scratch, coarse_exact: bool) -> Self {
        let first = s.cells[0];
        if !s.has_glass_tints() && s.fine_of.is_empty() && s.cells.iter().all(|&k| k == first) {
            return Self::uniform(first);
        }
        let mut slot = Box::new([0u16; 4096]);
        let mut whole = Vec::new();
        let mut mixed = Vec::new();
        let mut fine = Vec::new();
        let mut tints = FastMap::default();
        let mut fine_bytes = 0usize;
        for id in 0..4096 {
            let cells: [Kind; 64] = std::array::from_fn(|bit| s.cells[index(id, bit)]);
            if let Some(bt) = extract_brick_tints(s, id, &cells) {
                tints.insert(id as u16, bt);
            }
            if cells.iter().any(|k| k & FINE != 0) {
                let image = Image::read(s, id);
                fine_bytes += size_of::<(u16, Image)>() + image.fine.iter().map(|f| size_of_val(f) + 4 * f.2.len()).sum::<usize>();
                slot[id] = TAG_FINE | (fine.len() as u16);
                fine.push((id as u16, image));
            } else if cells.iter().any(|&k| k != cells[0]) {
                slot[id] = TAG_MIXED | (mixed.len() as u16);
                mixed.push((id as u16, cells));
            } else if cells[0] != 0 {
                slot[id] = TAG_WHOLE | (whole.len() as u16);
                whole.push((id as u16, cells[0]));
            }
        }
        whole.shrink_to_fit();
        mixed.shrink_to_fit();
        fine.shrink_to_fit();
        if !tints.is_empty() {
            tints.shrink_to_fit();
        }
        let bytes = size_of::<Self>()
            + size_of::<[u16; 4096]>()
            + whole.len() * size_of::<(u16, Kind)>()
            + mixed.len() * size_of::<(u16, [Kind; 64])>()
            + fine_bytes
            + tints_bytes(&tints);
        let coarse_ok = if coarse_exact { [!0; 4] } else { [0; 4] };
        Self { data: KeptData::Bricks { done_xz: [!0; 4], coarse_ok, slot, whole, mixed, fine, tints }, bytes, used: 0, unseen: false }
    }

    fn missing(&self, need_xz: [u64; 4]) -> [u64; 4] {
        match &self.data {
            KeptData::Uniform(_) => [0; 4],
            KeptData::Bricks { done_xz, .. } => std::array::from_fn(|w| need_xz[w] & !done_xz[w]),
        }
    }

    fn ingest_columns(&mut self, s: &Scratch, cols: [u64; 4], col_has_fine: [u64; 4]) -> usize {
        let KeptData::Bricks { done_xz, coarse_ok, slot, whole, mixed, fine, tints } = &mut self.data else {
            return 0;
        };
        let prev_tints_bytes = tints_bytes(tints);
        let mut added = 0usize;
        for (w, &word) in cols.iter().enumerate() {
            let todo = word & !done_xz[w];
            if todo == 0 {
                continue;
            }
            for bit in bits(todo) {
                let col = w * 64 + bit;
                let bx = col & 15;
                let bz = col >> 4;
                for by in 0..16 {
                    let id = brick_id([bx, by, bz]);
                    let cells: [Kind; 64] = std::array::from_fn(|b| s.cells[index(id, b)]);
                    if let Some(bt) = extract_brick_tints(s, id, &cells) {
                        tints.insert(id as u16, bt);
                    }
                    if cells.iter().any(|k| k & FINE != 0) {
                        let image = Image::read(s, id);
                        added += size_of::<(u16, Image)>() + image.fine.iter().map(|f| size_of_val(f) + 4 * f.2.len()).sum::<usize>();
                        slot[id] = TAG_FINE | (fine.len() as u16);
                        fine.push((id as u16, image));
                    } else if cells.iter().any(|&k| k != cells[0]) {
                        added += size_of::<(u16, [Kind; 64])>();
                        slot[id] = TAG_MIXED | (mixed.len() as u16);
                        mixed.push((id as u16, cells));
                    } else if cells[0] != 0 {
                        added += size_of::<(u16, Kind)>();
                        slot[id] = TAG_WHOLE | (whole.len() as u16);
                        whole.push((id as u16, cells[0]));
                    }
                }
            }
            done_xz[w] |= todo;
            coarse_ok[w] |= todo & !col_has_fine[w];
        }
        added += tints_bytes(tints).saturating_sub(prev_tints_bytes);
        self.bytes += added;
        added
    }

    /// Returns brick cells if column `(bx, bz)` of `id` is populated and provably matches coarse `bay::kind_single`.
    #[inline]
    pub(super) fn coarse_brick_cells(&self, id: usize) -> Option<[Kind; 64]> {
        match &self.data {
            KeptData::Uniform(k) => (*k & FINE == 0 && !self.unseen).then_some([*k; 64]),
            KeptData::Bricks { coarse_ok, slot, whole, mixed, .. } => {
                let [bx, _, bz] = brick_xyz(id);
                let col = bz * 16 + bx;
                if coarse_ok[col >> 6] & (1u64 << (col & 63)) == 0 {
                    return None;
                }
                let tag = slot[id];
                match tag >> 14 {
                    0 => Some([0; 64]),
                    1 => Some([whole[(tag & IDX_MASK) as usize].1; 64]),
                    2 => Some(mixed[(tag & IDX_MASK) as usize].1),
                    _ => None,
                }
            }
        }
    }

    /// Returns a single cell kind if column `(bx, bz)` of `id` is populated and provably matches coarse `bay::kind_single`.
    #[inline]
    pub(super) fn coarse_cell(&self, id: usize, lane: usize) -> Option<Kind> {
        match &self.data {
            KeptData::Uniform(k) => (*k & FINE == 0 && !self.unseen).then_some(*k),
            KeptData::Bricks { coarse_ok, slot, whole, mixed, .. } => {
                let [bx, _, bz] = brick_xyz(id);
                let col = bz * 16 + bx;
                if coarse_ok[col >> 6] & (1u64 << (col & 63)) == 0 {
                    return None;
                }
                let tag = slot[id];
                match tag >> 14 {
                    0 => Some(0),
                    1 => Some(whole[(tag & IDX_MASK) as usize].1),
                    2 => Some(mixed[(tag & IDX_MASK) as usize].1[lane]),
                    _ => None,
                }
            }
        }
    }

    #[inline]
    pub(super) fn is_air(&self, id: usize) -> bool {
        match &self.data {
            KeptData::Uniform(k) => *k == 0,
            KeptData::Bricks { slot, .. } => slot[id] == 0,
        }
    }

    #[inline]
    pub(super) fn brick_cells_and_attrs(&self, id: usize) -> ([Kind; 64], Option<[u32; 64]>) {
        match &self.data {
            KeptData::Uniform(k) => ([*k; 64], None),
            KeptData::Bricks { slot, whole, mixed, fine, tints, .. } => {
                let tag = slot[id];
                match tag >> 14 {
                    0 => ([0; 64], None),
                    1 => {
                        let cells = [whole[(tag & IDX_MASK) as usize].1; 64];
                        let attrs = if tints.is_empty() { None } else { attrs_from_tints(&cells, tints.get(&(id as u16))) };
                        (cells, attrs)
                    }
                    2 => {
                        let cells = mixed[(tag & IDX_MASK) as usize].1;
                        let attrs = if tints.is_empty() { None } else { attrs_from_tints(&cells, tints.get(&(id as u16))) };
                        (cells, attrs)
                    }
                    _ => {
                        let img = &fine[(tag & IDX_MASK) as usize].1;
                        (img.cells, img.attrs)
                    }
                }
            }
        }
    }

    /// Loads only brick `id` into `s` (assumed started via `start_raw`) and returns its pre-edit `Image`.
    pub(super) fn load_brick(&self, s: &mut Scratch, id: usize) -> Image {
        match &self.data {
            KeptData::Uniform(k) => {
                fill_brick(s, id, *k);
                Image::coarse([*k; 64])
            }
            KeptData::Bricks { slot, whole, mixed, fine, tints, .. } => {
                let tag = slot[id];
                match tag >> 14 {
                    0 => {
                        fill_brick(s, id, 0);
                        Image::coarse([0; 64])
                    }
                    1 => {
                        let k = whole[(tag & IDX_MASK) as usize].1;
                        fill_brick(s, id, k);
                        let cells = [k; 64];
                        let attrs = if tints.is_empty() { None } else { attrs_from_tints(&cells, tints.get(&(id as u16))) };
                        Image::coarse_with_attrs(cells, attrs)
                    }
                    2 => {
                        let cells = mixed[(tag & IDX_MASK) as usize].1;
                        for (bit, &k) in cells.iter().enumerate() {
                            s.cells[index(id, bit)] = k;
                        }
                        let attrs = if tints.is_empty() { None } else { attrs_from_tints(&cells, tints.get(&(id as u16))) };
                        Image::coarse_with_attrs(cells, attrs)
                    }
                    _ => {
                        let img = &fine[(tag & IDX_MASK) as usize].1;
                        img.load(s, id);
                        img.clone()
                    }
                }
            }
        }
    }

    fn load(&self, s: &mut Scratch, key: Key) {
        match &self.data {
            KeptData::Uniform(k) => {
                s.start_raw(key.x, key.y, key.z, key.level);
                s.cells.fill(*k);
            }
            KeptData::Bricks { whole, mixed, fine, tints, .. } => {
                s.start(key.x, key.y, key.z, key.level);
                for &(id, k) in whole {
                    fill_brick(s, id as usize, k);
                }
                for (id, cells) in mixed {
                    for (bit, &k) in cells.iter().enumerate() {
                        s.cells[index(*id as usize, bit)] = k;
                    }
                }
                for (id, image) in fine {
                    image.load(s, *id as usize);
                }
                for (&id, brick_tints) in tints {
                    for (bit, &coat) in brick_tints.iter().enumerate() {
                        if coat != 0 {
                            s.set_coat(index(id as usize, bit), coat);
                        }
                    }
                }
            }
        }
    }
}

/// A sector known whole without making it, and whether it is only held so, for nothing of it shows. `edited`: what is
/// asked for is about to be cut or drawn, so earth no longer stands for the beds. Only the finest cells have beds.
fn uniform_shortcut(key: Key, edited: bool) -> Option<(Kind, bool)> {
    if crate::bay::on() && !crate::podium::on() {
        let beds = key.level == 0;
        if !(edited && beds) && crate::bay::is_uniform_earth_sector(key.x, key.y, key.z, key.level) {
            return Some((crate::kinds::kind(crate::kinds::EARTH, crate::kinds::OWN), beds));
        }
        let (_, hi_sec) = crate::city::span(key.x, key.z, key.level);
        if key.y > hi_sec {
            return Some((0, false));
        }
    }
    None
}

fn expand_cols_mask(cols: [u64; 4]) -> [u64; 64] {
    let mut mask = [0u64; 64];
    for (w, &word) in cols.iter().enumerate() {
        for bit in bits(word) {
            let col = w * 64 + bit;
            let bx = col & 15;
            let bz = col >> 4;
            let row_bits = 0xfu64 << (bx * 4);
            for dz in 0..4 {
                mask[bz * 4 + dz] |= row_bits;
            }
        }
    }
    mask
}

/// Ensures the requested brick columns `need_xz` (bit `bz * 16 + bx`) of `(key, s.finer && s.fine_detail)` are
/// cached — building only the missing columns in Bay mode instead of all 4,096 — then runs `f` (#2443).
/// Only edits, and the coarser copies made from them, ask by columns: a deep sector is given with its beds (#2540).
pub(super) fn with_sector_columns<R>(
    s: &mut Scratch,
    key: Key,
    need_xz: [u64; 4],
    f: impl FnOnce(&Kept, &mut Scratch) -> R,
) -> R {
    with_columns(s, key, need_xz, true, f)
}

fn with_columns<R>(
    s: &mut Scratch,
    key: Key,
    need_xz: [u64; 4],
    edited: bool,
    f: impl FnOnce(&Kept, &mut Scratch) -> R,
) -> R {
    let id = (key, s.finer && s.fine_detail);
    let missing = PRISTINE.with_borrow_mut(|p| {
        p.renew();
        p.clock += 1;
        let clock = p.clock;
        if edited && p.sectors.get(&id).is_some_and(|k| k.unseen) {
            p.bytes -= p.sectors.remove(&id).map_or(0, |k| k.bytes);
        }
        if let Some(kept) = p.sectors.get_mut(&id) {
            kept.used = clock;
            kept.missing(need_xz)
        } else if let Some((k, unseen)) = uniform_shortcut(key, edited) {
            let mut kept = Kept { unseen, ..Kept::uniform(k) };
            kept.used = clock;
            p.bytes += kept.bytes;
            p.sectors.insert(id, kept);
            p.evict();
            [0; 4]
        } else {
            need_xz
        }
    });
    if missing != [0; 4] {
        let partial_ok = crate::bay::on() && !crate::podium::on() && missing != [!0; 4];
        let partial_fine = if partial_ok {
            let mask = expand_cols_mask(missing);
            s.start_raw(key.x, key.y, key.z, key.level);
            crate::bay::make_columns(s, &mask)
        } else {
            None
        };
        if let Some(col_has_fine) = partial_fine {
            PRISTINE.with_borrow_mut(|p| {
                p.renew();
                p.clock += 1;
                let clock = p.clock;
                let added = match p.sectors.entry(id) {
                    std::collections::hash_map::Entry::Occupied(mut e) => {
                        let kept = e.get_mut();
                        kept.used = clock;
                        kept.ingest_columns(s, missing, col_has_fine)
                    }
                    std::collections::hash_map::Entry::Vacant(e) => {
                        let mut kept = Kept::empty_sparse();
                        kept.used = clock;
                        let base_bytes = kept.bytes;
                        let col_bytes = kept.ingest_columns(s, missing, col_has_fine);
                        e.insert(kept);
                        base_bytes + col_bytes
                    }
                };
                p.bytes += added;
                p.evict();
            });
        } else {
            crate::fill(s, key.x, key.y, key.z, key.level, &[]);
            let mut built = Kept::of(s, !id.1);
            PRISTINE.with_borrow_mut(|p| {
                p.renew();
                p.clock += 1;
                built.used = p.clock;
                p.bytes += built.bytes;
                if let Some(old) = p.sectors.insert(id, built) {
                    p.bytes -= old.bytes;
                }
                p.evict();
            });
        }
    }
    PRISTINE.with_borrow(|p| f(&p.sectors[&id], s))
}

/// Read-only view of the pristine L0 sector cache for one batch query (`fill_solid_box`, `walk_floor_columns`).
#[derive(Clone, Copy)]
pub(super) struct PristineLookup<'a> {
    sectors: Option<&'a FastMap<(Key, bool), Kept>>,
}

impl<'a> PristineLookup<'a> {
    #[inline]
    pub(super) fn sector(&self, key: Key) -> Option<&'a Kept> {
        let map = self.sectors?;
        map.get(&(key, true)).or_else(|| map.get(&(key, false)))
    }
}

/// Runs `f` with a read-only lookup handle to cached pristine sectors if valid for the active survey source.
pub(super) fn with_kept_lookup<R>(f: impl FnOnce(PristineLookup<'_>) -> R) -> R {
    let now = Some(Source::now());
    PRISTINE.with_borrow(|p| {
        let sectors = (p.source == now).then_some(&p.sectors);
        f(PristineLookup { sectors })
    })
}

/// Fast O(1) coarse cell lookup against already-cached pristine L0 sectors (no builds, no eviction).
#[inline]
pub(super) fn coarse_kind(x: i32, y: i32, z: i32) -> Option<Kind> {
    let now = Some(Source::now());
    let key = Key { x: x >> 6, y: y >> 6, z: z >> 6, level: 0 };
    let p = [x, y, z].map(|n| n as usize & 63);
    let id = brick_id(p.map(|v| v >> 2));
    let ln = lane(p);
    PRISTINE.with_borrow(|pr| {
        if pr.source != now {
            return None;
        }
        pr.sectors
            .get(&(key, true))
            .and_then(|k| k.coarse_cell(id, ln))
            .or_else(|| pr.sectors.get(&(key, false)).and_then(|k| k.coarse_cell(id, ln)))
    })
}

/// A world of this arena opens: whatever another kept is let go.
pub(super) fn open(arena_words: usize) {
    MOST.set(share(arena_words));
    PRISTINE.take();
    crate::bay::configure_partial_cols(arena_words);
}

/// The sectors kept and their bytes, and the most there may be.
#[cfg(test)]
pub(super) fn kept() -> (usize, usize, usize) {
    PRISTINE.with_borrow(|p| (p.sectors.len(), p.bytes, MOST.get()))
}

/// Inserts a synthetic `Scratch` snapshot into the thread-local pristine cache for cold-path unit tests.
#[cfg(test)]
pub(super) fn seed_for_test(key: Key, s: &Scratch) {
    let id = (key, s.finer && s.fine_detail);
    let mut built = Kept::of(s, !id.1);
    PRISTINE.with_borrow_mut(|p| {
        p.renew();
        p.clock += 1;
        built.used = p.clock;
        p.bytes += built.bytes;
        if let Some(old) = p.sectors.insert(id, built) {
            p.bytes -= old.bytes;
        }
    });
}

/// `crate::fill` without edits, from memory where the same sector was asked for before.
pub(super) fn fill(s: &mut Scratch, key: Key) {
    with_columns(s, key, [!0; 4], false, |kept, s| kept.load(s, key));
}

/// The cached heights for the rubble floor at `x0`, `z0`, `base_y`, together with the shared survey column cache.
pub(super) fn with_floor<R>(x0: i32, z0: i32, base_y: i32, f: impl FnOnce(&mut FloorCells, &mut SurveyCols) -> R) -> R {
    let key = [x0, z0, base_y];
    let (source, mut floor, mut cols) = PRISTINE.with_borrow_mut(|p| {
        p.renew();
        let floor = match p.floors.iter().position(|(k, _)| *k == key).and_then(|i| p.floors.remove(i)) {
            Some((_, floor)) => floor,
            None => FloorCells {
                base: None,
                patched: None,
                patched_store: 0,
                patched_rev: 0,
            },
        };
        let cols = p.survey_cols.take().unwrap_or_else(SurveyCols::new);
        (p.source, floor, cols)
    });
    let out = f(&mut floor, &mut cols);
    PRISTINE.with_borrow_mut(|p| {
        p.renew();
        if p.source == source {
            p.survey_cols = Some(cols);
            p.floors.push_back((key, floor));
            if p.floors.len() > FLOORS {
                p.floors.pop_front();
            }
        }
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::surface;
    use crate::kinds::{self, CONCRETE, GLASS, RUBBLE};

    #[test]
    fn glass_tint_pristine_kept_full_sparse_bytes_and_untinted_zero_alloc() {
        let key = Key { x: 3, y: 1, z: 2, level: 0 };

        // 1. Untinted sector: zero heap allocations in `tints`, `attrs == None`, `dst` stays untinted.
        let mut plain = Scratch::new();
        plain.start(key.x, key.y, key.z, 0);
        for bit in 0..64 {
            plain.cells[index(0, bit)] = kinds::kind(CONCRETE, 10);
            plain.cells[index(1, bit)] = if bit < 32 { kinds::kind(GLASS, 248) } else { kinds::kind(CONCRETE, 5) };
        }
        let untinted = Kept::of(&plain, true);
        let KeptData::Bricks { ref tints, .. } = untinted.data else { panic!("expected bricks") };
        assert!(tints.is_empty());
        assert_eq!(tints.capacity(), 0, "untinted hot path must not allocate tints map");
        assert_eq!(untinted.brick_cells_and_attrs(0).1, None);
        assert_eq!(untinted.brick_cells_and_attrs(1).1, None);
        let mut dst = Scratch::new();
        untinted.load(&mut dst, key);
        assert!(!dst.has_glass_tints(), "loading untinted Kept must not allocate Scratch glass_tint");
        dst.start_raw(key.x, key.y, key.z, 0);
        assert_eq!(untinted.load_brick(&mut dst, 1).attrs, None);

        // 2. All-same-kind sector with a single tinted cell must NOT collapse to KeptData::Uniform.
        let mut all_glass = Scratch::new();
        all_glass.start(key.x, key.y, key.z, 0);
        all_glass.cells.fill(kinds::kind(GLASS, 248));
        all_glass.set_glass_tint(index(0, 5), 210);
        let kept_all = Kept::of(&all_glass, true);
        assert!(matches!(kept_all.data, KeptData::Bricks { .. }), "tinted same-kind sector must not collapse to Uniform");
        let img0 = kept_all.load_brick(&mut dst, 0);
        let attrs0 = img0.attrs.expect("brick 0 must carry tint attr");
        assert_eq!(attrs0[5], surface::surface(kinds::kind(GLASS, 210)));
        assert_eq!(attrs0[0], surface::surface(kinds::kind(GLASS, 248)));
        kept_all.load(&mut dst, key);
        assert_eq!(dst.glass_tint(index(0, 5)), 210);
        assert_eq!(dst.glass_tint(index(0, 0)), 0);

        // 3. Mixed whole + mixed + fine bricks with valid tints, stale/invalid tints ignored, and exact byte accounting.
        let mut src = Scratch::new();
        src.start(key.x, key.y, key.z, 0);
        // Brick 0 (whole): all 64 cells glass 249, tint 180.
        for bit in 0..64 {
            let i = index(0, bit);
            src.cells[i] = kinds::kind(GLASS, 249);
            src.set_glass_tint(i, 180);
        }
        // Brick 1 (mixed): bit 0 glass 250 tint 120; bit 1 rubble glass 251 tint 90;
        // bit 2 legacy upper glass 245 with bogus tint 120 (must be ignored);
        // bit 3 concrete with bogus tint 120 (must be ignored); bit 4 glass 252 tint 242 (out of range, ignored).
        let mixed_id = brick_id([1, 0, 0]);
        src.cells[index(mixed_id, 0)] = kinds::kind(GLASS, 250);
        src.set_glass_tint(index(mixed_id, 0), 120);
        src.cells[index(mixed_id, 1)] = kinds::kind(GLASS, 251) | RUBBLE;
        src.set_glass_tint(index(mixed_id, 1), 90);
        src.cells[index(mixed_id, 2)] = kinds::kind(GLASS, 245);
        src.set_glass_tint(index(mixed_id, 2), 120);
        src.cells[index(mixed_id, 3)] = kinds::kind(CONCRETE, 10);
        src.set_glass_tint(index(mixed_id, 3), 120);
        src.cells[index(mixed_id, 4)] = kinds::kind(GLASS, 252);
        src.set_glass_tint(index(mixed_id, 4), 242);

        // Brick 2 (fine + tinted neighbor): bit 0 FINE glass tint 77, bit 1 plain glass 253 tint 77.
        let fine_id = brick_id([2, 0, 0]);
        let mut fine_block = [0 as Kind; 512];
        fine_block[0] = kinds::kind(CONCRETE, 10);
        src.cells[index(fine_id, 0)] = kinds::kind(GLASS, 248) | FINE;
        src.restore_fine(index(fine_id, 0) as u32, fine_block, 18);
        src.set_glass_tint(index(fine_id, 0), 77);
        src.cells[index(fine_id, 1)] = kinds::kind(GLASS, 253);
        src.set_glass_tint(index(fine_id, 1), 77);

        let kept = Kept::of(&src, false);
        let KeptData::Bricks { ref whole, ref mixed, ref fine, ref tints, .. } = kept.data else { panic!("expected bricks") };
        assert_eq!(tints.len(), 3);
        let fine_bytes: usize = fine
            .iter()
            .map(|(_, img)| size_of::<(u16, Image)>() + img.fine.iter().map(|f| size_of_val(f) + 4 * f.2.len()).sum::<usize>())
            .sum();
        let expected_bytes = size_of::<Kept>()
            + size_of::<[u16; 4096]>()
            + whole.len() * size_of::<(u16, Kind)>()
            + mixed.len() * size_of::<(u16, [Kind; 64])>()
            + fine_bytes
            + tints_bytes(tints);
        assert_eq!(kept.bytes, expected_bytes, "Kept::of byte accounting must match sparse tints capacity");

        // Verify load_brick and brick_cells_and_attrs match Image::read on src.
        dst.start_raw(key.x, key.y, key.z, 0);
        for id in [0, mixed_id, fine_id] {
            let truth = Image::read(&src, id);
            let loaded = kept.load_brick(&mut dst, id);
            assert!(loaded == truth, "load_brick mismatch for brick {id}");
            let (bc, ba) = kept.brick_cells_and_attrs(id);
            assert_eq!(bc, truth.cells);
            assert_eq!(ba, truth.attrs);
        }
        let mixed_attrs = kept.brick_cells_and_attrs(mixed_id).1.unwrap();
        assert_eq!(mixed_attrs[0], surface::surface(kinds::kind(GLASS, 120)));
        assert_eq!(mixed_attrs[1], surface::surface(kinds::kind(GLASS, 90) | RUBBLE));
        assert_eq!(mixed_attrs[2], surface::surface(kinds::kind(GLASS, 245)));
        assert_eq!(mixed_attrs[3], surface::surface(kinds::kind(CONCRETE, 10)));
        assert_eq!(mixed_attrs[4], surface::surface(kinds::kind(GLASS, 252)));
        let fine_attrs = kept.brick_cells_and_attrs(fine_id).1.unwrap();
        assert_eq!(fine_attrs[0], surface::surface(kinds::kind(GLASS, 77) | FINE));
        assert_eq!(fine_attrs[1], surface::surface(kinds::kind(GLASS, 77)));

        // Verify full Kept::load restores s.glass_tint identically across whole, mixed, and fine bricks.
        kept.load(&mut dst, key);
        for id in [0, mixed_id, fine_id] {
            assert!(Image::read(&dst, id) == Image::read(&src, id), "Kept::load roundtrip mismatch for brick {id}");
        }

        // 4. Incremental `empty_sparse` + `ingest_columns` byte accounting: untinted column first, tinted column second.
        let mut sparse = Kept::empty_sparse();
        let col_untinted = [1u64 << 3, 0, 0, 0]; // (bx=3, bz=0), empty air
        let added_air = sparse.ingest_columns(&src, col_untinted, [0; 4]);
        assert_eq!(added_air, 0);
        let KeptData::Bricks { ref tints, .. } = sparse.data else { panic!("expected bricks") };
        assert_eq!(tints.capacity(), 0, "untinted column ingest must not allocate tints map");

        let col_tinted = [1u64 | (1u64 << 1) | (1u64 << 2), 0, 0, 0];
        let added_tinted = sparse.ingest_columns(&src, col_tinted, [1u64 << 2, 0, 0, 0]);
        assert!(added_tinted > 0);
        let KeptData::Bricks { ref whole, ref mixed, ref fine, ref tints, .. } = sparse.data else { panic!("expected bricks") };
        let sparse_fine_bytes: usize = fine
            .iter()
            .map(|(_, img)| size_of::<(u16, Image)>() + img.fine.iter().map(|f| size_of_val(f) + 4 * f.2.len()).sum::<usize>())
            .sum();
        assert_eq!(
            sparse.bytes,
            size_of::<Kept>()
                + size_of::<[u16; 4096]>()
                + whole.len() * size_of::<(u16, Kind)>()
                + mixed.len() * size_of::<(u16, [Kind; 64])>()
                + sparse_fine_bytes
                + tints_bytes(tints),
            "incremental ingest_columns byte accounting must match sparse tints capacity"
        );
        assert_eq!(sparse.brick_cells_and_attrs(mixed_id).1, Some(mixed_attrs));
        assert_eq!(sparse.brick_cells_and_attrs(fine_id).1, Some(fine_attrs));
    }
}

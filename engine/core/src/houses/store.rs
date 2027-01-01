//! On-demand whole-building store with raw-byte resident records and an LRU byte-budgeted cache (#2580).
//!
//! Keeps city-scale building records as their raw `HSE1` (112 B) + `HSX1/2` (8/16 B) + `HSV1` bytes
//! plus compact form byte offsets, decoding a `Site` (and its `Form`) only when needed and building
//! `House` geometry only when a query enters its reach. Built houses are held in an intrusive
//! doubly-linked SLRU store capped to a strict heap byte budget, and eviction + rebuild produces a
//! byte-identical house.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};
use std::mem::size_of;

/// Fast deterministic hasher for dense `u32` house indices (avoids SipHash on every column lookup).
#[derive(Default)]
struct FastU32Hasher(u64);

impl Hasher for FastU32Hasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }

    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut h = self.0;
        for &b in bytes {
            h = (h ^ u64::from(b)).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        }
        self.0 = h;
    }

    #[inline]
    fn write_u32(&mut self, i: u32) {
        let mut x = u64::from(i).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        x ^= x >> 32;
        self.0 = x;
    }
}

/// Buildings whose uprights are remembered: three times as many as stand within 512 m of anybody.
const MOST_BARS: usize = 8192;

type FastMap<K, V> = HashMap<K, V, BuildHasherDefault<FastU32Hasher>>;
type FastSet<K> = HashSet<K, BuildHasherDefault<FastU32Hasher>>;

/// Fast polynomial `(sin(x), cos(x))` accurate to `< 5e-6` rad for conservative spatial-index AABBs.
#[inline]
fn fast_sin_cos(x: f32) -> (f32, f32) {
    if x.abs() > 1e5 {
        return x.sin_cos();
    }
    const INV_PI: f32 = std::f32::consts::FRAC_1_PI;
    const PI: f32 = std::f32::consts::PI;
    let k = (x * INV_PI).round();
    let y = x - k * PI;
    let y2 = y * y;
    let s = y * (1.0 + y2 * (-1.0 / 6.0 + y2 * (1.0 / 120.0 + y2 * (-1.0 / 5040.0 + y2 * (1.0 / 362880.0)))));
    let c = 1.0 + y2 * (-0.5 + y2 * (1.0 / 24.0 + y2 * (-1.0 / 720.0 + y2 * (1.0 / 40320.0 - y2 * (1.0 / 3628800.0)))));
    if (k as i32) & 1 != 0 {
        (-s, -c)
    } else {
        (s, c)
    }
}

use crate::fittings::{Fitting, FittingKey, PlacedFitting};
use crate::houses::form;
use crate::houses::record::{self, HOUSE_BYTES, LotLine};
use crate::houses::{FarWall, GarageSill, House, Ring, ShopUse, Site, make, tuning};
use crate::landmarks::HOUSES;

/// Default LRU byte budget for built houses per Wasm instance (24 MiB; adjusted per tier by `world_budget`).
pub const DEFAULT_BUDGET_BYTES: usize = 24 << 20;

const NONE_SLOT: u32 = u32::MAX;
const META_BUDGET_MIN: usize = 2 << 20;
const META_BUDGET_MAX: usize = 16 << 20;
/// Cap on resident per-house metadata + registered fitting sets so driving across the city
/// unloads distant houses' fittings instead of growing `crate::fittings` without limit (#2580).
const MAX_META_ENTRIES: usize = 2_048;
/// 4-way set-associative cache for `conservative_reach` (1024 sets × 4 ways = 4096 entries = 128 KiB,
/// allocated lazily on first query so load memory is 0 bytes and sector queries never thrash).
const REACH_CACHE_SETS: usize = 1024;
const REACH_CACHE_WAYS: usize = 4;
const REACH_CACHE_LEN: usize = REACH_CACHE_SETS * REACH_CACHE_WAYS;

#[derive(Clone, Copy)]
struct ReachCacheEntry {
    idx: u32,
    reach: [f32; 6],
    at: [i32; 3],
    along: [f32; 2],
    low: [i32; 2],
    high: [i32; 2],
}

impl ReachCacheEntry {
    const EMPTY: Self = Self {
        idx: NONE_SLOT,
        reach: [0.0; 6],
        at: [0; 3],
        along: [1.0, 0.0],
        low: [0; 2],
        high: [0; 2],
    };
}

/// Compact raw-byte storage for all whole-building records (`HSE1` + optional `HSX1/2` + optional `HSV1`).
///
/// Owns the single staged `Vec<u8>` moved from `bay::room` with zero copy, keeping resident overhead
/// for 192k records + 35k forms to just the raw bytes plus 8 bytes per form offset (~0.28 MiB).
pub(crate) struct RawHouses {
    pub(crate) bytes: Vec<u8>,
    pub(crate) count: usize,
    pub(crate) hse_off: usize,
    pub(crate) hsx_off: usize,
    pub(crate) hsx_stride: u8,
    pub(crate) hsv_off: usize,
    pub(crate) hsv_len: usize,
    /// Sorted `(house_idx, byte_off_from_hsv_off)` for records carrying an `HSV1` form.
    pub(crate) form_index: Vec<(u32, u32)>,
    /// True when raw `HSE1` rows are already in non-decreasing `key` order (zero-memory key index).
    pub(crate) keys_sorted: bool,
    /// Non-empty ONLY when `!keys_sorted`: record indices stably sorted by ascending `key`.
    pub(crate) key_order: Vec<u32>,
    /// Strictly ascending `Site::key` values marked as single-tenant anchor commercial buildings (`ANC1`, #3232).
    pub(crate) anchor_houses: Vec<u64>,
}

impl Default for RawHouses {
    fn default() -> Self {
        Self::empty()
    }
}

impl RawHouses {
    pub(crate) fn empty() -> Self {
        Self {
            bytes: Vec::new(),
            count: 0,
            hse_off: 0,
            hsx_off: 0,
            hsx_stride: 0,
            hsv_off: 0,
            hsv_len: 0,
            form_index: Vec::new(),
            keys_sorted: true,
            key_order: Vec::new(),
            anchor_houses: Vec::new(),
        }
    }

    /// Encodes an in-memory `&[Site]` slice (used by tests calling `landmarks::raise`) into the same
    /// compact raw-byte representation as `bay::load_rules`.
    pub(crate) fn from_sites(sites: &[Site]) -> Self {
        let n = sites.len();
        if n == 0 {
            return Self::empty();
        }
        let hse = record::encode(sites);
        let has_extras = sites.iter().any(|s| !s.extras.is_default());
        let hsx = if has_extras {
            let ex: Vec<_> = sites.iter().map(|s| s.extras).collect();
            record::encode_extras(&ex)
        } else {
            Vec::new()
        };
        let has_forms = sites.iter().any(|s| s.form.is_some());
        let hsv = if has_forms {
            form::encode(
                sites
                    .iter()
                    .enumerate()
                    .filter_map(|(i, s)| s.form.as_deref().map(|f| (i as u32, f))),
            )
        } else {
            Vec::new()
        };

        let mut bytes = Vec::with_capacity(hse.len() + hsx.len() + hsv.len());
        let hse_off = 8;
        bytes.extend_from_slice(&hse);
        let (hsx_off, hsx_stride) = if has_extras {
            let off = bytes.len() + 8;
            bytes.extend_from_slice(&hsx);
            (off, record::HOUSE_EXTRAS_BYTES as u8)
        } else {
            (0, 0)
        };
        let (hsv_off, hsv_len, form_index) = if has_forms {
            let off = bytes.len();
            bytes.extend_from_slice(&hsv);
            let (idx, len, _) = form::validate_and_index(&bytes[off..]).unwrap_or_default();
            (off, len, idx)
        } else {
            (0, 0, Vec::new())
        };

        let mut keys_sorted = true;
        let mut prev_k = 0u64;
        for (i, s) in sites.iter().enumerate() {
            if i > 0 && s.key < prev_k {
                keys_sorted = false;
                break;
            }
            prev_k = s.key;
        }
        let key_order = if keys_sorted {
            Vec::new()
        } else {
            let mut order: Vec<u32> = (0..n as u32).collect();
            order.sort_by_key(|&i| sites[i as usize].key);
            order
        };

        let mut anchor_houses: Vec<u64> = sites.iter().filter(|s| s.single_tenant).map(|s| s.key).collect();
        anchor_houses.sort_unstable();
        anchor_houses.dedup();

        Self {
            bytes,
            count: n,
            hse_off,
            hsx_off,
            hsx_stride,
            hsv_off,
            hsv_len,
            form_index,
            keys_sorted,
            key_order,
            anchor_houses,
        }
    }

    #[inline]
    pub(crate) fn len(&self) -> usize {
        self.count
    }

    #[inline]
    pub(crate) fn record(&self, idx: usize) -> Option<&[u8; HOUSE_BYTES]> {
        if idx >= self.count {
            return None;
        }
        let off = self.hse_off + idx * HOUSE_BYTES;
        self.bytes.get(off..off + HOUSE_BYTES)?.first_chunk::<HOUSE_BYTES>()
    }

    #[inline]
    pub(crate) fn hsx_body(&self) -> &[u8] {
        if self.hsx_stride == 0 {
            return &[];
        }
        let len = self.count * usize::from(self.hsx_stride);
        self.bytes.get(self.hsx_off..self.hsx_off + len).unwrap_or(&[])
    }

    #[inline]
    pub(crate) fn hsv_section(&self) -> &[u8] {
        if self.hsv_len == 0 {
            return &[];
        }
        self.bytes.get(self.hsv_off..self.hsv_off + self.hsv_len).unwrap_or(&[])
    }

    #[inline]
    pub(crate) fn form_offset(&self, idx: usize) -> Option<u32> {
        if self.form_index.is_empty() {
            return None;
        }
        let target = idx as u32;
        self.form_index
            .binary_search_by_key(&target, |&(h, _)| h)
            .ok()
            .map(|pos| self.form_index[pos].1)
    }

    #[inline]
    pub(crate) fn key(&self, idx: usize) -> u64 {
        self.record(idx).map_or(0, record::raw_key)
    }

    #[inline]
    pub(crate) fn corner(&self, idx: usize) -> [i32; 2] {
        self.record(idx).map_or([0, 0], record::raw_corner)
    }

    #[inline]
    pub(crate) fn turn(&self, idx: usize) -> i32 {
        self.record(idx).map_or(0, record::raw_turn)
    }

    #[inline]
    pub(crate) fn foot(&self, idx: usize) -> i32 {
        self.record(idx).map_or(0, record::raw_foot)
    }

    #[inline]
    pub(crate) fn origin(&self, idx: usize) -> [f32; 2] {
        self.record(idx).map_or([0.0, 0.0], record::raw_origin)
    }

    #[inline]
    pub(crate) fn order_idx(&self, pos: usize) -> usize {
        if self.keys_sorted {
            pos
        } else {
            self.key_order[pos] as usize
        }
    }

    #[inline]
    pub(crate) fn built_over(&self, key: u64) -> bool {
        if self.count == 0 {
            return false;
        }
        if self.keys_sorted {
            let (mut lo, mut hi) = (0usize, self.count);
            while lo < hi {
                let mid = lo + (hi - lo) / 2;
                let mk = self.key(mid);
                if mk < key {
                    lo = mid + 1;
                } else if mk > key {
                    hi = mid;
                } else {
                    return true;
                }
            }
            false
        } else {
            self.key_order
                .binary_search_by_key(&key, |&i| self.key(i as usize))
                .is_ok()
        }
    }

    #[inline]
    pub(crate) fn wing_idx(&self, idx: usize) -> u16 {
        let k = self.key(idx);
        if self.keys_sorted {
            let mut j = idx;
            let mut count = 0u16;
            while j > 0 && self.key(j - 1) == k {
                j -= 1;
                count = count.saturating_add(1);
            }
            count
        } else {
            let start = self.key_order.partition_point(|&i| self.key(i as usize) < k);
            let mut count = 0u16;
            for &other in &self.key_order[start..] {
                let o = other as usize;
                if self.key(o) != k {
                    break;
                }
                if o < idx {
                    count = count.saturating_add(1);
                }
            }
            count
        }
    }

    #[inline]
    pub(crate) fn fitting_key(&self, idx: usize) -> u64 {
        let k = self.key(idx);
        let w = self.wing_idx(idx);
        if w == 0 {
            k
        } else {
            k ^ u64::from(w).wrapping_mul(0x9E37_79B9_7F4A_7C15)
        }
    }

    /// Decodes a full `Site` (including its `HouseExtras` and optional `Form`) on demand for record `idx`.
    pub(crate) fn decode_site(&self, idx: usize) -> Option<Site> {
        let rec = self.record(idx)?;
        let hsx_slice = if self.hsx_stride == 0 {
            &[]
        } else {
            let stride = usize::from(self.hsx_stride);
            let start = idx * stride;
            self.hsx_body().get(start..start + stride)?
        };
        let form = self
            .form_offset(idx)
            .and_then(|off| form::decode_at(self.hsv_section(), off).map(|(_, f)| f));
        let mut site = Site::decode_from_raw(rec, hsx_slice, self.hsx_stride, form)?;
        site.single_tenant = self.anchor_houses.binary_search(&site.key).is_ok();
        Some(site)
    }

    #[inline]
    pub(crate) fn uses_general_plan(&self, idx: usize) -> bool {
        self.record(idx)
            .is_some_and(|rec| record::raw_uses_general_plan(rec, self.form_offset(idx).is_some()))
    }

    #[inline]
    pub(crate) fn let_out(&self, idx: usize) -> bool {
        // (The one frozen plan is known by its extras too: of the few that may be it, the record is read whole.)
        self.record(idx).is_some_and(|rec| {
            record::raw_let_out(rec, self.form_offset(idx).is_some())
                .unwrap_or_else(|| self.decode_site(idx).is_some_and(|site| site.let_out()))
        })
    }

    #[inline]
    pub(crate) fn in_lot(&self, idx: usize, u: f32, w: f32) -> bool {
        let Some(rec) = self.record(idx) else { return false };
        let origin = record::raw_origin(rec);
        record::raw_in_lot(rec, self.hsv_section(), self.form_offset(idx), origin, u, w)
    }

    #[inline]
    pub(crate) fn lot(&self, idx: usize) -> Option<[f64; 2]> {
        let rec = self.record(idx)?;
        Some([f64::from(record::raw_width_q(rec)) / 4.0, f64::from(record::raw_depth_q(rec)) / 4.0])
    }

    #[inline]
    pub(crate) fn stand(&self, idx: usize) -> Option<[f64; 4]> {
        let rec = self.record(idx)?;
        let cell = record::raw_corner(rec).map(|v| v.div_euclid(10));
        let foot = record::raw_foot(rec);
        let t = record::raw_turn(rec) as f32 * 1e-6;
        let along = [t.cos(), t.sin()];
        Some([
            f64::from(cell[0]),
            f64::from(foot),
            f64::from(cell[1]),
            f64::from(along[1].atan2(along[0])),
        ])
    }

    /// Computes `[low_x, low_z, high_x, high_z]` in world cells from raw bytes with zero heap allocations.
    /// Guaranteed to enclose the exact `Hero` AABB from `conservative_reach`.
    #[inline]
    pub(crate) fn fast_world_aabb_with_form(
        &self,
        idx: usize,
        form_off: Option<u32>,
        active_tuning: tuning::HouseTuning,
    ) -> Option<[i32; 4]> {
        let rec = self.record(idx)?;
        let r = record::raw_fast_plan_reach(
            rec,
            self.hsx_body(),
            self.hsx_stride,
            idx,
            self.hsv_section(),
            form_off,
            active_tuning,
        );
        let [x, z] = record::raw_corner(rec).map(|v| v.div_euclid(10));
        let t = record::raw_turn(rec) as f32 * 1e-6;
        let (s, c) = fast_sin_cos(t);
        let (mut lx, mut lz) = (i32::MAX, i32::MAX);
        let (mut hx, mut hz) = (i32::MIN, i32::MIN);
        for (u, w) in [(r[0], r[1]), (r[2], r[1]), (r[0], r[3]), (r[2], r[3])] {
            let cx = x + ((u * c - w * s) * 10.0) as i32;
            let cz = z + ((u * s + w * c) * 10.0) as i32;
            lx = lx.min(cx - 2);
            lz = lz.min(cz - 2);
            hx = hx.max(cx + 2);
            hz = hz.max(cz + 2);
        }
        Some([lx, lz, hx, hz])
    }

    #[inline]
    pub(crate) fn fast_world_aabb(&self, idx: usize, active_tuning: tuning::HouseTuning) -> Option<[i32; 4]> {
        self.fast_world_aabb_with_form(idx, self.form_offset(idx), active_tuning)
    }

    pub(crate) fn lot_lines_at(&self, idx: usize) -> Option<Vec<LotLine>> {
        let rec = self.record(idx)?;
        Some(record::raw_lot_lines(rec, self.hsv_section(), self.form_offset(idx)))
    }

    pub(crate) fn survey_lot(&self, idx: usize) -> Option<(u64, Vec<LotLine>)> {
        let rec = self.record(idx)?;
        Some((
            record::raw_key(rec),
            record::raw_lot_lines(rec, self.hsv_section(), self.form_offset(idx)),
        ))
    }

    pub(crate) fn heap_bytes(&self) -> usize {
        self.bytes.capacity()
            + self.form_index.capacity() * size_of::<(u32, u32)>()
            + self.key_order.capacity() * size_of::<u32>()
    }
}

/// Small per-house query results kept apart from heavy voxel solids so lamp scans, storefront
/// reads, glazing checks, and column reach rejections never force a house rebuild (#2580).
struct HouseMeta {
    lamps: Box<[[f32; 4]]>,
    fronts: Box<[[f32; 9]]>,
    actual_reach: [f32; 6],
    clears: [i16; 4],
    garages: Box<[GarageSill]>,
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
            clears: house.clears,
            garages: house.garage_sills.as_slice().into(),
            glass: house.glass,
        }
    }

    #[inline]
    fn heap_bytes(&self) -> usize {
        size_of::<Self>()
            + self.lamps.len() * size_of::<[f32; 4]>()
            + self.fronts.len() * size_of::<[f32; 9]>()
            + self.garages.len() * size_of::<GarageSill>()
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

fn hung_keyed(house: &House, corner: [i32; 2], foot: i32, turn_urad: i32, key: u64) -> Vec<(FittingKey, PlacedFitting)> {
    let turn = f64::from(turn_urad) * 1e-6;
    let (s, c) = turn.sin_cos();
    let yaw = crate::fittings::radians_to_yaw16(-turn as f32);
    let fkey = if house.fitting_key != 0 { house.fitting_key } else { key };
    let mut out = Vec::with_capacity(house.fittings.len());
    for (n, f) in house.fittings.iter().enumerate() {
        let [a, y, o] = f.at.map(|v| f64::from(v) * 0.25);
        let [x, z] = corner.map(|v| f64::from(v) * 0.1);
        let Some(at) = crate::fittings::cells_to_pos32([x + a * c - o * s, f64::from(foot) + y, z + a * s + o * c]) else {
            continue;
        };
        let ord = n as u32;
        out.push(((fkey, ord), PlacedFitting::from_fitting(fkey, ord, f, at, yaw)));
    }
    out
}

/// Whether a column whose cell is `s_m` wide may have something of a house that reaches so far.
/// (The last cell of a moulding has its middle past the end of it. Where three buildings' boxes meet, those that stood in
/// none by their middles were left out, and a cornice had a notch at every fourth step.)
#[inline]
fn reaches(r: [f32; 6], u: f32, w: f32, s_m: f32) -> bool {
    let past = if s_m <= 0.21 { s_m * 0.75 } else { 0.0 };
    u >= r[0] - past && u < r[3] + past && w >= r[2] - past && w < r[5] + past
}

#[inline]
pub(super) fn house_column_presence(h: &House, u: f32, w: f32, s_m: f32) -> u8 {
    let r = h.reach();
    if !reaches(r, u, w, s_m) {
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
    raw: RawHouses,
    active_tuning: tuning::HouseTuning,
    /// Deterministic 64-bit signature of every house's `(cell_x, cell_z, turn, width, depth, let_out)`.
    lot_sig: u64,
    /// Optional `HSU1` corner-shop override so eviction + rebuild reproduces the exact corner shops.
    fitted_shop: Option<(usize, [ShopUse; 3])>,
    /// Sparse map from `house_idx` -> `slots` index (only built/cached houses).
    built_slots: FastMap<u32, u32>,
    /// Sparse map from `house_idx` -> `meta_slots` index (at most `MAX_META_ENTRIES`).
    meta_map: FastMap<u32, u32>,
    /// Houses whose fittings are currently registered in `crate::fittings`.
    fittings_reg: FastSet<u32>,
    /// Houses whose build failed (never retried).
    failed: FastSet<u32>,
    /// Lazy 4-way 4096-entry cache for `conservative_reach` + exact `Hero` geometry (allocated on first query).
    reach_cache: RefCell<Vec<ReachCacheEntry>>,
    /// Of the buildings whose walls the page asked for, where their uprights stand and what is on their roofs (`for_each_far_walls`).
    bars: RefCell<FastMap<u32, (Option<super::general::Bars>, Option<super::heads::Roofs>)>>,
    /// `(fitting_key, count)` for houses whose fittings were registered without a `MetaSlot`.
    unslotted_fittings: Vec<(u64, u32)>,
    /// `(fitting_key, count)` for houses whose `MetaSlot` was LRU-evicted and whose fittings
    /// should be unloaded from `crate::fittings` outside the `REGISTRY` borrow (preserving damage).
    pending_unloaded_fittings: Vec<(u64, u32)>,
    // Scan-resistant 2-segment SLRU cache for built House solids:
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
            raw: RawHouses::empty(),
            active_tuning: tuning::HouseTuning::DEFAULT,
            lot_sig: 0,
            fitted_shop: None,
            built_slots: FastMap::default(),
            meta_map: FastMap::default(),
            fittings_reg: FastSet::default(),
            failed: FastSet::default(),
            reach_cache: RefCell::new(Vec::new()),
            bars: RefCell::default(),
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
        self.raw.len()
    }

    #[inline]
    fn idx_of(&self, id: u32) -> Option<usize> {
        let idx = id.checked_sub(HOUSES)? as usize;
        (idx < self.raw.len()).then_some(idx)
    }

    #[inline]
    fn slot_of(&self, idx: usize) -> u32 {
        self.built_slots.get(&(idx as u32)).copied().unwrap_or(NONE_SLOT)
    }

    #[inline]
    fn meta_slot_of(&self, idx: usize) -> u32 {
        self.meta_map.get(&(idx as u32)).copied().unwrap_or(NONE_SLOT)
    }

    #[inline]
    fn is_fittings_registered(&self, idx: usize) -> bool {
        self.fittings_reg.contains(&(idx as u32))
    }

    #[inline]
    fn is_failed(&self, idx: usize) -> bool {
        self.failed.contains(&(idx as u32))
    }

    /// Clears all records, metadata cache, and cached houses, returning the `(fitting_key, count)` spans to remove from `crate::fittings`.
    pub(crate) fn clear(&mut self) -> Vec<(u64, u32)> {
        let mut to_remove = std::mem::take(&mut self.unslotted_fittings);
        to_remove.append(&mut self.pending_unloaded_fittings);
        for rec in &self.meta_slots {
            if rec.meta.is_some() && rec.fitting_count > 0 {
                let idx = rec.house_idx as usize;
                if idx < self.raw.len() && self.fittings_reg.contains(&rec.house_idx) {
                    to_remove.push((self.raw.fitting_key(idx), rec.fitting_count));
                }
            }
        }
        self.raw = RawHouses::empty();
        self.lot_sig = 0;
        self.fitted_shop = None;
        self.built_slots.clear();
        self.built_slots.shrink_to_fit();
        self.meta_map.clear();
        self.meta_map.shrink_to_fit();
        self.fittings_reg.clear();
        self.fittings_reg.shrink_to_fit();
        self.failed.clear();
        self.failed.shrink_to_fit();
        self.bars.take();
        {
            let mut rc = self.reach_cache.borrow_mut();
            rc.clear();
            rc.shrink_to_fit();
        }
        self.slots.clear();
        self.slots.shrink_to_fit();
        self.free_slots.clear();
        self.free_slots.shrink_to_fit();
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
        self.meta_slots.shrink_to_fit();
        self.free_meta_slots.clear();
        self.free_meta_slots.shrink_to_fit();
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

    /// Installs validated raw house bytes directly without decoding `Site`s or allocating per-house metadata.
    pub(crate) fn raise_raw(
        &mut self,
        raw: RawHouses,
        mut fitted: Option<(usize, [ShopUse; 3], House)>,
    ) -> (Vec<(u64, u32)>, Vec<(FittingKey, PlacedFitting)>) {
        let old_fittings = self.clear();
        let mut new_fittings = Vec::new();
        let n = raw.len();
        if n == 0 {
            return (old_fittings, new_fittings);
        }

        let mut sig = 0x517C_C1B7_2722_0A95u64;
        for i in 0..n {
            if let Some(rec) = raw.record(i) {
                let cell = record::raw_corner(rec).map(|v| v.div_euclid(10));
                let turn = record::raw_turn(rec);
                let width = record::raw_width_q(rec);
                let depth = record::raw_depth_q(rec);
                // (One with shops of its own fitted out lets none.)
                let let_out = raw.let_out(i) && fitted.as_ref().is_none_or(|(at, ..)| *at != i);
                sig = mix64(sig, (cell[0] as u32 as u64) | ((cell[1] as u32 as u64) << 32));
                sig = mix64(
                    sig,
                    (turn as u32 as u64)
                        | ((width as u16 as u64) << 32)
                        | ((depth as u16 as u64) << 48),
                );
                sig = mix64(sig, u64::from(let_out));
            }
        }

        self.raw = raw;
        self.active_tuning = tuning::active();
        self.lot_sig = sig;

        if let Some((idx, uses, mut house)) = fitted.take() {
            if idx < self.raw.len() {
                self.fitted_shop = Some((idx, uses));
                let origin = self.raw.origin(idx);
                let fkey = self.raw.fitting_key(idx);
                let key = self.raw.key(idx);
                house.origin = origin;
                house.key = key;
                house.fitting_key = fkey;
                new_fittings.extend(hung_keyed(
                    &house,
                    self.raw.corner(idx),
                    self.raw.foot(idx),
                    self.raw.turn(idx),
                    key,
                ));
                self.fittings_reg.insert(idx as u32);
                let fitting_count = house.fittings.len() as u32;
                self.store_meta(idx, HouseMeta::from_house(&house), fitting_count);
                self.insert_cached(idx, house);
            }
        }

        (old_fittings, new_fittings)
    }

    /// Replaces all resident house records from an in-memory `&[Site]` slice (tests / `landmarks::raise`),
    /// returning placements `(id, cell_xz, foot, turn)` in input order, old fittings to remove, and new fittings.
    pub(crate) fn raise(
        &mut self,
        sites: &[Site],
        fitted: Option<(usize, [ShopUse; 3], House)>,
    ) -> (Vec<(u32, [i32; 2], i32, i32)>, Vec<(u64, u32)>, Vec<(FittingKey, PlacedFitting)>) {
        let stood: Vec<(u32, [i32; 2], i32, i32)> = sites
            .iter()
            .enumerate()
            .map(|(i, s)| (HOUSES.wrapping_add(i as u32), s.corner.map(|v| v.div_euclid(10)), s.foot, s.turn))
            .collect();
        let raw = RawHouses::from_sites(sites);
        let (old_fittings, new_fittings) = self.raise_raw(raw, fitted);
        (stood, old_fittings, new_fittings)
    }

    #[inline]
    fn reach_cache_base(idx: usize) -> usize {
        ((idx.wrapping_mul(0x9E37_79B9) >> 22) & (REACH_CACHE_SETS - 1)) * REACH_CACHE_WAYS
    }

    #[inline]
    fn cached_entry(&self, idx: usize) -> Option<ReachCacheEntry> {
        let cache = self.reach_cache.borrow();
        if cache.len() != REACH_CACHE_LEN {
            return None;
        }
        let idx_u32 = idx as u32;
        let base = Self::reach_cache_base(idx);
        for w in 0..REACH_CACHE_WAYS {
            let entry = cache[base + w];
            if entry.idx == idx_u32 {
                return Some(entry);
            }
        }
        None
    }

    #[inline]
    fn get_or_compute_entry(&self, idx: usize) -> Option<ReachCacheEntry> {
        if let Some(entry) = self.cached_entry(idx) {
            return Some(entry);
        }
        let rec = self.raw.record(idx)?;
        let site = self.raw.decode_site(idx)?;
        let origin = site.origin();
        let r = site.conservative_reach(origin, self.active_tuning);
        let [x, z] = record::raw_corner(rec).map(|v| v.div_euclid(10));
        let foot = record::raw_foot(rec);
        let t = record::raw_turn(rec) as f32 * 1e-6;
        let (s, c) = t.sin_cos();
        let along = [c, s];
        let (mut low, mut high) = ([i32::MAX; 2], [i32::MIN; 2]);
        for (u, w) in [(r[0], r[2]), (r[3], r[2]), (r[0], r[5]), (r[3], r[5])] {
            let cx = x + ((u * along[0] - w * along[1]) * 10.0) as i32;
            let cz = z + ((u * along[1] + w * along[0]) * 10.0) as i32;
            low[0] = low[0].min(cx - 1);
            low[1] = low[1].min(cz - 1);
            high[0] = high[0].max(cx + 1);
            high[1] = high[1].max(cz + 1);
        }
        let entry = ReachCacheEntry {
            idx: idx as u32,
            reach: r,
            at: [x, foot, z],
            along,
            low,
            high,
        };
        let base = Self::reach_cache_base(idx);
        let mut cache = self.reach_cache.borrow_mut();
        if cache.is_empty() {
            cache.resize(REACH_CACHE_LEN, ReachCacheEntry::EMPTY);
        }
        for w in (1..REACH_CACHE_WAYS).rev() {
            cache[base + w] = cache[base + w - 1];
        }
        cache[base] = entry;
        Some(entry)
    }

    #[inline]
    pub(crate) fn reach(&self, id: u32) -> Option<[f32; 6]> {
        let idx = self.idx_of(id)?;
        Some(self.get_or_compute_entry(idx)?.reach)
    }

    /// Decodes a `Site` on demand for `id` (used by tests to assert on-demand parity).
    #[cfg(test)]
    pub(crate) fn decode_site(&self, id: u32) -> Option<Site> {
        let idx = self.idx_of(id)?;
        self.raw.decode_site(idx)
    }

    #[inline]
    pub(crate) fn built_over(&self, key: u64) -> bool {
        self.raw.built_over(key)
    }

    #[inline]
    pub(crate) fn lot(&self, id: u32) -> Option<[f64; 2]> {
        let idx = self.idx_of(id)?;
        self.raw.lot(idx)
    }

    #[inline]
    pub(crate) fn stand(&self, id: u32) -> Option<[f64; 4]> {
        let idx = self.idx_of(id)?;
        self.raw.stand(idx)
    }

    #[inline]
    pub(crate) fn let_out(&self, id: u32) -> bool {
        self.idx_of(id).is_some_and(|idx| self.raw.let_out(idx) && self.fitted_shop.as_ref().is_none_or(|(at, _)| *at != idx))
    }

    #[inline]
    pub(crate) fn uses_general_plan(&self, id: u32) -> bool {
        self.idx_of(id).is_some_and(|idx| self.raw.uses_general_plan(idx))
    }

    #[inline]
    pub(crate) fn lot_sig(&self) -> u64 {
        self.lot_sig
    }

    #[inline]
    pub(crate) fn in_lot(&self, id: u32, u: f32, w: f32) -> bool {
        let Some(idx) = self.idx_of(id) else { return false };
        let slot = self.slot_of(idx);
        if slot != NONE_SLOT {
            if let Some(h) = self.slots[slot as usize].house.as_ref() {
                return h.in_lot(u, w);
            }
        }
        self.raw.in_lot(idx, u, w)
    }

    /// Whether a place outside its lot is in the strip it paves (`House::clears`). The strip is noted of each house once
    /// built. It is not built for a place that no strip comes to, or where the record alone tells how wide it is: a tile
    /// that came in built most of the houses of its streets to be told that a yard is a yard (#2844).
    pub(crate) fn paves(&mut self, id: u32, u: f32, w: f32) -> (bool, Vec<(FittingKey, PlacedFitting)>) {
        let no = (false, Vec::new());
        let Some(idx) = self.idx_of(id) else { return no };
        let Some(rec) = self.raw.record(idx) else { return no };
        let origin = record::raw_origin(rec);
        let (a, o) = ((u - origin[0]) * super::Q, (w - origin[1]) * super::Q);
        let lot = [record::raw_width_q(rec), record::raw_depth_q(rec)].map(f32::from);
        let within = |[left, front, right, back]: [i16; 4]| {
            a >= -f32::from(left) && o >= -f32::from(front) && a < lot[0] + f32::from(right) && o < lot[1] + f32::from(back)
        };
        if self.raw.uses_general_plan(idx) {
            let past = self
                .raw
                .form_offset(idx)
                .and_then(|off| super::form::raw_deep_ring0(self.raw.hsv_section(), off, a, o))
                .map_or_else(|| (-a).max(a - lot[0]).max(0.0).hypot((-o).max(o - lot[1]).max(0.0)), |deep| -deep);
            return (past <= f32::from(super::general::CLEARS[1]) && !self.raw.in_lot(idx, u, w), Vec::new());
        }
        if !within(super::common::MOST_CLEARED) || self.raw.in_lot(idx, u, w) {
            return no;
        }
        self.with_meta(id, |m| m.clears).map_or(no, |(clears, added)| (within(clears), added))
    }

    /// Fast pre-check before building for `apron_cap_at`: general-plan buildings (`outline.is_some()`) and interior columns never have an apron cap.
    #[inline]
    pub(crate) fn may_have_apron(&self, id: u32, u: f32, w: f32) -> bool {
        let Some(idx) = self.idx_of(id) else { return false };
        if self.raw.uses_general_plan(idx) {
            return false;
        }
        let Some(rec) = self.raw.record(idx) else { return false };
        let streets = record::raw_streets(rec);
        let seams = record::raw_wing_seams(self.raw.hsx_body(), self.raw.hsx_stride, idx);
        if (streets & !seams) == 0 {
            return false;
        }
        let slot = self.slot_of(idx);
        if slot != NONE_SLOT {
            if let Some(h) = self.slots[slot as usize].house.as_ref() {
                return !h.in_lot(u, w);
            }
        }
        !self.raw.in_lot(idx, u, w)
    }

    pub(crate) fn survey_lot(&self, id: u32) -> Option<(u64, Vec<LotLine>)> {
        let idx = self.idx_of(id)?;
        self.raw.survey_lot(idx)
    }

    /// Returns `id` for the `pos`th house in ascending key placement order.
    #[inline]
    pub(crate) fn ordered_id(&self, pos: usize) -> Option<u32> {
        if pos >= self.raw.len() {
            return None;
        }
        Some(HOUSES.wrapping_add(self.raw.order_idx(pos) as u32))
    }

    /// Returns `(id, foot)` for the `pos`th house in ascending key placement order.
    #[inline]
    pub(crate) fn ordered_id_and_foot(&self, pos: usize) -> Option<(u32, i32)> {
        if pos >= self.raw.len() {
            return None;
        }
        let idx = self.raw.order_idx(pos);
        Some((HOUSES.wrapping_add(idx as u32), self.raw.foot(idx)))
    }

    /// Visits `(order_pos, fast_world_aabb)` for every house in ascending placement order,
    /// sweeping `form_index` linearly when `keys_sorted` (zero binary searches, one `REGISTRY` borrow).
    pub(crate) fn for_each_fast_world_aabb_in_order(&self, mut f: impl FnMut(usize, [i32; 4])) {
        let n = self.raw.len();
        if self.raw.keys_sorted {
            let forms = &self.raw.form_index;
            let mut fc = 0usize;
            for idx in 0..n {
                while fc < forms.len() && (forms[fc].0 as usize) < idx {
                    fc += 1;
                }
                let form_off = if fc < forms.len() && forms[fc].0 as usize == idx {
                    let off = forms[fc].1;
                    fc += 1;
                    Some(off)
                } else {
                    None
                };
                if let Some(aabb) = self.raw.fast_world_aabb_with_form(idx, form_off, self.active_tuning) {
                    f(idx, aabb);
                }
            }
        } else {
            for pos in 0..n {
                let idx = self.raw.order_idx(pos);
                if let Some(aabb) = self.raw.fast_world_aabb(idx, self.active_tuning) {
                    f(pos, aabb);
                }
            }
        }
    }

    /// Exact `(sort, at, along, low, high)` hero geometry for the `pos`th house in placement order,
    /// served directly from the lazy 4-way `reach_cache` with zero `sin_cos` on hits.
    #[cfg(test)]
    #[inline]
    pub(crate) fn exact_hero_by_order(&self, pos: usize) -> Option<(u32, [i32; 3], [f32; 2], [i32; 2], [i32; 2])> {
        if pos >= self.raw.len() {
            return None;
        }
        let idx = self.raw.order_idx(pos);
        let e = self.get_or_compute_entry(idx)?;
        Some((HOUSES.wrapping_add(idx as u32), e.at, e.along, e.low, e.high))
    }

    /// Returns exact hero geometry for `pos` ONLY if it overlaps `[x0..=x1] × [z0..=z1]`, checking
    /// the cached exact AABB first (zero `fast_aabb`/`form_index`/`sin_cos` on hits) and filtering
    /// misses via `fast_world_aabb` before decoding `Site`/`Form`.
    #[inline]
    pub(crate) fn hero_in_box_by_order(
        &self,
        pos: usize,
        x0: i32,
        z0: i32,
        x1: i32,
        z1: i32,
    ) -> Option<(u32, [i32; 3], [f32; 2], [i32; 2], [i32; 2])> {
        if pos >= self.raw.len() {
            return None;
        }
        let idx = self.raw.order_idx(pos);
        if let Some(e) = self.cached_entry(idx) {
            if x1 >= e.low[0] && z1 >= e.low[1] && x0 <= e.high[0] && z0 <= e.high[1] {
                return Some((HOUSES.wrapping_add(idx as u32), e.at, e.along, e.low, e.high));
            }
            return None;
        }
        let [lx, lz, hx, hz] = self.raw.fast_world_aabb(idx, self.active_tuning)?;
        if x1 < lx || z1 < lz || x0 > hx || z0 > hz {
            return None;
        }
        let e = self.get_or_compute_entry(idx)?;
        if x1 >= e.low[0] && z1 >= e.low[1] && x0 <= e.high[0] && z0 <= e.high[1] {
            return Some((HOUSES.wrapping_add(idx as u32), e.at, e.along, e.low, e.high));
        }
        None
    }

    /// All house lot lines in `(key, id)` placement order, without building any house.
    pub(crate) fn lot_lines(&self) -> Vec<Vec<LotLine>> {
        (0..self.raw.len())
            .filter_map(|pos| self.raw.lot_lines_at(self.raw.order_idx(pos)))
            .collect()
    }

    /// Lot lines for a specific list of house IDs (caller supplies them in hero placement order).
    pub(crate) fn lot_lines_for_ids(&self, ids: &[u32]) -> Vec<Vec<LotLine>> {
        ids.iter()
            .filter_map(|&id| self.idx_of(id).and_then(|i| self.raw.lot_lines_at(i)))
            .collect()
    }

    /// Streams raw lot lines into one reused `scratch` buffer for `(id, aabb)` candidates where `want(aabb)`
    /// returns `true`, under a single `REGISTRY` borrow (zero per-house `Vec` allocations for `clear_coarse`).
    pub(crate) fn for_each_lot_lines_filtered(
        &self,
        candidates: &[(u32, [i32; 4])],
        mut want: impl FnMut([i32; 4]) -> bool,
        mut visit: impl FnMut(&[LotLine]),
    ) {
        let mut scratch = Vec::with_capacity(16);
        for &(id, aabb) in candidates {
            if !want(aabb) {
                continue;
            }
            let Some(idx) = self.idx_of(id) else { continue };
            let Some(rec) = self.raw.record(idx) else { continue };
            record::raw_lot_lines_into(rec, self.raw.hsv_section(), self.raw.form_offset(idx), &mut scratch);
            visit(&scratch);
        }
    }

    /// Streams raw outer wall & pitched roof planes for `ids` directly from `RawHouses` bytes without building any house (#2580).
    pub(crate) fn for_each_far_walls(
        &self,
        ids: &[u32],
        field_corner: [i32; 2],
        min_len: f32,
        mut emit: impl FnMut(FarWall),
    ) {
        let hsv = self.raw.hsv_section();
        let hsx = self.raw.hsx_body();
        let stride = self.raw.hsx_stride;
        // (Those of a whole drive across the city are not kept.)
        if self.bars.borrow().len() > MOST_BARS {
            self.bars.take();
        }
        for &id in ids {
            let Some(idx) = self.idx_of(id) else { continue };
            let Some(rec) = self.raw.record(idx) else { continue };
            let form = self.raw.form_offset(idx);
            // Where a building's uprights stand is worked out once: the plan of a tower takes a hundred times as long as its walls.
            let mut known = self.bars.borrow_mut();
            let (bars, roofs) = known.entry(idx as u32).or_insert_with(|| {
                let site = self.raw.decode_site(idx);
                (site.as_ref().and_then(super::general::Bars::of), site.as_ref().and_then(super::heads::Roofs::of))
            });
            record::raw_far_walls(rec, hsx, stride, idx, hsv, form, field_corner, min_len, bars.as_ref(), roofs.as_ref(), &mut emit);
        }
    }

    /// Queries cell `(u, up, w)` on house `id` without ever invoking `build_entry`: uses the exact built
    /// `House` when resident in the LRU cache, otherwise tests the raw lot polygon & conservative roof bound
    /// so distant (> 20 m) sky-cover and acoustic rays never stall the page thread for 15–24 ms (#2855).
    pub(crate) fn kind_at_no_build(&self, id: u32, u: f32, up: f32, w: f32, s_m: f32) -> crate::tree::Kind {
        let Some(idx) = self.idx_of(id) else {
            return 0;
        };
        let slot = self.slot_of(idx);
        if slot != NONE_SLOT {
            if let Some(house) = self.slots[slot as usize].house.as_ref() {
                return house.kind_at((u, w), up, s_m);
            }
        }
        let Some(b) = self.reach(id) else {
            return 0;
        };
        if up < 0.0 || up > b[4] - 0.3 {
            return 0;
        }
        if self.in_lot(id, u, w) {
            crate::kinds::kind(crate::kinds::BRICK, 0)
        } else {
            0
        }
    }

    /// Runs `f` on the built `House` for `id`, building it on demand if not cached and updating LRU order.
    /// Strictly respects `budget_bytes` even if a single house exceeds `budget_bytes`.
    /// Returns `(result, new_fittings_to_register)` — caller registers any returned fittings outside `REGISTRY`.
    pub(crate) fn with_house<R>(&mut self, id: u32, f: impl FnOnce(&House) -> R) -> Option<(R, Vec<(FittingKey, PlacedFitting)>)> {
        let idx = self.idx_of(id)?;
        let slot = self.slot_of(idx);
        if slot != NONE_SLOT {
            self.touch(slot);
            let mut new_fittings = Vec::new();
            let need_meta = !self.is_fittings_registered(idx) || self.meta_slot_of(idx) == NONE_SLOT;
            if need_meta {
                let (meta, fcount) = {
                    let house = self.slots[slot as usize].house.as_ref()?;
                    if !self.is_fittings_registered(idx) {
                        new_fittings.extend(hung_keyed(
                            house,
                            self.raw.corner(idx),
                            self.raw.foot(idx),
                            self.raw.turn(idx),
                            self.raw.key(idx),
                        ));
                    }
                    (HouseMeta::from_house(house), house.fittings.len() as u32)
                };
                self.fittings_reg.insert(idx as u32);
                self.store_meta(idx, meta, fcount);
            } else {
                let mslot = self.meta_slot_of(idx);
                self.touch_meta(mslot);
            }
            let house = self.slots[slot as usize].house.as_ref()?;
            return Some((f(house), new_fittings));
        }
        if self.is_failed(idx) {
            return None;
        }

        let Some(mut house) = self.build_entry(idx) else {
            self.failed.insert(idx as u32);
            self.failed_builds += 1;
            return None;
        };

        let origin = self.raw.origin(idx);
        let key = self.raw.key(idx);
        let fkey = self.raw.fitting_key(idx);
        house.origin = origin;
        house.key = key;
        house.fitting_key = fkey;

        #[cfg(debug_assertions)]
        {
            debug_assert_eq!(house.let_out, self.let_out(id), "let_out mismatch for house {idx}");
            let actual = house.reach();
            if let Some(bound) = self.reach(id) {
                debug_assert!(
                    bound[0] <= actual[0] + 1e-3
                        && bound[1] <= actual[1] + 1e-3
                        && bound[2] <= actual[2] + 1e-3
                        && bound[3] >= actual[3] - 1e-3
                        && bound[4] >= actual[4] - 1e-3
                        && bound[5] >= actual[5] - 1e-3,
                    "conservative reach {bound:?} does not enclose actual {actual:?} for house {idx}",
                );
            }
        }

        let mut new_fittings = Vec::new();
        let fitting_count = house.fittings.len() as u32;
        if !self.is_fittings_registered(idx) {
            new_fittings.extend(hung_keyed(
                &house,
                self.raw.corner(idx),
                self.raw.foot(idx),
                self.raw.turn(idx),
                key,
            ));
            self.fittings_reg.insert(idx as u32);
        }
        self.total_builds += 1;

        let cost = house_cache_cost(&house);
        self.store_meta(idx, HouseMeta::from_house(&house), fitting_count);
        if cost <= self.budget_bytes {
            let slot = self.insert_cached(idx, house).expect("cost <= budget_bytes fits after eviction");
            let h = self.slots[slot as usize].house.as_ref()?;
            Some((f(h), new_fittings))
        } else {
            let res = f(&house);
            Some((res, new_fittings))
        }
    }

    /// Reads lightweight metadata (`lamps`, `fronts`, `glass`, `actual_reach`) for `id`, building
    /// transiently on a miss without evicting hot solids from the main cache.
    fn with_meta<R>(&mut self, id: u32, f: impl FnOnce(&HouseMeta) -> R) -> Option<(R, Vec<(FittingKey, PlacedFitting)>)> {
        let idx = self.idx_of(id)?;
        let mslot = self.meta_slot_of(idx);
        if mslot != NONE_SLOT {
            self.touch_meta(mslot);
            let meta = self.meta_slots[mslot as usize].meta.as_ref()?;
            return Some((f(meta), Vec::new()));
        }
        let slot = self.slot_of(idx);
        if slot != NONE_SLOT {
            let mut new_fittings = Vec::new();
            let (meta, fcount) = {
                let house = self.slots[slot as usize].house.as_ref()?;
                if !self.is_fittings_registered(idx) {
                    new_fittings.extend(hung_keyed(
                        house,
                        self.raw.corner(idx),
                        self.raw.foot(idx),
                        self.raw.turn(idx),
                        self.raw.key(idx),
                    ));
                }
                (HouseMeta::from_house(house), house.fittings.len() as u32)
            };
            self.fittings_reg.insert(idx as u32);
            let res = f(&meta);
            self.store_meta(idx, meta, fcount);
            return Some((res, new_fittings));
        }
        if self.is_failed(idx) {
            return None;
        }
        let Some(mut house) = self.build_entry(idx) else {
            self.failed.insert(idx as u32);
            self.failed_builds += 1;
            return None;
        };
        let origin = self.raw.origin(idx);
        let key = self.raw.key(idx);
        let fkey = self.raw.fitting_key(idx);
        house.origin = origin;
        house.key = key;
        house.fitting_key = fkey;

        let mut new_fittings = Vec::new();
        let fitting_count = house.fittings.len() as u32;
        if !self.is_fittings_registered(idx) {
            new_fittings.extend(hung_keyed(
                &house,
                self.raw.corner(idx),
                self.raw.foot(idx),
                self.raw.turn(idx),
                key,
            ));
            self.fittings_reg.insert(idx as u32);
        }
        self.total_builds += 1;

        let meta = HouseMeta::from_house(&house);
        let res = f(&meta);
        self.store_meta(idx, meta, fitting_count);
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

    /// Where its garage doors are, and its origin. A house whose record leaves no place for one is not built to be asked.
    #[expect(clippy::type_complexity)]
    pub(crate) fn garage_sills(&mut self, id: u32) -> (Option<([f32; 2], Box<[GarageSill]>)>, Vec<(FittingKey, PlacedFitting)>) {
        let Some(idx) = self.idx_of(id) else { return (None, Vec::new()) };
        if !self.raw.record(idx).is_some_and(|rec| record::raw_may_have_garage(rec, self.raw.form_offset(idx).is_some())) {
            return (None, Vec::new());
        }
        let origin = self.raw.origin(idx);
        self.with_meta(id, |m| (!m.garages.is_empty()).then(|| (origin, m.garages.clone()))).unwrap_or((None, Vec::new()))
    }

    pub(crate) fn is_coated(&mut self, id: u32) -> (bool, Vec<(FittingKey, PlacedFitting)>) {
        let Some(idx) = self.idx_of(id) else { return (false, Vec::new()) };
        if !self.raw.uses_general_plan(idx) {
            return (false, Vec::new());
        }
        self.with_meta(id, |m| m.glass != 0)
            .unwrap_or((false, Vec::new()))
    }

    /// Ensures house `id`'s fittings have been collected if not already registered, touching
    /// its metadata slot so nearby houses' fittings stay warm in the LRU.
    pub(crate) fn ensure_fittings(&mut self, id: u32) -> Vec<(FittingKey, PlacedFitting)> {
        let Some(idx) = self.idx_of(id) else { return Vec::new() };
        if self.is_fittings_registered(idx) {
            let mslot = self.meta_slot_of(idx);
            if mslot != NONE_SLOT {
                self.touch_meta(mslot);
            }
            return Vec::new();
        }
        if self.is_failed(idx) {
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
        let Some(r) = self.reach(id) else { return (0, Vec::new()) };
        if !reaches(r, u, w, s_m) {
            return (0, Vec::new());
        }
        // Fast reject via cached actual reach without rebuilding an evicted house. (By the very rule of a house that was
        // built for it: a cell of trim must not depend on what this core happens to hold.)
        let mslot = self.meta_slot_of(idx);
        if mslot != NONE_SLOT {
            if let Some(meta) = self.meta_slots[mslot as usize].meta.as_ref() {
                if !reaches(meta.actual_reach, u, w, s_m) {
                    return (0, Vec::new());
                }
            }
        }
        self.with_house(id, |h| house_column_presence(h, u, w, s_m))
            .unwrap_or((0, Vec::new()))
    }

    fn build_entry(&self, idx: usize) -> Option<House> {
        let site = self.raw.decode_site(idx)?;
        if !site.can_build() {
            return None;
        }
        if let Some((fitted_idx, uses)) = self.fitted_shop {
            if fitted_idx == idx {
                return House::brick_with_corner_shops(&site, uses);
            }
        }
        Some(make(&site))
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
        self.built_slots.insert(house_idx as u32, slot);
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
        let bytes = self.slots[slot as usize].bytes;
        self.unlink_slot(slot);
        self.prot_bytes += bytes;
        self.link_prot_head(slot);
        self.demote_prot_excess(slot);
    }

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
        let house_idx = rec.house_idx;
        let bytes = rec.bytes;
        rec.house = None;
        rec.bytes = 0;
        rec.protected = false;
        self.built_slots.remove(&house_idx);
        if protected {
            self.prot_bytes = self.prot_bytes.saturating_sub(bytes);
        }
        self.used_bytes = self.used_bytes.saturating_sub(bytes);
        self.built_count = self.built_count.saturating_sub(1);
        self.free_slots.push(slot);
        true
    }

    fn store_meta(&mut self, house_idx: usize, meta: HouseMeta, fitting_count: u32) {
        let existing = self.meta_slot_of(house_idx);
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
                self.unslotted_fittings.push((self.raw.fitting_key(house_idx), fitting_count));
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
        self.meta_map.insert(house_idx as u32, slot);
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
        let house_idx = rec.house_idx;
        let bytes = rec.bytes;
        let fcount = rec.fitting_count;
        rec.meta = None;
        rec.bytes = 0;
        rec.fitting_count = 0;
        rec.prev = NONE_SLOT;
        rec.next = NONE_SLOT;
        self.meta_map.remove(&house_idx);
        if self.fittings_reg.remove(&house_idx) && fcount > 0 && (house_idx as usize) < self.raw.len() {
            self.pending_unloaded_fittings
                .push((self.raw.fitting_key(house_idx as usize), fcount));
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
        self.raw.heap_bytes()
            + self.built_slots.capacity() * size_of::<(u32, u32)>()
            + self.meta_map.capacity() * size_of::<(u32, u32)>()
            + self.fittings_reg.capacity() * size_of::<u32>()
            + self.failed.capacity() * size_of::<u32>()
            + self.reach_cache.borrow().capacity() * size_of::<ReachCacheEntry>()
            + self.slots.capacity() * size_of::<CacheSlot>()
            + self.free_slots.capacity() * size_of::<u32>()
            + self.meta_slots.capacity() * size_of::<MetaSlot>()
            + self.free_meta_slots.capacity() * size_of::<u32>()
            + self.meta_used_bytes
            + self.unslotted_fittings.capacity() * size_of::<(u64, u32)>()
            + self.pending_unloaded_fittings.capacity() * size_of::<(u64, u32)>()
    }

    pub(crate) fn total_heap_bytes(&self) -> usize {
        self.records_heap_bytes() + self.used_bytes
    }
}

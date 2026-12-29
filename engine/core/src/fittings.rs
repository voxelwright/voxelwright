//! Architectural fittings (awnings, fascia/blade signs, fire escapes, railings, brackets, plants)
//! shared across hand-ruled buildings (#2580), city-wide frontage forms, and shop runs (#2647).
//!
//! Each fitting originates in its wall frame (`Fitting`, in quarter cells = 2.5 cm), is placed into
//! world space as a [`PlacedFitting`] with exact `1/32`-cell integer coordinates (avoiding `f32`
//! precision loss at city scale), and crosses the Wasm FFI as a fixed 16-word (`64`-byte)
//! [`FittingWire`] record plus a pooled UTF-8 byte buffer for sign lettering.

use crate::hash::{self, FastMap, FastSet};
use crate::tree::Kind;
use std::cell::{Cell, OnceCell, RefCell};

/// Number of `i32` words per packed fitting record emitted by `fittings(x, z, size)` (#2647).
pub const FITTING_STRIDE: usize = 16;

/// Fixed-point sub-cell scale for world coordinates (`1/32` of a 10 cm cell = 3.125 mm).
pub const POS_SCALE: i32 = 32;

/// Full turn denominator for wire yaw (`1/65536` of a full turn, stored in word 5 low 16 bits).
pub const YAW_TURN: u32 = 65_536;

/// Bit 16 of wire word 5: fitting is mirrored along the wall axis (matches `Fitting::turn` bit 3).
pub const YAW_MIRRORED: u32 = 1 << 16;

/// Flag bits packed into bits 24..31 of wire word 1 (`meta`).
pub const FLAG_LIT: u8 = 1 << 0;
pub const FLAG_FALLEN: u8 = 1 << 1;

/// Maximum window `size` (cells) accepted by `fittings(x, z, size)` (matches `bay::furniture::tell`).
pub const MAX_QUERY_SIZE: i32 = 8_192;

/// Maximum packed fittings returned by a single `fittings(x, z, size)` query.
pub const MAX_QUERY_RECORDS: usize = 16_384;

/// Maximum UTF-8 byte length serialized per fitting's sign text (clamped on a char boundary).
pub const MAX_TEXT_BYTES: usize = 256;

/// Fitting category packed into bits 0..7 of wire word 1.
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Sort {
    Awning = 1,
    Fascia = 2,
    Blade = 3,
    FireEscape = 4,
    Railing = 5,
    Bracket = 6,
    Plant = 7,
}

impl Sort {
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            1 => Some(Self::Awning),
            2 => Some(Self::Fascia),
            3 => Some(Self::Blade),
            4 => Some(Self::FireEscape),
            5 => Some(Self::Railing),
            6 => Some(Self::Bracket),
            7 => Some(Self::Plant),
            _ => None,
        }
    }
}

/// Voxel-proxy contract packed into bits 16..23 of wire word 1.
#[repr(u8)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Proxy {
    /// No backing voxel cells.
    None = 0,
    /// Thin soffit or slab hidden inside the mesh in every core (awnings, deep sign cabinets).
    Enclosed = 1,
    /// Solid cells present in the solver core only; omitted from drawn cores (fire escapes, railings).
    SolverOnly = 2,
}

impl Proxy {
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::None),
            1 => Some(Self::Enclosed),
            2 => Some(Self::SolverOnly),
            _ => None,
        }
    }
}

/// Architectural fitting in the frame of the wall it hangs on: `a` along, `y` up, `o` out.
/// Positions and sizes are in quarter cells (2.5 cm).
#[derive(Clone, Debug, PartialEq)]
pub struct Fitting {
    pub sort: Sort,
    /// Variant within `sort` (awning: 0 plain, 1 striped, 2 ribbed; blade: motif; railing: pattern).
    pub form: u8,
    pub proxy: Proxy,
    /// Middle of the top fixing line, on the wall face (quarter cells).
    pub at: [f32; 3],
    /// Eighths of a turn in low 3 bits; bit 3 mirrored (as `Place::turn`).
    pub turn: u8,
    /// How much further its wall is turned, radians, where that is no eighth of a turn from the building's own way.
    pub yaw: f32,
    /// `[width, height (awning: drop), out]` in quarter cells.
    pub size: [i16; 3],
    /// `[cloth or board, second stripe or lettering, iron]`.
    pub kinds: [Kind; 3],
    /// Sign lettering (e.g. `"CABLE HILL GROCERY"`); never cut as solids.
    pub text: Option<String>,
    /// `[a0, y0, a1, y1]`: wall rectangle that holds the fitting.
    pub anchor: [i16; 4],
    /// Mass in kg.
    pub mass: u16,
    /// Whether this fitting emits sign light.
    pub lit: bool,
    /// Deterministic appearance seed.
    pub seed: u32,
}

/// Wire layout of one packed fitting record emitted by `fittings(x, z, size)` at `fittings_told()`.
/// Exactly 16 `i32` words (64 bytes), locked by `abi_check.rs` and `test/ffi-abi.mjs`.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FittingWire {
    /// Word 0: deterministic fitting ID (`fitting_id(building_key, ordinal)`).
    pub id: i32,
    /// Word 1: `sort | (form << 8) | (proxy << 16) | (flags << 24)` (`flags`: bit 0 lit, bit 1 fallen).
    pub meta: i32,
    /// Word 2: world X in `1/32` cell.
    pub x32: i32,
    /// Word 3: world Y in `1/32` cell.
    pub y32: i32,
    /// Word 4: world Z in `1/32` cell.
    pub z32: i32,
    /// Word 5: yaw in `1/65536` turn (low 16 bits) | mirrored bit (bit 16).
    pub yaw_mirror: i32,
    /// Word 6: `width` (`i16`, low 16) | (`height` `i16`, high 16).
    pub width_height: i32,
    /// Word 7: `out` (`i16`, low 16) | (`mass` `u16`, high 16).
    pub out_mass: i32,
    /// Word 8: `kinds[0]` (low 16) | (`kinds[1]` << 16).
    pub kinds01: i32,
    /// Word 9: `kinds[2]` (low 16) | (`0` << 16).
    pub kind2_pad: i32,
    /// Word 10: byte offset into `fittings_text()`.
    pub text_offset: i32,
    /// Word 11: byte length in `fittings_text()`.
    pub text_len: i32,
    /// Word 12: `anchor[0]` (`a0` as `i16`, low 16) | (`anchor[1]` `y0` as `i16`, high 16).
    pub anchor01: i32,
    /// Word 13: `anchor[2]` (`a1` as `i16`, low 16) | (`anchor[3]` `y1` as `i16`, high 16).
    pub anchor23: i32,
    /// Word 14: appearance seed (`u32` bits as `i32`).
    pub seed: i32,
    /// Word 15: reserved (`0`).
    pub reserved: i32,
}

const _: () = assert!(core::mem::size_of::<FittingWire>() == FITTING_STRIDE * 4);

impl FittingWire {
    #[inline]
    pub const fn to_words(self) -> [i32; FITTING_STRIDE] {
        [
            self.id,
            self.meta,
            self.x32,
            self.y32,
            self.z32,
            self.yaw_mirror,
            self.width_height,
            self.out_mass,
            self.kinds01,
            self.kind2_pad,
            self.text_offset,
            self.text_len,
            self.anchor01,
            self.anchor23,
            self.seed,
            self.reserved,
        ]
    }

    #[inline]
    pub const fn from_words(w: &[i32; FITTING_STRIDE]) -> Self {
        Self {
            id: w[0],
            meta: w[1],
            x32: w[2],
            y32: w[3],
            z32: w[4],
            yaw_mirror: w[5],
            width_height: w[6],
            out_mass: w[7],
            kinds01: w[8],
            kind2_pad: w[9],
            text_offset: w[10],
            text_len: w[11],
            anchor01: w[12],
            anchor23: w[13],
            seed: w[14],
            reserved: w[15],
        }
    }
}

/// World-placed fitting ready for spatial queries, wire packing, and anchor physics.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlacedFitting {
    /// Deterministic non-zero ID from [`fitting_id`], stable across reloads.
    pub id: u32,
    pub sort: Sort,
    pub form: u8,
    pub proxy: Proxy,
    /// World coordinates `[x, y, z]` in `1/32` cell (`3.125 mm`).
    pub pos32: [i32; 3],
    /// World yaw in `1/65536` of a full turn.
    pub yaw16: u16,
    /// Whether mirrored along the wall axis.
    pub mirrored: bool,
    /// `[width, height (awning: drop), out]` in quarter cells.
    pub size: [i16; 3],
    /// `[cloth or board, second stripe or lettering, iron]`.
    pub kinds: [Kind; 3],
    /// Optional UTF-8 sign text.
    pub text: Option<String>,
    /// Wall anchor rectangle `[a0, y0, a1, y1]` in cells from the anchor point.
    pub anchor: [i16; 4],
    /// Mass in kg.
    pub mass: u16,
    /// Emits sign light while standing.
    pub lit: bool,
    /// Set once detached by anchor loss or impact.
    pub fallen: bool,
    /// Deterministic appearance seed.
    pub seed: u32,
}

impl PlacedFitting {
    /// Builds a world-placed fitting from a wall-frame [`Fitting`], stable building/ordinal key,
    /// world position in `1/32` cell, and wall heading in `1/65536` turn.
    pub fn from_fitting(
        building_key: u64,
        ordinal: u32,
        fitting: &Fitting,
        pos32: [i32; 3],
        wall_yaw16: u16,
    ) -> Self {
        let (local_yaw16, mirrored) = turn_to_yaw_mirrored(fitting.turn);
        Self {
            id: fitting_id(building_key, ordinal),
            sort: fitting.sort,
            form: fitting.form,
            proxy: fitting.proxy,
            pos32,
            yaw16: wall_yaw16.wrapping_add(local_yaw16).wrapping_add(radians_to_yaw16(fitting.yaw)),
            mirrored,
            size: fitting.size,
            kinds: fitting.kinds,
            text: fitting.text.clone(),
            anchor: fitting.anchor,
            mass: fitting.mass,
            lit: fitting.lit,
            fallen: false,
            seed: fitting.seed,
        }
    }

    /// Packs this fitting into its 16-word wire record using the given byte span in `fittings_text()`.
    #[inline]
    pub fn pack_wire(&self, text_offset: i32, text_len: i32) -> FittingWire {
        let flags = (u8::from(self.lit) * FLAG_LIT) | (u8::from(self.fallen) * FLAG_FALLEN);
        let meta = u32::from(self.sort as u8)
            | (u32::from(self.form) << 8)
            | (u32::from(self.proxy as u8) << 16)
            | (u32::from(flags) << 24);
        let yaw_mirror = u32::from(self.yaw16) | if self.mirrored { YAW_MIRRORED } else { 0 };
        FittingWire {
            id: self.id as i32,
            meta: meta as i32,
            x32: self.pos32[0],
            y32: self.pos32[1],
            z32: self.pos32[2],
            yaw_mirror: yaw_mirror as i32,
            width_height: pack_i16_pair(self.size[0], self.size[1]),
            out_mass: pack_i16_u16(self.size[2], self.mass),
            kinds01: pack_u16_pair(self.kinds[0], self.kinds[1]),
            kind2_pad: u32::from(self.kinds[2]) as i32,
            text_offset,
            text_len,
            anchor01: pack_i16_pair(self.anchor[0], self.anchor[1]),
            anchor23: pack_i16_pair(self.anchor[2], self.anchor[3]),
            seed: self.seed as i32,
            reserved: 0,
        }
    }

    /// Decodes a wire record and its UTF-8 text pool back into a [`PlacedFitting`].
    /// Returns `None` if `sort`, `proxy`, or the text byte range / UTF-8 is invalid.
    pub fn unpack_wire(wire: &FittingWire, text_pool: &[u8]) -> Option<Self> {
        let meta = wire.meta as u32;
        let sort = Sort::from_u8((meta & 0xFF) as u8)?;
        let form = ((meta >> 8) & 0xFF) as u8;
        let proxy = Proxy::from_u8(((meta >> 16) & 0xFF) as u8)?;
        let flags = ((meta >> 24) & 0xFF) as u8;

        let yaw_bits = wire.yaw_mirror as u32;
        let yaw16 = (yaw_bits & 0xFFFF) as u16;
        let mirrored = (yaw_bits & YAW_MIRRORED) != 0;

        let (width, height) = unpack_i16_pair(wire.width_height);
        let (out, mass) = unpack_i16_u16(wire.out_mass);
        let (k0, k1) = unpack_u16_pair(wire.kinds01);
        let (k2, _) = unpack_u16_pair(wire.kind2_pad);
        let (a0, y0) = unpack_i16_pair(wire.anchor01);
        let (a1, y1) = unpack_i16_pair(wire.anchor23);

        let text = if wire.text_len == 0 {
            None
        } else {
            let off = usize::try_from(wire.text_offset).ok()?;
            let len = usize::try_from(wire.text_len).ok()?;
            let end = off.checked_add(len)?;
            let slice = text_pool.get(off..end)?;
            Some(std::str::from_utf8(slice).ok()?.to_owned())
        };

        Some(Self {
            id: wire.id as u32,
            sort,
            form,
            proxy,
            pos32: [wire.x32, wire.y32, wire.z32],
            yaw16,
            mirrored,
            size: [width, height, out],
            kinds: [k0, k1, k2],
            text,
            anchor: [a0, y0, a1, y1],
            mass,
            lit: (flags & FLAG_LIT) != 0,
            fallen: (flags & FLAG_FALLEN) != 0,
            seed: wire.seed as u32,
        })
    }
}

/// Local x along the wall, z out. Quantise the deterministic rotation once,
/// then transform cell centres entirely in integers, including at city scale.
pub(crate) struct Wall {
    at: [i32; 3],
    along: [i64; 2],
    out: [i64; 2],
}

impl Wall {
    const UNIT: i64 = 65536;

    pub(crate) fn cell(&self, along2: i32, y: i32, out2: i32) -> [i32; 3] {
        let coord = |axis: usize| {
            let d = self.along[axis] * i64::from(along2) + self.out[axis] * i64::from(out2);
            let pos = i64::from(self.at[axis * 2]) * (Self::UNIT / i64::from(POS_SCALE));
            (pos + d / 2).div_euclid(Self::UNIT) as i32
        };
        [coord(0), self.at[1].div_euclid(POS_SCALE) + y, coord(1)]
    }

    /// How far along and out the middle of a column is, in halves of a cell and `UNIT`s of those.
    fn halves(&self, x: i32, z: i32) -> [i64; 2] {
        let d = [(0, x), (2, z)].map(|(i, v)| {
            let from = i64::from(v) * i64::from(POS_SCALE) + i64::from(POS_SCALE / 2) - i64::from(self.at[i]);
            from * 2
        });
        [self.along, self.out].map(|way| (way[0] * d[0] + way[1] * d[1]) / i64::from(POS_SCALE))
    }

    pub(crate) fn toward(&self) -> [f32; 2] {
        self.out.map(|v| v as f32 / Self::UNIT as f32)
    }
}

impl PlacedFitting {
    /// Conservative horizontal reach from the fixing line in cells.
    pub(crate) fn reach(&self) -> i32 {
        i32::from(self.size[0].max(0)) / 8 + i32::from(self.size[2].max(0)) / 4 + 3
    }

    pub(crate) fn wall(&self) -> Wall {
        let (s, c) = crate::math::fast_sin_cos(f32::from(self.yaw16) * (core::f32::consts::TAU / YAW_TURN as f32));
        let [s, c] = [s, c].map(|v| (v * Wall::UNIT as f32).round() as i64);
        Wall {
            at: self.pos32,
            along: if self.mirrored { [-c, s] } else { [c, -s] },
            out: [s, c],
        }
    }

    /// Cells occupied by the standing proxy. Solver-only emitters and removal
    /// must use the same footprint. A thin sign has only a moving shape.
    pub fn proxy_cells(&self) -> Vec<[i32; 3]> {
        if self.proxy == Proxy::None { Vec::new() } else { self.body_cells() }
    }

    pub(crate) fn body_cells(&self) -> Vec<[i32; 3]> {
        let wall = self.wall();
        let [w, h, d] = self.size.map(|q| ((i32::from(q) + 3) / 4).max(1));
        let mut cells = Vec::new();
        // Bound both enumeration and the rotated dense body grid for malformed records.
        if (w + d + 2) as i64 * i64::from(w + d + 2) * i64::from(h) > 2_000_000 {
            return cells;
        }
        if self.sort == Sort::Awning {
            // The one-cell soffit is inset at both sides and the front, above the hem. It is the cells whose middle lies
            // in it, as whoever lays it finds them: its own cells' middles miss one here and there on a turned wall.
            let (half, y) = (w - 2, 1 - h);
            let ends = [wall.cell(-w, y, 0), wall.cell(w, y, 0), wall.cell(-w, y, 2 * d), wall.cell(w, y, 2 * d)];
            let span = |i: usize| ends.iter().map(|e| e[i]).min().unwrap_or(0)..=ends.iter().map(|e| e[i]).max().unwrap_or(-1);
            for z in span(2) {
                for x in span(0) {
                    let [along, out] = wall.halves(x, z);
                    if along.abs() < i64::from(half) * Wall::UNIT && out > 0 && out < i64::from(2 * d - 2) * Wall::UNIT {
                        cells.push([x, ends[0][1], z]);
                    }
                }
            }
            return cells;
        }
        let mut put = |a, y, o| cells.push(wall.cell(2 * a + 1 - w, y, 2 * o + 1));
        match self.sort {
            Sort::FireEscape | Sort::Railing => {
                let deck = if self.sort == Sort::FireEscape { -10.min(h) } else { -h };
                for x in 0..w {
                    put(x, -1, d - 1);
                    for z in 0..d { put(x, deck, z); }
                    if x % 4 == 0 || x == w - 1 {
                        for y in deck..0 { put(x, y, d - 1); }
                    }
                }
                if self.sort == Sort::FireEscape {
                    for x in [0, w - 1] {
                        for z in 0..d { put(x, -1, z); }
                    }
                    for step in 1..h {
                        for z in d / 4..d - d / 4 { put(step * w / h, deck - step, z); }
                    }
                }
            }
            Sort::Bracket => {
                for z in 0..d { put(0, -1, z); }
                for y in -h..0 { put(0, y, 0); }
            }
            Sort::Fascia | Sort::Blade => {
                for x in 0..w {
                    for y in -h..0 {
                        for z in 0..d { put(x, y, z); }
                    }
                }
            }
            Sort::Awning | Sort::Plant => {}
        }
        cells.sort_unstable_by_key(|&[x, y, z]| (y, z, x));
        cells.dedup();
        cells
    }
}

/// Deterministic, non-zero fitting identifier from a building key and per-building ordinal.
/// Stable across reloads and identical across native and Wasm builds.
#[inline]
pub fn fitting_id(building_key: u64, ordinal: u32) -> u32 {
    let lo = building_key as u32 as i32;
    let hi = (building_key >> 32) as u32 as i32;
    let mixed = hash::hash3(lo, hi, ordinal as i32, 0x4649_5454);
    if mixed == 0 { 1 } else { mixed }
}

/// Full collision-free authored fitting identity: `(building_key, ordinal)`.
pub(crate) type FittingKey = (u64, u32);

/// Converts a `Fitting::turn` byte (low 3 bits = eighths of a turn, bit 3 = mirrored)
/// into `(yaw16, mirrored)`.
#[inline]
pub const fn turn_to_yaw_mirrored(turn: u8) -> (u16, bool) {
    let eighths = (turn & 7) as u16;
    let yaw16 = eighths.wrapping_mul(8_192);
    let mirrored = (turn & 8) != 0;
    (yaw16, mirrored)
}

/// Converts a yaw angle in radians to `1/65536` of a full turn. Returns `0` for non-finite inputs.
#[inline]
pub fn radians_to_yaw16(rad: f32) -> u16 {
    if !rad.is_finite() {
        return 0;
    }
    let turns = (f64::from(rad) / core::f64::consts::TAU).rem_euclid(1.0);
    ((turns * f64::from(YAW_TURN)).round() as u32 & 0xFFFF) as u16
}

/// Converts world cell coordinates (`f64`, lossless at city scale) to `1/32`-cell `i32`.
/// Returns `None` if any coordinate is non-finite or outside `i32` range.
#[inline]
pub fn cells_to_pos32(cells: [f64; 3]) -> Option<[i32; 3]> {
    let mut out = [0i32; 3];
    for (slot, &v) in out.iter_mut().zip(&cells) {
        if !v.is_finite() {
            return None;
        }
        let scaled = (v * f64::from(POS_SCALE)).round();
        if scaled < f64::from(i32::MIN) || scaled > f64::from(i32::MAX) {
            return None;
        }
        *slot = scaled as i32;
    }
    Some(out)
}

/// Combines an integer world cell with a local quarter-cell (`2.5 cm`) offset into `1/32`-cell `i32`
/// without `f32` precision loss at city-scale coordinates. Non-finite offsets contribute `0`.
#[inline]
pub fn cell_and_quarter_to_pos32(cell: i32, quarter_offset: f32) -> i32 {
    let base = i64::from(cell) * i64::from(POS_SCALE);
    let sub = if quarter_offset.is_finite() {
        (f64::from(quarter_offset) * 8.0).round() as i64
    } else {
        0
    };
    base.saturating_add(sub).clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32
}

/// Converts `1/32`-cell `i32` coordinates back to world cells (`f64`, exact for all `1/32` steps).
#[inline]
pub fn pos32_to_cells(pos32: [i32; 3]) -> [f64; 3] {
    pos32.map(|v| f64::from(v) / f64::from(POS_SCALE))
}

#[inline]
fn pack_i16_pair(lo: i16, hi: i16) -> i32 {
    (u32::from(lo as u16) | (u32::from(hi as u16) << 16)) as i32
}

#[inline]
const fn unpack_i16_pair(word: i32) -> (i16, i16) {
    let u = word as u32;
    ((u & 0xFFFF) as u16 as i16, (u >> 16) as u16 as i16)
}

#[inline]
fn pack_i16_u16(lo: i16, hi: u16) -> i32 {
    (u32::from(lo as u16) | (u32::from(hi) << 16)) as i32
}

#[inline]
const fn unpack_i16_u16(word: i32) -> (i16, u16) {
    let u = word as u32;
    ((u & 0xFFFF) as u16 as i16, (u >> 16) as u16)
}

#[inline]
fn pack_u16_pair(lo: u16, hi: u16) -> i32 {
    (u32::from(lo) | (u32::from(hi) << 16)) as i32
}

#[inline]
const fn unpack_u16_pair(word: i32) -> (u16, u16) {
    let u = word as u32;
    ((u & 0xFFFF) as u16, (u >> 16) as u16)
}

#[inline]
fn clamp_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Survey inputs before hashing the building and packing the edge and subpart.
/// Lot edits move vertices and supports but keep these row attributes and slots.
/// This distinguishes handle collisions, not arbitrary outlines with identical attributes.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub(crate) struct CityPart {
    pub low: [i32; 2],
    pub high: [i32; 2],
    pub base: i32,
    pub seed: u32,
    pub count: usize,
    pub edge: u32,
    pub category: u32,
    pub slot: [u32; 2],
}

/// In-memory fitting registry and reusable FFI query scratch buffers.
#[derive(Default)]
pub struct FittingsStore {
    revision: u64,
    /// Indices by X and maximum horizontal reach, built once for moving vehicles.
    by_x: OnceCell<(Vec<usize>, i32)>,
    entries: Vec<PlacedFitting>,
    by_id: FastMap<u32, usize>,
    /// Full `(building_key, ordinal)` identity of the currently visible authored entry at `id`.
    authored_key: FastMap<u32, FittingKey>,
    /// Deterministic backup list of losing authored fittings colliding on the same 32-bit wire `id`,
    /// kept sorted by ascending `FittingKey` so collision outcomes never depend on build order.
    authored_collided: FastMap<u32, Vec<(FittingKey, PlacedFitting)>>,
    /// Authored fitting damage keyed by full `(building_key, ordinal)`, kept apart from geometry
    /// so identical rules reloads or cache eviction never restore a fallen fitting (#2580).
    fallen_authored: FastSet<FittingKey>,
    /// Only visible survey records. An authored fitting takes precedence on a shared handle.
    city: FastMap<u32, CityPart>,
    covered: FastMap<u32, (CityPart, PlacedFitting)>,
    /// Damage outlives a streaming gap or temporary lot replacement, until the Bay is cleared.
    fallen_city: FastSet<CityPart>,
    told: Vec<i32>,
    text: Vec<u8>,
}

impl FittingsStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers or replaces an authored fitting by its full `(building_key, ordinal)` identity.
    /// If two distinct keys collide on the same 32-bit wire `id`, the smaller `FittingKey` always
    /// wins regardless of registration order, and the loser is retained in `authored_collided`.
    pub(crate) fn register_keyed(&mut self, key: FittingKey, mut fitting: PlacedFitting) -> u32 {
        let id = fitting.id;
        if self.fallen_authored.contains(&key) {
            fitting.fallen = true;
            fitting.lit = false;
        }
        if let Some(part) = self.city.remove(&id) {
            self.covered.insert(id, (part, self.entries[self.by_id[&id]].clone()));
        }
        if let Some(&existing_key) = self.authored_key.get(&id) {
            if existing_key == key {
                if self.get(id).is_some_and(|f| f.fallen) {
                    fitting.fallen = true;
                    fitting.lit = false;
                    self.fallen_authored.insert(key);
                }
                self.put(fitting);
                return id;
            }
            if key < existing_key {
                // New key wins canonically; demote existing winner to backup list.
                if let Some(&idx) = self.by_id.get(&id) {
                    let old = self.entries[idx].clone();
                    let list = self.authored_collided.entry(id).or_default();
                    if let Some(slot) = list.iter_mut().find(|(k, _)| *k == existing_key) {
                        slot.1 = old;
                    } else {
                        list.push((existing_key, old));
                    }
                    list.retain(|(k, _)| *k != key);
                    list.sort_unstable_by_key(|(k, _)| *k);
                }
                self.authored_key.insert(id, key);
                self.put(fitting);
            } else {
                // Existing key wins canonically; store/update incoming loser without mutating visible entry.
                let list = self.authored_collided.entry(id).or_default();
                if let Some(slot) = list.iter_mut().find(|(k, _)| *k == key) {
                    slot.1 = fitting;
                } else {
                    list.push((key, fitting));
                    list.sort_unstable_by_key(|(k, _)| *k);
                }
            }
            return id;
        }
        self.authored_key.insert(id, key);
        self.put(fitting);
        id
    }

    /// Removes the authored fitting with exact full identity `key`, promoting the next colliding
    /// authored fitting (if any) or restoring a covered city fitting. Preserves `fallen_authored`.
    pub(crate) fn remove_keyed(&mut self, key: FittingKey) -> bool {
        let id = fitting_id(key.0, key.1);
        if self.authored_key.get(&id) == Some(&key) {
            self.authored_key.remove(&id);
            if let Some(list) = self.authored_collided.get_mut(&id) {
                if !list.is_empty() {
                    let (next_key, mut next_fitting) = list.remove(0);
                    if list.is_empty() {
                        self.authored_collided.remove(&id);
                    }
                    if self.fallen_authored.contains(&next_key) {
                        next_fitting.fallen = true;
                        next_fitting.lit = false;
                    }
                    self.authored_key.insert(id, next_key);
                    self.put(next_fitting);
                    return true;
                }
                self.authored_collided.remove(&id);
            }
            if let Some((part, fitting)) = self.covered.remove(&id) {
                self.city.insert(id, part);
                self.put(fitting);
                return true;
            }
            return self.erase(id);
        }
        if let Some(list) = self.authored_collided.get_mut(&id) {
            let before = list.len();
            list.retain(|(k, _)| *k != key);
            let removed = list.len() != before;
            if list.is_empty() {
                self.authored_collided.remove(&id);
            }
            return removed;
        }
        false
    }

    /// Registers or replaces a fitting by its deterministic `id`. Returns `id`.
    pub fn register(&mut self, mut fitting: PlacedFitting) -> u32 {
        let id = fitting.id;
        if let Some(part) = self.city.remove(&id) {
            self.covered.insert(id, (part, self.entries[self.by_id[&id]].clone()));
        } else if self.get(id).is_some_and(|f| f.fallen) {
            fitting.fallen = true;
            fitting.lit = false;
        }
        self.authored_key.remove(&id);
        self.authored_collided.remove(&id);
        self.put(fitting);
        id
    }

    fn put(&mut self, fitting: PlacedFitting) {
        let id = fitting.id;
        if let Some(&idx) = self.by_id.get(&id) {
            if self.entries[idx] == fitting { return; }
            self.entries[idx] = fitting;
        } else {
            let idx = self.entries.len();
            self.entries.push(fitting);
            self.by_id.insert(id, idx);
        }
        self.by_x.take();
        self.revision = self.revision.wrapping_add(1);
    }

    /// Remove an authored fitting. A filtered house placement can have a removal
    /// claim even when it never registered anything on this handle.
    pub fn remove(&mut self, id: u32) -> bool {
        if self.city.contains_key(&id) {
            return false;
        }
        self.authored_key.remove(&id);
        self.authored_collided.remove(&id);
        if let Some((part, fitting)) = self.covered.remove(&id) {
            self.city.insert(id, part);
            self.put(fitting);
            return true;
        }
        self.erase(id)
    }

    fn erase(&mut self, id: u32) -> bool {
        let Some(idx) = self.by_id.remove(&id) else {
            return false;
        };
        let last = self.entries.len() - 1;
        self.by_x.take();
        self.entries.swap_remove(idx);
        if idx < last {
            let moved_id = self.entries[idx].id;
            self.by_id.insert(moved_id, idx);
        }
        true
    }

    /// Looks up a registered fitting by `id`.
    pub fn get(&self, id: u32) -> Option<&PlacedFitting> {
        self.by_id.get(&id).map(|&idx| &self.entries[idx])
    }

    /// Number of registered fittings.
    #[inline]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Clears all registered fittings and query scratch buffers.
    pub fn clear(&mut self) {
        self.by_x.take();
        self.entries.clear();
        self.by_id.clear();
        self.authored_key.clear();
        self.authored_collided.clear();
        self.fallen_authored.clear();
        self.city.clear();
        self.covered.clear();
        self.fallen_city.clear();
        self.told.clear();
        self.text.clear();
    }

    /// Input puts local backing walls first, in stable pack and survey order. Resolve each handle once,
    /// before mutating the visible record or invalidating the solver index.
    fn sync_city(&mut self, next: Vec<(CityPart, PlacedFitting)>) {
        let mut previous = std::mem::take(&mut self.city);
        self.city.reserve(next.len());
        self.covered.clear();
        for (part, mut fitting) in next {
            let id = fitting.id;
            if self.city.contains_key(&id) || self.covered.contains_key(&id) {
                continue;
            }
            if self.fallen_city.contains(&part) {
                fitting.fallen = true;
                fitting.lit = false;
            }
            if previous.remove(&id).is_none() && self.by_id.contains_key(&id) {
                self.covered.insert(id, (part, fitting));
            } else {
                self.city.insert(id, part);
                self.put(fitting);
            }
        }
        if !previous.is_empty() {
            for id in previous.into_keys() {
                self.erase(id);
            }
            self.revision = self.revision.wrapping_add(1);
        }
    }

    fn x_index(&self) -> (&[usize], i32) {
        let (indices, reach) = self.by_x.get_or_init(|| {
            let mut indices: Vec<_> = (0..self.entries.len()).collect();
            indices.sort_unstable_by_key(|&i| self.entries[i].pos32[0]);
            (indices, self.entries.iter().map(PlacedFitting::reach).max().unwrap_or(0))
        });
        (indices.as_slice(), *reach)
    }

    /// Queries fittings whose world `(x, z)` falls in `[x, x + size) × [z, z + size)` (cells),
    /// packs them in deterministic ID order into `self.told` (`FITTING_STRIDE = 16` words each)
    /// and `self.text` (UTF-8 byte pool), and returns the record count.
    pub fn tell(&mut self, x: i32, z: i32, size: i32) -> usize {
        self.told.clear();
        self.text.clear();
        if size <= 0 || self.entries.is_empty() {
            return 0;
        }
        let span = i64::from(size.min(MAX_QUERY_SIZE)) * i64::from(POS_SCALE);
        let x0 = i64::from(x) * i64::from(POS_SCALE);
        let z0 = i64::from(z) * i64::from(POS_SCALE);
        let x1 = x0 + span;
        let z1 = z0 + span;

        let (indices, _) = self.x_index();
        let lo = indices.partition_point(|&i| i64::from(self.entries[i].pos32[0]) < x0);
        let hi = lo + indices[lo..].partition_point(|&i| i64::from(self.entries[i].pos32[0]) < x1);
        let mut matched: Vec<usize> = indices[lo..hi]
            .iter()
            .copied()
            .filter(|&idx| {
                let pz = i64::from(self.entries[idx].pos32[2]);
                pz >= z0 && pz < z1
            })
            .collect();
        matched.sort_unstable_by_key(|&idx| self.entries[idx].id);
        if matched.len() > MAX_QUERY_RECORDS {
            matched.truncate(MAX_QUERY_RECORDS);
        }

        let need_words = matched.len() * FITTING_STRIDE;
        if self.told.capacity() > 65_536 && need_words <= 16_384 {
            self.told.shrink_to(16_384);
        }
        self.told.reserve(need_words);

        for idx in matched {
            let f = &self.entries[idx];
            let (text_offset, text_len) = match f.text.as_deref() {
                Some(s) if !s.is_empty() => {
                    let clipped = clamp_utf8(s, MAX_TEXT_BYTES);
                    let off = i32::try_from(self.text.len()).ok();
                    let len = i32::try_from(clipped.len()).ok();
                    match (off, len) {
                        (Some(o), Some(l)) if l > 0 => {
                            self.text.extend_from_slice(clipped.as_bytes());
                            (o, l)
                        }
                        _ => (0, 0),
                    }
                }
                _ => (0, 0),
            };
            let wire = f.pack_wire(text_offset, text_len);
            self.told.extend_from_slice(&wire.to_words());
        }

        self.told.len() / FITTING_STRIDE
    }

    #[inline]
    pub fn told_words(&self) -> &[i32] {
        &self.told
    }

    #[inline]
    pub fn told_ptr(&self) -> *const i32 {
        self.told.as_ptr()
    }

    #[inline]
    pub fn text_bytes(&self) -> &[u8] {
        &self.text
    }

    #[inline]
    pub fn text_ptr(&self) -> *const u8 {
        self.text.as_ptr()
    }

    #[inline]
    pub fn text_len(&self) -> usize {
        self.text.len()
    }
}

thread_local! {
    static STORE: RefCell<FittingsStore> = RefCell::new(FittingsStore::new());
    /// Whether this drawn core suppresses city-wide `Proxy::SolverOnly` voxel ironwork within mesh
    /// reach because the page draws fitting meshes (`?fittings`, #2647 Slice B6). Default `false`
    /// so visual voxels stay bit-identical until Slice B3 enables mesh drawing, and always `false`
    /// in the physics solver core so collision cells stay intact (Contract S).
    static DRAWN: Cell<bool> = const { Cell::new(false) };
}

/// Toggles drawn-core voxel ironwork suppression (`Proxy::SolverOnly` Contract S, #2647 Slice B6).
/// Bumps the Bay pack generation when changed so cached columns and sectors rebuild cleanly.
pub fn set_drawn(on: bool) {
    if DRAWN.replace(on) != on {
        crate::bay::bump_public_gen();
    }
}

/// Whether drawn-core voxel ironwork suppression is enabled in this instance.
#[inline]
pub fn is_drawn() -> bool {
    DRAWN.get()
}

/// Dropping the last tile leaves the Bay active. Clearing the world ends its damage history.
pub(crate) fn sync_city(next: Vec<(CityPart, PlacedFitting)>) {
    STORE.with_borrow_mut(|s| {
        if !crate::bay::on() {
            s.fallen_city.clear();
        }
        s.sync_city(next);
    });
}

/// An edit may predate a newly streamed fitting. Revisit it even if the ground hasn't changed.
pub(crate) fn revision() -> Option<u64> {
    STORE.with_borrow(|s| (!s.is_empty()).then_some(s.revision))
}

/// Keep ground queries outside the store borrow. Generating a sector can itself register fittings.
pub(crate) fn standing(span: Option<[i32; 2]>, mut near: impl FnMut(&PlacedFitting) -> bool) -> Vec<PlacedFitting> {
    let mut found = STORE.with_borrow(|s| {
        let mut found = Vec::new();
        let mut visit = |f: &PlacedFitting| {
            if !f.fallen && f.sort != Sort::Plant && near(f) { found.push(f.clone()); }
        };
        if let Some([lo, hi]) = span {
            let (indices, reach) = s.x_index();
            let start = |x| indices.partition_point(|&i| s.entries[i].pos32[0].div_euclid(POS_SCALE) < x);
            for &i in &indices[start(lo.saturating_sub(reach))..start(hi.saturating_add(reach))] {
                visit(&s.entries[i]);
            }
        } else {
            s.entries.iter().for_each(visit);
        }
        found
    });
    found.sort_unstable_by_key(|f| f.id);
    found
}

pub(crate) fn mark_fallen(id: u32) -> bool {
    STORE.with_borrow_mut(|s| {
        let Some(&idx) = s.by_id.get(&id) else { return false };
        if let Some(&part) = s.city.get(&id) {
            s.fallen_city.insert(part);
        }
        if let Some(&key) = s.authored_key.get(&id) {
            s.fallen_authored.insert(key);
        }
        s.entries[idx].lit = false;
        !std::mem::replace(&mut s.entries[idx].fallen, true)
    })
}

/// Registers an authored fitting with full `(building_key, ordinal)` identity and deterministic collision handling.
pub(crate) fn register_keyed(key: FittingKey, fitting: PlacedFitting) -> u32 {
    STORE.with_borrow_mut(|s| s.register_keyed(key, fitting))
}

/// Removes an authored fitting by exact full `(building_key, ordinal)` identity, preserving damage history.
pub(crate) fn remove_keyed(key: FittingKey) -> bool {
    STORE.with_borrow_mut(|s| s.remove_keyed(key))
}

/// Registers (or replaces by ID) a placed fitting in the thread-local registry.
pub fn register(fitting: PlacedFitting) -> u32 {
    STORE.with_borrow_mut(|s| s.register(fitting))
}

/// Removes an authored fitting and reveals any resident city record on its handle.
pub fn remove(id: u32) -> bool {
    STORE.with_borrow_mut(|s| s.remove(id))
}

/// Clears all registered fittings and query buffers in the thread-local registry.
pub fn clear() {
    STORE.with_borrow_mut(FittingsStore::clear)
}

/// Queries the thread-local registry over `[x, x + size) × [z, z + size)` cells and packs
/// results for `fittings_told()` / `fittings_text()`. Returns the fitting count.
pub fn tell(x: i32, z: i32, size: i32) -> usize {
    if size > 0 {
        let clamped = size.min(MAX_QUERY_SIZE);
        crate::bay::ensure_house_fittings_in(x, z, x.saturating_add(clamped), z.saturating_add(clamped));
    }
    let n = STORE.with_borrow_mut(|s| s.tell(x, z, size));
    if n == 0 { return 0; }
    // Drawing cores replay confirmed edits without advancing bodies. Reflect
    // anchor loss in the query only: the solver must still emit BORN/FELLED.
    crate::ffi::instance((), |i| {
        let Some(b) = &mut i.bodies else { return };
        if b.ground.edit_gen == 0 { return; }
        let edited = STORE.with_borrow(|s| {
            s.told.as_chunks::<FITTING_STRIDE>().0.iter().enumerate().filter_map(|(i, w)| {
                let f = s.get(w[0] as u32)?;
                (!f.fallen && f.sort != Sort::Plant && f.anchor_edited(&b.ground)).then(|| (i, f.clone()))
            }).collect::<Vec<_>>()
        });
        for (index, f) in edited {
            if f.unsupported(&mut b.ground) {
                STORE.with_borrow_mut(|s| {
                    let flags = &mut s.told[index * FITTING_STRIDE + 1];
                    *flags = (*flags & !(i32::from(FLAG_LIT) << 24)) | (i32::from(FLAG_FALLEN) << 24);
                });
            }
        }
    });
    n
}

/// Pointer to packed `i32` fitting records (`FITTING_STRIDE = 16` words each).
pub fn told() -> *const i32 {
    STORE.with_borrow(FittingsStore::told_ptr)
}

/// Pointer to the pooled UTF-8 sign text buffer for the last `tell()` call.
pub fn text_ptr() -> *const u8 {
    STORE.with_borrow(FittingsStore::text_ptr)
}

/// Byte length of the pooled UTF-8 sign text buffer for the last `tell()` call.
pub fn text_len() -> usize {
    STORE.with_borrow(FittingsStore::text_len)
}

#[cfg(test)]
pub(crate) fn registered_count() -> usize {
    STORE.with_borrow(FittingsStore::len)
}

#[cfg(test)]
pub(crate) fn has_x_index() -> bool {
    STORE.with_borrow(|s| s.by_x.get().is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn sample_fitting(text: Option<&str>) -> Fitting {
        Fitting {
            sort: Sort::Awning,
            form: 1,
            proxy: Proxy::Enclosed,
            at: [12.5, 34.0, 0.0],
            turn: 2 | 8, // 2/8 turn (90 deg), mirrored
            yaw: 0.0,
            size: [48, 12, 16],
            kinds: [0x0102, 0x0304, 0x0506],
            text: text.map(str::to_owned),
            anchor: [-24, -4, 24, 2],
            mass: 85,
            lit: true,
            seed: 0xDEAD_BEEF,
        }
    }

    #[test]
    fn ids_are_stable_across_reloads_and_distinct() {
        let key_a = 0x0123_4567_89AB_CDEF_u64;
        let key_b = 0x0123_4567_89AB_CDF0_u64;
        let key_hi = 0x1123_4567_89AB_CDEF_u64;

        // Stability across repeated evaluations and store resets.
        let id0 = fitting_id(key_a, 0);
        assert_ne!(id0, 0);
        for _ in 0..8 {
            assert_eq!(fitting_id(key_a, 0), id0);
        }

        // Distinct across ordinals for one building.
        let mut seen = HashSet::new();
        for ord in 0..256 {
            let id = fitting_id(key_a, ord);
            assert_ne!(id, 0);
            assert!(seen.insert(id), "collision at ordinal {ord}");
        }

        // Distinct across buildings (both low-bit and high-bit differences).
        assert_ne!(fitting_id(key_a, 0), fitting_id(key_b, 0));
        assert_ne!(fitting_id(key_a, 0), fitting_id(key_hi, 0));

        // Reloading the same building yields identical packed word 0.
        let f = sample_fitting(Some("CABLE HILL GROCERY"));
        let pos = cells_to_pos32([552_010.25, 240.0, 665_020.5]).unwrap();
        let mut s1 = FittingsStore::new();
        s1.register(PlacedFitting::from_fitting(key_a, 3, &f, pos, 0));
        assert_eq!(s1.tell(552_000, 665_000, 64), 1);
        let first_id = s1.told_words()[0];

        s1.clear();
        s1.register(PlacedFitting::from_fitting(key_a, 3, &f, pos, 0));
        assert_eq!(s1.tell(552_000, 665_000, 64), 1);
        assert_eq!(s1.told_words()[0], first_id);
    }

    #[test]
    fn world_coords_round_trip_at_sf_scale_without_precision_loss() {
        // Demonstrate why f32 cannot resolve 1/32 cell at real SF coordinates (~552_000, ~665_000).
        let sf_x_f32 = 552_000.0_f32;
        assert_eq!(sf_x_f32 + (1.0_f32 / 32.0), sf_x_f32, "f32 loses 1/32 cell at SF scale");

        // Every 1/32-cell step round-trips with zero error through i32 fixed-point.
        for sub in 0..32 {
            let frac = f64::from(sub) / 32.0;
            let cells = [552_000.0 + frac, 240.0 + frac, 665_000.0 + frac];
            let pos32 = cells_to_pos32(cells).expect("SF coordinates fit i32");
            assert_eq!(pos32, [552_000 * 32 + sub, 240 * 32 + sub, 665_000 * 32 + sub]);
            let back = pos32_to_cells(pos32);
            assert_eq!(back, cells, "zero precision loss at sub={sub}");
        }

        // Negative city-scale coordinates and cell + quarter-cell placement.
        let px = cell_and_quarter_to_pos32(552_123, 1.5);
        assert_eq!(px, 552_123 * 32 + 12);
        let pz = cell_and_quarter_to_pos32(-665_456, -0.75);
        assert_eq!(pz, -665_456 * 32 - 6);
    }

    #[test]
    fn wire_packing_matches_exact_16_word_layout() {
        let mut store = FittingsStore::new();
        let f = sample_fitting(Some("CABLE HILL GROCERY"));
        let pos = [552_004 * 32 + 7, 241 * 32 + 19, 665_008 * 32 + 31];
        let mut placed = PlacedFitting::from_fitting(0xCAFE_BABE, 5, &f, pos, 1_000);
        placed.fallen = true;
        store.register(placed.clone());

        assert_eq!(store.tell(552_000, 665_000, 64), 1);
        let w = store.told_words();
        assert_eq!(w.len(), FITTING_STRIDE);

        // Verify every word's exact bit packing against the #2647 contract.
        assert_eq!(w[0] as u32, placed.id);
        let meta = w[1] as u32;
        assert_eq!(meta & 0xFF, Sort::Awning as u32);
        assert_eq!((meta >> 8) & 0xFF, 1);
        assert_eq!((meta >> 16) & 0xFF, Proxy::Enclosed as u32);
        assert_eq!((meta >> 24) & 0xFF, u32::from(FLAG_LIT | FLAG_FALLEN));
        assert_eq!([w[2], w[3], w[4]], pos);
        assert_eq!((w[5] as u32) & 0xFFFF, u32::from(1_000u16.wrapping_add(2 * 8_192)));
        assert_eq!((w[5] as u32) & YAW_MIRRORED, YAW_MIRRORED);
        assert_eq!(unpack_i16_pair(w[6]), (48, 12));
        assert_eq!(unpack_i16_u16(w[7]), (16, 85));
        assert_eq!(unpack_u16_pair(w[8]), (0x0102, 0x0304));
        assert_eq!(unpack_u16_pair(w[9]), (0x0506, 0));
        assert_eq!(w[10], 0);
        assert_eq!(w[11] as usize, "CABLE HILL GROCERY".len());
        assert_eq!(unpack_i16_pair(w[12]), (-24, -4));
        assert_eq!(unpack_i16_pair(w[13]), (24, 2));
        assert_eq!(w[14] as u32, 0xDEAD_BEEF);
        assert_eq!(w[15], 0);

        // Full round-trip decode from wire words + text pool.
        let wire = FittingWire::from_words(w.try_into().unwrap());
        let decoded = PlacedFitting::unpack_wire(&wire, store.text_bytes()).expect("valid wire");
        assert_eq!(decoded, placed);
    }

    #[test]
    fn text_offset_and_length_round_trip() {
        let mut store = FittingsStore::new();
        let pos = [552_010 * 32, 240 * 32, 665_010 * 32];

        let labels: [Option<&str>; 4] = [
            Some("CABLE HILL GROCERY"),
            None,
            Some(""),
            Some("CAFÉ POWELL — 24H"),
        ];
        for (ord, label) in labels.iter().enumerate() {
            let f = sample_fitting(*label);
            store.register(PlacedFitting::from_fitting(42, ord as u32, &f, pos, 0));
        }

        let count = store.tell(552_000, 665_000, 64);
        assert_eq!(count, 4);

        let mut recovered = Vec::new();
        for chunk in store.told_words().as_chunks::<FITTING_STRIDE>().0 {
            let wire = FittingWire::from_words(chunk);
            let decoded = PlacedFitting::unpack_wire(&wire, store.text_bytes()).expect("valid wire");
            if decoded.text.is_none() {
                assert_eq!((wire.text_offset, wire.text_len), (0, 0));
            }
            recovered.push(decoded.text);
        }
        assert!(recovered.contains(&Some("CABLE HILL GROCERY".to_owned())));
        assert!(recovered.contains(&Some("CAFÉ POWELL — 24H".to_owned())));
        assert_eq!(recovered.iter().filter(|t| t.is_none()).count(), 2);
    }

    #[test]
    fn window_query_filters_cleanly_and_partitions_tiles() {
        let mut store = FittingsStore::new();
        let base_x = 552_000;
        let base_z = 665_000;

        let coords = [
            // Low corner (included in [base, base+64))
            (0, [base_x * 32, 240 * 32, base_z * 32]),
            // Just inside high corner (included in [base, base+64))
            (1, [(base_x + 64) * 32 - 1, 240 * 32, (base_z + 64) * 32 - 1]),
            // Exactly on high X edge (belongs to next tile +X, excluded from first)
            (2, [(base_x + 64) * 32, 240 * 32, base_z * 32 + 16]),
            // Exactly on high Z edge (belongs to next tile +Z, excluded from first)
            (3, [base_x * 32 + 16, 240 * 32, (base_z + 64) * 32]),
            // Diagonal tile (+X, +Z)
            (4, [(base_x + 70) * 32, 240 * 32, (base_z + 70) * 32]),
            // Far outside
            (5, [(base_x - 10) * 32, 240 * 32, (base_z - 10) * 32]),
        ];

        for (ord, pos32) in coords {
            let f = sample_fitting(None);
            store.register(PlacedFitting::from_fitting(99, ord, &f, pos32, 0));
        }

        assert_eq!(store.tell(base_x, base_z, 64), 2);
        let ids_00: HashSet<u32> = store
            .told_words()
            .as_chunks::<FITTING_STRIDE>()
            .0
            .iter()
            .map(|c| c[0] as u32)
            .collect();
        assert!(ids_00.contains(&fitting_id(99, 0)));
        assert!(ids_00.contains(&fitting_id(99, 1)));

        // Partitioning [base, base+128)^2 into 4 tiles of 64 visits the 5 inside fittings once each.
        let mut union = HashSet::new();
        let mut total = 0usize;
        for (dx, dz) in [(0, 0), (64, 0), (0, 64), (64, 64)] {
            let n = store.tell(base_x + dx, base_z + dz, 64);
            total += n;
            for c in store.told_words().as_chunks::<FITTING_STRIDE>().0 {
                assert!(union.insert(c[0] as u32), "duplicate fitting across tile border");
            }
        }
        assert_eq!(total, 5);
        assert_eq!(union.len(), 5);

        // Upsert replaces without duplicating; remove deletes cleanly.
        let dup = PlacedFitting::from_fitting(99, 0, &sample_fitting(Some("UPDATED")), coords[0].1, 0);
        store.register(dup);
        assert_eq!(store.len(), 6);
        assert!(store.remove(fitting_id(99, 1)));
        assert!(!store.remove(fitting_id(99, 1)));
        assert_eq!(store.tell(base_x, base_z, 64), 1);
    }

    #[test]
    fn panic_free_on_empty_oversized_and_malformed_inputs() {
        let mut store = FittingsStore::new();
        assert_eq!(store.tell(0, 0, 64), 0);
        assert_eq!(store.text_len(), 0);
        assert_eq!(store.tell(i32::MIN, i32::MIN, i32::MAX), 0);
        assert_eq!(store.tell(i32::MAX, i32::MAX, i32::MAX), 0);
        assert_eq!(store.tell(0, 0, 0), 0);
        assert_eq!(store.tell(0, 0, -500), 0);
        assert_eq!(store.tell(0, 0, i32::MIN), 0);

        // Oversized multi-byte UTF-8 text clamps cleanly on a char boundary without panicking.
        let long_utf8 = "é".repeat(MAX_TEXT_BYTES); // 512 bytes (2 bytes per char)
        let f = sample_fitting(Some(&long_utf8));
        store.register(PlacedFitting::from_fitting(7, 0, &f, [0, 0, 0], 0));
        assert_eq!(store.tell(-10, -10, 20), 1);
        assert!(store.text_len() <= MAX_TEXT_BYTES);
        let decoded_text = std::str::from_utf8(store.text_bytes()).expect("valid utf8 after clamp");
        assert_eq!(decoded_text.len(), MAX_TEXT_BYTES);

        // Non-finite float guards.
        assert_eq!(cells_to_pos32([f64::NAN, 0.0, 0.0]), None);
        assert_eq!(cells_to_pos32([f64::INFINITY, 0.0, 0.0]), None);
        assert_eq!(cells_to_pos32([1e12, 0.0, 0.0]), None);
        assert_eq!(cell_and_quarter_to_pos32(100, f32::NAN), 100 * POS_SCALE);
        assert_eq!(radians_to_yaw16(f32::NAN), 0);
        assert_eq!(radians_to_yaw16(f32::INFINITY), 0);

        // Malformed wire records fail cleanly with None.
        let mut bad = store.entries[0].pack_wire(0, 0);
        bad.meta = 0; // invalid sort = 0
        assert!(PlacedFitting::unpack_wire(&bad, &[]).is_none());
        let mut bad_text = store.entries[0].pack_wire(-1, 5);
        assert!(PlacedFitting::unpack_wire(&bad_text, b"hello").is_none());
        bad_text.text_offset = 0;
        bad_text.text_len = 10;
        assert!(PlacedFitting::unpack_wire(&bad_text, b"short").is_none());
        bad_text.text_len = 2;
        assert!(PlacedFitting::unpack_wire(&bad_text, &[0xFF, 0xFE]).is_none());
    }

    #[test]
    fn thread_local_ffi_entry_points_work_end_to_end() {
        clear();
        let f = sample_fitting(Some("CABLE HILL GROCERY"));
        let pos = cells_to_pos32([552_005.5, 240.25, 665_007.75]).unwrap();
        let id = register(PlacedFitting::from_fitting(1234, 0, &f, pos, 0));

        let count = tell(552_000, 665_000, 32);
        assert_eq!(count, 1);
        let tlen = text_len();
        assert_eq!(tlen, "CABLE HILL GROCERY".len());
        // SAFETY: `told()` and `text_ptr()` remain valid until the next `tell()`/`clear()`.
        let words = unsafe { std::slice::from_raw_parts(told(), count * FITTING_STRIDE) };
        let text = unsafe { std::slice::from_raw_parts(text_ptr(), tlen) };
        assert_eq!(words[0] as u32, id);
        assert_eq!(text, b"CABLE HILL GROCERY");

        clear();
        assert_eq!(tell(552_000, 665_000, 32), 0);
        assert_eq!(text_len(), 0);
    }

    #[test]
    fn identical_payloads_cannot_identify_a_survey_slot() {
        clear();
        crate::bay::begin();
        let f = PlacedFitting::from_fitting(200, 0, &sample_fitting(None), [0; 3], 0);
        let part = CityPart {
            low: [0, 0], high: [20, 30], base: 0, seed: 1, count: 4, edge: 0, category: 2, slot: [1, 0],
        };
        sync_city(vec![(part, f.clone())]);
        assert!(!remove(f.id), "an unplaced authored ordinal cannot delete survey trim");
        assert!(mark_fallen(f.id));
        // Balconet module 256 packs into the same eight bits as module zero.
        let other = CityPart { slot: [1, 256], ..part };
        sync_city(vec![(other, f.clone())]);
        STORE.with_borrow(|s| assert_eq!(s.get(f.id), Some(&f)));
        sync_city(vec![(part, f.clone())]);
        STORE.with_borrow(|s| assert!(s.get(f.id).unwrap().fallen));
        crate::bay::clear();
    }

    #[test]
    fn drawn_toggle_and_sync_city_preserve_external_and_fallen_state() {
        clear();
        set_drawn(false);
        assert!(!is_drawn());
        let gen0 = crate::bay::pack_gen();
        set_drawn(false);
        assert_eq!(crate::bay::pack_gen(), gen0, "no-op toggle must not bump pack_gen");
        set_drawn(true);
        assert!(is_drawn());
        let gen1 = crate::bay::pack_gen();
        assert_ne!(gen1, gen0, "enabling fittings_drawn must bump pack_gen");
        set_drawn(false);
        assert!(!is_drawn());
        assert_ne!(crate::bay::pack_gen(), gen1);

        let f = sample_fitting(None);
        let pos = [552_010 * 32, 240 * 32, 665_010 * 32];
        let ext = PlacedFitting::from_fitting(100, 0, &f, pos, 0);
        let city_a = PlacedFitting::from_fitting(200, 0, &f, pos, 0);
        let city_b = PlacedFitting::from_fitting(200, 1, &f, pos, 0);

        let part = |side| CityPart {
            low: [0, 0], high: [20, 30], base: 0, seed: 1, count: 4, edge: 0, category: 1, slot: [side, 0],
        };
        crate::bay::begin();
        register(ext.clone());
        sync_city(vec![(part(0), city_a.clone()), (part(1), city_b.clone())]);
        assert_eq!(tell(552_000, 665_000, 32), 3);
        assert!(mark_fallen(city_a.id));

        // Re-sync keeping city_a and dropping city_b: city_a stays fallen, city_b removed, ext untouched.
        sync_city(vec![(part(0), city_a.clone())]);
        assert_eq!(tell(552_000, 665_000, 32), 2);
        STORE.with_borrow(|s| {
            assert!(s.get(ext.id).is_some(), "external fitting must survive sync_city");
            assert!(s.get(city_b.id).is_none(), "dropped city fitting must be removed");
            assert!(s.get(city_a.id).is_some_and(|e| e.fallen), "fallen state must persist");
        });

        crate::bay::clear();
        clear();
    }
}

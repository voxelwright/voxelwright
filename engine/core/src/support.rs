//! What holds up, and what falls. After a change, the cells round it are asked whether the
//! ground still reaches them: resting on a held cell costs nothing, a cell sideways costs one,
//! a cell hung from above two, and a cell further than its material spans is not held
//! (kinds.rs). Reach alone would let a wall hang by a thread, so each sideways or hanging join
//! also carries only so many cells: past that it tears, and the cells are asked again without it.
//!
//! Loose cells that touch one another are a piece. `release` takes the pieces out for the solver
//! to move (bodies.rs). `settle` is the older answer, kept for this rule's own tests: each piece
//! falls straight down, in whole cells, until something is under it. This is the rule for what
//! stands, in whole numbers, the same on every machine.

use crate::kinds::{ASPHALT, BRICK, CONCRETE, EARTH, GLASS, GRASS, LAMP, LEAVES, PLASTER, ROCK, ROOFING, SAND, STEEL, WATER, WOOD, bears, carries, join_carries, leans, material, rubble, spans, weighs};
use crate::scratch::{Run, Scratch};
use crate::tree::{Kind, SIDE, at};
use crate::{Edit, fill};


/// A box of the world's finest cells, laid out flat: x + across * (z + deep * y).
pub struct Region {
    pub low: [i32; 3],
    pub size: [usize; 3],
    pub cells: Vec<Kind>,
}

impl Region {
    pub fn new(low: [i32; 3], size: [usize; 3]) -> Self {
        Region { low, size, cells: vec![0; size[0] * size[1] * size[2]] }
    }

    #[inline]
    pub fn at(&self, x: usize, y: usize, z: usize) -> usize {
        x + self.size[0] * (z + self.size[2] * y)
    }

    #[inline]
    pub(crate) fn place(&self, i: usize) -> (usize, usize, usize) {
        let layer = self.size[0] * self.size[2];
        (i % self.size[0], i / layer, (i % layer) / self.size[0])
    }

    /// The world as it stands in this box: the city's rules, then the edits, a sector at a time.
    pub fn gather(low: [i32; 3], size: [usize; 3], edits: &[Edit], s: &mut Scratch) -> Self {
        Region::gather_with(low, size, s, |s, sx, sy, sz| fill(s, sx, sy, sz, 0, edits))
    }

    /// As `gather`, each sector filled by `make`: for one who knows which edits reach a sector.
    pub fn gather_with(low: [i32; 3], size: [usize; 3], s: &mut Scratch, mut make: impl FnMut(&mut Scratch, i32, i32, i32)) -> Self {
        let mut region = Region::new(low, size);
        region.sectors(|sx, sy, sz, region| {
            make(s, sx, sy, sz);
            region.take(s, sx, sy, sz);
        });
        region
    }

    /// Each sector the box reaches, in column-major `(sz, sx)` outer, `sy` inner order so
    /// vertical layers of one column reuse `bay::SECTOR_COLS`.
    pub fn sectors(&mut self, mut each: impl FnMut(i32, i32, i32, &mut Region)) {
        let side = SIDE as i32;
        let (low, size) = (self.low, self.size);
        if size[0] == 0 || size[1] == 0 || size[2] == 0 {
            return;
        }
        let high = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        for sz in low[2].div_euclid(side)..=(high[2] - 1).div_euclid(side) {
            for sx in low[0].div_euclid(side)..=(high[0] - 1).div_euclid(side) {
                for sy in low[1].div_euclid(side)..=(high[1] - 1).div_euclid(side) {
                    each(sx, sy, sz, self);
                }
            }
        }
    }

    /// Takes from a sector held whole in the scratch the part of it that is in the box.
    pub fn take(&mut self, s: &Scratch, sx: i32, sy: i32, sz: i32) {
        self.take_cells(Some(&s.cells), 0, sx, sy, sz);
    }

    /// Takes the part of a sector that is in the box: from the sector's cells, or, with none, as all of one kind.
    pub fn take_cells(&mut self, cells: Option<&[Kind]>, same: Kind, sx: i32, sy: i32, sz: i32) {
        let side = SIDE as i32;
        let (low, size) = (self.low, self.size);
        let high = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        let from = [(low[0] - sx * side).max(0), (low[1] - sy * side).max(0), (low[2] - sz * side).max(0)];
        let to = [(high[0] - sx * side).min(side), (high[1] - sy * side).min(side), (high[2] - sz * side).min(side)];
        if from[0] >= to[0] {
            return;
        }
        for y in from[1]..to[1] {
            for z in from[2]..to[2] {
                let src = at(from[0] as usize, y as usize, z as usize);
                let dst = self.at((sx * side + from[0] - low[0]) as usize, (sy * side + y - low[1]) as usize, (sz * side + z - low[2]) as usize);
                let n = (to[0] - from[0]) as usize;
                match cells {
                    Some(cells) => self.cells[dst..dst + n].copy_from_slice(&cells[src..src + n]),
                    None => self.cells[dst..dst + n].fill(same),
                }
            }
        }
    }
}

/// A piece that fell: the rows of cells it was (in the world's finest cells), how far it dropped, and when.
#[cfg(test)]
pub struct Move {
    pub runs: Vec<Run>,
    pub drop: i32,
    /// Pieces of one round fall together; the next round's are what that fall left perched.
    pub round: u32,
    pub cells: usize,
    pub low: [i32; 3],
    pub high: [i32; 3],
}

#[cfg(test)]
pub struct Settled {
    pub moves: Vec<Move>,
    /// Loose crumbs too small to be a piece, which are gone.
    pub dust: usize,
}

const UNREACHED: u8 = 255;
/// How a cell is joined to what holds it: nothing does, it is the ground's, it rests on the cell below, leans on one beside, hangs from the one above.
const NONE: u8 = 0;
const GROUND: u8 = 1;
const RESTS: u8 = 2;
const LEANS: u8 = 3; // 3, 4, 5, 6: from -x, +x, -z, +z
const HANGS: u8 = 7;

/// How many times a region is asked again after joins have torn, so that what a torn join carried may be carried
/// another way. None, for now: asked until nothing tore, some houses took over forty rounds (two seconds) and still
/// shed load, and asked three times a few window panes fell in an untouched street. So a join that tears lets go
/// of all it carried, as before; what is built must be built so that its first paths carry it.
const AGAIN: usize = 0;

/// Reusable scratch buffers for support analysis (`loose`, `topple`, `adrift`, `taken_from`) so blasts do not
/// allocate and page-fault ~80 MB of transient arrays on every detonation (#139).
/// `cost_enc`, `join`, and `load` stay zeroed between calls via sparse resets over `order`.
struct SupportScratch {
    /// Encoded reach cost: `0` means `UNREACHED`, `(c + 1)` means cost `c` (`c <= 254`).
    cost_enc: Vec<u8>,
    join: Vec<u8>,
    load: Vec<u32>,
    torn: Vec<u8>,
    solid_bits: Vec<u64>,
    ground_bits: Vec<u64>,
    built_bits: Vec<u64>,
    non_vert_built_bits: Vec<u64>,
    non_ground_bits: Vec<u64>,
    loose_bits: Vec<u64>,
    standing_bits: Vec<u64>,
    edge_bits: Vec<u64>,
    seen_bits: Vec<u64>,
    vert_prev: Vec<u64>,
    order: Vec<u32>,
    waiting: Vec<std::collections::VecDeque<u32>>,
    stack: Vec<u32>,
    cells: Vec<u32>,
    levels: Vec<(f64, f64, f64, [usize; 2], [usize; 2], f64)>,
    feet: Vec<([usize; 2], [usize; 2])>,
    anchors: Vec<u32>,
    sub_out: Vec<u8>,
    region_cells: Vec<Kind>,
}

impl SupportScratch {
    fn new() -> Self {
        SupportScratch {
            cost_enc: Vec::new(),
            join: Vec::new(),
            load: Vec::new(),
            torn: Vec::new(),
            solid_bits: Vec::new(),
            ground_bits: Vec::new(),
            built_bits: Vec::new(),
            non_vert_built_bits: Vec::new(),
            non_ground_bits: Vec::new(),
            loose_bits: Vec::new(),
            standing_bits: Vec::new(),
            edge_bits: Vec::new(),
            seen_bits: Vec::new(),
            vert_prev: Vec::new(),
            order: Vec::new(),
            waiting: vec![std::collections::VecDeque::new(); 256],
            stack: Vec::new(),
            cells: Vec::new(),
            levels: Vec::new(),
            feet: Vec::new(),
            anchors: Vec::new(),
            sub_out: Vec::new(),
            region_cells: Vec::new(),
        }
    }
}

/// Cap capacities returned to `SUPPORT_SCRATCH` so normal desktop/tablet jobs reuse exact buffers
/// with zero `dlmalloc` churn while giant bursts still release excess memory (#541).
const SCRATCH_REGION_CAP: usize = 1_500_000;
const SCRATCH_U8_CAP: usize = 1_500_000;
const SCRATCH_U32_CAP: usize = 600_000;
const SCRATCH_BITS_CAP: usize = 65_536;

#[inline]
fn take_zeroed<T: Copy>(src: &mut Vec<T>, len: usize, zero: T) -> Vec<T> {
    let mut v = std::mem::take(src);
    v.clear();
    if v.capacity() < len {
        // Drop before growing so peak WASM memory never holds old + 2x capacity simultaneously.
        v = Vec::new();
    }
    v.resize(len, zero);
    v
}

#[inline]
fn return_buf<T>(dst: &mut Vec<T>, mut v: Vec<T>, max_cap: usize) {
    v.clear();
    if v.capacity() == 0 {
        return;
    }
    if v.capacity() > max_cap {
        v.shrink_to(max_cap);
    }
    if v.capacity() > dst.capacity() {
        *dst = v;
    }
}

#[inline]
fn take_waiting(src: &mut Vec<std::collections::VecDeque<u32>>) -> Vec<std::collections::VecDeque<u32>> {
    let mut w = std::mem::take(src);
    if w.len() < 256 {
        w.resize_with(256, std::collections::VecDeque::new);
    } else {
        for q in &mut w {
            q.clear();
        }
    }
    w
}

#[inline]
fn return_waiting(dst: &mut Vec<std::collections::VecDeque<u32>>, mut w: Vec<std::collections::VecDeque<u32>>) {
    if w.len() != 256 {
        return;
    }
    let mut w_cap = 0usize;
    for q in &mut w {
        q.clear();
        if q.capacity() > 4096 {
            q.shrink_to(1024);
        }
        w_cap += q.capacity();
    }
    let d_cap: usize = dst.iter().map(|q| q.capacity()).sum();
    if dst.len() < 256 || w_cap > d_cap {
        *dst = w;
    }
}

#[inline]
fn return_buf_if<T>(pool: bool, dst: &mut Vec<T>, v: Vec<T>, max_cap: usize) {
    if pool {
        return_buf(dst, v, max_cap);
    }
}

#[inline]
fn return_waiting_if(
    pool: bool,
    dst: &mut Vec<std::collections::VecDeque<u32>>,
    w: Vec<std::collections::VecDeque<u32>>,
) {
    if pool {
        return_waiting(dst, w);
    }
}

thread_local! {
    static SUPPORT_SCRATCH: std::cell::RefCell<SupportScratch> = std::cell::RefCell::new(SupportScratch::new());
}

/// Releases retained `SUPPORT_SCRATCH` heap buffers back to `dlmalloc` on `Tier::Phone` so multi-MB collapse
/// scratch buffers never stay parked alongside `PACKS`, `Ground::kept`, and `SupportJob` (#544).
pub fn trim_phone_scratch() {
    if scratch_mem_bytes() <= 8192 {
        return;
    }
    let _ = SUPPORT_SCRATCH.try_with(|cell| {
        if let Ok(mut s) = cell.try_borrow_mut() {
            *s = SupportScratch::new();
        }
    });
}

/// Approximate heap footprint of the thread-local `SUPPORT_SCRATCH` buffers in bytes (#541).
pub fn scratch_mem_bytes() -> usize {
    SUPPORT_SCRATCH.with_borrow(|s| {
        s.cost_enc.capacity()
            + s.join.capacity()
            + s.load.capacity() * 4
            + s.torn.capacity()
            + (s.solid_bits.capacity()
                + s.ground_bits.capacity()
                + s.built_bits.capacity()
                + s.non_vert_built_bits.capacity()
                + s.non_ground_bits.capacity()
                + s.loose_bits.capacity()
                + s.standing_bits.capacity()
                + s.edge_bits.capacity()
                + s.seen_bits.capacity()
                + s.vert_prev.capacity())
                * 8
            + s.order.capacity() * 4
            + s.waiting.capacity() * std::mem::size_of::<std::collections::VecDeque<u32>>()
            + s.waiting.iter().map(|q| q.capacity() * 4).sum::<usize>()
            + s.stack.capacity() * 4
            + s.cells.capacity() * 4
            + s.levels.capacity() * std::mem::size_of::<(f64, f64, f64, [usize; 2], [usize; 2], f64)>()
            + s.feet.capacity() * std::mem::size_of::<([usize; 2], [usize; 2])>()
            + s.anchors.capacity() * 4
            + s.sub_out.capacity()
            + s.region_cells.capacity() * std::mem::size_of::<Kind>()
    })
}

/// Minimum `bears(material)` across all materials in `kinds.rs` (`GLASS => 3_000`).
/// A purely vertical column of built cells standing directly on ground with height `<= MIN_BEARS`
/// can never crush any cell beneath it and is guaranteed 100% supported.
const MIN_BEARS: usize = 3_000;

/// Bit-packed 3D occupancy and reachability grid: 64 X-cells per `u64` word, laid out as
/// `wx + words_x * (z + nz * y)` where `words_x = (nx + 63) / 64`.
///
/// Unused high bits in the final X-word (`wx == words_x - 1`) are always zero in `solid` and
/// `reached`, so bit-parallel X shifts never bleed across rows.
pub struct BitGrid {
    pub nx: usize,
    pub ny: usize,
    pub nz: usize,
    pub active_ny: usize,
    pub words_x: usize,
    pub layer_words: usize,
    pub solid: Vec<u64>,
    pub reached: Vec<u64>,
}

/// Propagates reached bits horizontally (`+X` and `-X`) across contiguous solid runs inside one
/// 64-bit X-word using a 6-step Kogge-Stone prefix fill masked by `s`.
#[inline]
fn spread_x_within_word(r: u64, s: u64) -> u64 {
    let mut left = r;
    let mut m = s;
    left |= (left << 1) & m;
    m &= m << 1;
    left |= (left << 2) & m;
    m &= m << 2;
    left |= (left << 4) & m;
    m &= m << 4;
    left |= (left << 8) & m;
    m &= m << 8;
    left |= (left << 16) & m;
    m &= m << 16;
    left |= (left << 32) & m;

    let mut right = left;
    let mut m = s;
    right |= (right >> 1) & m;
    m &= m >> 1;
    right |= (right >> 2) & m;
    m &= m >> 2;
    right |= (right >> 4) & m;
    m &= m >> 4;
    right |= (right >> 8) & m;
    m &= m >> 8;
    right |= (right >> 16) & m;
    m &= m >> 16;
    right |= (right >> 32) & m;
    right
}

/// Runs one Y-layer of 6-connected bit-parallel flood fill over `solid` / `reached` bit-words.
/// Uses cross-word X shifts `(w << 1) | (prev >> 63)` and `(w >> 1) | (next << 63)` plus direct
/// `u64` bitwise ORs along Y and Z. Returns `true` if any bit in `reached` changed.
fn bit_reach_layer_raw(
    solid: &[u64],
    reached: &mut [u64],
    ny: usize,
    nz: usize,
    words_x: usize,
    y: usize,
    forward: bool,
) -> bool {
    let layer_words = words_x * nz;
    if layer_words == 0 || y >= ny {
        return false;
    }
    let mut changed = false;
    let y_off = y * layer_words;
    let has_yn = y > 0;
    let has_yp = y + 1 < ny;
    if forward {
        for z in 0..nz {
            let z_off = y_off + z * words_x;
            let has_zn = z > 0;
            let has_zp = z + 1 < nz;
            for wx in 0..words_x {
                let idx = z_off + wx;
                let s = solid[idx];
                if s == 0 {
                    continue;
                }
                let old = reached[idx];
                if old == s {
                    continue;
                }
                let prev = if wx > 0 { reached[idx - 1] } else { 0 };
                let next = if wx + 1 < words_x { reached[idx + 1] } else { 0 };
                let mut r = old | ((old << 1) | (prev >> 63)) | ((old >> 1) | (next << 63));
                if has_yn {
                    r |= reached[idx - layer_words];
                }
                if has_yp {
                    r |= reached[idx + layer_words];
                }
                if has_zn {
                    r |= reached[idx - words_x];
                }
                if has_zp {
                    r |= reached[idx + words_x];
                }
                r &= s;
                if r != old {
                    if r != s {
                        r = spread_x_within_word(r, s);
                    }
                    reached[idx] = r;
                    changed = true;
                }
            }
        }
    } else {
        for z in (0..nz).rev() {
            let z_off = y_off + z * words_x;
            let has_zn = z > 0;
            let has_zp = z + 1 < nz;
            for wx in (0..words_x).rev() {
                let idx = z_off + wx;
                let s = solid[idx];
                if s == 0 {
                    continue;
                }
                let old = reached[idx];
                if old == s {
                    continue;
                }
                let prev = if wx > 0 { reached[idx - 1] } else { 0 };
                let next = if wx + 1 < words_x { reached[idx + 1] } else { 0 };
                let mut r = old | ((old << 1) | (prev >> 63)) | ((old >> 1) | (next << 63));
                if has_yn {
                    r |= reached[idx - layer_words];
                }
                if has_yp {
                    r |= reached[idx + layer_words];
                }
                if has_zn {
                    r |= reached[idx - words_x];
                }
                if has_zp {
                    r |= reached[idx + words_x];
                }
                r &= s;
                if r != old {
                    if r != s {
                        r = spread_x_within_word(r, s);
                    }
                    reached[idx] = r;
                    changed = true;
                }
            }
        }
    }
    changed
}

/// Mask of cells in X-word `wx` at `(y, z)` that touch any of the 6 outer faces of a `[nx, ny, nz]` box.
#[inline]
fn border_word_mask(nx: usize, ny: usize, nz: usize, y: usize, z: usize, wx: usize, words_x: usize) -> u64 {
    if y == 0 || y + 1 == ny || z == 0 || z + 1 == nz {
        return u64::MAX;
    }
    let mut mask = 0u64;
    if wx == 0 {
        mask |= 1u64;
    }
    if wx + 1 == words_x && nx > 0 {
        mask |= 1u64 << ((nx - 1) & 63);
    }
    mask
}

impl BitGrid {
    /// Allocates an empty `BitGrid` for dimensions `[nx, ny, nz]`.
    pub fn new(nx: usize, ny: usize, nz: usize) -> Self {
        let words_x = nx.div_ceil(64);
        let layer_words = words_x * nz;
        let total_words = layer_words * ny;
        BitGrid {
            nx,
            ny,
            nz,
            active_ny: 0,
            words_x,
            layer_words,
            solid: vec![0u64; total_words],
            reached: vec![0u64; total_words],
        }
    }

    /// Packs solid occupancy of `r` into 64-bit X-words (`reached` starts empty).
    pub fn from_region(r: &Region) -> Self {
        let [nx, ny, nz] = r.size;
        let mut grid = BitGrid::new(nx, ny, nz);
        let active_ny = active_layers(r);
        grid.active_ny = active_ny;
        let layer = nx * nz;
        for y in 0..active_ny {
            let y_off = y * layer;
            let yw_off = y * grid.layer_words;
            for z in 0..nz {
                let row = y_off + z * nx;
                let rw_off = yw_off + z * grid.words_x;
                for wx in 0..grid.words_x {
                    let x0 = wx << 6;
                    let x1 = (x0 + 64).min(nx);
                    let mut s_word = 0u64;
                    let mut x = x0;
                    while x + 4 <= x1 {
                        let (c0, c1, c2, c3) = (r.cells[row + x], r.cells[row + x + 1], r.cells[row + x + 2], r.cells[row + x + 3]);
                        if (c0 | c1 | c2 | c3) != 0 {
                            let base = x - x0;
                            if c0 != 0 { s_word |= 1u64 << base; }
                            if c1 != 0 { s_word |= 1u64 << (base + 1); }
                            if c2 != 0 { s_word |= 1u64 << (base + 2); }
                            if c3 != 0 { s_word |= 1u64 << (base + 3); }
                        }
                        x += 4;
                    }
                    while x < x1 {
                        if r.cells[row + x] != 0 {
                            s_word |= 1u64 << (x - x0);
                        }
                        x += 1;
                    }
                    grid.solid[rw_off + wx] = s_word;
                }
            }
        }
        grid
    }

    /// Single-pass pack of `solid` occupancy and `reached` ground/border seeds from `r`.
    pub fn from_region_grounded(r: &Region) -> Self {
        let [nx, ny, nz] = r.size;
        let mut grid = BitGrid::new(nx, ny, nz);
        let active_ny = active_layers(r);
        grid.active_ny = active_ny;
        let layer = nx * nz;
        for y in 0..active_ny {
            let y_edge = y == 0;
            let y_off = y * layer;
            let yw_off = y * grid.layer_words;
            for z in 0..nz {
                let yz_edge = y_edge || z == 0 || z + 1 == nz;
                let row = y_off + z * nx;
                let rw_off = yw_off + z * grid.words_x;
                for wx in 0..grid.words_x {
                    let x0 = wx << 6;
                    let x1 = (x0 + 64).min(nx);
                    let gb = if y > 0 { grid.reached[rw_off - grid.layer_words + wx] } else { 0 };
                    let mut s_word = 0u64;
                    let mut g_word = 0u64;
                    let mut x = x0;
                    while x + 4 <= x1 {
                        let (c0, c1, c2, c3) = (r.cells[row + x], r.cells[row + x + 1], r.cells[row + x + 2], r.cells[row + x + 3]);
                        if (c0 | c1 | c2 | c3) != 0 {
                            let base = x - x0;
                            for (dx, k) in [(0usize, c0), (1, c1), (2, c2), (3, c3)] {
                                if k != 0 {
                                    let bit = 1u64 << (base + dx);
                                    s_word |= bit;
                                    let xx = x + dx;
                                    if yz_edge || xx == 0 || xx + 1 == nx || (is_ground(k) && (gb & bit) != 0) {
                                        g_word |= bit;
                                    }
                                }
                            }
                        }
                        x += 4;
                    }
                    while x < x1 {
                        let k = r.cells[row + x];
                        if k != 0 {
                            let bit = 1u64 << (x - x0);
                            s_word |= bit;
                            if yz_edge || x == 0 || x + 1 == nx || (is_ground(k) && (gb & bit) != 0) {
                                g_word |= bit;
                            }
                        }
                        x += 1;
                    }
                    grid.solid[rw_off + wx] = s_word;
                    grid.reached[rw_off + wx] = g_word;
                }
            }
        }
        grid
    }

    /// Seeds `reached` with all solid border cells (`y == 0`, `x == 0`, `x == nx - 1`, `z == 0`,
    /// `z == nz - 1`) and vertical ground columns resting on them.
    pub fn seed_ground_and_borders(&mut self, r: &Region) {
        let [nx, ny, nz] = r.size;
        debug_assert_eq!((nx, ny, nz), (self.nx, self.ny, self.nz));
        let active_ny = if self.active_ny > 0 { self.active_ny } else { active_layers(r) };
        self.active_ny = active_ny;
        let layer = nx * nz;
        self.reached[..active_ny * self.layer_words].fill(0);
        for y in 0..active_ny {
            let y_edge = y == 0;
            let y_off = y * layer;
            let yw_off = y * self.layer_words;
            for z in 0..nz {
                let yz_edge = y_edge || z == 0 || z + 1 == nz;
                let row = y_off + z * nx;
                let rw_off = yw_off + z * self.words_x;
                for wx in 0..self.words_x {
                    let s_word = self.solid[rw_off + wx];
                    if s_word == 0 {
                        continue;
                    }
                    if yz_edge {
                        self.reached[rw_off + wx] = s_word;
                        continue;
                    }
                    let x0 = wx << 6;
                    let gb = if y > 0 { self.reached[rw_off - self.layer_words + wx] } else { 0 };
                    let mut g_word = 0u64;
                    if wx == 0 && (s_word & 1) != 0 {
                        g_word |= 1;
                    }
                    if wx + 1 == self.words_x && nx > 0 {
                        let last = 1u64 << ((nx - 1) & 63);
                        if (s_word & last) != 0 {
                            g_word |= last;
                        }
                    }
                    let mut cand = s_word & gb & !g_word;
                    while cand != 0 {
                        let bit = cand.trailing_zeros() as usize;
                        cand &= cand - 1;
                        if is_ground(r.cells[row + x0 + bit]) {
                            g_word |= 1u64 << bit;
                        }
                    }
                    self.reached[rw_off + wx] = g_word;
                }
            }
        }
    }

    #[inline]
    pub fn word_index(&self, x: usize, y: usize, z: usize) -> (usize, u64) {
        (y * self.layer_words + z * self.words_x + (x >> 6), 1u64 << (x & 63))
    }

    #[inline]
    pub fn is_solid(&self, x: usize, y: usize, z: usize) -> bool {
        let (idx, bit) = self.word_index(x, y, z);
        (self.solid[idx] & bit) != 0
    }

    #[inline]
    pub fn is_reached(&self, x: usize, y: usize, z: usize) -> bool {
        let (idx, bit) = self.word_index(x, y, z);
        (self.reached[idx] & bit) != 0
    }

    #[inline]
    pub fn set_solid(&mut self, x: usize, y: usize, z: usize) {
        let (idx, bit) = self.word_index(x, y, z);
        self.solid[idx] |= bit;
        if y + 1 > self.active_ny {
            self.active_ny = y + 1;
        }
    }

    #[inline]
    pub fn set_reached(&mut self, x: usize, y: usize, z: usize) {
        let (idx, bit) = self.word_index(x, y, z);
        self.reached[idx] |= bit & self.solid[idx];
    }

    pub fn solid_count(&self) -> usize {
        let end = self.active_ny * self.layer_words;
        self.solid[..end].iter().map(|w| w.count_ones() as usize).sum()
    }

    pub fn reached_count(&self) -> usize {
        let end = self.active_ny * self.layer_words;
        self.reached[..end].iter().map(|w| w.count_ones() as usize).sum()
    }

    /// One bidirectional (forward + backward) 6-connected bit-parallel flood-fill pass.
    /// Returns `true` if any bit in `reached` was newly set.
    pub fn bit_reach_pass(&mut self) -> bool {
        let ny = self.active_ny;
        if ny == 0 || self.solid.is_empty() {
            return false;
        }
        let mut changed = false;
        for y in 0..ny {
            changed |= bit_reach_layer_raw(&self.solid, &mut self.reached, ny, self.nz, self.words_x, y, true);
        }
        for y in (0..ny).rev() {
            changed |= bit_reach_layer_raw(&self.solid, &mut self.reached, ny, self.nz, self.words_x, y, false);
        }
        changed
    }

    /// Runs `bit_reach_pass` to convergence and returns the number of passes performed.
    pub fn flood_fill(&mut self) -> usize {
        let mut passes = 0;
        while self.bit_reach_pass() {
            passes += 1;
        }
        passes
    }
}

/// Packs one `(y, z)` row of `cells` into `solid`, `ground`, `built`, `non_vert_built`, and optional
/// `non_ground` 64-bit X-words while updating rolling vertical-column support `v_prev`.
#[inline]
#[allow(clippy::too_many_arguments)]
fn pack_row_bits(
    cells_row: &[Kind],
    nx: usize,
    yz_edge: bool,
    g_below: Option<&[u64]>,
    v_prev: &mut [u64],
    solid_out: &mut [u64],
    ground_out: &mut [u64],
    built_out: &mut [u64],
    non_vert_built_out: &mut [u64],
    mut non_ground_out: Option<&mut [u64]>,
) -> (bool, bool, usize) {
    let words_x = solid_out.len();
    let mut any_built = false;
    let mut all_vert = true;
    let mut built_count = 0usize;
    for wx in 0..words_x {
        let x0 = wx << 6;
        let x1 = (x0 + 64).min(nx);
        let gb = g_below.map_or(0, |row| row[wx]);
        let mut s_word = 0u64;
        let mut g_word = 0u64;
        let mut ng_word = 0u64;
        let mut x = x0;
        while x + 4 <= x1 {
            let c0 = cells_row[x];
            let c1 = cells_row[x + 1];
            let c2 = cells_row[x + 2];
            let c3 = cells_row[x + 3];
            if (c0 | c1 | c2 | c3) != 0 {
                let base = x - x0;
                for (dx, k) in [(0usize, c0), (1, c1), (2, c2), (3, c3)] {
                    if k != 0 {
                        let bit = 1u64 << (base + dx);
                        s_word |= bit;
                        let is_g = is_ground(k);
                        if !is_g {
                            ng_word |= bit;
                        }
                        let xx = x + dx;
                        if yz_edge || xx == 0 || xx + 1 == nx || (is_g && (gb & bit) != 0) {
                            g_word |= bit;
                        }
                    }
                }
            }
            x += 4;
        }
        while x < x1 {
            let k = cells_row[x];
            if k != 0 {
                let bit = 1u64 << (x - x0);
                s_word |= bit;
                let is_g = is_ground(k);
                if !is_g {
                    ng_word |= bit;
                }
                if yz_edge || x == 0 || x + 1 == nx || (is_g && (gb & bit) != 0) {
                    g_word |= bit;
                }
            }
            x += 1;
        }
        let b_word = s_word & !g_word;
        let v_word = g_word | (s_word & v_prev[wx]);
        v_prev[wx] = v_word;
        solid_out[wx] = s_word;
        ground_out[wx] = g_word;
        built_out[wx] = b_word;
        non_vert_built_out[wx] = b_word & !v_word;
        if let Some(ng) = non_ground_out.as_deref_mut() {
            ng[wx] = ng_word;
        }
        if b_word != 0 {
            any_built = true;
            built_count += b_word.count_ones() as usize;
        }
        if v_word != s_word {
            all_vert = false;
        }
    }
    (any_built, all_vert, built_count)
}

#[inline]
fn holder_of(i: usize, how: u8, nx: usize, layer: usize) -> usize {
    match how & 127 {
        RESTS => i - layer,
        3 => i - 1,
        4 => i + 1,
        5 => i - nx,
        6 => i + nx,
        HANGS => i + layer,
        _ => i,
    }
}

/// Computes the 6-neighbor frontier mask of `ground_bits` words touching `built_bits` at word `idx`.
#[inline]
fn frontier_seed_mask(
    ground_bits: &[u64],
    built_bits: &[u64],
    active_ny: usize,
    nz: usize,
    words_x: usize,
    layer_words: usize,
    y: usize,
    z: usize,
    wx: usize,
    idx: usize,
) -> u64 {
    let g = ground_bits[idx];
    if g == 0 {
        return 0;
    }
    let b = built_bits[idx];
    let b_prev = if wx > 0 { built_bits[idx - 1] } else { 0 };
    let b_next = if wx + 1 < words_x { built_bits[idx + 1] } else { 0 };
    let mut adj = ((b << 1) | (b_prev >> 63)) | ((b >> 1) | (b_next << 63));
    if y + 1 < active_ny {
        adj |= built_bits[idx + layer_words];
    }
    if y > 0 {
        adj |= built_bits[idx - layer_words];
    }
    if z > 0 {
        adj |= built_bits[idx - words_x];
    }
    if z + 1 < nz {
        adj |= built_bits[idx + words_x];
    }
    g & adj
}

#[inline]
fn has_nonzero_kind(slice: &[Kind]) -> bool {
    let mut chunks = slice.chunks_exact(4);
    for c in &mut chunks {
        if (c[0] | c[1] | c[2] | c[3]) != 0 {
            return true;
        }
    }
    chunks.remainder().iter().any(|&k| k != 0)
}

/// Highest `y + 1` in `r` that contains any non-air cell: empty sky layers above it need never be scanned.
#[inline]
fn active_layers(r: &Region) -> usize {
    let layer = r.size[0] * r.size[2];
    if layer == 0 {
        return 0;
    }
    let mut top = r.size[1];
    while top > 0 {
        if has_nonzero_kind(&r.cells[(top - 1) * layer..top * layer]) {
            break;
        }
        top -= 1;
    }
    top
}

#[inline]
fn pack_xyz(x: usize, y: usize, z: usize) -> u32 {
    (x as u32) | ((z as u32) << 10) | ((y as u32) << 20)
}

#[inline]
fn unpack_xyz(q: u32) -> (usize, usize, usize) {
    ((q & 1023) as usize, (q >> 20) as usize, ((q >> 10) & 1023) as usize)
}

/// Which solid cells of a region the ground does not hold: one true a cell.
///
/// The ground is reached for outwards, cheapest way first, and each cell is joined to the one it was reached from.
/// Then every join is asked what it carries. One that carries too much tears (or, for a cell resting on another,
/// crushes it), and the whole is asked again without it: the load may go another way, and tear that in turn, which
/// is how a thing gives way bit by bit. When nothing more tears, what the ground no longer reaches is loose.
pub fn loose(r: &Region) -> Vec<bool> {
    if AGAIN == 0 && r.size[0] <= 1024 && r.size[1] <= 4096 && r.size[2] <= 1024 {
        let [nx, _, nz] = r.size;
        let layer = nx * nz;
        let words_x = nx.div_ceil(64);
        let layer_words = words_x * nz;
        let mut out = vec![false; r.cells.len()];
        let mut full = false;
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            let (active_ny, any_loose) = loose_bits_pruned(r, s);
            full = active_ny == FULL;
            if any_loose {
                let loose_bits = &s.loose_bits[..active_ny * layer_words];
                for y in 0..active_ny {
                    let y_off = y * layer;
                    let yw_off = y * layer_words;
                    for z in 0..nz {
                        let row = y_off + z * nx;
                        let rw = yw_off + z * words_x;
                        for wx in 0..words_x {
                            let mut w = loose_bits[rw + wx];
                            while w != 0 {
                                let bit = w.trailing_zeros() as usize;
                                w &= w - 1;
                                out[row + (wx << 6) + bit] = true;
                            }
                        }
                    }
                }
            }
        });
        if !full {
            return out;
        }
    }
    loose_inner(r, None, false).0
}

/// Fast vertical-column-pruned support solver for fine regions (`blocks = None`, `AGAIN = 0`).
///
/// Packs `solid_bits`, `ground_bits`, `built_bits`, `non_vert_built_bits`, and `non_ground_bits` in one pass,
/// then runs Dijkstra, load accumulation, and tearing ONLY inside the tight padded bounding box of
/// `non_vert_built_bits` (typically 2-8% of a 160x224x160 box on a building blast) plus an exact downward
/// column bearing check on any vertical `V` column that receives overhanging load.
/// Writes the resulting bit-packed loose mask into `s.loose_bits[..active_ny * layer_words]`.
/// Returns `(active_ny, any_loose)`.
/// What `loose_bits_pruned` answers when the region is to be asked of the full solver (`loose_inner`) instead.
const FULL: usize = usize::MAX;

fn loose_bits_pruned(r: &Region, s: &mut SupportScratch) -> (usize, bool) {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    if active_n == 0 {
        return (0, false);
    }
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * active_ny;
    debug_assert!(nx <= 1024 && ny <= 4096 && nz <= 1024);

    if s.solid_bits.len() < total_words { s.solid_bits.resize(total_words, 0); }
    if s.ground_bits.len() < total_words { s.ground_bits.resize(total_words, 0); }
    if s.built_bits.len() < total_words { s.built_bits.resize(total_words, 0); }
    if s.non_vert_built_bits.len() < total_words { s.non_vert_built_bits.resize(total_words, 0); }
    if s.non_ground_bits.len() < total_words { s.non_ground_bits.resize(total_words, 0); }
    if s.loose_bits.len() < total_words { s.loose_bits.resize(total_words, 0); }
    if s.vert_prev.len() < layer_words { s.vert_prev.resize(layer_words, 0); }

    let solid_bits = &mut s.solid_bits[..total_words];
    let ground_bits = &mut s.ground_bits[..total_words];
    let built_bits = &mut s.built_bits[..total_words];
    let non_vert_built_bits = &mut s.non_vert_built_bits[..total_words];
    let non_ground_bits = &mut s.non_ground_bits[..total_words];
    let loose_bits = &mut s.loose_bits[..total_words];
    let vert_prev = &mut s.vert_prev[..layer_words];
    loose_bits.fill(0);
    let cells = &r.cells[..active_n];

    let mut any_built = false;
    let mut all_vert_supported = true;
    let mut nv_count = 0usize;
    let (mut nx0, mut nx1) = (nx, 0usize);
    let (mut ny0, mut ny1) = (active_ny, 0usize);
    let (mut nz0, mut nz1) = (nz, 0usize);

    for y in 0..active_ny {
        let y_edge = y == 0;
        let y_off = y * layer;
        let yw_off = y * layer_words;
        if y == 0 {
            for z in 0..nz {
                let row = y_off + z * nx;
                let rw = z * words_x;
                let (ab, av, _) = pack_row_bits(
                    &cells[row..row + nx],
                    nx,
                    true,
                    None,
                    &mut vert_prev[rw..rw + words_x],
                    &mut solid_bits[rw..rw + words_x],
                    &mut ground_bits[rw..rw + words_x],
                    &mut built_bits[rw..rw + words_x],
                    &mut non_vert_built_bits[rw..rw + words_x],
                    Some(&mut non_ground_bits[rw..rw + words_x]),
                );
                any_built |= ab;
                all_vert_supported &= av;
            }
        } else {
            let (prev_g, cur_g) = ground_bits.split_at_mut(yw_off);
            let prev_layer_g = &prev_g[yw_off - layer_words..];
            for z in 0..nz {
                let yz_edge = y_edge || z == 0 || z + 1 == nz;
                let row = y_off + z * nx;
                let rw = z * words_x;
                let w_off = yw_off + rw;
                let (ab, av, _) = pack_row_bits(
                    &cells[row..row + nx],
                    nx,
                    yz_edge,
                    Some(&prev_layer_g[rw..rw + words_x]),
                    &mut vert_prev[rw..rw + words_x],
                    &mut solid_bits[w_off..w_off + words_x],
                    &mut cur_g[rw..rw + words_x],
                    &mut built_bits[w_off..w_off + words_x],
                    &mut non_vert_built_bits[w_off..w_off + words_x],
                    Some(&mut non_ground_bits[w_off..w_off + words_x]),
                );
                any_built |= ab;
                all_vert_supported &= av;
                if !av {
                    for wx in 0..words_x {
                        let nv = non_vert_built_bits[w_off + wx];
                        if nv != 0 {
                            nv_count += nv.count_ones() as usize;
                            ny0 = ny0.min(y);
                            ny1 = ny1.max(y + 1);
                            nz0 = nz0.min(z);
                            nz1 = nz1.max(z + 1);
                            let lo_x = (wx << 6) + nv.trailing_zeros() as usize;
                            let hi_x = (wx << 6) + 64 - nv.leading_zeros() as usize;
                            nx0 = nx0.min(lo_x);
                            nx1 = nx1.max(hi_x);
                        }
                    }
                }
            }
        }
    }

    // Fast-path 1: nothing built, or every built cell stands vertically on ground within `MIN_BEARS`.
    if !any_built || (all_vert_supported && active_ny <= MIN_BEARS) {
        return (active_ny, false);
    }
    // A region taller than the least any stuff bears: the pruned path bears only the columns its leaning cells load,
    // so a column that crushes itself under its own weight is the full solver's to ask. (Answered here as held, a
    // 320 m glass column stood, with or without a brick beside it, #332.) Every region of a city box is far lower.
    if nv_count == 0 || active_ny > MIN_BEARS {
        return (FULL, false);
    }

    let sx0 = nx0.saturating_sub(1);
    let sx1 = (nx1 + 1).min(nx);
    let sy0 = ny0.saturating_sub(1);
    let sy1 = (ny1 + 1).min(active_ny);
    let sz0 = nz0.saturating_sub(1);
    let sz1 = (nz1 + 1).min(nz);
    let snx = sx1 - sx0;
    let sny = sy1 - sy0;
    let snz = sz1 - sz0;
    let slayer = snx * snz;
    let sub_n = slayer * sny;

    #[inline]
    fn grow_zeroed<T: Copy>(v: &mut Vec<T>, len: usize, zero: T) {
        if v.len() < len {
            if v.capacity() >= len {
                v.resize(len, zero);
            } else {
                *v = Vec::new();
                *v = vec![zero; len];
            }
        }
    }
    grow_zeroed(&mut s.cost_enc, sub_n, 0);
    grow_zeroed(&mut s.join, sub_n, NONE);
    grow_zeroed(&mut s.load, sub_n, 0);
    grow_zeroed(&mut s.sub_out, sub_n, 0);

    let cost_enc = &mut s.cost_enc[..sub_n];
    let join = &mut s.join[..sub_n];
    let load = &mut s.load[..sub_n];
    let sub_out = &mut s.sub_out[..sub_n];
    let order = &mut s.order;
    let anchors = &mut s.anchors;
    let waiting = &mut s.waiting;
    if waiting.len() < 256 {
        waiting.resize_with(256, std::collections::VecDeque::new);
    }
    order.clear();
    anchors.clear();
    for q in waiting.iter_mut() {
        q.clear();
    }

    let ground_bits: &[u64] = &*ground_bits;
    let built_bits: &[u64] = &*built_bits;
    let non_vert_built_bits: &[u64] = &*non_vert_built_bits;

    let to_sub = |x: usize, y: usize, z: usize| -> usize {
        (x - sx0) + snx * ((z - sz0) + snz * (y - sy0))
    };

    // Seed cost-0 boundary anchors in two passes:
    // Pass 0: `ground_bits` (G) anchors FIRST, matching `loose_inner`/`SupportJob` FIFO order so box-edge walls
    // attach to `GROUND` rather than dumping overhanging load onto an interior vertical wood column.
    // Pass 1: vertically-supported built (`V = built & !non_vert_built`) anchors SECOND.
    let wx_lo = sx0 >> 6;
    let wx_hi = (sx1 - 1) >> 6;
    for pass in 0..2u8 {
        for y in sy0..sy1 {
            let y_off = y * layer;
            let yw_off = y * layer_words;
            for z in sz0..sz1 {
                let row = y_off + z * nx;
                let rw_off = yw_off + z * words_x;
                for wx in wx_lo..=wx_hi {
                    let idx = rw_off + wx;
                    let vg = if pass == 0 {
                        ground_bits[idx]
                    } else {
                        built_bits[idx] & !non_vert_built_bits[idx]
                    };
                    if vg == 0 {
                        continue;
                    }
                    let nv = non_vert_built_bits[idx];
                    let nv_prev = if wx > 0 { non_vert_built_bits[idx - 1] } else { 0 };
                    let nv_next = if wx + 1 < words_x { non_vert_built_bits[idx + 1] } else { 0 };
                    let mut adj = ((nv << 1) | (nv_prev >> 63)) | ((nv >> 1) | (nv_next << 63));
                    if y > 0 {
                        adj |= non_vert_built_bits[idx - layer_words];
                    }
                    if z > 0 {
                        adj |= non_vert_built_bits[idx - words_x];
                    }
                    if z + 1 < nz {
                        adj |= non_vert_built_bits[idx + words_x];
                    }
                    let mut seeds = vg & adj;
                    if seeds == 0 {
                        continue;
                    }
                    let x_base = wx << 6;
                    if x_base < sx0 {
                        seeds &= !((1u64 << (sx0 - x_base)) - 1);
                    }
                    if x_base + 64 > sx1 {
                        let keep = sx1 - x_base;
                        if keep < 64 {
                            seeds &= (1u64 << keep) - 1;
                        }
                    }
                    while seeds != 0 {
                        let bit = seeds.trailing_zeros() as usize;
                        seeds &= seeds - 1;
                        let x = x_base + bit;
                        let fi = row + x;
                        let si = to_sub(x, y, z);
                        cost_enc[si] = 1; // cost 0
                        join[si] = GROUND | 128;
                        anchors.push(pack_xyz(x, y, z));

                        let src_kind = cells[fi];
                        if rubble(src_kind) {
                            continue;
                        }
                        let src_leaves = material(src_kind) == LEAVES;
                        let mut seed_n = |nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8| {
                            let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                            if (non_vert_built_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                                return;
                            }
                            let fj = nx_c + nx * (nz_c + nz * ny_c);
                            let kind = cells[fj];
                            if rubble(kind) || (material(kind) == LEAVES) != src_leaves {
                                return;
                            }
                            if more > spans(material(kind)) as usize {
                                return;
                            }
                            let sj = to_sub(nx_c, ny_c, nz_c);
                            if more >= cost_enc[sj].wrapping_sub(1) as usize {
                                return;
                            }
                            cost_enc[sj] = (more + 1) as u8;
                            join[sj] = how;
                            waiting[more].push_back(pack_xyz(nx_c, ny_c, nz_c));
                        };
                        if x > nx0 { seed_n(x - 1, y, z, 1, LEANS + 1) }
                        if x + 1 < nx1 { seed_n(x + 1, y, z, 1, LEANS) }
                        if z > nz0 { seed_n(x, y, z - 1, 1, LEANS + 3) }
                        if z + 1 < nz1 { seed_n(x, y, z + 1, 1, LEANS + 2) }
                        if y > ny0 { seed_n(x, y - 1, z, 2, HANGS) }
                    }
                }
            }
        }
    }

    // Fast-path 2: no cell in N touches any vertically-supported or ground cell at all.
    if anchors.is_empty() {
        loose_bits.copy_from_slice(non_vert_built_bits);
        return (active_ny, true);
    }

    if order.capacity() < nv_count {
        *order = Vec::new();
        order.reserve_exact(nv_count);
    }

    for c in 1..255usize {
        if waiting[c].is_empty() {
            continue;
        }
        let mut at_cost = std::mem::take(&mut waiting[c]);
        let c_enc = (c + 1) as u8;
        while let Some(raw) = at_cost.pop_front() {
            let (x, y, z) = unpack_xyz(raw);
            let si = to_sub(x, y, z);
            if cost_enc[si] != c_enc || join[si] & 128 != 0 {
                continue;
            }
            join[si] |= 128;
            order.push(raw);
            let fi = x + nx * (z + nz * y);
            let src_kind = cells[fi];
            let src_rubble = rubble(src_kind);
            let src_leaves = material(src_kind) == LEAVES;
            let mut reach = |nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8, list: &mut std::collections::VecDeque<u32>, waiting: &mut Vec<std::collections::VecDeque<u32>>| {
                let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                if (non_vert_built_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                    return;
                }
                let fj = nx_c + nx * (nz_c + nz * ny_c);
                let kind = cells[fj];
                let to = c + more;
                let sj = to_sub(nx_c, ny_c, nz_c);
                if to >= cost_enc[sj].wrapping_sub(1) as usize || to > spans(material(kind)) as usize {
                    return;
                }
                if more != 0 && (rubble(kind) || src_rubble) {
                    return;
                }
                if more != 0 && (material(kind) == LEAVES) != src_leaves {
                    return;
                }
                cost_enc[sj] = (to + 1) as u8;
                join[sj] = how;
                let entry = pack_xyz(nx_c, ny_c, nz_c);
                if more == 0 { list.push_back(entry) } else { waiting[to].push_back(entry) }
            };
            if y + 1 < ny1 { reach(x, y + 1, z, 0, RESTS, &mut at_cost, waiting) }
            if x > nx0 { reach(x - 1, y, z, 1, LEANS + 1, &mut at_cost, waiting) }
            if x + 1 < nx1 { reach(x + 1, y, z, 1, LEANS, &mut at_cost, waiting) }
            if z > nz0 { reach(x, y, z - 1, 1, LEANS + 3, &mut at_cost, waiting) }
            if z + 1 < nz1 { reach(x, y, z + 1, 1, LEANS + 2, &mut at_cost, waiting) }
            if y > ny0 { reach(x, y - 1, z, 2, HANGS, &mut at_cost, waiting) }
        }
        at_cost.clear();
        if at_cost.capacity() > 131_072 {
            at_cost = std::collections::VecDeque::new();
        }
        waiting[c] = at_cost;
    }

    // Reverse-order load accumulation across reached N cells into their holders (including V U G boundary anchors).
    for &raw in order.iter().rev() {
        let (x, y, z) = unpack_xyz(raw);
        let si = to_sub(x, y, z);
        load[si] += 1;
        let how = join[si] & 127;
        let sh = holder_of(si, how, snx, slayer);
        load[sh] += load[si];
    }

    // Exact downward bearing check on any vertical V column that took extra load from leaning/hanging N cells.
    let mut any_loose = false;
    let mut loaded_cols: Vec<u32> = Vec::new();
    for &raw in anchors.iter() {
        let (x, y, z) = unpack_xyz(raw);
        let si = to_sub(x, y, z);
        if load[si] > 0 {
            let bw = y * layer_words + z * words_x + (x >> 6);
            if (built_bits[bw] & (1u64 << (x & 63))) != 0 {
                loaded_cols.push((x as u32) | ((z as u32) << 16));
            }
        }
    }
    if !loaded_cols.is_empty() {
        loaded_cols.sort_unstable();
        loaded_cols.dedup();
        for col in loaded_cols {
            let x = (col & 0xFFFF) as usize;
            let z = (col >> 16) as usize;
            let wx = x >> 6;
            let bit = 1u64 << (x & 63);
            let mut in_v = false;
            let mut run_top = 0usize;
            let mut running_load = 0u32;
            let mut tear_y: Option<usize> = None;
            for y in (0..active_ny).rev() {
                let bw = y * layer_words + z * words_x + wx;
                let is_v = ((built_bits[bw] & !non_vert_built_bits[bw]) & bit) != 0;
                if is_v {
                    if !in_v {
                        in_v = true;
                        run_top = y;
                        running_load = 0;
                        tear_y = None;
                    }
                    running_load += 1;
                    if x >= sx0 && x < sx1 && y >= sy0 && y < sy1 && z >= sz0 && z < sz1 {
                        let si = to_sub(x, y, z);
                        if join[si] == (GROUND | 128) {
                            running_load += load[si];
                        }
                    }
                    let fi = x + nx * (z + nz * y);
                    let below = cells[fi - layer];
                    if running_load > bears(material(below)) {
                        tear_y = Some(y);
                    }
                } else if in_v {
                    if let Some(ty) = tear_y {
                        any_loose = true;
                        for cy in ty..=run_top {
                            loose_bits[cy * layer_words + z * words_x + wx] |= bit;
                            if x >= sx0 && x < sx1 && cy >= sy0 && cy < sy1 && z >= sz0 && z < sz1 {
                                let si = to_sub(x, cy, z);
                                if join[si] == (GROUND | 128) {
                                    sub_out[si] = 1;
                                }
                            }
                        }
                    }
                    in_v = false;
                }
            }
        }
    }

    // Forward-order tear check across reached N cells.
    for &raw in order.iter() {
        let (x, y, z) = unpack_xyz(raw);
        let si = to_sub(x, y, z);
        let fi = x + nx * (z + nz * y);
        let how = join[si] & 127;
        let sh = holder_of(si, how, snx, slayer);
        let fh = holder_of(fi, how, nx, layer);
        let over = if how == RESTS {
            load[si] > bears(material(cells[fh]))
        } else {
            load[si] > join_carries(material(cells[fi]), material(cells[fh]))
        };
        if sub_out[sh] != 0 || over {
            sub_out[si] = 1;
            loose_bits[y * layer_words + z * words_x + (x >> 6)] |= 1u64 << (x & 63);
            any_loose = true;
        }
    }

    // Unreached N cells are loose too.
    let nwx_lo = nx0 >> 6;
    let nwx_hi = (nx1 - 1) >> 6;
    for y in ny0..ny1 {
        let yw_off = y * layer_words;
        for z in nz0..nz1 {
            let rw_off = yw_off + z * words_x;
            for wx in nwx_lo..=nwx_hi {
                let idx = rw_off + wx;
                let mut b = non_vert_built_bits[idx];
                if b == 0 {
                    continue;
                }
                let x_base = wx << 6;
                let mut add_mask = 0u64;
                while b != 0 {
                    let bit = b.trailing_zeros() as usize;
                    b &= b - 1;
                    let x = x_base + bit;
                    if cost_enc[to_sub(x, y, z)] == 0 {
                        add_mask |= 1u64 << bit;
                    }
                }
                if add_mask != 0 {
                    loose_bits[idx] |= add_mask;
                    any_loose = true;
                }
            }
        }
    }

    // Sparse reset so the next call skips zeroing megabytes of scratch arrays.
    for &raw in order.iter().chain(anchors.iter()) {
        let (x, y, z) = unpack_xyz(raw);
        let si = to_sub(x, y, z);
        cost_enc[si] = 0;
        join[si] = NONE;
        load[si] = 0;
        sub_out[si] = 0;
    }

    // Trim oversized scratch allocations so peak WASM memory drops back down after huge blasts
    // while avoiding per-blast reallocation churn on normal building blasts.
    const SCRATCH_TRIM: usize = 2_500_000;
    if s.cost_enc.len() > SCRATCH_TRIM { s.cost_enc = Vec::new(); }
    if s.join.len() > SCRATCH_TRIM { s.join = Vec::new(); }
    if s.load.len() > SCRATCH_TRIM { s.load = Vec::new(); }
    if s.sub_out.len() > SCRATCH_TRIM { s.sub_out = Vec::new(); }
    if s.order.capacity() > SCRATCH_TRIM { s.order = Vec::new(); }

    (active_ny, any_loose)
}

/// A box of the world taken coarsely: each cell of `region` stands for a block of cells `by` a side, and is of the
/// strongest stuff in it; `count` is how many cells of the block are built. The same rule is asked of it (`loose_how`),
/// with a step sideways costing `by` and each block weighing and carrying by its cells: so a thing can be asked about
/// over a box far wider than could be gathered and searched cell by cell.
pub struct Blocks {
    pub region: Region,
    pub count: Vec<u8>,
    pub by: usize,
}

impl Blocks {
    pub fn of(r: &Region, by: usize) -> Blocks {
        let size = [r.size[0] / by, r.size[1] / by, r.size[2] / by];
        let mut region = Region::new(r.low, size);
        let mut count = vec![0u8; region.cells.len()];
        for y in 0..size[1] * by {
            for z in 0..size[2] * by {
                let (row, to) = (r.at(0, y, z), region.at(0, y / by, z / by));
                for x in 0..size[0] * by {
                    let k = r.cells[row + x];
                    if k == 0 {
                        continue;
                    }
                    let b = to + x / by;
                    if region.cells[b] == 0 || rank(k) > rank(region.cells[b]) {
                        region.cells[b] = k;
                    }
                    // Held at 255: a block 7 or more cells across has more cells than a `u8` counts (#332).
                    count[b] = count[b].saturating_add(!is_ground(k) as u8);
                }
            }
        }
        Blocks { region, count, by }
    }
}

/// How well a stuff carries, for picking what a block is of: the ground least, then rubble, then leaves (a crown that
/// brushes a wall must not make the wall's block one that joins only to leaves), then by how far it spans.
pub(crate) fn rank(k: Kind) -> u32 {
    if is_ground(k) { 0 } else if rubble(k) { 1 } else if material(k) == LEAVES { 2 } else { 3 + spans(material(k)) as u32 }
}

/// As `loose`, and with it how each cell was joined to what holds it and what reaching it cost: for counting.
/// With `blocks`, the region's cells are blocks (see `Blocks`).
#[cfg(test)]
pub(crate) fn loose_how(r: &Region, blocks: Option<(&[u8], usize)>) -> (Vec<bool>, Vec<u8>, Vec<u8>) {
    loose_inner(r, blocks, true)
}

fn loose_inner(r: &Region, blocks: Option<(&[u8], usize)>, need_meta: bool) -> (Vec<bool>, Vec<u8>, Vec<u8>) {
    let by = blocks.map_or(1, |b| b.1);
    // How many cells a block is, and how many cells' worth of joins a face of it has.
    let cells_of = |i: usize| blocks.map_or(1, |b| (b.0[i] as u32).max(1));
    let face = |i: usize| blocks.map_or(1, |b| (b.0[i] as u32 / b.1 as u32).max(1));
    let [nx, ny, nz] = r.size;
    let (n, layer) = (r.cells.len(), nx * nz);
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    let mut out = vec![false; n];
    if active_n == 0 {
        return if need_meta { (out, vec![NONE; n], vec![UNREACHED; n]) } else { (out, Vec::new(), Vec::new()) };
    }
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * active_ny;
    let pack = nx <= 1024 && ny <= 4096 && nz <= 1024;

    SUPPORT_SCRATCH.with_borrow_mut(|s| {
        if s.solid_bits.len() < total_words { s.solid_bits.resize(total_words, 0); }
        if s.ground_bits.len() < total_words { s.ground_bits.resize(total_words, 0); }
        if s.built_bits.len() < total_words { s.built_bits.resize(total_words, 0); }
        if s.non_vert_built_bits.len() < total_words { s.non_vert_built_bits.resize(total_words, 0); }
        if s.vert_prev.len() < layer_words { s.vert_prev.resize(layer_words, 0); }

        let solid_bits = &mut s.solid_bits[..total_words];
        let ground_bits = &mut s.ground_bits[..total_words];
        let built_bits = &mut s.built_bits[..total_words];
        let non_vert_built_bits = &mut s.non_vert_built_bits[..total_words];
        let vert_prev = &mut s.vert_prev[..layer_words];
        let cells = &r.cells[..active_n];

        // Single pass packs solid, ground (borders + vertical ground columns), built, and non-vertically-supported
        // built bitsets, and checks whether every solid cell rests vertically on ground (trivially anchored fast-path).
        let mut any_built = false;
        let mut all_vert_supported = true;
        let mut built_count = 0usize;
        for y in 0..active_ny {
            let y_edge = y == 0;
            let y_off = y * layer;
            let yw_off = y * layer_words;
            if y == 0 {
                for z in 0..nz {
                    let yz_edge = true;
                    let row = y_off + z * nx;
                    let rw = z * words_x;
                    let (ab, av, bc) = pack_row_bits(
                        &cells[row..row + nx],
                        nx,
                        yz_edge,
                        None,
                        &mut vert_prev[rw..rw + words_x],
                        &mut solid_bits[rw..rw + words_x],
                        &mut ground_bits[rw..rw + words_x],
                        &mut built_bits[rw..rw + words_x],
                        &mut non_vert_built_bits[rw..rw + words_x],
                        None,
                    );
                    any_built |= ab;
                    all_vert_supported &= av;
                    built_count += bc;
                }
            } else {
                let (prev_g, cur_g) = ground_bits.split_at_mut(yw_off);
                let prev_layer_g = &prev_g[yw_off - layer_words..];
                for z in 0..nz {
                    let yz_edge = y_edge || z == 0 || z + 1 == nz;
                    let row = y_off + z * nx;
                    let rw = z * words_x;
                    let w_off = yw_off + rw;
                    let (ab, av, bc) = pack_row_bits(
                        &cells[row..row + nx],
                        nx,
                        yz_edge,
                        Some(&prev_layer_g[rw..rw + words_x]),
                        &mut vert_prev[rw..rw + words_x],
                        &mut solid_bits[w_off..w_off + words_x],
                        &mut cur_g[rw..rw + words_x],
                        &mut built_bits[w_off..w_off + words_x],
                        &mut non_vert_built_bits[w_off..w_off + words_x],
                        None,
                    );
                    any_built |= ab;
                    all_vert_supported &= av;
                    built_count += bc;
                }
            }
        }

        // Fast-path 1: no built cells at all, or every built cell stands purely vertically on ground
        // within the minimum bearing limit (cost 0 RESTS everywhere, zero tears possible).
        if !need_meta && (!any_built || (all_vert_supported && blocks.is_none() && active_ny <= MIN_BEARS)) {
            return (out, Vec::new(), Vec::new());
        }
        let ground_bits: &[u64] = &*ground_bits;
        let built_bits: &[u64] = &*built_bits;
        let non_vert_built_bits: &[u64] = &*non_vert_built_bits;

        #[inline]
        fn grow_zeroed<T: Copy>(v: &mut Vec<T>, len: usize, zero: T) {
            if v.len() < len {
                if v.capacity() >= len {
                    v.resize(len, zero);
                } else {
                    // Entries are zeroed between calls; drop old buffer first so WASM linear memory
                    // never holds old + 2x doubled capacity simultaneously on large blasts.
                    *v = Vec::new();
                    *v = vec![zero; len];
                }
            }
        }
        grow_zeroed(&mut s.cost_enc, active_n, 0);
        grow_zeroed(&mut s.join, active_n, NONE);
        grow_zeroed(&mut s.load, active_n, 0);
        if AGAIN > 0 {
            grow_zeroed(&mut s.torn, active_n, 0);
            s.torn[..active_n].fill(0);
        }
        let cost_enc = &mut s.cost_enc[..active_n];
        let join = &mut s.join[..active_n];
        let load = &mut s.load[..active_n];
        let torn = &mut s.torn;
        let order = &mut s.order;
        let waiting = &mut s.waiting;
        if waiting.len() < 256 {
            waiting.resize_with(256, std::collections::VecDeque::new);
        }

        let mut full_join = if need_meta { vec![NONE; n] } else { Vec::new() };
        let mut full_cost = if need_meta { vec![UNREACHED; n] } else { Vec::new() };

        for pass in 0..=AGAIN {
            order.clear();
            for q in waiting.iter_mut() {
                q.clear();
            }

            // Bit-parallel frontier detection: only GROUND cells touching a built (non-ground solid)
            // 6-neighbor seed the reach search, emitted in exact (y, z, x) order.
            for y in 0..active_ny {
                let y_off = y * layer;
                let yw_off = y * layer_words;
                for z in 0..nz {
                    let row = y_off + z * nx;
                    let rw_off = yw_off + z * words_x;
                    for wx in 0..words_x {
                        let idx = rw_off + wx;
                        let mut seeds = frontier_seed_mask(
                            ground_bits,
                            built_bits,
                            active_ny,
                            nz,
                            words_x,
                            layer_words,
                            y,
                            z,
                            wx,
                            idx,
                        );
                        while seeds != 0 {
                            let bit = seeds.trailing_zeros() as usize;
                            seeds &= seeds - 1;
                            let x = (wx << 6) + bit;
                            let i = row + x;
                            cost_enc[i] = 1; // cost 0
                            join[i] = GROUND;
                            waiting[0].push_back(if pack { pack_xyz(x, y, z) } else { i as u32 });
                        }
                    }
                }
            }

            // Fast-path 2: trivially disconnected region (no built cell touches ground at all).
            if waiting[0].is_empty() {
                if any_built {
                    for y in 0..active_ny {
                        let y_off = y * layer;
                        let yw_off = y * layer_words;
                        for z in 0..nz {
                            let row = y_off + z * nx;
                            let rw_off = yw_off + z * words_x;
                            for wx in 0..words_x {
                                let mut b = built_bits[rw_off + wx];
                                while b != 0 {
                                    let bit = b.trailing_zeros() as usize;
                                    b &= b - 1;
                                    out[row + (wx << 6) + bit] = true;
                                }
                            }
                        }
                    }
                }
                if need_meta {
                    for y in 0..active_ny {
                        let y_off = y * layer;
                        let yw_off = y * layer_words;
                        for z in 0..nz {
                            let row = y_off + z * nx;
                            let rw_off = yw_off + z * words_x;
                            for wx in 0..words_x {
                                let mut g = ground_bits[rw_off + wx];
                                while g != 0 {
                                    let bit = g.trailing_zeros() as usize;
                                    g &= g - 1;
                                    let i = row + (wx << 6) + bit;
                                    full_cost[i] = 0;
                                    full_join[i] = GROUND;
                                }
                            }
                        }
                    }
                }
                break;
            }

            // Pre-size `order` to the exact worst-case reached count so `Vec::push` never 2x-doubles
            // a 16 MB buffer into a transient 48 MB WASM linear-memory spike on solid skyscrapers.
            let max_order = (built_count + waiting[0].len()).min(active_n);
            if order.capacity() < max_order {
                *order = Vec::new();
                order.reserve_exact(max_order);
            }

            for c in 0..255usize {
                let mut at_cost = std::mem::take(&mut waiting[c]);
                let c_enc = (c + 1) as u8;
                // Resting costs nothing, so cells join this round as it goes; using a VecDeque ring buffer
                // keeps queue memory proportional to 1-2 horizontal layers (~200 KB) instead of the entire
                // 3D solid volume (~32 MB), while preserving exact FIFO visit order.
                while let Some(raw) = at_cost.pop_front() {
                    let (x, y, z, i) = if pack {
                        let (x, y, z) = unpack_xyz(raw);
                        (x, y, z, x + nx * (z + nz * y))
                    } else {
                        let i = raw as usize;
                        let (x, y, z) = r.place(i);
                        (x, y, z, i)
                    };
                    if cost_enc[i] != c_enc {
                        continue;
                    }
                    // A cell may be listed twice at one cost: count it once.
                    if join[i] & 128 != 0 {
                        continue;
                    }
                    join[i] |= 128;
                    order.push(i as u32);
                    let src_kind = cells[i];
                    let src_rubble = rubble(src_kind);
                    let src_leaves = material(src_kind) == LEAVES;
                    let mut reach = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8, list: &mut std::collections::VecDeque<u32>, waiting: &mut Vec<std::collections::VecDeque<u32>>| {
                        // Bit-packed check rejects air, GROUND, and (for more != 0) vertically-supported
                        // cost-0 cells in one L2 bit test, avoiding hundreds of thousands of stale pushes.
                        let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                        let mask_bits = if AGAIN == 0 && more != 0 { non_vert_built_bits } else { built_bits };
                        if (mask_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                            return;
                        }
                        let kind = cells[j];
                        let to = c + more;
                        if to >= cost_enc[j].wrapping_sub(1) as usize || to > spans(material(kind)) as usize {
                            return;
                        }
                        if AGAIN > 0 && torn[j] & (1 << how) != 0 {
                            return;
                        }
                        // Rubble lies on what is under it and that is all: it is joined to nothing beside it or over it,
                        // and nothing beside it or under it is joined to it.
                        if more != 0 && (rubble(kind) || src_rubble) {
                            return;
                        }
                        // Leaves hold on to leaves and to nothing else: a crown that brushes a wall is not hung on it, though it may rest on what is under it.
                        if more != 0 && (material(kind) == LEAVES) != src_leaves {
                            return;
                        }
                        cost_enc[j] = (to + 1) as u8;
                        join[j] = how;
                        let entry = if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 };
                        if more == 0 { list.push_back(entry) } else { waiting[to].push_back(entry) }
                    };
                    if y + 1 < active_ny { reach(i + layer, x, y + 1, z, 0, RESTS, &mut at_cost, waiting) }
                    if x > 0 { reach(i - 1, x - 1, y, z, by, LEANS + 1, &mut at_cost, waiting) }
                    if x + 1 < nx { reach(i + 1, x + 1, y, z, by, LEANS, &mut at_cost, waiting) }
                    if z > 0 { reach(i - nx, x, y, z - 1, by, LEANS + 3, &mut at_cost, waiting) }
                    if z + 1 < nz { reach(i + nx, x, y, z + 1, by, LEANS + 2, &mut at_cost, waiting) }
                    if y > 0 { reach(i - layer, x, y - 1, z, 2 * by, HANGS, &mut at_cost, waiting) }
                }
                at_cost.clear();
                if at_cost.capacity() > 131_072 {
                    at_cost = std::collections::VecDeque::new();
                }
                waiting[c] = at_cost;
            }
            // What each join carries: the cell and all that is joined on through it. Last joined first.
            for &i in order.iter().rev() {
                let i = i as usize;
                load[i] += cells_of(i);
                let how = join[i] & 127;
                if how != GROUND {
                    let h = holder_of(i, how, nx, layer);
                    load[h] += load[i];
                }
            }
            // A sideways or hanging join that carries more than it can tears; what rests on a cell must not be more than
            // that cell can bear (a house does not stand on a post one cell thick).
            let last = pass == AGAIN;
            let mut tore = false;
            if pass > 0 {
                out[..active_n].fill(false);
            }
            for &i in order.iter() {
                let i = i as usize;
                let how = join[i] & 127;
                if how == GROUND {
                    continue;
                }
                let h = holder_of(i, how, nx, layer);
                let over = if how == RESTS {
                    load[i] > bears(material(cells[h])).saturating_mul(face(h))
                } else {
                    load[i] > join_carries(material(cells[i]), material(cells[h])).saturating_mul(face(i).min(face(h)))
                };
                if over {
                    if AGAIN > 0 {
                        torn[i] |= 1 << how;
                    }
                    tore = true;
                }
                // Asked for the last time, what a torn join carried is loose with it.
                if last && (out[h] || over) {
                    out[i] = true;
                }
            }
            let done = !tore || last;
            if done {
                // Only built cells can be unreached: iterate set bits of built_bits instead of all cells.
                for y in 0..active_ny {
                    let y_off = y * layer;
                    let yw_off = y * layer_words;
                    for z in 0..nz {
                        let row = y_off + z * nx;
                        let rw_off = yw_off + z * words_x;
                        for wx in 0..words_x {
                            let mut b = built_bits[rw_off + wx];
                            while b != 0 {
                                let bit = b.trailing_zeros() as usize;
                                b &= b - 1;
                                let j = row + (wx << 6) + bit;
                                if cost_enc[j] == 0 {
                                    out[j] = true;
                                }
                            }
                        }
                    }
                }
                if need_meta {
                    for y in 0..active_ny {
                        let y_off = y * layer;
                        let yw_off = y * layer_words;
                        for z in 0..nz {
                            let row = y_off + z * nx;
                            let rw_off = yw_off + z * words_x;
                            for wx in 0..words_x {
                                let mut g = ground_bits[rw_off + wx];
                                while g != 0 {
                                    let bit = g.trailing_zeros() as usize;
                                    g &= g - 1;
                                    let i = row + (wx << 6) + bit;
                                    full_cost[i] = 0;
                                    full_join[i] = GROUND;
                                }
                            }
                        }
                    }
                    for &i in order.iter() {
                        let i = i as usize;
                        full_cost[i] = cost_enc[i].wrapping_sub(1);
                        full_join[i] = join[i];
                    }
                }
            }
            // Sparsely reset `cost_enc`, `join`, and `load` back to zero so the next call does not memset 34 MB.
            for &i in order.iter() {
                let i = i as usize;
                cost_enc[i] = 0;
                join[i] = NONE;
                load[i] = 0;
            }
            if done {
                break;
            }
        }
        (out, full_join, full_cost)
    })
}

/// The rows a set of cells makes, sorted by y, then z, then x: neighbours along x of one kind are one row.
fn rows(r: &Region, cells: &mut [u32]) -> Vec<Run> {
    cells.sort_unstable();
    let mut runs: Vec<Run> = Vec::new();
    let [nx, _, nz] = r.size;
    let layer = nx * nz;
    let (mut prev_i, mut x, mut y, mut z) = (usize::MAX, 0usize, 0usize, 0usize);
    for &i in cells.iter() {
        let iu = i as usize;
        if iu == prev_i.wrapping_add(1) && x + 1 < nx {
            x += 1;
        } else {
            y = iu / layer;
            let rem = iu - y * layer;
            z = rem / nx;
            x = rem - z * nx;
        }
        prev_i = iu;
        let (wx, wy, wz, kind) = (r.low[0] + x as i32, r.low[1] + y as i32, r.low[2] + z as i32, r.cells[iu]);
        match runs.last_mut() {
            Some(last) if last.y == wy && last.z == wz && last.x1 == wx && last.kind == kind => last.x1 += 1,
            _ => runs.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind }),
        }
    }
    runs
}

/// The loose cells of a region as pieces: loose cells that touch are one. A piece that reaches the box's sides or
/// top goes on beyond it, and what it is joined to there is not known, so it is left where it is (and comes back empty).
fn pieces_of(r: &Region, is_loose: &[bool], seen_bits: &mut Vec<u64>, [sides, top]: [bool; 2]) -> Vec<Vec<u32>> {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    let mut pieces: Vec<Vec<u32>> = Vec::new();
    if active_n == 0 {
        return pieces;
    }
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * active_ny;
    if seen_bits.len() < total_words {
        seen_bits.resize(total_words, 0);
    }
    let mut seen_cleared = false;
    let pack = nx <= 1024 && ny <= 4096 && nz <= 1024;
    let mut stack: Vec<u32> = Vec::new();
    let mut start = 0usize;
    while start < active_n {
        // Fast skip 8 false bytes at a time (99%+ of a region is not loose).
        if start + 8 <= active_n {
            let any8 = is_loose[start] | is_loose[start + 1] | is_loose[start + 2] | is_loose[start + 3]
                | is_loose[start + 4] | is_loose[start + 5] | is_loose[start + 6] | is_loose[start + 7];
            if !any8 {
                start += 8;
                continue;
            }
        }
        if !is_loose[start] {
            start += 1;
            continue;
        }
        if !seen_cleared {
            seen_bits[..total_words].fill(0);
            seen_cleared = true;
        }
        let (sx, sy, sz) = r.place(start);
        let sw = sy * layer_words + sz * words_x + (sx >> 6);
        let sbit = 1u64 << (sx & 63);
        if (seen_bits[sw] & sbit) != 0 {
            start += 1;
            continue;
        }
        let mut cells: Vec<u32> = Vec::new();
        let mut edge = false;
        seen_bits[sw] |= sbit;
        stack.push(if pack { pack_xyz(sx, sy, sz) } else { start as u32 });
        while let Some(raw) = stack.pop() {
            let (x, y, z, i) = if pack {
                let (x, y, z) = unpack_xyz(raw);
                (x, y, z, x + nx * (z + nz * y))
            } else {
                let i = raw as usize;
                let (x, y, z) = r.place(i);
                (x, y, z, i)
            };
            cells.push(i as u32);
            edge |= (sides && (x == 0 || x == nx - 1 || z == 0 || z == nz - 1)) || (top && y == ny - 1);
            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                if !is_loose[j] {
                    return;
                }
                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                let jbit = 1u64 << (nx_c & 63);
                if (seen_bits[jw] & jbit) == 0 {
                    seen_bits[jw] |= jbit;
                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                }
            };
            if x > 0 { join(i - 1, x - 1, y, z) }
            if x + 1 < nx { join(i + 1, x + 1, y, z) }
            if z > 0 { join(i - nx, x, y, z - 1) }
            if z + 1 < nz { join(i + nx, x, y, z + 1) }
            if y > 0 { join(i - layer, x, y - 1, z) }
            if y + 1 < active_ny { join(i + layer, x, y + 1, z) }
        }
        if edge {
            cells.clear();
        }
        pieces.push(cells);
        start += 1;
    }
    pieces
}

/// Whether a cell is the ground itself and not something that stands on it.
pub(crate) fn is_ground(kind: Kind) -> bool {
    matches!(material(kind), EARTH | ROCK | GRASS | SAND | ASPHALT | WATER)
}

/// Packs standing non-ground cells (`cells != 0 && !is_ground && !is_loose`) and seeds their
/// box-edge boundary bits for bit-parallel edge-component pruning in `topple` and `adrift`.
/// Returns `(any_edge_seed, any_interior_standing)`.
fn build_standing_and_edge_bits(
    r: &Region,
    is_loose: &[bool],
    active_ny: usize,
    standing_bits: &mut [u64],
    edge_bits: &mut [u64],
) -> (bool, bool) {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let rcells = &r.cells[..active_ny * layer];
    let mut any_edge_seed = false;
    let mut any_interior_standing = false;
    for y in 0..active_ny {
        let y_off = y * layer;
        let yw_off = y * layer_words;
        for z in 0..nz {
            let row = y_off + z * nx;
            let rw_off = yw_off + z * words_x;
            for wx in 0..words_x {
                let x0 = wx << 6;
                let x1 = (x0 + 64).min(nx);
                let mut s_word = 0u64;
                let mut x = x0;
                while x + 4 <= x1 {
                    let (c0, c1, c2, c3) = (rcells[row + x], rcells[row + x + 1], rcells[row + x + 2], rcells[row + x + 3]);
                    if (c0 | c1 | c2 | c3) != 0 {
                        let base = x - x0;
                        for (dx, k) in [(0usize, c0), (1, c1), (2, c2), (3, c3)] {
                            if k != 0 && !is_ground(k) && !is_loose[row + x + dx] {
                                s_word |= 1u64 << (base + dx);
                            }
                        }
                    }
                    x += 4;
                }
                while x < x1 {
                    let k = rcells[row + x];
                    if k != 0 && !is_ground(k) && !is_loose[row + x] {
                        s_word |= 1u64 << (x - x0);
                    }
                    x += 1;
                }
                let e_word = s_word & border_word_mask(nx, ny, nz, y, z, wx, words_x);
                standing_bits[rw_off + wx] = s_word;
                edge_bits[rw_off + wx] = e_word;
                if e_word != 0 {
                    any_edge_seed = true;
                }
                if (s_word & !e_word) != 0 {
                    any_interior_standing = true;
                }
            }
        }
    }
    if any_edge_seed && any_interior_standing {
        loop {
            let mut changed = false;
            for y in 0..active_ny {
                changed |= bit_reach_layer_raw(standing_bits, edge_bits, active_ny, nz, words_x, y, true);
            }
            for y in (0..active_ny).rev() {
                changed |= bit_reach_layer_raw(standing_bits, edge_bits, active_ny, nz, words_x, y, false);
            }
            if !changed {
                break;
            }
        }
    }
    (any_edge_seed, any_interior_standing)
}

/// After `topple` marks all component cells with `cy >= from` loose and clears their `standing_bits`,
/// re-checks ground reachability among the component's remaining cells below `from` (`cy < from`)
/// for the `Vec<bool>` `is_loose` path (`topple_and_adrift_sync`). Any cell below `from` that was
/// only supported up-and-over the hinge (e.g. a hanging hook or arch tip) is marked loose too (#332).
#[allow(clippy::too_many_arguments)]
fn detach_unreached_below_hinge_bool(
    r: &Region,
    active_ny: usize,
    words_x: usize,
    layer_words: usize,
    from: usize,
    cells: &[u32],
    pack: bool,
    standing_bits: &mut [u64],
    is_loose: &mut [bool],
    stack: &mut Vec<u32>,
) {
    if from == 0 {
        return;
    }
    let [nx, _, nz] = r.size;
    let layer = nx * nz;
    let min_idx = from * layer;
    let rcells = &r.cells;

    let mut below_count = 0usize;
    for &i in cells {
        let iu = i as usize;
        if iu < min_idx {
            is_loose[iu] = true;
            below_count += 1;
        }
    }
    if below_count == 0 {
        return;
    }

    stack.clear();
    let is_g = |is_loose: &[bool], j: usize| -> bool { is_ground(rcells[j]) && !is_loose[j] };
    for &i in cells {
        let iu = i as usize;
        if iu >= min_idx {
            continue;
        }
        let (cx, cy, cz) = r.place(iu);
        let k = rcells[iu];
        let mut anchored = cy == 0 || is_g(is_loose, iu - layer);
        if !anchored && !rubble(k) && material(k) != LEAVES {
            anchored = (cx > 0 && is_g(is_loose, iu - 1))
                || (cx + 1 < nx && is_g(is_loose, iu + 1))
                || (cz > 0 && is_g(is_loose, iu - nx))
                || (cz + 1 < nz && is_g(is_loose, iu + nx))
                || (cy + 1 < active_ny && is_g(is_loose, iu + layer));
        }
        if anchored {
            is_loose[iu] = false;
            stack.push(if pack { pack_xyz(cx, cy, cz) } else { iu as u32 });
        }
    }

    while let Some(raw) = stack.pop() {
        let (x, cy, cz, i) = if pack {
            let (x, cy, cz) = unpack_xyz(raw);
            (x, cy, cz, x + nx * (cz + nz * cy))
        } else {
            let i = raw as usize;
            let (x, cy, cz) = r.place(i);
            (x, cy, cz, i)
        };
        let src = rcells[i];
        let src_rubble = rubble(src);
        let src_leaves = material(src) == LEAVES;
        let mut try_step = |nx_c: usize, ny_c: usize, nz_c: usize, j: usize, rests: bool| {
            if !is_loose[j] {
                return;
            }
            let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
            if (standing_bits[jw] & (1u64 << (nx_c & 63))) == 0 {
                return;
            }
            if !rests {
                let dst = rcells[j];
                if src_rubble || rubble(dst) || (material(dst) == LEAVES) != src_leaves {
                    return;
                }
            }
            is_loose[j] = false;
            stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
        };
        if cy + 1 < from { try_step(x, cy + 1, cz, i + layer, true); }
        if x > 0 { try_step(x - 1, cy, cz, i - 1, false); }
        if x + 1 < nx { try_step(x + 1, cy, cz, i + 1, false); }
        if cz > 0 { try_step(x, cy, cz - 1, i - nx, false); }
        if cz + 1 < nz { try_step(x, cy, cz + 1, i + nx, false); }
        if cy > 0 { try_step(x, cy - 1, cz, i - layer, false); }
    }

    for &i in cells {
        let iu = i as usize;
        if iu < min_idx && is_loose[iu] {
            let (cx, cy, cz) = r.place(iu);
            let cw = cy * layer_words + cz * words_x + (cx >> 6);
            standing_bits[cw] &= !(1u64 << (cx & 63));
        }
    }
}

/// Bit-packed twin of [`detach_unreached_below_hinge_bool`] for `release_bits_fast` and `SupportJob`.
/// Returns work units spent so `SupportJob` can charge its slice budget.
#[allow(clippy::too_many_arguments)]
fn detach_unreached_below_hinge_bits(
    r: &Region,
    active_ny: usize,
    words_x: usize,
    layer_words: usize,
    from: usize,
    cells: &[u32],
    cells_packed: bool,
    pack: bool,
    standing_bits: &mut [u64],
    loose_bits: &mut [u64],
    stack: &mut Vec<u32>,
) -> usize {
    if from == 0 {
        return 0;
    }
    let [nx, _, nz] = r.size;
    let layer = nx * nz;
    let rcells = &r.cells;

    let mut below_count = 0usize;
    for &raw in cells {
        let (cx, cy, cz) = if cells_packed { unpack_xyz(raw) } else { r.place(raw as usize) };
        if cy < from {
            let cw = cy * layer_words + cz * words_x + (cx >> 6);
            loose_bits[cw] |= 1u64 << (cx & 63);
            below_count += 1;
        }
    }
    if below_count == 0 {
        return 0;
    }

    stack.clear();
    let is_g = |loose_bits: &[u64], x: usize, y: usize, z: usize, j: usize| -> bool {
        is_ground(rcells[j])
            && (loose_bits[y * layer_words + z * words_x + (x >> 6)] & (1u64 << (x & 63))) == 0
    };
    for &raw in cells {
        let (cx, cy, cz, ci) = if cells_packed {
            let (cx, cy, cz) = unpack_xyz(raw);
            (cx, cy, cz, cx + nx * (cz + nz * cy))
        } else {
            let ci = raw as usize;
            let (cx, cy, cz) = r.place(ci);
            (cx, cy, cz, ci)
        };
        if cy >= from {
            continue;
        }
        let k = rcells[ci];
        let mut anchored = cy == 0 || is_g(loose_bits, cx, cy - 1, cz, ci - layer);
        if !anchored && !rubble(k) && material(k) != LEAVES {
            anchored = (cx > 0 && is_g(loose_bits, cx - 1, cy, cz, ci - 1))
                || (cx + 1 < nx && is_g(loose_bits, cx + 1, cy, cz, ci + 1))
                || (cz > 0 && is_g(loose_bits, cx, cy, cz - 1, ci - nx))
                || (cz + 1 < nz && is_g(loose_bits, cx, cy, cz + 1, ci + nx))
                || (cy + 1 < active_ny && is_g(loose_bits, cx, cy + 1, cz, ci + layer));
        }
        if anchored {
            let cw = cy * layer_words + cz * words_x + (cx >> 6);
            loose_bits[cw] &= !(1u64 << (cx & 63));
            stack.push(if pack { pack_xyz(cx, cy, cz) } else { ci as u32 });
        }
    }

    let mut visited = 0usize;
    while let Some(raw) = stack.pop() {
        visited += 1;
        let (x, cy, cz, i) = if pack {
            let (x, cy, cz) = unpack_xyz(raw);
            (x, cy, cz, x + nx * (cz + nz * cy))
        } else {
            let i = raw as usize;
            let (x, cy, cz) = r.place(i);
            (x, cy, cz, i)
        };
        let src = rcells[i];
        let src_rubble = rubble(src);
        let src_leaves = material(src) == LEAVES;
        let mut try_step = |nx_c: usize, ny_c: usize, nz_c: usize, j: usize, rests: bool| {
            let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
            let jbit = 1u64 << (nx_c & 63);
            if (standing_bits[jw] & jbit) == 0 || (loose_bits[jw] & jbit) == 0 {
                return;
            }
            if !rests {
                let dst = rcells[j];
                if src_rubble || rubble(dst) || (material(dst) == LEAVES) != src_leaves {
                    return;
                }
            }
            loose_bits[jw] &= !jbit;
            stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
        };
        if cy + 1 < from { try_step(x, cy + 1, cz, i + layer, true); }
        if x > 0 { try_step(x - 1, cy, cz, i - 1, false); }
        if x + 1 < nx { try_step(x + 1, cy, cz, i + 1, false); }
        if cz > 0 { try_step(x, cy, cz - 1, i - nx, false); }
        if cz + 1 < nz { try_step(x, cy, cz + 1, i + nx, false); }
        if cy > 0 { try_step(x, cy - 1, cz, i - layer, false); }
    }

    for &raw in cells {
        let (cx, cy, cz) = if cells_packed { unpack_xyz(raw) } else { r.place(raw as usize) };
        if cy < from {
            let cw = cy * layer_words + cz * words_x + (cx >> 6);
            let cbit = 1u64 << (cx & 63);
            if (loose_bits[cw] & cbit) != 0 {
                standing_bits[cw] &= !cbit;
            }
        }
    }
    below_count + visited
}

/// Runs `topple` and optionally `adrift` sharing a single bit-parallel box-edge pruning pass.
fn topple_and_adrift_sync(r: &Region, shove: Option<([i32; 3], i32)>, is_loose: &mut [bool]) {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    if active_n == 0 {
        return;
    }
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * active_ny;
    let pack = nx <= 1024 && ny <= 4096 && nz <= 1024;
    let rcells = &r.cells[..active_n];

    SUPPORT_SCRATCH.with_borrow_mut(|s| {
        if s.standing_bits.len() < total_words { s.standing_bits.resize(total_words, 0); }
        if s.edge_bits.len() < total_words { s.edge_bits.resize(total_words, 0); }
        if s.seen_bits.len() < total_words { s.seen_bits.resize(total_words, 0); }
        let standing_bits = &mut s.standing_bits[..total_words];
        let edge_bits = &mut s.edge_bits[..total_words];
        let seen_bits = &mut s.seen_bits[..total_words];

        let (_, any_interior) = build_standing_and_edge_bits(r, is_loose, active_ny, standing_bits, edge_bits);
        if !any_interior {
            return;
        }

        let stack = &mut s.stack;
        let cells = &mut s.cells;
        let levels = &mut s.levels;
        let feet = &mut s.feet;

        // Pass 1: topple on non-edge freestanding components.
        seen_bits.fill(0);
        stack.clear();
        let mut any_freestanding = false;
        for y in 0..active_ny {
            let yw_off = y * layer_words;
            for z in 0..nz {
                let rw_off = yw_off + z * words_x;
                for wx in 0..words_x {
                    let w = rw_off + wx;
                    loop {
                        let cand = standing_bits[w] & !edge_bits[w] & !seen_bits[w];
                        if cand == 0 {
                            break;
                        }
                        any_freestanding = true;
                        let bit = cand.trailing_zeros() as usize;
                        seen_bits[w] |= 1u64 << bit;
                        let sx = (wx << 6) + bit;
                        let start = y * layer + z * nx + sx;
                        cells.clear();
                        levels.clear();
                        levels.resize(active_ny, (0.0, 0.0, 0.0, [usize::MAX; 2], [0; 2], 0.0));
                        feet.clear();
                        feet.resize(active_ny, ([usize::MAX; 2], [0; 2]));
                        stack.push(if pack { pack_xyz(sx, y, z) } else { start as u32 });
                        while let Some(raw) = stack.pop() {
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = r.place(i);
                                (x, cy, cz, i)
                            };
                            cells.push(i as u32);
                            let stuff = material(rcells[i]);
                            let m = weighs(stuff) as f64;
                            let l = &mut levels[cy];
                            l.0 += m;
                            l.1 += m * (x as f64 + 0.5);
                            l.2 += m * (cz as f64 + 0.5);
                            l.3 = [l.3[0].min(x), l.3[1].min(cz)];
                            l.4 = [l.4[0].max(x), l.4[1].max(cz)];
                            l.5 = l.5.max(leans(stuff) as f64);
                            if cy > 0 && is_ground(rcells[i - layer]) {
                                let f = &mut feet[cy];
                                *f = ([f.0[0].min(x), f.0[1].min(cz)], [f.1[0].max(x), f.1[1].max(cz)]);
                            }
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                        }
                        // From the top down, the weight at and above each level; the lowest level it is not over is where the thing goes.
                        let (mut mass, mut mx, mut mz) = (0.0f64, 0.0f64, 0.0f64);
                        let mut hinge: Option<usize> = None;
                        // Where it stands on the ground above the level asked about.
                        let (mut low, mut high) = ([usize::MAX; 2], [0usize; 2]);
                        for ly in (0..active_ny).rev() {
                            let l = &levels[ly];
                            if l.0 == 0.0 {
                                continue;
                            }
                            mass += l.0;
                            mx += l.1;
                            mz += l.2;
                            let (cx, cz_m) = (mx / mass, mz / mass);
                            let (lo, hi) = ([l.3[0].min(low[0]), l.3[1].min(low[1])], [l.4[0].max(high[0]), l.4[1].max(high[1])]);
                            if cx < lo[0] as f64 - l.5 || cx > hi[0] as f64 + 1.0 + l.5 || cz_m < lo[1] as f64 - l.5 || cz_m > hi[1] as f64 + 1.0 + l.5 {
                                hinge = Some(ly);
                            }
                            (low, high) = ([low[0].min(feet[ly].0[0]), low[1].min(feet[ly].0[1])], [high[0].max(feet[ly].1[0]), high[1].max(feet[ly].1[1])]);
                        }
                        if let Some(from) = hinge {
                            let min_idx = from * layer;
                            for &i in cells.iter() {
                                let iu = i as usize;
                                if iu >= min_idx {
                                    is_loose[iu] = true;
                                    let (cx, cy, cz) = r.place(iu);
                                    let cw = cy * layer_words + cz * words_x + (cx >> 6);
                                    standing_bits[cw] &= !(1u64 << (cx & 63));
                                }
                            }
                            detach_unreached_below_hinge_bool(
                                r,
                                active_ny,
                                words_x,
                                layer_words,
                                from,
                                cells,
                                pack,
                                standing_bits,
                                is_loose,
                                stack,
                            );
                        }
                    }
                }
            }
        }

        // Pass 2: adrift on remaining non-edge freestanding components (reusing edge_bits).
        let Some((at, radius)) = shove else { return };
        if !any_freestanding {
            return;
        }
        let centre = [at[0] - r.low[0], at[1] - r.low[1], at[2] - r.low[2]];
        let reach = (2 * radius as i64).pow(2);
        seen_bits.fill(0);
        stack.clear();
        for y in 0..active_ny {
            let yw_off = y * layer_words;
            for z in 0..nz {
                let rw_off = yw_off + z * words_x;
                for wx in 0..words_x {
                    let w = rw_off + wx;
                    loop {
                        let cand = standing_bits[w] & !edge_bits[w] & !seen_bits[w];
                        if cand == 0 {
                            break;
                        }
                        let bit = cand.trailing_zeros() as usize;
                        seen_bits[w] |= 1u64 << bit;
                        let sx = (wx << 6) + bit;
                        let start = y * layer + z * nx + sx;
                        cells.clear();
                        let (mut hard, mut near) = (0usize, i64::MAX);
                        stack.push(if pack { pack_xyz(sx, y, z) } else { start as u32 });
                        while let Some(raw) = stack.pop() {
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = r.place(i);
                                (x, cy, cz, i)
                            };
                            cells.push(i as u32);
                            hard += matches!(material(rcells[i]), STEEL | GLASS | LAMP) as usize;
                            near = near.min((x as i64 - centre[0] as i64).pow(2) + (cy as i64 - centre[1] as i64).pow(2) + (cz as i64 - centre[2] as i64).pow(2));
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                        }
                        if near <= reach && cells.len() <= 20_000 && hard * 10 >= cells.len() * 7 {
                            for &i in cells.iter() {
                                is_loose[i as usize] = true;
                            }
                        }
                    }
                }
            }
        }
    });
}

/// Things that no longer stand over what they stand on. The reach rule cannot say this: a tank on two of its four
/// legs is still reached from the ground. So each thing that stands free in the box (cells that touch, not the
/// ground's, not reaching the box's sides or top) is asked, level by level from its foot up, where the weight of all
/// that is at and above that level lies. If the middle of that weight is further outside the stretch the thing
/// covers at that level than its material can lean (`leans`), everything from there up is loose, and goes over as
/// one body. Steel leans far, so a lamp holds its arm out; brick hardly at all. Where the thing stands on the ground
/// higher up as well (a car across a slope, its uphill wheels shorter), that footing is part of the stretch below.
pub fn topple(r: &Region, is_loose: &mut [bool]) {
    topple_and_adrift_sync(r, None, is_loose);
}

/// A piece that has come loose, as it stood: its rows, how many cells, the box round it (high corner exclusive).
pub struct Loose {
    pub runs: Vec<Run>,
    pub cells: usize,
    pub low: [i32; 3],
    pub high: [i32; 3],
}

/// Takes out of a region everything in it that is not held, and says what: the pieces, for the solver to move
/// (bodies.rs), and the rows of crumbs too small to be one, which are dust.
pub fn release(r: &mut Region, shove: Option<([i32; 3], i32)>) -> (Vec<Loose>, Vec<Run>) {
    if AGAIN == 0 && r.size[0] <= 1024 && r.size[1] <= 4096 && r.size[2] <= 1024 {
        return release_bits_fast(r, shove);
    }
    let mut is_loose = loose(r);
    topple_and_adrift_sync(r, shove, &mut is_loose);
    taken(r, &is_loose)
}

/// Bit-packed fast path for [`release`]: avoids the 5.7 MB `Vec<bool>` allocation, reuses `non_ground_bits`
/// already packed during `loose_bits_pruned` (skipping a second 5.7M-cell `Kind` scan in `topple`/`adrift`),
/// and scans loose components 64 cells per `u64` word.
fn release_bits_fast(r: &mut Region, shove: Option<([i32; 3], i32)>) -> (Vec<Loose>, Vec<Run>) {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;

    let mut full = false;
    let pieces: Vec<Vec<u32>> = SUPPORT_SCRATCH.with_borrow_mut(|s| {
        let (active_ny, mut any_loose) = loose_bits_pruned(r, s);
        full = active_ny == FULL;
        if active_ny == 0 || full {
            return Vec::new();
        }
        let total_words = layer_words * active_ny;
        let active_n = active_ny * layer;
        let rcells = &r.cells[..active_n];

        if s.standing_bits.len() < total_words { s.standing_bits.resize(total_words, 0); }
        if s.edge_bits.len() < total_words { s.edge_bits.resize(total_words, 0); }
        if s.seen_bits.len() < total_words { s.seen_bits.resize(total_words, 0); }

        // Build standing_bits = non_ground_bits & !loose_bits and border edge_bits purely in u64 word ops.
        let mut any_edge_seed = false;
        let mut any_interior = false;
        {
            let non_ground_bits = &s.non_ground_bits[..total_words];
            let loose_bits = &s.loose_bits[..total_words];
            let standing_bits = &mut s.standing_bits[..total_words];
            let edge_bits = &mut s.edge_bits[..total_words];
            for y in 0..active_ny {
                let yw_off = y * layer_words;
                for z in 0..nz {
                    let rw_off = yw_off + z * words_x;
                    for wx in 0..words_x {
                        let w = rw_off + wx;
                        let sw = non_ground_bits[w] & !loose_bits[w];
                        let ew = sw & border_word_mask(nx, ny, nz, y, z, wx, words_x);
                        standing_bits[w] = sw;
                        edge_bits[w] = ew;
                        if ew != 0 { any_edge_seed = true; }
                        if (sw & !ew) != 0 { any_interior = true; }
                    }
                }
            }
            if any_edge_seed && any_interior {
                loop {
                    let mut changed = false;
                    for y in 0..active_ny {
                        changed |= bit_reach_layer_raw(standing_bits, edge_bits, active_ny, nz, words_x, y, true);
                    }
                    for y in (0..active_ny).rev() {
                        changed |= bit_reach_layer_raw(standing_bits, edge_bits, active_ny, nz, words_x, y, false);
                    }
                    if !changed {
                        break;
                    }
                }
            }
        }

        if any_interior {
            let standing_bits = &mut s.standing_bits[..total_words];
            let edge_bits = &s.edge_bits[..total_words];
            let loose_bits = &mut s.loose_bits[..total_words];
            let seen_bits = &mut s.seen_bits[..total_words];
            let stack = &mut s.stack;
            let cells = &mut s.cells;
            let levels = &mut s.levels;
            let feet = &mut s.feet;

            // Pass 1: topple on non-edge freestanding components.
            seen_bits.fill(0);
            stack.clear();
            let mut any_freestanding = false;
            for y in 0..active_ny {
                let yw_off = y * layer_words;
                for z in 0..nz {
                    let rw_off = yw_off + z * words_x;
                    for wx in 0..words_x {
                        let w = rw_off + wx;
                        loop {
                            let cand = standing_bits[w] & !edge_bits[w] & !seen_bits[w];
                            if cand == 0 {
                                break;
                            }
                            any_freestanding = true;
                            let bit = cand.trailing_zeros() as usize;
                            seen_bits[w] |= 1u64 << bit;
                            let sx = (wx << 6) + bit;
                            cells.clear();
                            levels.clear();
                            levels.resize(active_ny, (0.0, 0.0, 0.0, [usize::MAX; 2], [0; 2], 0.0));
                            feet.clear();
                            feet.resize(active_ny, ([usize::MAX; 2], [0; 2]));
                            stack.push(pack_xyz(sx, y, z));
                            while let Some(raw) = stack.pop() {
                                let (x, cy, cz) = unpack_xyz(raw);
                                let i = x + nx * (cz + nz * cy);
                                cells.push(raw);
                                let stuff = material(rcells[i]);
                                let m = weighs(stuff) as f64;
                                let l = &mut levels[cy];
                                l.0 += m;
                                l.1 += m * (x as f64 + 0.5);
                                l.2 += m * (cz as f64 + 0.5);
                                l.3 = [l.3[0].min(x), l.3[1].min(cz)];
                                l.4 = [l.4[0].max(x), l.4[1].max(cz)];
                                l.5 = l.5.max(leans(stuff) as f64);
                                if cy > 0 && is_ground(rcells[i - layer]) {
                                    let f = &mut feet[cy];
                                    *f = ([f.0[0].min(x), f.0[1].min(cz)], [f.1[0].max(x), f.1[1].max(cz)]);
                                }
                                let mut join = |nx_c: usize, ny_c: usize, nz_c: usize| {
                                    let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                    let jbit = 1u64 << (nx_c & 63);
                                    if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                        seen_bits[jw] |= jbit;
                                        stack.push(pack_xyz(nx_c, ny_c, nz_c));
                                    }
                                };
                                if x > 0 { join(x - 1, cy, cz) }
                                if x + 1 < nx { join(x + 1, cy, cz) }
                                if cz > 0 { join(x, cy, cz - 1) }
                                if cz + 1 < nz { join(x, cy, cz + 1) }
                                if cy > 0 { join(x, cy - 1, cz) }
                                if cy + 1 < active_ny { join(x, cy + 1, cz) }
                            }
                            let (mut mass, mut mx, mut mz) = (0.0f64, 0.0f64, 0.0f64);
                            let mut hinge: Option<usize> = None;
                            let (mut low, mut high) = ([usize::MAX; 2], [0usize; 2]);
                            for ly in (0..active_ny).rev() {
                                let l = &levels[ly];
                                if l.0 == 0.0 {
                                    continue;
                                }
                                mass += l.0;
                                mx += l.1;
                                mz += l.2;
                                let (cx, cz_m) = (mx / mass, mz / mass);
                                let (lo, hi) = ([l.3[0].min(low[0]), l.3[1].min(low[1])], [l.4[0].max(high[0]), l.4[1].max(high[1])]);
                                if cx < lo[0] as f64 - l.5 || cx > hi[0] as f64 + 1.0 + l.5 || cz_m < lo[1] as f64 - l.5 || cz_m > hi[1] as f64 + 1.0 + l.5 {
                                    hinge = Some(ly);
                                }
                                (low, high) = ([low[0].min(feet[ly].0[0]), low[1].min(feet[ly].0[1])], [high[0].max(feet[ly].1[0]), high[1].max(feet[ly].1[1])]);
                            }
                            if let Some(from) = hinge {
                                for &raw in cells.iter() {
                                    let (cx, cy, cz) = unpack_xyz(raw);
                                    if cy >= from {
                                        let cw = cy * layer_words + cz * words_x + (cx >> 6);
                                        let cbit = 1u64 << (cx & 63);
                                        loose_bits[cw] |= cbit;
                                        standing_bits[cw] &= !cbit;
                                        any_loose = true;
                                    }
                                }
                                detach_unreached_below_hinge_bits(
                                    r,
                                    active_ny,
                                    words_x,
                                    layer_words,
                                    from,
                                    cells,
                                    true,
                                    true,
                                    standing_bits,
                                    loose_bits,
                                    stack,
                                );
                            }
                        }
                    }
                }
            }

            // Pass 2: adrift on remaining non-edge freestanding components.
            if let Some((at, radius)) = shove {
                if any_freestanding {
                    let centre = [at[0] - r.low[0], at[1] - r.low[1], at[2] - r.low[2]];
                    let reach = (2 * radius as i64).pow(2);
                    seen_bits.fill(0);
                    stack.clear();
                    for y in 0..active_ny {
                        let yw_off = y * layer_words;
                        for z in 0..nz {
                            let rw_off = yw_off + z * words_x;
                            for wx in 0..words_x {
                                let w = rw_off + wx;
                                loop {
                                    let cand = standing_bits[w] & !edge_bits[w] & !seen_bits[w];
                                    if cand == 0 {
                                        break;
                                    }
                                    let bit = cand.trailing_zeros() as usize;
                                    seen_bits[w] |= 1u64 << bit;
                                    let sx = (wx << 6) + bit;
                                    cells.clear();
                                    let (mut hard, mut near) = (0usize, i64::MAX);
                                    stack.push(pack_xyz(sx, y, z));
                                    while let Some(raw) = stack.pop() {
                                        let (x, cy, cz) = unpack_xyz(raw);
                                        let i = x + nx * (cz + nz * cy);
                                        cells.push(raw);
                                        hard += matches!(material(rcells[i]), STEEL | GLASS | LAMP) as usize;
                                        near = near.min((x as i64 - centre[0] as i64).pow(2) + (cy as i64 - centre[1] as i64).pow(2) + (cz as i64 - centre[2] as i64).pow(2));
                                        let mut join = |nx_c: usize, ny_c: usize, nz_c: usize| {
                                            let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                            let jbit = 1u64 << (nx_c & 63);
                                            if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                                seen_bits[jw] |= jbit;
                                                stack.push(pack_xyz(nx_c, ny_c, nz_c));
                                            }
                                        };
                                        if x > 0 { join(x - 1, cy, cz) }
                                        if x + 1 < nx { join(x + 1, cy, cz) }
                                        if cz > 0 { join(x, cy, cz - 1) }
                                        if cz + 1 < nz { join(x, cy, cz + 1) }
                                        if cy > 0 { join(x, cy - 1, cz) }
                                        if cy + 1 < active_ny { join(x, cy + 1, cz) }
                                    }
                                    if near <= reach && cells.len() <= 20_000 && hard * 10 >= cells.len() * 7 {
                                        any_loose = true;
                                        for &raw in cells.iter() {
                                            let (cx, cy, cz) = unpack_xyz(raw);
                                            let cw = cy * layer_words + cz * words_x + (cx >> 6);
                                            loose_bits[cw] |= 1u64 << (cx & 63);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if !any_loose {
            return Vec::new();
        }

        // Extract connected loose components scanning 64 cells per u64 word.
        let loose_bits = &s.loose_bits[..total_words];
        let seen_bits = &mut s.seen_bits[..total_words];
        seen_bits.fill(0);
        let stack = &mut s.stack;
        stack.clear();
        let mut out_pieces: Vec<Vec<u32>> = Vec::new();
        for y in 0..active_ny {
            let yw_off = y * layer_words;
            for z in 0..nz {
                let rw_off = yw_off + z * words_x;
                for wx in 0..words_x {
                    let w_idx = rw_off + wx;
                    loop {
                        let cand = loose_bits[w_idx] & !seen_bits[w_idx];
                        if cand == 0 {
                            break;
                        }
                        let bit = cand.trailing_zeros() as usize;
                        seen_bits[w_idx] |= 1u64 << bit;
                        let sx = (wx << 6) + bit;
                        let mut comp: Vec<u32> = Vec::new();
                        let mut edge = false;
                        stack.push(pack_xyz(sx, y, z));
                        while let Some(raw) = stack.pop() {
                            let (cx, cy, cz) = unpack_xyz(raw);
                            let ci = cx + nx * (cz + nz * cy);
                            comp.push(ci as u32);
                            edge |= cx == 0 || cx == nx - 1 || cz == 0 || cz == nz - 1 || cy == ny - 1;
                            let mut join = |nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (loose_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(pack_xyz(nx_c, ny_c, nz_c));
                                }
                            };
                            if cx > 0 { join(cx - 1, cy, cz) }
                            if cx + 1 < nx { join(cx + 1, cy, cz) }
                            if cz > 0 { join(cx, cy, cz - 1) }
                            if cz + 1 < nz { join(cx, cy, cz + 1) }
                            if cy > 0 { join(cx, cy - 1, cz) }
                            if cy + 1 < active_ny { join(cx, cy + 1, cz) }
                        }
                        if !edge {
                            out_pieces.push(comp);
                        }
                    }
                }
            }
        }
        out_pieces
    });
    if full {
        let mut is_loose = loose_inner(r, None, false).0;
        topple_and_adrift_sync(r, shove, &mut is_loose);
        return taken(r, &is_loose);
    }

    let (mut out, mut dust) = (Vec::new(), Vec::new());
    for mut cells in pieces {
        if cells.is_empty() {
            continue;
        }
        let runs = rows(r, &mut cells);
        for &i in &cells {
            r.cells[i as usize] = 0;
        }
        if cells.len() < 4 {
            dust.extend(runs);
            continue;
        }
        let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
        for run in &runs {
            low = [low[0].min(run.x0), low[1].min(run.y), low[2].min(run.z)];
            high = [high[0].max(run.x1), high[1].max(run.y + 1), high[2].max(run.z + 1)];
        }
        out.push(Loose { runs, cells: cells.len(), low, high });
    }
    (out, dust)
}

/// How big the blocks are that a wide box is asked about in, in cells.
pub const BLOCK: usize = 4;

/// Coarse 64 m skyscraper structural check (`by = 8` blocks, e.g. `80x32x80`) with real vertical overburden weight
/// (`overburden[x + nx * z]` = solid building cells standing above the box's top layer in column `(x, z)`).
/// Allows wide 50-60 m skyscrapers like the Transamerica Pyramid to fit completely inside the box without false
/// side-wall grounding, and crushes overloaded remaining base piers when ~65-75%+ of the foundation is blasted away
/// while leaving untouched neighbors 100% standing (`scars` filter).
pub fn tall_far_loose(blocks: &Blocks, overburden: &[u32], scars: &[([i32; 3], i32)]) -> Vec<bool> {
    let r = &blocks.region;
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let n = r.cells.len();
    let by = blocks.by;
    let by_i = by as i32;
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    if active_n == 0 || n == 0 {
        return vec![false; n];
    }

    // Coarse Dijkstra with overburden load injection at the top layer (`y == ny - 1`).
    // Uses packed `(x, y, z)` coordinates (no integer div/mod in the wasm32 hot loop) and compact Vec buckets.
    let cells = &r.cells[..active_n];
    let mut cost_enc = vec![0u8; active_n];
    let mut join = vec![NONE; active_n];
    let mut load = vec![0u32; active_n];
    let mut order: Vec<u32> = Vec::with_capacity(active_n / 4);
    // Every material must reach as far as it spans (steel 150): at 64 the coarse steps of 8 stopped at 56, so a
    // concrete or steel floor more than 5.6 m from what carries it fell at the first blast anywhere near (#332).
    const MAX_TALL_COST: usize = spans(STEEL) as usize + 1;
    let mut waiting: Vec<Vec<u32>> = vec![Vec::new(); MAX_TALL_COST];

    // Seed ground & outer side borders (y == 0, x == 0/nx-1, z == 0/nz-1, plus vertical ground columns).
    let mut ground = vec![false; active_n];
    for y in 0..active_ny {
        let y_off = y * layer;
        for z in 0..nz {
            let row = y_off + z * nx;
            let yz_edge = y == 0 || z == 0 || z + 1 == nz;
            for x in 0..nx {
                let i = row + x;
                let k = cells[i];
                if k == 0 {
                    continue;
                }
                if yz_edge || x == 0 || x + 1 == nx || (is_ground(k) && y > 0 && ground[i - layer]) {
                    ground[i] = true;
                    cost_enc[i] = 1;
                    join[i] = GROUND;
                    waiting[0].push(pack_xyz(x, y, z));
                }
            }
        }
    }

    for c in 0..MAX_TALL_COST {
        if waiting[c].is_empty() {
            continue;
        }
        let mut at_cost = std::mem::take(&mut waiting[c]);
        let c_enc = (c + 1) as u8;
        let mut head = 0usize;
        while head < at_cost.len() {
            let raw = at_cost[head];
            head += 1;
            let (x, y, z) = unpack_xyz(raw);
            let i = x + nx * (z + nz * y);
            if cost_enc[i] != c_enc || join[i] & 128 != 0 {
                continue;
            }
            join[i] |= 128;
            order.push(i as u32);
            let src_kind = cells[i];
            let src_rubble = rubble(src_kind);
            let src_leaves = material(src_kind) == LEAVES;
            let mut reach = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8, list: &mut Vec<u32>, waiting: &mut Vec<Vec<u32>>| {
                let kind = cells[j];
                if kind == 0 || ground[j] {
                    return;
                }
                let to = c + more;
                if to >= MAX_TALL_COST || to >= cost_enc[j].wrapping_sub(1) as usize || to > spans(material(kind)) as usize {
                    return;
                }
                if more != 0 && (rubble(kind) || src_rubble) {
                    return;
                }
                if more != 0 && (material(kind) == LEAVES) != src_leaves {
                    return;
                }
                cost_enc[j] = (to + 1) as u8;
                join[j] = how;
                let entry = pack_xyz(nx_c, ny_c, nz_c);
                if more == 0 { list.push(entry) } else { waiting[to].push(entry) }
            };
            if y + 1 < active_ny { reach(i + layer, x, y + 1, z, 0, RESTS, &mut at_cost, &mut waiting) }
            if x > 0 { reach(i - 1, x - 1, y, z, by, LEANS + 1, &mut at_cost, &mut waiting) }
            if x + 1 < nx { reach(i + 1, x + 1, y, z, by, LEANS, &mut at_cost, &mut waiting) }
            if z > 0 { reach(i - nx, x, y, z - 1, by, LEANS + 3, &mut at_cost, &mut waiting) }
            if z + 1 < nz { reach(i + nx, x, y, z + 1, by, LEANS + 2, &mut at_cost, &mut waiting) }
            if y > 0 { reach(i - layer, x, y - 1, z, 2 * by, HANGS, &mut at_cost, &mut waiting) }
        }
    }

    // Weight of one 8x8x8 block (stored as count_u8 * 8 so 0..=64 maps to 0..=512 cells) + overburden above top layer.
    // Ground blocks carry `count == 0` because `Blocks` counts only built cells; they bear on their full `by * by` face (#332).
    let block_cells = |i: usize| -> u32 { ((blocks.count[i] as u32) * (by as u32)).max(1) };
    let block_face = |i: usize| -> u32 {
        if is_ground(cells[i]) { (by * by) as u32 } else { (blocks.count[i] as u32).max(1) }
    };
    let top_layer_start = if ny > 0 { (ny - 1) * layer } else { 0 };
    for &i in order.iter().rev() {
        let i = i as usize;
        let mut w = block_cells(i);
        // The weight standing above the box comes down on the column's highest block in the top two layers, as
        // `tall_far_step` measured it: a top layer left empty by a taper or a setback must not drop it (#332).
        let top_col = if i >= top_layer_start && i < ny * layer {
            Some(i - top_layer_start)
        } else if ny >= 2 && i >= top_layer_start - layer && i < top_layer_start && r.cells[i + layer] == 0 {
            Some(i + layer - top_layer_start)
        } else {
            None
        };
        if let Some(col) = top_col.filter(|&col| col < overburden.len()) {
            w = w.saturating_add(overburden[col]);
        }
        load[i] = load[i].saturating_add(w);
        let how = join[i] & 127;
        if how != GROUND {
            let h = holder_of(i, how, nx, layer);
            load[h] = load[h].saturating_add(load[i]);
        }
    }

    let mut unheld = vec![false; n];
    for &i in order.iter() {
        let i = i as usize;
        let how = join[i] & 127;
        if how == GROUND {
            continue;
        }
        let h = holder_of(i, how, nx, layer);
        let mat_h = material(cells[h]);
        let over = if how == RESTS {
            let cap = if rubble(cells[h]) && !rubble(cells[i]) {
                32u32.saturating_mul(block_face(h))
            } else if mat_h == STEEL || (ground[h] && is_ground(cells[h])) {
                bears(mat_h).saturating_mul(block_face(h))
            } else {
                // Tall masonry/concrete skyscraper columns carry ~2.4x their own 250 m static overburden,
                // so punching moderate facade holes holds while destroying ~65-75%+ of the base buckles the tower.
                let b_cap = (bears(mat_h) / 6).min(5_500);
                b_cap.saturating_mul(block_face(h))
            };
            load[i] > cap
        } else {
            load[i] > join_carries(material(cells[i]), mat_h).saturating_mul(block_face(i).min(block_face(h)))
        };
        if unheld[h] || over {
            unheld[i] = true;
        }
    }
    for i in 0..active_n {
        if cells[i] != 0 && !ground[i] && cost_enc[i] == 0 {
            unheld[i] = true;
        }
    }

    // Tall-tower horizontal cross-section shear check:
    // When blasts carve away >= 65% of a tall skyscraper's load-bearing cross-section at a floor (leaving only
    // scattered concrete splinters/legs holding < 35% of the tower's area directly above), the overloaded
    // remaining legs buckle cleanly under the tall shaft above rather than keeping a 260 m tower standing on toothpicks.
    if active_ny >= 10 {
        let mut tested_cols = vec![false; layer];
        let mut col_in_tower = vec![false; layer];
        let mut q2d: Vec<usize> = Vec::new();
        let mut tower_cols: Vec<usize> = Vec::new();
        for &(at, radius) in scars {
            if at[0] < r.low[0] || at[0] >= r.low[0] + (nx as i32) * by_i
                || at[1] < r.low[1] || at[1] >= r.low[1] + (active_ny as i32) * by_i
                || at[2] < r.low[2] || at[2] >= r.low[2] + (nz as i32) * by_i
            {
                continue;
            }
            let sx = ((at[0] - r.low[0]) / by_i) as usize;
            let sy = ((at[1] - r.low[1]) / by_i) as usize;
            let sz = ((at[2] - r.low[2]) / by_i) as usize;
            let ref_by = (sy + 6).min(active_ny - 1);
            if ref_by <= sy + 2 {
                continue;
            }
            // Find an intact non-ground shaft block above the scar at `ref_by` (searching outward up to radius + 4 blocks).
            let max_d = ((radius / by_i) as usize + 4).min(12);
            let mut seed_col: Option<usize> = None;
            'find_seed: for d in 0..=max_d {
                let x0 = sx.saturating_sub(d).max(1);
                let x1 = (sx + d).min(nx.saturating_sub(2));
                let z0 = sz.saturating_sub(d).max(1);
                let z1 = (sz + d).min(nz.saturating_sub(2));
                for cz in z0..=z1 {
                    for cx in x0..=x1 {
                        if d > 0 && cx != x0 && cx != x1 && cz != z0 && cz != z1 {
                            continue;
                        }
                        let col = cz * nx + cx;
                        let idx = ref_by * layer + col;
                        let k = cells[idx];
                        if k != 0 && !is_ground(k) && !rubble(k) && blocks.count[idx] >= 24 {
                            seed_col = Some(col);
                            break 'find_seed;
                        }
                    }
                }
            }
            let Some(scol) = seed_col else { continue };
            if tested_cols[scol] {
                continue;
            }

            // Flood-fill this tower's horizontal footprint at `ref_by` (stopping at open air so neighbors stay isolated).
            tower_cols.clear();
            q2d.clear();
            col_in_tower[scol] = true;
            q2d.push(scol);
            let mut touches_box_edge = false;
            while let Some(col) = q2d.pop() {
                tower_cols.push(col);
                let cx = col % nx;
                let cz = col / nx;
                if cx == 0 || cx + 1 == nx || cz == 0 || cz + 1 == nz {
                    touches_box_edge = true;
                }
                for (dx, dz) in [(-1isize, 0isize), (1, 0), (0, -1), (0, 1)] {
                    let nx_c = cx as isize + dx;
                    let nz_c = cz as isize + dz;
                    if nx_c < 0 || nx_c >= nx as isize || nz_c < 0 || nz_c >= nz as isize {
                        continue;
                    }
                    let ncol = (nz_c as usize) * nx + (nx_c as usize);
                    if col_in_tower[ncol] {
                        continue;
                    }
                    let nidx = ref_by * layer + ncol;
                    let k = cells[nidx];
                    if k != 0 && !is_ground(k) && !rubble(k) && blocks.count[nidx] >= 16 {
                        col_in_tower[ncol] = true;
                        q2d.push(ncol);
                    }
                }
            }

            // Only apply cross-section shear to standalone tall towers (carrying overburden or tall above scar).
            let mut tower_overburden = 0u64;
            let mut max_top_by = ref_by;
            for &col in &tower_cols {
                if col < overburden.len() {
                    tower_overburden += overburden[col] as u64;
                }
                for by_u in (ref_by + 1..active_ny).rev() {
                    if blocks.count[by_u * layer + col] >= 16 && !is_ground(cells[by_u * layer + col]) {
                        max_top_by = max_top_by.max(by_u);
                        break;
                    }
                }
            }
            let is_tall_tower = !touches_box_edge
                && tower_cols.len() >= 20
                && (tower_overburden >= 120 * 64 * 8 || max_top_by >= sy + 14);

            if is_tall_tower {
                // Reference shaft cross-section above the blast zone (max over `ref_by..ref_by+3`).
                let mut tower_area = 0u64;
                for rby in ref_by..(ref_by + 3).min(active_ny) {
                    let mut area = 0u64;
                    let y_off = rby * layer;
                    for &col in &tower_cols {
                        let idx = y_off + col;
                        let k = cells[idx];
                        if k != 0 && !is_ground(k) && !rubble(k) {
                            area += blocks.count[idx] as u64;
                        }
                    }
                    tower_area = tower_area.max(area);
                }
                // Find the weakest horizontal plane across the blasted zone (strictly above terrain level).
                let scan_lo = sy.saturating_sub(4).max(1);
                let scan_hi = (sy + 3).min(ref_by - 1);
                let mut min_support = u64::MAX;
                let mut cut_by = sy;
                for by_c in scan_lo..=scan_hi {
                    let y_off = by_c * layer;
                    let mut ground_cols = 0usize;
                    let mut sup = 0u64;
                    for &col in &tower_cols {
                        let idx = y_off + col;
                        let k = cells[idx];
                        if k != 0 && is_ground(k) {
                            ground_cols += 1;
                            sup += blocks.count[idx].max(64) as u64;
                        } else if k != 0 && !rubble(k) && blocks.count[idx] >= 16 {
                            sup += blocks.count[idx] as u64;
                        }
                    }
                    // Skip underground / half-buried terrain layers.
                    if ground_cols * 3 >= tower_cols.len() {
                        continue;
                    }
                    if sup < min_support {
                        min_support = sup;
                        cut_by = by_c;
                    }
                }
                // Shear when < 35% of the tower's load-bearing cross-section remains intact at `cut_by`.
                if tower_area >= 20 * 64 && min_support != u64::MAX && min_support * 100 < tower_area * 35 {
                    // Only a tower that shears is done with: one that held at this scar's floors is asked again at
                    // a later scar's, which may be floors away (#332).
                    for &col in &tower_cols {
                        tested_cols[col] = true;
                    }
                    // Mark this tower from `cut_by` up via 3D flood-fill within `by >= cut_by` (keeping neighbors untouched).
                    let mut fstack: Vec<u32> = Vec::with_capacity(tower_cols.len() * (active_ny - cut_by));
                    for &col in &tower_cols {
                        for by_c in cut_by..active_ny {
                            let idx = by_c * layer + col;
                            if cells[idx] != 0 && !is_ground(cells[idx]) && blocks.count[idx] > 0 && !unheld[idx] {
                                unheld[idx] = true;
                                fstack.push(idx as u32);
                            }
                        }
                    }
                    while let Some(u) = fstack.pop() {
                        let u = u as usize;
                        let (ux, uy, uz) = r.place(u);
                        if ux == 0 || ux + 1 == nx || uz == 0 || uz + 1 == nz {
                            continue;
                        }
                        let mut push_n = |v: usize, vy: usize| {
                            if vy >= cut_by && cells[v] != 0 && !is_ground(cells[v]) && blocks.count[v] > 0 && !unheld[v] {
                                unheld[v] = true;
                                fstack.push(v as u32);
                            }
                        };
                        if ux > 1 { push_n(u - 1, uy); }
                        if ux + 2 < nx { push_n(u + 1, uy); }
                        if uz > 1 { push_n(u - nx, uy); }
                        if uz + 2 < nz { push_n(u + nx, uy); }
                        if uy > cut_by { push_n(u - layer, uy - 1); }
                        if uy + 1 < active_ny { push_n(u + layer, uy + 1); }
                    }
                }
            }
            for &col in &tower_cols {
                col_in_tower[col] = false;
            }
        }
    }

    // Filter to connected components actually reached by a blast scar so untouched neighbors never fall.
    let mut out = vec![false; n];
    let mut seen = vec![false; n];
    let (mut stack, mut piece): (Vec<u32>, Vec<u32>) = (Vec::new(), Vec::new());
    for start in 0..active_n {
        if !unheld[start] || seen[start] || blocks.count[start] == 0 {
            continue;
        }
        piece.clear();
        let mut struck = false;
        seen[start] = true;
        stack.push(start as u32);
        while let Some(i) = stack.pop() {
            let i = i as usize;
            piece.push(i as u32);
            let (x, y, z) = r.place(i);
            if !struck {
                let c = [r.low[0] + x as i32 * by_i + by_i / 2, r.low[1] + y as i32 * by_i + by_i / 2, r.low[2] + z as i32 * by_i + by_i / 2];
                struck = scars.iter().any(|(at, radius)| {
                    let reach = (radius * 2 + 3 * by_i) as i64;
                    (0..3).map(|a| ((c[a] - at[a]) as i64).pow(2)).sum::<i64>() <= reach * reach
                });
            }
            let mut join_c = |j: usize| {
                if unheld[j] && !seen[j] && blocks.count[j] > 0 {
                    seen[j] = true;
                    stack.push(j as u32);
                }
            };
            if x > 0 { join_c(i - 1) }
            if x + 1 < nx { join_c(i + 1) }
            if z > 0 { join_c(i - nx) }
            if z + 1 < nz { join_c(i + nx) }
            if y > 0 { join_c(i - layer) }
            if y + 1 < active_ny { join_c(i + layer) }
        }
        if struck {
            for &i in &piece {
                out[i as usize] = true;
            }
        }
    }
    out
}

/// Which blocks of a wide box come loose: those the rule does not hold (`loose_how`, in blocks), in pieces (blocks
/// that touch), and of the pieces only those a blast has reached. `scars` are blasts, each a place and a radius. A
/// narrow box's sides are taken for ground, so a row of storeys wider than it stands on them however little is left
/// under it; here it is found loose. But by the blocks' counts a few things in the town as made are loose as well (a
/// house built out over a slope, a pane at a tower's corner), and those must not fall because a charge went off down
/// the street: so the rule lets go only of what something has broken into.
pub fn far_loose(blocks: &Blocks, scars: &[([i32; 3], i32)]) -> Vec<bool> {
    let r = &blocks.region;
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let by = blocks.by as i32;
    let unheld = loose_inner(r, Some((&blocks.count, blocks.by)), false).0;
    let mut out = vec![false; unheld.len()];
    let mut seen = vec![false; unheld.len()];
    let (mut stack, mut piece): (Vec<u32>, Vec<u32>) = (Vec::new(), Vec::new());
    for start in 0..unheld.len() {
        if !unheld[start] || seen[start] || blocks.count[start] == 0 {
            continue;
        }
        piece.clear();
        let mut struck = false;
        seen[start] = true;
        stack.push(start as u32);
        while let Some(i) = stack.pop() {
            let i = i as usize;
            piece.push(i as u32);
            let (x, y, z) = r.place(i);
            if !struck {
                let c = [r.low[0] + x as i32 * by + by / 2, r.low[1] + y as i32 * by + by / 2, r.low[2] + z as i32 * by + by / 2];
                struck = scars.iter().any(|(at, radius)| {
                    let reach = (radius * 3 / 2 + 2 * by) as i64;
                    (0..3).map(|a| ((c[a] - at[a]) as i64).pow(2)).sum::<i64>() <= reach * reach
                });
            }
            let mut join = |j: usize| {
                if unheld[j] && !seen[j] && blocks.count[j] > 0 {
                    seen[j] = true;
                    stack.push(j as u32);
                }
            };
            if x > 0 { join(i - 1) }
            if x + 1 < nx { join(i + 1) }
            if z > 0 { join(i - nx) }
            if z + 1 < nz { join(i + nx) }
            if y > 0 { join(i - layer) }
            if y + 1 < ny { join(i + layer) }
        }
        if struck {
            for &i in &piece {
                out[i as usize] = true;
            }
        }
    }
    out
}

/// The box of cells round the blocks that come loose, within the blocks' region: its low and high corners in the
/// world. Nothing if none do.
pub fn far_box(blocks: &Blocks, loose: &[bool]) -> Option<([i32; 3], [i32; 3])> {
    let r = &blocks.region;
    let by = blocks.by as i32;
    let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
    for i in (0..loose.len()).filter(|&i| loose[i]) {
        let (x, y, z) = r.place(i);
        let c = [x as i32, y as i32, z as i32];
        for k in 0..3 {
            lo[k] = lo[k].min(r.low[k] + c[k] * by);
            hi[k] = hi[k].max(r.low[k] + (c[k] + 1) * by);
        }
    }
    (lo[0] != i32::MAX).then_some((lo, hi))
}

/// Takes out of `part` (the world's cells in the box `far_box` gave) every built cell of a loose block, as pieces
/// and dust (see `release`). Struck unheld tree crowns (`LEAVES` inside a loose, scar-reached coarse block) are
/// also released/dusted so tall/wide severed trees never leave floating leaves behind (#930).
pub fn release_far(part: &mut Region, blocks: &Blocks, loose: &[bool], mut still: impl FnMut([i32; 3]) -> bool) -> (Vec<Loose>, Vec<Run>) {
    let (pieces, dust, _) = release_far_waves_with_kind(part, blocks, loose, false, false, |c, _| (still(c), None));
    (pieces, dust)
}

/// Like [`release_far`], but uses a 1-bit-per-cell mask (8x smaller than `Vec<bool>`, saving up to 23 MB on wide
/// collapses) and optionally shears massive undermined masonry towers reaching the top of the box so tall skyscrapers
/// collapse progressively in bounded-memory waves rather than floating forever. Returns `(pieces, dust, next_waves)`
/// where each entry of `next_waves` is the world-cell centroid on the top shear plane for the follow-up wave.
pub fn release_far_waves(
    part: &mut Region,
    blocks: &Blocks,
    loose: &[bool],
    allow_top_shear: bool,
    clamped_top: bool,
    mut still: impl FnMut([i32; 3]) -> bool,
) -> (Vec<Loose>, Vec<Run>, Vec<[i32; 3]>) {
    release_far_waves_with_kind(part, blocks, loose, allow_top_shear, clamped_top, |c, _| (still(c), None))
}

/// Like [`release_far_waves`], taking a probe closure `(solid, optional_cell_kind)` so lateral exterior anchors can
/// require `LEAVES` at the exact voxel even when an exterior coarse block mixes brick or wood with overhanging foliage.
pub(crate) fn release_far_waves_with_kind(
    part: &mut Region,
    blocks: &Blocks,
    loose: &[bool],
    allow_top_shear: bool,
    clamped_top: bool,
    mut probe: impl FnMut([i32; 3], bool) -> (bool, Option<Kind>),
) -> (Vec<Loose>, Vec<Run>, Vec<[i32; 3]>) {
    let r = &blocks.region;
    let by = blocks.by as i32;
    let [nx, ny, nz] = part.size;
    let layer = nx * nz;
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * ny;
    let mut loose_bits = vec![0u64; total_words];
    let mut any_loose = false;
    let mut loose_leaves: Vec<u32> = SUPPORT_SCRATCH.with_borrow_mut(|s| {
        let mut v = std::mem::take(&mut s.anchors);
        v.clear();
        v
    });
    for y in 0..ny {
        let wy = part.low[1] + y as i32;
        let by_i = ((wy - r.low[1]) / by) as usize;
        let y_off = y * layer;
        let yw_off = y * layer_words;
        for z in 0..nz {
            let wz = part.low[2] + z as i32;
            let bz_i = ((wz - r.low[2]) / by) as usize;
            let row_off = y_off + z * nx;
            let rw_off = yw_off + z * words_x;
            for x in 0..nx {
                let i = row_off + x;
                let k = part.cells[i];
                if k == 0 || is_ground(k) {
                    continue;
                }
                let wx = part.low[0] + x as i32;
                let bx_i = ((wx - r.low[0]) / by) as usize;
                let is_loose = loose[r.at(bx_i, by_i, bz_i)];
                if is_loose {
                    if material(k) == LEAVES {
                        let (solid, exact) = probe([wx, wy, wz], true);
                        if !solid {
                            part.cells[i] = 0;
                            continue;
                        }
                        let live_k = exact.unwrap_or(k);
                        if exact.is_some() && live_k != k {
                            part.cells[i] = live_k;
                        }
                        if is_ground(live_k) {
                            continue;
                        }
                        if material(live_k) == LEAVES {
                            loose_leaves.push(i as u32);
                        } else {
                            loose_bits[rw_off + (x >> 6)] |= 1u64 << (x & 63);
                            any_loose = true;
                        }
                    } else if probe([wx, wy, wz], false).0 {
                        loose_bits[rw_off + (x >> 6)] |= 1u64 << (x & 63);
                        any_loose = true;
                    } else {
                        // Drop stale gathered cells before any support search runs.
                        part.cells[i] = 0;
                    }
                }
            }
        }
    }
    if !loose_leaves.is_empty() {
        // Validate coarse-loose leaves at cell resolution using pooled scratch buffers so intact mixed
        // WOOD/LEAVES crowns stay preserved while genuinely severed or unheld crowns release cleanly (#930).
        let max_span = spans(LEAVES) as usize;
        let (mut cost_enc, mut waiting, mut reconcile_q, mut reconcile_seen) = SUPPORT_SCRATCH.with_borrow_mut(|s| {
            let cost_enc = take_zeroed(&mut s.cost_enc, part.cells.len(), 0);
            let waiting = take_waiting(&mut s.waiting);
            let mut reconcile_q = std::mem::take(&mut s.stack);
            reconcile_q.clear();
            let reconcile_seen = take_zeroed(&mut s.seen_bits, total_words, 0);
            (cost_enc, waiting, reconcile_q, reconcile_seen)
        });
        // Reconcile held cells touching the leaf component (catching WOOD -> LEAVES as well as LEAVES -> BRICK/air edits
        // applied between multi-slice gathers) before selecting seeds.
        for &i_u32 in &loose_leaves {
            let i = i_u32 as usize;
            let (x, y, z) = part.place(i);
            reconcile_seen[y * layer_words + z * words_x + (x >> 6)] |= 1u64 << (x & 63);
            reconcile_q.push(i_u32);
        }
        while let Some(ci_u32) = reconcile_q.pop() {
            let ci = ci_u32 as usize;
            let (cx, cy, cz) = part.place(ci);
            let mut step_n = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                let w = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                let bit = 1u64 << (nx_c & 63);
                if (reconcile_seen[w] & bit) != 0 {
                    return;
                }
                reconcile_seen[w] |= bit;
                let nk = part.cells[j];
                if nk == 0 || is_ground(nk) {
                    return;
                }
                let wx = part.low[0] + nx_c as i32;
                let wy = part.low[1] + ny_c as i32;
                let wz = part.low[2] + nz_c as i32;
                let bx_i = ((wx - r.low[0]) / by) as usize;
                let by_i = ((wy - r.low[1]) / by) as usize;
                let bz_i = ((wz - r.low[2]) / by) as usize;
                if loose[r.at(bx_i, by_i, bz_i)] {
                    // Live loose LEAVES were already probed and seeded from `loose_leaves`; non-leaf loose cannot join leaves.
                    return;
                }
                let (solid, exact) = probe([wx, wy, wz], true);
                if !solid {
                    part.cells[j] = 0;
                    return;
                }
                if let Some(live_k) = exact {
                    part.cells[j] = live_k;
                }
                let updated = part.cells[j];
                if !is_ground(updated) && material(updated) == LEAVES {
                    reconcile_q.push(j as u32);
                }
            };
            if cy + 1 < ny { step_n(ci + layer, cx, cy + 1, cz); }
            if cx > 0 { step_n(ci - 1, cx - 1, cy, cz); }
            if cx + 1 < nx { step_n(ci + 1, cx + 1, cy, cz); }
            if cz > 0 { step_n(ci - nx, cx, cy, cz - 1); }
            if cz + 1 < nz { step_n(ci + nx, cx, cy, cz + 1); }
            if cy > 0 { step_n(ci - layer, cx, cy - 1, cz); }
        }
        for y in 0..ny {
            let wy = part.low[1] + y as i32;
            let by_i = ((wy - r.low[1]) / by) as usize;
            let y_off = y * layer;
            for z in 0..nz {
                let wz = part.low[2] + z as i32;
                let bz_i = ((wz - r.low[2]) / by) as usize;
                let row_off = y_off + z * nx;
                for x in 0..nx {
                    let i = row_off + x;
                    if material(part.cells[i]) != LEAVES {
                        continue;
                    }
                    let wx = part.low[0] + x as i32;
                    let bx_i = ((wx - r.low[0]) / by) as usize;
                    let in_held_block = !loose[r.at(bx_i, by_i, bz_i)];
                    let already_reconciled = (reconcile_seen[y * layer_words + z * words_x + (x >> 6)] & (1u64 << (x & 63))) != 0;
                    if in_held_block && !already_reconciled {
                        let (solid, exact) = probe([wx, wy, wz], true);
                        if !solid {
                            // Clear stale !loose leaf cells so Dijkstra cannot traverse vanished foliage.
                            part.cells[i] = 0;
                            continue;
                        }
                        if let Some(live_k) = exact && material(live_k) != LEAVES {
                            // Reconcile edits that replaced a held leaf with non-leaf material before searching.
                            part.cells[i] = live_k;
                            continue;
                        }
                    }
                    let mut seed_cost = if in_held_block { Some(0usize) } else { None };
                    if seed_cost.is_none() && y > 0 {
                        let below_i = i - layer;
                        let bk = part.cells[below_i];
                        if bk != 0 && material(bk) != LEAVES {
                            if is_ground(bk) {
                                seed_cost = Some(0);
                            } else {
                                let is_loose_below = (loose_bits[(y - 1) * layer_words + z * words_x + (x >> 6)] & (1u64 << (x & 63))) != 0;
                                if !is_loose_below {
                                    let (solid, exact) = probe([wx, wy - 1, wz], true);
                                    if !solid {
                                        part.cells[below_i] = 0;
                                    } else if let Some(live_bk) = exact {
                                        part.cells[below_i] = live_bk;
                                        if is_ground(live_bk) || material(live_bk) != LEAVES {
                                            seed_cost = Some(0);
                                        }
                                    } else {
                                        seed_cost = Some(0);
                                    }
                                }
                            }
                        }
                    }
                    if seed_cost.is_none() && (x == 0 || x + 1 == nx || z == 0 || z + 1 == nz || y == 0 || y + 1 == ny) {
                        let mut outer_held = |bx: i32, by_c: i32, bz: i32, ox: i32, oy: i32, oz: i32, require_leaf: bool| -> bool {
                            if bx < 0 || by_c < 0 || bz < 0 || bx as usize >= r.size[0] || by_c as usize >= r.size[1] || bz as usize >= r.size[2] {
                                return false;
                            }
                            let bi = r.at(bx as usize, by_c as usize, bz as usize);
                            if loose[bi] || (blocks.count[bi] == 0 && (require_leaf || !is_ground(r.cells[bi]))) {
                                return false;
                            }
                            if require_leaf {
                                let (solid, exact) = probe([ox, oy, oz], true);
                                solid && material(exact.unwrap_or(r.cells[bi])) == LEAVES
                            } else {
                                probe([ox, oy, oz], false).0
                            }
                        };
                        if y == 0 && outer_held(bx_i as i32, by_i as i32 - 1, bz_i as i32, wx, wy - 1, wz, false) {
                            seed_cost = Some(0);
                        } else if 1 <= max_span
                            && ((x == 0 && outer_held(bx_i as i32 - 1, by_i as i32, bz_i as i32, wx - 1, wy, wz, true))
                                || (x + 1 == nx && outer_held(bx_i as i32 + 1, by_i as i32, bz_i as i32, wx + 1, wy, wz, true))
                                || (z == 0 && outer_held(bx_i as i32, by_i as i32, bz_i as i32 - 1, wx, wy, wz - 1, true))
                                || (z + 1 == nz && outer_held(bx_i as i32, by_i as i32, bz_i as i32 + 1, wx, wy, wz + 1, true)))
                        {
                            // Stepping laterally into `part` from an exterior held leaf costs 1 (matches support.rs LEANS).
                            seed_cost = Some(1);
                        } else if y + 1 == ny && 2 <= max_span && outer_held(bx_i as i32, by_i as i32 + 1, bz_i as i32, wx, wy + 1, wz, true) {
                            // Downward HANGS join from an exterior supporting leaf above costs 2 (matches support.rs).
                            seed_cost = Some(2);
                        }
                    }
                    if let Some(cost) = seed_cost {
                        let enc = (cost + 1) as u8;
                        if cost_enc[i] == 0 || enc < cost_enc[i] {
                            cost_enc[i] = enc;
                            waiting[cost].push_back(i as u32);
                        }
                    }
                }
            }
        }
        for c in 0..=max_span {
            while let Some(i_u32) = waiting[c].pop_front() {
                let i = i_u32 as usize;
                if cost_enc[i] as usize != c + 1 {
                    continue;
                }
                let (x, y, z) = part.place(i);
                let mut visit = |j: usize, more: usize| {
                    let to = c + more;
                    if to <= max_span && (cost_enc[j] == 0 || to + 1 < cost_enc[j] as usize) && material(part.cells[j]) == LEAVES {
                        cost_enc[j] = (to + 1) as u8;
                        waiting[to].push_back(j as u32);
                    }
                };
                if y + 1 < ny { visit(i + layer, 0); }
                if x > 0 { visit(i - 1, 1); }
                if x + 1 < nx { visit(i + 1, 1); }
                if z > 0 { visit(i - nx, 1); }
                if z + 1 < nz { visit(i + nx, 1); }
                if y > 0 { visit(i - layer, 2); }
            }
        }
        for &i_u32 in &loose_leaves {
            let i = i_u32 as usize;
            if cost_enc[i] == 0 {
                let (x, y, z) = part.place(i);
                loose_bits[y * layer_words + z * words_x + (x >> 6)] |= 1u64 << (x & 63);
                any_loose = true;
            }
        }
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            return_buf_if(true, &mut s.cost_enc, cost_enc, SCRATCH_U8_CAP);
            return_waiting_if(true, &mut s.waiting, waiting);
            return_buf_if(true, &mut s.stack, reconcile_q, SCRATCH_U32_CAP);
            return_buf_if(true, &mut s.seen_bits, reconcile_seen, SCRATCH_BITS_CAP);
        });
    }
    SUPPORT_SCRATCH.with_borrow_mut(|s| {
        return_buf_if(true, &mut s.anchors, loose_leaves, SCRATCH_U32_CAP);
    });
    if !any_loose {
        return (Vec::new(), Vec::new(), Vec::new());
    }
    let at_wide_top = part.low[1] + ny as i32 == r.low[1] + r.size[1] as i32 * by;
    let pack = nx <= 1024 && ny <= 4096 && nz <= 1024;
    let mut waves: Vec<[i32; 3]> = Vec::new();
    let pieces = SUPPORT_SCRATCH.with_borrow_mut(|s| {
        if s.seen_bits.len() < total_words {
            s.seen_bits.resize(total_words, 0);
        }
        let seen_bits = &mut s.seen_bits[..total_words];
        seen_bits.fill(0);
        let mut out_pieces: Vec<Vec<u32>> = Vec::new();
        let mut stack: Vec<u32> = Vec::new();
        for y in 0..ny {
            let yw_off = y * layer_words;
            for z in 0..nz {
                let rw_off = yw_off + z * words_x;
                for wx in 0..words_x {
                    let w_idx = rw_off + wx;
                    loop {
                        let cand = loose_bits[w_idx] & !seen_bits[w_idx];
                        if cand == 0 {
                            break;
                        }
                        let bit = cand.trailing_zeros() as usize;
                        seen_bits[w_idx] |= 1u64 << bit;
                        let sx = (wx << 6) + bit;
                        let start = y * layer + z * nx + sx;
                        let mut cells: Vec<u32> = Vec::new();
                        let mut hit_top = false;
                        let mut steel = 0usize;
                        let (mut top_cnt, mut top_sx, mut top_sz) = (0i64, 0i64, 0i64);
                        stack.push(if pack { pack_xyz(sx, y, z) } else { start as u32 });
                        while let Some(raw) = stack.pop() {
                            let (cx, cy, cz, ci) = if pack {
                                let (cx, cy, cz) = unpack_xyz(raw);
                                (cx, cy, cz, cx + nx * (cz + nz * cy))
                            } else {
                                let ci = raw as usize;
                                let (cx, cy, cz) = part.place(ci);
                                (cx, cy, cz, ci)
                            };
                            cells.push(ci as u32);
                            if material(part.cells[ci]) == STEEL {
                                steel += 1;
                            }
                            if cy == ny - 1 {
                                hit_top = true;
                                top_cnt += 1;
                                top_sx += part.low[0] as i64 + cx as i64;
                                top_sz += part.low[2] as i64 + cz as i64;
                            }
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (loose_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if cx > 0 { join(ci - 1, cx - 1, cy, cz) }
                            if cx + 1 < nx { join(ci + 1, cx + 1, cy, cz) }
                            if cz > 0 { join(ci - nx, cx, cy, cz - 1) }
                            if cz + 1 < nz { join(ci + nx, cx, cy, cz + 1) }
                            if cy > 0 { join(ci - layer, cx, cy - 1, cz) }
                            if cy + 1 < ny { join(ci + layer, cx, cy + 1, cz) }
                        }
                        if hit_top {
                            if clamped_top {
                                // Clamped to keep memory bounded: release this lower slab and continue upward.
                                if top_cnt > 0 {
                                    waves.push([(top_sx / top_cnt) as i32, part.low[1] + ny as i32, (top_sz / top_cnt) as i32]);
                                }
                                out_pieces.push(cells);
                            } else if at_wide_top {
                                if allow_top_shear && cells.len() >= 1_500 && steel * 3 < cells.len() {
                                    if top_cnt > 0 {
                                        waves.push([(top_sx / top_cnt) as i32, part.low[1] + ny as i32, (top_sz / top_cnt) as i32]);
                                    }
                                    out_pieces.push(cells);
                                }
                                // Otherwise left alone as continuing above the wide box.
                            } else {
                                out_pieces.push(cells);
                            }
                        } else {
                            out_pieces.push(cells);
                        }
                    }
                }
            }
        }
        out_pieces
    });
    let (mut out, mut dust) = (Vec::new(), Vec::new());
    for mut cells in pieces {
        if cells.is_empty() {
            continue;
        }
        let runs = rows(part, &mut cells);
        for &i in &cells {
            part.cells[i as usize] = 0;
        }
        if cells.len() < 4 {
            dust.extend(runs);
            continue;
        }
        let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
        for run in &runs {
            low = [low[0].min(run.x0), low[1].min(run.y), low[2].min(run.z)];
            high = [high[0].max(run.x1), high[1].max(run.y + 1), high[2].max(run.z + 1)];
        }
        out.push(Loose { runs, cells: cells.len(), low, high });
    }
    (out, dust, waves)
}

/// Takes the loose cells out of a region as pieces and dust (see `release`).
fn taken(r: &mut Region, is_loose: &[bool]) -> (Vec<Loose>, Vec<Run>) {
    taken_from(r, is_loose, [true; 2])
}

fn taken_from(r: &mut Region, is_loose: &[bool], edged: [bool; 2]) -> (Vec<Loose>, Vec<Run>) {
    let pieces = SUPPORT_SCRATCH.with_borrow_mut(|s| pieces_of(r, is_loose, &mut s.seen_bits, edged));
    let (mut out, mut dust) = (Vec::new(), Vec::new());
    for mut cells in pieces {
        if cells.is_empty() {
            continue;
        }
        let runs = rows(r, &mut cells);
        for &i in &cells {
            r.cells[i as usize] = 0;
        }
        if cells.len() < 4 {
            dust.extend(runs);
            continue;
        }
        let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
        for run in &runs {
            low = [low[0].min(run.x0), low[1].min(run.y), low[2].min(run.z)];
            high = [high[0].max(run.x1), high[1].max(run.y + 1), high[2].max(run.z + 1)];
        }
        out.push(Loose { runs, cells: cells.len(), low, high });
    }
    (out, dust)
}

/// Things a blast shoves: what only stands on the ground, joined to nothing, is not held against a push. A car or a
/// container within two of the blast's radii comes loose whole, for the solver to throw. Only things mostly of steel
/// and glass, and not big ones: a tree is rooted and a chimney is built into the ground, though the rule of reach
/// knows no difference between standing on the ground and being part of it. `at` is the blast's middle in the world.
pub fn adrift(r: &Region, at: [i32; 3], radius: i32, is_loose: &mut [bool]) {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    if active_n == 0 {
        return;
    }
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * active_ny;
    let pack = nx <= 1024 && ny <= 4096 && nz <= 1024;
    let centre = [at[0] - r.low[0], at[1] - r.low[1], at[2] - r.low[2]];
    let reach = (2 * radius as i64).pow(2);
    let rcells = &r.cells[..active_n];
    SUPPORT_SCRATCH.with_borrow_mut(|s| {
        if s.standing_bits.len() < total_words { s.standing_bits.resize(total_words, 0); }
        if s.edge_bits.len() < total_words { s.edge_bits.resize(total_words, 0); }
        if s.seen_bits.len() < total_words { s.seen_bits.resize(total_words, 0); }
        let standing_bits = &mut s.standing_bits[..total_words];
        let edge_bits = &mut s.edge_bits[..total_words];
        let seen_bits = &mut s.seen_bits[..total_words];

        let (_, any_interior) = build_standing_and_edge_bits(r, is_loose, active_ny, standing_bits, edge_bits);
        if !any_interior {
            return;
        }
        seen_bits.fill(0);
        let stack = &mut s.stack;
        let cells = &mut s.cells;
        stack.clear();
        for y in 0..active_ny {
            let yw_off = y * layer_words;
            for z in 0..nz {
                let rw_off = yw_off + z * words_x;
                for wx in 0..words_x {
                    let w = rw_off + wx;
                    loop {
                        let cand = standing_bits[w] & !edge_bits[w] & !seen_bits[w];
                        if cand == 0 {
                            break;
                        }
                        let bit = cand.trailing_zeros() as usize;
                        seen_bits[w] |= 1u64 << bit;
                        let sx = (wx << 6) + bit;
                        let start = y * layer + z * nx + sx;
                        cells.clear();
                        let (mut hard, mut near) = (0usize, i64::MAX);
                        stack.push(if pack { pack_xyz(sx, y, z) } else { start as u32 });
                        while let Some(raw) = stack.pop() {
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = r.place(i);
                                (x, cy, cz, i)
                            };
                            cells.push(i as u32);
                            hard += matches!(material(rcells[i]), STEEL | GLASS | LAMP) as usize;
                            near = near.min((x as i64 - centre[0] as i64).pow(2) + (cy as i64 - centre[1] as i64).pow(2) + (cz as i64 - centre[2] as i64).pow(2));
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                        }
                        if near <= reach && cells.len() <= 20_000 && hard * 10 >= cells.len() * 7 {
                            for &i in cells.iter() {
                                is_loose[i as usize] = true;
                            }
                        }
                    }
                }
            }
        }
    });
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SupportPhase {
    Gather,
    SeedPack,
    SeedFrontier,
    Propagate,
    LoadAccum,
    ColumnBearing,
    LoadTear,
    MarkUnreached,
    ToppleEdgeFill,
    ToppleScan,
    AdriftScan,
    ExtractPieces,
    Done,
}

/// Incremental, time-sliced support solver producing bit-exact results identical to [`release`].
///
/// Optionally gathers sectors lazily via [`SupportJob::new_deferred`] + [`SupportJob::gather_step`],
/// then advances through `SeedPack` -> `SeedFrontier` -> `Propagate` -> `LoadAccum` -> `ColumnBearing`
/// -> `LoadTear` -> `MarkUnreached` -> `ToppleEdgeFill` -> `ToppleScan` -> `AdriftScan` -> `ExtractPieces`
/// -> `Done` in bounded work budgets via [`SupportJob::step`]. Uses `loose_bits_pruned`'s active
/// non-vertical bounding box and frees phase buffers early to avoid 50+ MB Wasm spikes (#259, #332).
pub struct SupportJob {
    region: Region,
    shove: Option<([i32; 3], i32)>,
    max_bodies: usize,
    edits_gen_at: u64,
    gather_fill_gen: u64,
    active_ny: usize,
    active_n: usize,
    words_x: usize,
    layer_words: usize,
    total_words: usize,
    pack: bool,
    pruned: bool,
    phase: SupportPhase,

    // Deferred sector-gathering cursor (column-major: sz outer, sx mid, sy inner).
    gather_sx0: i32,
    gather_sx1: i32,
    gather_sy0: i32,
    gather_sy1: i32,
    gather_sz0: i32,
    gather_sz1: i32,
    gather_sx: i32,
    gather_sy: i32,
    gather_sz: i32,
    gather_done: usize,
    gather_total: usize,
    // Sectors queued for re-gather when a fill/regrow mutation overlaps an active multi-slice Gather (#259).
    repair_sectors: Vec<[i32; 3]>,
    repair_idx: usize,
    repair_rounds: u8,

    ground_bits: Vec<u64>,
    built_bits: Vec<u64>,
    non_vert_built_bits: Vec<u64>,
    non_ground_bits: Vec<u64>,
    loose_bits: Vec<u64>,
    standing_bits: Vec<u64>,
    edge_bits: Vec<u64>,
    seen_bits: Vec<u64>,
    vert_prev: Vec<u64>,

    // Pruned active non-vertical bounding box (`nx0..nx1`, etc.) and 1-cell padded sub-box (`sx0..sx1`).
    nv_count: usize,
    nx0: usize,
    nx1: usize,
    ny0: usize,
    ny1: usize,
    nz0: usize,
    nz1: usize,
    sx0: usize,
    sx1: usize,
    sy0: usize,
    sy1: usize,
    sz0: usize,
    sz1: usize,
    snx: usize,
    sny: usize,
    snz: usize,
    slayer: usize,

    cost_enc: Vec<u8>,
    join: Vec<u8>,
    load: Vec<u32>,
    sub_out: Vec<u8>,
    order: Vec<u32>,
    anchors: Vec<u32>,
    loaded_cols: Vec<u32>,
    waiting: Vec<std::collections::VecDeque<u32>>,

    seed_y: usize,
    seed_z: usize,
    any_built: bool,
    all_vert_supported: bool,
    built_count: usize,

    frontier_pass: u8,
    frontier_word: usize,
    frontier_steps_done: usize,
    frontier_steps_total: usize,
    frontier_y: usize,
    frontier_z: usize,
    frontier_wx: usize,
    frontier_count: usize,

    cur_cost: usize,
    load_idx: usize,
    col_idx: usize,
    tear_idx: usize,

    mark_word: usize,
    mark_steps_done: usize,
    mark_steps_total: usize,
    mark_y: usize,
    mark_z: usize,
    mark_wx: usize,
    any_loose: bool,

    edge_init_word: usize,
    edge_init_y: usize,
    edge_init_z: usize,
    edge_init_wx: usize,
    edge_init_done: bool,
    any_edge_seed: bool,
    any_interior_standing: bool,
    edge_fill_y: usize,
    edge_fill_forward: bool,
    edge_fill_changed: bool,
    edge_fill_layers_done: usize,

    scan_word: usize,
    scan_y: usize,
    scan_z: usize,
    scan_wx: usize,
    in_component: bool,
    any_freestanding: bool,
    stack: Vec<u32>,
    comp_cells: Vec<u32>,
    comp_edge: bool,
    levels: Vec<(f64, f64, f64, [usize; 2], [usize; 2], f64)>,
    feet: Vec<([usize; 2], [usize; 2])>,
    adrift_hard: usize,
    adrift_near: i64,

    pieces: Vec<Loose>,
    dust: Vec<Run>,
    phone: bool,
    crush_tag: u32,
    /// A rehire can recover missing stock cuts, never release rubble again.
    pub(crate) display_only: bool,
}

impl SupportJob {
    fn empty_with(region: Region, shove: Option<([i32; 3], i32)>, max_bodies: usize, edits_gen_at: u64) -> Self {
        SupportJob {
            region,
            shove,
            max_bodies,
            edits_gen_at,
            gather_fill_gen: edits_gen_at,
            active_ny: 0,
            active_n: 0,
            words_x: 0,
            layer_words: 0,
            total_words: 0,
            pack: false,
            pruned: false,
            phase: SupportPhase::Done,
            gather_sx0: 0,
            gather_sx1: -1,
            gather_sy0: 0,
            gather_sy1: -1,
            gather_sz0: 0,
            gather_sz1: -1,
            gather_sx: 0,
            gather_sy: 0,
            gather_sz: 0,
            gather_done: 0,
            gather_total: 0,
            repair_sectors: Vec::new(),
            repair_idx: 0,
            repair_rounds: 0,
            ground_bits: Vec::new(),
            built_bits: Vec::new(),
            non_vert_built_bits: Vec::new(),
            non_ground_bits: Vec::new(),
            loose_bits: Vec::new(),
            standing_bits: Vec::new(),
            edge_bits: Vec::new(),
            seen_bits: Vec::new(),
            vert_prev: Vec::new(),
            nv_count: 0,
            nx0: 0,
            nx1: 0,
            ny0: 0,
            ny1: 0,
            nz0: 0,
            nz1: 0,
            sx0: 0,
            sx1: 0,
            sy0: 0,
            sy1: 0,
            sz0: 0,
            sz1: 0,
            snx: 0,
            sny: 0,
            snz: 0,
            slayer: 0,
            cost_enc: Vec::new(),
            join: Vec::new(),
            load: Vec::new(),
            sub_out: Vec::new(),
            order: Vec::new(),
            anchors: Vec::new(),
            loaded_cols: Vec::new(),
            waiting: Vec::new(),
            seed_y: 0,
            seed_z: 0,
            any_built: false,
            all_vert_supported: true,
            built_count: 0,
            frontier_pass: 0,
            frontier_word: 0,
            frontier_steps_done: 0,
            frontier_steps_total: 0,
            frontier_y: 0,
            frontier_z: 0,
            frontier_wx: 0,
            frontier_count: 0,
            cur_cost: 0,
            load_idx: 0,
            col_idx: 0,
            tear_idx: 0,
            mark_word: 0,
            mark_steps_done: 0,
            mark_steps_total: 0,
            mark_y: 0,
            mark_z: 0,
            mark_wx: 0,
            any_loose: false,
            edge_init_word: 0,
            edge_init_y: 0,
            edge_init_z: 0,
            edge_init_wx: 0,
            edge_init_done: false,
            any_edge_seed: false,
            any_interior_standing: false,
            edge_fill_y: 0,
            edge_fill_forward: true,
            edge_fill_changed: false,
            edge_fill_layers_done: 0,
            scan_word: 0,
            scan_y: 0,
            scan_z: 0,
            scan_wx: 0,
            in_component: false,
            any_freestanding: false,
            stack: Vec::new(),
            comp_cells: Vec::new(),
            comp_edge: false,
            levels: Vec::new(),
            feet: Vec::new(),
            adrift_hard: 0,
            adrift_near: i64::MAX,
            pieces: Vec::new(),
            dust: Vec::new(),
            phone: false,
            crush_tag: 0,
            display_only: false,
        }
    }

    #[inline]
    pub(crate) fn set_phone(&mut self, phone: bool) {
        self.phone = phone;
    }

    #[inline]
    pub(crate) fn set_crush_tag(&mut self, tag: u32) {
        self.crush_tag = tag;
    }

    #[inline]
    pub(crate) fn crush_tag(&self) -> u32 {
        self.crush_tag
    }

    /// Creates a new incremental support job for an already-gathered `region` with optional blast `shove` `(centre, radius)`.
    pub fn new(region: Region, shove: Option<([i32; 3], i32)>) -> Self {
        let mut job = Self::empty_with(region, shove, usize::MAX, 0);
        job.init_after_gather();
        job
    }

    /// Creates a deferred incremental support job covering `[low, low + size)` without allocating
    /// the `Region` or bitsets until [`SupportJob::gather_step`] begins at the head of the queue (#259).
    pub(crate) fn new_deferred(
        low: [i32; 3],
        size: [usize; 3],
        shove: Option<([i32; 3], i32)>,
        max_bodies: usize,
        edits_gen_at: u64,
    ) -> Self {
        let region = Region { low, size, cells: Vec::new() };
        let mut job = Self::empty_with(region, shove, max_bodies, edits_gen_at);
        if size[0] == 0 || size[1] == 0 || size[2] == 0 {
            job.phase = SupportPhase::Done;
            return job;
        }
        let s = SIDE as i32;
        let high = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        job.gather_sx0 = low[0].div_euclid(s);
        job.gather_sx1 = (high[0] - 1).div_euclid(s);
        job.gather_sy0 = low[1].div_euclid(s);
        job.gather_sy1 = (high[1] - 1).div_euclid(s);
        job.gather_sz0 = low[2].div_euclid(s);
        job.gather_sz1 = (high[2] - 1).div_euclid(s);
        job.gather_sx = job.gather_sx0;
        job.gather_sy = job.gather_sy0;
        job.gather_sz = job.gather_sz0;
        job.gather_total = (job.gather_sx1 - job.gather_sx0 + 1) as usize
            * (job.gather_sy1 - job.gather_sy0 + 1) as usize
            * (job.gather_sz1 - job.gather_sz0 + 1) as usize;
        job.phase = if job.gather_total == 0 { SupportPhase::Done } else { SupportPhase::Gather };
        job
    }

    #[cfg(test)]
    pub(crate) fn phase_name(&self) -> &'static str {
        match self.phase {
            SupportPhase::Gather => "Gather",
            SupportPhase::SeedPack => "SeedPack",
            SupportPhase::SeedFrontier => "SeedFrontier",
            SupportPhase::Propagate => "Propagate",
            SupportPhase::LoadAccum => "LoadAccum",
            SupportPhase::ColumnBearing => "ColumnBearing",
            SupportPhase::LoadTear => "LoadTear",
            SupportPhase::MarkUnreached => "MarkUnreached",
            SupportPhase::ToppleEdgeFill => "ToppleEdgeFill",
            SupportPhase::ToppleScan => "ToppleScan",
            SupportPhase::AdriftScan => "AdriftScan",
            SupportPhase::ExtractPieces => "ExtractPieces",
            SupportPhase::Done => "Done",
        }
    }

    #[inline]
    pub(crate) fn needs_gather(&self) -> bool {
        self.phase == SupportPhase::Gather
    }

    #[inline]
    pub(crate) fn is_unstarted(&self) -> bool {
        self.phase == SupportPhase::Gather && self.gather_done == 0
    }

    #[inline]
    pub(crate) fn low(&self) -> [i32; 3] {
        self.region.low
    }

    #[inline]
    pub(crate) fn size(&self) -> [usize; 3] {
        self.region.size
    }

    #[inline]
    pub(crate) fn shove(&self) -> Option<([i32; 3], i32)> {
        self.shove
    }

    /// Approximate heap footprint of this incremental support job in bytes (#541).
    pub(crate) fn heap_bytes(&self) -> usize {
        self.region.cells.capacity() * std::mem::size_of::<Kind>()
            + self.repair_sectors.capacity() * 12
            + (self.ground_bits.capacity()
                + self.built_bits.capacity()
                + self.non_vert_built_bits.capacity()
                + self.non_ground_bits.capacity()
                + self.loose_bits.capacity()
                + self.standing_bits.capacity()
                + self.edge_bits.capacity()
                + self.seen_bits.capacity()
                + self.vert_prev.capacity())
                * 8
            + self.cost_enc.capacity()
            + self.join.capacity()
            + self.load.capacity() * 4
            + self.sub_out.capacity()
            + (self.order.capacity() + self.anchors.capacity() + self.loaded_cols.capacity() + self.stack.capacity() + self.comp_cells.capacity()) * 4
            + self.waiting.capacity() * std::mem::size_of::<std::collections::VecDeque<u32>>()
            + self.waiting.iter().map(|q| q.capacity() * 4).sum::<usize>()
            + self.pieces.capacity() * std::mem::size_of::<Loose>()
            + self.pieces.iter().map(|p| p.runs.capacity() * std::mem::size_of::<Run>()).sum::<usize>()
            + self.dust.capacity() * std::mem::size_of::<Run>()
    }

    /// Merges an overlapping incoming release box into this job if it has not yet started gathering
    /// (`is_unstarted`) and the union fits within `max_dims`. Returns `true` when merged (#259).
    pub(crate) fn try_merge_unstarted(
        &mut self,
        low: [i32; 3],
        size: [usize; 3],
        shove: Option<([i32; 3], i32)>,
        max_bodies: usize,
        edits_gen_at: u64,
        max_dims: [usize; 3],
        crush_tag: u32,
    ) -> bool {
        if self.display_only || !self.is_unstarted() || self.crush_tag != crush_tag || size[0] == 0 || size[1] == 0 || size[2] == 0 {
            return false;
        }
        let a0 = self.region.low;
        let a1 = [
            a0[0] + self.region.size[0] as i32,
            a0[1] + self.region.size[1] as i32,
            a0[2] + self.region.size[2] as i32,
        ];
        let b0 = low;
        let b1 = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        if a0[0] >= b1[0] || b0[0] >= a1[0] || a0[1] >= b1[1] || b0[1] >= a1[1] || a0[2] >= b1[2] || b0[2] >= a1[2] {
            return false;
        }
        let u0 = [a0[0].min(b0[0]), a0[1].min(b0[1]), a0[2].min(b0[2])];
        let u1 = [a1[0].max(b1[0]), a1[1].max(b1[1]), a1[2].max(b1[2])];
        let usize_box = [(u1[0] - u0[0]) as usize, (u1[1] - u0[1]) as usize, (u1[2] - u0[2]) as usize];
        if usize_box[0] > max_dims[0] || usize_box[1] > max_dims[1] || usize_box[2] > max_dims[2] {
            return false;
        }
        // Only merge when the union genuinely saves volume (at least half of the smaller box lies inside the
        // overlap), so corner-grazing boxes never bloat a 112x144x112 box into a 192x224x192 box of cold sectors.
        let a_vol = self.region.size[0].saturating_mul(self.region.size[1]).saturating_mul(self.region.size[2]);
        let b_vol = size[0].saturating_mul(size[1]).saturating_mul(size[2]);
        let u_vol = usize_box[0].saturating_mul(usize_box[1]).saturating_mul(usize_box[2]);
        if u_vol > a_vol.max(b_vol).saturating_add(a_vol.min(b_vol) / 2) {
            return false;
        }
        // Preserve the stronger/wider blast shove (by radius) and the larger body budget so a small
        // fragmenting crush never downgrades a full rigid-body rocket blast (#259).
        let merged_shove = match (self.shove, shove) {
            (Some(a), Some(b)) => Some(if b.1 > a.1 { b } else { a }),
            (a, b) => a.or(b),
        };
        let merged_max = self.max_bodies.max(max_bodies);
        let was_phone = self.phone;
        let was_tag = self.crush_tag;
        *self = Self::new_deferred(u0, usize_box, merged_shove, merged_max, edits_gen_at);
        self.phone = was_phone;
        self.crush_tag = was_tag;
        true
    }

    #[inline]
    pub(crate) fn max_bodies(&self) -> usize {
        self.max_bodies
    }

    #[inline]
    pub(crate) fn edits_gen_at(&self) -> u64 {
        self.edits_gen_at
    }

    #[inline]
    pub(crate) fn gather_fill_gen(&self) -> u64 {
        self.gather_fill_gen
    }

    #[inline]
    pub(crate) fn can_start_repair(&self) -> bool {
        self.phase == SupportPhase::Gather
            && self.gather_done >= self.gather_total
            && self.repair_idx >= self.repair_sectors.len()
            && self.repair_rounds < 2
    }

    #[inline]
    pub(crate) fn has_repairs(&self) -> bool {
        self.repair_idx < self.repair_sectors.len()
    }

    pub(crate) fn set_repair_sectors(&mut self, sectors: Vec<[i32; 3]>, fill_gen: u64) {
        self.gather_fill_gen = fill_gen;
        if sectors.is_empty() {
            self.repair_sectors.clear();
            self.repair_idx = 0;
        } else {
            self.repair_sectors = sectors;
            self.repair_idx = 0;
            self.repair_rounds = self.repair_rounds.saturating_add(1);
        }
    }

    #[inline]
    pub(crate) fn is_gather_ready_to_finish(&self) -> bool {
        self.phase == SupportPhase::Gather
            && self.gather_done >= self.gather_total
            && self.repair_idx >= self.repair_sectors.len()
    }

    pub(crate) fn finish_gather(&mut self) {
        if self.phase != SupportPhase::Gather {
            return;
        }
        self.repair_sectors = Vec::new();
        self.repair_idx = 0;
        self.init_after_gather();
    }

    #[inline]
    pub(crate) fn sector_box(&self) -> ([i32; 3], [i32; 3]) {
        ([self.gather_sx0, self.gather_sy0, self.gather_sz0], [self.gather_sx1, self.gather_sy1, self.gather_sz1])
    }

    /// Runs one budgeted pass of sector gathering (main column-major pass, plus any queued seam-repair
    /// sectors) into `self.region`, without calling `init_after_gather()` so the caller can inspect
    /// `Ground::recent_mutations` for overlapping fills before transitioning `Gather -> SeedPack` (#259).
    ///
    /// `fill_sector(sx, sy, sz, regather, region)` returns `true` when it performed a cold `fill_of` and
    /// `false` on warm `kept` hits or unedited sky/earth fast-skips. Returns `(pass_complete, cold_used,
    /// fast_used, did_cold_work)`.
    pub(crate) fn gather_pass(
        &mut self,
        cold_budget: usize,
        fast_budget: usize,
        finish_column: bool,
        edit_gen: u64,
        mut fill_sector: impl FnMut(i32, i32, i32, bool, &mut Region) -> bool,
    ) -> (bool, usize, usize, bool) {
        if self.phase != SupportPhase::Gather {
            return (true, 0, 0, false);
        }
        if self.gather_done == 0 {
            let [nx, ny, nz] = self.region.size;
            let need = nx * ny * nz;
            self.region.cells = SUPPORT_SCRATCH.with_borrow_mut(|s| take_zeroed(&mut s.region_cells, need, 0));
            self.edits_gen_at = edit_gen;
            self.gather_fill_gen = edit_gen;
        }
        let cold_cap = cold_budget.max(1);
        let fast_cap = fast_budget.max(1);
        let mut cold_used = 0usize;
        let mut fast_used = 0usize;
        let mut col_was_cold = false;
        while self.gather_done < self.gather_total {
            let (sx, sy, sz) = (self.gather_sx, self.gather_sy, self.gather_sz);
            let is_cold = fill_sector(sx, sy, sz, false, &mut self.region);
            self.gather_done += 1;
            let mut col_done = false;
            self.gather_sy += 1;
            if self.gather_sy > self.gather_sy1 {
                self.gather_sy = self.gather_sy0;
                col_done = true;
                self.gather_sx += 1;
                if self.gather_sx > self.gather_sx1 {
                    self.gather_sx = self.gather_sx0;
                    self.gather_sz += 1;
                }
            }
            if is_cold {
                if finish_column {
                    col_was_cold = true;
                    if col_done {
                        cold_used += 1;
                        col_was_cold = false;
                        if cold_used >= cold_cap {
                            break;
                        }
                    }
                } else {
                    cold_used += 1;
                    if cold_used >= cold_cap {
                        break;
                    }
                }
            } else {
                fast_used += 1;
                if finish_column && col_done && col_was_cold {
                    cold_used += 1;
                    col_was_cold = false;
                    if cold_used >= cold_cap {
                        break;
                    }
                }
                if !col_was_cold && fast_used >= fast_cap {
                    break;
                }
            }
        }
        while self.gather_done >= self.gather_total
            && self.repair_idx < self.repair_sectors.len()
            && cold_used < cold_cap
            && !col_was_cold
            && fast_used < fast_cap
        {
            let [sx, sy, sz] = self.repair_sectors[self.repair_idx];
            let is_cold = fill_sector(sx, sy, sz, true, &mut self.region);
            self.repair_idx += 1;
            if is_cold {
                cold_used += 1;
            } else {
                fast_used += 1;
            }
        }
        let pass_complete = self.gather_done >= self.gather_total && self.repair_idx >= self.repair_sectors.len();
        (pass_complete, cold_used, fast_used, cold_used > 0 || col_was_cold)
    }

    fn init_after_gather(&mut self) {
        let [nx, ny, nz] = self.region.size;
        let layer = nx * nz;
        let active_ny = active_layers(&self.region);
        let active_n = active_ny * layer;
        let words_x = nx.div_ceil(64);
        let layer_words = words_x * nz;
        let total_words = layer_words * active_ny;
        self.active_ny = active_ny;
        self.active_n = active_n;
        self.words_x = words_x;
        self.layer_words = layer_words;
        self.total_words = total_words;
        self.pack = nx <= 1024 && ny <= 4096 && nz <= 1024;
        self.pruned = false;
        if active_n == 0 {
            self.phase = SupportPhase::Done;
            return;
        }
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            self.ground_bits = take_zeroed(&mut s.ground_bits, total_words, 0);
            self.built_bits = take_zeroed(&mut s.built_bits, total_words, 0);
            self.non_vert_built_bits = take_zeroed(&mut s.non_vert_built_bits, total_words, 0);
            self.non_ground_bits = take_zeroed(&mut s.non_ground_bits, total_words, 0);
            self.loose_bits = take_zeroed(&mut s.loose_bits, total_words, 0);
            self.vert_prev = take_zeroed(&mut s.vert_prev, layer_words, 0);
        });
        self.nv_count = 0;
        self.nx0 = nx;
        self.nx1 = 0;
        self.ny0 = active_ny;
        self.ny1 = 0;
        self.nz0 = nz;
        self.nz1 = 0;
        self.seed_y = 0;
        self.seed_z = 0;
        self.any_built = false;
        self.all_vert_supported = true;
        self.built_count = 0;
        self.phase = SupportPhase::SeedPack;
    }

    #[inline]
    fn to_sub(&self, x: usize, y: usize, z: usize) -> usize {
        (x - self.sx0) + self.snx * ((z - self.sz0) + self.snz * (y - self.sy0))
    }

    #[inline]
    fn advance_word_cursor(word: &mut usize, y: &mut usize, z: &mut usize, wx: &mut usize, words_x: usize, nz: usize) {
        *word += 1;
        *wx += 1;
        if *wx == words_x {
            *wx = 0;
            *z += 1;
            if *z == nz {
                *z = 0;
                *y += 1;
            }
        }
    }

    fn release_solver_buffers(&mut self) {
        if !self.phone {
            let _ = SUPPORT_SCRATCH.try_with(|cell| {
                if let Ok(mut s) = cell.try_borrow_mut() {
                    return_buf(&mut s.vert_prev, std::mem::take(&mut self.vert_prev), SCRATCH_BITS_CAP);
                    return_buf(&mut s.ground_bits, std::mem::take(&mut self.ground_bits), SCRATCH_BITS_CAP);
                    return_buf(&mut s.built_bits, std::mem::take(&mut self.built_bits), SCRATCH_BITS_CAP);
                    return_buf(&mut s.non_vert_built_bits, std::mem::take(&mut self.non_vert_built_bits), SCRATCH_BITS_CAP);
                    return_buf(&mut s.cost_enc, std::mem::take(&mut self.cost_enc), SCRATCH_U8_CAP);
                    return_buf(&mut s.join, std::mem::take(&mut self.join), SCRATCH_U8_CAP);
                    return_buf(&mut s.load, std::mem::take(&mut self.load), SCRATCH_U32_CAP);
                    return_buf(&mut s.sub_out, std::mem::take(&mut self.sub_out), SCRATCH_U8_CAP);
                    return_buf(&mut s.order, std::mem::take(&mut self.order), SCRATCH_U32_CAP);
                    return_buf(&mut s.anchors, std::mem::take(&mut self.anchors), SCRATCH_U32_CAP);
                    return_waiting(&mut s.waiting, std::mem::take(&mut self.waiting));
                }
            });
        }
        self.vert_prev = Vec::new();
        self.ground_bits = Vec::new();
        self.built_bits = Vec::new();
        self.non_vert_built_bits = Vec::new();
        self.cost_enc = Vec::new();
        self.join = Vec::new();
        self.load = Vec::new();
        self.sub_out = Vec::new();
        self.order = Vec::new();
        self.anchors = Vec::new();
        self.loaded_cols = Vec::new();
        self.waiting = Vec::new();
    }

    fn return_all_buffers_to_pool(&mut self) {
        self.release_solver_buffers();
        if !self.phone {
            let _ = SUPPORT_SCRATCH.try_with(|cell| {
                if let Ok(mut s) = cell.try_borrow_mut() {
                    return_buf(&mut s.region_cells, std::mem::take(&mut self.region.cells), SCRATCH_REGION_CAP);
                    return_buf(&mut s.non_ground_bits, std::mem::take(&mut self.non_ground_bits), SCRATCH_BITS_CAP);
                    return_buf(&mut s.loose_bits, std::mem::take(&mut self.loose_bits), SCRATCH_BITS_CAP);
                    return_buf(&mut s.standing_bits, std::mem::take(&mut self.standing_bits), SCRATCH_BITS_CAP);
                    return_buf(&mut s.edge_bits, std::mem::take(&mut self.edge_bits), SCRATCH_BITS_CAP);
                    return_buf(&mut s.seen_bits, std::mem::take(&mut self.seen_bits), SCRATCH_BITS_CAP);
                    return_buf(&mut s.stack, std::mem::take(&mut self.stack), SCRATCH_U32_CAP);
                    return_buf(&mut s.cells, std::mem::take(&mut self.comp_cells), SCRATCH_U32_CAP);
                    return_buf(&mut s.levels, std::mem::take(&mut self.levels), 1024);
                    return_buf(&mut s.feet, std::mem::take(&mut self.feet), 4096);
                }
            });
        } else {
            self.region.cells = Vec::new();
            self.non_ground_bits = Vec::new();
            self.loose_bits = Vec::new();
            self.standing_bits = Vec::new();
            self.edge_bits = Vec::new();
            self.seen_bits = Vec::new();
            self.stack = Vec::new();
            self.comp_cells = Vec::new();
            self.levels = Vec::new();
            self.feet = Vec::new();
        }
    }

    fn prepare_topple_edge_fill(&mut self) {
        self.release_solver_buffers();
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            self.standing_bits = take_zeroed(&mut s.standing_bits, self.total_words, 0);
            self.edge_bits = take_zeroed(&mut s.edge_bits, self.total_words, 0);
        });
        self.edge_init_word = 0;
        self.edge_init_y = 0;
        self.edge_init_z = 0;
        self.edge_init_wx = 0;
        self.edge_init_done = false;
        self.any_edge_seed = false;
        self.any_interior_standing = false;
        self.edge_fill_layers_done = 0;
        self.phase = SupportPhase::ToppleEdgeFill;
    }

    fn prepare_topple_scan(&mut self) {
        let pool = !self.phone;
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            return_buf_if(pool, &mut s.non_ground_bits, std::mem::take(&mut self.non_ground_bits), SCRATCH_BITS_CAP);
            if self.seen_bits.len() < self.total_words {
                self.seen_bits = take_zeroed(&mut s.seen_bits, self.total_words, 0);
            } else {
                self.seen_bits[..self.total_words].fill(0);
            }
            if self.stack.capacity() == 0 {
                self.stack = std::mem::take(&mut s.stack);
            }
            if self.comp_cells.capacity() == 0 {
                self.comp_cells = std::mem::take(&mut s.cells);
            }
            if self.levels.capacity() == 0 {
                self.levels = std::mem::take(&mut s.levels);
            }
            if self.feet.capacity() == 0 {
                self.feet = std::mem::take(&mut s.feet);
            }
        });
        self.scan_word = 0;
        self.scan_y = 0;
        self.scan_z = 0;
        self.scan_wx = 0;
        self.in_component = false;
        self.any_freestanding = false;
        self.stack.clear();
        self.comp_cells.clear();
        self.levels.clear();
        self.feet.clear();
        self.phase = SupportPhase::ToppleScan;
    }

    fn prepare_extract_pieces(&mut self) {
        let pool = !self.phone;
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            return_buf_if(pool, &mut s.standing_bits, std::mem::take(&mut self.standing_bits), SCRATCH_BITS_CAP);
            return_buf_if(pool, &mut s.edge_bits, std::mem::take(&mut self.edge_bits), SCRATCH_BITS_CAP);
            return_buf_if(pool, &mut s.non_ground_bits, std::mem::take(&mut self.non_ground_bits), SCRATCH_BITS_CAP);
            return_buf_if(pool, &mut s.levels, std::mem::take(&mut self.levels), 1024);
            return_buf_if(pool, &mut s.feet, std::mem::take(&mut self.feet), 4096);
            if !self.any_loose {
                return_buf_if(pool, &mut s.loose_bits, std::mem::take(&mut self.loose_bits), SCRATCH_BITS_CAP);
                return_buf_if(pool, &mut s.seen_bits, std::mem::take(&mut self.seen_bits), SCRATCH_BITS_CAP);
                return_buf_if(pool, &mut s.stack, std::mem::take(&mut self.stack), SCRATCH_U32_CAP);
                return_buf_if(pool, &mut s.cells, std::mem::take(&mut self.comp_cells), SCRATCH_U32_CAP);
            } else {
                if self.seen_bits.len() < self.total_words {
                    self.seen_bits = take_zeroed(&mut s.seen_bits, self.total_words, 0);
                } else {
                    self.seen_bits[..self.total_words].fill(0);
                }
                if self.stack.capacity() == 0 {
                    self.stack = std::mem::take(&mut s.stack);
                }
                if self.comp_cells.capacity() == 0 {
                    self.comp_cells = std::mem::take(&mut s.cells);
                }
            }
        });
        if !self.any_loose {
            self.phase = SupportPhase::Done;
            return;
        }
        self.scan_word = 0;
        self.scan_y = 0;
        self.scan_z = 0;
        self.scan_wx = 0;
        self.in_component = false;
        self.stack.clear();
        self.comp_cells.clear();
        self.phase = SupportPhase::ExtractPieces;
    }

    /// Advances the job by at most `budget_ops` work units. Returns `true` when finished.
    pub fn step(&mut self, budget_ops: usize) -> bool {
        if self.phase == SupportPhase::Done {
            return true;
        }
        if self.phase == SupportPhase::Gather {
            return false;
        }
        let mut remaining = budget_ops.max(1);
        let [nx, ny, nz] = self.region.size;
        let layer = nx * nz;
        let words_x = self.words_x;
        let layer_words = self.layer_words;
        let active_ny = self.active_ny;
        let pack = self.pack;

        while remaining > 0 && self.phase != SupportPhase::Done {
            match self.phase {
                SupportPhase::Gather => break,
                SupportPhase::SeedPack => {
                    let row_cost = nx.div_ceil(16).max(1);
                    let mut solid_stack = [0u64; 16];
                    let mut solid_heap: Vec<u64> = if words_x > 16 { vec![0u64; words_x] } else { Vec::new() };
                    let solid_row: &mut [u64] = if words_x <= 16 { &mut solid_stack[..words_x] } else { &mut solid_heap[..words_x] };
                    while self.seed_y < active_ny && remaining > 0 {
                        let y = self.seed_y;
                        let z = self.seed_z;
                        let yz_edge = y == 0 || z == 0 || z + 1 == nz;
                        let row = y * layer + z * nx;
                        let rw = z * words_x;
                        let yw_off = y * layer_words;
                        let w_off = yw_off + rw;
                        let (ab, av, bc) = if y == 0 {
                            pack_row_bits(
                                &self.region.cells[row..row + nx],
                                nx,
                                true,
                                None,
                                &mut self.vert_prev[rw..rw + words_x],
                                solid_row,
                                &mut self.ground_bits[w_off..w_off + words_x],
                                &mut self.built_bits[w_off..w_off + words_x],
                                &mut self.non_vert_built_bits[w_off..w_off + words_x],
                                Some(&mut self.non_ground_bits[w_off..w_off + words_x]),
                            )
                        } else {
                            let (prev_g, cur_g) = self.ground_bits.split_at_mut(yw_off);
                            let prev_row_g = &prev_g[yw_off - layer_words + rw..yw_off - layer_words + rw + words_x];
                            pack_row_bits(
                                &self.region.cells[row..row + nx],
                                nx,
                                yz_edge,
                                Some(prev_row_g),
                                &mut self.vert_prev[rw..rw + words_x],
                                solid_row,
                                &mut cur_g[rw..rw + words_x],
                                &mut self.built_bits[w_off..w_off + words_x],
                                &mut self.non_vert_built_bits[w_off..w_off + words_x],
                                Some(&mut self.non_ground_bits[w_off..w_off + words_x]),
                            )
                        };
                        self.any_built |= ab;
                        self.all_vert_supported &= av;
                        self.built_count += bc;
                        if y > 0 && !av {
                            for wx in 0..words_x {
                                let nv = self.non_vert_built_bits[w_off + wx];
                                if nv != 0 {
                                    self.nv_count += nv.count_ones() as usize;
                                    self.ny0 = self.ny0.min(y);
                                    self.ny1 = self.ny1.max(y + 1);
                                    self.nz0 = self.nz0.min(z);
                                    self.nz1 = self.nz1.max(z + 1);
                                    let lo_x = (wx << 6) + nv.trailing_zeros() as usize;
                                    let hi_x = (wx << 6) + 64 - nv.leading_zeros() as usize;
                                    self.nx0 = self.nx0.min(lo_x);
                                    self.nx1 = self.nx1.max(hi_x);
                                }
                            }
                        }
                        remaining = remaining.saturating_sub(row_cost);
                        self.seed_z += 1;
                        if self.seed_z == nz {
                            self.seed_z = 0;
                            self.seed_y += 1;
                        }
                    }
                    if self.seed_y == active_ny {
                        let pool = !self.phone;
                        SUPPORT_SCRATCH.with_borrow_mut(|s| {
                            return_buf_if(pool, &mut s.vert_prev, std::mem::take(&mut self.vert_prev), SCRATCH_BITS_CAP);
                        });
                        if !self.any_built {
                            self.release_solver_buffers();
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.non_ground_bits, std::mem::take(&mut self.non_ground_bits), SCRATCH_BITS_CAP);
                                return_buf_if(pool, &mut s.loose_bits, std::mem::take(&mut self.loose_bits), SCRATCH_BITS_CAP);
                            });
                            self.phase = SupportPhase::Done;
                        } else if self.all_vert_supported && active_ny <= MIN_BEARS {
                            self.prepare_topple_edge_fill();
                        } else if pack && self.nv_count > 0 && active_ny <= MIN_BEARS {
                            // Pruned active bounding-box path matching `loose_bits_pruned` bit-for-bit (#332).
                            self.pruned = true;
                            self.sx0 = self.nx0.saturating_sub(1);
                            self.sx1 = (self.nx1 + 1).min(nx);
                            self.sy0 = self.ny0.saturating_sub(1);
                            self.sy1 = (self.ny1 + 1).min(active_ny);
                            self.sz0 = self.nz0.saturating_sub(1);
                            self.sz1 = (self.nz1 + 1).min(nz);
                            self.snx = self.sx1 - self.sx0;
                            self.sny = self.sy1 - self.sy0;
                            self.snz = self.sz1 - self.sz0;
                            self.slayer = self.snx * self.snz;
                            let sub_n = self.slayer * self.sny;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                self.cost_enc = take_zeroed(&mut s.cost_enc, sub_n, 0);
                                self.join = take_zeroed(&mut s.join, sub_n, NONE);
                                self.waiting = take_waiting(&mut s.waiting);
                                self.anchors = std::mem::take(&mut s.anchors);
                                self.anchors.clear();
                                self.order = std::mem::take(&mut s.order);
                                self.order.clear();
                            });
                            let wx_lo = self.sx0 >> 6;
                            let wx_hi = (self.sx1 - 1) >> 6;
                            self.frontier_pass = 0;
                            self.frontier_y = self.sy0;
                            self.frontier_z = self.sz0;
                            self.frontier_wx = wx_lo;
                            self.frontier_steps_done = 0;
                            self.frontier_steps_total = 2 * self.sny * self.snz * (wx_hi - wx_lo + 1);
                            self.phase = SupportPhase::SeedFrontier;
                        } else {
                            // Full-region fallback (only for regions > 300 m tall or > 1024 wide).
                            self.pruned = false;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                self.cost_enc = take_zeroed(&mut s.cost_enc, self.active_n, 0);
                                self.join = take_zeroed(&mut s.join, self.active_n, NONE);
                                self.waiting = take_waiting(&mut s.waiting);
                                self.order = std::mem::take(&mut s.order);
                                self.order.clear();
                            });
                            self.frontier_word = 0;
                            self.frontier_y = 0;
                            self.frontier_z = 0;
                            self.frontier_wx = 0;
                            self.frontier_count = 0;
                            self.phase = SupportPhase::SeedFrontier;
                        }
                    }
                }
                SupportPhase::SeedFrontier => {
                    if self.pruned {
                        let wx_lo = self.sx0 >> 6;
                        let wx_hi = (self.sx1 - 1) >> 6;
                        let (sx0, sx1, sy0, sy1, sz0, sz1) = (self.sx0, self.sx1, self.sy0, self.sy1, self.sz0, self.sz1);
                        let (nx0, nx1, ny0, nz0, nz1) = (self.nx0, self.nx1, self.ny0, self.nz0, self.nz1);
                        let (snx, snz) = (self.snx, self.snz);
                        while self.frontier_pass < 2 && remaining > 0 {
                            let pass = self.frontier_pass;
                            let y = self.frontier_y;
                            let z = self.frontier_z;
                            let wx = self.frontier_wx;
                            let idx = y * layer_words + z * words_x + wx;
                            remaining = remaining.saturating_sub(1);
                            let vg = if pass == 0 {
                                self.ground_bits[idx]
                            } else {
                                self.built_bits[idx] & !self.non_vert_built_bits[idx]
                            };
                            if vg != 0 {
                                let nv = self.non_vert_built_bits[idx];
                                let nv_prev = if wx > 0 { self.non_vert_built_bits[idx - 1] } else { 0 };
                                let nv_next = if wx + 1 < words_x { self.non_vert_built_bits[idx + 1] } else { 0 };
                                let mut adj = ((nv << 1) | (nv_prev >> 63)) | ((nv >> 1) | (nv_next << 63));
                                if y > 0 {
                                    adj |= self.non_vert_built_bits[idx - layer_words];
                                }
                                if z > 0 {
                                    adj |= self.non_vert_built_bits[idx - words_x];
                                }
                                if z + 1 < nz {
                                    adj |= self.non_vert_built_bits[idx + words_x];
                                }
                                let mut seeds = vg & adj;
                                if seeds != 0 {
                                    let x_base = wx << 6;
                                    if x_base < sx0 {
                                        seeds &= !((1u64 << (sx0 - x_base)) - 1);
                                    }
                                    if x_base + 64 > sx1 {
                                        let keep = sx1 - x_base;
                                        if keep < 64 {
                                            seeds &= (1u64 << keep) - 1;
                                        }
                                    }
                                    let row = y * layer + z * nx;
                                    while seeds != 0 {
                                        let bit = seeds.trailing_zeros() as usize;
                                        seeds &= seeds - 1;
                                        let x = x_base + bit;
                                        let fi = row + x;
                                        let si = (x - sx0) + snx * ((z - sz0) + snz * (y - sy0));
                                        self.cost_enc[si] = 1; // cost 0
                                        self.join[si] = GROUND | 128;
                                        self.anchors.push(pack_xyz(x, y, z));
                                        remaining = remaining.saturating_sub(2);

                                        let src_kind = self.region.cells[fi];
                                        if rubble(src_kind) {
                                            continue;
                                        }
                                        let src_leaves = material(src_kind) == LEAVES;
                                        let cells = &self.region.cells;
                                        let non_vert_built_bits = &self.non_vert_built_bits;
                                        let cost_enc = &mut self.cost_enc;
                                        let join = &mut self.join;
                                        let waiting = &mut self.waiting;
                                        let mut seed_n = |nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8| {
                                            let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                            if (non_vert_built_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                                                return;
                                            }
                                            let fj = nx_c + nx * (nz_c + nz * ny_c);
                                            let kind = cells[fj];
                                            if rubble(kind) || (material(kind) == LEAVES) != src_leaves {
                                                return;
                                            }
                                            if more > spans(material(kind)) as usize {
                                                return;
                                            }
                                            let sj = (nx_c - sx0) + snx * ((nz_c - sz0) + snz * (ny_c - sy0));
                                            if more >= cost_enc[sj].wrapping_sub(1) as usize {
                                                return;
                                            }
                                            cost_enc[sj] = (more + 1) as u8;
                                            join[sj] = how;
                                            waiting[more].push_back(pack_xyz(nx_c, ny_c, nz_c));
                                        };
                                        if x > nx0 { seed_n(x - 1, y, z, 1, LEANS + 1) }
                                        if x + 1 < nx1 { seed_n(x + 1, y, z, 1, LEANS) }
                                        if z > nz0 { seed_n(x, y, z - 1, 1, LEANS + 3) }
                                        if z + 1 < nz1 { seed_n(x, y, z + 1, 1, LEANS + 2) }
                                        if y > ny0 { seed_n(x, y - 1, z, 2, HANGS) }
                                    }
                                }
                            }
                            self.frontier_steps_done += 1;
                            self.frontier_wx += 1;
                            if self.frontier_wx > wx_hi {
                                self.frontier_wx = wx_lo;
                                self.frontier_z += 1;
                                if self.frontier_z == sz1 {
                                    self.frontier_z = sz0;
                                    self.frontier_y += 1;
                                    if self.frontier_y == sy1 {
                                        self.frontier_y = sy0;
                                        self.frontier_pass += 1;
                                    }
                                }
                            }
                        }
                        if self.frontier_pass == 2 {
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.ground_bits, std::mem::take(&mut self.ground_bits), SCRATCH_BITS_CAP);
                            });
                            if self.anchors.is_empty() {
                                self.loose_bits.copy_from_slice(&self.non_vert_built_bits);
                                self.any_loose = true;
                                self.prepare_topple_edge_fill();
                            } else {
                                if self.order.capacity() < self.nv_count {
                                    self.order.reserve(self.nv_count - self.order.len());
                                }
                                self.cur_cost = 1;
                                self.phase = SupportPhase::Propagate;
                            }
                        }
                    } else {
                        while self.frontier_word < self.total_words && remaining > 0 {
                            let idx = self.frontier_word;
                            let y = self.frontier_y;
                            let z = self.frontier_z;
                            let wx = self.frontier_wx;
                            let mut seeds = frontier_seed_mask(
                                &self.ground_bits,
                                &self.built_bits,
                                active_ny,
                                nz,
                                words_x,
                                layer_words,
                                y,
                                z,
                                wx,
                                idx,
                            );
                            remaining = remaining.saturating_sub(1);
                            if seeds != 0 {
                                let row = y * layer + z * nx;
                                let x_base = wx << 6;
                                while seeds != 0 {
                                    let bit = seeds.trailing_zeros() as usize;
                                    seeds &= seeds - 1;
                                    let x = x_base + bit;
                                    let i = row + x;
                                    self.cost_enc[i] = 1; // cost 0
                                    self.join[i] = GROUND;
                                    self.waiting[0].push_back(if pack { pack_xyz(x, y, z) } else { i as u32 });
                                    self.frontier_count += 1;
                                    remaining = remaining.saturating_sub(1);
                                }
                            }
                            Self::advance_word_cursor(&mut self.frontier_word, &mut self.frontier_y, &mut self.frontier_z, &mut self.frontier_wx, words_x, nz);
                        }
                        if self.frontier_word == self.total_words {
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.ground_bits, std::mem::take(&mut self.ground_bits), SCRATCH_BITS_CAP);
                            });
                            if self.waiting[0].is_empty() {
                                self.mark_word = 0;
                                self.mark_y = 0;
                                self.mark_z = 0;
                                self.mark_wx = 0;
                                self.phase = SupportPhase::MarkUnreached;
                            } else {
                                let max_order = (self.built_count + self.waiting[0].len()).min(self.active_n);
                                if self.order.capacity() < max_order {
                                    self.order.reserve(max_order - self.order.len());
                                }
                                self.cur_cost = 0;
                                self.phase = SupportPhase::Propagate;
                            }
                        }
                    }
                }
                SupportPhase::Propagate => {
                    if self.pruned {
                        let (sx0, sy0, sz0, snx, snz) = (self.sx0, self.sy0, self.sz0, self.snx, self.snz);
                        let (nx0, nx1, ny0, ny1, nz0, nz1) = (self.nx0, self.nx1, self.ny0, self.ny1, self.nz0, self.nz1);
                        while self.cur_cost < 255 && remaining > 0 {
                            let c = self.cur_cost;
                            let Some(raw) = self.waiting[c].pop_front() else {
                                self.waiting[c] = std::collections::VecDeque::new();
                                self.cur_cost += 1;
                                continue;
                            };
                            let c_enc = (c + 1) as u8;
                            remaining = remaining.saturating_sub(3);
                            let (x, y, z) = unpack_xyz(raw);
                            let si = (x - sx0) + snx * ((z - sz0) + snz * (y - sy0));
                            if self.cost_enc[si] != c_enc || self.join[si] & 128 != 0 {
                                continue;
                            }
                            self.join[si] |= 128;
                            self.order.push(raw);
                            let fi = x + nx * (z + nz * y);
                            let src_kind = self.region.cells[fi];
                            let src_rubble = rubble(src_kind);
                            let src_leaves = material(src_kind) == LEAVES;
                            let cells = &self.region.cells;
                            let non_vert_built_bits = &self.non_vert_built_bits;
                            let cost_enc = &mut self.cost_enc;
                            let join = &mut self.join;
                            let waiting = &mut self.waiting;
                            let mut reach = |nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8| {
                                let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                if (non_vert_built_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                                    return;
                                }
                                let fj = nx_c + nx * (nz_c + nz * ny_c);
                                let kind = cells[fj];
                                let to = c + more;
                                let sj = (nx_c - sx0) + snx * ((nz_c - sz0) + snz * (ny_c - sy0));
                                if to >= cost_enc[sj].wrapping_sub(1) as usize || to > spans(material(kind)) as usize {
                                    return;
                                }
                                if more != 0 && (rubble(kind) || src_rubble) {
                                    return;
                                }
                                if more != 0 && (material(kind) == LEAVES) != src_leaves {
                                    return;
                                }
                                cost_enc[sj] = (to + 1) as u8;
                                join[sj] = how;
                                waiting[to].push_back(pack_xyz(nx_c, ny_c, nz_c));
                            };
                            if y + 1 < ny1 { reach(x, y + 1, z, 0, RESTS) }
                            if x > nx0 { reach(x - 1, y, z, 1, LEANS + 1) }
                            if x + 1 < nx1 { reach(x + 1, y, z, 1, LEANS) }
                            if z > nz0 { reach(x, y, z - 1, 1, LEANS + 3) }
                            if z + 1 < nz1 { reach(x, y, z + 1, 1, LEANS + 2) }
                            if y > ny0 { reach(x, y - 1, z, 2, HANGS) }
                        }
                        if self.cur_cost == 255 {
                            let sub_n = self.slayer * self.sny;
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_waiting_if(pool, &mut s.waiting, std::mem::take(&mut self.waiting));
                                self.load = take_zeroed(&mut s.load, sub_n, 0);
                            });
                            self.load_idx = self.order.len();
                            self.phase = SupportPhase::LoadAccum;
                        }
                    } else {
                        while self.cur_cost < 255 && remaining > 0 {
                            let c = self.cur_cost;
                            let Some(raw) = self.waiting[c].pop_front() else {
                                self.waiting[c] = std::collections::VecDeque::new();
                                self.cur_cost += 1;
                                continue;
                            };
                            let c_enc = (c + 1) as u8;
                            remaining = remaining.saturating_sub(3);

                            let (x, y, z, i) = if pack {
                                let (x, y, z) = unpack_xyz(raw);
                                (x, y, z, x + nx * (z + nz * y))
                            } else {
                                let i = raw as usize;
                                let (x, y, z) = self.region.place(i);
                                (x, y, z, i)
                            };
                            if self.cost_enc[i] != c_enc || self.join[i] & 128 != 0 {
                                continue;
                            }
                            self.join[i] |= 128;
                            self.order.push(i as u32);
                            let src_kind = self.region.cells[i];
                            let src_rubble = rubble(src_kind);
                            let src_leaves = material(src_kind) == LEAVES;
                            let cells = &self.region.cells;
                            let built_bits = &self.built_bits;
                            let non_vert_built_bits = &self.non_vert_built_bits;
                            let cost_enc = &mut self.cost_enc;
                            let join = &mut self.join;
                            let waiting = &mut self.waiting;
                            let mut reach = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8| {
                                let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let mask_bits = if more != 0 { non_vert_built_bits } else { built_bits };
                                if (mask_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                                    return;
                                }
                                let kind = cells[j];
                                let to = c + more;
                                if to >= cost_enc[j].wrapping_sub(1) as usize || to > spans(material(kind)) as usize {
                                    return;
                                }
                                if more != 0 && (rubble(kind) || src_rubble) {
                                    return;
                                }
                                if more != 0 && (material(kind) == LEAVES) != src_leaves {
                                    return;
                                }
                                cost_enc[j] = (to + 1) as u8;
                                join[j] = how;
                                let entry = if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 };
                                waiting[to].push_back(entry);
                            };
                            if y + 1 < active_ny { reach(i + layer, x, y + 1, z, 0, RESTS) }
                            if x > 0 { reach(i - 1, x - 1, y, z, 1, LEANS + 1) }
                            if x + 1 < nx { reach(i + 1, x + 1, y, z, 1, LEANS) }
                            if z > 0 { reach(i - nx, x, y, z - 1, 1, LEANS + 3) }
                            if z + 1 < nz { reach(i + nx, x, y, z + 1, 1, LEANS + 2) }
                            if y > 0 { reach(i - layer, x, y - 1, z, 2, HANGS) }
                        }
                        if self.cur_cost == 255 {
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_waiting_if(pool, &mut s.waiting, std::mem::take(&mut self.waiting));
                                self.load = take_zeroed(&mut s.load, self.active_n, 0);
                            });
                            self.load_idx = self.order.len();
                            self.phase = SupportPhase::LoadAccum;
                        }
                    }
                }
                SupportPhase::LoadAccum => {
                    if self.pruned {
                        let (snx, slayer) = (self.snx, self.slayer);
                        while self.load_idx > 0 && remaining > 0 {
                            self.load_idx -= 1;
                            remaining -= 1;
                            let raw = self.order[self.load_idx];
                            let (x, y, z) = unpack_xyz(raw);
                            let si = self.to_sub(x, y, z);
                            self.load[si] += 1;
                            let how = self.join[si] & 127;
                            let sh = holder_of(si, how, snx, slayer);
                            self.load[sh] += self.load[si];
                        }
                        if self.load_idx == 0 {
                            let sub_n = self.slayer * self.sny;
                            self.sub_out = SUPPORT_SCRATCH.with_borrow_mut(|s| take_zeroed(&mut s.sub_out, sub_n, 0));
                            self.loaded_cols.clear();
                            for &raw in &self.anchors {
                                let (x, y, z) = unpack_xyz(raw);
                                let si = self.to_sub(x, y, z);
                                if self.load[si] > 0 {
                                    let bw = y * layer_words + z * words_x + (x >> 6);
                                    if (self.built_bits[bw] & (1u64 << (x & 63))) != 0 {
                                        self.loaded_cols.push((x as u32) | ((z as u32) << 16));
                                    }
                                }
                            }
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.anchors, std::mem::take(&mut self.anchors), SCRATCH_U32_CAP);
                            });
                            if self.loaded_cols.is_empty() {
                                SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                    return_buf_if(pool, &mut s.built_bits, std::mem::take(&mut self.built_bits), SCRATCH_BITS_CAP);
                                });
                                self.tear_idx = 0;
                                self.phase = SupportPhase::LoadTear;
                            } else {
                                self.loaded_cols.sort_unstable();
                                self.loaded_cols.dedup();
                                self.col_idx = 0;
                                self.phase = SupportPhase::ColumnBearing;
                            }
                        }
                    } else {
                        while self.load_idx > 0 && remaining > 0 {
                            self.load_idx -= 1;
                            remaining -= 1;
                            let i = self.order[self.load_idx] as usize;
                            self.load[i] += 1;
                            let how = self.join[i] & 127;
                            if how != GROUND {
                                let h = holder_of(i, how, nx, layer);
                                self.load[h] += self.load[i];
                            }
                        }
                        if self.load_idx == 0 {
                            self.tear_idx = 0;
                            self.phase = SupportPhase::LoadTear;
                        }
                    }
                }
                SupportPhase::ColumnBearing => {
                    let col_cost = (active_ny / 4).max(1);
                    let (sx0, sx1, sy0, sy1, sz0, sz1) = (self.sx0, self.sx1, self.sy0, self.sy1, self.sz0, self.sz1);
                    while self.col_idx < self.loaded_cols.len() && remaining > 0 {
                        let col = self.loaded_cols[self.col_idx];
                        self.col_idx += 1;
                        remaining = remaining.saturating_sub(col_cost);
                        let x = (col & 0xFFFF) as usize;
                        let z = (col >> 16) as usize;
                        let wx = x >> 6;
                        let bit = 1u64 << (x & 63);
                        let mut in_v = false;
                        let mut run_top = 0usize;
                        let mut running_load = 0u32;
                        let mut tear_y: Option<usize> = None;
                        for y in (0..active_ny).rev() {
                            let bw = y * layer_words + z * words_x + wx;
                            let is_v = ((self.built_bits[bw] & !self.non_vert_built_bits[bw]) & bit) != 0;
                            if is_v {
                                if !in_v {
                                    in_v = true;
                                    run_top = y;
                                    running_load = 0;
                                    tear_y = None;
                                }
                                running_load += 1;
                                if x >= sx0 && x < sx1 && y >= sy0 && y < sy1 && z >= sz0 && z < sz1 {
                                    let si = self.to_sub(x, y, z);
                                    if self.join[si] == (GROUND | 128) {
                                        running_load += self.load[si];
                                    }
                                }
                                let fi = x + nx * (z + nz * y);
                                let below = self.region.cells[fi - layer];
                                if running_load > bears(material(below)) {
                                    tear_y = Some(y);
                                }
                            } else if in_v {
                                if let Some(ty) = tear_y {
                                    self.any_loose = true;
                                    for cy in ty..=run_top {
                                        self.loose_bits[cy * layer_words + z * words_x + wx] |= bit;
                                        if x >= sx0 && x < sx1 && cy >= sy0 && cy < sy1 && z >= sz0 && z < sz1 {
                                            let si = self.to_sub(x, cy, z);
                                            if self.join[si] == (GROUND | 128) {
                                                self.sub_out[si] = 1;
                                            }
                                        }
                                    }
                                }
                                in_v = false;
                            }
                        }
                    }
                    if self.col_idx == self.loaded_cols.len() {
                        self.loaded_cols = Vec::new();
                        let pool = !self.phone;
                        SUPPORT_SCRATCH.with_borrow_mut(|s| {
                            return_buf_if(pool, &mut s.built_bits, std::mem::take(&mut self.built_bits), SCRATCH_BITS_CAP);
                        });
                        self.tear_idx = 0;
                        self.phase = SupportPhase::LoadTear;
                    }
                }
                SupportPhase::LoadTear => {
                    if self.pruned {
                        let (snx, slayer) = (self.snx, self.slayer);
                        while self.tear_idx < self.order.len() && remaining > 0 {
                            let raw = self.order[self.tear_idx];
                            self.tear_idx += 1;
                            remaining -= 1;
                            let (x, y, z) = unpack_xyz(raw);
                            let si = self.to_sub(x, y, z);
                            let fi = x + nx * (z + nz * y);
                            let how = self.join[si] & 127;
                            let sh = holder_of(si, how, snx, slayer);
                            let fh = holder_of(fi, how, nx, layer);
                            let over = if how == RESTS {
                                self.load[si] > bears(material(self.region.cells[fh]))
                            } else {
                                self.load[si] > join_carries(material(self.region.cells[fi]), material(self.region.cells[fh]))
                            };
                            if self.sub_out[sh] != 0 || over {
                                self.sub_out[si] = 1;
                                self.loose_bits[y * layer_words + z * words_x + (x >> 6)] |= 1u64 << (x & 63);
                                self.any_loose = true;
                            }
                        }
                        if self.tear_idx == self.order.len() {
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.join, std::mem::take(&mut self.join), SCRATCH_U8_CAP);
                                return_buf_if(pool, &mut s.load, std::mem::take(&mut self.load), SCRATCH_U32_CAP);
                                return_buf_if(pool, &mut s.sub_out, std::mem::take(&mut self.sub_out), SCRATCH_U8_CAP);
                                return_buf_if(pool, &mut s.order, std::mem::take(&mut self.order), SCRATCH_U32_CAP);
                            });
                            let nwx_lo = self.nx0 >> 6;
                            let nwx_hi = (self.nx1 - 1) >> 6;
                            self.mark_y = self.ny0;
                            self.mark_z = self.nz0;
                            self.mark_wx = nwx_lo;
                            self.mark_steps_done = 0;
                            self.mark_steps_total = (self.ny1 - self.ny0) * (self.nz1 - self.nz0) * (nwx_hi - nwx_lo + 1);
                            self.phase = SupportPhase::MarkUnreached;
                        }
                    } else {
                        while self.tear_idx < self.order.len() && remaining > 0 {
                            let i = self.order[self.tear_idx] as usize;
                            self.tear_idx += 1;
                            remaining -= 1;
                            let how = self.join[i] & 127;
                            if how == GROUND {
                                continue;
                            }
                            let h = holder_of(i, how, nx, layer);
                            let over = if how == RESTS {
                                self.load[i] > bears(material(self.region.cells[h]))
                            } else {
                                self.load[i] > join_carries(material(self.region.cells[i]), material(self.region.cells[h]))
                            };
                            let h_loose = if !over && self.any_loose {
                                let (hx, hy, hz) = self.region.place(h);
                                (self.loose_bits[hy * layer_words + hz * words_x + (hx >> 6)] & (1u64 << (hx & 63))) != 0
                            } else {
                                false
                            };
                            if over || h_loose {
                                let (ix, iy, iz) = self.region.place(i);
                                self.loose_bits[iy * layer_words + iz * words_x + (ix >> 6)] |= 1u64 << (ix & 63);
                                self.any_loose = true;
                            }
                        }
                        if self.tear_idx == self.order.len() {
                            let pool = !self.phone;
                            SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                return_buf_if(pool, &mut s.join, std::mem::take(&mut self.join), SCRATCH_U8_CAP);
                                return_buf_if(pool, &mut s.load, std::mem::take(&mut self.load), SCRATCH_U32_CAP);
                                return_buf_if(pool, &mut s.order, std::mem::take(&mut self.order), SCRATCH_U32_CAP);
                            });
                            self.mark_word = 0;
                            self.mark_y = 0;
                            self.mark_z = 0;
                            self.mark_wx = 0;
                            self.phase = SupportPhase::MarkUnreached;
                        }
                    }
                }
                SupportPhase::MarkUnreached => {
                    if self.pruned {
                        let nwx_lo = self.nx0 >> 6;
                        let nwx_hi = (self.nx1 - 1) >> 6;
                        while self.mark_y < self.ny1 && remaining > 0 {
                            let y = self.mark_y;
                            let z = self.mark_z;
                            let wx = self.mark_wx;
                            let idx = y * layer_words + z * words_x + wx;
                            let mut b = self.non_vert_built_bits[idx];
                            remaining = remaining.saturating_sub(1);
                            if b != 0 {
                                let x_base = wx << 6;
                                let mut add_mask = 0u64;
                                while b != 0 {
                                    let bit = b.trailing_zeros() as usize;
                                    b &= b - 1;
                                    let x = x_base + bit;
                                    if self.cost_enc[self.to_sub(x, y, z)] == 0 {
                                        add_mask |= 1u64 << bit;
                                    }
                                    remaining = remaining.saturating_sub(1);
                                }
                                if add_mask != 0 {
                                    self.loose_bits[idx] |= add_mask;
                                    self.any_loose = true;
                                }
                            }
                            self.mark_steps_done += 1;
                            self.mark_wx += 1;
                            if self.mark_wx > nwx_hi {
                                self.mark_wx = nwx_lo;
                                self.mark_z += 1;
                                if self.mark_z == self.nz1 {
                                    self.mark_z = self.nz0;
                                    self.mark_y += 1;
                                }
                            }
                        }
                        if self.mark_y == self.ny1 {
                            self.prepare_topple_edge_fill();
                        }
                    } else {
                        while self.mark_word < self.total_words && remaining > 0 {
                            let w = self.mark_word;
                            let mut b = self.built_bits[w];
                            remaining = remaining.saturating_sub(1);
                            if b != 0 {
                                if self.cost_enc.is_empty() {
                                    self.loose_bits[w] |= b;
                                    self.any_loose = true;
                                } else {
                                    let base = self.mark_y * layer + self.mark_z * nx + (self.mark_wx << 6);
                                    let mut unreached = 0u64;
                                    while b != 0 {
                                        let bit = b.trailing_zeros() as usize;
                                        b &= b - 1;
                                        if self.cost_enc[base + bit] == 0 {
                                            unreached |= 1u64 << bit;
                                        }
                                        remaining = remaining.saturating_sub(1);
                                    }
                                    if unreached != 0 {
                                        self.loose_bits[w] |= unreached;
                                        self.any_loose = true;
                                    }
                                }
                            }
                            Self::advance_word_cursor(&mut self.mark_word, &mut self.mark_y, &mut self.mark_z, &mut self.mark_wx, words_x, nz);
                        }
                        if self.mark_word == self.total_words {
                            self.prepare_topple_edge_fill();
                        }
                    }
                }
                SupportPhase::ToppleEdgeFill => {
                    if !self.edge_init_done {
                        while self.edge_init_word < self.total_words && remaining > 0 {
                            let w = self.edge_init_word;
                            let s = self.non_ground_bits[w] & !self.loose_bits[w];
                            let e = s & border_word_mask(nx, ny, nz, self.edge_init_y, self.edge_init_z, self.edge_init_wx, words_x);
                            self.standing_bits[w] = s;
                            self.edge_bits[w] = e;
                            if e != 0 {
                                self.any_edge_seed = true;
                            }
                            if (s & !e) != 0 {
                                self.any_interior_standing = true;
                            }
                            remaining -= 1;
                            Self::advance_word_cursor(&mut self.edge_init_word, &mut self.edge_init_y, &mut self.edge_init_z, &mut self.edge_init_wx, words_x, nz);
                        }
                        if self.edge_init_word == self.total_words {
                            self.edge_init_done = true;
                            if !self.any_interior_standing {
                                self.prepare_extract_pieces();
                            } else if !self.any_edge_seed {
                                self.prepare_topple_scan();
                            } else {
                                self.edge_fill_y = 0;
                                self.edge_fill_forward = true;
                                self.edge_fill_changed = false;
                            }
                        }
                    } else {
                        let layer_cost = (layer_words / 4).max(1);
                        while remaining > 0 && self.phase == SupportPhase::ToppleEdgeFill {
                            if self.edge_fill_forward {
                                self.edge_fill_changed |= bit_reach_layer_raw(&self.standing_bits, &mut self.edge_bits, active_ny, nz, words_x, self.edge_fill_y, true);
                                self.edge_fill_y += 1;
                                if self.edge_fill_y == active_ny {
                                    self.edge_fill_forward = false;
                                }
                            } else {
                                self.edge_fill_y -= 1;
                                self.edge_fill_changed |= bit_reach_layer_raw(&self.standing_bits, &mut self.edge_bits, active_ny, nz, words_x, self.edge_fill_y, false);
                                if self.edge_fill_y == 0 {
                                    if self.edge_fill_changed {
                                        self.edge_fill_changed = false;
                                        self.edge_fill_forward = true;
                                    } else {
                                        self.prepare_topple_scan();
                                    }
                                }
                            }
                            self.edge_fill_layers_done += 1;
                            remaining = remaining.saturating_sub(layer_cost);
                        }
                    }
                }
                SupportPhase::ToppleScan => {
                    while remaining > 0 {
                        if !self.in_component {
                            if self.scan_word >= self.total_words {
                                if self.shove.is_some() && self.any_freestanding {
                                    self.seen_bits[..self.total_words].fill(0);
                                    self.scan_word = 0;
                                    self.scan_y = 0;
                                    self.scan_z = 0;
                                    self.scan_wx = 0;
                                    self.in_component = false;
                                    self.stack.clear();
                                    self.comp_cells.clear();
                                    self.phase = SupportPhase::AdriftScan;
                                } else {
                                    self.prepare_extract_pieces();
                                }
                                break;
                            }
                            let w = self.scan_word;
                            let cand = self.standing_bits[w] & !self.edge_bits[w] & !self.seen_bits[w];
                            if cand == 0 {
                                remaining -= 1;
                                Self::advance_word_cursor(&mut self.scan_word, &mut self.scan_y, &mut self.scan_z, &mut self.scan_wx, words_x, nz);
                                continue;
                            }
                            self.any_freestanding = true;
                            let bit = cand.trailing_zeros() as usize;
                            self.seen_bits[w] |= 1u64 << bit;
                            let sx = (self.scan_wx << 6) + bit;
                            let start = self.scan_y * layer + self.scan_z * nx + sx;
                            self.comp_cells.clear();
                            self.levels.clear();
                            self.levels.resize(active_ny, (0.0, 0.0, 0.0, [usize::MAX; 2], [0; 2], 0.0));
                            self.feet.clear();
                            self.feet.resize(active_ny, ([usize::MAX; 2], [0; 2]));
                            self.stack.clear();
                            self.stack.push(if pack { pack_xyz(sx, self.scan_y, self.scan_z) } else { start as u32 });
                            self.in_component = true;
                        }
                        while let Some(raw) = self.stack.pop() {
                            remaining = remaining.saturating_sub(2);
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = self.region.place(i);
                                (x, cy, cz, i)
                            };
                            self.comp_cells.push(i as u32);
                            let stuff = material(self.region.cells[i]);
                            let m = weighs(stuff) as f64;
                            let l = &mut self.levels[cy];
                            l.0 += m;
                            l.1 += m * (x as f64 + 0.5);
                            l.2 += m * (cz as f64 + 0.5);
                            l.3 = [l.3[0].min(x), l.3[1].min(cz)];
                            l.4 = [l.4[0].max(x), l.4[1].max(cz)];
                            l.5 = l.5.max(leans(stuff) as f64);
                            if cy > 0 && is_ground(self.region.cells[i - layer]) {
                                let f = &mut self.feet[cy];
                                *f = ([f.0[0].min(x), f.0[1].min(cz)], [f.1[0].max(x), f.1[1].max(cz)]);
                            }
                            let standing_bits = &self.standing_bits;
                            let seen_bits = &mut self.seen_bits;
                            let stack = &mut self.stack;
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                            if remaining == 0 {
                                break;
                            }
                        }
                        if self.stack.is_empty() {
                            let (mut mass, mut mx, mut mz) = (0.0f64, 0.0f64, 0.0f64);
                            let mut hinge: Option<usize> = None;
                            let (mut low, mut high) = ([usize::MAX; 2], [0usize; 2]);
                            for ly in (0..active_ny).rev() {
                                let l = &self.levels[ly];
                                if l.0 == 0.0 {
                                    continue;
                                }
                                mass += l.0;
                                mx += l.1;
                                mz += l.2;
                                let (cx, cz_m) = (mx / mass, mz / mass);
                                let (lo, hi) = ([l.3[0].min(low[0]), l.3[1].min(low[1])], [l.4[0].max(high[0]), l.4[1].max(high[1])]);
                                if cx < lo[0] as f64 - l.5 || cx > hi[0] as f64 + 1.0 + l.5 || cz_m < lo[1] as f64 - l.5 || cz_m > hi[1] as f64 + 1.0 + l.5 {
                                    hinge = Some(ly);
                                }
                                (low, high) = ([low[0].min(self.feet[ly].0[0]), low[1].min(self.feet[ly].0[1])], [high[0].max(self.feet[ly].1[0]), high[1].max(self.feet[ly].1[1])]);
                            }
                            if let Some(from) = hinge {
                                let min_idx = from * layer;
                                for &i in self.comp_cells.iter() {
                                    let iu = i as usize;
                                    if iu >= min_idx {
                                        let (cx, cy, cz) = self.region.place(iu);
                                        let cw = cy * layer_words + cz * words_x + (cx >> 6);
                                        let cbit = 1u64 << (cx & 63);
                                        self.loose_bits[cw] |= cbit;
                                        self.standing_bits[cw] &= !cbit;
                                        self.any_loose = true;
                                    }
                                }
                                let ops = detach_unreached_below_hinge_bits(
                                    &self.region,
                                    active_ny,
                                    words_x,
                                    layer_words,
                                    from,
                                    &self.comp_cells,
                                    false,
                                    pack,
                                    &mut self.standing_bits,
                                    &mut self.loose_bits,
                                    &mut self.stack,
                                );
                                remaining = remaining.saturating_sub(ops);
                            }
                            self.in_component = false;
                        }
                    }
                }
                SupportPhase::AdriftScan => {
                    let Some((at, radius)) = self.shove else {
                        self.prepare_extract_pieces();
                        continue;
                    };
                    let centre = [at[0] - self.region.low[0], at[1] - self.region.low[1], at[2] - self.region.low[2]];
                    let reach = (2 * radius as i64).pow(2);
                    while remaining > 0 {
                        if !self.in_component {
                            if self.scan_word >= self.total_words {
                                self.prepare_extract_pieces();
                                break;
                            }
                            let w = self.scan_word;
                            let cand = self.standing_bits[w] & !self.edge_bits[w] & !self.seen_bits[w];
                            if cand == 0 {
                                remaining -= 1;
                                Self::advance_word_cursor(&mut self.scan_word, &mut self.scan_y, &mut self.scan_z, &mut self.scan_wx, words_x, nz);
                                continue;
                            }
                            let bit = cand.trailing_zeros() as usize;
                            self.seen_bits[w] |= 1u64 << bit;
                            let sx = (self.scan_wx << 6) + bit;
                            let start = self.scan_y * layer + self.scan_z * nx + sx;
                            self.comp_cells.clear();
                            self.adrift_hard = 0;
                            self.adrift_near = i64::MAX;
                            self.stack.clear();
                            self.stack.push(if pack { pack_xyz(sx, self.scan_y, self.scan_z) } else { start as u32 });
                            self.in_component = true;
                        }
                        while let Some(raw) = self.stack.pop() {
                            remaining = remaining.saturating_sub(2);
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = self.region.place(i);
                                (x, cy, cz, i)
                            };
                            self.comp_cells.push(i as u32);
                            self.adrift_hard += matches!(material(self.region.cells[i]), STEEL | GLASS | LAMP) as usize;
                            self.adrift_near = self.adrift_near.min(
                                (x as i64 - centre[0] as i64).pow(2)
                                    + (cy as i64 - centre[1] as i64).pow(2)
                                    + (cz as i64 - centre[2] as i64).pow(2),
                            );
                            let standing_bits = &self.standing_bits;
                            let seen_bits = &mut self.seen_bits;
                            let stack = &mut self.stack;
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                            if remaining == 0 {
                                break;
                            }
                        }
                        if self.stack.is_empty() {
                            if self.adrift_near <= reach && self.comp_cells.len() <= 20_000 && self.adrift_hard * 10 >= self.comp_cells.len() * 7 {
                                for &i in self.comp_cells.iter() {
                                    let (cx, cy, cz) = self.region.place(i as usize);
                                    let cw = cy * layer_words + cz * words_x + (cx >> 6);
                                    self.loose_bits[cw] |= 1u64 << (cx & 63);
                                    self.any_loose = true;
                                }
                            }
                            self.in_component = false;
                        }
                    }
                }
                SupportPhase::ExtractPieces => {
                    while remaining > 0 {
                        if !self.in_component {
                            if self.scan_word >= self.total_words {
                                let pool = !self.phone;
                                SUPPORT_SCRATCH.with_borrow_mut(|s| {
                                    return_buf_if(pool, &mut s.loose_bits, std::mem::take(&mut self.loose_bits), SCRATCH_BITS_CAP);
                                    return_buf_if(pool, &mut s.seen_bits, std::mem::take(&mut self.seen_bits), SCRATCH_BITS_CAP);
                                    return_buf_if(pool, &mut s.stack, std::mem::take(&mut self.stack), SCRATCH_U32_CAP);
                                    return_buf_if(pool, &mut s.cells, std::mem::take(&mut self.comp_cells), SCRATCH_U32_CAP);
                                });
                                self.phase = SupportPhase::Done;
                                break;
                            }
                            let w = self.scan_word;
                            let cand = self.loose_bits[w] & !self.seen_bits[w];
                            if cand == 0 {
                                remaining -= 1;
                                Self::advance_word_cursor(&mut self.scan_word, &mut self.scan_y, &mut self.scan_z, &mut self.scan_wx, words_x, nz);
                                continue;
                            }
                            let bit = cand.trailing_zeros() as usize;
                            self.seen_bits[w] |= 1u64 << bit;
                            let sx = (self.scan_wx << 6) + bit;
                            let start = self.scan_y * layer + self.scan_z * nx + sx;
                            self.comp_cells.clear();
                            self.comp_edge = false;
                            self.stack.clear();
                            self.stack.push(if pack { pack_xyz(sx, self.scan_y, self.scan_z) } else { start as u32 });
                            self.in_component = true;
                        }
                        while let Some(raw) = self.stack.pop() {
                            remaining = remaining.saturating_sub(2);
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = self.region.place(i);
                                (x, cy, cz, i)
                            };
                            self.comp_cells.push(i as u32);
                            self.comp_edge |= x == 0 || x + 1 == nx || cz == 0 || cz + 1 == nz || cy + 1 == ny;
                            let loose_bits = &self.loose_bits;
                            let seen_bits = &mut self.seen_bits;
                            let stack = &mut self.stack;
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (loose_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                            if remaining == 0 {
                                break;
                            }
                        }
                        if self.stack.is_empty() {
                            if !self.comp_edge && !self.comp_cells.is_empty() {
                                let runs = rows(&self.region, &mut self.comp_cells);
                                for &i in &self.comp_cells {
                                    self.region.cells[i as usize] = 0;
                                }
                                if self.comp_cells.len() < 4 {
                                    self.dust.extend(runs);
                                } else {
                                    let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
                                    for run in &runs {
                                        low = [low[0].min(run.x0), low[1].min(run.y), low[2].min(run.z)];
                                        high = [high[0].max(run.x1), high[1].max(run.y + 1), high[2].max(run.z + 1)];
                                    }
                                    self.pieces.push(Loose { runs, cells: self.comp_cells.len(), low, high });
                                }
                                remaining = remaining.saturating_sub(self.comp_cells.len());
                            }
                            self.in_component = false;
                        }
                    }
                }
                SupportPhase::Done => break,
            }
        }
        self.phase == SupportPhase::Done
    }

    /// Monotonic progress estimate in `0.0..=1.0`.
    pub fn progress(&self) -> f32 {
        if self.phase == SupportPhase::Done {
            return 1.0;
        }
        if self.phase == SupportPhase::Gather {
            return 0.20 * (self.gather_done as f32 / self.gather_total.max(1) as f32).clamp(0.0, 1.0);
        }
        let total_words = self.total_words.max(1) as f32;
        let p = match self.phase {
            SupportPhase::Gather | SupportPhase::Done => unreachable!(),
            SupportPhase::SeedPack => {
                let total_rows = (self.active_ny * self.region.size[2]).max(1) as f32;
                let done_rows = (self.seed_y * self.region.size[2] + self.seed_z) as f32;
                0.20 * (done_rows / total_rows).clamp(0.0, 1.0)
            }
            SupportPhase::SeedFrontier => {
                let frac = if self.pruned {
                    self.frontier_steps_done as f32 / self.frontier_steps_total.max(1) as f32
                } else {
                    self.frontier_word as f32 / total_words
                };
                0.20 + 0.05 * frac.clamp(0.0, 1.0)
            }
            SupportPhase::Propagate => {
                let denom = if self.pruned { self.nv_count } else { self.built_count + self.frontier_count }.max(1) as f32;
                0.25 + 0.30 * (self.order.len() as f32 / denom).clamp(0.0, 1.0)
            }
            SupportPhase::LoadAccum => {
                let denom = self.order.len().max(1) as f32;
                0.55 + 0.10 * ((self.order.len() - self.load_idx) as f32 / denom).clamp(0.0, 1.0)
            }
            SupportPhase::ColumnBearing => {
                let denom = self.loaded_cols.len().max(1) as f32;
                0.65 + 0.05 * (self.col_idx as f32 / denom).clamp(0.0, 1.0)
            }
            SupportPhase::LoadTear => {
                let denom = self.order.len().max(1) as f32;
                0.70 + 0.08 * (self.tear_idx as f32 / denom).clamp(0.0, 1.0)
            }
            SupportPhase::MarkUnreached => {
                let frac = if self.pruned {
                    self.mark_steps_done as f32 / self.mark_steps_total.max(1) as f32
                } else {
                    self.mark_word as f32 / total_words
                };
                0.78 + 0.04 * frac.clamp(0.0, 1.0)
            }
            SupportPhase::ToppleEdgeFill => {
                if !self.edge_init_done {
                    0.82 + 0.02 * (self.edge_init_word as f32 / total_words).clamp(0.0, 1.0)
                } else {
                    let passes = self.edge_fill_layers_done as f32 / (self.active_ny.max(1) as f32 * 2.0);
                    0.84 + 0.03 * (1.0 - 1.0 / (1.0 + passes))
                }
            }
            SupportPhase::ToppleScan => 0.87 + 0.05 * (self.scan_word as f32 / total_words).clamp(0.0, 1.0),
            SupportPhase::AdriftScan => 0.92 + 0.03 * (self.scan_word as f32 / total_words).clamp(0.0, 1.0),
            SupportPhase::ExtractPieces => 0.95 + 0.05 * (self.scan_word as f32 / total_words).clamp(0.0, 1.0),
        };
        if self.gather_total > 0 { 0.20 + 0.80 * p } else { p }
    }

    /// Consumes the job (completing any remaining work if called early) and returns the updated
    /// region, detached pieces, and dust runs.
    pub fn finish(mut self) -> (Region, Vec<Loose>, Vec<Run>) {
        debug_assert!(self.phase != SupportPhase::Gather, "SupportJob::finish called before Gather completed");
        while self.phase != SupportPhase::Gather && !self.step(usize::MAX / 2) {}
        let region = Region {
            low: self.region.low,
            size: self.region.size,
            cells: std::mem::take(&mut self.region.cells),
        };
        let pieces = std::mem::take(&mut self.pieces);
        let dust = std::mem::take(&mut self.dust);
        (region, pieces, dust)
    }

    /// Consumes a completed job, returning its multi-megabyte `Region` to `SUPPORT_SCRATCH` before returning `(pieces, dust)`.
    pub(crate) fn finish_pieces(mut self) -> (Vec<Loose>, Vec<Run>) {
        debug_assert!(self.phase == SupportPhase::Done, "SupportJob::finish_pieces called before Done");
        self.return_all_buffers_to_pool();
        let pieces = std::mem::take(&mut self.pieces);
        let dust = std::mem::take(&mut self.dust);
        (pieces, dust)
    }
}

impl Drop for SupportJob {
    fn drop(&mut self) {
        self.return_all_buffers_to_pool();
    }
}

/// Revalidates detached pieces and dust from an incremental [`SupportJob`] against the live world
/// (`live_kind(x, y, z, snap_kind) -> Kind`, returning `0` if cleared or the cell's current non-zero kind
/// if still solid). Cells already cleared by an overlapping blast are dropped (preventing phantom bodies);
/// solid cells whose kind changed mid-job (e.g. fire charring wood -> char) stay detached with their live
/// kind instead of being left floating; pieces partially eaten by a later edit are split into 6-connected
/// surviving components, with `< 4`-cell remnants downgraded to dust (#259, #332).
pub(crate) fn revalidate_loose(
    pieces: Vec<Loose>,
    dust: Vec<Run>,
    mut live_kind: impl FnMut(i32, i32, i32, Kind) -> Kind,
) -> (Vec<Loose>, Vec<Run>) {
    let mut out_dust: Vec<Run> = Vec::with_capacity(dust.len());
    for r in dust {
        let mut cur_k: Kind = 0;
        let mut cur_s = r.x0;
        for x in r.x0..r.x1 {
            let lk = live_kind(x, r.y, r.z, r.kind);
            if lk != cur_k {
                if cur_k != 0 {
                    out_dust.push(Run { x0: cur_s, x1: x, y: r.y, z: r.z, kind: cur_k });
                }
                cur_k = lk;
                cur_s = x;
            }
        }
        if cur_k != 0 {
            out_dust.push(Run { x0: cur_s, x1: r.x1, y: r.y, z: r.z, kind: cur_k });
        }
    }

    let mut out_pieces: Vec<Loose> = Vec::with_capacity(pieces.len());
    for p in pieces {
        let mut surv_runs: Vec<Run> = Vec::with_capacity(p.runs.len());
        let mut surv_cells = 0usize;
        let mut kind_changed = false;
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for r in &p.runs {
            let mut cur_k: Kind = 0;
            let mut cur_s = r.x0;
            for x in r.x0..r.x1 {
                let lk = live_kind(x, r.y, r.z, r.kind);
                if lk != 0 {
                    surv_cells += 1;
                    if lk != r.kind {
                        kind_changed = true;
                    }
                }
                if lk != cur_k {
                    if cur_k != 0 {
                        lo = [lo[0].min(cur_s), lo[1].min(r.y), lo[2].min(r.z)];
                        hi = [hi[0].max(x), hi[1].max(r.y + 1), hi[2].max(r.z + 1)];
                        surv_runs.push(Run { x0: cur_s, x1: x, y: r.y, z: r.z, kind: cur_k });
                    }
                    cur_k = lk;
                    cur_s = x;
                }
            }
            if cur_k != 0 {
                lo = [lo[0].min(cur_s), lo[1].min(r.y), lo[2].min(r.z)];
                hi = [hi[0].max(r.x1), hi[1].max(r.y + 1), hi[2].max(r.z + 1)];
                surv_runs.push(Run { x0: cur_s, x1: r.x1, y: r.y, z: r.z, kind: cur_k });
            }
        }
        if surv_cells == 0 {
            continue;
        }
        if surv_cells == p.cells {
            if !kind_changed {
                out_pieces.push(p);
            } else {
                out_pieces.push(Loose { runs: surv_runs, cells: p.cells, low: p.low, high: p.high });
            }
            continue;
        }
        if surv_cells < 4 {
            out_dust.extend(surv_runs);
            continue;
        }
        // Piece lost cells to an overlapping edit: split into 6-connected components so a blast through
        // the middle cannot leave two disconnected halves welded across air.
        let size = [(hi[0] - lo[0]) as usize, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize];
        let [nx, ny, nz] = size;
        let layer = nx * nz;
        let mut grid = grid_of(&surv_runs, lo, size);
        let mut stack: Vec<usize> = Vec::new();
        let mut comp: Vec<(usize, Kind)> = Vec::new();
        for start in 0..grid.len() {
            let k0 = grid[start];
            if k0 == 0 {
                continue;
            }
            comp.clear();
            grid[start] = 0;
            comp.push((start, k0));
            stack.push(start);
            while let Some(i) = stack.pop() {
                let x = i % nx;
                let y = i / layer;
                let z = (i % layer) / nx;
                let mut visit = |j: usize| {
                    let kj = grid[j];
                    if kj != 0 {
                        grid[j] = 0;
                        comp.push((j, kj));
                        stack.push(j);
                    }
                };
                if x > 0 { visit(i - 1); }
                if x + 1 < nx { visit(i + 1); }
                if z > 0 { visit(i - nx); }
                if z + 1 < nz { visit(i + nx); }
                if y > 0 { visit(i - layer); }
                if y + 1 < ny { visit(i + layer); }
            }
            comp.sort_unstable_by_key(|&(i, _)| i);
            let mut runs: Vec<Run> = Vec::new();
            let (mut clo, mut chi) = ([i32::MAX; 3], [i32::MIN; 3]);
            for &(i, k) in &comp {
                let wx = lo[0] + (i % nx) as i32;
                let wy = lo[1] + (i / layer) as i32;
                let wz = lo[2] + ((i % layer) / nx) as i32;
                clo = [clo[0].min(wx), clo[1].min(wy), clo[2].min(wz)];
                chi = [chi[0].max(wx + 1), chi[1].max(wy + 1), chi[2].max(wz + 1)];
                match runs.last_mut() {
                    Some(last) if last.y == wy && last.z == wz && last.x1 == wx && last.kind == k => last.x1 += 1,
                    _ => runs.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind: k }),
                }
            }
            if comp.len() < 4 {
                out_dust.extend(runs);
            } else {
                out_pieces.push(Loose { runs, cells: comp.len(), low: clo, high: chi });
            }
        }
    }
    (out_pieces, out_dust)
}

/// Lets everything in a region that is not held fall until it is. At most `rounds` times over: what lands may
/// leave something perched. The region is left as the world then stands.
#[cfg(test)]
pub fn settle(r: &mut Region, rounds: u32) -> Settled {
    let [nx, _, nz] = r.size;
    let (n, layer) = (r.cells.len(), nx * nz);
    let mut done = Settled { moves: Vec::new(), dust: 0 };
    let mut piece_of = vec![0u32; n];
    let mut seen_bits: Vec<u64> = Vec::new();
    for round in 0..rounds {
        let is_loose = loose(r);
        let pieces = pieces_of(r, &is_loose, &mut seen_bits, [true; 2]);
        // Crumbs are gone; pieces come out of the region, to be put back where they land.
        let mut falling: Vec<(Vec<u32>, Vec<Kind>)> = Vec::new();
        // A crumb swept away may have been what something rested on: that is a change too.
        let mut swept = false;
        for cells in pieces {
            if cells.is_empty() {
                continue;
            }
            if cells.len() < 4 {
                for &i in &cells {
                    r.cells[i as usize] = 0;
                }
                done.dust += cells.len();
                swept = true;
                continue;
            }
            let kinds = cells.iter().map(|&i| r.cells[i as usize]).collect();
            falling.push((cells, kinds));
        }
        if falling.is_empty() && !swept {
            break;
        }
        falling.sort_by_key(|(cells, _)| cells.iter().map(|&i| i as usize / layer).min().unwrap_or(0));
        let mut moved = swept;
        // Every piece leaves before any lands: a piece does not land on another still in the air above its place.
        let mut told: Vec<Vec<Run>> = Vec::new();
        for (cells, _) in falling.iter_mut() {
            told.push(rows(r, cells));
        }
        for (cells, _) in &falling {
            for &i in cells {
                r.cells[i as usize] = 0;
            }
        }
        for (f, (cells, kinds)) in falling.iter().enumerate() {
            let id = f as u32 + 1;
            for &i in cells {
                piece_of[i as usize] = id | 0x8000_0000;
            }
            // How far the piece can fall: the least room under any of its undersides.
            let mut drop = usize::MAX;
            for &i in cells {
                let i = i as usize;
                let y = i / layer;
                if y > 0 && piece_of[i - layer] == id | 0x8000_0000 {
                    continue;
                }
                let mut room = 0;
                while room < y && r.cells[i - (room + 1) * layer] == 0 && room < drop {
                    room += 1;
                }
                drop = drop.min(room);
                if drop == 0 {
                    break;
                }
            }
            for &i in cells {
                piece_of[i as usize] = 0;
            }
            for (k, &i) in cells.iter().enumerate() {
                r.cells[i as usize - drop * layer] = kinds[k];
            }
            if drop == 0 {
                continue;
            }
            moved = true;
            let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
            for run in &told[f] {
                low = [low[0].min(run.x0), low[1].min(run.y), low[2].min(run.z)];
                high = [high[0].max(run.x1), high[1].max(run.y + 1), high[2].max(run.z + 1)];
            }
            done.moves.push(Move { runs: std::mem::take(&mut told[f]), drop: drop as i32, round, cells: cells.len(), low, high });
        }
        if !moved {
            break;
        }
    }
    done
}

/// A piece's outside as faces, for drawing it while it falls: each a row of cell faces along x (or along z for the faces
/// that look along x). Two words a face: where it starts from the piece's low corner (10 bits each of x, y, z), then how
/// many cells long (8 bits), which axis it looks along (2), which way (1), and the kind (16).
#[cfg(test)]
pub fn faces(m: &Move) -> Vec<u32> {
    let size = [(m.high[0] - m.low[0]) as usize, (m.high[1] - m.low[1]) as usize, (m.high[2] - m.low[2]) as usize];
    faces_of(&grid_of(&m.runs, m.low, size), size)
}

/// Rows of cells as a box of cells laid out flat: x + across * (z + deep * y), from the box's low corner.
pub fn grid_of(runs: &[Run], low: [i32; 3], size: [usize; 3]) -> Vec<Kind> {
    let mut grid = vec![0 as Kind; size[0] * size[1] * size[2]];
    for run in runs {
        let (y, z) = ((run.y - low[1]) as usize, (run.z - low[2]) as usize);
        let row = size[0] * (z + size[2] * y);
        grid[row + (run.x0 - low[0]) as usize..row + (run.x1 - low[0]) as usize].fill(run.kind);
    }
    grid
}

/// The outside of a box of cells as faces (see `faces`).
pub fn faces_of(grid: &[Kind], size: [usize; 3]) -> Vec<u32> {
    let at = |x: usize, y: usize, z: usize| x + size[0] * (z + size[2] * y);
    let open = |x: i32, y: i32, z: i32| x < 0 || y < 0 || z < 0 || x >= size[0] as i32 || y >= size[1] as i32 || z >= size[2] as i32 || grid[at(x as usize, y as usize, z as usize)] == 0;
    let mut out: Vec<u32> = Vec::new();
    let mut put = |x: usize, y: usize, z: usize, len: usize, axis: u32, side: u32, kind: Kind| {
        out.push((x | y << 10 | z << 20) as u32);
        out.push(len as u32 | axis << 8 | side << 10 | (kind as u32) << 16);
    };
    // Faces that look up, down and along z, in rows along x.
    for (axis, dy, dz) in [(1u32, 1i32, 0i32), (1, -1, 0), (2, 0, 1), (2, 0, -1)] {
        let side = (dy + dz > 0) as u32;
        for y in 0..size[1] {
            for z in 0..size[2] {
                let mut x = 0;
                while x < size[0] {
                    let kind = grid[at(x, y, z)];
                    if kind == 0 || !open(x as i32, y as i32 + dy, z as i32 + dz) {
                        x += 1;
                        continue;
                    }
                    let mut end = x + 1;
                    while end < size[0] && end - x < 255 && grid[at(end, y, z)] == kind && open(end as i32, y as i32 + dy, z as i32 + dz) {
                        end += 1;
                    }
                    put(x, y, z, end - x, axis, side, kind);
                    x = end;
                }
            }
        }
    }
    // Faces that look along x, in rows along z.
    for dx in [1i32, -1] {
        for y in 0..size[1] {
            for x in 0..size[0] {
                let mut z = 0;
                while z < size[2] {
                    let kind = grid[at(x, y, z)];
                    if kind == 0 || !open(x as i32 + dx, y as i32, z as i32) {
                        z += 1;
                        continue;
                    }
                    let mut end = z + 1;
                    while end < size[2] && end - z < 255 && grid[at(x, y, end)] == kind && open(x as i32 + dx, y as i32, end as i32) {
                        end += 1;
                    }
                    put(x, y, z, end - z, 0, (dx > 0) as u32, kind);
                    z = end;
                }
            }
        }
    }
    out
}

// ── Structural Stress Propagation, Ductile Yield vs Brittle Shear & Pancaking (#601) ───────

/// High-level structural class for material-weighted stress, yield bending, and shear failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StructuralMaterialClass {
    Steel,
    Concrete,
    Brick,
    Wood,
    Other,
}

/// Structural failure regime classified for a loaded cell or joint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum StructuralFailureMode {
    #[default]
    Intact,
    /// Loaded past audible creak threshold but still structurally holding.
    Creaking,
    /// Ductile material (steel/wood) past its yield point: bends plastically rather than snapping immediately.
    PlasticYield,
    /// Brittle material (masonry/concrete/glass) overloaded in shear or cantilever tension: fractures cleanly.
    BrittleShear,
    /// Vertical bearing capacity exceeded: crushes / pancakes downward.
    CompressionCrush,
}

/// Material structural capacities in Voxelwright units (1 cell = 10 cm, mass in kg, moment in kg·cells).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StructuralProps {
    pub class: StructuralMaterialClass,
    pub density_kg: f32,
    /// Vertical compressive bearing limit per cell (kg).
    pub compressive_capacity_kg: f32,
    /// Transverse shear load limit per cell join (kg).
    pub shear_capacity_kg: f32,
    /// Cantilever bending moment limit per cell join (kg·cells).
    pub cantilever_moment_capacity: f32,
    /// Ductility in `0.0..=1.0` (`>= 0.25` yields plastically before rupture; `< 0.25` fails by brittle shear).
    pub ductility: f32,
    /// Normalized stress ratio (`0..1`) where ductile plastic yield begins.
    pub yield_ratio: f32,
    /// Normalized stress ratio (`0..1`) above which stress-creak events emit.
    pub creak_threshold: f32,
}

/// Returns structural stress and ductility properties for a `kinds.rs` material id.
pub fn structural_props(mat: u8) -> StructuralProps {
    let density_kg = weighs(mat).max(0.05);
    match mat {
        STEEL => StructuralProps {
            class: StructuralMaterialClass::Steel,
            density_kg,
            compressive_capacity_kg: 240_000.0,
            shear_capacity_kg: 18_000.0,
            cantilever_moment_capacity: 14_000.0,
            ductility: 0.85,
            yield_ratio: 0.60,
            creak_threshold: 0.50,
        },
        CONCRETE | ROCK => StructuralProps {
            class: StructuralMaterialClass::Concrete,
            density_kg,
            compressive_capacity_kg: 48_000.0,
            shear_capacity_kg: 1_100.0,
            cantilever_moment_capacity: 2_400.0,
            ductility: 0.05,
            yield_ratio: 0.96,
            creak_threshold: 0.65,
        },
        BRICK | PLASTER => StructuralProps {
            class: StructuralMaterialClass::Brick,
            density_kg,
            compressive_capacity_kg: 8_000.0,
            shear_capacity_kg: 220.0,
            cantilever_moment_capacity: 420.0,
            ductility: 0.0,
            yield_ratio: 0.98,
            creak_threshold: 0.62,
        },
        WOOD | ROOFING => StructuralProps {
            class: StructuralMaterialClass::Wood,
            density_kg,
            compressive_capacity_kg: 6_000.0,
            shear_capacity_kg: 260.0,
            cantilever_moment_capacity: 750.0,
            ductility: 0.32,
            yield_ratio: 0.72,
            creak_threshold: 0.45,
        },
        GLASS => StructuralProps {
            class: StructuralMaterialClass::Other,
            density_kg,
            compressive_capacity_kg: 2_400.0,
            shear_capacity_kg: 90.0,
            cantilever_moment_capacity: 140.0,
            ductility: 0.0,
            yield_ratio: 0.99,
            creak_threshold: 0.70,
        },
        _ => {
            let cap = (bears(mat).min(1_000_000) as f32) * density_kg * 0.5;
            let carry = (carries(mat).min(100_000) as f32) * density_kg * 0.5;
            StructuralProps {
                class: StructuralMaterialClass::Other,
                density_kg,
                compressive_capacity_kg: cap.max(500.0),
                shear_capacity_kg: carry.max(80.0),
                cantilever_moment_capacity: (carry * 2.0).max(160.0),
                ductility: 0.05,
                yield_ratio: 0.95,
                creak_threshold: 0.68,
            }
        }
    }
}

/// Audible / visual structural stress-creak or imminent-failure event at a world cell.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StressCreakEvent {
    /// World cell coordinates `[x, y, z]`.
    pub pos: [i32; 3],
    /// `kinds.rs` material id of the stressed cell.
    pub material: u8,
    /// Normalized stress ratio (`>= creak_threshold`; `>= 1.0` indicates failure).
    pub stress: f32,
    /// Horizontal/hanging overhang reach from nearest vertical support, in cells.
    pub cantilever_cells: u16,
    /// Classified failure regime (`Creaking`, `PlasticYield`, `BrittleShear`, `CompressionCrush`).
    pub failure_mode: StructuralFailureMode,
    /// Unit bending axis (`cantilever_dir x down`) for ductile steel plastic hinge orientation.
    pub bend_axis: [f32; 3],
}

/// Per-cell material-weighted vertical load, cantilever bending moment, and failure classification.
#[derive(Debug, Clone)]
pub struct StressField {
    pub low: [i32; 3],
    pub size: [usize; 3],
    /// Normalized stress ratio per cell (`0.0` for air/ground; `>= 1.0` overloaded).
    pub stress: Vec<f32>,
    /// Material-weighted downward vertical/carried mass through each cell (kg).
    pub vertical_load_kg: Vec<f32>,
    /// Accumulated cantilever bending moment carried through each cell (kg·cells).
    pub cantilever_moment: Vec<f32>,
    /// Per-cell failure mode classification.
    pub failure_modes: Vec<StructuralFailureMode>,
    /// Spatially clustered, deterministically sorted stress-creak & imminent-failure events.
    pub creaks: Vec<StressCreakEvent>,
    /// Peak normalized stress across the entire region.
    pub max_stress: f32,
}

impl StressField {
    #[inline]
    pub fn at(&self, x: usize, y: usize, z: usize) -> usize {
        x + self.size[0] * (z + self.size[2] * y)
    }

    /// Reads the normalized stress at a world cell, or `0.0` if outside this region.
    pub fn stress_at_world(&self, cell: [i32; 3]) -> f32 {
        let rx = cell[0] - self.low[0];
        let ry = cell[1] - self.low[1];
        let rz = cell[2] - self.low[2];
        if rx < 0 || ry < 0 || rz < 0 {
            return 0.0;
        }
        let (x, y, z) = (rx as usize, ry as usize, rz as usize);
        if x >= self.size[0] || y >= self.size[1] || z >= self.size[2] {
            return 0.0;
        }
        self.stress[self.at(x, y, z)]
    }

    /// Returns all clustered events currently undergoing ductile plastic yield bending.
    pub fn yield_sites(&self) -> Vec<StressCreakEvent> {
        self.creaks
            .iter()
            .copied()
            .filter(|e| e.failure_mode == StructuralFailureMode::PlasticYield)
            .collect()
    }

    /// Returns all clustered events failing by brittle masonry shear.
    pub fn shear_sites(&self) -> Vec<StressCreakEvent> {
        self.creaks
            .iter()
            .copied()
            .filter(|e| e.failure_mode == StructuralFailureMode::BrittleShear)
            .collect()
    }

    /// Returns true if any cell in the field reached or exceeded `threshold`.
    #[inline]
    pub fn is_overstressed(&self, threshold: f32) -> bool {
        threshold.is_finite() && self.max_stress >= threshold
    }
}

/// Evaluates deterministic material-weighted vertical load, cantilever bending moment,
/// ductile steel yield vs brittle masonry shear classification, and clustered stress-creak events.
///
/// Uses pure arithmetic (no `libm` transcendentals inside the 3D grid loop) and deterministic
/// traversal order so identical voxel regions always yield identical stress fields and events.
pub fn analyze_stress(r: &Region) -> StressField {
    let [nx, ny, nz] = r.size;
    let layer = nx.saturating_mul(nz);
    let n = layer.saturating_mul(ny);
    if n == 0 || r.cells.len() < n {
        return StressField {
            low: r.low,
            size: r.size,
            stress: Vec::new(),
            vertical_load_kg: Vec::new(),
            cantilever_moment: Vec::new(),
            failure_modes: Vec::new(),
            creaks: Vec::new(),
            max_stress: 0.0,
        };
    }

    let mut cost = vec![UNREACHED; n];
    let mut join = vec![NONE; n];
    let mut waiting: Vec<std::collections::VecDeque<usize>> = (0..256)
        .map(|_| std::collections::VecDeque::new())
        .collect();

    // Seed grounded cells (bottom face, box borders, and natural ground materials) at cost 0.
    for y in 0..ny {
        let y_off = y * layer;
        for z in 0..nz {
            let row = y_off + z * nx;
            for x in 0..nx {
                let i = row + x;
                let k = r.cells[i];
                if k == 0 {
                    continue;
                }
                let on_edge = y == 0;
                if on_edge || is_ground(k) {
                    cost[i] = 0;
                    join[i] = GROUND;
                    waiting[0].push_back(i);
                }
            }
        }
    }

    // Multi-bucket Dijkstra identical to `support::loose`: vertical rest = +0, sideways = +1, hanging = +2.
    let mut order: Vec<usize> = Vec::with_capacity(n / 4 + 16);
    for c in 0..255usize {
        while let Some(i) = waiting[c].pop_front() {
            if cost[i] as usize != c || (join[i] & 128) != 0 {
                continue;
            }
            join[i] |= 128;
            order.push(i);
            let src_k = r.cells[i];
            let src_rubble = rubble(src_k);
            let src_leaves = material(src_k) == LEAVES;
            let x = i % nx;
            let y = i / layer;
            let z = (i % layer) / nx;

            let mut try_nb = |j: usize, more: usize, how: u8, w: &mut [std::collections::VecDeque<usize>]| {
                let nk = r.cells[j];
                if nk == 0 || is_ground(nk) {
                    return;
                }
                if more != 0 && (src_rubble || rubble(nk)) {
                    return;
                }
                if more != 0 && (material(nk) == LEAVES) != src_leaves {
                    return;
                }
                let to = c + more;
                if to >= cost[j] as usize || to > spans(material(nk)) as usize {
                    return;
                }
                cost[j] = to as u8;
                join[j] = how;
                w[to].push_back(j);
            };

            if y + 1 < ny {
                try_nb(i + layer, 0, RESTS, &mut waiting);
            }
            if x > 0 {
                try_nb(i - 1, 1, LEANS + 1, &mut waiting);
            }
            if x + 1 < nx {
                try_nb(i + 1, 1, LEANS, &mut waiting);
            }
            if z > 0 {
                try_nb(i - nx, 1, LEANS + 3, &mut waiting);
            }
            if z + 1 < nz {
                try_nb(i + nx, 1, LEANS + 2, &mut waiting);
            }
            if y > 0 {
                try_nb(i - layer, 2, HANGS, &mut waiting);
            }
        }
    }

    // Material-weighted back-propagation of vertical load (kg) and cantilever bending moment (kg·cells).
    let mut vertical_load_kg = vec![0.0f32; n];
    let mut cantilever_moment = vec![0.0f32; n];
    // Signed horizontal cantilever moment vector `(mx, mz)` for bending hinge axis calculation.
    let mut moment_x = vec![0.0f32; n];
    let mut moment_z = vec![0.0f32; n];
    let mut props_table = [structural_props(0); crate::kinds::MATERIALS as usize];
    for m in 0..crate::kinds::MATERIALS {
        props_table[m as usize] = structural_props(m);
    }

    for &i in order.iter().rev() {
        let k = r.cells[i];
        if k == 0 || is_ground(k) {
            continue;
        }
        let mat = material(k);
        let p = props_table[mat as usize];
        vertical_load_kg[i] += p.density_kg;
        let how = join[i] & 127;
        if how == GROUND || how == NONE {
            continue;
        }
        let h = holder_of(i, how, nx, layer);
        let carried_m = vertical_load_kg[i];
        vertical_load_kg[h] += carried_m;
        match how {
            // LEANS (3): child is at +x from holder (`h = i - 1`), lever arm = +X.
            3 => {
                cantilever_moment[h] += cantilever_moment[i] + carried_m;
                moment_x[h] += moment_x[i] + carried_m;
                moment_z[h] += moment_z[i];
            }
            // LEANS+1 (4): child is at -x from holder (`h = i + 1`), lever arm = -X.
            4 => {
                cantilever_moment[h] += cantilever_moment[i] + carried_m;
                moment_x[h] += moment_x[i] - carried_m;
                moment_z[h] += moment_z[i];
            }
            // LEANS+2 (5): child is at +z from holder (`h = i - nx`), lever arm = +Z.
            5 => {
                cantilever_moment[h] += cantilever_moment[i] + carried_m;
                moment_x[h] += moment_x[i];
                moment_z[h] += moment_z[i] + carried_m;
            }
            // LEANS+3 (6): child is at -z from holder (`h = i + nx`), lever arm = -Z.
            6 => {
                cantilever_moment[h] += cantilever_moment[i] + carried_m;
                moment_x[h] += moment_x[i];
                moment_z[h] += moment_z[i] - carried_m;
            }
            // HANGS (7): hanging tension carries a 1.5x tensile/bending penalty into the beam above.
            HANGS => {
                cantilever_moment[h] += cantilever_moment[i] + carried_m * 1.5;
                moment_x[h] += moment_x[i];
                moment_z[h] += moment_z[i];
            }
            // RESTS (2): vertical transfer passes accumulated cantilever moment into supporting column.
            _ => {
                cantilever_moment[h] += cantilever_moment[i] * 0.5;
                moment_x[h] += moment_x[i] * 0.5;
                moment_z[h] += moment_z[i] * 0.5;
            }
        }
    }

    let mut stress = vec![0.0f32; n];
    let mut failure_modes = vec![StructuralFailureMode::Intact; n];
    let mut max_stress = 0.0f32;
    // Cluster creak events into 4x4x4 cell buckets (deterministic BTreeMap) so a stressed beam emits
    // localized peak creaks rather than thousands of per-cell duplicates.
    let mut buckets: std::collections::BTreeMap<[i32; 3], StressCreakEvent> = std::collections::BTreeMap::new();

    for i in 0..n {
        let k = r.cells[i];
        if k == 0 || is_ground(k) {
            continue;
        }
        let mat = material(k);
        let p = props_table[mat as usize];
        let how = join[i] & 127;
        let v_load = vertical_load_kg[i];
        let m_load = cantilever_moment[i];

        // Unreached (floating / detached) cells have full shear/rupture stress.
        let (s_val, mode) = if cost[i] == UNREACHED {
            let mode = if p.ductility >= 0.25 {
                StructuralFailureMode::PlasticYield
            } else {
                StructuralFailureMode::BrittleShear
            };
            (1.5, mode)
        } else {
            let comp_ratio = v_load / p.compressive_capacity_kg.max(1.0);
            let is_lateral_join = matches!(how, 3..=6 | HANGS);
            let shear_ratio = if is_lateral_join {
                // Join shear strength is the stronger of the two joined materials' shear capacity.
                let h = holder_of(i, how, nx, layer);
                let h_mat = material(r.cells[h]);
                let shear_cap = p.shear_capacity_kg.max(props_table[h_mat as usize].shear_capacity_kg);
                v_load / shear_cap.max(1.0)
            } else {
                0.0
            };
            let bend_ratio = m_load / p.cantilever_moment_capacity.max(1.0);
            let lateral_ratio = shear_ratio.max(bend_ratio);
            let total = comp_ratio.max(lateral_ratio);

            let mode = if comp_ratio >= 1.0 && comp_ratio >= lateral_ratio {
                StructuralFailureMode::CompressionCrush
            } else if p.ductility >= 0.25 && lateral_ratio >= p.yield_ratio {
                StructuralFailureMode::PlasticYield
            } else if p.ductility < 0.25 && lateral_ratio >= 1.0 {
                StructuralFailureMode::BrittleShear
            } else if total >= p.creak_threshold {
                StructuralFailureMode::Creaking
            } else {
                StructuralFailureMode::Intact
            };
            (total, mode)
        };

        stress[i] = s_val;
        failure_modes[i] = mode;
        if s_val > max_stress {
            max_stress = s_val;
        }

        if mode != StructuralFailureMode::Intact {
            let x = i % nx;
            let y = i / layer;
            let z = (i % layer) / nx;
            let wpos = [r.low[0] + x as i32, r.low[1] + y as i32, r.low[2] + z as i32];
            let mx = moment_x[i];
            let mz = moment_z[i];
            let mlen = (mx * mx + mz * mz).sqrt();
            // Bend axis = normalize(cantilever_dir x [0, -1, 0]) = [-mz, 0, mx] / |m|
            let bend_axis = if mlen > 1e-5 {
                [-mz / mlen, 0.0, mx / mlen]
            } else {
                [0.0, 0.0, 1.0]
            };
            let ev = StressCreakEvent {
                pos: wpos,
                material: mat,
                stress: s_val,
                cantilever_cells: if cost[i] == UNREACHED { 0 } else { cost[i] as u16 },
                failure_mode: mode,
                bend_axis,
            };
            let bkey = [wpos[0] >> 2, wpos[1] >> 2, wpos[2] >> 2];
            match buckets.get_mut(&bkey) {
                Some(prev) => {
                    if ev.stress > prev.stress {
                        *prev = ev;
                    }
                }
                None => {
                    buckets.insert(bkey, ev);
                }
            }
        }
    }

    let mut creaks: Vec<StressCreakEvent> = buckets.into_values().collect();
    creaks.sort_unstable_by(|a, b| {
        b.stress
            .total_cmp(&a.stress)
            .then_with(|| (a.pos[1], a.pos[2], a.pos[0]).cmp(&(b.pos[1], b.pos[2], b.pos[0])))
    });
    if creaks.len() > 256 {
        creaks.truncate(256);
    }

    StressField {
        low: r.low,
        size: r.size,
        stress,
        vertical_load_kg,
        cantilever_moment,
        failure_modes,
        creaks,
        max_stress,
    }
}

/// One collapsed floor level recorded during upper-floor impact pancaking propagation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PancakeStage {
    /// World Y coordinate of the crushed storey floor.
    pub floor_y: i32,
    /// Number of slab cells sheared/punched through at this level.
    pub crushed_cells: usize,
    /// Mass (kg) detached from this storey and added to the falling pancake column.
    pub detached_mass_kg: f32,
    /// Remaining downward kinetic energy (`kg·cells²/s²`) after crushing through this floor.
    pub remaining_energy: f32,
}

/// Outcome of propagating a heavy upper-floor impact downward through lower storeys in a [`Region`].
#[derive(Default)]
pub struct PancakeResult {
    pub stages: Vec<PancakeStage>,
    pub total_crushed_cells: usize,
    pub accumulated_mass_kg: f32,
    pub released_pieces: Vec<Loose>,
    pub dust_runs: Vec<Run>,
    pub creaks: Vec<StressCreakEvent>,
}

/// Evaluates progressive upper-floor pancaking when a heavy detached chunk (`impact_mass_kg` moving
/// downward at `impact_speed` cells/s) strikes a floor slab inside `r` at world cell `impact_cell`.
///
/// Punches through compromised floor slabs storey-by-storey as long as cumulative falling kinetic energy
/// exceeds each slab's material shear/compressive fracture energy, detaching newly unsupported floors
/// via [`release`] and stopping cleanly at natural ground/bedrock or energy exhaustion.
pub fn evaluate_pancake_crush(
    r: &mut Region,
    impact_cell: [i32; 3],
    impact_mass_kg: f32,
    impact_speed: f32,
    impact_radius: i32,
) -> PancakeResult {
    let mut out = PancakeResult::default();
    if !impact_mass_kg.is_finite()
        || !impact_speed.is_finite()
        || impact_mass_kg <= 0.0
        || impact_speed <= 0.0
        || impact_radius <= 0
    {
        return out;
    }
    let [nx, ny, nz] = r.size;
    if nx == 0 || ny == 0 || nz == 0 || r.cells.len() < nx * ny * nz {
        return out;
    }
    let cx = impact_cell[0] - r.low[0];
    let cy = impact_cell[1] - r.low[1];
    let cz = impact_cell[2] - r.low[2];
    if cx < 0 || cy < 0 || cz < 0 || cx >= nx as i32 || cy >= ny as i32 || cz >= nz as i32 {
        return out;
    }

    const G_CELLS: f32 = 98.0;
    let rad = impact_radius.clamp(1, 12);
    let r2 = rad * rad;
    let mut falling_mass = impact_mass_kg;
    let mut speed = impact_speed;
    let mut energy = 0.5 * falling_mass * speed * speed;
    let mut y = cy;
    let mut dropped_air = 0i32;

    while y >= 0 && energy > 0.0 {
        // Count built non-ground cells in the punch footprint at layer `y`, and check for bedrock/ground.
        let mut built_cells: Vec<(usize, usize, u8)> = Vec::new();
        let mut hit_bedrock = false;
        let x0 = (cx - rad).max(0) as usize;
        let x1 = (cx + rad + 1).min(nx as i32) as usize;
        let z0 = (cz - rad).max(0) as usize;
        let z1 = (cz + rad + 1).min(nz as i32) as usize;
        for lz in z0..z1 {
            let dz = lz as i32 - cz;
            for lx in x0..x1 {
                let dx = lx as i32 - cx;
                if dx * dx + dz * dz > r2 {
                    continue;
                }
                let k = r.cells[r.at(lx, y as usize, lz)];
                if k == 0 {
                    continue;
                }
                if is_ground(k) {
                    hit_bedrock = true;
                } else {
                    built_cells.push((lx, lz, material(k)));
                }
            }
        }

        if hit_bedrock {
            break;
        }
        if built_cells.is_empty() {
            dropped_air += 1;
            y -= 1;
            continue;
        }

        // Convert free-fall drop between storeys into additional kinetic energy before striking this floor.
        if dropped_air > 0 {
            let drop_e = falling_mass * G_CELLS * dropped_air as f32;
            energy += drop_e;
            speed = (2.0 * energy / falling_mass.max(0.1)).sqrt();
            dropped_air = 0;
        }

        // Compute fracture work required to shear through this storey's footprint cells.
        let mut slab_mass = 0.0f32;
        let mut fracture_energy = 0.0f32;
        let mut dominant_mat = BRICK;
        let mut max_mat_weight = 0.0f32;
        for &(_, _, mat) in &built_cells {
            let p = structural_props(mat);
            slab_mass += p.density_kg;
            // Energy per punched cell scales with material shear toughness and mass.
            let cell_work = p.shear_capacity_kg * if p.class == StructuralMaterialClass::Steel { 16.0 } else { 4.5 };
            fracture_energy += cell_work;
            if p.density_kg > max_mat_weight {
                max_mat_weight = p.density_kg;
                dominant_mat = mat;
            }
        }

        let stress_ratio = energy / fracture_energy.max(1.0);
        if stress_ratio >= 0.5 {
            out.creaks.push(StressCreakEvent {
                pos: [r.low[0] + cx, r.low[1] + y, r.low[2] + cz],
                material: dominant_mat,
                stress: stress_ratio,
                cantilever_cells: 0,
                failure_mode: if energy >= fracture_energy {
                    StructuralFailureMode::CompressionCrush
                } else {
                    StructuralFailureMode::Creaking
                },
                bend_axis: [1.0, 0.0, 0.0],
            });
        }

        if energy < fracture_energy {
            break;
        }

        // Floor slab yields/punches through! Remove punched cells, add detached mass, and lose crushing work.
        let mut crushed_here = 0usize;
        for &(lx, lz, _) in &built_cells {
            let idx = r.at(lx, y as usize, lz);
            if r.cells[idx] != 0 {
                r.cells[idx] = 0;
                crushed_here += 1;
            }
        }
        // Inelastic momentum transfer + fracture work dissipation.
        let p_down = falling_mass * speed;
        falling_mass += slab_mass;
        let v_after = p_down / falling_mass.max(0.1);
        let e_inelastic = 0.5 * falling_mass * v_after * v_after;
        energy = (e_inelastic - fracture_energy * 0.45).max(0.0);
        speed = if energy > 0.0 {
            (2.0 * energy / falling_mass.max(0.1)).sqrt()
        } else {
            0.0
        };

        out.total_crushed_cells += crushed_here;
        out.stages.push(PancakeStage {
            floor_y: r.low[1] + y,
            crushed_cells: crushed_here,
            detached_mass_kg: slab_mass,
            remaining_energy: energy,
        });
        y -= 1;
    }

    if out.total_crushed_cells > 0 {
        let (pieces, dust) = release(r, Some((impact_cell, rad)));
        for piece in &pieces {
            out.accumulated_mass_kg += piece.cells as f32 * 1.9;
        }
        out.released_pieces = pieces;
        out.dust_runs = dust;
    }
    out.accumulated_mass_kg += falling_mass;
    out
}

/// Decision produced when a heavy upper detached chunk impacts a lower detached chunk vertically.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChunkCrushDecision {
    /// Whether the lower chunk should crush/shatter under the upper chunk's downward impact.
    pub should_crush: bool,
    /// Equivalent knock delta-V boost (`cells/s`) applied to the lower chunk to trigger pancaking shatter.
    pub knock_boost: f32,
    /// Severity ratio (`impact_energy / crush_threshold`, `>= 1.0` when crushing).
    pub severity: f32,
    /// Failure mode of the lower chunk (`CompressionCrush` / `BrittleShear` / `PlasticYield` / `Intact`).
    pub failure_mode: StructuralFailureMode,
}

/// Evaluates whether a heavy falling upper detached chunk (`upper_mass_kg`, downward speed `closing_speed > 0`)
/// crushes a colliding lower detached chunk (`lower_mass_kg`, `lower_stuff`, `lower_count`).
pub fn evaluate_chunk_pancake(
    upper_mass_kg: f32,
    closing_speed: f32,
    lower_mass_kg: f32,
    lower_stuff: u8,
    lower_count: usize,
) -> ChunkCrushDecision {
    if !upper_mass_kg.is_finite()
        || !closing_speed.is_finite()
        || !lower_mass_kg.is_finite()
        || upper_mass_kg <= 0.0
        || closing_speed <= 0.0
        || lower_mass_kg <= 0.0
        || lower_count < 12
    {
        return ChunkCrushDecision {
            should_crush: false,
            knock_boost: 0.0,
            severity: 0.0,
            failure_mode: StructuralFailureMode::Intact,
        };
    }
    let lower_props = structural_props(lower_stuff);
    // Relative kinetic energy of the upper chunk bearing down on the lower chunk.
    let impact_energy = 0.5 * upper_mass_kg * closing_speed * closing_speed;
    // Resistance scales with lower chunk footprint (`count^(2/3)`) and material shear/compressive toughness.
    let footprint = (lower_count as f32).cbrt().powi(2).max(4.0);
    let crush_threshold = footprint
        * lower_props.shear_capacity_kg
        * if lower_props.class == StructuralMaterialClass::Steel { 14.0 } else { 3.2 };
    let severity = impact_energy / crush_threshold.max(1.0);
    let mass_ratio = upper_mass_kg / lower_mass_kg.max(1.0);
    let should_crush = severity >= 1.0 && closing_speed >= 18.0 && mass_ratio >= 0.35;
    let failure_mode = if should_crush {
        if lower_props.ductility >= 0.25 {
            StructuralFailureMode::PlasticYield
        } else {
            StructuralFailureMode::CompressionCrush
        }
    } else if severity >= lower_props.creak_threshold {
        StructuralFailureMode::Creaking
    } else {
        StructuralFailureMode::Intact
    };
    let knock_boost = if should_crush {
        // Provide sufficient equivalent delta-V to cleanly trigger `breaks_at(lower_stuff)` shatter on brittle chunks.
        let base_break = crate::kinds::breaks_at(lower_stuff);
        if lower_props.class == StructuralMaterialClass::Steel {
            // Ductile steel resists instant shatter unless hit at extreme energy (> 3x threshold).
            if severity >= 3.0 { base_break * 1.15 } else { 0.0 }
        } else {
            (base_break * (1.05 + 0.25 * (severity - 1.0).min(2.0))).max(closing_speed)
        }
    } else {
        0.0
    };
    ChunkCrushDecision {
        should_crush: should_crush && knock_boost > 0.0,
        knock_boost,
        severity,
        failure_mode,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::city::{BLOCK_X, BLOCK_Z, Block, block, ground};
    use crate::kinds::*;
    use crate::{ROUNDS, SETTLE, WIDE};

    fn count(r: &Region) -> std::collections::BTreeMap<Kind, usize> {
        let mut m = std::collections::BTreeMap::new();
        for &k in &r.cells {
            if k != 0 { *m.entry(k).or_insert(0) += 1 }
        }
        m
    }

    /// A box of the untouched city with its middle on the ground at (x, z).
    fn city_at(x: i32, z: i32) -> Region {
        let low = [x - SETTLE[0] as i32 / 2, ground(x, z) - 48, z - SETTLE[2] as i32 / 2];
        Region::gather(low, SETTLE, &[], &mut Scratch::new())
    }

    #[test]
    fn the_untouched_city_is_at_rest() {
        // Somewhere in a block of each sort that is built on, and at a crossing with its lamps: nothing may fall.
        let mut seen = std::collections::BTreeSet::new();
        let mut places = Vec::new();
        for bz in -12..12 {
            for bx in -12..12 {
                let sort = block(bx, bz);
                if sort == Block::Shore || seen.contains(&(sort as u8)) && (bx + bz) % 5 != 0 {
                    continue;
                }
                seen.insert(sort as u8);
                for (dx, dz) in [(400, 250), (70, 70), (700, 150), (1000, 600), (475, 510)] {
                    places.push((sort, bx, bz, dx, dz));
                }
            }
        }
        assert_eq!(places.len(), 525, "the places looked at");
        let fell: Vec<String> = crate::on_every_core(&places, |&(sort, bx, bz, dx, dz)| {
            let mut fell = Vec::new();
            let mut r = city_at(bx * BLOCK_X + dx, bz * BLOCK_Z + dz);
            // Nothing is loose where it stands (a thing may be loose and not fall, if it lies on something)...
            let unheld = loose(&r);
            // A few specks of leaf at a crown's ragged edge hang on nothing: they are dust the first time anything is asked there.
            let specks = (0..r.cells.len()).filter(|&i| unheld[i]).all(|i| material(r.cells[i]) == LEAVES) && unheld.iter().filter(|&&l| l).count() <= 16;
            // Only the yard's things are held to this: in some houses a floor is, by these counts, more than its joins
            // carry, and lies where it is until something near it is disturbed.
            if unheld.iter().any(|&l| l) && !specks && sort == Block::Yard {
                let mut kinds: Vec<u8> = (0..r.cells.len()).filter(|&i| unheld[i]).map(|i| material(r.cells[i])).collect();
                kinds.sort_unstable();
                kinds.dedup();
                fell.push(format!("{sort:?} block {bx} {bz} at {dx} {dz}: {} cells of materials {kinds:?} are not held", unheld.iter().filter(|&&l| l).count()));
            }
            // ...and nothing is out of balance.
            let mut none = vec![false; r.cells.len()];
            topple(&r, &mut none);
            if none.iter().any(|&l| l) {
                fell.push(format!("{sort:?} block {bx} {bz} at {dx} {dz}: {} cells are out of balance", none.iter().filter(|&&l| l).count()));
            }
            let done = settle(&mut r, 3);
            for m in &done.moves {
                let mut kinds: Vec<u8> = m.runs.iter().map(|run| material(run.kind)).collect();
                kinds.sort_unstable();
                kinds.dedup();
                fell.push(format!("{sort:?} block {bx} {bz} at {dx} {dz}: {} cells of materials {kinds:?} dropped {} from {:?} to {:?}", m.cells, m.drop, m.low, m.high));
            }
            fell
        }).concat();
        assert!(fell.is_empty(), "{} pieces fell in the untouched city:\n{}", fell.len(), fell[..fell.len().min(12)].join("\n"));
        assert!(seen.len() >= 4, "homes, towers, a park and a yard were all looked at");
    }

    #[test]
    fn one_charge_brings_down_nothing_it_did_not_reach() {
        // In every sort of block: a wide box of the untouched town, and a charge of 32 that has only been set off in
        // the telling (a scar at the box's middle, a metre and a half up, and no cell emptied). By the blocks' counts
        // a few things in the town as made are loose; none of them may be taken unless the charge reached it, and
        // what it reached and takes may not be much.
        let mut seen = std::collections::BTreeSet::new();
        let mut places = Vec::new();
        for bz in -12..12 {
            for bx in -12..12 {
                let sort = block(bx, bz);
                if sort == Block::Shore || seen.contains(&(sort as u8)) && (bx + bz) % 7 != 0 {
                    continue;
                }
                seen.insert(sort as u8);
                for (dx, dz) in [(400, 250), (70, 70), (700, 150), (1000, 600), (475, 510)] {
                    places.push((sort, bx, bz, dx, dz));
                }
            }
        }
        let asked = places.len();
        // Each place: how many cells the charge took there, and what is said of it when that is too many.
        let took = crate::on_every_core(&places, |&(sort, bx, bz, dx, dz)| {
            let mut s = Scratch::new();
            let (x, z) = (bx * BLOCK_X + dx, bz * BLOCK_Z + dz);
            let low = [(x - WIDE[0] as i32 / 2).div_euclid(64) * 64, (ground(x, z) - 64).div_euclid(64) * 64, (z - WIDE[2] as i32 / 2).div_euclid(64) * 64];
            let r = Region::gather(low, WIDE, &[], &mut s);
            let blocks = Blocks::of(&r, BLOCK);
            let loose = far_loose(&blocks, &[([x, ground(x, z) + 15, z], 32)]);
            let Some((lo, hi)) = far_box(&blocks, &loose) else { return (0, None) };
            let mut part = Region::gather(lo, [(hi[0] - lo[0]) as usize, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize], &[], &mut s);
            let (pieces, _) = release_far(&mut part, &blocks, &loose, |_| true);
            let cells: usize = pieces.iter().map(|p| p.cells).sum();
            (cells, (cells > 600).then(|| format!("{sort:?} block {bx} {bz} at {dx} {dz}: {cells} cells in {} pieces, the biggest {:?}", pieces.len(), pieces.iter().map(|p| (p.cells, p.low, p.high)).max())))
        });
        let most = took.iter().map(|t| t.0).max().unwrap_or(0);
        let fell: Vec<String> = took.into_iter().filter_map(|t| t.1).collect();
        assert_eq!(asked, 380, "the places looked at");
        assert!(asked > 100, "{asked} boxes were asked about");
        // One box of 380 does (November 12): a house built out over a steep slope, which the blocks' counts call loose
        // as it was made, loses 9,232 cells to a charge set right beside it. Such houses are the town's to mend.
        assert!(fell.len() * 50 <= asked, "a charge that emptied nothing brought down ({} of {asked} boxes; the most {most} cells):\n{}", fell.len(), fell.join("\n"));
    }

    #[test]
    fn release_far_clears_stale_leaves_and_rejects_lateral_brick_anchors() {
        use crate::kinds::{BRICK, ROCK, WOOD, kind};
        let wall = kind(BRICK, 1);
        let wood = kind(WOOD, 1);
        let leaves = kind(LEAVES, 1);
        let stone = kind(ROCK, 0);
        let put = |r: &mut Region, x: usize, y: usize, z: usize, v: Kind| {
            let i = r.at(x, y, z);
            r.cells[i] = v;
        };

        // 1. Stale connecting leaves cleared between Far gather slices must not bridge a detached crown.
        let mut stale_reg = Region::new([0, 0, 0], [16, 8, 8]);
        for x in 0..16 {
            put(&mut stale_reg, x, 0, 4, stone);
        }
        put(&mut stale_reg, 3, 1, 4, wood);
        put(&mut stale_reg, 3, 2, 4, wood);
        // Held block (0) bridges across x=6,7 into loose block (1) at x=8..10.
        for x in 3..=10 {
            put(&mut stale_reg, x, 3, 4, leaves);
        }
        let blocks = Blocks::of(&stale_reg, 8);
        let mut loose = vec![false; blocks.count.len()];
        loose[blocks.region.at(1, 0, 0)] = true;
        let (lo, hi) = far_box(&blocks, &loose).unwrap();
        let make_stale_part = || {
            let mut p = Region::new([0, lo[1], lo[2]], [16, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize]);
            for y in 0..8 {
                for z in 0..8 {
                    for x in 0..16 {
                        put(&mut p, x, y, z, stale_reg.cells[stale_reg.at(x, y, z)]);
                    }
                }
            }
            p
        };
        let total_released = |pieces: &[Loose], dust: &[Run]| -> usize {
            pieces.iter().map(|p| p.cells).sum::<usize>() + dust.iter().map(|r| (r.x1 - r.x0) as usize).sum::<usize>()
        };
        // 1a. Stale loose bridging leaf cleared between Far gather slices must not bridge x=9,10.
        let mut part_loose_gap = make_stale_part();
        let (pieces_lg, dust_lg) = release_far(&mut part_loose_gap, &blocks, &loose, |c| c[0] != 8);
        assert_eq!(total_released(&pieces_lg, &dust_lg), 2, "stale loose leaf at x=8 must be cleared");
        // 1b. Stale !loose bridging leaf cleared between Far gather slices must not bridge x=8..10.
        let mut part = make_stale_part();
        let (pieces, dust) = release_far(&mut part, &blocks, &loose, |c| c[0] != 7);
        assert_eq!(total_released(&pieces, &dust), 3, "x=8..10 detached leaves should release once bridging !loose leaf at x=7 vanished");

        // 2. A detached crown touching an exterior held brick wall at the part boundary must release.
        let mut brick_adj = Region::new([0, 0, 0], [16, 8, 8]);
        for y in 0..5 {
            put(&mut brick_adj, 7, y, 4, if y == 0 { stone } else { wall });
        }
        put(&mut brick_adj, 8, 3, 4, leaves);
        put(&mut brick_adj, 9, 3, 4, leaves);
        let brick_blocks = Blocks::of(&brick_adj, 8);
        let mut brick_loose = vec![false; brick_blocks.count.len()];
        brick_loose[brick_blocks.region.at(1, 0, 0)] = true;
        let (blo, bhi) = far_box(&brick_blocks, &brick_loose).unwrap();
        let mut bpart = Region::new(blo, [(bhi[0] - blo[0]) as usize, (bhi[1] - blo[1]) as usize, (bhi[2] - blo[2]) as usize]);
        for y in 0..8 {
            for z in 0..8 {
                for x in 0..8 {
                    put(&mut bpart, x, y, z, brick_adj.cells[brick_adj.at(8 + x, y, z)]);
                }
            }
        }
        let (bpieces, bdust, _) = release_far_waves_with_kind(&mut bpart, &brick_blocks, &brick_loose, false, false, |c, want_kind| {
            let k = if c[0] >= 0 && c[0] < 16 && c[1] >= 0 && c[1] < 8 && c[2] >= 0 && c[2] < 8 {
                brick_adj.cells[brick_adj.at(c[0] as usize, c[1] as usize, c[2] as usize)]
            } else {
                0
            };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&bpieces, &bdust), 2, "detached leaves brushing an exterior brick wall must release");

        // 3. Positive control: lateral exterior LEAVES support at x=7 keeps x=8,9 crown anchored even if brick shares block 0.
        let mut leaf_adj = Region::new([0, 0, 0], [16, 8, 8]);
        put(&mut leaf_adj, 2, 1, 4, wall);
        put(&mut leaf_adj, 7, 3, 4, leaves);
        put(&mut leaf_adj, 8, 3, 4, leaves);
        put(&mut leaf_adj, 9, 3, 4, leaves);
        let leaf_blocks = Blocks::of(&leaf_adj, 8);
        let mut leaf_loose = vec![false; leaf_blocks.count.len()];
        leaf_loose[leaf_blocks.region.at(1, 0, 0)] = true;
        let (llo, lhi) = far_box(&leaf_blocks, &leaf_loose).unwrap();
        let mut lpart = Region::new(llo, [(lhi[0] - llo[0]) as usize, (lhi[1] - llo[1]) as usize, (lhi[2] - llo[2]) as usize]);
        for y in 0..8 {
            for z in 0..8 {
                for x in 0..8 {
                    put(&mut lpart, x, y, z, leaf_adj.cells[leaf_adj.at(8 + x, y, z)]);
                }
            }
        }
        let (lpieces, ldust, _) = release_far_waves_with_kind(&mut lpart, &leaf_blocks, &leaf_loose, false, false, |c, want_kind| {
            let k = if c[0] >= 0 && c[0] < 16 && c[1] >= 0 && c[1] < 8 && c[2] >= 0 && c[2] < 8 {
                leaf_adj.cells[leaf_adj.at(c[0] as usize, c[1] as usize, c[2] as usize)]
            } else {
                0
            };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&lpieces, &ldust), 0, "crown attached laterally to exterior held leaves must stay preserved");

        // 4. Positive control: leaf resting at y=0 of `part` on a held brick block directly below stays anchored.
        let mut under_adj = Region::new([0, 0, 0], [8, 16, 8]);
        put(&mut under_adj, 4, 7, 4, wall);
        put(&mut under_adj, 4, 8, 4, leaves);
        let under_blocks = Blocks::of(&under_adj, 8);
        let mut under_loose = vec![false; under_blocks.count.len()];
        under_loose[under_blocks.region.at(0, 1, 0)] = true;
        let (ulo, uhi) = far_box(&under_blocks, &under_loose).unwrap();
        let mut upart = Region::new(ulo, [(uhi[0] - ulo[0]) as usize, (uhi[1] - ulo[1]) as usize, (uhi[2] - ulo[2]) as usize]);
        for y in 0..8 {
            for z in 0..8 {
                for x in 0..8 {
                    put(&mut upart, x, y, z, under_adj.cells[under_adj.at(x, 8 + y, z)]);
                }
            }
        }
        let (upieces, udust) = release_far(&mut upart, &under_blocks, &under_loose, |_| true);
        assert_eq!(total_released(&upieces, &udust), 0, "leaf resting directly on held brick below part boundary stays supported");

        // 5. Material edit replacing a gathered !loose leaf bridge with BRICK between gather slices must break the bridge.
        let mut mat_edited = make_stale_part();
        let (mpieces, mdust, _) = release_far_waves_with_kind(&mut mat_edited, &blocks, &loose, false, false, |c, want_kind| {
            let k = if c == [7, 3, 4] { wall } else { stale_reg.cells[stale_reg.at(c[0] as usize, c[1] as usize, c[2] as usize)] };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&mpieces, &mdust), 3, "leaf bridge edited to BRICK must not conduct foliage support");

        // 6. Foliage hanging directly below an exterior held mixed WOOD/LEAVES block stays supported; hanging under brick releases.
        let mut hang_adj = Region::new([0, 0, 0], [8, 16, 8]);
        put(&mut hang_adj, 2, 9, 4, wood);
        put(&mut hang_adj, 4, 8, 4, leaves);
        put(&mut hang_adj, 4, 7, 4, leaves);
        let hang_blocks = Blocks::of(&hang_adj, 8);
        let mut hang_loose = vec![false; hang_blocks.count.len()];
        hang_loose[hang_blocks.region.at(0, 0, 0)] = true;
        let (hlo, hhi) = far_box(&hang_blocks, &hang_loose).unwrap();
        let make_hang_part = || {
            let mut p = Region::new(hlo, [(hhi[0] - hlo[0]) as usize, (hhi[1] - hlo[1]) as usize, (hhi[2] - hlo[2]) as usize]);
            for y in 0..8 {
                for z in 0..8 {
                    for x in 0..8 {
                        put(&mut p, x, y, z, hang_adj.cells[hang_adj.at(x, y, z)]);
                    }
                }
            }
            p
        };
        let mut hpart_ok = make_hang_part();
        let (hpieces, hdust, _) = release_far_waves_with_kind(&mut hpart_ok, &hang_blocks, &hang_loose, false, false, |c, want_kind| {
            let k = if c[1] < 16 { hang_adj.cells[hang_adj.at(c[0] as usize, c[1] as usize, c[2] as usize)] } else { 0 };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&hpieces, &hdust), 0, "leaf hanging below exterior held leaf in mixed WOOD/LEAVES block stays anchored");

        let mut hpart_brick = make_hang_part();
        let (hbpieces, hbdust, _) = release_far_waves_with_kind(&mut hpart_brick, &hang_blocks, &hang_loose, false, false, |c, want_kind| {
            let k = if c == [4, 8, 4] { wall } else if c[1] < 16 { hang_adj.cells[hang_adj.at(c[0] as usize, c[1] as usize, c[2] as usize)] } else { 0 };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&hbpieces, &hbdust), 1, "leaf cannot hang from non-leaf material above cropped part");

        // 7. Reconcile nonleaf-to-leaf edit on held cell inside `part` before seed selection.
        let mut wood_to_leaf = Region::new([0, 0, 0], [16, 8, 8]);
        for x in 0..16 {
            put(&mut wood_to_leaf, x, 0, 4, stone);
        }
        put(&mut wood_to_leaf, 3, 1, 4, wood);
        put(&mut wood_to_leaf, 3, 2, 4, wood);
        for x in 3..=6 {
            put(&mut wood_to_leaf, x, 3, 4, leaves);
        }
        put(&mut wood_to_leaf, 7, 3, 4, wood);
        put(&mut wood_to_leaf, 8, 3, 4, leaves);
        put(&mut wood_to_leaf, 9, 3, 4, leaves);
        let wtl_blocks = Blocks::of(&wood_to_leaf, 8);
        let mut wtl_loose = vec![false; wtl_blocks.count.len()];
        wtl_loose[wtl_blocks.region.at(1, 0, 0)] = true;
        let mut wtl_part = Region::new([0, 0, 0], [16, 8, 8]);
        for y in 0..8 {
            for z in 0..8 {
                for x in 0..16 {
                    put(&mut wtl_part, x, y, z, wood_to_leaf.cells[wood_to_leaf.at(x, y, z)]);
                }
            }
        }
        let (wtl_pieces, wtl_dust, _) = release_far_waves_with_kind(&mut wtl_part, &wtl_blocks, &wtl_loose, false, false, |c, want_kind| {
            let k = if c == [7, 3, 4] { leaves } else { wood_to_leaf.cells[wood_to_leaf.at(c[0] as usize, c[1] as usize, c[2] as usize)] };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&wtl_pieces, &wtl_dust), 0, "held WOOD edited to LEAVES after gather must rescue connected crown");

        // 8. Lateral exterior support charges 1 cell so 41-cell run from held leaf x=7..48 releases the 41st cell at x=48.
        let mut lat_span = Region::new([0, 0, 0], [56, 8, 8]);
        put(&mut lat_span, 7, 3, 4, leaves);
        for x in 8..=48 {
            put(&mut lat_span, x, 3, 4, leaves);
        }
        let ls_blocks = Blocks::of(&lat_span, 8);
        let mut ls_loose = vec![false; ls_blocks.count.len()];
        for bx in 1..ls_blocks.region.size[0] {
            ls_loose[ls_blocks.region.at(bx, 0, 0)] = true;
        }
        let (lslo, lshi) = far_box(&ls_blocks, &ls_loose).unwrap();
        let mut lspart = Region::new(lslo, [(lshi[0] - lslo[0]) as usize, (lshi[1] - lslo[1]) as usize, (lshi[2] - lslo[2]) as usize]);
        for y in 0..8 {
            for z in 0..8 {
                for x in 0..(lshi[0] - lslo[0]) as usize {
                    put(&mut lspart, x, y, z, lat_span.cells[lat_span.at(lslo[0] as usize + x, y, z)]);
                }
            }
        }
        let (lspieces, lsdust, _) = release_far_waves_with_kind(&mut lspart, &ls_blocks, &ls_loose, false, false, |c, want_kind| {
            let k = if c[0] >= 0 && c[0] < 56 && c[1] >= 0 && c[1] < 8 && c[2] >= 0 && c[2] < 8 {
                lat_span.cells[lat_span.at(c[0] as usize, c[1] as usize, c[2] as usize)]
            } else {
                0
            };
            (k != 0, want_kind.then_some(k))
        });
        assert_eq!(total_released(&lspieces, &lsdust), 1, "only cell 41 away from exterior held leaf (x=48) must release");
    }

    #[test]
    fn open_country_is_at_rest() {
        // In the hills before the mountains with their pine woods, and on the dry plain by the road with its poles and
        // bushes: nothing may be loose, and nothing may drop.
        let (mut grown, mut fell) = (0, Vec::new());
        // The box that is looked at is cut level: on a steep slope it cuts trees off from the ground they stand in.
        // So the places in the hills are those where the ground keeps within 3 m across the box.
        let level = |x: i32, z: i32| {
            let (w, d) = (SETTLE[0] as i32 / 2, SETTLE[2] as i32 / 2);
            let at = [ground(x, z), ground(x - w, z - d), ground(x + w, z - d), ground(x - w, z + d), ground(x + w, z + d)];
            at.iter().max().unwrap() - at.iter().min().unwrap() <= 30
        };
        let hills = (-56_000..-46_000).step_by(700).flat_map(|z| (-4000..6000).step_by(900).map(move |x| (x, z))).filter(|&(x, z)| level(x, z)).take(10);
        // The refuge below the pass: its house, its hut, its mast with the line of flags, its wall and cairn, and
        // a stake on its way among the high pines.
        let (rx, rz) = (crate::land::REFUGE.0, crate::land::REFUGE.1);
        // By the road on the plain: a windpump with its tank and trough, a sign, the fence.
        let roadside = [(82_960, 4450), (83_010, 4460), (82_300, 4130), (82_060, 4170)];
        // In the grass country: woods, their edges, meadow with bushes and tall grass, reeds by a lake.
        let grass = (0..10).map(|n| (5000 + n * 2300, 46_000 + (n % 4) * 1700)).chain((0..8).map(|n| (-58_000 + n * 1500, 2000 + (n % 3) * 2600)));
        let refuge = [(rx, rz), (rx + 60, rz), (rx - 120, rz - 20), (rx + 90, rz + 60), (rx + 60, rz - 150), (rx - 100, rz - 150), (rx + 110, rz - 140)];
        for (x, z) in hills.chain([(61_000, 4000), (61_400, 4070), (64_000, 5200), (58_000, 3000)]).chain(refuge).chain(roadside).chain(grass) {
            let mut r = city_at(x, z);
            grown += r.cells.iter().filter(|&&k| matches!(material(k), LEAVES | WOOD)).count();
            let held = loose(&r);
            let unheld = held.iter().filter(|&&l| l).count();
            if unheld > 0 {
                let mut kinds: Vec<u8> = (0..r.cells.len()).filter(|&i| held[i]).map(|i| material(r.cells[i])).collect();
                kinds.sort_unstable();
                kinds.dedup();
fell.push(format!("at {x} {z}: {unheld} cells of materials {kinds:?} are not held"));
            }
            for m in &settle(&mut r, 3).moves {
                fell.push(format!("at {x} {z}: {} cells dropped {}", m.cells, m.drop));
            }
        }
        assert!(grown > 2000, "the boxes looked at hold trees, bushes and poles ({grown} cells of them)");
        assert!(fell.is_empty(), "{} things in open country are not at rest:\n{}", fell.len(), fell[..fell.len().min(12)].join("\n"));
    }

    #[test]
    fn what_grows_on_the_sea_floor_is_at_rest() {
        // The lake west of the start, over its groves and meadows. The sea is not cells, so weed has only the sand
        // it stands in to hold it: nothing may be loose, and nothing may drop.
        let (mut weed, mut fell) = (0, Vec::new());
        for z in (3800..4500).step_by(140) {
            for x in (-14200..-12900).step_by(160) {
                if ground(x, z) > -40 {
                    continue;
                }
                let mut r = city_at(x, z);
                weed += r.cells.iter().filter(|&&k| material(k) == LEAVES).count();
                let unheld = loose(&r).iter().filter(|&&l| l).count();
                if unheld > 0 {
                    fell.push(format!("at {x} {z}: {unheld} cells are not held"));
                }
                for m in &settle(&mut r, 3).moves {
                    fell.push(format!("at {x} {z}: {} cells dropped {}", m.cells, m.drop));
                }
            }
        }
        assert!(weed > 2000, "the boxes looked at hold weed ({weed} cells of it)");
        assert!(fell.is_empty(), "{} things on the sea floor are not at rest:\n{}", fell.len(), fell[..fell.len().min(12)].join("\n"));
    }

    #[test]
    fn what_grows_on_the_reefs_is_at_rest() {
        // The sea off the coast west of the town, over its reefs with their kelp: nothing may be loose or drop.
        let (mut weed, mut fell) = (0, Vec::new());
        // Every 23 m, from four metres of water to seventeen, where no corner of the box is land (a cliff's trees
        // are cut from their ground by the box, as open_country_is_at_rest says): the box is 22 m high from 5 m under its middle's floor, and in deeper water it cuts the kelp
        // off under the top of the sea, so that a blade hanging from a stipe above the cut is held by nothing in it.
        for z in (-17_000..-12_000).step_by(230) {
            for x in (-66_400..-63_000).step_by(230) {
                let g = ground(x, z);
                if g > -40 || g < -170 || [(-80, -80), (80, -80), (-80, 80), (80, 80)].iter().any(|&(dx, dz)| ground(x + dx, z + dz) >= crate::city::SEA) {
                    continue;
                }
                let mut r = city_at(x, z);
                weed += r.cells.iter().filter(|&&k| material(k) == LEAVES).count();
                let unheld = loose(&r).iter().filter(|&&l| l).count();
                if unheld > 0 {
                    let held = loose(&r);
                    let mut kinds: Vec<Kind> = (0..r.cells.len()).filter(|&i| held[i]).map(|i| r.cells[i]).collect();
                    kinds.sort_unstable();
                    kinds.dedup();
                    fell.push(format!("at {x} {z}: {unheld} cells of kinds {kinds:?} are not held"));
                }
                for m in &settle(&mut r, 3).moves {
                    fell.push(format!("at {x} {z}: {} cells dropped {}", m.cells, m.drop));
                }
            }
        }
        assert!(weed > 2000, "the boxes looked at hold kelp ({weed} cells of it)");
        assert!(fell.is_empty(), "{} things on the reefs are not at rest:\n{}", fell.len(), fell[..fell.len().min(12)].join("\n"));
    }

    #[test]
    fn what_grows_by_the_sea_is_at_rest() {
        // The hills along the coast west of the town, with their woods and scrub, where the ground is near level
        // across the box (on a slope the box cuts trees from the ground they stand in): nothing may be loose or drop.
        let (mut grown, mut fell, mut boxes) = (0, Vec::new(), 0);
        for z in (-24_000..24_000).step_by(410) {
            for x in (-66_000..-58_000).step_by(190) {
                let g = ground(x, z);
                if g < 60 || !crate::land::offshore(x, z).is_some_and(|off| off > -6500.0 && off < 0.0) || [(-80, -80), (80, -80), (-80, 80), (80, 80), (0, 80), (80, 0), (-80, 0), (0, -80)].iter().any(|&(dx, dz)| (ground(x + dx, z + dz) - g).abs() > 14) {
                    continue;
                }
                boxes += 1;
                let mut r = city_at(x, z);
                grown += r.cells.iter().filter(|&&k| matches!(material(k), LEAVES | WOOD)).count();
                let held = loose(&r);
                let unheld = held.iter().filter(|&&l| l).count();
                if unheld > 0 {
                    let mut kinds: Vec<Kind> = (0..r.cells.len()).filter(|&i| held[i]).map(|i| r.cells[i]).collect();
                    kinds.sort_unstable();
                    kinds.dedup();
                    fell.push(format!("at {x} {z}: {unheld} cells of kinds {kinds:?} are not held"));
                }
                for m in &settle(&mut r, 3).moves {
                    fell.push(format!("at {x} {z}: {} cells dropped {}", m.cells, m.drop));
                }
            }
        }
        assert!(grown > 20_000, "the {boxes} boxes looked at hold trees and scrub ({grown} cells of them)");
        assert!(fell.is_empty(), "{} things by the sea are not at rest:\n{}", fell.len(), fell[..fell.len().min(12)].join("\n"));
    }

    /// Ground 4 cells thick with a post on it, and a panel of plaster 30 wide, 20 tall and 2 thick beside or under something.
    fn yard() -> Region {
        let mut r = Region::new([0, 0, 0], [96, 96, 48]);
        for y in 0..4 { for z in 0..48 { for x in 0..96 { let i = r.at(x, y, z); r.cells[i] = kind(EARTH, OWN) } } }
        r
    }
    fn block_of(r: &mut Region, x: (usize, usize), y: (usize, usize), z: (usize, usize), k: Kind) {
        for yy in y.0..y.1 { for zz in z.0..z.1 { for xx in x.0..x.1 { let i = r.at(xx, yy, zz); r.cells[i] = k } } }
    }

    #[test]
    fn a_panel_hung_by_one_cell_falls_and_one_joined_along_its_edge_stands() {
        let wall = kind(PLASTER, WHITE);
        // A post 4 thick, 60 tall. The panel starts one cell clear of it, 30 above the ground.
        let mut by_a_cell = yard();
        block_of(&mut by_a_cell, (20, 24), (4, 64), (20, 24), wall);
        block_of(&mut by_a_cell, (25, 55), (34, 54), (21, 23), wall);
        block_of(&mut by_a_cell, (24, 25), (44, 45), (21, 22), wall);
        let before = count(&by_a_cell);
        let done = settle(&mut by_a_cell, 3);
        assert!(done.moves.iter().any(|m| m.cells >= 1200 && m.drop == 30), "the panel fell to the ground: {:?}", done.moves.iter().map(|m| (m.cells, m.drop)).collect::<Vec<_>>());
        assert_eq!(count(&by_a_cell).values().sum::<usize>() + done.dust, before.values().sum::<usize>(), "no cell was lost or made");
        assert!(settle(&mut by_a_cell, 3).moves.is_empty(), "and then everything is at rest");

        // The same panel joined to the post all the way up its edge stands.
        let mut by_its_edge = yard();
        block_of(&mut by_its_edge, (20, 24), (4, 64), (20, 24), wall);
        block_of(&mut by_its_edge, (24, 54), (34, 54), (21, 23), wall);
        assert!(settle(&mut by_its_edge, 3).moves.is_empty(), "a panel joined along its edge stands");

        // Hung from above by one cell under a beam: it tears off.
        let mut from_above = yard();
        block_of(&mut from_above, (20, 24), (4, 64), (20, 24), wall);
        block_of(&mut from_above, (24, 60), (60, 64), (20, 24), kind(STEEL, OWN));
        block_of(&mut from_above, (30, 60), (38, 58), (21, 23), wall);
        block_of(&mut from_above, (45, 46), (58, 60), (21, 22), wall);
        let done = settle(&mut from_above, 3);
        assert!(done.moves.iter().any(|m| m.cells >= 1100), "the hung panel fell: {:?}", done.moves.iter().map(|m| (m.cells, m.drop)).collect::<Vec<_>>());
    }

    #[test]
    fn what_reaches_the_boxes_top_is_left_alone() {
        // A tower cut through at its foot goes on above the box: nobody knows what holds it up there, so it stays.
        let mut r = yard();
        block_of(&mut r, (30, 50), (10, 96), (15, 35), kind(CONCRETE, OWN));
        assert!(settle(&mut r, 3).moves.is_empty());
        // The same thing ending inside the box falls.
        let mut r = yard();
        block_of(&mut r, (30, 50), (10, 80), (15, 35), kind(CONCRETE, OWN));
        let done = settle(&mut r, 3);
        assert_eq!(done.moves.iter().map(|m| (m.cells, m.drop)).collect::<Vec<_>>(), vec![(20 * 70 * 20, 6)]);
    }

    #[test]
    fn a_house_with_its_ground_floor_blasted_out_comes_down_and_stays_down() {
        // Find a house front: a street's edge in a block of homes, and blast along its ground floor.
        let (bx, bz) = (-12..12).flat_map(|bz| (-12..12).map(move |bx| (bx, bz))).find(|&(bx, bz)| block(bx, bz) == Block::Homes && ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80).unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
        let y = ground(x, z) + 14;
        let edits: Vec<Edit> = (0..5).flat_map(|i| (0..3).map(move |j| Edit::Ball { centre: [x - 40 + i * 20, y, z + j * 30], radius: 16, kind: 0 })).collect();
        let low = [x - SETTLE[0] as i32 / 2, y - 48, z - SETTLE[2] as i32 / 2];
        let mut r = Region::gather(low, SETTLE, &edits, &mut Scratch::new());
        let before = count(&r);
        let done = settle(&mut r, ROUNDS);
        let fell: usize = done.moves.iter().map(|m| m.cells).sum();
        // The houses either side hold its side walls, so it is the middle of the front, left with nothing under it, that comes down.
        assert!(fell > 300, "{fell} cells fell in {} pieces", done.moves.len());
        let after = count(&r);
        assert_eq!(after.values().sum::<usize>() + done.dust, before.values().sum::<usize>(), "no cell was lost or made");
        // Every piece's faces can be told, and none is empty.
        for m in &done.moves {
            assert!(!faces(m).is_empty() && faces(m).len() % 2 == 0);
        }
        // How many more times round it takes for the heap to be at rest, and what falls each time.
        let mut more: Vec<(usize, usize, i32)> = Vec::new();
        for _ in 0..12 {
            let again = settle(&mut r, 1);
            if again.moves.is_empty() { break }
            more.push((again.moves.len(), again.moves.iter().map(|m| m.cells).sum(), again.moves.iter().map(|m| m.drop).max().unwrap()));
        }
        // A few crumbs may still trickle down a heap; nothing of any size may.
        assert!(more.iter().map(|m| m.1).sum::<usize>() < 40, "after it has come down, more falls (pieces, cells, furthest drop each time round): {more:?}");
    }

    fn clone_region(r: &Region) -> Region {
        Region { low: r.low, size: r.size, cells: r.cells.clone() }
    }

    /// Reference scalar 6-connected BFS over all non-air cells seeded from ground & borders,
    /// used to verify bit-exactness and measure speedup of `BitGrid::flood_fill`.
    fn scalar_bfs_reach(r: &Region) -> Vec<bool> {
        let [nx, ny, nz] = r.size;
        let layer = nx * nz;
        let n = r.cells.len();
        let mut reached = vec![false; n];
        let mut queue: Vec<usize> = Vec::new();
        for y in 0..ny {
            for z in 0..nz {
                for x in 0..nx {
                    let i = r.at(x, y, z);
                    let k = r.cells[i];
                    if k == 0 {
                        continue;
                    }
                    let border = y == 0 || x == 0 || x + 1 == nx || z == 0 || z + 1 == nz;
                    if border || (y > 0 && is_ground(k) && reached[i - layer]) {
                        reached[i] = true;
                        queue.push(i);
                    }
                }
            }
        }
        let mut head = 0;
        while head < queue.len() {
            let i = queue[head];
            head += 1;
            let (x, y, z) = r.place(i);
            let mut try_push = |j: usize| {
                if r.cells[j] != 0 && !reached[j] {
                    reached[j] = true;
                    queue.push(j);
                }
            };
            if x > 0 { try_push(i - 1); }
            if x + 1 < nx { try_push(i + 1); }
            if z > 0 { try_push(i - nx); }
            if z + 1 < nz { try_push(i + nx); }
            if y > 0 { try_push(i - layer); }
            if y + 1 < ny { try_push(i + layer); }
        }
        reached
    }

    fn assert_job_matches_release(r: &Region, shove: Option<([i32; 3], i32)>, budget_ops: usize, label: &str) -> (usize, usize) {
        let mut sync_r = clone_region(r);
        let (sync_pieces, sync_dust) = release(&mut sync_r, shove);

        let mut job = SupportJob::new(clone_region(r), shove);
        let mut slices = 0usize;
        let mut prev_prog = 0.0f32;
        loop {
            let done = job.step(budget_ops);
            slices += 1;
            let prog = job.progress();
            assert!(
                (0.0..=1.0).contains(&prog),
                "{label}: progress out of range: {prog}"
            );
            assert!(
                prog + 1e-6 >= prev_prog,
                "{label}: progress regressed from {prev_prog} to {prog} on slice {slices}"
            );
            prev_prog = prog;
            if done {
                assert_eq!(prog, 1.0, "{label}: finished job must report progress 1.0");
                break;
            }
            assert!(slices < 200_000, "{label}: SupportJob did not terminate");
        }
        let (async_r, async_pieces, async_dust) = job.finish();

        assert_eq!(async_r.cells, sync_r.cells, "{label}: region cells diverged after release");
        assert_eq!(async_dust, sync_dust, "{label}: dust runs diverged");
        assert_eq!(async_pieces.len(), sync_pieces.len(), "{label}: piece count diverged");
        for (idx, (ap, sp)) in async_pieces.iter().zip(sync_pieces.iter()).enumerate() {
            assert_eq!(ap.cells, sp.cells, "{label}: piece {idx} cell count diverged");
            assert_eq!(ap.low, sp.low, "{label}: piece {idx} low corner diverged");
            assert_eq!(ap.high, sp.high, "{label}: piece {idx} high corner diverged");
            assert_eq!(ap.runs, sp.runs, "{label}: piece {idx} runs diverged");
        }
        let detached: usize = sync_pieces.iter().map(|p| p.cells).sum::<usize>()
            + sync_dust.iter().map(|run| (run.x1 - run.x0) as usize).sum::<usize>();
        (detached, slices)
    }

    #[test]
    fn bit_grid_flood_fill_arches_islands_and_word_boundaries() {
        let mut r = Region::new([0, 0, 0], [160, 48, 32]);
        let earth = kind(EARTH, OWN);
        let brick = kind(BRICK, OWN);
        let steel = kind(STEEL, OWN);

        // Ground slab at y = 0..2.
        block_of(&mut r, (0, 160), (0, 2), (0, 32), earth);

        // 100-cell-wide arch spanning across the x = 63 <-> 64 word boundary (x = 10..110).
        block_of(&mut r, (10, 14), (2, 22), (8, 12), brick);
        block_of(&mut r, (106, 110), (2, 22), (8, 12), brick);
        block_of(&mut r, (10, 110), (20, 24), (8, 12), steel);

        // Single-legged cantilever arch crossing x = 127 <-> 128 word boundary (x = 115..150).
        block_of(&mut r, (146, 150), (2, 18), (14, 18), brick);
        block_of(&mut r, (115, 150), (16, 18), (14, 18), steel);

        // 1-cell-thick serpentine bridge crossing x = 63 <-> 64 and looping back across x = 64 -> 63.
        block_of(&mut r, (60, 61), (2, 30), (24, 25), steel);
        block_of(&mut r, (60, 70), (29, 30), (24, 25), steel);
        block_of(&mut r, (69, 70), (29, 34), (24, 25), steel);
        block_of(&mut r, (58, 70), (33, 34), (24, 25), steel);

        // Disconnected floating island crossing x = 63 <-> 64 (must remain unreached).
        block_of(&mut r, (50, 80), (36, 42), (4, 14), brick);
        // Second disconnected island crossing x = 127 <-> 128 (must remain unreached).
        block_of(&mut r, (120, 140), (30, 36), (20, 26), brick);

        let expected = scalar_bfs_reach(&r);
        let mut grid = BitGrid::from_region(&r);
        grid.seed_ground_and_borders(&r);
        let passes = grid.flood_fill();
        assert!(passes >= 1, "arch/serpentine should propagate in bit_reach_pass");

        let mut mismatches = 0usize;
        for y in 0..r.size[1] {
            for z in 0..r.size[2] {
                for x in 0..r.size[0] {
                    let i = r.at(x, y, z);
                    if grid.is_reached(x, y, z) != expected[i] {
                        mismatches += 1;
                    }
                }
            }
        }
        assert_eq!(mismatches, 0, "BitGrid::flood_fill must match scalar 6-connected BFS bit-for-bit");
        // Verify cross-word cells on both sides of x = 63 <-> 64 and x = 127 <-> 128.
        assert!(grid.is_reached(63, 21, 10) && grid.is_reached(64, 21, 10));
        assert!(grid.is_reached(127, 17, 16) && grid.is_reached(128, 17, 16));
        assert!(grid.is_reached(58, 33, 24) && grid.is_reached(63, 33, 24) && grid.is_reached(64, 33, 24));
        // Floating islands remain unreached across word boundaries.
        assert!(!grid.is_reached(63, 38, 8) && !grid.is_reached(64, 38, 8));
        assert!(!grid.is_reached(127, 32, 22) && !grid.is_reached(128, 32, 22));
    }

    #[test]
    fn support_job_parity_with_release_on_synthetic_buildings() {
        let wall = kind(PLASTER, WHITE);
        let brick = kind(BRICK, OWN);
        let steel = kind(STEEL, OWN);
        let concrete = kind(CONCRETE, OWN);
        let glass = kind(GLASS, OWN);
        let wood = kind(WOOD, OWN);

        // 1. Cantilever wall: one panel hung by a single cell (tears) + one joined along edge (stands)
        //    + a plaster cantilever past span 30 (breaks) + a tiny 2-cell dust crumb.
        let mut cantilever = yard();
        block_of(&mut cantilever, (20, 24), (4, 64), (20, 24), wall);
        block_of(&mut cantilever, (25, 55), (34, 54), (21, 23), wall);
        block_of(&mut cantilever, (24, 25), (44, 45), (21, 22), wall);
        block_of(&mut cantilever, (24, 50), (4, 24), (30, 32), wall);
        block_of(&mut cantilever, (24, 66), (56, 58), (21, 23), wall);
        block_of(&mut cantilever, (70, 72), (40, 41), (20, 21), brick);
        let (det, slices) = assert_job_matches_release(&cantilever, None, 2048, "cantilever_wall");
        assert!(det >= 1200, "cantilever should detach hung panel and overhang, got {det}");
        assert!(slices > 1, "small budget must span multiple slices");

        // 2. Chimney topple: freestanding tall brick chimney with half its base removed so it is
        //    still reached from ground, yet its centre of mass overhangs past brick's lean (1 cell).
        let mut chimney = yard();
        block_of(&mut chimney, (40, 44), (4, 10), (20, 28), brick);
        block_of(&mut chimney, (40, 54), (10, 62), (20, 28), brick);
        let (det, _) = assert_job_matches_release(&chimney, None, 2048, "chimney_topple");
        assert!(det > 2000, "chimney should topple, got {det}");

        // 3. Multi-story steel/concrete/glass frame with center support blasted out + loose rubble.
        let mut frame = yard();
        // 4 corner steel columns + 3 concrete floor slabs + glass curtain panels.
        for &(cx, cz) in &[(16, 10), (60, 10), (16, 34), (60, 34)] {
            block_of(&mut frame, (cx, cx + 2), (4, 64), (cz, cz + 2), steel);
        }
        for &fy in &[20, 40, 60] {
            block_of(&mut frame, (16, 62), (fy, fy + 2), (10, 36), concrete);
        }
        block_of(&mut frame, (22, 56), (22, 40), (10, 11), glass);
        // Sever one corner column near the base and add floating debris & rubble.
        block_of(&mut frame, (58, 64), (4, 18), (32, 38), 0);
        block_of(&mut frame, (36, 44), (68, 72), (18, 26), brick | RUBBLE);
        let (det, _) = assert_job_matches_release(&frame, Some(([60, 10, 34], 16)), 2048, "multi_story_frame");
        assert!(det > 200, "multi-story frame should detach rubble/loose parts, got {det}");

        // 4. Car adrift: freestanding steel+glass car within 2*radius of blast + wood shed nearby.
        let mut street = yard();
        // Car: steel chassis + glass cabin (100% STEEL|GLASS, <= 20_000 cells).
        block_of(&mut street, (30, 52), (4, 9), (18, 28), steel);
        block_of(&mut street, (35, 47), (9, 14), (19, 27), glass);
        // Wood shed standing nearby: must NOT go adrift.
        block_of(&mut street, (64, 76), (4, 18), (18, 28), wood);
        let (det, _) = assert_job_matches_release(&street, Some(([41, 6, 23], 16)), 2048, "car_adrift");
        assert_eq!(det, 22 * 5 * 10 + 12 * 5 * 8, "car should detach whole while wood shed stays");

        // 5. Edge cases: empty region, pure ground (trivially anchored), pure floating island (trivially disconnected).
        let empty = Region::new([0, 0, 0], [32, 32, 32]);
        assert_job_matches_release(&empty, None, 2048, "empty");

        let mut vertical_only = yard();
        block_of(&mut vertical_only, (20, 40), (4, 20), (15, 30), brick);
        let (det, _) = assert_job_matches_release(&vertical_only, None, 2048, "trivially_anchored");
        assert_eq!(det, 0);

        let mut floating = Region::new([0, 0, 0], [48, 48, 48]);
        block_of(&mut floating, (16, 28), (16, 28), (16, 28), brick);
        let (det, _) = assert_job_matches_release(&floating, None, 2048, "trivially_disconnected");
        assert_eq!(det, 12 * 12 * 12);
    }

    #[test]
    fn support_job_slice_budget_and_speedup_benchmark() {
        use std::time::Instant;

        // Gather a full 160 x 224 x 160 blasted city region (exact SETTLE dimensions).
        let (bx, bz) = (-12..12)
            .flat_map(|bz| (-12..12).map(move |bx| (bx, bz)))
            .find(|&(bx, bz)| block(bx, bz) == Block::Homes && ground(bx * BLOCK_X + 500, bz * BLOCK_Z + 150) > 80)
            .unwrap();
        let (x, z) = (bx * BLOCK_X + 140 + 76 * 4 + 38, bz * BLOCK_Z + 150);
        let y = ground(x, z) + 14;
        let edits: Vec<Edit> = (0..5)
            .flat_map(|i| (0..3).map(move |j| Edit::Ball { centre: [x - 40 + i * 20, y, z + j * 30], radius: 16, kind: 0 }))
            .collect();
        let low = [x - SETTLE[0] as i32 / 2, y - 48, z - SETTLE[2] as i32 / 2];
        let base_region = Region::gather(low, SETTLE, &edits, &mut Scratch::new());
        assert_eq!(base_region.size, [160, 224, 160]);
        let shove = Some(([x, y, z], 16));

        // 1. Compare BitGrid::flood_fill vs scalar 6-connected BFS on the full 160x224x160 region.
        let t_scalar = Instant::now();
        let scalar_reached = scalar_bfs_reach(&base_region);
        let scalar_ms = t_scalar.elapsed().as_secs_f64() * 1000.0;

        let t_bit = Instant::now();
        let mut grid = BitGrid::from_region_grounded(&base_region);
        let passes = grid.flood_fill();
        let bit_ms = t_bit.elapsed().as_secs_f64() * 1000.0;

        let scalar_count = scalar_reached.iter().filter(|&&b| b).count();
        assert_eq!(grid.reached_count(), scalar_count, "BitGrid reached count must match scalar BFS on 160x224x160");

        // 2. Measure warm synchronous release() on 160x224x160.
        let _ = release(&mut clone_region(&base_region), shove);
        let mut sync_r = clone_region(&base_region);
        let t_sync = Instant::now();
        let (sync_pieces, sync_dust) = release(&mut sync_r, shove);
        let sync_ms = t_sync.elapsed().as_secs_f64() * 1000.0;

        // 3. Measure SupportJob per-slice wall time with budget_ops = 50_000 across 3 trials.
        // Taking per-slice min across 3 deterministic runs filters out random OS scheduler
        // preemption during parallel `cargo test` while still catching any real slice spike.
        let mut min_slice_ms: Vec<f64> = Vec::new();
        let mut best_total_ms = f64::INFINITY;
        let mut last_async = None;
        for trial in 0..3 {
            let mut job = SupportJob::new(clone_region(&base_region), shove);
            let mut slice_ms: Vec<f64> = Vec::new();
            let t_async_total = Instant::now();
            loop {
                let ts = Instant::now();
                let done = job.step(50_000);
                slice_ms.push(ts.elapsed().as_secs_f64() * 1000.0);
                if done {
                    break;
                }
            }
            best_total_ms = best_total_ms.min(t_async_total.elapsed().as_secs_f64() * 1000.0);
            if trial == 0 {
                min_slice_ms = slice_ms;
            } else {
                assert_eq!(slice_ms.len(), min_slice_ms.len(), "SupportJob slice count must be deterministic");
                for (m, s) in min_slice_ms.iter_mut().zip(slice_ms.iter()) {
                    *m = m.min(*s);
                }
            }
            last_async = Some(job.finish());
        }
        let (async_r, async_pieces, async_dust) = last_async.unwrap();

        // Bit-exact parity on the full 160x224x160 blasted city scene.
        assert_eq!(async_r.cells, sync_r.cells, "160x224x160 region cells diverged");
        assert_eq!(async_dust, sync_dust, "160x224x160 dust runs diverged");
        assert_eq!(async_pieces.len(), sync_pieces.len(), "160x224x160 piece count diverged");
        for (ap, sp) in async_pieces.iter().zip(sync_pieces.iter()) {
            assert_eq!((ap.cells, ap.low, ap.high, &ap.runs), (sp.cells, sp.low, sp.high, &sp.runs));
        }

        let max_slice = min_slice_ms.iter().copied().fold(0.0f64, f64::max);
        let mut sorted = min_slice_ms.clone();
        sorted.sort_by(|a, b| a.total_cmp(b));
        let p95_slice = sorted[((sorted.len() * 95) / 100).min(sorted.len() - 1)];
        let avg_slice = min_slice_ms.iter().sum::<f64>() / min_slice_ms.len() as f64;
        eprintln!(
            "[#166 bench 160x224x160] BitGrid={bit_ms:.2}ms ({passes} passes) vs scalarBFS={scalar_ms:.2}ms ({:.1}x) | sync release={sync_ms:.2}ms | SupportJob(50k): {} slices, total={best_total_ms:.2}ms, avg={avg_slice:.2}ms, p95={p95_slice:.2}ms, max={max_slice:.2}ms, pieces={}",
            scalar_ms / bit_ms.max(0.001),
            min_slice_ms.len(),
            sync_pieces.len(),
        );

        #[cfg(not(debug_assertions))]
        assert!(
            max_slice < 4.0,
            "every SupportJob(50_000) slice on 160x224x160 must complete in < 4.0 ms in release mode (got max={max_slice:.2} ms, slices={min_slice_ms:?})"
        );
    }

    #[test]
    fn tall_far_loose_shears_undermined_tower_and_keeps_neighbor() {
        // Synthetic coarse 8-cell block grid (`32x24x32` = `25.6 m x 19.2 m x 25.6 m`) containing:
        // - Tower A (`6x22x6` blocks at x=6..12, z=6..12) carrying heavy overburden, with >75% of its base
        //   (`by = 2..5`) blasted away leaving only a single 1x1 corner leg;
        // - Tower B (`5x18x5` blocks at x=18..23, z=18..23) completely intact and separated by open air.
        let (nx, ny, nz) = (32usize, 24usize, 32usize);
        let layer = nx * nz;
        let mut region = Region::new([0, 0, 0], [nx, ny, nz]);
        let mut count = vec![0u8; nx * ny * nz];
        let concrete = crate::kinds::kind(CONCRETE, 1);
        let earth = crate::kinds::kind(EARTH, 0);
        // Solid ground slab at y = 0..2.
        for by in 0..2 {
            for bz in 0..nz {
                for bx in 0..nx {
                    let i = bx + nx * (bz + nz * by);
                    region.cells[i] = earth;
                }
            }
        }
        // Tower A: full cross-section at y=5..24, only 1 corner leg at y=2..5 (blasted base!).
        for by in 2..ny {
            for bz in 6..12 {
                for bx in 6..12 {
                    if by < 5 && !(bx == 6 && bz == 6) {
                        continue;
                    }
                    let i = bx + nx * (bz + nz * by);
                    region.cells[i] = concrete;
                    count[i] = 64;
                }
            }
        }
        // Tower B: intact neighbor separated by open air.
        for by in 2..20 {
            for bz in 18..23 {
                for bx in 18..23 {
                    let i = bx + nx * (bz + nz * by);
                    region.cells[i] = concrete;
                    count[i] = 64;
                }
            }
        }
        let mut overburden = vec![0u32; layer];
        for bz in 6..12 {
            for bx in 6..12 {
                overburden[bz * nx + bx] = 1600 * 64; // 160 m of skyscraper above top of box
            }
        }
        let blocks = Blocks { region, count, by: 8 };
        let scars = [([9 * 8, 3 * 8, 9 * 8], 32)];
        let loose = tall_far_loose(&blocks, &overburden, &scars);

        // Tower A above the blast zone must shear cleanly; Tower B must remain 100% standing.
        let mut tower_a_loose = 0usize;
        let mut tower_a_total = 0usize;
        for by in 5..ny {
            for bz in 6..12 {
                for bx in 6..12 {
                    tower_a_total += 1;
                    if loose[bx + nx * (bz + nz * by)] {
                        tower_a_loose += 1;
                    }
                }
            }
        }
        assert_eq!(tower_a_loose, tower_a_total, "undermined tall tower must collapse completely above blast zone");

        let mut neighbor_loose = 0usize;
        for by in 2..20 {
            for bz in 18..23 {
                for bx in 18..23 {
                    if loose[bx + nx * (bz + nz * by)] {
                        neighbor_loose += 1;
                    }
                }
            }
        }
        assert_eq!(neighbor_loose, 0, "intact neighboring tower must remain completely untouched");
    }

    /// A coarse box for `tall_far_loose`, 8 cells a block: full blocks of earth at the two bottom layers (so what
    /// stands on them bears on a whole face), the rest air.
    fn tall_box(nx: usize, ny: usize, nz: usize) -> (Region, Vec<u8>) {
        let mut region = Region::new([0, 0, 0], [nx, ny, nz]);
        let mut count = vec![0u8; nx * ny * nz];
        let earth = crate::kinds::kind(EARTH, 0);
        for i in 0..2 * nx * nz {
            region.cells[i] = earth;
            count[i] = 64;
        }
        (region, count)
    }

    /// A tower of 6x6 blocks at x, z = 6..12, from y = 2 up, with only every third column left at `legs_at` (12 of
    /// 36, each beside every column it lost, so what is above leans one block onto a leg).
    fn sheared_tower(ny: usize, legs_at: std::ops::Range<usize>) -> Blocks {
        let (nx, nz) = (32usize, 32usize);
        let (mut region, mut count) = tall_box(nx, ny, nz);
        let concrete = crate::kinds::kind(CONCRETE, 1);
        for by in 2..ny {
            for bz in 6..12 {
                for bx in 6..12 {
                    if legs_at.contains(&by) && (bx + bz) % 3 != 0 {
                        continue;
                    }
                    let i = bx + nx * (bz + nz * by);
                    region.cells[i] = concrete;
                    count[i] = 64;
                }
            }
        }
        Blocks { region, count, by: 8 }
    }

    #[test]
    fn tall_far_loose_shears_at_a_later_blast_on_another_floor() {
        // Blown out at floors 13..16 (`by` blocks) down to 12 of its 36 columns, 10 to 13 blocks above an earlier
        // blast at floor 3 that left the base whole. Nothing stands above the box, so the legs carry the rest and
        // only the shear check takes it down. The earlier scar's floors held; the later one must still be asked
        // about its own (#332).
        let ny = 32;
        let blocks = sheared_tower(ny, 13..16);
        let overburden = vec![0u32; 32 * 32];
        let (nx, nz) = (32usize, 32usize);
        let tower_above = |loose: &[bool]| {
            let (mut n, mut of) = (0, 0);
            for by in 16..ny {
                for bz in 6..12 {
                    for bx in 6..12 {
                        of += 1;
                        n += loose[bx + nx * (bz + nz * by)] as usize;
                    }
                }
            }
            (n, of)
        };
        let held = tall_far_loose(&blocks, &overburden, &[([9 * 8, 3 * 8, 9 * 8], 16)]);
        assert_eq!(tower_above(&held).0, 0, "the blast at floor 3 alone leaves the tower standing");
        let alone = tall_far_loose(&blocks, &overburden, &[([9 * 8, 14 * 8, 9 * 8], 32)]);
        let (n, of) = tower_above(&alone);
        assert_eq!(n, of, "the blast at floor 14 alone shears the tower");
        let both = tall_far_loose(&blocks, &overburden, &[([9 * 8, 3 * 8, 9 * 8], 16), ([9 * 8, 14 * 8, 9 * 8], 32)]);
        let (n, of) = tower_above(&both);
        assert_eq!(n, of, "an earlier blast that held at floor 3 must not keep floor 14 from being asked: {n} of {of} came loose");
    }

    #[test]
    fn tall_far_loose_keeps_steel_and_concrete_spans_past_seven_blocks() {
        // Two posts 18 blocks apart (14.4 m) carry a deck one block deep: its middle lies 9 blocks (cost 72) from
        // either post. Steel spans 150 and concrete 90, so both decks hold; at a cost cap of 64 they fell (#332).
        for (stuff, name) in [(STEEL, "steel"), (CONCRETE, "concrete")] {
            let (nx, ny, nz) = (32usize, 16usize, 16usize);
            let (mut region, mut count) = tall_box(nx, ny, nz);
            let k = crate::kinds::kind(stuff, 1);
            let mut put = |x: usize, y: usize, z: usize| {
                let i = x + nx * (z + nz * y);
                region.cells[i] = k;
                count[i] = 8;
            };
            for y in 2..10 {
                put(6, y, 8);
                put(24, y, 8);
            }
            for x in 6..=24 {
                put(x, 10, 8);
            }
            let blocks = Blocks { region, count, by: 8 };
            let loose = tall_far_loose(&blocks, &vec![0u32; nx * nz], &[([15 * 8, 10 * 8, 8 * 8], 8)]);
            let fell: Vec<usize> = (6..=24).filter(|&x| loose[x + nx * (8 + nz * 10)]).collect();
            assert!(fell.is_empty(), "a {name} deck 9 blocks from its posts must hold, but blocks at x = {fell:?} came loose");
        }
    }

    #[test]
    fn tall_far_loose_takes_overburden_on_a_column_whose_top_layer_is_empty() {
        // A thin concrete post (8 cells a block) whose top block is one layer under the box's top, which is air
        // (a setback): the most `tall_far_step` measures above the box, 3,200 cells, must come down on that block
        // and crush the block it rests on. Only the top layer took it, so the post stood (#332).
        let (nx, ny, nz) = (16usize, 8usize, 16usize);
        let (mut region, mut count) = tall_box(nx, ny, nz);
        let concrete = crate::kinds::kind(CONCRETE, 1);
        for y in 2..ny - 1 {
            let i = 8 + nx * (8 + nz * y);
            region.cells[i] = concrete;
            count[i] = 8;
        }
        let blocks = Blocks { region, count, by: 8 };
        let mut overburden = vec![0u32; nx * nz];
        overburden[8 * nx + 8] = 3200 * 64;
        let loose = tall_far_loose(&blocks, &overburden, &[([8 * 8, 4 * 8, 8 * 8], 8)]);
        assert!(loose[8 + nx * (8 + nz * (ny - 2))], "the weight above the box must come down on the post's top block");
    }

    #[test]
    fn tall_far_loose_small_high_blast_keeps_tower_on_ground_blocks() {
        // Real ground blocks from `Blocks::of` / `sample_col_coarse8` hold `count == 0` because ground cells are not
        // built cells. A tall tower standing on earth or asphalt must bear on a full `by * by` ground face, not 1:
        // otherwise every column over ~11 blocks overloads at y = 2, and any small blast high on the tower marks the
        // entire tower `struck` and brings it down (#332).
        for (ground_mat, name) in [(EARTH, "earth"), (ASPHALT, "asphalt")] {
            let (nx, ny, nz) = (32usize, 28usize, 32usize);
            let mut region = Region::new([0, 0, 0], [nx, ny, nz]);
            let mut count = vec![0u8; nx * ny * nz];
            let g_kind = crate::kinds::kind(ground_mat, 0);
            let concrete = crate::kinds::kind(CONCRETE, 1);
            // Realistic ground slab at y = 0..2 with count = 0.
            for i in 0..2 * nx * nz {
                region.cells[i] = g_kind;
            }
            // Intact 6x24x6 concrete tower at x=6..12, z=6..12, y=2..26, with a small 2-block chip high up at y=18..20.
            for by in 2..26 {
                for bz in 6..12 {
                    for bx in 6..12 {
                        if (18..20).contains(&by) && bx == 11 && bz == 11 {
                            continue;
                        }
                        let i = bx + nx * (bz + nz * by);
                        region.cells[i] = concrete;
                        count[i] = 64;
                    }
                }
            }
            let blocks = Blocks { region, count, by: 8 };
            let mut overburden = vec![0u32; nx * nz];
            for bz in 6..12 {
                for bx in 6..12 {
                    overburden[bz * nx + bx] = 800 * 64; // 80 m of tower above the box
                }
            }
            let loose = tall_far_loose(&blocks, &overburden, &[([11 * 8, 18 * 8, 11 * 8], 12)]);
            let fell = loose.iter().filter(|&&v| v).count();
            assert_eq!(fell, 0, "a small blast high on a tall tower standing on {name} must not bring it down ({fell} blocks came loose)");
        }
    }

    #[test]
    fn tall_far_loose_shears_a_tower_on_ground_blocks() {
        // The other side of the ground face (#332): a tower on real ground blocks (`count == 0`) whose legs are blown
        // out at floors 13..16 down to 12 of its 36 columns must still come down above the cut. A full ground face keeps
        // the base from reading as overloaded; it must not keep a severed tower standing.
        for (ground_mat, name) in [(EARTH, "earth"), (ASPHALT, "asphalt")] {
            let (nx, ny, nz) = (32usize, 32usize, 32usize);
            let mut region = Region::new([0, 0, 0], [nx, ny, nz]);
            let mut count = vec![0u8; nx * ny * nz];
            let g_kind = crate::kinds::kind(ground_mat, 0);
            let concrete = crate::kinds::kind(CONCRETE, 1);
            for i in 0..2 * nx * nz {
                region.cells[i] = g_kind;
            }
            for by in 2..ny {
                for bz in 6..12 {
                    for bx in 6..12 {
                        if (13..16).contains(&by) && (bx + bz) % 3 != 0 {
                            continue;
                        }
                        let i = bx + nx * (bz + nz * by);
                        region.cells[i] = concrete;
                        count[i] = 64;
                    }
                }
            }
            let blocks = Blocks { region, count, by: 8 };
            let overburden = vec![0u32; nx * nz];
            let loose = tall_far_loose(&blocks, &overburden, &[([9 * 8, 14 * 8, 9 * 8], 32)]);
            let (mut n, mut of) = (0, 0);
            for by in 16..ny {
                for bz in 6..12 {
                    for bx in 6..12 {
                        of += 1;
                        n += loose[bx + nx * (bz + nz * by)] as usize;
                    }
                }
            }
            assert_eq!(n, of, "a tower on {name} sheared at floors 13..16 must come down above the cut: {n} of {of} came loose");
        }
    }

    #[test]
    fn a_column_taller_than_glass_bears_is_asked_of_the_full_solver() {
        // #332: the pruned solver took a region whose every built cell stands straight on the ground as held, however
        // tall, while `MIN_BEARS` says a glass column over 3000 cells crushes itself.
        let h = 3200;
        // (with room over it: what reaches the box's top is left alone)
        let mut r = Region::new([0, 0, 0], [3, h + 16, 3]);
        for y in 0..h {
            let i = r.at(1, y, 1);
            r.cells[i] = if y < 2 { kind(EARTH, OWN) } else { kind(GLASS, OWN) };
        }
        let full = loose_inner(&r, None, false).0;
        assert!(full.iter().any(|&l| l), "the full solver crushes it");
        assert_eq!(loose(&r), full, "and the fast one agrees");
        let (pieces, dust) = release(&mut r, None);
        assert!(!pieces.is_empty() || !dust.is_empty(), "and what crushed comes loose");
    }

    #[test]
    fn a_column_taller_than_glass_bears_crushes_with_a_cell_beside_it() {
        // #332: one cell not standing straight on the ground kept the region on the pruned path, which bears only the
        // columns that cell leans on: a brick at the glass column's foot, or off its corner, and the column stood.
        let h = 3200;
        for brick in [[3usize, 1, 2], [3, 3, 3], [1, 5, 1]] {
            let mut r = Region::new([0, 0, 0], [5, h + 16, 5]);
            for y in 0..h {
                let i = r.at(2, y, 2);
                r.cells[i] = if y < 2 { kind(EARTH, OWN) } else { kind(GLASS, OWN) };
            }
            let i = r.at(brick[0], brick[1], brick[2]);
            r.cells[i] = kind(BRICK, OWN);
            let glass = |r: &Region, l: &[bool]| (0..l.len()).filter(|&i| l[i] && material(r.cells[i]) == GLASS).count();
            let full = loose_inner(&r, None, false).0;
            let (full, fast) = (glass(&r, &full), glass(&r, &loose(&r)));
            assert!(full > 3000, "with a brick at {brick:?} the full solver crushes the column: {full}");
            assert_eq!(fast, full, "with a brick at {brick:?} the fast one agrees");
            let (pieces, dust) = release(&mut r, None);
            let freed = pieces.iter().map(|p| p.cells).sum::<usize>() + dust.iter().map(|d| (d.x1 - d.x0) as usize).sum::<usize>();
            assert!(freed >= full, "with a brick at {brick:?} what crushed comes loose: {freed} cells");
        }
    }

    #[test]
    fn blocks_of_eight_count_a_full_block_without_wrapping() {
        // #332: `Blocks::of` counted a block's built cells in a `u8`: 512 cells wrapped (a debug build panicked).
        let mut r = Region::new([0, 0, 0], [8, 8, 8]);
        r.cells.iter_mut().for_each(|k| *k = kind(CONCRETE, OWN));
        let blocks = Blocks::of(&r, 8);
        assert_eq!(blocks.count, vec![255]);
    }

    #[test]
    fn topple_detaches_hanging_hook_tip_below_hinge() {
        // #332: a freestanding hook with a wide grounded plinth (y=4..10) that balances the lower levels,
        // a narrow pillar rising at x=20..22, z=20..24, a heavy cantilevered top arm (x=20..52) that
        // topples at hinge y=10, and a hanging hook tip descending from the arm down to y=6..10 at x=34..36,
        // z=10..14 over open air. Without below-hinge reachability re-checking, `topple` marks only `cy >= 10`
        // loose and leaves the tip at y=6..10 floating in mid-air.
        let mut r = yard();
        let concrete = kind(CONCRETE, OWN);
        // Wide L-shaped grounded plinth at y=4..10 spanning x=10..56 and z=8..26 while leaving open air
        // around and under the hanging tip at (x=34..36, y=4..10, z=10..14), so levels 4..9 stay balanced.
        block_of(&mut r, (10, 30), (4, 10), (8, 26), concrete);
        block_of(&mut r, (10, 56), (4, 10), (20, 26), concrete);
        // Narrow pillar rising from plinth at x=20..22, y=10..18, z=20..24.
        block_of(&mut r, (20, 22), (10, 18), (20, 24), concrete);
        // Upper arm bridging forward (-z) along x=20..22 and right (+x) along z=10..14 at y=16..18.
        block_of(&mut r, (20, 22), (16, 18), (10, 24), concrete);
        block_of(&mut r, (20, 36), (16, 18), (10, 14), concrete);
        // Heavy overhanging head at x=36..56, y=16..30, z=10..14 (pulls COM past x=35+1+2=38 at y=10..15).
        block_of(&mut r, (36, 56), (16, 30), (10, 14), concrete);
        // Hanging hook tip descending below the hinge (y=6..16) at x=34..36, z=10..14 over open air (y=4..6 is air).
        block_of(&mut r, (34, 36), (6, 16), (10, 14), concrete);

        // Sanity: before topple, the whole hook is reachable by `loose`.
        let base_loose = loose(&r);
        assert!(
            !base_loose[r.at(35, 7, 12)],
            "hanging hook tip must initially be reached via the upper arm before topple"
        );

        // 1. Direct `topple(&r, &mut is_loose)` must detach the tip below the hinge AND keep the grounded plinth.
        let mut is_loose = base_loose.clone();
        topple(&r, &mut is_loose);
        assert!(is_loose[r.at(21, 14, 22)], "upper pillar above hinge must topple");
        assert!(
            is_loose[r.at(35, 7, 12)],
            "hanging hook tip below hinge must not be left floating after topple"
        );
        assert!(!is_loose[r.at(12, 6, 22)], "grounded plinth below hinge must remain standing");

        // 2. Fast-path `release` and `SupportJob` must agree bit-for-bit and leave no floating tip cells.
        let (det, _) = assert_job_matches_release(&r, None, 2048, "topple_hook_tip");
        assert!(det > 0, "hook must detach");
        let mut after = clone_region(&r);
        let (pieces, _) = release(&mut after, None);
        assert_eq!(after.cells[after.at(35, 7, 12)], 0, "hanging tip cell must be removed from region");
        assert_ne!(after.cells[after.at(12, 6, 22)], 0, "grounded plinth must stay in region");
        assert_eq!(pieces.len(), 1, "toppled hook and its hanging tip must detach as one whole body");
    }

    #[test]
    fn support_job_pools_scratch_and_coexists_with_far_loose() {
        let mut r = yard();
        let concrete = kind(CONCRETE, OWN);
        block_of(&mut r, (10, 22), (4, 16), (10, 22), concrete);
        // Carve out the base so the upper section is non-vertical and enters SeedFrontier/Propagate.
        block_of(&mut r, (10, 20), (4, 8), (10, 22), 0);

        let mut job = SupportJob::new(clone_region(&r), None);
        // Step just into SeedFrontier / Propagate so `job` holds `SUPPORT_SCRATCH.waiting`.
        let mut paused_in_solve = false;
        for _ in 0..200 {
            if job.step(64) {
                break;
            }
            if matches!(job.phase, SupportPhase::SeedFrontier | SupportPhase::Propagate) {
                paused_in_solve = true;
                break;
            }
        }
        assert!(paused_in_solve, "expected SupportJob to pause in SeedFrontier/Propagate");

        // Running `far_loose` while `SupportJob` holds `SUPPORT_SCRATCH.waiting` must not panic.
        let blocks = Blocks {
            region: clone_region(&r),
            count: r.cells.iter().map(|&k| if k != 0 && !is_ground(k) { 64 } else { 0 }).collect(),
            by: 1,
        };
        let _ = far_loose(&blocks, &[([15, 6, 15], 12)]);

        // Finishing the job returns pooled buffers cleanly to SUPPORT_SCRATCH; a second job reuses them.
        let (_, pieces1, _) = job.finish();
        let scratch_after_1 = scratch_mem_bytes();
        assert!(scratch_after_1 > 0, "finished SupportJob must return reusable buffers to SUPPORT_SCRATCH");

        let job2 = SupportJob::new(clone_region(&r), None);
        let (_, pieces2, _) = job2.finish();
        assert_eq!(pieces1.len(), pieces2.len());
        let scratch_after_2 = scratch_mem_bytes();
        assert!(
            scratch_after_2 <= scratch_after_1,
            "second identical SupportJob must reuse pooled scratch without growing ({scratch_after_1} -> {scratch_after_2})"
        );
    }

    #[test]
    fn stress_propagation_distinguishes_material_weight_steel_yield_and_brick_shear() {
        // 1. Material-weighted vertical & cantilever load: concrete carries ~4x the mass & moment of wood.
        let make_cantilever = |mat: u8, span: usize, tip_load_h: usize, tip_mat: u8| -> Region {
            let mut r = Region::new([0, 0, 0], [40, 24, 10]);
            let g = kind(EARTH, OWN);
            let beam = kind(mat, OWN);
            let load = kind(tip_mat, OWN);
            for z in 0..10 {
                for x in 0..40 {
                    let idx = r.at(x, 0, z);
                    r.cells[idx] = g;
                }
            }
            // Vertical pillar at x = 4, z = 5, y = 1..10.
            for y in 1..10 {
                let idx = r.at(4, y, 5);
                r.cells[idx] = beam;
            }
            // Horizontal cantilever arm along +x from x = 5..5+span at y = 9, z = 5.
            for x in 5..(5 + span) {
                let idx = r.at(x, 9, 5);
                r.cells[idx] = beam;
            }
            // Tip weight stacked at the far end of the arm.
            for dy in 1..=tip_load_h {
                for dz in 4..=6 {
                    let idx = r.at(4 + span, 9 + dy, dz);
                    r.cells[idx] = load;
                }
            }
            r
        };

        let wood_r = make_cantilever(WOOD, 10, 2, WOOD);
        let conc_r = make_cantilever(CONCRETE, 10, 2, CONCRETE);
        let wood_sf = analyze_stress(&wood_r);
        let conc_sf = analyze_stress(&conc_r);
        let root_idx = wood_r.at(4, 9, 5);
        assert!(
            conc_sf.vertical_load_kg[root_idx] > wood_sf.vertical_load_kg[root_idx] * 3.0,
            "concrete cantilever must carry >3x the material-weighted load of wood: conc={}, wood={}",
            conc_sf.vertical_load_kg[root_idx],
            wood_sf.vertical_load_kg[root_idx]
        );
        assert!(
            conc_sf.cantilever_moment[root_idx] > wood_sf.cantilever_moment[root_idx] * 3.0,
            "concrete cantilever moment must exceed wood moment by >3x"
        );

        // 2. Ductile steel cantilever under heavy concrete tip load enters PlasticYield + emits stress-creaks.
        let steel_r = make_cantilever(STEEL, 24, 12, STEEL);
        let steel_sf = analyze_stress(&steel_r);
        let steel_yields = steel_sf.yield_sites();
        assert!(
            !steel_yields.is_empty(),
            "heavily loaded steel cantilever must enter PlasticYield (max_stress={:.3})",
            steel_sf.max_stress
        );
        assert!(
            steel_sf.shear_sites().is_empty(),
            "ductile steel must yield plastically rather than fail by BrittleShear"
        );
        // Bending axis for a +X cantilever under -Y gravity should align with +Z.
        assert!(
            steel_yields[0].bend_axis[2].abs() > 0.9,
            "bend axis for +X cantilever should point along Z, got {:?}",
            steel_yields[0].bend_axis
        );

        // 3. Brittle brick cantilever under heavy load fails by BrittleShear (never PlasticYield).
        let brick_r = make_cantilever(BRICK, 14, 8, BRICK);
        let brick_sf = analyze_stress(&brick_r);
        assert!(
            !brick_sf.shear_sites().is_empty(),
            "overloaded brick cantilever must fail by BrittleShear (max_stress={:.3})",
            brick_sf.max_stress
        );
        assert!(
            brick_sf.yield_sites().is_empty(),
            "brittle brick must not enter ductile PlasticYield"
        );
        assert!(!brick_sf.creaks.is_empty(), "overloaded structure must emit StressCreakEvent");

        // 4. Determinism: identical regions produce bit-exact stress fields and creak events.
        let brick_sf2 = analyze_stress(&brick_r);
        assert_eq!(brick_sf.stress, brick_sf2.stress);
        assert_eq!(brick_sf.creaks, brick_sf2.creaks);
    }

    #[test]
    fn upper_floor_impact_pancakes_multi_storey_slabs_and_stops_at_bedrock() {
        // 3-storey brick floor slabs at y = 4, 8, 12 inside a 20x18x20 box on earth bedrock at y = 0..2.
        let mut r = Region::new([0, 0, 0], [20, 18, 20]);
        let earth = kind(EARTH, OWN);
        let brick = kind(BRICK, OWN);
        for z in 0..20 {
            for x in 0..20 {
                for y in 0..2 {
                    let i = r.at(x, y, z);
                    r.cells[i] = earth;
                }
                // Perimeter columns hold the 3 floor slabs up until punched through.
                if x == 1 || x == 18 || z == 1 || z == 18 {
                    for y in 2..=12 {
                        let i = r.at(x, y, z);
                        r.cells[i] = brick;
                    }
                }
                for fy in [4usize, 8, 12] {
                    if x >= 1 && x <= 18 && z >= 1 && z <= 18 {
                        let i = r.at(x, fy, z);
                        r.cells[i] = brick;
                    }
                }
            }
        }

        // Heavy falling upper-floor slab (4000 kg at 85 cells/s) strikes top floor at (10, 12, 10).
        let res = evaluate_pancake_crush(&mut r, [10, 12, 10], 4_000.0, 85.0, 3);
        assert!(
            res.stages.len() >= 2,
            "heavy upper-floor impact must pancake through at least 2 storeys, got {} stages",
            res.stages.len()
        );
        assert!(res.total_crushed_cells > 20, "pancaking must punch through slab cells");
        assert!(res.accumulated_mass_kg > 4_000.0, "falling mass must grow with detached floor slabs");
        assert!(!res.creaks.is_empty(), "pancaking crush must emit creak/crush events");
        // Bedrock at y = 1 must remain intact.
        assert_eq!(material(r.cells[r.at(10, 1, 10)]), EARTH, "bedrock must stop pancaking");

        // Guardrails: non-finite / tiny impact produces empty result without panicking.
        let bad = evaluate_pancake_crush(&mut r, [10, 12, 10], f32::NAN, 80.0, 3);
        assert!(bad.stages.is_empty());

        // Chunk-on-chunk pancaking: heavy brick slab crushes brittle brick chunk below, while steel resists.
        let brick_hit = evaluate_chunk_pancake(1_800.0, 65.0, 900.0, BRICK, 240);
        assert!(brick_hit.should_crush && brick_hit.knock_boost > 0.0);
        assert_eq!(brick_hit.failure_mode, StructuralFailureMode::CompressionCrush);

        let steel_hit = evaluate_chunk_pancake(1_800.0, 65.0, 1_800.0, STEEL, 240);
        assert!(!steel_hit.should_crush, "ductile steel chunk must resist moderate brick-crushing impact");
    }
}

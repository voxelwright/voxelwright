//! Bit-packed 3D occupancy/reachability grid and low-level voxel bit-parallel kernels (#1499).

use super::*;

/// Minimum `bears(material)` across all materials in `kinds.rs` (`GLASS => 3_000`).
/// A purely vertical column of built cells standing directly on ground with height `<= MIN_BEARS`
/// can never crush any cell beneath it and is guaranteed 100% supported.
pub(super) const MIN_BEARS: usize = 3_000;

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
pub(super) fn spread_x_within_word(r: u64, s: u64) -> u64 {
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
pub(super) fn bit_reach_layer_raw(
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
pub(super) fn border_word_mask(nx: usize, ny: usize, nz: usize, y: usize, z: usize, wx: usize, words_x: usize) -> u64 {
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
pub(super) fn pack_row_bits(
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
pub(super) fn holder_of(i: usize, how: u8, nx: usize, layer: usize) -> usize {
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
pub(super) fn frontier_seed_mask(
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
pub(super) fn has_nonzero_kind(slice: &[Kind]) -> bool {
    let (chunks, rem) = slice.as_chunks::<4>();
    for c in chunks {
        if (c[0] | c[1] | c[2] | c[3]) != 0 {
            return true;
        }
    }
    rem.iter().any(|&k| k != 0)
}

/// Highest `y + 1` in `r` that contains any non-air cell: empty sky layers above it need never be scanned.
#[inline]
pub(super) fn active_layers(r: &Region) -> usize {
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
pub(super) fn pack_xyz(x: usize, y: usize, z: usize) -> u32 {
    (x as u32) | ((z as u32) << 10) | ((y as u32) << 20)
}

#[inline]
pub(super) fn unpack_xyz(q: u32) -> (usize, usize, usize) {
    ((q & 1023) as usize, (q >> 20) as usize, ((q >> 10) & 1023) as usize)
}


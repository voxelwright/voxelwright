//! Fine-voxel geometry operations (#139): outside face meshing with smooth corner normals and
//! ambient openness (`fine.ts`), base64/LEB128 RLE decode and encode (`runs.ts`, `robotaxi.ts`),
//! and shell-preserving coarsening and edge-leak sealing (`voxel-shell.ts`).
//!
//! Runs in the same `core.wasm` module (compiled with `+simd128,+bulk-memory`) as the voxel world
//! core, reusing scratch allocations across calls so vehicle loading and prewarming do not churn
//! memory or stall the page thread.

use crate::tree::Kind;

const GLASS: u16 = 11;
const STEEL: u16 = 12;
const LAMP: u16 = 15;

const OPEN_REACH: usize = 3;
const MOST_MOVE: f64 = 1.5;
const REACH: f64 = 5.0;
/// How much further a corner may be moved than its neighbour a cell away, and over how many cells that is eased (fine.ts).
const EASE: f64 = 0.5;
const EASE_TURNS: usize = 3;
/// How far round a corner of a small thing its place is measured (fine.ts).
const SMALL_REACH: usize = 2;
/// How many times a corner's normal and openness are evened with its neighbours', and how alike theirs must be (fine.ts).
const EVEN_TURNS: usize = 6;
const EVEN_WITHIN: f64 = 0.5;
const LEAST_FACING: f64 = 0.0;
/// Maximum fine-voxel cell count allowed across FFI entrypoints (16M cells).
pub const MAX_FINE_CELLS: usize = 16_777_216;
/// Maximum smooth-normal kernel reach allowed across FFI entrypoints.
pub const MAX_REACH: usize = 16;

#[inline]
fn checked_volume(w: usize, h: usize, d: usize) -> Option<usize> {
    let n = w.checked_mul(h)?.checked_mul(d)?;
    (n <= MAX_FINE_CELLS).then_some(n)
}

#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

#[inline]
fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    v.max(lo).min(hi)
}

/// Reusable scratch storage for fine-voxel operations on one core instance.
#[derive(Default)]
pub struct FineBuf {
    pub(crate) phone: bool,
    pub cells: Vec<Kind>,
    pub out_cells: Vec<Kind>,
    pub out_size: [usize; 3],
    pub bytes: Vec<u8>,
    pub palette: Vec<Kind>,
    pub faces: Vec<u32>,
    pub smooth: Vec<u32>,
    pub surface: Vec<u32>,
    pub filled: usize,
    // Reusable working arrays for smooth normals & flood fills (`queue` is reused as `slot` after BFS finishes).
    wall: Vec<u8>,
    pub out_air: Vec<u8>,
    queue: Vec<u32>,
    sum: Vec<u16>,
    shut: Vec<i32>,
    known: Vec<[f32; 5]>,
    moves: Vec<f64>,
    even: Vec<[f32; 4]>,
    eased: Vec<f64>,
    places: Vec<u32>,
    baked_words: Vec<u32>,
    baked_set: Vec<usize>,
    baked_flag: Vec<u8>,
    holes: Vec<u32>,
    pub raw_bytes: Vec<u8>,
}

/// Resizes a large Wasm scratch `Vec` to `len` without `Vec::resize`'s 2x capacity doubling (#255).
#[inline]
fn resize_exact_zero<T: Copy + Default>(v: &mut Vec<T>, len: usize) {
    v.clear();
    if v.capacity() < len {
        v.reserve_exact(len);
    }
    v.resize(len, T::default());
}

fn resize_smooth_grid<T: Copy + Default>(v: &mut Vec<T>, len: usize, _phone: bool) {
    resize_exact_zero(v, len);
}

impl FineBuf {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn prepare_cells(&mut self, len: usize) -> *mut Kind {
        if self.cells.capacity() < len {
            self.cells.reserve_exact(len - self.cells.len());
        }
        self.cells.resize(len, 0);
        self.cells.as_mut_ptr()
    }

    /// Total heap capacity (bytes) held across all output and internal working buffers in `FineBuf` (#544).
    pub fn heap_bytes(&self) -> usize {
        self.cells.capacity() * std::mem::size_of::<Kind>()
            + self.out_cells.capacity() * std::mem::size_of::<Kind>()
            + self.bytes.capacity()
            + self.palette.capacity() * std::mem::size_of::<Kind>()
            + self.faces.capacity() * std::mem::size_of::<u32>()
            + self.smooth.capacity() * std::mem::size_of::<u32>()
            + self.surface.capacity() * std::mem::size_of::<u32>()
            + self.wall.capacity()
            + self.out_air.capacity()
            + self.queue.capacity() * std::mem::size_of::<u32>()
            + self.sum.capacity() * std::mem::size_of::<u16>()
            + self.shut.capacity() * std::mem::size_of::<i32>()
            + self.known.capacity() * std::mem::size_of::<[f32; 5]>()
            + self.moves.capacity() * std::mem::size_of::<f64>()
            + self.even.capacity() * std::mem::size_of::<[f32; 4]>()
            + self.eased.capacity() * std::mem::size_of::<f64>()
            + self.places.capacity() * std::mem::size_of::<u32>()
            + self.baked_words.capacity() * std::mem::size_of::<u32>()
            + self.baked_set.capacity() * std::mem::size_of::<usize>()
            + self.baked_flag.capacity()
            + self.holes.capacity() * std::mem::size_of::<u32>()
            + self.raw_bytes.capacity()
    }

    /// Drops dense temporary grids and corner workspaces after smoothing so `mainCore` never retains
    /// multi-megabyte scratch buffers between rare phone car/chunk remeshes (#544).
    fn release_smooth_scratch(&mut self) {
        self.wall = Vec::new();
        self.sum = Vec::new();
        self.shut = Vec::new();
        self.queue = Vec::new();
        self.known = Vec::new();
        self.moves = Vec::new();
        self.even = Vec::new();
        self.eased = Vec::new();
        self.places = Vec::new();
        self.baked_words = Vec::new();
        self.baked_set = Vec::new();
        self.baked_flag = Vec::new();
        self.holes = Vec::new();
    }

    /// Releases phone-tier output/input buffers after JS has copied them out so `FineBuf` returns to ~0 B at rest (#544).
    pub fn trim_phone(&mut self) {
        if !self.phone {
            return;
        }
        self.release_smooth_scratch();
        self.cells = Vec::new();
        self.out_cells = Vec::new();
        self.bytes = Vec::new();
        self.palette = Vec::new();
        self.faces = Vec::new();
        self.smooth = Vec::new();
        self.surface = Vec::new();
        self.out_air = Vec::new();
        self.raw_bytes = Vec::new();
    }
}

// ── Base64 + LEB128 RLE decode & encode ─────────────────────────────────────

const B64_ENC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[inline]
fn b64_val(b: u8) -> i8 {
    match b {
        b'A'..=b'Z' => (b - b'A') as i8,
        b'a'..=b'z' => (b - b'a' + 26) as i8,
        b'0'..=b'9' => (b - b'0' + 52) as i8,
        b'+' => 62,
        b'/' => 63,
        _ => -1,
    }
}

/// Decodes standard ASCII base64 (ignoring ASCII whitespace, matching `atob`) into `out`.
fn decode_base64(input: &[u8], out: &mut Vec<u8>) -> bool {
    out.clear();
    out.reserve((input.len() * 3) / 4 + 3);
    let mut vals = [0u8; 4];
    let mut count = 0usize;
    let mut pad = 0usize;
    for &b in input {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            pad += 1;
            if pad > 2 {
                return false;
            }
            vals[count] = 0;
            count += 1;
        } else {
            if pad > 0 {
                return false;
            }
            let v = b64_val(b);
            if v < 0 {
                return false;
            }
            vals[count] = v as u8;
            count += 1;
        }
        if count == 4 {
            let n = ((vals[0] as u32) << 18) | ((vals[1] as u32) << 12) | ((vals[2] as u32) << 6) | (vals[3] as u32);
            out.push((n >> 16) as u8);
            if pad < 2 {
                out.push((n >> 8) as u8);
            }
            if pad == 0 {
                out.push(n as u8);
            }
            count = 0;
            pad = 0;
        }
    }
    if count == 1 || (count > 0 && pad > 0) {
        return false;
    }
    if count == 2 {
        let n = ((vals[0] as u32) << 18) | ((vals[1] as u32) << 12);
        out.push((n >> 16) as u8);
    } else if count == 3 {
        let n = ((vals[0] as u32) << 18) | ((vals[1] as u32) << 12) | ((vals[2] as u32) << 6);
        out.push((n >> 16) as u8);
        out.push((n >> 8) as u8);
    }
    true
}

fn encode_base64(input: &[u8], out: &mut Vec<u8>) {
    out.clear();
    out.reserve(input.len().div_ceil(3) * 4);
    let (chunks, rem) = input.as_chunks::<3>();
    for c in chunks {
        let n = ((c[0] as u32) << 16) | ((c[1] as u32) << 8) | (c[2] as u32);
        out.push(B64_ENC[((n >> 18) & 63) as usize]);
        out.push(B64_ENC[((n >> 12) & 63) as usize]);
        out.push(B64_ENC[((n >> 6) & 63) as usize]);
        out.push(B64_ENC[(n & 63) as usize]);
    }
    if rem.len() == 1 {
        let n = (rem[0] as u32) << 16;
        out.push(B64_ENC[((n >> 18) & 63) as usize]);
        out.push(B64_ENC[((n >> 12) & 63) as usize]);
        out.push(b'=');
        out.push(b'=');
    } else if rem.len() == 2 {
        let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
        out.push(B64_ENC[((n >> 18) & 63) as usize]);
        out.push(B64_ENC[((n >> 12) & 63) as usize]);
        out.push(B64_ENC[((n >> 6) & 63) as usize]);
        out.push(b'=');
    }
}

/// Decodes raw LEB128 runs (`count`, `palette_index`) into `cells` (exact length `n`).
/// Returns `Some(filled_count)` or `None` if malformed (matching `runs.ts` validation).
fn unrun_raw_into(raw: &[u8], palette: &[Kind], n: usize, cells: &mut Vec<Kind>) -> Option<usize> {
    cells.clear();
    cells.resize(n, 0);
    let mut at = 0usize;
    let mut k = 0usize;
    let mut filled = 0usize;
    let read_u32 = |at: &mut usize| -> Option<usize> {
        let mut v = 0u64;
        let mut shift = 0u32;
        loop {
            if *at >= raw.len() || shift > 28 {
                return None;
            }
            let b = raw[*at];
            *at += 1;
            v += ((b & 127) as u64) << shift;
            if b < 128 {
                return usize::try_from(v).ok();
            }
            shift += 7;
        }
    };
    while at < raw.len() {
        let c = read_u32(&mut at)?;
        let v = read_u32(&mut at)?;
        if c > n - k || v >= palette.len() {
            return None;
        }
        if v != 0 {
            let kind = palette[v];
            if kind != 0 {
                cells[k..k + c].fill(kind);
                filled += c;
            }
        }
        k += c;
    }
    if k != n {
        return None;
    }
    Some(filled)
}

/// Decodes base64 LEB128 runs in `buf.bytes` with `buf.palette` into `buf.cells[..n]`.
/// Returns filled cell count on success, or -1 on invalid input.
pub fn unrun_b64(buf: &mut FineBuf, n: usize) -> i32 {
    if n > MAX_FINE_CELLS {
        return -1;
    }
    let FineBuf { bytes, raw_bytes, palette, cells, filled, .. } = buf;
    if !decode_base64(bytes, raw_bytes) {
        return -1;
    }
    let res = unrun_raw_into(raw_bytes, palette, n, cells);
    if raw_bytes.capacity() > 65_536 {
        *raw_bytes = Vec::new();
    }
    match res {
        Some(cnt) => {
            *filled = cnt;
            cnt as i32
        }
        None => -1,
    }
}

/// Encodes `cells` into `(palette, base64 LEB128 runs)` matching `robotaxi.ts:encodeRuns`.
/// Palette goes to `buf.palette` (0 first for air), base64 ASCII goes to `buf.bytes`.
pub fn encode_runs(cells: &[Kind], palette: &mut Vec<Kind>, raw_bytes: &mut Vec<u8>, b64_bytes: &mut Vec<u8>) {
    palette.clear();
    palette.push(0);
    raw_bytes.clear();
    raw_bytes.reserve(cells.len() / 8 + 64);

    #[inline]
    fn push_leb(mut v: usize, out: &mut Vec<u8>) {
        loop {
            let mut b = (v & 127) as u8;
            v >>= 7;
            if v != 0 {
                b |= 128;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
    }

    let n = cells.len();
    let mut i = 0usize;
    while i < n {
        let kk = cells[i];
        let mut j = i + 1;
        while j < n && cells[j] == kk {
            j += 1;
        }
        let idx = if kk == 0 {
            0
        } else if let Some(pos) = palette.iter().position(|&p| p == kk) {
            pos
        } else {
            let pos = palette.len();
            palette.push(kk);
            pos
        };
        push_leb(j - i, raw_bytes);
        push_leb(idx, raw_bytes);
        i = j;
    }
    encode_base64(raw_bytes, b64_bytes);
}

// ── Face meshing & smooth normals (`fine.ts`) ───────────────────────────────

#[inline]
fn count_nonzero(cells: &[Kind]) -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        use core::arch::wasm32::*;
        let zero = u16x8_splat(0);
        let one = u16x8_splat(1);
        let mut total = 0usize;
        let chunks = cells.chunks_exact(8);
        let rem = chunks.remainder();
        // Accumulate into a u16x8 lane counter in batches of up to 32768 chunks to avoid u16 overflow.
        let mut ptr = cells.as_ptr();
        let mut left = chunks.len();
        while left > 0 {
            let batch = left.min(32768);
            let mut acc = zero;
            for _ in 0..batch {
                // SAFETY: `ptr` advances in 8-`u16` (16-byte) steps over `chunks.len()` full chunks within `cells`,
                // so both the load and `ptr.add(8)` stay within `cells`'s allocation (or one-past-the-end).
                let v = unsafe {
                    let loaded = v128_load(ptr as *const v128);
                    ptr = ptr.add(8);
                    loaded
                };
                let nz = v128_andnot(one, u16x8_eq(v, zero));
                acc = u16x8_add(acc, nz);
            }
            total += u16x8_extract_lane::<0>(acc) as usize
                + u16x8_extract_lane::<1>(acc) as usize
                + u16x8_extract_lane::<2>(acc) as usize
                + u16x8_extract_lane::<3>(acc) as usize
                + u16x8_extract_lane::<4>(acc) as usize
                + u16x8_extract_lane::<5>(acc) as usize
                + u16x8_extract_lane::<6>(acc) as usize
                + u16x8_extract_lane::<7>(acc) as usize;
            left -= batch;
        }
        for &k in rem {
            total += (k != 0) as usize;
        }
        return total;
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        cells.iter().filter(|&&k| k != 0).count()
    }
}

/// Adds `src[0..len]` elementwise into `dst[0..len]` (contiguous i32 slices), SIMD-accelerated on wasm32.
#[inline]
fn add_i32_slice(dst: &mut [i32], src: &[i32]) {
    debug_assert_eq!(dst.len(), src.len());
    #[cfg(target_arch = "wasm32")]
    {
        use core::arch::wasm32::*;
        let n = dst.len().min(src.len());
        let mut i = 0;
        let dptr = dst.as_mut_ptr();
        let sptr = src.as_ptr();
        while i + 4 <= n {
            // SAFETY: `i + 4 <= n <= dst.len()` and `n <= src.len()`, so both `dptr.add(i)` and `sptr.add(i)`
            // point to 4 valid `i32` elements (16 bytes); `v128_load`/`v128_store` accept unaligned pointers.
            unsafe {
                let a = v128_load(dptr.add(i) as *const v128);
                let b = v128_load(sptr.add(i) as *const v128);
                v128_store(dptr.add(i) as *mut v128, i32x4_add(a, b));
            }
            i += 4;
        }
        while i < n {
            dst[i] += src[i];
            i += 1;
        }
        return;
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        for (d, &s) in dst.iter_mut().zip(src.iter()) {
            *d += s;
        }
    }
}

/// Fuses the X and Z prefixes before folding each small Y plane into the preceding plane.
fn prefix_3d<T: Copy>(
    cells: &mut [T], w: usize, h: usize, d: usize,
    add: impl Fn(T, T) -> T, add_slice: impl Fn(&mut [T], &[T]),
) {
    let plane = w * d;
    for y in 0..h {
        let base = y * plane;
        for z in 0..d {
            let at = base + z * w;
            let row = &mut cells[at..at + w];
            let mut acc = row[0];
            for value in &mut row[1..] {
                acc = add(acc, *value);
                *value = acc;
            }
            if z > 0 {
                let (prev, curr) = cells[at - w..at + w].split_at_mut(w);
                add_slice(curr, prev);
            }
        }
        if y > 0 {
            let (prev, curr) = cells[base - plane..base + plane].split_at_mut(plane);
            add_slice(curr, prev);
        }
    }
}

#[inline]
fn alike(v: u32) -> u32 {
    if v == 0 {
        0
    } else {
        (((v & 1023) + 4) >> 3) | ((((v >> 10) & 1023) + 4) >> 3) << 7 | ((v >> 20) & 4095) << 14
    }
}

#[inline]
fn fold(x: f64, y: f64, z: f64) -> u32 {
    let s = x.abs() + y.abs() + z.abs();
    let mut u = x / s;
    let mut v = y / s;
    if z < 0.0 {
        let pu = u;
        u = (1.0 - v.abs()) * if pu >= 0.0 { 1.0 } else { -1.0 };
        v = (1.0 - pu.abs()) * if v >= 0.0 { 1.0 } else { -1.0 };
    }
    (js_round((u * 0.5 + 0.5) * 1022.0) as u32) | ((js_round((v * 0.5 + 0.5) * 1022.0) as u32) << 10)
}

#[cfg(any(feature = "offline-tools", test))]
#[inline]
pub(crate) fn fold_oct(x: f64, y: f64, z: f64) -> u32 {
    fold(x, y, z)
}

#[inline]
pub(crate) fn unfold_oct(word: u32) -> [f64; 3] {
    let fx = ((word & 1023) as f64 / 1022.0) * 2.0 - 1.0;
    let fy = (((word >> 10) & 1023) as f64 / 1022.0) * 2.0 - 1.0;
    let mut nx = fx;
    let mut ny = fy;
    let nz = 1.0 - fx.abs() - fy.abs();
    if nz < 0.0 {
        let t = -nz;
        nx += if nx >= 0.0 { -t } else { t };
        ny += if ny >= 0.0 { -t } else { t };
    }
    let l = (nx * nx + ny * ny + nz * nz).sqrt().max(1e-12);
    [nx / l, ny / l, nz / l]
}

#[inline]
fn write_leb128(mut v: usize, out: &mut Vec<u8>) {
    loop {
        let mut b = (v & 127) as u8;
        v >>= 7;
        if v != 0 {
            b |= 128;
        }
        out.push(b);
        if v == 0 {
            break;
        }
    }
}

#[inline]
fn read_leb128(raw: &[u8], at: &mut usize) -> Option<usize> {
    let mut v = 0u64;
    let mut shift = 0u32;
    loop {
        if *at >= raw.len() || shift > 28 {
            return None;
        }
        let b = raw[*at];
        *at += 1;
        v += ((b & 127) as u64) << shift;
        if b < 128 {
            return usize::try_from(v).ok();
        }
        shift += 7;
    }
}

/// Encodes sorted interleaved `[corner_idx, smooth_word, ...]` pairs into base64 of
/// `[count: LEB128] + count * ([delta_idx: LEB128][word_u32_le: 4 bytes])`.
pub fn encode_surface_b64(pairs: &[u32], raw: &mut Vec<u8>, b64: &mut Vec<u8>) {
    raw.clear();
    let count = pairs.len() / 2;
    write_leb128(count, raw);
    let mut prev = 0u32;
    for chunk in pairs.as_chunks::<2>().0 {
        let idx = chunk[0];
        let word = chunk[1];
        let delta = idx.saturating_sub(prev);
        prev = idx;
        write_leb128(delta as usize, raw);
        raw.extend_from_slice(&word.to_le_bytes());
    }
    encode_base64(raw, b64);
}

/// Decodes base64 surface stream from `buf.bytes` into `buf.surface` (`[idx, word, ...]`).
/// Returns the number of corner pairs decoded, or `-1` on invalid input.
pub fn decode_surface_b64(buf: &mut FineBuf) -> i32 {
    if !decode_base64(&buf.bytes, &mut buf.raw_bytes) {
        buf.surface.clear();
        return -1;
    }
    let raw = &buf.raw_bytes;
    let mut i = 0usize;
    let Some(count) = read_leb128(raw, &mut i) else {
        buf.surface.clear();
        return -1;
    };
    if count > MAX_FINE_CELLS {
        buf.surface.clear();
        return -1;
    }
    buf.surface.clear();
    buf.surface.reserve(count * 2);
    let mut prev = 0u32;
    for _ in 0..count {
        let Some(delta) = read_leb128(raw, &mut i) else {
            buf.surface.clear();
            return -1;
        };
        if i + 4 > raw.len() {
            buf.surface.clear();
            return -1;
        }
        let Some(idx) = prev.checked_add(delta as u32) else {
            buf.surface.clear();
            return -1;
        };
        prev = idx;
        let word = u32::from_le_bytes([raw[i], raw[i + 1], raw[i + 2], raw[i + 3]]);
        i += 4;
        buf.surface.push(idx);
        buf.surface.push(word);
    }
    count as i32
}

/// Square outside faces (exact match with `fine.ts` `faces`). Returns number of faces.
pub fn faces_square(buf: &mut FineBuf, w: usize, h: usize, d: usize) -> usize {
    if w == 0 || h == 0 || d == 0 {
        buf.filled = 0;
        buf.faces.clear();
        buf.smooth.clear();
        return 0;
    }
    let Some(n) = checked_volume(w, h, d) else {
        buf.filled = 0;
        buf.faces.clear();
        buf.smooth.clear();
        return 0;
    };
    if buf.cells.len() < n {
        buf.filled = 0;
        buf.faces.clear();
        buf.smooth.clear();
        return 0;
    }
    let cells = &buf.cells[..n];
    buf.filled = count_nonzero(cells);
    buf.faces.clear();
    buf.smooth.clear();
    if buf.filled == 0 {
        return 0;
    }
    let out = &mut buf.faces;
    for axis in 0..3usize {
        for side in 0..2usize {
            let step: isize = side as isize * 2 - 1;
            let inner = if axis == 0 { w } else { d };
            let along = if axis == 0 { d } else { w };
            let stride = if axis == 0 { w } else { 1 };
            let next: isize = match axis {
                0 => step,
                1 => step * (w * d) as isize,
                _ => step * w as isize,
            };
            let room = match axis {
                0 => w as isize,
                1 => h as isize,
                _ => d as isize,
            };
            for a in 0..h {
                for b in 0..inner {
                    let looked_in = if axis == 1 { a as isize + step } else { b as isize + step };
                    let open = looked_in < 0 || looked_in >= room;
                    let row = if axis == 0 { (a * d) * w + b } else { (a * d + b) * w };
                    let mut start = 0usize;
                    let mut kind = 0u16;
                    let mut i = row;
                    for c in 0..=along {
                        let own = if c < along { cells[i] } else { 0 };
                        if own == 0 && kind == 0 {
                            i += stride;
                            continue;
                        }
                        let k = if own != 0 && (open || cells[(i as isize + next) as usize] == 0) { own } else { 0 };
                        if k == kind && c - start < 255 {
                            i += stride;
                            continue;
                        }
                        if kind != 0 {
                            let sx = if axis == 0 { b } else { start };
                            let sz = if axis == 0 { start } else { b };
                            out.push((sx | (a << 10) | (sz << 20)) as u32);
                            out.push(((c - start) | (axis << 8) | (side << 10) | ((kind as usize) << 16)) as u32);
                        }
                        start = c;
                        kind = k;
                        i += stride;
                    }
                }
            }
        }
    }
    out.len() / 2
}

struct Lookups {
    normal: [Vec<(isize, f64)>; 3],
    open: Vec<(isize, i32)>,
    shape: Vec<(isize, i32)>,
    small: Vec<(isize, i32)>,
}

fn build_lookups(pw: usize, pd: usize, r: usize, few: usize) -> Lookups {
    let sy = (pw * pd) as isize;
    let w = pw as isize;
    let ri = r as isize;

    // Preserve exact insertion order (matching JS Map) so floating-point sums match bit-for-bit even on
    // symmetric octahedral fold seams.
    let add_entry = |into: &mut Vec<(isize, f64)>, at: isize, delta: f64| {
        for item in into.iter_mut() {
            if item.0 == at {
                item.1 += delta;
                return;
            }
        }
        into.push((at, delta));
    };

    let add_corners = |lo: [isize; 3], hi: [isize; 3], by: f64, into: &mut Vec<(isize, f64)>| {
        for &(cy, sy1) in &[(hi[1], 1.0), (lo[1] - 1, -1.0)] {
            for &(cz, sz1) in &[(hi[2], 1.0), (lo[2] - 1, -1.0)] {
                for &(cx, sx1) in &[(hi[0], 1.0), (lo[0] - 1, -1.0)] {
                    let at = cy * sy + cz * w + cx;
                    add_entry(into, at, by * sy1 * sz1 * sx1);
                }
            }
        }
    };

    let lo = [-ri, -ri, -ri];
    let hi = [ri - 1, ri - 1, ri - 1];
    let mut normal_vecs: [Vec<(isize, f64)>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    let mut spread = 0.0f64;
    for j in -ri..ri {
        let v = j as f64 + 0.5;
        spread += v * v;
    }
    for k in 0..3 {
        for j in -ri..ri {
            let mut slab_lo = lo;
            let mut slab_hi = hi;
            slab_lo[k] = j;
            slab_hi[k] = j;
            add_corners(slab_lo, slab_hi, -(j as f64 + 0.5) / spread, &mut normal_vecs[k]);
        }
    }
    let or = OPEN_REACH as isize;
    let mut open_vec = Vec::new();
    add_corners([-or, -or, -or], [or - 1, or - 1, or - 1], 1.0, &mut open_vec);
    let sr = ri;
    let mut shape_vec = Vec::new();
    add_corners([-sr, -sr, -sr], [sr - 1, sr - 1, sr - 1], 1.0, &mut shape_vec);
    let fr = few as isize;
    let mut small_vec = Vec::new();
    add_corners([-fr, -fr, -fr], [fr - 1, fr - 1, fr - 1], 1.0, &mut small_vec);

    let [mut m0, mut m1, mut m2] = normal_vecs;
    m0.retain(|&(_, v)| v.abs() > 1e-12);
    m1.retain(|&(_, v)| v.abs() > 1e-12);
    m2.retain(|&(_, v)| v.abs() > 1e-12);
    Lookups {
        normal: [m0, m1, m2],
        open: open_vec.into_iter().filter(|&(_, v)| v != 0.0).map(|(k, v)| (k, v as i32)).collect(),
        shape: shape_vec.into_iter().filter(|&(_, v)| v != 0.0).map(|(k, v)| (k, v as i32)).collect(),
        small: small_vec.into_iter().filter(|&(_, v)| v != 0.0).map(|(k, v)| (k, v as i32)).collect(),
    }
}

/// Outside faces with smooth corner normals and openness (exact match with `fine.ts` `facesWithSmooth`).
/// Returns number of faces (`buf.faces.len() / 2`; `buf.smooth.len() == 4 * faces`).
pub fn faces_with_smooth(buf: &mut FineBuf, w: usize, h: usize, d: usize, reach: usize) -> usize {
    faces_with_smooth_impl(buf, w, h, d, reach, false)
}

/// Outside faces using baked true-surface corner words in `buf.surface` (`[corner_idx, word, ...]`,
/// #262), falling back seamlessly to cell-based smooth estimation on any corner not present in
/// `buf.surface` (such as freshly carved wheel wells or damaged/edited cells).
pub fn faces_with_smooth_baked(buf: &mut FineBuf, w: usize, h: usize, d: usize, reach: usize) -> usize {
    faces_with_smooth_impl(buf, w, h, d, reach, !buf.surface.is_empty())
}

fn faces_with_smooth_impl(buf: &mut FineBuf, w: usize, h: usize, d: usize, reach: usize, use_surface: bool) -> usize {
    if w == 0 || h == 0 || d == 0 {
        buf.filled = 0;
        buf.faces.clear();
        buf.smooth.clear();
        return 0;
    }
    if reach > MAX_REACH {
        return 0;
    }
    let Some(n) = checked_volume(w, h, d) else {
        buf.filled = 0;
        buf.faces.clear();
        buf.smooth.clear();
        return 0;
    };
    if buf.cells.len() < n {
        buf.filled = 0;
        buf.faces.clear();
        buf.smooth.clear();
        return 0;
    }
    let reach = if reach == 0 { 5 } else { reach };
    let pad = reach.max(OPEN_REACH) + 2;
    let Some(pad2) = pad.checked_mul(2) else {
        return 0;
    };
    let (Some(pw), Some(ph), Some(pd)) = (w.checked_add(pad2), h.checked_add(pad2), d.checked_add(pad2)) else {
        return 0;
    };
    let Some(pn) = checked_volume(pw, ph, pd) else {
        return 0;
    };
    buf.filled = count_nonzero(&buf.cells[..n]);
    buf.faces.clear();
    buf.smooth.clear();
    if buf.filled == 0 {
        return 0;
    }

    let sz = pw;
    let sy = pw * pd;

    // 1. Build padded `wall` (0 air, 1 cell, 2 outer frame, 3 small hole).
    resize_exact_zero(&mut buf.wall, pn);
    let wall = &mut buf.wall;
    for y in 0..ph {
        for z in 0..pd {
            let row = (y * pd + z) * pw;
            if y == 0 || z == 0 || y == ph - 1 || z == pd - 1 {
                wall[row..row + pw].fill(2);
            } else {
                wall[row] = 2;
                wall[row + pw - 1] = 2;
            }
        }
    }
    let cells = &buf.cells[..n];
    for y in 0..h {
        for z in 0..d {
            let from = (y * d + z) * w;
            let to = ((y + pad) * pd + z + pad) * pw + pad;
            for x in 0..w {
                if cells[from + x] != 0 {
                    wall[to + x] = 1;
                }
            }
        }
    }

    // 2. Holes 1 cell across walled on >= 4 of 6 sides.
    buf.holes.clear();
    let holes = &mut buf.holes;
    for y in pad..pad + h {
        for z in pad..pad + d {
            let base = (y * pd + z) * pw + pad;
            for i in base..base + w {
                if wall[i] != 0 {
                    continue;
                }
                let cnt = (wall[i - 1] & 1)
                    + (wall[i + 1] & 1)
                    + (wall[i - sz] & 1)
                    + (wall[i + sz] & 1)
                    + (wall[i - sy] & 1)
                    + (wall[i + sy] & 1);
                if cnt >= 4 {
                    holes.push(i as u32);
                }
            }
        }
    }
    for &i in holes.iter() {
        wall[i as usize] = 3;
    }

    // 3. Outside-air BFS packed directly into `wall` (value 4 = outside air), halving memory bandwidth.
    resize_smooth_grid(&mut buf.queue, pn, buf.phone);
    let queue = &mut buf.queue;
    let mut head = 0usize;
    let mut tail = 0usize;
    let corner = (pd + 1) * pw + 1;
    wall[corner] = 4;
    queue[tail] = corner as u32;
    tail += 1;
    while head < tail {
        let i = queue[head] as usize;
        head += 1;
        macro_rules! visit {
            ($j:expr) => {
                let j = $j;
                // SAFETY: outer frame (value 2) surrounds the padded volume, so BFS stays within `wall[..pn]`;
                // each cell transitions `0 -> 4` at most once, so `tail < pn == queue.len()`.
                unsafe {
                    if *wall.get_unchecked(j) == 0 {
                        *wall.get_unchecked_mut(j) = 4;
                        *queue.get_unchecked_mut(tail) = j as u32;
                        tail += 1;
                    }
                }
            };
        }
        visit!(i - 1);
        visit!(i + 1);
        visit!(i - sz);
        visit!(i + sz);
        visit!(i - sy);
        visit!(i + sy);
    }

    // 4. `sum` (solid or interior air) and `shut` (with 1-2 cell seams filled), then cache-friendly 3D prefix sums.
    resize_exact_zero(&mut buf.sum, pn);
    resize_exact_zero(&mut buf.shut, pn);
    let sum = &mut buf.sum;
    let shut = &mut buf.shut;
    for i in 0..pn {
        // wall values: 0 interior air, 1 solid, 2 frame, 3 small hole, 4 outside air.
        let wv = wall[i];
        let v = (wv != 2 && wv != 4) as i32;
        sum[i] = v as u16;
        shut[i] = v;
    }
    let z2 = 2 * sz;
    let y2 = 2 * sy;
    for y in 2..ph - 2 {
        for z in 2..pd - 2 {
            let base = (y * pd + z) * pw + 2;
            let end = base + pw - 4;
            for i in base..end {
                // SAFETY: `y in 2..ph-2`, `z in 2..pd-2`, `x in 2..pw-2`, so ±2 along x/z/y are in bounds.
                unsafe {
                    if *sum.get_unchecked(i) != 0 {
                        continue;
                    }
                    let ax = (*sum.get_unchecked(i - 1) & (*sum.get_unchecked(i + 1) | *sum.get_unchecked(i + 2)))
                        | (*sum.get_unchecked(i + 1) & *sum.get_unchecked(i - 2));
                    let az = (*sum.get_unchecked(i - sz) & (*sum.get_unchecked(i + sz) | *sum.get_unchecked(i + z2)))
                        | (*sum.get_unchecked(i + sz) & *sum.get_unchecked(i - z2));
                    let ay = (*sum.get_unchecked(i - sy) & (*sum.get_unchecked(i + sy) | *sum.get_unchecked(i + y2)))
                        | (*sum.get_unchecked(i + sy) & *sum.get_unchecked(i - y2));
                    if (ax | az | ay) != 0 {
                        *shut.get_unchecked_mut(i) = 1;
                    }
                }
            }
        }
    }
    // Integer box counts fit in u16 ((2 * MAX_REACH)^3). The eight-corner difference
    // reconstructs them exactly modulo 2^16 even where the full-volume prefix wraps.
    prefix_3d(sum, pw, ph, pd, u16::wrapping_add, |dst, src| {
        for (d, &s) in dst.iter_mut().zip(src) {
            *d = d.wrapping_add(s);
        }
    });
    // Weighted normal stencils still need unwrapped prefixes to preserve their float summation order.
    prefix_3d(shut, pw, ph, pd, i32::wrapping_add, add_i32_slice);

    // 5. Corner lookup stencils + lazy corner normal/openness cache.
    // Reuse `buf.queue` (dead after BFS step 3) as `slot` to save a full `pn * 4` byte scratch buffer (#255).
    let few = if reach as f64 >= REACH { SMALL_REACH } else { reach };
    let way = build_lookups(pw, pd, reach, few);
    let open_size = ((2 * OPEN_REACH).pow(3)) as f64;
    let shape_size = ((2 * reach).pow(3)) as f64;
    let small_size = ((2 * few).pow(3)) as f64;
    let most_move = (MOST_MOVE * reach as f64) / REACH;
    buf.queue.fill(0);
    buf.known.clear();
    buf.baked_flag.clear();
    if use_surface {
        if buf.baked_words.len() < pn {
            resize_exact_zero(&mut buf.baked_words, pn);
        }
        buf.baked_set.clear();
        let cw = w + 1;
        let cd = d + 1;
        let ch = h + 1;
        for chunk in buf.surface.as_chunks::<2>().0 {
            let c_idx = chunk[0] as usize;
            let word = chunk[1];
            if word == 0 {
                continue;
            }
            let cx = c_idx % cw;
            let rem = c_idx / cw;
            let cz = rem % cd;
            let cy = rem / cd;
            if cy < ch {
                let qi = ((cy + pad) * pd + (cz + pad)) * pw + (cx + pad);
                if qi < pn {
                    if buf.baked_words[qi] == 0 {
                        buf.baked_set.push(qi);
                    }
                    buf.baked_words[qi] = word;
                }
            }
        }
    }
    let strides: [isize; 3] = [1, sy as isize, pw as isize];
    let n0 = &way.normal[0];
    let n1 = &way.normal[1];
    let n2 = &way.normal[2];
    let open_l = &way.open;
    let shape_l = &way.shape;
    let small_l = &way.small;

    // 6. Merged face pass with smooth corners: pass 0 discovers every outside corner using `sum`/`shut`;
    //    then `sum`/`shut` (~9 MiB on car-sized grids) are dropped before easing/evening and face emission
    //    so `even`/`eased`/`faces`/`smooth` never coexist with the 3D prefix tables (#544).
    buf.moves.clear();
    buf.places.clear();
    buf.even.clear();
    buf.eased.clear();
    let mut here = [0u32; 4];
    let mut first = [0u32; 4];
    let mut last = [0u32; 4];

    for pass in 0..2usize {
    if pass == 1 {
        let count = buf.moves.len();
        let slot = &buf.queue;
        let known = &mut buf.known;
        let baked_flag = &buf.baked_flag;
        let moves = &mut buf.moves;
        let places = &buf.places;
        // Each corner's normal and openness evened with those a cell from it that look much the same way (fine.ts).
        resize_exact_zero(&mut buf.even, count);
        let even = &mut buf.even;
        for _ in 0..EVEN_TURNS {
            for c in 0..count {
                let kc = known[c];
                if use_surface && baked_flag[c] != 0 {
                    even[c] = [kc[0], kc[1], kc[2], kc[3]];
                    continue;
                }
                let (nx, ny, nz) = (kc[0] as f64, kc[1] as f64, kc[2] as f64);
                let (mut sx, mut sy2, mut sz2, mut so, mut n) = (nx, ny, nz, kc[3] as f64, 1.0f64);
                if nx != 0.0 || ny != 0.0 || nz != 0.0 {
                    let at = places[c] as isize;
                    for &st in strides.iter() {
                        for j in [at - st, at + st] {
                            let sl = slot[j as usize];
                            if sl == 0 {
                                continue;
                            }
                            let ko = known[(sl - 1) as usize];
                            let (ox, oy, oz) = (ko[0] as f64, ko[1] as f64, ko[2] as f64);
                            if nx * ox + ny * oy + nz * oz > EVEN_WITHIN {
                                sx += ox;
                                sy2 += oy;
                                sz2 += oz;
                                so += ko[3] as f64;
                                n += 1.0;
                            }
                        }
                    }
                }
                let l = (sx * sx + sy2 * sy2 + sz2 * sz2).sqrt();
                even[c] = if l > 1e-6 { [(sx / l) as f32, (sy2 / l) as f32, (sz2 / l) as f32, (so / n) as f32] } else { [0.0, 0.0, 0.0, (so / n) as f32] };
            }
            for c in 0..count {
                let e = even[c];
                known[c][0] = e[0];
                known[c][1] = e[1];
                known[c][2] = e[2];
                known[c][3] = e[3];
            }
        }
        for c in 0..count {
            known[c][3] = js_round(known[c][3] as f64) as f32;
        }
        resize_exact_zero(&mut buf.eased, count);
        let eased = &mut buf.eased;
        for _ in 0..EASE_TURNS {
            for c in 0..count {
                if use_surface && baked_flag[c] != 0 {
                    eased[c] = moves[c];
                    continue;
                }
                let mut least = f64::INFINITY;
                let at = places[c] as isize;
                for &st in strides.iter() {
                    for j in [at - st, at + st] {
                        let sl = slot[j as usize];
                        if sl != 0 {
                            least = least.min(moves[(sl - 1) as usize].abs());
                        }
                    }
                }
                let most = moves[c].abs().min(least + EASE);
                eased[c] = if moves[c] < 0.0 { -most } else { most };
            }
            moves.copy_from_slice(&eased[..count]);
        }
        for c in 0..count {
            known[c][4] = clamp(js_round(moves[c] * 64.0 / 3.0) + 32.0, 0.0, 63.0) as f32;
        }
        buf.faces.clear();
        buf.smooth.clear();
    }
    let cells = &buf.cells[..n];
    let slot = &mut buf.queue;
    let known = &mut buf.known;
    let baked_flag = &mut buf.baked_flag;
    let baked_words = &buf.baked_words;
    let wall_ref = &buf.wall;
    let sum_ptr = buf.sum.as_ptr();
    let shut_ptr = buf.shut.as_ptr();
    let moves = &mut buf.moves;
    let places = &mut buf.places;
    let faces_out = &mut buf.faces;
    let smooth_out = &mut buf.smooth;
    for axis in 0..3usize {
        for side in 0..2usize {
            let step: isize = side as isize * 2 - 1;
            let inner = if axis == 0 { w } else { d };
            let along = if axis == 0 { d } else { w };
            let stride = if axis == 0 { w } else { 1 };
            let next: isize = match axis {
                0 => step,
                1 => step * (w * d) as isize,
                _ => step * w as isize,
            };
            let room = match axis {
                0 => w as isize,
                1 => h as isize,
                _ => d as isize,
            };
            let ox = if axis == 0 { step as f64 } else { 0.0 };
            let oy = if axis == 1 { step as f64 } else { 0.0 };
            let oz = if axis == 2 { step as f64 } else { 0.0 };
            let lift = (side as isize) * strides[axis];
            let u_stride: isize = if axis == 0 { pw as isize } else { 1 };
            let v_stride: isize = if axis == 1 { pw as isize } else { sy as isize };
            let sign_stride = step * strides[axis];

            for a in 0..h {
                let py = a + pad;
                for b in 0..inner {
                    let looked_in = if axis == 1 { a as isize + step } else { b as isize + step };
                    let open = looked_in < 0 || looked_in >= room;
                    let row = if axis == 0 { (a * d) * w + b } else { (a * d + b) * w };
                    let mut start = 0usize;
                    let mut kind = 0u16;
                    let mut soft = false;
                    let mut ci = row;
                    for c in 0..=along {
                        let own = if c < along { cells[ci] } else { 0 };
                        if own == 0 && kind == 0 {
                            ci += stride;
                            continue;
                        }
                        let k = if own != 0 && (open || cells[(ci as isize + next) as usize] == 0) { own } else { 0 };
                        let s = if k != 0 {
                            let px = if axis == 0 { b } else { c } + pad;
                            let pz = if axis == 0 { c } else { b } + pad;
                            let pi = ((py * pd + pz) * pw + px) as isize;
                            let o = (pi + sign_stride) as usize;
                            let wo = wall_ref[o];
                            let outside_face = wo == 4
                                || (wo == 3
                                    && (wall_ref[o - 1] == 4
                                        || wall_ref[o + 1] == 4
                                        || wall_ref[o - pw] == 4
                                        || wall_ref[o + pw] == 4
                                        || wall_ref[o - sy] == 4
                                        || wall_ref[o + sy] == 4));
                            if !outside_face {
                                false
                            } else {
                                for q in 0..4usize {
                                    let qi = (pi + lift + ((q & 1) as isize) * u_stride + ((q >> 1) as isize) * v_stride) as usize;
                                    if use_surface {
                                        let bw = baked_words[qi];
                                        if bw != 0 {
                                            if slot[qi] == 0 {
                                                let n = unfold_oct(bw);
                                                let mv = ((((bw >> 20) & 63) as i32) - 32) as f64 * (3.0 / 64.0);
                                                let op = ((bw >> 26) & 31) as f32;
                                                let id = known.len();
                                                known.push([n[0] as f32, n[1] as f32, n[2] as f32, op, ((bw >> 20) & 63) as f32]);
                                                moves.push(mv);
                                                places.push(qi as u32);
                                                baked_flag.push(1);
                                                slot[qi] = (id + 1) as u32;
                                            }
                                            here[q] = bw;
                                            continue;
                                        }
                                    }
                                    let idx = if slot[qi] != 0 {
                                        (slot[qi] - 1) as usize
                                    } else if pass == 0 {
                                        let mut nx = 0.0f64;
                                        let mut ny = 0.0f64;
                                        let mut nz = 0.0f64;
                                        // SAFETY: `qi` is in `[pad..=pad+h, pad..=pad+d, pad..=pad+w]` and
                                        // `pad = max(reach, OPEN_REACH) + 2`, while stencil offsets span `[-reach-1..reach-1]`
                                        // (the slope's and the shape's) and `[-OPEN_REACH-1..OPEN_REACH-1]`.
                                        unsafe {
                                            let sp = shut_ptr.add(qi);
                                            for &(at, by) in n0 {
                                                nx += *sp.offset(at) as f64 * by;
                                            }
                                            for &(at, by) in n1 {
                                                ny += *sp.offset(at) as f64 * by;
                                            }
                                            for &(at, by) in n2 {
                                                nz += *sp.offset(at) as f64 * by;
                                            }
                                        }
                                        let l = (nx * nx + ny * ny + nz * nz).sqrt();
                                        if l > 1e-6 {
                                            nx /= l;
                                            ny /= l;
                                            nz /= l;
                                            let (ax, ay, az) = (nx.abs(), ny.abs(), nz.abs());
                                            let m = if ax >= ay && ax >= az {
                                                nx
                                            } else if ay >= az {
                                                ny
                                            } else {
                                                nz
                                            };
                                            let lean = |v: f64| -> f64 {
                                                let r = v / m;
                                                if r.abs() < 1e-6 {
                                                    1.5 * r * m
                                                } else {
                                                    ((-1.0 + (1.0 + 3.0 * r * r).sqrt()) / r) * m
                                                }
                                            };
                                            if m == nx {
                                                ny = lean(ny);
                                                nz = lean(nz);
                                            } else if m == ny {
                                                nx = lean(nx);
                                                nz = lean(nz);
                                            } else {
                                                nx = lean(nx);
                                                ny = lean(ny);
                                            }
                                            let l2 = (nx * nx + ny * ny + nz * nz).sqrt();
                                            nx /= l2;
                                            ny /= l2;
                                            nz /= l2;
                                        } else {
                                            nx = 0.0;
                                            ny = 0.0;
                                            nz = 0.0;
                                        }
                                        let mut shut_cnt = 0i32;
                                        // SAFETY: `qi` is in `[pad..=pad+h, pad..=pad+d, pad..=pad+w]` with `pad >= OPEN_REACH + 2`,
                                        // while `open_l` offsets span `[-OPEN_REACH - 1..=OPEN_REACH - 1]`, keeping `op_p.offset(at)` in `sum`.
                                        unsafe {
                                            let op_p = sum_ptr.add(qi);
                                            for &(at, sign) in open_l {
                                                shut_cnt += i32::from(*op_p.offset(at)) * sign;
                                            }
                                        }
                                        let op = (clamp(1.0 - 2.0 * (f64::from(shut_cnt as u16) / open_size - 0.5), 0.0, 1.0) * 31.0) as f32;
                                        // How far off the surface the corner is, drawn in only as far as the shape behind
                                        // it is thick (fine.ts `facesWithSmooth`).
                                        let mut mv = 0.0f64;
                                        if l > 1e-6 {
                                            let mut full = 0i32;
                                            unsafe {
                                                let sh_p = sum_ptr.add(qi);
                                                for &(at, sign) in shape_l {
                                                    full += i32::from(*sh_p.offset(at)) * sign;
                                                }
                                            }
                                            let lean = nx.abs().max(ny.abs()).max(nz.abs());
                                            mv = (f64::from(full as u16) / shape_size - 0.5) * 2.0 * reach as f64 * lean;
                                            let ns = [nx, ny, nz];
                                            let an = [nx.abs(), ny.abs(), nz.abs()];
                                            let most0 = if an[0] >= an[1] && an[0] >= an[2] { 0usize } else if an[1] >= an[2] { 1 } else { 2 };
                                            let (o1, o2) = ((most0 + 1) % 3, (most0 + 2) % 3);
                                            let least = if an[o1] <= an[o2] { o1 } else { o2 };
                                            let mid = if least == o1 { o2 } else { o1 };
                                            let room_in = |inward: bool| -> f64 {
                                                let room = |j: isize| -> bool {
                                                    let wv = wall_ref[j as usize];
                                                    if inward {
                                                        wv != 2 && wv != 4
                                                    } else {
                                                        wv == 4
                                                    }
                                                };
                                                let want = (((nx > 0.0) == inward) as usize) | ((((ny > 0.0) == inward) as usize) << 1) | ((((nz > 0.0) == inward) as usize) << 2);
                                                let mut into: isize = -1;
                                                for k in 0..4usize {
                                                    let c = want ^ ((if k & 1 != 0 { 1 << least } else { 0 }) | (if k & 2 != 0 { 1 << mid } else { 0 }));
                                                    let j = qi as isize - (c & 1) as isize * strides[0] - ((c >> 1) & 1) as isize * strides[1] - ((c >> 2) & 1) as isize * strides[2];
                                                    if room(j) {
                                                        into = j;
                                                        break;
                                                    }
                                                }
                                                if into < 0 {
                                                    return 0.0;
                                                }
                                                let mut most = most_move;
                                                for e in 0..3usize {
                                                    let ne = ns[e];
                                                    if ne.abs() <= 0.05 {
                                                        continue;
                                                    }
                                                    let on = if (ne > 0.0) == inward { -strides[e] } else { strides[e] };
                                                    let mut t = 1isize;
                                                    while t < 7 && room(into + t * on) {
                                                        t += 1;
                                                    }
                                                    most = most.min((0.25 * (t - 1) as f64) / ne.abs());
                                                }
                                                most
                                            };
                                            // A small thing is asked of a box its own size (fine.ts).
                                            let within = room_in(true);
                                            if within < most_move && few < reach {
                                                let mut part = 0i32;
                                                unsafe {
                                                    let sh_p = sum_ptr.add(qi);
                                                    for &(at, sign) in small_l {
                                                        part += i32::from(*sh_p.offset(at)) * sign;
                                                    }
                                                }
                                                mv = (f64::from(part as u16) / small_size - 0.5) * 2.0 * few as f64 * lean;
                                            }
                                            mv = if mv < 0.0 { mv.max(-within) } else { mv.min(within).min(room_in(false)) };
                                        }
                                        let id = known.len();
                                        known.push([nx as f32, ny as f32, nz as f32, op, 32.0]);
                                        moves.push(mv);
                                        places.push(qi as u32);
                                        if use_surface {
                                            baked_flag.push(0);
                                        }
                                        slot[qi] = (id + 1) as u32;
                                        id
                                    } else {
                                        0
                                    };
                                    let kv = known[idx];
                                    let (mut nx, mut ny, mut nz) = (kv[0] as f64, kv[1] as f64, kv[2] as f64);
                                    let moved = kv[4] as u32;
                                    if nx == 0.0 && ny == 0.0 && nz == 0.0 {
                                        nx = ox;
                                        ny = oy;
                                        nz = oz;
                                    }
                                    // (A moved corner keeps the normal every face there shares: fine.ts.)
                                    let facing = nx * ox + ny * oy + nz * oz;
                                    if facing < LEAST_FACING && moved == 32 {
                                        let corr = LEAST_FACING - facing;
                                        nx += ox * corr;
                                        ny += oy * corr;
                                        nz += oz * corr;
                                        let l = (nx * nx + ny * ny + nz * nz).sqrt();
                                        nx /= l;
                                        ny /= l;
                                        nz /= l;
                                    }
                                    here[q] = fold(nx, ny, nz) | (moved << 20) | ((kv[3] as u32) << 26) | 0x8000_0000;
                                }
                                true
                            }
                        } else {
                            false
                        };

                        if k == kind && s == soft && c - start < 255 {
                            if !s {
                                ci += stride;
                                continue;
                            }
                            let a0 = alike(first[0]);
                            let a2 = alike(first[2]);
                            // (Only rows of corners that stay where they are: fine.ts `still`.)
                            if (first[0] >> 20) & 63 == 32
                                && (first[2] >> 20) & 63 == 32
                                && alike(first[1]) == a0
                                && alike(first[3]) == a2
                                && alike(here[0]) == a0
                                && alike(here[1]) == a0
                                && alike(here[2]) == a2
                                && alike(here[3]) == a2
                            {
                                last = here;
                                ci += stride;
                                continue;
                            }
                        }
                        if pass == 1 && kind != 0 {
                            let sx = if axis == 0 { b } else { start };
                            let sz = if axis == 0 { start } else { b };
                            faces_out.push((sx | (a << 10) | (sz << 20)) as u32);
                            faces_out.push(((c - start) | (axis << 8) | (side << 10) | ((kind as usize) << 16)) as u32);
                            if soft {
                                smooth_out.extend_from_slice(&[first[0], last[1], first[2], last[3]]);
                            } else {
                                smooth_out.extend_from_slice(&[0, 0, 0, 0]);
                            }
                        }
                        start = c;
                        kind = k;
                        soft = s;
                        if s {
                            first = here;
                            last = here;
                        }
                        ci += stride;
                    }
                }
            }
        }
    }
    }
    let out_faces = buf.faces.len() / 2;
    if use_surface {
        for &qi in &buf.baked_set {
            buf.baked_words[qi] = 0;
        }
        buf.baked_set.clear();
    }
    if pn > 65_536 {
        buf.release_smooth_scratch();
    }
    out_faces
}

// ── Outside air, leak sealing, and shell-preserving coarsening (`voxel-shell.ts`) ──

fn outside_air_u16(kinds: &[Kind], w: usize, h: usize, d: usize, out: &mut Vec<u8>, queue: &mut Vec<u32>) {
    let n = w * h * d;
    resize_exact_zero(out, n);
    if queue.capacity() < n {
        queue.clear();
        queue.reserve_exact(n);
    }
    queue.resize(n, 0);
    let mut head = 0usize;
    let mut tail = 0usize;
    let wd = w * d;
    let pack = w <= 1024 && h <= 1024 && d <= 1024;
    if pack {
        macro_rules! push_p {
            ($x:expr, $y:expr, $z:expr, $idx:expr) => {
                let j = $idx;
                if kinds[j] == 0 && out[j] == 0 {
                    out[j] = 1;
                    queue[tail] = ($x as u32) | (($z as u32) << 10) | (($y as u32) << 20);
                    tail += 1;
                }
            };
        }
        for y in 0..h {
            let y_edge = y == 0 || y == h - 1;
            for z in 0..d {
                let z_edge = z == 0 || z == d - 1;
                let row = (y * d + z) * w;
                if y_edge || z_edge {
                    for x in 0..w {
                        push_p!(x, y, z, row + x);
                    }
                } else {
                    push_p!(0, y, z, row);
                    if w > 1 {
                        push_p!(w - 1, y, z, row + w - 1);
                    }
                }
            }
        }
        while head < tail {
            let q = queue[head];
            head += 1;
            let x = (q & 1023) as usize;
            let z = ((q >> 10) & 1023) as usize;
            let y = (q >> 20) as usize;
            let i = (y * d + z) * w + x;
            if x > 0 { push_p!(x - 1, y, z, i - 1); }
            if x + 1 < w { push_p!(x + 1, y, z, i + 1); }
            if z > 0 { push_p!(x, y, z - 1, i - w); }
            if z + 1 < d { push_p!(x, y, z + 1, i + w); }
            if y > 0 { push_p!(x, y - 1, z, i - wd); }
            if y + 1 < h { push_p!(x, y + 1, z, i + wd); }
        }
        return;
    }
    macro_rules! push {
        ($idx:expr) => {
            let j = $idx;
            if kinds[j] == 0 && out[j] == 0 {
                out[j] = 1;
                queue[tail] = j as u32;
                tail += 1;
            }
        };
    }
    for y in 0..h {
        let y_edge = y == 0 || y == h - 1;
        for z in 0..d {
            let z_edge = z == 0 || z == d - 1;
            let row = (y * d + z) * w;
            if y_edge || z_edge {
                for x in 0..w {
                    push!(row + x);
                }
            } else {
                push!(row);
                if w > 1 {
                    push!(row + w - 1);
                }
            }
        }
    }
    while head < tail {
        let i = queue[head] as usize;
        head += 1;
        let y = i / wd;
        let rem = i - y * wd;
        let z = rem / w;
        let x = rem - z * w;
        if x > 0 { push!(i - 1); }
        if x + 1 < w { push!(i + 1); }
        if z > 0 { push!(i - w); }
        if z + 1 < d { push!(i + w); }
        if y > 0 { push!(i - wd); }
        if y + 1 < h { push!(i + wd); }
    }
}

/// Computes the outside-air flood fill of `buf.cells[..w*h*d]` into `buf.out_air[..w*h*d]`.
/// Returns `w * h * d` on success or `0` on invalid dimensions / under-sized input.
pub fn outside_air(buf: &mut FineBuf, w: usize, h: usize, d: usize) -> usize {
    let Some(n) = checked_volume(w, h, d) else {
        buf.out_air.clear();
        return 0;
    };
    if buf.cells.len() < n {
        buf.out_air.clear();
        return 0;
    }
    outside_air_u16(&buf.cells[..n], w, h, d, &mut buf.out_air, &mut buf.queue);
    if buf.queue.capacity() > 65_536 {
        buf.queue = Vec::new();
    }
    n
}

fn most_around(kinds: &[Kind], w: usize, h: usize, d: usize, i: usize, is_paint: impl Fn(Kind) -> bool) -> Kind {
    let wd = w * d;
    let y = i / wd;
    let rem = i - y * wd;
    let z = rem / w;
    let x = rem - z * w;
    let mut tally = [(0u16, 0.0f64); 6];
    let mut len = 0usize;
    let mut add_k = |k: Kind| {
        if k == 0 {
            return;
        }
        let wt = if (k & 15) == LAMP {
            0.25
        } else if is_paint(k) || (k & 15) == GLASS {
            1.5
        } else {
            1.0
        };
        for slot in &mut tally[..len] {
            if slot.0 == k {
                slot.1 += wt;
                return;
            }
        }
        tally[len] = (k, wt);
        len += 1;
    };
    if x + 1 < w { add_k(kinds[i + 1]); }
    if x > 0 { add_k(kinds[i - 1]); }
    if y + 1 < h { add_k(kinds[i + wd]); }
    if y > 0 { add_k(kinds[i - wd]); }
    if z + 1 < d { add_k(kinds[i + w]); }
    if z > 0 { add_k(kinds[i - w]); }

    // Sort by kind ascending so ties go to the lower kind (matching `voxel-shell.ts:mostAround`).
    tally[..len].sort_unstable_by_key(|&(k, _)| k);
    let mut best = 0u16;
    let mut top = -1.0f64;
    for &(k, v) in &tally[..len] {
        if v > top {
            top = v;
            best = k;
        }
    }
    best
}

fn seal_leaks_impl(
    kinds: &mut [Kind],
    w: usize,
    h: usize,
    d: usize,
    is_paint: impl Fn(Kind) -> bool,
    out_air: &mut Vec<u8>,
    queue: &mut Vec<u32>,
) -> usize {
    let mut filled = 0usize;
    let mut to_fill: Vec<(usize, Kind)> = Vec::new();
    for _pass in 0..4 {
        outside_air_u16(kinds, w, h, d, out_air, queue);
        to_fill.clear();
        for y in 0..h {
            for z in 0..d {
                for x in 0..w {
                    let i = x + w * (z + d * y);
                    if kinds[i] != 0 || out_air[i] != 0 {
                        continue;
                    }
                    let mut near = false;
                    'outer: for b in -1isize..=1 {
                        let yy = y as isize + b;
                        if yy < 0 || yy >= h as isize { continue; }
                        for c in -1isize..=1 {
                            let zz = z as isize + c;
                            if zz < 0 || zz >= d as isize { continue; }
                            let base = (yy as usize * d + zz as usize) * w;
                            for a in -1isize..=1 {
                                let xx = x as isize + a;
                                if xx >= 0 && xx < w as isize && out_air[base + xx as usize] != 0 {
                                    near = true;
                                    break 'outer;
                                }
                            }
                        }
                    }
                    if near {
                        let k = most_around(kinds, w, h, d, i, &is_paint);
                        if k != 0 {
                            to_fill.push((i, k));
                        }
                    }
                }
            }
        }
        if to_fill.is_empty() {
            break;
        }
        for &(i, k) in &to_fill {
            kinds[i] = k;
        }
        filled += to_fill.len();
    }
    filled
}

/// Shell-preserving coarsening (`voxel-shell.ts:coarser`). Reads from `buf.cells[..w*h*d]`,
/// writes coarsened grid to `buf.out_cells`, sets `buf.out_size`, returns packed `cw | (ch<<10) | (cd<<20)`.
pub fn coarser(buf: &mut FineBuf, w: usize, h: usize, d: usize, by: usize) -> usize {
    if by == 0 || w == 0 || h == 0 || d == 0 {
        return 0;
    }
    let Some(n) = checked_volume(w, h, d) else {
        buf.out_cells.clear();
        buf.out_size = [0, 0, 0];
        return 0;
    };
    if buf.cells.len() < n {
        buf.out_cells.clear();
        buf.out_size = [0, 0, 0];
        return 0;
    }
    let Some(by3) = by.checked_mul(by).and_then(|v| v.checked_mul(by)) else {
        return 0;
    };
    let cw = w.div_ceil(by);
    let ch = h.div_ceil(by);
    let cd = d.div_ceil(by);
    let Some(cn) = checked_volume(cw, ch, cd) else {
        return 0;
    };
    buf.out_size = [cw, ch, cd];

    outside_air_u16(&buf.cells[..n], w, h, d, &mut buf.out_air, &mut buf.queue);
    let kinds = &buf.cells[..n];
    let outside = &buf.out_air;

    buf.out_cells.clear();
    buf.out_cells.resize(cn, 0);
    let mut shut = vec![0u8; cn];
    let mut best = vec![0u16; cn];
    let mut counts: Vec<(Kind, f64)> = Vec::with_capacity(16);

    for y in 0..ch {
        for z in 0..cd {
            for x in 0..cw {
                counts.clear();
                let mut filled = 0usize;
                let mut inside = 0usize;
                let y_end = (y + 1).saturating_mul(by).min(h);
                let z_end = (z + 1).saturating_mul(by).min(d);
                let x_end = (x + 1).saturating_mul(by).min(w);
                for yy in y * by..y_end {
                    for zz in z * by..z_end {
                        let row = (yy * d + zz) * w;
                        for xx in x * by..x_end {
                            let i = row + xx;
                            let k = kinds[i];
                            if k == 0 {
                                if outside[i] == 0 {
                                    inside += 1;
                                }
                                continue;
                            }
                            filled += 1;
                            let wt = if (k & 15) == GLASS { 0.6 } else { 1.0 };
                            if let Some(entry) = counts.iter_mut().find(|e| e.0 == k) {
                                entry.1 += wt;
                            } else {
                                counts.push((k, wt));
                            }
                        }
                    }
                }
                let c = x + cw * (z + cd * y);
                if inside != 0 {
                    shut[c] = 1;
                }
                counts.sort_unstable_by_key(|&(k, _)| k);
                let mut b = 0u16;
                let mut m = 0.0f64;
                for &(kk, v) in &counts {
                    if v > m {
                        m = v;
                        b = kk;
                    }
                }
                best[c] = b;
                if filled * 3 >= by3 {
                    buf.out_cells[c] = b;
                }
            }
        }
    }

    let c_layer = cw * cd;
    for y in 0..ch {
        for z in 0..cd {
            for x in 0..cw {
                let c = x + cw * (z + cd * y);
                if buf.out_cells[c] != 0 || best[c] == 0 {
                    continue;
                }
                let near = shut[c] != 0
                    || (x > 0 && shut[c - 1] != 0)
                    || (x + 1 < cw && shut[c + 1] != 0)
                    || (z > 0 && shut[c - cw] != 0)
                    || (z + 1 < cd && shut[c + cw] != 0)
                    || (y > 0 && shut[c - c_layer] != 0)
                    || (y + 1 < ch && shut[c + c_layer] != 0);
                if near {
                    buf.out_cells[c] = best[c];
                }
            }
        }
    }

    seal_leaks_impl(
        &mut buf.out_cells,
        cw,
        ch,
        cd,
        |k| (k & 15) == STEEL,
        &mut buf.out_air,
        &mut buf.queue,
    );
    cw | (ch << 10) | (cd << 20)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rle_roundtrip_and_invalid_rejected() {
        let mut buf = FineBuf::new();
        let src: Vec<Kind> = (0..4096).map(|i| if i % 17 < 5 { 0 } else if i % 3 == 0 { 0x050c } else { 0x020b }).collect();
        encode_runs(&src, &mut buf.palette, &mut buf.raw_bytes, &mut buf.bytes);
        let filled = unrun_b64(&mut buf, src.len());
        assert_eq!(filled as usize, src.iter().filter(|&&k| k != 0).count());
        assert_eq!(buf.cells, src);
        // Wrong length fails.
        assert_eq!(unrun_b64(&mut buf, src.len() + 1), -1);
        // Corrupt base64 fails.
        buf.bytes = b"!!!".to_vec();
        assert_eq!(unrun_b64(&mut buf, 10), -1);
    }

    #[test]
    fn box_smooth_merges_and_hollow_dome_cabin_stays_square() {
        let mut buf = FineBuf::new();
        let (w, h, d) = (40, 20, 40);
        buf.cells = vec![0; w * h * d];
        for y in 4..16 {
            for z in 4..36 {
                for x in 4..36 {
                    buf.cells[(y * d + z) * w + x] = 12;
                }
            }
        }
        let plain = faces_square(&mut buf, w, h, d);
        let smooth_n = faces_with_smooth(&mut buf, w, h, d, 5);
        assert_eq!(plain, 112);
        assert_eq!(buf.faces.len(), smooth_n * 2);
        assert_eq!(buf.smooth.len(), smooth_n * 4);
        let mut mid_len = 0;
        for f in 0..smooth_n {
            let a = buf.faces[f * 2];
            let b = buf.faces[f * 2 + 1];
            // (Where neither its slope reaches an edge, 5 cells in, nor the evening of its corners, 6 more: fine.ts.)
            if ((b >> 8) & 3) == 1 && ((b >> 10) & 1) == 1 && ((a >> 20) & 1023) == 20 && (a & 1023) <= 14 && (a & 1023) + (b & 255) >= 26 {
                mid_len = b & 255;
            }
        }
        assert!(mid_len >= 12, "middle flat row merged to {mid_len}");
    }

    #[test]
    fn coarser_keeps_a_thin_shell_shut() {
        // A hollow box one fine cell thick: coarsened by 4 it must stay shut (no outside air reaches its middle).
        let mut buf = FineBuf::new();
        let (w, h, d) = (40, 24, 32);
        buf.cells = vec![0; w * h * d];
        for y in 2..22 {
            for z in 2..30 {
                for x in 2..38 {
                    let shell = x == 2 || x == 37 || y == 2 || y == 21 || z == 2 || z == 29;
                    if shell {
                        buf.cells[(y * d + z) * w + x] = 12;
                    }
                }
            }
        }
        let cpacked = coarser(&mut buf, w, h, d, 4);
        let (cw, ch, cd) = (cpacked & 1023, (cpacked >> 10) & 1023, (cpacked >> 20) & 1023);
        assert_eq!((cw, ch, cd), (10, 6, 8));
        buf.cells = buf.out_cells[..cw * ch * cd].to_vec();
        outside_air(&mut buf, cw, ch, cd);
        let mid = (ch / 2 * cd + cd / 2) * cw + cw / 2;
        assert_eq!(buf.out_air[mid], 0, "the coarse shell's middle is shut");
    }

    #[test]
    fn fine_dims_overflow_and_caps_return_zero() {
        let mut buf = FineBuf::new();
        buf.cells = vec![12; 64];

        // Overflowing dimensions must return 0 cleanly instead of panicking or wrapping.
        assert_eq!(faces_square(&mut buf, usize::MAX, 2, 2), 0);
        assert_eq!(faces_square(&mut buf, 1024, 1024, 1024), 0);
        assert_eq!(faces_with_smooth(&mut buf, usize::MAX, 2, 2, 5), 0);
        assert_eq!(faces_with_smooth(&mut buf, 4, 4, 4, usize::MAX), 0);
        assert_eq!(faces_with_smooth(&mut buf, 4, 4, 4, 17), 0);
        assert_eq!(coarser(&mut buf, usize::MAX, 2, 2, 2), 0);
        assert_eq!(coarser(&mut buf, 4, 4, 4, usize::MAX), 0);

        // Unrun must reject over-cap dimensions cleanly.
        assert_eq!(unrun_b64(&mut buf, 33_554_433), -1);
    }
}

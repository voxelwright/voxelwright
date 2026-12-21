//! Immutable resident directories. Only touched mids need new pointer tables.
//! All ownership flows down the same tree, including on failed transactions.
use super::{
    Error,
    arena::{Arena, ROOT, Share},
    codec::*,
    surface,
};
use crate::tree::{Kind, UNIFORM, most};

const TABLES: usize = 4 + 64 * 4;
const INDIRECT: u32 = 1 << 19;

#[derive(Clone, Copy, Default)]
pub(super) struct Sector {
    pub root: u32,
    pub high: u32,
    pub words: u32,
}

#[cfg(test)]
thread_local! {
    pub(super) static DIRECTORY_LOOKUPS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

impl Sector {
    pub fn uniform(k: Kind) -> Self {
        if k == 0 {
            return Self::default();
        }
        Self { root: UNIFORM | u32::from(k), high: 64, words: 0 }
    }

    fn table(self, arena: &Arena, m: usize) -> u32 {
        if self.root == 0 || self.root & UNIFORM != 0 {
            return 0;
        }
        arena.read(self.root)[TABLES + m]
    }

    fn mid(self, arena: &Arena, m: usize) -> &[u32] {
        let dir = arena.read(self.root);
        let offset = 4 + 4 * (mask(dir) & ((1 << m) - 1)).count_ones() as usize;
        &dir[offset..offset + 4]
    }

    pub fn address(self, arena: &Arena, id: usize) -> u32 {
        #[cfg(test)]
        DIRECTORY_LOOKUPS.set(DIRECTORY_LOOKUPS.get() + 1);
        let table = self.table(arena, id / 64);
        if table == 0 {
            return 0;
        }
        let occ = mask(self.mid(arena, id / 64));
        let bit = 1u64 << (id & 63);
        if occ & bit == 0 {
            return 0;
        }
        arena.read(table)[(occ & (bit - 1)).count_ones() as usize]
    }

    pub fn cell(self, arena: &Arena, id: usize, bit: usize) -> Kind {
        if self.root & UNIFORM != 0 {
            return self.root as Kind;
        }
        let ptr = self.address(arena, id);
        if ptr == 0 {
            return 0;
        }
        Self::read_cell(arena, arena.read(ptr), bit)
    }

    /// Reads the full 32-bit `SurfaceAttr` (RGB565 + PBR + material class) for `(id, bit)`.
    #[cfg(test)]
    pub fn attr(self, arena: &Arena, id: usize, bit: usize) -> u32 {
        if self.root & UNIFORM != 0 {
            return surface::surface(self.root as Kind);
        }
        let ptr = self.address(arena, id);
        if ptr == 0 {
            return 0;
        }
        let b = arena.read(ptr);
        if mask(b) & (1 << bit) == 0 {
            return 0;
        }
        let attr_off = b[2] & OFFSET;
        let attrs = if attr_off != 0 { arena.read(attr_off) } else { &[] };
        surface::read(b[2] >> 28, b[4], attrs, bit)
    }

    /// Resolve the directory, palette and side table once for the whole edit image.
    pub fn image(self, arena: &Arena, id: usize) -> super::mutation::Image {
        use super::mutation::Image;
        if self.root & UNIFORM != 0 {
            return Image::coarse([self.root as Kind; 64]);
        }
        let ptr = self.address(arena, id);
        let mut image = Image::coarse([0; 64]);
        if ptr == 0 {
            return image;
        }
        let b = arena.read(ptr);
        let attr = b[2] & OFFSET;
        let block = if attr == 0 { &[] } else { arena.read(attr) };
        let extras = (b[5] & 0x03ff_ffff) << 2;
        let side = if extras == 0 { &[] } else { arena.read(extras) };
        let special = if extras == 0 { 0 } else { mask(side) };
        let mut attrs = [0; 64];
        let mut custom = false;
        let mut rank = 2;
        for bit in bits(mask(b)) {
            let a = surface::read(b[2] >> 28, b[4], block, bit);
            attrs[bit] = a;
            let mut k = if attr == 0 && extras == 0 { b[3] as Kind } else { surface::kind(a) };
            if special & (1 << bit) != 0 {
                let word = side[rank];
                rank += 1;
                k = add_side(k, word);
                if word & SUB != 0 {
                    if let Some((eight, words)) = Self::fine_data(arena, word) {
                        image.fine.push((bit, eight, words.into()));
                    } else {
                        k &= !crate::kinds::FINE;
                    }
                }
            }
            image.cells[bit] = k;
            custom |= k != 0 && a != surface::surface(k);
        }
        image.attrs = custom.then_some(attrs);
        image
    }

    /// Look the directory and pointer table up only once per brick, even
    /// for a blast that tests thousands of candidates for a small opening.
    pub fn cells(self, arena: &Arena, id: usize) -> [Kind; 64] {
        if self.root & UNIFORM != 0 {
            return [self.root as Kind; 64];
        }
        let ptr = self.address(arena, id);
        let mut cells = [0; 64];
        if ptr != 0 {
            let b = arena.read(ptr);
            for bit in bits(mask(b)) {
                cells[bit] = Self::read_cell(arena, b, bit);
            }
        }
        cells
    }

    #[inline]
    fn read_cell(arena: &Arena, b: &[u32], bit: usize) -> Kind {
        if mask(b) & (1 << bit) == 0 {
            return 0;
        }
        let attr = b[2] & OFFSET;
        let extras = (b[5] & 0x03ff_ffff) << 2;
        if attr == 0 && extras == 0 {
            return b[3] as Kind;
        }
        let attrs = if attr != 0 { arena.read(attr) } else { &[] };
        let k = surface::kind(surface::read(b[2] >> 28, b[4], attrs, bit));
        if extras == 0 {
            return k;
        }
        let s = arena.read(extras);
        let m = mask(s);
        if m & (1 << bit) == 0 {
            return k;
        }
        add_side(k, s[2 + (m & ((1 << bit) - 1)).count_ones() as usize])
    }

    /// A new FINE stroke has a sector-wide byte and block budget. Bring
    /// in existing subcells outside the stroke without decoding plain bricks.
    pub fn fine_bricks(self, arena: &Arena, mut visit: impl FnMut(usize)) {
        if self.root == 0 || self.root & UNIFORM != 0 {
            return;
        }
        for m in bits(mask(arena.read(self.root))) {
            let table = arena.read(self.table(arena, m));
            for (rank, b) in bits(mask(self.mid(arena, m))).enumerate() {
                let brick = arena.read(table[rank]);
                let side = (brick[5] & 0x03ff_ffff) << 2;
                if side != 0 {
                    let s = arena.read(side);
                    let end = 2 + mask(s).count_ones() as usize;
                    if s[2..end].iter().any(|v| v & SUB != 0) {
                        visit(m * 64 + b);
                    }
                }
            }
        }
    }

    /// Only FINE cells have a nested block. Keep its packed representation
    /// when an adjacent cell changes, including across eviction and re-seed.
    /// Nothing where the cell holds none.
    #[cfg(test)]
    pub fn fine(self, arena: &Arena, id: usize, bit: usize) -> Option<(bool, &[u32])> {
        let brick = arena.read(self.address(arena, id));
        let side = arena.read((brick[5] & 0x03ff_ffff) << 2);
        let word = side[2 + (mask(side) & ((1 << bit) - 1)).count_ones() as usize];
        if mask(side) & (1 << bit) == 0 || word & SUB == 0 {
            return None;
        }
        Self::fine_data(arena, word)
    }

    fn fine_data(arena: &Arena, word: u32) -> Option<(bool, &[u32])> {
        let data = arena.read(word & OFFSET);
        let eight = word & EIGHT != 0;
        Some((eight, &data[..fine_len(data, eight)?]))
    }

    /// A snapshot hands another receiver ordinary BMD2 records.
    /// Preserve encoded attributes exactly. No allocator address crosses
    /// the Wasm boundary, including in nested fine blocks.
    /// A sector that cannot be told whole is refused and leaves no packet.
    #[cfg(test)]
    pub fn snapshot(self, arena: &Arena, key: super::Key, out: &mut Vec<u32>) -> Result<(), Error> {
        let result = self.write_snapshot(arena, key, out);
        if result.is_err() {
            out.clear();
        }
        result
    }

    #[cfg(test)]
    fn write_snapshot(self, arena: &Arena, key: super::Key, out: &mut Vec<u32>) -> Result<(), Error> {
        let base = if self.root & UNIFORM != 0 { self.root & 0xffff } else { 0 };
        encode_sector(key, &[base], None, true, out)?;
        if self.words == 0 {
            return Ok(());
        }
        for m in bits(mask(arena.read(self.root))) {
            let table = arena.read(self.table(arena, m));
            for (rank, b) in bits(mask(self.mid(arena, m))).enumerate() {
                let id = m * 64 + b;
                let brick = arena.read(table[rank]);
                let mode = brick[2] >> 28;
                let side = (brick[5] & 0x03ff_ffff) << 2;
                out[10] += 1;
                out.extend([id as u32 | (mode << 12) | if side != 0 { SIDE } else { 0 }, brick[0], brick[1], brick[3], brick[4]]);
                if mode != 0 {
                    out.extend_from_slice(&arena.read(brick[2] & OFFSET)[..surface::BLOCK_WORDS[mode as usize]]);
                }
                if side == 0 {
                    continue;
                }
                let s = arena.read(side);
                let n = mask(s).count_ones() as usize;
                out.extend_from_slice(&s[..2]);
                for (i, bit) in bits(mask(s)).enumerate() {
                    let word = s[2 + i];
                    out.push(if word & SUB == 0 { word } else { special(self.cell(arena, id, bit)) | (word & EIGHT) });
                }
                for &word in &s[2..2 + n] {
                    if word & SUB != 0 {
                        let data = arena.read(word & OFFSET);
                        let len = fine_len(data, word & EIGHT != 0).ok_or(Error::Invalid)?;
                        out.extend_from_slice(&data[..len]);
                    }
                }
            }
        }
        Ok(())
    }

    pub fn release(self, arena: &mut Arena) {
        if self.root == 0 || self.root & UNIFORM != 0 {
            return;
        }
        for i in 0..64 {
            release_table(arena, self.table(arena, i));
        }
        arena.release(self.root);
    }
}

fn release_table(arena: &mut Arena, at: u32) {
    if at == 0 {
        return;
    }
    if arena.last(at) {
        for i in 0..arena.table_len(at) {
            release_brick(arena, arena.read(at)[i]);
        }
    }
    arena.release(at);
}

fn release_brick(arena: &mut Arena, at: u32) {
    if at == 0 {
        return;
    }
    if arena.last(at) {
        arena.release(arena.read(at)[2] & OFFSET);
        release_side(arena, (arena.read(at)[5] & 0x03ff_ffff) << 2);
    }
    arena.release(at);
}

fn release_side(arena: &mut Arena, at: u32) {
    if at == 0 {
        return;
    }
    if arena.last(at) {
        for i in 2..2 + mask(arena.read(at)).count_ones() as usize {
            let s = arena.read(at)[i];
            if s & SUB != 0 {
                arena.release(s & OFFSET);
            }
        }
    }
    arena.release(at);
}

fn sideband(arena: &mut Arena, r: Record<'_>) -> Result<u32, Error> {
    if r.side.is_empty() {
        return Ok(0);
    }
    if r.fine.is_empty() {
        return arena.put(r.side, Share::Side).map(|p| p.0);
    }
    let mut side = [0; 66];
    let mut fine = r.fine;
    let mut n = 2;
    side[..2].copy_from_slice(&r.side[..2]);
    let result = (|| {
        for &s in &r.side[2..] {
            side[n] = if s & SUB == 0 {
                s
            } else {
                let len = fine_len(fine, s & EIGHT != 0).ok_or(Error::Invalid)?;
                let (at, _) = arena.put(&fine[..len], Share::Fine)?;
                fine = &fine[len..];
                (s & !OFFSET) | at
            };
            n += 1;
        }
        arena.put(&side[..n], Share::Side)
    })();
    if !matches!(result, Ok((_, true))) {
        for &s in &side[2..n] {
            if s & SUB != 0 {
                arena.release(s & OFFSET);
            }
        }
    }
    result.map(|p| p.0)
}

fn brick(arena: &mut Arena, r: Record<'_>) -> Result<u32, Error> {
    if r.occ == 0 {
        return Ok(0);
    }
    let attr = if r.mode == 0 { 0 } else { arena.put(r.attrs, Share::Attr)?.0 };
    let side = match sideband(arena, r) {
        Ok(s) => s,
        Err(e) => {
            arena.release(attr);
            return Err(e);
        }
    };
    // Tight face-contact summary, -X,+X,-Y,+Y,-Z,+Z. The side pointer is
    // 16-byte aligned, leaving six bits even in a 1 GiB binding.
    let bounds = r.meta >> 16;
    let mut faces = 0;
    for a in 0..3 {
        faces |= u32::from((bounds >> (2 * a)) & 3 == 0) << (2 * a);
        faces |= u32::from((bounds >> (6 + 2 * a)) & 3 == 3) << (2 * a + 1);
    }
    let record = [r.occ as u32, (r.occ >> 32) as u32, attr | (r.mode << 28), r.meta, r.mip, (side >> 2) | (faces << 26)];
    let result = arena.put(&record, Share::Brick);
    if !matches!(result, Ok((_, true))) {
        arena.release(attr);
        release_side(arena, side);
    }
    result.map(|p| p.0)
}

fn table(arena: &mut Arena, addresses: &[u32]) -> Result<u32, Error> {
    let (at, fresh) = arena.put(addresses, Share::Table)?;
    if fresh {
        for &a in addresses {
            arena.retain(a);
        }
    }
    Ok(at)
}

struct Node {
    occupancy: u64,
    lo: [u32; 3],
    hi: [u32; 3],
    kinds: [Kind; 64],
    same: bool,
}

impl Node {
    fn start() -> Self {
        Self { occupancy: 0, lo: [15; 3], hi: [0; 3], kinds: [0; 64], same: true }
    }

    fn add(&mut self, i: usize, info: u32, lo: [u32; 3], hi: [u32; 3], standard_uniform: bool) {
        let origin = xyz(i);
        for a in 0..3 {
            self.lo[a] = self.lo[a].min(origin[a] as u32 * 4 + lo[a]);
            self.hi[a] = self.hi[a].max(origin[a] as u32 * 4 + hi[a]);
        }
        let n = self.occupancy.count_ones() as usize;
        self.kinds[n] = info as Kind;
        self.same &= self.kinds[0] == info as Kind && info & UNIFORM != 0 && standard_uniform;
        self.occupancy |= 1 << i;
    }

    fn write(&self, dst: &mut [u32], child: u32) -> u32 {
        let pack = |v: [u32; 3]| v[0] | v[1] << 4 | v[2] << 8;
        let kind = most(&self.kinds[..self.occupancy.count_ones() as usize]);
        let uniform = self.same && self.occupancy == u64::MAX;
        let info = u32::from(kind) | (pack(self.lo) << 16) | if uniform { UNIFORM } else { 0 };
        dst[..4].copy_from_slice(&[self.occupancy as u32, (self.occupancy >> 32) as u32, child | (pack(self.hi) << 20), info]);
        info
    }
}

// Rank-packed immutable pointer tables use the mid's existing bit mask.
// Copy untouched tables by reference. A changed mid only rebuilds its 64
// logical entries, even when the sector previously held one uniform kind.
fn directory(
    arena: &mut Arena,
    dir: &mut [u32; ROOT],
    old: Sector,
    filled: u32,
    updates: &[u32; 4096],
    dirty: &[u64; 64],
) -> Result<Sector, Error> {
    let mut root = Node::start();
    let mut words = ROOT;
    for m in 0..64 {
        let prior = old.table(arena, m);
        let dst = 4 + 4 * root.occupancy.count_ones() as usize;
        if dirty[m] == 0 && filled == 0 {
            if prior == 0 {
                continue;
            }
            arena.retain(prior);
            dir[TABLES + m] = prior;
            dir[dst..dst + 4].copy_from_slice(old.mid(arena, m));
        } else {
            let mut row = [filled; 64];
            if prior != 0 {
                for (rank, i) in bits(mask(old.mid(arena, m))).enumerate() {
                    row[i] = arena.read(prior)[rank];
                }
            }
            for b in bits(dirty[m]) {
                row[b] = updates[64 * m + b];
            }
            let mut mid = Node::start();
            let mut n = 0;
            for i in 0..64 {
                let b = row[i];
                if b == 0 {
                    continue;
                }
                let rec = arena.read(b);
                let meta = rec[3];
                let bounds = |start: u32| std::array::from_fn(|a| (meta >> (start + a as u32 * 2)) & 3);
                // Only collapse a mid/root to UNIFORM when the brick's SurfaceAttr matches
                // the canonical legacy Kind swatch, preserving arbitrary 65K RGB565 bricks.
                let standard_uniform = rec[2] == 0 && rec[4] == surface::surface(meta as Kind);
                mid.add(i, meta, bounds(16), bounds(22), standard_uniform);
                row[n] = b;
                n += 1;
            }
            if n == 0 {
                continue;
            }
            dir[TABLES + m] = table(arena, &row[..n])?;
            mid.write(&mut dir[dst..], INDIRECT | (TABLES + m) as u32);
        }
        let bounds = |word: u32, shift: u32| std::array::from_fn(|a| (word >> (shift + 4 * a as u32)) & 3);
        root.add(m, dir[dst + 3], bounds(dir[dst + 3], 18), bounds(dir[dst + 2], 22), true);
        words += 7 * mask(&dir[dst..]).count_ones() as usize;
    }
    if root.occupancy == 0 {
        return Ok(Sector::default());
    }
    root.write(dir, 4);
    let (at, _) = arena.put(dir, Share::Directory)?;
    Ok(Sector { root: at, high: (root.hi[1] + 1) * 4, words: words as u32 })
}

fn replace(arena: &mut Arena, old: Sector, updates: &[u32; 4096], dirty: &[u64; 64]) -> Result<Sector, Error> {
    let mut dir = [0; ROOT];
    let mut filled = 0;
    if old.root & UNIFORM != 0 {
        let mut raw = Vec::new();
        mono(0, old.root as Kind, &mut raw);
        filled = brick(arena, Record::parse(&mut raw.as_slice()).ok_or(Error::Invalid)?)?;
    }
    let result = directory(arena, &mut dir, old, filled, updates, dirty);
    release_brick(arena, filled);
    if result.is_err() {
        for &at in &dir[TABLES..] {
            release_table(arena, at);
        }
    }
    result
}

/// Temporary references are always dropped, including when a later record is
/// invalid or there is no spare page for the last allocation.
pub(super) fn build(arena: &mut Arena, base: Sector, data: &mut &[u32], count: u32) -> Result<(Sector, [u64; 64]), Error> {
    let mut dirty = [0; 64];
    let mut updates = [0; 4096];
    let mut end = 0;
    let result = (|| {
        for _ in 0..count {
            let r = Record::parse(data).ok_or(Error::Invalid)?;
            if r.id < end {
                return Err(Error::Invalid);
            }
            end = r.id + if r.repeat { 64 } else { 1 };
            let at = brick(arena, r)?;
            for id in r.id..end {
                if id != r.id {
                    arena.retain(at);
                }
                updates[id] = at;
                dirty[id / 64] |= 1 << (id & 63);
            }
        }
        replace(arena, base, &updates, &dirty)
    })();
    for m in 0..64 {
        for i in bits(dirty[m]) {
            release_brick(arena, updates[64 * m + i]);
        }
    }
    result.map(|s| (s, dirty))
}

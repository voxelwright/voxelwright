//! BMD2 carries absolute replacements by sector and logical brick, never a GPU
//! address. A record with zero masks removes the brick. A new solid record
//! allocates it. Full snapshots also define the value of omitted bricks.
use super::{Error, Key, surface};
use crate::kinds::{self, CHARGED, FINE, POLISHED};
use crate::tree::{self, Kind, UNIFORM};

pub const MAGIC: u32 = u32::from_le_bytes(*b"BMD2");
pub const VERSION: u32 = 2;
pub(super) const COVER: u32 = 1 << 30;
pub(super) const SIDE: u32 = 1 << 15;
pub(super) const RUN: u32 = 1 << 16;
pub(super) const TRANSLUCENT: u32 = 1 << 28;
pub(super) const HAS_FINE: u32 = 1 << 29;
pub(super) const PAGED: u32 = 1 << 30;
pub(super) const SUB: u32 = 1 << 31;
pub(super) const EIGHT: u32 = 1 << 30;
const CHARGE: u32 = 1 << 29;
const POLISH: u32 = 1 << 28;
pub(super) const OFFSET: u32 = (1 << 28) - 1;

// Same bits in both halves of the worker → renderer handoff. Header revisions
// are sealed only after the world's per-slot ask check, in publication order.
#[repr(C)]
pub struct Bmd2Header {
    pub magic: u32,
    pub version: u32,
    pub world_rev: u32,
    pub acked_intent_id: u32,
    pub sectors: u32,
}

#[repr(C)]
pub struct BrickRecord {
    pub occ_lo: u32,
    pub occ_hi: u32,
    pub attr_ref: u32,
    pub meta: u32,
    pub mip_attr: u32,
    pub side_faces: u32,
}

pub(super) fn mask(w: &[u32]) -> u64 {
    w[0] as u64 | (w[1] as u64) << 32
}
pub(super) fn bits(mut v: u64) -> impl Iterator<Item = usize> {
    std::iter::from_fn(move || {
        if v == 0 {
            return None;
        }
        let i = v.trailing_zeros() as usize;
        v &= v - 1;
        Some(i)
    })
}

// x + 4z + 16y at each of the two levels, not row-major sector indices.
pub(super) fn xyz(i: usize) -> [usize; 3] {
    [i & 3, (i >> 4) & 3, (i >> 2) & 3]
}
pub(super) fn lane([x, y, z]: [usize; 3]) -> usize {
    (x & 3) + 4 * (z & 3) + 16 * (y & 3)
}
pub(super) fn brick_id(p: [usize; 3]) -> usize {
    64 * lane(p.map(|v| v >> 2)) + lane(p)
}
pub(super) fn brick_xyz(id: usize) -> [usize; 3] {
    let m = xyz(id >> 6);
    let c = xyz(id);
    std::array::from_fn(|a| 4 * m[a] + c[a])
}

pub(super) fn special(k: Kind) -> u32 {
    let window = if kinds::material(k) == kinds::GLASS && k >> 8 >= 242 { (k >> 8) as u32 } else { 0 };
    window
        | (u32::from(k & CHARGED != 0) * CHARGE)
        | (u32::from(k & POLISHED != 0) * POLISH)
        | (u32::from(k & FINE != 0) * SUB)
}

pub(super) fn add_side(mut k: Kind, word: u32) -> Kind {
    if word & CHARGE != 0 {
        k |= CHARGED;
    }
    if word & POLISH != 0 {
        k |= POLISHED;
    }
    if word & SUB != 0 {
        k |= FINE;
    } else if word & 255 != 0 {
        k = (k & 255) | ((word & 255) << 8) as Kind;
    }
    k
}

fn flags(k: Kind) -> u32 {
    // Leaves require per-cell transparency for the foliage trace. Lamps
    // and water, like glass, have material-specific shadow rules.
    let translucent = matches!(kinds::material(k), kinds::GLASS | kinds::WATER | kinds::LAMP | kinds::LEAVES);
    (u32::from(translucent) * TRANSLUCENT) | (u32::from(k & FINE != 0) * HAS_FINE)
}

pub(super) fn mono(id: u32, k: Kind, out: &mut Vec<u32>) {
    if k == 0 {
        out.extend_from_slice(&[id, 0, 0, 0, 0]);
        return;
    }
    let s = special(k);
    let meta = tree::pack_leaf_word3(k, [0; 3], [3; 3], UNIFORM | PAGED | flags(k));
    out.extend_from_slice(&[id | if s != 0 { SIDE } else { 0 }, u32::MAX, u32::MAX, meta, surface::surface(k)]);
    if s != 0 {
        out.extend([u32::MAX; 2]);
        out.extend([s; 64]);
    }
}

/// Packed fine blocks use exactly the marcher format of tree::encode_fine.
/// On the wire they follow the sparse side words in set-bit order.
pub(super) fn fine_len(data: &[u32], eight: bool) -> Option<usize> {
    let n = if eight { 16 } else { 2 };
    let &first = data.get(n)?;
    let cells = data[..n].iter().map(|w| w.count_ones() as usize).sum::<usize>();
    if cells == 0 {
        return None;
    }
    let len = n + 1 + if first & UNIFORM != 0 { 0 } else { cells.div_ceil(2) };
    (len <= data.len()).then_some(len)
}

pub(super) fn encode_brick_attrs(id: usize, attrs: &[u32; 64], out: &mut Vec<u32>) {
    let mut cells = [0 as Kind; 64];
    for (bit, &a) in attrs.iter().enumerate() {
        if a != 0 && surface::material(a) != 0 {
            cells[bit] = surface::kind(a);
        }
    }
    // Authored attributes never mark a cell FINE, so no block is looked up and this cannot refuse.
    let _ = encode_brick_with_attrs(id, &cells, Some(attrs), &[0; 64], &[], out);
}

pub(super) fn encode_brick(id: usize, cells: &[Kind; 64], fine: &[u32; 64], tree: &[u32], out: &mut Vec<u32>) -> Result<(), Error> {
    encode_brick_with_attrs(id, cells, None, fine, tree, out)
}

/// Refuses a fine pointer that has no whole block in `tree`. `out` then ends in part of a record: drop it.
pub(super) fn encode_brick_with_attrs(
    id: usize,
    cells: &[Kind; 64],
    authored_attrs: Option<&[u32; 64]>,
    fine: &[u32; 64],
    tree: &[u32],
    out: &mut Vec<u32>,
) -> Result<(), Error> {
    let mut vals = [0u32; 64];
    let mut eff_cells = [0 as Kind; 64];
    let mut present_kinds = [0 as Kind; 64];
    let mut present_attrs = [0u32; 64];
    let mut n = 0usize;
    let mut occ = 0u64;
    let mut side = 0u64;
    let mut tag = PAGED;
    for (bit, &k) in cells.iter().enumerate() {
        if k == 0 {
            continue;
        }
        let attr = authored_attrs
            .and_then(|arr| (arr[bit] != 0 && surface::material(arr[bit]) != 0).then_some(arr[bit]))
            .unwrap_or_else(|| surface::surface(k));
        let eff_k = add_side(surface::kind(attr), special(k));
        vals[bit] = attr;
        eff_cells[bit] = eff_k;
        present_kinds[n] = eff_k;
        present_attrs[n] = attr;
        n += 1;
        occ |= 1 << bit;
        tag |= flags(eff_k) | ((attr >> 31) * TRANSLUCENT);
        if special(eff_k) != 0 {
            side |= 1 << bit;
        }
    }
    if occ == 0 {
        mono(id as u32, 0, out);
        return Ok(());
    }
    let mip_k = tree::most(&present_kinds[..n]) & !FINE;
    let mip_attr = present_attrs[..n]
        .iter()
        .zip(&present_kinds[..n])
        .find(|&(_, &pk)| pk & !FINE == mip_k)
        .map_or(present_attrs[0], |(&a, _)| a);
    let (lo, hi) = tree::bounds_from_mask(occ);
    let mut block = [0u32; 64];
    let mode = surface::pack(&vals, &mut block);
    if n == 64
        && mode == 0
        && tag & HAS_FINE == 0
        && present_kinds[..n].iter().all(|&pk| pk == mip_k)
        && present_attrs[..n].iter().all(|&pa| pa == mip_attr)
    {
        tag |= UNIFORM;
    }
    let key = id as u32 | (mode << 12) | if side != 0 { SIDE } else { 0 };
    out.extend_from_slice(&[
        key,
        occ as u32,
        (occ >> 32) as u32,
        tree::pack_leaf_word3(mip_k, lo, hi, tag),
        mip_attr,
    ]);
    out.extend_from_slice(&block[..surface::BLOCK_WORDS[mode as usize]]);
    if side == 0 {
        return Ok(());
    }
    out.extend([side as u32, (side >> 32) as u32]);
    for i in bits(side) {
        out.push(special(eff_cells[i]) | ((fine[i] >> 31) * EIGHT));
    }
    if tag & HAS_FINE == 0 {
        return Ok(());
    }
    for i in bits(side) {
        let word = fine[i];
        if word == 0 {
            continue;
        }
        let data = tree.get((word & !UNIFORM) as usize..).ok_or(Error::Invalid)?;
        let n = fine_len(data, word & UNIFORM != 0).ok_or(Error::Invalid)?;
        out.extend_from_slice(&data[..n]);
    }
    Ok(())
}

/// The four words of a tree's node.
fn node_at(tree: &[u32], at: usize) -> Result<&[u32; 4], Error> {
    tree.get(at..).and_then(|t| t.first_chunk()).ok_or(Error::Invalid)
}

fn from_leaf(id: usize, tree: &[u32], node: usize, out: &mut Vec<u32>) -> Result<(), Error> {
    let leaf = node_at(tree, node)?;
    let info = leaf[3];
    if info & UNIFORM != 0 {
        mono(id as u32, info as Kind, out);
        return Ok(());
    }
    let mut cells = [0; 64];
    let mut fine = [0; 64];
    let occ = mask(leaf);
    // An untagged reference is a table of kinds, two to a word, and one fine pointer a cell follows it. A tagged one
    // (`brick_attr.rs`) has no pointers, and near the top of 32 bits it is no number to add to.
    let pointers = if leaf[2] != 0 && leaf[2] >> 30 == 0 {
        let end = (leaf[2] as usize).checked_add((occ.count_ones() as usize).div_ceil(2));
        Some(end.filter(|&end| end <= tree.len()).ok_or(Error::Invalid)?)
    } else {
        None
    };
    for (rank, i) in bits(occ).enumerate() {
        let k = tree::leaf_kind(tree, node, i, rank);
        cells[i] = k;
        if k & FINE != 0 {
            fine[i] = *pointers.and_then(|p| tree.get(p.checked_add(rank)?)).ok_or(Error::Invalid)?;
        }
    }
    encode_brick(id, &cells, &fine, tree, out)
}

// Intersect a half-open local cell box with a sector. Only dirty L0 sectors
// with an authoritative base use this. A reload always gets a fresh snapshot.
// A tree whose offsets lead outside it is refused and leaves no packet.
pub(super) fn encode_sector(key: Key, tree: &[u32], bounds: Option<[i32; 6]>, snapshot: bool, out: &mut Vec<u32>) -> Result<(), Error> {
    let result = write_sector(key, tree, bounds, snapshot, out);
    if result.is_err() {
        out.clear();
    }
    result
}

pub(super) fn header(key: Key, flags: u32, out: &mut Vec<u32>) {
    out.extend_from_slice(&[
        MAGIC,
        VERSION,
        0,
        0,
        1,
        key.x as u32,
        key.y as u32,
        key.z as u32,
        key.level,
        flags,
        0,
    ]);
}

fn write_sector(key: Key, tree: &[u32], bounds: Option<[i32; 6]>, snapshot: bool, out: &mut Vec<u32>) -> Result<(), Error> {
    out.clear();
    let dirty = if snapshot { None } else { bounds };
    let cover = if bounds.is_some() && snapshot { COVER } else { 0 };
    let base = if tree.len() == 1 { tree[0] } else { 0 };
    header(key, if dirty.is_some() { 0 } else { UNIFORM | base | cover }, out);
    if let Some(b) = bounds.filter(|_| snapshot) {
        for v in b.as_chunks::<3>().0 {
            out.push(v[0] as u32 | (v[1] as u32) << 8 | (v[2] as u32) << 16);
        }
    }
    if tree.len() < 2 && dirty.is_none() {
        return Ok(());
    }
    let root = if tree.len() < 2 { 0 } else { mask(tree) };
    let mut mid = 4;
    for m in 0..64 {
        let there = root & (1 << m) != 0;
        let (mut info, mut occ, mut node) = (UNIFORM | base, 0, 0);
        if there {
            let words = node_at(tree, mid)?;
            (info, occ, node) = (words[3], mask(words), (words[2] & tree::CHILD) as usize);
            mid += 4;
        }
        if !there && dirty.is_none() {
            continue;
        }
        if dirty.is_none() && info & UNIFORM != 0 {
            mono((m * 64) as u32 | RUN, info as Kind, out);
            out[10] += 1;
            continue;
        }
        for b in 0..64 {
            let id = m * 64 + b;
            let at = node;
            let has_leaf = occ & (1 << b) != 0;
            if has_leaf {
                node += 4;
            }
            if let Some(bounds) = dirty {
                let p = brick_xyz(id).map(|v| v as i32 * 4);
                if (0..3).any(|a| p[a] + 4 <= bounds[a] || p[a] >= bounds[3 + a]) {
                    continue;
                }
            } else if !has_leaf {
                continue;
            }
            if info & UNIFORM != 0 {
                mono(id as u32, info as Kind, out);
            } else if has_leaf {
                from_leaf(id, tree, at, out)?;
            } else {
                mono(id as u32, 0, out);
            }
            out[10] += 1;
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub(super) struct Record<'a> {
    pub id: usize,
    pub repeat: bool,
    pub occ: u64,
    pub meta: u32,
    pub mip: u32,
    pub mode: u32,
    pub attrs: &'a [u32],
    pub side: &'a [u32],
    pub fine: &'a [u32],
}

pub(super) fn take<'a>(data: &mut &'a [u32], len: usize) -> Option<&'a [u32]> {
    let (front, tail) = data.split_at_checked(len)?;
    *data = tail;
    Some(front)
}

/// Whether `attr` / `attr_k = surface::kind(attr)` is a legal tinted glass swatch (`1..=241`)
/// paired with logical window glass `k` (`GLASS`, `ci >= 248`, non-`FINE`, matching flags).
#[inline]
fn is_glass_tint_pair(k: Kind, attr: u32, attr_k: Kind) -> bool {
    k & FINE == 0
        && kinds::material(k) == kinds::GLASS
        && (k >> 8) >= 248
        && (1..=241).contains(&(attr_k >> 8))
        && (attr_k & (15 | kinds::RUBBLE)) == (k & (15 | kinds::RUBBLE))
        && attr >> 31 != 0
}

impl<'a> Record<'a> {
    pub fn parse(data: &mut &'a [u32]) -> Option<Self> {
        let w = take(data, 5)?;
        let id = (w[0] & 4095) as usize;
        let mode = (w[0] >> 12) & 7;
        let repeat = w[0] & RUN != 0;
        if w[0] >> 17 != 0 || (repeat && id % 64 != 0) {
            return None;
        }
        let occ = mask(&w[1..]);
        let attrs = take(data, *surface::BLOCK_WORDS.get(mode as usize)?)?;
        let mut side = &[][..];
        let mut fine = &[][..];
        if w[0] & SIDE != 0 {
            let bits = mask(data.get(..2)?);
            if bits == 0 || bits & !occ != 0 {
                return None;
            }
            side = take(data, 2 + bits.count_ones() as usize)?;
            let start = *data;
            for &s in &side[2..] {
                if s == 0 || s & 0x0fff_ff00 != 0 || (s & 255 != 0 && s & 255 < 242) {
                    return None;
                }
                if s & SUB != 0 {
                    let eight = s & EIGHT != 0;
                    let block = take(data, fine_len(data, eight)?)?;
                    let n = if eight { 16 } else { 2 };
                    let kind = block[n];
                    if kind & UNIFORM != 0 {
                        if kind & !(UNIFORM | 0xffff) != 0 || kind & 15 == 0 {
                            return None;
                        }
                    } else {
                        if kind != 0 {
                            return None;
                        }
                        let count = block[..n].iter().map(|w| w.count_ones() as usize).sum::<usize>();
                        for i in 0..count {
                            if block[n + 1 + i / 2] >> ((i & 1) * 16) & 15 == 0 {
                                return None;
                            }
                        }
                    }
                } else if s & EIGHT != 0 {
                    return None;
                }
            }
            fine = &start[..start.len() - data.len()];
        }
        let r = Self { id, repeat, occ, meta: w[3], mip: w[4], mode, attrs, side, fine };
        r.valid().then_some(r)
    }

    fn valid(&self) -> bool {
        if self.occ == 0 {
            return self.mode == 0 && self.meta == 0 && self.mip == 0;
        }
        let (lo, hi) = tree::bounds_from_mask(self.occ);
        let k = self.meta as Kind;
        let mip_k = surface::kind(self.mip);
        let mip_matches = mip_k == k & !(CHARGED | POLISHED);
        let window_tint_mip = !mip_matches && !self.side.is_empty() && is_glass_tint_pair(k, self.mip, mip_k);
        if kinds::material(k) == 0 || (!mip_matches && !window_tint_mip) {
            return false;
        }
        let mut tag = PAGED;
        if self.mode == surface::ENDPOINT && self.attrs[1] & 65535 != 0 {
            return false;
        }
        let mut uniform = self.occ == u64::MAX && self.mode == 0;
        if self.mode == 0 && self.side.is_empty() {
            if special(k) != 0 {
                return false;
            }
            tag |= flags(k) | ((self.mip >> 31) * TRANSLUCENT);
        } else {
            let side = if self.side.is_empty() { 0 } else { mask(self.side) };
            let mut nth = 2;
            let mut representative = false;
            for i in bits(self.occ) {
                let attr = surface::read(self.mode, self.mip, self.attrs, i);
                let extra = if side & (1 << i) == 0 {
                    0
                } else {
                    nth += 1;
                    self.side[nth - 1]
                };
                let attr_k = surface::kind(attr);
                let cell = add_side(attr_k, extra);
                if kinds::material(cell) == 0 || special(cell) != extra & !EIGHT {
                    return false;
                }
                if attr_k != cell & !(CHARGED | POLISHED | FINE) && !is_glass_tint_pair(cell, attr, attr_k) {
                    return false;
                }
                tag |= flags(cell) | ((attr >> 31) * TRANSLUCENT);
                representative |= cell & !FINE == k && attr == self.mip;
                uniform &= cell == k && attr == self.mip;
            }
            if !representative {
                return false;
            }
        }
        if uniform && tag & HAS_FINE == 0 {
            tag |= UNIFORM;
        }
        self.meta == tree::pack_leaf_word3(k, lo, hi, tag)
    }
}

#[cfg(test)]
#[path = "glazing_tests.rs"]
mod glazing_tests;

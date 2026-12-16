//! How the 64 attribute words of one `4x4x4` brick are packed, and how a packed word is found again. Shared by the
//! paged BMD2 bricks (`paged/surface.rs`), streamed landmarks (`landmarks.rs`) and the tree's leaf reader (`tree.rs`).

/// Where a brick's attributes are: in the brick's own mip word.
pub const ATTR_MODE_UNIFORM: u32 = 0;
/// 4 palette words, then 2 bits a cell.
pub const ATTR_MODE_PALETTE4: u32 = 1;
/// 16 palette words, then 4 bits a cell.
pub const ATTR_MODE_PALETTE16: u32 = 2;
/// 64 words, one a cell.
pub const ATTR_MODE_DIRECT: u32 = 3;

/// A mode in the top two bits over a word offset into the pool.
#[cfg(test)]
const fn attr_ref(mode: u32, offset: u32) -> u32 {
    ((mode & 3) << 30) | (offset & 0x3fff_ffff)
}

/// The word of cell `bit` (`x + 4z + 16y`) of a brick, or `mip` where the reference leads outside the pool.
#[inline]
pub fn read_attr(pool: &[u32], attr_ref: u32, mip: u32, bit: usize) -> u32 {
    let len = match attr_ref >> 30 {
        ATTR_MODE_UNIFORM => return mip,
        ATTR_MODE_PALETTE4 => 8,
        ATTR_MODE_PALETTE16 => 24,
        _ => 64,
    };
    let Some(block) = pool.get((attr_ref & 0x3fff_ffff) as usize..).and_then(|b| b.get(..len)) else { return mip };
    let bit = bit & 63;
    match len {
        8 => block[((block[4 + (bit >> 4)] >> ((bit & 15) * 2)) & 3) as usize],
        24 => block[((block[16 + (bit >> 3)] >> ((bit & 7) * 4)) & 15) as usize],
        _ => block[bit],
    }
}

/// Packs a brick's 64 words, 0 for air, into the smallest mode. Returns the mode and how many words of `out` it
/// takes. Index by physical bit, including holes,
/// so a change in occupancy never shifts the attributes of surviving cells.
pub(crate) fn pack_attributes(vals: &[u32; 64], out: &mut [u32; 64]) -> (u32, usize) {
    let mut n = 0;
    let mut indices = [0u32; 64];
    out.fill(0);
    for (bit, &v) in vals.iter().enumerate() {
        if v == 0 { continue; }
        let idx = out[..n].iter().position(|&u| u == v).unwrap_or(n);
        if idx == n {
            if n == 16 {
                *out = *vals;
                return (ATTR_MODE_DIRECT, 64);
            }
            out[n] = v;
            n += 1;
        }
        indices[bit] = idx as u32;
    }
    if n <= 1 { return (ATTR_MODE_UNIFORM, 0); }
    if n <= 4 {
        for (bit, idx) in indices.into_iter().enumerate() {
            out[4 + (bit >> 4)] |= idx << ((bit & 15) * 2);
        }
        (ATTR_MODE_PALETTE4, 8)
    } else {
        for (bit, idx) in indices.into_iter().enumerate() {
            out[16 + (bit >> 3)] |= idx << ((bit & 7) * 4);
        }
        (ATTR_MODE_PALETTE16, 24)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_mode_reads_back_what_was_packed_and_a_bad_reference_reads_the_mip() {
        for (kinds, mode, words) in [(1, ATTR_MODE_UNIFORM, 0), (4, ATTR_MODE_PALETTE4, 8), (16, ATTR_MODE_PALETTE16, 24), (17, ATTR_MODE_DIRECT, 64)] {
            let vals: [u32; 64] = std::array::from_fn(|i| if i % 5 == 4 { 0 } else { 0x9000_0001 + (i % kinds) as u32 });
            let mut block = [0; 64];
            assert_eq!(pack_attributes(&vals, &mut block), (mode, words));
            let mut pool = vec![7; 3];
            pool.extend_from_slice(&block[..words]);
            let at = attr_ref(mode, 3);
            for (bit, &v) in vals.iter().enumerate().filter(|v| *v.1 != 0) {
                assert_eq!(read_attr(&pool, at, vals[0], bit), v, "mode {mode}, cell {bit}");
                if mode != ATTR_MODE_UNIFORM {
                    assert_eq!(read_attr(&pool[..pool.len() - 1], at, 42, bit), 42);
                    assert_eq!(read_attr(&pool, attr_ref(mode, u32::MAX), 42, bit), 42);
                }
            }
        }
    }
}

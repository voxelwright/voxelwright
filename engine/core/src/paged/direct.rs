//! Maker snapshots in directory order. Keep just one 4³ brick and its subcells
//! live. Uniform 16³ mids go straight to RUN, including when the whole grid
//! eventually collapses to the worker's one-word solid shortcut.
use super::{Error, Key, codec};
use crate::kinds::FINE;
use crate::scratch::Scratch;
use crate::tree::{self, Kind, UNIFORM, at};

thread_local! {
    static BLOCKS: std::cell::RefCell<Vec<u32>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Capacity of the per-brick staging vector (excludes inputs and final output).
#[cfg(feature = "test-ffi")]
pub(super) fn scratch_words() -> usize {
    BLOCKS.with_borrow(Vec::capacity)
}

pub(super) fn encode(key: Key, cells: &[Kind], fine: Option<&Scratch>, out: &mut Vec<u32>) -> Result<(), Error> {
    out.clear();
    if cells.len() != tree::CELLS {
        return Err(Error::Invalid);
    }
    codec::header(key, UNIFORM, out);
    let mut solid = cells[0] & FINE == 0;
    for m in 0..64 {
        let [x, y, z] = codec::xyz(m).map(|v| v * 16);
        let start = at(x, y, z);
        let k = cells[start];
        let row = [k; 16];
        if k & FINE == 0 && (0..16).all(|dy| (0..16).all(|dz| {
            let i = start + at(0, dy, dz);
            cells[i..i + 16] == row
        })) {
            solid &= k == cells[0];
            if k != 0 {
                codec::mono((m as u32 * 64) | codec::RUN, k, out);
                out[10] += 1;
            }
            continue;
        }
        solid = false;
        for b in 0..64 {
            let [dx, dy, dz] = codec::xyz(b).map(|v| v * 4);
            let base = start + at(dx, dy, dz);
            let mut brick = [0; 64];
            let mut same = true;
            let first = [cells[base]; 4];
            let mut marks = 0;
            for y in 0..4 {
                for z in 0..4 {
                    let i = base + at(0, y, z);
                    let j = y * 16 + z * 4;
                    brick[j..j + 4].copy_from_slice(&cells[i..i + 4]);
                    same &= brick[j..j + 4] == first;
                    marks |= brick[j] | brick[j + 1] | brick[j + 2] | brick[j + 3];
                }
            }
            if marks == 0 {
                continue;
            }
            let id = m * 64 + b;
            if marks & FINE != 0 {
                write_fine(id, base, &mut brick, fine, out)?;
            } else if same {
                codec::mono(id as u32, brick[0], out);
            } else {
                codec::encode_brick(id, &brick, &[0; 64], &[], out)?;
            }
            out[10] += 1;
        }
    }
    if out[10] == 0 || solid {
        out.clear();
        if solid && cells[0] != 0 {
            out.push(cells[0].into());
        }
    }
    Ok(())
}

fn write_fine(id: usize, base: usize, brick: &mut [Kind; 64], fine: Option<&Scratch>, out: &mut Vec<u32>) -> Result<(), Error> {
    BLOCKS.with_borrow_mut(|words| {
        words.clear();
        words.push(0); // zero is reserved for a plain cell
        let mut refs = [0; 64];
        for (bit, k) in brick.iter_mut().enumerate() {
            if *k & FINE == 0 { continue; }
            let [x, y, z] = codec::xyz(bit);
            let i = (base + at(x, y, z)) as u32;
            let Some(block) = fine.and_then(|s| s.fine.get(*s.fine_of.get(&i)? as usize)).filter(|b| b.iter().any(|&v| v != 0)) else {
                *k &= !FINE;
                continue;
            };
            let mut buf = [0; 273];
            let (coarse, n) = tree::pack_block(block, &mut buf, &mut [0; 512]);
            refs[bit] = words.len() as u32 | if coarse { 0 } else { UNIFORM };
            words.extend_from_slice(&buf[..n]);
        }
        codec::encode_brick(id, brick, &refs, words, out)
    })
}

//! FAR1 delta layout. Work in the decoder's existing input buffer. The baker sorts one
//! LOD slice at a time. Workers undo the deltas in bounded chunks, in tile order.
use super::INPUT;
use std::cell::Cell;

type Face = [u8; 20];
const POSITION: u32 = (1 << 22) - 1;

fn spread(mut v: u32) -> u32 {
    v &= 2047;
    v = (v | v << 8) & 0x00ff00ff;
    v = (v | v << 4) & 0x0f0f0f0f;
    v = (v | v << 2) & 0x33333333;
    (v | v << 1) & 0x55555555
}

fn compact(mut v: u32) -> u32 {
    v &= 0x55555555;
    v = (v | v >> 1) & 0x33333333;
    v = (v | v >> 2) & 0x0f0f0f0f;
    v = (v | v >> 4) & 0x00ff00ff;
    (v | v >> 8) & 2047
}

fn morton(w: u32) -> u32 {
    spread(w) | (spread(w >> 11) << 1)
}

fn word(f: &Face, at: usize) -> u32 {
    u32::from_le_bytes([f[at], f[at + 1], f[at + 2], f[at + 3]])
}

/// Stable for coincident faces. Never sort across a run or a LOD prefix.
#[no_mangle]
pub extern "C" fn far_sort(start: usize, end: usize) -> bool {
    INPUT.with_borrow_mut(|bytes| {
        let (faces, rest) = bytes.as_chunks_mut::<20>();
        let Some(slice) = faces.get_mut(start..end) else {
            return false;
        };
        if !rest.is_empty() {
            return false;
        }
        slice.sort_by_key(|f| (word(f, 16), morton(word(f, 0))));
        true
    })
}

#[derive(Default, Clone, Copy)]
struct Previous {
    position: u32,
    low: u16,
    id: u32,
}

thread_local! {
    static PREVIOUS: Cell<Previous> = Cell::default();
}

/// A tile starts at zero. Each field wraps independently at its own bit width.
#[no_mangle]
pub extern "C" fn far_delta(encode: bool, first: bool) -> bool {
    INPUT.with_borrow_mut(|bytes| {
        let (faces, rest) = bytes.as_chunks_mut::<20>();
        if !rest.is_empty() {
            return false;
        }
        let mut prev = if first {
            Previous::default()
        } else {
            PREVIOUS.get()
        };
        for f in faces {
            let w = word(f, 0);
            let low = u16::from_le_bytes([f[4], f[5]]);
            let high = u16::from_le_bytes([f[6], f[7]]);
            let id = word(f, 16);
            let (xz, y0, y1, building) = if encode {
                let position = morton(w);
                let delta = (
                    position.wrapping_sub(prev.position) & POSITION,
                    low.wrapping_sub(prev.low),
                    high.wrapping_sub(low),
                    id.wrapping_sub(prev.id),
                );
                prev = Previous { position, low, id };
                delta
            } else {
                prev.position = (prev.position + (w & POSITION)) & POSITION;
                prev.low = prev.low.wrapping_add(low);
                prev.id = prev.id.wrapping_add(id);
                (
                    compact(prev.position) | (compact(prev.position >> 1) << 11),
                    prev.low,
                    prev.low.wrapping_add(high),
                    prev.id,
                )
            };
            f[..4].copy_from_slice(&((w & !POSITION) | xz).to_le_bytes());
            f[4..6].copy_from_slice(&y0.to_le_bytes());
            f[6..8].copy_from_slice(&y1.to_le_bytes());
            f[16..].copy_from_slice(&building.to_le_bytes());
        }
        PREVIOUS.set(prev);
        true
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrapping_fields_and_chunk_boundaries() {
        let words = [u32::MAX, 0x0000ffff, 1, 2, u32::MAX, 0, 0xffff0000, 3, 4, 0];
        let raw: Vec<_> = words.into_iter().flat_map(u32::to_le_bytes).collect();
        INPUT.set(raw.clone());
        assert!(!far_sort(0, 3));
        assert!(far_delta(true, true));
        let encoded = INPUT.take();
        assert_eq!(&encoded[4..8], &[255, 255, 1, 0]);
        assert_eq!(encoded[20], 1);
        assert_eq!(encoded[36], 1);
        for (i, part) in encoded.chunks(20).enumerate() {
            INPUT.set(part.to_vec());
            assert!(far_delta(false, i == 0));
            assert_eq!(INPUT.take(), raw[i * 20..i * 20 + 20]);
        }
        INPUT.set(vec![0; 19]);
        assert!(!far_delta(false, true));
    }
}

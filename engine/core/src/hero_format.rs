//! HMS1 packing and validation for the offline hero baker.
use std::cell::RefCell;

/// Square RGBA8 atlas sides (header words 20 and 24). Exteriors use 128; a large albedo-atlas sub-mesh may use
/// 256. `engine/page/hero-limits.mjs` `HMS1_ATLAS_SIDES` keeps the same list.
const ATLAS_SIDES: [u32; 2] = [128, 256];

/// Bytes of a square RGBA8 atlas of `side`, when `side` is an allowed HMS1 side.
fn atlas_len(side: u32) -> Option<usize> {
    ATLAS_SIDES.contains(&side).then(|| side as usize * side as usize * 4)
}
const MAX_LEN: usize = 2_000_000;
const MAX_TRIANGLES: usize = 60_000;
const HEADER: usize = 32;
const RANGE_STRIDE: usize = 16;
const VERTEX_STRIDE: usize = 20;
const INPUT_STRIDE: usize = 36; // Eight f32 attributes and four u8 tags.
/// Vertex byte 19 is the authored part. Parts index a 32-bit instance mask.
pub(crate) const MAX_PART_ID: u8 = 31;

fn word(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        bytes.get(offset..offset + 4)?.try_into().ok()?,
    ))
}

fn halfword(bytes: &[u8], offset: usize) -> Option<u16> {
    Some(u16::from_le_bytes(
        bytes.get(offset..offset + 2)?.try_into().ok()?,
    ))
}

fn push_word(out: &mut Vec<u8>, value: u32) {
    out.extend(value.to_le_bytes());
}

fn push_halfword(out: &mut Vec<u8>, value: u16) {
    out.extend(value.to_le_bytes());
}

/// IEEE binary16 with round to nearest, ties to even. Finite positions are
/// checked by the caller. Values very close to zero round to signed zero.
pub(crate) fn half(value: f32) -> u16 {
    let bits = value.to_bits();
    let sign = (bits >> 16) as u16 & 0x8000;
    let exponent = ((bits >> 23) & 0xff) as i32 - 127;
    let mantissa = bits & 0x7f_ffff;
    if exponent < -25 {
        return sign;
    }
    if exponent < -14 {
        let shift = (-(exponent + 1)) as u32;
        let full = mantissa | 0x80_0000;
        let rounded = (full + ((1 << (shift - 1)) - 1) + ((full >> shift) & 1)) >> shift;
        return sign | rounded as u16;
    }
    let body = (((exponent + 15) as u32) << 10) + (mantissa >> 13);
    let round_up =
        u32::from(mantissa & 0x1fff > 0x1000 || (mantissa & 0x1fff == 0x1000 && body & 1 == 1));
    sign | (body + round_up) as u16
}

fn oct([mut x, mut y, z]: [f32; 3]) -> Option<[i16; 2]> {
    let length = x.abs() + y.abs() + z.abs();
    if !length.is_finite() || length == 0.0 {
        return None;
    }
    x /= length;
    y /= length;
    if z < 0.0 {
        [x, y] = [(1.0 - y.abs()).copysign(x), (1.0 - x.abs()).copysign(y)];
    }
    Some([x, y].map(|a| (a * 32767.0).round() as i16))
}

struct Layout {
    vertices: usize,
    indices: usize,
    atlas: usize,
    end: usize,
}

impl Layout {
    fn new(v: usize, i: usize, r: usize, atlas_len: usize) -> Option<Self> {
        if v == 0
            || v > 65_536
            || i == 0
            || i % 3 != 0
            || i / 3 > MAX_TRIANGLES
            || r == 0
            || r > i / 3
        {
            return None;
        }
        let vertices = HEADER.checked_add(r.checked_mul(RANGE_STRIDE)?)?;
        let indices = vertices.checked_add(v.checked_mul(VERTEX_STRIDE)?)?;
        let atlas = indices.checked_add(i.checked_mul(2)?)?.checked_add(3)? & !3;
        let end = atlas.checked_add(atlas_len)?;
        (end <= MAX_LEN).then_some(Self {
            vertices,
            indices,
            atlas,
            end,
        })
    }
}

fn check(bytes: &[u8]) -> Option<()> {
    let side = word(bytes, 20)?;
    if bytes.get(..4)? != b"HMS1"
        || word(bytes, 4)? as usize != bytes.len()
        || word(bytes, 24)? != side
        || word(bytes, 28)? != 0
    {
        return None;
    }
    let vc = word(bytes, 8)? as usize;
    let ic = word(bytes, 12)? as usize;
    let rc = word(bytes, 16)? as usize;
    let layout = Layout::new(vc, ic, rc, atlas_len(side)?)?;
    if layout.end != bytes.len()
        || bytes
            .get(layout.indices + ic * 2..layout.atlas)?
            .iter()
            .any(|&x| x != 0)
    {
        return None;
    }
    let vertices = bytes.get(layout.vertices..layout.indices)?;
    for corner in vertices.as_chunks::<VERTEX_STRIDE>().0 {
        if [0, 2, 4]
            .into_iter()
            .any(|offset| halfword(corner, offset).is_none_or(|h| h & 0x7c00 == 0x7c00))
            || halfword(corner, 6)? != 0x3c00
            || [8, 10]
                .into_iter()
                .any(|offset| halfword(corner, offset) == Some(0x8000))
            || corner[16] > 6
            || corner[17] & !7 != 0
            || corner[18] > 9
            || corner[19] > MAX_PART_ID
        {
            return None;
        }
    }

    let mut next = 0;
    for range in bytes
        .get(HEADER..layout.vertices)?
        .as_chunks::<RANGE_STRIDE>().0
    {
        let first = word(range, 0)? as usize;
        let len = word(range, 4)? as usize;
        let layer = word(range, 8)?;
        let subrole = word(range, 12)?;
        if first != next || len == 0 || len % 3 != 0 || len > ic - next || layer > 6 || subrole > 9
        {
            return None;
        }
        let begin = layout.indices + first * 2;
        for tri in bytes.get(begin..begin + len * 2)?.as_chunks::<6>().0 {
            let ids = [halfword(tri, 0)?, halfword(tri, 2)?, halfword(tri, 4)?].map(usize::from);
            if ids[0] == ids[1] || ids[0] == ids[2] || ids[1] == ids[2] {
                return None;
            }
            let mut uv = [[0i32; 2]; 3];
            for (id, uv) in ids.into_iter().zip(&mut uv) {
                let corner = vertices.get(id * VERTEX_STRIDE..(id + 1) * VERTEX_STRIDE)?;
                if u32::from(corner[16]) != layer || u32::from(corner[18]) != subrole {
                    return None;
                }
                *uv = [
                    i32::from(halfword(corner, 12)?),
                    i32::from(halfword(corner, 14)?),
                ];
            }
            if subrole != 0 {
                let [a, b, c] = uv.map(|p| p.map(i64::from));
                if (b[0] - a[0]) * (c[1] - a[1]) == (b[1] - a[1]) * (c[0] - a[0]) {
                    return None;
                }
            }
        }
        next += len;
    }
    (next == ic).then_some(())
}

/// Pack staged input whose tail is one square atlas; its side is whichever allowed side matches the tail length.
fn pack(input: &[u8], vc: usize, ic: usize, rc: usize) -> Option<Vec<u8>> {
    let indices_start = rc
        .checked_mul(RANGE_STRIDE)?
        .checked_add(vc.checked_mul(INPUT_STRIDE)?)?;
    let atlas_start = indices_start.checked_add(ic.checked_mul(2)?)?;
    let tail = input.len().checked_sub(atlas_start)?;
    let side = ATLAS_SIDES
        .into_iter()
        .find(|&side| atlas_len(side) == Some(tail))?;
    let layout = Layout::new(vc, ic, rc, tail)?;
    let mut out = Vec::with_capacity(layout.end);
    out.extend(b"HMS1");
    for v in [
        layout.end as u32,
        vc as u32,
        ic as u32,
        rc as u32,
        side,
        side,
        0,
    ] {
        push_word(&mut out, v);
    }
    out.extend(&input[..rc * RANGE_STRIDE]);
    for vertex in input
        .get(rc * RANGE_STRIDE..indices_start)?
        .as_chunks::<INPUT_STRIDE>().0
    {
        let float = |offset| word(vertex, offset).map(f32::from_bits);
        let p = [float(0)?, float(4)?, float(8)?];
        for x in p {
            if !x.is_finite() || x.abs() > 65_504.0 {
                return None;
            }
            push_halfword(&mut out, half(x));
        }
        push_halfword(&mut out, 0x3c00);
        for n in oct([float(12)?, float(16)?, float(20)?])? {
            out.extend(n.to_le_bytes());
        }
        for x in [float(24)?, float(28)?] {
            if !(0.0..=1.0).contains(&x) {
                return None;
            }
            push_halfword(&mut out, (x * 65535.0).round() as u16);
        }
        out.extend(&vertex[32..36]);
    }
    out.extend(&input[indices_start..atlas_start]);
    out.resize(layout.atlas, 0);
    out.extend(&input[atlas_start..]);
    check(&out)?;
    Some(out)
}

#[derive(Default)]
struct Buffers {
    input: Vec<u8>,
    output: Vec<u8>,
}

thread_local! {
    static BUFFERS: RefCell<Buffers> = RefCell::new(Buffers::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn hms_input_room(len: usize) -> *mut u8 {
    if !(HEADER..=MAX_LEN * 2).contains(&len) {
        return std::ptr::null_mut();
    }
    BUFFERS.with_borrow_mut(|b| {
        b.input.resize(len, 0);
        b.input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hms_pack(vertices: usize, indices: usize, ranges: usize) -> usize {
    BUFFERS.with_borrow_mut(|b| {
        if let Some(data) = pack(&b.input, vertices, indices, ranges) {
            b.output = data;
            b.output.len()
        } else {
            b.output.clear();
            0
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hms_output_ptr() -> *const u8 {
    BUFFERS.with_borrow(|b| b.output.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hms_validate() -> bool {
    BUFFERS.with_borrow(|b| check(&b.input).is_some())
}

#[derive(Default)]
struct MechanicalMask {
    input: Vec<u8>,
    size: [usize; 3],
    bounds: [u32; 6],
    packed: Vec<u8>,
}

impl MechanicalMask {
    fn pack(&mut self) -> Option<()> {
        let [w, h, d] = self.size;
        let mut low = [w, h, d];
        let mut high = [0; 3];
        for (i, &value) in self.input.iter().enumerate() {
            if value == 0 {
                continue;
            }
            if value != 1 {
                return None;
            }
            let p = [i % w, i / (w * d), (i / w) % d];
            for axis in 0..3 {
                low[axis] = low[axis].min(p[axis]);
                high[axis] = high[axis].max(p[axis] + 1);
            }
        }
        if high[0] == 0 {
            return None;
        }
        let span = std::array::from_fn::<_, 3, _>(|i| high[i] - low[i]);
        let stride = span[2].div_ceil(8);
        self.packed.clear();
        self.packed.resize(span[0] * span[1] * stride, 0);
        // Each transverse row owns its padding, so adjacent rows can be
        // decoded independently from the length/height/width box.
        for (x, px) in (low[0]..high[0]).enumerate() {
            for (y, py) in (low[1]..high[1]).enumerate() {
                let row = (x * span[1] + y) * stride;
                for (z, pz) in (low[2]..high[2]).enumerate() {
                    self.packed[row + z / 8] |= self.input[px + w * (pz + d * py)] << (z % 8);
                }
            }
        }
        self.bounds = [low[0], low[1], low[2], span[0], span[1], span[2]].map(|x| x as u32);
        Some(())
    }
}

thread_local! {
    static MECHANICAL: RefCell<MechanicalMask> = RefCell::new(MechanicalMask::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_mechanical_room(w: usize, h: usize, d: usize) -> *mut u8 {
    let Some(cells) = w.checked_mul(h).and_then(|n| n.checked_mul(d)) else {
        return std::ptr::null_mut();
    };
    if !(1..=16_777_216).contains(&cells) || [w, h, d].iter().any(|&n| n > 512) {
        return std::ptr::null_mut();
    }
    MECHANICAL.with_borrow_mut(|b| {
        b.size = [w, h, d];
        b.input.resize(cells, 0);
        b.input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_mechanical_pack() -> usize {
    MECHANICAL.with_borrow_mut(|b| {
        if b.pack().is_some() {
            b.packed.len()
        } else {
            0
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_mechanical_bounds() -> *const u32 {
    MECHANICAL.with_borrow(|b| b.bounds.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_mechanical_ptr() -> *const u8 {
    MECHANICAL.with_borrow(|b| b.packed.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One textured triangle with the given part byte on every corner and a 128 x 128 atlas.
    fn triangle_input(part: u8) -> Vec<u8> {
        triangle_input_with_atlas(part, atlas_len(128).unwrap())
    }

    fn triangle_input_with_atlas(part: u8, atlas: usize) -> Vec<u8> {
        let mut input = Vec::new();
        for value in [0u32, 3, 0, 0] {
            push_word(&mut input, value);
        }
        let corners = [[0.0f32, 0.0, 0.0, 0.0, 0.0], [1.0, 0.0, 0.0, 1.0, 0.0], [0.0, 1.0, 0.0, 0.0, 1.0]];
        for [x, y, z, u, v] in corners {
            for value in [x, y, z, 0.0, 0.0, 1.0, u, v] {
                push_word(&mut input, value.to_bits());
            }
            input.extend([0, 0, 0, part]);
        }
        for index in [0u16, 1, 2] {
            push_halfword(&mut input, index);
        }
        input.resize(input.len() + atlas, 0);
        input
    }

    #[test]
    fn part_ids_cover_the_instance_mask() {
        for part in [0, 1, 13, 30, MAX_PART_ID] {
            let packed = pack(&triangle_input(part), 3, 3, 1).expect("part within the mask");
            assert!(check(&packed).is_some());
            assert_eq!(packed[HEADER + RANGE_STRIDE + 19], part);
        }
    }

    #[test]
    fn part_ids_beyond_the_mask_are_rejected() {
        assert!(pack(&triangle_input(MAX_PART_ID + 1), 3, 3, 1).is_none());
        let mut packed = pack(&triangle_input(5), 3, 3, 1).unwrap();
        packed[HEADER + RANGE_STRIDE + VERTEX_STRIDE + 19] = 32;
        assert!(check(&packed).is_none());
        packed[HEADER + RANGE_STRIDE + VERTEX_STRIDE + 19] = 255;
        assert!(check(&packed).is_none());
    }

    #[test]
    fn atlas_side_is_128_or_256_and_square() {
        for side in ATLAS_SIDES {
            let len = atlas_len(side).unwrap();
            let packed = pack(&triangle_input_with_atlas(3, len), 3, 3, 1).expect("allowed side");
            assert_eq!(word(&packed, 20), Some(side));
            assert_eq!(word(&packed, 24), Some(side));
            assert_eq!(packed.len() % 4, 0);
            assert!(packed.ends_with(&vec![0u8; len]));
            assert!(check(&packed).is_some());
        }
        // Any other tail length is not an atlas.
        for len in [64 * 64 * 4, 128 * 128 * 4 + 4, 512 * 512 * 4] {
            assert!(pack(&triangle_input_with_atlas(3, len), 3, 3, 1).is_none());
        }
        // Mixed width and height, or a side the header does not allow, fail validation.
        let mut packed = pack(&triangle_input(3), 3, 3, 1).unwrap();
        packed[24..28].copy_from_slice(&256u32.to_le_bytes());
        assert!(check(&packed).is_none());
        packed[20..24].copy_from_slice(&256u32.to_le_bytes());
        assert!(check(&packed).is_none(), "a 256 header over a 128 atlas has the wrong length");
        let mut packed = pack(&triangle_input(3), 3, 3, 1).unwrap();
        packed[20..28].copy_from_slice(&[64, 0, 0, 0, 64, 0, 0, 0]);
        assert!(check(&packed).is_none());
    }
}

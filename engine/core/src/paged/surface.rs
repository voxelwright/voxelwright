//! BMD2 color/PBR. The original BRK1 nibble and decoder stay linear. Only this
//! version stores round(15 * sqrt(r)). No floating point in the cell loop.
use crate::brickmap::{ATTR_MODE_PALETTE4, SurfaceAttr, pack_attributes};
use crate::kinds::{self, POLISHED, RUBBLE};
use crate::tree::Kind;
use std::sync::LazyLock;

pub(super) const ENDPOINT: u32 = 4;
pub(super) const BLOCK_WORDS: [usize; 5] = [0, 8, 24, 64, 6];
pub(super) const COLOR_WORDS: usize = 65536 / 4;

struct Palette {
    attrs: Box<[u32]>,
    colors: Box<[u32]>,
}

pub fn roughness(attr: u32) -> f32 {
    let r = ((attr >> 20) & 15) as f32 / 15.0;
    (r * r).max(0.045)
}

// The current game shades Kind indices. Give each palette swatch a distinct
// RGB565 code (including the 15 material defaults), so it is reversible without
// adding a Kind array to every block. Arbitrary authored RGB565 is still legal.
static PALETTE: LazyLock<Palette> = LazyLock::new(|| {
    let mut colors = vec![0; COLOR_WORDS].into_boxed_slice();
    let mut used = vec![false; 65536];
    let mut attrs = vec![0; 8192].into_boxed_slice();
    for c in 0..=255u8 {
        for m in 1..16u8 {
            let k = kinds::kind(m, c);
            let mut rgb = SurfaceAttr::from_kind(k).0 & 65535;
            if c == 0 || m == 1 {
                // The default swatches can share one another's code (all are color 0).
                if c != 0 {
                    while used[rgb as usize] {
                        rgb = (rgb + 1) & 65535;
                    }
                }
                used[rgb as usize] = true;
                colors[(rgb >> 2) as usize] |= u32::from(c) << ((rgb & 3) * 8);
            } else {
                rgb = attrs[(c as usize) * 16 + 1] & 65535;
            }
            for polish in [0, POLISHED] {
                let (v, r) = SurfaceAttr::kind_surface(k | polish);
                let code = (r.sqrt() * 15.0).round() as u32;
                attrs[index(k | polish)] = (v.0 & 0xff0f_0000) | (code << 20) | rgb;
            }
        }
    }
    Palette { attrs, colors }
});

fn index(k: Kind) -> usize {
    ((k & 15) | ((k >> 4) & 0xff0) | ((k & POLISHED) << 5)) as usize
}

pub(super) fn colors() -> &'static [u32] {
    &PALETTE.colors
}

#[inline]
pub fn surface(k: Kind) -> u32 {
    PALETTE.attrs[index(k)] | (u32::from(k & RUBBLE) << 26)
}

#[inline]
pub(super) fn kind(attr: u32) -> Kind {
    let rgb = attr & 65535;
    let color = (colors()[(rgb >> 2) as usize] >> (8 * (rgb & 3))) as u8;
    kinds::kind((attr >> 16) as u8 & 15, color) | ((attr >> 26) as Kind & RUBBLE)
}

// Integer interpolation in the quantized channels. Endpoint blocks are
// lossless for representable ramps. Never interpolate flags or material class.
fn mix565(a: u32, b: u32, t: u32) -> u32 {
    let channel =
        |shift: u32, mask: u32| ((((a >> shift) & mask) * (3 - t) + ((b >> shift) & mask) * t + 1) / 3) << shift;
    channel(11, 31) | channel(5, 63) | channel(0, 31)
}

pub(super) fn pack(vals: &[u32; 64], block: &mut [u32; 64]) -> u32 {
    let (mode, _) = pack_attributes(vals, block);
    if mode != ATTR_MODE_PALETTE4 {
        return mode;
    }
    let n = block[..4].iter().position(|&v| v == 0).unwrap_or(4);
    let common = block[0] & 0xffff_0000;
    if block[1..n].iter().any(|&v| v & 0xffff_0000 != common) {
        return mode;
    }
    let a = block[..n].iter().min().unwrap() & 65535;
    let b = block[..n].iter().max().unwrap() & 65535;
    let ramp = [a, mix565(a, b, 1), mix565(a, b, 2), b];
    let mut weights = [0; 4];
    for i in 0..n {
        let Some(t) = ramp.iter().position(|&rgb| rgb == block[i] & 65535) else { return mode };
        weights[i] = t as u32;
    }
    let mut out = [0; 6];
    out[0] = a | (b << 16);
    out[1] = common;
    for i in 0..64 {
        let shift = (i & 15) * 2;
        let p = (block[4 + i / 16] >> shift) & 3;
        out[2 + i / 16] |= weights[p as usize] << shift;
    }
    block[..6].copy_from_slice(&out);
    ENDPOINT
}

#[inline]
pub(super) fn read(mode: u32, mip: u32, block: &[u32], bit: usize) -> u32 {
    match mode {
        0 => mip,
        1 => block[((block[4 + bit / 16] >> (2 * (bit & 15))) & 3) as usize],
        2 => block[((block[16 + bit / 8] >> (4 * (bit & 7))) & 15) as usize],
        ENDPOINT => {
            let t = (block[2 + bit / 16] >> (2 * (bit & 15))) & 3;
            block[1] | mix565(block[0], block[0] >> 16, t)
        }
        _ => block[bit],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reversible_palette_and_nonlinear_roughness() {
        for c in 0..=255 {
            for m in 1..=15 {
                let k = kinds::kind(m, c) | RUBBLE;
                assert_eq!(kind(surface(k)), k);
                let old = SurfaceAttr::from_kind(k);
                let expected = SurfaceAttr::kind_surface(k).1;
                assert_eq!(old.0 >> 20 & 15, (((expected - 0.045) / 0.955) * 15.0).round() as u32);
                assert_eq!(surface(k) >> 20 & 15, (expected.sqrt() * 15.0).round() as u32);
                assert!((roughness(surface(k)) - expected).abs() < 0.067);
            }
        }
    }

    #[test]
    fn exact_endpoint_weights_and_tier_fallbacks() {
        let mut vals = [0; 64];
        let mut block = [0; 64];
        for (i, v) in vals.iter_mut().enumerate() {
            *v = 0x41d8_0000 | mix565(0, 0xffff, (i & 3) as u32);
        }
        for (index, expected) in [(0, ENDPOINT), (1, 1), (2, 2), (3, 3)] {
            match index {
                1 => {
                    for i in (1..64).step_by(4) {
                        vals[i] ^= 1 << 16;
                    }
                }
                2 => vals[0] += 1,
                3 => {
                    for (i, v) in vals.iter_mut().enumerate() {
                        *v += i as u32 * 4;
                    }
                }
                _ => {}
            }
            let mode = pack(&vals, &mut block);
            assert_eq!(mode, expected);
            for (i, &v) in vals.iter().enumerate() {
                assert_eq!(read(mode, 0, &block, i), v);
            }
        }
    }
}

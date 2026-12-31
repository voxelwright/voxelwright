//! BMD2 color/PBR (#1763, #1767). The original BRK1 nibble and decoder stay linear.
//! This version stores exact authored sRGB RGB565 (calibrated to `palette.ts` and
//! `march/materials.ts`), nonlinear `round(15 * sqrt(r))` roughness, 3-bit metallic,
//! 3-bit HDR emissive (`0..4.0`), 4-bit material class, and rubble/translucent flags.
//! Arbitrary 65,536-color authored RGB565/PBR values pass through losslessly without
//! collapsing back to the legacy 8-bit palette swatch.
use crate::brick_attr::{ATTR_MODE_PALETTE4, pack_attributes};
use crate::kinds::{self, POLISHED, RUBBLE};
use crate::tree::Kind;
use std::sync::LazyLock;

pub(super) const ENDPOINT: u32 = 4;
pub(super) const BLOCK_WORDS: [usize; 5] = [0, 8, 24, 64, 6];
const INVERSE: usize = 65536 / 4;
pub(super) const PALETTE_WORDS: usize = INVERSE + 8192;

// Exact default material sRGB triples matching `engine/page/march/materials.ts`.
const MATERIAL_SRGB: [[f32; 3]; 16] = [
    [0.0, 0.0, 0.0],                         // 0: air
    [0x6b as f32 / 255.0, 0x54 as f32 / 255.0, 0x40 as f32 / 255.0], // 1: earth (#6b5440)
    [0x7d as f32 / 255.0, 0x7a as f32 / 255.0, 0x76 as f32 / 255.0], // 2: rock (#7d7a76)
    [0x5f as f32 / 255.0, 0x8a as f32 / 255.0, 0x3c as f32 / 255.0], // 3: grass (#5f8a3c)
    [0xd9 as f32 / 255.0, 0xc7 as f32 / 255.0, 0x9a as f32 / 255.0], // 4: sand (#d9c79a)
    [0x2f as f32 / 255.0, 0x6f as f32 / 255.0, 0x86 as f32 / 255.0], // 5: water (#2f6f86)
    [0x4c as f32 / 255.0, 0x4e as f32 / 255.0, 0x54 as f32 / 255.0], // 6: asphalt (#4c4e54)
    [0xa9 as f32 / 255.0, 0xa6 as f32 / 255.0, 0x9f as f32 / 255.0], // 7: concrete (#a9a69f)
    [0xa4 as f32 / 255.0, 0x55 as f32 / 255.0, 0x3d as f32 / 255.0], // 8: brick (#a4553d)
    [0xcf as f32 / 255.0, 0xc6 as f32 / 255.0, 0xb4 as f32 / 255.0], // 9: plaster (#cfc6b4)
    [0xb9 as f32 / 255.0, 0x8a as f32 / 255.0, 0x5a as f32 / 255.0], // 10: wood (#b98a5a)
    [0x9f as f32 / 255.0, 0xc3 as f32 / 255.0, 0xd6 as f32 / 255.0], // 11: glass (#9fc3d6)
    [0x8f as f32 / 255.0, 0x95 as f32 / 255.0, 0x9c as f32 / 255.0], // 12: steel (#8f959c)
    [0x4f as f32 / 255.0, 0x8a as f32 / 255.0, 0x3a as f32 / 255.0], // 13: leaves (#4f8a3a)
    [0x4a as f32 / 255.0, 0x47 as f32 / 255.0, 0x44 as f32 / 255.0], // 14: roofing (#4a4744)
    [0xff as f32 / 255.0, 0xe2 as f32 / 255.0, 0xa8 as f32 / 255.0], // 15: lamp (#ffe2a8)
];

// Exact authored palette sRGB matching `engine/page/palette.ts`.
fn authored_srgb(mat: u8, col: u8) -> [f32; 3] {
    if col == 0 {
        return MATERIAL_SRGB[usize::from(mat & 15)];
    }
    if col < 16 {
        let v = 0.86 - (f32::from(col - 1) / 14.0) * 0.8;
        return [v, v, v * 0.99];
    }
    const TONES: [(f32, f32); 10] = [
        (0.14, 0.97), (0.26, 0.94), (0.4, 0.88), (0.55, 0.8), (0.78, 0.86),
        (0.7, 0.55), (0.6, 0.32), (0.16, 0.8), (0.26, 0.62), (0.3, 0.42),
    ];
    const HOLDS: [f32; 6] = [0.95, 0.95, 0.55, 0.55, 0.7, 0.5];
    let idx = col - 16;
    let hue = idx / 10;
    let tone = idx % 10;
    let h = f32::from(hue) / 4.0;
    let at = h.floor() as usize;
    let holds = HOLDS[at] + (HOLDS[(at + 1) % 6] - HOLDS[at]) * (h - at as f32);
    let (s, bright) = match tone {
        0 => (0.14 * holds, 0.93),
        1 => (0.26 * holds, 0.88),
        2 => (0.4 * holds, 0.8),
        7 => (0.16 * holds, 0.76),
        _ => TONES[usize::from(tone)],
    };
    let v = bright * 0.84;
    let f = |n: f32| {
        let k = (n + h) % 6.0;
        v - v * s * k.min(4.0 - k).clamp(0.0, 1.0)
    };
    [f(5.0), f(3.0), f(1.0)]
}

#[inline]
pub fn pack_rgb565(r_srgb: f32, g_srgb: f32, b_srgb: f32) -> u32 {
    let r5 = (r_srgb.clamp(0.0, 1.0) * 31.0).round() as u32;
    let g6 = (g_srgb.clamp(0.0, 1.0) * 63.0).round() as u32;
    let b5 = (b_srgb.clamp(0.0, 1.0) * 31.0).round() as u32;
    (r5 << 11) | (g6 << 5) | b5
}

#[inline]
pub fn unpack_srgb(attr: u32) -> [f32; 3] {
    [
        ((attr >> 11) & 31) as f32 / 31.0,
        ((attr >> 5) & 63) as f32 / 63.0,
        (attr & 31) as f32 / 31.0,
    ]
}

// BMD2 targets the live material finishes. The Wasm test checks these
// authoring values against march/materials.ts, including polished surfaces.
// BRK1's linear wire values are frozen.
fn finish(k: Kind) -> f32 {
    let r: f32 = match kinds::material(k) {
        kinds::WATER => 0.06,
        kinds::GLASS => 0.05,
        kinds::STEEL => 0.38,
        kinds::LAMP => 0.45,
        kinds::ASPHALT => 0.92,
        kinds::CONCRETE => 0.85,
        kinds::ROCK | kinds::BRICK | kinds::PLASTER => 0.90,
        kinds::WOOD => 0.75,
        _ => 0.95,
    };
    if k & POLISHED != 0 { r.min(0.22) } else { r }
}

fn finish_metallic(k: Kind) -> f32 {
    match kinds::material(k) {
        kinds::STEEL => {
            if k & POLISHED != 0 || (k >> 8) == 0 { 0.65 } else { 0.24 }
        }
        kinds::LAMP => 0.15,
        _ => 0.0,
    }
}

fn finish_emissive(k: Kind) -> f32 {
    // Only legacy street lamps (LAMP swatch 46) carry built-in constant emission;
    // signs (ci != 46) and legacy glass windows use night-only procedural paths unless
    // given explicit authored HDR emission via `encode_brick_attrs` (#1767).
    if kinds::material(k) == kinds::LAMP && (k >> 8) == 46 {
        if k & POLISHED != 0 { 2.8 } else { 1.0 }
    } else {
        0.0
    }
}

/// Packs an arbitrary authored 32-bit BMD2 `SurfaceAttr` using nonlinear `sqrt(r)` roughness.
#[inline]
pub fn pack_surface(
    r_srgb: f32,
    g_srgb: f32,
    b_srgb: f32,
    mat: u8,
    rough: f32,
    met: f32,
    emi: f32,
    rubble: bool,
    translucent: bool,
) -> u32 {
    let rgb = pack_rgb565(r_srgb, g_srgb, b_srgb);
    let m4 = u32::from(mat & 15);
    let r4 = (rough.clamp(0.0, 1.0).sqrt() * 15.0).round() as u32;
    let met3 = (met.clamp(0.0, 1.0) * 7.0).round() as u32;
    let emi3 = ((emi / 4.0).clamp(0.0, 1.0) * 7.0).round() as u32;
    rgb | (m4 << 16)
        | (r4 << 20)
        | (met3 << 24)
        | (emi3 << 27)
        | (u32::from(rubble) << 30)
        | (u32::from(translucent) << 31)
}

#[inline]
pub fn material(attr: u32) -> u8 {
    ((attr >> 16) & 15) as u8
}

/// (All glass is alike in both: a coat keeps which way its wall looks there, `scratch::coat`.)
#[inline]
pub fn roughness(attr: u32) -> f32 {
    if material(attr) == kinds::GLASS {
        return 0.045;
    }
    let r = ((attr >> 20) & 15) as f32 / 15.0;
    (r * r).max(0.045)
}

#[inline]
pub fn metallic(attr: u32) -> f32 {
    if material(attr) == kinds::GLASS {
        return 0.0;
    }
    ((attr >> 24) & 7) as f32 / 7.0
}

#[inline]
pub fn emissive(attr: u32) -> f32 {
    (((attr >> 27) & 7) as f32 / 7.0) * 4.0
}

// Give each authored palette swatch a distinct RGB565 code (matching `palette.ts` and
// `march/materials.ts` to within 1 RGB565 step), so legacy `Kind` indices remain reversible
// while Pass 2 deferred shading unpacks RGB565/PBR directly. Arbitrary 65K RGB565 is also legal.
static PALETTE: LazyLock<Box<[u32]>> = LazyLock::new(|| {
    let mut words = vec![0; PALETTE_WORDS].into_boxed_slice();
    let (colors, attrs) = words.split_at_mut(INVERSE);
    let mut used = vec![false; 65536];
    for c in 0..=255u8 {
        for m in 1..16u8 {
            let k = kinds::kind(m, c);
            let [r, g, b] = authored_srgb(m, c);
            let mut rgb = pack_rgb565(r, g, b);
            if c == 0 || m == 1 {
                // The default swatches can share one another's code (all are color 0).
                if c != 0 && used[rgb as usize] {
                    // Nearest-free 3D RGB565 neighborhood search (minimizing sRGB error)
                    // instead of linear +1 blue drift, keeping every swatch <= 1 RGB565 step.
                    let r0 = ((rgb >> 11) & 31) as i32;
                    let g0 = ((rgb >> 5) & 63) as i32;
                    let b0 = (rgb & 31) as i32;
                    let mut best = rgb;
                    let mut best_err = f32::INFINITY;
                    'ring: for rad in 1..=3i32 {
                        for dr in -rad..=rad {
                            let rr = r0 + dr;
                            if !(0..=31).contains(&rr) {
                                continue;
                            }
                            for dg in -rad..=rad {
                                let gg = g0 + dg;
                                if !(0..=63).contains(&gg) {
                                    continue;
                                }
                                for db in -rad..=rad {
                                    if dr.abs().max(dg.abs()).max(db.abs()) != rad {
                                        continue;
                                    }
                                    let bb = b0 + db;
                                    if !(0..=31).contains(&bb) {
                                        continue;
                                    }
                                    let cand = ((rr as u32) << 11) | ((gg as u32) << 5) | (bb as u32);
                                    if used[cand as usize] {
                                        continue;
                                    }
                                    let [cr, cg, cb] = unpack_srgb(cand);
                                    let err = (cr - r) * (cr - r) + (cg - g) * (cg - g) + (cb - b) * (cb - b);
                                    if err < best_err {
                                        best_err = err;
                                        best = cand;
                                    }
                                }
                            }
                        }
                        if best_err.is_finite() {
                            break 'ring;
                        }
                    }
                    rgb = best;
                }
                used[rgb as usize] = true;
                colors[(rgb >> 2) as usize] |= u32::from(c) << ((rgb & 3) * 8);
            } else {
                rgb = attrs[(c as usize) * 16 + 1] & 65535;
            }
            let trans = matches!(m, kinds::GLASS | kinds::WATER);
            for polish in [0, POLISHED] {
                let kp = k | polish;
                let rough_code = (finish(kp).sqrt() * 15.0).round() as u32;
                let met_code = (finish_metallic(kp).clamp(0.0, 1.0) * 7.0).round() as u32;
                let emi_code = ((finish_emissive(kp) / 4.0).clamp(0.0, 1.0) * 7.0).round() as u32;
                attrs[index(kp)] = rgb
                    | (u32::from(m & 15) << 16)
                    | (rough_code << 20)
                    | (met_code << 24)
                    | (emi_code << 27)
                    | (u32::from(trans) << 31);
            }
        }
    }
    words
});

fn index(k: Kind) -> usize {
    ((k & 15) | ((k >> 4) & 0xff0) | ((k & POLISHED) << 5)) as usize
}

pub(super) fn palette() -> &'static [u32] {
    &PALETTE
}

#[inline]
pub fn surface(k: Kind) -> u32 {
    PALETTE[INVERSE + index(k)] | (u32::from(k & RUBBLE) << 26)
}

#[inline]
pub(super) fn kind(attr: u32) -> Kind {
    let rgb = attr & 65535;
    let color = (PALETTE[(rgb >> 2) as usize] >> (8 * (rgb & 3))) as u8;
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
    let (mut a, mut b) = (65535, 0);
    for &v in &block[..n] {
        if v & 0xffff_0000 != common {
            return mode;
        }
        (a, b) = (a.min(v & 65535), b.max(v & 65535));
    }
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
                let expected = finish(k);
                assert_eq!(surface(k) >> 20 & 15, (expected.sqrt() * 15.0).round() as u32);
                assert!((roughness(surface(k)) - expected).abs() < 0.067);
            }
            if c != 0 {
                let [r, g, b] = authored_srgb(1, c);
                let ideal = pack_rgb565(r, g, b);
                let got = surface(kinds::kind(1, c)) & 65535;
                let dr = (((got >> 11) & 31) as i32 - ((ideal >> 11) & 31) as i32).abs();
                let dg = (((got >> 5) & 63) as i32 - ((ideal >> 5) & 63) as i32).abs();
                let db = ((got & 31) as i32 - (ideal & 31) as i32).abs();
                assert!(
                    dr <= 1 && dg <= 1 && db <= 1,
                    "swatch {c} drifted beyond 1 RGB565 step: ideal={ideal:#x} got={got:#x} (dr={dr}, dg={dg}, db={db})"
                );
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

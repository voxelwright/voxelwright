//! Numbers that are the same on every machine: whole-number hashes, fast deterministic hash maps
//! (no SipHash overhead in Wasm), and smooth noise built on them with nothing but adds and
//! multiplies (no sine, whose last digit differs between machines).

use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};

/// Fast zero-dependency deterministic hasher for internal integer/coordinate keys (#1499).
/// Not DoS-resistant; used only for internal cell, sector, body, and contact maps.
#[derive(Default, Clone, Copy)]
pub struct FastMix(u64);

impl Hasher for FastMix {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }

    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = (self.0 ^ b as u64).wrapping_mul(0x100_0000_01b3);
        }
    }

    #[inline]
    fn write_i32(&mut self, v: i32) {
        self.0 = (self.0.rotate_left(23) ^ v as u32 as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }

    #[inline]
    fn write_u32(&mut self, v: u32) {
        self.0 = (self.0.rotate_left(23) ^ v as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }

    #[inline]
    fn write_u64(&mut self, v: u64) {
        self.0 = (self.0.rotate_left(29) ^ v).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }
}

pub type FastMap<K, V> = HashMap<K, V, BuildHasherDefault<FastMix>>;
pub type FastSet<K> = HashSet<K, BuildHasherDefault<FastMix>>;

#[inline]
pub fn hash(x: i32, z: i32, seed: u32) -> u32 {
    let mut h = (x as u32).wrapping_mul(73856093) ^ (z as u32).wrapping_mul(83492791) ^ seed.wrapping_mul(2654435761);
    h = (h ^ (h >> 15)).wrapping_mul(0x2c1b3c6d);
    h = (h ^ (h >> 12)).wrapping_mul(0x297a2d39);
    h ^ (h >> 15)
}

#[inline]
pub fn hash3(x: i32, y: i32, z: i32, seed: u32) -> u32 {
    hash(x ^ y.wrapping_mul(19349663), z, seed ^ (y as u32).rotate_left(13))
}

/// 0 up to but not 1.
#[inline]
pub fn unit(x: i32, z: i32, seed: u32) -> f32 {
    (hash(x, z, seed) >> 8) as f32 / 16777216.0
}

/// A whole number from `lo` up to but not `hi`.
#[inline]
pub fn pick(x: i32, z: i32, seed: u32, lo: i32, hi: i32) -> i32 {
    lo + (hash(x, z, seed) % (hi - lo).max(1) as u32) as i32
}

/// Smooth noise from 0 to 1 whose lumps are `period` cells across.
pub fn noise(x: i32, z: i32, period: i32, seed: u32) -> f32 {
    let (cx, cz) = (x.div_euclid(period), z.div_euclid(period));
    let (fx, fz) = (x.rem_euclid(period) as f32 / period as f32, z.rem_euclid(period) as f32 / period as f32);
    let (ux, uz) = (fx * fx * (3.0 - 2.0 * fx), fz * fz * (3.0 - 2.0 * fz));
    let a = unit(cx, cz, seed);
    let b = unit(cx + 1, cz, seed);
    let c = unit(cx, cz + 1, seed);
    let d = unit(cx + 1, cz + 1, seed);
    let top = a + (b - a) * ux;
    let bottom = c + (d - c) * ux;
    top + (bottom - top) * uz
}

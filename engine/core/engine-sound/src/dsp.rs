//! Small filters, noise and delay lines.
use std::f64::consts::PI;

/// A one-pole low-pass's coefficient for a cut-off of `hz`.
pub fn pole(hz: f64, sr: f64) -> f64 {
    1.0 - (-2.0 * PI * hz / sr).exp()
}

pub struct Rng(u32);
impl Rng {
    pub fn new(seed: u32) -> Self {
        Rng(if seed == 0 { 0x9E37_79B9 } else { seed })
    }
    /// 0 to 1.
    pub fn uni(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        f64::from(self.0) * (1.0 / 4_294_967_296.0)
    }
    /// -1 to 1.
    pub fn bi(&mut self) -> f64 {
        self.uni() * 2.0 - 1.0
    }
    pub fn gauss(&mut self) -> f64 {
        (self.uni() + self.uni() + self.uni() + self.uni() - 2.0) * 1.732
    }
}

/// A 6 dB an octave low-pass, or the high-pass left when it is taken away.
#[derive(Clone, Copy, Default)]
pub struct OnePole {
    a: f64,
    z: f64,
}
impl OnePole {
    pub fn new(hz: f64, sr: f64) -> Self {
        OnePole { a: pole(hz, sr), z: 0.0 }
    }
    pub fn lp(&mut self, x: f64) -> f64 {
        self.z += self.a * (x - self.z);
        self.z
    }
    pub fn hp(&mut self, x: f64) -> f64 {
        x - self.lp(x)
    }
}

#[derive(Clone, Copy, Default)]
pub struct Band {
    b0: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}
impl Band {
    pub fn new(hz: f64, q: f64, sr: f64) -> Self {
        let w = 2.0 * PI * hz / sr;
        let al = w.sin() / (2.0 * q);
        let a0 = 1.0 + al;
        Band { b0: al / a0, a1: -2.0 * w.cos() / a0, a2: (1.0 - al) / a0, z1: 0.0, z2: 0.0 }
    }
    pub fn run(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.z2 - self.a1 * y;
        self.z2 = -self.b0 * x - self.a2 * y;
        y
    }
}

pub struct Delay {
    buf: Vec<f32>,
    mask: usize,
    w: usize,
}
impl Delay {
    pub fn new(most: f64) -> Self {
        let n = (most as usize + 8).next_power_of_two().max(16);
        Delay { buf: vec![0.0; n], mask: n - 1, w: 0 }
    }
    pub fn write(&mut self, x: f64) {
        self.buf[self.w & self.mask] = x as f32;
        self.w = self.w.wrapping_add(1);
    }
    /// The sample written `d` (1 or more) samples ago, between two by a straight line.
    pub fn read(&self, d: f64) -> f64 {
        let i = d as usize;
        let f = d - i as f64;
        let at = |k: usize| f64::from(self.buf[self.w.wrapping_sub(k) & self.mask]);
        at(i) * (1.0 - f) + at(i + 1) * f
    }
}

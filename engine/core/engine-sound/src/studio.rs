//! From the simulation to the speakers: half the rate, a little ground and space, and a recorder's level control,
//! which keeps an idle audible and a full throttle from clipping.
use crate::dsp::{Delay, OnePole};
use crate::sim::Engine;
use std::f64::consts::PI;

const TAPS: usize = 47;
/// Late echoes' lengths, seconds.
const SPACE: [f64; 4] = [0.0297, 0.0371, 0.0411, 0.0437];

pub struct Studio {
    /// Simulated steps for each sample heard.
    over: usize,
    fir: [f64; TAPS],
    /// Left, right: the last `TAPS` steps, written twice so a run of them is always in one piece.
    past: [[f64; TAPS * 2]; 2],
    pos: usize,
    ground: [Delay; 2],
    ground_at: [f64; 2],
    space: [Delay; 4],
    space_at: [f64; 4],
    dull: [OnePole; 4],
    dc: [OnePole; 2],
    env: f64,
    gain: f64,
    k: f64,
    /// The level asked for, and where it has got to.
    pub level: f64,
    now: f64,
}

impl Studio {
    /// `rate` is the speakers'. The engine is simulated at 88 kHz or more.
    pub fn new(rate: f64) -> Self {
        let mut fir = [0.0; TAPS];
        for (i, h) in fir.iter_mut().enumerate() {
            let x = i as f64 - (TAPS - 1) as f64 / 2.0;
            let w = i as f64 / (TAPS - 1) as f64;
            let sinc = if x == 0.0 { 0.46 } else { (PI * 0.46 * x).sin() / (PI * x) };
            *h = sinc * (0.42 - 0.5 * (2.0 * PI * w).cos() + 0.08 * (4.0 * PI * w).cos());
        }
        let sum: f64 = fir.iter().sum();
        fir.iter_mut().for_each(|h| *h /= sum);
        Studio {
            over: Self::over(rate),
            fir,
            past: [[0.0; TAPS * 2]; 2],
            pos: 0,
            ground: [Delay::new(400.0 * rate / 48e3), Delay::new(400.0 * rate / 48e3)],
            ground_at: [173.0 * rate / 48e3, 191.0 * rate / 48e3],
            space: SPACE.map(|s| Delay::new(s * rate)),
            space_at: SPACE.map(|s| s * rate),
            dull: [OnePole::new(2600.0, rate); 4],
            dc: [OnePole::new(30.0, rate); 2],
            env: 0.0,
            gain: 0.3,
            k: 48e3 / rate,
            level: 0.0,
            now: 0.0,
        }
    }

    pub fn over(rate: f64) -> usize {
        if rate < 88e3 { 2 } else { 1 }
    }

    /// Whether there is anything to hear.
    pub fn quiet(&self) -> bool {
        self.level <= 0.0 && self.now < 1e-4
    }

    pub fn sample(&mut self, e: &mut Engine) -> [f64; 2] {
        for _ in 0..self.over {
            let h = e.step();
            let rest = 0.55 * h.intake + 0.8 * h.mech;
            for c in 0..2 {
                self.past[c][self.pos] = h.ex[c] + rest;
                self.past[c][self.pos + TAPS] = h.ex[c] + rest;
            }
            self.pos = (self.pos + 1) % TAPS;
        }
        let mut s: [f64; 2] = std::array::from_fn(|c| {
            if self.over == 1 {
                return self.past[c][self.pos + TAPS - 1];
            }
            self.fir.iter().zip(&self.past[c][self.pos..self.pos + TAPS]).map(|(h, x)| h * x).sum()
        });
        for ((x, ground), at) in s.iter_mut().zip(&mut self.ground).zip(self.ground_at) {
            ground.write(*x);
            *x += 0.30 * ground.read(at);
        }
        let f: [f64; 4] = std::array::from_fn(|i| self.dull[i].lp(self.space[i].read(self.space_at[i])) * 0.80);
        let half = 0.5 * f.iter().sum::<f64>();
        for i in 0..4 {
            self.space[i].write(s[i % 2] * 0.5 + f[i] - half);
        }
        const WET: f64 = 0.16 * 1.4;
        s[0] = self.dc[0].hp(s[0] + WET * (f[0] + f[2] - f[3]));
        s[1] = self.dc[1].hp(s[1] + WET * (f[1] + f[3] - f[2]));

        let pk = 0.5 * (s[0] * s[0] + s[1] * s[1]);
        self.env += if pk > self.env { 0.0009 } else { 0.00010 } * self.k * (pk - self.env);
        let want = ((self.env.sqrt() + 1e-4) / 0.9).powf(-0.55) * 0.24;
        self.gain += 0.002 * self.k * (want.min(1.6) - self.gain);
        self.now += 0.0006 * self.k * (self.level - self.now);
        s.map(|x| limit(x * self.gain) * self.now)
    }
}

/// Clean to 0.6, then rounded off under 1.
fn limit(x: f64) -> f64 {
    let a = x.abs();
    if a <= 0.6 { x } else { (0.6 + 0.38 * ((a - 0.6) / 0.38).tanh()).copysign(x) }
}

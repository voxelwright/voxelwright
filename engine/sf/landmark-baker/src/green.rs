//! Leaves and boughs, which no plain shape tells well: clumps with ragged edges, painted into a sparse brick volume that
//! stands in the same landmark as its exact shapes (what the shapes leave empty the volume fills).

use std::collections::HashMap;

use village_core::kinds::*;
use village_core::landmarks::LandmarkVolume;
use village_core::tree::Kind;

/// A clump of leaves: its middle, how far it reaches along, up and across, and what it is of.
struct Clump {
    at: [f32; 3],
    reach: [f32; 3],
    kinds: [Kind; 3],
}

/// A bough: from, to, and how thick at each end.
struct Bough {
    from: [f32; 3],
    to: [f32; 3],
    thick: [f32; 2],
    kind: Kind,
}

#[derive(Default)]
pub struct Green {
    clumps: Vec<Clump>,
    boughs: Vec<Bough>,
    /// A place's own number, so that no two trees are alike and every bake is.
    seed: u32,
}

pub const BARK: Kind = kind(WOOD, colour(2, 9));

pub fn noise(x: i32, y: i32, z: i32, seed: u32) -> f32 {
    let mut h = (x as u32).wrapping_mul(73_856_093) ^ (y as u32).wrapping_mul(19_349_663) ^ (z as u32).wrapping_mul(83_492_791) ^ seed.wrapping_mul(2_654_435_761);
    h = (h ^ (h >> 15)).wrapping_mul(0x2c1b_3c6d);
    h = (h ^ (h >> 12)).wrapping_mul(0x297a_2d39);
    ((h ^ (h >> 15)) >> 8) as f32 / 16_777_216.0
}

pub fn leaves(hue: u8, tones: [u8; 3]) -> [Kind; 3] {
    tones.map(|t| kind(LEAVES, colour(hue, t)))
}

impl Green {
    /// The next number between 0 and 1.
    pub fn next(&mut self) -> f32 {
        self.seed = self.seed.wrapping_add(1);
        noise(self.seed as i32, 7, 3, 11)
    }

    /// The next one between two.
    pub fn between(&mut self, from: f32, to: f32) -> f32 {
        from + (to - from) * self.next()
    }

    pub fn clump(&mut self, at: [f32; 3], reach: [f32; 3], kinds: [Kind; 3]) {
        self.clumps.push(Clump { at, reach, kinds });
    }

    /// An olive: a short leaning trunk that forks, and a wide loose crown in several clumps.
    pub fn olive(&mut self, at: [f32; 3], high: f32) {
        let silver = [kind(LEAVES, colour(8, 8)), kind(LEAVES, colour(9, 8)), kind(LEAVES, colour(8, 9))];
        let lean = [self.between(-0.4, 0.4), self.between(-0.4, 0.4)];
        let fork = [at[0] + lean[0], at[1] + high * 0.36, at[2] + lean[1]];
        self.boughs.push(Bough { from: at, to: fork, thick: [0.24, 0.17], kind: BARK });
        let turn = self.between(0.0, 6.28);
        for i in 0..5 {
            let (sin, cos) = (turn + i as f32 * 1.257 + self.between(-0.3, 0.3)).sin_cos();
            let out = high * self.between(0.2, 0.3);
            let head = [fork[0] + cos * out, at[1] + high * self.between(0.6, 0.78), fork[2] + sin * out];
            self.boughs.push(Bough { from: fork, to: head, thick: [0.12, 0.07], kind: BARK });
            let r = high * self.between(0.19, 0.25);
            self.clump(head, [r, r * 0.8, r], silver);
        }
        let r = high * 0.24;
        self.clump([fork[0], at[1] + high * 0.84, fork[2]], [r, r * 0.75, r], silver);
    }

    /// An umbrella pine: a tall bare trunk that leans a little from the wind off the bay, and a flat crown.
    pub fn pine(&mut self, at: [f32; 3], high: f32) {
        let green = leaves(8, [6, 5, 5]);
        let lean = [self.between(0.3, 1.1), self.between(-0.4, 0.4)];
        let head = [at[0] + lean[0], at[1] + high * 0.74, at[2] + lean[1]];
        self.boughs.push(Bough { from: at, to: head, thick: [0.3, 0.17], kind: BARK });
        let turn = self.between(0.0, 6.28);
        for i in 0..6 {
            let (sin, cos) = (turn + i as f32 * 1.047 + self.between(-0.25, 0.25)).sin_cos();
            let out = high * self.between(0.2, 0.29);
            let end = [head[0] + cos * out, at[1] + high * self.between(0.82, 0.9), head[2] + sin * out];
            self.boughs.push(Bough { from: head, to: end, thick: [0.13, 0.07], kind: BARK });
            let r = high * self.between(0.15, 0.2);
            self.clump(end, [r, r * 0.55, r], green);
        }
        let r = high * 0.21;
        self.clump([head[0], at[1] + high * 0.93, head[2]], [r, r * 0.5, r], green);
    }

    /// All of it `by` metres further along.
    pub fn moved(mut self, by: f32) -> Self {
        for c in &mut self.clumps {
            c.at[0] += by;
        }
        for b in &mut self.boughs {
            b.from[0] += by;
            b.to[0] += by;
        }
        self
    }

    /// A cypress: one dark flame.
    pub fn cypress(&mut self, at: [f32; 3], high: f32) {
        let dark = leaves(9, [6, 6, 5]);
        self.boughs.push(Bough { from: at, to: [at[0], at[1] + 1.0, at[2]], thick: [0.16, 0.14], kind: BARK });
        let wide = high * 0.095;
        for (t, w) in [(0.2, 0.86), (0.38, 1.0), (0.56, 0.86), (0.73, 0.62), (0.88, 0.36)] {
            self.clump([at[0], at[1] + high * t, at[2]], [wide * w, high * 0.16, wide * w], dark);
        }
    }

    /// Low planting along an edge: clumps of a few greens and now and then a flower's colour.
    pub fn bed(&mut self, from: [f32; 3], to: [f32; 3], high: f32) {
        let long = (0..3).map(|i| (to[i] - from[i]).powi(2)).sum::<f32>().sqrt();
        let count = (long / (high * 1.5)).ceil().max(1.0) as usize;
        for i in 0..count {
            let t = (i as f32 + self.between(0.2, 0.8)) / count as f32;
            let at = [0, 1, 2].map(|k| from[k] + (to[k] - from[k]) * t);
            let r = high * self.between(0.6, 1.05);
            let kinds = match (self.next() * 9.0) as u32 {
                0 => leaves(22, [2, 3, 2]),
                1 => leaves(16, [1, 2, 8]),
                2 | 3 => leaves(5, [8, 3, 8]),
                4 | 5 => leaves(9, [5, 6, 8]),
                _ => leaves(7, [3, 5, 8]),
            };
            self.clump([at[0], at[1] + r * 0.3, at[2]], [r * 1.15, r, r * 1.15], kinds);
        }
    }

    pub fn bough(&mut self, from: [f32; 3], to: [f32; 3], thick: [f32; 2], kind: Kind) {
        self.boughs.push(Bough { from, to, thick, kind });
    }

    /// What hangs over a slab's edge: long thin tails of leaf, some in flower.
    pub fn trail(&mut self, from: [f32; 3], to: [f32; 3], drop: f32) {
        let long = (to[0] - from[0]).hypot(to[2] - from[2]);
        let count = (long / 0.7).ceil().max(1.0) as usize;
        for i in 0..count {
            let t = (i as f32 + self.next()) / count as f32;
            let down = drop * self.between(0.25, 1.0);
            let kinds = if self.next() < 0.3 { leaves(22, [2, 3, 3]) } else { leaves(8, [5, 3, 8]) };
            let at = [from[0] + (to[0] - from[0]) * t, from[1] - down * 0.4, from[2] + (to[2] - from[2]) * t];
            let wide = [self.between(0.35, 0.6), self.between(0.35, 0.6)];
            self.clump(at, [wide[0], down * 0.6 + 0.2, wide[1]], kinds);
        }
    }

    /// It all in cells of 10, 20 and 40 cm; coarser ones are asked of the last.
    pub fn volumes(&self) -> [LandmarkVolume; 3] {
        [1, 2, 4].map(|step| self.volume(step))
    }

    /// The bricks of it all in cells of `step_dm`.
    fn volume(&self, step_dm: u16) -> LandmarkVolume {
        let s = f32::from(step_dm) * 0.1;
        let mut bricks: HashMap<[i32; 3], [Kind; 64]> = HashMap::new();
        let mut put = |c: [i32; 3], k: Kind| {
            bricks.entry(c.map(|v| v.div_euclid(4))).or_insert([0; 64])[(c[0].rem_euclid(4) + 4 * c[2].rem_euclid(4) + 16 * c[1].rem_euclid(4)) as usize] = k;
        };
        let cells = |low: f32, high: f32| (low / s).floor() as i32..=(high / s).ceil() as i32;
        let mid = |c: i32| (c as f32 + 0.5) * s;
        // Clumps' edges are told in 20 cm and their leaves in 10 cm whatever the cells are, so that coarse ones show the same
        // crown; and each 40 cm of it is of one colour, which also packs to almost nothing.
        let grain = |v: f32, by: f32| (v / by).floor() as i32;
        for c in &self.clumps {
            for y in cells(c.at[1] - c.reach[1], c.at[1] + c.reach[1]) {
                for w in cells(c.at[2] - c.reach[2], c.at[2] + c.reach[2]) {
                    for u in cells(c.at[0] - c.reach[0], c.at[0] + c.reach[0]) {
                        let p = [mid(u), mid(y), mid(w)];
                        let off = (0..3).map(|i| ((p[i] - c.at[i]) / c.reach[i]).powi(2)).sum::<f32>().sqrt();
                        let at = |by: f32, seed: u32| noise(grain(p[0], by), grain(p[1], by), grain(p[2], by), seed);
                        if off < 1.0 - at(0.4, 5) * 0.22 - at(0.2, 6) * 0.2 - at(0.1, 7) * 0.24 {
                            // Lit from over: the light leaf on top, the dark one under.
                            let up = (grain(p[1], 0.4) as f32 * 0.4 + 0.2 - c.at[1]) / c.reach[1];
                            let shade = at(0.4, 9) - up * 0.5;
                            put([u, y, w], c.kinds[if shade < 0.25 { 0 } else if shade < 0.7 { 1 } else { 2 }]);
                        }
                    }
                }
            }
        }
        for b in &self.boughs {
            let thick = b.thick[0].max(b.thick[1]).max(s * 0.55);
            let span = |i: usize| cells(b.from[i].min(b.to[i]) - thick, b.from[i].max(b.to[i]) + thick);
            let d = [0, 1, 2].map(|i| b.to[i] - b.from[i]);
            let long = d.iter().map(|v| v * v).sum::<f32>();
            for y in span(1) {
                for w in span(2) {
                    for u in span(0) {
                        let p = [mid(u), mid(y), mid(w)];
                        let t = ((0..3).map(|i| (p[i] - b.from[i]) * d[i]).sum::<f32>() / long).clamp(0.0, 1.0);
                        let off = (0..3).map(|i| (p[i] - b.from[i] - d[i] * t).powi(2)).sum::<f32>().sqrt();
                        if off <= (b.thick[0] + (b.thick[1] - b.thick[0]) * t).max(s * 0.55) {
                            put([u, y, w], b.kind);
                        }
                    }
                }
            }
        }
        LandmarkVolume::from_bricks(step_dm, bricks)
    }
}

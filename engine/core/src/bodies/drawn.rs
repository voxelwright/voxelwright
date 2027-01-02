//! The street's own cars, as somebody thrown at them meets them (#1405).
//!
//! The solver steps only the cars somebody drives, struck or stopped (`Body`). The rest of the traffic and what stands
//! parked is drawn: the page moves it (kits/open-world/street), and nothing in here knew of it, so somebody run down
//! went through the next car along. With each step the page tells where the drawn cars near a ragdoll or near a body on
//! foot are (`set_drawn_cars`). Those are as solid to its bones as a simulated car is, and hold up its feet
//! (`living/decks.rs`, #2498). Nothing they meet moves them.
use super::*;

/// How many words tell of a drawn car before its rows: where its middle stands on the road (the world's cells), its turn
/// (a quaternion), its speed (cells a second), how fast it turns about the vertical (radians a second, clockwise from
/// above as a heading goes) and how many rows follow. A row is one cell of its height, from the road
/// up: the rectangle round what is solid at that height, as `hull.rs` takes it (least and most x, least and most z, in
/// its own axes from its middle). One with nothing solid in it has its most under its least.
pub(crate) const DRAWN_HEAD: usize = 12;
pub(crate) const DRAWN_ROW: usize = 4;
/// The most cars told at once, and the most rows of one (a double-decker is under 50).
const DRAWN_MOST: usize = 32;
const DRAWN_ROWS_MOST: usize = 96;
/// How long what was told is gone by when nothing more is (seconds of the solver's own time): several frames of a slow
/// page. A car is moved on at its speed until then, and after it nobody is stopped by a car that may be elsewhere.
const DRAWN_KEPT: f32 = 0.25;
/// How far the size told of a drawn car may be from that of the same car in the solver (cells a side): an outline ends at
/// its outermost cells, and the solver counts the empty ones round them too.
const DRAWN_LIKE: f32 = 3.0;

pub(super) struct DrawnCar {
    /// Where its middle stands on the road: in the world's cells, as it was told, and counted from the origin for the
    /// step being taken.
    at: V,
    pub(super) here: V,
    rot: Q,
    pub(super) vel: V,
    turning: f32,
    rows: std::ops::Range<usize>,
    /// How long, high and wide it is, along its own axes.
    size: V,
    /// The box round it, along the world's axes, from its middle.
    mid: V,
    half: V,
}

#[derive(Default)]
pub(super) struct DrawnCars {
    cars: Vec<DrawnCar>,
    rows: Vec<[f32; DRAWN_ROW]>,
    /// How long ago they were told (seconds), none until the first step after it.
    age: Option<f32>,
}

impl DrawnCar {
    /// Whether a box may be within `reach` cells of it.
    #[inline]
    pub(super) fn near(&self, lo: V, hi: V, reach: f32) -> bool {
        (0..3).all(|k| {
            let mid = self.here[k] + self.mid[k];
            mid - self.half[k] <= hi[k] + reach && mid + self.half[k] >= lo[k] - reach
        })
    }
}

impl DrawnCars {
    pub(super) fn clear(&mut self) {
        self.cars.clear();
        self.rows.clear();
        self.age = None;
    }

    #[cfg(test)]
    pub(super) fn count(&self) -> usize {
        self.cars.len()
    }

    #[inline]
    pub(super) fn is_empty(&self) -> bool {
        self.cars.is_empty()
    }

    #[inline]
    pub(super) fn car(&self, k: usize) -> &DrawnCar {
        &self.cars[k]
    }

    /// Whether a box may be in the car `k`, if that is still told of.
    pub(super) fn may_meet(&self, k: usize, lo: V, hi: V) -> bool {
        self.cars.get(k).is_some_and(|car| car.near(lo, hi, 0.0))
    }

    /// The drawn cars told of now, in place of all those told before. Words that are not cars leave none.
    fn tell(&mut self, words: &[f32]) -> Option<usize> {
        self.clear();
        let told = self.read(words);
        if told.is_none() {
            self.clear();
        }
        told
    }

    fn read(&mut self, words: &[f32]) -> Option<usize> {
        let mut rest = words;
        while !rest.is_empty() {
            let (head, after) = rest.split_at_checked(DRAWN_HEAD)?;
            let count = head[DRAWN_HEAD - 1];
            if self.cars.len() == DRAWN_MOST || !head.iter().all(|w| w.is_finite()) || !(1.0..=DRAWN_ROWS_MOST as f32).contains(&count) {
                return None;
            }
            let (rows, after) = after.split_at_checked(count as usize * DRAWN_ROW)?;
            let turned = (head[3..7].iter().map(|v| v * v).sum::<f32>()).sqrt();
            if !(0.5..2.0).contains(&turned) {
                return None;
            }
            let rot: Q = [head[3] / turned, head[4] / turned, head[5] / turned, head[6] / turned];
            let first = self.rows.len();
            let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
            for (y, row) in rows.as_chunks::<DRAWN_ROW>().0.iter().enumerate() {
                if !row.iter().all(|w| w.is_finite()) {
                    return None;
                }
                self.rows.push(*row);
                let &[x0, x1, z0, z1] = row;
                if x1 > x0 && z1 > z0 {
                    lo = [lo[0].min(x0), lo[1].min(y as f32), lo[2].min(z0)];
                    hi = [hi[0].max(x1), hi[1].max(y as f32 + 1.0), hi[2].max(z1)];
                }
            }
            rest = after;
            if lo[0] > hi[0] {
                continue;
            }
            let (mid, half) = (scale(add(lo, hi), 0.5), scale(sub(hi, lo), 0.5));
            let axes = [turn(rot, [half[0], 0.0, 0.0]), turn(rot, [0.0, half[1], 0.0]), turn(rot, [0.0, 0.0, half[2]])];
            let at = [head[0], head[1], head[2]];
            self.cars.push(DrawnCar {
                at,
                here: at,
                rot,
                vel: [head[7], head[8], head[9]],
                turning: head[10],
                rows: first..self.rows.len(),
                size: [hi[0] - lo[0], rows.len() as f32 / DRAWN_ROW as f32, hi[2] - lo[2]],
                mid: turn(rot, mid),
                half: [0, 1, 2].map(|k| axes.iter().map(|a| a[k].abs()).sum()),
            });
        }
        Some(self.cars.len())
    }

    /// Moves them on for a step of `dt`: where they were told is where they are in the first step after it.
    pub(super) fn step(&mut self, dt: f32, origin: Origin) {
        let age = self.age.map_or(0.0, |age| age + dt);
        if age > DRAWN_KEPT {
            self.clear();
            return;
        }
        for car in &mut self.cars {
            if self.age.is_some() {
                car.at = add(car.at, scale(car.vel, dt));
            }
            car.here = origin.heard(car.at);
        }
        self.age = Some(age);
    }

    /// Those that are not in here already: a car comes to life (traffic-wake.ts) where it was drawn, and for a step or
    /// two the page may still tell of the drawn one. Both at once would strike twice, so the simulated one is it. Any
    /// other car whose middle is in a drawn one, run deep into the end of a bus, takes nothing away from it.
    pub(super) fn alone(&self, simulated: impl Fn(&dyn Fn(&Body) -> bool) -> bool, out: &mut Vec<usize>) {
        out.clear();
        out.extend((0..self.cars.len()).filter(|&k| {
            !simulated(&|b| (0..3).all(|i| (b.orig_size[i] as f32 - self.cars[k].size[i]).abs() <= DRAWN_LIKE) && self.holds(k, b.pos))
        }));
    }

    /// Whether a place, counted from the origin, is in it: at its own height, within the rectangle of that height.
    #[inline]
    pub(super) fn holds(&self, k: usize, p: V) -> bool {
        let car = &self.cars[k];
        let [x, y, z] = back(car.rot, sub(p, car.here));
        if y < 0.0 {
            return false;
        }
        self.rows[car.rows.clone()].get(y as usize).is_some_and(|&[x0, x1, z0, z1]| x >= x0 && x < x1 && z >= z0 && z < z1)
    }

    /// How far under a place, counted from the origin, the top of the car is there (straight down: below 0 where the place
    /// is in it), and how fast that top goes. None where no part of the car is under or round the place.
    pub(super) fn top_under(&self, k: usize, p: V) -> Option<(f32, V)> {
        let car = &self.cars[k];
        let from = sub(p, car.here);
        let [x, y, z] = back(car.rot, from);
        let up = turn(car.rot, [0.0, 1.0, 0.0])[1];
        if up < 0.5 {
            return None;
        }
        let top = self.rows[car.rows.clone()].iter().rposition(|&[x0, x1, z0, z1]| x >= x0 && x < x1 && z >= z0 && z < z1)?;
        // (A heading goes clockwise from above, from x to z.)
        Some(((y - top as f32 - 1.0) / up, add(car.vel, [-from[2] * car.turning, 0.0, from[0] * car.turning])))
    }

    /// How a body `wide` round that stands upright from `foot` (counted from the origin) to `tall` over it is in the side
    /// of the car: the level way out, how far that is, and how fast the car goes there. None where it is clear of it.
    pub(super) fn side_at(&self, k: usize, foot: V, tall: f32, wide: f32) -> Option<(V, f32, V)> {
        let car = &self.cars[k];
        let from = sub(foot, car.here);
        let [x, y, z] = back(car.rot, from);
        let (lo, hi) = (y.max(0.0) as usize, (y + tall).max(0.0) as usize);
        let rows = self.rows[car.rows.clone()].iter().take(hi).skip(lo).filter(|r| r[1] > r[0] && r[3] > r[2]);
        let [x0, x1, z0, z1] = rows.copied().reduce(|a, r| [a[0].min(r[0]), a[1].max(r[1]), a[2].min(r[2]), a[3].max(r[3])])?;
        let (dx, dz) = (x - x.clamp(x0, x1), z - z.clamp(z0, z1));
        let off = dx.hypot(dz);
        let (out, deep) = if off >= wide {
            return None;
        } else if off > 1e-3 {
            ([dx / off, 0.0, dz / off], wide - off)
        } else {
            // (Right in it, out by the side that is nearest.)
            let sides = [(x - x0, [-1.0, 0.0, 0.0]), (x1 - x, [1.0, 0.0, 0.0]), (z - z0, [0.0, 0.0, -1.0]), (z1 - z, [0.0, 0.0, 1.0])];
            let (least, way) = sides.into_iter().min_by(|a, b| a.0.total_cmp(&b.0))?;
            (way, least + wide)
        };
        let out = turn(car.rot, out);
        let long = out[0].hypot(out[2]);
        (long > 0.5).then(|| ([out[0] / long, 0.0, out[2] / long], deep, add(car.vel, [-from[2] * car.turning, 0.0, from[0] * car.turning])))
    }
}

impl Bodies {
    /// The cars the page draws near a ragdoll or a body on foot, where they are now (`DRAWN_HEAD`): all of them, in place of those told
    /// before. Returns how many were taken, or none of them if the words are not such cars.
    pub fn set_drawn_cars(&mut self, words: &[f32]) -> Option<usize> {
        self.drawn_alone.clear();
        self.drawn.tell(words)
    }
}

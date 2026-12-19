//! What a car goes through: a fence, a pane, a thin wall (#2017).
//!
//! A crash is solved first, and what it broke is emptied after (`crush`). So 10 cm of fence took everything a car had,
//! as a metre of concrete does, and then had a hole in it. Here a car that has come to something thin is asked, before
//! the two are pushed apart, whether it has the energy to break what is in its way. If it has, those cells are gone,
//! the car has paid for them and for setting them moving, and goes on. If not, or if what is there is thick, or of
//! concrete, steel or stone, nothing is changed and it is the crash it always was.
use super::*;

/// How a thin thing of some stuff gives way to a car.
struct Thin {
    /// What it takes to break one cell out of it (joules).
    takes: f32,
    /// The share of a whole cell's weight that is there: a cell is 10 cm thick, and a board or a pane is not.
    weighs: f32,
    /// The most cells of it, one behind the other, that are thin.
    deep: u32,
}

/// None is for what no car goes through. A panel of boards as wide as a car gives at about 15 km/h and a garden wall
/// half a brick thick at 40. A wall of whole bricks holds, and the car is what breaks.
fn thin(material: u8) -> Option<Thin> {
    let (takes, weighs, deep) = match material {
        GLASS => (10.0, 0.1, 3),
        WOOD => (60.0, 0.3, 3),
        crate::kinds::PLASTER => (120.0, 0.3, 2),
        BRICK => (350.0, 1.0, 1),
        _ => return None,
    };
    Some(Thin { takes, weighs, deep })
}

/// One joule in the solver's units (kg·cell²/s², a cell 0.1 m).
const JOULE: f32 = 100.0;
/// The slowest a car breaks anything (cells a second: 7 km/h).
const SLOWEST: f32 = 20.0;
/// A fence's foot under the car's floor is no more than this from front to back (cells), or it is a kerb or a floor.
const FOOT: u32 = 3;
/// How far over the car's roof is cleared (cells): it rises and dips on its springs while it goes through.
const HEADROOM: i32 = 2;
/// And beside it: the middles of the cells so far past its sides go too, or it would rub through a hole of its own size.
const BESIDE: f32 = 1.0;
/// How much open room there has to be behind it (cells).
const ROOM: f32 = 8.0;
/// How far ahead of the car's nose is emptied (cells), and in steps of its travel: a fence met at a slant is not asked of
/// in every step.
const AHEAD: f32 = 4.0;
const STEPS_AHEAD: f32 = 6.0;
/// Wood that stands so far over the car's roof (cells) is a trunk or a pole, which has rules of its own.
const TRUNK: i32 = 20;
/// How far under the car's floor a fence's foot is cleared, so that no stub is left as a kerb (cells).
const UNDER: i32 = 5;
/// How fast its pieces go up, and aside at the car's edges (cells a second), so that they do not ride on the bumper
/// into what comes next.
const UP: f32 = 45.0;
const ASIDE: f32 = 40.0;
const HALF_CAR: f32 = 9.0;

/// What is in a car's way and can be broken.
struct Breach {
    /// The cells, and one of them that was met.
    cells: Vec<([i32; 3], Kind)>,
    at: [i32; 3],
    /// What they take (the solver's units) and what they weigh.
    energy: f32,
    weight: f32,
    /// Their middle.
    middle: V,
}

impl Bodies {
    /// Once a step, when it is known what touches what and before any of it is pushed.
    pub(super) fn break_through(&mut self, h: f32) {
        for i in 0..self.list.len() {
            let b = &self.list[i];
            let fast = crate::math::fast_hypot(b.vel[0], b.vel[2]);
            if b.asleep || fast < SLOWEST || !b.live.as_ref().is_some_and(|l| l.breaks_through()) {
                continue;
            }
            // The hardest it meets the standing world in a level way, and no glance.
            let mut worst: Option<(V, V, f32)> = None;
            for t in &self.touches {
                if t.a != i || t.b != NONE || t.n[1].abs() > 0.5 {
                    continue;
                }
                let closing = -dot(b.speed_at(t.ra), t.n);
                if closing > SLOWEST.max(GLANCE_SIN * fast) && worst.is_none_or(|w| closing > w.2) {
                    worst = Some((sub(add(b.pos, t.ra), scale(t.n, (-t.depth).max(0.0))), t.n, closing));
                }
            }
            let Some((p, n, closing)) = worst else { continue };
            let Some(at) = self.met(p, n).or_else(|| self.beside(p)) else { continue };
            let Some(gap) = self.breach(i, at, fast, h) else { continue };
            let out = scale(n, -1.0);
            // The car is pushed where the middle of it is, at its own height: what it breaks does not pitch it.
            let b = &self.list[i];
            let along = dot(sub(p, b.pos), out);
            let side = [out[2], 0.0, -out[0]];
            let arm = add(scale(out, along), scale(side, dot(sub(gap.middle, b.pos), side)));
            let lever = cross(arm, out);
            let heavy = 1.0 / (b.inv_mass + dot(lever, b.turn_resist(lever)));
            let left = closing * closing - 2.0 * gap.energy / heavy;
            if left <= 0.0 {
                continue;
            }
            // What it broke goes on with it.
            let after = left.sqrt() * heavy / (heavy + gap.weight);
            let push = heavy * (closing - after);
            let car = &mut self.list[i];
            car.vel = sub(car.vel, scale(out, push * car.inv_mass));
            car.spin = sub(car.spin, car.turn_resist(scale(lever, push)));
            let (id, on, took) = (car.id, add(car.pos, arm), push * car.inv_mass);
            let kind = gap.cells[0].1;
            self.open(&gap, scale(out, after));
            // Nothing is there to touch any more.
            let origin = self.origin;
            let mut touches = std::mem::take(&mut self.touches);
            touches.retain(|t| {
                t.a != i || t.b != NONE || t.n[1].abs() > 0.5 || {
                    let p = sub(add(self.list[i].pos, t.ra), scale(t.n, (-t.depth).max(0.0)));
                    [0.3, 0.0, 0.6, 1.0].into_iter().any(|deep| {
                        let c = origin.cell(sub(p, scale(t.n, deep)));
                        self.ground.stops(c[0], c[1], c[2])
                    })
                }
            });
            self.touches = touches;
            let again = if self.feels(i, took, 0, n, on) { living::STRUCK_AGAIN[0] } else { 0 };
            self.struck.push(living::Struck {
                a: id,
                b: 0,
                at: on,
                // Told as the wall that would have cost it as much: a panel of boards at 50 km/h is no crash at 50.
                speed: (closing * closing - after * after).max(0.0).sqrt(),
                push,
                kinds: [crate::kinds::kind(crate::kinds::STEEL, crate::kinds::OWN), kind],
                flags: 1 | 4 | again,
                took: [took, 0.0],
                way: n,
            });
        }
    }

    /// The cell nearest to a place that has one beside it. (The face of a fence that stands at a slant is a staircase, and
    /// a car that meets it may touch between two of the steps.)
    fn beside(&mut self, p: V) -> Option<[i32; 3]> {
        let at = self.origin.cell(p);
        let mut best: Option<([i32; 3], f32)> = None;
        for k in 0..27 {
            let c = [at[0] + k % 3 - 1, at[1] + k / 3 % 3 - 1, at[2] + k / 9 - 1];
            let off = sub(add(self.origin.corner(c), [0.5; 3]), p);
            let far = dot(off, off);
            if best.is_none_or(|b| far < b.1) && self.ground.stops(c[0], c[1], c[2]) {
                best = Some((c, far));
            }
        }
        best.map(|b| b.0)
    }

    /// What stands in this car's way round the cell it met, if all of it is thin and of what breaks.
    fn breach(&mut self, car: usize, at: [i32; 3], fast: f32, h: f32) -> Option<Breach> {
        thin(material(self.ground.kind(at[0], at[1], at[2])))?;
        let b = &self.list[car];
        let (lo, hi) = b.live.as_ref()?.hull.as_deref()?.bounds();
        let (dir, pos) = ([b.vel[0] / fast, 0.0, b.vel[2] / fast], self.origin.told(b.pos));
        let side = [-dir[2], 0.0, dir[0]];
        // How wide the car is across its way, how far its nose is, and from where to where it is high there.
        let (mut wide, mut nose, mut high) = ([f32::MAX, f32::MIN], f32::MIN, [f32::MAX, f32::MIN]);
        for k in 0..8 {
            let r = turn(b.rot, [0, 1, 2].map(|a| if k >> a & 1 == 0 { lo[a] } else { hi[a] }));
            let (across, along) = (dot(r, side), dot(r, dir));
            wide = [wide[0].min(across), wide[1].max(across)];
            nose = nose.max(along);
            if along > 0.0 {
                high = [high[0].min(pos[1] + r[1]), high[1].max(pos[1] + r[1])];
            }
        }
        let (empties, sees) = (nose + AHEAD + fast * h * STEPS_AHEAD, nose + AHEAD + fast * h * STEPS_AHEAD + ROOM);
        // Cells are gone through one behind the other along the axis it goes along most.
        let a = if dir[0].abs() >= dir[2].abs() { 0 } else { 2 };
        let u = 2 - a;
        let corners = [(0.0, wide[0] - BESIDE), (0.0, wide[1] + BESIDE), (sees, wide[0] - BESIDE), (sees, wide[1] + BESIDE)].map(|(f, s)| [pos[a] + dir[a] * f + side[a] * s, pos[u] + dir[u] * f + side[u] * s]);
        let span = |k: usize| {
            let (low, top) = corners.iter().fold((f32::MAX, f32::MIN), |(l, t), c| (l.min(c[k]), t.max(c[k])));
            (low.floor() as i32, top.ceil() as i32)
        };
        let ((a0, a1), (u0, u1)) = (span(0), span(1));
        let (floor, roof) = (high[0].floor() as i32, high[1].ceil() as i32 + HEADROOM);
        let back = if dir[a] > 0.0 { -1 } else { 1 };
        let mut found = Breach { cells: Vec::new(), at, energy: 0.0, weight: 0.0, middle: [0.0; 3] };
        for across in u0..u1 {
            for y in (floor - UNDER..roof).rev() {
                let cell = |along: i32| {
                    let mut c = [0, y, 0];
                    (c[a], c[u]) = (along, across);
                    c
                };
                let mut deep = 0;
                let from = found.cells.len();
                for along in a0..a1 {
                    let c = cell(along);
                    let r = [c[0] as f32 + 0.5 - pos[0], 0.0, c[2] as f32 + 0.5 - pos[2]];
                    let (f, s) = (dot(r, dir), dot(r, side));
                    // (All along the car too: its roof may meet what its nose went under.)
                    if !(-nose..sees).contains(&f) || s < wide[0] - BESIDE || s > wide[1] + BESIDE || !self.ground.stops(c[0], y, c[2]) {
                        continue;
                    }
                    let kind = self.ground.kind(c[0], y, c[2]);
                    // Loose stuff is ploughed, and costs nothing (`gather_step_contacts`).
                    if rubble(kind) {
                        continue;
                    }
                    deep += 1;
                    let gives = thin(material(kind));
                    if y < floor {
                        // Its foot, under the car: gone with it, but for what the road or a floor is.
                        let before = cell(along + back * 3);
                        if gives.is_some() && f < empties && !self.ground.stops(before[0], y, before[2]) {
                            found.cells.push((c, kind));
                        }
                        continue;
                    }
                    if gives.is_none_or(|g| deep > g.deep) || charged(kind) {
                        return None;
                    }
                    if y == roof - 1 && material(kind) == WOOD && (1..=TRUNK).all(|up| material(self.ground.kind(c[0], y + up, c[2])) == WOOD) {
                        return None;
                    }
                    if f < empties {
                        found.cells.push((c, kind));
                    }
                }
                // A foot that is thick is a floor or a kerb.
                if y < floor && deep > FOOT {
                    found.cells.truncate(from);
                }
            }
        }
        if found.cells.is_empty() {
            return None;
        }
        let mut middle = [0.0f32; 3];
        for &(c, kind) in &found.cells {
            let Some(gives) = thin(material(kind)) else { continue };
            found.energy += gives.takes * JOULE;
            found.weight += gives.weighs * crate::kinds::weighs(material(kind));
            middle = add(middle, [(c[0] - at[0]) as f32, (c[1] - at[1]) as f32, (c[2] - at[2]) as f32]);
        }
        found.middle = add(add(self.origin.corner(at), [0.5; 3]), scale(middle, 1.0 / found.cells.len() as f32));
        // A lamp or a pole that it had not the energy for still stands (`knock_down`).
        (!self.by_a_thing(at, found.energy)).then_some(found)
    }

    /// Empties it. A few pieces fly up and aside on the way the car goes, the rest is dust, and what it leaves unheld
    /// comes loose.
    fn open(&mut self, gap: &Breach, vel: V) {
        let mut runs: Vec<Run> = gap.cells.iter().map(|&(c, _)| Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }).collect();
        runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
        runs.dedup_by(|b, a| a.y == b.y && a.z == b.z && a.x1 == b.x0 && { a.x1 = b.x1; true });
        self.change(runs);
        self.crushes += 1;
        let mut lumps: Map<[i32; 3], Vec<([i32; 3], Kind)>> = Map::default();
        for &(c, kind) in gap.cells.iter().filter(|(_, kind)| material(*kind) != GLASS) {
            lumps.entry([c[0].div_euclid(7), c[1].div_euclid(6), c[2].div_euclid(7)]).or_default().push((c, kind));
        }
        let (before, speed) = (self.next, dot(vel, vel).sqrt().max(1.0));
        self.lumps_from_map(lumps, Vec::new(), gap.at, 4, CRASH_LUMPS);
        for b in self.list.iter_mut().filter(|b| b.id >= before) {
            let off = sub(b.pos, gap.middle);
            let across = (off[0] * vel[2] - off[2] * vel[0]) / speed;
            let aside = scale([vel[2], 0.0, -vel[0]], ASIDE * (across / HALF_CAR).clamp(-1.0, 1.0) / speed);
            b.vel = add(add(scale(b.vel, 0.3), vel), add(aside, [0.0, UP, 0.0]));
        }
        let left = CRASH_LUMPS.saturating_sub((self.next - before) as usize);
        self.release_box_below_tagged(gap.at, 4, [28, 48, 28], 24, left, 0);
    }
}

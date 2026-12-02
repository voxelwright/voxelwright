//! What two rolling vehicles meet each other as (#72): each a whole hull, pushed apart one way.
//!
//! A car's body is a shell a cell or two thick round a hollow cabin. Met cell by cell (`way_out`), a point of one car
//! that got past the other's shell touched nothing, and a point in the shell was pushed the short way out of the
//! shell: into the cabin as soon as out of it, or up through the roof (up is tried first). So a car that came to
//! life with another already in it stayed there, three were left telescoped, and one was lifted onto the next. A
//! vehicle's hull is the rectangle round its cells at each height, and a pair is pushed apart along one way for all
//! its touches: the way their two boxes are least into each other, and along the road unless one is nearly clear
//! over the other.
use super::*;

/// How much of the lower vehicle's height two may share and still be pushed apart up and down: one that has come
/// down on another's roof stays on it, one that is bumper to bumper is not lifted there.
const OVER: f32 = 0.4;
/// How far a pair is eased apart in a step at most (cells), and what share of how far they are in.
const EASE: f32 = 2.0;
const EASED: f32 = 0.25;
/// How much of the speed one vehicle loses to another's hull in a step does not count towards breaking it (`tough`).
/// Hull against hull, all of a blow lands in one step: a car at 150 km/h into the back of one standing lost 231
/// cells a second in that step, where shell against shell, a few points at a time, it had lost 186 and the rest over
/// the next. So that a car breaks on another at the speed it did, a fifth is the bodywork giving.
pub(super) const YIELDS: f32 = 0.2;
/// How far in is inside and not a touch (cells): a step at 200 km/h each, nose to nose, is 9, shared between two.
const INSIDE: f32 = 5.0;
/// How fast one must close on the other along a way for that to be the way it came (cells a second).
const CLOSING: f32 = 20.0;
/// The steepest a road rises, as up over along: a vehicle moved along it is raised or lowered by no more (`along`).
/// San Francisco's steepest streets are a little over three in ten.
const GRADE: f32 = 0.5;
/// How far apart the ground is looked for along the way a vehicle is moved (`along`), and the most it may rise or
/// fall from one look to the next and still be road (cells): a riser of the road and a kerb on it, each one cell.
const TREAD: f32 = 2.0;
const KERB: f32 = 2.0;

pub struct Hull {
    /// The box round its cells, in its own axes from its middle of mass: its middle, and half its size.
    mid: V,
    half: V,
    /// Original uncrushed half-extents (for enforcing a cabin survival floor during `crush_local`).
    orig_half: V,
    /// Owning body's grid dimensions and center of mass (for trimming `inside` cells on `crush_local`).
    size: [usize; 3],
    com: V,
    /// Each of its cells: whether it is within the rectangle round the body's cells at its own height. The cabin is,
    /// and the boot, and the corner a tapered nose leaves empty; over the bonnet is not, where the body at that
    /// height is the cabin alone. By the body's own cells alone a point in the hollow cabin touched nothing; by its
    /// cells and what is shut between them, two tapered corners nested 4.7 cells into each other's outlines and
    /// travelled so (0.24 s, test/crash-stack.mjs): the telemetry measures outlines.
    inside: Vec<bool>,
}

impl Hull {
    pub fn of(b: &Body) -> Hull {
        let [sx, sy, sz] = b.size;
        let mut inside = vec![false; b.cells.len()];
        let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
        for y in 0..sy {
            // The rectangle round what is solid at this height.
            let (mut x0, mut x1, mut z0, mut z1) = (usize::MAX, 0, usize::MAX, 0);
            for z in 0..sz {
                for x in 0..sx {
                    if b.cells[b.at(x, y, z)] != 0 {
                        (x0, x1, z0, z1) = (x0.min(x), x1.max(x), z0.min(z), z1.max(z));
                    }
                }
            }
            if x0 == usize::MAX {
                continue;
            }
            for z in z0..=z1 {
                for x in x0..=x1 {
                    inside[b.at(x, y, z)] = true;
                }
            }
            lo = [lo[0].min(x0 as f32), lo[1].min(y as f32), lo[2].min(z0 as f32)];
            hi = [hi[0].max(x1 as f32 + 1.0), hi[1].max(y as f32 + 1.0), hi[2].max(z1 as f32 + 1.0)];
        }
        let (mid, half) = ([0, 1, 2].map(|a| (lo[a] + hi[a]) / 2.0 - b.com[a]), [0, 1, 2].map(|a| (hi[a] - lo[a]) / 2.0));
        Hull { mid, half, orig_half: half, size: b.size, com: b.com, inside }
    }

    #[allow(dead_code)]
    #[inline]
    pub fn mid(&self) -> V {
        self.mid
    }

    #[inline]
    pub fn half(&self) -> V {
        self.half
    }

    #[allow(dead_code)]
    #[inline]
    pub fn orig_half(&self) -> V {
        self.orig_half
    }

    #[inline]
    pub fn bounds(&self) -> (V, V) {
        (sub(self.mid, self.half), add(self.mid, self.half))
    }

    /// Deforms the physical collision hull inward at a body-local impact `point` (relative to body COM),
    /// shortening the struck face along `normal` by up to `depth` cells while preserving a 55% cabin
    /// survival floor on each axis. Returns the total crush applied across axes (cells).
    pub fn crush_local(&mut self, point: V, normal: V, depth: f32) -> f32 {
        if !depth.is_finite()
            || depth <= 0.0
            || point.iter().any(|v| !v.is_finite())
            || normal.iter().any(|v| !v.is_finite())
        {
            return 0.0;
        }
        let n_len_sq = dot(normal, normal);
        if n_len_sq <= 1e-10 {
            return 0.0;
        }
        let n = scale(normal, 1.0 / n_len_sq.sqrt());
        let rel = sub(point, self.mid);
        let mut applied = 0.0f32;
        for a in 0..3 {
            let w = n[a].abs();
            if w < 0.2 {
                continue;
            }
            let want = depth * w;
            let min_half = (self.orig_half[a] * 0.55).max(1.0).min(self.orig_half[a]);
            let room = (self.half[a] - min_half).max(0.0) * 2.0;
            let shrink = want.min(room);
            if shrink <= 1e-5 {
                continue;
            }
            let side = if rel[a].abs() > 1e-3 { rel[a].signum() } else { n[a].signum() };
            self.half[a] -= shrink * 0.5;
            self.mid[a] -= side * shrink * 0.5;
            applied += shrink;
        }
        if applied > 0.0 && !self.inside.is_empty() {
            let [sx, sy, sz] = self.size;
            let lo = sub(self.mid, self.half);
            let hi = add(self.mid, self.half);
            for y in 0..sy {
                let py = y as f32 + 0.5 - self.com[1];
                let out_y = py < lo[1] || py > hi[1];
                for z in 0..sz {
                    let pz = z as f32 + 0.5 - self.com[2];
                    let out_yz = out_y || pz < lo[2] || pz > hi[2];
                    let row = sx * (z + sz * y);
                    for x in 0..sx {
                        if out_yz {
                            self.inside[row + x] = false;
                        } else {
                            let px = x as f32 + 0.5 - self.com[0];
                            if px < lo[0] || px > hi[0] {
                                self.inside[row + x] = false;
                            }
                        }
                    }
                }
            }
        }
        applied
    }

    fn holds(&self, b: &Body, c: [i32; 3]) -> bool {
        (0..3).all(|a| c[a] >= 0 && (c[a] as usize) < b.size[a]) && self.inside[b.at(c[0] as usize, c[1] as usize, c[2] as usize)]
    }
}

/// A vehicle's box as it stands: its middle, its three ways, half its size along each.
struct Boxed { mid: V, ways: [V; 3], half: V }

impl Boxed {
    /// Counted from `from`: a place near both of a pair, never the origin, so that what is worked out from it is as
    /// fine wherever the origin is (#321). Counted from the origin, every corner and middle was rounded to the step an
    /// `f32` keeps at the body's distance from it, and a point on a face fell one side of it or the other with the
    /// origin.
    fn of(b: &Body, hull: &Hull, from: V) -> Boxed {
        Boxed { mid: add(sub(b.pos, from), turn(b.rot, hull.mid)), ways: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]].map(|w| turn(b.rot, w)), half: hull.half }
    }

    /// How far it reaches from its middle along a way.
    fn reach(&self, u: V) -> f32 {
        (0..3).map(|k| self.half[k] * dot(self.ways[k], u).abs()).sum()
    }

    /// Its eight corners and the middles of its twelve edges. A body's own points are corners of its cells, at most
    /// 160 of them, six to eight cells apart on a van: between two of them a rounded corner went 4.8 cells into
    /// another vehicle's outline, and stayed so while the two were pressed together (0.27 s, test/crash-stack.mjs).
    fn outer(&self) -> impl Iterator<Item = V> + '_ {
        (0..27).map(|k| [k % 3, k / 3 % 3, k / 9].map(|s| s as f32 - 1.0)).filter(|s| s.iter().filter(|&&v| v == 0.0).count() <= 1)
            .map(|s| (0..3).fold(self.mid, |p, k| add(p, scale(self.ways[k], s[k] * self.half[k]))))
    }
}

/// The way to push the first of two boxes to part them, and how far they are into each other along it. Nothing if
/// they are apart. Of the ways the two face, up and down only when they share little of their height (`OVER`), and
/// never when `flat`:
///
/// - touching, the way they overlap least;
/// - one well inside the other (`INSIDE`: more than a step at any speed puts it), back the way it came in: the way
///   it would have taken least time to get so far at the speed `vel` the first closes on the second with. Two that
///   are 3 m into each other nose to tail are nearer out sideways (2 m), where the kerb and the parked cars are.
fn part(a: &Boxed, b: &Boxed, flat: bool, vel: V) -> Option<(V, f32)> {
    let d = sub(a.mid, b.mid);
    let up = [0.0, 1.0, 0.0];
    let share = OVER * (2.0 * a.reach(up)).min(2.0 * b.reach(up));
    let (mut least, mut soonest): (Option<(V, f32)>, Option<(V, f32, f32)>) = (None, None);
    for u in a.ways.iter().chain(&b.ways) {
        let along = dot(d, *u);
        let over = a.reach(*u) + b.reach(*u) - along.abs();
        if over <= 0.0 {
            return None;
        }
        if u[1].abs() > 0.7 && (flat || over > share) {
            continue;
        }
        let n = scale(*u, if along >= 0.0 { 1.0 } else { -1.0 });
        if least.is_none_or(|(_, o)| over < o) {
            least = Some((n, over));
        }
        let closing = -dot(vel, n);
        if closing > CLOSING && soonest.is_none_or(|(_, _, t)| over / closing < t) {
            soonest = Some((n, over, over / closing));
        }
    }
    least.map(|l| if l.1 >= INSIDE { soonest.map_or(l, |(n, over, _)| (n, over)) } else { l })
}

/// For a box that has just been put where another is coming in at `vel` (the other's speed, less its own): the way
/// that other is going, along the way of the two's that it would have taken least time to come so far in by, and how
/// far along it the first must go to be clear ahead of it. Ahead, wherever the other's middle is by now: it may be
/// past the first's own, and the first is still what it pushes before it, not what it leaves behind. Nothing if they
/// are apart, or the other is not coming.
fn ahead(a: &Boxed, b: &Boxed, vel: V) -> Option<(V, f32)> {
    let d = sub(a.mid, b.mid);
    let mut soonest: Option<(V, f32, f32)> = None;
    for u in a.ways.iter().chain(&b.ways) {
        if a.reach(*u) + b.reach(*u) - dot(d, *u).abs() <= 0.0 {
            return None;
        }
        let coming = dot(vel, *u);
        if u[1].abs() > 0.7 || coming.abs() <= CLOSING {
            continue;
        }
        let n = scale(*u, coming.signum());
        let far = a.reach(n) + b.reach(n) - dot(d, n);
        if soonest.is_none_or(|(_, _, t)| far / coming.abs() < t) {
            soonest = Some((n, far, far / coming.abs()));
        }
    }
    soonest.map(|(n, far, _)| (n, far))
}

/// Where two vehicles touch: the points of each that are inside the other's hull, every one pushed the pair's one
/// way, as `(ra, rb, n, depth)` with the first pushed along `n`. Returns that way and how far to ease them apart.
pub(super) fn meet(a: &Body, ha: &Hull, b: &Body, hb: &Hull, found: &mut Vec<(V, V, V, f32)>) -> Option<(V, f32)> {
    // Each point is worked out from its own body's middle, and from the other's by the one difference between the
    // two middles: never by way of a place counted from the origin (#321).
    let (n, over) = part(&Boxed::of(a, ha, a.pos), &Boxed::of(b, hb, a.pos), false, sub(a.vel, b.vel))?;
    let mut deepest = 0.0f32;
    for (one, mine, other, theirs, flip) in [(a, ha, b, hb, false), (b, hb, a, ha, true)] {
        // The one whose point it is leaves the other along `out`.
        let out = if flip { scale(n, -1.0) } else { n };
        let (own, boxed, apart) = (Boxed::of(one, mine, one.pos), Boxed::of(other, theirs, other.pos), sub(one.pos, other.pos));
        for r in one.turned.iter().copied().chain(own.outer()) {
            let from = add(apart, r);
            let cell = add(back(other.rot, from), other.com).map(|v| v.floor() as i32);
            if dot(from, from) > other.radius * other.radius || !theirs.holds(other, cell) {
                continue;
            }
            deepest = deepest.max((boxed.reach(out) - dot(sub(from, boxed.mid), out)).clamp(0.0, over));
            // Eased as a pair (`ease`), so no touch of it is eased again for its own depth.
            found.push(if flip { (from, r, n, 0.0) } else { (r, from, n, 0.0) });
        }
    }
    (!found.is_empty()).then_some((n, deepest))
}

/// How far a pair so far into each other is eased apart this step.
pub(super) fn ease(deep: f32) -> f32 {
    ((deep - 0.05) * EASED).clamp(0.0, EASE)
}

impl Bodies {
    /// Moves a vehicle along the road, keeping it as high over the ground as it was: on a hill the road four metres
    /// on is two cells higher, and a car put there at the height it had stood in the road and sprang up out of it.
    ///
    /// Only by what a road does: it rises a riser at a time, with a kerb here and there, and no steeper than
    /// `GRADE` over the whole way. The ground is followed a `TREAD` at a time from where the car was, and one that
    /// is more than `KERB` higher or lower than the last is not road but a wall, or the edge of a drop: the road
    /// ends at the tread before it, and the car is moved as high over the road there as it was, to be pushed out of
    /// what it is put against as anything is. (Looked for only where the car was moved to, the top of a wall there
    /// was the ground: a car moved to where a wall a metre high stood was put up on it, and looked for from inside a
    /// taller one the ground was found at once, eight cells over the car's middle, #332. And with the whole climb
    /// dropped when a tread met a wall, a car moved up a hill to a wall was put down in the hill.)
    fn along(&mut self, at: usize, by: V) {
        let from = self.list[at].pos;
        let o = self.origin;
        let far = (by[0] * by[0] + by[2] * by[2]).sqrt();
        // How high the ground is under a place, looked for from eight cells over it: nothing if the look begins in
        // the solid, or finds none.
        let mut top = |p: V| living::ray(&mut self.ground, o, add(p, [0.0, 8.0, 0.0]), [0.0, -1.0, 0.0], 48.0).filter(|&down| down > 0.0).map(|down| p[1] + 8.0 - down);
        let treads = (far / TREAD).ceil().max(1.0) as usize;
        let rise = top(from).map_or(0.0, |first| {
            let mut ground = first;
            for k in 1..=treads {
                // Looked for from as high over the last tread as the car's middle was over the first.
                let p = add(from, scale(by, k as f32 / treads as f32));
                // A wall, a drop, or no ground at all: the road ends at the tread before, and what it rose to there
                // is kept.
                let Some(next) = top([p[0], from[1] + ground - first, p[2]]).filter(|next| (next - ground).abs() <= KERB) else { break };
                ground = next;
            }
            ground - first
        });
        let most = GRADE * far;
        self.list[at].pos = add(add(from, by), [0.0, rise.clamp(-most, most), 0.0]);
    }

    /// Moves a vehicle that has just been put somewhere out of the vehicles that are coming into that place, ahead
    /// of each (`ahead`), a few times over: out of one may be into the next. A drawn car comes to life where it was
    /// drawn a few frames after it was struck, and by then what struck it is there. Then whatever stands
    /// where it was moved to is moved on the same way, and what stands beyond that: the row it was shoved into. What
    /// stands in the place it was put, with nothing coming, is not moved out of: the two are eased apart as any pair
    /// is. One put where nothing is, is not moved.
    pub(super) fn clear(&mut self, id: u32) {
        let Some(at) = self.list.iter().position(|b| b.id == id) else { return };
        // Every box is counted from where it was put (#321).
        let put = self.list[at].pos;
        let boxed = |b: &Body| b.live.as_ref().and_then(|live| live.hull.as_ref()).map(|hull| Boxed::of(b, hull, put));
        let mut way = [0.0; 3];
        for _ in 0..4 {
            let mut moved = false;
            for k in (0..self.list.len()).filter(|&k| k != at) {
                let (Some(mine), Some(theirs)) = (boxed(&self.list[at]), boxed(&self.list[k])) else { continue };
                if let Some((n, far)) = ahead(&mine, &theirs, sub(self.list[k].vel, self.list[at].vel)) {
                    // Moved along the road, far enough to be clear ahead along `n`. On a slope `n` leans with the
                    // car: moved by its part along the road, and only as far as the two were in each other, it
                    // stopped short of that (pitched 30 degrees, 35.6 cells on where 42 is clear), apart from the
                    // other only across the way that one comes.
                    let flat = (n[0] * n[0] + n[2] * n[2]).sqrt().max(0.5);
                    let by = scale([n[0] / flat, 0.0, n[2] / flat], far / flat + 0.5);
                    self.along(at, by);
                    way = add(way, by);
                    moved = true;
                }
            }
            if !moved {
                break;
            }
        }
        if dot(way, way) < 0.25 {
            return;
        }
        let way = unit(way);
        let (mut last, mut shoved) = (at, vec![at]);
        for _ in 0..4 {
            let Some(mine) = boxed(&self.list[last]) else { return };
            let next = (0..self.list.len()).filter(|k| !shoved.contains(k)).find_map(|k| {
                let theirs = boxed(&self.list[k])?;
                // (One it only touches, or overlaps by its corner, is left to be eased apart: not sent a car's length on.)
                let (_, least) = part(&theirs, &mine, true, [0.0; 3])?;
                let ahead = dot(sub(theirs.mid, mine.mid), way);
                (least >= INSIDE && ahead > 0.0).then(|| (k, mine.reach(way) + theirs.reach(way) - ahead + 0.5))
            });
            let Some((k, by)) = next else { return };
            // What sleeps on it, or with it, is let go of first: as a world started again leaves them, of no island,
            // a plank slept on in the air where its roof had been (#424 review).
            self.lets_go(k);
            self.along(k, scale(way, by));
            self.list[k].rouse();
            shoved.push(k);
            last = k;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::living::tests::{car, level, spot};
    use super::*;
    use crate::kinds::{CONCRETE, OWN, kind};

    /// A car that comes to life where another is coming in is moved out ahead of it along the road, and keeps its
    /// height over the road: with a wall standing where it is moved to, it is put against the wall's foot, to be
    /// pushed out of it as anything is. The road under where it was moved to was looked for from inside the wall,
    /// found at once, and the car was put up into the wall by all its height over the road and eight cells more
    /// (#332). And a wall lower than the look began (0.6 m, 1 m, 1.4 m) was itself the road: the car was put up on
    /// top of it.
    #[test]
    fn a_car_moved_out_ahead_to_where_a_wall_stands_is_not_put_up_into_it_or_onto_it() {
        for high in [3, 6, 10, 14, 20, 40] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let striker = car(&mut bodies, low);
            for _ in 0..150 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
            let at = spot(&bodies, striker);
            // A wall across the lane, where the middle of a car put ahead of the striker comes.
            let (x0, x1) = (at[0] as i32 + 34, at[0] as i32 + 52);
            let wall: Vec<Run> = (2400..2400 + high).flat_map(|y| (low[2] - 6..low[2] + 24).map(move |z| Run { x0, x1, y, z, kind: kind(CONCRETE, OWN) })).collect();
            bodies.ground.push(Edit::Runs(wall), false, None);
            let b = bodies.list.iter_mut().find(|b| b.id == striker).unwrap();
            (b.vel, b.asleep) = ([300.0, 0.0, 0.0], false);
            let woken = car(&mut bodies, [low[0], low[1] + 60, low[2] + 200]);
            assert!(bodies.place(woken, [at[0] + 15.0, at[1] + 1.0, at[2]], [0.0, 0.0, 0.0, 1.0]));
            let put = spot(&bodies, woken);
            assert!(put[0] - at[0] >= 40.0, "a wall {high} cells high: it is put clear ahead of the striker ({:.1} ahead)", put[0] - at[0]);
            assert!((put[1] - at[1] - 1.0).abs() < 0.5, "a wall {high} cells high: it is put at the height it had over the road, not up in the wall or on it ({:.1} cells higher)", put[1] - at[1] - 1.0);
        }
    }

    /// And moved out ahead up a street that climbs, it is put as high over the road there as it was: the road is
    /// followed, riser by riser and over a kerb.
    #[test]
    fn a_car_moved_out_ahead_up_a_hill_keeps_its_height_over_the_road() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let striker = car(&mut bodies, low);
        for _ in 0..150 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let at = spot(&bodies, striker);
        // From ten cells ahead of the striker's middle the road climbs one cell in three, with a kerb's step in it.
        let from = at[0] as i32 + 10;
        let hill: Vec<Run> = (0..80).flat_map(|k| {
            let top = 2400 + (k + 1) / 3 + (k >= 30) as i32;
            (2400..top).flat_map(move |y| (low[2] - 6..low[2] + 24).map(move |z| Run { x0: from + k, x1: from + k + 1, y, z, kind: kind(CONCRETE, OWN) }))
        }).collect();
        bodies.ground.push(Edit::Runs(hill), false, None);
        let b = bodies.list.iter_mut().find(|b| b.id == striker).unwrap();
        (b.vel, b.asleep) = ([300.0, 0.0, 0.0], false);
        let woken = car(&mut bodies, [low[0], low[1] + 60, low[2] + 200]);
        assert!(bodies.place(woken, [at[0] + 15.0, at[1] + 1.0, at[2]], [0.0, 0.0, 0.0, 1.0]));
        let put = spot(&bodies, woken);
        let rose = |x: f32| { let k = x as i32 - from; if k < 0 { 0 } else { (k + 1) / 3 + (k >= 30) as i32 } };
        let (by, road) = (put[1] - at[1] - 1.0, (rose(put[0]) - rose(at[0] + 15.0)) as f32);
        assert!(put[0] - at[0] >= 40.0 && road >= 8.0, "it is put clear ahead of the striker ({:.1} ahead), where the road is {road} cells higher", put[0] - at[0]);
        assert!((by - road).abs() < 1.5, "the road there is {road} cells higher, and the car is put {by:.1} higher");
    }

    /// And up a street that climbs to a wall across it, it keeps the climb it made as far as the wall's foot: it is
    /// put against the wall as high over the road there as it was, not at the height it had at the bottom. The whole
    /// climb was thrown away when a tread met the wall, and the car was put six cells down in the hill (#354's
    /// review).
    #[test]
    fn a_car_moved_out_ahead_up_a_hill_to_a_wall_keeps_the_climb_it_made_to_the_walls_foot() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let striker = car(&mut bodies, low);
        for _ in 0..150 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let at = spot(&bodies, striker);
        // From ten cells ahead of the striker's middle the road climbs one cell in three; 26 cells up it a wall two
        // metres high stands across it, where the middle of a car put ahead of the striker comes.
        let from = at[0] as i32 + 10;
        let rose = |k: i32| if k < 0 { 0 } else { (k + 1) / 3 };
        let hill: Vec<Run> = (0..80).flat_map(|k| {
            let top = 2400 + rose(k) + if (26..44).contains(&k) { 20 } else { 0 };
            (2400..top).flat_map(move |y| (low[2] - 6..low[2] + 24).map(move |z| Run { x0: from + k, x1: from + k + 1, y, z, kind: kind(CONCRETE, OWN) }))
        }).collect();
        bodies.ground.push(Edit::Runs(hill), false, None);
        let b = bodies.list.iter_mut().find(|b| b.id == striker).unwrap();
        (b.vel, b.asleep) = ([300.0, 0.0, 0.0], false);
        let woken = car(&mut bodies, [low[0], low[1] + 60, low[2] + 200]);
        assert!(bodies.place(woken, [at[0] + 15.0, at[1] + 1.0, at[2]], [0.0, 0.0, 0.0, 1.0]));
        let put = spot(&bodies, woken);
        let (by, foot) = (put[1] - at[1] - 1.0, (rose(25) - rose(at[0] as i32 + 15 - from)) as f32);
        assert!(put[0] - at[0] >= 40.0 && put[0] >= (from + 26) as f32, "it is put clear ahead of the striker ({:.1} ahead), where the wall stands", put[0] - at[0]);
        assert!((by - foot).abs() < 1.5, "the road at the wall's foot is {foot} cells higher than where it was, and the car is put {by:.1} higher");
    }

    /// A car that comes to life pitched up, as one going off a ramp is, with the car behind it coming up the ramp
    /// into its place: it is moved along the road until it is clear ahead of that car along the way the two lean, a
    /// car's length from it, which is further along the road than they were in each other. Moved by that way's part
    /// along the road, and only as far as they were in each other, it stopped short: on a street (17 degrees) the
    /// tries `clear` makes got it there, but pitched 30 degrees it was put 35.6 cells on where 42 is clear, and at 43
    /// degrees 29.7, apart from the other only across the way that one comes, under its line (#354's review).
    #[test]
    fn a_car_moved_out_ahead_while_pitched_up_is_clear_of_the_one_behind() {
        for degrees in [17.0f32, 30.0, 43.0] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let striker = car(&mut bodies, low);
            for _ in 0..150 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
            let at = spot(&bodies, striker);
            // Both pitched up so, nose high, well over the road; the one behind coming on along its own length.
            let (half, way) = (degrees.to_radians() / 2.0, [degrees.to_radians().cos(), degrees.to_radians().sin(), 0.0]);
            let rot = [0.0, 0.0, half.sin(), half.cos()];
            assert!(bodies.place(striker, [at[0], at[1] + 30.0, at[2]], rot));
            let b = bodies.list.iter_mut().find(|b| b.id == striker).unwrap();
            (b.vel, b.asleep) = (scale(way, 300.0), false);
            let woken = car(&mut bodies, [low[0], low[1] + 60, low[2] + 200]);
            assert!(bodies.place(woken, add([at[0], at[1] + 30.0, at[2]], scale(way, 15.0)), rot));
            let (mine, theirs) = (bodies.list.iter().find(|b| b.id == woken).unwrap(), bodies.list.iter().find(|b| b.id == striker).unwrap());
            let boxed = |b: &Body| Boxed::of(b, b.live.as_ref().unwrap().hull.as_ref().unwrap(), mine.pos);
            let moved = dot(sub(mine.pos, theirs.pos), way);
            assert!(moved >= 42.0, "pitched {degrees} degrees: it is put {moved:.1} cells ahead of the one behind along the way they lean, and a car is 42 long");
            let left = ahead(&boxed(mine), &boxed(theirs), sub(theirs.vel, mine.vel));
            assert!(left.is_none(), "pitched {degrees} degrees: it is still {:.2} cells in the one behind", left.map_or(0.0, |l| l.1));
        }
    }
}

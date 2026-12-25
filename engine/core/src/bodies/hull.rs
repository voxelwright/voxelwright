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
/// How round a vehicle's corners are seen from above (cells), and the most of its half width that may be (#2504). The
/// drawn cars are nearly as round: their paint goes 1 to 9 cm past it, one wide wedge's tail 17 cm, and a square bus or
/// cable car 11 to 24 cm. With 45 cm two cars that caught by half a metre still met nearly end on.
const CORNER: f32 = 7.0;
const CORNER_SHARE: f32 = 0.75;
/// Two corners that pass this near each other's middle, as a share of the two radii, across the way one comes at the
/// other faster than so many cells a second, are not a corner's catch but a hit nearly head on: met end to end.
const HEAD_ON: f32 = 0.45;
const HEAD_ON_FROM: f32 = 20.0;
/// How much of the way back a corner's catch pushes, of what the line between the two round corners has (#2504). By all
/// of it a car that caught a standing pickup by 20 cm left it 30 degrees aside, over the kerb and into a tree.
const SLIDE: f32 = 0.2;

pub(super) type CrushPlanes = ([Option<f32>; 3], [Option<f32>; 3]);

pub struct Hull {
    /// The box round its cells, in its own axes from its middle of mass: its middle, and half its size.
    mid: V,
    half: V,
    /// Uncrushed bounds, used for the cabin survival floor and to carry only damaged faces across a crop.
    original: (V, V),
    crushed: bool,
    /// Each of its cells: whether it is within the rectangle round the body's cells at its own height. The cabin is,
    /// and the boot, and the corner a tapered nose leaves empty; over the bonnet is not, where the body at that
    /// height is the cabin alone. By the body's own cells alone a point in the hollow cabin touched nothing; by its
    /// cells and what is shut between them, two tapered corners nested 4.7 cells into each other's outlines and
    /// travelled so (0.24 s, test/crash-stack.mjs): the telemetry measures outlines.
    inside: Vec<bool>,
    /// Waist/chassis Y band `[lo, hi]` in COM frame where slices span >= 85% of full X and Z extent, so pitched or
    /// tapered corners at body height never slip through empty corner cells while keeping air over bonnet/boot open.
    waist: [f32; 2],
}

impl Hull {
    pub fn of(b: &Body) -> Hull {
        let [sx, sy, sz] = b.size;
        let mut inside = vec![false; b.cells.len()];
        let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
        let mut slice_bounds = Vec::with_capacity(sy);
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
            slice_bounds.push((y, x1 - x0 + 1, z1 - z0 + 1));
        }
        let full_x = (hi[0] - lo[0]).max(1.0);
        let full_z = (hi[2] - lo[2]).max(1.0);
        let (mut waist_lo, mut waist_hi) = (f32::MAX, f32::MIN);
        for (y, wx, wz) in slice_bounds {
            if wx as f32 >= 0.85 * full_x && wz as f32 >= 0.85 * full_z {
                waist_lo = waist_lo.min(y as f32 - b.com[1]);
                waist_hi = waist_hi.max(y as f32 + 1.0 - b.com[1]);
            }
        }
        let (mid, half) = ([0, 1, 2].map(|a| (lo[a] + hi[a]) / 2.0 - b.com[a]), [0, 1, 2].map(|a| (hi[a] - lo[a]) / 2.0));
        Hull { mid, half, original: (sub(mid, half), add(mid, half)), crushed: false, inside, waist: [waist_lo, waist_hi] }
    }

    #[inline]
    #[cfg(test)]
    pub fn half(&self) -> V {
        self.half
    }

    #[inline]
    pub fn bounds(&self) -> (V, V) {
        (sub(self.mid, self.half), add(self.mid, self.half))
    }

    pub(super) fn is_crushed(&self) -> bool {
        self.crushed
    }

    /// Each damaged face's position in this hull's COM frame.
    pub(super) fn crush_planes(&self) -> CrushPlanes {
        let (lo, hi) = self.bounds();
        let (orig_lo, orig_hi) = self.original;
        (
            [0, 1, 2].map(|a| (lo[a] > orig_lo[a] + 1e-4).then_some(lo[a])),
            [0, 1, 2].map(|a| (hi[a] < orig_hi[a] - 1e-4).then_some(hi[a])),
        )
    }

    fn set_bounds(&mut self, lo: V, hi: V) {
        self.mid = scale(add(lo, hi), 0.5);
        self.half = scale(sub(hi, lo), 0.5);
        self.crushed = (lo, hi) != self.original;
    }

    /// Carry the struck faces into a rebuilt hull. A carve may cut past a dent or leave a piece entirely in the
    /// previously crushed region. Keep up to one cell of hull in that case so the surviving piece still collides.
    pub(super) fn keep_crush(&mut self, (old_lo, old_hi): CrushPlanes, shift: V) {
        let (mut lo, mut hi) = self.bounds();
        for a in 0..3 {
            let min_width = (hi[a] - lo[a]).min(1.0);
            if let Some(face) = old_lo[a] {
                lo[a] = (face - shift[a]).clamp(lo[a], hi[a] - min_width);
            }
            if let Some(face) = old_hi[a] {
                hi[a] = (face - shift[a]).clamp(lo[a] + min_width, hi[a]);
            }
        }
        self.set_bounds(lo, hi);
    }

    pub(super) fn clear_crush(&mut self) {
        let (lo, hi) = self.original;
        self.set_bounds(lo, hi);
    }

    /// Non-negative inward crush depth on each of the six box faces `[loX, loY, loZ, hiX, hiY, hiZ]`.
    pub(super) fn crush_depths(&self) -> [f32; 6] {
        let (lo, hi) = self.bounds();
        let (orig_lo, orig_hi) = self.original;
        [
            (lo[0] - orig_lo[0]).max(0.0),
            (lo[1] - orig_lo[1]).max(0.0),
            (lo[2] - orig_lo[2]).max(0.0),
            (orig_hi[0] - hi[0]).max(0.0),
            (orig_hi[1] - hi[1]).max(0.0),
            (orig_hi[2] - hi[2]).max(0.0),
        ]
    }

    /// Restores crushed box bounds from six non-negative inward face depths `[loX, loY, loZ, hiX, hiY, hiZ]`,
    /// preserving post-cut spans down to 1 cell (matching `keep_crush`; the 55% floor lives in `crush_local`).
    /// Returns false if any depth is non-finite.
    pub(super) fn restore_crush(&mut self, depths: [f32; 6]) -> bool {
        if depths.iter().any(|v| !v.is_finite()) {
            return false;
        }
        let (orig_lo, orig_hi) = self.original;
        let (mut lo, mut hi) = (orig_lo, orig_hi);
        for a in 0..3 {
            let span = orig_hi[a] - orig_lo[a];
            let min_span = 1.0f32.min(span);
            let max_crush = (span - min_span).max(0.0);
            let mut d_lo = depths[a].max(0.0);
            let mut d_hi = depths[a + 3].max(0.0);
            let sum = d_lo + d_hi;
            if sum > max_crush && sum > 0.0 {
                let s = max_crush / sum;
                d_lo *= s;
                d_hi *= s;
            }
            lo[a] = orig_lo[a] + d_lo;
            hi[a] = orig_hi[a] - d_hi;
        }
        self.set_bounds(lo, hi);
        true
    }

    /// Shorten the struck faces, as indicated by the outward local normal, keeping at least 55% of each span.
    pub(super) fn crush_local(&mut self, normal: V, depth: f32) {
        let (mut lo, mut hi) = self.bounds();
        let (orig_lo, orig_hi) = self.original;
        for a in 0..3 {
            let w = normal[a].abs();
            if w < 0.2 {
                continue;
            }
            let span = orig_hi[a] - orig_lo[a];
            let min_span = (span * 0.55).max(2.0).min(span);
            // One face remembers the deepest blow. Sliding along a wall for multiple steps cannot consume it again.
            if normal[a] > 0.0 {
                hi[a] = hi[a].min((orig_hi[a] - depth * w).max(lo[a] + min_span));
            } else {
                lo[a] = lo[a].max((orig_lo[a] + depth * w).min(hi[a] - min_span));
            }
        }
        self.set_bounds(lo, hi);
    }

    /// Fast check assuming `|point - self.mid| <= self.half + 1e-4` was already verified by SIMD filter.
    #[inline]
    fn holds_in_obb(&self, b: &Body, point: V) -> bool {
        if point[1] >= self.waist[0] - 1e-4 && point[1] <= self.waist[1] + 1e-4 {
            return true;
        }
        let c = [0, 1, 2].map(|a| ((point[a] + b.com[a]).floor() as i32).clamp(0, b.size[a] as i32 - 1) as usize);
        self.inside[b.at(c[0], c[1], c[2])]
    }

    pub(super) fn holds(&self, b: &Body, point: V) -> bool {
        if (0..3).any(|a| (point[a] - self.mid[a]).abs() > self.half[a] + 1e-4) {
            return false;
        }
        self.holds_in_obb(b, point)
    }

    /// Highest Y (COM frame) where `inside` is solid across `(cx, cz)` overlapping `[x0..=x1, z0..=z1]` in `b`'s grid.
    pub(super) fn local_top_y(&self, b: &Body, lo_x: f32, hi_x: f32, lo_z: f32, hi_z: f32) -> f32 {
        let [sx, sy, sz] = b.size;
        let x0 = ((lo_x + b.com[0]).floor() as i32).clamp(0, sx as i32 - 1) as usize;
        let x1 = ((hi_x + b.com[0]).floor() as i32).clamp(0, sx as i32 - 1) as usize;
        let z0 = ((lo_z + b.com[2]).floor() as i32).clamp(0, sz as i32 - 1) as usize;
        let z1 = ((hi_z + b.com[2]).floor() as i32).clamp(0, sz as i32 - 1) as usize;
        let max_y_idx = ((self.mid[1] + self.half[1] + b.com[1] - 1e-4).floor() as i32).clamp(0, sy as i32 - 1) as usize;
        let min_y_idx = ((self.mid[1] - self.half[1] + b.com[1]).floor() as i32).clamp(0, sy as i32 - 1) as usize;
        for y in (min_y_idx..=max_y_idx).rev() {
            for z in z0..=z1 {
                for x in x0..=x1 {
                    if self.inside[b.at(x, y, z)] {
                        return (y as f32 + 1.0 - b.com[1]).min(self.mid[1] + self.half[1]);
                    }
                }
            }
        }
        self.mid[1] + self.half[1]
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
        let ways = crate::math::quat_to_inv_rot_mat(b.rot);
        let mid_rot = add(
            add(scale(ways[0], hull.mid[0]), scale(ways[1], hull.mid[1])),
            scale(ways[2], hull.mid[2]),
        );
        Boxed { mid: add(sub(b.pos, from), mid_rot), ways, half: hull.half }
    }

    fn of_points(b: &Body, from: V) -> Boxed {
        let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
        for &p in &b.points {
            for a in 0..3 {
                lo[a] = lo[a].min(p[a]);
                hi[a] = hi[a].max(p[a]);
            }
        }
        let (local_mid, half) = if lo[0] <= hi[0] {
            (
                [0, 1, 2].map(|a| (lo[a] + hi[a]) * 0.5),
                [0, 1, 2].map(|a| ((hi[a] - lo[a]) * 0.5).max(0.25)),
            )
        } else {
            let h = [b.size[0] as f32 * 0.5, b.size[1] as f32 * 0.5, b.size[2] as f32 * 0.5];
            ([h[0] - b.com[0], h[1] - b.com[1], h[2] - b.com[2]], h)
        };
        let ways = crate::math::quat_to_inv_rot_mat(b.rot);
        let mid_rot = add(
            add(scale(ways[0], local_mid[0]), scale(ways[1], local_mid[1])),
            scale(ways[2], local_mid[2]),
        );
        Boxed { mid: add(sub(b.pos, from), mid_rot), ways, half }
    }

    /// How far it reaches from its middle along a way.
    #[inline]
    fn reach(&self, u: V) -> f32 {
        self.half[0] * dot(self.ways[0], u).abs()
            + self.half[1] * dot(self.ways[1], u).abs()
            + self.half[2] * dot(self.ways[2], u).abs()
    }

    /// Its eight corners, twelve edge midpoints, six face centers, and four mid-height flank quarter points.
    fn outer_points(&self) -> [V; 30] {
        let wx = scale(self.ways[0], self.half[0]);
        let wy = scale(self.ways[1], self.half[1]);
        let wz = scale(self.ways[2], self.half[2]);
        let mut out = [[0.0f32; 3]; 30];
        let mut idx = 0usize;
        for iz in -1..=1 {
            let pz = add(self.mid, scale(wz, iz as f32));
            for iy in -1..=1 {
                let pyz = add(pz, scale(wy, iy as f32));
                for ix in -1..=1 {
                    if ix == 0 && iy == 0 && iz == 0 {
                        continue;
                    }
                    out[idx] = add(pyz, scale(wx, ix as f32));
                    idx += 1;
                }
            }
        }
        let hx = scale(wx, 0.5);
        out[26] = add(add(self.mid, hx), wz);
        out[27] = add(sub(self.mid, hx), wz);
        out[28] = sub(add(self.mid, hx), wz);
        out[29] = sub(sub(self.mid, hx), wz);
        out
    }
}

/// Two vehicles met corner to corner, seen from above (#2504): the way the first is pushed off the second, how far
/// apart the two round corners are on the line between them (under 0, how far they are into each other), where between
/// them, and that line's way. The push is that way turned towards the side of the one it comes at (`SLIDE`).
///
/// By their boxes alone a car whose corner caught a parked one's by 10 cm met it square, end to end: at 55 mph it was
/// left with 29, as a head-on hit leaves it, and was thrown 66 degrees round. A real corner is round and slides off.
///
/// Nothing unless it is a corner of each that is nearest the other, and they come at each other (`v`, the first's speed
/// past the second) well off head on (`HEAD_ON`): two cars side by side that overlap by more than about 75 cm are met end
/// to end as they were, and so is a corner into a flat side. A metre's catch met by round corners threw the car round 50
/// degrees where end to end it turned 4 to 31, and left it no faster. Nothing either for two that lean, or one over the
/// other.
fn corners(a: &Boxed, b: &Boxed, v: V) -> Option<(V, f32, V, V)> {
    let up = [0.0, 1.0, 0.0];
    let d = sub(a.mid, b.mid);
    let (tall_a, tall_b) = (a.reach(up), b.reach(up));
    if a.ways[1][1] < 0.9 || b.ways[1][1] < 0.9 || tall_a + tall_b - d[1].abs() <= OVER * 2.0 * tall_a.min(tall_b) {
        return None;
    }
    let round = |x: &Boxed| CORNER.min(CORNER_SHARE * x.half[0].min(x.half[2]));
    let (ra, rb) = (round(a), round(b));
    let flat = |v: V| unit([v[0], 0.0, v[2]]);
    // The corner of `x` (its middle of rounding) nearest `to`, and whether `to` is off both the end and the side there.
    let nearest = |x: &Boxed, r: f32, to: V| -> (V, bool) {
        let from = sub(to, x.mid);
        [0, 2].into_iter().fold((x.mid, true), |(at, off), k| {
            let way = flat(x.ways[k]);
            let (along, half) = (dot(from, way), x.half[k] - r);
            (add(at, scale(way, half.copysign(along))), off && along.abs() > half)
        })
    };
    // Each one's corner nearest the other's: from the middles, then once more from the corner found.
    let (mut pa, mut pb) = (nearest(a, ra, b.mid).0, nearest(b, rb, a.mid).0);
    for _ in 0..2 {
        pa = nearest(a, ra, pb).0;
        pb = nearest(b, rb, pa).0;
    }
    if !nearest(a, ra, pb).1 || !nearest(b, rb, pa).1 {
        return None;
    }
    let gap = [pa[0] - pb[0], 0.0, pa[2] - pb[2]];
    let far = dot(gap, gap).sqrt();
    if far < 1e-3 {
        return None;
    }
    let go = (v[0] * v[0] + v[2] * v[2]).sqrt();
    let aside = (gap[0] * v[2] - gap[2] * v[0]).abs();
    if go > HEAD_ON_FROM && dot(gap, v) < 0.0 && aside < HEAD_ON * (ra + rb) * go {
        return None;
    }
    let n = scale(gap, 1.0 / far);
    let sep = far - ra - rb;
    let high = ((a.mid[1] - tall_a).max(b.mid[1] - tall_b) + (a.mid[1] + tall_a).min(b.mid[1] + tall_b)) * 0.5;
    let at = add(pb, scale(n, rb + sep * 0.5));
    let mut push = n;
    if go > HEAD_ON_FROM && dot(n, v) < 0.0 {
        let way = [v[0] / go, 0.0, v[2] / go];
        let back = dot(n, way);
        let side = sub(n, scale(way, back));
        let wide = dot(side, side).sqrt();
        if wide > 1e-3 {
            let back = back * SLIDE;
            push = add(scale(way, back), scale(side, (1.0 - back * back).sqrt() / wide));
        }
    }
    Some((push, sep, [at[0], high, at[2]], n))
}

/// The way to push the first of two boxes to part them, and how far they are into each other along it. Nothing if
/// they are apart. Of the ways the two face, up and down only when they share little of their height (`OVER`), and
/// never when `flat`:
///
/// - touching, the way they overlap least;
/// - one well inside the other (`INSIDE`: more than a step at any speed puts it), back the way it came in: the way
///   it would have taken least time to get so far at the speed `vel` the first closes on the second with. Tests both
///   signs of each axis so a fast car that crossed the other's midpoint is pushed back along `-vel`, never forward.
fn part(a: &Boxed, b: &Boxed, flat: bool, vel: V) -> Option<(V, f32)> {
    let d = sub(a.mid, b.mid);
    let up = [0.0, 1.0, 0.0];
    let share = OVER * (2.0 * a.reach(up)).min(2.0 * b.reach(up));
    let (mut least, mut soonest): (Option<(V, f32)>, Option<(V, f32, f32)>) = (None, None);
    for u in a.ways.iter().chain(&b.ways) {
        let along = dot(d, *u);
        let reach = a.reach(*u) + b.reach(*u);
        let over = reach - along.abs();
        if over <= 0.0 {
            return None;
        }
        if u[1].abs() > 0.7 && (flat || over > share) {
            continue;
        }
        let n_least = scale(*u, if along >= 0.0 { 1.0 } else { -1.0 });
        if least.is_none_or(|(_, o)| over < o) {
            least = Some((n_least, over));
        }
        for sign in [1.0f32, -1.0] {
            let n = scale(*u, sign);
            let closing = -dot(vel, n);
            if closing > CLOSING {
                let exit = reach - sign * along;
                let t = exit / closing;
                if soonest.is_none_or(|(_, _, best_t)| t < best_t) {
                    soonest = Some((n, exit, t));
                }
            }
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
///
/// `round` says whether they may touch by a round corner of each (`corners`), and after it whether they did. A pair
/// that first met end to end may not until it has been apart (`Meeting`): slowed by that blow its corners were round
/// again, the two went on into each other's boxes untouched, and what had held them straight was gone.
pub(super) fn meet(
    a: &Body,
    ha: &Hull,
    b: &Body,
    hb: &Hull,
    round: &mut bool,
    found: &mut Vec<(V, V, V, f32)>,
) -> Option<(V, f32)> {
    // Each point is worked out from its own body's middle, and from the other's by the one difference between the
    // two middles: never by way of a place counted from the origin (#321).
    let (box_a, box_b) = (Boxed::of(a, ha, a.pos), Boxed::of(b, hb, a.pos));
    let (n, over) = part(&box_a, &box_b, false, sub(a.vel, b.vel))?;
    let corner = if *round { corners(&box_a, &box_b, sub(a.vel, b.vel)) } else { None };
    *round = corner.is_some();
    if let Some((n, sep, at, _)) = corner {
        // Not yet touching, for all that their boxes are: `meet_speculative` sees them come.
        if sep > 0.0 {
            return None;
        }
        found.push((at, sub(at, sub(b.pos, a.pos)), n, 0.0));
        return Some((n, -sep));
    }
    let mut deepest = 0.0f32;
    for (one, mine, other, theirs, flip) in [(a, ha, b, hb, false), (b, hb, a, ha, true)] {
        // The one whose point it is leaves the other along `out`.
        let out = if flip { scale(n, -1.0) } else { n };
        let (own, boxed, apart) = (Boxed::of(one, mine, one.pos), Boxed::of(other, theirs, other.pos), sub(one.pos, other.pos));
        let other_r2 = other.radius * other.radius;
        let out_reach = boxed.reach(out);
        let [r0, r1, r2] = boxed.ways;
        let outer = own.outer_points();
        let mut test_slice = |pts: &[V]| {
            let chunks = pts.chunks_exact(4);
            let rem = chunks.remainder();
            for chunk in chunks {
                let arr = [chunk[0], chunk[1], chunk[2], chunk[3]];
                let (mut mask, froms, locals) = crate::simd::hull_points_filter_4(
                    apart, other_r2, r0, r1, r2, theirs.mid, theirs.half, &arr,
                );
                while mask != 0 {
                    let lane = mask.trailing_zeros() as usize;
                    mask &= mask - 1;
                    if theirs.holds_in_obb(other, locals[lane]) {
                        let from = froms[lane];
                        deepest = deepest.max((out_reach - dot(sub(from, boxed.mid), out)).clamp(0.0, over));
                        found.push(if flip { (from, arr[lane], n, 0.0) } else { (arr[lane], from, n, 0.0) });
                    }
                }
            }
            for &r in rem {
                let from = add(apart, r);
                if dot(from, from) > other_r2 {
                    continue;
                }
                let local = [dot(r0, from), dot(r1, from), dot(r2, from)];
                if !theirs.holds(other, local) {
                    continue;
                }
                deepest = deepest.max((out_reach - dot(sub(from, boxed.mid), out)).clamp(0.0, over));
                found.push(if flip { (from, r, n, 0.0) } else { (r, from, n, 0.0) });
            }
        };
        test_slice(&one.turned);
        test_slice(&outer);
    }
    (!found.is_empty()).then_some((n, deepest)).or_else(|| {
        // OBBs overlap (`part` returned `Some`) yet no sampled point landed in `holds`; synthesize a fallback contact
        // in the OBB overlap region so overlapping hulls always generate separating impulses and positional ease.
        let (ba, bb, apart) = (Boxed::of(a, ha, a.pos), Boxed::of(b, hb, a.pos), sub(b.pos, a.pos));
        let clamp_to = |pt: V, bx: &Boxed| -> V {
            (0..3).fold(bx.mid, |acc, k| add(acc, scale(bx.ways[k], dot(sub(pt, bx.mid), bx.ways[k]).clamp(-bx.half[k], bx.half[k]))))
        };
        let mid = scale(add(clamp_to(bb.mid, &ba), clamp_to(ba.mid, &bb)), 0.5);
        found.push((mid, sub(mid, apart), n, 0.0));
        Some((n, over))
    })
}

/// Exact 6-axis separating-interval TOI `[t_enter, t_exit]` between two OBBs `ba` and `bb` moving
/// at relative velocity `v_rel = v_a - v_b` over step `h`. Returns `(t_enter, hit_n, hit_sep)` where
/// `hit_n` pushes `ba` away from `bb` and `t_enter` is in `(0, h]`.
fn sweep_boxes(ba: &Boxed, bb: &Boxed, v_rel: V, h: f32) -> Option<(f32, V, f32)> {
    let d = sub(ba.mid, bb.mid);
    let mut t_enter = 0.0f32;
    let mut t_exit = h;
    let mut hit_n = [0.0f32; 3];
    let mut hit_sep = 0.0f32;
    let mut any_sep = false;
    for &u in ba.ways.iter().chain(&bb.ways) {
        let along = dot(d, u);
        let reach = ba.reach(u) + bb.reach(u);
        let v = dot(v_rel, u);
        if along > reach {
            any_sep = true;
            if v >= -1e-6 {
                return None;
            }
            let sep = along - reach;
            let t0 = sep / -v;
            let t1 = (along + reach) / -v;
            if t0 > t_enter {
                t_enter = t0;
                hit_n = u;
                hit_sep = sep;
            }
            t_exit = t_exit.min(t1);
        } else if along < -reach {
            any_sep = true;
            if v <= 1e-6 {
                return None;
            }
            let sep = -along - reach;
            let t0 = sep / v;
            let t1 = (-along + reach) / v;
            if t0 > t_enter {
                t_enter = t0;
                hit_n = scale(u, -1.0);
                hit_sep = sep;
            }
            t_exit = t_exit.min(t1);
        } else if v.abs() > 1e-6 {
            let t_out = if v > 0.0 { (reach - along) / v } else { (-reach - along) / v };
            t_exit = t_exit.min(t_out);
        }
        if t_enter > t_exit {
            return None;
        }
    }
    if !any_sep || t_enter <= 0.0 || t_enter > h || dot(hit_n, hit_n) < 0.5 {
        return None;
    }
    Some((t_enter, hit_n, hit_sep))
}

/// Caps a vehicle OBB's top to the solid hull height under `other_box`'s local XZ footprint so people
/// standing on or falling onto a bonnet/boot never collide with empty roof-height air above it.
fn capped_veh_box(veh: &Body, hull: &Hull, other_box: &Boxed) -> Boxed {
    let mut veh_box = Boxed::of(veh, hull, veh.pos);
    let other_local = back(veh.rot, sub(other_box.mid, veh_box.mid));
    let other_rx = other_box.reach(veh_box.ways[0]);
    let other_rz = other_box.reach(veh_box.ways[2]);
    let (hull_lo, hull_hi) = hull.bounds();
    let local_mid_x = hull.mid[0] + other_local[0];
    let local_mid_z = hull.mid[2] + other_local[2];
    let top_y = hull.local_top_y(veh, local_mid_x - other_rx, local_mid_x + other_rx, local_mid_z - other_rz, local_mid_z + other_rz);
    if top_y < hull_hi[1] - 0.1 {
        let new_half_y = ((top_y - hull_lo[1]) * 0.5).max(0.5);
        let new_mid_y = hull_lo[1] + new_half_y;
        veh_box.mid = turn(veh.rot, [hull.mid[0], new_mid_y, hull.mid[2]]);
        veh_box.half[1] = new_half_y;
    }
    veh_box
}

/// Swept speculative contact for two non-overlapping vehicle hulls approaching fast enough to
/// collide within `h` (#1496). Uses exact 6-axis separating-interval TOI (`[t_enter, t_exit]`) so
/// fast vehicles approaching head-on or T-boning emit a speculative contact `(ra, rb, n, -sep)`
/// before penetrating. Returns `Some(toi)` when a speculative contact was emitted. `round` as for `meet`.
pub(super) fn meet_speculative(
    a: &Body,
    ha: &Hull,
    b: &Body,
    hb: &Hull,
    h: f32,
    round: &mut bool,
    found: &mut Vec<(V, V, V, f32)>,
) -> Option<f32> {
    let v_rel = sub(a.vel, b.vel);
    if dot(v_rel, v_rel) * h * h < 0.25 {
        return None;
    }
    let (ba, bb) = (Boxed::of(a, ha, a.pos), Boxed::of(b, hb, a.pos));
    // Corner to corner, where the two are when they touch: looked for again from each place found, as the way changes.
    // Corners that do not come together in the step are a way the two stay apart, so nothing else of them meets in it.
    let (mut soon, mut moved) = (0.0f32, Boxed { ..ba });
    let mut tries = 0;
    while let Some((push, sep, at, n)) = if *round { corners(&moved, &bb, v_rel) } else { None } {
        let closing = -dot(v_rel, n);
        tries += 1;
        if tries > 6 || closing <= 1e-3 || soon + sep.max(0.0) / closing > h {
            return None;
        }
        soon += sep.max(0.0) / closing;
        if sep < 0.05 {
            found.push((sub(at, scale(v_rel, soon)), sub(at, sub(b.pos, a.pos)), push, dot(v_rel, push) * soon));
            return Some((soon / h).clamp(0.0, 1.0));
        }
        moved.mid = add(ba.mid, scale(v_rel, soon));
    }
    *round = false;
    let (t_enter, hit_n, hit_sep) = sweep_boxes(&ba, &bb, v_rel, h)?;
    // Emit contact points on the approaching faces at predicted contact time `t_enter`.
    let apart = sub(b.pos, a.pos);
    let ba_at = Boxed { mid: add(ba.mid, scale(v_rel, t_enter)), ..ba };
    let clamp_to = |pt: V, bx: &Boxed| -> V {
        (0..3).fold(bx.mid, |acc, k| {
            add(acc, scale(bx.ways[k], dot(sub(pt, bx.mid), bx.ways[k]).clamp(-bx.half[k], bx.half[k])))
        })
    };
    let mid_at = scale(add(clamp_to(bb.mid, &ba_at), clamp_to(ba_at.mid, &bb)), 0.5);
    let ra = sub(mid_at, scale(v_rel, t_enter));
    let rb = sub(mid_at, apart);
    found.push((ra, rb, hit_n, -hit_sep));
    Some((t_enter / h).clamp(0.0, 1.0))
}

/// Swept speculative TOI contact for a living vehicle's solid `Hull` approaching a non-hulled living
/// body (pedestrian/walker figure) fast enough to tunnel in a single 120 Hz step. Shares `meet_body`'s
/// `local_top_y` bonnet capping evaluated at the predicted contact footprint so people above the bonnet
/// are never hit by empty roof-height air. Emits `(ra, rb, n, -sep)` ordered by `veh_is_first`.
pub(super) fn meet_body_speculative(
    veh: &Body,
    hull: &Hull,
    other: &Body,
    h: f32,
    veh_is_first: bool,
    found: &mut Vec<(V, V, V, f32)>,
) -> Option<f32> {
    let v_rel = sub(veh.vel, other.vel);
    if dot(v_rel, v_rel) * h * h < 0.25 {
        return None;
    }
    let ba_full = Boxed::of(veh, hull, veh.pos);
    let bb = Boxed::of_points(other, veh.pos);
    let t_probe = if let Some((t_cand, _, _)) = sweep_boxes(&ba_full, &bb, v_rel, h) {
        t_cand
    } else if part(&bb, &ba_full, false, scale(v_rel, -1.0)).is_some() {
        0.0
    } else {
        return None;
    };
    let other_at = Boxed { mid: sub(bb.mid, scale(v_rel, t_probe)), ..bb };
    let ba = capped_veh_box(veh, hull, &other_at);
    let (t_enter, hit_n, hit_sep) = sweep_boxes(&ba, &bb, v_rel, h)?;
    let apart = sub(other.pos, veh.pos);
    let ba_at = Boxed { mid: add(ba.mid, scale(v_rel, t_enter)), ..ba };
    let clamp_to = |pt: V, bx: &Boxed| -> V {
        (0..3).fold(bx.mid, |acc, k| {
            add(acc, scale(bx.ways[k], dot(sub(pt, bx.mid), bx.ways[k]).clamp(-bx.half[k], bx.half[k])))
        })
    };
    let mid_at = scale(add(clamp_to(bb.mid, &ba_at), clamp_to(ba_at.mid, &bb)), 0.5);
    let r_veh = sub(mid_at, scale(v_rel, t_enter));
    let r_other = sub(mid_at, apart);
    if veh_is_first {
        found.push((r_veh, r_other, hit_n, -hit_sep));
    } else {
        found.push((r_other, r_veh, scale(hit_n, -1.0), -hit_sep));
    }
    Some((t_enter / h).clamp(0.0, 1.0))
}

/// Swept speculative TOI contact for a living vehicle's solid `Hull` approaching a felled post
/// (`other.felled.is_some()`). Unlike `meet_body_speculative`, this sweeps the post's actual surface
/// points against the vehicle OBB (rather than the post's enclosing AABB, which wraps empty air under
/// a lamp's overhang arm), projects contact leverage onto `post.on_its_line`, and emits all points tied
/// within `1e-2` of the earliest TOI so posts lying across the bumper get symmetric contacts.
pub(super) fn meet_post_speculative(
    veh: &Body,
    hull: &Hull,
    post: &Body,
    h: f32,
    veh_is_first: bool,
    found: &mut Vec<(V, V, V, f32)>,
) -> Option<f32> {
    let v_rel = sub(veh.vel, post.vel);
    if dot(v_rel, v_rel) * h * h < 0.25 {
        return None;
    }
    let rel_d_local = back(veh.rot, scale(v_rel, -h));
    let apart = sub(post.pos, veh.pos);
    let mut best_toi = f32::MAX;
    let mut hits: Vec<(f32, V, V, V, f32)> = Vec::new();
    let fallback_turned: Vec<V>;
    let post_pts: &[V] = if !post.turned.is_empty() {
        &post.turned
    } else {
        fallback_turned = post.points.iter().map(|&pt| turn(post.rot, pt)).collect();
        &fallback_turned
    };
    for &r_post in post_pts {
        let p_local = back(veh.rot, add(apart, r_post));
        let mut t_enter = 0.0f32;
        let mut t_exit = 1.0f32;
        let mut hit_axis = 0usize;
        let mut hit_sign = 0.0f32;
        let mut separated = false;
        let mut miss = false;
        for a in 0..3 {
            let lo = hull.mid[a] - hull.half[a];
            let hi = hull.mid[a] + hull.half[a];
            let d = rel_d_local[a];
            if p_local[a] < lo {
                separated = true;
                if d <= 1e-6 {
                    miss = true;
                    break;
                }
                let t0 = (lo - p_local[a]) / d;
                let t1 = (hi - p_local[a]) / d;
                if t0 > t_enter {
                    t_enter = t0;
                    hit_axis = a;
                    hit_sign = 1.0;
                }
                t_exit = t_exit.min(t1);
            } else if p_local[a] > hi {
                separated = true;
                if d >= -1e-6 {
                    miss = true;
                    break;
                }
                let t0 = (hi - p_local[a]) / d;
                let t1 = (lo - p_local[a]) / d;
                if t0 > t_enter {
                    t_enter = t0;
                    hit_axis = a;
                    hit_sign = -1.0;
                }
                t_exit = t_exit.min(t1);
            } else if d.abs() > 1e-6 {
                let t_out = if d > 0.0 { (hi - p_local[a]) / d } else { (lo - p_local[a]) / d };
                t_exit = t_exit.min(t_out);
            }
            if t_enter > t_exit {
                miss = true;
                break;
            }
        }
        if miss || !separated || t_enter <= 0.0 || t_enter > 1.0 || hit_sign == 0.0 || t_enter > best_toi + 1e-2 {
            continue;
        }
        let hit_local = add(p_local, scale(rel_d_local, t_enter));
        let mut probe = hit_local;
        probe[hit_axis] += hit_sign * 0.5;
        if !hull.holds_in_obb(veh, probe) {
            continue;
        }
        let mut n_local = [0.0f32; 3];
        n_local[hit_axis] = hit_sign;
        let hit_n = turn(veh.rot, n_local);
        let closing = -dot(v_rel, hit_n);
        if closing <= 1e-3 {
            continue;
        }
        let sep = (t_enter * h * closing).max(0.0);
        let r_line = post.on_its_line(r_post);
        let r_veh = turn(veh.rot, hit_local);
        if t_enter < best_toi {
            best_toi = t_enter;
        }
        hits.push((t_enter, r_veh, r_line, hit_n, sep));
    }
    if hits.is_empty() {
        return None;
    }
    for (toi, r_veh, r_other, hit_n, sep) in hits {
        if toi > best_toi + 1e-2 {
            continue;
        }
        if veh_is_first {
            found.push((r_veh, r_other, hit_n, -sep));
        } else {
            found.push((r_other, r_veh, scale(hit_n, -1.0), -sep));
        }
    }
    Some(best_toi.clamp(0.0, 1.0))
}

/// Collides a living vehicle's solid `Hull` against a non-hulled living body (e.g. a player `figure` or `ghost`) so
/// people cannot walk through open doors/windows into hollow vehicle cabins, while still allowing standing on bonnets
/// and roofs (`local_top_y`). Emits contacts as `(ra, rb, n, depth)` ordered by `veh_is_first`.
pub(super) fn meet_body(veh: &Body, hull: &Hull, other: &Body, veh_is_first: bool, found: &mut Vec<(V, V, V, f32)>) {
    let other_box = Boxed::of_points(other, veh.pos);
    let veh_box = capped_veh_box(veh, hull, &other_box);

    let Some((n_out, over)) = part(&other_box, &veh_box, false, sub(other.vel, veh.vel)) else { return };
    // `n_out` pushes `other` away from `veh`. Contacts in `found` must push body `i` (`a` if `veh_is_first`, else `other`).
    let n_pair = if veh_is_first { scale(n_out, -1.0) } else { n_out };
    let push_contact = |from_veh: V, r_other: V, depth: f32, found: &mut Vec<(V, V, V, f32)>| {
        if veh_is_first {
            found.push((from_veh, r_other, n_pair, depth));
        } else {
            found.push((r_other, from_veh, n_pair, depth));
        }
    };

    let own_other = Boxed::of_points(other, other.pos);
    let apart = sub(other.pos, veh.pos);
    let before = found.len();
    let veh_r2 = veh.radius * veh.radius;
    let out_reach = veh_box.reach(n_out);
    let [r0, r1, r2] = veh_box.ways;
    let outer = own_other.outer_points();
    let mid_arr = [own_other.mid];
    let mut test_slice = |pts: &[V]| {
        let chunks = pts.chunks_exact(4);
        let rem = chunks.remainder();
        for chunk in chunks {
            let arr = [chunk[0], chunk[1], chunk[2], chunk[3]];
            let (mut mask, froms, locals) = crate::simd::hull_points_filter_4(
                apart, veh_r2, r0, r1, r2, hull.mid, hull.half, &arr,
            );
            while mask != 0 {
                let lane = mask.trailing_zeros() as usize;
                mask &= mask - 1;
                if hull.holds_in_obb(veh, locals[lane]) {
                    let from_veh = froms[lane];
                    let depth = (out_reach - dot(sub(from_veh, veh_box.mid), n_out)).clamp(0.0, over);
                    push_contact(from_veh, arr[lane], depth, found);
                }
            }
        }
        for &r_other in rem {
            let from_veh = add(apart, r_other);
            if dot(from_veh, from_veh) > veh_r2 {
                continue;
            }
            let local = [dot(r0, from_veh), dot(r1, from_veh), dot(r2, from_veh)];
            if !hull.holds(veh, local) {
                continue;
            }
            let depth = (out_reach - dot(sub(from_veh, veh_box.mid), n_out)).clamp(0.0, over);
            push_contact(from_veh, r_other, depth, found);
        }
    };
    test_slice(&other.turned);
    test_slice(&outer);
    test_slice(&mid_arr);
    if found.len() == before {
        let clamp_to = |pt: V, bx: &Boxed| -> V {
            (0..3).fold(bx.mid, |acc, k| add(acc, scale(bx.ways[k], dot(sub(pt, bx.mid), bx.ways[k]).clamp(-bx.half[k], bx.half[k]))))
        };
        let mid_veh = scale(add(clamp_to(other_box.mid, &veh_box), clamp_to(veh_box.mid, &other_box)), 0.5);
        push_contact(mid_veh, sub(mid_veh, apart), over, found);
    }
}

/// Collides a vehicle's solid `Hull` against a post that fell (`Body::felled`), long and thin. Cell by cell it went
/// through the shell of the car and lay in the cabin, where there is nothing to touch. Each of its points inside the
/// hull leaves by the nearest way out: the top of the car there, a side or an end, or the underside it was driven over
/// by, and is pushed on the post's middle line (`Body::on_its_line`). Never along the post itself, which is no way out
/// of anything, and of two facing sides only the one the whole of it is nearer, or they would hold it between them.
/// Contacts as `meet_body`'s.
pub(super) fn meet_post(veh: &Body, hull: &Hull, post: &Body, veh_is_first: bool, found: &mut Vec<(V, V, V, f32)>) {
    /// Under the car, and not in it, as far up as this (cells).
    const UNDER: f32 = 2.0;
    let apart = sub(post.pos, veh.pos);
    let (lo, _) = hull.bounds();
    let along = back(veh.rot, turn(post.rot, [0.0, 1.0, 0.0]));
    let sides = [[1.0f32, 0.0, 0.0], [-1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, 0.0, -1.0]];
    let mut within: Vec<(V, V, f32, f32, [f32; 4])> = Vec::new();
    let mut all = [0.0f32; 4];
    for &r in &post.turned {
        let from = add(apart, r);
        if dot(from, from) > veh.radius * veh.radius {
            continue;
        }
        let p = back(veh.rot, from);
        if !hull.holds(veh, p) {
            continue;
        }
        let out = sides.map(|way| {
            let far = (2.0 * dot(hull.half, way.map(f32::abs))).ceil() as i32 + 1;
            (1..far).map(|k| k as f32).find(|&k| !hull.holds(veh, add(p, scale(way, k)))).unwrap_or(far as f32)
        });
        (0..4).for_each(|k| all[k] += out[k]);
        let r = post.on_its_line(r);
        within.push((add(apart, r), r, hull.local_top_y(veh, p[0], p[0], p[2], p[2]) - p[1], p[1] - lo[1], out));
    }
    let open = [0, 1, 2, 3].map(|k| dot(sides[k], along).abs() < 0.8 && all[k] <= all[k ^ 1]);
    for (from, r, top, bottom, out) in within {
        let mut least = if bottom < UNDER { ([0.0, -1.0, 0.0], bottom) } else { ([0.0, 1.0, 0.0], top) };
        for k in (0..4).filter(|&k| open[k]) {
            if out[k] < least.1 {
                least = (sides[k], out[k]);
            }
        }
        let n = turn(veh.rot, least.0);
        found.push(if veh_is_first { (from, r, scale(n, -1.0), least.1) } else { (r, from, n, least.1) });
    }
}

/// Collides a vehicle's solid `Hull` against a post that stands (a lamp, a sign or a pole of the street), `foot` its foot
/// counted as the vehicle's middle is. A vehicle's points are some cells apart and a post is three across: it went
/// between them, through the bumper, and stood in the bonnet of the car it had stopped. Met at some heights of the
/// vehicle, so that it does not pitch, and by one way for all: the face the post is least far in by. Contacts as the
/// world's, the second place unused.
pub(super) fn meet_standing(veh: &Body, hull: &Hull, foot: V, high: f32, thick: f32, found: &mut Vec<(V, V, V, f32)>) {
    let up = back(veh.rot, [0.0, 1.0, 0.0]);
    let on_end = (0..3).max_by(|&a, &b| up[a].abs().total_cmp(&up[b].abs())).unwrap();
    // From where the post comes into the vehicle's box to where it leaves it, as heights over the vehicle's middle. (On a
    // street as steep as SF's its nose is cells lower than its middle: looked for round the middle's height, the post
    // went by over the bonnet.)
    let level = back(veh.rot, [foot[0] - veh.pos[0], 0.0, foot[2] - veh.pos[2]]);
    let (mut low, mut top) = (foot[1] - veh.pos[1], foot[1] + high - veh.pos[1]);
    for a in 0..3 {
        let (off, far) = (hull.mid[a] - level[a], hull.half[a] + if a == on_end { 0.0 } else { thick });
        if up[a].abs() < 1e-4 {
            if off.abs() > far {
                return;
            }
            continue;
        }
        let (one, other) = ((off - far) / up[a], (off + far) / up[a]);
        (low, top) = (low.max(one.min(other)), top.min(one.max(other)));
    }
    if low >= top {
        return;
    }
    let mut within: Vec<(V, [f32; 6])> = Vec::with_capacity(5);
    for share in [0.1f32, 0.3, 0.5, 0.7, 0.9] {
        let from = [foot[0] - veh.pos[0], low + share * (top - low), foot[2] - veh.pos[2]];
        let p = back(veh.rot, from);
        // How far each face is from the side of the post that is deepest behind it; none where that is clear of it.
        let mut out = [f32::MAX; 6];
        for (k, far) in out.iter_mut().enumerate().filter(|(k, _)| k / 2 != on_end) {
            let mut way = [0.0f32; 3];
            way[k / 2] = if k % 2 == 0 { 1.0 } else { -1.0 };
            let deep = add(p, scale(way, -thick));
            if !hull.holds(veh, deep) {
                continue;
            }
            let most = 2.0 * hull.half[k / 2] + 1.0;
            let (mut inner, mut outer) = (0.0f32, 1.0f32);
            while outer < most && hull.holds(veh, add(deep, scale(way, outer))) {
                (inner, outer) = (outer, outer + 1.0);
            }
            for _ in 0..5 {
                let half = (inner + outer) * 0.5;
                if hull.holds(veh, add(deep, scale(way, half))) { inner = half } else { outer = half }
            }
            *far = outer;
        }
        within.push((from, out));
    }
    // The way all leave by: the least of the faces' deepest.
    let of = |k: usize| within.iter().map(|(_, out)| out[k]).filter(|&d| d < f32::MAX).fold(0.0f32, f32::max);
    let Some((k, _)) = (0..6).map(|k| (k, of(k))).filter(|&(_, d)| d > 0.0).min_by(|a, b| a.1.total_cmp(&b.1)) else { return };
    let mut way = [0.0f32; 3];
    way[k / 2] = if k % 2 == 0 { 1.0 } else { -1.0 };
    let n = turn(veh.rot, way);
    let n = unit([-n[0], 0.0, -n[2]]);
    for (from, out) in within.into_iter().filter(|(_, out)| out[k] < f32::MAX) {
        found.push((from, [0.0; 3], n, out[k]));
    }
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
    fn along(&mut self, at: usize, by: V) -> V {
        let from = self.list[at].pos;
        let o = self.origin;
        let far = (by[0] * by[0] + by[2] * by[2]).sqrt();
        // How high the ground is under a place, looked for from eight cells over it: nothing if the look begins in
        // the solid, or finds none.
        let mut top = |p: V| living::ray(&mut self.ground, o, add(p, [0.0, 8.0, 0.0]), [0.0, -1.0, 0.0], 48.0).filter(|&down| down > 0.0).map(|down| p[1] + 8.0 - down);
        let treads = (far / TREAD).ceil().max(1.0) as usize;
        let (clear_frac, rise) = match top(from) {
            Some(first) => {
                let mut ground = first;
                let mut clear_frac = 0.0f32;
                for k in 1..=treads {
                    let frac = k as f32 / treads as f32;
                    // Looked for from as high over the last tread as the car's middle was over the first.
                    let p = add(from, scale(by, frac));
                    // A wall, a drop, or no ground at all: stop before the obstacle rather than teleporting into it.
                    let Some(next) = top([p[0], from[1] + ground - first, p[2]]).filter(|next| (next - ground).abs() <= KERB) else { break };
                    ground = next;
                    clear_frac = frac;
                }
                (clear_frac, ground - first)
            }
            None => {
                let probe = o.cell(add(from, [0.0, 8.0, 0.0]));
                let in_solid = self.ground.stops(probe[0], probe[1], probe[2]);
                (if in_solid { 0.0 } else { 1.0 }, 0.0)
            }
        };
        let moved_by = scale(by, clear_frac);
        let most = GRADE * far * clear_frac;
        self.list[at].prev_pose = None;
        self.list[at].pos = add(add(from, moved_by), [0.0, rise.clamp(-most, most), 0.0]);
        moved_by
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
                    let actual = self.along(at, by);
                    if dot(actual, actual) < 0.01 {
                        break;
                    }
                    way = add(way, actual);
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
            assert!(put[0] > at[0] + 15.0 && put[0] < x0 as f32, "a wall {high} cells high: it stops before the wall at {x0} instead of teleporting inside ({:.1})", put[0]);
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
        let rose_x = (put[0] as i32 - from).clamp(0, 25);
        let (by, foot) = (put[1] - at[1] - 1.0, (rose(rose_x) - rose(at[0] as i32 + 15 - from)) as f32);
        // Previously this test checked `put[0] >= from + 26` because `along()` kept horizontal travel after breaking
        // on the wall, teleporting woken cars deep inside building walls (`vehicle_in_solid`). Now it stops at the
        // wall's foot while preserving the climb made up to that point.
        assert!(put[0] > at[0] + 15.0 && put[0] < (from + 26) as f32, "it stops before the wall at {} instead of teleporting inside ({:.1})", from + 26, put[0]);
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

    #[test]
    fn crushed_tbone_and_offset_hulls_always_produce_contacts_in_meet() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let a_id = car(&mut bodies, low);
        let b_id = car(&mut bodies, [low[0] + 60, low[1], low[2]]);
        for _ in 0..60 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        // T-bone and crush both hulls so sparse corners miss `holds()`, forcing face-center / fallback contacts.
        let rot90 = [0.0, std::f32::consts::FRAC_1_SQRT_2, 0.0, std::f32::consts::FRAC_1_SQRT_2];
        let pa = spot(&bodies, a_id);
        assert!(bodies.place(b_id, [pa[0] + 2.0, pa[1] + 2.5, pa[2] + 14.0], rot90));
        for id in [a_id, b_id] {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            let h = b.live.as_mut().unwrap().hull.as_mut().unwrap();
            h.crush_local([1.0, 0.0, 0.0], 14.0);
            h.crush_local([-1.0, 0.0, 0.0], 14.0);
        }
        let a = bodies.list.iter().find(|b| b.id == a_id).unwrap();
        let b = bodies.list.iter().find(|b| b.id == b_id).unwrap();
        let ha = a.live.as_ref().unwrap().hull.as_ref().unwrap();
        let hb = b.live.as_ref().unwrap().hull.as_ref().unwrap();
        let mut found = Vec::new();
        let res = meet(a, ha, b, hb, &mut true, &mut found);
        assert!(res.is_some() && !found.is_empty(), "overlapping crushed/T-boned hulls must never return empty contacts");
    }

    #[test]
    fn deeply_penetrated_fast_car_past_midpoint_pushes_back_against_velocity() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let a_id = car(&mut bodies, low);
        let b_id = car(&mut bodies, [low[0] + 120, low[1], low[2]]);
        for _ in 0..60 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let pb = spot(&bodies, b_id);
        // Place `a` 4 cells PAST `b`'s midpoint (`along > 0`), still overlapping deeply (`over >= INSIDE`), moving at +400 cells/s.
        assert!(bodies.place(a_id, [pb[0] + 4.0, pb[1], pb[2]], [0.0, 0.0, 0.0, 1.0]));
        let a = bodies.list.iter().find(|b| b.id == a_id).unwrap();
        let b = bodies.list.iter().find(|b| b.id == b_id).unwrap();
        let ha = a.live.as_ref().unwrap().hull.as_ref().unwrap();
        let hb = b.live.as_ref().unwrap().hull.as_ref().unwrap();
        let (n, far) = part(&Boxed::of(a, ha, a.pos), &Boxed::of(b, hb, a.pos), false, [400.0, 0.0, 0.0]).expect("boxes overlap");
        assert!(n[0] < -0.9 && far > 40.0, "past midpoint at +400 cells/s must push BACK along -X, not forward through (n={n:?}, far={far})");
    }

    #[test]
    fn along_stops_before_building_wall_instead_of_teleporting_inside() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        for _ in 0..120 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let at = spot(&bodies, id);
        let wall_x0 = at[0] as i32 + 12;
        let wall: Vec<Run> = (2400..2440)
            .flat_map(|y| (low[2] - 10..low[2] + 30).map(move |z| Run { x0: wall_x0, x1: wall_x0 + 30, y, z, kind: kind(CONCRETE, OWN) }))
            .collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
        let moved = bodies.along(idx, [40.0, 0.0, 0.0]);
        let after = spot(&bodies, id);
        assert!(after[0] < wall_x0 as f32 && moved[0] < 12.0, "along() must stop before wall at {wall_x0}, got x={:.2}, moved={moved:?}", after[0]);
    }
}

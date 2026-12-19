//! A rolling vehicle driven along a line by the solver itself (#712: the intro's K3 before the player takes it).
//!
//! The page gives a line (the world's cells, x and z, in the order driven), how far right of it to hold (a lane) and
//! a speed. Every substep, before the motor reads what it is told, the pilot works out the wheel angle and the throttle
//! from where the car is then: a phone at 20 frames a second steers as a desk at 120 does. It sets the front wheels'
//! angle itself (no stick, no dead zone, no steering ramp), as three terms:
//!
//! - **the bend ahead** (feed-forward): the angle a car of this wheelbase needs to follow the line's curvature, read
//!   over `BEND_HALF` either side of a point a little ahead, so a kink of a few degrees every 10 m reads as the bend it
//!   belongs to and not as a jerk;
//! - **the heading**: the angle between where the car's velocity points and the line's way there (the velocity, not
//!   the body: at speed a car runs with a slip angle, and steering its nose onto the line drifts it wide);
//! - **the distance off** (Stanley): `atan(CROSS * e / (v + CROSS_SOFT))`, which closes on the lane at a rate that
//!   does not grow with speed.
//!
//! Its speed is the one asked, or less where a bend within braking distance asks for less (`LAT_A`, `BRAKE_A`).
//! A pilot told to follow another body (`Bodies::follow`, the intro's police behind the K3) holds a gap behind it
//! instead: the lead is put on this pilot's own line where it is each substep (not read off the lead's pilot, which a
//! car the player drives has none of), and the speed asked is the lead's along the line plus a closing term on the gap
//! (`FOLLOW_GAIN`, at most `FOLLOW_OVER` over and `FOLLOW_UNDER` under), never over the speed asked, which is then a cap.
//! A vehicle given a pilot is the pilot's until it is taken off (`Bodies::pilot` with no line and a negative speed),
//! whatever the page tells it meanwhile: the player's input takes over at handover only by the pilot being cleared.

#[cfg(test)]
use super::*;

/// How far either side of a point the line's turn is read for its curvature (cells): 15 m, longer than the survey's
/// short kinks (2-5 degrees every 10-20 m) and shorter than the tightest bend on the chase (R 186 m).
const BEND_HALF: f64 = 150.0;
/// How far ahead of the front axle the bend is read, in seconds at the speed now (the steering takes that long to act).
const BEND_AHEAD_S: f32 = 0.25;
/// The Stanley gain (1/s) and its softening speed (cells a second): 1 m off at 40 m/s asks for 2.9 degrees.
const CROSS: f32 = 2.0;
const CROSS_SOFT: f32 = 30.0;
/// Yaw damping: steers against a yaw rate beyond what the line's bend asks (seconds).
const YAW_DAMP: f32 = 0.06;
/// The sideways grip a bend is taken at (cells a second squared, about 0.6 g) and the braking it is slowed by.
const LAT_A: f32 = 60.0;
const BRAKE_A: f32 = 55.0;
/// Maximum braking-lookahead distance (cells, 10 km): prevents extreme/infinite speeds from stalling the worker.
const MAX_LOOKAHEAD: f64 = 100_000.0;

/// How fast the lane held moves to a new one (cells a second across: 2 m/s, a lane change in under two seconds).
const SHIFT_SPEED: f32 = 20.0;
/// The throttle's gain on the speed error (per cell a second).
const GAIN: f32 = 0.06;
/// Following (`Follow`): how hard the gap is closed (1/s), and the most over and under the lead's speed it asks for
/// that (cells a second: 25 and 20 m/s). 10 m short of the gap asks 12 m/s more.
const FOLLOW_GAIN: f32 = 1.2;
const FOLLOW_OVER: f32 = 250.0;
const FOLLOW_UNDER: f32 = 200.0;

/// A body followed at a gap (`Bodies::follow`).
pub struct Follow {
    /// The body followed, and how far behind its middle this car's front axle is held (cells along the line).
    pub lead: u32,
    pub gap: f32,
    /// Where the lead is this substep (world cells, x z) and its velocity (cells a second, x z), set by the solver
    /// before the pilot flies; None when it is gone (the pilot then holds the speed asked).
    pub at: Option<([f64; 2], [f32; 2])>,
    /// The segment the lead was last put on (a search starts there); 0 before the first.
    seg: usize,
    /// Cells along the line the lead was last put at, and the gap's error then (cells, + this car is too far back).
    pub s: f64,
    pub err: f32,
}

impl Follow {
    pub fn new(lead: u32, gap: f32) -> Follow {
        Follow { lead, gap: if gap.is_finite() { gap.max(0.0) } else { 0.0 }, at: None, seg: 0, s: 0.0, err: 0.0 }
    }
}

pub struct Pilot {
    /// The line in the world's cells, and the cells driven at each of its points.
    x: Vec<f64>,
    z: Vec<f64>,
    at: Vec<f64>,
    /// Cells right of the line to hold, asked and now (moved towards the asked at `SHIFT_SPEED`).
    pub offset: f32,
    offset_now: f32,
    /// Cells a second asked; 0 stops it.
    pub speed: f32,
    /// The segment the car was last on (a search starts there; 0 before the first, which searches the whole line: a
    /// car piloted kilometres along it), and the cells driven to the front axle's point.
    seg: usize,
    pub s: f64,
    /// Cells right of the lane's line the front axle is (for a check).
    pub off: f32,
    /// The wheel angle and throttle it last asked (radians, -1 to 1).
    pub steer: f32,
    pub go: f32,
    /// A body followed at a gap, if any.
    pub follow: Option<Follow>,
}

impl Pilot {
    /// A pilot on a line of x, z pairs (world cells). None for a line of fewer than two distinct points.
    pub fn new(line: &[f32], offset: f32, speed: f32) -> Option<Pilot> {
        let (mut x, mut z, mut at): (Vec<f64>, Vec<f64>, Vec<f64>) = (Vec::new(), Vec::new(), Vec::new());
        for p in line.as_chunks::<2>().0 {
            let (px, pz) = (p[0] as f64, p[1] as f64);
            if !px.is_finite() || !pz.is_finite() {
                return None;
            }
            if let (Some(&lx), Some(&lz)) = (x.last(), z.last()) {
                let d: f64 = ((px - lx) * (px - lx) + (pz - lz) * (pz - lz)).sqrt();
                if d < 0.5 {
                    continue;
                }
                at.push(at.last().copied().unwrap_or(0.0) + d);
            } else {
                at.push(0.0);
            }
            x.push(px);
            z.push(pz);
        }
        if x.len() < 2 {
            return None;
        }
        let offset = if offset.is_finite() { offset } else { 0.0 };
        Some(Pilot { x, z, at, offset, offset_now: offset, speed: speed.max(0.0), seg: 0, s: 0.0, off: 0.0, steer: 0.0, go: 0.0, follow: None })
    }

    /// The line's length (cells).
    pub fn length(&self) -> f64 {
        *self.at.last().unwrap_or(&0.0)
    }

    /// Where `s` cells along the line is, and the line's unit way there.
    fn point(&self, s: f64) -> (f64, f64, f64, f64) {
        let n = self.x.len();
        let s = s.clamp(0.0, self.length());
        let mut i = 1;
        // (A short walk from the cursor: `s` is near the car.)
        if self.seg > 0 && self.at[self.seg.min(n - 1) - 1] <= s {
            i = self.seg.min(n - 1);
        }
        while i < n - 1 && self.at[i] < s {
            i += 1;
        }
        while i > 1 && self.at[i - 1] > s {
            i -= 1;
        }
        let seg = (self.at[i] - self.at[i - 1]).max(1e-6);
        let f = (s - self.at[i - 1]) / seg;
        let (dx, dz) = ((self.x[i] - self.x[i - 1]) / seg, (self.z[i] - self.z[i - 1]) / seg);
        (self.x[i - 1] + (self.x[i] - self.x[i - 1]) * f, self.z[i - 1] + (self.z[i] - self.z[i - 1]) * f, dx, dz)
    }

    /// The line's way `s` cells along it, as an angle (radians, atan2(z, x)).
    fn way(&self, s: f64) -> f64 {
        let (_, _, dx, dz) = self.point(s);
        dz.atan2(dx)
    }

    /// The line's curvature at `s` (1/cells, + bending right of travel), read over `BEND_HALF` either side.
    fn bend(&self, s: f64) -> f32 {
        if !s.is_finite() {
            return 0.0;
        }
        let (a, b) = ((s - BEND_HALF).max(0.0), (s + BEND_HALF).min(self.length()));
        if b - a < 1.0 {
            return 0.0;
        }
        let raw_turn = self.way(b) - self.way(a);
        if !raw_turn.is_finite() {
            return 0.0;
        }
        let mut turn = (raw_turn + std::f64::consts::PI).rem_euclid(std::f64::consts::TAU) - std::f64::consts::PI;
        if turn == -std::f64::consts::PI && raw_turn > 0.0 {
            turn = std::f64::consts::PI;
        }
        // (x east, z south: a way turning from +x towards +z turns to the right of travel.)
        (turn / (b - a)) as f32
    }

    /// Projects a place (world cells) onto the line near the cursor: cells along, and cells right of the line.
    fn project(&mut self, px: f64, pz: f64) -> (f64, f64) {
        let (seg, s, right) = self.project_near(self.seg, px, pz);
        self.seg = seg;
        (s, right)
    }

    /// Projects a place onto the line near segment `seg` (the whole line for 0): the segment, cells along, cells right.
    fn project_near(&self, seg: usize, px: f64, pz: f64) -> (usize, f64, f64) {
        let n = self.x.len();
        let (lo, hi) = if seg == 0 { (1, n - 1) } else { (seg.saturating_sub(4).max(1), (seg + 12).min(n - 1)) };
        let mut best = (f64::INFINITY, seg.max(1), 0.0, 0.0);
        for i in lo..=hi {
            let (ax, az, bx, bz) = (self.x[i - 1], self.z[i - 1], self.x[i], self.z[i]);
            let seg = (self.at[i] - self.at[i - 1]).max(1e-6);
            let (dx, dz) = ((bx - ax) / seg, (bz - az) / seg);
            let t = ((px - ax) * dx + (pz - az) * dz).clamp(0.0, seg);
            let (qx, qz) = (ax + dx * t, az + dz * t);
            let d = (px - qx) * (px - qx) + (pz - qz) * (pz - qz);
            if d < best.0 {
                // Right of travel is (-dz, dx).
                best = (d, i, self.at[i - 1] + t, (px - qx) * -dz + (pz - qz) * dx);
            }
        }
        (best.1, best.2, best.3)
    }

    /// One substep: from the car's front axle (world cells), its velocity along the ground (cells a second), its yaw
    /// rate (radians a second, + turning right) and its wheelbase, the wheel angle (radians, + right) and the throttle
    /// (-1 to 1: below 0 brakes).
    pub fn fly(&mut self, front: [f64; 2], vel: [f32; 2], yaw_rate: f32, wheelbase: f32, h: f32) -> (f32, f32) {
        let step = SHIFT_SPEED * h;
        self.offset_now += (self.offset - self.offset_now).clamp(-step, step);
        let (s, right) = self.project(front[0], front[1]);
        self.s = s;
        let e = (right - self.offset_now as f64) as f32;
        self.off = e;
        let (vx, vz) = (vel[0] as f64, vel[1] as f64);
        let v64 = (vx * vx + vz * vz).sqrt();
        let v_finite = v64.is_finite();
        let v = if v_finite { v64 as f32 } else { 0.0 };
        // The bend a little ahead, made the lane's own: a lane `d` right of a line bending right runs on a radius `d` shorter.
        let k_line = self.bend(s + (v * BEND_AHEAD_S) as f64);
        let k = k_line / (1.0 - k_line * self.offset_now).max(0.2);
        let (_, _, dx, dz) = self.point(s);
        // The way the car goes: its velocity, or (barely moving) the line's.
        let (gx, gz) = if v_finite && v64 > 15.0 { ((vx / v64) as f32, (vz / v64) as f32) } else { (dx as f32, dz as f32) };
        // Positive when the line's way is to the right of the car's.
        let heading = (gx * dz as f32 - gz * dx as f32).atan2(gx * dx as f32 + gz * dz as f32);
        let ff = (wheelbase * k).atan();
        let cross = -(CROSS * e).atan2(v + CROSS_SOFT);
        let damp = -YAW_DAMP * (yaw_rate - v * k);
        let steer = ff + heading + cross + damp;
        self.steer = if steer.is_finite() { steer } else { 0.0 };
        // Speed: the asked (following: the lead's along the line and the gap closed, the asked a cap), or what lets it
        // slow in time for the tightest bend within braking distance.
        let mut want = self.speed;
        if let Some((lead_at, lead_vel)) = self.follow.as_ref().and_then(|f| f.at) {
            let f_seg = self.follow.as_ref().map_or(0, |f| f.seg);
            let (seg, ls, _) = self.project_near(f_seg, lead_at[0], lead_at[1]);
            let (_, _, lx, lz) = self.point(ls);
            let lead_along = lead_vel[0] * lx as f32 + lead_vel[1] * lz as f32;
            let f = self.follow.as_mut().unwrap();
            f.seg = seg;
            f.s = ls;
            f.err = (ls - f.gap as f64 - s) as f32;
            want = (lead_along + (FOLLOW_GAIN * f.err).clamp(-FOLLOW_UNDER, FOLLOW_OVER)).clamp(0.0, self.speed);
        }
        if want > 0.0 {
            let max_reach = (self.length() - s).clamp(0.0, MAX_LOOKAHEAD);
            let raw_reach = if v_finite { (v64 * v64) / (2.0 * BRAKE_A as f64) + 300.0 } else { max_reach };
            let reach = if raw_reach.is_finite() { raw_reach.min(max_reach) } else { max_reach };
            let mut d = 0.0;
            while d <= reach {
                let kb = self.bend(s + d).abs().max(1e-6);
                let bend_v = (LAT_A / kb).sqrt();
                want = want.min((bend_v * bend_v + 2.0 * BRAKE_A * d as f32).sqrt());
                d += 100.0;
            }
        }
        if s >= self.length() - 1.0 {
            want = 0.0;
        }
        let along = if v_finite { vel[0] * dx as f32 + vel[1] * dz as f32 } else { 0.0 };
        let go = if want <= 0.0 && along < 5.0 { 0.0 } else { ((want - along) * GAIN + if want > 0.0 { 0.35 } else { 0.0 }).clamp(-1.0, 1.0) };
        self.go = if go.is_finite() { go } else { 0.0 };
        (self.steer, self.go)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_reads_its_bend_and_where_a_place_is_on_it() {
        // A circle of radius 2000 cells driven clockwise as the page sees it (x east, z south): it bends right.
        let r = 2000.0f32;
        let line: Vec<f32> = (0..=90).flat_map(|i| { let a = -std::f32::consts::FRAC_PI_2 + i as f32 * 0.02; [r * a.cos(), r * a.sin()] }).collect();
        let mut p = Pilot::new(&line, 0.0, 300.0).unwrap();
        let k = p.bend(p.length() / 2.0);
        // (Read over whole 40-cell chords, so within a chord of the window.)
        assert!((k - 1.0 / r).abs() < 0.1 / r, "a right bend of radius {r}: {k}");
        // A place 10 cells outside the circle is left of the way driven.
        let (x, z) = ((r + 10.0) * (-0.5f32).cos(), (r + 10.0) * (-0.5f32).sin());
        p.seg = 52;
        let (_, right) = p.project(x as f64, z as f64);
        assert!((right + 10.0).abs() < 0.5, "10 cells outside a right bend is 10 left: {right}");
        assert!(Pilot::new(&[0.0, 0.0, 0.1, 0.0], 0.0, 1.0).is_none(), "one point is no line");
    }

    #[test]
    fn fly_clamps_lookahead_for_extreme_and_infinite_speeds() {
        let r = 2000.0f32;
        let line: Vec<f32> = (0..=90)
            .flat_map(|i| {
                let a = -std::f32::consts::FRAC_PI_2 + i as f32 * 0.02;
                [r * a.cos(), r * a.sin()]
            })
            .collect();
        let mut p = Pilot::new(&line, 0.0, 300.0).unwrap();
        for vel in [[1e12f32, 0.0], [f32::INFINITY, 0.0], [f32::NEG_INFINITY, 0.0], [f32::NAN, 0.0]] {
            let (steer, go) = p.fly([0.0, -r as f64], vel, 0.0, 27.0, 1.0 / 120.0);
            assert!(steer.is_finite(), "steer must stay finite for vel={vel:?}, got {steer}");
            assert!(go.is_finite() && (-1.0..=1.0).contains(&go), "go must stay finite in [-1,1] for vel={vel:?}, got {go}");
        }
        // Curvature crossing +-PI tangent heading (at a = PI/2, tangent is (-sin a, cos a) = (-1, 0), heading crosses +-PI).
        let west: Vec<f32> = (0..=90)
            .flat_map(|i| {
                let a = std::f32::consts::FRAC_PI_2 - 0.9 + i as f32 * 0.02;
                [r * a.cos(), r * a.sin()]
            })
            .collect();
        let wp = Pilot::new(&west, 0.0, 300.0).unwrap();
        let kw = wp.bend(wp.length() / 2.0);
        assert!((kw - 1.0 / r).abs() < 0.1 / r, "bend across +-PI wrap: {kw}");
        // Exact +PI heading reversal (east +X -> south +Z -> west -X) preserves +PI (right bend).
        let uturn = Pilot::new(&[0.0, 0.0, 200.0, 0.0, 200.0, 10.0, 0.0, 10.0], 0.0, 100.0).unwrap();
        let ku = uturn.bend(205.0);
        assert!(ku > 0.0, "east-to-west clockwise U-turn must preserve positive (+PI) bend, got {ku}");
    }
}

#[cfg(test)]
mod driven {
    use super::super::living::tests::{fleet, run, spot, the};
    use super::*;
    use crate::kinds::{ASPHALT, OWN, kind};

    /// A flat pad of asphalt 1.4 km square (top at y 2400), and where a car's low corner goes on it.
    fn pad(bodies: &mut Bodies) -> [i32; 3] {
        let runs: Vec<Run> = (2398..2400).flat_map(|y| (0..14000).map(move |z| Run { x0: 0, x1: 14000, y, z, kind: kind(ASPHALT, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        [1000, 2403, 990]
    }

    /// The test line (cells): 150 m east; a right bend of R 186 m through 90 degrees (the chase's tightest, at 5,360 m);
    /// 100 m south; a left bend of R 300 m through 60 degrees drawn as 15 m chords, each a 2.9 degree kink (as the
    /// survey draws 5,100-5,260 m); 200 m on.
    fn line() -> Vec<f32> {
        let mut pts: Vec<[f64; 2]> = vec![[1000.0, 1000.0]];
        let (mut x, mut z, mut a) = (1000.0f64, 1000.0f64, 0.0f64);
        let go = |len: f64, pts: &mut Vec<[f64; 2]>, x: &mut f64, z: &mut f64, a: f64| { *x += len * a.cos(); *z += len * a.sin(); pts.push([*x, *z]); };
        go(1500.0, &mut pts, &mut x, &mut z, a);
        for _ in 0..90 { a += std::f64::consts::PI / 180.0; go(1860.0 * std::f64::consts::PI / 180.0, &mut pts, &mut x, &mut z, a); }
        go(1000.0, &mut pts, &mut x, &mut z, a);
        let chord = 150.0f64;
        let turn = chord / 3000.0;
        for _ in 0..((std::f64::consts::PI / 3.0) / turn) as usize { a -= turn; go(chord, &mut pts, &mut x, &mut z, a); }
        go(2000.0, &mut pts, &mut x, &mut z, a);
        pts.iter().flat_map(|p| [p[0] as f32, p[1] as f32]).collect()
    }

    /// Drives the K3 down the line `offset` cells right of it at `speed`; answers the worst distance off the lane (cells)
    /// after the first 30 m, the slowest and fastest speeds there, and the cells driven.
    fn drive(offset: f32, speed: f32) -> (f32, f32, f32, f64) {
        let mut bodies = Bodies::new();
        let low = pad(&mut bodies);
        let id = fleet(&mut bodies, "k3", [low[0], low[1], low[2] + offset as i32]);
        run(&mut bodies, 0.5, id, [0.0; 3]);
        let l = line();
        assert!(bodies.pilot(id, &l, offset, speed));
        let (mut worst, mut slow, mut fast) = (0.0f32, f32::INFINITY, 0.0f32);
        for _ in 0..(60 * 60) {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let (s, off) = bodies.piloted(id).expect("still piloted");
            let v = { let b = the(&bodies, id); (b.vel[0] * b.vel[0] + b.vel[2] * b.vel[2]).sqrt() };
            if s > 300.0 && s < 1.0e9 {
                worst = worst.max(off.abs());
                if s > 1200.0 { slow = slow.min(v); fast = fast.max(v); }
            }
            let at = spot(&bodies, id);
            assert!(at[1] > 2390.0, "the car stays on the pad: {at:?}");
            if s > (Pilot::new(&l, 0.0, 0.0).unwrap().length() - 300.0) { break; }
        }
        (worst, slow, fast, bodies.piloted(id).unwrap().0)
    }

    #[test]
    fn the_k3_holds_its_lane_round_the_chase_bends_at_speed() {
        // 140 km/h asked (389 cells a second): under the K3's top (420), slowed for the R 186 m bend.
        for offset in [0.0f32, 54.0, -54.0] {
            let (worst, slow, fast, s) = drive(offset, 389.0);
            eprintln!("offset {offset}: worst {worst:.2} cells off, {slow:.0}-{fast:.0} cells/s, {s:.0} cells driven");
            assert!(s > 9000.0, "it drives the whole line at offset {offset}: {s:.0} cells");
            assert!(worst < 3.0, "within 0.3 m of the lane at offset {offset}: {worst:.2} cells");
            assert!(fast > 340.0 && slow > 250.0, "it holds speed at offset {offset}: {slow:.0}-{fast:.0}");
        }
    }

    #[test]
    fn the_pack_follows_the_k3_at_its_gaps_and_stops_behind_it() {
        // The intro's pack (page/intro/chase.ts `PACK`): gaps 24, 30, 44 and 58 m, a lane left, right, the K3's, left.
        let pack = [(240.0f32, -33.0f32), (300.0, 33.0), (440.0, 0.0), (580.0, -33.0)];
        let mut bodies = Bodies::new();
        let low = pad(&mut bodies);
        let l = line();
        let k3 = fleet(&mut bodies, "k3", [low[0] + 700, low[1], low[2]]);
        // Each a little further back than its gap, standing: they have to catch up from rest.
        let cops: Vec<u32> = pack.iter().map(|&(gap, lane)| fleet(&mut bodies, "patrol", [low[0] + 700 - gap as i32 - 60, low[1], low[2] + lane as i32])).collect();
        run(&mut bodies, 0.5, k3, [0.0; 3]);
        assert!(bodies.pilot(k3, &l, 0.0, 389.0));
        for (&id, &(gap, lane)) in cops.iter().zip(&pack) {
            assert!(bodies.pilot(id, &l, lane, 560.0));
            assert!(bodies.follow(id, k3, gap));
        }
        let (mut worst, mut near, mut stopped) = (0.0f32, f32::INFINITY, 0usize);
        for step in 0..(60 * 70) {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let (s, _) = bodies.piloted(k3).unwrap();
            let k = spot(&bodies, k3);
            for &id in &cops {
                let c = spot(&bodies, id);
                assert!(c[1] > 2390.0, "a police car stays on the pad: {c:?}");
                near = near.min(((c[0] - k[0]).powi(2) + (c[2] - k[2]).powi(2)).sqrt());
                // Formed (8 s in) and until the K3 brakes for the line's end: each within 8 m of its gap.
                if step > 60 * 8 && s < 9500.0 {
                    worst = worst.max(bodies.following(id).expect("it sees the K3").abs());
                }
            }
            let v = { let b = the(&bodies, k3); (b.vel[0] * b.vel[0] + b.vel[2] * b.vel[2]).sqrt() };
            if s > 9500.0 && v < 2.0 { stopped += 1; if stopped > 180 { break; } }
        }
        eprintln!("pack: worst {:.1} m off a gap, nearest {:.1} m to the K3", worst / 10.0, near / 10.0);
        assert!(stopped > 180, "the K3 drove the line and stopped at its end");
        assert!(worst < 80.0, "every police car within 8 m of its gap at speed: {:.1} m", worst / 10.0);
        assert!(near > 40.0, "none comes within 4 m of the K3's middle, even as it stops dead: {:.1} m", near / 10.0);
        for &id in &cops {
            let v = { let b = the(&bodies, id); (b.vel[0] * b.vel[0] + b.vel[2] * b.vel[2]).sqrt() };
            assert!(v < 10.0, "stopped behind it: {v}");
        }
    }

    /// The opening's box (games/voxels-world/places/sf/intro/pressure.ts): a driver who holds the gas and never steers,
    /// with a parapet on the left, a cruiser leaning from the right and one ahead braking at 7 m/s a second. The
    /// machine's own tests move points about; this one asks the solver whether the blow and the push really stop a car.
    #[test]
    fn two_cruisers_stop_a_car_that_holds_the_gas_and_never_steers() {
        let mut bodies = Bodies::new();
        let low = pad(&mut bodies);
        let parapet: Vec<Run> = (2400..2411).flat_map(|y| (914..920).map(move |z| Run { x0: 0, x1: 14000, y, z, kind: kind(crate::kinds::CONCRETE, OWN) })).collect();
        bodies.ground.push(Edit::Runs(parapet), false, None);
        let line = [1000.0f32, 1000.0, 13500.0, 1000.0];
        let car = fleet(&mut bodies, "turbo", low);
        let beside = fleet(&mut bodies, "patrol", [low[0] - 10, low[1], low[2] + 27]);
        let front = fleet(&mut bodies, "patrol", [low[0] + 100, low[1], low[2] - 10]);
        run(&mut bodies, 0.5, car, [0.0; 3]);
        for id in [car, beside, front] { bodies.kick(id, [425.0, 0.0, 0.0]); }
        bodies.keep(car, true);
        assert!(bodies.pilot(beside, &line, 16.0, 555.0) && bodies.follow(beside, car, 0.0));
        assert!(bodies.pilot(front, &line, -10.0, 425.0));
        let (mut cap, mut held, mut first) = (425.0f32, 0.0f32, None);
        for step in 0..(60 * 20) {
            bodies.drive(car, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let at = spot(&bodies, car);
            let v = { let b = the(&bodies, car); (b.vel[0] * b.vel[0] + b.vel[2] * b.vel[2]).sqrt() };
            if step % 2 == 0 {
                cap = (cap.min(v + 20.0) - 70.0 / 30.0).max(0.0);
                bodies.pilot(front, &[], at[2] - 1000.0 - 10.0, cap);
                bodies.pilot(beside, &[], at[2] - 1000.0 + 16.0, 555.0);
            }
            if step % 60 == 0 {
                let f = spot(&bodies, front);
                eprintln!("{:.0} s: {:.1} m/s, across {:.1}, front {:.1} m ahead {:.1} across", step as f32 / 60.0, v / 10.0, at[2] - 1000.0, (f[0] - at[0]) / 10.0, f[2] - at[2]);
            }
            held = if v < 40.0 { held + 1.0 / 60.0 } else { 0.0 };
            if held >= 2.5 { first = Some(step as f32 / 60.0); break; }
        }
        assert!(!the(&bodies, car).live.as_ref().unwrap().wrecked, "it is held, not broken");
        assert!(first.is_some_and(|t| t < 16.0), "held under 4 m/s for 2.5 s within 16 s of the box closing: {first:?}");
    }

    #[test]
    fn a_pilot_comes_off_and_leaves_the_car_to_what_it_is_told() {
        let mut bodies = Bodies::new();
        let low = pad(&mut bodies);
        let id = fleet(&mut bodies, "k3", low);
        assert!(bodies.pilot(id, &line(), 0.0, 300.0));
        run(&mut bodies, 3.0, id, [0.0; 3]);
        assert!(bodies.piloted(id).is_some(), "told nothing, it is still piloted: what it is told is not heard");
        let v = the(&bodies, id).vel[0];
        assert!(v > 150.0, "the pilot drove it: {v}");
        assert!(bodies.pilot(id, &[], 0.0, -1.0));
        assert!(bodies.piloted(id).is_none());
        run(&mut bodies, 3.0, id, [-1.0, 0.0, 0.0]);
        let v = the(&bodies, id).vel[0];
        assert!(v < 60.0, "off the pilot, braking as told slows it: {v}");
        assert!(!bodies.pilot(id, &[], 0.0, 100.0), "no pilot to change");
    }
}

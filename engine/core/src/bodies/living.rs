//! Living things (#245): a body that is kept a body for as long as it lives, and is pushed and turned each step by
//! what it was last told (go, turn, rise, roll, jump) through a motor that is all numbers. The same few numbers
//! make a car (feet that steer and drive), a helicopter (lift), a broom (hover and lift), a frog (a jump) and a
//! fly; who tells it (a person's keys, a script in a sandbox, a resident) is not the core's to know.
//!
//! Why feet: a box pushed along the street with twice its own weight did not move uphill at all, because the
//! road rises a cell at a time and `way_out` pushes a corner back out of each riser. So a living thing that goes
//! over ground stands on feet: rays cast down from the body, each a spring that carries its share of the weight,
//! grips sideways and, if it drives, pushes along. Nothing of the body then touches the road.
use super::*;

/// Seconds for which what a living thing was last told holds: whoever drives says so again and again, and a page
/// that has gone leaves no car at full speed.
pub const HOLD: f32 = 1.0;
/// How much what gives way slows a walk for each unit it holds (`Live::brush`): wholly in leaves, half the pace.
const WADE: f32 = 0.5;
/// How far a foot is pressed in when the thing stands still, as a share of its reach.
const SAG: f32 = 0.4;
/// How quickly a foot's spring stops bouncing: 1 is at once without overshoot.
const DAMP: f32 = 0.7;
/// How quickly a rolling foot follows the road under it, a rate each second: a riser is taken in about 1 / ROAD s.
const ROAD: f32 = 20.0;
/// How soon a rolling foot pressed in past where it stands meets its stop, as a share of its reach.
const STOP: f32 = 0.05;
/// How many times a step the feet grip, all together each time.
const GRIPS: usize = 4;
/// Maximum feet a living motor may hold (matches `Live::set`'s `.take(16)`), used for stack-allocated wheel scratch.
const MAX_FEET: usize = 16;
/// Paved-road rolling resistance coefficient (N/N, Chalmers: 0.01 -> ~0.98 cells/s^2 on level ground).
const ROLL_RESIST: f32 = 0.01;
/// Quadratic aerodynamic drag factor `0.5 * rho * A * cd / m` (1/cells; ~1.93 cells/s^2 at 100 km/h, Chalmers).
const AERO_DRAG: f32 = 2.5e-5;
/// Closed-throttle engine braking / overrun deceleration for cars (cells/s^2, ~0.31 g, independent of `power`).
const ENGINE_BRAKE: f32 = 30.0;
/// Crossover speed (cells/s, 0.6 m/s) between standstill hold and engine braking.
const HOLD_SPEED: f32 = 6.0;
/// Throttle release scale for the standstill hold in the commanded direction (dimensionless).
const HOLD_RELEASE: f32 = 0.004;
/// Throttle knee for engine-braking overrun free-roll speed `top * u * (1 + k) / (u + k)` (dimensionless).
const DEMAND_THROTTLE: f32 = 0.05;
/// Speed window (cells/s, 0.5 m/s) over which drive torque blends out while braking against opposing motion.
const DRIVE_OPPOSE_BLEND: f32 = 5.0;
/// Seconds a living thing lies quiet, told nothing, before it sleeps: it is then not stepped until something stirs it.
pub(super) const QUIET: f32 = 1.0;
/// Which way a thing faces in its own cells.
const FRONTS: [V; 4] = [[1.0, 0.0, 0.0], [-1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, 0.0, -1.0]];

/// A wheel or breakaway body panel sheared off a vehicle in a crash (`Live::apply_impact`): its wheel/panel index,
/// the box of the chassis' cells it is copied from, and how it leaves (where, turned how, how fast, spinning how),
/// for `Bodies::spawn_detached_part`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DetachedPart {
    /// Wheel foot index (`0..4`) when a wheel sheared off, or `u8::MAX` when a breakaway body panel detached.
    pub wheel: u8,
    /// Breakaway panel index (`0=frontBumper, 1=rearBumper, 2=hood, 3=trunk, 4=doorL, 5=doorR`) when `Some`.
    pub panel: Option<u8>,
    /// Local voxel bounding box `(min_cell, max_cell)` (inclusive-exclusive) in chassis grid coordinates.
    pub local_box: ([usize; 3], [usize; 3]),
    /// World-space spawn center of the detached part (cells).
    pub world_pos: V,
    /// Initial world-space orientation quaternion (inherited from chassis).
    pub rot: Q,
    /// Inherited world-space linear velocity (`v_chassis + w x r + eject`, cells/s).
    pub vel: V,
    /// Inherited world-space angular velocity (`w_chassis + tumble`, rad/s).
    pub spin: V,
}

/// Normalized car breakaway panel zones `[s0, s1, y0, y1, w0, w1]` (`s`: 0=rear..1=front, `y`: 0=bottom..1=top,
/// `w`: 0=left..1=right), shared with `engine/sf/chassis.mjs` `panelBoxesOf` (#584):
/// `0=frontBumper, 1=rearBumper, 2=hood, 3=trunk, 4=doorL, 5=doorR`.
pub const PANEL_ZONES: [[f32; 6]; 6] = [
    [0.88, 1.00, 0.10, 0.48, 0.04, 0.96], // 0: frontBumper
    [0.00, 0.12, 0.10, 0.50, 0.04, 0.96], // 1: rearBumper
    [0.72, 0.92, 0.42, 0.68, 0.10, 0.90], // 2: hood (strictly ahead of windshield cowl)
    [0.06, 0.24, 0.44, 0.74, 0.10, 0.90], // 3: trunk
    [0.29, 0.69, 0.14, 0.66, 0.00, 0.18], // 4: doorL
    [0.29, 0.69, 0.14, 0.66, 0.82, 1.00], // 5: doorR
];

/// Deterministic coarse 10 cm bounding box `(lo, hi)` (inclusive-exclusive) for breakaway panel `panel_idx` (`0..6`)
/// on a chassis of `size` cells facing `front` (`0=+x, 1=-x, 2=+z, 3=-z`). Matches `engine/sf/chassis.mjs` (#584).
pub fn panel_local_box(size: [usize; 3], front: u8, panel_idx: usize) -> ([usize; 3], [usize; 3]) {
    let zone = PANEL_ZONES[panel_idx.min(5)];
    let span = |n: usize, f0: f32, f1: f32| -> (usize, usize) {
        if n == 0 {
            return (0, 0);
        }
        let a = ((n as f32 * f0).floor().max(0.0) as usize).min(n - 1);
        let b = ((n as f32 * f1).ceil().max(0.0) as usize).clamp(a + 1, n);
        (a, b)
    };
    let (s0, s1, y0, y1, w0, w1) = (zone[0], zone[1], zone[2], zone[3], zone[4], zone[5]);
    let (ya, yb) = span(size[1], y0, y1);
    let ((xa, xb), (za, zb)) = match front & 3 {
        // front = +x, right = +z
        0 => (span(size[0], s0, s1), span(size[2], w0, w1)),
        // front = -x, right = -z
        1 => (span(size[0], 1.0 - s1, 1.0 - s0), span(size[2], 1.0 - w1, 1.0 - w0)),
        // front = +z, right = -x
        2 => (span(size[0], 1.0 - w1, 1.0 - w0), span(size[2], s0, s1)),
        // front = -z, right = +x
        _ => (span(size[0], w0, w1), span(size[2], 1.0 - s1, 1.0 - s0)),
    };
    ([xa, ya, za], [xb, yb, zb])
}

/// Maps a breakaway panel's original uncropped coarse bounding box into `b`'s current cropped local grid (#1151).
fn panel_box_in_current(b: &Body, front: u8, panel_idx: usize) -> ([usize; 3], [usize; 3]) {
    let (orig_lo, orig_hi) = panel_local_box(b.orig_size, front, panel_idx);
    let mut lo = [0usize; 3];
    let mut hi = [0usize; 3];
    for a in 0..3 {
        let off = b.born[a].wrapping_sub(b.orig_born[a]);
        lo[a] = (orig_lo[a] as i32 - off).clamp(0, b.size[a] as i32) as usize;
        hi[a] = (orig_hi[a] as i32 - off).clamp(0, b.size[a] as i32) as usize;
    }
    (lo, hi)
}

struct VehicleImpact {
    body: usize,
    point: V,
    outward: V,
    speed: f32,
    push: f32,
}

/// Continuous Gershgorin-bounded lateral effective mass for simultaneous Jacobi wheel-grip updates.
/// Keeps `lat_mass * row_sum <= 1.0` for upright two-wheelers (zero oscillation) and `<= 1.85 < 2.0`
/// for cars (guaranteed `rho(I - D*G) < 1`, untouched below `share * row_sum <= 1.85`, continuous at `1.85`).
#[inline]
fn lateral_effective_mass(share: f32, row_sum: f32, upright: f32) -> f32 {
    if row_sum > 1e-8 {
        let cap = if upright > 0.0 { 1.0 } else { 1.85 };
        (cap / row_sum).min(share)
    } else {
        share
    }
}

/// Projects desired `(want_long, want_lat)` tyre impulses onto the combined-slip friction ellipse
/// `(j_long / long_cap)^2 + (j_lat / lat_cap)^2 <= 1.0` (#307 box 13).
/// Inside the ellipse both demands are met exactly, and the mapping is C0-continuous everywhere
/// (including across the ellipse boundary and across `want_long == 0`). When saturated:
/// - Braking/opposing demand (`braking == true`) weights `(1.5, 1.0)` so full braking mid-corner keeps
///   ~55% lateral grip and ~83% braking (Michelin ABS regime), visibly widening turn radius.
/// - Drive demand (`braking == false`) weights `(1.0, 1.8)` so cornering under throttle shares the
///   ellipse smoothly (~90–96% lateral grip) without starving steering or rear stability.
#[inline]
fn project_friction_ellipse(want_long: f32, want_lat: f32, long_cap: f32, lat_cap: f32, braking: bool) -> (f32, f32) {
    let has_long = long_cap > 1e-9;
    let has_lat = lat_cap > 1e-9;
    if !has_long && !has_lat {
        return (0.0, 0.0);
    }
    if !has_long {
        return (0.0, want_lat.clamp(-lat_cap, lat_cap));
    }
    if !has_lat {
        return (want_long.clamp(-long_cap, long_cap), 0.0);
    }
    let ux = want_long / long_cap;
    let uy = want_lat / lat_cap;
    if ux * ux + uy * uy <= 1.0 {
        return (want_long, want_lat);
    }
    let (long_w, lat_w) = if braking { (1.5, 1.0) } else { (1.0, 1.8) };
    let dx = ux.clamp(-long_w, long_w);
    let dy = uy.clamp(-lat_w, lat_w);
    let inv = 1.0 / (dx * dx + dy * dy).sqrt();
    (long_cap * dx * inv, lat_cap * dy * inv)
}

/// How far a crash pushes a vehicle's hull in (`Hull::crush_local`, cells), from how fast it closed on what it hit
/// (cells a second) and its impulse: nothing under 35 cells a second (12.6 km/h), up to 2.32 cells (23 cm).
/// The severity follows the page's `recordImpact` curve. Collision works on whole faces and the fine look dents locally.
fn crush_depth_for_impact(closing_speed: f32, push: f32) -> f32 {
    if !closing_speed.is_finite() || closing_speed < CRUSH_FROM || !push.is_finite() || push <= 0.0 {
        return 0.0;
    }
    knock_cells(closing_speed, push) * 0.9
}

/// The part of a crush that grows with severity, in cells: 0.08 to 2.58, full from 128 cells a second (46 km/h). The
/// hull crush above is 0.9 of it.
fn knock_cells(closing_speed: f32, push: f32) -> f32 {
    0.08 + 2.5 * impact_severity(closing_speed, push)
}

/// Closing speed (cells a second) from which a look crushes deeper than a full knock, and the most it counts.
const BEYOND_FROM: f32 = 128.0;
const BEYOND_MOST: f32 = 348.0;
/// Cells of crush a look takes for each 110 cells a second of closing speed beyond `BEYOND_FROM`.
const BEYOND_CELLS: f32 = 2.3;

/// How far a hit pushes a vehicle's crash field in, in cells. A knock (`knock_cells`), and past 46 km/h more again,
/// about as deep as the speed is high (#731): the knock alone stopped growing there, so a car that met a wall at
/// 94 km/h showed the dent of one at 46 km/h. 0.54 m at 94 km/h, 0.72 m from 125 km/h; the crash field's plane cap and
/// its cabin and wheel clamps stop it short of the cabin. The collision hull keeps the knock alone: this changes the
/// look, not physics. Single Rust owner (`crash_field.rs` reads it directly; legacy TS mirror retired in #1147).
pub(crate) fn crush_cells(closing_speed: f32, push: f32) -> f32 {
    // (`f32::min` drops a NaN: a speed that is no number adds nothing here, and the knock says what it says.)
    let speed = if closing_speed.is_finite() { closing_speed } else { 0.0 };
    let beyond = (speed.min(BEYOND_MOST) - BEYOND_FROM).max(0.0) / 110.0;
    knock_cells(closing_speed, push) + BEYOND_CELLS * beyond
}

/// 0..1 for how hard a hit was, from how fast it closed (cells a second) and its impulse. The one Rust owner of that
/// curve: the hull crush above and the crash field (`crash_field.rs`) read it.
pub(crate) fn impact_severity(closing_speed: f32, push: f32) -> f32 {
    ((closing_speed - 18.0) / 110.0).clamp(0.0, 1.0) * (0.85 + 0.15 * push / (push + 8000.0))
}

/// A foot: where the ray starts (from the body's own low corner, in cells), how far down it reaches, and whether it
/// steers and drives. `pressed` and `spun` are how far it is pushed in and how far it has rolled, for drawing a wheel.
pub struct Foot {
    pub at: V,
    pub reach: f32,
    pub steers: bool,
    pub drives: bool,
    pub pressed: f32,
    pub spun: f32,
    /// For what rolls: how high the road under it is (none when it is off the ground), how fast that rises,
    /// and the effective surface grip factor (material + speed-dependent rain) at its last grounded hit cell.
    pub road: f32,
    pub rise: f32,
    pub surf: f32,
    /// Per-foot cached dry base grip for `(surf_cell, surf_gen)` so stationary or same-cell wheels pay O(1) (#307).
    surf_cell: [i32; 3],
    asphalt: bool,
    sheltered: Option<bool>,
    relief: f32,
    surf_gen: u64,
    surf_base: f32,
}

pub struct Live {
    /// Which way is forward in its own cells: 0 to 3 for +x, -x, +z, -z.
    pub front: u8,
    pub feet: Vec<Foot>,
    /// How well a foot holds the ground, against the weight on it.
    pub grip: f32,
    /// How fast it gathers speed (cells a second, each second) and the speed it gets to (cells a second).
    pub power: f32,
    pub top: f32,
    /// How far its steering feet turn, radians. With none it turns by `turns`.
    pub steer: f32,
    /// The height it hangs at over the ground when told nothing (cells); none for what does not hover.
    pub hover: f32,
    /// How fast it rises and sinks when told to (cells a second); none for what does not fly.
    pub lift: f32,
    /// How firmly it is kept upright and facing where it means to, a rate each second; none for what is left to roll.
    pub upright: f32,
    /// How fast it turns when it is kept upright (radians a second).
    pub turns: f32,
    /// The speed a jump gives it (cells a second).
    pub jump: f32,
    /// The knock that ends it (a change of speed, cells a second): it breaks as any body does, and lives no more.
    pub tough: f32,
    /// What it was last told: forward and back, right and left, up and down, each from -1 to 1.
    pub go: f32,
    pub turn: f32,
    pub rise: f32,
    /// To its right and left, for what walks on legs: a person steps sideways, a car does not.
    pub side: f32,
    /// Whether it is a figure: someone's body. It is drawn by whoever draws people, not as cells; nothing breaks
    /// it into pieces, and it breaks nothing by landing.
    pub figure: bool,
    /// Cut, and living on (#332): fewer cells than it was made of. Told on each of its births (`BORN`, the top bit of
    /// its count of cells), so every page, and one that joins later, draws its own cells and not the look of it whole.
    pub carved: bool,
    /// Whether it is a ghost: it stands where it is put for a body that is moved elsewhere (someone at a page,
    /// an actor), so that what is thrown and what falls meets them. It meets bodies and not the world, goes
    /// nowhere, and what a blow would have done to it is told (`TOOK`).
    pub ghost: bool,
    /// A jump still to take, and how much of a roll is still to turn (radians).
    hop: bool,
    rolling: f32,
    rolled: f32,
    /// Seconds since it was told anything.
    heard: f32,
    /// Where it means to face: its front is at (cos, 0, sin) of this.
    pub heading: f32,
    /// Whether it is flying (and not sitting on the ground with its engine idle).
    pub aloft: bool,
    /// How many feet are on the ground.
    pub on: u32,
    /// Seconds it has been quiet (counted and read in sleep.rs), and whether a blast has reached it.
    pub(super) quiet: f32,
    pub(super) hurt: bool,
    /// How much of the world's pull it feels: 1 as everything, less to fall slowly, none to hang where it is.
    pub fall: f32,
    /// How high a wall what goes on legs gets up when it is told to go on against it (cells): none for steps
    /// and kerbs only, a few for a ledge, any height for one who walks up walls. And where it began to climb.
    pub climb: f32,
    climbing: Option<f32>,
    /// Seconds for which what goes on legs is carried by a blow it took, before its legs take it up again.
    reel: f32,
    /// Which way is down for it, when that is not the world's way: a turn that takes its own upright frame (y up)
    /// to the world's. The motor works in that frame, so everything it does (legs, a jump, falling) is along it.
    /// `base` is what it was set to; `frame` is what it is now, which clinging turns as it goes from face to face.
    pub base: Option<Q>,
    pub frame: Option<Q>,
    /// Whether it clings: walked at a wall its down turns into the wall, and over an edge it turns again, so that
    /// whatever it walks on is its floor. And what it found last step: a face ahead (1) or its floor gone round an
    /// edge (-1); and how long it has had no floor.
    pub cling: bool,
    turning: i8,
    lost: f32,
    /// Seconds since its floor turned in which it is not thrown off the new one.
    fresh: f32,
    /// How fast it was going when the step's touches had yet to push it, and the most a step has changed that: a
    /// thing that lives is broken by how much of its speed one step takes, however many touches share the blow.
    pub(super) was: V,
    pub jolt: f32,
    /// Progressive steering angle (-1 to 1) and current front steering angle (radians).
    steer_now: f32,
    pub steer_rad: f32,
    /// Explicit handling traits (`0..1`), decoupled from `top` and `wheelbase` (#307 box 19).
    pub sport: f32,
    pub heavy: f32,
    /// Post-impact cooldown (seconds) during which driving assists yield to physical collision rebound spin (#307 box 14).
    pub(super) impact_cool: f32,
    /// Maximum combined friction-ellipse norm across grounded wheels on the last step (diagnostic for #307 box 13 tests).
    #[cfg(test)]
    pub(crate) last_max_ellipse: f32,
    /// Burnout launch control: charge built holding throttle + handbrake stationary/slow, and the 0.8 s launch surge.
    pub burnout_charge: f32,
    pub launch_timer: f32,
    launch_power: f32,
    /// Nitrous / turbo boost: driver request, rechargeable reserve (0..1), active boost flag, recharge cooldown, and air time.
    pub boost_ask: bool,
    pub boost_fuel: f32,
    pub boost_on: bool,
    /// Peak road texture since the last LIVE report, in thirds.
    pub(super) road_pulse: u32,
    boost_cd: f32,
    air_time: f32,
    overturned: f32,
    /// How hard what gives way held it in the last step (kinds.rs `gives_way`, summed over its points in it and shared
    /// over all of them, a second): set by `Bodies::step`. Legs wade through it at a pace that much slower (#1447).
    pub brush: f32,
    /// Surface-aware grip & archetype: optional per-vehicle rain wetness override (0..1; combined with core
    /// `Bodies::rain_intensity` via max), optional explicit surface grip override (<= 0 uses live per-wheel `Ground`),
    /// mean dry base grip across grounded wheels, and wheelbase (cells) derived from feet.
    pub wetness: f32,
    pub surface_grip: f32,
    surf_base: f32,
    wheelbase: f32,
    /// Last resolved 2D road plane slopes `(road_grade, road_cross)` held/decayed across rank-1 or diagonal contacts.
    road_grade: f32,
    road_cross: f32,
    /// What another rolling vehicle meets it as (hull.rs): made when it is given a motor that rides. And how much of
    /// its speed other vehicles' hulls took from it in the step.
    pub(super) hull: Option<Box<super::hull::Hull>>,
    pub(super) given: V,
    /// Wheels gone (bit `i` for foot `i` of the first eight): knocked off in a crash (`apply_impact`) or carved off
    /// (`carve::after_crop`). A gone wheel's foot casts no ray and carries nothing.
    pub detached_wheels: u8,
    /// Wheels permanently missing because a carve removed their mounts.
    pub(super) carved_wheels: u8,
    /// What each of the first four wheels can still take (`1.0` whole, `0.0` sheared off).
    pub wheel_health: [f32; 4],
    /// Breakaway body panels detached (`0..5` bits: `0=frontBumper, 1=rearBumper, 2=hood, 3=trunk, 4=doorL, 5=doorR`, #584).
    pub detached_panels: u8,
    /// Breakaway panels permanently gone because a subsequent carve cropped away their mounting cells (#1141).
    pub(super) carved_panels: u8,
    /// Remaining structural integrity of each breakaway body panel (`1.0` intact, `0.0` detached, #584).
    pub panel_health: [f32; 6],
    /// Coarse 10 cm cells cleared from the parent chassis when each breakaway panel detached, kept for `repair()` (#1141).
    pub(super) detached_panel_cells: [Vec<([usize; 3], Kind)>; 6],
    /// Remaining seconds of electrical powertrain stall caused by live wire / flooded electrical arcs (#601).
    pub elec_stall: f32,
    /// A race keeps its driver in (#704, `Bodies::keep`): a blow that would break this vehicle leaves it whole and
    /// marks it `wrecked` instead (told as LIVE flag 32), until a repair. Off everywhere but the racer's own car.
    pub keep: bool,
    pub wrecked: bool,
    /// Driven along a line by the solver itself (#712, pilot.rs), until taken off: what it is told meanwhile is not heard.
    pub pilot: Option<Box<super::pilot::Pilot>>,
    /// The wheel angle the pilot asked this substep (radians), set in place of the steering the motor works out.
    pilot_steer: Option<f32>,
}

impl Live {
    pub fn new() -> Live {
        Live {
            front: 0, feet: Vec::new(), grip: 1.0, power: 0.0, top: 0.0, steer: 0.0, hover: 0.0, lift: 0.0, upright: 0.0, turns: 0.0, jump: 0.0, tough: 120.0,
            go: 0.0, turn: 0.0, rise: 0.0, side: 0.0, figure: false, carved: false, ghost: false, hop: false, rolling: 0.0, rolled: 0.0, heard: HOLD, heading: 0.0, aloft: false, on: 0, quiet: 0.0, hurt: false, fall: 1.0, climb: 0.0, climbing: None, reel: 0.0, base: None, frame: None, cling: false, turning: 0, lost: 0.0, fresh: 0.0, was: [0.0; 3], jolt: 0.0,
            steer_now: 0.0, steer_rad: 0.0, sport: 0.0, heavy: 0.0, impact_cool: 0.0,
            #[cfg(test)]
            last_max_ellipse: 0.0,
            burnout_charge: 0.0, launch_timer: 0.0, launch_power: 0.0,
            boost_ask: false, boost_fuel: 1.0, boost_on: false, road_pulse: 0, boost_cd: 0.0, air_time: 0.0, overturned: 0.0,
            wetness: 0.0, brush: 0.0, surface_grip: 0.0, surf_base: 1.0, wheelbase: 28.0, road_grade: 0.0, road_cross: 0.0, hull: None, given: [0.0; 3],
            detached_wheels: 0, carved_wheels: 0, wheel_health: [1.0; 4],
            detached_panels: 0, carved_panels: 0, panel_health: [1.0; 6],
            detached_panel_cells: std::array::from_fn(|_| Vec::new()),
            elec_stall: 0.0,
            keep: false, wrecked: false,
            pilot: None, pilot_steer: None,
        }
    }

    /// The motor's numbers, as a page or a world process gives them: front, grip, power, top, steer, hover, lift,
    /// upright, turns, jump, tough, then for each foot x, y, z, reach, steers, drives, plus optional trailing
    /// explicit handling traits `(sport, heavy)` in `0..1` (#307 box 19).
    pub fn set(&mut self, n: &[f32]) -> bool {
        if n.len() < 11 || n.iter().any(|v| !v.is_finite()) {
            return false;
        }
        let rem = (n.len() - 11) % 6;
        if rem != 0 && rem != 2 {
            return false;
        }
        let foot_end = n.len() - rem;
        self.front = (n[0] as u8).min(3);
        self.grip = n[1].clamp(0.0, 4.0);
        self.power = n[2].clamp(0.0, 2000.0);
        self.top = n[3].clamp(0.0, 1500.0);
        self.steer = n[4].clamp(0.0, 1.2);
        self.hover = n[5].clamp(0.0, 200.0);
        self.lift = n[6].clamp(0.0, 600.0);
        self.upright = n[7].clamp(0.0, 60.0);
        self.turns = n[8].clamp(0.0, 12.0);
        self.jump = n[9].clamp(0.0, 300.0);
        self.tough = n[10].clamp(10.0, 2000.0);
        self.feet = n[11..foot_end].as_chunks::<6>().0.iter().take(16).map(|f| Foot { at: [f[0], f[1], f[2]], reach: f[3].clamp(1.0, 24.0), steers: f[4] != 0.0, drives: f[5] != 0.0, pressed: 0.0, spun: 0.0, road: f32::NAN, rise: 0.0, surf: 1.0, surf_cell: [i32::MIN; 3], asphalt: false, sheltered: None, relief: 0.0, surf_gen: u64::MAX, surf_base: 1.0 }).collect();
        if rem == 2 {
            self.sport = n[foot_end].clamp(0.0, 1.0);
            self.heavy = n[foot_end + 1].clamp(0.0, 1.0);
        } else {
            self.sport = 0.0;
            self.heavy = 0.0;
        }
        self.detached_wheels = 0;
        self.carved_wheels = 0;
        self.wheel_health = [1.0; 4];
        self.detached_panels = 0;
        self.panel_health = [1.0; 6];
        self.steer_rad = 0.0;
        self.road_grade = 0.0;
        self.road_cross = 0.0;
        let fwd = FRONTS[self.front as usize];
        let (mut lo, mut hi) = (f32::MAX, f32::MIN);
        for f in &self.feet {
            let along = dot(f.at, fwd);
            lo = lo.min(along);
            hi = hi.max(along);
        }
        self.wheelbase = if hi > lo { hi - lo } else { 28.0 };
        true
    }

    /// Applies an electrical arc shock (e.g. from snapped overhead wires or energized floodwater)
    /// that temporarily stalls vehicle drive torque without breaking suspension or collision momentum (#601).
    pub fn apply_electrical_shock(&mut self, intensity: f32, duration: f32) {
        if !intensity.is_finite() || intensity <= 0.0 || !duration.is_finite() || duration <= 0.0 {
            return;
        }
        let stall = (duration * intensity.clamp(0.2, 2.0)).clamp(0.15, 8.0);
        self.elec_stall = self.elec_stall.max(stall);
        self.burnout_charge = 0.0;
        self.launch_timer = 0.0;
        self.boost_on = false;
    }

    /// Whether this vehicle's powertrain is currently stalled by an electrical hazard.
    #[inline]
    pub fn is_stalled(&self) -> bool {
        self.elec_stall > 0.0
    }

    /// Whether wheel/foot `index` has been sheared off.
    #[inline]
    pub fn wheel_detached(&self, index: usize) -> bool {
        index < 8 && (self.detached_wheels & (1u8 << index)) != 0
    }

    /// Number of wheels still attached to the chassis.
    #[inline]
    pub fn attached_wheel_count(&self) -> usize {
        (0..self.feet.len()).filter(|&i| !self.wheel_detached(i)).count()
    }

    /// How many feet it stands on: for what rolls, the wheels it still has; anything else has all its feet.
    #[inline]
    fn standing(&self) -> usize {
        if self.rides() { self.attached_wheel_count() } else { self.feet.len() }
    }

    /// Current physical `Hull` half-extents `(hx, hy, hz)` if this living thing has a vehicle hull.
    #[inline]
    #[cfg(test)]
    pub fn hull_half(&self) -> Option<V> {
        self.hull.as_ref().map(|h| h.half())
    }

    /// Current physical `Hull` COM-relative bounds `(lo, hi)` if this living thing has a vehicle hull.
    #[inline]
    pub fn hull_bounds(&self) -> Option<(V, V)> {
        self.hull.as_ref().map(|h| h.bounds())
    }

    /// Computes a wheel's local voxel bounding box `(min, max)` in chassis grid coordinates.
    fn wheel_local_box(&self, b: &Body, index: usize) -> ([usize; 3], [usize; 3]) {
        let foot = &self.feet[index];
        let along_x = self.front < 2;
        let r_wheel = (foot.reach * 0.5).round().clamp(2.0, 5.0) as isize;
        let lat_half = 1isize;
        let mut lo = [0usize; 3];
        let mut hi = [0usize; 3];
        for a in 0..3 {
            let max_s = b.size[a].max(1) as isize;
            let c = foot.at[a].round() as isize;
            let half = if (along_x && a == 2) || (!along_x && a == 0) { lat_half } else { r_wheel };
            let a0 = (c - half).clamp(0, max_s - 1);
            let a1 = (c + half).clamp(a0 + 1, max_s);
            lo[a] = a0 as usize;
            hi[a] = a1 as usize;
        }
        (lo, hi)
    }

    /// A crash on a rolling vehicle at a point of the world, its outward normal there, how fast it closed and how hard
    /// (`Bodies::meetings` calls it, by way of `Bodies::apply_vehicle_impact`, #332, #1141):
    /// - from 35 cells a second a strike on the world, a loose body, or another vehicle's hull pushes in the struck face
    ///   so collision-hull shortening matches visual crumpling in traffic crashes as well as wall hits;
    /// - over `tough * 0.55` the wheels near the point lose health, and one with none left is sheared off: its foot
    ///   carries nothing and casts no ray, and what is to fly off is answered (`DetachedPart`).
    fn apply_impact(
        &mut self,
        b: &Body,
        impact: VehicleImpact,
    ) -> Vec<DetachedPart> {
        let VehicleImpact { point, outward, speed: impact_speed, push, .. } = impact;
        let mut detached = Vec::new();
        if self.hull.is_none() || !self.rides()
            || !impact_speed.is_finite()
            || impact_speed <= 0.0
            || !push.is_finite()
            || push <= 0.0
            || point.iter().any(|v| !v.is_finite())
            || outward.iter().any(|v| !v.is_finite())
        {
            return detached;
        }
        let local_com = back(b.rot, sub(point, b.pos));
        let local_grid = add(local_com, b.com);
        let local_norm = if dot(outward, outward) > 1e-10 {
            unit(back(b.rot, outward))
        } else {
            unit(local_com)
        };

        let hull_depth = crush_depth_for_impact(impact_speed, push);
        if hull_depth > 0.0 {
            if let Some(hull) = &mut self.hull {
                hull.crush_local(local_norm, hull_depth);
            }
        }

        // Curb chatter and moderate bumps leave wheels and body panels attached.
        let tough = self.tough.max(40.0);
        let mass_mod = 0.85 + 0.15 * (push / (push + 8000.0));

        let build_part = |wheel: u8, panel: Option<u8>, local_box: ([usize; 3], [usize; 3]), eject_up: f32| -> DetachedPart {
            let mid_local = [
                (local_box.0[0] + local_box.1[0]) as f32 * 0.5,
                (local_box.0[1] + local_box.1[1]) as f32 * 0.5,
                (local_box.0[2] + local_box.1[2]) as f32 * 0.5,
            ];
            let r_local = sub(mid_local, b.com);
            let r_world = turn(b.rot, r_local);
            let world_pos = add(b.pos, r_world);
            let out_dir = if dot(r_world, r_world) > 1e-4 { unit(r_world) } else { [0.0, 1.0, 0.0] };
            let eject_spd = (impact_speed * 0.12).clamp(8.0, 35.0);
            let vel = add(b.speed_at(r_world), add(scale(out_dir, eject_spd), [0.0, eject_up, 0.0]));
            let tumble_axis = unit(cross(out_dir, [0.0, 1.0, 0.0]));
            let spin = add(b.spin, scale(tumble_axis, (impact_speed * 0.03).clamp(2.0, 8.0)));
            DetachedPart { wheel, panel, local_box, world_pos, rot: b.rot, vel, spin }
        };

        // Breakaway body panels for 4-wheel vehicles (`impact_speed > tough * 0.48`, #584).
        let panel_limit = tough * 0.48;
        if self.upright == 0.0 && self.feet.len() >= 4 && impact_speed > panel_limit {
            let p_excess = (impact_speed - panel_limit) / (tough * 0.34);
            let p_damage = (p_excess * p_excess * mass_mod).max(0.0);
            let local_fwd = FRONTS[self.front as usize];
            let local_right = [-local_fwd[2], 0.0, local_fwd[0]];
            let panel_dirs: [V; 6] = [
                local_fwd,
                scale(local_fwd, -1.0),
                unit(add(scale(local_fwd, 0.7), [0.0, 0.7, 0.0])),
                unit(add(scale(local_fwd, -0.7), [0.0, 0.7, 0.0])),
                scale(local_right, -1.0),
                local_right,
            ];
            for p_idx in 0..6 {
                if (self.detached_panels & (1u8 << p_idx)) != 0 {
                    continue;
                }
                let local_box = panel_box_in_current(b, self.front, p_idx);
                let (lo, hi) = local_box;
                if lo[0] >= hi[0] || lo[1] >= hi[1] || lo[2] >= hi[2] {
                    continue;
                }
                let mut d2 = 0.0f32;
                for a in 0..3 {
                    let c = local_grid[a].clamp(lo[a] as f32, hi[a] as f32);
                    let diff = local_grid[a] - c;
                    d2 += diff * diff;
                }
                let dist = d2.sqrt();
                const PANEL_REACH: f32 = 10.0;
                if dist >= PANEL_REACH {
                    continue;
                }
                let prox = (1.0 - dist / PANEL_REACH).clamp(0.0, 1.0);
                let dir_align = dot(local_norm, panel_dirs[p_idx]).max(0.0);
                let weight = prox * (0.35 + 0.65 * dir_align);
                if weight <= 0.05 {
                    continue;
                }
                let fragility = match p_idx {
                    0 | 1 => 1.25,
                    2 | 3 => 0.95,
                    _ => 0.85,
                };
                self.panel_health[p_idx] = (self.panel_health[p_idx] - p_damage * weight * fragility).max(0.0);
                if self.panel_health[p_idx] <= 0.0 {
                    self.detached_panels |= 1u8 << p_idx;
                    detached.push(build_part(u8::MAX, Some(p_idx as u8), local_box, 14.0));
                }
            }
        }

        let quiet_limit = tough * 0.55;
        // Two-wheelers keep their sculpted wheels. Only cars with separate wheel meshes shed one.
        if impact_speed <= quiet_limit || self.upright > 0.0 || self.feet.len() < 2 {
            return detached;
        }
        let excess = (impact_speed - quiet_limit) / (tough * 0.65);
        let damage = (excess * excess * mass_mod).max(0.0);

        let wheel_count = self.feet.len().min(4);
        for i in 0..wheel_count {
            if self.wheel_detached(i) {
                continue;
            }
            let foot_at = self.feet[i].at;
            let wheel_r = (self.feet[i].reach * 1.35).max(5.5);
            let d = sub(local_grid, foot_at);
            let dist = dot(d, d).sqrt();
            if dist >= wheel_r {
                continue;
            }
            let prox = if dist <= wheel_r * 0.55 {
                1.0
            } else {
                (1.0 - (dist - wheel_r * 0.55) / (wheel_r * 0.45)).clamp(0.0, 1.0)
            };
            self.wheel_health[i] = (self.wheel_health[i] - damage * prox).max(0.0);
            if self.wheel_health[i] <= 0.0 {
                self.detached_wheels |= 1u8 << i;
                self.on = self.on.saturating_sub(u32::from(self.feet[i].road.is_finite()));
                self.feet[i].pressed = 0.0;
                self.feet[i].road = f32::NAN;
                self.feet[i].rise = 0.0;
                let local_box = self.wheel_local_box(b, i);
                detached.push(build_part(i as u8, None, local_box, 12.0));
            }
        }

        detached
    }

    /// The pilot's substep (#712, pilot.rs): what it asks is what this vehicle is told, heard as fresh.
    fn fly_pilot(&mut self, b: &Body, o: Origin, h: f32) {
        self.pilot_steer = None;
        if !self.rides() {
            return;
        }
        let Some(pilot) = self.pilot.as_mut() else { return };
        let front = turn(b.rot, FRONTS[self.front as usize]);
        let flat = if front[0] * front[0] + front[2] * front[2] > 1e-3 { unit([front[0], 0.0, front[2]]) } else { [self.heading.cos(), 0.0, self.heading.sin()] };
        // The front axle: the steering feet's mean along the body, from its middle of mass.
        let (sum, n) = self.feet.iter().filter(|f| f.steers).fold((0.0f32, 0.0f32), |(s, c), f| (s + dot(sub(f.at, b.com), FRONTS[self.front as usize]), c + 1.0));
        let ahead = if n > 0.0 { sum / n } else { 0.5 * self.wheelbase };
        let at = o.world(add(b.pos, scale(flat, ahead)));
        // (Spin about +y turns +x towards -z, which is to the left of travel.)
        let (wheel, go) = pilot.fly([at[0], at[2]], [b.vel[0], b.vel[2]], -b.spin[1], self.wheelbase.max(1.0), h);
        self.pilot_steer = Some(wheel);
        (self.go, self.turn, self.rise) = (go, (wheel / self.steer.max(1e-3)).clamp(-1.0, 1.0), 0.0);
        self.heard = 0.0;
    }

    /// Whether it rides on feet that roll (a car, a cart): not on legs, nor turned to a down of its own.
    pub(super) fn rides(&self) -> bool {
        !self.feet.is_empty() && !(self.steer == 0.0 && self.upright > 0.0) && self.frame.is_none() && !self.figure
    }

    /// Whether it is being told to go somewhere.
    pub(super) fn going(&self) -> bool {
        self.heard < HOLD && (self.go != 0.0 || self.rise != 0.0 || self.side != 0.0)
    }

    /// Whether it is told nothing and has nothing left to do.
    /// Where each of its feet looks for the ground as its body now lies: from where, which way, and how far. For
    /// asking what is under a living thing that sleeps (`Bodies::asleep_unsupported`); its motor asks for itself.
    pub(super) fn foot_rays(&self, b: &Body) -> Vec<(V, V, f32)> {
        let down = turn(b.rot, [0.0, -1.0, 0.0]);
        self.feet.iter().enumerate().filter(|&(i, _)| !self.wheel_detached(i))
            .map(|(_, f)| (add(b.pos, turn(b.rot, sub(f.at, b.com))), down, f.reach)).collect()
    }

    /// Whether it needs nothing under it: it flies and is in the air, where its motor holds it (a broom left
    /// hanging), or it feels none of the world's pull (`fall`).
    pub(super) fn holds_itself_up(&self) -> bool {
        ((self.lift > 0.0 || self.hover > 0.0) && self.aloft) || self.fall == 0.0
    }

    pub(super) fn idle(&self) -> bool {
        (self.heard >= HOLD || (self.go == 0.0 && self.turn == 0.0 && self.rise == 0.0 && self.side == 0.0 && !self.boost_ask)) && !self.hop && self.rolling == 0.0 && self.launch_timer <= 0.0
    }
}

impl Default for Live {
    fn default() -> Self {
        Self::new()
    }
}

/// Dry base grip multiplier for a ground cell's material: 1.0 paved/built, 0.64 off-road grass/earth/sand/leaves,
/// 0.55 shallow water cells.
#[inline]
fn material_base_grip(mat: u8) -> f32 {
    match mat {
        GRASS | EARTH | SAND | LEAVES => 0.64,
        WATER => 0.55,
        _ => 1.0,
    }
}

/// Live cell kind at a grounded foot's hit cell, honoring all world edits (craters, placed patches) without
/// allocating 512 KB `Ground::kept` sectors on edited or unedited Bay and procedural town columns (#307).
#[inline]
fn surface_kind_at(ground: &mut Ground, cell: [i32; 3]) -> Kind {
    ground.live_kind_no_alloc(cell[0], cell[1], cell[2])
}

fn road_contact(ground: &mut Ground, cell: [i32; 3], fx: f32, fz: f32, travel: [f32; 2]) -> crate::bay::road::Contact {
    crate::bay::road::contact(cell, fx, fz, travel, |x, z| {
        let Some(y) = crate::bay::road::original(x, z) else { return false };
        material(surface_kind_at(ground, [x, y, z])) == ASPHALT && !ground.solid_no_alloc(x, y + 1, z)
    })
}

/// Speed-dependent wet grip multiplier: combines low-speed wet-film reduction (Bosch) with quadratic
/// hydroplaning grip loss approaching/above ~100 km/h (278 cells/s, NASA Horne / Michelin). Applied
/// consistently to both live ground materials and explicit `surface_grip` overrides.
#[inline]
fn wet_surface_factor(base: f32, wet: f32, speed: f32) -> f32 {
    let wet = wet.clamp(0.0, 1.0);
    if wet <= 0.0 {
        return base;
    }
    let low_loss = if base >= 0.9 { 0.18 } else { 0.12 };
    let v_norm = (speed / 278.0).clamp(0.0, 1.6);
    let hydro = (0.28 * v_norm * v_norm).min(0.42);
    let scale = (1.0 - (low_loss + hydro) * wet).max(0.25);
    base * scale
}

fn qmul(a: Q, b: Q) -> Q {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

/// A turn of `angle` about one of the axes.
fn about(axis: usize, angle: f32) -> Q {
    let mut q = [0.0, 0.0, 0.0, (angle * 0.5).cos()];
    q[axis] = (angle * 0.5).sin();
    q
}

/// A push at a point of a body (`r` from its middle of mass): `j` is weight times a change of speed.
#[inline]
fn kick(b: &mut Body, r: V, j: V) {
    b.vel = add(b.vel, scale(j, b.inv_mass));
    b.spin = add(b.spin, b.turn_resist(cross(r, j)));
}

/// How far along a line from `p` the standing world begins, within `reach`, and which world cell was hit.
fn ray_hit(ground: &mut Ground, o: Origin, p: V, way: V, reach: f32) -> Option<(f32, [i32; 3])> {
    let steps = (reach * 4.0).ceil() as i32;
    for k in 0..=steps {
        let s = (k as f32 * 0.25).min(reach);
        let q = add(p, scale(way, s));
        let cell = o.cell(q);
        if ground.stops(cell[0], cell[1], cell[2]) {
            // Going mostly down, it is the top of that cell that was met, wherever between two tries.
            if way[1] < -0.5 && k > 0 {
                let top = (p[1] - (cell[1] + 1) as f32) / -way[1];
                if top > s - 0.25 && top <= s {
                    return Some((top, cell));
                }
            }
            return Some((s, cell));
        }
    }
    None
}

/// How far along a line from `p` the standing world begins, within `reach`: none if it does not.
pub(super) fn ray(ground: &mut Ground, o: Origin, p: V, way: V, reach: f32) -> Option<f32> {
    ray_hit(ground, o, p, way, reach).map(|(d, _)| d)
}

impl Live {
    /// One step of the motor on its body: the feet carry and grip, it is driven as it was told, kept upright if it
    /// is that sort of thing, and held in the air if it flies.
    fn step(&mut self, b: &mut Body, ground: &mut Ground, o: Origin, rain_intensity: f32, h: f32) {
        // What it found last step turns its frame a quarter turn about its own right: a face ahead becomes its
        // floor, or the face round the edge it walked over does. Long with no floor, it is as it was set again.
        let round = self.turning < 0;
        if self.turning != 0 {
            let right = [-self.heading.sin(), 0.0, self.heading.cos()];
            let half = self.turning as f32 * std::f32::consts::FRAC_PI_4;
            let quarter = [right[0] * half.sin(), right[1] * half.sin(), right[2] * half.sin(), half.cos()];
            self.frame = Some(qmul(self.frame.unwrap_or([0.0, 0.0, 0.0, 1.0]), quarter));
            // Onto a face ahead, its legs must not throw it off; round an edge it is in the air a while (its way on
            // carries it up over the edge and its new down brings it to the face), and is not yet lost.
            (self.lost, self.fresh) = if self.turning > 0 { (0.0, 0.4) } else { (-0.7, 0.0) };
            self.turning = 0;
        } else if self.cling && self.lost > 0.6 && self.frame != self.base {
            self.frame = self.base;
        }
        let Some(q) = self.frame else { return self.inner(b, ground, o, rain_intensity, h, None) };
        // The world's pull (which the solver gives everything after this) is taken off, and its own is given in its
        // own frame: there the body's speed, spin and turn are as if its down were the world's.
        let back = [-q[0], -q[1], -q[2], q[3]];
        b.vel[1] += G * h;
        (b.vel, b.spin, b.rot) = (turn(back, b.vel), turn(back, b.spin), qmul(back, b.rot));
        b.vel[1] -= G * h;
        if round {
            // Round an edge: up over it as high as it stands and on over the new face, however slowly it came
            // (at a walk it rose a cell, fell back down the face it had left and went up it again, for ever).
            let ahead = [self.heading.cos(), 0.0, self.heading.sin()];
            b.vel[1] = b.vel[1].max((2.0 * G * self.fall.max(0.2) * (b.com[1] + 8.0)).sqrt());
            let on = dot(b.vel, ahead);
            b.vel = add(b.vel, scale(ahead, (self.top * 0.4 - on).max(0.0)));
        }
        self.inner(b, ground, o, rain_intensity, h, Some(q));
        (b.vel, b.spin, b.rot) = (turn(q, b.vel), turn(q, b.spin), qmul(q, b.rot));
    }

    fn inner(&mut self, b: &mut Body, ground: &mut Ground, o: Origin, rain_intensity: f32, h: f32, frame: Option<Q>) {
        // Out of its own frame into the world's: for where a ray starts and which way it goes.
        let w = |v: V| frame.map_or(v, |q| turn(q, v));
        self.fly_pilot(b, o, h);
        self.heard += h;
        let told = self.heard < HOLD;
        if !told {
            self.wetness = 0.0;
        }
        let (go, turning, rise) = if told { (self.go, self.turn, self.rise) } else { (0.0, 0.0, 0.0) };
        let side = if told { self.side } else { 0.0 };
        // What only rides over the ground and the water (it hovers and has no lift) cannot be told to rise: it is no aircraft.
        let rise = if self.hover > 0.0 && self.lift == 0.0 { 0.0 } else { rise };
        // What goes on legs (feet that do not steer) is taken to the speed it is told, forward and sideways, the
        // way it means to face: a person turns on the spot and steps aside.
        let legs = self.steer == 0.0 && self.upright > 0.0 && !self.feet.is_empty();
        let stride = {
            let (ahead, right) = ([self.heading.cos(), 0.0, self.heading.sin()], [-self.heading.sin(), 0.0, self.heading.cos()]);
            let want = add(scale(ahead, go), scale(right, side));
            let long = dot(want, want).sqrt().max(1.0);
            // Waded through a bush at half the pace with the whole body in it (a `brush` of 2, leaves'), a third
            // slower knee deep.
            scale(want, self.top / long / (1.0 + self.brush * WADE))
        };
        let mass = 1.0 / b.inv_mass;
        let up = [0.0, 1.0, 0.0];
        let front = turn(b.rot, FRONTS[self.front as usize]);
        // Forward along the ground, and to the right of that.
        let flat = if front[0] * front[0] + front[2] * front[2] > 1e-3 { unit([front[0], 0.0, front[2]]) } else { [self.heading.cos(), 0.0, self.heading.sin()] };
        let right = [-flat[2], 0.0, flat[0]];
        // A hill pulls what rolls back down the 3D road plane under its feet (both longitudinal grade and lateral
        // cross-slope), at its middle (so it turns nothing). Vertical gravity (`-G * h`) runs once in `Bodies::step`
        // and the suspension springs strip their horizontal push (`held`), so the exact horizontal projection of
        // gravity onto a plane with slopes `(rg, rc)` is `-G * fall * (rg*flat + rc*right) / (1 + rg^2 + rc^2)`,
        // naturally bounded by `0.5 * G` with no artificial 15% cap and no double-counting (#307).
        let rolling = self.rides();
        let (share_on, road_grade, road_cross) = {
            // Fit the 2D road plane y = road_grade * along + road_cross * across + c through grounded attached feet.
            let [k, a, r, y, aa, rr, ar, ay, ry] = self.feet.iter().enumerate()
                .filter(|&(idx, f)| (!rolling || !self.wheel_detached(idx)) && f.road.is_finite())
                .fold([0.0f32; 9], |[k, a, r, y, aa, rr, ar, ay, ry], (_, f)| {
                    let offset = turn(b.rot, sub(f.at, b.com));
                    let along = dot(offset, flat);
                    let across = dot(offset, right);
                    [
                        k + 1.0,
                        a + along,
                        r + across,
                        y + f.road,
                        aa + along * along,
                        rr + across * across,
                        ar + along * across,
                        ay + along * f.road,
                        ry + across * f.road,
                    ]
                });
            let decay = (1.0 - 4.0 * h).max(0.0);
            if rolling && k > 0.0 {
                let sa = aa - a * a / k;
                let sr = rr - r * r / k;
                let sar = ar - a * r / k;
                let say = ay - a * y / k;
                let sry = ry - r * y / k;
                let det = sa * sr - sar * sar;
                let (rg, rc) = if det > 16.0 {
                    ((say * sr - sry * sar) / det, (sry * sa - say * sar) / det)
                } else if sr < 4.0 && sa > 4.0 {
                    // Same lateral side (or narrow 2-wheel inline chord): resolve grade only, gently decay cross-slope.
                    (say / sa, self.road_cross * decay)
                } else if sa < 4.0 && sr > 4.0 {
                    // Same axle: resolve cross-slope only, gently decay grade.
                    (self.road_grade * decay, sry / sr)
                } else {
                    // Diagonal rank-1 chord (both sa >= 4 and sr >= 4 with det <= 16) or single foot: hold/decay
                    // previous plane instead of fabricating a phantom cross-slope from the longitudinal grade (#307).
                    (self.road_grade * decay, self.road_cross * decay)
                };
                self.road_grade = rg;
                self.road_cross = rc;
                (k / self.standing().max(1) as f32, rg, rc)
            } else {
                if rolling {
                    self.road_grade *= decay;
                    self.road_cross *= decay;
                } else {
                    self.road_grade = 0.0;
                    self.road_cross = 0.0;
                }
                (0.0, 0.0, 0.0)
            }
        };
        // Applied right after the suspension loop (proportional to actual vertical spring load, before tyres grip)
        // so falling/touching down onto a steep step never receives phantom horizontal pull before the springs carry weight.
        let slope_denom = 1.0 + road_grade * road_grade + road_cross * road_cross;
        let flies = self.lift > 0.0 || self.hover > 0.0;
        // Its weight and its drive are shared by the feet it has: a wheel knocked or carved off carries none (#333).
        let n = self.standing().max(1) as f32;
        let drivers = self.feet.iter().enumerate().filter(|&(i, f)| f.drives && !(rolling && self.wheel_detached(i))).count().max(1) as f32;
        // What goes on legs reaches down along its frame's down, not its body's: turning to a new floor, the body
        // takes a moment to come round, and its legs must find the floor meanwhile.
        let down = if self.steer == 0.0 && self.upright > 0.0 { [0.0, -1.0, 0.0] } else { turn(b.rot, [0.0, -1.0, 0.0]) };
        let rolls = dot(b.vel, flat);
        let lat_vel = dot(b.vel, right);
        // For what rolls and does not fly, `rise > 0` is the handbrake (Space / touch Drift): unlocks the rear to drift.
        let handbrake = if rolling && !flies { rise.clamp(0.0, 1.0) } else { 0.0 };
        self.elec_stall = (self.elec_stall - h).max(0.0);
        let stalled = rolling && self.elec_stall > 0.0;
        let boost_req = rolling && !flies && !stalled && told && self.boost_ask;
        // Single-owner rain wetness: core `Bodies::rain_intensity` applies to every vehicle (player, residents, traffic),
        // reconciled with any explicit per-vehicle `drive_aux` wetness override (#307).
        let env_rain = if rain_intensity.is_finite() { rain_intensity.clamp(0.0, 1.0) } else { 0.0 };
        let wet = env_rain.max(self.wetness.clamp(0.0, 1.0));
        // Explicit handling archetype traits (0..1), independent of `top` and `wheelbase` (#307 box 19).
        let sport = if rolling { self.sport.clamp(0.0, 1.0) } else { 0.0 };
        let heavy = if rolling { self.heavy.clamp(0.0, 1.0) } else { 0.0 };
        self.impact_cool = (self.impact_cool - h).max(0.0);
        #[cfg(test)]
        {
            self.last_max_ellipse = 0.0;
        }
        // Burnout & launch control: stationary/slow (< 18 cells/s) with throttle + handbrake pins front brakes,
        // spins rear tires and builds launch charge; releasing handbrake unleashes a crisp 0.8 s launch grip surge.
        let in_burnout = rolling && !flies && !stalled && self.on >= 2 && rolls.abs() < 18.0 && go > 0.5 && handbrake > 0.5;
        if rolling && !flies {
            if in_burnout {
                self.burnout_charge = (self.burnout_charge + h / 1.15).min(1.0);
                self.launch_timer = 0.0;
            } else if self.burnout_charge > 0.15 && handbrake < 0.2 && go > 0.3 && self.on >= 2 {
                self.launch_power = self.burnout_charge;
                self.launch_timer = 0.8;
                self.burnout_charge = 0.0;
            } else {
                self.burnout_charge = (self.burnout_charge - h * 2.2).max(0.0);
                if self.launch_timer > 0.0 {
                    let decay = if go > 0.1 { h } else { h * 3.0 };
                    self.launch_timer = (self.launch_timer - decay).max(0.0);
                }
            }
            // Nitrous / turbo boost reserve (0..1): burns for +40% thrust & +24% top speed; refills from drifting,
            // clean high-speed driving, or landing jumps.
            // Jump-landing boost refill runs whether or not boost is held, keeps air_time while only one wheel has
            // touched down, and ignores time spent upside down or resting on the hull.
            if self.on >= 2 {
                if self.air_time >= 0.25 {
                    let bonus = (self.air_time * 0.28).clamp(0.12, 0.35);
                    self.boost_fuel = (self.boost_fuel + bonus).min(1.0);
                }
                self.air_time = 0.0;
            } else if self.on == 0 {
                if b.apart >= 0.05 && -down[1] > 0.35 {
                    self.air_time += h;
                } else {
                    self.air_time = 0.0;
                }
            }
            let want_boost = boost_req && go > 0.1 && !in_burnout;
            let min_fuel = if self.boost_on { 0.001 } else { 0.08 };
            self.boost_on = want_boost && self.boost_fuel >= min_fuel;
            if self.boost_on {
                self.boost_fuel = (self.boost_fuel - 0.36 * h).max(0.0);
                self.boost_cd = 0.55;
                if self.boost_fuel <= 0.001 {
                    self.boost_on = false;
                }
            } else {
                self.boost_cd = (self.boost_cd - h).max(0.0);
                if self.on >= 2 {
                    let slip_abs = if rolls > 18.0 { lat_vel.abs().atan2(rolls.max(15.0)) } else { 0.0 };
                    if slip_abs > 0.18 && rolls > 22.0 {
                        self.boost_fuel = (self.boost_fuel + 0.18 * (slip_abs / 0.45).min(1.5) * h).min(1.0);
                    } else if self.boost_cd <= 0.0 {
                        if rolls > self.top * 0.45 && slip_abs < 0.14 {
                            self.boost_fuel = (self.boost_fuel + 0.08 * (rolls / self.top.max(1.0)).min(1.2) * h).min(1.0);
                        } else if rolls.abs() > 1.0 {
                            self.boost_fuel = (self.boost_fuel + 0.025 * h).min(1.0);
                        }
                    }
                }
            }
        } else {
            self.burnout_charge = 0.0;
            self.launch_timer = 0.0;
            self.boost_on = false;
            self.air_time = 0.0;
        }
        let launch_surge = if self.launch_timer > 0.0 && go > 0.1 {
            (self.launch_timer / 0.8).clamp(0.0, 1.0) * self.launch_power
        } else {
            0.0
        };
        // Nitrous boost keeps +40% total thrust and +24% top speed without inflating tyre grip above mu*N:
        // +22% engine torque through driven wheels + 18% direct rear arcade plasma-jet thrust on the chassis.
        let boost_thrust = if self.boost_on { 1.22 } else { 1.0 };
        let boost_jet = if self.boost_on { 0.18 } else { 0.0 };
        let boost_top = if self.boost_on { 1.24 } else { 1.0 };
        let local_fwd = FRONTS[self.front as usize];
        let local_right = [-local_fwd[2], 0.0, local_fwd[0]];
        // Damaged/detached front steering wheel alignment pull (#584): signed lateral damage asymmetry across
        // front steering wheels (`dot(f.at - b.com, local_right)` works for all `front` axes) biases steering
        // smoothly with speed (up to ~0.14 rad) toward the damaged/detached wheel.
        let mut front_pull_asym = 0.0f32;
        if rolling && !flies {
            for (i, f) in self.feet.iter().enumerate().take(4) {
                if !f.steers {
                    continue;
                }
                let lat = dot(sub(f.at, b.com), local_right);
                let side_sign = if lat > 0.25 {
                    1.0
                } else if lat < -0.25 {
                    -1.0
                } else {
                    0.0
                };
                if side_sign == 0.0 {
                    continue;
                }
                let dmg = if self.wheel_detached(i) {
                    1.0
                } else {
                    (1.0 - self.wheel_health[i]).clamp(0.0, 1.0)
                };
                front_pull_asym += side_sign * dmg;
            }
            front_pull_asym = front_pull_asym.clamp(-1.0, 1.0);
        }
        let pull_speed_scale = (rolls.abs() / 35.0).clamp(0.0, 1.0);
        let steer_pull = front_pull_asym * 0.14 * pull_speed_scale;
        // Progressive steering ramp (fast counter-steer, smooth turn-in, crisp self-center) so keyboard taps feel
        // planted instead of twitchy, plus speed-sensitive steering falloff and mild slip-angle counter-steer assist.
        let steer_rad = if rolling {
            let rate = if turning == 0.0 {
                8.5 + 2.0 * sport - 1.0 * heavy
            } else if turning * self.steer_now < 0.0 {
                12.5 + 2.5 * sport - 1.5 * heavy
            } else {
                (6.5 + 3.0 * sport - 1.6 * heavy).max(3.5)
            };
            self.steer_now += (turning - self.steer_now) * (rate * h).min(1.0);
            if turning == 0.0 && self.steer_now.abs() < 1e-4 {
                self.steer_now = 0.0;
            }
            let ratio = (rolls.abs() / self.top.max(1.0)).min(1.5);
            let fall = 1.15 - 0.18 * sport + 0.15 * heavy;
            let curve = 1.0 / (1.0 + ratio * fall + ratio * ratio * 0.55);
            // Measure slip at the rear axle (not COM) so steady turns do not self-tighten,
            // and ramp counter-steer assist smoothly in over speed, slip excess, and handbrake release.
            let (rear_sum, rear_n) = self.feet.iter().enumerate()
                .filter(|&(idx, f)| !self.wheel_detached(idx) && !f.steers)
                .fold((0.0f32, 0.0f32), |(s, c), (_, f)| (s + dot(sub(f.at, b.com), local_fwd), c + 1.0));
            let rear_along = if rear_n > 0.0 { rear_sum / rear_n } else { -0.5 * self.wheelbase };
            let rear_lat = lat_vel - b.spin[1] * rear_along;
            let rear_slip = if rolls > 20.0 { rear_lat.atan2(rolls.max(15.0)) } else { 0.0 };
            let speed_fade = ((rolls - 20.0) / 25.0).clamp(0.0, 1.0);
            let excess_slip = (rear_slip.abs() - 0.14).max(0.0);
            let hb_fade = 1.0 - ((handbrake - 0.5) / 0.3).clamp(0.0, 1.0);
            let assist = rear_slip.signum() * (excess_slip * 0.45).min(0.22) * speed_fade * hb_fade;
            if let Some(wheel) = self.pilot_steer {
                // The pilot sets the wheels' angle itself; the ramp is kept where that angle is, so a handover does not snap.
                let wheel = wheel.clamp(-self.steer * 1.1, self.steer * 1.1);
                self.steer_now = (wheel / (self.steer * curve).max(1e-3)).clamp(-1.0, 1.0);
                wheel
            } else {
                (self.steer * self.steer_now * curve + assist + steer_pull).clamp(-self.steer * 1.1, self.steer * 1.1)
            }
        } else {
            self.steer * turning / (1.0 + rolls.abs() / self.top.max(1.0))
        };
        self.steer_rad = if rolling { steer_rad } else { 0.0 };
        let (sin, cos) = steer_rad.sin_cos();
        self.on = 0;
        #[derive(Clone, Copy)]
        struct WheelPatch {
            foot_idx: u8,
            r: V,
            at_long: V,
            at_lat: V,
            wheel: V,
            across: V,
            local_along: f32,
            local_lat: f32,
            pressed: f32,
            spring: f32,
            damp: f32,
            v_up: f32,
            press: f32,
            base: f32,
            surf: f32,
            water_drag: f32,
            base_most: f32,
            along: f32,
            drive: f32,
            want_long: f32,
            long_cap: f32,
            lat_cap: f32,
            steers: bool,
            drives: bool,
        }
        const EMPTY_WHEEL: WheelPatch = WheelPatch {
            foot_idx: 0,
            r: [0.0; 3], at_long: [0.0; 3], at_lat: [0.0; 3],
            wheel: [1.0, 0.0, 0.0], across: [0.0, 0.0, 1.0],
            local_along: 0.0, local_lat: 0.0, pressed: 0.0, spring: 0.0, damp: 0.0, v_up: 0.0,
            press: 0.0, base: 1.0, surf: 1.0, water_drag: 0.0, base_most: 0.0, along: 0.0, drive: 0.0,
            want_long: 0.0, long_cap: 0.0, lat_cap: 0.0, steers: false, drives: false,
        };
        let mut wheels = [EMPTY_WHEEL; MAX_FEET];
        let mut n_wheels = 0usize;
        let mut total_drive_flat = 0.0f32;
        let mut surf_base_sum = 0.0f32;
        let mut surf_sum = 0.0f32;
        let mut sum_f_y = 0.0f32;
        // Physical suspension load-transfer geometry (#307 box 15):
        // - Longitudinal anti-squat / anti-dive height (`anti_pitch`) gives natural launch squat & braking dive.
        // - Suspension roll-center height (`roll_center`) gives physical cornering roll & load transfer without tip-over.
        // - Upright two-wheelers (`upright > 0`) act at COM height (1.0) so L-shaped scooter inertia (`I_xy`)
        //   cannot turn roll/pitch moments into phantom yaw oversteer.
        let anti_pitch_base = if self.upright > 0.0 { 1.0 } else { 0.61 + 0.11 * sport + 0.13 * heavy };
        let roll_center = if self.upright > 0.0 { 1.0 } else { 0.55 + 0.05 * sport + 0.10 * heavy };
        // Every foot meets the body as it was when the step began, and their pushes are given together after: pushed
        // one after another, each met the body as the one before left it, and whichever went first had the edge (a car
        // whose left feet always pushed first turned right, steadily: 5 m off its line in 335 m).
        let mut pushes = [([0.0f32; 3], [0.0f32; 3]); MAX_FEET * 2];
        let mut n_pushes = 0usize;
        let mut held = [0.0; 3];
        let detached_wheels = self.detached_wheels;
        let bay_on = crate::bay::on();
        let surveyed = bay_on && (rolling || legs) && frame.is_none();
        let surf_gen = ((ground.edit_gen & 0x7FFF_FFFF) << 33)
            | (u64::from(if bay_on { crate::bay::pack_gen() } else { 0 }) << 1)
            | u64::from(bay_on);
        for (idx, foot) in self.feet.iter_mut().enumerate() {
            if rolling && idx < 8 && (detached_wheels & (1u8 << idx)) != 0 {
                // Detached wheel: disable suspension ray so the corner drops and drags realistically.
                foot.pressed = 0.0;
                foot.road = f32::NAN;
                foot.rise = 0.0;
                foot.surf = 1.0;
                continue;
            }
            if rolling && down[1] > -0.35 {
                // Overturned or on its side: body local down does not point downward, so skip suspension rays
                // rather than grounding against walls or ceilings.
                foot.pressed += (0.0 - foot.pressed) * (h * 30.0).min(1.0);
                foot.road = f32::NAN;
                foot.rise = 0.0;
                foot.surf = 1.0;
                continue;
            }
            let local_r = sub(foot.at, b.com);
            let r = turn(b.rot, local_r);
            let start = add(b.pos, w(r));
            // Search one extra cell for support rounded down by the voxel grid.
            // The final contact must still be within the original spring travel.
            let refine = surveyed && down[1] < -0.7;
            let cast = ray_hit(ground, o, start, w(down), foot.reach + if refine { 1.0 } else { 0.0 });
            let (mut fx, mut fz) = (0.0, 0.0);
            let mut surface = None;
            let hit = cast.and_then(|(mut far, cell)| {
                if (rolling || refine) && (cell != foot.surf_cell || surf_gen != foot.surf_gen) {
                    let mat = material(surface_kind_at(ground, cell));
                    foot.surf_cell = cell;
                    foot.surf_gen = surf_gen;
                    foot.surf_base = material_base_grip(mat);
                    foot.asphalt = mat == ASPHALT;
                    foot.sheltered = None;
                }
                if refine && foot.asphalt && far > 0.0 {
                    let q = sub(add(start, scale(down, far)), o.corner(cell));
                    (fx, fz) = (q[0], q[2]);
                    surface = crate::bay::road::profile(cell, fx, fz);
                    if let Some((y, _)) = surface { far = ((start[1] - y) / -down[1]).max(0.0); }
                }
                (far <= foot.reach).then_some((far, cell))
            });
            let Some((far, hit_cell)) = hit else {
                foot.pressed += (0.0 - foot.pressed) * (h * 30.0).min(1.0);
                foot.road = f32::NAN;
                foot.surf = 1.0;
                continue;
            };
            self.on += 1;
            let contact = if surface.is_some() {
                let v = b.speed_at(r);
                road_contact(ground, hit_cell, fx, fz, [v[0] * h, v[2] * h])
            } else { crate::bay::road::Contact::default() };
            // Ask once per live column in rain. A roof, a deck or a cover
            // built by a player blocks rainfall. Explicit wetness still wins.
            let wet = if surface.is_some() && env_rain > 0.0 && self.surface_grip <= 0.0 {
                let covered = foot.sheltered.get_or_insert_with(|| {
                    let [x, y, z] = hit_cell;
                    ground.under(x, y + 320, z, 317) != i32::MIN
                });
                if *covered { self.wetness.clamp(0.0, 1.0) } else { wet }
            } else { wet };
            let relief = contact.lift();
            let mut relief_speed = 0.0;
            if rolling {
                // What rolls follows the road under each foot as a wheel does: smoothly over each riser of a road
                // that climbs a cell at a time, and with no lag at all up a steady hill, by keeping how high the road
                // is and how fast it rises. (A foot that took each riser over a thirtieth of a second, damped against
                // all the speed up, rode lower the faster it climbed: up the main street the engine's car struck the
                // road and broke at 58 km/h.) A step of a cell and a half or more is a kerb, taken at once.
                let met = start[1] + down[1] * far;
                let guess = foot.road + foot.rise * h;
                if surface.is_some() && (guess - met).abs() < 1.5 {
                    // Surveyed pavement is continuous. Track it directly, with
                    // a separate short deflection for the tread over paint/steel.
                    let rate = ((met - foot.road) / h).clamp(-0.5 * rolls.abs() - 5.0, 0.5 * rolls.abs() + 5.0);
                    foot.rise += (rate - foot.rise) * (h * 45.0).min(1.0);
                    foot.road = met;
                    relief_speed = ((relief - foot.relief) / h).clamp(-5.0, 5.0);
                    if rolls.abs().max(lat_vel.abs()) > 8.0 {
                        // Compress deflection velocity into the two LIVE bits.
                        // A gentle lane change across paint is ~0.3 cells/s,
                        // while a raised button can hit the 5 cells/s limit.
                        let pulse = (relief_speed.abs().sqrt() * 1.34).round() as u32;
                        self.road_pulse = self.road_pulse.max(pulse);
                    }
                } else if (guess - met).abs() < 1.5 {
                    let e = met - guess;
                    foot.road = guess + e * (2.0 * ROAD * h).min(1.0);
                    // No road it rides rises more than one in two.
                    let most = 0.5 * rolls.abs() + 5.0;
                    foot.rise = (foot.rise + e * ROAD * ROAD * h).clamp(-most, most);
                } else {
                    (foot.road, foot.rise) = (met, 0.0);
                }
                foot.relief = relief;
                foot.pressed = (foot.reach - (start[1] - foot.road - relief) / -down[1].min(-0.2)).clamp(0.0, foot.reach);
            } else {
                // What goes on legs takes a step up over a thirtieth of a second, not at once.
                foot.pressed += (foot.reach - far + relief - foot.pressed) * (h * 30.0).min(1.0);
            }
            // By the pull it feels: one who falls slowly stands as low on its legs as anyone.
            let weight = mass * G * self.fall.max(0.05);
            let spring = weight / (n * SAG * foot.reach);
            let damp = 2.0 * DAMP * (spring * mass / n).sqrt();
            // Damped against how fast it closes on the road: climbing a hill is not the spring opening.
            let rising = if rolling { foot.rise + relief_speed } else { 0.0 };
            let v_up = dot(b.speed_at(r), up) - rising;
            // Pressed in further than it stands, what rolls stiffens, as a car's spring meets its stop.
            let more = if rolling { (foot.pressed - SAG * foot.reach).max(0.0) } else { 0.0 };
            let stop = spring * more * more / (STOP * foot.reach);
            let press = (spring * foot.pressed + stop - damp * v_up).clamp(0.0, weight * 4.0 / n);
            if !rolling && n_pushes < pushes.len() {
                pushes[n_pushes] = (r, scale(up, press * h));
                n_pushes += 1;
            }
            let foot_at = add(r, scale(down, far));
            let h_cg = dot(foot_at, down);
            // Physical pitch moment arm is bounded by wheelbase geometry (`<= 0.28 * wheelbase`) so short
            // high-CG carts astride steps never tip backward under standstill hold (#307 box 15).
            let h_pitch = if self.upright > 0.0 {
                0.0
            } else {
                (h_cg * (1.0 - anti_pitch_base)).min(self.wheelbase * 0.28)
            };
            let at_long = sub(foot_at, scale(down, (h_cg - h_pitch).max(0.0)));
            let at_lat = sub(foot_at, scale(down, h_cg * roll_center));
            if legs && self.reel > 0.0 {
                continue;
            }
            if legs {
                // At the height of its middle: a person who stops does not pitch over their own feet.
                let at = sub(foot_at, scale(down, h_cg));
                let v = b.speed_at(at);
                let vh = [v[0], 0.0, v[2]];
                let v_mag = (vh[0] * vh[0] + vh[2] * vh[2]).sqrt();
                let s_mag = (stride[0] * stride[0] + stride[2] * stride[2]).sqrt();
                let more = [stride[0] - vh[0], 0.0, stride[2] - vh[2]];
                let long = dot(more, more).sqrt();
                // On-foot horizontal friction and counter-strafe braking (#863):
                // - Coasting (no move key): ground friction alone (`0.62 * power` = 186 cells/s^2, ~240 ms full stop).
                // - Opposing strafe (reversing W<->S or A<->D): active counter-strafe leg braking ramps smoothly
                //   up to `1.65 * power` (495 cells/s^2), snapping horizontal speed from full 45 cells/s into the
                //   <34% accurate window in ~60 ms and to zero in ~91 ms (within the 80-120 ms stop window).
                // - Normal drive: `1.0 * power` (300 cells/s^2).
                let accel_scale = if s_mag <= 1e-3 {
                    0.62
                } else if v_mag > 1.0 {
                    let align = (vh[0] * stride[0] + vh[2] * stride[2]) / (v_mag * s_mag);
                    if align < -0.15 {
                        let oppose = ((-align - 0.15) / 0.85).clamp(0.0, 1.0);
                        1.0 + 0.65 * oppose
                    } else {
                        1.0
                    }
                } else {
                    1.0
                };
                let shoe = 1.0 - (1.0 - contact.grip(wet)) * 0.5;
                let most = (self.power * accel_scale * mass / n * h).min(self.grip * shoe * press * h * 4.0);
                if long > 1e-4 && n_pushes < pushes.len() {
                    pushes[n_pushes] = (at, scale(more, (long * mass / n).min(most) / long));
                    n_pushes += 1;
                }
                continue;
            }
            let (wheel, across) = if foot.steers { (add(scale(flat, cos), scale(right, sin)), sub(scale(right, cos), scale(flat, sin))) } else { (flat, right) };
            let v_at = b.speed_at(at_lat);
            let w_base = if self.surface_grip > 0.0 {
                self.surface_grip.clamp(0.3, 1.5)
            } else { foot.surf_base };
            let w_speed = (v_at[0] * v_at[0] + v_at[2] * v_at[2]).sqrt();
            // Keep material drag independent of the wet-film and paint losses.
            // A deeper pool costs more grip as speed rises. Explicit test/track
            // overrides still own the whole dry surface.
            let mut w_surf = if rolling { wet_surface_factor(w_base, wet, w_speed) } else { 1.0 };
            let mut water_drag = 0.0;
            if let Some((_, runoff)) = surface && rolling && self.surface_grip <= 0.0 {
                let pool = contact.pooling(hit_cell, fx, fz, wet, runoff);
                let speed = (w_speed / 278.0).min(1.25);
                // Use the existing per-corner damage, so a damaged tyre on
                // wet paint can let go while its opposite number still holds.
                let damage = 1.0 - self.wheel_health.get(idx).copied().unwrap_or(1.0);
                let film = 1.0 - pool * wet * (0.05 + 0.29 * speed * speed);
                // Water displaced by this wheel resists motion even when
                // coasting, with no drag from standing water at rest.
                water_drag = 0.019 * pool * wet * speed * speed;
                w_surf *= contact.grip(wet) * film * (1.0 - damage * (0.18 + 0.24 * wet));
            }
            foot.surf = w_surf;
            surf_base_sum += w_base;
            surf_sum += w_surf;
            if n_wheels < MAX_FEET {
                wheels[n_wheels] = WheelPatch {
                    foot_idx: idx as u8,
                    r,
                    at_long,
                    at_lat,
                    wheel,
                    across,
                    local_along: dot(local_r, local_fwd),
                    local_lat: dot(local_r, local_right),
                    pressed: foot.pressed,
                    spring,
                    damp,
                    v_up,
                    press,
                    base: w_base,
                    surf: w_surf,
                    water_drag,
                    base_most: 0.0,
                    along: 0.0,
                    drive: 0.0,
                    want_long: 0.0,
                    long_cap: 0.0,
                    lat_cap: 0.0,
                    steers: foot.steers,
                    drives: foot.drives,
                };
                n_wheels += 1;
            }
        }
        // Physical spring-coupled anti-roll bar across left/right axle pairs (#307 box 15): transfers load and
        // resists roll through the suspension springs themselves (zero vertical sum, zero scripted `b.spin` roll).
        if rolling && self.upright == 0.0 && n_wheels >= 2 {
            let max_press = mass * G * self.fall.max(0.05) * 4.0 / n;
            let arb_ratio = 0.35 + 0.35 * sport + 2.8 * heavy;
            let arb_damp_ratio = arb_ratio.sqrt();
            let mut paired = [false; MAX_FEET];
            for i in 0..n_wheels {
                if paired[i] {
                    continue;
                }
                let mut best_j = None;
                let mut best_da = 4.0f32;
                for j in (i + 1)..n_wheels {
                    if paired[j] || wheels[i].steers != wheels[j].steers {
                        continue;
                    }
                    if wheels[i].local_lat * wheels[j].local_lat >= -1.0 {
                        continue;
                    }
                    let da = (wheels[i].local_along - wheels[j].local_along).abs();
                    if da < best_da {
                        best_da = da;
                        best_j = Some(j);
                    }
                }
                if let Some(j) = best_j {
                    paired[i] = true;
                    paired[j] = true;
                    let k_arb = arb_ratio * 0.5 * (wheels[i].spring + wheels[j].spring);
                    let c_arb = arb_damp_ratio * 0.5 * (wheels[i].damp + wheels[j].damp);
                    let raw_arb = k_arb * (wheels[i].pressed - wheels[j].pressed) - c_arb * (wheels[i].v_up - wheels[j].v_up);
                    let lo_arb = (-wheels[i].press).max(wheels[j].press - max_press);
                    let hi_arb = wheels[j].press.min(max_press - wheels[i].press);
                    let f_arb = raw_arb.clamp(lo_arb, hi_arb);
                    wheels[i].press += f_arb;
                    wheels[j].press -= f_arb;
                }
            }
        }
        // Emit rolling suspension spring pushes (post-ARB) and compute each tyre's normal-load friction budget `base_most`.
        for w in &mut wheels[..n_wheels] {
            if rolling {
                let f = scale(down, -w.press * h);
                if n_pushes < pushes.len() {
                    pushes[n_pushes] = (w.r, f);
                    n_pushes += 1;
                }
                sum_f_y += f[1].max(0.0);
                held = add(held, [f[0], 0.0, f[2]]);
            }
            w.base_most = self.grip * w.surf * w.press * h;
            w.long_cap = w.base_most;
            w.lat_cap = w.base_most;
        }
        if rolling {
            self.surf_base = if n_wheels > 0 {
                surf_base_sum / n_wheels as f32
            } else if self.surface_grip > 0.0 {
                self.surface_grip.clamp(0.3, 1.5)
            } else {
                1.0
            };
        }
        let surf = if rolling && n_wheels > 0 { surf_sum / n_wheels as f32 } else { 1.0 };
        // Apply suspension & leg pushes first, removing horizontal spring push (`held`) and applying the 3D road-plane
        // hill pull proportional to actual vertical spring support before the tyre grip & hold loop runs.
        for &(at, push) in &pushes[..n_pushes] {
            kick(b, at, push);
        }
        b.vel = sub(b.vel, scale(held, b.inv_mass));
        if rolling && n_wheels > 0 {
            let dv_load = (sum_f_y * b.inv_mass).min(G * self.fall * share_on * h);
            let hill_pull = dv_load / slope_denom;
            b.vel = sub(b.vel, add(scale(flat, hill_pull * road_grade), scale(right, hill_pull * road_cross)));
        }
        let (mut drv_front, mut drv_rear) = (0.0f32, 0.0f32);
        for (i, f) in self.feet.iter().enumerate() {
            if f.drives && !(rolling && self.wheel_detached(i)) {
                if f.steers { drv_front += 1.0; } else { drv_rear += 1.0; }
            }
        }
        let awd_split = rolling && go > 0.0 && drv_front > 0.0 && drv_rear > 0.0;
        let rear_bias = 0.5 + 0.28 * sport;
        let mut yaw_budget = 0.0f32;
        for w in &mut wheels[..n_wheels] {
            let along = dot(b.speed_at(w.at_long), w.wheel);
            w.along = along;
            yaw_budget += (w.r[0] * w.r[0] + w.r[2] * w.r[2]).sqrt() * w.base_most;
            let foot = &mut self.feet[w.foot_idx as usize];
            if in_burnout && !w.steers {
                // Rear wheels spin freely in place while front brakes hold the car during a burnout.
                foot.spun += (42.0 + 48.0 * self.burnout_charge) * h;
            } else {
                foot.spun += along * h;
            }
            // Continuous drive term on driven wheels: fades smoothly out when opposing existing travel (service braking),
            // and meets rolling resistance + aerodynamic drag cleanly at `top` (vehicle-dynamics rule 12).
            let drive = if (flies && self.aloft) || in_burnout || stalled || !w.drives {
                0.0
            } else {
                let v_opp = if along * go < 0.0 { along.abs() } else { 0.0 };
                let drive_gate = 1.0 - (v_opp / DRIVE_OPPOSE_BLEND).clamp(0.0, 1.0);
                let v_fwd = if along * go > 0.0 { along.abs() } else { 0.0 };
                let top_dir = if go > 0.0 { self.top * boost_top } else { self.top * 0.35 };
                let gear = 2.0 - (v_fwd / 30.0).min(1.0);
                let mult = if go > 0.0 { boost_thrust * (1.0 + 0.45 * launch_surge) } else { 1.0 };
                let hb_drive = if rolling && !w.steers && handbrake > 0.05 && go > 0.0 { 0.45 } else { 1.0 };
                let drag_top = ROLL_RESIST * G * self.fall.max(0.05) + AERO_DRAG * top_dir * top_dir;
                let total_power = self.power * (mult + if go > 0.0 { boost_jet } else { 0.0 });
                let v_zero = top_dir.max(1.0) / (1.0 - (drag_top / total_power.max(1.0)).min(0.45));
                let drive_share = if awd_split {
                    if w.steers { (1.0 - rear_bias) / drv_front } else { rear_bias / drv_rear }
                } else {
                    1.0 / drivers
                };
                go * self.power * mult * hb_drive * gear * (1.0 - v_fwd / v_zero).clamp(0.0, 1.0) * drive_gate * (mass * drive_share) * h
            };
            w.drive = drive;
            total_drive_flat += drive * dot(w.wheel, flat);
        }
        // Continuous longitudinal model + combined-slip friction ellipse (`GRIPS` simultaneous Jacobi rounds, #307 box 13).
        let share = mass / n;
        if n_wheels > 0 {
            let on_share = mass / n_wheels as f32;
            // Arcade nitro rear jet impulse along chassis forward (`flat`): not limited by tyre `mu * N`,
            // scaled by grounded wheel share so airborne vehicles do not rocket-accelerate off crests.
            let jet = if rolling && !flies && !in_burnout && !stalled && boost_jet > 0.0 && go > 0.0 {
                let v_fwd = rolls.max(0.0);
                let v_opp = (-rolls).max(0.0);
                let drive_gate = 1.0 - (v_opp / DRIVE_OPPOSE_BLEND).clamp(0.0, 1.0);
                let top_dir = self.top * boost_top;
                let drag_top = ROLL_RESIST * G * self.fall.max(0.05) + AERO_DRAG * top_dir * top_dir;
                let mult = boost_thrust * (1.0 + 0.45 * launch_surge);
                let total_power = self.power * (mult + boost_jet);
                let v_zero = top_dir.max(1.0) / (1.0 - (drag_top / total_power.max(1.0)).min(0.45));
                go * self.power * boost_jet * (1.0 - v_fwd / v_zero).clamp(0.0, 1.0) * drive_gate * (n_wheels as f32 / n) * mass * h
            } else {
                0.0
            };
            let dv_drive_flat = (total_drive_flat + jet) * b.inv_mass;
            let eng_max = ENGINE_BRAKE * (1.0 - 0.38 * heavy);
            for w in &mut wheels[..n_wheels] {
                let lat_cap = if rolling {
                    if !w.steers {
                        if handbrake > 0.05 {
                            w.base_most * (1.0 - 0.56 * handbrake)
                        } else if self.upright == 0.0 && w.drives && go > 0.5 && self.steer_now.abs() > 0.4 && rolls > 45.0 - 10.0 * sport {
                            // Power-oversteer cut applies only to driven rear wheels of cars (#307),
                            // not upright single-track two-wheelers.
                            w.base_most * (1.0 - (0.18 + 0.12 * sport) * (go - 0.5) * 2.0 * self.steer_now.abs())
                        } else {
                            w.base_most
                        }
                    } else if w.along * go < 0.0 {
                        w.base_most * (1.0 + 0.06 * sport)
                    } else {
                        w.base_most * (1.0 + 0.08 * sport)
                    }
                } else {
                    w.base_most
                };
                // Warm-tyre burnout launch surge applies to driven wheels only (boost no longer stacks extra tyre grip).
                let long_cap = if rolling && go > 0.0 && w.drives && !in_burnout {
                    w.base_most * (1.0 + 0.45 * launch_surge)
                } else {
                    w.base_most
                };
                let want_long = if flies && self.aloft {
                    0.0
                } else if in_burnout {
                    if w.steers {
                        let pin = self.grip * w.surf * G * 0.95 * on_share * h;
                        (-w.along * on_share).clamp(-pin, pin)
                    } else {
                        0.0
                    }
                } else {
                    let v_abs = w.along.abs();
                    let v_pred = w.along + dv_drive_flat * dot(w.wheel, flat);
                    let p_pred = v_pred * on_share;
                    let v_pred_abs = v_pred.abs();
                    // 1. Rolling resistance (Chalmers c_rr = 0.01) + off-road surface drag (gated on dry base grip,
                    //    never wet paved asphalt hydroplaning) + damaged front wheel alignment drag (#584).
                    let j_rr = (ROLL_RESIST + w.water_drag) * w.press * h;
                    let j_dmg_drag = if rolling && w.steers && (w.foot_idx as usize) < 4 {
                        let dmg = (1.0 - self.wheel_health[w.foot_idx as usize]).clamp(0.0, 1.0);
                        dmg * 0.22 * w.press * h * pull_speed_scale
                    } else {
                        0.0
                    };
                    let j_offroad = if rolling && w.base < 0.72 { v_abs * 0.06 * (1.0 - w.base) * share * h } else { 0.0 };
                    // 2. Aerodynamic drag + quadratic overspeed bleed above `top` (measured above rolling + aero drag
                    //    so post-boost overspeed bleed stays smooth and never stacks above the overspeed curve).
                    let j_aero = AERO_DRAG * v_abs * v_abs * share * h;
                    let over_top = if w.along >= 0.0 { self.top * boost_top } else { self.top * 0.35 };
                    let j_over = if rolling && v_abs > over_top {
                        let a_over = 0.25 * (v_abs * v_abs - over_top * over_top) / over_top.max(1.0);
                        (a_over * share * h - j_rr - j_aero).max(0.0).min((v_abs - over_top) * share)
                    } else {
                        0.0
                    };
                    // 3. Closed-throttle engine braking (overrun above throttle-demanded speed, independent of `power`).
                    //    Scales with throttle closure `(1 - u_same)` so wide-open throttle (`go = 1`) after boost ends
                    //    adds zero engine braking, and stays fourth-order complementary to standstill hold at `go = 0`.
                    let u_same = if v_pred * go > 0.0 { go.abs() } else { 0.0 };
                    let top_dir = if v_pred >= 0.0 { self.top * boost_top } else { self.top * 0.35 };
                    let v_demand = top_dir * (u_same * (1.0 + DEMAND_THROTTLE) / (u_same + DEMAND_THROTTLE));
                    let overrun = (v_pred_abs - v_demand).max(0.0);
                    let h2 = HOLD_SPEED * HOLD_SPEED;
                    let h4 = h2 * h2;
                    let o2 = overrun * overrun;
                    let o4 = o2 * o2;
                    let closed = (1.0 - u_same).clamp(0.0, 1.0);
                    let j_eng = eng_max * closed * (o4 / (o4 + h4)) * share * h;
                    // 4. Standstill / hill-start hold: static parking/auto-hold brake up to the tyre's normal-load
                    //    friction limit (`w.base_most = mu * Fz * h`), releasing smoothly in the commanded direction
                    //    while keeping full anti-rollback opposite it.
                    let u_cmd = if p_pred > 0.0 { go.max(0.0) } else if p_pred < 0.0 { (-go).max(0.0) } else { 0.0 };
                    let rel_r = u_cmd / HOLD_RELEASE;
                    let v2 = v_pred_abs * v_pred_abs;
                    let v4 = v2 * v2;
                    let j_hold = w.base_most * (h4 / (v4 + h4)) / (1.0 + rel_r * rel_r * rel_r);
                    // 5. Service brake (all wheels when opposing motion) and rear handbrake (stronger of the two).
                    let svc = if v_pred * go < 0.0 {
                        go.abs() * (self.power * 2.5).max(self.grip * w.surf * G) * share * h
                    } else {
                        0.0
                    };
                    let hb = if rolling && !w.steers && handbrake > 0.0 {
                        let drift_t = (go.max(0.0) / 0.25).min(1.0);
                        let drift_coef = if w.drives { 0.14 } else { 0.16 };
                        let hb_coef = 0.65 + (drift_coef - 0.65) * drift_t;
                        self.grip * w.surf * G * hb_coef * share * h * handbrake
                    } else {
                        0.0
                    };
                    let j_brake = svc.max(hb);
                    // All passive resistances and brakes oppose `p_pred` and are clamped so they never reverse it.
                    let resist = (j_rr + j_dmg_drag + j_offroad + j_aero + j_over + j_eng + j_hold + j_brake).min(p_pred.abs());
                    let j_resist = if p_pred > 0.0 { -resist } else if p_pred < 0.0 { resist } else { 0.0 };
                    w.drive + j_resist
                };
                w.want_long = want_long;
                w.long_cap = long_cap;
                w.lat_cap = lat_cap;
            }
            if jet > 0.0 {
                kick(b, [0.0; 3], scale(flat, jet));
            }
            // One-sided hub scrape drag on detached front steering corners (#584): applies a bounded physical
            // drag impulse at the missing wheel's lateral offset so a lost front wheel pulls toward that side.
            if rolling && !flies && rolls.abs() > 2.0 && self.grip > 0.0 {
                let drag_dir = scale(flat, -rolls.signum());
                let max_scrape = mass * rolls.abs() * 0.06;
                for (i, f) in self.feet.iter().enumerate().take(4) {
                    if !f.steers || !self.wheel_detached(i) {
                        continue;
                    }
                    let r_hub = turn(b.rot, sub(f.at, b.com));
                    let scrape_at = [r_hub[0], 0.0, r_hub[2]];
                    let scrape_j = (0.16 * (mass * G * self.fall.max(0.05) / n) * h * pull_speed_scale * self.grip.min(1.5))
                        .min(max_scrape);
                    if scrape_j > 0.0 {
                        kick(b, scrape_at, scale(drag_dir, scrape_j));
                    }
                }
            }
            // Solve longitudinal & lateral tyre impulses jointly inside `GRIPS` simultaneous Jacobi rounds, projecting
            // every wheel onto its combined-slip friction ellipse `(J_long / long_cap)^2 + (J_lat / lat_cap)^2 <= 1.0`.
            // Use a continuous Gershgorin-bounded coupled effective mass (linear + angular inertia `I^-1`) per wheel so
            // narrow vehicles cannot overshoot/diverge in simultaneous Jacobi updates without any step discontinuity.
            let mut lat_mass = [share; MAX_FEET];
            let mut cross_r = [[0.0f32; 3]; MAX_FEET];
            let mut inv_i_cr = [[0.0f32; 3]; MAX_FEET];
            for i in 0..n_wheels {
                cross_r[i] = cross(wheels[i].at_lat, wheels[i].across);
                inv_i_cr[i] = b.turn_resist(cross_r[i]);
            }
            for i in 0..n_wheels {
                let mut row_sum = 0.0f32;
                for j in 0..n_wheels {
                    let g_ij = b.inv_mass * dot(wheels[i].across, wheels[j].across)
                        + dot(cross_r[i], inv_i_cr[j]);
                    row_sum += g_ij.abs();
                }
                lat_mass[i] = lateral_effective_mass(share, row_sum, self.upright);
            }
            let mut pushed_long = [0.0f32; MAX_FEET];
            let mut gripped = [0.0f32; MAX_FEET];
            let mut d_long = [0.0f32; MAX_FEET];
            let mut d_lat = [0.0f32; MAX_FEET];
            for _ in 0..GRIPS {
                for i in 0..n_wheels {
                    let w = &wheels[i];
                    let t_lat = gripped[i] - dot(b.speed_at(w.at_lat), w.across) * lat_mass[i];
                    let braking = w.want_long * w.along < 0.0;
                    let (new_long, new_lat) = project_friction_ellipse(w.want_long, t_lat, w.long_cap, w.lat_cap, braking);
                    d_long[i] = new_long - pushed_long[i];
                    d_lat[i] = new_lat - gripped[i];
                }
                for i in 0..n_wheels {
                    let w = &wheels[i];
                    if d_long[i] != 0.0 {
                        kick(b, w.at_long, scale(w.wheel, d_long[i]));
                        pushed_long[i] += d_long[i];
                    }
                    if d_lat[i] != 0.0 {
                        kick(b, w.at_lat, scale(w.across, d_lat[i]));
                        gripped[i] += d_lat[i];
                    }
                }
            }
            #[cfg(test)]
            {
                let mut max_e = 0.0f32;
                for i in 0..n_wheels {
                    let w = &wheels[i];
                    let nx = if w.long_cap > 1e-9 { pushed_long[i] / w.long_cap } else { 0.0 };
                    let ny = if w.lat_cap > 1e-9 { gripped[i] / w.lat_cap } else { 0.0 };
                    max_e = max_e.max((nx * nx + ny * ny).sqrt());
                }
                self.last_max_ellipse = max_e;
            }
        }
        // Bounded driving assists & recovery for actively driven (`told`) rolling vehicles (#307 boxes 14 & 15):
        // - Un-driven (`!told`) cars and recently struck vehicles (`recent_hit`) spin and rebound freely without
        //   yaw-settle, drift-assist, or airborne damping clobbering collision momentum.
        // - Pitch squat/dive and cornering roll come solely from physical load transfer & anti-roll springs above.
        if rolling {
            let new_rolls = dot(b.vel, flat);
            let body_up = turn(b.rot, [0.0, 1.0, 0.0]);
            let recent_hit = b.apart < 0.35 || b.touched > 0 || self.impact_cool > 0.0;
            if self.on >= 2 && body_up[1] > 0.85 {
                if told && !recent_hit {
                    // Bounded yaw assist through inertia tensor `I^-1`, capped by grounded tyre yaw torque budget.
                    let slip_now = if new_rolls > 15.0 { dot(b.vel, right).atan2(new_rolls) } else { 0.0 };
                    let slip_allow = 0.45 + (1.0 - surf).max(0.0) * 0.35 + 0.08 * sport;
                    let inv_i_yy = dot(body_up, b.turn_resist(body_up));
                    let i_yy = if inv_i_yy > 1e-8 { 1.0 / inv_i_yy } else { 0.0 };
                    if i_yy > 0.0 && yaw_budget > 0.0 {
                        let spin_y = dot(b.spin, body_up);
                        let dw = if handbrake > 0.1 && self.steer_now.abs() > 0.1 && new_rolls > 25.0 {
                            let over = slip_now.abs();
                            let hold = (1.0 - ((over - slip_allow) / 0.42).clamp(0.0, 1.0)) * handbrake;
                            let want_yaw = -self.steer_now * (1.1 + (new_rolls / self.top.max(1.0)).min(1.0) * 0.95) * (1.0 + (1.0 - surf).max(0.0) * 0.35) * hold;
                            (want_yaw - spin_y) * (h * 4.2).min(1.0)
                        } else if turning == 0.0 && handbrake < 0.05 {
                            // Gently settle residual yaw rate when actively driven straight out of a slide.
                            let settle = (2.6 + 1.4 * heavy - 0.4 * sport).max(1.5);
                            -spin_y * (settle * h).min(1.0)
                        } else {
                            0.0
                        };
                        if dw != 0.0 {
                            let j_yaw = (dw * i_yy).clamp(-yaw_budget, yaw_budget);
                            b.spin = add(b.spin, b.turn_resist(scale(body_up, j_yaw)));
                        }
                    }
                }
                self.overturned = 0.0;
            } else if self.on == 0 && !flies && body_up[1] < 0.45 && dot(b.vel, b.vel) < 35.0 * 35.0
                && (b.apart < 0.15 || (self.overturned >= 0.35 && b.apart < 0.45))
                && self.impact_cool <= 0.0 && dot(b.spin, b.spin) <= 6.5 * 6.5
            {
                // GTA-style roll-over recovery: wait for a tumble to settle before engaging, yield on any fresh impact,
                // and roll away from the side the car lies on via bounded roll/lift impulses.
                let settled = dot(b.vel, b.vel) < 20.0 * 20.0 && dot(b.spin, b.spin) < 2.25;
                if self.overturned >= 0.35 || settled {
                    self.overturned += h;
                } else {
                    self.overturned = 0.0;
                }
                if told && self.overturned >= 0.35 && (turning.abs() > 0.1 || (go.abs() > 0.1 && self.overturned > 1.2)) {
                    let side_up = dot(body_up, right);
                    let dir = if side_up.abs() > 0.25 {
                        if side_up >= 0.0 { -1.0 } else { 1.0 }
                    } else if turning.abs() > 0.1 {
                        turning.signum()
                    } else if side_up >= 0.0 {
                        -1.0
                    } else {
                        1.0
                    };
                    let inv_i_roll = dot(flat, b.turn_resist(flat));
                    if inv_i_roll > 1e-8 {
                        let i_roll = 1.0 / inv_i_roll;
                        let blend = (h * 10.0).min(1.0);
                        let dw_roll = (dir * 5.2 - dot(b.spin, flat)) * blend;
                        let j_roll = (dw_roll * i_roll).clamp(-i_roll * 0.8, i_roll * 0.8);
                        b.spin = add(b.spin, b.turn_resist(scale(flat, j_roll)));
                    }
                    if body_up[1] < 0.15 && b.vel[1] < 10.0 {
                        let j_up = (16.0 - b.vel[1]).max(0.0) * mass;
                        kick(b, [0.0; 3], [0.0, j_up, 0.0]);
                    }
                }
            } else if self.on == 0 {
                self.overturned = 0.0;
                // Airborne off a hill crest while actively driven (never un-driven or right after a collision/blast):
                // gently damp wild pitch/roll tumble while keeping true ballistic trajectory.
                if told && !recent_hit {
                    let damp = (1.0 - 1.4 * h).max(0.0);
                    b.spin[0] *= damp;
                    b.spin[2] *= damp;
                }
            } else {
                self.overturned = 0.0;
            }
        }
        self.reel = (self.reel - h).max(0.0);
        let touching = self.on > 0 || b.apart < 0.05;
        if flies {
            // What only flies (a helicopter) sits on the ground until told to rise, and sits again when it is set down.
            if self.hover > 0.0 || rise > 0.0 {
                self.aloft = true
            } else if rise < 0.0 && touching {
                self.aloft = false
            }
        }
        if self.upright > 0.0 {
            if rolling && !self.aloft && self.rolling == 0.0 {
                // Rolling upright vehicles (scooter, moped):
                // - While grounded (`self.on >= 1`), restrict upright stabilization to ROLL around `front` so the
                //   front/rear suspension springs naturally settle to static pitch & weight equilibrium
                //   (`press_r * b == press_f * a`) for any COM offset (including rear cargo racks or paint density
                //   changes), with yaw untouched around `body_up` and only an extreme pitch safety guard beyond ±0.42 rad.
                // - When airborne (`self.on == 0`), align full tilt (roll + pitch) toward world up while preserving yaw.
                self.heading = flat[2].atan2(flat[0]);
                let want_up = if self.on >= 1 {
                    unit(add([0.0, 1.0, 0.0], add(scale(flat, -road_grade), scale(right, -road_cross))))
                } else {
                    [0.0, 1.0, 0.0]
                };
                let body_up = turn(b.rot, [0.0, 1.0, 0.0]);
                let k = (self.upright * h).min(1.0);
                if self.on >= 1 {
                    let body_right = cross(front, body_up);
                    let roll_angle = dot(want_up, body_right).atan2(dot(want_up, body_up));
                    let want_roll = (roll_angle * 10.0).clamp(-12.0, 12.0);
                    let spin_roll = dot(b.spin, front);
                    let new_roll = spin_roll + (want_roll - spin_roll) * k;

                    // Keep pitch free to the springs within ±0.42 rad (~24°) of road normal; only pull back
                    // beyond that safety margin so extreme wheelies/endos cannot flip a two-wheeler.
                    const PITCH_FREE: f32 = 0.42;
                    let pitch_angle = (-dot(want_up, front)).atan2(dot(want_up, body_up));
                    let spin_pitch = dot(b.spin, body_right);
                    let new_pitch = if pitch_angle.abs() > PITCH_FREE {
                        let excess = pitch_angle - pitch_angle.signum() * PITCH_FREE;
                        let want_pitch = (excess * 10.0).clamp(-12.0, 12.0);
                        spin_pitch + (want_pitch - spin_pitch) * k
                    } else {
                        spin_pitch
                    };

                    let spin_yaw = dot(b.spin, body_up);
                    b.spin = add(
                        add(scale(front, new_roll), scale(body_up, spin_yaw)),
                        scale(body_right, new_pitch),
                    );
                } else {
                    let axis = cross(body_up, want_up);
                    let sin_t = dot(axis, axis).sqrt();
                    let cos_t = dot(body_up, want_up);
                    let tilt_angle = if sin_t > 1e-5 {
                        sin_t.atan2(cos_t)
                    } else if cos_t < 0.0 {
                        std::f32::consts::PI
                    } else {
                        0.0
                    };
                    let tilt_err = if sin_t > 1e-5 {
                        scale(axis, tilt_angle / sin_t)
                    } else if cos_t < 0.0 {
                        scale(flat, tilt_angle)
                    } else {
                        [0.0; 3]
                    };
                    let mut want_tilt = scale(tilt_err, 10.0);
                    let fast = dot(want_tilt, want_tilt).sqrt();
                    if fast > 12.0 {
                        want_tilt = scale(want_tilt, 12.0 / fast);
                    }
                    let spin_yaw = scale(want_up, dot(b.spin, want_up));
                    let spin_tilt = sub(b.spin, spin_yaw);
                    b.spin = add(spin_yaw, add(spin_tilt, scale(sub(want_tilt, spin_tilt), k)));
                }
            } else {
                if self.steer == 0.0 || self.feet.is_empty() || self.aloft {
                    self.heading += turning * self.turns * h;
                } else {
                    self.heading = flat[2].atan2(flat[0]);
                }
                // A roll that was asked for is turned through in four fifths of a second.
                if self.rolling > 0.0 {
                    let d = (std::f32::consts::TAU / 0.8 * h).min(self.rolling);
                    self.rolling -= d;
                    self.rolled = if self.rolling > 0.0 { self.rolled + d } else { 0.0 };
                }
                // In the air it noses down as it goes and banks as it turns.
                // What flies leans into its way; what only rides over the ground and the water (no lift) stays level: a hull that
                // dipped its bow a sixth of a turn dug it into the beach.
                let (nose, bank) = if self.aloft && self.lift > 0.0 { (-go * 0.18, turning * 0.3) } else { (0.0, 0.0) };
                let first = [about(1, 0.0), about(1, std::f32::consts::PI), about(1, std::f32::consts::FRAC_PI_2), about(1, -std::f32::consts::FRAC_PI_2)][self.front as usize];
                let want = qmul(qmul(qmul(about(1, -self.heading), about(2, nose)), about(0, bank + self.rolled)), first);
                let mut e = qmul(want, [-b.rot[0], -b.rot[1], -b.rot[2], b.rot[3]]);
                if e[3] < 0.0 {
                    e = e.map(|v| -v);
                }
                // The turn still to make, as a spin: all of it in a tenth of a second, no faster than two turns a second.
                let mut spin = scale([e[0], e[1], e[2]], 20.0);
                let fast = dot(spin, spin).sqrt();
                if fast > 12.0 {
                    spin = scale(spin, 12.0 / fast);
                }
                b.spin = add(b.spin, scale(sub(spin, b.spin), (self.upright * h).min(1.0)));
            }
        }
        let ahead = [self.heading.cos(), 0.0, self.heading.sin()];
        if flies && self.aloft {
            // The air carries it.
            b.vel[1] += G * h;
            let fastest = if self.lift > 0.0 { self.lift } else { self.hover * 2.0 };
            let mut climb = rise * fastest;
            if self.hover > 0.0 && rise == 0.0 {
                // Told nothing, near the ground, it settles at its height over it; far above, it stays where it is.
                let under = b.com[1];
                // The still sea is a plane and no cells (city.rs): what hovers rides its top as it rides the ground, so a
                // hull crosses water and comes up a beach. (Without this it sank to the sea's floor and hung over that.)
                let reach = under + self.hover * 3.0;
                let sea = b.pos[1] - (crate::city::SEA + 1) as f32;
                // The ground under its middle, or under its bow if that is nearer: a long hull met a rising beach with
                // its bow while its middle was still well clear, and dug in.
                let bow = add(b.pos, w(scale([self.heading.cos(), 0.0, self.heading.sin()], b.radius * 0.7 * if go < 0.0 { -1.0 } else { 1.0 })));
                let land = match (ray(ground, o, b.pos, w([0.0, -1.0, 0.0]), reach), ray(ground, o, bow, w([0.0, -1.0, 0.0]), reach)) { (Some(m), Some(f)) => Some(m.min(f)), (m, f) => m.or(f) };
                let far = if frame.is_none() && sea >= 0.0 && sea <= reach { Some(land.map_or(sea, |l| l.min(sea))) } else { land };
                if let Some(far) = far {
                    climb = ((self.hover + under - far) * 4.0).clamp(-fastest, fastest);
                }
            }
            b.vel[1] += (climb - b.vel[1]) * (h * 6.0).min(1.0);
            let want = add(scale(ahead, go * self.top), scale([-ahead[2], 0.0, ahead[0]], side * self.top));
            let mut more = [want[0] - b.vel[0], 0.0, want[2] - b.vel[2]];
            let (long, most) = (dot(more, more).sqrt(), self.power * h);
            if long > most {
                more = scale(more, most / long);
            }
            b.vel = add(b.vel, more);
        }
        // What falls slowly, or not at all, is given back that much of the world's pull.
        if self.fall != 1.0 && !(flies && self.aloft) {
            b.vel[1] += G * h * (1.0 - self.fall);
        }
        // Told to go on against a wall, what can climb goes up it: as high as it climbs, from where its feet left the
        // ground, until its feet are over the top. Looked for ahead at its middle and at its feet.
        if legs && self.climb > 0.0 && go > 0.0 && !(flies && self.aloft) {
            let reach = b.radius.min(4.0) + 2.5;
            let low = add(b.pos, w(scale(down, b.com[1] + 2.0)));
            let wall = ray(ground, o, b.pos, w(ahead), reach).is_some() || ray(ground, o, low, w(ahead), reach).is_some();
            if self.on > 0 && self.climbing.is_none_or(|from| b.pos[1] < from) {
                self.climbing = Some(b.pos[1]);
            }
            if wall && self.climbing.is_some_and(|from| b.pos[1] - from < self.climb) {
                // No slower than half its pace, whatever rubs: eased towards that speed, one who walked into the
                // wall (and so pressed on it less than one who ran, but rubbed all the same) rose a cell and stopped.
                b.vel[1] = (b.vel[1] + G * h * self.fall).max(self.top * 0.5 * go.max(0.6));
            }
        } else if self.on > 0 {
            self.climbing = None;
        }
        // What clings looks for its next floor: a face ahead of its middle as it goes, or, its floor just lost, the
        // face round the edge (looked for from ahead of and under its feet, back the way it came).
        self.lost = if self.on > 0 { 0.0 } else { self.lost + h };
        // Its floor just turned, its legs find the new one nearer than they stand and push: it is not thrown off it
        // (it was, at 3.8 m/s, and up a low wall reached the top before it came back).
        if self.fresh > 0.0 {
            self.fresh -= h;
            b.vel[1] = b.vel[1].min(4.0);
        }
        if legs && self.cling && go > 0.0 && !(flies && self.aloft) {
            let under = b.com[1] + 4.0;
            let reach = b.radius.min(4.0) + 1.5;
            if self.on > 0 && ray(ground, o, b.pos, w(ahead), reach).is_some() {
                self.turning = 1;
            } else if ray(ground, o, b.pos, w(ahead), reach + 4.0).is_none() && ray(ground, o, add(b.pos, w([0.0, -under + 3.0, 0.0])), w(ahead), reach + 1.0).is_some() {
                // Something in its way that is lower than its middle (a sill, a lintel, a kerb too high to step):
                // it goes over it, as one who climbs goes up a wall, and its floor stays its floor.
                // Up no faster than it needs and on at its pace: thrown up off a wall it lost the wall and fell.
                b.vel[1] = (b.vel[1] + G * h * self.fall).max(self.top * 0.3 * go.max(0.6));
                (b.vel[0], b.vel[2]) = (stride[0], stride[2]);
                self.lost = 0.0;
            } else if self.on == 0 && (0.0..0.25).contains(&self.lost) {
                let from = add(b.pos, w(add(scale(ahead, 5.0), [0.0, -under - 2.0, 0.0])));
                if ray(ground, o, from, w(scale(ahead, -1.0)), 9.0).is_some_and(|far| far > 0.0) {
                    self.turning = -1;
                }
            }
        }
        // In the air what goes on legs can still be steered a little.
        if legs && self.on == 0 && !(flies && self.aloft) && (go != 0.0 || side != 0.0) {
            let more = [stride[0] - b.vel[0], 0.0, stride[2] - b.vel[2]];
            let (long, most) = (dot(more, more).sqrt(), self.power * 0.2 * h);
            b.vel = add(b.vel, scale(more, most.min(long) / long.max(1e-4)));
        }
        if self.hop {
            self.hop = false;
            if self.jump > 0.0 && touching && !(flies && self.aloft) {
                if legs || rolling {
                    // A jump on legs or wheels keeps the speed it had along the ground.
                    b.vel[1] = b.vel[1].max(0.0) + self.jump;
                } else {
                    let way = if self.upright > 0.0 { ahead } else { flat };
                    b.vel = add(scale(way, go * self.top), [0.0, b.vel[1].max(0.0) + self.jump, 0.0]);
                }
            }
        }
    }
}

/// What struck what (the `STRUCK` record): told for sound, and for whoever wants to know what a thing ran into.
pub struct Struck {
    pub a: u32,
    pub b: u32,
    pub at: V,
    pub speed: f32,
    pub push: f32,
    pub kinds: [Kind; 2],
    pub flags: u32,
}
/// The slowest two things may meet and be told of (cells a second), and how many meetings a call tells of.
pub const STRUCK_FROM: f32 = 8.0;
const CRUSH_FROM: f32 = 35.0;
/// Normal upright road landings and driveable ramp entries (world surface pushing upward onto the car's underside)
/// only crush below this speed if it is a genuinely violent slam (e.g. a multi-storey drop).
const BELLY_CRUSH_FROM: f32 = 120.0;
/// STRUCK bit 5 tells the stunt scorer and loose cargo about wheel-side
/// ground loads. A ramp entry or landing can jolt a box without being a crash.
const STRUCK_ROAD_LOAD: u32 = 32;

#[inline]
fn road_load(rot: Q, inward: V, speed: f32) -> bool {
    speed < BELLY_CRUSH_FROM && inward[1] > 0.7 && back(rot, inward)[1] > 0.7
}
pub const STRUCK_MOST: usize = 8;

/// Words in the packed vehicle physical damage snapshot (`living_damage_get` / `living_damage_set`, #1151).
/// Layout (21 u32 words; f32 fields stored via `to_bits`/`from_bits`):
/// - `[0]`: `wear` (f32 in `0..1`)
/// - `[1]`: `flags` (bit 0 = wrecked, bit 1 = carved, bit 2 = hurt)
/// - `[2]`: `detached_wheels` (u8 bitmask)
/// - `[3]`: `carved_wheels` (u8 bitmask)
/// - `[4]`: `detached_panels` (u8 bitmask, bits 0..5)
/// - `[5..9]`: `wheel_health[0..4]` (4 x f32 in `0..1`)
/// - `[9..15]`: `panel_health[0..6]` (6 x f32 in `0..1`)
/// - `[15..21]`: `hull_crush[0..6]` (6 x f32 >= 0: loX, loY, loZ, hiX, hiY, hiZ)
pub const LIVING_DAMAGE_WORDS: usize = 21;
pub const LIVING_DAMAGE_WEAR: usize = 0;
pub const LIVING_DAMAGE_FLAGS: usize = 1;
pub const LIVING_DAMAGE_DETACHED_WHEELS: usize = 2;
pub const LIVING_DAMAGE_CARVED_WHEELS: usize = 3;
pub const LIVING_DAMAGE_DETACHED_PANELS: usize = 4;
pub const LIVING_DAMAGE_WHEEL_HEALTH: usize = 5;
pub const LIVING_DAMAGE_PANEL_HEALTH: usize = 9;
pub const LIVING_DAMAGE_HULL_CRUSH: usize = 15;

impl Body {
    /// The kind of the body's own cell at one of its points (`r` from its middle of mass, as it is turned): a point
    /// is a corner, so it is whichever of the eight cells round it there is.
    fn kind_at(&self, r: V) -> Kind {
        let c = add(back(self.rot, r), self.com).map(|v| v.round() as i32);
        for d in 0..8 {
            let cell = [c[0] - (d & 1), c[1] - (d >> 1 & 1), c[2] - (d >> 2 & 1)];
            if self.solid(cell) {
                return self.cells[self.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)];
            }
        }
        self.stuff as Kind
    }
}

/// A wheel is where a foot is: the foot carries the thing, and the wheel's own cells under it meet nothing, or they
/// would catch on every riser of the road as a box's corners do. Its points under its feet are taken away: when it is
/// given its motor, and whenever its points are made again from its cells (a cut, a char: `carve::after_crop`, #332).
pub(crate) fn off_the_wheels(b: &mut Body) {
    let Some(live) = b.live.as_ref() else { return };
    // A carve already took out the old wheel's cells, so leave the floor samples round that cut. A wheel lost in a
    // crash still has its original cells in the source grid. Those samples must stay out when the points rebuild.
    let feet: Vec<(V, f32)> = live.feet.iter().enumerate().filter(|&(i, _)| i >= 8 || live.carved_wheels & (1 << i) == 0)
        .map(|(_, f)| (f.at, f.reach)).collect();
    let com = b.com;
    b.points.retain(|p| {
        let q = add(*p, com);
        !feet.iter().any(|(at, reach)| q[1] < at[1] && (q[0] - at[0]).abs() <= *reach && (q[2] - at[2]).abs() <= *reach)
    });
}

/// A vehicle meets the world by its points and another vehicle by its hull (hull.rs): when a crash pushes its hull in
/// (`Hull::crush_local`), its points are brought inside it too, onto the face that moved, so a crushed nose meets a
/// wall where its hull does and not where its cells were (#332). Points are counted from its middle of mass, as the hull is.
pub(crate) fn fit_points_to_hull(b: &mut Body) {
    let Some((lo, hi)) = b.live.as_ref().and_then(|l| l.hull.as_ref()).map(|h| h.bounds()) else { return };
    for p in &mut b.points {
        for a in 0..3 {
            p[a] = p[a].clamp(lo[a], hi[a]);
        }
    }
    b.turned.clear();
    b.turned.extend(b.points.iter().map(|&p| turn(b.rot, p)));
}

/// Clears a detached breakaway panel's coarse cells (plus any stranded disconnected slivers) from `src`,
/// storing the removed cells in `live.detached_panel_cells[panel_idx]` for `repair()` and refreshing collision
/// points and hull in place without shifting COM or mass (#1141, #1151).
fn clear_panel_cells_from_body(src: &mut Body, panel_idx: usize, mut cleared: Vec<([usize; 3], Kind)>) -> bool {
    const MIN_CHASSIS_CELLS: usize = 16;
    if cleared.is_empty() || src.count.saturating_sub(cleared.len()) < MIN_CHASSIS_CELLS {
        return false;
    }
    for &(c, _) in &cleared {
        let idx = src.at(c[0], c[1], c[2]);
        src.cells[idx] = 0;
    }
    // Prune any disconnected non-largest components stranded by clearing the panel box so the
    // parent chassis stays one connected component and its hull shrinks cleanly.
    let [sx, sy, sz] = src.size;
    let total = src.cells.len();
    let stride_y = sx * sz;
    let mut comp = vec![0u32; total];
    let mut queue: Vec<usize> = Vec::new();
    let mut comp_id = 0u32;
    let mut best_id = 0u32;
    let mut best_len = 0usize;
    for start in 0..total {
        if src.cells[start] == 0 || comp[start] != 0 {
            continue;
        }
        comp_id += 1;
        comp[start] = comp_id;
        queue.clear();
        queue.push(start);
        let mut head = 0usize;
        while head < queue.len() {
            let cur = queue[head];
            head += 1;
            let x = cur % sx;
            let rem = cur / sx;
            let z = rem % sz;
            let y = rem / sz;
            let mut visit = |ni: usize| {
                if src.cells[ni] != 0 && comp[ni] == 0 {
                    comp[ni] = comp_id;
                    queue.push(ni);
                }
            };
            if x > 0 { visit(cur - 1); }
            if x + 1 < sx { visit(cur + 1); }
            if z > 0 { visit(cur - sx); }
            if z + 1 < sz { visit(cur + sx); }
            if y > 0 { visit(cur - stride_y); }
            if y + 1 < sy { visit(cur + stride_y); }
        }
        if queue.len() > best_len {
            best_len = queue.len();
            best_id = comp_id;
        }
    }
    if comp_id > 1 && best_len >= MIN_CHASSIS_CELLS {
        for idx in 0..total {
            if comp[idx] != 0 && comp[idx] != best_id {
                let k = src.cells[idx];
                src.cells[idx] = 0;
                let x = idx % sx;
                let rem = idx / sx;
                let z = rem % sz;
                let y = rem / sz;
                cleared.push(([x, y, z], k));
            }
        }
    }
    if let Some(live) = src.live.as_mut() {
        let slot = panel_idx.min(5);
        live.detached_panel_cells[slot].extend(cleared);
    }
    super::carve::refresh_panel_geometry(src);
    true
}

impl Bodies {
    /// Every living thing that is awake is moved by its motor.
    pub(super) fn motors(&mut self, h: f32) {
        for i in 0..self.list.len() {
            self.motor_of(i, h);
        }
    }

    /// One living thing's motor, if it is awake.
    pub(super) fn motor_of(&mut self, i: usize, h: f32) {
        if self.list[i].asleep {
            if let Some(live) = &mut self.list[i].live {
                if live.wetness > 0.0 {
                    live.heard += h;
                    if live.heard >= HOLD {
                        live.wetness = 0.0;
                        live.road_pulse = 0;
                        live.elec_stall = 0.0;
                    }
                }
            }
            return;
        }
        let Some(mut live) = self.list[i].live.take() else { return };
        // A pilot that follows another body (#712, pilot.rs `Follow`): where that body is this substep, in the world.
        if let Some(f) = live.pilot.as_mut().and_then(|p| p.follow.as_mut()) {
            let o = self.origin;
            f.at = self.list.iter().find(|b| b.id == f.lead).map(|b| {
                let at = o.world(b.pos);
                ([at[0], at[2]], [b.vel[0], b.vel[2]])
            });
        }
        live.step(&mut self.list[i], &mut self.ground, self.origin, self.rain_intensity, h);
        live.was = self.list[i].vel;
        self.list[i].live = Some(live);
    }

    /// Wakes every sleeper whose reach touches a box of the world that has changed.
    pub(super) fn stir(&mut self, lo: [i32; 3], hi: [i32; 3]) {
        if lo[0] >= hi[0] || lo[1] >= hi[1] || lo[2] >= hi[2] {
            return;
        }
        let (lo, hi) = (self.origin.corner(lo), self.origin.corner(hi));
        for b in &mut self.list {
            if b.asleep && !b.ghostly() && (0..3).all(|a| b.pos[a] + b.radius + 2.0 >= lo[a] && b.pos[a] - b.radius - 2.0 <= hi[a]) {
                b.rouse();
            }
        }
    }

    /// Wakes the sleepers an edit from outside the solver reaches: a blast across town leaves a parked car asleep.
    pub fn stir_edit(&mut self, e: &Edit) {
        let (lo, hi) = reach(e);
        self.stir(lo, hi);
    }

    /// A blast's push on the living things near it: thrown as what it loosens is, and one that it reaches is broken.
    pub(super) fn shove(&mut self, at: [i32; 3], radius: i32) {
        let centre = self.origin.corner(at);
        let r = radius as f32;
        for b in &mut self.list {
            let away = sub(b.pos, centre);
            let far = dot(away, away).sqrt();
            if b.live.as_ref().is_none_or(|live| live.ghost) || far > r * 3.0 + b.radius {
                continue;
            }
            b.rouse();
            let push = (30.0 * r * r / (far + r) / (b.count as f32).cbrt()).min(160.0);
            b.vel = add(b.vel, scale(add(unit(away), [0.0, 0.35, 0.0]), push));
            b.spin = add(b.spin, scale(unit(cross([0.0, 1.0, 0.0], away)), (push * 0.05).min(4.0)));
            if let Some(live) = &mut b.live {
                live.impact_cool = live.impact_cool.max(0.5);
                if far < r + b.radius * 0.5 {
                    live.hurt = true;
                }
            }
        }
        // Push nearby breakable XPBD overhead cables / awning ropes with the blast wave (#601).
        if !self.joints.cables().is_empty() {
            let cable_force = (r * 16.0).min(180.0);
            for chain in self.joints.cables_mut() {
                chain.apply_impulse_radius(centre, r * 3.0, cable_force);
            }
        }
        // Trigger PD blast-cover survival reflex on nearby active ragdolls (#601).
        let cover_reach = (r * 6.0).max(40.0);
        for active in &mut self.ragdolls {
            let pel = active.ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos;
            let away = sub(pel, centre);
            let dist = dot(away, away).sqrt();
            if dist < cover_reach {
                let intensity = (1.0 - dist / cover_reach).clamp(0.25, 1.0);
                active.ragdoll.trigger_blast_cover(centre, intensity);
                if active.resting() {
                    active.stir();
                }
            }
        }
    }

    /// A living thing of given cells (laid out as a body's are) with its low corner at a place. With `take`, those
    /// cells are taken out of the world as it is born: a thing that stood there as cells gets up. Returns its id, or
    /// nothing if there is nothing of it.
    pub fn spawn(&mut self, cells: Vec<Kind>, size: [usize; 3], low: [i32; 3], take: bool) -> u32 {
        self.spawned = 0;
        if cells.len() != size[0] * size[1] * size[2] || cells.iter().all(|&k| k == 0) || size.iter().any(|&s| s > 96) {
            return 0;
        }
        self.aim(low);
        if take {
            let mut runs: Vec<Run> = Vec::new();
            for y in 0..size[1] {
                for z in 0..size[2] {
                    for x in 0..size[0] {
                        if cells[x + size[0] * (z + size[2] * y)] != 0 {
                            let (wx, wy, wz) = (low[0] + x as i32, low[1] + y as i32, low[2] + z as i32);
                            match runs.last_mut() {
                                Some(r) if r.y == wy && r.z == wz && r.x1 == wx => r.x1 += 1,
                                _ => runs.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind: 0 }),
                            }
                        }
                    }
                }
            }
            self.change(runs);
        }
        let mut body = Body::new(self.next, cells, size, low).seat(self.origin);
        self.next += 1;
        let mut live = Live::new();
        live.heading = 0.0;
        body.live = Some(Box::new(live));
        self.born(&body);
        self.list.push(body);
        self.spawned = self.next - 1;
        self.spawned
    }

    fn living(&mut self, id: u32) -> Option<&mut Body> {
        self.list.iter_mut().find(|b| b.id == id && b.live.is_some())
    }

    /// Gives a living thing its motor (`Live::set`). Its heading is where it faces now.
    pub fn motor(&mut self, id: u32, numbers: &[f32]) -> bool {
        let Some(b) = self.living(id) else { return false };
        let rot = b.rot;
        let live = b.live.as_mut().unwrap();
        if !live.set(numbers) {
            return false;
        }
        let front = turn(rot, FRONTS[live.front as usize]);
        live.heading = front[2].atan2(front[0]);
        off_the_wheels(b);
        b.rouse();
        let hull = b.live.as_ref().unwrap().rides().then(|| Box::new(super::hull::Hull::of(b)));
        b.live.as_mut().unwrap().hull = hull;
        true
    }

    /// Tells a whole living vehicle its mass, middle of mass and moments (ballast.rs, #1149): fitted as a weight over
    /// its cells, so it weighs what it is told whole and a cut still takes the weight of what it cut. Its cells stay
    /// where they are in the world; a moment that is not a number is left as its cells give it. False if there is no
    /// such whole vehicle, or its mass or middle is not finite.
    pub fn set_mass_spec(&mut self, id: u32, spec: super::ballast::MassSpec) -> bool {
        let finite = spec.mass.is_none_or(f32::is_finite) && spec.com.is_none_or(|c| c.iter().all(|v| v.is_finite()));
        let Some(idx) = self.list.iter().position(|b| b.id == id && b.live.as_ref().is_some_and(|l| !l.carved && !l.figure && !l.ghost)) else { return false };
        if !finite {
            return false;
        }
        let b = &mut self.list[idx];
        let Some(ballast) = super::ballast::fit(&b.cells, b.size, b.born, spec) else { return false };
        let (old_born, old_com) = (b.born, b.com);
        b.ballast = Some(Box::new(ballast));
        super::carve::reweigh(b);
        // Its middle moved within its cells: its joints are kept on the cells they held, and it is told as born again
        // so the page places its cells from the new middle (as a charred body is, `solver_step`).
        self.keep_joints_on(idx, old_born, old_com);
        self.broadphase_stale = true;
        self.list[idx].rouse();
        let b = &self.list[idx];
        let faces = super::carve::rebuild_faces(b);
        self.emit_born(b.id, b.count, b.size, b.com, b.born, faces);
        true
    }

    /// Sets a living vehicle's explicit handling traits (`sport` and `heavy`, each `0..1`), decoupled from `top`
    /// and `wheelbase` (#307 box 19). Returns false if not found or non-finite.
    pub fn set_traits(&mut self, id: u32, sport: f32, heavy: f32) -> bool {
        if !sport.is_finite() || !heavy.is_finite() {
            return false;
        }
        let Some(b) = self.living(id) else { return false };
        let live = b.live.as_mut().unwrap();
        live.sport = sport.clamp(0.0, 1.0);
        live.heavy = heavy.clamp(0.0, 1.0);
        true
    }

    /// A crash on vehicle `id` (`Live::apply_impact`): its hull pushed in where it was struck, and its points with it
    /// (`fit_points_to_hull`), so it meets the world and other vehicles by the outline it is drawn with. Answers the
    /// wheels it lost, for `spawn_detached_part`.
    fn apply_vehicle_impact(&mut self, impact: VehicleImpact) -> Vec<DetachedPart> {
        let b = &mut self.list[impact.body];
        let Some(mut live) = b.live.take() else {
            return Vec::new();
        };
        let before = live.hull_bounds();
        let detached = live.apply_impact(b, impact);
        let dented = live.hull_bounds() != before;
        b.live = Some(live);
        if dented {
            fit_points_to_hull(b);
        }
        if !detached.is_empty() {
            b.rouse();
        }
        detached
    }

    /// Distance along `dir` from origin-relative point `start` (up to `dist`) to the first solid world cell,
    /// refined with bisection so thin 1-cell walls are caught accurately.
    fn first_solid_along(ground: &mut Ground, o: Origin, start: V, dir: V, dist: f32) -> Option<f32> {
        let steps = (dist * 4.0).ceil().max(1.0) as i32;
        let mut prev = 0.0f32;
        for k in 0..=steps {
            let s = (k as f32 * 0.25).min(dist);
            let cell = o.cell(add(start, scale(dir, s)));
            if ground.stops(cell[0], cell[1], cell[2]) {
                if k == 0 {
                    return Some(0.0);
                }
                let (mut lo, mut hi) = (prev, s);
                for _ in 0..5 {
                    let mid = 0.5 * (lo + hi);
                    let mc = o.cell(add(start, scale(dir, mid)));
                    if ground.stops(mc[0], mc[1], mc[2]) {
                        hi = mid;
                    } else {
                        lo = mid;
                    }
                }
                return Some(hi);
            }
            prev = s;
        }
        None
    }

    /// Makes a vehicle whole again (#333, the page's Repair, KeyF): its hull and its points as its cells make them, its
    /// chassis' wear gone, and every wheel back that a crash took. A wheel carved off stays off: its cells are gone.
    /// If restoring a crushed face would penetrate a solid wall, backs the chassis out along that face normal (or lifts
    /// slightly if pinned between two walls) so a thin wall is never impaled. Answers whether it was a vehicle.
    pub fn repair(&mut self, id: u32) -> bool {
        let Some(at) = self.list.iter().position(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides())) else {
            return false;
        };
        let old_bounds = self.list[at].live.as_ref().and_then(|l| l.hull_bounds());
        let mut restored_cells = false;
        let new_bounds = {
            let b = &mut self.list[at];
            let saved_panels = {
                let live = b.live.as_mut().unwrap();
                live.detached_wheels = live.carved_wheels;
                live.wheel_health = [1.0; 4];
                live.detached_panels = live.carved_panels;
                live.panel_health = [1.0; 6];
                live.elec_stall = 0.0;
                live.hurt = false;
                live.wrecked = false;
                if let Some(hull) = &mut live.hull {
                    hull.clear_crush();
                }
                std::mem::replace(&mut live.detached_panel_cells, std::array::from_fn(|_| Vec::new()))
            };
            for cells in saved_panels {
                for (c, k) in cells {
                    if c[0] < b.size[0] && c[1] < b.size[1] && c[2] < b.size[2] {
                        let idx = b.at(c[0], c[1], c[2]);
                        if b.cells[idx] == 0 {
                            b.cells[idx] = k;
                            restored_cells = true;
                        }
                    }
                }
            }
            b.wear = 0.0;
            // Its points are made again from its cells, and those under the wheels it has taken away (`off_the_wheels`).
            super::carve::reweigh(b);
            b.live.as_ref().and_then(|l| l.hull_bounds())
        };
        if let (Some((old_lo, old_hi)), Some((new_lo, new_hi))) = (old_bounds, new_bounds) {
            let origin = self.origin;
            let mut moved = false;
            for a in 0..3 {
                let mut axis_v = [0.0f32; 3];
                axis_v[a] = 1.0;
                let b1 = (a + 1) % 3;
                let b2 = (a + 2) % 3;
                for (s, old_face, delta) in [
                    (1.0f32, old_hi[a], new_hi[a] - old_hi[a]),
                    (-1.0f32, old_lo[a], old_lo[a] - new_lo[a]),
                ] {
                    if delta <= 1e-3 {
                        continue;
                    }
                    let (pos, rot) = (self.list[at].pos, self.list[at].rot);
                    let out_w = scale(turn(rot, axis_v), s);
                    let back_w = scale(out_w, -1.0);
                    let mut span1 = [f32::MAX, f32::MIN];
                    let mut span2 = [f32::MAX, f32::MIN];
                    let mut probes: Vec<(V, f32)> = Vec::new();
                    for &p in &self.list[at].points {
                        let d_p = s * (p[a] - old_face);
                        if d_p > 1e-3 {
                            let mut p_old = p;
                            p_old[a] = old_face;
                            probes.push((p_old, d_p));
                            span1[0] = span1[0].min(p[b1]);
                            span1[1] = span1[1].max(p[b1]);
                            span2[0] = span2[0].min(p[b2]);
                            span2[1] = span2[1].max(p[b2]);
                        }
                    }
                    // Also sample a 3x3 grid over the restored face's point span so thin posts between corners are caught.
                    if span1[0] <= span1[1] && span2[0] <= span2[1] {
                        for i1 in 0..3 {
                            let f1 = i1 as f32 * 0.5;
                            let v1 = span1[0] + (span1[1] - span1[0]) * f1;
                            for i2 in 0..3 {
                                let f2 = i2 as f32 * 0.5;
                                let v2 = span2[0] + (span2[1] - span2[0]) * f2;
                                let mut p_old = [0.0f32; 3];
                                p_old[a] = old_face;
                                p_old[b1] = v1;
                                p_old[b2] = v2;
                                probes.push((p_old, delta));
                            }
                        }
                    }
                    let mut need = 0.0f32;
                    for (p_old, d_p) in probes {
                        let w_old = add(pos, turn(rot, p_old));
                        if let Some(t_hit) = Self::first_solid_along(&mut self.ground, origin, w_old, out_w, d_p) {
                            // Ignore a bottom bumper point merely resting in <= 0.15-cell flat road contact slop.
                            if t_hit == 0.0 && a != 1 && out_w[1].abs() < 0.5 {
                                let c = origin.cell(w_old);
                                if !self.ground.stops(c[0], c[1] + 1, c[2]) && w_old[1] > (c[1] + 1) as f32 - 0.15 {
                                    continue;
                                }
                            }
                            need = need.max((d_p - t_hit + 0.05).min(delta + 0.1));
                        }
                    }
                    if need <= 0.0 {
                        continue;
                    }
                    // Verify backing out does not embed the opposite side into another solid wall.
                    let mut avail = need;
                    let trailing: Vec<V> = self.list[at].points.iter().copied()
                        .filter(|p| s * (p[a] - old_face) <= 1e-3)
                        .collect();
                    for p in trailing {
                        let w = add(pos, turn(rot, p));
                        let c = origin.cell(w);
                        if self.ground.stops(c[0], c[1], c[2]) {
                            continue;
                        }
                        if let Some(d_back) = Self::first_solid_along(&mut self.ground, origin, w, back_w, avail + 0.05) {
                            avail = avail.min((d_back - 0.05).max(0.0));
                        }
                    }
                    if avail > 1e-4 {
                        if !moved {
                            self.lets_go(at);
                            moved = true;
                        }
                        self.list[at].pos = add(self.list[at].pos, scale(back_w, avail));
                    }
                    // Fallback when pinned between two walls: lift slightly if clear overhead.
                    if avail + 0.1 < need && a != 1 {
                        let up_want = (need - avail).clamp(0.5, 2.0);
                        let mut up_avail = up_want;
                        let pos_now = self.list[at].pos;
                        let pts: Vec<V> = self.list[at].points.clone();
                        for p in pts {
                            let w = add(pos_now, turn(rot, p));
                            let c = origin.cell(w);
                            if self.ground.stops(c[0], c[1], c[2]) {
                                continue;
                            }
                            if let Some(d_up) = Self::first_solid_along(&mut self.ground, origin, w, [0.0, 1.0, 0.0], up_avail + 0.05) {
                                up_avail = up_avail.min((d_up - 0.05).max(0.0));
                            }
                        }
                        if up_avail > 0.1 {
                            if !moved {
                                self.lets_go(at);
                                moved = true;
                            }
                            self.list[at].pos[1] += up_avail;
                        }
                    }
                }
            }
            if moved {
                self.broadphase_stale = true;
                if let Some(live) = &mut self.list[at].live {
                    for foot in &mut live.feet {
                        (foot.road, foot.rise) = (f32::NAN, 0.0);
                    }
                }
            }
        }
        self.list[at].rouse();
        if restored_cells {
            self.broadphase_stale = true;
            let parent = &self.list[at];
            let faces = support::faces_of(&parent.cells, parent.size);
            let (pid, pcount, psize, pcom, pborn) = (parent.id, parent.count, parent.size, parent.com, parent.born);
            self.emit_born(pid, pcount, psize, pcom, pborn, faces);
        }
        true
    }

    /// Spawns an independent tumbling voxel `Body` for a `DetachedPart` sheared from `vehicle_id`,
    /// inheriting the part's world pose, linear velocity, and angular spin.
    /// For breakaway body panels (`part.panel.is_some()`), emits two `SKIN_CLIP` (`cut_kind = 5`) records:
    /// one for the detached panel body (`p1 = 0.0`) and one to strip that panel from the parent vehicle (`p1 = 1.0`, #584).
    fn spawn_detached_part(&mut self, vehicle_id: u32, part: &DetachedPart) -> Option<u32> {
        if self.list.len() >= self.body_limit() {
            return None;
        }
        let src_idx = self.list.iter().position(|b| b.id == vehicle_id)?;
        let (lo, hi) = part.local_box;
        let size = [
            hi[0].saturating_sub(lo[0]).max(1),
            hi[1].saturating_sub(lo[1]).max(1),
            hi[2].saturating_sub(lo[2]).max(1),
        ];
        let char_kind = crate::kinds::kind(crate::kinds::STEEL, crate::kinds::grey(14));
        let (grid, born, orig_born, skin_parent, parent_clip_words, parent_born) = {
            let src = &mut self.list[src_idx];
            let mut grid = vec![0 as Kind; size[0] * size[1] * size[2]];
            let mut cleared: Vec<([usize; 3], Kind)> = Vec::new();
            let mut count = 0usize;
            for y in 0..size[1] {
                for z in 0..size[2] {
                    for x in 0..size[0] {
                        let (sx, sy, sz) = (lo[0] + x, lo[1] + y, lo[2] + z);
                        if sx < src.size[0] && sy < src.size[1] && sz < src.size[2] {
                            let orig_k = src.cells[src.at(sx, sy, sz)];
                            if orig_k == 0 {
                                continue;
                            }
                            let mut k = orig_k;
                            if part.panel.is_some() {
                                if material(orig_k) == GLASS {
                                    continue;
                                }
                                cleared.push(([sx, sy, sz], orig_k));
                                if material(orig_k) == crate::kinds::LAMP {
                                    k = char_kind;
                                }
                            }
                            grid[x + size[0] * (z + size[2] * y)] = k;
                            count += 1;
                        }
                    }
                }
            }
            // Clear detached breakaway panel cells (plus any small disconnected slivers stranded by the panel cutout)
            // from the parent's 10 cm coarse grid so detached panels leave no phantom residual collision hull or
            // points on the chassis, while saving them for `repair()` (#1141).
            let mut parent_born = None;
            if let Some(panel_idx) = part.panel {
                if clear_panel_cells_from_body(src, panel_idx as usize, cleared) {
                    let faces = support::faces_of(&src.cells, src.size);
                    parent_born = Some((src.id, src.count, src.size, src.com, src.born, faces));
                }
            }
            // If the chassis cells in that region were already carved/hollow, synthesize a compact steel chunk.
            if count == 0 {
                grid.fill(crate::kinds::kind(crate::kinds::STEEL, crate::kinds::OWN));
            }
            let born = [
                src.born[0] + lo[0] as i32,
                src.born[1] + lo[1] as i32,
                src.born[2] + lo[2] as i32,
            ];
            let sp = if src.skin_parent != 0 { src.skin_parent } else { vehicle_id };
            let parent_clip = part.panel.and_then(|panel_idx| {
                build_skin_clip_words(
                    src,
                    sp,
                    SKIN_CUT_BREAKAWAY_PANEL,
                    [panel_idx as f32, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                )
            });
            (grid, born, src.orig_born, sp, parent_clip, parent_born)
        };
        if let Some((pid, pcount, psize, pcom, pborn, pfaces)) = parent_born {
            self.broadphase_stale = true;
            self.emit_born(pid, pcount, psize, pcom, pborn, pfaces);
        }
        let mut body = Body::new(self.next, grid, size, born).seat(self.origin);
        self.next += 1;
        body.pos = part.world_pos;
        body.rot = part.rot;
        body.vel = part.vel;
        body.spin = part.spin;
        body.lump = true;
        // Detached wheels disappear on rest instead of pouring road litter; breakaway vehicle panels sleep intact in place (#584).
        if part.panel.is_some() {
            body.orig_born = orig_born;
            body.skin_parent = skin_parent;
            body.passing = false;
            body.persist_sleep = true;
        } else {
            body.passing = true;
        }
        body.limit_points(LUMP_POINTS);
        let id = body.id;
        let panel_clip_words = part.panel.and_then(|panel_idx| {
            build_skin_clip_words(
                &body,
                skin_parent,
                SKIN_CUT_BREAKAWAY_PANEL,
                [panel_idx as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            )
        });
        self.born(&body);
        if let Some(words) = panel_clip_words {
            self.record(SKIN_CLIP, &words);
        }
        if let Some(words) = parent_clip_words {
            self.record(SKIN_CLIP, &words);
        }
        self.list.push(body);
        Some(id)
    }

    /// Tells a living thing what to do until it is told again, or for a second: go and turn and rise from -1 to 1,
    /// and whether to roll over once and to jump.
    pub fn drive(&mut self, id: u32, go: f32, turn: f32, rise: f32, roll: bool, jump: bool) -> bool {
        let Some(b) = self.living(id) else { return false };
        let live = b.live.as_mut().unwrap();
        let clean = |v: f32| if v.is_finite() { v.clamp(-1.0, 1.0) } else { 0.0 };
        (live.go, live.turn, live.rise) = (clean(go), clean(turn), clean(rise));
        // Clear boost_ask whenever driving controls update; callers requesting boost follow with `drive_aux` (#307).
        live.boost_ask = false;
        live.heard = 0.0;
        if roll && live.rolling == 0.0 && live.upright > 0.0 {
            live.rolling = std::f32::consts::TAU;
        }
        live.hop |= jump;
        if !live.idle() {
            b.rouse();
        }
        true
    }

    /// Drives a rolling vehicle along a line itself (#712, pilot.rs): `line` x, z pairs in the world's cells, `offset`
    /// cells right of it, `speed` cells a second. An empty line keeps the line it has and takes the new offset and
    /// speed; an empty line and a negative speed takes the pilot off (the vehicle is then the page's to tell). Answers
    /// whether it is a rolling vehicle and, given one, the line was one.
    pub fn pilot(&mut self, id: u32, line: &[f32], offset: f32, speed: f32) -> bool {
        let Some(b) = self.list.iter_mut().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides())) else { return false };
        let live = b.live.as_mut().unwrap();
        if line.is_empty() {
            if speed < 0.0 {
                live.pilot = None;
                live.pilot_steer = None;
                return true;
            }
            let Some(p) = live.pilot.as_mut() else { return false };
            if offset.is_finite() { p.offset = offset; }
            if speed.is_finite() { p.speed = speed; }
        } else {
            let Some(p) = super::pilot::Pilot::new(line, offset, if speed.is_finite() { speed } else { 0.0 }) else { return false };
            live.pilot = Some(Box::new(p));
        }
        b.rouse();
        true
    }

    /// Has a piloted vehicle follow another body `gap` cells behind it along its line (#712, pilot.rs `Follow`): its
    /// speed is then the lead's plus the gap closed, the pilot's speed a cap. A negative gap stops following. Answers
    /// whether it has a pilot.
    pub fn follow(&mut self, id: u32, lead: u32, gap: f32) -> bool {
        let Some(p) = self.list.iter_mut().find(|b| b.id == id).and_then(|b| b.live.as_mut()).and_then(|l| l.pilot.as_mut()) else { return false };
        p.follow = if gap >= 0.0 && lead != id { Some(super::pilot::Follow::new(lead, gap)) } else { None };
        true
    }

    /// How far a following vehicle is off its gap (cells, + too far back), None when it follows nothing seen.
    pub fn following(&self, id: u32) -> Option<f32> {
        let f = self.list.iter().find(|b| b.id == id)?.live.as_ref()?.pilot.as_ref()?.follow.as_ref()?;
        f.at.map(|_| f.err)
    }

    /// Where a piloted vehicle is on its line: cells along it and cells right of the lane held. None without a pilot.
    pub fn piloted(&self, id: u32) -> Option<(f64, f32)> {
        let p = self.list.iter().find(|b| b.id == id)?.live.as_ref()?.pilot.as_ref()?;
        Some((p.s, p.off))
    }

    /// Extra driving state for a living vehicle (#28, #307): nitrous boost (`boost > 0.5`), optional per-vehicle
    /// wetness override (`0..1`, combined via max with core `Bodies::rain_intensity`), and optional explicit surface
    /// grip override (`> 0` overrides live per-wheel `Ground` base grip while still applying rain, `<= 0` uses auto).
    /// Whether a blow that would break a rolling vehicle spares it (#704: a race keeps its driver in the car; the
    /// page resets the car onto the course). Turned off, a vehicle still `wrecked` stays so until repaired. Answers
    /// whether it was a rolling vehicle.
    pub fn keep(&mut self, id: u32, on: bool) -> bool {
        let Some(b) = self.list.iter_mut().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides())) else { return false };
        b.live.as_mut().unwrap().keep = on;
        true
    }

    /// Reads a rolling vehicle's authoritative physical damage snapshot as `LIVING_DAMAGE_WORDS` packed u32 words (#1151).
    pub fn damage_snapshot(&self, id: u32) -> Option<[u32; LIVING_DAMAGE_WORDS]> {
        let b = self.list.iter().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides()))?;
        let live = b.live.as_ref()?;
        let mut out = [0u32; LIVING_DAMAGE_WORDS];
        out[LIVING_DAMAGE_WEAR] = b.wear.clamp(0.0, 1.0).to_bits();
        out[LIVING_DAMAGE_FLAGS] = (live.wrecked as u32) | ((live.carved as u32) << 1) | ((live.hurt as u32) << 2);
        out[LIVING_DAMAGE_DETACHED_WHEELS] = live.detached_wheels as u32;
        out[LIVING_DAMAGE_CARVED_WHEELS] = live.carved_wheels as u32;
        out[LIVING_DAMAGE_DETACHED_PANELS] = live.detached_panels as u32;
        for i in 0..4 {
            out[LIVING_DAMAGE_WHEEL_HEALTH + i] = live.wheel_health[i].clamp(0.0, 1.0).to_bits();
        }
        for i in 0..6 {
            out[LIVING_DAMAGE_PANEL_HEALTH + i] = live.panel_health[i].clamp(0.0, 1.0).to_bits();
        }
        let crush = live.hull.as_ref().map_or([0.0; 6], |h| h.crush_depths());
        for i in 0..6 {
            out[LIVING_DAMAGE_HULL_CRUSH + i] = crush[i].max(0.0).to_bits();
        }
        Some(out)
    }

    /// Restores a rolling vehicle's authoritative physical damage snapshot from `LIVING_DAMAGE_WORDS` packed u32 words (#1151).
    /// Rejects malformed or non-finite inputs without mutating the vehicle.
    pub fn restore_damage(&mut self, id: u32, words: &[u32]) -> bool {
        if words.len() != LIVING_DAMAGE_WORDS {
            return false;
        }
        let wear = f32::from_bits(words[LIVING_DAMAGE_WEAR]);
        let mut wheel_health = [1.0f32; 4];
        for i in 0..4 {
            wheel_health[i] = f32::from_bits(words[LIVING_DAMAGE_WHEEL_HEALTH + i]);
        }
        let mut panel_health = [1.0f32; 6];
        for i in 0..6 {
            panel_health[i] = f32::from_bits(words[LIVING_DAMAGE_PANEL_HEALTH + i]);
        }
        let mut hull_crush = [0.0f32; 6];
        for i in 0..6 {
            hull_crush[i] = f32::from_bits(words[LIVING_DAMAGE_HULL_CRUSH + i]);
        }
        if !wear.is_finite()
            || wheel_health.iter().any(|v| !v.is_finite())
            || panel_health.iter().any(|v| !v.is_finite())
            || hull_crush.iter().any(|v| !v.is_finite())
        {
            return false;
        }
        let Some(at) = self.list.iter().position(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides())) else {
            return false;
        };
        let flags = words[LIVING_DAMAGE_FLAGS];
        let detached_wheels = (words[LIVING_DAMAGE_DETACHED_WHEELS] & 0xff) as u8;
        let carved_wheels = (words[LIVING_DAMAGE_CARVED_WHEELS] & 0xff) as u8;
        let detached_panels = (words[LIVING_DAMAGE_DETACHED_PANELS] & 0x3f) as u8;

        let b = &mut self.list[at];
        b.wear = wear.clamp(0.0, 1.0);
        let mut panels_to_clear: [bool; 6] = [false; 6];
        let front = {
            let live = b.live.as_mut().unwrap();
            live.wrecked = (flags & 1) != 0;
            live.carved |= (flags & 2) != 0;
            live.hurt = (flags & 4) != 0;
            live.carved_wheels |= carved_wheels;
            live.detached_wheels = detached_wheels | live.carved_wheels;
            live.detached_panels = detached_panels;
            for i in 0..4 {
                if (live.detached_wheels & (1u8 << i)) != 0 {
                    live.wheel_health[i] = 0.0;
                } else {
                    live.wheel_health[i] = wheel_health[i].clamp(0.0, 1.0);
                    if live.wheel_health[i] <= 0.0 {
                        live.detached_wheels |= 1u8 << i;
                    }
                }
                if (live.detached_wheels & (1u8 << i)) != 0 && i < live.feet.len() {
                    live.feet[i].pressed = 0.0;
                    live.feet[i].road = f32::NAN;
                    live.feet[i].rise = 0.0;
                }
            }
            for i in 0..6 {
                if (live.detached_panels & (1u8 << i)) != 0 {
                    live.panel_health[i] = 0.0;
                } else {
                    live.panel_health[i] = panel_health[i].clamp(0.0, 1.0);
                    if live.panel_health[i] <= 0.0 {
                        live.detached_panels |= 1u8 << i;
                    }
                }
                if (live.detached_panels & (1u8 << i)) != 0 && live.detached_panel_cells[i].is_empty() {
                    panels_to_clear[i] = true;
                }
            }
            live.front
        };
        let mut cleared_any_panel = false;
        for (p_idx, &clear) in panels_to_clear.iter().enumerate() {
            if !clear {
                continue;
            }
            let (lo, hi) = panel_box_in_current(b, front, p_idx);
            if lo[0] >= hi[0] || lo[1] >= hi[1] || lo[2] >= hi[2] {
                continue;
            }
            let mut cleared: Vec<([usize; 3], Kind)> = Vec::new();
            for y in lo[1]..hi[1].min(b.size[1]) {
                for z in lo[2]..hi[2].min(b.size[2]) {
                    for x in lo[0]..hi[0].min(b.size[0]) {
                        let k = b.cells[b.at(x, y, z)];
                        if k != 0 && material(k) != GLASS {
                            cleared.push(([x, y, z], k));
                        }
                    }
                }
            }
            if clear_panel_cells_from_body(b, p_idx, cleared) {
                cleared_any_panel = true;
            }
        }
        if let Some(hull) = b.live.as_mut().and_then(|l| l.hull.as_mut()) {
            hull.restore_crush(hull_crush);
        }
        // Preserve mass and COM across both fresh panel restore and motor retunes (never reweigh a stripped chassis).
        fit_points_to_hull(b);
        b.rouse();
        if cleared_any_panel {
            let (bid, bcount, bsize, bcom, bborn, bfaces) = (
                b.id,
                b.count,
                b.size,
                b.com,
                b.born,
                support::faces_of(&b.cells, b.size),
            );
            self.broadphase_stale = true;
            self.emit_born(bid, bcount, bsize, bcom, bborn, bfaces);
        }
        true
    }

    /// Sets how much of a rolling vehicle's crumple reserve is spent (`0` whole, `1` the next substantial blow breaks
    /// it): after a `repair`, a car put back on a race course partly repaired (#704). Answers whether it was one.
    pub fn set_wear(&mut self, id: u32, wear: f32) -> bool {
        let Some(b) = self.list.iter_mut().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides())) else { return false };
        if wear.is_finite() { b.wear = wear.clamp(0.0, 1.0); }
        true
    }

    pub fn drive_aux(&mut self, id: u32, boost: f32, wetness: f32, surface_grip: f32) -> bool {
        let Some(b) = self.living(id) else { return false };
        let live = b.live.as_mut().unwrap();
        if boost.is_finite() {
            live.boost_ask = boost > 0.5;
        }
        // NaN wetness means "no per-vehicle override — follow core `Bodies::rain_intensity`" (#307).
        live.wetness = if wetness.is_finite() { wetness.clamp(0.0, 1.0) } else { 0.0 };
        if surface_grip.is_finite() {
            live.surface_grip = if surface_grip > 0.0 { surface_grip.clamp(0.3, 1.5) } else { 0.0 };
        }
        if live.boost_ask {
            b.rouse();
        }
        true
    }

    /// Puts a living thing where it was: its middle of mass at a place, turned so, still. For a world that is
    /// started again, whose bodies are lost: each thing gets up where it last slept. And for a drawn car that comes
    /// to life where it was drawn (#72): a rolling vehicle put where another is coming in is moved out ahead of it,
    /// and what stands where that takes it is moved on (`clear`). Put where nothing moves, it is where it was put.
    pub fn place(&mut self, id: u32, pos: V, rot: Q) -> bool {
        let long = (rot[0] * rot[0] + rot[1] * rot[1] + rot[2] * rot[2] + rot[3] * rot[3]).sqrt();
        if !(long > 0.5 && long < 2.0) || pos.iter().any(|v| !v.is_finite()) {
            return false;
        }
        let pos = self.origin.heard(pos);
        let Some(at) = self.list.iter().position(|b| b.id == id && b.live.is_some()) else { return false };
        // It is somewhere else now: what is asked of where bodies are is asked afresh (#335).
        self.broadphase_stale = true;
        if self.list[at].ghostly() {
            // A ghost waits where it is put, its points turned as it now stands for whatever comes at it. What
            // slept on it where it was, and what sleeps where it now is, are woken before the next step (sleep.rs).
            let b = &mut self.list[at];
            let from = b.aabb();
            (b.pos, b.rot) = (pos, rot.map(|v| v / long));
            let rot = b.rot;
            b.turned = b.points.iter().map(|&p| turn(rot, p)).collect();
            b.lie_as_a_ghost();
            self.moved(at, from);
            return true;
        }
        // What slept with it, or on it, where it was is woken: it is gone from there.
        self.lets_go(at);
        let b = &mut self.list[at];
        b.rouse();
        (b.pos, b.rot, b.vel, b.spin) = (pos, rot.map(|v| v / long), [0.0; 3], [0.0; 3]);
        let front = turn(b.rot, FRONTS[b.live.as_ref().unwrap().front as usize]);
        let live = b.live.as_mut().unwrap();
        live.heading = front[2].atan2(front[0]);
        (live.steer_now, live.steer_rad, live.impact_cool) = (0.0, 0.0, 0.0);
        (live.burnout_charge, live.launch_timer, live.launch_power) = (0.0, 0.0, 0.0);
        (live.boost_ask, live.boost_on, live.boost_cd, live.air_time, live.overturned) = (false, false, 0.0, 0.0, 0.0);
        live.wetness = 0.0;
        live.road_pulse = 0;
        live.elec_stall = 0.0;
        live.surf_base = 1.0;
        (live.road_grade, live.road_cross) = (0.0, 0.0);
        // What its feet knew of the road was where it stood before.
        for foot in &mut live.feet {
            (foot.road, foot.rise, foot.surf) = (f32::NAN, 0.0, 1.0);
            foot.surf_cell = [i32::MIN; 3];
        }
        // A vehicle is put clear of whatever is coming into the place (hull.rs): by now a car that struck it is there.
        self.clear(id);
        true
    }

    /// Someone's body (#264): a living thing that is a plain box of cells nobody draws, so wide, so tall and so deep,
    /// with its low corner at a place. It is moved as any living thing is, by its motor and what it is told
    /// (`walk`); the figure is drawn at it by whoever draws people. Returns its id.
    pub fn figure(&mut self, size: [usize; 3], low: [i32; 3]) -> u32 {
        self.spawned = 0;
        if size.iter().any(|&s| s == 0 || s > 32) {
            return 0;
        }
        self.aim(low);
        let mut body = Body::new(self.next, vec![crate::kinds::kind(crate::kinds::WOOD, crate::kinds::OWN); size[0] * size[1] * size[2]], size, low).seat(self.origin);
        self.next += 1;
        let mut live = Live::new();
        live.figure = true;
        body.live = Some(Box::new(live));
        let mut words = vec![body.id, size[0] as u32, size[1] as u32, size[2] as u32];
        words.extend(body.com.iter().map(|v| v.to_bits()));
        self.record(FIGURE, &words);
        self.list.push(body);
        self.spawned = self.next - 1;
        self.spawned
    }

    /// A ghost (`Live::ghost`): a box so wide, tall and deep with its low corner at a place, for a body that is
    /// moved elsewhere. Put it where that body is with `place`. Nothing is told of its birth. Returns its id.
    pub fn ghost(&mut self, size: [usize; 3], low: [i32; 3]) -> u32 {
        self.spawned = 0;
        if size.iter().any(|&s| s == 0 || s > 32) {
            return 0;
        }
        self.aim(low);
        let mut body = Body::new(self.next, vec![crate::kinds::kind(crate::kinds::WOOD, crate::kinds::OWN); size[0] * size[1] * size[2]], size, low).seat(self.origin);
        self.next += 1;
        let mut live = Live::new();
        (live.figure, live.ghost) = (true, true);
        body.live = Some(Box::new(live));
        body.turned = body.points.clone();
        body.lie_as_a_ghost();
        self.list.push(body);
        self.spawned = self.next - 1;
        self.spawned
    }

    /// A push on a living thing: so much speed added to it at once (cells a second), as a blow gives.
    pub fn kick(&mut self, id: u32, speed: V) -> bool {
        let Some(b) = self.living(id) else { return false };
        if speed.iter().any(|v| !v.is_finite()) {
            return false;
        }
        b.rouse();
        b.vel = add(b.vel, speed.map(|v| v.clamp(-2000.0, 2000.0)));
        if let Some(live) = &mut b.live {
            let speed_sq = dot(speed, speed);
            // Carried by a real blow/vault (`|speed| >= 15` cells/s) for a third of a second; gentle contact
            // separation nudges keep leg friction active so bumping a counter/car/NPC settles cleanly (#1132).
            if speed_sq >= 225.0 {
                live.reel = 0.35;
            }
            if live.rides() && speed_sq >= 25.0 {
                live.impact_cool = live.impact_cool.max(0.35);
            }
        }
        true
    }

    /// Tells what goes on legs where to face and how to go: `heading` is the way it faces (its front at cos, 0,
    /// sin of it), go and side from -1 to 1 forward and to its right, rise up and down for what flies, and
    /// whether to jump. Held for a second, as `drive` is.
    pub fn walk(&mut self, id: u32, heading: f32, go: f32, side: f32, rise: f32, jump: bool) -> bool {
        let Some(b) = self.living(id) else { return false };
        let live = b.live.as_mut().unwrap();
        let clean = |v: f32| if v.is_finite() { v.clamp(-1.0, 1.0) } else { 0.0 };
        (live.go, live.side, live.rise, live.turn) = (clean(go), clean(side), clean(rise), 0.0);
        let turned = heading.is_finite() && (heading - live.heading).abs() > 1e-3;
        if heading.is_finite() {
            live.heading = heading;
        }
        live.heard = 0.0;
        live.hop |= jump;
        if !live.idle() || turned {
            b.rouse();
        }
        true
    }

    /// Takes a living thing out of the world at once, leaving nothing: someone's body when they go.
    pub fn vanish(&mut self, id: u32) -> bool {
        let Some(at) = self.list.iter().position(|b| b.id == id && b.live.is_some()) else { return false };
        // What slept with it or on it wakes (sleep.rs); what burned on it or was joined to it is let go; and where
        // bodies are is asked afresh (#335).
        let body = self.take_out(at, false);
        self.detach_removed_body(body.id);
        // Told as a body that is no more, with nothing born of it.
        self.record(BROKE, &[body.id]);
        true
    }

    /// How a living thing falls and climbs (`Live::fall`, `Live::climb`): numbers beside its motor's.
    pub fn ways(&mut self, id: u32, fall: f32, climb: f32) -> bool {
        let Some(b) = self.living(id) else { return false };
        if !fall.is_finite() || !climb.is_finite() {
            return false;
        }
        let live = b.live.as_mut().unwrap();
        (live.fall, live.climb) = (fall.clamp(0.0, 3.0), climb.clamp(0.0, 100_000.0));
        b.rouse();
        true
    }

    /// Which way is down for a living thing: a way (it need not be a unit; nothing puts it back as the world's), and
    /// whether it clings, turning its down to whatever face it walks onto.
    pub fn down(&mut self, id: u32, way: V, cling: bool) -> bool {
        let Some(b) = self.living(id) else { return false };
        if way.iter().any(|v| !v.is_finite()) {
            return false;
        }
        let long = dot(way, way).sqrt();
        // The turn that takes the world's down to that way, the short way round; straight up is half a turn about x.
        let base = if long < 1e-3 || (way[1] / long) < -0.9999 {
            None
        } else {
            let d = scale(way, 1.0 / long);
            let (axis, cos) = (cross([0.0, -1.0, 0.0], d), -d[1]);
            if cos < -0.9999 { Some([1.0, 0.0, 0.0, 0.0]) } else {
                let s = ((1.0 + cos) * 2.0).sqrt();
                Some([axis[0] / s, axis[1] / s, axis[2] / s, s * 0.5])
            }
        };
        let live = b.live.as_mut().unwrap();
        (live.base, live.frame, live.cling, live.turning) = (base, base, cling, 0);
        b.rouse();
        true
    }

    /// A living thing lives no more: it is a body like any other, and lies down as cells when it is still.
    pub fn end(&mut self, id: u32) -> bool {
        let Some(b) = self.living(id) else { return false };
        b.live = None;
        b.rouse();
        true
    }

    /// Of this step's touches, the hardest meetings are kept to be told: one for each pair of things, from how fast
    /// they were closing when the step began. Things that rest on each other close at next to nothing and are not told.
    pub(super) fn meetings(&mut self) -> usize {
        let from = self.struck.len();
        let mut found: Vec<(Struck, usize)> = Vec::new();
        // Damage follows the solver even when a particularly busy step drops some of its cosmetic STRUCK events.
        let mut crashes: Vec<VehicleImpact> = Vec::new();
        let mut t = 0;
        while t < self.touches.len() {
            let (a, b) = (self.touches[t].a, self.touches[t].b);
            let (mut hardest, mut push) = (t, 0.0);
            let mut end = t;
            while end < self.touches.len() && self.touches[end].a == a && self.touches[end].b == b {
                if self.touches[end].closing < self.touches[hardest].closing {
                    hardest = end;
                }
                push += self.touches[end].pushed;
                end += 1;
            }
            let start = t;
            t = end;
            let touch = &self.touches[hardest];
            let closing_speed = -touch.closing;
            if closing_speed < STRUCK_FROM {
                continue;
            }
            let body = &self.list[a];
            let fig_a = body.live.as_ref().is_some_and(|l| l.figure);
            let fig_b = b != NONE && self.list[b].live.as_ref().is_some_and(|l| l.figure);
            // The strongest contact might be a landing while a second one
            // struck a wall. Never mask a simultaneous crushing contact.
            let road = b == NONE && body.live.as_ref().is_some_and(|l| l.rides())
                && road_load(body.rot, touch.n, closing_speed)
                && self.touches[start..end].iter().all(|t| t.pushed <= 0.0 || -t.closing < CRUSH_FROM || road_load(body.rot, t.n, -t.closing));
            let flags = body.live.is_some() as u32
                | if road { STRUCK_ROAD_LOAD } else { 0 }
                | if b != NONE && self.list[b].live.is_some() { 2 } else { 0 }
                | if fig_a { 8 } else { 0 }
                | if fig_b { 16 } else { 0 };
            // A sign that was knocked down bounces on the bonnet: told as the wall that would have cost the car as much, as
            // the blow that felled it was (knock.rs), and not as a crash at that speed.
            let told = if b != NONE && flags & 24 == 0 && (body.felled.is_some() && flags & 2 != 0 || self.list[b].felled.is_some() && flags & 1 != 0) {
                let (one, two) = (body.inv_mass, self.list[b].inv_mass);
                closing_speed * (one.min(two) / (one + two)).sqrt()
            } else {
                closing_speed
            };
            if told >= STRUCK_FROM {
                found.push((Struck { a: body.id, b: if b == NONE { 0 } else { self.list[b].id }, at: add(body.pos, touch.ra), speed: told, push, kinds: [0, 0], flags }, hardest));
            }
            // Arm post-impact assist cooldown before `found.truncate(STRUCK_MOST)` so busy steps cannot drop it (#307).
            // Skip low-speed ground contacts while rollover recovery is already active so the recovery hop/roll does
            // not self-abort via `impact_cool`; body-vs-body collisions and high-speed impacts still arm it.
            if push > 0.0 && flags & 24 == 0 {
                for (idx, other) in [(a, b), (b, a)] {
                    if idx == NONE || (other != NONE && self.list[other].ghostly()) {
                        continue;
                    }
                    if let Some(live) = &mut self.list[idx].live {
                        let recovering_ground = other == NONE && live.overturned >= 0.35 && closing_speed < CRUSH_FROM;
                        if live.rides() && !recovering_ground {
                            live.impact_cool = live.impact_cool.max(0.45);
                        }
                    }
                }
            }
            if push <= 0.0 || closing_speed < CRUSH_FROM || flags & 24 != 0 {
                continue;
            }
            for (idx, other) in [(a, b), (b, a)] {
                if idx == NONE || self.list[idx].live.as_ref().is_none_or(|live| live.hull.is_none() || live.ghost)
                    || (other != NONE && self.list[other].ghostly())
                {
                    continue;
                }
                let rot = self.list[idx].rot;
                let Some(hit) = self.touches[start..end].iter()
                    .filter(|t| {
                        if t.pushed <= 0.0 || -t.closing < CRUSH_FROM {
                            return false;
                        }
                        // Normal upright road landings and driveable ramp entries (world surface pushing upward onto
                        // the vehicle's underside) must not crush the bottom hull face or clip the nose on a ramp.
                        if other == NONE {
                            let inward = if idx == a { t.n } else { scale(t.n, -1.0) };
                            if road_load(rot, inward, -t.closing) {
                                return false;
                            }
                        }
                        true
                    })
                    .max_by(|x, y| y.closing.total_cmp(&x.closing).then(x.pushed.total_cmp(&y.pushed)))
                else { continue };
                let (r, outward) = if idx == a { (hit.ra, scale(hit.n, -1.0)) } else { (hit.rb, hit.n) };
                let inward = scale(outward, -1.0);
                // Measure the vehicle's actual velocity change at the struck corner from touches aligned with this face.
                // Against static walls (infinite mass) this matches closing speed; against tiny loose debris it scales
                // by actual momentum transfer so leaves/wood/glass lumps cannot crush the hull or shear off a wheel.
                let mut face_push = 0.0f32;
                let mut j_sum = [0.0f32; 3];
                let mut l_sum = [0.0f32; 3];
                for t in &self.touches[start..end] {
                    if t.pushed <= 0.0 {
                        continue;
                    }
                    let dir = if idx == a { t.n } else { scale(t.n, -1.0) };
                    if dot(dir, inward) <= 0.2 {
                        continue;
                    }
                    let rt = if idx == a { t.ra } else { t.rb };
                    let j = scale(dir, t.pushed);
                    j_sum = add(j_sum, j);
                    l_sum = add(l_sum, cross(rt, j));
                    face_push += t.pushed;
                }
                let body = &self.list[idx];
                let dv_com = scale(j_sum, body.inv_mass);
                let dw = body.turn_resist(l_sum);
                let dv_n = dot(add(dv_com, cross(dw, r)), inward).max(0.0);
                let speed = if other != NONE { (-hit.closing).min(dv_n) } else { -hit.closing };
                if speed < CRUSH_FROM || face_push <= 0.0 {
                    continue;
                }
                let crash = VehicleImpact { body: idx, point: add(body.pos, r), outward, speed, push: face_push };
                if let Some(previous) = crashes.iter_mut().find(|c| c.body == idx) {
                    if face_push > previous.push {
                        *previous = crash;
                    }
                } else {
                    crashes.push(crash);
                }
            }
        }
        // Only the hardest few of a call are told, so only those of this step that could be among them are finished:
        // what the world is made of is not cheap to ask.
        found.sort_unstable_by(|x, y| y.0.push.total_cmp(&x.0.push));
        found.truncate(STRUCK_MOST);
        for (mut s, k) in found {
            let (a, b, ra, n) = { let t = &self.touches[k]; (t.a, t.b, t.ra, t.n) };
            let theirs = if b == NONE {
                self.met(s.at, n).map_or(0, |c| self.ground.kind(c[0], c[1], c[2]))
            } else {
                let other = &self.list[b];
                let (cell, _) = other.cell_at(s.at);
                if other.solid(cell) { other.cells[other.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] } else { other.stuff as Kind }
            };
            s.kinds = [self.list[a].kind_at(ra), theirs];
            self.struck.push(s);
        }
        for crash in crashes {
            let id = self.list[crash.body].id;
            for part in self.apply_vehicle_impact(crash) {
                self.spawn_detached_part(id, &part);
            }
        }
        from
    }

    /// The cell of the standing world that a touch at `p`, pushed out along `n`, was against: a little back into
    /// it, for the touch has been eased out by now, and not far, for a thin wall is soon passed.
    pub(super) fn met(&mut self, p: V, n: V) -> Option<[i32; 3]> {
        let o = self.origin;
        [0.3, 0.0, 0.6, 1.0].into_iter().map(|deep| o.cell(sub(p, scale(n, deep)))).find(|c| self.ground.stops(c[0], c[1], c[2]))
    }

    /// Marks the meetings of this step that a thing was in as ones that broke something.
    pub(super) fn broke(&mut self, id: u32, from: usize) {
        for s in &mut self.struck[from..] {
            if s.a == id || s.b == id {
                s.flags |= 4;
            }
        }
    }

    /// Tells how each living thing that is awake is doing: for a readout, for drawing its wheels, and for finding what holds one that will not move.
    pub(super) fn tell_live(&mut self) {
        let mut words: Vec<u32> = Vec::new();
        for b in &mut self.list {
            let Some(live) = &mut b.live else { continue };
            if b.asleep {
                continue;
            }
            let front = turn(b.rot, FRONTS[live.front as usize]);
            let touches = b.touched;
            let told = if live.heard < HOLD { [live.go, live.turn, live.rise] } else { [0.0; 3] };
            let mut flags = live.aloft as u32;
            let mut q = live.frame.unwrap_or([0.0, 0.0, 0.0, 1.0]);
            if live.rides() {
                // Rolling vehicles have no walker rotation. Tag their steering
                // and ground speed so a sideways skid cannot look parked.
                flags |= 64;
                let horizontal = (b.vel[0] * b.vel[0] + b.vel[2] * b.vel[2]).sqrt();
                let pulse = std::mem::take(&mut live.road_pulse) as f32 / 3.0;
                q = [live.steer_rad, horizontal, pulse, 1.0];
                if live.boost_on { flags |= 2; }
                if live.launch_timer > 0.0 { flags |= 4; }
                if live.detached_wheels & !live.carved_wheels != 0 || live.detached_panels != 0 || live.hull.as_ref().is_some_and(|h| h.is_crushed()) { flags |= 8; }
                if live.is_stalled() { flags |= 16; }
                if live.wrecked { flags |= 32; }
                flags |= ((live.boost_fuel.clamp(0.0, 1.0) * 255.0).round() as u32) << 8;
                flags |= ((live.burnout_charge.clamp(0.0, 1.0) * 255.0).round() as u32) << 16;
                flags |= ((live.detached_wheels & 0x0f) as u32) << 24;
                // How much of its crumple reserve is spent, in fifteenths (#704): the page lets an engine burn only near the end of it.
                flags |= ((b.wear.clamp(0.0, 1.0) * 15.0).round() as u32) << 28;
            }
            words.extend([b.id, dot(b.vel, front).to_bits(), live.on, touches, told[0].to_bits(), told[1].to_bits(), told[2].to_bits(), flags, q[0].to_bits(), q[1].to_bits(), q[2].to_bits(), q[3].to_bits()]);
        }
        if !words.is_empty() {
            self.record(LIVE, &words);
        }
    }

    /// Tells the hardest meetings since the last call.
    pub(super) fn tell_struck(&mut self) {
        let mut struck = std::mem::take(&mut self.struck);
        struck.sort_unstable_by(|x, y| y.push.total_cmp(&x.push));
        for s in struck.iter().take(STRUCK_MOST) {
            let at = self.origin.words(s.at);
            self.record(STRUCK, &[s.a, s.b, at[0], at[1], at[2], s.speed.to_bits(), s.push.to_bits(), s.kinds[0] as u32, s.kinds[1] as u32, s.flags]);
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::kinds::{BRICK, OWN, STEEL, WOOD, kind};

    /// The street the solver's own tests use: it rises along x, two cells in four metres.
    const X: i32 = 700;
    const Z: i32 = 4070;

    /// A box with walls one cell thick.
    pub fn shell(size: [usize; 3], k: Kind) -> Vec<Kind> {
        let mut cells = vec![0; size[0] * size[1] * size[2]];
        for y in 0..size[1] {
            for z in 0..size[2] {
                for x in 0..size[0] {
                    if x == 0 || y == 0 || z == 0 || x == size[0] - 1 || y == size[1] - 1 || z == size[2] - 1 {
                        cells[x + size[0] * (z + size[2] * y)] = k;
                    }
                }
            }
        }
        cells
    }

    const CAR: [usize; 3] = [42, 10, 18];
    /// The engine's own car, as the page makes it (`page/living.ts` `car`): a steel shell 4.2 m long under a glass
    /// cabin, four wheels with a foot at each, the front two steering and the back two driving, 6 m/s gathered each
    /// second up to 20 m/s. Its wheels stand over the road on their feet: nothing of it but its feet meets the road.
    pub fn car(bodies: &mut Bodies, low: [i32; 3]) -> u32 {
        laden(bodies, low, 0)
    }

    /// The engine's car with so many cells of steel laid inside its lower shell along its right side (+z), from the
    /// side in: a car as lopsided as one made from words or a photograph is.
    pub fn laden(bodies: &mut Bodies, low: [i32; 3], load: usize) -> u32 {
        let mut cells = vec![0; CAR[0] * CAR[1] * CAR[2]];
        let mut set = |x: usize, y: usize, z: usize, k: Kind| cells[x + CAR[0] * (z + CAR[2] * y)] = k;
        for y in 2..10 {
            for z in 1..17 {
                for x in 0..42 {
                    let cabin = y >= 6;
                    if cabin && !(10..31).contains(&x) {
                        continue;
                    }
                    let (x0, x1, y0, y1) = if cabin { (10, 30, 6, 9) } else { (0, 41, 2, 5) };
                    if x == x0 || x == x1 || z == 1 || z == 16 || y == y0 || y == y1 {
                        set(x, y, z, if cabin && y > 6 && y < 9 { kind(crate::kinds::GLASS, OWN) } else { kind(STEEL, OWN) });
                    }
                }
            }
        }
        for z in [3, 4, 13, 14] { for y in [3, 4] { set(41, y, z, kind(crate::kinds::LAMP, OWN)); } }
        for k in 0..load {
            let (x, y, z) = (1 + k % 40, 3 + k / 40 % 2, 15 - k / 80);
            set(x, y, z, kind(STEEL, OWN));
        }
        for x0 in [4, 32] {
            for z in [0, 17] {
                for x in x0..x0 + 6 {
                    for y in 0..6 {
                        if !((x == x0 || x == x0 + 5) && (y == 0 || y == 5)) {
                            set(x, y, z, kind(STEEL, OWN));
                        }
                    }
                }
            }
        }
        let id = bodies.spawn(cells, CAR, low, false);
        let mut numbers = vec![0.0, 1.3, 60.0, 200.0, 0.55, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
        for (x, z, front) in [(7.0, 1.0, false), (7.0, 17.0, false), (35.0, 1.0, true), (35.0, 17.0, true)] {
            numbers.extend([x, 3.0, z, 6.0, front as u32 as f32, !front as u32 as f32]);
        }
        assert!(bodies.motor(id, &numbers));
        id
    }

    /// A car as fast as a real one (`~/.village/engine/fast-voxels`, the Richter K3's measured motor): 240 km/h at the
    /// top, 0 to 100 in 6.3 s, all four feet driving. A steel shell 4.8 m by 2.2 m with its floor so many cells up
    /// (2 is a real car's 0.2 m; at none it scrapes the road).
    pub fn fast_car(bodies: &mut Bodies, low: [i32; 3], floor: usize) -> u32 {
        let size = [48usize, 16, 22];
        let mut cells = shell(size, kind(STEEL, OWN));
        for y in 0..floor { for z in 0..size[2] { for x in 0..size[0] { cells[x + size[0] * (z + size[2] * y)] = 0; } } }
        let id = bodies.spawn(cells, size, low, false);
        let mut numbers = vec![0.0, 0.88, 56.0, 666.7, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
        for (x, z, reach, front) in [(38.56, 2.7, 5.94, true), (38.56, 19.3, 5.94, true), (9.62, 2.7, 7.09, false), (9.62, 19.3, 7.09, false)] {
            numbers.extend([x, 3.88, z, reach, front as u32 as f32, 1.0]);
        }
        numbers.extend([1.0, 0.0]);
        assert!(bodies.motor(id, &numbers));
        id
    }

    /// A level strip of road high over the town, 3 km long and 35 m wide, its top at 2400. Returns where a car's
    /// low corner goes on it, at x 760.
    pub fn level(bodies: &mut Bodies) -> [i32; 3] {
        let runs: Vec<Run> = (2398..2400).flat_map(|y| (3900..4250).map(move |z| Run { x0: 0, x1: 30000, y, z, kind: kind(crate::kinds::ASPHALT, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        [760, 2403, 4055]
    }

    /// Where a car's low corner goes on the main street at x 760: the lane between z 4046 and 4094 is clear for a
    /// kilometre, and climbs 4% to 13%.
    pub fn street() -> [i32; 3] {
        [760, city::ground(785, 4065) + 4, 4055]
    }

    /// How far its lowest point that can meet the world is over the ground under it (cells).
    pub fn clearance(bodies: &mut Bodies, id: u32) -> f32 {
        let b = bodies.list.iter().find(|b| b.id == id).unwrap();
        let points: Vec<V> = b.points.iter().map(|&p| add(b.pos, turn(b.rot, p))).collect();
        let origin = bodies.origin;
        points.iter().map(|p| {
            let [x, _, z] = origin.cell(*p);
            let mut y = p[1].floor() as i32 + 2;
            while y > p[1] as i32 - 40 && !bodies.ground.solid(x, y, z) { y -= 1; }
            p[1] - (y + 1) as f32
        }).fold(f32::MAX, f32::min)
    }

    /// How far its feet are pressed in, on the mean (cells).
    pub fn pressed(bodies: &Bodies, id: u32) -> f32 {
        let feet = &the(bodies, id).live.as_ref().unwrap().feet;
        feet.iter().map(|f| f.pressed).sum::<f32>() / feet.len() as f32
    }

    /// What a run flat out showed: how fast, how far, how low its lowest point came over the road (and stood at
    /// rest), how much lower than it stands it rode on its feet over any second, how often it struck the world, how
    /// far off its line it went.
    pub struct Drove { pub fastest: f32, pub went: f32, pub seconds: f32, pub lowest: f32, pub rest: f32, pub sank: f32, pub struck: usize, pub broke: bool, pub off: f32 }

    /// Left to stand for 2 s, then flat out along +x for so many seconds, told no turn. With `say`, a line a second.
    pub fn flat_out(bodies: &mut Bodies, id: u32, seconds: f32, say: bool) -> Drove {
        run(bodies, 2.0, id, [0.0; 3]);
        let (rest, stands, from) = (clearance(bodies, id), pressed(bodies, id), spot(bodies, id));
        let mut d = Drove { fastest: 0.0, went: 0.0, seconds: 0.0, lowest: rest, rest, sank: 0.0, struck: 0, broke: false, off: 0.0 };
        let mut sunk = Vec::new();
        for k in 1..=(seconds * 60.0) as usize {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            d.struck += records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id && s[1] == 0).count();
            if !bodies.list.iter().any(|b| b.id == id && b.live.is_some()) {
                d.broke = true;
                break;
            }
            d.seconds = k as f32 / 60.0;
            let low = clearance(bodies, id);
            d.lowest = d.lowest.min(low);
            sunk.push(pressed(bodies, id) - stands);
            if sunk.len() >= 60 {
                d.sank = d.sank.max(sunk[sunk.len() - 60..].iter().sum::<f32>() / 60.0);
            }
            let b = the(bodies, id);
            let speed = dot(b.vel, b.vel).sqrt();
            d.fastest = d.fastest.max(speed);
            let at = spot(bodies, id);
            d.off = d.off.max((at[2] - from[2]).abs());
            d.went = at[0] - from[0];
            if say && k % 60 == 0 {
                let feet: Vec<f32> = b.live.as_ref().unwrap().feet.iter().map(|f| (f.pressed * 10.0).round() / 10.0).collect();
                eprintln!("  {:4.0} s: {:4.0} km/h at x {:5.0}, its lowest point {low:.2} over the road, {:5.1} off its line, feet pressed {feet:?}, tipped {:.1}, {} strikes", d.seconds, speed * 0.36, at[0], at[2] - from[2], tipped(b), d.struck);
            }
        }
        d
    }

    pub fn tipped(b: &Body) -> f32 {
        (1.0 - 2.0 * (b.rot[0] * b.rot[0] + b.rot[2] * b.rot[2])).clamp(-1.0, 1.0).acos().to_degrees()
    }

    /// Runs the solver for some seconds, telling one thing the same all the while. Returns the records told.
    pub fn run(bodies: &mut Bodies, seconds: f32, id: u32, told: [f32; 3]) -> Vec<u32> {
        let mut out = Vec::new();
        for _ in 0..(seconds * 60.0) as usize {
            bodies.drive(id, told[0], told[1], told[2], false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            out.extend_from_slice(&bodies.out);
        }
        out
    }

    pub(crate) fn records(out: &[u32], tag: u32) -> Vec<Vec<u32>> {
        let (mut i, mut found) = (0, Vec::new());
        while i < out.len() {
            let n = out[i + 1] as usize;
            if out[i] == tag {
                found.push(out[i + 2..i + 2 + n].to_vec());
            }
            i += 2 + n;
        }
        found
    }

    pub fn the(bodies: &Bodies, id: u32) -> &Body {
        bodies.list.iter().find(|b| b.id == id).expect("the thing is still a body")
    }

    /// Where a body's middle of mass is in the world's cells (`Bodies::place_of`), as an `f32`: what a test compares
    /// with the world's cells, measures across a move of the origin, and hands to calls that take the world's cells
    /// (`place`, `throw_ball`). `b.pos` is counted from the origin, which moves with what is awake (#321).
    pub fn spot(bodies: &Bodies, id: u32) -> V {
        bodies.place_of(the(bodies, id)).map(|v| v as f32)
    }

    #[test]
    fn a_hull_rides_the_street_and_the_sea() {
        // An open steel hull 5 m by 2.4 m, as a craft would be: hover 5, no lift.
        let size = [50usize, 9, 24];
        let hull = |bodies: &mut Bodies, low: [i32; 3]| {
            let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
            for z in 1..size[2] - 1 { for x in 1..size[0] - 1 { cells[x + size[0] * (z + size[2] * (size[1] - 1))] = 0; } }
            let id = bodies.spawn(cells, size, low, false);
            assert!(bodies.motor(id, &[0.0, 1.0, 60.0, 110.0, 0.0, 5.0, 0.0, 30.0, 1.2, 0.0, 400.0]));
            id
        };
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let id = hull(&mut bodies, [X, ground + 12, Z - 12]);
        run(&mut bodies, 3.0, id, [0.0; 3]);
        let (b, from) = (the(&bodies, id), spot(&bodies, id));
        let over = from[1] - b.com[1] - city::ground(from[0] as i32, from[2] as i32) as f32;
        eprintln!("the hull over the street: {over:.1} (com {:?}), speed {:?}", b.com, b.vel);
        run(&mut bodies, 2.0, id, [1.0, 0.0, 0.0]);
        let went = sub(spot(&bodies, id), from);
        eprintln!("driven two seconds over the street it went {went:?}");
        assert!((over - 5.0).abs() < 3.0 && went[0] > 80.0, "it rides half a metre over the street and goes along it: {over}, {went:?}");
        // Out at sea: found by going west until the land is under the sea's level.
        let mut x = X - 40_000;
        while city::ground(x, Z) >= city::SEA - 20 && x > X - 200_000 { x -= 500; }
        let floor = city::ground(x, Z);
        let mut bodies = Bodies::new();
        let id = hull(&mut bodies, [x, 14, Z - 12]);
        run(&mut bodies, 3.0, id, [0.0; 3]);
        let b = the(&bodies, id);
        let over = b.pos[1] - b.com[1];
        eprintln!("at sea (x {x}, the floor at {floor}): the hull's bottom {over:.1} over the water, speed {:?}", b.vel);
        assert!(over > 2.0 && over < 8.0, "it rides the sea's top, not its floor: {over}");
        let from = spot(&bodies, id);
        run(&mut bodies, 2.0, id, [1.0, 0.0, 0.0]);
        let b = the(&bodies, id);
        let went = sub(spot(&bodies, id), from);
        eprintln!("driven two seconds at sea it went {went:?}");
        assert!(went[0] > 100.0 && (b.pos[1] - b.com[1]) > 2.0, "and goes over it: {went:?}");
        // Up a beach: from the sea 30 m off the shore, east until it is over land.
        // A beach, not a cliff: along the coast, the first place where the land comes up out of the sea gently.
        let (mut shore, mut at) = (x, Z);
        'found: for dz in 0..400 {
            at = Z + dz * 500;
            shore = x;
            while city::ground(shore, at) < 0 { shore += 10; }
            if city::ground(shore - 30, at) > -8 && (1..14).contains(&city::ground(shore + 100, at)) { break 'found; }
        }
        eprintln!("a beach at x {shore}, z {at}: the land from 60 cells out to 120 in: {:?}", (-6..=12).map(|k| city::ground(shore + k * 10, at)).collect::<Vec<_>>());
        let mut bodies = Bodies::new();
        let id = hull(&mut bodies, [shore - 300, 14, at - 12]);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        run(&mut bodies, 8.0, id, [1.0, 0.0, 0.0]);
        let (b, p) = (the(&bodies, id), spot(&bodies, id));
        let under = city::ground(p[0] as i32, p[2] as i32);
        eprintln!("from the sea towards the shore at x {shore}: it is at {p:?}, the land there at {under}, tipped {:.0}", tipped(b));
        assert!(p[0] > shore as f32 + 60.0 && under > 0 && p[1] - b.com[1] > under as f32 && tipped(b) < 30.0, "it comes up the beach onto the land, whole and upright");
    }

    #[test]
    fn a_car_goes_up_the_street_turns_stops_and_sleeps() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let id = car(&mut bodies, [X, ground + 6, Z]);
        run(&mut bodies, 2.0, id, [0.0; 3]);
        assert!(the(&bodies, id).asleep, "left alone it sleeps");
        assert_eq!(bodies.busy(), 0, "and a sleeper asks for no steps");
        let from = spot(&bodies, id);
        assert!(from[1] - (ground as f32) > 5.0 && tipped(the(&bodies, id)) < 10.0, "it stands on its feet over the street: {from:?}, tipped {}", tipped(the(&bodies, id)));
        // Uphill for four seconds.
        run(&mut bodies, 4.0, id, [1.0, 0.0, 0.0]);
        let b = the(&bodies, id);
        let went = sub(spot(&bodies, id), from);
        eprintln!("driven 4 s: went {went:?}, speed {:?}, tipped {:.1}", b.vel, tipped(b));
        assert!(went[0] > 250.0, "it went up the street: {went:?}");
        assert!(went[2].abs() < 20.0 && tipped(b) < 12.0, "straight, and upright");
        assert_eq!(bodies.crushes, 0, "and broke nothing on the way");
        // Round to the right.
        run(&mut bodies, 3.0, id, [0.0; 3]);
        let was = { let f = turn(the(&bodies, id).rot, [1.0, 0.0, 0.0]); f[2].atan2(f[0]) };
        run(&mut bodies, 2.0, id, [0.5, 1.0, 0.0]);
        let b = the(&bodies, id);
        let front = turn(b.rot, [1.0, 0.0, 0.0]);
        let now = front[2].atan2(front[0]);
        eprintln!("turned from {was:.2} to {now:.2}, tipped {:.1}, at {:?}", tipped(b), b.pos);
        assert!(now - was > 0.5, "it turned to the right: {was} to {now}");
        assert!(tipped(b) < 20.0, "without going over");
        // Told nothing it stops, stays stopped on the hill, and sleeps.
        run(&mut bodies, 4.0, id, [0.0; 3]);
        let b = the(&bodies, id);
        assert!(b.asleep, "it stopped and sleeps: speed {:?}", b.vel);
        let at = spot(&bodies, id);
        run(&mut bodies, 3.0, id, [0.0; 3]);
        assert_eq!(spot(&bodies, id), at, "and does not creep downhill asleep");
    }

    #[test]
    fn what_it_is_told_runs_out() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let id = car(&mut bodies, [X, ground + 6, Z]);
        bodies.drive(id, 1.0, 0.0, 0.0, false, false);
        // Nobody says it again: a second on it is told nothing, and stops.
        for _ in 0..6 * 60 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let b = the(&bodies, id);
        assert!(b.asleep, "a thing whose driver has gone stops: speed {:?}", b.vel);
        let at = spot(&bodies, id);
        assert!(at[0] - (X as f32 + 21.0) < 120.0, "within a few metres: {at:?}");
    }

    #[test]
    fn a_car_drives_flat_out_up_the_main_street() {
        // The engine's own car, and one as fast as a real one, 20 s flat out up the town's main street (4% to 13%),
        // told no turn. They neither strike the road nor ride low on their feet (each foot followed the road a
        // riser at a time and damped against all the speed up, and both cars struck the road and broke: the engine's
        // at 58 km/h, the fast one at 46).
        for (name, fast, far) in [("the engine's car", false, 250.0), ("a fast car", true, 500.0)] {
            let mut bodies = Bodies::new();
            let id = if fast { fast_car(&mut bodies, street(), 2) } else { car(&mut bodies, street()) };
            let d = flat_out(&mut bodies, id, 20.0, false);
            eprintln!("{name}: {:.0} m in {:.1} s, fastest {:.0} km/h, its lowest point {:.2} over the road (at rest {:.2}), on its feet {:.2} lower at most for a second, {} strikes, {:.2} m off its line", d.went / 10.0, d.seconds, d.fastest * 0.36, d.lowest, d.rest, d.sank, d.struck, d.off / 10.0);
            assert!(!d.broke && d.seconds >= 20.0, "{name} is whole after 20 s");
            assert!(d.went > far * 10.0, "{name} goes up the street: {:.0} m", d.went / 10.0);
            assert!(d.struck == 0 && d.lowest > 0.1, "{name} never meets the road: lowest {:.2}, {} strikes", d.lowest, d.struck);
            assert!(d.sank < 0.5, "{name} rides no more than half a cell lower than it stands: {:.2}", d.sank);
            assert!(d.off < 10.0, "and keeps to its lane: {:.2} m off its line", d.off / 10.0);
        }
    }

    #[test]
    fn a_car_holds_its_line_on_the_level_and_stands_clear_of_the_road() {
        for (name, fast) in [("the engine's car", false), ("a fast car", true)] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = if fast { fast_car(&mut bodies, low, 2) } else { car(&mut bodies, low) };
            run(&mut bodies, 2.0, id, [0.0; 3]);
            // Every cell of it, its wheels too, is over the road: only its feet reach it.
            let b = the(&bodies, id);
            let mut under = f32::MAX;
            for (i, &k) in b.cells.iter().enumerate() {
                if k != 0 {
                    let (x, z, y) = (i % b.size[0], i / b.size[0] % b.size[2], i / (b.size[0] * b.size[2]));
                    let p = add(b.pos, turn(b.rot, sub([x as f32 + 0.5, y as f32, z as f32 + 0.5], b.com)));
                    under = under.min(p[1] - 2400.0);
                }
            }
            let d = flat_out(&mut bodies, id, 20.0, false);
            eprintln!("{name}: its lowest cell {under:.2} over the road at rest; {:.0} m in 20 s, {:.2} m off its line", d.went / 10.0, d.off / 10.0);
            assert!(under > 0.3, "{name} stands clear of the road: {under:.2}");
            // With its left feet always pushing first, the engine's car went 5 m off its line in 335 m.
            assert!(d.went > 3000.0 && d.off < 2.0, "{name} holds its line: {:.2} m off in {:.0} m", d.off / 10.0, d.went / 10.0);
        }
    }

    #[test]
    fn a_car_brakes_with_every_foot() {
        // The engine's car drives its rear two feet. From speed on the level, told to go back, it stops about as short as
        // its grip allows (speed squared over twice the grip): with only the driving feet braking it took twice that.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        flat_out(&mut bodies, id, 8.0, false);
        let (from, speed) = (spot(&bodies, id), dot(the(&bodies, id).vel, the(&bodies, id).vel).sqrt());
        let mut went = 0.0;
        for _ in 0..600 {
            bodies.drive(id, -1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            // Stopped (before it would start to back away).
            if dot(b.vel, turn(b.rot, FRONTS[0])) < 2.0 {
                went = sub(spot(&bodies, id), from).iter().map(|v| v * v).sum::<f32>().sqrt();
                break;
            }
        }
        let grip = the(&bodies, id).live.as_ref().unwrap().grip;
        let least = speed * speed / (2.0 * grip * G);
        eprintln!("from {:.0} km/h it stops in {:.1} m; its grip alone would stop it in {:.1} m", speed * 0.36, went / 10.0, least / 10.0);
        assert!(went > 0.0 && went < least * 1.35, "it brakes with every foot: {:.1} m against {:.1} m by grip", went / 10.0, least / 10.0);
    }

    #[test]
    fn a_lopsided_car_holds_its_line_on_the_level() {
        // 200 cells of steel along one side inside its lower shell move its middle of mass a quarter of a cell to that
        // side: no foot then has a twin across it, and with twins alone holding it straight it went 3.7 m off its line
        // in 335 m. Its feet now push together and grip together.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = laden(&mut bodies, low, 200);
        let com = the(&bodies, id).com;
        let d = flat_out(&mut bodies, id, 20.0, false);
        eprintln!("a lopsided car (its middle at z {:.2}): {:.0} m in 20 s, {:.2} m off its line", com[2], d.went / 10.0, d.off / 10.0);
        assert!(com[2] > 9.2 && d.went > 3000.0 && d.off < 10.0, "it holds its line: {:.2} m off in {:.0} m", d.off / 10.0, d.went / 10.0);
    }

    /// A short steel cart 7 by 4 by 7 on four feet 4 cells apart that reach 4, set down on the level with its low
    /// corner at `low` and told nothing, woken each second for 5 s. Returns how far it is tipped and how far it moved.
    pub fn cart_left(bodies: &mut Bodies, low: [i32; 3]) -> (f32, V) {
        let id = bodies.spawn(vec![kind(STEEL, OWN); 7 * 4 * 7], [7, 4, 7], low, false);
        let mut numbers = vec![0.0, 1.0, 30.0, 60.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
        for (x, z, front) in [(1.5, 1.5, false), (1.5, 5.5, false), (5.5, 1.5, true), (5.5, 5.5, true)] {
            numbers.extend([x, 0.0, z, 4.0, front as u32 as f32, !front as u32 as f32]);
        }
        assert!(bodies.motor(id, &numbers));
        let from = the(bodies, id).pos;
        for _ in 0..5 {
            bodies.list.iter_mut().find(|b| b.id == id).unwrap().asleep = false;
            run(bodies, 1.0, id, [0.0; 3]);
        }
        let b = the(bodies, id);
        (tipped(b), [b.pos[0] - from[0], b.pos[1] - from[1], b.pos[2] - from[2]])
    }

    #[test]
    fn a_short_cart_astride_a_step_stays_on_its_feet() {
        // Its front feet on a step 3 cells high, its back feet on the road below. With every spring pushing along one
        // grade worked out for the whole body (and clamped at one in one), at each place it went onto its roof; with
        // them pushing straight up, it went over too. Pushed along its own up, it rests on its feet.
        let mut rests = Vec::new();
        for onto in [0, 1, 2] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let edge = low[0] + 10;
            let step: Vec<Run> = (2400..2403).flat_map(|y| (3900..4250).map(move |z| Run { x0: edge, x1: 30000, y, z, kind: kind(crate::kinds::ASPHALT, OWN) })).collect();
            bodies.ground.push(Edit::Runs(step), false, None);
            let (tilt, moved) = cart_left(&mut bodies, [edge - 5 + onto, 2404, low[2]]);
            eprintln!("a cart with its front feet {}.5 cells onto a step: tipped {tilt:.0}, moved {moved:?}", onto);
            rests.push((tilt, moved[0]));
        }
        assert!(rests.iter().all(|&(tilt, slid)| tilt < 60.0 && slid.abs() < 1.0), "it stays on its feet where it was set: {rests:?}");
    }

    #[test]
    fn a_car_parked_on_the_steep_street_stays_there() {
        // Driven up the 13% of the main street and told nothing, it stops; kept awake for 20 s (so that sleep does not
        // hold it), it stays where it stopped.
        let mut bodies = Bodies::new();
        let id = car(&mut bodies, [3300, city::ground(3321, 4064) + 4, 4055]);
        run(&mut bodies, 2.0, id, [1.0, 0.0, 0.0]);
        run(&mut bodies, 3.0, id, [0.0; 3]);
        let from = the(&bodies, id).pos;
        for _ in 0..20 * 60 {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.asleep = false;
            b.live.as_mut().unwrap().quiet = 0.0;
            bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            bodies.advance(1.0 / 60.0);
        }
        let moved = sub(the(&bodies, id).pos, from);
        eprintln!("parked on the steep street at x {:.0} for 20 s it moved {moved:?}, tipped {:.1}", from[0], tipped(the(&bodies, id)));
        assert!(dot(moved, moved).sqrt() < 1.0, "it stays where it stopped: moved {moved:?}");
    }

    #[test]
    fn a_hill_costs_a_car_speed() {
        // Held up square to the road, a car climbs by its own push: up the 12% of the main street it goes slower
        // than along the level (held straight up, it went as fast up a hill as on the level).
        let mut speeds = Vec::new();
        for on_level in [true, false] {
            let mut bodies = Bodies::new();
            let low = if on_level { level(&mut bodies) } else { street() };
            let id = car(&mut bodies, low);
            flat_out(&mut bodies, id, 20.0, false);
            speeds.push(dot(the(&bodies, id).vel, the(&bodies, id).vel).sqrt() * 0.36);
        }
        eprintln!("after 20 s flat out: {:.0} km/h on the level, {:.0} km/h up the street", speeds[0], speeds[1]);
        assert!(speeds[1] < speeds[0] * 0.9 && speeds[1] > speeds[0] * 0.6, "a hill slows it, and it still climbs: {speeds:?}");
    }

    #[test]
    fn a_car_that_scrapes_a_step_goes_up_over_it() {
        // A car whose floor is half a cell over the road meets a step a cell high across it, slowly and at 75 km/h:
        // it scrapes up over it. (Pushed back out of the step's face, it stuck at the slow one and broke at the fast.)
        for at in [850, 1300] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let step: Vec<Run> = (3900..4250).map(|z| Run { x0: at, x1: 30000, y: 2400, z, kind: kind(crate::kinds::ASPHALT, OWN) }).collect();
            bodies.ground.push(Edit::Runs(step), false, None);
            let id = fast_car(&mut bodies, low, 1);
            let mut numbers = vec![0.0, 0.88, 56.0, 666.7, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
            for (x, z) in [(38.56, 2.7), (38.56, 19.3), (9.62, 2.7), (9.62, 19.3)] {
                numbers.extend([x, 3.88, z, 5.6, (x > 20.0) as u32 as f32, 1.0]);
            }
            assert!(bodies.motor(id, &numbers));
            let d = flat_out(&mut bodies, id, 5.0, false);
            let b = bodies.list.iter().find(|b| b.id == id);
            eprintln!("a step at x {at}: broke {}, went {:.0} m, fastest {:.0} km/h, now at {:?}", d.broke, d.went / 10.0, d.fastest * 0.36, b.map(|b| b.pos));
            // Along the level with no step it goes 64 m in the 5 s.
            assert!(!d.broke && d.went > 550.0 && b.is_some_and(|b| b.pos[1] - b.com[1] > 2400.0), "it is whole, on, and up on the step at x {at}: {:.0} m", d.went / 10.0);
        }
    }

    #[test]
    fn a_car_breaks_the_wall_it_hits_and_a_harder_hit_breaks_the_car() {
        let ground = city::ground(X, Z);
        for (seconds, lives) in [(1.3f32, true), (3.2, false)] {
            let mut bodies = Bodies::new();
            // A brick wall two cells thick across the street, further up for the faster run.
            let wall = X + 90 + (seconds * seconds * 30.0) as i32;
            let top = city::ground(wall, Z) + 30;
            let runs: Vec<Run> = (ground - 2..top).flat_map(|y| (Z - 10..Z + 30).map(move |z| Run { x0: wall, x1: wall + 2, y, z, kind: kind(BRICK, OWN) })).collect();
            bodies.ground.push(Edit::Runs(runs), false, None);
            let id = car(&mut bodies, [X, ground + 6, Z]);
            let out = run(&mut bodies, seconds + 1.5, id, [1.0, 0.0, 0.0]);
            let struck = records(&out, STRUCK);
            let hardest = struck.iter().map(|s| f32::from_bits(s[5])).fold(0.0, f32::max);
            eprintln!("{seconds} s of run: {} meetings, the fastest at {hardest:.0} cells a second, {} crushes, {} bodies, jolt {:?}", struck.len(), bodies.crushes, bodies.list.len(), bodies.list.iter().find_map(|b| b.live.as_ref().map(|l| l.jolt)));
            assert!(struck.iter().any(|s| s[0] == id && s[1] == 0 && material(s[8] as Kind) == BRICK && material(s[7] as Kind) == STEEL && s[9] & 1 == 1), "it is told that the car struck brick: {struck:?}");
            assert!(bodies.crushes > 0, "the wall is broken where it was hit");
            assert!(struck.iter().any(|s| s[9] & 4 != 0), "and the meeting is marked as one that broke something");
            let alive = bodies.list.iter().any(|b| b.id == id && b.live.is_some());
            assert_eq!(alive, lives, "a car is whole after a slow hit and in pieces after a fast one (fastest meeting {hardest:.0})");
            if !lives {
                assert_eq!(records(&out, BROKE).first().map(|r| r[0]), Some(id), "and its breaking is told");
            }
        }
    }

    #[test]
    fn a_parked_car_stands_on_a_pavement_and_is_woken_by_a_ball_and_broken_by_a_blast() {
        // A slab of concrete to stand on: what is built is what a weight could break.
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let slab: Vec<Run> = (Z - 10..Z + 30).map(|z| Run { x0: X - 10, x1: X + 60, y: ground + 3, z, kind: kind(crate::kinds::CONCRETE, OWN) }).collect();
        bodies.ground.push(Edit::Runs(slab), false, None);
        let id = car(&mut bodies, [X, ground + 9, Z]);
        let t0 = std::time::Instant::now();
        let out = run(&mut bodies, 30.0, id, [0.0; 3]);
        eprintln!("parked 30 s in {:.2} ms", t0.elapsed().as_secs_f64() * 1e3);
        assert_eq!(bodies.crushes, 0, "its weight breaks nothing");
        assert!(records(&out, EDIT).is_empty() && the(&bodies, id).asleep);
        let at = spot(&bodies, id);
        // A ball thrown at its side.
        bodies.throw_ball([at[0], at[1], at[2] + 60.0], [0.0, 0.0, -300.0], 4, kind(STEEL, OWN));
        let out = run(&mut bodies, 1.0, id, [0.0; 3]);
        let moved = sub(spot(&bodies, id), at);
        assert!(moved[2] < -0.5, "the ball moved it: {moved:?}");
        assert!(records(&out, STRUCK).iter().any(|s| s[1] == id || s[0] == id), "and that is told");
        // A charge under it.
        let p = spot(&bodies, id).map(|v| v as i32);
        bodies.out.clear();
        bodies.blast([p[0], p[1] - 4, p[2]], 12, None, false);
        run(&mut bodies, 0.5, id, [0.0; 3]);
        assert!(!bodies.list.iter().any(|b| b.id == id), "a blast under it ends it");
    }

    #[test]
    fn a_broom_hovers_flies_and_rolls() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let size = [20, 2, 2];
        let id = bodies.spawn(vec![kind(WOOD, OWN); 80], size, [X, ground + 30, Z], false);
        assert!(bodies.motor(id, &[0.0, 1.0, 120.0, 150.0, 0.0, 10.0, 80.0, 20.0, 2.0, 0.0, 150.0]));
        run(&mut bodies, 3.0, id, [0.0; 3]);
        let from = spot(&bodies, id);
        let over = from[1] - 1.0 - city::ground(from[0] as i32, from[2] as i32) as f32;
        eprintln!("hovering {over:.1} over the street, speed {:?}", the(&bodies, id).vel);
        assert!((over - 10.0).abs() < 2.5, "it hangs a metre over the street: {over}");
        // Forward and up.
        run(&mut bodies, 2.0, id, [1.0, 0.0, 1.0]);
        let went = sub(spot(&bodies, id), from);
        assert!(went[0] > 150.0 && went[1] > 100.0, "it flew forward and up: {went:?}");
        // Round to the right.
        run(&mut bodies, 1.0, id, [0.0, 1.0, 0.0]);
        let front = turn(the(&bodies, id).rot, [1.0, 0.0, 0.0]);
        assert!(front[2] > 0.7, "it turned to face +z: {front:?}");
        // A roll: over and back upright in under a second and a half, the same height.
        run(&mut bodies, 0.5, id, [0.0; 3]);
        let high = the(&bodies, id).pos[1];
        bodies.drive(id, 0.0, 0.0, 0.0, true, false);
        let mut most = 0.0f32;
        for _ in 0..90 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            most = most.max(tipped(the(&bodies, id)));
        }
        let b = the(&bodies, id);
        eprintln!("rolled: most {most:.0} degrees over, now {:.1}; height {high:.1} to {:.1}", tipped(b), b.pos[1]);
        assert!(most > 150.0 && tipped(b) < 8.0, "it went right over and is upright again");
        assert!((b.pos[1] - high).abs() < 3.0, "without falling");
        // Told nothing, it sleeps where it hangs.
        run(&mut bodies, 3.0, id, [0.0; 3]);
        assert!(the(&bodies, id).asleep);
    }

    /// Someone's body as the page and the world make it: 0.4 m wide, 1.4 m of box on a leg that reaches 0.6 m
    /// down, so that the whole stands 1.76 m. Walks at 1.4 m/s by these numbers, runs at 4.5 if told the whole way.
    pub const PERSON: [usize; 3] = [4, 14, 3];
    pub fn person(bodies: &mut Bodies, low: [i32; 3], top: f32) -> u32 {
        let id = bodies.figure(PERSON, low);
        assert!(bodies.motor(id, &[0.0, 1.5, 300.0, top, 0.0, 0.0, 0.0, 30.0, 8.0, 38.0, 2000.0, 2.0, 0.5, 1.5, 6.0, 0.0, 1.0]));
        id
    }

    #[test]
    fn a_person_walks_up_the_street_steps_aside_jumps_and_is_stopped_by_a_wall() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        // Set down in the middle of a tread of the street, 12 cells from either riser. At X, its middle stood on the
        // riser at x 702 (#321): whether its feet came to rest on the upper tread or the lower turned on how an `f32`
        // rounded its place, which moved with the origin.
        let id = person(&mut bodies, [X - 14, ground + 5, Z + 9], 45.0);
        let walk = |bodies: &mut Bodies, seconds: f32, heading: f32, go: f32, side: f32| {
            for _ in 0..(seconds * 60.0) as usize {
                bodies.walk(id, heading, go, side, 0.0, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
        };
        walk(&mut bodies, 2.0, 0.0, 0.0, 0.0);
        let (stood, p) = (the(&bodies, id), spot(&bodies, id));
        let (feet, under) = (p[1] - stood.com[1] - 3.6, city::ground(p[0] as i32, p[2] as i32));
        assert!(stood.asleep && tipped(stood) < 3.0, "it stands, upright, and sleeps");
        assert!((feet - (under as f32 + 1.0)).abs() < 1.2, "with its feet on the street: {feet} over {under}");
        // Up the street, which rises a cell at a time: three seconds at 4.5 m/s.
        let from = spot(&bodies, id);
        walk(&mut bodies, 3.0, 0.0, 1.0, 0.0);
        let went = sub(spot(&bodies, id), from);
        eprintln!("walked {went:?}, speed {:?}", the(&bodies, id).vel);
        assert!(went[0] > 110.0 && went[0] < 140.0 && went[2].abs() < 3.0, "it ran up the street at its pace: {went:?}");
        assert!(went[1] > 3.0, "and up the steps of the road with it");
        // Sideways, facing the same way.
        let from = spot(&bodies, id);
        walk(&mut bodies, 1.0, 0.0, 0.0, 1.0);
        let went = sub(spot(&bodies, id), from);
        assert!(went[2] > 30.0 && tipped(the(&bodies, id)) < 6.0, "it stepped to its right: {went:?}");
        // Stops when told nothing.
        walk(&mut bodies, 2.5, 0.0, 0.0, 0.0);
        assert!(the(&bodies, id).asleep, "told nothing it stands still: {:?} spin {:?}", the(&bodies, id).vel, the(&bodies, id).spin);
        // A jump: off the ground and down again.
        let was = the(&bodies, id).pos[1];
        bodies.walk(id, 0.0, 0.0, 0.0, 0.0, true);
        let mut high = 0.0f32;
        for _ in 0..90 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            high = high.max(the(&bodies, id).pos[1] - was);
        }
        assert!(high > 5.0 && (the(&bodies, id).pos[1] - was).abs() < 1.0, "it jumped {high} cells and came down");
        // A wall across its way stops it, and breaks nothing.
        let at = spot(&bodies, id);
        let wall = at[0] as i32 + 40;
        let runs: Vec<Run> = (ground - 2..ground + 60).flat_map(|y| (at[2] as i32 - 30..at[2] as i32 + 30).map(move |z| Run { x0: wall, x1: wall + 2, y, z, kind: kind(BRICK, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        walk(&mut bodies, 3.0, 0.0, 1.0, 0.0);
        let x = spot(&bodies, id)[0];
        assert!(x < wall as f32 && x > wall as f32 - 6.0, "the wall stops it: at {x} before {wall}");
        assert_eq!(bodies.crushes, 0, "and it breaks nothing");
        // Met at a slant, a wall is gone along (#367): turned 30 degrees off square to it (it stopped dead at that, its
        // body rubbing on the brick), it goes along the wall at its pace's share that way, and no nearer.
        let from = spot(&bodies, id);
        walk(&mut bodies, 1.0, 30f32.to_radians(), 1.0, 0.0);
        let (b, to) = (the(&bodies, id), spot(&bodies, id));
        let went = sub(to, from);
        eprintln!("along the wall {went:?}");
        assert!(went[2] > 15.0 && to[0] < wall as f32, "it goes along a wall met at a slant: {went:?} in a second (22 would be all of it)");
        assert!(tipped(b) < 6.0 && bodies.crushes == 0, "upright, and breaking nothing");
        // Off a drop it falls, and lands on its feet.
        assert!(bodies.vanish(id) && !bodies.list.iter().any(|b| b.id == id), "and it can be taken out of the world");
    }

    /// Whatever the frames (#367): told to run for two seconds in calls of a sixtieth, a thirtieth and a fifteenth
    /// of a second, a person gets as far. Held to three steps a call it got three quarters and three eighths as far.
    #[test]
    fn a_person_runs_as_far_whatever_the_frames() {
        let ground = city::ground(X, Z);
        let far = |per: f32| {
            let mut bodies = Bodies::new();
            let id = person(&mut bodies, [X, ground + 5, Z + 9], 45.0);
            for k in 0..(4.0 * per) as usize {
                bodies.walk(id, 0.0, if k as f32 >= 2.0 * per { 1.0 } else { 0.0 }, 0.0, 0.0, false);
                bodies.out.clear();
                bodies.advance(1.0 / per);
            }
            spot(&bodies, id)[0] - X as f32
        };
        let (sixty, thirty, fifteen) = (far(60.0), far(30.0), far(15.0));
        eprintln!("ran {sixty} at 60 a second, {thirty} at 30, {fifteen} at 15");
        assert!(sixty > 75.0 && (thirty / sixty - 1.0).abs() < 0.06 && (fifteen / sixty - 1.0).abs() < 0.1, "as far at any pace of frames: {sixty}, {thirty}, {fifteen}");
    }

    /// Counter-strafing (`side: +1` -> `-1` and `go: +1` -> `-1`) brakes horizontal velocity into the
    /// <34% accurate window in ~55-75 ms and to a full stop within the 80-120 ms target window,
    /// significantly faster than coasting to rest without opposing input (#863).
    #[test]
    fn person_counter_strafe_brakes_crisply_into_accurate_window() {
        let ground = city::ground(X, Z);
        let top = 45.0_f32;
        let accurate_thresh = 0.34 * top;
        let step_dt = 1.0 / 120.0;

        let measure = |axis_side: bool, counter: bool| -> (f32, f32) {
            let mut bodies = Bodies::new();
            let id = person(&mut bodies, [X - 14, ground + 5, Z + 9], top);
            // Settle on ground first.
            for _ in 0..180 {
                bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
                bodies.out.clear();
                bodies.advance(step_dt);
            }
            // Accelerate to full speed along +Z (side) or +X (go).
            for _ in 0..60 {
                let (g, s) = if axis_side { (0.0, 1.0) } else { (1.0, 0.0) };
                bodies.walk(id, 0.0, g, s, 0.0, false);
                bodies.out.clear();
                bodies.advance(step_dt);
            }
            let v0 = the(&bodies, id).vel;
            let start_spd = (v0[0] * v0[0] + v0[2] * v0[2]).sqrt();
            assert!(start_spd > top * 0.9, "must reach full speed before braking (got {start_spd})");

            // Now either counter-strafe (opposite input) or coast (zero input).
            let mut t_acc = f32::INFINITY;
            let mut t_stop = f32::INFINITY;
            for k in 1..=60 {
                let t = k as f32 * step_dt;
                let (g, s) = if !counter {
                    (0.0, 0.0)
                } else if axis_side {
                    (0.0, -1.0)
                } else {
                    (-1.0, 0.0)
                };
                bodies.walk(id, 0.0, g, s, 0.0, false);
                bodies.out.clear();
                bodies.advance(step_dt);
                let v = the(&bodies, id).vel;
                let along = if axis_side { v[2] } else { v[0] };
                let horiz = (v[0] * v[0] + v[2] * v[2]).sqrt();
                if t_acc.is_infinite() && horiz <= accurate_thresh {
                    t_acc = t;
                }
                if t_stop.is_infinite() && (along <= 1.5 || horiz <= 1.5) {
                    t_stop = t;
                    break;
                }
            }
            (t_acc, t_stop)
        };

        let (side_acc, side_stop) = measure(true, true);
        let (coast_side_acc, coast_side_stop) = measure(true, false);
        let (go_acc, go_stop) = measure(false, true);

        eprintln!(
            "counter-strafe side: acc={:.1}ms stop={:.1}ms | coast side: acc={:.1}ms stop={:.1}ms | counter-strafe go: acc={:.1}ms stop={:.1}ms",
            side_acc * 1000.0, side_stop * 1000.0,
            coast_side_acc * 1000.0, coast_side_stop * 1000.0,
            go_acc * 1000.0, go_stop * 1000.0,
        );
        assert!(
            side_stop >= 0.070 && side_stop <= 0.125,
            "side counter-strafe stop time must land in crisp ~80-120 ms window (got {:.1} ms)",
            side_stop * 1000.0
        );
        assert!(
            go_stop >= 0.070 && go_stop <= 0.125,
            "forward/back counter-strafe stop time must land in crisp ~80-120 ms window (got {:.1} ms)",
            go_stop * 1000.0
        );
        assert!(
            side_acc < coast_side_acc * 0.55 && side_stop < coast_side_stop * 0.55,
            "counter-strafing must brake dramatically faster than coasting (acc {:.1}ms vs {:.1}ms, stop {:.1}ms vs {:.1}ms)",
            side_acc * 1000.0, coast_side_acc * 1000.0, side_stop * 1000.0, coast_side_stop * 1000.0
        );
    }

    #[test]
    fn a_person_is_thrown_by_a_ball_and_a_car_and_is_whole() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let id = person(&mut bodies, [X + 100, ground + 5, Z + 9], 45.0);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let at = spot(&bodies, id);
        bodies.throw_ball([at[0], at[1], at[2] + 40.0], [0.0, 0.0, -300.0], 2, kind(STEEL, OWN));
        let out = run(&mut bodies, 1.0, id, [0.0; 3]);
        assert!(records(&out, STRUCK).iter().any(|s| (s[1] == id || s[0] == id) && (s[9] & 24) != 0), "a ball that hits a person is told as a blow with a figure flag");
        let moved = sub(spot(&bodies, id), at);
        assert!(moved[2] < -1.0, "and moves them: {moved:?}");
        // A car driven into them.
        let other = person(&mut bodies, [X + 120, ground + 5, Z + 7], 45.0);
        let c = car(&mut bodies, [X, ground + 6, Z]);
        let out = run(&mut bodies, 3.0, c, [1.0, 0.0, 0.0]);
        assert!(records(&out, STRUCK).iter().any(|s| (s[0] == c && s[1] == other && (s[9] & 16) != 0) || (s[0] == other && s[1] == c && (s[9] & 8) != 0)), "a car that hits a person is told with the figure flag bit");
        assert!(records(&out, STRUCK).iter().all(|s| {
            let a_fig = s[0] == id || s[0] == other;
            let b_fig = s[1] == id || s[1] == other;
            ((s[9] & 8) != 0) == a_fig && ((s[9] & 16) != 0) == b_fig
        }), "figure flag bits (8/16) match exactly which side is a person");
        assert!(bodies.list.iter().any(|b| b.id == other && b.live.is_some()), "and the person is still one body");
    }

    #[test]
    fn what_a_body_can_do_is_numbers() {
        let ground = city::ground(X, Z);
        let wall_of = |bodies: &mut Bodies, x: i32, high: i32| {
            let runs: Vec<Run> = (ground - 2..ground + high).flat_map(|y| (Z - 20..Z + 40).map(move |z| Run { x0: x, x1: x + 30, y, z, kind: kind(BRICK, OWN) })).collect();
            bodies.ground.push(Edit::Runs(runs), false, None);
        };
        let pace = std::cell::Cell::new(1.0f32);
        let go = |bodies: &mut Bodies, id: u32, seconds: f32, jump: bool| {
            let mut high = f32::MIN;
            for k in 0..(seconds * 60.0) as usize {
                bodies.walk(id, 0.0, pace.get(), 0.0, 0.0, jump && k == 0);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                high = high.max(the(bodies, id).pos[1]);
            }
            high
        };
        // A wall 4 m high and 3 m thick across the street, 4 m on: as it is, a person is stopped by it.
        let mut bodies = Bodies::new();
        wall_of(&mut bodies, X + 40, 40);
        let id = person(&mut bodies, [X, ground + 5, Z + 9], 45.0);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let stood = spot(&bodies, id)[1];
        go(&mut bodies, id, 4.0, false);
        assert!(spot(&bodies, id)[0] < X as f32 + 40.0 && spot(&bodies, id)[1] - stood < 3.0, "a wall stops one who cannot climb");
        // Told it climbs two metres, it gets up no wall of four; told it climbs any, it goes up and stands on top.
        assert!(bodies.ways(id, 1.0, 20.0));
        let high = go(&mut bodies, id, 4.0, false);
        assert!(high - stood > 12.0 && high - stood < 30.0 && spot(&bodies, id)[0] < X as f32 + 40.0, "one who climbs two metres gets that far up and no further: {}", high - stood);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        assert!(bodies.ways(id, 1.0, 1000.0));
        // At a walk, a third of its pace: it climbs as it walks.
        pace.set(0.32);
        let high = go(&mut bodies, id, 12.0, false);
        pace.set(1.0);
        let b = the(&bodies, id);
        eprintln!("climbed {} to {:?}", high - stood, spot(&bodies, id));
        assert!(high - stood > 38.0 && spot(&bodies, id)[0] > X as f32 + 72.0 && tipped(b) < 8.0, "one who climbs any wall goes up it, over it and down the far side: {} up, at {:?}", high - stood, spot(&bodies, id));
        // How it falls: off the far side as everything falls, and again feeling a fifth of the pull.
        let mut times = Vec::new();
        for fall in [1.0f32, 0.2] {
            let mut bodies = Bodies::new();
            let id = person(&mut bodies, [X, ground + 60, Z + 9], 45.0);
            assert!(bodies.ways(id, fall, 0.0));
            let mut t = 0.0;
            while spot(&bodies, id)[1] > ground as f32 + 14.0 && t < 10.0 {
                bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                t += 1.0 / 60.0;
            }
            times.push(t);
        }
        eprintln!("a fall of 5 m takes {times:?} s");
        assert!(times[1] > times[0] * 1.8 && times[1] < 9.0, "feeling a fifth of the pull it takes over twice as long to come down: {times:?}");
        // A jump is as high as its number says; faster, it goes further.
        let mut bodies = Bodies::new();
        let id = bodies.figure(PERSON, [X, ground + 5, Z + 9]);
        assert!(bodies.motor(id, &[0.0, 1.5, 600.0, 120.0, 0.0, 0.0, 0.0, 30.0, 8.0, 100.0, 2000.0, 2.0, 0.5, 1.5, 6.0, 0.0, 1.0]));
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let (from, stood) = (spot(&bodies, id)[0], spot(&bodies, id)[1]);
        go(&mut bodies, id, 0.6, false);
        let high = go(&mut bodies, id, 2.2, true);
        eprintln!("a jump at 100: {} cells up, {} cells on", high - stood, spot(&bodies, id)[0] - from);
        assert!(high - stood > 40.0 && spot(&bodies, id)[0] - from > 250.0, "a jump of 5 m at 12 m/s crosses a street");
        // It flies when its motor lifts: up, on, and down again to its feet.
        assert!(bodies.motor(id, &[0.0, 1.5, 300.0, 45.0, 0.0, 0.0, 80.0, 30.0, 8.0, 38.0, 2000.0, 2.0, 0.5, 1.5, 6.0, 0.0, 1.0]));
        let was = spot(&bodies, id);
        for _ in 0..120 {
            bodies.walk(id, 0.0, 1.0, 0.0, 1.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let up = sub(spot(&bodies, id), was);
        assert!(up[1] > 100.0 && up[0] > 50.0, "told to rise and go, one who flies does: {up:?}");
        for _ in 0..60 {
            bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert!((spot(&bodies, id)[1] - was[1] - up[1]).abs() < 12.0, "told nothing it hangs where it is");
    }

    #[test]
    fn a_ghost_is_struck_where_it_is_put_and_says_what_the_blow_would_do() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let id = bodies.ghost(PERSON, [X, ground + 4, Z + 9]);
        assert!(id > 0 && bodies.busy() == 0, "a ghost asks for no steps");
        let at = spot(&bodies, id);
        let tick = |bodies: &mut Bodies, seconds: f32| {
            let mut out = Vec::new();
            for _ in 0..(seconds * 60.0) as usize {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                out.extend_from_slice(&bodies.out);
            }
            out
        };
        // Balls thrown at it, slow and fast and small: each is told as a blow, and as the speed it would give.
        for (speed, radius) in [(150.0f32, 2), (400.0, 1), (700.0, 1)] {
            bodies.throw_ball([at[0], at[1] + 2.0, at[2] + 60.0], [0.0, 0.0, -speed], radius, kind(STEEL, OWN));
            let ball = bodies.list.last().unwrap().id;
            let out = tick(&mut bodies, 0.6);
            let struck = records(&out, STRUCK);
            let took = records(&out, TOOK);
            eprintln!("a ball of {radius} at {speed}: {} blows on the ghost, took {:?}", struck.iter().filter(|s| s[0] == id || s[1] == id).count(), took.first().map(|t| [f32::from_bits(t[1]), f32::from_bits(t[2]), f32::from_bits(t[3])]));
            assert!(struck.iter().any(|s| (s[0] == ball && s[1] == id) || (s[0] == id && s[1] == ball)), "a ball of {radius} at {speed} cells a second meets the ghost, and that is told");
            assert!(took.iter().any(|t| t[0] == id && f32::from_bits(t[3]) < -0.5), "and the speed it would give is told, the way the ball went");
            assert_eq!(spot(&bodies, id), at, "the ghost has not moved");
            assert!(records(&out, MOVES).iter().all(|m| m.chunks(8).all(|b| b[0] != id)), "and is in nobody's moves");
            tick(&mut bodies, 3.0);
        }
        // Put somewhere else, it is met there and no longer where it was.
        assert!(bodies.place(id, [at[0] + 100.0, at[1], at[2]], [0.0, 0.0, 0.0, 1.0]));
        bodies.throw_ball([at[0], at[1] + 2.0, at[2] + 60.0], [0.0, 0.0, -150.0], 2, kind(STEEL, OWN));
        let out = tick(&mut bodies, 0.6);
        assert!(!records(&out, STRUCK).iter().any(|s| s[0] == id || s[1] == id), "where it was, a ball meets nothing");
        bodies.throw_ball([at[0] + 100.0, at[1] + 2.0, at[2] + 60.0], [0.0, 0.0, -150.0], 2, kind(STEEL, OWN));
        let out = tick(&mut bodies, 0.6);
        assert!(records(&out, STRUCK).iter().any(|s| s[0] == id || s[1] == id), "where it is, one does");
        // A kick is speed, at once.
        let p = person(&mut bodies, [X + 300, ground + 5, Z + 9], 45.0);
        run(&mut bodies, 1.5, p, [0.0; 3]);
        let was = spot(&bodies, p);
        assert!(bodies.kick(p, [0.0, 30.0, 60.0]));
        tick(&mut bodies, 0.4);
        assert!(spot(&bodies, p)[2] - was[2] > 6.0, "a kicked body goes the way it was kicked");
    }

    #[test]
    fn what_passes_leaves_no_cells_where_it_stops() {
        let ground = city::ground(X, Z);
        for passing in [false, true] {
            let mut bodies = Bodies::new();
            bodies.throw_ball([X as f32, ground as f32 + 20.0, Z as f32 + 9.0], [120.0, 20.0, 0.0], 1, kind(STEEL, OWN));
            bodies.list[0].passing = passing;
            let mut out = Vec::new();
            for _ in 0..600 {
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                out.extend_from_slice(&bodies.out);
            }
            assert!(bodies.list.is_empty() && !records(&out, GONE).is_empty(), "it came to rest and is told as gone");
            let put: usize = records(&out, EDIT).iter().map(|e| (e.len() - 6) / 5).sum();
            assert_eq!(put > 0, !passing, "a thrown ball lies as cells where it stops; one that passes leaves none ({put} rows)");
        }
    }

    #[test]
    fn which_way_is_down_for_a_body() {
        let ground = city::ground(X, Z);
        // A wall 15 m high and 3 m thick across the street, its west face at X + 40.
        let wall_of = |bodies: &mut Bodies| {
            let runs: Vec<Run> = (ground - 2..ground + 150).flat_map(|y| (Z - 40..Z + 60).map(move |z| Run { x0: X + 40, x1: X + 70, y, z, kind: kind(BRICK, OWN) })).collect();
            bodies.ground.push(Edit::Runs(runs), false, None);
        };
        let walk = |bodies: &mut Bodies, id: u32, seconds: f32, heading: f32, go: f32| {
            for _ in 0..(seconds * 60.0) as usize {
                bodies.walk(id, heading, go, 0.0, 0.0, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
        };
        let up_of = |b: &Body| turn(b.rot, [0.0, 1.0, 0.0]);
        // Down set to the east: it falls onto the wall's face and stands on it, its head to the west.
        let mut bodies = Bodies::new();
        wall_of(&mut bodies);
        let id = person(&mut bodies, [X + 10, ground + 20, Z + 9], 45.0);
        assert!(bodies.down(id, [1.0, 0.0, 0.0], false));
        walk(&mut bodies, id, 2.0, 0.0, 0.0);
        let b = the(&bodies, id);
        eprintln!("down to the east: at {:?}, its up {:?}", spot(&bodies, id), up_of(b));
        assert!((X as f32 + 40.0 - spot(&bodies, id)[0] - 10.1).abs() < 1.5 && up_of(b)[0] < -0.95, "it stands on the wall's face, a body's length out from it, head to the west");
        let stood = spot(&bodies, id);
        // Forward for it is up the wall; a quarter turn is along it.
        walk(&mut bodies, id, 1.0, 0.0, 1.0);
        let up = sub(spot(&bodies, id), stood);
        assert!(up[1] > 30.0 && up[0].abs() < 2.0, "told to go, it runs up the wall: {up:?}");
        let from = spot(&bodies, id);
        walk(&mut bodies, id, 1.0, std::f32::consts::FRAC_PI_2, 1.0);
        let along = sub(spot(&bodies, id), from);
        eprintln!("ran up {up:?}, then along {along:?}");
        assert!(along[2] > 30.0 && along[1].abs() < 6.0 && along[0].abs() < 2.0, "turned a quarter, it runs sideways along the wall, no higher and no lower: {along:?}");
        // And a jump is away from the wall, and it comes back to it.
        walk(&mut bodies, id, 1.5, std::f32::consts::FRAC_PI_2, 0.0);
        let on = spot(&bodies, id)[0];
        bodies.walk(id, std::f32::consts::FRAC_PI_2, 0.0, 0.0, 0.0, true);
        let mut out = f32::MAX;
        for _ in 0..90 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            out = out.min(spot(&bodies, id)[0]);
        }
        assert!(on - out > 5.0 && (spot(&bodies, id)[0] - on).abs() < 1.0, "a jump takes it off the wall, to the west, and it lands on the wall again");
        // Down put back, it falls to the street and stands as anyone.
        assert!(bodies.down(id, [0.0, 0.0, 0.0], false));
        walk(&mut bodies, id, 3.0, 0.0, 0.0);
        let b = the(&bodies, id);
        assert!(up_of(b)[1] > 0.97 && spot(&bodies, id)[1] < ground as f32 + 16.0, "its down the world's again, it is on the street, upright: {:?}", spot(&bodies, id));

        // One who clings: walked at the wall, up it, over the top and on along the roof.
        let mut bodies = Bodies::new();
        wall_of(&mut bodies);
        let id = person(&mut bodies, [X + 10, ground + 5, Z + 9], 45.0);
        assert!(bodies.down(id, [0.0, 0.0, 0.0], true));
        walk(&mut bodies, id, 1.0, 0.0, 0.0);
        // Seen on its way: on the west face with its head out to the west, upright on the roof, and on the far face
        // with its head out to the east, going down.
        let mut seen = [false; 3];
        for _ in 0..(9 * 60) {
            bodies.walk(id, 0.0, 1.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let (up, high) = (up_of(b), spot(&bodies, id)[1] - ground as f32);
            seen[0] |= up[0] < -0.9 && high > 60.0 && spot(&bodies, id)[0] < X as f32 + 40.0;
            seen[1] |= seen[0] && up[1] > 0.95 && high > 150.0;
            seen[2] |= seen[1] && up[0] > 0.9 && high < 120.0 && spot(&bodies, id)[0] > X as f32 + 70.0;
        }
        assert!(seen[0], "walked at the wall, it goes up its face with its head out from the wall");
        assert!(seen[1], "over the top, it stands upright on the roof and goes on");
        assert!(seen[2], "and over the far edge it goes down the far face, its head out the other way");
        // A low, thin wall (4 m by 2 m): the same, and down the far face to the street.
        let mut bodies = Bodies::new();
        let runs: Vec<Run> = (ground - 2..ground + 42).flat_map(|y| (Z - 16..Z + 16).map(move |z| Run { x0: X + 40, x1: X + 60, y, z, kind: kind(BRICK, OWN) })).collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        let id = person(&mut bodies, [X + 10, ground + 5, Z], 45.0);
        assert!(bodies.down(id, [0.0, 0.0, 0.0], true));
        walk(&mut bodies, id, 1.0, 0.0, 0.0);
        let mut past = false;
        for _ in 0..(10 * 60) {
            bodies.walk(id, 0.0, 1.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let up = up_of(b);
            past |= up[1] > 0.95 && spot(&bodies, id)[0] > X as f32 + 75.0 && spot(&bodies, id)[1] < ground as f32 + 16.0;
        }
        assert!(past, "a low thin wall is gone up, over and down to the street beyond");
    }

    #[test]
    fn a_frog_hops_where_it_faces() {
        let ground = city::ground(X, Z);
        let mut bodies = Bodies::new();
        let size = [4, 2, 3];
        // In the middle of a tread, as the person above: at X it sat across the riser at x 702 (#321).
        let id = bodies.spawn(vec![kind(crate::kinds::LEAVES, OWN); 24], size, [X - 14, ground + 2, Z + 8], false);
        assert!(bodies.motor(id, &[0.0, 1.0, 0.0, 25.0, 0.0, 0.0, 0.0, 20.0, 4.0, 30.0, 400.0]));
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let from = spot(&bodies, id);
        let mut high = 0.0f32;
        for hop in 0..3 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, true);
            for _ in 0..60 {
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                high = high.max(spot(&bodies, id)[1] - from[1]);
            }
            eprintln!("hop {hop}: at {:?}", sub(spot(&bodies, id), from));
        }
        let b = the(&bodies, id);
        let went = sub(spot(&bodies, id), from);
        assert!(went[0] > 20.0 && high > 3.0, "three hops took it forward, off the ground: {went:?}, {high} up");
        assert!(tipped(b) < 15.0, "and it lands on its feet");
    }

    #[test]
    fn a_car_drifts_with_handbrake_and_transfers_weight_safely() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        // Launch hard: verify visible rear squat (nose pitched up) and upright stability.
        let mut max_squat = -1.0f32;
        for _ in 0..90 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let f = turn(the(&bodies, id).rot, FRONTS[0]);
            max_squat = max_squat.max(f[1]);
        }
        // Build speed then initiate a handbrake drift (rise = 1.0 while turning right).
        run(&mut bodies, 1.5, id, [1.0, 0.0, 0.0]);
        let mut max_slip = 0.0f32;
        let mut max_tip = 0.0f32;
        for _ in 0..75 {
            bodies.drive(id, 1.0, 1.0, 1.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let f = turn(b.rot, FRONTS[0]);
            let flat = unit([f[0], 0.0, f[2]]);
            let right = [-flat[2], 0.0, flat[0]];
            let fwd = dot(b.vel, flat);
            let lat = dot(b.vel, right).abs();
            if fwd > 10.0 {
                max_slip = max_slip.max(lat.atan2(fwd));
            }
            max_tip = max_tip.max(tipped(b));
        }
        // Brake hard from speed and verify nose dive (front[1] < -0.015).
        run(&mut bodies, 1.5, id, [1.0, 0.0, 0.0]);
        let mut min_dive = 1.0f32;
        for _ in 0..40 {
            bodies.drive(id, -1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let f = turn(the(&bodies, id).rot, FRONTS[0]);
            min_dive = min_dive.min(f[1]);
        }
        eprintln!("drift & weight transfer: squat {:.3}, dive {:.3}, max drift slip {:.1} deg, max tip {:.1} deg", max_squat, min_dive, max_slip.to_degrees(), max_tip);
        assert!(max_squat > 0.012, "launch visibly squats the rear: {max_squat:.4}");
        assert!(min_dive < -0.015, "hard braking visibly dives the nose: {min_dive:.4}");
        assert!(max_slip.to_degrees() > 12.0, "handbrake kicks out a real drift slip angle: {:.1} deg", max_slip.to_degrees());
        assert!(max_tip < 18.0, "stays planted and never rolls over: {:.1} deg", max_tip);
    }

    #[test]
    fn burnout_launch_beats_cold_start() {
        // Run A: cold start from rest with full throttle for 1.0 s.
        let (cold_dist, cold_speed, cold_squat) = {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            let start = the(&bodies, id).pos[0];
            let mut squat = -1.0f32;
            for _ in 0..60 {
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                squat = squat.max(turn(the(&bodies, id).rot, FRONTS[0])[1]);
            }
            let b = the(&bodies, id);
            (b.pos[0] - start, dot(b.vel, turn(b.rot, FRONTS[0])), squat)
        };
        // Run B: hold throttle + handbrake for 1.2 s (burnout), verify pinned + rear wheel spin + charge,
        // then release handbrake and measure 1.0 s launch surge.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let before_burn = the(&bodies, id).pos[0];
        for _ in 0..72 {
            bodies.drive(id, 1.0, 0.0, 1.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let b = the(&bodies, id);
        let live = b.live.as_ref().unwrap();
        let burn_drift = (b.pos[0] - before_burn).abs();
        let rear_spun = live.feet.iter().filter(|f| !f.steers).map(|f| f.spun).fold(0.0f32, f32::max);
        let charge = live.burnout_charge;
        assert!(burn_drift < 8.0, "front brakes hold car during burnout: drifted {burn_drift:.2} cells");
        assert!(rear_spun > 30.0, "rear tires spin during burnout: spun {rear_spun:.1}");
        assert!(charge > 0.85, "burnout builds launch charge: {charge:.2}");
        // Release handbrake and measure launch surge over 1.0 s.
        let launch_from = the(&bodies, id).pos[0];
        let (mut launch_squat, mut saw_launch, mut lowest, mut struck, mut max_tip) = (-1.0f32, false, f32::MAX, 0usize, 0.0f32);
        for _ in 0..60 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            struck += records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id && s[1] == 0).count();
            let b = the(&bodies, id);
            saw_launch |= b.live.as_ref().unwrap().launch_timer > 0.0;
            launch_squat = launch_squat.max(turn(b.rot, FRONTS[0])[1]);
            max_tip = max_tip.max(tipped(b));
            lowest = lowest.min(clearance(&mut bodies, id));
        }
        let b = the(&bodies, id);
        let (launch_dist, launch_speed) = (b.pos[0] - launch_from, dot(b.vel, turn(b.rot, FRONTS[0])));
        eprintln!("burnout launch vs cold: dist {launch_dist:.1} vs {cold_dist:.1}, speed {launch_speed:.1} vs {cold_speed:.1}, squat {launch_squat:.4} vs {cold_squat:.4}, lowest {lowest:.2}, tip {max_tip:.1}");
        assert!(saw_launch, "releasing handbrake activates launch timer");
        assert!(launch_dist > cold_dist * 1.18, "burnout launch beats cold start distance: {launch_dist:.1} vs {cold_dist:.1}");
        assert!(launch_speed > cold_speed * 1.12, "burnout launch beats cold start speed: {launch_speed:.1} vs {cold_speed:.1}");
        assert!(launch_squat > cold_squat, "burnout launch produces extra rear squat: {launch_squat:.4} vs {cold_squat:.4}");
        assert!(struck == 0 && lowest > 0.1 && max_tip < 15.0, "launch stays upright and clear of the road");
    }

    #[test]
    fn nitrous_boost_increases_acceleration_and_top_speed_safely() {
        let drive_run = |use_boost: bool, seconds: f32| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            let (mut fastest, mut lowest, mut max_tip, mut struck) = (0.0f32, f32::MAX, 0.0f32, 0usize);
            let mut speed_at_2s = 0.0f32;
            for k in 1..=(seconds * 60.0) as usize {
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                bodies.drive_aux(id, if use_boost { 1.0 } else { 0.0 }, 0.0, 0.0);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                struck += records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id && s[1] == 0).count();
                let b = the(&bodies, id);
                let spd = dot(b.vel, turn(b.rot, FRONTS[0]));
                if k == 120 { speed_at_2s = spd; }
                fastest = fastest.max(spd);
                max_tip = max_tip.max(tipped(b));
                lowest = lowest.min(clearance(&mut bodies, id));
            }
            let fuel = the(&bodies, id).live.as_ref().unwrap().boost_fuel;
            (speed_at_2s, fastest, lowest, max_tip, struck, fuel)
        };
        let (base_2s, base_top, _, _, _, _) = drive_run(false, 6.0);
        // Also test hitting boost once already at cruising speed so full reserve pushes past normal top speed.
        let (boost_2s, _, lowest_a, tip_a, struck_a, fuel_after_2s) = drive_run(true, 2.2);
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        run(&mut bodies, 10.0, id, [1.0, 0.0, 0.0]);
        let cruise = dot(the(&bodies, id).vel, turn(the(&bodies, id).rot, FRONTS[0]));
        let (mut boost_top, mut lowest_b, mut tip_b, mut struck_b) = (0.0f32, f32::MAX, 0.0f32, 0usize);
        for _ in 0..140 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.drive_aux(id, 1.0, 0.0, 0.0);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            struck_b += records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id && s[1] == 0).count();
            let b = the(&bodies, id);
            boost_top = boost_top.max(dot(b.vel, turn(b.rot, FRONTS[0])));
            tip_b = tip_b.max(tipped(b));
            lowest_b = lowest_b.min(clearance(&mut bodies, id));
        }
        let fuel_low = the(&bodies, id).live.as_ref().unwrap().boost_fuel;
        // Release boost and drift + drive clean: verify boost reserve recharges.
        bodies.drive_aux(id, 0.0, 0.0, 0.0);
        for _ in 0..90 {
            bodies.drive(id, 1.0, 1.0, 1.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let fuel_after_drift = the(&bodies, id).live.as_ref().unwrap().boost_fuel;
        // Verify jump landing also recharges boost (staying centered on the level strip).
        let before_jump = fuel_after_drift;
        bodies.place(id, [low[0] as f32 + 120.0, low[1] as f32 + 5.0, low[2] as f32 + 9.0], [0.0, 0.0, 0.0, 1.0]);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().boost_fuel = before_jump;
        run(&mut bodies, 0.4, id, [0.0; 3]);
        bodies.kick(id, [0.0, 55.0, 0.0]);
        for _ in 0..95 {
            bodies.drive(id, 0.2, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let fuel_after_jump = the(&bodies, id).live.as_ref().unwrap().boost_fuel;
        eprintln!("boost: 2s {boost_2s:.1} vs {base_2s:.1}, top {boost_top:.1} vs {base_top:.1} (cruise {cruise:.1}), fuel {fuel_low:.2} -> drift {fuel_after_drift:.2} -> jump {fuel_after_jump:.2}, lowest {:.2}/{:.2}, tip {:.1}/{:.1}", lowest_a, lowest_b, tip_a, tip_b);
        assert!(boost_2s > base_2s * 1.15, "boost increases acceleration: {boost_2s:.1} vs {base_2s:.1}");
        assert!(boost_top > base_top * 1.10 && boost_top > 215.0, "boost raises temporary top speed past normal top: {boost_top:.1} vs {base_top:.1}");
        assert!(fuel_after_2s < 0.35 && fuel_low < 0.4, "boost consumes reserve: {fuel_after_2s:.2}, {fuel_low:.2}");
        assert!(fuel_after_drift > fuel_low + 0.08, "drifting recharges boost: {fuel_low:.2} -> {fuel_after_drift:.2}");
        assert!(fuel_after_jump > fuel_after_drift + 0.08, "landing a jump recharges boost: {fuel_after_drift:.2} -> {fuel_after_jump:.2}");
        assert!(struck_a == 0 && struck_b == 0 && lowest_a > 0.1 && lowest_b > 0.1, "boost never scrapes road");
        assert!(tip_a < 15.0 && tip_b < 15.0, "boost stays completely upright");
    }

    #[test]
    fn surface_grip_modulates_drift_angles_and_archetypes_differ() {
        // Measure peak drift slip angle under dry (1.0), wet rain (0.78), and off-road (0.64) grip.
        let drift_on = |wetness: f32, grip_override: f32| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            run(&mut bodies, 2.2, id, [1.0, 0.0, 0.0]);
            bodies.drive_aux(id, 0.0, wetness, grip_override);
            let (mut max_slip, mut max_tip) = (0.0f32, 0.0f32);
            for _ in 0..75 {
                bodies.drive(id, 1.0, 1.0, 1.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                let b = the(&bodies, id);
                let f = turn(b.rot, FRONTS[0]);
                let flat = unit([f[0], 0.0, f[2]]);
                let right = [-flat[2], 0.0, flat[0]];
                let fwd = dot(b.vel, flat);
                let lat = dot(b.vel, right).abs();
                if fwd > 10.0 {
                    max_slip = max_slip.max(lat.atan2(fwd));
                }
                max_tip = max_tip.max(tipped(b));
            }
            (max_slip.to_degrees(), max_tip)
        };
        let (dry_slip, dry_tip) = drift_on(0.0, 0.0);
        let (wet_slip, wet_tip) = drift_on(1.0, 0.0);
        let (off_slip, off_tip) = drift_on(0.0, 0.64);
        eprintln!("surface drift slip deg: dry {dry_slip:.1} (tip {dry_tip:.1}), wet {wet_slip:.1} (tip {wet_tip:.1}), off-road {off_slip:.1} (tip {off_tip:.1})");
        assert!(wet_slip > dry_slip + 2.0, "wet rain produces wider drift angle than dry asphalt: {wet_slip:.1} vs {dry_slip:.1}");
        assert!(off_slip > wet_slip + 2.0, "off-road grip produces wider drift angle than wet rain: {off_slip:.1} vs {wet_slip:.1}");
        assert!(dry_tip < 18.0 && wet_tip < 18.0 && off_tip < 18.0, "all surface drifts stay upright");

        // Verify fast `city::top` auto-detection returns 1.0 on street asphalt and 0.64 on off-road grass/earth/sand.
        let mut bodies = Bodies::new();
        let on_street = car(&mut bodies, street());
        run(&mut bodies, 0.5, on_street, [0.0; 3]);
        assert!((the(&bodies, on_street).live.as_ref().unwrap().surf_base - 1.0).abs() < 0.01, "street auto-detects paved grip 1.0");
        // Find a nearby clear off-road grass/earth/sand patch in the generated town where all four wheels land on grass.
        let mut grass_at = None;
        'find: for dz in -600..600 {
            for dx in -600..600 {
                let (x, z) = (X + dx * 4, Z + dz * 4);
                let g0 = city::ground(x, z);
                let clear_grass = [(0, 0), (42, 0), (0, 18), (42, 18)].iter().all(|&(ox, oz)| {
                    let (cx, cz) = (x + ox, z + oz);
                    let m = material(city::top(cx, cz));
                    let g = city::ground(cx, cz);
                    matches!(m, GRASS | EARTH | SAND) && (g - g0).abs() <= 2 && !bodies.ground.solid(cx, g + 2, cz)
                });
                if clear_grass {
                    grass_at = Some([x, g0 + 5, z]);
                    break 'find;
                }
            }
        }
        let grass_low = grass_at.expect("town has off-road grass/earth/sand");
        let on_grass = car(&mut bodies, grass_low);
        run(&mut bodies, 0.5, on_grass, [0.0; 3]);
        assert!((the(&bodies, on_grass).live.as_ref().unwrap().surf_base - 0.64).abs() < 0.01, "off-road auto-detects grip 0.64");

        // Handling archetypes: sports car (high top speed, short wheelbase) vs heavy long-wheelbase bus.
        let make_bus = |bodies: &mut Bodies, low: [i32; 3]| {
            let size = [72usize, 18, 22];
            let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
            for y in 0..2 { for z in 0..size[2] { for x in 0..size[0] { cells[x + size[0] * (z + size[2] * y)] = 0; } } }
            let id = bodies.spawn(cells, size, low, false);
            let mut numbers = vec![0.0, 1.1, 45.0, 180.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 160.0];
            for (x, z, front) in [(10.0, 2.5, false), (10.0, 19.5, false), (62.0, 2.5, true), (62.0, 19.5, true)] {
                numbers.extend([x, 4.0, z, 7.0, front as u32 as f32, !front as u32 as f32]);
            }
            numbers.extend([0.0, 0.85]);
            assert!(bodies.motor(id, &numbers));
            id
        };
        // Compare corner roll and coasting momentum between sports car and heavy bus at the same cruising speed.
        let (sport_yaw, sport_roll, sport_coast) = {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fast_car(&mut bodies, low, 2);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            run(&mut bodies, 1.8, id, [1.0, 0.0, 0.0]);
            let v0 = dot(the(&bodies, id).vel, turn(the(&bodies, id).rot, FRONTS[0]));
            let mut max_roll = 0.0f32;
            let yaw0 = { let f = turn(the(&bodies, id).rot, FRONTS[0]); f[2].atan2(f[0]) };
            for _ in 0..30 {
                bodies.drive(id, 1.0, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                let b = the(&bodies, id);
                let up = turn(b.rot, [0.0, 1.0, 0.0]);
                let f = turn(b.rot, FRONTS[0]);
                let r = [-f[2], 0.0, f[0]];
                max_roll = max_roll.max(dot(up, r).abs());
            }
            let yaw1 = { let f = turn(the(&bodies, id).rot, FRONTS[0]); f[2].atan2(f[0]) };
            // Coast test from fresh straight run.
            let mut bodies2 = Bodies::new();
            let low2 = level(&mut bodies2);
            let id2 = fast_car(&mut bodies2, low2, 2);
            run(&mut bodies2, 1.5, id2, [0.0; 3]);
            run(&mut bodies2, 1.5, id2, [1.0, 0.0, 0.0]);
            let c0 = dot(the(&bodies2, id2).vel, turn(the(&bodies2, id2).rot, FRONTS[0]));
            run(&mut bodies2, 1.0, id2, [0.0; 3]);
            let c1 = dot(the(&bodies2, id2).vel, turn(the(&bodies2, id2).rot, FRONTS[0]));
            let _ = v0;
            ((yaw1 - yaw0).abs(), max_roll, c1 / c0.max(1.0))
        };
        let (bus_yaw, bus_roll, bus_coast) = {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = make_bus(&mut bodies, low);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            run(&mut bodies, 2.2, id, [1.0, 0.0, 0.0]);
            let mut max_roll = 0.0f32;
            let yaw0 = { let f = turn(the(&bodies, id).rot, FRONTS[0]); f[2].atan2(f[0]) };
            for _ in 0..30 {
                bodies.drive(id, 1.0, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                let b = the(&bodies, id);
                let up = turn(b.rot, [0.0, 1.0, 0.0]);
                let f = turn(b.rot, FRONTS[0]);
                let r = [-f[2], 0.0, f[0]];
                max_roll = max_roll.max(dot(up, r).abs());
            }
            let yaw1 = { let f = turn(the(&bodies, id).rot, FRONTS[0]); f[2].atan2(f[0]) };
            let mut bodies2 = Bodies::new();
            let low2 = level(&mut bodies2);
            let id2 = make_bus(&mut bodies2, low2);
            run(&mut bodies2, 1.5, id2, [0.0; 3]);
            run(&mut bodies2, 2.2, id2, [1.0, 0.0, 0.0]);
            let c0 = dot(the(&bodies2, id2).vel, turn(the(&bodies2, id2).rot, FRONTS[0]));
            run(&mut bodies2, 1.0, id2, [0.0; 3]);
            let c1 = dot(the(&bodies2, id2).vel, turn(the(&bodies2, id2).rot, FRONTS[0]));
            ((yaw1 - yaw0).abs(), max_roll, c1 / c0.max(1.0))
        };
        eprintln!("archetypes: sport yaw {sport_yaw:.2} rad, roll {sport_roll:.4}, coast {sport_coast:.2} | bus yaw {bus_yaw:.2} rad, roll {bus_roll:.4}, coast {bus_coast:.2}");
        assert!(sport_yaw > bus_yaw * 1.15, "sports car turns in sharper than heavy bus: {sport_yaw:.2} vs {bus_yaw:.2}");
        assert!(bus_roll < sport_roll * 0.85 && bus_roll < 0.06, "heavy bus stays planted with low body roll: {bus_roll:.4} vs sport {sport_roll:.4}");
        assert!(bus_coast > sport_coast, "heavy bus retains stronger coasting momentum: {bus_coast:.2} vs {sport_coast:.2}");
    }

    #[test]
    fn wall_crash_compresses_the_struck_face() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let (before_lo, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
        let wall_x = low[0] + 47;
        let wall: Vec<Run> = (2400..2425).flat_map(|y| (low[2] - 5..low[2] + 25).map(move |z| Run {
            x0: wall_x, x1: wall_x + 5, y, z, kind: kind(STEEL, OWN),
        })).collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        assert!(bodies.kick(id, [105.0, 0.0, 0.0]));
        for _ in 0..20 {
            bodies.advance(STEP);
        }
        let body = the(&bodies, id);
        let (lo, hi) = body.live.as_ref().unwrap().hull_bounds().unwrap();
        assert!(before_hi[0] - hi[0] > 1.0, "wall crushes the nose by over one cell: {before_hi:?} -> {hi:?}");
        assert!((0..3).all(|a| (lo[a] - before_lo[a]).abs() < 1e-4), "opposite faces stay where they were: {before_lo:?} -> {lo:?}");
        assert!((1..3).all(|a| (hi[a] - before_hi[a]).abs() < 1e-4), "other faces stay where they were: {before_hi:?} -> {hi:?}");
        let furthest = body.points.iter().map(|p| p[0]).fold(f32::MIN, f32::max);
        assert!((furthest - hi[0]).abs() < 1e-4, "world contact follows the dented nose: {furthest} vs {}", hi[0]);
    }

    #[test]
    fn corner_wall_crash_removes_one_supporting_wheel() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let wall: Vec<Run> = (2400..2420).flat_map(|y| (low[2] + 20..low[2] + 23).map(move |z| Run {
            x0: low[0] + 29, x1: low[0] + 39, y, z, kind: kind(STEEL, OWN),
        })).collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        assert!(bodies.kick(id, [0.0, 0.0, 165.0]));
        for _ in 0..12 {
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let body = the(&bodies, id);
        let live = body.live.as_ref().unwrap();
        assert_eq!(live.detached_wheels, 1 << 3, "a wall hit beside the front-right hub shears off its wheel");
        assert_eq!(live.attached_wheel_count(), 3);
        assert_eq!(live.foot_rays(body).len(), 3);
        assert!(live.on <= 3 && live.feet[3].road.is_nan() && live.feet[3].pressed == 0.0);
        assert!(bodies.list.iter().any(|b| b.id != id && b.passing && b.live.is_none()), "the wheel tumbles as debris");
        assert!(bodies.repair(id), "the surviving chassis can be repaired");
        let body = the(&bodies, id);
        let live = body.live.as_ref().unwrap();
        assert_eq!(live.detached_wheels, 0, "repair restores the crash-detached wheel");
        assert_eq!(live.wheel_health, [1.0; 4]);
        assert_eq!(live.foot_rays(body).len(), 4);
        let (_, hi) = live.hull_bounds().unwrap();
        assert!((hi[2] + body.com[2] - CAR[2] as f32).abs() < 1e-4, "repair restores the crushed side");
        let outermost = body.points.iter().map(|p| p[2]).fold(f32::MIN, f32::max);
        assert!((outermost - hi[2]).abs() < 1e-4, "the repaired side meets the world by its original outline");
    }

    #[test]
    fn severe_corner_impact_detaches_front_right_wheel() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        {
            let b = the(&bodies, id);
            let live = b.live.as_ref().unwrap();
            assert_eq!(live.detached_wheels, 0);
            assert_eq!(live.on, 4, "all 4 feet stand on the road before impact");
            assert!(live.feet[3].pressed > 0.5, "front-right foot carries load before detachment");
        }
        // Give chassis forward velocity and slight yaw spin, then strike front-right wheel corner (foot 3: at [35, 3, 17]).
        let (hit_world, norm_world, expected_wheel_pos, chassis_vel_at_wheel) = {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.asleep = false;
            b.vel = [160.0, 0.0, 0.0];
            b.spin = [0.0, 0.4, 0.0];
            let foot_at = b.live.as_ref().unwrap().feet[3].at;
            let r_world = turn(b.rot, sub(foot_at, b.com));
            (add(b.pos, r_world), turn(b.rot, [0.6, 0.0, 0.8]), add(b.pos, r_world), b.speed_at(r_world))
        };
        let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
        let parts = bodies.apply_vehicle_impact(VehicleImpact { body: idx, point: hit_world, outward: norm_world, speed: 165.0, push: 32_000.0 });
        let wheel_part = parts.iter().find(|p| p.wheel == 3).expect("front-right wheel (index 3) must detach");
        {
            let b = the(&bodies, id);
            let live = b.live.as_ref().unwrap();
            assert_eq!(live.detached_wheels, 1u8 << 3, "only front-right wheel bit is set: {:04b}", live.detached_wheels);
            assert!(live.wheel_detached(3) && !live.wheel_detached(0) && !live.wheel_detached(1) && !live.wheel_detached(2));
            assert_eq!(live.attached_wheel_count(), 3);
            assert_eq!(live.wheel_health[3], 0.0);
            assert_eq!(live.feet[3].pressed, 0.0);
            assert!(live.feet[3].road.is_nan());
        }
        // Check detached wheel spec carries a valid local box around foot 3 and inherits chassis velocity + spin.
        let (lo, hi) = wheel_part.local_box;
        assert!(lo[0] <= 35 && hi[0] > 35 && lo[2] <= 17 && hi[2] >= 17, "wheel local_box covers front-right wheel: {:?}", wheel_part.local_box);
        let pos_err = sub(wheel_part.world_pos, expected_wheel_pos);
        assert!(dot(pos_err, pos_err).sqrt() < 3.0, "detached wheel spawns near hub: {:?}", pos_err);
        assert!(wheel_part.vel[0] > chassis_vel_at_wheel[0] - 5.0, "detached wheel inherits chassis forward velocity: {:?} vs {:?}", wheel_part.vel, chassis_vel_at_wheel);
        assert!(dot(wheel_part.spin, wheel_part.spin).sqrt() > 1.0, "detached wheel tumbles: {:?}", wheel_part.spin);

        // Spawning the DetachedPart creates an independent tumbling voxel Body in the solver.
        let wheel_body_id = bodies.spawn_detached_part(id, wheel_part).expect("spawn detached wheel body");
        assert_ne!(wheel_body_id, id);
        let wb = the(&bodies, wheel_body_id);
        assert!(wb.live.is_none() && wb.count > 0);
        assert_eq!(wb.vel, wheel_part.vel);

        // Step the car forward and verify foot 3 never exerts spring force and the front-right corner drops below front-left.
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [0.0; 3];
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().spin = [0.0; 3];
        run(&mut bodies, 0.6, id, [0.0; 3]);
        let b = the(&bodies, id);
        let live = b.live.as_ref().unwrap();
        assert_eq!(live.feet[3].pressed, 0.0, "detached wheel foot must remain unpressed (no upward spring force)");
        assert!(live.feet[3].road.is_nan(), "detached wheel foot ray stays disabled");
        assert!(live.on <= 3, "at most 3 remaining feet can touch the road: on={}", live.on);
        let fl_world = add(b.pos, turn(b.rot, sub(live.feet[2].at, b.com)));
        let fr_world = add(b.pos, turn(b.rot, sub(live.feet[3].at, b.com)));
        assert!(fr_world[1] < fl_world[1] - 0.5, "missing front-right wheel drops that corner below front-left: fr={:.2} vs fl={:.2}", fr_world[1], fl_world[1]);
    }

    #[test]
    fn moderate_curb_bump_leaves_wheels_intact() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let orig_half = the(&bodies, id).live.as_ref().unwrap().hull_half().unwrap();

        // Repeated curb chatter and moderate bumps on wheels and bumpers.
        for speed in [15.0f32, 28.0, 34.0, 55.0] {
            for local_pt in [[35.0, 3.0, 17.0], [35.0, 3.0, 1.0], [41.0, 4.0, 9.0], [21.0, 4.0, 17.0]] {
                let b = the(&bodies, id);
                let wp = add(b.pos, turn(b.rot, sub(local_pt, b.com)));
                let wn = turn(b.rot, [1.0, 0.0, 0.0]);
                let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
                let parts = bodies.apply_vehicle_impact(VehicleImpact { body: idx, point: wp, outward: wn, speed, push: 6_000.0 });
                assert!(parts.is_empty(), "moderate bump at speed {speed} must not detach anything: {parts:?}");
            }
        }
        let live = the(&bodies, id).live.as_ref().unwrap();
        assert_eq!(live.detached_wheels, 0);
        assert_eq!(live.wheel_health, [1.0; 4]);
        assert_eq!(live.attached_wheel_count(), 4);
        // Curb bumps below 35 cells/s also leave physical hull untouched (55 cells/s only causes minor crease).
        assert!(live.hull_half().unwrap()[0] > orig_half[0] * 0.85);
    }

    #[test]
    fn tiny_loose_debris_does_not_crush_car_or_detach_wheel() {
        for (name, stuff) in [
            ("leaves", crate::kinds::LEAVES),
            ("wood", WOOD),
            ("glass", crate::kinds::GLASS),
        ] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            let (before_lo, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
            let pos = spot(&bodies, id);
            // Place a tiny 4-cell (2x2x1) loose debris lump directly ahead of the front-right corner.
            let lump_low = [
                (pos[0] + before_hi[0]).ceil() as i32 + 2,
                2402,
                (pos[2] + before_hi[2]).floor() as i32 - 2,
            ];
            let lump_id = bodies.next;
            bodies.next += 1;
            let mut lump = Body::new(lump_id, vec![kind(stuff, OWN); 4], [2, 2, 1], lump_low).seat(bodies.origin);
            lump.lump = true;
            bodies.list.push(lump);
            let lump_x0 = spot(&bodies, lump_id)[0];

            assert!(bodies.kick(id, [200.0, 0.0, 0.0]));
            for _ in 0..20 {
                bodies.out.clear();
                bodies.advance(STEP);
            }
            let lump_moved = bodies.list.iter().find(|b| b.id == lump_id).is_none_or(|b| {
                let x = bodies.origin.told(b.pos)[0];
                x > lump_x0 + 5.0 || b.vel[0] > 50.0
            });
            assert!(lump_moved, "{name} lump must be struck by the car");
            let body = the(&bodies, id);
            let live = body.live.as_ref().unwrap();
            let (lo, hi) = live.hull_bounds().unwrap();
            let nose_crush = before_hi[0] - hi[0];
            assert!(
                nose_crush.abs() < 1e-6 && !live.hull.as_ref().unwrap().is_crushed(),
                "{name} lump must cause 0.0 nose crush: nose_crush={nose_crush:.4}, before=({before_lo:?},{before_hi:?}), after=({lo:?},{hi:?})"
            );
            assert_eq!(live.detached_wheels, 0, "{name} lump must not shear any wheel: detached={:#06b}", live.detached_wheels);
            assert_eq!(live.wheel_health[3], 1.0, "{name} lump must leave FR wheel health at 1.0, got {}", live.wheel_health[3]);
        }

        // Guardrail: a heavy loose steel container (~15 t) struck at 160 cells/s still crushes the nose.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let (_, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
        let pos = spot(&bodies, id);
        let block_low = [(pos[0] + before_hi[0]).ceil() as i32 + 3, 2400, low[2] + 2];
        let block_id = bodies.next;
        bodies.next += 1;
        let block = Body::new(block_id, vec![kind(STEEL, OWN); 14 * 10 * 14], [14, 10, 14], block_low).seat(bodies.origin);
        bodies.list.push(block);
        assert!(bodies.kick(id, [160.0, 0.0, 0.0]));
        for _ in 0..20 {
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let (_, hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
        assert!(
            before_hi[0] - hi[0] > 0.5,
            "heavy loose steel block must still crush nose: before={:.3}, after={:.3}",
            before_hi[0], hi[0]
        );
    }

    #[test]
    fn normal_jump_landing_and_ramp_entry_do_not_crush_hull() {
        let upright = [0., 0., 0., 1.];
        assert!(!road_load(upright, [1., 0., 0.], 50.), "wall");
        assert!(!road_load(upright, [0., 1., 0.], BELLY_CRUSH_FROM), "violent slam");
        assert!(!road_load(about(0, std::f32::consts::PI), [0., 1., 0.], 50.), "roof");
        // Case A: dropping car() upright onto flat road from 30 cells (3 m).
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, [low[0], low[1] + 30, low[2]]);
            let (before_lo, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
            let mut landed = false;
            for _ in 0..180 {
                bodies.out.clear();
                bodies.advance(STEP);
                for s in records(&bodies.out, STRUCK) {
                    if s[0] == id && s[1] == 0 && f32::from_bits(s[5]) > 45.0 {
                        assert_ne!(s[9] & STRUCK_ROAD_LOAD, 0, "the scorer must see this as a landing");
                        landed = true;
                    }
                }
            }
            assert!(landed, "exercise the actual STRUCK event above the stunt bust speed");
            let body = the(&bodies, id);
            let live = body.live.as_ref().unwrap();
            let (lo, hi) = live.hull_bounds().unwrap();
            assert_eq!(live.on, 4, "car must land upright on all 4 feet");
            assert!(
                !live.hull.as_ref().unwrap().is_crushed() && (lo[1] - before_lo[1]).abs() < 1e-6,
                "3 m upright drop must not crush bottom face: crushed={}, dlo_y={:.4}, before=({before_lo:?},{before_hi:?}), after=({lo:?},{hi:?})",
                live.hull.as_ref().unwrap().is_crushed(),
                lo[1] - before_lo[1],
            );
            let live_flags = records(&bodies.out, LIVE).iter().flat_map(|r| r.as_chunks::<12>().0).find(|c| c[0] == id).map(|c| c[7]).unwrap_or(0);
            assert_eq!(live_flags & 8, 0, "3 m upright drop must not trip LIVE needsRepair bit");
        }

        // Case B: driving car() onto a 1:2 (26.5 deg) ramp at 160 cells/s (58 km/h).
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let ramp_x0 = low[0] + 80;
            let mut ramp = Vec::new();
            for dx in 0..100 {
                let h = (dx + 1) / 2;
                for dy in 0..h {
                    for z in low[2] - 10..low[2] + 30 {
                        ramp.push(Run { x0: ramp_x0 + dx, x1: ramp_x0 + dx + 1, y: 2400 + dy, z, kind: kind(crate::kinds::ASPHALT, OWN) });
                    }
                }
            }
            bodies.ground.push(Edit::Runs(ramp), false, None);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            let (before_lo, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
            assert!(bodies.kick(id, [160.0, 0.0, 0.0]));
            for _ in 0..70 {
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
            }
            let body = the(&bodies, id);
            let live = body.live.as_ref().unwrap();
            let (lo, hi) = live.hull_bounds().unwrap();
            let y_now = spot(&bodies, id)[1];
            assert!(y_now > 2410.0, "car must actually climb the 1:2 ramp (y={y_now:.2})");
            assert!(
                !live.hull.as_ref().unwrap().is_crushed()
                    && (lo[1] - before_lo[1]).abs() < 1e-6
                    && (hi[0] - before_hi[0]).abs() < 1e-6,
                "1:2 ramp entry at 160 cells/s must not crush hull: crushed={}, dlo_y={:.4}, dhi_x={:.4}",
                live.hull.as_ref().unwrap().is_crushed(),
                lo[1] - before_lo[1],
                hi[0] - before_hi[0],
            );
        }

        // Case C: upside-down roof drop from 25 cells (2.5 m) still crushes the roof (+y).
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            assert!(bodies.place(id, [low[0] as f32 + 21.0, 2400.0 + 30.0, low[2] as f32 + 9.0], about(0, std::f32::consts::PI)));
            let (_, before_hi) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
            for _ in 0..150 {
                bodies.out.clear();
                bodies.advance(STEP);
            }
            let live = the(&bodies, id).live.as_ref().unwrap();
            let (_, hi) = live.hull_bounds().unwrap();
            assert!(
                live.hull.as_ref().unwrap().is_crushed() && before_hi[1] - hi[1] > 0.2,
                "upside-down roof landing must still crush roof (+y): before_hi={before_hi:?}, after_hi={hi:?}"
            );
        }
    }

    #[test]
    fn repair_against_thin_wall_backs_out_instead_of_impaling() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        // Build a 1-cell steel wall at x = 800..801.
        let wall: Vec<Run> = (2400..2425).flat_map(|y| (low[2] - 5..low[2] + 25).map(move |z| Run {
            x0: 800, x1: 801, y, z, kind: kind(STEEL, OWN),
        })).collect();
        bodies.ground.push(Edit::Runs(wall), false, None);

        // Crush the nose by ~2.3 cells and place the crushed nose flush at x = 799.95 against the wall.
        let (crushed_hi_x, y_rest, z_rest) = {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.live.as_mut().unwrap().hull.as_mut().unwrap().crush_local([1.0, 0.0, 0.0], 2.3);
            fit_points_to_hull(b);
            let (_, hi) = b.live.as_ref().unwrap().hull_bounds().unwrap();
            let p = bodies.origin.told(b.pos);
            (hi[0], p[1], p[2])
        };
        assert!(bodies.place(id, [799.95 - crushed_hi_x, y_rest, z_rest], [0.0, 0.0, 0.0, 1.0]));

        assert!(bodies.repair(id));
        for _ in 0..120 {
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let b = the(&bodies, id);
        let (_, hi) = b.live.as_ref().unwrap().hull_bounds().unwrap();
        let nose = spot(&bodies, id)[0] + hi[0];
        let max_pt_x = b.points.iter().map(|&p| spot(&bodies, id)[0] + turn(b.rot, p)[0]).fold(f32::MIN, f32::max);
        assert!(
            nose <= 800.1 && max_pt_x <= 800.1,
            "repaired car must stay on near side of 1-cell wall at x=800..801, not impale: nose={nose:.3}, max_pt_x={max_pt_x:.3}"
        );

        // Guardrail: when pinned flush between a front wall and a rear wall, repair must not push the rear through the rear wall.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let (crushed_lo_x, crushed_hi_x, y_rest, z_rest) = {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.live.as_mut().unwrap().hull.as_mut().unwrap().crush_local([1.0, 0.0, 0.0], 2.3);
            fit_points_to_hull(b);
            let (lo, hi) = b.live.as_ref().unwrap().hull_bounds().unwrap();
            let p = bodies.origin.told(b.pos);
            (lo[0], hi[0], p[1], p[2])
        };
        let pos_x = 799.95 - crushed_hi_x;
        let rear_wall_x1 = (pos_x + crushed_lo_x).floor() as i32;
        let walls: Vec<Run> = (2400..2425).flat_map(|y| (low[2] - 5..low[2] + 25).flat_map(move |z| [
            Run { x0: 800, x1: 801, y, z, kind: kind(STEEL, OWN) },
            Run { x0: rear_wall_x1 - 1, x1: rear_wall_x1, y, z, kind: kind(STEEL, OWN) },
        ])).collect();
        bodies.ground.push(Edit::Runs(walls), false, None);
        assert!(bodies.place(id, [pos_x, y_rest, z_rest], [0.0, 0.0, 0.0, 1.0]));
        assert!(bodies.repair(id));
        let p_after = spot(&bodies, id);
        let (lo_after, _) = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
        assert!(
            p_after[0] + lo_after[0] >= rear_wall_x1 as f32 - 0.1,
            "pinned repair must not push rear through rear wall at x={rear_wall_x1}: rear={:.3}",
            p_after[0] + lo_after[0]
        );
        assert!(p_after[1] > y_rest + 0.1, "pinned repair falls back to slight upward lift: {y_rest:.3} -> {:.3}", p_after[1]);
    }

    /// Delivery fleet vehicles matching `engine/page/delivery-vehicles.ts` (`prius`, `turbo`, `scooter`, `moped`).
    pub fn fleet(bodies: &mut Bodies, kind_name: &str, low: [i32; 3]) -> u32 {
        let (size, floor, grip, power, top, steer, upright, tough, reach, foot_y, xr, xf, awd, two_wheeler, sport, heavy): (
            [usize; 3], usize, f32, f32, f32, f32, f32, f32, f32, f32, f32, f32, bool, bool, f32, f32
        ) = match kind_name {
            "prius" => ([45, 15, 18], 2, 1.06, 58.0, 435.0, 0.60, 0.0, 440.0, 5.8, 3.1, 9.2, 35.0, true, false, 0.25, 0.0),
            "turbo" => ([44, 14, 19], 2, 1.11, 84.0, 540.0, 0.62, 0.0, 510.0, 5.8, 3.1, 9.2, 34.8, true, false, 0.85, 0.0),
            "scooter" => ([14, 13, 7], 1, 0.88, 72.0, 165.0, 0.68, 16.0, 320.0, 4.5, 2.2, 2.8, 11.2, false, true, 0.0, 0.0),
            "moped" => ([21, 14, 9], 1, 0.95, 76.0, 265.0, 0.64, 13.0, 360.0, 5.2, 2.8, 3.6, 15.4, false, true, 0.0, 0.0),
            // The Richter K3's handling (sf/hero-vehicles.mjs `suv`) on a 4.8 m box, wheelbase 2.9 m.
            "k3" => ([48, 17, 20], 2, 1.48, 96.0, 420.0, 0.54, 0.0, 460.0, 6.2, 3.1, 9.5, 38.5, true, false, 0.15, 0.25),
            // The Caliber Interceptor's handling (sf/hero-vehicles.mjs `patrol`): the intro's police (#712), rear-driven.
            "patrol" => ([48, 14, 20], 2, 1.30, 150.0, 600.0, 0.58, 0.0, 460.0, 6.2, 3.1, 9.5, 38.5, false, false, 0.85, 0.10),
            _ => panic!("unknown fleet vehicle {kind_name}"),
        };
        let mut cells = shell(size, kind(STEEL, OWN));
        for y in 0..floor {
            for z in 0..size[2] {
                for x in 0..size[0] {
                    cells[x + size[0] * (z + size[2] * y)] = 0;
                }
            }
        }
        let id = bodies.spawn(cells, size, low, false);
        let z_inset = if size[2] <= 8 { 0.5 } else { 1.0 };
        let mut numbers = vec![0.0, grip, power, top, steer, 0.0, 0.0, upright, 0.0, 0.0, tough];
        if two_wheeler {
            let cz = size[2] as f32 * 0.5;
            for (x, front) in [(xr, false), (xf, true)] {
                let drives = if awd { 1.0 } else { (!front) as u32 as f32 };
                numbers.extend([x, foot_y, cz, reach, front as u32 as f32, drives]);
            }
        } else {
            for (x, z, front) in [
                (xr, z_inset, false),
                (xr, size[2] as f32 - z_inset, false),
                (xf, z_inset, true),
                (xf, size[2] as f32 - z_inset, true),
            ] {
                let drives = if awd { 1.0 } else { (!front) as u32 as f32 };
                numbers.extend([x, foot_y, z, reach, front as u32 as f32, drives]);
            }
        }
        numbers.extend([sport, heavy]);
        assert!(bodies.motor(id, &numbers));
        id
    }

    /// Large flat asphalt pad (`x: 0..2000`, `z: 3500..5500`, top at `y = 2400`) for skidpad and handling tests.
    pub fn skidpad(bodies: &mut Bodies) -> [i32; 3] {
        let runs: Vec<Run> = (2398..2400)
            .flat_map(|y| (3500..5500).map(move |z| Run { x0: 0, x1: 2000, y, z, kind: kind(crate::kinds::ASPHALT, OWN) }))
            .collect();
        bodies.ground.push(Edit::Runs(runs), false, None);
        [1000, 2403, 4100]
    }

    /// Item 1 (#333): overturned car under ceiling or on its side beside a wall must not count feet down,
    /// must not drive upside down, and must remain eligible for roll-over recovery.
    #[test]
    fn overturned_rays_do_not_count_as_grounded_against_wall_or_ceiling() {
        // Case A: upside down under a low ceiling.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let ceiling: Vec<Run> = (2415..2418)
            .flat_map(|y| (4020..4120).map(move |z| Run { x0: low[0] - 40, x1: low[0] + 400, y, z, kind: kind(crate::kinds::ASPHALT, OWN) }))
            .collect();
        bodies.ground.push(Edit::Runs(ceiling), false, None);
        let id = fleet(&mut bodies, "prius", low);
        let p = [low[0] as f32 + 22.0, 2409.5, low[2] as f32 + 9.0];
        assert!(bodies.place(id, p, about(0, std::f32::consts::PI)));
        run(&mut bodies, 1.0, id, [1.0, 0.0, 0.0]);
        let b = the(&bodies, id);
        let live = b.live.as_ref().unwrap();
        let speed = dot(b.vel, b.vel).sqrt();
        assert_eq!(live.on, 0, "upside down under ceiling must have 0 feet grounded, got {}", live.on);
        assert!(speed < 5.0, "upside down car must not drive along ceiling: speed={speed:.1}");

        // Case B: on its side right next to a vertical wall facing its wheels.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let wall_z = low[2] - 2;
        let wall: Vec<Run> = (2400..2430)
            .flat_map(|y| (wall_z - 3..wall_z).map(move |z| Run { x0: low[0] - 40, x1: low[0] + 200, y, z, kind: kind(BRICK, OWN) }))
            .collect();
        bodies.ground.push(Edit::Runs(wall), false, None);
        let id = fleet(&mut bodies, "prius", low);
        // Roll 90 deg about +x: local up -> +z, local down -> -z (into the wall).
        assert!(bodies.place(id, [low[0] as f32 + 22.0, 2409.0, wall_z as f32 + 8.0], about(0, std::f32::consts::FRAC_PI_2)));
        run(&mut bodies, 0.5, id, [0.0; 3]);
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().on, 0, "car on its side beside a wall must have 0 feet grounded");
    }

    /// Item 2 (#333): brake + handbrake must stop at least as short as brake alone (including partial handbrake),
    /// and light throttle with handbrake at standstill must not buzz forward/backward.
    #[test]
    fn brake_plus_handbrake_stops_no_worse_than_brake_and_does_not_buzz() {
        let stop_dist = |go: f32, hb: f32| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            // Accelerate to 100 km/h (277.78 cells/s).
            for _ in 0..600 {
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                if the(&bodies, id).vel[0] >= 277.78 { break; }
            }
            let x0 = spot(&bodies, id)[0];
            for _ in 0..600 {
                bodies.drive(id, go, 0.0, hb, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                if the(&bodies, id).vel[0] <= 1.0 { break; }
            }
            (spot(&bodies, id)[0] - x0) / 10.0
        };
        let d_brake = stop_dist(-1.0, 0.0);
        let d_both = stop_dist(-1.0, 1.0);
        let d_partial = stop_dist(-1.0, 0.1);
        eprintln!("Prius 100-0 stop: brake={d_brake:.2} m, brake+hb={d_both:.2} m, brake+0.1hb={d_partial:.2} m");
        assert!(d_both <= d_brake + 0.25, "brake+handbrake ({d_both:.2} m) must not stop worse than brake ({d_brake:.2} m)");
        assert!(d_partial <= d_brake + 0.25, "brake+0.1 handbrake ({d_partial:.2} m) must not stop worse than brake ({d_brake:.2} m)");

        // Standstill light throttle + handbrake must not buzz forward/backward across zero.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let mut flips = 0usize;
        let mut prev_sign = 0i8;
        let mut max_abs_vx = 0.0f32;
        for _ in 0..120 {
            bodies.drive(id, 0.05, 0.0, 1.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let vx = the(&bodies, id).vel[0];
            max_abs_vx = max_abs_vx.max(vx.abs());
            let s = if vx > 1e-3 { 1 } else if vx < -1e-3 { -1 } else { 0 };
            if s != 0 && prev_sign != 0 && s != prev_sign { flips += 1; }
            if s != 0 { prev_sign = s; }
        }
        // The rear handbrake does not hold the front (steering) wheels, so light throttle on an AWD car creeps
        // (about 0.09 cells/s, 1 cm/s, at go 0.05): allowed, as long as it never flips across zero (#349 review).
        assert!(flips == 0 && max_abs_vx < 0.5, "light throttle + handbrake at standstill must not buzz: flips={flips}, max_vx={max_abs_vx:.4}");
    }

    /// Item 3 (#333 + #307): scooter and moped `upright` follows road slope instead of fighting springs,
    /// and does not damp yaw rate while turning.
    #[test]
    fn upright_two_wheelers_follow_hills_and_keep_yaw_rate() {
        // Part A: hill alignment driving steadily up the 12.5% main street.
        for name in ["scooter", "moped"] {
            let mut bodies = Bodies::new();
            let id = fleet(&mut bodies, name, [3100, city::ground(3110, 4065) + 4, 4060]);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            let mut pitch_sum = 0.0f32;
            let mut max_pressed_ratio = 0.0f32;
            for k in 0..120 {
                bodies.drive(id, 0.45, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                if k >= 30 {
                    let b = the(&bodies, id);
                    let live = b.live.as_ref().unwrap();
                    pitch_sum += turn(b.rot, FRONTS[0])[1];
                    max_pressed_ratio = max_pressed_ratio.max(
                        live.feet.iter().map(|f| f.pressed / f.reach).fold(0.0f32, f32::max),
                    );
                }
            }
            let mean_pitch = pitch_sum / 90.0;
            let x = spot(&bodies, id)[0] as i32;
            let z = spot(&bodies, id)[2] as i32;
            let road_slope = (city::ground(x + 20, z) - city::ground(x - 20, z)) as f32 / 40.0;
            eprintln!("{name} climbing {:.1}% hill: mean_pitch={mean_pitch:.4} vs slope={road_slope:.4}, max pressed/reach={max_pressed_ratio:.3}", road_slope * 100.0);
            assert!(
                mean_pitch > road_slope * 0.75,
                "{name} mean pitch ({mean_pitch:.4}) should match hill slope ({road_slope:.4}), not stay level"
            );
            assert!(
                max_pressed_ratio < 0.70,
                "{name} must not bottom out uphill/downhill axle over 1-cell risers (pressed/reach={max_pressed_ratio:.3})"
            );
        }

        // Part B: turning yaw rate on flat road is not damped by upright (compare upright=16 vs 4x stiffer upright=64
        // on the real 2-foot centerline scooter, since upright=0 cannot keep a single-track body vertical).
        let turn_yaw = |upright_override: Option<f32>| {
            let mut bodies = Bodies::new();
            let low = skidpad(&mut bodies);
            let id = fleet(&mut bodies, "scooter", low);
            if let Some(u) = upright_override {
                bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().upright = u;
            }
            run(&mut bodies, 1.0, id, [0.0; 3]);
            run(&mut bodies, 1.0, id, [0.6, 0.0, 0.0]);
            let mut yaw_sum = 0.0f32;
            for _ in 0..60 {
                bodies.drive(id, 0.6, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                yaw_sum += the(&bodies, id).spin[1].abs();
            }
            yaw_sum / 60.0
        };
        let yaw_normal = turn_yaw(None);
        let yaw_stiff = turn_yaw(Some(64.0));
        eprintln!("scooter turn yaw rate: upright=16 -> {yaw_normal:.3} rad/s vs upright=64 -> {yaw_stiff:.3} rad/s");
        assert!(
            yaw_normal > 0.8 && (yaw_stiff - yaw_normal).abs() < yaw_normal * 0.10,
            "upright must not damp scooter yaw rate: upright=16 -> {yaw_normal:.3} vs upright=64 -> {yaw_stiff:.3}"
        );
    }

    /// Item 4 (#333): counter-steer assist must read rear-axle slip (not COM slip) and ramp smoothly over speed,
    /// so crossing 25 cells/s in an ordinary tight turn does not abruptly tighten the turn radius.
    #[test]
    fn counter_steer_reads_rear_axle_and_ramps_smoothly() {
        let steady_turn = |target_speed: f32| {
            let mut bodies = Bodies::new();
            let low = skidpad(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            let mut sum_steer = 0.0f32;
            let mut sum_r = 0.0f32;
            let mut samples = 0usize;
            for k in 0..180 {
                let b = the(&bodies, id);
                let f = turn(b.rot, FRONTS[0]);
                let flat = unit([f[0], 0.0, f[2]]);
                let spd = dot(b.vel, flat);
                let go = ((target_speed - spd) * 0.04).clamp(-0.5, 1.0);
                bodies.drive(id, go, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                if k >= 120 {
                    let b = the(&bodies, id);
                    let f = turn(b.rot, FRONTS[0]);
                    let flat = unit([f[0], 0.0, f[2]]);
                    let spd = dot(b.vel, flat);
                    let wy = b.spin[1].abs();
                    if wy > 0.05 {
                        sum_r += spd / wy;
                        samples += 1;
                    }
                    let live = b.live.as_ref().unwrap();
                    sum_steer += live.steer_now;
                }
            }
            (sum_r / samples.max(1) as f32, sum_steer / 60.0)
        };
        let (r_below, _) = steady_turn(22.0);
        let (r_above, _) = steady_turn(28.0);
        eprintln!("tight turn radius: at 22 cells/s = {r_below:.1}, at 28 cells/s = {r_above:.1}");
        // Because steering falls off slightly with speed, radius at 28 cells/s must NOT abruptly shrink below 22 cells/s!
        assert!(
            r_above >= r_below * 0.96,
            "crossing 25 cells/s must not abruptly tighten turn radius via COM slip: {r_below:.1} -> {r_above:.1}"
        );
    }

    /// Item 5 (#333 + #307): landing a jump refills boost when holding boost AND when one wheel touches first;
    /// time spent upside down on the roof does not earn a jump refill.
    #[test]
    fn jump_landing_refills_boost_through_hold_and_tilted_touchdown_not_upside_down() {
        // Case A: holding boost through landing still awards jump refill.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().boost_fuel = 0.50;
        bodies.kick(id, [0.0, 55.0, 0.0]);
        let mut min_fuel_air = 1.0f32;
        let mut max_jump_gain = 0.0f32;
        let mut prev_fuel = 0.50f32;
        for _ in 0..90 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.drive_aux(id, 1.0, 0.0, 0.0);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let fuel = the(&bodies, id).live.as_ref().unwrap().boost_fuel;
            let on = the(&bodies, id).live.as_ref().unwrap().on;
            if on == 0 { min_fuel_air = min_fuel_air.min(fuel); }
            if fuel > prev_fuel { max_jump_gain = max_jump_gain.max(fuel - prev_fuel); }
            prev_fuel = fuel;
        }
        assert!(max_jump_gain >= 0.10, "holding boost through landing must still refill boost: max step gain={max_jump_gain:.3}");

        // Case B: tilted landing (one wheel touches before the second) still awards jump refill.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 0.5, id, [0.0; 3]);
        // Place car high in air, tilted in pitch and roll so one corner lands first.
        let tilt = qmul(about(0, 0.22), about(2, -0.22));
        assert!(bodies.place(id, [low[0] as f32 + 120.0, low[1] as f32 + 38.0, low[2] as f32 + 9.0], tilt));
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().boost_fuel = 0.30;
        let mut saw_one_wheel = false;
        let mut max_gain = 0.0f32;
        let mut prev = 0.30f32;
        for _ in 0..120 {
            bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let live = the(&bodies, id).live.as_ref().unwrap();
            if live.on == 1 { saw_one_wheel = true; }
            if live.boost_fuel > prev { max_gain = max_gain.max(live.boost_fuel - prev); }
            prev = live.boost_fuel;
        }
        eprintln!("tilted landing: saw_one_wheel={saw_one_wheel}, max_gain={max_gain:.3}");
        assert!(saw_one_wheel, "the tilted landing must touch down on one wheel first, or it does not test that path");
        assert!(max_gain >= 0.10, "tilted landing touching one wheel first must still refill boost: gain={max_gain:.3}");

        // Case C: time spent upside down on the ground must not count as air time or award jump refill.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        assert!(bodies.place(id, [low[0] as f32 + 120.0, 2410.0, low[2] as f32 + 9.0], about(0, std::f32::consts::PI)));
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().boost_fuel = 0.30;
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let air_upside_down = the(&bodies, id).live.as_ref().unwrap().air_time;
        assert!(air_upside_down < 0.05, "time upside down must not accumulate air_time: {air_upside_down:.3}");
    }

    /// Item 8 (#307): speed above `top` (after boost ends, or downhill on a 13% street) must bleed off back toward `top`.
    #[test]
    fn overspeed_above_top_bleeds_off_after_boost_and_downhill() {
        // Case A: after boost ends with throttle still held, Prius speed bleeds back down toward top (435).
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        // Start at boosted speed (530 cells/s) with throttle held and boost OFF.
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [530.0, 0.0, 0.0];
        run(&mut bodies, 5.0, id, [1.0, 0.0, 0.0]);
        let after = the(&bodies, id).vel[0];
        eprintln!("Prius overspeed bleed (530 -> {after:.1}, top=435)");
        assert!(after < 460.0, "overspeed above top must bleed off with throttle held: {after:.1} (top 435)");
        assert!(after > 425.0, "must not bleed below normal top speed: {after:.1}");

        // Case B: downhill on the 13% street with throttle held must reach a bounded terminal speed, not grow without limit.
        let mut bodies = Bodies::new();
        // Face downhill (-x) on the steep part of the main street (x = 3300 down toward 760).
        let id = fleet(&mut bodies, "scooter", [3300, city::ground(3300, 4065) + 4, 4060]);
        assert!(bodies.place(id, [3300.0, city::ground(3300, 4065) as f32 + 9.0, 4065.0], about(1, std::f32::consts::PI)));
        run(&mut bodies, 1.0, id, [0.0; 3]);
        run(&mut bodies, 10.0, id, [1.0, 0.0, 0.0]);
        let b = the(&bodies, id);
        let speed = dot(b.vel, turn(b.rot, FRONTS[0]));
        eprintln!("scooter downhill speed after 10 s: {speed:.1} cells/s (top 165)");
        // Main, without the overspeed drag, reached 211.7 here; with it the scooter settles near 180.
        assert!(speed < 195.0, "downhill speed must be bounded by overspeed drag: {speed:.1} (top 165)");
    }

    /// #349 review: light throttle moves every fleet vehicle from a standstill on the flat, forward and in reverse,
    /// and more throttle never takes it less far, from a standstill or already rolling. (A standstill hold that
    /// outweighed the drive below go ≈ 0.15 left a dead band: the Prius went 0 cells at go 0.04, 34.5 before.)
    #[test]
    fn light_throttle_moves_from_standstill_and_more_throttle_never_goes_less_far() {
        let goes = [0.02f32, 0.04, 0.08, 0.12, 0.16, 0.2, 0.3];
        for name in ["prius", "turbo", "scooter", "moped"] {
            for sign in [1.0f32, -1.0] {
                for start in [0.0f32, 3.0, 50.0] {
                    let mut last = f32::MIN;
                    for &go in &goes {
                        let mut bodies = Bodies::new();
                        let low = level(&mut bodies);
                        let id = fleet(&mut bodies, name, low);
                        run(&mut bodies, 1.0, id, [0.0; 3]);
                        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [start * sign, 0.0, 0.0];
                        let x0 = spot(&bodies, id)[0];
                        run(&mut bodies, 2.0, id, [go * sign, 0.0, 0.0]);
                        let went = (spot(&bodies, id)[0] - x0) * sign;
                        eprintln!("{name} sign {sign} start {start} go {go}: {went:.1} cells");
                        if start == 0.0 && go >= 0.04 {
                            assert!(went > 2.0, "{name} at go {} from standstill must move: {went:.2} cells", go * sign);
                        }
                        assert!(went >= last - 0.5, "{name} at go {} from {start} cells/s went {went:.2}, less than {last:.2} at less throttle", go * sign);
                        last = went;
                    }
                }
            }
        }
    }

    /// Part throttle on the flat cruises without closed-throttle engine braking biting below `v_demand`: a synced
    /// `moped` (`power = 76`, `top = 265`) held at go 0.2, 0.35 or 0.5 for 25 s reaches within 8% of its analytical
    /// unbraked cruise speed (well above the ~147 / 195 / 221 cells/s ceilings a broken `DEMAND_THROTTLE = 0.25`
    /// knee imposes, #507 review).
    #[test]
    fn part_throttle_cruise_on_the_flat_is_not_braked_by_the_engine() {
        for (go, floor) in [(0.2f32, 180.0f32), (0.35, 222.0), (0.5, 240.0)] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "moped", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            run(&mut bodies, 25.0, id, [go, 0.0, 0.0]);
            let v = the(&bodies, id).vel;
            let speed = (v[0] * v[0] + v[2] * v[2]).sqrt();
            eprintln!("moped flat cruise at go {go} (25 s): {speed:.1} cells/s (floor {floor})");
            assert!(speed >= floor, "moped at go {go} cruises at {speed:.1} cells/s, under unbraked floor {floor}");
        }
    }

    /// #349 review, round 2: on the 13% street a car starts uphill at any throttle that beats the hill and never
    /// rolls back below it, forward and in reverse (facing downhill), with no jump in distance as throttle grows;
    /// and on the flat light throttle settles to a steady roll instead of chattering at a speed threshold.
    #[test]
    fn light_throttle_starts_uphill_without_a_band_and_rolls_steadily_on_the_flat() {
        let goes = [0.02f32, 0.04, 0.06, 0.08, 0.1, 0.12, 0.14, 0.15, 0.16, 0.2, 0.3];
        for name in ["prius", "turbo", "scooter", "moped"] {
            for sign in [1.0f32, -1.0] {
                let mut last = f32::MIN;
                let mut moved_at = None;
                for &go in &goes {
                    let mut bodies = Bodies::new();
                    let id = fleet(&mut bodies, name, [3300, city::ground(3321, 4064) + 4, 4055]);
                    if sign < 0.0 {
                        // Facing downhill, reversing up it.
                        let p = spot(&bodies, id);
                        assert!(bodies.place(id, p, about(1, std::f32::consts::PI)));
                    }
                    run(&mut bodies, 1.5, id, [0.0; 3]);
                    let x0 = spot(&bodies, id)[0];
                    run(&mut bodies, 2.0, id, [go * sign, 0.0, 0.0]);
                    // Uphill is +x either way: forward facing +x, or reversing while facing -x.
                    let up = spot(&bodies, id)[0] - x0;
                    eprintln!("{name} {} go {go}: {up:.1} cells uphill", if sign > 0.0 { "forward" } else { "reverse" });
                    assert!(up > -1.0, "{name} at go {} rolled back down the hill: {up:.2} cells", go * sign);
                    assert!(up >= last - 1.0, "{name} at go {} went {up:.2} cells uphill, less than {last:.2} at less throttle", go * sign);
                    if moved_at.is_none() && up > 2.0 { moved_at = Some(go); }
                    if let Some(first) = moved_at {
                        // Once throttle beats the hill, the next steps up in throttle add distance gradually: no cliff.
                        if go > first && last > 2.0 { assert!(up < last * 3.0 + 10.0, "{name} jumped from {last:.1} to {up:.1} cells at go {go}"); }
                    }
                    last = up;
                }
                assert!(moved_at.is_some_and(|g| g <= 0.15), "{name} {} must start uphill once throttle beats the 13% grade (<= 0.15): {moved_at:?}", if sign > 0.0 { "forward" } else { "reverse" });
            }
            // Flat, go 0.06 for 4 s: over the last 2 s the speed settles; it does not saw up and down.
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, name, low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            run(&mut bodies, 2.0, id, [0.06, 0.0, 0.0]);
            let (mut flips, mut prev_v, mut prev_dv) = (0usize, the(&bodies, id).vel[0], 0.0f32);
            for _ in 0..120 {
                run(&mut bodies, 1.0 / 60.0, id, [0.06, 0.0, 0.0]);
                let v = the(&bodies, id).vel[0];
                let dv = v - prev_v;
                if dv.abs() > 0.05 && prev_dv.abs() > 0.05 && dv.signum() != prev_dv.signum() { flips += 1; }
                if dv.abs() > 0.05 { prev_dv = dv; }
                prev_v = v;
            }
            eprintln!("{name} flat go 0.06: speed {prev_v:.2} cells/s, {flips} reversals of acceleration in 2 s");
            assert!(prev_v > 0.5 && flips <= 6, "{name} at go 0.06 must roll steadily: speed {prev_v:.2}, {flips} reversals");
        }
    }

    /// #307 longitudinal model guards: releasing throttle on a 13% downhill brings every fleet vehicle to a
    /// complete stop and sleep (no walking-pace creep), and service braking from 100 km/h is monotonic in `-go`
    /// (so light brake never stops less hard than coasting, nor harder than firmer brake).
    #[test]
    fn braking_is_monotonic_and_downhill_release_stops() {
        for name in ["prius", "turbo", "scooter", "moped"] {
            let mut bodies = Bodies::new();
            let id = fleet(&mut bodies, name, [3300, city::ground(3321, 4064) + 4, 4055]);
            let p = spot(&bodies, id);
            assert!(bodies.place(id, p, about(1, std::f32::consts::PI)));
            run(&mut bodies, 1.0, id, [0.0; 3]);
            bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [-60.0, 0.0, 0.0];
            run(&mut bodies, 4.0, id, [0.0; 3]);
            let x4 = spot(&bodies, id)[0];
            run(&mut bodies, 1.0, id, [0.0; 3]);
            let b = the(&bodies, id);
            let x5 = spot(&bodies, id)[0];
            let spd = dot(b.vel, turn(b.rot, FRONTS[0]));
            assert!(
                spd.abs() < 0.5 && (x5 - x4).abs() < 0.1 && b.asleep,
                "{name} released downhill on 13% grade must stop completely and sleep: v={spd:.2}, dx_last_s={:.3}, asleep={}",
                x5 - x4, b.asleep
            );
        }

        // Braking from 100 km/h (278 cells/s): more brake (`go` from 0.0 down to -1.0) must never lose less speed.
        let brakes = [0.0f32, -0.02, -0.05, -0.10, -0.20, -0.50, -1.00];
        let mut prev_drop = -1.0f32;
        for &go in &brakes {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.vel = [278.0, 0.0, 0.0];
                b.asleep = false;
            }
            run(&mut bodies, 0.5, id, [go, 0.0, 0.0]);
            let drop = 278.0 - the(&bodies, id).vel[0];
            assert!(
                drop >= prev_drop - 0.5,
                "prius brake drop at go={go} ({drop:.2}) must not be weaker than previous ({prev_drop:.2})"
            );
            prev_drop = drop;
        }
    }

    /// #307 design choice: closed-throttle lift-off engine braking is moderate (~0.3 g) and independent of
    /// engine `power` (replacing the old `0.6 * power` coast drag that braked at 0.69–0.86 g).
    #[test]
    fn liftoff_engine_braking_is_moderate_and_independent_of_power() {
        let mut decels = [0.0f32; 2];
        for (idx, name) in ["prius", "turbo"].iter().enumerate() {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, name, low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.vel = [278.0, 0.0, 0.0];
                b.asleep = false;
            }
            run(&mut bodies, 1.0, id, [0.0; 3]);
            let v1 = the(&bodies, id).vel[0];
            let decel = 278.0 - v1;
            decels[idx] = decel;
            assert!(
                (15.0..=45.0).contains(&decel),
                "{name} lift-off deceleration from 100 km/h must be moderate (15..45 cells/s^2), got {decel:.2}"
            );
        }
        assert!(
            (decels[1] - decels[0]).abs() < 4.0,
            "turbo ({:.2}) and prius ({:.2}) lift-off deceleration must not scale with engine power",
            decels[1], decels[0]
        );
    }

    /// #307 chain risk: power-oversteer rear lateral grip cut applies only to driven rear wheels (`!steers && drives`),
    /// never to undriven rear wheels on a front-wheel-drive car.
    #[test]
    fn power_oversteer_cut_only_affects_driven_rear_wheels() {
        let step_corner = |rear_drives: bool| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "turbo", low);
            {
                let live = bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap();
                // Zero drive power so longitudinal thrust is identical; isolate the rear lateral grip cap.
                live.power = 0.0;
                for f in &mut live.feet {
                    f.drives = if f.steers { !rear_drives } else { rear_drives };
                }
            }
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.vel = [220.0, 0.0, 120.0];
                b.spin = [0.0; 3];
                b.asleep = false;
                b.live.as_mut().unwrap().steer_now = 0.9;
            }
            run(&mut bodies, 0.1, id, [1.0, 1.0, 0.0]);
            let b = the(&bodies, id);
            (b.vel[2], b.spin[1])
        };
        let (fwd_lat, fwd_yaw) = step_corner(false);
        let (rwd_lat, rwd_yaw) = step_corner(true);
        assert!(
            rwd_lat > fwd_lat + 0.8,
            "driven rear wheels must slide more under power-oversteer than undriven FWD rears: rwd_lat={rwd_lat:.3} vs fwd_lat={fwd_lat:.3} (yaw rwd={rwd_yaw:.4} fwd={fwd_yaw:.4})"
        );
    }

    /// #307 review item 1: when boost ends above `top` with wide-open throttle (`go = 1.0`), closed-throttle engine
    /// braking must be zero so only the overspeed bleed acts (at most main's 49.3 / 61.2 cells/s^2 at 1.22*top,
    /// much gentler than lifting off the throttle).
    #[test]
    fn post_boost_wide_open_throttle_bleeds_smoothly_without_engine_brake_slam() {
        for (name, top, main_decel) in [("prius", 435.0f32, 49.31f32), ("turbo", 540.0f32, 61.22f32)] {
            let decel_at = |go: f32| {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = fleet(&mut bodies, name, low);
                run(&mut bodies, 1.0, id, [0.0; 3]);
                let v0 = 1.22 * top;
                {
                    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                    b.vel = [v0, 0.0, 0.0];
                    b.asleep = false;
                }
                run(&mut bodies, 0.25, id, [go, 0.0, 0.0]);
                (v0 - the(&bodies, id).vel[0]) / 0.25
            };
            let wot = decel_at(1.0);
            let liftoff = decel_at(0.0);
            assert!(
                wot <= main_decel + 0.5,
                "{name} post-boost WOT decel at 1.22*top ({wot:.2}) must not exceed main ({main_decel:.2})"
            );
            assert!(
                liftoff > wot + 20.0,
                "{name} lifting off at 1.22*top ({liftoff:.2}) must brake noticeably harder than WOT ({wot:.2})"
            );
        }
    }

    /// #307 review item 2: nitrous boost delivers arcade rear jet thrust for traction-limited RWD vehicles
    /// (`sportsCoupe`, `moped`) and keeps AWD (`prius`, `turbo`) gains within 20% of main, without inflating tyre
    /// `mu * N` grip (boost acceleration delta on a grip-limited chassis is independent of tyre `grip`).
    #[test]
    fn boost_delivers_arcade_jet_thrust_without_inflating_tyre_grip() {
        let spawn_coupe = |bodies: &mut Bodies, low: [i32; 3]| {
            let size = [45usize, 13, 20];
            let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
            for y in 0..2 {
                for z in 0..size[2] {
                    for x in 0..size[0] {
                        cells[x + size[0] * (z + size[2] * y)] = 0;
                    }
                }
            }
            let id = bodies.spawn(cells, size, low, false);
            let mut n = vec![0.0, 1.24, 142.0, 590.0, 0.62, 0.0, 0.0, 0.0, 0.0, 0.0, 420.0];
            for (x, z, front) in [(9.5, 1.0, false), (9.5, 19.0, false), (35.5, 1.0, true), (35.5, 19.0, true)] {
                n.extend([x, 3.0, z, 5.5, front as u32 as f32, (!front) as u32 as f32]);
            }
            assert!(bodies.motor(id, &n));
            id
        };
        for (name, secs, expected_gain) in [
            ("coupe", 3.0f32, 64.0f32),
            ("prius", 3.0, 47.0),
            ("turbo", 3.0, 62.0),
            ("moped", 1.0, 12.7),
        ] {
            let mut res = [0.0f32; 2];
            for (bi, use_boost) in [false, true].iter().enumerate() {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = if name == "coupe" { spawn_coupe(&mut bodies, low) } else { fleet(&mut bodies, name, low) };
                run(&mut bodies, 1.0, id, [0.0; 3]);
                for _ in 0..(secs * 60.0) as usize {
                    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                    bodies.drive_aux(id, if *use_boost { 1.0 } else { 0.0 }, 0.0, 0.0);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                }
                res[bi] = the(&bodies, id).vel[0];
            }
            let gain = res[1] - res[0];
            eprintln!("{name} {secs:.0}s boost gain: {gain:+.1} (dry={:.1}, boost={:.1}, expected={expected_gain:+.1})", res[0], res[1]);
            assert!(
                gain >= expected_gain * 0.80 && gain <= expected_gain * 1.20,
                "{name} {secs:.0}s boost gain ({gain:+.1}, dry={:.1} boost={:.1}) must stay within 20% of expected ({expected_gain:+.1})",
                res[0], res[1]
            );
        }

        // Grip-limited chassis at two different tyre grips: arcade jet thrust adds the same delta regardless of
        // `grip`, proving nitrous does not multiply tyre `mu * N` (main doubled the delta from +8.3 to +16.5).
        let boost_delta = |grip: f32| {
            let accel = |use_boost: bool| {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = fleet(&mut bodies, "prius", low);
                {
                    let live = bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap();
                    live.grip = grip;
                    live.power = 300.0;
                    live.top = 500.0;
                    live.boost_fuel = 1.0;
                    for f in &mut live.feet {
                        f.drives = true;
                    }
                }
                run(&mut bodies, 1.0, id, [0.0; 3]);
                {
                    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                    b.vel = [20.0, 0.0, 0.0];
                    b.asleep = false;
                }
                for _ in 0..12 {
                    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                    bodies.drive_aux(id, if use_boost { 1.0 } else { 0.0 }, f32::NAN, f32::NAN);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                }
                (the(&bodies, id).vel[0] - 20.0) / 0.2
            };
            accel(true) - accel(false)
        };
        let d_low = boost_delta(0.35);
        let d_high = boost_delta(0.70);
        assert!(
            (d_high - d_low).abs() < 2.0,
            "boost acceleration delta on grip-limited tyres must be grip-independent jet thrust, not a mu*N multiplier: grip=0.35 -> +{d_low:.2}, grip=0.70 -> +{d_high:.2}"
        );
    }

    /// #333 counter-steer: with the rear sliding out at speed and no steering held, the assist turns the front
    /// wheels (into the slide), and the handbrake fades it out. Without the assist `steer_rad` stays 0.
    #[test]
    fn counter_steer_fires_when_the_rear_slides_and_fades_with_the_handbrake() {
        let steer_in_slide = |handbrake: f32| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.vel = [120.0, 0.0, 40.0];
                b.spin = [0.0, 0.0, 0.0];
            }
            bodies.drive(id, 0.0, 0.0, handbrake, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 120.0);
            the(&bodies, id).live.as_ref().unwrap().steer_rad
        };
        let free = steer_in_slide(0.0);
        let held = steer_in_slide(1.0);
        eprintln!("counter-steer in a slide: {free:.3} rad, with the handbrake {held:.3} rad");
        assert!(free.abs() > 0.03, "the rear sliding at speed must bring counter-steer: {free:.3} rad");
        assert!(held.abs() < free.abs() * 0.2, "the handbrake fades counter-steer: {held:.3} against {free:.3} rad");
    }

    /// Item 10 (#307): roll-over recovery must not fire mid-tumble, and when lying on its side must roll away from
    /// the side it lies on even when steering into that side.
    #[test]
    fn rollover_waits_for_tumble_to_settle_and_rolls_away_from_side() {
        // Case A: tumbling fast while grazing ground must NOT trigger recovery on steering.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        assert!(bodies.place(id, [low[0] as f32 + 120.0, 2408.5, low[2] as f32 + 9.0], about(0, std::f32::consts::FRAC_PI_2)));
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.spin = [4.0, 0.0, 0.0]; // tumbling at 4 rad/s!
            b.vel = [25.0, 0.0, 0.0];
            b.apart = 0.0;
        }
        // Hold steer left (-1.0) for 2 frames while tumbling: recovery must NOT engage (overturned stays 0, spin stays +).
        for _ in 0..2 {
            bodies.drive(id, 0.0, -1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let b = the(&bodies, id);
        let live = b.live.as_ref().unwrap();
        assert!(live.overturned == 0.0 && b.spin[0] > 1.0, "mid-tumble must not fire roll-over recovery: overturned={}, spin={:?}", live.overturned, b.spin);

        // Case B: lying settled on its right side (body_up ~ +z), steering right (+1.0) must roll UPRIGHT (not onto roof!).
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        assert!(bodies.place(id, [low[0] as f32 + 120.0, 2410.0, low[2] as f32 + 9.0], about(0, std::f32::consts::FRAC_PI_2)));
        run(&mut bodies, 0.6, id, [0.0; 3]);
        let mut went_upside_down = false;
        let mut recovered_at = None;
        for step in 1..=240 {
            bodies.drive(id, 0.0, 1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
            if up_y < -0.5 { went_upside_down = true; }
            if up_y > 0.85 && b.live.as_ref().unwrap().on >= 2 {
                recovered_at = Some(step as f32 / 60.0);
                break;
            }
        }
        eprintln!("right-side recovery with turn=+1: recovered_at={recovered_at:?}, went_upside_down={went_upside_down}");
        assert!(!went_upside_down, "lying on right side with turn=+1 must roll upright, not onto roof");
        assert!(recovered_at.is_some(), "car lying on its side must recover upright");
    }

    /// Latent #333 fixes: rolling jump preserves horizontal velocity, `surf_base` updates on vertical drop,
    /// and `place()` preserves `boost_fuel`.
    #[test]
    fn latent_jump_surface_elevation_and_place_boost_fuel() {
        // 1. Jumping on a wheeled vehicle with jump > 0 keeps horizontal velocity.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().jump = 45.0;
        run(&mut bodies, 1.0, id, [0.0; 3]);
        run(&mut bodies, 1.5, id, [1.0, 0.0, 0.0]);
        let vx_before = the(&bodies, id).vel[0];
        assert!(vx_before > 80.0);
        // Hop with go = 0.0: must keep vx_before, not stop dead!
        bodies.drive(id, 0.0, 0.0, 0.0, false, true);
        bodies.advance(1.0 / 60.0);
        let b = the(&bodies, id);
        assert!(b.vel[0] > vx_before * 0.85 && b.vel[1] > 20.0, "rolling jump must preserve horizontal speed: before={vx_before:.1}, after={:?}", b.vel);

        // 2. Dropping vertically from elevated (> ground + 10) onto clear grass updates surf_base from live ground cells.
        let mut bodies = Bodies::new();
        let mut grass = None;
        'find: for dz in -600..600 {
            for dx in -600..600 {
                let (x, z) = (X + dx * 4, Z + dz * 4);
                let g0 = city::ground(x, z);
                let clear_grass = [(-20, -10), (20, -10), (-20, 10), (20, 10)].iter().all(|&(ox, oz)| {
                    let (cx, cz) = (x + ox, z + oz);
                    let g = city::ground(cx, cz);
                    matches!(material(city::top(cx, cz)), GRASS | EARTH | SAND) && (g - g0).abs() <= 2 && !bodies.ground.solid(cx, g + 2, cz)
                });
                if clear_grass {
                    grass = Some([x, g0, z]);
                    break 'find;
                }
            }
        }
        let g = grass.expect("town has grass");
        let id = fleet(&mut bodies, "prius", [g[0], g[1] + 30, g[2]]);
        let centre = |v: i32| ((v >> 2) << 2) as f32 + 2.0;
        assert!(bodies.place(id, [centre(g[0]), g[1] as f32 + 30.0, centre(g[2])], [0.0, 0.0, 0.0, 1.0]));
        // Step once elevated -> airborne default 1.0.
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        bodies.advance(1.0 / 60.0);
        assert!((the(&bodies, id).live.as_ref().unwrap().surf_base - 1.0).abs() < 0.01);
        // Drop vertically at the same (x, z) without calling place().
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.pos[1] = g[1] as f32 + b.com[1] + 2.0;
            b.vel = [0.0; 3];
            b.asleep = false;
        }
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        bodies.advance(1.0 / 60.0);
        assert!((the(&bodies, id).live.as_ref().unwrap().surf_base - 0.64).abs() < 0.01, "dropping onto grass must sample live ground: surf_base={}", the(&bodies, id).live.as_ref().unwrap().surf_base);

        // 3. place() preserves boost_fuel instead of refilling it to 1.0, and forgets a roll-over in progress
        // (`overturned` latches once past 0.35 s; a car put down upright must not carry it).
        {
            let live = bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap();
            live.boost_fuel = 0.25;
            live.overturned = 1.0;
        }
        let p = spot(&bodies, id);
        assert!(bodies.place(id, p, [0.0, 0.0, 0.0, 1.0]));
        let fuel = the(&bodies, id).live.as_ref().unwrap().boost_fuel;
        assert!((fuel - 0.25).abs() < 1e-4, "place() must preserve boost_fuel: got {fuel}");
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().overturned, 0.0, "place() must clear a roll-over in progress");

        // 4. In drive_aux, NaN wetness clears any per-vehicle wetness override so the car follows core `rain_intensity`
        // (#307), while omitted `surface_grip` and `boost` keep what the core held.
        assert!(bodies.drive_aux(id, 0.0, 0.8, 1.2));
        assert!(bodies.drive_aux(id, 1.0, f32::NAN, f32::NAN));
        let live = the(&bodies, id).live.as_ref().unwrap();
        assert!(live.boost_ask && live.wetness == 0.0 && (live.surface_grip - 1.2).abs() < 1e-6, "NaN wetness clears override while surface_grip keeps its value: wet {} grip {}", live.wetness, live.surface_grip);
        // A NaN boost leaves the held boost as it was too.
        assert!(bodies.drive_aux(id, f32::NAN, f32::NAN, f32::NAN));
        assert!(the(&bodies, id).live.as_ref().unwrap().boost_ask, "a NaN boost must not clear a held boost");
    }

    #[test]
    fn live_record_separates_sideways_motion_from_forward_speed() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "k3", low);
        let car = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        car.vel = [0.0, -8.0, 24.0];
        bodies.out.clear();
        bodies.tell_live();
        let rows = records(&bodies.out, LIVE);
        let row = rows.iter().flat_map(|r| r.as_chunks::<12>().0).find(|c| c[0] == id).unwrap();
        assert_eq!(f32::from_bits(row[1]), 0.0);
        assert_ne!(row[7] & 64, 0);
        assert_eq!(f32::from_bits(row[9]), 24.0);
    }

    /// Item 6 (#333): core reports `steer_rad` in LIVE records for rolling vehicles (matching physics angle
    /// across speeds and unclipped on a scooter's 0.68 rad limit) without disturbing non-rolling frame quaternions.
    #[test]
    fn live_record_reports_physics_steer_rad_for_rolling_vehicles() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "scooter", low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        // Steer full right at standstill for 1.5 s so progressive steer_now converges near 1.0.
        let mut out = Vec::new();
        for _ in 0..90 {
            bodies.drive(id, 0.0, 1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            out = bodies.out.clone();
        }
        let live_rows = records(&out, LIVE);
        let row = live_rows.iter().flat_map(|r| r.as_chunks::<12>().0).find(|c| c[0] == id).expect("LIVE row for scooter");
        let reported = f32::from_bits(row[8]);
        let physics = the(&bodies, id).live.as_ref().unwrap().steer_rad;
        assert!((reported - physics).abs() < 1e-5, "LIVE word 8 must match physics steer_rad: {reported} vs {physics}");
        assert!(reported > 0.63 && reported <= 0.685, "scooter steering reaches ~0.68 rad unclipped: {reported:.3}");
    }

    /// #333: LIVE records distinguish a car resting upside down on its roof (`feet == 0`, `touches > 0`)
    /// from a car genuinely airborne in a jump (`feet == 0`, `touches == 0`).
    #[test]
    fn live_record_distinguishes_roof_rest_from_jump_via_touches() {
        // Case A: car resting on its roof reports feet 0 and touches > 0.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        assert!(bodies.place(id, [low[0] as f32 + 120.0, low[1] as f32 + 10.0, low[2] as f32 + 9.0], about(0, std::f32::consts::PI)));
        let mut last_roof_live: Option<(u32, u32)> = None;
        for _ in 0..90 {
            bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let rows = records(&bodies.out, LIVE);
            if let Some(row) = rows.iter().flat_map(|r| r.as_chunks::<12>().0).find(|c| c[0] == id) {
                let b = the(&bodies, id);
                if turn(b.rot, [0.0, 1.0, 0.0])[1] < -0.7 && b.vel[1].abs() < 5.0 {
                    last_roof_live = Some((row[2], row[3]));
                }
            }
        }
        let (roof_feet, roof_touches) = last_roof_live.expect("LIVE row while resting upside down on roof");
        assert_eq!(roof_feet, 0, "overturned car on roof must report 0 feet, got {roof_feet}");
        assert!(roof_touches > 0, "overturned car resting on roof must report touches > 0, got {roof_touches}");

        // Case B: car launched into a jump reports feet 0 and touches 0 while airborne.
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 0.5, id, [0.0; 3]);
        bodies.kick(id, [0.0, 80.0, 0.0]);
        let mut saw_jump_live = false;
        for _ in 0..30 {
            bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let rows = records(&bodies.out, LIVE);
            if let Some(row) = rows.iter().flat_map(|r| r.as_chunks::<12>().0).find(|c| c[0] == id) {
                if row[2] == 0 && row[3] == 0 {
                    saw_jump_live = true;
                    break;
                }
            }
        }
        assert!(saw_jump_live, "car launched in a jump must emit LIVE with feet == 0 and touches == 0");
    }

    /// #307 box 26: a narrow two-foot upright scooter must not diverge in the simultaneous lateral Jacobi solve
    /// (small roll/yaw inertia `I^-1` with off-diagonal `I_xy`) when landing and accelerating straight on flat ground,
    /// and a rear-driven two-wheeler must not trigger car power-oversteer spinouts in a full-lock turn.
    #[test]
    fn two_foot_narrow_scooter_stays_straight_and_stable() {
        // Asymmetric-in-XY narrow scooter shape (low rear deck + tall front stem, symmetric in Z around 3.5) with 2 centerline feet.
        let mut bodies = Bodies::new();
        let low = skidpad(&mut bodies);
        let size = [14usize, 13, 7];
        let mut cells = vec![0u16; size[0] * size[1] * size[2]];
        let at = |x: usize, y: usize, z: usize| x + size[0] * (z + size[2] * y);
        // Deck (y=1..2, x=2..11, z=2..5) + tall front stem & handlebars (y=2..11, x=9..12, z=3; y=10..12, x=9..10, z=1..6).
        for y in 1..3 {
            for z in 2..5 {
                for x in 2..11 {
                    cells[at(x, y, z)] = kind(STEEL, OWN);
                }
            }
        }
        for y in 2..11 {
            cells[at(10, y, 3)] = kind(STEEL, OWN);
        }
        for z in 1..6 {
            cells[at(9, 11, z)] = kind(STEEL, OWN);
        }
        let id = bodies.spawn(cells, size, low, false);
        let numbers = [
            0.0, 0.88, 72.0, 165.0, 0.68, 0.0, 0.0, 16.0, 0.0, 0.0, 320.0,
            2.8, 2.2, 3.5, 4.5, 0.0, 1.0, // rear centerline foot (drives)
            11.2, 2.2, 3.5, 4.5, 1.0, 0.0, // front centerline foot (steers)
        ];
        assert!(bodies.motor(id, &numbers));
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let z0 = spot(&bodies, id)[2];
        run(&mut bodies, 4.0, id, [1.0, 0.0, 0.0]);
        let b = the(&bodies, id);
        let dz = (spot(&bodies, id)[2] - z0).abs();
        let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
        assert!(
            dz < 0.5 && up_y > 0.95 && b.vel[0] > 120.0,
            "narrow 2-foot scooter must accelerate straight without Jacobi lateral divergence: dz={dz:.3}, up_y={up_y:.4}, vx={:.1}",
            b.vel[0]
        );
        // Cornering at cruise speed must stay upright, grounded, and moving forward without spinning out.
        for _ in 0..120 {
            bodies.drive(id, 0.7, 0.25, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let b = the(&bodies, id);
        let fwd_spd = dot(b.vel, turn(b.rot, FRONTS[0]));
        let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
        assert!(
            up_y > 0.90 && fwd_spd > 80.0 && b.live.as_ref().unwrap().on == 2,
            "2-foot scooter turn at speed must stay upright and forward: up_y={up_y:.4}, fwd={fwd_spd:.1}, on={}",
            b.live.as_ref().unwrap().on
        );
    }
}

#[cfg(test)]
mod tune {
    use super::*;
    use super::tests::*;

    /// How a car turns at each speed: `cargo test --release how_a_car_turns -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn how_a_car_turns() {
        let ground = city::ground(700, 4070);
        for seconds in [0.5f32, 1.0, 2.0, 3.0] {
            let mut bodies = Bodies::new();
            let id = car(&mut bodies, [700, ground + 6, 4070]);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            run(&mut bodies, seconds, id, [1.0, 0.0, 0.0]);
            let speed = the(&bodies, id).vel[0];
            let mut line = format!("after {seconds} s at {speed:.0}:");
            for _ in 0..5 {
                let was = the(&bodies, id).rot;
                run(&mut bodies, 0.2, id, [1.0, 1.0, 0.0]);
                let b = the(&bodies, id);
                let (f0, f1) = (turn(was, [1.0, 0.0, 0.0]), turn(b.rot, [1.0, 0.0, 0.0]));
                let rate = (f1[2].atan2(f1[0]) - f0[2].atan2(f0[0])) / 0.2;
                line += &format!(" {rate:.2} rad/s (on {}, tipped {:.0})", b.live.as_ref().unwrap().on, tipped(b));
            }
            eprintln!("{line}");
        }
    }

    /// A car that has broken a block of brick, then told to back off: what holds it.
    /// `cargo test --release stuck_on_rubble -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn stuck_on_rubble() {
        use crate::kinds::{BRICK, OWN, kind};
        let ground = city::ground(700, 4070);
        let mut bodies = Bodies::new();
        let id = car(&mut bodies, [700, ground + 6, 4070]);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let at = the(&bodies, id).pos;
        let x = at[0] as i32 + 130;
        bodies.ground.push(Edit::Ball { centre: [x, city::ground(x, 4079) + 4, 4079], radius: 10, kind: kind(BRICK, OWN) }, false, None);
        run(&mut bodies, 3.0, id, [1.0, 0.0, 0.0]);
        run(&mut bodies, 2.0, id, [0.0; 3]);
        for k in 0..8 {
            run(&mut bodies, 0.25, id, [-1.0, 0.0, 0.0]);
            let Some(b) = bodies.list.iter().find(|b| b.id == id) else { eprintln!("gone"); break };
            let live = b.live.as_ref().unwrap();
            let mine = bodies.touches.iter().filter(|t| bodies.list[t.a].id == id || (t.b != NONE && bodies.list[t.b].id == id)).map(|t| (t.ra.map(|v| v.round()), t.n.map(|v| (v * 10.0).round() / 10.0), t.depth, if t.b == NONE { 0 } else { bodies.list[t.b].id })).collect::<Vec<_>>();
            eprintln!("{k}: at {:?} vel {:?} on {} pressed {:?} tipped {:.0} bodies {} touches {:?}", b.pos.map(|v| v.round()), b.vel.map(|v| v.round()), live.on, live.feet.iter().map(|f| (f.pressed * 10.0).round() / 10.0).collect::<Vec<_>>(), tipped(b), bodies.list.len(), mine);
        }
    }

    /// The town's main street from x 760, z 4065 eastward: how high, how steep, and whether the lane is clear.
    /// `cargo test --release the_main_street -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn the_main_street() {
        let mut bodies = Bodies::new();
        let mut line = String::new();
        for k in 0..60 {
            let x = 760 + k * 150;
            let g = city::ground(x, 4065);
            let blocked = (4046..4094).step_by(4).filter(|&z| (1..20).any(|y| bodies.ground.solid(x, city::ground(x, z) + y, z))).count();
            let slope = (city::ground(x + 50, 4065) - city::ground(x - 50, 4065)) as f32 / 100.0;
            line += &format!("x {x}: {g} ({:.1}%) blocked {blocked}\n", slope * 100.0);
        }
        eprintln!("{line}");
    }

    /// Flat out up the main street, and on a level strip: `cargo test --release up_the_main_street -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn up_the_main_street() {
        for (name, fast) in [("the engine's car", false), ("a fast car", true)] {
            for flat in [false, true] {
                let mut bodies = Bodies::new();
                let low = if flat { level(&mut bodies) } else { street() };
                let id = if fast { fast_car(&mut bodies, low, 2) } else { car(&mut bodies, low) };
                eprintln!("{name}{}:", if flat { " on the level" } else { " up the main street" });
                let d = flat_out(&mut bodies, id, 25.0, true);
                eprintln!("  fastest {:.0} km/h, went {:.0} m in {:.1} s, its lowest point {:.2} over the road (at rest {:.2}), on its feet {:.2} lower at most for a second, {} strikes, broke {}, {:.1} m off its line", d.fastest * 0.36, d.went / 10.0, d.seconds, d.lowest, d.rest, d.sank, d.struck, d.broke, d.off / 10.0);
            }
        }
    }

    /// How far a car goes off its line on the level as it is made lopsided:
    /// `cargo test --release lopsided_lines -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn lopsided_lines() {
        let whole = { let mut bodies = Bodies::new(); let id = car(&mut bodies, [760, 2403, 4055]); the(&bodies, id).cells.iter().filter(|&&k| k != 0).count() };
        // A third more on one side than the other: (half + x) / (half) = 4 / 3 with x laid on that side.
        for load in [0, 100, 200, whole / 6] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = laden(&mut bodies, low, load);
            let com = the(&bodies, id).com;
            let d = flat_out(&mut bodies, id, 20.0, false);
            eprintln!("{load} cells more on one side (of {whole}; its middle at z {:.2}): {:.0} m, {:.2} m off its line", com[2], d.went / 10.0, d.off / 10.0);
        }
    }

    /// What a living thing costs the solver: `cargo test --release what_a_car_costs -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn what_a_car_costs() {
        let ground = city::ground(700, 4070);
        for cars in [1usize, 8] {
            let mut bodies = Bodies::new();
            let ids: Vec<u32> = (0..cars).map(|k| car(&mut bodies, [700, ground + 6 + 20 * k as i32, 4070])).collect();
            let (mut steps, t0) = (0, std::time::Instant::now());
            for _ in 0..240 {
                for &id in &ids {
                    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                }
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                steps += bodies.steps;
            }
            eprintln!("{cars} driven for 4 s: {:.1} us a step, {:.3} ms a frame of two steps", t0.elapsed().as_secs_f64() * 1e6 / steps as f64, t0.elapsed().as_secs_f64() * 1e3 / steps as f64 * 2.0);
        }
    }

    /// Handling table for Prius, Turbo, and Scooter:
    /// `cargo test --lib handling_table -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn handling_table() {
        eprintln!("| Vehicle | 0-100 km/h (s) | Stop brake (m) | Stop hb (m) | Stop both (m) | Top (km/h) | 40m skidpad (g) | Side recovery (s) |");
        eprintln!("|---|---:|---:|---:|---:|---:|---:|---:|");
        for name in ["prius", "turbo", "scooter"] {
            // 1. 0-100 km/h (or 0-50 km/h for scooter) and top speed.
            let (t_accel, top_kmh, brake_from_kmh) = {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = fleet(&mut bodies, name, low);
                run(&mut bodies, 1.5, id, [0.0; 3]);
                let target_kmh = if name == "scooter" { 50.0 } else { 100.0 };
                let target_cells = target_kmh / 0.36;
                let mut t_hit = f32::NAN;
                for k in 1..=(20 * 60) {
                    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    let spd = the(&bodies, id).vel[0];
                    if t_hit.is_nan() && spd >= target_cells {
                        t_hit = k as f32 / 60.0;
                    }
                }
                let top = the(&bodies, id).vel[0] * 0.36;
                (t_hit, top, target_kmh)
            };

            // 2. Stopping distances from 100 km/h (50 km/h for scooter): brake, handbrake, both.
            let stop = |go: f32, hb: f32| {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = fleet(&mut bodies, name, low);
                run(&mut bodies, 1.0, id, [0.0; 3]);
                let target_cells = brake_from_kmh / 0.36;
                for _ in 0..(15 * 60) {
                    bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    if the(&bodies, id).vel[0] >= target_cells { break; }
                }
                let x0 = spot(&bodies, id)[0];
                for _ in 0..(20 * 60) {
                    bodies.drive(id, go, 0.0, hb, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    if the(&bodies, id).vel[0] <= 1.0 { break; }
                }
                (spot(&bodies, id)[0] - x0) / 10.0
            };
            let d_brake = stop(-1.0, 0.0);
            let d_hb = stop(0.0, 1.0);
            let d_both = stop(-1.0, 1.0);

            // 3. Lateral g on a 40 m radius (400 cells) skidpad: sweep target speeds with closed-loop path tracking.
            let mut best_g = 0.0f32;
            let radius = 400.0f32; // 40 m radius
            let speeds: &[f32] = if name == "scooter" {
                &[80.0, 100.0, 120.0, 140.0, 155.0, 165.0]
            } else {
                &[120.0, 160.0, 200.0, 220.0, 240.0, 260.0, 280.0, 300.0, 320.0]
            };
            for &v_target in speeds {
                let mut bodies = Bodies::new();
                let low = skidpad(&mut bodies);
                let id = fleet(&mut bodies, name, low);
                run(&mut bodies, 0.8, id, [0.0; 3]);
                let p0 = spot(&bodies, id);
                let cx = p0[0];
                let cz = p0[2] + radius;
                let mut lat_g_sum = 0.0f32;
                let mut lat_g_n = 0usize;
                let mut max_err = 0.0f32;
                let mut ok = true;
                for k in 0..(12 * 60) {
                    let b = the(&bodies, id);
                    let p = spot(&bodies, id);
                    let dx = p[0] - cx;
                    let dz = p[2] - cz;
                    let dist = (dx * dx + dz * dz).sqrt().max(1.0);
                    // Unit tangent clockwise (+x at z = cz - radius -> tangent = [-dz/dist, +dx/dist])
                    let tx = -dz / dist;
                    let tz = dx / dist;
                    let f = turn(b.rot, FRONTS[0]);
                    let flat = unit([f[0], 0.0, f[2]]);
                    // Heading error: cross(flat, tangent).y = flat.z * tx - flat.x * tz (Wait: flat=[1,0,0], right=[0,0,1];
                    // positive turn steers toward +right. Dot(tangent, right) = -flat.z * tx + flat.x * tz.)
                    let right = [-flat[2], 0.0, flat[0]];
                    let head_err = (tx * right[0] + tz * right[2]).atan2(tx * flat[0] + tz * flat[2]);
                    let rad_err = dist - radius; // > 0 means outside circle -> steer more right (+)
                    let turn_cmd = (0.35 + head_err * 2.5 + rad_err * 0.015).clamp(-1.0, 1.0);
                    let spd = dot(b.vel, flat);
                    let go_cmd = ((v_target - spd) * 0.05).clamp(-0.5, 1.0);
                    bodies.drive(id, go_cmd, turn_cmd, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    if k >= 7 * 60 {
                        let b = the(&bodies, id);
                        let p = spot(&bodies, id);
                        let r_now = ((p[0] - cx).powi(2) + (p[2] - cz).powi(2)).sqrt();
                        max_err = max_err.max((r_now - radius).abs());
                        let f = turn(b.rot, FRONTS[0]);
                        let flat = unit([f[0], 0.0, f[2]]);
                        let spd = dot(b.vel, flat);
                        let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
                        if up_y < 0.7 || b.live.as_ref().unwrap().on < 2 {
                            ok = false;
                            break;
                        }
                        // Steady-state centripetal acceleration v * |yaw_rate| / G
                        let a_lat = (spd * b.spin[1].abs()) / G;
                        lat_g_sum += a_lat;
                        lat_g_n += 1;
                    }
                }
                if ok && lat_g_n > 60 && max_err < 45.0 {
                    let g = lat_g_sum / lat_g_n as f32;
                    if g > best_g { best_g = g; }
                }
            }

            // 4. Time to recover from lying on the right side while steering right (+1.0).
            let rec_s = {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = fleet(&mut bodies, name, low);
                assert!(bodies.place(id, [low[0] as f32 + 120.0, 2410.0, low[2] as f32 + 9.0], about(0, std::f32::consts::FRAC_PI_2)));
                run(&mut bodies, 0.6, id, [0.0; 3]);
                let mut t = f32::NAN;
                for step in 1..=(10 * 60) {
                    bodies.drive(id, 0.0, 1.0, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    let b = the(&bodies, id);
                    if turn(b.rot, [0.0, 1.0, 0.0])[1] > 0.85 && b.live.as_ref().unwrap().on >= 2 {
                        t = step as f32 / 60.0;
                        break;
                    }
                }
                t
            };

            let accel_str = if name == "scooter" { format!("N/A (0-50: {t_accel:.2})") } else { format!("{t_accel:.2}") };
            let rec_str = if rec_s.is_nan() { ">10.0".to_string() } else { format!("{rec_s:.2}") };
            eprintln!("| {name} | {accel_str} | {d_brake:.2} | {d_hb:.2} | {d_both:.2} | {top_kmh:.1} | {best_g:.2} | {rec_str} |");
        }
    }
}

#[cfg(test)]
mod greenwich_shatter_tests {
    use super::*;
    use super::tests::*;
    use crate::kinds::{ASPHALT, BRICK, OWN, STEEL, kind};

    /// Greenwich St west of Leavenworth as release 28814519 has it: cells above the intersection, 1 sample/m.
    const GREENWICH: [i32; 45] = [
        0, 1, 2, 4, 6, 12, 18, 23, 27, 31, 34, 37, 40, 42, 46, 56, 66, 79, 89, 94, 101, 106, 111,
        116, 121, 127, 133, 134, 135, 138, 140, 142, 144, 150, 156, 161, 165, 168, 173, 175, 178,
        179, 180, 181, 182,
    ];
    const START: i32 = 1400;

    /// SF fleet SUV (`engine/sf/fleet.mjs` suv: 4.8 m × 1.6 m × 2.2 m steel shell, `tough` 460 in source, 280 in release 28814519).
    fn suv_with_tough(bodies: &mut Bodies, low: [i32; 3], tough: f32) -> u32 {
        const SIZE: [usize; 3] = [48, 16, 22];
        let mut cells = shell(SIZE, kind(STEEL, OWN));
        let at = |x: usize, y: usize, z: usize| x + SIZE[0] * (z + SIZE[2] * y);
        for y in 0..2 { for z in 0..SIZE[2] { for x in 0..SIZE[0] { cells[at(x, y, z)] = 0; } } }
        for y in 9..14 { for x in 14..34 { for z in [0, SIZE[2] - 1] { cells[at(x, y, z)] = 0; } } }
        let id = bodies.spawn(cells, SIZE, low, false);
        let mut numbers = vec![0.0, 1.48, 96.0, 420.0, 0.54, 0.0, 0.0, 0.0, 0.0, 0.0, tough];
        for (x, z, reach, front) in [
            (38.56, 2.7, 5.94, true),
            (38.56, 19.3, 5.94, true),
            (9.62, 2.7, 7.09, false),
            (9.62, 19.3, 7.09, false),
        ] {
            numbers.extend([x, 3.88, z, reach, front as u32 as f32, 1.0]);
        }
        assert!(bodies.motor(id, &numbers));
        id
    }

    pub(super) fn build_profile(bodies: &mut Bodies, base: i32, x_lo: i32, x_hi: i32, low_y: i32, top_y: i32, h: impl Fn(i32) -> i32) {
        let mut runs = Vec::new();
        for dy in low_y..=top_y {
            let y = base + dy;
            let mut x = x_lo;
            while x < x_hi {
                let want = if dy < h(x) { kind(ASPHALT, OWN) } else { 0 };
                let x0 = x;
                while x < x_hi && (if dy < h(x) { kind(ASPHALT, OWN) } else { 0 }) == want {
                    x += 1;
                }
                for z in 3980..4130 {
                    runs.push(Run { x0, x1: x, y, z, kind: want });
                }
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
    }

    /// Reproduces #364: an SUV launching off the 21% crest east of Leavenworth over ~15 m onto the >45° Greenwich
    /// ramp at 120–130 km/h (~340 cells/s). Before #364, `way_back` missed air beyond 3 cells and fell back to
    /// `unit(-r)`, pinching left/right corners inward along ±Z (`knock` 351–371 vs `closing` 309–339, 1.20× ratio)
    /// and snapping 45°–52° ramps to 90° vertical faces, shattering release 28814519's SUV (`tough` 280 -> limit 336).
    #[test]
    fn greenwich_crest_flight_does_not_inflate_knock_or_shatter_suv() {
        let base = 2400;
        let cases: &[(i32, i32, f32, f32)] = &[
            (120, 40, 125.0, 460.0),
            (150, 40, 130.0, 460.0),
            (120, 40, 125.0, 280.0),
            (150, 40, 130.0, 280.0),
        ];
        for &(flat_len, crest_y, kmh, tough) in cases {
            let mut bodies = Bodies::new();
            let crest_x = START - flat_len;
            let climb_len = 500;
            let climb_start = crest_x - climb_len;
            let h = |x: i32| -> i32 {
                if x < climb_start {
                    return crest_y - (climb_len as f32 * 0.21).round() as i32;
                }
                if x < crest_x {
                    return crest_y - ((crest_x - x) as f32 * 0.21).round() as i32;
                }
                let s = x - START;
                if s < 0 {
                    return 0;
                }
                let i = (s / 10) as usize;
                if i + 1 >= GREENWICH.len() {
                    return *GREENWICH.last().unwrap();
                }
                let f = (s % 10) as f32 / 10.0;
                (GREENWICH[i] as f32 * (1.0 - f) + GREENWICH[i + 1] as f32 * f).round() as i32
            };
            let low_y = crest_y - (climb_len as f32 * 0.21).round() as i32 - 8;
            let top_y = (*GREENWICH.last().unwrap()).max(crest_y) + 80;
            build_profile(&mut bodies, base, climb_start - 100, START + 500, low_y, top_y, h);

            let spawn_x = crest_x - 250;
            let spawn_y = base + h(spawn_x + 24) + 5;
            let id = suv_with_tough(&mut bodies, [spawn_x, spawn_y, 4045], tough);
            let grade_rad = 0.21f32.atan();
            let want = kmh / 0.36;
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.asleep = false;
                b.rot = about(2, grade_rad);
                b.vel = [want * grade_rad.cos(), want * grade_rad.sin(), 0.0];
            }
            let (mut worst_k, mut worst_c) = (0.0f32, 0.0f32);
            for _ in 0..(3 * 120) {
                let b = bodies.list.iter_mut().find(|b| b.id == id && b.live.is_some())
                    .unwrap_or_else(|| panic!("SUV (tough={tough}) shattered on Greenwich flight ({kmh} km/h, flat={flat_len})"));
                let spd = dot(b.vel, b.vel).sqrt();
                b.live.as_mut().unwrap().jolt = 0.0;
                bodies.drive(id, if spd < want { 1.0 } else { 0.0 }, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let c = bodies.touches.iter().map(|t| -t.closing).fold(0.0f32, f32::max);
                if let Some(b) = bodies.list.iter().find(|b| b.id == id && b.live.is_some()) {
                    let k = b.live.as_ref().unwrap().jolt;
                    if k > worst_k {
                        (worst_k, worst_c) = (k, c);
                    }
                } else {
                    panic!("SUV (tough={tough}) shattered on Greenwich flight ({kmh} km/h, flat={flat_len}, closing={c:.1})");
                }
            }
            assert!(worst_k > 100.0, "SUV must actually hit the ramp ({kmh} km/h, worst_k={worst_k:.1})");
            assert!(
                worst_k < 310.0 && worst_k <= worst_c * 1.12,
                "Greenwich ramp knock must stay physical, not inflated (tough={tough}, {kmh} km/h: knock={worst_k:.1} vs closing={worst_c:.1})"
            );
        }

        // Direct landings onto a 52° ramp at ~346 cells/s across launch pitches (-10°, 0°, +10°).
        for &pitch_deg in &[-10.0f32, 0.0, 10.0] {
            let mut bodies = Bodies::new();
            build_profile(&mut bodies, base, 1200, 1800, -10, 190, |x| {
                if x < 1500 { 0 } else { (((x - 1500) as f32 * 1.3).round() as i32).min(180) }
            });
            let id = suv_with_tough(&mut bodies, [1460, base + 45, 4045], 460.0);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.asleep = false;
                b.rot = about(2, pitch_deg.to_radians());
                b.vel = [346.0, 0.0, 0.0];
            }
            let (mut worst_k, mut worst_c) = (0.0f32, 0.0f32);
            for _ in 0..90 {
                let b = bodies.list.iter_mut().find(|b| b.id == id && b.live.is_some())
                    .unwrap_or_else(|| panic!("SUV shattered on 52° ramp at pitch {pitch_deg}°"));
                b.live.as_mut().unwrap().jolt = 0.0;
                bodies.out.clear();
                bodies.advance(STEP);
                let c = bodies.touches.iter().map(|t| -t.closing).fold(0.0f32, f32::max);
                if let Some(b) = bodies.list.iter().find(|b| b.id == id && b.live.is_some()) {
                    let k = b.live.as_ref().unwrap().jolt;
                    if k > worst_k {
                        (worst_k, worst_c) = (k, c);
                    }
                } else {
                    panic!("SUV shattered on 52° ramp at pitch {pitch_deg}° (closing={c:.1})");
                }
            }
            assert!(
                worst_k > 150.0 && worst_k < 336.0 && worst_k <= worst_c * 1.18,
                "52° ramp pitch={pitch_deg}°: knock={worst_k:.1} vs closing={worst_c:.1} must stay physical"
            );
        }
    }

    /// Entering a legal 21% San Francisco hill at 120 km/h must climb smoothly rather than falling back to
    /// `unit(-r)` and suffering a brick-wall knock (`341` cells/s before #364).
    #[test]
    fn car_climbs_21_percent_hill_at_road_speed_without_wall_knock() {
        let mut bodies = Bodies::new();
        let base = 2400;
        build_profile(&mut bodies, base, 1200, 1900, -10, 140, |x| {
            if x < 1500 { 0 } else { (((x - 1500) as f32 * 0.21).round() as i32).min(120) }
        });
        let id = suv_with_tough(&mut bodies, [1430, base + 4, 4045], 460.0);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.asleep = false;
            b.vel = [333.0, 0.0, 0.0];
        }
        let mut worst_k = 0.0f32;
        for _ in 0..80 {
            let b = bodies.list.iter_mut().find(|b| b.id == id && b.live.is_some()).expect("SUV stays whole on 21% hill");
            b.live.as_mut().unwrap().jolt = 0.0;
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            let b = bodies.list.iter().find(|b| b.id == id && b.live.is_some()).expect("SUV stays whole on 21% hill");
            worst_k = worst_k.max(b.live.as_ref().unwrap().jolt);
        }
        let b = the(&bodies, id);
        assert!(worst_k < 100.0, "21% hill at 120 km/h had wall-like knock {worst_k:.1}");
        assert!(b.vel[0] > 220.0, "SUV must keep climbing the 21% hill, not stop dead (vx={:.1})", b.vel[0]);
    }

    /// #704: a race keeps its driver in. The head-on wall crash that breaks a car (above) leaves a kept car whole and
    /// marked wrecked (LIVE flag 32); a repair clears the mark, and the wear set after it is what stays spent.
    #[test]
    fn kept_car_is_spared_and_marked_wrecked() {
        let base = 2400;
        let mut bodies = Bodies::new();
        let mut runs = Vec::new();
        for dy in -4..=0 {
            for z in 3980..4130 {
                runs.push(Run { x0: 1200, x1: 1650, y: base + dy, z, kind: kind(ASPHALT, OWN) });
            }
        }
        for dy in 1..=60 {
            for z in 3980..4130 {
                runs.push(Run { x0: 1500, x1: 1520, y: base + dy, z, kind: kind(BRICK, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let id = suv_with_tough(&mut bodies, [1430, base + 4, 4045], 280.0);
        assert!(bodies.keep(id, true), "a rolling vehicle can be kept");
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.asleep = false;
            b.vel = [347.0, 0.0, 0.0];
        }
        let mut flagged = false;
        for _ in 0..40 {
            bodies.out.clear();
            bodies.advance(STEP);
            assert!(bodies.list.iter().any(|b| b.id == id && b.live.is_some()), "a kept car is never broken");
            assert!(super::tests::records(&bodies.out, BROKE).iter().all(|r| r[0] != id), "nor told broken");
            if bodies.list.iter().find(|b| b.id == id).unwrap().live.as_ref().unwrap().wrecked { flagged = true; break; }
        }
        assert!(flagged, "the blow that breaks an unkept car marks a kept one wrecked");
        let flags = |bodies: &mut Bodies| {
            bodies.list.iter_mut().find(|b| b.id == id).unwrap().asleep = false;
            bodies.out.clear();
            bodies.tell_live();
            super::tests::records(&bodies.out, LIVE).iter().flat_map(|r| r.as_chunks::<12>().0.iter().map(|c| c.to_vec()).collect::<Vec<_>>()).find(|c| c[0] == id).map(|c| c[7]).unwrap_or(0)
        };
        assert_ne!(flags(&mut bodies) & 32, 0, "LIVE tells the page it is wrecked");
        assert!(bodies.repair(id) && bodies.set_wear(id, 0.5));
        let b = the(&bodies, id);
        assert!(!b.live.as_ref().unwrap().wrecked && (b.wear - 0.5).abs() < 1e-6, "a repair clears the mark; the wear set after it stays");
        assert_eq!(flags(&mut bodies) & 32, 0, "and LIVE says so");
        assert_eq!(flags(&mut bodies) >> 28, 8, "LIVE tells the wear left spent, in fifteenths: 0.5 of 15 is 8");
        // Unkept again, the same car breaks as any other would.
        assert!(bodies.keep(id, false));
    }

    /// Guardrails for #364: vertical building walls still wreck cars when physical delta-V exceeds their limit,
    /// and a 2-cell bridge/overpass hit from below blocks the car downward instead of pulling it upward.
    #[test]
    fn vertical_wall_crash_still_wrecks_and_overpass_blocks_from_below() {
        let base = 2400;
        // 1. Vertical brick wall head-on: tough=280 at 125 km/h (347 cells/s) and tough=460 at 200 km/h (556 cells/s) both shatter.
        for &(tough, speed) in &[(280.0f32, 347.0f32), (460.0, 556.0)] {
            let mut bodies = Bodies::new();
            let mut runs = Vec::new();
            for dy in -4..=0 {
                for z in 3980..4130 {
                    runs.push(Run { x0: 1200, x1: 1650, y: base + dy, z, kind: kind(ASPHALT, OWN) });
                }
            }
            for dy in 1..=60 {
                for z in 3980..4130 {
                    runs.push(Run { x0: 1500, x1: 1520, y: base + dy, z, kind: kind(BRICK, OWN) });
                }
            }
            bodies.ground.push(Edit::Runs(runs), false, None);
            let id = suv_with_tough(&mut bodies, [1430, base + 4, 4045], tough);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.asleep = false;
                b.vel = [speed, 0.0, 0.0];
            }
            let mut broke = false;
            for _ in 0..40 {
                bodies.out.clear();
                bodies.advance(STEP);
                if !bodies.list.iter().any(|b| b.id == id && b.live.is_some()) {
                    broke = true;
                    break;
                }
            }
            assert!(broke, "head-on vertical wall hit at {speed:.0} cells/s must still wreck tough={tough}");
        }

        // 2. Overpass slab (2 cells thick) struck from underneath pushes the car back down, never up through the deck.
        let mut bodies = Bodies::new();
        let mut runs = Vec::new();
        for dy in -2..0 {
            for z in 3980..4130 {
                runs.push(Run { x0: 1350, x1: 1550, y: base + dy, z, kind: kind(ASPHALT, OWN) });
            }
        }
        // Overpass deck at y = base + 30..base + 32 (2 cells thick).
        for dy in 30..32 {
            for z in 3980..4130 {
                runs.push(Run { x0: 1350, x1: 1550, y: base + dy, z, kind: kind(ASPHALT, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let id = suv_with_tough(&mut bodies, [1420, base + 8, 4045], 460.0);
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.asleep = false;
            b.vel = [0.0, 180.0, 0.0];
        }
        let mut max_y = f32::MIN;
        for _ in 0..30 {
            bodies.out.clear();
            bodies.advance(STEP);
            if bodies.list.iter().any(|b| b.id == id) {
                max_y = max_y.max(spot(&bodies, id)[1]);
            }
        }
        assert!(
            max_y < (base + 28) as f32,
            "overpass hit from below must block downward, not pull the car through the deck (max_y={max_y:.1}, deck={})",
            base + 30
        );
    }
}

#[cfg(test)]
mod handling_307_tests {
    use super::*;
    use super::tests::*;
    use super::greenwich_shatter_tests::build_profile;
    use crate::kinds::{ASPHALT, GRASS, OWN, kind};

    /// #307 box 16a: core `rain_intensity` is the single owner of rain wetness for all vehicles — an NPC/resident
    /// car driven only with `drive()` (no page `drive_aux` wetness) gets the same wet grip reduction as a player car.
    #[test]
    fn box16_rain_intensity_applies_to_npc_cars() {
        let drift_slip = |env_rain: f32, page_wetness: Option<f32>| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            run(&mut bodies, 2.2, id, [1.0, 0.0, 0.0]);
            bodies.set_env(Some(0.0), env_rain);
            if let Some(w) = page_wetness {
                bodies.drive_aux(id, 0.0, w, 0.0);
            }
            let mut max_slip = 0.0f32;
            for _ in 0..75 {
                bodies.drive(id, 1.0, 1.0, 1.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                let b = the(&bodies, id);
                let f = turn(b.rot, FRONTS[0]);
                let flat = unit([f[0], 0.0, f[2]]);
                let right = [-flat[2], 0.0, flat[0]];
                let fwd = dot(b.vel, flat);
                let lat = dot(b.vel, right).abs();
                if fwd > 10.0 {
                    max_slip = max_slip.max(lat.atan2(fwd));
                }
            }
            max_slip.to_degrees()
        };
        let dry_npc = drift_slip(0.0, None);
        let wet_npc = drift_slip(1.0, None);
        let wet_player = drift_slip(0.0, Some(1.0));
        assert!(
            wet_npc > dry_npc + 2.0,
            "NPC car under core rain_intensity=1.0 must lose wet grip without page wetness: wet_npc={wet_npc:.2} deg vs dry_npc={dry_npc:.2} deg"
        );
        assert!(
            (wet_npc - wet_player).abs() < 0.5,
            "NPC car under core rain_intensity=1.0 must match player wet grip: wet_npc={wet_npc:.2} deg vs wet_player={wet_player:.2} deg"
        );
    }

    /// #307 box 16b: `drive()` clears `boost_ask` cleanly so boost never sticks when a caller updates driving input
    /// without a follow-up `drive_aux` boost request.
    #[test]
    fn box16_drive_clears_boost_ask() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        assert!(bodies.drive_aux(id, 1.0, f32::NAN, f32::NAN));
        assert!(the(&bodies, id).live.as_ref().unwrap().boost_ask);
        assert!(bodies.drive(id, 0.5, 0.0, 0.0, false, false));
        assert!(
            !the(&bodies, id).live.as_ref().unwrap().boost_ask,
            "drive() must clear boost_ask when called without a subsequent drive_aux boost"
        );
        for _ in 0..15 {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        let live = the(&bodies, id).live.as_ref().unwrap();
        assert!(!live.boost_on && live.boost_fuel >= 0.99, "cleared boost must not burn fuel: on={}, fuel={:.3}", live.boost_on, live.boost_fuel);
    }

    /// #307 box 17a: hill gravity pull is not artificially capped at 15% — a steep 28% San Francisco grade pulls
    /// significantly harder than a 15% grade without double-counting vertical gravity.
    #[test]
    fn box17_steep_sf_grade_above_15_percent_not_capped() {
        let base = 2400;
        let slope_accel_x = |grade: f32| {
            let mut bodies = Bodies::new();
            build_profile(&mut bodies, base, 1200, 1800, -10, 220, |x| {
                (((x - 1200) as f32 * grade).round() as i32).max(0)
            });
            let y0 = base + (250.0 * grade).round() as i32 + 6;
            let id = fleet(&mut bodies, "prius", [1450, y0, 4050]);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0; 3];
                b.spin = [0.0; 3];
                b.live.as_mut().unwrap().grip = 0.0;
            }
            for _ in 0..30 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
            }
            -the(&bodies, id).vel[0] / (30.0 * STEP)
        };
        let a15 = slope_accel_x(0.15);
        let a28 = slope_accel_x(0.28);
        eprintln!("box17 steep grade accel: 15%={a15:.2} cells/s^2, 28%={a28:.2} cells/s^2");
        assert!(
            a15 > 11.0 && a28 > 21.0 && a28 > a15 * 1.45,
            "28% SF hill pull must not be capped at 15%: a15={a15:.2} cells/s^2, a28={a28:.2} cells/s^2"
        );
    }

    /// #307 box 17b: 3D road-plane gravity pull acts laterally on cross-slopes (not heading-only).
    #[test]
    fn box17_cross_slope_pulls_laterally_downhill() {
        let base = 2400;
        let mut bodies = Bodies::new();
        let mut runs = Vec::new();
        for z in 4000..4180 {
            let top = base + ((z - 4000) as f32 * 0.25).round() as i32;
            for y in (top - 3)..=top {
                runs.push(Run { x0: 1350, x1: 1650, y, z, kind: kind(ASPHALT, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let y0 = base + (90.0f32 * 0.25).round() as i32 + 6;
        let id = fleet(&mut bodies, "prius", [1450, y0, 4082]);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        let z_before = spot(&bodies, id)[2];
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
            b.vel = [0.0; 3];
            b.spin = [0.0; 3];
            b.live.as_mut().unwrap().grip = 0.10;
        }
        for _ in 0..48 {
            bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let b = the(&bodies, id);
        let dz = spot(&bodies, id)[2] - z_before;
        eprintln!("box17 25% cross-slope: vz={:.2} cells/s, dz={dz:.2} cells", b.vel[2]);
        assert!(
            b.vel[2] < -2.5 && dz < -0.5,
            "25% cross-slope must pull a low-grip car downhill laterally (-z): vz={:.2} cells/s, dz={dz:.2} cells",
            b.vel[2]
        );
    }

    /// #307 box 18a: live `Ground` sampling reflects edited surface materials (e.g. a placed GRASS patch over a town
    /// ASPHALT street) instead of reading unedited `city::top`.
    #[test]
    fn box18_edited_ground_reflects_live_material() {
        let mut bodies = Bodies::new();
        let s = street();
        let mut runs = Vec::new();
        for z in (s[2] - 20)..(s[2] + 40) {
            for x in (s[0] - 20)..(s[0] + 80) {
                let g = city::ground(x, z);
                for y in (g - 1)..=(g + 1) {
                    runs.push(Run { x0: x, x1: x + 1, y, z, kind: kind(GRASS, OWN) });
                }
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let id = car(&mut bodies, [s[0], s[1] + 2, s[2]]);
        run(&mut bodies, 0.6, id, [0.0; 3]);
        let sb = the(&bodies, id).live.as_ref().unwrap().surf_base;
        assert!(
            (sb - 0.64).abs() < 0.02,
            "car on edited GRASS patch over asphalt street must read edited grass grip (~0.64), got surf_base={sb:.3}"
        );
    }

    /// #307 box 18b: split-mu (left wheels on ASPHALT, right wheels on GRASS) produces distinct per-wheel grip and
    /// intermediate braking deceleration between uniform grass and uniform asphalt.
    #[test]
    fn box18_split_mu_gives_distinct_per_wheel_grip() {
        let brake_on = |mode: u8| {
            let mut bodies = Bodies::new();
            let mut runs = Vec::new();
            for y in 2398..2400 {
                for z in 3980..4150 {
                    let k = match mode {
                        0 => kind(ASPHALT, OWN),
                        1 => if z >= 4064 { kind(GRASS, OWN) } else { kind(ASPHALT, OWN) },
                        _ => kind(GRASS, OWN),
                    };
                    runs.push(Run { x0: 600, x1: 2000, y, z, kind: k });
                }
            }
            bodies.ground.push(Edit::Runs(runs), false, None);
            // Prius width is 18 cells; low z = 4054 puts COM at z = 4063 (in asphalt), left wheels on asphalt (< 4064), right on grass (>= 4064).
            let id = fleet(&mut bodies, "prius", [760, 2403, 4054]);
            {
                let live = bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap();
                live.grip = 0.65;
            }
            run(&mut bodies, 1.0, id, [0.0; 3]);
            let live = the(&bodies, id).live.as_ref().unwrap();
            let sb = live.surf_base;
            let foot_surfs: Vec<f32> = live.feet.iter().map(|f| f.surf).collect();
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [180.0, 0.0, 0.0];
                b.spin = [0.0; 3];
            }
            run(&mut bodies, 0.3, id, [-1.0, 0.0, 0.0]);
            let decel = (180.0 - the(&bodies, id).vel[0]) / 0.3;
            (decel, sb, foot_surfs)
        };
        let (decel_asphalt, sb_asphalt, _) = brake_on(0);
        let (decel_split, sb_split, split_surfs) = brake_on(1);
        let (decel_grass, sb_grass, _) = brake_on(2);
        assert!(
            (sb_asphalt - 1.0).abs() < 0.02 && (sb_split - 0.82).abs() < 0.03 && (sb_grass - 0.64).abs() < 0.02,
            "split-mu mean base grip must sit midway between asphalt and grass: asphalt={sb_asphalt:.3}, split={sb_split:.3}, grass={sb_grass:.3}"
        );
        let (min_w, max_w) = split_surfs.iter().copied().fold((f32::MAX, f32::MIN), |(lo, hi), s| (lo.min(s), hi.max(s)));
        assert!(
            (min_w - 0.64).abs() < 0.02 && (max_w - 1.0).abs() < 0.02,
            "split-mu must give distinct per-wheel grip (left asphalt 1.0 vs right grass 0.64): foot_surfs={split_surfs:?}"
        );
        assert!(
            decel_split < decel_asphalt - 5.0 && decel_split > decel_grass + 5.0,
            "split-mu braking deceleration must sit between grass and asphalt: grass={decel_grass:.2}, split={decel_split:.2}, asphalt={decel_asphalt:.2}"
        );
    }

    /// #307 box 18c: wet grip decreases meaningfully at highway speed vs low speed (hydroplaning), and rain still
    /// reduces grip when an explicit `surface_grip` override is active.
    #[test]
    fn box18_wet_grip_drops_with_speed_and_applies_to_override() {
        let brake_decel = |start_speed: f32, env_rain: f32, grip_override: f32| {
            let mut bodies = Bodies::new();
            bodies.set_env(Some(0.0), env_rain);
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            {
                let live = bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap();
                live.grip = 0.65;
            }
            run(&mut bodies, 1.0, id, [0.0; 3]);
            if grip_override > 0.0 {
                bodies.drive_aux(id, 0.0, f32::NAN, grip_override);
            }
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [start_speed, 0.0, 0.0];
            }
            run(&mut bodies, 0.15, id, [-1.0, 0.0, 0.0]);
            (start_speed - the(&bodies, id).vel[0]) / 0.15
        };
        let decel_slow_wet = brake_decel(60.0, 1.0, 0.0);
        let decel_fast_wet = brake_decel(340.0, 1.0, 0.0);
        eprintln!("box18 wet speed decel: 60 cells/s={decel_slow_wet:.2}, 340 cells/s={decel_fast_wet:.2}");
        assert!(
            decel_fast_wet < decel_slow_wet * 0.80,
            "wet braking deceleration must drop at highway speed due to hydroplaning: slow={decel_slow_wet:.2}, fast={decel_fast_wet:.2} cells/s^2"
        );
        let decel_ovr_dry = brake_decel(220.0, 0.0, 1.0);
        let decel_ovr_wet = brake_decel(220.0, 1.0, 1.0);
        eprintln!("box18 override rain decel: dry={decel_ovr_dry:.2}, wet={decel_ovr_wet:.2}");
        assert!(
            decel_ovr_wet < decel_ovr_dry * 0.80,
            "rain must still reduce grip when a surface_grip override is active: dry={decel_ovr_dry:.2}, wet={decel_ovr_wet:.2} cells/s^2"
        );
    }

    /// #307 review fix 1: 12 cars spanning 12 edited sectors at phone-tier `keep_limit = 8` must not thrash
    /// 512 KB `Ground::kept` sectors during per-wheel surface sampling.
    #[test]
    fn box18_edited_sectors_phone_tier_no_kept_thrash() {
        let mut bodies = Bodies::new();
        bodies.ground.set_keep_limit(8);
        let mut runs = Vec::new();
        for y in 2398..2400 {
            for z in 4020..4100 {
                runs.push(Run { x0: 0, x1: 820, y, z, kind: kind(ASPHALT, OWN) });
            }
        }
        bodies.ground.push(Edit::Runs(runs), false, None);
        let mut ids = Vec::new();
        for i in 0..12i32 {
            let id = fleet(&mut bodies, "prius", [8 + i * 64, 2403, 4050]);
            ids.push(id);
        }
        // Settle wheels onto the edited road and warm `Sector::Bits`.
        for _ in 0..30 {
            for &id in &ids {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            }
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let fills_before = bodies.ground.fills;
        let t0 = std::time::Instant::now();
        for _ in 0..20 {
            for &id in &ids {
                bodies.drive(id, 0.5, 0.0, 0.0, false, false);
            }
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let ms_per_step = t0.elapsed().as_secs_f64() * 1e3 / 20.0;
        let delta_fills = bodies.ground.fills - fills_before;
        let kept_cells = bodies.ground.kept_cells_count();
        eprintln!("box18 12-car phone tier: delta_fills={delta_fills}, kept_cells={kept_cells}, {ms_per_step:.3} ms/step");
        assert!(
            delta_fills <= 12,
            "12 cars across 12 edited sectors at keep_limit=8 must not thrash sector fills: delta_fills={delta_fills}"
        );
        assert_eq!(kept_cells, 0, "per-wheel surface reads must not allocate 512 KB Ground::kept sectors");
        #[cfg(not(debug_assertions))]
        assert!(
            ms_per_step < 0.5,
            "12 cars across 12 edited sectors must stay < 0.5 ms/step in release: got {ms_per_step:.3} ms/step"
        );
    }

    /// #307 review fix 2: diagonal 2-wheel grounding (FL+RR) on a straight 30% grade (zero cross-slope) must not
    /// fabricate a phantom cross-slope that pulls a Prius sideways or rolls a scooter.
    #[test]
    fn box17_diagonal_two_wheel_grounding_no_phantom_cross_slope() {
        let base = 2400;
        let grade = 0.30f32;
        // Part A: Prius on straight 30% grade with only FL (idx 2) + RR (idx 1) grounded.
        {
            let mut bodies = Bodies::new();
            build_profile(&mut bodies, base, 1200, 1800, -10, 220, |x| {
                (((x - 1200) as f32 * grade).round() as i32).max(0)
            });
            let y0 = base + (250.0 * grade).round() as i32 + 6;
            let id = fleet(&mut bodies, "prius", [1450, y0, 4050]);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0; 3];
                b.spin = [0.0; 3];
                let live = b.live.as_mut().unwrap();
                live.grip = 0.0;
                // Detach RL (0) and FR (3), leaving diagonal FL (2) + RR (1).
                live.detached_wheels = (1 << 0) | (1 << 3);
                live.feet[0].road = f32::NAN;
                live.feet[3].road = f32::NAN;
            }
            bodies.drive(id, 0.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            let dv_z = the(&bodies, id).vel[2];
            eprintln!("box17 diagonal FL+RR Prius on straight 30% grade: dv_z={dv_z:.4} cells/step");
            assert!(
                dv_z.abs() < 0.01,
                "diagonal 2-wheel grounding on straight 30% grade must not pull Prius sideways: dv_z={dv_z:.4}"
            );
        }
        // Part B: 4-wheel upright vehicle on straight 30% grade with only FL (idx 2) + RR (idx 1) grounded stays upright
        // without rolling from a phantom cross-slope.
        {
            let mut bodies = Bodies::new();
            build_profile(&mut bodies, base, 1200, 1800, -10, 220, |x| {
                (((x - 1200) as f32 * grade).round() as i32).max(0)
            });
            let y0 = base + (250.0 * grade).round() as i32 + 6;
            let id = fleet(&mut bodies, "prius", [1450, y0, 4050]);
            bodies.list.iter_mut().find(|b| b.id == id).unwrap().live.as_mut().unwrap().upright = 16.0;
            run(&mut bodies, 1.5, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0; 3];
                b.spin = [0.0; 3];
                let live = b.live.as_mut().unwrap();
                live.detached_wheels = (1 << 0) | (1 << 3);
                live.feet[0].road = f32::NAN;
                live.feet[3].road = f32::NAN;
            }
            let mut max_up_z = 0.0f32;
            for _ in 0..30 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let up = turn(the(&bodies, id).rot, [0.0, 1.0, 0.0]);
                max_up_z = max_up_z.max(up[2].abs());
            }
            eprintln!("box17 diagonal FL+RR upright 4-wheel on straight 30% grade: max |up[2]|={max_up_z:.4}");
            assert!(
                max_up_z < 0.05,
                "diagonal 2-wheel grounding on straight 30% grade must not roll upright vehicle: max |up[2]|={max_up_z:.4}"
            );
        }
    }

    /// #307 review fix 3: `j_offroad` must gate on dry base grip (`w_base < 0.72`), never wet paved `w.surf < 0.72` —
    /// coasting across 165..170 cells/s in rain=1.0 is smooth and wet flat asphalt top speed stays within 2% of dry.
    #[test]
    fn box18_wet_paved_asphalt_no_offroad_cliff_and_keeps_top_speed() {
        // Part A: smooth monotonic deceleration across 170 -> 165 cells/s in rain = 1.0.
        {
            let mut bodies = Bodies::new();
            bodies.set_env(Some(0.0), 1.0);
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [174.0, 0.0, 0.0];
                b.spin = [0.0; 3];
            }
            let mut prev_v = 174.0f32;
            let mut prev_decel: Option<f32> = None;
            let mut max_jump = 0.0f32;
            let mut crossed = false;
            for _ in 0..120 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let v = the(&bodies, id).vel[0];
                let decel = (prev_v - v) / STEP;
                if v <= 171.0 && prev_v >= 162.0 {
                    crossed = true;
                    if let Some(pd) = prev_decel {
                        max_jump = max_jump.max((decel - pd).abs());
                    }
                    prev_decel = Some(decel);
                }
                prev_v = v;
                if v < 160.0 {
                    break;
                }
            }
            eprintln!("box18 rain coast 171->162 cells/s max step decel jump={max_jump:.3} cells/s^2");
            assert!(crossed, "must cross 171..162 cells/s window");
            assert!(
                max_jump < 0.5,
                "wet paved asphalt coasting must not hit a discontinuous j_offroad cliff near 167 cells/s: max_jump={max_jump:.3} cells/s^2"
            );
        }
        // Part B: flat paved asphalt top speed in rain=1.0 stays within 2% of dry.
        let top_at = |rain: f32| {
            let mut bodies = Bodies::new();
            bodies.set_env(Some(0.0), rain);
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            run(&mut bodies, 14.0, id, [1.0, 0.0, 0.0]);
            the(&bodies, id).vel[0]
        };
        let dry_top = top_at(0.0);
        let wet_top = top_at(1.0);
        eprintln!("box18 flat asphalt top speed: dry={dry_top:.2}, wet={wet_top:.2} cells/s");
        assert!(
            wet_top >= dry_top * 0.98,
            "wet flat paved asphalt top speed must stay within 2% of dry: dry={dry_top:.2}, wet={wet_top:.2}"
        );
    }

    /// #307 review fix 4: Prius climbing unedited procedural town main street (`x = 3050..3250, z = 4069`) must keep
    /// `foot.surf == 1.0` across 1-cell street risers and allocate 0 `Ground::kept` sectors.
    #[test]
    fn box18_unedited_town_street_riser_keeps_asphalt_grip_and_zero_kept() {
        let mut bodies = Bodies::new();
        let id = fleet(&mut bodies, "prius", [3050, city::ground(3072, 4069) + 4, 4060]);
        let mut min_surf = 1.0f32;
        for step in 0..460 {
            let go = if step < 40 { 0.0 } else { 0.8 };
            bodies.drive(id, go, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            let live = the(&bodies, id).live.as_ref().unwrap();
            for f in &live.feet {
                if f.road.is_finite() {
                    min_surf = min_surf.min(f.surf);
                }
            }
        }
        let end_x = spot(&bodies, id)[0];
        let kept = bodies.ground.kept_count();
        eprintln!("box18 unedited town hill climb: end_x={end_x:.1}, min_surf={min_surf:.4}, kept={kept}");
        assert!(end_x > 3200.0, "Prius must climb past x=3200 on town main street: end_x={end_x:.1}");
        assert!(
            (min_surf - 1.0).abs() < 1e-4,
            "unedited town street 1-cell risers must keep foot.surf == 1.0 (not drop to EARTH 0.64): min_surf={min_surf:.4}"
        );
        assert_eq!(kept, 0, "unedited town street climb must allocate 0 Ground::kept sectors: kept={kept}");
    }

    /// #307 review fix 5: a one-time `drive_aux` wetness override must clear on `place()`, on `HOLD` expiry (> 1.0 s),
    /// and when `drive_aux` is called with `wetness = NaN` ("follow core `rain_intensity`").
    #[test]
    fn box16_drive_aux_wetness_override_clears_on_place_hold_and_nan() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        bodies.set_env(Some(0.0), 0.0);
        run(&mut bodies, 1.0, id, [0.0; 3]);

        // Path 1: cleared by place().
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        assert!(bodies.drive_aux(id, 0.0, 1.0, f32::NAN));
        bodies.advance(STEP);
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().wetness, 1.0);
        assert!(the(&bodies, id).live.as_ref().unwrap().feet.iter().all(|f| !f.road.is_finite() || f.surf < 0.9));
        let p = spot(&bodies, id);
        assert!(bodies.place(id, p, [0.0, 0.0, 0.0, 1.0]));
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().wetness, 0.0, "place() must clear wetness override");
        for _ in 0..10 {
            bodies.out.clear();
            bodies.advance(STEP);
        }
        assert!(
            the(&bodies, id).live.as_ref().unwrap().feet.iter().all(|f| !f.road.is_finite() || (f.surf - 1.0).abs() < 1e-4),
            "grounded feet must return to dry grip 1.0 after place()"
        );

        // Path 2: cleared after 1.5 s > HOLD without drive().
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        assert!(bodies.drive_aux(id, 0.0, 1.0, f32::NAN));
        bodies.advance(STEP);
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().wetness, 1.0);
        for _ in 0..90 {
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
        }
        assert_eq!(
            the(&bodies, id).live.as_ref().unwrap().wetness,
            0.0,
            "1.5 s > HOLD without drive() must clear wetness override"
        );
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
        }
        bodies.advance(STEP);
        assert!(
            the(&bodies, id).live.as_ref().unwrap().feet.iter().all(|f| !f.road.is_finite() || (f.surf - 1.0).abs() < 1e-4),
            "grounded feet must return to dry grip 1.0 after HOLD expiry"
        );

        // Path 3: cleared by drive_aux(id, 0.0, NaN, NaN).
        bodies.drive(id, 0.0, 0.0, 0.0, false, false);
        assert!(bodies.drive_aux(id, 0.0, 1.0, f32::NAN));
        bodies.advance(STEP);
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().wetness, 1.0);
        assert!(bodies.drive_aux(id, 0.0, f32::NAN, f32::NAN));
        assert_eq!(
            the(&bodies, id).live.as_ref().unwrap().wetness,
            0.0,
            "drive_aux with wetness=NaN must clear override to follow core rain_intensity"
        );
        bodies.advance(STEP);
        assert!(
            the(&bodies, id).live.as_ref().unwrap().feet.iter().all(|f| !f.road.is_finite() || (f.surf - 1.0).abs() < 1e-4),
            "grounded feet must return to dry grip 1.0 after drive_aux(NaN)"
        );
    }

    #[test]
    fn box18_exposed_crater_floor_at_g_minus_1_reads_earth_not_asphalt() {
        let mut ground = Ground::new();
        // Find a procedural asphalt street column where `city::top` is ASPHALT.
        let (sx, sz) = (-400..=400)
            .step_by(4)
            .find_map(|x| {
                (-400..=400).step_by(4).find_map(|z| {
                    (material(crate::city::top(x, z)) == ASPHALT).then_some((x, z))
                })
            })
            .expect("procedural town should contain an asphalt street");
        let g = crate::city::ground(sx, sz);

        // Unedited column: `y = g` and its intact 1-cell riser face `y = g - 1` both read ASPHALT.
        assert_eq!(material(ground.live_kind_no_alloc(sx, g, sz)), ASPHALT);
        assert_eq!(material(ground.live_kind_no_alloc(sx, g - 1, sz)), ASPHALT);

        // Clear a 1-cell-deep patch at `y = g` (exposing `y = g - 1`, without touching `y = g - 1`).
        ground.push(
            Edit::Runs((-1..=1).map(|dz| crate::scratch::Run { x0: sx - 1, x1: sx + 2, y: g, z: sz + dz, kind: 0 }).collect()),
            true,
            None,
        );
        let cold_patch = material(ground.live_kind_no_alloc(sx, g - 1, sz));
        assert_eq!(cold_patch, EARTH, "exposed floor at y = g - 1 after clearing y = g must read EARTH when cold");
        let warm_patch = material(ground.kind(sx, g - 1, sz));
        assert_eq!(warm_patch, EARTH, "Ground::kind at exposed y = g - 1 must be EARTH");
        let kept_patch = material(ground.live_kind_no_alloc(sx, g - 1, sz));
        assert_eq!(kept_patch, cold_patch, "live_kind_no_alloc must agree across warm kept and cold scan");

        // Also check a blast whose AABB covers `y = g - 1` when `kept` is cold (evicted):
        // every cell in `(sx-4..=sx+4, g-1, sz)` must match `Ground::kind`, including both blown-out (0) and
        // intact crater-floor (`EARTH`) cells.
        let mut ground2 = Ground::new();
        ground2.push(Edit::Ball { centre: [sx, g + 2, sz], radius: 3, kind: 0 }, true, None);
        assert!(ground2.kept.is_empty());
        let mut saw_earth = false;
        let mut saw_air = false;
        for dx in -6..=6 {
            let cold = material(ground2.live_kind_no_alloc(sx + dx, g - 1, sz));
            assert!(ground2.kept.is_empty(), "live_kind_no_alloc must not populate kept");
            let mut ground_ref = Ground::new();
            ground_ref.push(Edit::Ball { centre: [sx, g + 2, sz], radius: 3, kind: 0 }, true, None);
            let warm = material(ground_ref.kind(sx + dx, g - 1, sz));
            assert_eq!(cold, warm, "cold blast crater at dx={dx}, y=g-1 must match Ground::kind");
            if cold == EARTH { saw_earth = true; }
            if cold == 0 { saw_air = true; }
        }
        assert!(saw_earth && saw_air, "blast profile across y = g - 1 should exercise both blown-out air and intact EARTH floor");
    }

    #[test]
    fn box18_bay_pack_drop_invalidates_foot_surface_cache() {
        struct BayReset;
        impl Drop for BayReset {
            fn drop(&mut self) {
                crate::bay::clear();
            }
        }
        let _reset = BayReset;
        crate::bay::clear();

        let load_flat_pack = |gstep: i32, gw: i32, tstep: i32, tw: i32, cls: u8| {
            let wide = (gw - 1) * gstep;
            let mut bytes = Vec::new();
            for w in [0x3159_4142i32, 0, 0, wide, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 0] {
                bytes.extend(w.to_le_bytes());
            }
            for _ in 0..(gw * gw) {
                bytes.extend(20i16.to_le_bytes());
            }
            for _ in 0..(tw * tw) {
                bytes.extend(20i16.to_le_bytes());
            }
            bytes.extend(vec![cls; (tw * tw) as usize]);
            bytes.extend(vec![0u8; (tw * tw) as usize]);
            let ptr = crate::bay::room(bytes.len());
            // SAFETY: `bay::room(bytes.len())` returns a writable slice of `bytes.len()` bytes in thread-local `ROOM`.
            unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()); }
            assert!(crate::bay::load() > 0, "synthetic Bay pack should load");
        };

        // Load a coarse GRASS pack (`cls = 2`) and a fine ROAD pack (`cls = 0`) covering `(0..=160, 0..=160)` at `y = 20`.
        load_flat_pack(40, 5, 10, 17, 2);
        load_flat_pack(10, 17, 5, 33, 0);

        let mut bodies = Bodies::new();
        let id = fleet(&mut bodies, "prius", [80, 22, 80]);
        for _ in 0..30 {
            bodies.out.clear();
            bodies.advance(STEP);
        }
        let asphalt_surf: Vec<f32> = the(&bodies, id).live.as_ref().unwrap().feet.iter().filter(|f| f.road.is_finite()).map(|f| f.surf).collect();
        assert!(!asphalt_surf.is_empty() && asphalt_surf.iter().all(|&s| (s - 1.0).abs() < 1e-3),
            "fine ROAD Bay pack should yield asphalt grip 1.0, got {asphalt_surf:?}");

        // Drop the fine ROAD pack so the underlying coarse GRASS pack answers without changing `ground.edit_gen` or `bay::on()`.
        let edit_gen_before = bodies.ground.edit_gen;
        assert_eq!(crate::bay::drop(0, 0, 10), 1);
        assert_eq!(bodies.ground.edit_gen, edit_gen_before);
        assert!(crate::bay::on());
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.rouse();
        }
        bodies.advance(STEP);
        let grass_surf: Vec<f32> = the(&bodies, id).live.as_ref().unwrap().feet.iter().filter(|f| f.road.is_finite()).map(|f| f.surf).collect();
        assert!(!grass_surf.is_empty() && grass_surf.iter().all(|&s| (s - 0.64).abs() < 1e-3),
            "dropping fine ROAD Bay pack must invalidate per-foot surface cache to coarse GRASS 0.64, got {grass_surf:?}");
    }

    /// #307 PR #559 Finding 1: a rear-heavy 2-foot upright two-wheeler (`xFrac = 0.40..0.45`, as with a rear cargo
    /// rack or lighter front paint) must settle to static pitch/weight equilibrium (`press_r * b ≈ press_f * a`)
    /// instead of fighting upright pitch-lock, and must hold clean full-lock turns with zero backwards spinout,
    /// as well as surviving hard braking and a steep 25% SF hill without endo or wheelie-over.
    #[test]
    fn rear_heavy_two_wheeler_reaches_pitch_equilibrium_and_corners_without_spinout() {
        let spawn_rear_heavy_scooter = |bodies: &mut Bodies, low: [i32; 3]| {
            let size = [14usize, 13, 7];
            let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
            for y in 0..1 {
                for z in 0..size[2] {
                    for x in 0..size[0] {
                        cells[x + size[0] * (z + size[2] * y)] = 0;
                    }
                }
            }
            // Add solid rear cargo mass behind the rear axle to pull COM rearward to xFrac ~ 0.41.
            for y in 2..8 {
                for z in 1..6 {
                    for x in 0..4 {
                        cells[x + size[0] * (z + size[2] * y)] = kind(crate::kinds::STEEL, OWN);
                    }
                }
            }
            let id = bodies.spawn(cells, size, low, false);
            let cz = size[2] as f32 * 0.5;
            let numbers = vec![
                0.0, 0.88, 72.0, 165.0, 0.68, 0.0, 0.0, 16.0, 0.0, 0.0, 320.0,
                2.8, 2.2, cz, 4.5, 0.0, 1.0,
                11.2, 2.2, cz, 4.5, 1.0, 0.0,
            ];
            assert!(bodies.motor(id, &numbers));
            id
        };

        // Part A: static weight equilibrium `press_r * b ≈ press_f * a` + clean full-lock turn at ~80% top.
        let mut bodies = Bodies::new();
        let low = skidpad(&mut bodies);
        let id = spawn_rear_heavy_scooter(&mut bodies, low);
        let (x_frac, b_lever, a_lever) = {
            let b = the(&bodies, id);
            let live = b.live.as_ref().unwrap();
            let xr = live.feet[0].at[0];
            let xf = live.feet[1].at[0];
            let b_lev = b.com[0] - xr;
            let a_lev = xf - b.com[0];
            (b_lev / (xf - xr), b_lev, a_lev)
        };
        assert!(
            (0.38..=0.45).contains(&x_frac),
            "fixture COM xFrac must lie in 0.38..=0.45 (got {x_frac:.3})"
        );
        run(&mut bodies, 1.5, id, [0.0; 3]);
        {
            let b = the(&bodies, id);
            let live = b.live.as_ref().unwrap();
            let mass = 1.0 / b.inv_mass;
            let weight = mass * G * live.fall.max(0.05);
            let spring_force = |f: &Foot| {
                let k_s = weight / (2.0 * SAG * f.reach);
                let more = (f.pressed - SAG * f.reach).max(0.0);
                let stop = k_s * more * more / (STOP * f.reach);
                (k_s * f.pressed + stop).clamp(0.0, weight * 2.0)
            };
            let press_r = spring_force(&live.feet[0]);
            let press_f = spring_force(&live.feet[1]);
            let moment_r = press_r * b_lever;
            let moment_f = press_f * a_lever;
            let rel_err = (moment_r - moment_f).abs() / moment_r.max(moment_f).max(1e-3);
            eprintln!(
                "rear-heavy scooter (xFrac={x_frac:.3}): press_r={press_r:.1}, press_f={press_f:.1}, press_r*b={moment_r:.1} vs press_f*a={moment_f:.1} (err={:.2}%)",
                rel_err * 100.0
            );
            assert!(
                rel_err < 0.05 && press_r > press_f * 1.15,
                "grounded 2-wheeler must settle to static weight equilibrium press_r*b ≈ press_f*a: err={:.2}%, press_r={press_r:.1}, press_f={press_f:.1}",
                rel_err * 100.0
            );
        }

        // Accelerate to ~80% top, then hold full-lock turn for 3.0 s.
        for _ in 0..180 {
            bodies.drive(id, 0.85, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            if the(&bodies, id).vel[0] >= 132.0 { break; }
        }
        let mut min_rolls = f32::MAX;
        let mut max_yaw_rate = 0.0f32;
        let mut min_up_y = 1.0f32;
        let mut min_on = 99u32;
        let mut yaw_flips = 0usize;
        let mut prev_sign = 0.0f32;
        for _ in 0..180 {
            bodies.drive(id, 0.8, 1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let b = the(&bodies, id);
            let live = b.live.as_ref().unwrap();
            let f = turn(b.rot, FRONTS[0]);
            let flat = unit([f[0], 0.0, f[2]]);
            let rolls = dot(b.vel, flat);
            let up_y = turn(b.rot, [0.0, 1.0, 0.0])[1];
            min_rolls = min_rolls.min(rolls);
            max_yaw_rate = max_yaw_rate.max(b.spin[1].abs());
            min_up_y = min_up_y.min(up_y);
            min_on = min_on.min(live.on);
            if b.spin[1].abs() > 0.15 {
                let sg = b.spin[1].signum();
                if prev_sign != 0.0 && sg != prev_sign { yaw_flips += 1; }
                prev_sign = sg;
            }
        }
        eprintln!(
            "rear-heavy scooter full-lock 3s: min_rolls={min_rolls:.1}, max_yaw={max_yaw_rate:.2} rad/s ({:.0} deg/s), min_up_y={min_up_y:.3}, min_on={min_on}, flips={yaw_flips}",
            max_yaw_rate.to_degrees()
        );
        assert!(min_rolls > 30.0, "must never spin out backwards: min_rolls={min_rolls:.1}");
        assert!(max_yaw_rate < 4.5, "yaw rate must stay bounded (no 450-575 deg/s spinout): max={max_yaw_rate:.2} rad/s");
        assert_eq!(yaw_flips, 0, "must have zero yaw sign flips");
        assert!(min_up_y > 0.85 && min_on == 2, "must stay upright & grounded: min_up_y={min_up_y:.3}, min_on={min_on}");

        // Part B: hard braking from top speed & steep 25% hill climb stay upright (no endo / wheelie-over).
        let mut bodies_hill = Bodies::new();
        let base = 2400;
        build_profile(&mut bodies_hill, base, 1000, 1600, -10, 220, |x| {
            if x <= 1200 { 0 } else { (((x - 1200) as f32 * 0.25).round() as i32).min(75) }
        });
        let hid = spawn_rear_heavy_scooter(&mut bodies_hill, [1080, base + 3, 4050]);
        run(&mut bodies_hill, 0.8, hid, [0.0; 3]);
        let mut hill_min_up = 1.0f32;
        for _ in 0..360 {
            bodies_hill.drive(hid, 1.0, 0.0, 0.0, false, false);
            bodies_hill.out.clear();
            bodies_hill.advance(1.0 / 60.0);
            hill_min_up = hill_min_up.min(turn(the(&bodies_hill, hid).rot, [0.0, 1.0, 0.0])[1]);
        }
        let hill_x = spot(&bodies_hill, hid)[0];
        assert!(hill_x > 1400.0 && hill_min_up > 0.80, "rear-heavy scooter must climb 25% hill cleanly without wheelie-over: x={hill_x:.1}, min_up_y={hill_min_up:.3}");

        // Hard braking from speed on flat.
        for _ in 0..180 {
            bodies.drive(id, -1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(1.0 / 60.0);
            let up_y = turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1];
            assert!(up_y > 0.85, "hard braking must not endo two-wheeler: up_y={up_y:.3}");
        }
    }

    /// #307 PR #559 Finding 3: `lateral_effective_mass` must be continuous across `share * row_sum = 1.85`
    /// (zero step discontinuity), untouched below 1.85 for cars, and strictly guarantee Jacobi convergence
    /// (`lat_mass * row_sum < 2.0` everywhere, `<= 1.0` for upright two-wheelers).
    #[test]
    fn lateral_effective_mass_is_continuous_across_gershgorin_threshold() {
        let share = 100.0f32;
        let mut prev_car = lateral_effective_mass(share, 0.5 / share, 0.0);
        let mut prev_upright = lateral_effective_mass(share, 0.5 / share, 16.0);
        let mut max_jump_car = 0.0f32;
        let mut max_jump_upright = 0.0f32;
        for step in 1..=700 {
            let ratio = 0.5 + step as f32 * 0.005;
            let row_sum = ratio / share;
            let m_car = lateral_effective_mass(share, row_sum, 0.0);
            let m_up = lateral_effective_mass(share, row_sum, 16.0);
            if ratio <= 1.85 {
                assert!((m_car - share).abs() < 1e-5, "cars below 1.85 must stay at share: ratio={ratio}, m={m_car}");
            }
            assert!(m_car * row_sum <= 1.85 + 1e-5, "car Jacobi spectral bound must stay <= 1.85 < 2.0: {}", m_car * row_sum);
            assert!(m_up * row_sum <= 1.0 + 1e-5, "upright Jacobi bound must stay <= 1.0: {}", m_up * row_sum);
            max_jump_car = max_jump_car.max((m_car - prev_car).abs() / share);
            max_jump_upright = max_jump_upright.max((m_up - prev_upright).abs() / share);
            prev_car = m_car;
            prev_upright = m_up;
        }
        assert!(max_jump_car < 0.01, "car lat_mass must be continuous across 1.85 (no 46% cliff): max_step_jump={:.4}", max_jump_car);
        assert!(max_jump_upright < 0.01, "upright lat_mass must be continuous: max_step_jump={:.4}", max_jump_upright);
    }

    /// #307 box 13: combined-slip friction ellipse caps `(J_long / long_cap)^2 + (J_lat / lat_cap)^2 <= 1.0` on every
    /// wheel every step, and slamming full brakes mid-corner visibly trades lateral grip for braking (widening
    /// instantaneous turn radius vs coasting-while-cornering).
    #[test]
    fn box13_friction_circle_caps_combined_grip_and_trail_braking_widens_turn() {
        // Part A: combined-slip ellipse invariant holds across braking+turning, WOT+turning, and handbrake drift.
        for &(go, turn_in, hb) in &[(-1.0f32, 1.0f32, 0.0f32), (1.0, 1.0, 0.0), (1.0, 1.0, 1.0)] {
            let mut bodies = Bodies::new();
            let low = skidpad(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [210.0, 0.0, 0.0];
                b.spin = [0.0; 3];
            }
            let mut peak_ellipse = 0.0f32;
            for _ in 0..90 {
                bodies.drive(id, go, turn_in, hb, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let e = the(&bodies, id).live.as_ref().unwrap().last_max_ellipse;
                assert!(
                    e <= 1.0 + 1e-4,
                    "combined-slip ellipse exceeded 1.0 (go={go}, turn={turn_in}, hb={hb}): {e:.5}"
                );
                peak_ellipse = peak_ellipse.max(e);
            }
            assert!(
                peak_ellipse >= 0.98,
                "maneuver (go={go}, turn={turn_in}, hb={hb}) must actually saturate the friction ellipse: peak={peak_ellipse:.4}"
            );
        }

        // Part B: slamming full brakes mid-corner trades cornering grip for braking, reducing lateral g and
        // widening instantaneous turn radius (v^2 / a_lat) compared to coasting into the same corner.
        let corner_entry = |go: f32| {
            let mut bodies = Bodies::new();
            let low = skidpad(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [220.0, 0.0, 0.0];
                b.spin = [0.0; 3];
                b.live.as_mut().unwrap().steer_now = 1.0;
            }
            let mut lat_g_sum = 0.0f32;
            let mut radius_sum = 0.0f32;
            let mut samples = 0usize;
            for step in 0..48 {
                let v_before = the(&bodies, id).vel;
                bodies.drive(id, go, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                if (12..36).contains(&step) {
                    let b = the(&bodies, id);
                    let v = (b.vel[0] * b.vel[0] + b.vel[2] * b.vel[2]).sqrt();
                    let dv_x = (b.vel[0] - v_before[0]) / STEP;
                    let dv_z = (b.vel[2] - v_before[2]) / STEP;
                    // Perpendicular (centripetal) acceleration = |v x a| / |v|.
                    let a_lat = (b.vel[0] * dv_z - b.vel[2] * dv_x).abs() / v.max(1.0);
                    if a_lat > 1.0 {
                        lat_g_sum += a_lat / G;
                        radius_sum += (v * v) / a_lat;
                        samples += 1;
                    }
                }
            }
            (lat_g_sum / samples.max(1) as f32, radius_sum / samples.max(1) as f32)
        };
        let (coast_lat_g, coast_r) = corner_entry(0.0);
        let (brake_lat_g, brake_r) = corner_entry(-1.0);
        eprintln!(
            "box13 corner entry: coast lat_g={coast_lat_g:.3}g (R={coast_r:.1}), full brake lat_g={brake_lat_g:.3}g (R={brake_r:.1})"
        );
        assert!(
            brake_lat_g < coast_lat_g * 0.80,
            "full braking mid-corner must trade lateral grip for braking: brake={brake_lat_g:.3}g vs coast={coast_lat_g:.3}g"
        );
        assert!(
            brake_r > coast_r * 1.15,
            "full braking mid-corner must widen instantaneous turn radius vs coasting: brake R={brake_r:.1} vs coast R={coast_r:.1}"
        );
    }

    /// #307 box 14: un-driven (`!told`) cars and recently struck vehicles preserve collision-imparted spin without
    /// yaw-settle or airborne damping overriding `b.spin`.
    #[test]
    fn box14_undriven_car_keeps_collision_spin_without_yaw_settle_override() {
        // Part A: un-driven (`!told`) grounded car with zero tyre grip must retain its yaw spin at natural
        // solver damping (`~exp(-0.4*t)`), never killed by motor yaw-settle (`~exp(-2.6*t)`).
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.5, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0; 3];
                b.spin = [0.0, 2.0, 0.0];
                let live = b.live.as_mut().unwrap();
                live.heard = HOLD + 1.0; // un-driven (!told)
                live.grip = 0.0; // isolate motor yaw-settle from tyre friction
            }
            for _ in 0..120 {
                bodies.out.clear();
                bodies.advance(STEP);
            }
            let spin_y = the(&bodies, id).spin[1];
            eprintln!("box14 un-driven (!told) grounded yaw spin after 1.0 s (init 2.0): {spin_y:.3} rad/s");
            assert!(
                spin_y > 1.20,
                "un-driven car must not run motor yaw-settle (expected ~1.34 rad/s from 0.4/s damping, got {spin_y:.3})"
            );
        }

        // Part B: un-driven (`!told`) airborne car retains pitch/roll tumble from blast/collision without airborne damp.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, [low[0], low[1] + 180, low[2]]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0, 40.0, 0.0];
                b.spin = [2.5, 0.0, 2.0];
                b.live.as_mut().unwrap().heard = HOLD + 1.0;
            }
            for _ in 0..60 {
                bodies.out.clear();
                bodies.advance(STEP);
            }
            let s = the(&bodies, id).spin;
            let mag_xz = (s[0] * s[0] + s[2] * s[2]).sqrt();
            let init_xz = (2.5f32 * 2.5 + 2.0 * 2.0).sqrt();
            eprintln!("box14 un-driven airborne pitch/roll after 0.5 s: {mag_xz:.3} / {init_xz:.3}");
            assert!(
                mag_xz > init_xz * 0.72,
                "un-driven airborne car must not apply driven airborne damp: {mag_xz:.3} vs init {init_xz:.3}"
            );
        }

        // Part C: off-center physical collision on a driven car going straight (`drive(0, 0, 0)`) sets impact_cool
        // and preserves collision rebound spin without yaw-settle erasing it immediately after impact.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.live.as_mut().unwrap().grip = 0.05; // low grip so yaw-settle vs rebound is unmistakable
            }
            let p = spot(&bodies, id);
            // Throw a heavy steel ball into the front-right fender to impart yaw spin.
            bodies.throw_ball([p[0] + 18.0, p[1], p[2] + 35.0], [0.0, 0.0, -320.0], 4, kind(crate::kinds::STEEL, OWN));
            let mut hit_spin = 0.0f32;
            let mut hit_step = None;
            for step in 0..80 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let sy = the(&bodies, id).spin[1].abs();
                if hit_step.is_none() && sy > 0.25 {
                    hit_spin = sy;
                    hit_step = Some(step);
                }
                if let Some(hs) = hit_step {
                    if step == hs + 24 {
                        // 0.20 s after impact: yaw-settle must still be yielding to collision spin.
                        let after_spin = the(&bodies, id).spin[1].abs();
                        eprintln!("box14 collision spin: at hit={hit_spin:.3}, +0.20s={after_spin:.3} rad/s");
                        assert!(
                            after_spin > hit_spin * 0.70,
                            "recent collision spin must not be erased by yaw-settle: hit={hit_spin:.3}, +0.20s={after_spin:.3}"
                        );
                        break;
                    }
                }
            }
            assert!(hit_step.is_some(), "off-center steel ball hit must impart measurable yaw spin");
        }
    }

    /// #307 box 15: squat, dive, and cornering roll emerge from physical load transfer & spring-coupled anti-roll
    /// bars (zero scripted `b.spin` pitch/roll injection), `heavy` anti-roll bars stiffen roll physically, and no
    /// vehicle flips on dry or wet full-lock cornering.
    #[test]
    fn box15_physical_load_transfer_squat_dive_roll_without_scripted_spin_and_no_flip() {
        // Part A: zero tyre grip produces zero phantom squat/dive even when chassis speed changes (proves no scripted
        // acceleration-to-spin lean injection).
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.live.as_mut().unwrap().grip = 0.0;
            }
            let pitch0 = turn(the(&bodies, id).rot, FRONTS[0])[1];
            let mut max_dpitch = 0.0f32;
            for _ in 0..30 {
                {
                    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                    b.vel[0] += 1.5; // external COM acceleration with zero tyre force
                }
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let pitch = turn(the(&bodies, id).rot, FRONTS[0])[1];
                max_dpitch = max_dpitch.max((pitch - pitch0).abs());
            }
            assert!(
                max_dpitch < 0.004,
                "zero-grip COM acceleration must not inject scripted pitch lean: max_dpitch={max_dpitch:.5}"
            );
        }

        // Part B: real tyres produce physical spring load transfer on launch (rear squat), braking (front dive),
        // and cornering (outward roll), and explicit `heavy` anti-roll bar stiffness reduces cornering roll.
        let measure_corner_roll = |heavy: f32| {
            let mut bodies = Bodies::new();
            let low = skidpad(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            assert!(bodies.set_traits(id, 0.0, heavy));
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [200.0, 0.0, 0.0];
                b.spin = [0.0; 3];
            }
            let mut max_roll = 0.0f32;
            for _ in 0..60 {
                bodies.drive(id, 0.6, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
                let b = the(&bodies, id);
                let up = turn(b.rot, [0.0, 1.0, 0.0]);
                let f = turn(b.rot, FRONTS[0]);
                let flat = unit([f[0], 0.0, f[2]]);
                let r = [-flat[2], 0.0, flat[0]];
                max_roll = max_roll.max(dot(up, r).abs());
            }
            max_roll
        };
        let roll_light = measure_corner_roll(0.0);
        let roll_heavy = measure_corner_roll(0.9);
        eprintln!("box15 physical ARB roll: heavy=0.0 -> {roll_light:.4} rad, heavy=0.9 -> {roll_heavy:.4} rad");
        assert!(roll_light > 0.015, "car must exhibit real physical cornering roll: {roll_light:.4}");
        assert!(
            roll_heavy < roll_light * 0.70,
            "physical anti-roll bar for heavy=0.9 must visibly reduce roll vs heavy=0.0: {roll_heavy:.4} vs {roll_light:.4}"
        );

        // Part C: no flips across prius, turbo, stock car, fast car, bus, kart, scooter, moped on dry & wet full-lock turns.
        let spawn_kart = |bodies: &mut Bodies, low: [i32; 3]| {
            let size = [18usize, 6, 12];
            let cells = shell(size, kind(crate::kinds::STEEL, OWN));
            let id = bodies.spawn(cells, size, low, false);
            let mut n = vec![0.0, 1.25, 80.0, 260.0, 0.65, 0.0, 0.0, 0.0, 0.0, 0.0, 300.0];
            for (x, z, front) in [(3.5, 1.0, false), (3.5, 11.0, false), (14.5, 1.0, true), (14.5, 11.0, true)] {
                n.extend([x, 1.5, z, 3.5, front as u32 as f32, (!front) as u32 as f32]);
            }
            n.extend([0.9, 0.0]);
            assert!(bodies.motor(id, &n));
            id
        };
        let spawn_bus = |bodies: &mut Bodies, low: [i32; 3]| {
            let size = [72usize, 18, 22];
            let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
            for y in 0..2 { for z in 0..size[2] { for x in 0..size[0] { cells[x + size[0] * (z + size[2] * y)] = 0; } } }
            let id = bodies.spawn(cells, size, low, false);
            let mut n = vec![0.0, 1.35, 70.0, 265.0, 0.45, 0.0, 0.0, 0.0, 0.0, 0.0, 720.0];
            for (x, z, front) in [(10.0, 2.5, false), (10.0, 19.5, false), (62.0, 2.5, true), (62.0, 19.5, true)] {
                n.extend([x, 4.0, z, 7.0, front as u32 as f32, (!front) as u32 as f32]);
            }
            n.extend([0.0, 1.0]);
            assert!(bodies.motor(id, &n));
            id
        };
        for &rain in &[0.0f32, 1.0] {
            for name in ["prius", "turbo", "stock", "fast", "bus", "kart", "scooter", "moped"] {
                let mut bodies = Bodies::new();
                bodies.set_env(Some(0.0), rain);
                let low = skidpad(&mut bodies);
                let id = match name {
                    "stock" => car(&mut bodies, low),
                    "fast" => fast_car(&mut bodies, low, 2),
                    "bus" => spawn_bus(&mut bodies, low),
                    "kart" => spawn_kart(&mut bodies, low),
                    _ => fleet(&mut bodies, name, low),
                };
                run(&mut bodies, 1.0, id, [0.0; 3]);
                let entry_v = (the(&bodies, id).live.as_ref().unwrap().top * 0.78).min(300.0);
                {
                    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                    b.rouse();
                    b.vel = [entry_v, 0.0, 0.0];
                    b.spin = [0.0; 3];
                }
                let mut min_up_y = 1.0f32;
                for _ in 0..120 {
                    bodies.drive(id, 0.9, 1.0, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    min_up_y = min_up_y.min(turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1]);
                }
                assert!(
                    min_up_y > 0.82,
                    "{name} (rain={rain}) must not flip on full-lock cornering: min_up_y={min_up_y:.3}"
                );
            }
        }
    }

    /// #307 box 19: `sport` and `heavy` handling traits are explicit on `Live` and decoupled from `top` and
    /// `wheelbase` — changing `top` alone does not alter steering ramp, engine braking, or roll stiffness.
    #[test]
    fn box19_explicit_sport_and_heavy_traits_independent_of_top_speed() {
        let make_custom = |bodies: &mut Bodies, low: [i32; 3], top: f32, traits: Option<(f32, f32)>, long_wb: bool| {
            let size = if long_wb { [72usize, 18, 22] } else { [45usize, 15, 18] };
            let mut cells = shell(size, kind(crate::kinds::STEEL, OWN));
            for y in 0..2 { for z in 0..size[2] { for x in 0..size[0] { cells[x + size[0] * (z + size[2] * y)] = 0; } } }
            let id = bodies.spawn(cells, size, low, false);
            let mut n = vec![0.0, 1.1, 60.0, top, 0.60, 0.0, 0.0, 0.0, 0.0, 0.0, 440.0];
            let (xr, xf, z0, z1, fy, reach) = if long_wb {
                (10.0, 62.0, 2.5, 19.5, 4.0, 7.0)
            } else {
                (9.2, 35.0, 1.0, 17.0, 3.1, 5.8)
            };
            for (x, z, front) in [(xr, z0, false), (xr, z1, false), (xf, z0, true), (xf, z1, true)] {
                n.extend([x, fy, z, reach, front as u32 as f32, (!front) as u32 as f32]);
            }
            if let Some((sport, heavy)) = traits {
                n.extend([sport, heavy]);
            }
            assert!(bodies.motor(id, &n));
            id
        };

        // 1. Legacy motor (omitting trailing traits) defaults to sport=0, heavy=0 regardless of top=650 or wheelbase=52.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = make_custom(&mut bodies, low, 650.0, None, true);
            let live = the(&bodies, id).live.as_ref().unwrap();
            assert_eq!(live.sport, 0.0, "legacy motor must not infer sport from top=650");
            assert_eq!(live.heavy, 0.0, "legacy motor must not infer heavy from wheelbase=52");
        }

        // 2. Changing `top` (220 vs 650) with identical explicit `sport=0.2, heavy=0.0` produces identical standstill
        // steering ramp, whereas changing explicit `sport` (0.0 -> 1.0) at the same `top` visibly speeds turn-in.
        let steer_after_ramp = |top: f32, sport: f32, heavy: f32| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = make_custom(&mut bodies, low, top, Some((sport, heavy)), false);
            run(&mut bodies, 0.5, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [0.0; 3];
                b.spin = [0.0; 3];
            }
            for _ in 0..10 {
                bodies.drive(id, 0.0, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
            the(&bodies, id).live.as_ref().unwrap().steer_rad
        };
        let s_low_top = steer_after_ramp(220.0, 0.2, 0.0);
        let s_high_top = steer_after_ramp(650.0, 0.2, 0.0);
        let s_sport0 = steer_after_ramp(350.0, 0.0, 0.0);
        let s_sport1 = steer_after_ramp(350.0, 1.0, 0.0);
        eprintln!(
            "box19 steer ramp: top=220 -> {s_low_top:.5}, top=650 -> {s_high_top:.5} | sport=0 -> {s_sport0:.5}, sport=1 -> {s_sport1:.5}"
        );
        assert!(
            (s_low_top - s_high_top).abs() < 1e-4,
            "retuning top must not change explicit sport steering ramp: top=220 ({s_low_top:.5}) vs top=650 ({s_high_top:.5})"
        );
        assert!(
            s_sport1 > s_sport0 * 1.15,
            "explicit sport=1.0 must turn in faster than sport=0.0 at same top: {s_sport1:.5} vs {s_sport0:.5}"
        );

        // 3. On a long-wheelbase bus chassis (wb=52), engine braking and cornering roll depend on explicit `heavy`,
        // NOT on `top` (180 vs 500) or wheelbase.
        let coast_drop = |top: f32, heavy: f32| {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = make_custom(&mut bodies, low, top, Some((0.0, heavy)), true);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            {
                let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                b.rouse();
                b.vel = [180.0, 0.0, 0.0];
                b.spin = [0.0; 3];
            }
            run(&mut bodies, 1.0, id, [0.0; 3]);
            180.0 - the(&bodies, id).vel[0]
        };
        let d_top180_h0 = coast_drop(180.0, 0.0);
        let d_top500_h0 = coast_drop(500.0, 0.0);
        let d_top500_h1 = coast_drop(500.0, 1.0);
        eprintln!(
            "box19 bus coast drop: top=180 h=0 -> {d_top180_h0:.2}, top=500 h=0 -> {d_top500_h0:.2}, top=500 h=1 -> {d_top500_h1:.2}"
        );
        assert!(
            (d_top180_h0 - d_top500_h0).abs() < 0.2,
            "retuning top on long wheelbase must not alter engine braking when heavy=0: {d_top180_h0:.2} vs {d_top500_h0:.2}"
        );
        assert!(
            d_top500_h1 < d_top500_h0 * 0.78,
            "explicit heavy=1.0 must reduce engine braking independently of top: {d_top500_h1:.2} vs {d_top500_h0:.2}"
        );
    }

    /// #307 review finding 1: rollover recovery must not self-abort via `impact_cool` from its own roof-edge ground
    /// contacts on `prius` and `turbo` under either steer or throttle recovery, while external body-vs-body impacts
    /// and blasts mid-rollover still abort recovery cleanly.
    #[test]
    fn rollover_recovery_rights_fleet_without_self_abort_and_aborts_on_external_hit() {
        // Part A: prius and turbo recover cleanly onto wheels with BOTH steer (`turn=1`) and throttle (`go=1`),
        // with zero `impact_cool` self-abort resets of `overturned`.
        for vehicle in ["prius", "turbo"] {
            for (mode, cmd, duration) in [
                ("steer", [0.0f32, 1.0, 0.0], 3.0f32),
                ("throttle", [1.0f32, 0.0, 0.0], 4.5f32),
            ] {
                let mut bodies = Bodies::new();
                let low = level(&mut bodies);
                let id = fleet(&mut bodies, vehicle, low);
                let pos = spot(&bodies, id);
                assert!(bodies.place(id, [pos[0], low[1] as f32 + 8.0, pos[2]], [1.0, 0.0, 0.0, 0.0]));
                let _ = run(&mut bodies, 0.9, id, [0.0; 3]);
                let before_up = turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1];
                assert!(
                    before_up < -0.5,
                    "{vehicle} ({mode}) should settle upside down before recovery (up.y={before_up:.3})"
                );
                let mut resets = 0u32;
                let mut prev_ov = the(&bodies, id).live.as_ref().unwrap().overturned;
                let steps = (duration / (1.0 / 60.0)).round() as usize;
                for _ in 0..steps {
                    bodies.drive(id, cmd[0], cmd[1], cmd[2], false, false);
                    bodies.out.clear();
                    bodies.advance(1.0 / 60.0);
                    let b = the(&bodies, id);
                    let l = b.live.as_ref().unwrap();
                    if prev_ov >= 0.35 && l.overturned == 0.0 && l.on == 0 && turn(b.rot, [0.0, 1.0, 0.0])[1] < 0.45 {
                        resets += 1;
                    }
                    prev_ov = l.overturned;
                }
                let after = the(&bodies, id);
                let after_up = turn(after.rot, [0.0, 1.0, 0.0])[1];
                let after_on = after.live.as_ref().unwrap().on;
                eprintln!("rollover {vehicle} ({mode}): up.y {before_up:.3} -> {after_up:.3}, on={after_on}, resets={resets}");
                assert_eq!(
                    resets, 0,
                    "{vehicle} ({mode}) must not self-abort rollover via impact_cool from ground contact"
                );
                assert!(
                    after_up > 0.85,
                    "{vehicle} ({mode}) must recover cleanly onto its wheels (up.y={after_up:.3})"
                );
                assert!(
                    after_on >= 2,
                    "{vehicle} ({mode}) should land on its wheels after recovery (on={after_on})"
                );
            }
        }

        // Part B: body-vs-body collision mid-rollover arms `impact_cool` and aborts `overturned`.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            let pos = spot(&bodies, id);
            assert!(bodies.place(id, [pos[0], low[1] as f32 + 8.0, pos[2]], [1.0, 0.0, 0.0, 0.0]));
            let _ = run(&mut bodies, 1.4, id, [0.0; 3]);
            // Engage steer briefly so rollover is actively underway before the collision hits.
            let _ = run(&mut bodies, 0.1, id, [0.0, 1.0, 0.0]);
            assert!(
                the(&bodies, id).live.as_ref().unwrap().overturned >= 0.35,
                "prius mid-rollover should have armed overturned >= 0.35 (got {})",
                the(&bodies, id).live.as_ref().unwrap().overturned
            );
            let p = spot(&bodies, id);
            bodies.throw_ball([p[0] + 5.0, p[1] + 2.0, p[2] + 22.0], [0.0, 0.0, -240.0], 4, kind(crate::kinds::STEEL, OWN));
            let mut aborted = false;
            for _ in 0..40 {
                bodies.drive(id, 0.0, 1.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let live = the(&bodies, id).live.as_ref().unwrap();
                if live.impact_cool > 0.0 {
                    // One more step so Live::step observes `impact_cool > 0.0` and resets `overturned`.
                    bodies.drive(id, 0.0, 1.0, 0.0, false, false);
                    bodies.out.clear();
                    bodies.advance(STEP);
                    let live_after = the(&bodies, id).live.as_ref().unwrap();
                    assert_eq!(
                        live_after.overturned, 0.0,
                        "body-vs-body collision mid-rollover must reset overturned to 0.0"
                    );
                    aborted = true;
                    break;
                }
            }
            assert!(aborted, "body-vs-body collision mid-rollover must arm impact_cool and abort recovery");
        }

        // Part C: blast (`shove`) mid-rollover arms `impact_cool` and aborts `overturned`.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "turbo", low);
            let pos = spot(&bodies, id);
            assert!(bodies.place(id, [pos[0], low[1] as f32 + 8.0, pos[2]], [1.0, 0.0, 0.0, 0.0]));
            let _ = run(&mut bodies, 1.4, id, [0.0; 3]);
            let _ = run(&mut bodies, 0.1, id, [0.0, 1.0, 0.0]);
            assert!(
                the(&bodies, id).live.as_ref().unwrap().overturned >= 0.35,
                "turbo mid-rollover should have armed overturned >= 0.35 (got {})",
                the(&bodies, id).live.as_ref().unwrap().overturned
            );
            let p = spot(&bodies, id);
            // Blast outside lethal shatter radius (`r + b.radius * 0.5`) so the car is shoved without breaking.
            bodies.shove([p[0].round() as i32, p[1].round() as i32, (p[2] + 40.0).round() as i32], 15);
            assert!(
                the(&bodies, id).live.as_ref().unwrap().impact_cool > 0.0,
                "blast shove mid-rollover must arm impact_cool"
            );
            bodies.drive(id, 0.0, 1.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            assert_eq!(
                the(&bodies, id).live.as_ref().unwrap().overturned, 0.0,
                "blast shove mid-rollover must reset overturned to 0.0"
            );
        }
    }

    /// #307 review finding 3: `Bodies::meetings()` must arm `impact_cool` before `found.truncate(STRUCK_MOST)` so a
    /// busy step with > `STRUCK_MOST` heavier impacts cannot drop a vehicle's `impact_cool`.
    #[test]
    fn busy_step_sets_impact_cool_beyond_struck_most_cap() {
        let mut bodies = Bodies::new();
        let low = skidpad(&mut bodies);
        let id = fleet(&mut bodies, "prius", low);
        run(&mut bodies, 0.8, id, [0.0; 3]);
        assert_eq!(the(&bodies, id).live.as_ref().unwrap().impact_cool, 0.0);

        // Spawn 10 heavy 12x12x12 steel blocks poised 1 cell above the pad (`y = 2400`) so all 10 slam into the
        // ground on step 0 with huge impulse (`push`), crowding out the `STRUCK_MOST = 8` cosmetic STRUCK output.
        let p = spot(&bodies, id);
        let block_size = [12usize, 12, 12];
        let block_cells = vec![kind(crate::kinds::STEEL, OWN); block_size[0] * block_size[1] * block_size[2]];
        for i in 0..10 {
            let bx = low[0] + 150 + i * 24;
            let bid = bodies.spawn(block_cells.clone(), block_size, [bx, 2401, low[2] + 80], false);
            let b = bodies.list.iter_mut().find(|b| b.id == bid).unwrap();
            b.live = None; // pure heavy dynamic steel block
            b.rouse();
            b.vel = [0.0, -240.0, 0.0];
        }

        // Launch a small light glass ball right next to the car's side so it impacts on the exact same step with
        // much smaller impulse than any of the 10 heavy steel blocks.
        bodies.throw_ball(
            [p[0] + 8.0, p[1], p[2] + 11.5],
            [0.0, 0.0, -240.0],
            2,
            kind(crate::kinds::GLASS, OWN),
        );

        let decode_struck = |out: &[u32]| -> Vec<(u32, u32)> {
            let mut pairs = Vec::new();
            let mut i = 0;
            while i + 1 < out.len() {
                let tag = out[i];
                let n = out[i + 1] as usize;
                if tag == STRUCK && n >= 2 && i + 2 + n <= out.len() {
                    pairs.push((out[i + 2], out[i + 3]));
                }
                i += 2 + n;
            }
            pairs
        };

        let mut hit_with_evicted_struck = false;
        for step in 0..5 {
            bodies.out.clear();
            bodies.advance(STEP);
            let struck_pairs = decode_struck(&bodies.out);
            let live_cool = the(&bodies, id).live.as_ref().unwrap().impact_cool;
            let struck_has_car = struck_pairs.iter().any(|&(a, b)| a == id || b == id);
            eprintln!(
                "busy step {step}: emitted STRUCK={}, has_car={struck_has_car}, car_cool={live_cool:.3}",
                struck_pairs.len()
            );
            if live_cool > 0.0 {
                assert_eq!(
                    struck_pairs.len(),
                    STRUCK_MOST,
                    "busy step should saturate STRUCK_MOST={STRUCK_MOST} emitted STRUCK records"
                );
                assert!(
                    !struck_has_car,
                    "vehicle's lighter hit should be evicted from STRUCK[..STRUCK_MOST] by the 10 heavy steel blocks"
                );
                hit_with_evicted_struck = true;
                break;
            }
        }
        assert!(
            hit_with_evicted_struck,
            "vehicle must receive impact_cool > 0.0 even when > STRUCK_MOST heavier impacts evict its STRUCK event"
        );
    }

    /// #307 review finding 4: `BallisticEvent::BodyHit` and `BallisticEvent::ShockwaveHit` must arm `impact_cool`
    /// on riding vehicles so driving assists yield to ballistic spin and blast launches.
    #[test]
    fn ballistic_body_hit_and_shockwave_hit_arm_impact_cool() {
        // Part A: off-center Heavy50Cal ballistic hit sets `impact_cool >= 0.40` and imparts yaw spin.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 0.8, id, [0.0; 3]);
            assert_eq!(the(&bodies, id).live.as_ref().unwrap().impact_cool, 0.0);
            let p = spot(&bodies, id);
            bodies.ballistics_fire(
                crate::ballistics::Caliber::Heavy50Cal,
                [p[0] + 15.0, p[1], p[2] + 40.0],
                [0.0, 0.0, -1.0],
            );
            let mut got_cool = 0.0f32;
            let mut got_spin = 0.0f32;
            for _ in 0..30 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                let b = the(&bodies, id);
                let cool = b.live.as_ref().unwrap().impact_cool;
                if cool > 0.0 {
                    got_cool = cool;
                    got_spin = b.spin[1].abs();
                    break;
                }
            }
            eprintln!("BodyHit Heavy50Cal: impact_cool={got_cool:.3}, spin_y={got_spin:.4}");
            assert!(
                got_cool >= 0.40,
                "BallisticEvent::BodyHit must set impact_cool (~0.45), got {got_cool:.3}"
            );
            assert!(
                got_spin > 1e-4,
                "off-center Heavy50Cal hit must impart measurable yaw spin (got {got_spin:.5})"
            );
        }

        // Part B: `shockwave_blast` (`ShockwaveHit`, 0 shrapnel) sets `impact_cool >= 0.45` and launches vehicle.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "turbo", low);
            run(&mut bodies, 0.8, id, [0.0; 3]);
            assert_eq!(the(&bodies, id).live.as_ref().unwrap().impact_cool, 0.0);
            let p = spot(&bodies, id);
            let waves = bodies.shockwave_blast([p[0], p[1] + 2.0, p[2] + 25.0], 80.0, 600.0, 0);
            assert!(waves > 0);
            let mut got_cool = 0.0f32;
            let mut got_speed = 0.0f32;
            for _ in 0..40 {
                bodies.out.clear();
                bodies.advance(STEP);
                let b = the(&bodies, id);
                let cool = b.live.as_ref().unwrap().impact_cool;
                if cool > 0.0 {
                    got_cool = cool;
                    got_speed = dot(b.vel, b.vel).sqrt();
                    break;
                }
            }
            eprintln!("ShockwaveHit: impact_cool={got_cool:.3}, speed={got_speed:.2}");
            assert!(
                got_cool >= 0.45,
                "BallisticEvent::ShockwaveHit must set impact_cool (~0.50), got {got_cool:.3}"
            );
            assert!(
                got_speed > 0.1,
                "ShockwaveHit must impart measurable velocity (got {got_speed:.3})"
            );
        }
    }

    #[test]
    fn panel_local_box_supports_all_four_front_axes() {
        for front in 0u8..4 {
            let size = if front < 2 { [45usize, 13, 19] } else { [19usize, 13, 45] };
            let fwd = FRONTS[front as usize];
            let right = [-fwd[2], 0.0, fwd[0]];
            let center = |p: usize| -> V {
                let (lo, hi) = panel_local_box(size, front, p);
                for a in 0..3 {
                    assert!(lo[a] < hi[a] && hi[a] <= size[a], "front={front} panel={p} axis={a} invalid ({lo:?}..{hi:?})");
                }
                [
                    (lo[0] + hi[0]) as f32 * 0.5,
                    (lo[1] + hi[1]) as f32 * 0.5,
                    (lo[2] + hi[2]) as f32 * 0.5,
                ]
            };
            let fb = center(0);
            let rb = center(1);
            let hood = center(2);
            let trunk = center(3);
            let dl = center(4);
            let dr = center(5);
            assert!(dot(sub(fb, rb), fwd) > 20.0, "front={front}: frontBumper must be ahead of rearBumper");
            assert!(dot(sub(hood, trunk), fwd) > 15.0, "front={front}: hood must be ahead of trunk");
            assert!(hood[1] > fb[1], "front={front}: hood must be above frontBumper");
            assert!(dot(sub(dr, dl), right) > 10.0, "front={front}: doorR must be to the right of doorL");
        }
    }

    #[test]
    fn severe_impact_detaches_breakaway_panel_and_emits_dual_skin_clips() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);

        // Moderate bump below tough * 0.48 (57.6) leaves panels intact.
        {
            let b = the(&bodies, id);
            let wp = add(b.pos, turn(b.rot, sub([41.0, 3.0, 9.0], b.com)));
            let wn = turn(b.rot, [1.0, 0.0, 0.0]);
            let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
            let parts = bodies.apply_vehicle_impact(VehicleImpact {
                body: idx,
                point: wp,
                outward: wn,
                speed: 52.0,
                push: 8_000.0,
            });
            assert!(parts.is_empty(), "bump below tough * 0.48 must not detach panels");
            let live = the(&bodies, id).live.as_ref().unwrap();
            assert_eq!(live.detached_panels, 0);
            assert_eq!(live.panel_health, [1.0; 6]);
        }

        // Severe nose impact detaches frontBumper (panel 0) and emits dual SKIN_CLIP records.
        let (wp, wn) = {
            let b = the(&bodies, id);
            (add(b.pos, turn(b.rot, sub([41.0, 3.0, 9.0], b.com))), turn(b.rot, [1.0, 0.0, 0.0]))
        };
        let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
        let parts = bodies.apply_vehicle_impact(VehicleImpact {
            body: idx,
            point: wp,
            outward: wn,
            speed: 140.0,
            push: 28_000.0,
        });
        let panel_part = parts.iter().find(|p| p.panel == Some(0)).expect("frontBumper (panel 0) must detach on severe nose crash");
        assert_eq!(panel_part.wheel, u8::MAX);
        assert_ne!(the(&bodies, id).live.as_ref().unwrap().detached_panels & (1 << 0), 0);

        bodies.out.clear();
        let panel_body_id = bodies.spawn_detached_part(id, panel_part).expect("spawn detached frontBumper body");
        let p_body = the(&bodies, panel_body_id);
        assert!(p_body.persist_sleep && !p_body.passing && p_body.live.is_none());
        assert_eq!(p_body.skin_parent, id);

        // Scan `bodies.out` for both SKIN_CLIP (cut_kind = 5) records:
        // 1) child_id = panel_body_id, parent_id = id, p0 = 0.0, p1 = 0.0
        // 2) child_id = id, parent_id = id, p0 = 0.0, p1 = 1.0
        let mut saw_child = false;
        let mut saw_parent_strip = false;
        let mut i = 0;
        while i + 2 <= bodies.out.len() {
            let tag = bodies.out[i];
            let n = bodies.out[i + 1] as usize;
            let at = i + 2;
            if tag == SKIN_CLIP && n >= 17 {
                let cid = bodies.out[at];
                let pid = bodies.out[at + 1];
                let ck = bodies.out[at + 8];
                let p0 = f32::from_bits(bodies.out[at + 9]);
                let p1 = f32::from_bits(bodies.out[at + 10]);
                if ck == SKIN_CUT_BREAKAWAY_PANEL && pid == id && p0 == 0.0 {
                    if cid == panel_body_id && p1 == 0.0 {
                        saw_child = true;
                    } else if cid == id && p1 == 1.0 {
                        saw_parent_strip = true;
                    }
                }
            }
            i = at + n;
        }
        assert!(saw_child, "must emit SKIN_CLIP (cut_kind=5, p1=0) for detached panel body");
        assert!(saw_parent_strip, "must emit SKIN_CLIP (cut_kind=5, p1=1) to strip panel from parent vehicle");

        // Repair restores detached_panels and panel_health.
        assert!(bodies.repair(id));
        let live = the(&bodies, id).live.as_ref().unwrap();
        assert_eq!(live.detached_panels, 0);
        assert_eq!(live.panel_health, [1.0; 6]);
    }

    #[test]
    fn car_vs_car_impact_shortens_collision_hull() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        // Wide level road so two cars can collide head-on/rear-end cleanly.
        let pad: Vec<Run> = (low[2] - 40..low[2] + 60)
            .map(|z| Run { x0: low[0] - 40, x1: low[0] + 220, y: low[1] - 1, z, kind: kind(CONCRETE, OWN) })
            .collect();
        bodies.ground.push(Edit::Runs(pad), false, None);
        let striker = car(&mut bodies, low);
        let parked = car(&mut bodies, [low[0] + 70, low[1], low[2]]);
        run(&mut bodies, 1.0, striker, [0.0; 3]);
        let (_, striker_hi_before) = the(&bodies, striker).live.as_ref().unwrap().hull_bounds().unwrap();
        let (parked_lo_before, _) = the(&bodies, parked).live.as_ref().unwrap().hull_bounds().unwrap();

        assert!(bodies.kick(striker, [180.0, 0.0, 0.0]));
        for _ in 0..45 {
            bodies.out.clear();
            bodies.advance(STEP);
        }

        let striker_hull = the(&bodies, striker).live.as_ref().unwrap().hull.as_ref().unwrap();
        let (_, striker_hi_after) = striker_hull.bounds();
        assert!(
            striker_hull.is_crushed() && striker_hi_before[0] - striker_hi_after[0] > 0.25,
            "car-vs-car impact must shorten striker collision hull: before={:.3}, after={:.3}, crushed={}",
            striker_hi_before[0], striker_hi_after[0], striker_hull.is_crushed()
        );
        let parked_hull = the(&bodies, parked).live.as_ref().unwrap().hull.as_ref().unwrap();
        let (parked_lo_after, _) = parked_hull.bounds();
        assert!(
            parked_hull.is_crushed() && parked_lo_after[0] - parked_lo_before[0] > 0.25,
            "car-vs-car impact must shorten struck car's rear collision hull: before={:.3}, after={:.3}, crushed={}",
            parked_lo_before[0], parked_lo_after[0], parked_hull.is_crushed()
        );
    }

    #[test]
    fn detached_panel_clears_parent_coarse_cells_and_repair_restores_them() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 1.0, id, [0.0; 3]);

        let (size, front, count_before, com_before, pos_before, hi_before) = {
            let b = the(&bodies, id);
            (
                b.size,
                b.live.as_ref().unwrap().front,
                b.count,
                b.com,
                b.pos,
                b.live.as_ref().unwrap().hull_bounds().unwrap().1,
            )
        };
        let (lo, hi) = panel_local_box(size, front, 0);
        let panel_non_glass_before = {
            let b = the(&bodies, id);
            let mut n = 0usize;
            for y in lo[1]..hi[1] {
                for z in lo[2]..hi[2] {
                    for x in lo[0]..hi[0] {
                        let k = b.cells[b.at(x, y, z)];
                        if k != 0 && material(k) != GLASS {
                            n += 1;
                        }
                    }
                }
            }
            n
        };
        assert!(panel_non_glass_before > 0, "frontBumper panel box must hold solid cells before detach");

        let (wp, wn) = {
            let b = the(&bodies, id);
            (add(b.pos, turn(b.rot, sub([41.0, 3.0, 9.0], b.com))), turn(b.rot, [1.0, 0.0, 0.0]))
        };
        let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
        let parts = bodies.apply_vehicle_impact(VehicleImpact {
            body: idx,
            point: wp,
            outward: wn,
            speed: 140.0,
            push: 28_000.0,
        });
        assert!(parts.iter().any(|p| p.panel == Some(0)), "frontBumper must detach");

        bodies.out.clear();
        for part in &parts {
            if part.panel.is_some() {
                bodies.spawn_detached_part(id, part).expect("spawn detached panel");
            }
        }

        // Detached panel cells (and any stranded slivers) must be cleared from the parent's 10 cm coarse grid,
        // COM and world pos stay invariant, hull/points shrink, and parent BORN is emitted.
        let parent_after = the(&bodies, id);
        assert!(parent_after.count <= count_before - panel_non_glass_before);
        assert_eq!(parent_after.com, com_before, "panel detach must not shift parent COM");
        assert_eq!(parent_after.pos, pos_before, "panel detach must not jump parent pos");
        let mut remaining_in_panel = 0usize;
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                for x in lo[0]..hi[0] {
                    let k = parent_after.cells[parent_after.at(x, y, z)];
                    if k != 0 && material(k) != GLASS {
                        remaining_in_panel += 1;
                    }
                }
            }
        }
        assert_eq!(remaining_in_panel, 0, "detached frontBumper cells must be cleared in parent coarse grid");
        // Verify single connected component remains (zero stranded slivers).
        let mut visited = vec![false; parent_after.cells.len()];
        let first_solid = parent_after.cells.iter().position(|&k| k != 0).unwrap();
        let mut q = vec![first_solid];
        visited[first_solid] = true;
        let [sx, sy, sz] = parent_after.size;
        let stride_y = sx * sz;
        let mut head = 0;
        while head < q.len() {
            let cur = q[head];
            head += 1;
            let x = cur % sx;
            let rem = cur / sx;
            let z = rem % sz;
            let y = rem / sz;
            let mut push = |ni: usize| {
                if parent_after.cells[ni] != 0 && !visited[ni] {
                    visited[ni] = true;
                    q.push(ni);
                }
            };
            if x > 0 { push(cur - 1); }
            if x + 1 < sx { push(cur + 1); }
            if z > 0 { push(cur - sx); }
            if z + 1 < sz { push(cur + sx); }
            if y > 0 { push(cur - stride_y); }
            if y + 1 < sy { push(cur + stride_y); }
        }
        assert_eq!(q.len(), parent_after.count, "parent chassis must remain a single connected component after panel detach");
        let (_, hi_after) = parent_after.live.as_ref().unwrap().hull_bounds().unwrap();
        assert!(hi_after[0] < hi_before[0] - 0.5, "parent front hull must shrink after front panel detach: {hi_before:?} -> {hi_after:?}");
        let max_pt_x = parent_after.points.iter().map(|p| p[0]).fold(f32::MIN, f32::max);
        assert!(max_pt_x <= hi_after[0] + 1e-4, "parent collision points must not protrude past shrunk front hull");
        let saw_parent_born = records(&bodies.out, BORN).iter().any(|r| r[0] == id);
        assert!(saw_parent_born, "detaching a panel must emit BORN for the updated parent chassis");

        // Repair restores the cleared panel cells back into the parent's coarse grid even after a motor retune.
        let retune = [0.0, 1.0, 90.0, 180.0, 0.55, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0,
            6.0, 2.0, 3.0, 4.0, 0.0, 1.0, 6.0, 2.0, 15.0, 4.0, 0.0, 1.0,
            34.0, 2.0, 3.0, 4.0, 1.0, 1.0, 34.0, 2.0, 15.0, 4.0, 1.0, 1.0];
        assert!(bodies.motor(id, &retune), "retuning motor must succeed");
        bodies.out.clear();
        assert!(bodies.repair(id));
        let parent_repaired = the(&bodies, id);
        assert_eq!(parent_repaired.count, count_before, "repair must restore parent cell count");
        let mut restored_in_panel = 0usize;
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                for x in lo[0]..hi[0] {
                    let k = parent_repaired.cells[parent_repaired.at(x, y, z)];
                    if k != 0 && material(k) != GLASS {
                        restored_in_panel += 1;
                    }
                }
            }
        }
        assert_eq!(restored_in_panel, panel_non_glass_before, "repair must restore detached frontBumper cells");
        assert!(records(&bodies.out, BORN).iter().any(|r| r[0] == id), "repair restoring panel cells must emit BORN");
    }

    #[test]
    fn damaged_front_wheel_pulls_steering_toward_damaged_side_all_fronts() {
        // Build a car with configurable `front` axis (`0` = +x with right=+z; `2` = +z with right=-x)
        // and verify damaged/detached front wheel biases `steer_rad` and pulls trajectory toward that wheel.
        for front in [0u8, 2u8] {
            let fwd = FRONTS[front as usize];
            let right = [-fwd[2], 0.0, fwd[0]];
            let make_car = |bodies: &mut Bodies| -> u32 {
                let low = level(bodies);
                // Add a wide level pad in both X and Z so `front = 2` (+Z) has plenty of runway too.
                let pad: Vec<Run> = (low[2] - 40..low[2] + 350)
                    .map(|z| Run { x0: low[0] - 80, x1: low[0] + 400, y: low[1] - 1, z, kind: kind(CONCRETE, OWN) })
                    .collect();
                bodies.ground.push(Edit::Runs(pad), false, None);
                let size = if front == 0 { [42usize, 10, 18] } else { [18usize, 10, 42] };
                let cells = shell(size, kind(crate::kinds::STEEL, OWN));
                let id = bodies.spawn(cells, size, [low[0], low[1] + 2, low[2]], false);
                // Foot order: 0=RL, 1=RR, 2=FL (steers), 3=FR (steers)
                let mut numbers = vec![front as f32, 1.3, 60.0, 200.0, 0.55, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
                let feet_coords: [(f32, f32, bool); 4] = if front == 0 {
                    // +x forward, +z right: left is z=1, right is z=17
                    [(7.0, 1.0, false), (7.0, 17.0, false), (35.0, 1.0, true), (35.0, 17.0, true)]
                } else {
                    // +z forward, -x right: left is x=17, right is x=1
                    [(17.0, 7.0, false), (1.0, 7.0, false), (17.0, 35.0, true), (1.0, 35.0, true)]
                };
                for (x, z, steers) in feet_coords {
                    numbers.extend([x, 3.0, z, 6.0, steers as u32 as f32, (!steers) as u32 as f32]);
                }
                assert!(bodies.motor(id, &numbers));
                run(bodies, 0.8, id, [0.0; 3]);
                id
            };

            let drive_drift = |damage_fl: f32, damage_fr: f32, detach_fr: bool| -> (f32, f32) {
                let mut bodies = Bodies::new();
                let id = make_car(&mut bodies);
                {
                    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                    let live = b.live.as_mut().unwrap();
                    live.wheel_health[2] = 1.0 - damage_fl;
                    live.wheel_health[3] = 1.0 - damage_fr;
                    if detach_fr {
                        live.detached_wheels |= 1 << 3;
                        live.wheel_health[3] = 0.0;
                    }
                }
                // At standstill, steering pull must be 0.0.
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.advance(STEP);
                assert!(
                    the(&bodies, id).live.as_ref().unwrap().steer_rad.abs() < 1e-4,
                    "front={front}: standstill car must have zero steering pull"
                );

                let start_pos = spot(&bodies, id);
                run(&mut bodies, 1.8, id, [0.8, 0.0, 0.0]);
                let end_pos = spot(&bodies, id);
                let steer = the(&bodies, id).live.as_ref().unwrap().steer_rad;
                let lateral = dot(sub(end_pos, start_pos), right);
                (steer, lateral)
            };

            let (steer_ok, lat_ok) = drive_drift(0.0, 0.0, false);
            let (steer_fr_dmg, lat_fr_dmg) = drive_drift(0.0, 0.8, false);
            let (steer_fl_dmg, lat_fl_dmg) = drive_drift(0.8, 0.0, false);
            let (steer_fr_det, lat_fr_det) = drive_drift(0.0, 1.0, true);
            let (steer_sym, _) = drive_drift(0.8, 0.8, false);

            assert!(steer_ok.abs() < 0.01 && lat_ok.abs() < 3.0, "front={front}: healthy car drives straight (steer={steer_ok:.4}, lat={lat_ok:.2})");
            assert!(steer_sym.abs() < 0.01, "front={front}: equal front damage cancels steering pull (steer={steer_sym:.4})");
            assert!(steer_fr_dmg > 0.05 && steer_fr_dmg <= 0.16, "front={front}: damaged FR biases steering right (steer={steer_fr_dmg:.4})");
            assert!(lat_fr_dmg > 8.0, "front={front}: damaged FR pulls car right (lat={lat_fr_dmg:.2})");
            assert!(steer_fl_dmg < -0.05 && steer_fl_dmg >= -0.16, "front={front}: damaged FL biases steering left (steer={steer_fl_dmg:.4})");
            assert!(lat_fl_dmg < -8.0, "front={front}: damaged FL pulls car left (lat={lat_fl_dmg:.2})");
            assert!(steer_fr_det > 0.08 && lat_fr_det > 10.0, "front={front}: detached FR pulls car right (steer={steer_fr_det:.4}, lat={lat_fr_det:.2})");
        }
    }

    /// #900: Small-arms ballistic hits and tiny wake nudges must neither arm `impact_cool`
    /// (preserving driven yaw/airborne stabilization) nor topple/roll vehicles, even under sustained bursts
    /// beside a kerb or on a steep slope, while heavy anti-materiel rounds and large kicks still arm `impact_cool`.
    #[test]
    fn small_arms_ballistic_hits_preserve_vehicle_stability_and_stay_upright() {
        // Part A: Small-arms calibers (Pistol9mm, Pistol57, Rifle556, Shrapnel) do not arm `impact_cool`
        // on riding vehicles, while Heavy50Cal and Sniper338 still do.
        for (cal, expect_cool) in [
            (crate::ballistics::Caliber::Pistol9mm, false),
            (crate::ballistics::Caliber::Pistol57, false),
            (crate::ballistics::Caliber::Rifle556, false),
            (crate::ballistics::Caliber::Shrapnel, false),
            (crate::ballistics::Caliber::Sniper338, true),
            (crate::ballistics::Caliber::Heavy50Cal, true),
        ] {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 0.8, id, [0.0; 3]);
            assert_eq!(the(&bodies, id).live.as_ref().unwrap().impact_cool, 0.0);
            let p = spot(&bodies, id);
            let top_world = bodies.origin.told(the(&bodies, id).aabb().max)[1];
            bodies.ballistics_fire(cal, [p[0] + 15.0, top_world - 1.5, p[2] + 35.0], [0.0, 0.0, -1.0]);
            let mut peak_cool = 0.0f32;
            for _ in 0..30 {
                bodies.drive(id, 0.0, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(STEP);
                peak_cool = peak_cool.max(the(&bodies, id).live.as_ref().unwrap().impact_cool);
            }
            if expect_cool {
                assert!(
                    peak_cool >= 0.40,
                    "{cal:?} heavy ballistic hit must arm impact_cool (>= 0.40), got {peak_cool:.3}"
                );
            } else {
                assert_eq!(
                    peak_cool, 0.0,
                    "{cal:?} small-arms ballistic hit must not arm impact_cool (got {peak_cool:.3})"
                );
            }
        }

        // Part B: 20-round Rifle556 burst into upper side of parked car next to a curb and on a 13% SF slope stays upright.
        for on_slope in [false, true] {
            let mut bodies = Bodies::new();
            let low = if on_slope { street() } else { level(&mut bodies) };
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 1.0, id, [0.0; 3]);
            if !on_slope {
                let cz = low[2] - 4;
                let runs: Vec<Run> = (2400..2402)
                    .flat_map(|y| (cz - 20..cz).map(move |z| Run { x0: low[0] - 100, x1: low[0] + 200, y, z, kind: kind(crate::kinds::CONCRETE, OWN) }))
                    .collect();
                bodies.ground.push(Edit::Runs(runs), false, None);
            }
            let start = spot(&bodies, id);
            let mut min_up_y = 1.0f32;
            for _ in 0..20 {
                let p = spot(&bodies, id);
                let top_world = bodies.origin.told(the(&bodies, id).aabb().max)[1];
                bodies.ballistics_fire(
                    crate::ballistics::Caliber::Rifle556,
                    [p[0], top_world - 1.2, p[2] + 35.0],
                    [0.0, 0.0, -1.0],
                );
                for _ in 0..6 {
                    bodies.out.clear();
                    bodies.advance(STEP);
                    min_up_y = min_up_y.min(turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1]);
                }
            }
            for _ in 0..60 {
                bodies.out.clear();
                bodies.advance(STEP);
                min_up_y = min_up_y.min(turn(the(&bodies, id).rot, [0.0, 1.0, 0.0])[1]);
            }
            let end = spot(&bodies, id);
            let drift = dot(sub(end, start), sub(end, start)).sqrt();
            assert!(min_up_y > 0.98, "on_slope={on_slope}: 20-round small-arms burst must not tilt/roll car (min_up_y={min_up_y:.3})");
            assert!(drift < 0.25, "on_slope={on_slope}: 20-round small-arms burst must not shove car off spot (drift={drift:.3})");
        }

        // Part C: Tiny wake nudges via `kick` do not arm `impact_cool`, whereas heavy shoves still do.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fleet(&mut bodies, "prius", low);
            run(&mut bodies, 0.8, id, [0.0; 3]);
            assert!(bodies.kick(id, [0.5, 0.0, 0.0]));
            assert_eq!(
                the(&bodies, id).live.as_ref().unwrap().impact_cool,
                0.0,
                "tiny wake kick (< 5 cells/s) must not arm impact_cool"
            );
            assert!(bodies.kick(id, [150.0, 0.0, 0.0]));
            assert!(
                the(&bodies, id).live.as_ref().unwrap().impact_cool >= 0.30,
                "heavy kick must arm impact_cool"
            );
        }

        // Part D (#1132): Gentle on-foot contact kicks (< 15 cells/s) must NOT arm `reel` (disabling leg
        // braking), whereas heavy blows/vaults (>= 15 cells/s) still arm `reel = 0.35`.
        {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let p = person(&mut bodies, [low[0] + 10, low[1] + 5, low[2] + 10], 45.0);
            run(&mut bodies, 0.4, p, [0.0; 3]);
            assert!(bodies.kick(p, [8.0, 0.0, 0.0]));
            assert_eq!(
                the(&bodies, p).live.as_ref().unwrap().reel,
                0.0,
                "gentle contact separation kick (< 15 cells/s) must not arm reel"
            );
            assert!(bodies.kick(p, [25.0, 0.0, 0.0]));
            assert!(
                the(&bodies, p).live.as_ref().unwrap().reel >= 0.30,
                "heavy blow kick (>= 15 cells/s) must still arm reel"
            );
        }
    }

    #[test]
    fn damage_snapshot_and_restore_round_trips_hull_wheels_panels_and_cuts() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 0.5, id, [0.0; 3]);

        // Inflict physical hull crush, wheel damage, panel detachment, and wear.
        {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.wear = 0.62;
            let live = b.live.as_mut().unwrap();
            live.wheel_health = [1.0, 0.45, 0.0, 0.8];
            live.detached_wheels = 1 << 2;
            live.panel_health = [1.0, 1.0, 0.3, 1.0, 1.0, 0.7];
            live.detached_panels = 0;
            live.hull.as_mut().unwrap().crush_local([1.0, 0.0, 0.0], 3.2);
            fit_points_to_hull(b);
        }
        // Also apply a plane cut on the front nose and capture its SKIN_CLIP params.
        let nose = {
            let b = the(&bodies, id);
            bodies.origin.told(add(b.pos, turn(b.rot, [14.0, 0.0, 0.0])))
        };
        bodies.out.clear();
        assert!(bodies.carve_plane(id, nose, [1.0, 0.0, 0.0], 2.0) > 0);
        let clip_params = {
            let mut found = None;
            let mut i = 0;
            while i + 2 <= bodies.out.len() {
                let tag = bodies.out[i];
                let n = bodies.out[i + 1] as usize;
                let at = i + 2;
                if tag == SKIN_CLIP && n >= 17 && bodies.out[at] == id && bodies.out[at + 1] == id && bodies.out[at + 8] == SKIN_CUT_PLANE {
                    let mut p = [0.0f32; 8];
                    for k in 0..8 {
                        p[k] = f32::from_bits(bodies.out[at + 9 + k]);
                    }
                    found = Some(p);
                }
                i = at + n;
            }
            found.expect("carve_plane must emit self SKIN_CLIP")
        };
        let orig_count = the(&bodies, id).count;
        let orig_bounds = the(&bodies, id).live.as_ref().unwrap().hull_bounds().unwrap();
        let snap = bodies.damage_snapshot(id).expect("damage_snapshot must succeed");

        // Spawn a fresh car in a brand-new Bodies world, replay the cut and restore damage.
        let mut restored = Bodies::new();
        let r_low = level(&mut restored);
        let r_id = car(&mut restored, r_low);
        let before_bodies = restored.list.len();
        restored.out.clear();
        assert!(restored.restore_cut(r_id, SKIN_CUT_PLANE, clip_params) > 0);
        assert_eq!(restored.list.len(), before_bodies, "restore_cut must not spawn duplicate debris bodies");
        assert!(restored.restore_damage(r_id, &snap));

        // Reject malformed inputs (wrong length or NaN) without mutating state.
        assert!(!restored.restore_damage(r_id, &snap[..10]));
        let mut bad = snap;
        bad[LIVING_DAMAGE_WEAR] = f32::NAN.to_bits();
        assert!(!restored.restore_damage(r_id, &bad));

        let rb = the(&restored, r_id);
        let rl = rb.live.as_ref().unwrap();
        assert_eq!(rb.count, orig_count, "restored carved cell count matches");
        assert!((rb.wear - 0.62).abs() < 1e-5);
        assert_eq!(rl.detached_wheels, 1 << 2);
        assert_eq!(rl.detached_panels, 0);
        assert!((rl.wheel_health[1] - 0.45).abs() < 1e-5);
        assert_eq!(rl.wheel_health[2], 0.0);
        assert!((rl.panel_health[2] - 0.3).abs() < 1e-5);
        let r_bounds = rl.hull_bounds().unwrap();
        for a in 0..3 {
            assert!((r_bounds.0[a] - orig_bounds.0[a]).abs() < 1e-4, "hull lo[{a}] matches");
            assert!((r_bounds.1[a] - orig_bounds.1[a]).abs() < 1e-4, "hull hi[{a}] matches");
        }
        // Part B: Detach a REAL frontBumper panel via `apply_vehicle_impact` + `spawn_detached_part`,
        // snapshot, restore onto a pristine car, verify cleared collision geometry matches, and verify `repair()` restores it.
        {
            let mut src_bodies = Bodies::new();
            let s_low = level(&mut src_bodies);
            let s_id = car(&mut src_bodies, s_low);
            run(&mut src_bodies, 0.5, s_id, [0.0; 3]);
            let intact_count = the(&src_bodies, s_id).count;
            let (wp, wn) = {
                let b = the(&src_bodies, s_id);
                (add(b.pos, turn(b.rot, sub([41.0, 3.0, 9.0], b.com))), turn(b.rot, [1.0, 0.0, 0.0]))
            };
            let idx = src_bodies.list.iter().position(|b| b.id == s_id).unwrap();
            let parts = src_bodies.apply_vehicle_impact(VehicleImpact {
                body: idx,
                point: wp,
                outward: wn,
                speed: 140.0,
                push: 28_000.0,
            });
            assert!(parts.iter().any(|p| p.panel == Some(0)), "frontBumper must detach");
            for part in &parts {
                src_bodies.spawn_detached_part(s_id, part);
            }
            let detached_count = the(&src_bodies, s_id).count;
            assert!(detached_count < intact_count, "real panel detach must clear parent chassis cells");
            let detached_bounds = the(&src_bodies, s_id).live.as_ref().unwrap().hull_bounds().unwrap();
            let p_snap = src_bodies.damage_snapshot(s_id).expect("damage_snapshot after real panel detach");

            let mut dst_bodies = Bodies::new();
            let d_low = level(&mut dst_bodies);
            let d_id = car(&mut dst_bodies, d_low);
            let intact_mass = the(&dst_bodies, d_id).inv_mass;
            let intact_com = the(&dst_bodies, d_id).com;
            assert!(dst_bodies.restore_damage(d_id, &p_snap));
            let db = the(&dst_bodies, d_id);
            let dl = db.live.as_ref().unwrap();
            assert_eq!(db.count, detached_count, "restore_damage must clear detached panel cells from coarse grid");
            assert!(!dl.detached_panel_cells[0].is_empty(), "restore_damage must populate repair cells for detached panel");
            assert!((db.inv_mass - intact_mass).abs() < 1e-7, "first restore preserves chassis mass");
            assert_eq!(db.com, intact_com, "first restore preserves chassis COM");
            let d_bounds = dl.hull_bounds().unwrap();
            for a in 0..3 {
                assert!((d_bounds.0[a] - detached_bounds.0[a]).abs() < 1e-4, "panel-cleared hull lo[{a}] matches");
                assert!((d_bounds.1[a] - detached_bounds.1[a]).abs() < 1e-4, "panel-cleared hull hi[{a}] matches");
            }
            // Reapplying the same snapshot (as on a motor retune) must also preserve mass & COM!
            assert!(dst_bodies.restore_damage(d_id, &p_snap));
            assert!((the(&dst_bodies, d_id).inv_mass - intact_mass).abs() < 1e-7, "reapplying damage after retune preserves mass");
            assert_eq!(the(&dst_bodies, d_id).com, intact_com, "reapplying damage after retune preserves COM");
            assert!(dst_bodies.repair(d_id));
            assert_eq!(the(&dst_bodies, d_id).count, intact_count, "repair after restore_damage must restore full intact panel cells");
        }
        // Part C: `restore_cut` operates directly in local grid coordinates, giving identical cells at solver X=0 vs X=512.
        {
            let mut b0 = Bodies::new();
            let l0 = level(&mut b0);
            let id0 = car(&mut b0, l0);
            let mut b512 = Bodies::new();
            let l512 = level(&mut b512);
            let id512 = car(&mut b512, l512);
            b512.list.iter_mut().find(|b| b.id == id512).unwrap().pos[0] += 512.0;
            let params = [10.49999, 5.0, 9.0, 1.0, 0.0, 0.0, 1.0, 0.0];
            assert!(b0.restore_cut(id0, SKIN_CUT_PLANE, params) > 0);
            assert!(b512.restore_cut(id512, SKIN_CUT_PLANE, params) > 0);
            assert_eq!(the(&b0, id0).cells, the(&b512, id512).cells, "local restore_cut is invariant to solver world position");
        }
        // Part D: Detaching frontBumper BEFORE a structural crop restores identical cells when `restore_cut` runs before `restore_damage`.
        {
            let mut live_b = Bodies::new();
            let l_low = level(&mut live_b);
            let l_id = car(&mut live_b, l_low);
            let front_pos = {
                let b = the(&live_b, l_id);
                let nose = [b.size[0] as f32 - 1.0, b.size[1] as f32 * 0.4, b.size[2] as f32 * 0.5];
                add(b.pos, turn(b.rot, sub(nose, b.com)))
            };
            let parts = live_b.apply_vehicle_impact(VehicleImpact {
                body: live_b.list.iter().position(|b| b.id == l_id).unwrap(),
                point: front_pos,
                outward: [1.0, 0.0, 0.0],
                speed: 140.0,
                push: 40_000.0,
            });
            assert!(parts.iter().any(|p| p.panel == Some(0)), "frontBumper detached before cleave");
            for part in &parts {
                live_b.spawn_detached_part(l_id, part);
            }
            let cut_params = [5.0, 5.0, 9.0, 1.0, 0.0, 0.0, 1.0, 0.0];
            assert!(live_b.restore_cut(l_id, SKIN_CUT_PLANE, cut_params) > 0);
            let orig_occupied = |b: &Body| -> Vec<([i32; 3], Kind)> {
                let mut out = Vec::new();
                for y in 0..b.size[1] {
                    for z in 0..b.size[2] {
                        for x in 0..b.size[0] {
                            let k = b.cells[b.at(x, y, z)];
                            if k != 0 {
                                out.push(([
                                    x as i32 + b.born[0] - b.orig_born[0],
                                    y as i32 + b.born[1] - b.orig_born[1],
                                    z as i32 + b.born[2] - b.orig_born[2],
                                ], k));
                            }
                        }
                    }
                }
                out.sort_unstable();
                out
            };
            let expected_count = the(&live_b, l_id).count;
            let expected_cells = orig_occupied(the(&live_b, l_id));
            let snap_d = live_b.damage_snapshot(l_id).unwrap();

            let mut rec_b = Bodies::new();
            let r_low = level(&mut rec_b);
            let r_id = car(&mut rec_b, r_low);
            assert!(rec_b.restore_cut(r_id, SKIN_CUT_PLANE, cut_params) > 0);
            assert!(rec_b.restore_damage(r_id, &snap_d));
            assert_eq!(the(&rec_b, r_id).count, expected_count, "panel-then-cut recovery preserves exact cell count");
            assert_eq!(orig_occupied(the(&rec_b, r_id)), expected_cells, "panel-then-cut recovery preserves exact world-anchored cells");
        }
    }
}


#[cfg(test)]
#[path = "road_tests.rs"]
mod road_tests;

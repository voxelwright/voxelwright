//! Rung-2 wheel-spin vehicle dynamics, combined-slip Brush/Pacejka tyre curves, load-sensitive `mu(Fz)`,
//! drivetrain/differential, ABS/TC assists, suspension/ARB, and vehicle crash damage (#307, #584, #1497).
use super::super::*;
use super::flyer::{FlyerState, step_flight_lift, step_upright_attitude};
use super::surface::{
    SurfaceClass, kick, material_base_grip, ray_hit, road_contact, surface_class, surface_extra_rr,
    surface_kind_at, surface_slide_ratio, wet_surface_factor,
};
use super::{
    AERO_DRAG, DAMP, DEMAND_THROTTLE, DRIVE_OPPOSE_BLEND, ENGINE_BRAKE, FRONTS, GRIPS, HOLD,
    HOLD_RELEASE, HOLD_SPEED, Live, MAX_FEET, ROAD, ROLL_RESIST, SAG, STOP,
};

/// A slide the driver holds (#2017): the rear slip angle (radians) the front wheels let it reach with the wheel centred
/// and at full lock (a heavy car goes wider), how far and to what wheel angle they catch what goes past it, and how many
/// times over the throttle takes rear grip while it lasts.
const SLIDE_LEAST: f32 = 0.22;
const SLIDE_MOST: f32 = 0.36;
const SLIDE_CATCH: f32 = 1.3;
const SLIDE_RACK: f32 = 1.1;
const SLIDE_CUT: f32 = 2.2;

/// Peak longitudinal slip ratio (10%, Michelin car tyre range 5–15%).
pub const PEAK_SLIP_RATIO: f32 = 0.10;
/// Peak lateral slip angle in radians (~6.6 deg, Michelin car tyre range 4–7 deg).
pub const PEAK_SLIP_ANGLE: f32 = 0.115;
/// Low-speed longitudinal slip denominator floor when drive/brake torque acts (cells/s = 0.8 m/s).
const MIN_ACTIVE_LONG_DENOM: f32 = 8.0;
/// Low-speed longitudinal slip denominator floor when coasting (cells/s = 2.0 m/s).
const MIN_PASSIVE_LONG_DENOM: f32 = 20.0;
/// Low-speed lateral slip denominator floor (cells/s = 1.0 m/s, PhysX `minLatSlipDenominator`).
const MIN_LAT_DENOM: f32 = 10.0;
/// Speed threshold (cells/s, ~5.4 km/h) above which ABS modulates service braking torque.
const ABS_MIN_SPEED: f32 = 15.0;
/// Tire deflation rate once punctured (pressure/s; `1.0 -> 0.0` in ~0.87 s at 120 Hz, deterministic).
pub(crate) const TIRE_DEFLATE_RATE: f32 = 1.15;
/// Corner suspension-reach drop when a tire is completely flat (cells; produces ~8–10 cm actual chassis-corner drop against the ARB & other 3 springs).
pub(crate) const TIRE_FLAT_DROP_CELLS: f32 = 1.20;
/// Additional suspension-reach drop once flat rubber shreds off the rim (cells; adds ~2 cm actual chassis-corner drop).
pub(crate) const TIRE_SHRED_EXTRA_DROP_CELLS: f32 = 0.28;
/// Tire pressure threshold at or below which fast rolling wears through the carcass toward shredding.
pub(crate) const TIRE_FLAT_PRESSURE: f32 = 0.05;
/// Minimum rolling speed (cells/s; 83.33 cells/s = 30 km/h) to accumulate flat-tire shred wear.
pub(crate) const TIRE_SHRED_MIN_SPEED: f32 = 83.33;
/// Cap on shred-wear accumulation rate (cells/s; ~47 km/h) so shredding takes ~4–6 s at >= 30 km/h.
const TIRE_SHRED_RATE_CAP: f32 = 130.0;
/// Accumulated flat-roll distance (cells; 500 cells = 50 m -> ~6.0 s at 30 km/h, ~4.5 s at 40 km/h, ~3.85 s at >= 47 km/h).
pub(crate) const TIRE_SHRED_DIST_CELLS: f32 = 500.0;
/// Inner alloy rim radius fraction of tire outer radius (`radial < TIRE_RIM_RATIO * r_outer` hits rim/hub, not rubber).
pub(crate) const TIRE_RIM_RATIO: f32 = 0.62;
/// Slight tread-crown outer tolerance multiplier for projectile tire-envelope hit detection.
pub(crate) const TIRE_OUTER_MARGIN: f32 = 1.05;

/// Deterministic zero-libm smooth periodic wave in `[-1, 1]` from phase in radians (used for speed-coupled flat wobble).
#[inline]
fn flat_wobble_wave(phase_rad: f32) -> f32 {
    if !phase_rad.is_finite() {
        return 0.0;
    }
    let turns = phase_rad * (0.5 / std::f32::consts::PI);
    let u = turns - turns.floor(); // [0, 1)
    // Smooth odd-symmetric quadratic sine approximation: 0 at 0/0.5/1, +1 at 0.25, -1 at 0.75.
    if u < 0.5 {
        let t = u * 2.0; // [0, 1)
        4.0 * t * (1.0 - t)
    } else {
        let t = (u - 0.5) * 2.0; // [0, 1)
        -4.0 * t * (1.0 - t)
    }
}

/// Drivetrain layout derived from the vehicle's driving feet.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum DrivetrainKind {
    /// Front-wheel drive (only steering wheels drive).
    Fwd,
    /// Rear-wheel drive (only non-steering wheels drive).
    #[default]
    Rwd,
    /// All-wheel drive (both front and rear axles drive, with sport-biased center differential).
    Awd,
}

/// Per-wheel Rung-2 rotational dynamics, slip telemetry, and assist state (#1497).
#[derive(Clone, Copy, Debug)]
pub struct WheelDyn {
    /// Wheel angular velocity about its axle (rad/s; positive = forward roll).
    pub omega: f32,
    /// Effective rolling radius (cells; 10 cells = 1 m), derived from ride height `reach * (1 - SAG)`.
    pub radius: f32,
    /// Combined wheel + reflected driveline rotational inertia `I_w` (kg·cells²).
    pub inertia: f32,
    /// Longitudinal slip ratio `kappa = (omega * r - v_x) / denom` (dimensionless; `+` wheelspin, `-` braking, `-1` locked).
    pub slip_ratio: f32,
    /// Lateral slip angle `alpha = atan2(-v_y, max(|v_x|, MIN_LAT_DENOM))` (radians).
    pub slip_angle: f32,
    /// Load-sensitive grip multiplier `mu(Fz) / mu(Fz_nom)` from the last grounded step.
    pub load_mu: f32,
    /// True when ABS modulated service braking torque on this wheel during the last step.
    pub abs_active: bool,
    /// Fraction of drive torque trimmed by Traction Control (`0..1`) on this wheel.
    pub tc_cut: f32,
    /// Whether this wheel was grounded on the previous step (used for clean touchdown spin sync).
    pub(crate) was_grounded: bool,
    /// Post-solve contact patch forward velocity from the previous grounded step (tracks external kicks/impacts).
    last_vx: f32,
    /// What it carried in the last step over what it carries standing still (`0` off the ground, `4` at most).
    pub(crate) load: f32,
    /// Accumulated angular roll phase in `[0, TAU)` (radians), integrated from `omega * h` so deflation never causes phase jumps (#2168).
    pub(crate) wobble_phase: f32,
    /// The most of each since the page was last told.
    pub(crate) peak: WheelPeaks,
}

/// The most a wheel did since the page was last told (#2017).
#[derive(Clone, Copy, Debug, Default)]
pub struct WheelPeaks {
    /// Slip ratio and slip angle (radians), the largest of either sign.
    pub ratio: f32,
    pub angle: f32,
    /// Combined slip over the slip it grips best at: past `1` the tyre lets go.
    pub over: f32,
    /// How fast the tyre slid over the road, and how fast the wheel met the ground when it last landed (cells/s).
    pub slide: f32,
    pub land: f32,
    /// The share of its torque traction control took.
    pub cut: f32,
}

/// What the body of a car someone drives rubbed along since it last told (`SCRAPE`, #2017): where it rubbed hardest, how
/// fast it slid there (cells/s), how much speed all its rubbing took (cells/s², the most of any step), and on what.
/// Not the road under it or a kerb, nothing loose, and nothing once it is a wreck or no one has steered it for a second.
/// A scrape goes on, so it is told as long as it does and is no blow (`STRUCK`). Nothing told is nothing rubbed.
#[derive(Clone, Copy, Default)]
pub struct Rub {
    pub at: V,
    pub slid: f32,
    pub drag: f32,
    pub kind: Kind,
}
pub(crate) const SCRAPE_WORDS: usize = 7;
/// The rubbing of one step of the solver, on everything the car touches in it: how hard it rubbed `most` on any one.
#[derive(Clone, Copy, Default)]
pub(super) struct Rubbing {
    pub step: u64,
    pub most: f32,
    pub of: Rub,
}

/// Words of one wheel in a `WHEELS` record, and of a whole car (#2017).
pub(crate) const WHEEL_WORDS: usize = 3;
pub(crate) const WHEELS_WORDS: usize = 2 + 4 * WHEEL_WORDS;

/// How fast the road climbs (cells/s) under a wheel that comes down on it at `at` going `v`, by the ground 24 cells on.
/// How hard a wheel lands is how fast it and the road meet: a car that comes down a hill as steep as it falls lands
/// softly, and the fall alone called it hard (#2017). Three looks for each wheel that lands: a road climbs in each third
/// of the way, and what climbs all in one is a wall, a barrier or an edge and says nothing of the road. Read as a hill, a
/// wall in front made a hard landing of a soft one.
pub(crate) fn road_climb(ground: &mut Ground, o: Origin, at: V, v: V) -> f32 {
    const AHEAD: f32 = 24.0;
    const HIGH: f32 = 16.0;
    // (A cell for where the steps of a hill fall, and one for a kerb.)
    const STEPS: f32 = 2.0;
    let speed = v[0].hypot(v[2]);
    if speed < 20.0 {
        return 0.0;
    }
    let (mut up, mut most) = (0.0f32, 0.0f32);
    for third in 1..=3 {
        let on = AHEAD * third as f32 / 3.0;
        let from = add(at, [v[0] / speed * on, HIGH, v[2] / speed * on]);
        let Some(far) = super::surface::ray(ground, o, from, [0.0, -1.0, 0.0], 2.0 * HIGH) else { return 0.0 };
        most = most.max((HIGH - far - up).abs());
        up = HIGH - far;
    }
    if most > up.abs() / 3.0 + STEPS { 0.0 } else { up / AHEAD * speed }
}

/// `v` in steps of `1 / per`, held to a byte.
fn byte(v: f32, per: f32) -> u32 {
    (v * per).round().clamp(0.0, 255.0) as u32
}

/// `v` with its sign, in steps of `1 / per`, held to a byte.
fn signed_byte(v: f32, per: f32) -> u32 {
    (v * per).round().clamp(-127.0, 127.0) as i32 as u32 & 0xff
}

impl WheelDyn {
    #[inline]
    pub const fn new(radius: f32) -> Self {
        Self {
            omega: 0.0,
            radius,
            inertia: 150.0,
            slip_ratio: 0.0,
            slip_angle: 0.0,
            load_mu: 1.0,
            abs_active: false,
            tc_cut: 0.0,
            was_grounded: false,
            last_vx: 0.0,
            load: 0.0,
            wobble_phase: 0.0,
            peak: WheelPeaks { ratio: 0.0, angle: 0.0, over: 0.0, slide: 0.0, land: 0.0, cut: 0.0 },
        }
    }

    /// Keeps the most of a grounded step for the next report. `slide` is how fast the tyre slid over the road.
    #[inline]
    fn note(&mut self, slide: f32) {
        let p = &mut self.peak;
        if self.slip_ratio.abs() > p.ratio.abs() {
            p.ratio = self.slip_ratio;
        }
        if self.slip_angle.abs() > p.angle.abs() {
            p.angle = self.slip_angle;
        }
        p.over = p.over.max(self.slip_ratio.abs() / PEAK_SLIP_RATIO);
        p.slide = p.slide.max(slide);
        p.cut = p.cut.max(self.tc_cut);
    }

    /// The wheel as the page is told it, and its peaks begun again. Three words, low byte first: slip ratio and slip
    /// angle (signed, of 63 and 80), load (of 63), flags (1 on the ground, 2 ABS, 4 traction control, 8 gone) | the rim's speed
    /// (16 bits signed, of 16), slide and landing (cells/s) | slip over the best (of 32), how far `foot`'s spring is
    /// pressed of its reach (of 255), traction control's cut (of 255), the surface.
    fn told(&mut self, foot: &super::Foot, gone: bool) -> [u32; WHEEL_WORDS] {
        let p = std::mem::take(&mut self.peak);
        let down = self.was_grounded;
        let flags = down as u32 | (self.abs_active as u32) << 1 | ((p.cut > 0.05) as u32) << 2 | (gone as u32) << 3;
        let load = if down { self.load } else { 0.0 };
        let rim = (self.omega * self.radius * 16.0).round().clamp(-32767.0, 32767.0) as i32 as u32 & 0xffff;
        [
            signed_byte(p.ratio, 63.0) | signed_byte(p.angle, 80.0) << 8 | byte(load, 63.0) << 16 | flags << 24,
            rim | byte(p.slide, 1.0) << 16 | byte(p.land, 1.0) << 24,
            byte(p.over, 32.0)
                | byte(foot.pressed / foot.reach.max(1e-3), 255.0) << 8
                | byte(p.cut, 255.0) << 16
                | (foot.surf_class as u32) << 24,
        ]
    }

    #[inline]
    pub fn radius_from_reach(reach: f32) -> f32 {
        (reach * (1.0 - SAG)).clamp(1.8, 6.0)
    }

    #[inline]
    pub fn reset_motion(&mut self) {
        self.omega = 0.0;
        self.slip_ratio = 0.0;
        self.slip_angle = 0.0;
        self.load_mu = 1.0;
        self.abs_active = false;
        self.tc_cut = 0.0;
        self.was_grounded = false;
        self.last_vx = 0.0;
        self.load = 0.0;
        self.wobble_phase = 0.0;
        self.peak = WheelPeaks::default();
    }
}

impl Default for WheelDyn {
    fn default() -> Self {
        Self::new(3.3)
    }
}

/// State unique to rolling wheeled vehicles (`Archetype::Vehicle`): Rung-2 wheel spin, drivetrain,
/// assists (ABS/TC), steering, handling traits, road plane, burnout/launch/boost, crash damage, and pilot.
pub struct VehicleState {
    /// Progressive steering input (-1..1) and current front steering angle (radians).
    pub steer_now: f32,
    pub steer_rad: f32,
    /// Handbrake-initiated power slide, 0..1. Fades while the driver holds the same turn.
    pub(crate) drift: f32,
    /// Which way the driver steered (-1 or 1) when the handbrake last began a slide: it is held only by steering that way.
    pub(crate) drift_way: f32,
    /// The driver holds, steers and catches a slide (#2017), or it goes as it did before (the Race Tuner's `slideHold`).
    pub(crate) slides: bool,
    /// It goes through a fence or a pane it has the energy for (#2017), or stops at it as it did before (the Race Tuner's
    /// `breakThrough`).
    pub(crate) breaks: bool,
    /// Explicit handling traits (`0..1`), decoupled from `top` and `wheelbase` (#307 box 19).
    pub sport: f32,
    pub heavy: f32,
    /// Derived wheelbase along chassis forward axis (cells).
    pub wheelbase: f32,
    /// Drivetrain layout (FWD / RWD / AWD) derived from driving feet.
    pub drivetrain: DrivetrainKind,
    /// Per-wheel Rung-2 rotational dynamics & slip telemetry (indexed by foot index `0..MAX_FEET`).
    pub wheels: [WheelDyn; MAX_FEET],
    /// Someone has given it an order since a pilot last had it, and its wheels moved since they were last told (#2017).
    pub(crate) driven: bool,
    pub(crate) untold: bool,
    pub(crate) rub: Rub,
    pub(super) rubbing: Rubbing,
    /// Anti-lock braking system enabled (default `true`; modulates brake torque near peak slip ratio).
    pub abs_enabled: bool,
    /// Traction control enabled (default `true`; trims excessive drive wheelspin above peak slip).
    pub tc_enabled: bool,
    /// Optional explicit limited-slip differential locking factor (`0..0.95`); `None` derives from `sport`.
    pub lsd_lock_override: Option<f32>,
    /// True if any wheel triggered ABS modulation on the last step.
    pub abs_active: bool,
    /// True if any driven wheel triggered TC torque trim on the last step.
    pub tc_active: bool,
    /// Maximum combined friction-ellipse norm across grounded wheels on the last step (diagnostic for tests).
    #[cfg(test)]
    pub(crate) last_max_ellipse: f32,
    /// Burnout launch control: charge built holding throttle + handbrake stationary/slow, and the 0.8 s launch surge.
    pub burnout_charge: f32,
    pub launch_timer: f32,
    pub(super) launch_power: f32,
    /// Nitrous / turbo boost: driver request, rechargeable reserve (0..1), active boost flag, recharge cooldown, and air time.
    pub boost_ask: bool,
    pub boost_fuel: f32,
    pub boost_on: bool,
    /// Peak road texture since the last LIVE report, in thirds.
    pub(crate) road_pulse: u32,
    pub(super) boost_cd: f32,
    pub(super) air_time: f32,
    pub overturned: f32,
    /// Optional per-vehicle rain wetness override (0..1; combined with core `Bodies::rain_intensity` via max),
    /// optional explicit surface grip override (<= 0 uses live per-wheel `Ground`), and mean dry base grip.
    pub wetness: f32,
    pub surface_grip: f32,
    pub surf_base: f32,
    /// Last resolved 2D road plane slopes `(road_grade, road_cross)` held/decayed across rank-1 or diagonal contacts.
    pub(super) road_grade: f32,
    pub(super) road_cross: f32,
    /// Wheels gone (bit `i` for foot `i` of the first eight): knocked off in a crash or carved off.
    pub detached_wheels: u8,
    /// Wheels permanently missing because a carve removed their mounts.
    pub(crate) carved_wheels: u8,
    /// What each of the first four wheels can still take (`1.0` whole, `0.0` sheared off).
    pub wheel_health: [f32; 4],
    /// Per-wheel tire air pressure (`1.0` fully inflated -> `0.0` completely flat), indexed by foot index `0..4` (#2168).
    pub tire_pressure: [f32; 4],
    /// 4-bit mask of punctured tires (`1 << foot_idx`) actively bleeding pressure (#2168).
    pub tire_punctured: u8,
    /// 4-bit mask of shredded tires (`1 << foot_idx`) riding on the bare alloy rim (#2168).
    pub tire_shredded: u8,
    /// Accumulated flat-roll distance (cells) at speed >= 30 km/h toward shredding each tire (#2168).
    pub(crate) tire_flat_dist: [f32; 4],
    /// Breakaway body panels detached (`0..5` bits: `0=frontBumper, 1=rearBumper, 2=hood, 3=trunk, 4=doorL, 5=doorR`, #584).
    pub detached_panels: u8,
    /// Breakaway panels permanently gone because a subsequent carve cropped away their mounting cells (#1141).
    pub(crate) carved_panels: u8,
    /// Remaining structural integrity of each breakaway body panel (`1.0` intact, `0.0` detached, #584).
    pub panel_health: [f32; 6],
    /// Coarse 10 cm cells cleared from the parent chassis when each breakaway panel detached, kept for `repair()` (#1141).
    pub(crate) detached_panel_cells: [Vec<([usize; 3], Kind)>; 6],
    /// Remaining seconds of electrical powertrain stall caused by live wire / flooded electrical arcs (#601).
    pub elec_stall: f32,
    /// Driven along a line by the solver itself (#712, pilot.rs), until taken off.
    pub pilot: Option<Box<super::super::pilot::Pilot>>,
    /// The wheel angle the pilot asked this substep (radians), set in place of the steering the motor works out.
    pub(super) pilot_steer: Option<f32>,
    /// Optional flight/hover state if a vehicle motor also carries `hover > 0` or `lift > 0`.
    pub flight: Option<FlyerState>,
}

/// Where a vehicle's two axles are along the way it drives (its grid's cells), and how many wheels each has (#2017).
#[derive(Clone, Copy, PartialEq)]
pub(super) struct Axles {
    /// The middle of all its wheels: one ahead of it is of the front axle.
    mid: f32,
    ahead: (f32, f32),
    behind: (f32, f32),
}

impl Axles {
    /// `None` where no wheel stands ahead of another.
    pub(super) fn of(feet: &[super::Foot], front: u8) -> Option<Self> {
        let along = |f: &super::Foot| dot(f.at, FRONTS[front as usize]);
        let mid = feet.iter().map(along).sum::<f32>() / feet.len().max(1) as f32;
        let mean = |ahead: bool| {
            let (sum, n) = feet.iter().map(along).filter(|&a| (a > mid) == ahead).fold((0.0, 0.0), |(s, n), a| (s + a, n + 1.0));
            (sum / f32::max(n, 1.0), n)
        };
        let (ahead, behind) = (mean(true), mean(false));
        (ahead.1 > 0.0 && behind.1 > 0.0 && ahead.0 - behind.0 > 1.0).then_some(Self { mid, ahead, behind })
    }

    /// Where its weight must be along the way it drives for the front axle to carry `share` of it.
    pub(super) fn middle(&self, share: f32) -> f32 {
        self.behind.0 + share * (self.ahead.0 - self.behind.0)
    }

    /// What a wheel at `along` carries standing still, against an even part each, with `share` on the front axle.
    fn carries(&self, along: f32, share: f32) -> f32 {
        let (part, n) = if along > self.mid { (share, self.ahead.1) } else { (1.0 - share, self.behind.1) };
        part * (self.ahead.1 + self.behind.1) / n
    }
}

impl VehicleState {
    pub fn from_motor(
        feet: &[super::Foot],
        front: u8,
        sport: f32,
        heavy: f32,
        hover: f32,
        lift: f32,
    ) -> Self {
        let fwd = FRONTS[front as usize];
        let (mut lo, mut hi) = (f32::MAX, f32::MIN);
        let (mut has_front_drv, mut has_rear_drv) = (false, false);
        let mut wheels = [WheelDyn::default(); MAX_FEET];
        for (i, f) in feet.iter().enumerate().take(MAX_FEET) {
            let along = dot(f.at, fwd);
            lo = lo.min(along);
            hi = hi.max(along);
            wheels[i] = WheelDyn::new(WheelDyn::radius_from_reach(f.reach));
            if f.drives {
                if f.steers {
                    has_front_drv = true;
                } else {
                    has_rear_drv = true;
                }
            }
        }
        let wheelbase = if hi > lo { hi - lo } else { 28.0 };
        let drivetrain = match (has_front_drv, has_rear_drv) {
            (true, true) => DrivetrainKind::Awd,
            (true, false) => DrivetrainKind::Fwd,
            _ => DrivetrainKind::Rwd,
        };
        let flight = FlyerState::retune_opt(None, hover, lift);
        Self {
            steer_now: 0.0,
            steer_rad: 0.0,
            drift: 0.0,
            drift_way: 0.0,
            slides: true,
            breaks: true,
            sport,
            heavy,
            wheelbase,
            drivetrain,
            wheels,
            driven: false,
            untold: false,
            rub: Rub::default(),
            rubbing: Rubbing::default(),
            abs_enabled: true,
            tc_enabled: true,
            lsd_lock_override: None,
            abs_active: false,
            tc_active: false,
            #[cfg(test)]
            last_max_ellipse: 0.0,
            burnout_charge: 0.0,
            launch_timer: 0.0,
            launch_power: 0.0,
            boost_ask: false,
            boost_fuel: 1.0,
            boost_on: false,
            road_pulse: 0,
            boost_cd: 0.0,
            air_time: 0.0,
            overturned: 0.0,
            wetness: 0.0,
            surface_grip: 0.0,
            surf_base: 1.0,
            road_grade: 0.0,
            road_cross: 0.0,
            detached_wheels: 0,
            carved_wheels: 0,
            wheel_health: [1.0; 4],
            tire_pressure: [1.0; 4],
            tire_punctured: 0,
            tire_shredded: 0,
            tire_flat_dist: [0.0; 4],
            detached_panels: 0,
            carved_panels: 0,
            panel_health: [1.0; 6],
            detached_panel_cells: std::array::from_fn(|_| Vec::new()),
            elec_stall: 0.0,
            pilot: None,
            pilot_steer: None,
            flight,
        }
    }

    /// Updates motor-derived fields in place when an existing vehicle receives a new motor (#1497).
    /// Preserves live runtime state (`pilot`, `elec_stall`, `wetness`, `surface_grip`, `boost_*`,
    /// `overturned`, `air_time`, assist overrides, saved repairable panel cells, flight `aloft`/roll,
    /// and per-wheel spin `omega`) while resetting only what `Live::set` historically cleared.
    pub fn retune_from_motor(
        &mut self,
        feet: &[super::Foot],
        front: u8,
        sport: f32,
        heavy: f32,
        hover: f32,
        lift: f32,
    ) {
        let fwd = FRONTS[front as usize];
        let (mut lo, mut hi) = (f32::MAX, f32::MIN);
        let (mut has_front_drv, mut has_rear_drv) = (false, false);
        for (i, w) in self.wheels.iter_mut().enumerate() {
            if let Some(f) = feet.get(i) {
                let along = dot(f.at, fwd);
                lo = lo.min(along);
                hi = hi.max(along);
                w.radius = WheelDyn::radius_from_reach(f.reach);
                if f.drives {
                    if f.steers {
                        has_front_drv = true;
                    } else {
                        has_rear_drv = true;
                    }
                }
            } else {
                *w = WheelDyn::default();
            }
        }
        self.wheelbase = if hi > lo { hi - lo } else { 28.0 };
        self.drivetrain = match (has_front_drv, has_rear_drv) {
            (true, true) => DrivetrainKind::Awd,
            (true, false) => DrivetrainKind::Fwd,
            _ => DrivetrainKind::Rwd,
        };
        self.sport = sport;
        self.heavy = heavy;
        self.flight = FlyerState::retune_opt(self.flight, hover, lift);
        self.detached_wheels = 0;
        self.carved_wheels = 0;
        self.wheel_health = [1.0; 4];
        self.tire_pressure = [1.0; 4];
        self.tire_punctured = 0;
        self.tire_shredded = 0;
        self.tire_flat_dist = [0.0; 4];
        self.detached_panels = 0;
        self.panel_health = [1.0; 6];
        self.steer_rad = 0.0;
        self.drift = 0.0;
        self.road_grade = 0.0;
        self.road_cross = 0.0;
    }

    /// Someone took the wheel: from here it says what its tyres do, and nothing of what they did before. An order to a
    /// car that its pilot still steers takes nothing.
    pub(super) fn taken(&mut self) {
        if !self.driven && self.pilot.is_none() {
            self.driven = true;
            self.untold = false;
            self.rub = Rub::default();
            self.wheels.iter_mut().for_each(|w| w.peak = WheelPeaks::default());
        }
    }

    /// Whether it says what its tyres do. Traffic follows its pilot along a line, and nobody hears its tyres.
    #[inline]
    pub(super) fn tells(&self) -> bool {
        self.driven && self.pilot.is_none()
    }

    /// What the car `id` tells of its first four wheels since it last told (`WHEELS`, #2017): its id, how many of them it
    /// has and how many of all its wheels are `on` the ground (from bit 8), and `WheelDyn::told` of each.
    pub(super) fn tell_wheels(&mut self, id: u32, feet: &[super::Foot], on: u32) -> [u32; WHEELS_WORDS] {
        self.untold = false;
        let mut words = [0u32; WHEELS_WORDS];
        (words[0], words[1]) = (id, feet.len().min(4) as u32 | on << 8);
        for (i, foot) in feet.iter().enumerate().take(4) {
            let gone = self.wheel_detached(i);
            words[2 + i * WHEEL_WORDS..][..WHEEL_WORDS].copy_from_slice(&self.wheels[i].told(foot, gone));
        }
        words
    }

    #[inline]
    pub fn wheel_detached(&self, index: usize) -> bool {
        index < 8 && (self.detached_wheels & (1u8 << index)) != 0
    }

    #[inline]
    pub fn tire_punctured(&self, index: usize) -> bool {
        index < 4 && (self.tire_punctured & (1u8 << index)) != 0
    }

    #[inline]
    pub fn tire_shredded(&self, index: usize) -> bool {
        index < 4 && (self.tire_shredded & (1u8 << index)) != 0
    }

    /// True while any attached punctured tire is still bleeding air toward `0.0` (keeps parked cars awake until settled).
    #[inline]
    pub fn has_deflating_tire(&self) -> bool {
        for i in 0..4 {
            if !self.wheel_detached(i) && self.tire_punctured(i) && self.tire_pressure[i] > 0.0 {
                return true;
            }
        }
        false
    }

    /// True if any tire has lost air, been punctured, or been shredded to the bare rim.
    #[inline]
    pub fn has_tire_damage(&self) -> bool {
        self.tire_punctured != 0 || self.tire_shredded != 0 || self.tire_pressure.iter().any(|&p| p < 0.999)
    }

    /// Ride-height / effective outer-radius drop (cells) for wheel `index` due to deflation and shredding.
    #[inline]
    pub fn tire_radius_drop(&self, index: usize, nominal_reach: f32) -> f32 {
        if index >= 4 || self.wheel_detached(index) {
            return 0.0;
        }
        let shredded = self.tire_shredded(index);
        let deflate = if shredded { 1.0 } else { (1.0 - self.tire_pressure[index]).clamp(0.0, 1.0) };
        let drop = TIRE_FLAT_DROP_CELLS * deflate + if shredded { TIRE_SHRED_EXTRA_DROP_CELLS } else { 0.0 };
        drop.min((nominal_reach * 0.42).max(0.0))
    }

    /// Effective suspension ray reach (cells) after accounting for tire deflation & bare-rim shredding.
    #[inline]
    pub fn effective_foot_reach(&self, index: usize, nominal_reach: f32) -> f32 {
        (nominal_reach - self.tire_radius_drop(index, nominal_reach)).max(1.0)
    }

    /// Punctures intact wheel `index` (`0..4`). Returns `true` only on a new puncture; rejects detached,
    /// already-punctured, already-flat, and already-shredded wheels so repeat shots never re-trigger deflation SFX.
    pub fn puncture_tire(&mut self, index: usize, feet_len: usize) -> bool {
        if index >= 4
            || index >= feet_len
            || self.wheel_detached(index)
            || self.tire_shredded(index)
            || self.tire_punctured(index)
            || self.tire_pressure[index] <= 0.0
        {
            return false;
        }
        self.tire_punctured |= 1u8 << index;
        true
    }

    /// Tests a point in chassis local grid coordinates against all attached wheels' rubber tire annuli
    /// (`[TIRE_RIM_RATIO * r_outer, TIRE_OUTER_MARGIN * r_outer]`), returning the struck foot index `0..4`.
    /// Hits inside the inner alloy rim radius (`< TIRE_RIM_RATIO * r_outer`), outside the tire crown,
    /// on detached wheels, or on already-shredded bare rims return `None`.
    pub fn tire_hit_local(&self, feet: &[super::Foot], front: u8, local_grid: V) -> Option<usize> {
        if local_grid.iter().any(|v| !v.is_finite()) {
            return None;
        }
        let local_fwd = FRONTS[(front & 3) as usize];
        let local_right = [-local_fwd[2], 0.0, local_fwd[0]];
        let (st_sin, st_cos) = self.steer_rad.sin_cos();
        let mut best: Option<(usize, f32)> = None;
        for (i, foot) in feet.iter().enumerate().take(4) {
            if self.wheel_detached(i) || self.tire_shredded(i) {
                continue;
            }
            let r_outer = WheelDyn::radius_from_reach(foot.reach);
            let r_rim = r_outer * TIRE_RIM_RATIO;
            let half_width = (r_outer * 0.45).clamp(1.2, 2.6);
            let susp_off = if foot.road.is_finite() {
                foot.pressed - SAG * foot.reach
            } else {
                0.0
            };
            let hub = [foot.at[0], foot.at[1] + susp_off, foot.at[2]];
            let d = sub(local_grid, hub);
            let (wheel_fwd, wheel_axle) = if foot.steers {
                (
                    add(scale(local_fwd, st_cos), scale(local_right, st_sin)),
                    sub(scale(local_right, st_cos), scale(local_fwd, st_sin)),
                )
            } else {
                (local_fwd, local_right)
            };
            let axial = dot(d, wheel_axle).abs();
            if axial > half_width {
                continue;
            }
            let dx = dot(d, wheel_fwd);
            let dy = d[1];
            let radial = (dx * dx + dy * dy).sqrt();
            if radial < r_rim || radial > r_outer * TIRE_OUTER_MARGIN {
                continue;
            }
            let d2 = dot(d, d);
            if best.is_none_or(|(_, prev_d2)| d2 < prev_d2) {
                best = Some((i, d2));
            }
        }
        best.map(|(i, _)| i)
    }

    #[inline]
    pub fn is_stalled(&self) -> bool {
        self.elec_stall > 0.0
    }

    pub fn reset_on_place(&mut self) {
        (self.steer_now, self.steer_rad) = (0.0, 0.0);
        self.drift = 0.0;
        (self.burnout_charge, self.launch_timer, self.launch_power) = (0.0, 0.0, 0.0);
        (self.boost_ask, self.boost_on, self.boost_cd, self.air_time, self.overturned) =
            (false, false, 0.0, 0.0, 0.0);
        self.wetness = 0.0;
        self.rub = Rub::default();
        self.road_pulse = 0;
        self.elec_stall = 0.0;
        self.surf_base = 1.0;
        (self.road_grade, self.road_cross) = (0.0, 0.0);
        self.abs_active = false;
        self.tc_active = false;
        for w in &mut self.wheels {
            w.reset_motion();
        }
    }

    pub fn reset_on_sleep(&mut self) {
        self.drift = 0.0;
        self.wetness = 0.0;
        self.abs_active = false;
        self.tc_active = false;
        for w in &mut self.wheels {
            w.reset_motion();
        }
    }
}

/// Load-sensitive friction multiplier `mu(Fz) / mu(Fz_nom)` (Milliken/Michelin: ~−10% μ when load doubles).
/// Normalized to `1.0` at nominal static corner load `load_ratio == 1.0`, bounded to `[0.75, 1.10]`.
/// Because `Fz * load_sensitivity(Fz / Fz_nom)` is strictly concave in `Fz`, lateral/longitudinal load
/// transfer reduces total axle grip, so front/rear ARB balance and `living_mass` COM physically tune
/// understeer vs oversteer.
#[inline]
pub(crate) fn load_sensitivity(load_ratio: f32) -> f32 {
    if !load_ratio.is_finite() || load_ratio <= 0.0 {
        return 1.0;
    }
    (1.0 - 0.10 * (load_ratio - 1.0)).clamp(0.75, 1.10)
}

/// Combined-slip Brush / Pacejka tyre friction envelope `phi(sigma)` in `[0, 1]` (#1497):
/// - `sigma <= 1.0`: cubic Brush adhesion curve `1 - (1 - sigma)^3` (initial slope 3, C1-smooth peak `phi(1) = 1`, `phi'(1) = 0`).
/// - `sigma > 1.0`: progressive breakaway from peak friction `1.0` toward sliding friction `slide_ratio`
///   (`~0.86` dry asphalt, Wong peak/slide 1.07–1.20; lower on wet road, wet paint, curb, and off-road).
///
/// Zero `sin`/`atan`/`exp`/`pow` calls for hot-loop Wasm speed.
#[inline]
pub(crate) fn brush_tyre_envelope(sigma: f32, slide_ratio: f32) -> f32 {
    if !sigma.is_finite() || sigma <= 0.0 {
        return 0.0;
    }
    if sigma <= 1.0 {
        let u = 1.0 - sigma;
        1.0 - u * u * u
    } else {
        let e = sigma - 1.0;
        let sr = slide_ratio.clamp(0.45, 0.98);
        sr + (1.0 - sr) / (1.0 + 0.65 * e * e)
    }
}

/// Continuous Gershgorin-bounded lateral effective mass for simultaneous Jacobi wheel-grip updates.
/// Keeps `lat_mass * row_sum <= 1.0` for upright two-wheelers (zero oscillation) and `<= 1.85 < 2.0`
/// for cars (guaranteed `rho(I - D*G) < 1`, untouched below `share * row_sum <= 1.85`, continuous at `1.85`).
#[inline]
pub(crate) fn lateral_effective_mass(share: f32, row_sum: f32, upright: f32) -> f32 {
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
pub(crate) fn project_friction_ellipse(
    want_long: f32,
    want_lat: f32,
    long_cap: f32,
    lat_cap: f32,
    braking: bool,
) -> (f32, f32) {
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
        0 => (span(size[0], s0, s1), span(size[2], w0, w1)),
        1 => (span(size[0], 1.0 - s1, 1.0 - s0), span(size[2], 1.0 - w1, 1.0 - w0)),
        2 => (span(size[0], 1.0 - w1, 1.0 - w0), span(size[2], s0, s1)),
        _ => (span(size[0], w0, w1), span(size[2], 1.0 - s1, 1.0 - s0)),
    };
    ([xa, ya, za], [xb, yb, zb])
}

/// Maps a breakaway panel's original uncropped coarse bounding box into `b`'s current cropped local grid (#1151).
pub(super) fn panel_box_in_current(b: &Body, front: u8, panel_idx: usize) -> ([usize; 3], [usize; 3]) {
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

/// How far a crash pushes a vehicle's hull in (`Hull::crush_local`, cells), from how fast it closed on what it hit
/// (cells a second) and its impulse: nothing under 35 cells a second (12.6 km/h), up to 2.32 cells (23 cm).
fn crush_depth_for_impact(closing_speed: f32, push: f32) -> f32 {
    if !closing_speed.is_finite() || closing_speed < super::CRUSH_FROM || !push.is_finite() || push <= 0.0 {
        return 0.0;
    }
    knock_cells(closing_speed, push) * 0.9
}

fn knock_cells(closing_speed: f32, push: f32) -> f32 {
    0.08 + 2.5 * impact_severity(closing_speed, push)
}

const BEYOND_FROM: f32 = 128.0;
const BEYOND_MOST: f32 = 348.0;
const BEYOND_CELLS: f32 = 2.3;

/// How far a hit pushes a vehicle's crash field in, in cells (#731, single Rust owner).
pub(crate) fn crush_cells(closing_speed: f32, push: f32) -> f32 {
    let speed = if closing_speed.is_finite() { closing_speed } else { 0.0 };
    let beyond = (speed.min(BEYOND_MOST) - BEYOND_FROM).max(0.0) / 110.0;
    knock_cells(closing_speed, push) + BEYOND_CELLS * beyond
}

/// 0..1 for how hard a hit was, from how fast it closed (cells a second) and its impulse.
pub(crate) fn impact_severity(closing_speed: f32, push: f32) -> f32 {
    ((closing_speed - 18.0) / 110.0).clamp(0.0, 1.0) * (0.85 + 0.15 * push / (push + 8000.0))
}

/// Computes a wheel's local voxel bounding box `(min, max)` in chassis grid coordinates.
fn wheel_local_box(feet: &[super::Foot], front: u8, b: &Body, index: usize) -> ([usize; 3], [usize; 3]) {
    let foot = &feet[index];
    let along_x = front < 2;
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

/// Crash impact handler for rolling vehicles (#332, #584, #1141).
pub(super) fn apply_vehicle_impact_inner(
    live: &mut Live,
    veh: &mut VehicleState,
    b: &Body,
    impact: super::VehicleImpact,
) -> Vec<super::DetachedPart> {
    let super::VehicleImpact { point, outward, speed: impact_speed, push, .. } = impact;
    let mut detached = Vec::new();
    if live.hull.is_none()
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
        if let Some(hull) = &mut live.hull {
            hull.crush_local(local_norm, hull_depth);
        }
    }

    let tough = live.tough.max(40.0);
    let mass_mod = 0.85 + 0.15 * (push / (push + 8000.0));

    let build_part = |wheel: u8, panel: Option<u8>, local_box: ([usize; 3], [usize; 3]), eject_up: f32| -> super::DetachedPart {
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
        super::DetachedPart { wheel, panel, local_box, world_pos, rot: b.rot, vel, spin }
    };

    // Breakaway body panels for 4-wheel vehicles (`impact_speed > tough * 0.48`, #584).
    let panel_limit = tough * 0.48;
    if live.upright == 0.0 && live.feet.len() >= 4 && impact_speed > panel_limit {
        let p_excess = (impact_speed - panel_limit) / (tough * 0.34);
        let p_damage = (p_excess * p_excess * mass_mod).max(0.0);
        let local_fwd = FRONTS[live.front as usize];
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
            if (veh.detached_panels & (1u8 << p_idx)) != 0 {
                continue;
            }
            let local_box = panel_box_in_current(b, live.front, p_idx);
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
            veh.panel_health[p_idx] = (veh.panel_health[p_idx] - p_damage * weight * fragility).max(0.0);
            if veh.panel_health[p_idx] <= 0.0 {
                veh.detached_panels |= 1u8 << p_idx;
                detached.push(build_part(u8::MAX, Some(p_idx as u8), local_box, 14.0));
            }
        }
    }

    let quiet_limit = tough * 0.55;
    if impact_speed <= quiet_limit || live.upright > 0.0 || live.feet.len() < 2 {
        return detached;
    }
    let excess = (impact_speed - quiet_limit) / (tough * 0.65);
    let damage = (excess * excess * mass_mod).max(0.0);

    let wheel_count = live.feet.len().min(4);
    for i in 0..wheel_count {
        if veh.wheel_detached(i) {
            continue;
        }
        let foot_at = live.feet[i].at;
        let wheel_r = (live.feet[i].reach * 1.35).max(5.5);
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
        veh.wheel_health[i] = (veh.wheel_health[i] - damage * prox).max(0.0);
        if veh.wheel_health[i] <= 0.0 {
            veh.detached_wheels |= 1u8 << i;
            live.on = live.on.saturating_sub(u32::from(live.feet[i].road.is_finite()));
            live.feet[i].pressed = 0.0;
            live.feet[i].road = f32::NAN;
            live.feet[i].rise = 0.0;
            veh.wheels[i].reset_motion();
            let local_box = wheel_local_box(&live.feet, live.front, b, i);
            detached.push(build_part(i as u8, None, local_box, 12.0));
        }
    }

    detached
}

/// Clears a detached breakaway panel's coarse cells (plus any stranded disconnected slivers) from `src`,
/// storing the removed cells in `veh.detached_panel_cells[panel_idx]` for `repair()` (#1141, #1151).
pub(super) fn clear_panel_cells_from_body(
    src: &mut Body,
    panel_idx: usize,
    mut cleared: Vec<([usize; 3], Kind)>,
) -> bool {
    const MIN_CHASSIS_CELLS: usize = 16;
    if cleared.is_empty() || src.count.saturating_sub(cleared.len()) < MIN_CHASSIS_CELLS {
        return false;
    }
    for &(c, _) in &cleared {
        let idx = src.at(c[0], c[1], c[2]);
        src.cells[idx] = 0;
    }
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
    if let Some(veh) = src.live.as_mut().and_then(|l| l.vehicle_mut()) {
        let slot = panel_idx.min(5);
        veh.detached_panel_cells[slot].extend(cleared);
    }
    super::super::carve::refresh_panel_geometry(src);
    true
}

/// Runs the autonomous lane pilot for a rolling vehicle if attached (#712).
fn fly_pilot(live: &mut Live, veh: &mut VehicleState, b: &Body, o: Origin, h: f32) {
    veh.pilot_steer = None;
    let Some(pilot) = veh.pilot.as_mut() else { return };
    let front = turn(b.rot, FRONTS[live.front as usize]);
    let flat = if front[0] * front[0] + front[2] * front[2] > 1e-3 {
        unit([front[0], 0.0, front[2]])
    } else {
        [live.heading.cos(), 0.0, live.heading.sin()]
    };
    let (sum, n) = live
        .feet
        .iter()
        .filter(|f| f.steers)
        .fold((0.0f32, 0.0f32), |(s, c), f| {
            (s + dot(sub(f.at, b.com), FRONTS[live.front as usize]), c + 1.0)
        });
    let ahead = if n > 0.0 { sum / n } else { 0.5 * veh.wheelbase };
    let at = o.world(add(b.pos, scale(flat, ahead)));
    let (wheel, go) = pilot.fly([at[0], at[2]], [b.vel[0], b.vel[2]], -b.spin[1], veh.wheelbase.max(1.0), h);
    veh.pilot_steer = Some(wheel);
    (live.go, live.turn, live.rise) = (go, (wheel / live.steer.max(1e-3)).clamp(-1.0, 1.0), 0.0);
    live.heard = 0.0;
}

/// Stack-allocated per-wheel patch scratch for zero-allocation Rung-2 wheel solving (`MAX_FEET = 16`).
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
    /// The most it may press with.
    most: f32,
    base: f32,
    surf: f32,
    surf_class: SurfaceClass,
    water_drag: f32,
    load_mu: f32,
    base_most: f32,
    along: f32,
    v_lat: f32,
    drive_force: f32,
    brake_force: f32,
    caliper_force: f32,
    chassis_drag_j: f32,
    omega_free: f32,
    radius: f32,
    inertia: f32,
    slip_ratio: f32,
    slip_angle: f32,
    slide_ratio: f32,
    want_long: f32,
    long_cap: f32,
    lat_cap: f32,
    lat_curve_cap: f32,
    tire_long_mul: f32,
    tire_lat_mul: f32,
    tire_extra_rr: f32,
    braking_mode: bool,
    caliper_clamped: bool,
    steers: bool,
    drives: bool,
}

const EMPTY_WHEEL: WheelPatch = WheelPatch {
    foot_idx: 0,
    r: [0.0; 3],
    at_long: [0.0; 3],
    at_lat: [0.0; 3],
    wheel: [1.0, 0.0, 0.0],
    across: [0.0, 0.0, 1.0],
    local_along: 0.0,
    local_lat: 0.0,
    pressed: 0.0,
    spring: 0.0,
    damp: 0.0,
    v_up: 0.0,
    press: 0.0,
    most: 0.0,
    base: 1.0,
    surf: 1.0,
    surf_class: SurfaceClass::Asphalt,
    water_drag: 0.0,
    load_mu: 1.0,
    base_most: 0.0,
    along: 0.0,
    v_lat: 0.0,
    drive_force: 0.0,
    brake_force: 0.0,
    caliper_force: 0.0,
    chassis_drag_j: 0.0,
    omega_free: 0.0,
    radius: 3.3,
    inertia: 150.0,
    slip_ratio: 0.0,
    slip_angle: 0.0,
    slide_ratio: 0.86,
    want_long: 0.0,
    long_cap: 0.0,
    lat_cap: 0.0,
    lat_curve_cap: 0.0,
    tire_long_mul: 1.0,
    tire_lat_mul: 1.0,
    tire_extra_rr: 0.0,
    braking_mode: false,
    caliper_clamped: false,
    steers: false,
    drives: false,
};

/// Full Rung-2 motor step for `Archetype::Vehicle` (#1497).
pub(super) fn step_vehicle(
    live: &mut Live,
    veh: &mut VehicleState,
    b: &mut Body,
    ground: &mut Ground,
    o: Origin,
    rain_intensity: f32,
    h: f32,
) {
    fly_pilot(live, veh, b, o, h);
    live.heard += h;
    let tells = veh.tells();
    veh.untold = tells;
    let told = live.heard < HOLD;
    if !told {
        veh.wetness = 0.0;
    }
    let (go, turning, raw_rise) = if told { (live.go, live.turn, live.rise) } else { (0.0, 0.0, 0.0) };
    let side = if told { live.side } else { 0.0 };
    let flies = veh.flight.is_some_and(|fl| fl.can_fly());
    let rise = if veh.flight.is_some_and(|fl| fl.hover > 0.0 && fl.lift == 0.0) {
        0.0
    } else {
        raw_rise
    };
    let aloft = veh.flight.is_some_and(|fl| fl.can_fly() && fl.aloft);

    let mass = 1.0 / b.inv_mass;
    let front = turn(b.rot, FRONTS[live.front as usize]);
    let flat = if front[0] * front[0] + front[2] * front[2] > 1e-3 {
        unit([front[0], 0.0, front[2]])
    } else {
        [live.heading.cos(), 0.0, live.heading.sin()]
    };
    let right = [-flat[2], 0.0, flat[0]];

    let attached_count = (0..live.feet.len()).filter(|&i| !veh.wheel_detached(i)).count();

    // Progressive deterministic deflation of punctured tires (`1.0 -> 0.0` at 120 Hz fixed step, zero RNG, #2168).
    for idx in 0..live.feet.len().min(4) {
        if veh.wheel_detached(idx) {
            continue;
        }
        if veh.tire_shredded(idx) {
            veh.tire_pressure[idx] = 0.0;
            veh.tire_punctured |= 1u8 << idx;
        } else if veh.tire_punctured(idx) && veh.tire_pressure[idx] > 0.0 {
            veh.tire_pressure[idx] = (veh.tire_pressure[idx] - TIRE_DEFLATE_RATE * h).max(0.0);
        }
    }

    // Fit 2D road plane y = road_grade * along + road_cross * across + c through grounded attached feet.
    let (share_on, road_grade, road_cross) = {
        let [k, a, r, y, aa, rr, ar, ay, ry] = live
            .feet
            .iter()
            .enumerate()
            .filter(|&(idx, f)| !veh.wheel_detached(idx) && f.road.is_finite())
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
        if k > 0.0 {
            let sa = aa - a * a / k;
            let sr = rr - r * r / k;
            let sar = ar - a * r / k;
            let say = ay - a * y / k;
            let sry = ry - r * y / k;
            let det = sa * sr - sar * sar;
            let (rg, rc) = if det > 16.0 {
                ((say * sr - sry * sar) / det, (sry * sa - say * sar) / det)
            } else if sr < 4.0 && sa > 4.0 {
                (say / sa, veh.road_cross * decay)
            } else if sa < 4.0 && sr > 4.0 {
                (veh.road_grade * decay, sry / sr)
            } else {
                (veh.road_grade * decay, veh.road_cross * decay)
            };
            veh.road_grade = rg;
            veh.road_cross = rc;
            (k / attached_count.max(1) as f32, rg, rc)
        } else {
            veh.road_grade *= decay;
            veh.road_cross *= decay;
            (0.0, 0.0, 0.0)
        }
    };
    let slope_denom = 1.0 + road_grade * road_grade + road_cross * road_cross;
    let n = attached_count.max(1) as f32;
    let drivers = live
        .feet
        .iter()
        .enumerate()
        .filter(|&(i, f)| f.drives && !veh.wheel_detached(i))
        .count()
        .max(1) as f32;
    let down = turn(b.rot, [0.0, -1.0, 0.0]);
    let rolls = dot(b.vel, flat);
    let lat_vel = dot(b.vel, right);

    let handbrake = if !flies { rise.clamp(0.0, 1.0) } else { 0.0 };
    veh.elec_stall = (veh.elec_stall - h).max(0.0);
    let stalled = veh.elec_stall > 0.0;
    let boost_req = !flies && !stalled && told && veh.boost_ask;
    let env_rain = if rain_intensity.is_finite() { rain_intensity.clamp(0.0, 1.0) } else { 0.0 };
    let wet = env_rain.max(veh.wetness.clamp(0.0, 1.0));
    let sport = veh.sport.clamp(0.0, 1.0);
    let heavy = veh.heavy.clamp(0.0, 1.0);
    live.impact_cool = (live.impact_cool - h).max(0.0);
    veh.abs_active = false;
    veh.tc_active = false;
    #[cfg(test)]
    {
        veh.last_max_ellipse = 0.0;
    }

    // Burnout & launch control + nitrous boost reserve.
    let in_burnout = !flies && !stalled && live.on >= 2 && rolls.abs() < 18.0 && go > 0.5 && handbrake > 0.5;
    if !flies {
        if in_burnout {
            veh.burnout_charge = (veh.burnout_charge + h / 1.15).min(1.0);
            veh.launch_timer = 0.0;
        } else if veh.burnout_charge > 0.15 && handbrake < 0.2 && go > 0.3 && live.on >= 2 {
            veh.launch_power = veh.burnout_charge;
            veh.launch_timer = 0.8;
            veh.burnout_charge = 0.0;
        } else {
            veh.burnout_charge = (veh.burnout_charge - h * 2.2).max(0.0);
            if veh.launch_timer > 0.0 {
                let decay = if go > 0.1 { h } else { h * 3.0 };
                veh.launch_timer = (veh.launch_timer - decay).max(0.0);
            }
        }
        if live.on >= 2 {
            if veh.air_time >= 0.25 {
                let bonus = (veh.air_time * 0.28).clamp(0.12, 0.35);
                veh.boost_fuel = (veh.boost_fuel + bonus).min(1.0);
            }
            veh.air_time = 0.0;
        } else if live.on == 0 {
            if b.apart >= 0.05 && -down[1] > 0.35 {
                veh.air_time += h;
            } else {
                veh.air_time = 0.0;
            }
        }
        let want_boost = boost_req && go > 0.1 && !in_burnout;
        let min_fuel = if veh.boost_on { 0.001 } else { 0.08 };
        veh.boost_on = want_boost && veh.boost_fuel >= min_fuel;
        if veh.boost_on {
            veh.boost_fuel = (veh.boost_fuel - 0.36 * h).max(0.0);
            veh.boost_cd = 0.55;
            if veh.boost_fuel <= 0.001 {
                veh.boost_on = false;
            }
        } else {
            veh.boost_cd = (veh.boost_cd - h).max(0.0);
            if live.on >= 2 {
                let slip_abs = if rolls > 18.0 { lat_vel.abs().atan2(rolls.max(15.0)) } else { 0.0 };
                if slip_abs > 0.18 && rolls > 22.0 {
                    veh.boost_fuel = (veh.boost_fuel + 0.18 * (slip_abs / 0.45).min(1.5) * h).min(1.0);
                } else if veh.boost_cd <= 0.0 {
                    if rolls > live.top * 0.45 && slip_abs < 0.14 {
                        veh.boost_fuel = (veh.boost_fuel + 0.08 * (rolls / live.top.max(1.0)).min(1.2) * h).min(1.0);
                    } else if rolls.abs() > 1.0 {
                        veh.boost_fuel = (veh.boost_fuel + 0.025 * h).min(1.0);
                    }
                }
            }
        }
    } else {
        veh.burnout_charge = 0.0;
        veh.launch_timer = 0.0;
        veh.boost_on = false;
        veh.air_time = 0.0;
    }

    let launch_surge = if veh.launch_timer > 0.0 && go > 0.1 {
        (veh.launch_timer / 0.8).clamp(0.0, 1.0) * veh.launch_power
    } else {
        0.0
    };
    let boost_thrust = if veh.boost_on { 1.22 } else { 1.0 };
    let boost_jet = if veh.boost_on { 0.18 } else { 0.0 };
    let boost_top = if veh.boost_on { 1.24 } else { 1.0 };

    let local_fwd = FRONTS[live.front as usize];
    let local_right = [-local_fwd[2], 0.0, local_fwd[0]];

    // Damaged/detached or deflated/shredded front steering wheel alignment pull + speed-coupled shimmy (#584, #2168).
    let mut front_pull_asym = 0.0f32;
    let mut front_wobble = 0.0f32;
    let mut front_severe = false;
    if !flies {
        for (i, f) in live.feet.iter().enumerate().take(4) {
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
            let shredded = veh.tire_shredded(i);
            let detached = veh.wheel_detached(i);
            let deflate = if shredded { 1.0 } else { (1.0 - veh.tire_pressure[i]).clamp(0.0, 1.0) };
            let flat_pull = if shredded { 1.05 } else { deflate * 0.88 };
            if shredded || detached {
                front_severe = true;
            }
            let dmg = if detached {
                1.0
            } else {
                (1.0 - veh.wheel_health[i]).clamp(0.0, 1.0).max(flat_pull)
            };
            front_pull_asym += side_sign * dmg;
            if !detached && deflate > 0.05 {
                let amp = if shredded { 1.0 } else { deflate };
                front_wobble += side_sign * amp * flat_wobble_wave(veh.wheels[i].wobble_phase);
            }
        }
        front_pull_asym = front_pull_asym.clamp(-1.05, 1.05);
        front_wobble = front_wobble.clamp(-1.0, 1.0);
    }
    let pull_speed_scale = (rolls.abs() / 35.0).clamp(0.0, 1.0);
    // Bound steering pull + wobble to a share of the speed-limited steering authority so opposite lock
    // always retains positive control at highway speeds (50-120 km/h) while keeping strong hands-off pull.
    let steer_pull_for = |avail_steer: f32| -> f32 {
        let avail = avail_steer.abs();
        let base_cap = (avail * if front_severe { 0.46 } else { 0.36 }).min(0.14);
        let wobble_cap = (avail * 0.12).min(0.035);
        let base = (front_pull_asym * 0.14 * pull_speed_scale).clamp(-base_cap, base_cap);
        let wobble = (front_wobble * 0.035 * pull_speed_scale).clamp(-wobble_cap, wobble_cap);
        (base + wobble).clamp(-avail * 0.58, avail * 0.58)
    };

    let (rear_sum, rear_n) = live
        .feet
        .iter()
        .enumerate()
        .filter(|&(idx, f)| !veh.wheel_detached(idx) && !f.steers)
        .fold((0.0f32, 0.0f32), |(s, c), (_, f)| (s + dot(sub(f.at, b.com), local_fwd), c + 1.0));
    let rear_along = if rear_n > 0.0 { rear_sum / rear_n } else { -0.5 * veh.wheelbase };
    let rear_lat = lat_vel - b.spin[1] * rear_along;
    let recent_hit = b.apart < 0.35 || b.touched > 0 || live.impact_cool > 0.0;
    let assisted = live.upright == 0.0 && !flies && veh.tc_enabled && veh.pilot_steer.is_none();
    let by_hand = assisted && veh.slides;
    // A car well round still goes as fast, though little of it is along its nose.
    let pace = crate::math::fast_hypot(rolls, lat_vel);
    let rear_slip = if rolls > 20.0 || by_hand && rolls > 0.0 && pace > 20.0 { rear_lat.atan2(rolls.max(15.0)) } else { 0.0 };

    // Let a handbrake tap start a powered slide without making normal throttle a drift command. It builds over 0.2 s.
    // How wide the slide may go before the front wheels hold it: as far as the driver steers into it.
    let lean = if veh.steer_now * rear_slip <= 0.0 { veh.steer_now.abs() } else { 0.0 };
    let wide = SLIDE_LEAST + (SLIDE_MOST + 0.20 * heavy + 0.05 * sport - SLIDE_LEAST) * lean;
    // How far this is a slide and not a corner: nothing in ordinary driving reaches 9 degrees at the rear.
    let slides = if by_hand { ((rear_slip.abs() - 0.15) / 0.07).clamp(0.0, 1.0) } else { 0.0 };
    veh.drift = if by_hand && !recent_hit {
        // A slide lives on what the driver does: steering the way it was begun, on the throttle, with the rear sliding.
        // Straightened up, lifted off or steered against it is over in a third of a second, and a blow ends it at once.
        // It has to begin with the handbrake: a corner taken after it is a corner.
        let moves = rolls > 0.0 && pace > 35.0 && live.on >= 2;
        let mut start = if moves { handbrake * (turning.abs() / 0.3).min(1.0) } else { 0.0 };
        if start > 0.0 && turning * veh.drift_way <= 0.0 {
            // The other way: what is held this way fades first, and then that one begins from nothing.
            if veh.drift > 0.0 { start = 0.0 } else { veh.drift_way = turning.signum() }
        }
        let asks = if turning * veh.drift_way > 0.0 { (turning.abs() / 0.3).min(1.0) * ((go - 0.1) / 0.3).clamp(0.0, 1.0) } else { 0.0 };
        let keep = if moves { asks * ((rear_slip.abs() - 0.10) / 0.10).clamp(0.0, 1.0) } else { 0.0 };
        let want = start.max(veh.drift.min(keep));
        want.clamp(veh.drift - (3.0 - 2.5 * asks) * h, veh.drift + 5.0 * h)
    } else if assisted && !recent_hit && turning * veh.steer_now >= 0.0 && turning.abs() > 0.1
        && go > 0.25 && rolls > 35.0 && live.on >= 2
    {
        (veh.drift - 0.5 * h).max(handbrake.min(veh.drift + 5.0 * h))
    } else {
        0.0
    };

    // The friction ellipse already trades thrust for cornering. Reserve the extra rear
    // grip cut for intentional slides. Preserve the existing unassisted and pilot paths.
    let mut power_slide = if assisted { veh.drift } else { 1.0 };

    // Progressive steering ramp, speed falloff, and rear-axle counter-steer assist.
    let steer_rad = {
        let rate = if turning == 0.0 {
            8.5 + 2.0 * sport - 1.0 * heavy
        } else if turning * veh.steer_now < 0.0 {
            12.5 + 2.5 * sport - 1.5 * heavy
        } else {
            (6.5 + 3.0 * sport - 1.6 * heavy).max(3.5)
        };
        veh.steer_now += (turning - veh.steer_now) * (rate * h).min(1.0);
        if turning == 0.0 && veh.steer_now.abs() < 1e-4 {
            veh.steer_now = 0.0;
        }
        // In a slide the wheels are turned for how fast the car goes, not for how little of it is ahead.
        let goes = rolls + (pace - rolls) * slides;
        let ratio = (goes.abs() / live.top.max(1.0)).min(1.5);
        let fall = 1.15 - 0.18 * sport + 0.15 * heavy;
        let curve = 1.0 / (1.0 + ratio * fall + ratio * ratio * 0.55);
        let speed_fade = ((goes - 20.0) / 25.0).clamp(0.0, 1.0);
        let hb_fade = 1.0 - ((handbrake - 0.5) / 0.3).clamp(0.0, 1.0);
        if let Some(wheel) = veh.pilot_steer {
            let wheel = wheel.clamp(-live.steer * 1.1, live.steer * 1.1);
            veh.steer_now = (wheel / (live.steer * curve).max(1e-3)).clamp(-1.0, 1.0);
            wheel
        } else if assisted && rolls > 0.0 {
            // Bicycle model: wheel angle ≈ wheelbase / radius, with radius = v² / (μg).
            // Keep 15% extra lock for turn-in. Use nominal dry grip so slick surfaces still push wide.
            let lock = live.steer * curve;
            let corner = (1.15 * veh.wheelbase * G * live.grip / (goes * goes).max(1.0)).min(lock);
            // Give steering back to the driver during a drift. Catch slides beyond 0.30..0.40 rad.
            power_slide *= if by_hand { ((wide - rear_slip.abs()) / 0.15).clamp(0.0, 1.0) } else { ((0.40 - rear_slip.abs()) / 0.10).clamp(0.0, 1.0) };
            let hb_fade = if by_hand { hb_fade.max(((rear_slip.abs() - wide) / 0.15).clamp(0.0, 1.0)) } else { hb_fade };
            let blend = hb_fade * (1.0 - power_slide);
            let angle = lock + (corner - lock) * blend;
            // Ignore uneven-road chatter on straights. At speed, even a small slip angle
            // can sustain a turn after release. Keep correcting while speed × yaw rate
            // implies real cornering, blending in from 0.25 g to 0.65 g.
            let slip_response = ((rear_slip.abs() - 0.015) / 0.025).clamp(0.0, 1.0);
            let corner_g = rolls * b.spin[1].abs() / G;
            let engagement = slip_response.max(((corner_g - 0.25) / 0.40).clamp(0.0, 1.0));
            // Steer slightly past the rear travel direction to unwind yaw, bounded
            // by rack travel and a 7 rad/s reversal rate.
            let catch_max = if by_hand { SLIDE_CATCH } else { 0.55 };
            let rack = if by_hand { SLIDE_RACK.max(live.steer * 1.1) } else { live.steer * 1.1 };
            let catch = if told && !recent_hit {
                (rear_slip * 1.25).clamp(-catch_max, catch_max) * engagement * speed_fade * blend
            } else {
                0.0
            };
            let asked = angle * veh.steer_now;
            let mut steered = asked + catch;
            // Opposite lock and the catch turn the same way. In a slide the larger is enough: added up they go past the
            // angle the front tyres grip best at.
            if slides > 0.0 && steered * catch > 0.0 {
                steered -= (steered.abs() - asked.abs().max(catch.abs())).max(0.0) * slides * catch.signum();
            }
            let target = (steered + steer_pull_for(angle)).clamp(-rack, rack);
            let slew = 7.0 * h;
            target.clamp(veh.steer_rad - slew, veh.steer_rad + slew)
        } else {
            let excess_slip = (rear_slip.abs() - 0.14).max(0.0);
            let assist = rear_slip.signum() * (excess_slip * 0.45).min(0.22) * speed_fade * hb_fade;
            let unassisted_avail = live.steer * curve;
            let target = (unassisted_avail * veh.steer_now + assist + steer_pull_for(unassisted_avail)).clamp(-live.steer * 1.1, live.steer * 1.1);
            // A car that goes round past side on gets here with its wheels still turned to catch it. They take their time.
            if by_hand && pace > 20.0 && (lat_vel.abs() > rolls.abs() || veh.steer_rad.abs() > live.steer * 1.1) {
                let slew = 7.0 * h;
                target.clamp(veh.steer_rad - slew, veh.steer_rad + slew)
            } else {
                target
            }
        }
    };
    veh.steer_rad = steer_rad;
    let (sin, cos) = steer_rad.sin_cos();

    live.on = 0;
    let mut wheels = [EMPTY_WHEEL; MAX_FEET];
    let mut n_wheels = 0usize;
    let mut surf_base_sum = 0.0f32;
    let mut surf_sum = 0.0f32;
    let mut sum_f_y = 0.0f32;

    let anti_pitch_base = if live.upright > 0.0 { 1.0 } else { 0.61 + 0.11 * sport + 0.13 * heavy };
    let roll_center = if live.upright > 0.0 { 1.0 } else { 0.55 + 0.05 * sport + 0.10 * heavy };
    let mut pushes = [([0.0f32; 3], [0.0f32; 3]); MAX_FEET * 2];
    let mut n_pushes = 0usize;
    let mut held = [0.0; 3];
    let detached_wheels = veh.detached_wheels;
    let bay_on = crate::bay::on();
    let surveyed = bay_on;
    let surf_gen = ((ground.edit_gen & 0x7FFF_FFFF) << 33)
        | (u64::from(if bay_on { crate::bay::pack_gen() } else { 0 }) << 1)
        | u64::from(bay_on);
    let weight = mass * G * live.fall.max(0.05);
    let fz_nom = (weight / n).max(1.0);
    let share = mass / n;
    // A car told where its weight is has springs made for what each axle carries, and stands level on them.
    let sprung = live.told.as_ref().and_then(|t| Some((t.share?, Axles::of(&live.feet, live.front)?)));

    // 1. Suspension ray casts, road-profile tracking, surface & wetness sampling.
    for (idx, foot) in live.feet.iter_mut().enumerate() {
        let tire_drop = veh.tire_radius_drop(idx, foot.reach);
        let eff_reach = (foot.reach - tire_drop).max(1.0);
        let shredded = veh.tire_shredded(idx);
        let tire_deflate = if idx < 4 && !veh.wheel_detached(idx) {
            if shredded { 1.0 } else { (1.0 - veh.tire_pressure[idx]).clamp(0.0, 1.0) }
        } else {
            0.0
        };
        let wd = &mut veh.wheels[idx.min(MAX_FEET - 1)];
        let r_wheel = (WheelDyn::radius_from_reach(foot.reach) - tire_drop * 0.70).max(1.4);
        wd.radius = r_wheel;
        wd.inertia = (0.042 * share * r_wheel * r_wheel).max(4.0);

        if idx < 8 && (detached_wheels & (1u8 << idx)) != 0 {
            foot.pressed = 0.0;
            foot.road = f32::NAN;
            foot.rise = 0.0;
            foot.surf = 1.0;
            wd.reset_motion();
            continue;
        }
        if down[1] > -0.35 {
            foot.pressed += (0.0 - foot.pressed) * (h * 30.0).min(1.0);
            foot.road = f32::NAN;
            foot.rise = 0.0;
            foot.surf = 1.0;
            wd.omega *= (1.0 - 2.0 * h).max(0.0);
            wd.slip_ratio = 0.0;
            wd.slip_angle = 0.0;
            wd.abs_active = false;
            wd.tc_cut = 0.0;
            wd.was_grounded = false;
            continue;
        }
        let local_r = sub(foot.at, b.com);
        let r = turn(b.rot, local_r);
        let start = add(b.pos, r);
        let refine = surveyed && down[1] < -0.7;
        let cast = ray_hit(ground, o, start, down, eff_reach + if refine { 1.0 } else { 0.0 });
        let (mut fx, mut fz) = (0.0, 0.0);
        let mut surface = None;
        let hit = cast.and_then(|(mut far, cell)| {
            if cell != foot.surf_cell || surf_gen != foot.surf_gen {
                let kind = surface_kind_at(ground, cell);
                let mat = material(kind);
                foot.surf_cell = cell;
                foot.surf_gen = surf_gen;
                foot.surf_class = surface_class(mat);
                foot.surf_base = material_base_grip(mat);
                foot.rubble = rubble(kind);
                foot.asphalt = mat == ASPHALT && !foot.rubble;
                foot.sheltered = None;
            }
            if refine
                && foot.asphalt
                && far > 0.0
                && !ground.solid_no_alloc(cell[0], cell[1] + 1, cell[2])
            {
                let q = sub(add(start, scale(down, far)), o.corner(cell));
                (fx, fz) = (q[0], q[2]);
                surface = crate::bay::road::profile(cell, fx, fz);
                if let Some((y, _)) = surface {
                    far = ((start[1] - y) / -down[1]).max(0.0);
                }
            }
            (far <= eff_reach).then_some((far, cell))
        });
        let Some((far, hit_cell)) = hit else {
            foot.pressed += (0.0 - foot.pressed) * (h * 30.0).min(1.0);
            foot.road = f32::NAN;
            foot.rise = 0.0;
            foot.relief = 0.0;
            foot.surf = 1.0;
            // Airborne wheel spins down under bearing drag (or free-spins softly under throttle, rev-limited).
            if foot.drives && !stalled && go.abs() > 0.05 && !aloft {
                let target_w = go * live.top * 0.65 / r_wheel;
                wd.omega += (target_w - wd.omega) * (h * 3.0).min(1.0);
            } else {
                wd.omega *= (1.0 - 1.5 * h).max(0.0);
            }
            wd.slip_ratio = 0.0;
            wd.slip_angle = 0.0;
            wd.abs_active = false;
            wd.tc_cut = 0.0;
            wd.was_grounded = false;
            foot.spun += wd.omega * r_wheel * h;
            wd.wobble_phase = (wd.wobble_phase + wd.omega * h).rem_euclid(std::f32::consts::TAU);
            continue;
        };
        live.on += 1;
        let contact = if surface.is_some() {
            let v = b.speed_at(r);
            road_contact(ground, hit_cell, fx, fz, [v[0] * h, v[2] * h])
        } else {
            crate::bay::road::Contact::default()
        };
        let foot_wet = if surface.is_some() && env_rain > 0.0 && veh.surface_grip <= 0.0 {
            let covered = foot.sheltered.get_or_insert_with(|| {
                let [x, y, z] = hit_cell;
                ground.under(x, y + 320, z, 317) != i32::MIN
            });
            if *covered { veh.wetness.clamp(0.0, 1.0) } else { wet }
        } else {
            wet
        };
        let relief = contact.lift();
        let mut relief_speed = 0.0;
        let met = start[1] + down[1] * far;
        let guess = foot.road + foot.rise * h;
        // The live ray already rejected the spline on a cut or on settled rubble above the road.
        // Don't carry the spline's height or smooth out a rubble step via the small-step filter (#1406, #1777).
        let [x, y, z] = hit_cell;
        let road_top = if refine && surface.is_none() && ground.edit_gen != 0 {
            crate::bay::road::original(x, z)
        } else {
            None
        };
        let crater = road_top.is_some_and(|top|
            y < top && ground.edited_box([x, top, z], [x, top, z]) && !ground.solid_no_alloc(x, top, z));
        let rubble_over_road = foot.rubble || road_top.is_some_and(|top| y > top);
        if crater {
            (foot.road, foot.rise) = (met, 0.0);
        } else if rubble_over_road {
            let prev = if foot.road.is_finite() { foot.road } else { met };
            let step_up = (met - prev).max(0.0);
            let climb_rate = if step_up > 0.05 {
                (step_up / h).clamp(0.0, 0.5 * rolls.abs() + 25.0)
            } else {
                0.0
            };
            foot.road = met;
            foot.rise = climb_rate;
            if step_up > 0.2 && rolls.abs().max(lat_vel.abs()) > 8.0 {
                veh.road_pulse = veh.road_pulse.max(2);
            }
        } else if surface.is_some() && (guess - met).abs() < 1.5 {
            let rate = ((met - foot.road) / h).clamp(-0.5 * rolls.abs() - 5.0, 0.5 * rolls.abs() + 5.0);
            foot.rise += (rate - foot.rise) * (h * 45.0).min(1.0);
            foot.road = met;
            relief_speed = ((relief - foot.relief) / h).clamp(-5.0, 5.0);
            if rolls.abs().max(lat_vel.abs()) > 8.0 {
                let pulse = (relief_speed.abs().sqrt() * 1.34).round() as u32;
                veh.road_pulse = veh.road_pulse.max(pulse);
            }
        } else if (guess - met).abs() < 1.5 {
            let e = met - guess;
            foot.road = guess + e * (2.0 * ROAD * h).min(1.0);
            let most = 0.5 * rolls.abs() + 5.0;
            foot.rise = (foot.rise + e * ROAD * ROAD * h).clamp(-most, most);
        } else {
            (foot.road, foot.rise) = (met, 0.0);
        }
        foot.relief = relief;
        // Speed-coupled rhythmic flat/rim thump (zero at standstill; oscillates at wheel revolution frequency when moving).
        let wobble_bump = if tire_deflate > 0.05 {
            let v_hub = b.speed_at(r);
            let hub_spd = (v_hub[0] * v_hub[0] + v_hub[2] * v_hub[2]).sqrt();
            let wobble_spd = (hub_spd / 25.0).clamp(0.0, 1.0);
            if wobble_spd > 0.1 {
                veh.road_pulse = veh.road_pulse.max(if shredded { 3 } else { 2 });
            }
            let amp = if shredded { 0.16 } else { 0.12 * tire_deflate };
            amp * wobble_spd * flat_wobble_wave(wd.wobble_phase)
        } else {
            0.0
        };
        foot.pressed = (eff_reach - (start[1] - foot.road - relief) / -down[1].min(-0.2) + wobble_bump).clamp(0.0, eff_reach);

        // Keep spring stiffness & critical damping anchored to nominal `foot.reach` (Rule 8: spring period unchanged).
        let made_for = sprung.as_ref().map_or(1.0, |(s, axles)| axles.carries(dot(foot.at, local_fwd), *s));
        let spring = weight * made_for / (n * SAG * foot.reach);
        let damp = 2.0 * DAMP * (spring * mass * made_for / n).sqrt();
        let rising = foot.rise + relief_speed;
        let v_up = dot(b.speed_at(r), [0.0, 1.0, 0.0]) - rising;
        if tells && !wd.was_grounded {
            let v = b.speed_at(r);
            wd.peak.land = wd.peak.land.max(road_climb(ground, o, add(start, scale(down, far)), v) - v[1]);
        }
        let more = (foot.pressed - SAG * foot.reach).max(0.0);
        let stop = spring * more * more / (STOP * foot.reach);
        // Four times an even part, and as much more as its spring is made for.
        let most = weight * 4.0 / n * made_for.max(1.0);
        let press = (spring * foot.pressed + stop - damp * v_up).clamp(0.0, most);

        let foot_at = add(r, scale(down, far));
        let h_cg = dot(foot_at, down);
        let h_pitch = if live.upright > 0.0 {
            0.0
        } else {
            (h_cg * (1.0 - anti_pitch_base)).min(veh.wheelbase * 0.28)
        };
        let at_long = sub(foot_at, scale(down, (h_cg - h_pitch).max(0.0)));
        let at_lat = sub(foot_at, scale(down, h_cg * roll_center));

        let (wheel, across) = if foot.steers {
            (add(scale(flat, cos), scale(right, sin)), sub(scale(right, cos), scale(flat, sin)))
        } else {
            (flat, right)
        };
        let v_at = b.speed_at(at_lat);
        let w_base = if veh.surface_grip > 0.0 {
            veh.surface_grip.clamp(0.3, 1.5)
        } else {
            foot.surf_base
        };
        let w_speed = (v_at[0] * v_at[0] + v_at[2] * v_at[2]).sqrt();
        let mut w_surf = wet_surface_factor(w_base, foot_wet, w_speed);
        let mut water_drag = 0.0;
        let mut paint_factor = 0.0;
        if let Some((_, runoff)) = surface && veh.surface_grip <= 0.0 {
            let pool = contact.pooling(hit_cell, fx, fz, foot_wet, runoff);
            let speed = (w_speed / 278.0).min(1.25);
            let damage = 1.0 - veh.wheel_health.get(idx).copied().unwrap_or(1.0);
            let film = 1.0 - pool * foot_wet * (0.05 + 0.29 * speed * speed);
            water_drag = 0.019 * pool * foot_wet * speed * speed;
            w_surf *= contact.grip(foot_wet) * film * (1.0 - damage * (0.18 + 0.24 * foot_wet));
            paint_factor = contact.paint.max(contact.steel).max(if contact.on_iron() { 1.0 } else { 0.0 });
        }
        foot.surf = w_surf;
        surf_base_sum += w_base;
        surf_sum += w_surf;
        let (tire_long_mul, tire_lat_mul, tire_extra_rr, tire_slide_mul) = if shredded {
            // Bare forged rim scraping on road: severe traction loss & high metallic drag (#2168).
            (0.22f32, 0.18f32, 0.34f32, 0.65f32)
        } else if tire_deflate > 0.0 {
            // Deflated rubber sidewall: sharp lateral collapse + longitudinal grip loss + heavy rolling resistance.
            (
                1.0 - 0.50 * tire_deflate,
                1.0 - 0.65 * tire_deflate,
                0.24 * tire_deflate,
                1.0 - 0.22 * tire_deflate,
            )
        } else {
            (1.0, 1.0, 0.0, 1.0)
        };
        // Continuous bare-rim scrape telemetry for driven vehicles rolling on a shredded rim (#2168).
        if shredded && tells && w_speed > 22.0 {
            let rim_drag = (w_speed * 0.35).min(60.0);
            if rim_drag > veh.rub.drag {
                veh.rub = Rub {
                    at: add(start, scale(down, far)),
                    slid: w_speed,
                    drag: rim_drag,
                    kind: surface_kind_at(ground, hit_cell),
                };
            }
        }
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
                most,
                base: w_base,
                surf: w_surf,
                surf_class: foot.surf_class,
                water_drag,
                load_mu: 1.0,
                base_most: 0.0,
                along: 0.0,
                v_lat: 0.0,
                drive_force: 0.0,
                brake_force: 0.0,
                caliper_force: 0.0,
                chassis_drag_j: 0.0,
                omega_free: 0.0,
                radius: r_wheel,
                inertia: wd.inertia,
                slip_ratio: 0.0,
                slip_angle: 0.0,
                slide_ratio: (surface_slide_ratio(foot.surf_class, foot_wet, paint_factor) * tire_slide_mul).clamp(0.45, 0.98),
                want_long: 0.0,
                long_cap: 0.0,
                lat_cap: 0.0,
                lat_curve_cap: 0.0,
                tire_long_mul,
                tire_lat_mul,
                tire_extra_rr,
                braking_mode: false,
                caliper_clamped: false,
                steers: foot.steers,
                drives: foot.drives,
            };
            n_wheels += 1;
        }
    }

    // 2. Physical spring-coupled anti-roll bars across left/right axle pairs (#307 box 15).
    if live.upright == 0.0 && n_wheels >= 2 {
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
                let lo_arb = (-wheels[i].press).max(wheels[j].press - wheels[j].most);
                let hi_arb = wheels[j].press.min(wheels[i].most - wheels[i].press);
                let f_arb = raw_arb.clamp(lo_arb, hi_arb);
                wheels[i].press += f_arb;
                wheels[j].press -= f_arb;
            }
        }
    }

    // 3. Emit post-ARB suspension pushes and compute load-sensitive per-wheel grip budget `mu(Fz) * Fz * h`.
    for w in &mut wheels[..n_wheels] {
        let f = scale(down, -w.press * h);
        if n_pushes < pushes.len() {
            pushes[n_pushes] = (w.r, f);
            n_pushes += 1;
        }
        sum_f_y += f[1].max(0.0);
        held = add(held, [f[0], 0.0, f[2]]);

        let load_ratio = w.press / fz_nom;
        w.load_mu = load_sensitivity(load_ratio);
        veh.wheels[w.foot_idx as usize].load_mu = w.load_mu;
        w.base_most = live.grip * w.surf * w.load_mu * w.press * h * w.tire_long_mul;
        w.long_cap = w.base_most;
        w.lat_cap = live.grip * w.surf * w.load_mu * w.press * h * w.tire_lat_mul;
    }

    veh.surf_base = if n_wheels > 0 {
        surf_base_sum / n_wheels as f32
    } else if veh.surface_grip > 0.0 {
        veh.surface_grip.clamp(0.3, 1.5)
    } else {
        1.0
    };
    let surf = if n_wheels > 0 { surf_sum / n_wheels as f32 } else { 1.0 };

    // Apply suspension pushes, strip horizontal spring push (`held`), and apply exact 3D road-plane hill gravity.
    for &(at, push) in &pushes[..n_pushes] {
        kick(b, at, push);
    }
    b.vel = sub(b.vel, scale(held, b.inv_mass));
    if n_wheels > 0 {
        let dv_load = (sum_f_y * b.inv_mass).min(G * live.fall * share_on * h);
        let hill_pull = dv_load / slope_denom;
        b.vel = sub(b.vel, add(scale(flat, hill_pull * road_grade), scale(right, hill_pull * road_cross)));
    }

    // 4. Rung-2 Drivetrain, Differential (Open/LSD), TC, Brake Bias, ABS, Wheel Spin & Combined-Slip Brush Tyres.
    let (mut drv_front, mut drv_rear) = (0.0f32, 0.0f32);
    let (mut steer_cnt, mut rear_cnt) = (0.0f32, 0.0f32);
    for (i, f) in live.feet.iter().enumerate() {
        if veh.wheel_detached(i) {
            continue;
        }
        if f.steers {
            steer_cnt += 1.0;
        } else {
            rear_cnt += 1.0;
        }
        if f.drives {
            if f.steers {
                drv_front += 1.0;
            } else {
                drv_rear += 1.0;
            }
        }
    }
    let awd_split = go > 0.0 && drv_front > 0.0 && drv_rear > 0.0;
    let rear_bias = 0.50 + 0.28 * sport;
    let has_split_axles = live.upright == 0.0 && steer_cnt > 0.0 && rear_cnt > 0.0;

    let mut yaw_budget = 0.0f32;
    let mut total_drive_flat = 0.0f32;
    let top_dir_fwd = live.top * boost_top;
    let rev_limit_speed = (top_dir_fwd * 1.45).max(80.0);

    for w in &mut wheels[..n_wheels] {
        let along = dot(b.speed_at(w.at_long), w.wheel);
        let v_lat = dot(b.speed_at(w.at_lat), w.across);
        w.along = along;
        w.v_lat = v_lat;
        yaw_budget += (w.r[0] * w.r[0] + w.r[2] * w.r[2]).sqrt() * w.base_most;

        // Clean touchdown sync & external impulse tracking:
        // - On first frame touching down from air, match un-driven wheel spin to road.
        // - If an external impulse/kick/collision shifted chassis velocity between motor steps,
        //   shift `omega` by `dv_ext / r` so external velocity changes never create a fake locked-wheel brake spike.
        let wd = &mut veh.wheels[w.foot_idx as usize];
        if !wd.was_grounded {
            if !in_burnout && (!w.drives || go.abs() < 0.05) && along * go >= -1.0 && handbrake < 0.05 {
                wd.omega = along / w.radius;
            } else if !in_burnout && w.drives && along * go > 0.0 && along.abs() > 20.0 && handbrake < 0.05 {
                // Clamp airborne free-spin overspeed on touchdown so a single landing rear wheel does not
                // fire an asymmetric spin-down impulse across the rear axle (#2017).
                let max_rim = along.abs() * (1.0 + 1.5 * PEAK_SLIP_RATIO);
                if wd.omega * go.signum() * w.radius > max_rim {
                    wd.omega = go.signum() * max_rim / w.radius;
                }
            }
            wd.was_grounded = true;
            wd.last_vx = along;
        } else {
            let dv_ext = along - wd.last_vx;
            let dv_excess = dv_ext.abs() - 2.0;
            if dv_excess > 0.0 {
                wd.omega = (wd.omega + dv_ext.signum() * dv_excess / w.radius)
                    .clamp(-rev_limit_speed / w.radius, rev_limit_speed / w.radius);
            }
        }

        // Base engine drive force demand on this wheel before differential & TC.
        let drive_f = if aloft || in_burnout || stalled || !w.drives {
            0.0
        } else {
            let v_opp = if along * go < 0.0 { along.abs() } else { 0.0 };
            let drive_gate = 1.0 - (v_opp / DRIVE_OPPOSE_BLEND).clamp(0.0, 1.0);
            let v_fwd = if along * go > 0.0 { along.abs() } else { 0.0 };
            let top_dir = if go > 0.0 { top_dir_fwd } else { live.top * 0.35 };
            let gear = 2.0 - (v_fwd / 30.0).min(1.0);
            let mult = if go > 0.0 { boost_thrust * (1.0 + 0.45 * launch_surge) } else { 1.0 };
            let hb_drive = if !w.steers && handbrake > 0.05 && go > 0.0 { 0.45 } else { 1.0 };
            let drag_top = ROLL_RESIST * G * live.fall.max(0.05) + AERO_DRAG * top_dir * top_dir;
            let total_power = live.power * (mult + if go > 0.0 { boost_jet } else { 0.0 });
            let v_zero = top_dir.max(1.0) / (1.0 - (drag_top / total_power.max(1.0)).min(0.45));
            let drive_share = if awd_split {
                if w.steers { (1.0 - rear_bias) / drv_front } else { rear_bias / drv_rear }
            } else {
                1.0 / drivers
            };
            go * live.power * mult * hb_drive * gear * (1.0 - v_fwd / v_zero).clamp(0.0, 1.0) * drive_gate * (mass * drive_share)
        };
        w.drive_force = drive_f;
    }

    // 4a. Limited-slip axle differential (open diff when `lsd_lock == 0`, sport/LSD transfers torque
    // from the faster-spinning wheel to the slower gripping wheel while conserving total axle torque).
    if n_wheels >= 2 && !in_burnout && !stalled && !aloft {
        let lsd_lock = veh
            .lsd_lock_override
            .unwrap_or_else(|| (0.25 + 0.55 * sport).clamp(0.0, 0.90))
            .clamp(0.0, 0.95);
        let mut paired = [false; MAX_FEET];
        for i in 0..n_wheels {
            if paired[i] || !wheels[i].drives {
                continue;
            }
            let mut best_j = None;
            let mut best_da = 4.0f32;
            for j in (i + 1)..n_wheels {
                if paired[j] || !wheels[j].drives || wheels[i].steers != wheels[j].steers {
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
                let ti = wheels[i].drive_force * wheels[i].radius;
                let tj = wheels[j].drive_force * wheels[j].radius;
                let t_axle = ti + tj;
                if t_axle.abs() > 1e-4 {
                    let sgn = t_axle.signum();
                    let t_abs = t_axle.abs();
                    let t_half = 0.5 * t_abs;
                    // Real open-differential vs LSD split-mu physics:
                    // Each wheel's road traction ceiling is `c = base_most * r / h`.
                    // - Open diff (`lsd_lock == 0`): spider gears equalize reaction torque at the lower-grip wheel's
                    //   ceiling `c_min`, dumping excess torque into spinning up the slipping wheel.
                    // - LSD (`lsd_lock > 0`): clutch/helical bias transfers up to `lsd_lock` of the excess axle torque
                    //   away from the slipping wheel onto the gripping wheel while conserving total axle torque.
                    let ci = (wheels[i].base_most / h) * wheels[i].radius;
                    let cj = (wheels[j].base_most / h) * wheels[j].radius;
                    let c_min = ci.min(cj);
                    let c_max = ci.max(cj);
                    let (mut out_i, mut out_j) = if t_half > c_min && c_min < 0.85 * c_max {
                        let grip_target = (c_min + lsd_lock * (t_abs - 2.0 * c_min).max(0.0)).min(t_abs);
                        if ci < cj {
                            // Wheel `i` is on the slick/unloaded side; wheel `j` has higher traction.
                            let tj_new = grip_target.min(cj.max(t_half));
                            (t_abs - tj_new, tj_new)
                        } else {
                            let ti_new = grip_target.min(ci.max(t_half));
                            (ti_new, t_abs - ti_new)
                        }
                    } else {
                        (t_half, t_half)
                    };
                    // Additional excess-spin bias when one wheel is already spinning faster above kinematic roll.
                    let wi = veh.wheels[wheels[i].foot_idx as usize].omega;
                    let wj = veh.wheels[wheels[j].foot_idx as usize].omega;
                    let spin_i = wi - wheels[i].along / wheels[i].radius;
                    let spin_j = wj - wheels[j].along / wheels[j].radius;
                    let d_spin = (spin_i - spin_j) * sgn;
                    if d_spin.abs() > 0.5 && lsd_lock > 0.0 {
                        let denom = (spin_i.abs() + spin_j.abs() + 4.0).max(4.0);
                        let shift = (d_spin / denom).clamp(-1.0, 1.0) * lsd_lock * 0.35 * t_half;
                        out_i = (out_i - shift).clamp(0.0, t_abs);
                        out_j = (t_abs - out_i).clamp(0.0, t_abs);
                    }
                    wheels[i].drive_force = (sgn * out_i) / wheels[i].radius;
                    wheels[j].drive_force = (sgn * out_j) / wheels[j].radius;
                }
            }
        }
    }

    // 4b. Traction Control (TC): symmetric closed-loop counterpart to ABS, capping excess drive torque so
    // driven wheels hold right at the Brush peak-slip window instead of spinning past breakaway
    // (bypassed during intentional burnout or active launch-control surge).
    for w in &mut wheels[..n_wheels] {
        let wd = &mut veh.wheels[w.foot_idx as usize];
        if veh.tc_enabled
            && !in_burnout
            && veh.launch_timer <= 0.0
            && !aloft
            && w.drives
            && w.drive_force * go > 0.0
            && handbrake < 0.05
        {
            let m_rim = w.inertia / (w.radius * w.radius);
            let rotor_comp = (m_rim + share) / share;
            let share_drv = mass / drivers;
            let rotor_comp_drv = (m_rim + share_drv) / share_drv;
            let sgn = go.signum();
            let v_x_dir = (w.along * sgn).max(0.0);
            // Cornering-aware TC: when lateral slip is using the friction ellipse, trim available longitudinal
            // traction budget along the circle `sqrt(1 - sy^2)` so driven rear wheels do not spin up mid-corner
            // and steal rear lateral grip (bypassed on handbrake or when `tc_enabled == false`).
            let lat_frac = if live.upright > 0.0 {
                (wd.slip_angle.abs() / 0.16).clamp(0.0, 1.0)
            } else {
                (wd.slip_angle.abs() / PEAK_SLIP_ANGLE).clamp(0.0, 0.95)
            };
            let corner_avail = if live.upright > 0.0 {
                (1.0 - lat_frac * lat_frac).max(0.0).sqrt()
            } else {
                (1.0 - lat_frac * lat_frac).sqrt().max(0.18)
            };
            // Hold wheel rim speed right at peak traction (`1.00..1.25 * PEAK_SLIP_RATIO`, allowing slightly more slip on sport cars).
            let kappa_tc = (1.0 + 0.25 * sport) * PEAK_SLIP_RATIO * corner_avail;
            let v_target_tc = v_x_dir + v_x_dir.max(MIN_ACTIVE_LONG_DENOM) * kappa_tc;
            let omega_target_tc = v_target_tc / w.radius;
            // Exact coupled solution so `pushed_long <= w.base_most * corner_avail` AND `omega_new == (v_x_new + v_slip) / r`.
            let l_tc_max = ((w.base_most * corner_avail * rotor_comp_drv + ROLL_RESIST * w.press * h * rotor_comp) * w.radius
                + (omega_target_tc - wd.omega * sgn) * w.inertia)
                .max(0.0);
            let f_tc_max = l_tc_max / (rotor_comp * h * w.radius);
            let raw_f = w.drive_force.abs();
            if raw_f > f_tc_max && raw_f > 1e-4 {
                wd.tc_cut = (1.0 - f_tc_max / raw_f).clamp(0.0, 0.96);
                veh.tc_active = true;
                w.drive_force = sgn * f_tc_max;
            } else {
                wd.tc_cut = (wd.tc_cut - 16.0 * h).max(0.0);
            }
        } else {
            wd.tc_cut = (wd.tc_cut - 16.0 * h).max(0.0);
        }
        total_drive_flat += w.drive_force * h * dot(w.wheel, flat);
    }

    if n_wheels > 0 {
        let on_share = mass / n_wheels as f32;
        // Arcade nitro rear jet impulse along chassis forward (bounded by grounded wheel share).
        let jet = if !flies && !in_burnout && !stalled && boost_jet > 0.0 && go > 0.0 {
            let v_fwd = rolls.max(0.0);
            let v_opp = (-rolls).max(0.0);
            let drive_gate = 1.0 - (v_opp / DRIVE_OPPOSE_BLEND).clamp(0.0, 1.0);
            let drag_top = ROLL_RESIST * G * live.fall.max(0.05) + AERO_DRAG * top_dir_fwd * top_dir_fwd;
            let mult = boost_thrust * (1.0 + 0.45 * launch_surge);
            let total_power = live.power * (mult + boost_jet);
            let v_zero = top_dir_fwd.max(1.0) / (1.0 - (drag_top / total_power.max(1.0)).min(0.45));
            go * live.power
                * boost_jet
                * (1.0 - v_fwd / v_zero).clamp(0.0, 1.0)
                * drive_gate
                * (n_wheels as f32 / n)
                * mass
                * h
        } else {
            0.0
        };
        let dv_drive_flat = (total_drive_flat + jet) * b.inv_mass;
        let eng_max = ENGINE_BRAKE * (1.0 - 0.38 * heavy);
        // Peak lateral slip angle:
        // - Rear tyres peak at textbook road-tyre `PEAK_SLIP_ANGLE` (0.115 rad / ~6.6 deg) for progressive drift breakaway.
        // - Front steered tyres tolerate slightly higher turn-in angles (0.24..0.30 rad) so digital full-lock steering
        //   stays crisp instead of washing out into immediate understeer.
        // - Rounded-profile two-wheeler tyres (`upright > 0`) peak broadly around 0.32 rad (~18 deg).
        let alpha_peak_rear = if live.upright > 0.0 { 0.32 } else { PEAK_SLIP_ANGLE };
        let alpha_peak_front = if live.upright > 0.0 { 0.32 } else { 0.24 + 0.06 * sport };

        // 4c. Per-wheel torque balance -> free wheel angular velocity -> slip ratio/angle -> Brush curve caps.
        for w in &mut wheels[..n_wheels] {
            let wd = &mut veh.wheels[w.foot_idx as usize];
            wd.abs_active = false;

            let m_rim = w.inertia / (w.radius * w.radius);
            let m_coupled = (m_rim * share) / (m_rim + share);
            // Compensate rotor inertia ratio so motor `power` delivers its calibrated chassis acceleration in adhesion.
            let rotor_comp = (m_rim + share) / share;

            // Peak friction caps before Brush sliding drop-off (lateral grip uses `tire_lat_mul` so flat sidewalls collapse laterally).
            let lat_base = if w.tire_long_mul > 1e-4 {
                w.base_most * (w.tire_lat_mul / w.tire_long_mul)
            } else {
                0.0
            };
            let lat_cap_peak = if !w.steers {
                if handbrake > 0.05 {
                    lat_base * (1.0 - 0.50 * handbrake)
                } else if live.upright == 0.0
                    && w.drives
                    && go > 0.5
                    && veh.steer_now.abs() > 0.4
                    && rolls > 45.0 - 10.0 * sport
                {
                    lat_base * (1.0 - (0.18 + 0.12 * sport) * (go - 0.5) * 2.0 * veh.steer_now.abs() * power_slide * if by_hand { SLIDE_CUT } else { 1.0 })
                } else {
                    lat_base
                }
            } else if w.along * go < 0.0 {
                lat_base * (1.0 + 0.06 * sport)
            } else {
                lat_base * (1.0 + 0.08 * sport)
            };
            let long_cap_peak = if go > 0.0 && w.drives && !in_burnout {
                w.base_most * (1.0 + 0.45 * launch_surge)
            } else {
                w.base_most
            };

            if aloft {
                w.want_long = 0.0;
                w.long_cap = long_cap_peak;
                w.lat_cap = lat_cap_peak;
                w.lat_curve_cap = lat_cap_peak;
                w.omega_free = wd.omega * (1.0 - 1.5 * h).max(0.0);
                continue;
            }

            if in_burnout {
                if w.steers {
                    let pin = live.grip * w.surf * w.load_mu * G * 0.95 * on_share * h;
                    w.want_long = (-w.along * on_share).clamp(-pin, pin);
                    w.omega_free = 0.0;
                    w.caliper_clamped = true;
                    w.slip_ratio = 0.0;
                } else {
                    // Driven rear wheels spin up naturally under full engine torque during burnout.
                    let t_burn = live.power * (1.2 + 0.8 * veh.burnout_charge) * (mass / drivers) * w.radius;
                    let w_next = (wd.omega + (t_burn / w.inertia) * h) / (1.0 + 2.8 * h);
                    w.omega_free = w_next.clamp(0.0, (92.0 / w.radius).max(16.0));
                    w.want_long = 0.0;
                    w.slip_ratio = ((w.omega_free * w.radius - w.along) / (w.omega_free * w.radius).max(MIN_ACTIVE_LONG_DENOM)).clamp(-2.0, 2.0);
                }
                w.slip_angle = (-w.v_lat).atan2(w.along.abs().max(MIN_LAT_DENOM));
                w.long_cap = long_cap_peak;
                w.lat_cap = lat_cap_peak;
                w.lat_curve_cap = lat_cap_peak;
                continue;
            }

            let v_abs = w.along.abs();
            let v_pred = w.along + dv_drive_flat * dot(w.wheel, flat);
            let p_pred = v_pred * on_share;
            let v_pred_abs = v_pred.abs();

            // 1. Rolling resistance + rough/curb/offroad drag + deflated/shredded tire drag + water displacement + damaged front alignment drag.
            let extra_rr = if veh.surface_grip > 0.0 { 0.0 } else { surface_extra_rr(w.surf_class) };
            let j_rr = (ROLL_RESIST + extra_rr + w.tire_extra_rr + w.water_drag) * w.press * h;
            let j_dmg_drag = if w.steers && (w.foot_idx as usize) < 4 {
                let dmg = (1.0 - veh.wheel_health[w.foot_idx as usize]).clamp(0.0, 1.0);
                dmg * 0.22 * w.press * h * pull_speed_scale
            } else {
                0.0
            };
            let j_offroad = if w.base < 0.72 { v_abs * 0.06 * (1.0 - w.base) * share * h } else { 0.0 };

            // 2. Aerodynamic drag + quadratic overspeed bleed above `top`.
            let j_aero = AERO_DRAG * v_abs * v_abs * share * h;
            let over_top = if w.along >= 0.0 { top_dir_fwd } else { live.top * 0.35 };
            let j_over = if v_abs > over_top {
                let a_over = 0.25 * (v_abs * v_abs - over_top * over_top) / over_top.max(1.0);
                (a_over * share * h - j_rr - j_aero).max(0.0).min((v_abs - over_top) * share)
            } else {
                0.0
            };

            // 3. Closed-throttle engine braking (overrun, independent of `power`, scaled down by `heavy`).
            let u_same = if v_pred * go > 0.0 { go.abs() } else { 0.0 };
            let top_dir = if v_pred >= 0.0 { top_dir_fwd } else { live.top * 0.35 };
            let v_demand = top_dir * (u_same * (1.0 + DEMAND_THROTTLE) / (u_same + DEMAND_THROTTLE));
            let overrun = (v_pred_abs - v_demand).max(0.0);
            let h2 = HOLD_SPEED * HOLD_SPEED;
            let h4 = h2 * h2;
            let o2 = overrun * overrun;
            let o4 = o2 * o2;
            let closed = (1.0 - u_same).clamp(0.0, 1.0);
            let j_eng = eng_max * closed * (o4 / (o4 + h4)) * share * h;

            // 4. Standstill / hill-start auto-hold brake (cancels slope creep smoothly up to `w.base_most`).
            let u_cmd = if p_pred > 0.0 {
                go.max(0.0)
            } else if p_pred < 0.0 {
                (-go).max(0.0)
            } else {
                0.0
            };
            let rel_r = u_cmd / HOLD_RELEASE;
            let v2 = v_pred_abs * v_pred_abs;
            let v4 = v2 * v2;
            let j_hold = w.base_most * (h4 / (v4 + h4)) / (1.0 + rel_r * rel_r * rel_r);

            let j_passive_wheel = j_rr + j_dmg_drag + j_eng + j_hold;
            let j_chassis_drag = j_aero + j_over + j_offroad;

            // 5. Service brake (with 62/38 front/rear brake bias and real ABS target-slip modulation)
            //    + rear handbrake (bypasses ABS for drifting unless stronger service braking is active).
            let brake_bias = if has_split_axles {
                if w.steers { 0.62 * n / steer_cnt } else { 0.38 * n / rear_cnt }
            } else {
                1.0
            };
            let raw_svc = if v_pred * go < 0.0 {
                go.abs() * (live.power * 2.5).max(live.grip * w.surf * G * 1.65) * share * brake_bias * h
            } else {
                0.0
            };
            let svc = if raw_svc > 0.0 && veh.abs_enabled && w.along.abs() > ABS_MIN_SPEED {
                // Exact coupled ABS solution so `pushed_long == w.base_most` AND `omega_new` stays in the ~8% peak-slip window.
                let omega_target_abs = w.along.abs() * (1.0 - 0.80 * PEAK_SLIP_RATIO) / w.radius;
                let l_abs_total =
                    (w.base_most * rotor_comp * w.radius + (wd.omega.abs() - omega_target_abs) * w.inertia).max(0.0);
                let j_abs_svc = (l_abs_total / (rotor_comp * w.radius) - j_passive_wheel).max(0.0);
                if raw_svc > j_abs_svc {
                    wd.abs_active = true;
                    veh.abs_active = true;
                    j_abs_svc
                } else {
                    raw_svc
                }
            } else {
                raw_svc
            };

            let hb = if !w.steers && handbrake > 0.0 {
                let drift_t = (go.max(0.0) / 0.25).min(1.0);
                let drift_coef = if w.drives { 0.14 } else { 0.16 };
                let hb_coef = 0.65 + (drift_coef - 0.65) * drift_t;
                live.grip * w.surf * G * hb_coef * share * h * handbrake
            } else {
                0.0
            };
            let service_governs = raw_svc > 0.0 && raw_svc >= hb;
            let j_brake = if service_governs { svc } else { svc.max(hb) };

            // Exact wheel-spin update (semi-implicit with coupled reduced mass `m_coupled`):
            // Drive torque accelerates `omega`, brake/hold/overrun torque decelerates `omega` without reversing it.
            let l_drive = w.drive_force * rotor_comp * h * w.radius;
            let brake_total_j = j_brake + j_passive_wheel;
            // Rear handbrake locks/high-slips the rear rotor for drifting when not overridden by stronger service ABS.
            let hb_lock_j = if !w.steers && handbrake > 0.05 && w.along.abs() > 15.0 && !service_governs {
                w.base_most * 1.45 * handbrake
            } else {
                0.0
            };
            let l_brake_mag = (brake_total_j.max(hb_lock_j) * rotor_comp) * w.radius;

            let omega_drv = wd.omega + l_drive / w.inertia;
            let (omega_free, caliper_clamped, caliper_reserve_j) = if omega_drv.abs() > 1e-4 {
                let d_brk = l_brake_mag / w.inertia;
                if d_brk >= omega_drv.abs() {
                    let unused_l = l_brake_mag - omega_drv.abs() * w.inertia;
                    (0.0, true, unused_l / (w.radius * rotor_comp))
                } else {
                    (omega_drv - omega_drv.signum() * d_brk, false, 0.0)
                }
            } else if l_brake_mag > 0.0 {
                (0.0, true, l_brake_mag / (w.radius * rotor_comp))
            } else {
                (0.0, false, 0.0)
            };
            let omega_lim = rev_limit_speed / w.radius;
            let omega_free = omega_free.clamp(-omega_lim, omega_lim);
            w.omega_free = omega_free;
            w.caliper_clamped = caliper_clamped;
            w.brake_force = brake_total_j / h;
            w.caliper_force = (j_brake + j_hold) / h;

            // Compute longitudinal slip ratio from the wheel's real angular velocity `wd.omega` (not un-reacted
            // `omega_free`) and lateral slip angle with low-speed denominator guards (Rule 3).
            let v_w = omega_free * w.radius;
            let v_w_real = wd.omega * w.radius;
            let active_torque = l_drive.abs() > 1e-3 || j_brake > 1e-4 || hb_lock_j > 1e-4;
            let v_denom_x = w
                .along
                .abs()
                .max(v_w_real.abs())
                .max(if active_torque { MIN_ACTIVE_LONG_DENOM } else { MIN_PASSIVE_LONG_DENOM });
            let slip_ratio = ((v_w_real - w.along) / v_denom_x).clamp(-2.0, 2.0);
            let slip_angle = (-w.v_lat).atan2(w.along.abs().max(MIN_LAT_DENOM));
            w.slip_ratio = slip_ratio;
            w.slip_angle = slip_angle;

            // Combined-slip Brush/Pacejka envelope `phi(sigma)`.
            let alpha_peak = if w.steers { alpha_peak_front } else { alpha_peak_rear };
            let sx_n = slip_ratio / PEAK_SLIP_RATIO;
            let sy_n = slip_angle / alpha_peak;
            let sigma = (sx_n * sx_n + sy_n * sy_n).sqrt();
            let env = brush_tyre_envelope(sigma, w.slide_ratio);
            if tells {
                wd.peak.over = wd.peak.over.max(sigma);
            }
            // Above peak slip (`sigma > 1`), 4-wheel vehicle tyres drop progressively toward `w.slide_ratio`
            // for realistic drift breakaway and locked-wheel braking. Upright single-track two-wheelers
            // (`upright > 0`) keep flat toroidal-tyre grip across full-lock lean angles so narrow front-heavy
            // scooters cannot snap-spin under counter-steer assist.
            let breakaway_scale = if live.upright == 0.0 && sigma > 1.0 { env } else { 1.0 };

            // A locked braking wheel (`slip_ratio << -0.35` with ABS off) slides along its travel vector and
            // loses directional steering authority compared to an ABS-modulated wheel rolling near peak slip.
            let lock_lat_loss = if !veh.abs_enabled && slip_ratio < -0.35 && w.along.abs() > ABS_MIN_SPEED {
                let lock_t = ((-slip_ratio - 0.35) / 0.65).clamp(0.0, 1.0);
                1.0 - 0.72 * lock_t
            } else {
                1.0
            };

            w.long_cap = long_cap_peak * breakaway_scale;
            w.lat_cap = lat_cap_peak * breakaway_scale * lock_lat_loss;
            w.lat_curve_cap = w.lat_cap;

            // Coupled longitudinal tyre impulse demand:
            // - From rim-vs-road slip velocity `(v_w - v_x) * m_coupled`
            // - Plus caliper clamp reserve when brakes hold the wheel locked/at standstill
            // - Plus passive chassis aero/overspeed/offroad drag applied cleanly without reversing travel.
            let j_from_spin = (v_w - w.along) * m_coupled;
            let j_caliper = if caliper_clamped && w.along.abs() > 1e-6 {
                let stop_need = w.along.abs() * on_share;
                let extra = caliper_reserve_j.min((stop_need - j_from_spin.abs()).max(0.0));
                -w.along.signum() * extra
            } else {
                0.0
            };
            let raw_long = j_from_spin + j_caliper;
            // Clamp braking/passive opposition so it never reverses `p_pred` in one step.
            let want_long = if w.drive_force * raw_long <= 0.0 && raw_long * p_pred < 0.0 {
                let cap_stop = p_pred.abs();
                raw_long.clamp(-cap_stop, cap_stop)
            } else {
                raw_long
            };
            let chassis_drag = j_chassis_drag.min((p_pred.abs() - want_long.abs()).max(0.0));
            w.chassis_drag_j = if p_pred > 0.0 {
                -chassis_drag
            } else if p_pred < 0.0 {
                chassis_drag
            } else {
                0.0
            };
            w.want_long = want_long;
            w.braking_mode = want_long * w.along < 0.0;
        }

        // Apply chassis aerodynamic / overspeed / offroad drag (along chassis heading) + arcade nitro jet.
        if jet > 0.0 {
            kick(b, [0.0; 3], scale(flat, jet));
        }
        for w in &wheels[..n_wheels] {
            if w.chassis_drag_j != 0.0 {
                kick(b, [0.0; 3], scale(flat, w.chassis_drag_j));
            }
        }

        // One-sided hub scrape drag on detached front steering corners (#584).
        if !flies && rolls.abs() > 2.0 && live.grip > 0.0 {
            let drag_dir = scale(flat, -rolls.signum());
            let max_scrape = mass * rolls.abs() * 0.06;
            for (i, f) in live.feet.iter().enumerate().take(4) {
                if !f.steers || !veh.wheel_detached(i) {
                    continue;
                }
                let r_hub = turn(b.rot, sub(f.at, b.com));
                let scrape_at = [r_hub[0], 0.0, r_hub[2]];
                let scrape_j = (0.16 * (weight / n) * h * pull_speed_scale * live.grip.min(1.5)).min(max_scrape);
                if scrape_j > 0.0 {
                    kick(b, scrape_at, scale(drag_dir, scrape_j));
                }
            }
        }

        // 4d. Simultaneous Jacobi combined-slip friction ellipse solve (`GRIPS` rounds, Rule 14 order-independent).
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
                let g_ij = b.inv_mass * dot(wheels[i].across, wheels[j].across) + dot(cross_r[i], inv_i_cr[j]);
                row_sum += g_ij.abs();
            }
            lat_mass[i] = lateral_effective_mass(share, row_sum, live.upright);
        }

        let mut pushed_long = [0.0f32; MAX_FEET];
        let mut gripped = [0.0f32; MAX_FEET];
        let mut d_long = [0.0f32; MAX_FEET];
        let mut d_lat = [0.0f32; MAX_FEET];
        for _ in 0..GRIPS {
            for i in 0..n_wheels {
                let w = &wheels[i];
                let t_lat = (gripped[i] - dot(b.speed_at(w.at_lat), w.across) * lat_mass[i])
                    .clamp(-w.lat_curve_cap, w.lat_curve_cap);
                let (new_long, new_lat) =
                    project_friction_ellipse(w.want_long, t_lat, w.long_cap, w.lat_cap, w.braking_mode);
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

        // 4e. Newton's 3rd law wheel angular velocity reaction + visual `foot.spun` integration.
        for i in 0..n_wheels {
            let w = &wheels[i];
            let foot = &mut live.feet[w.foot_idx as usize];
            let wd = &mut veh.wheels[w.foot_idx as usize];
            let v_x_new = dot(b.speed_at(w.at_long), w.wheel);
            let v_y_new = dot(b.speed_at(w.at_lat), w.across);
            let omega_lim = rev_limit_speed / w.radius;

            let omega_new = if in_burnout {
                w.omega_free
            } else if w.caliper_clamped && w.caliper_force * h >= pushed_long[i].abs() * 0.98 {
                // Caliper torque holds the wheel locked at zero spin (standstill hold or locked brake).
                0.0
            } else {
                let candidate = w.omega_free - (pushed_long[i] * w.radius) / w.inertia;
                // In non-saturated adhesion, prevent small multi-wheel cross-coupling overshoot across `v_x_new / r`.
                let saturated = (w.want_long - pushed_long[i]).abs() > 1e-2 * w.long_cap.max(1.0);
                if !saturated && w.caliper_force == 0.0 && w.drive_force.abs() < 1e-3 {
                    v_x_new / w.radius
                } else {
                    candidate.clamp(-omega_lim, omega_lim)
                }
            };
            wd.omega = omega_new;
            wd.last_vx = v_x_new;

            // Update telemetry slip ratio & slip angle from post-solve wheel & chassis state.
            let v_w_new = omega_new * w.radius;
            let active = w.drive_force.abs() > 1e-2 || w.brake_force > 1e-2;
            let v_denom_x = v_x_new
                .abs()
                .max(v_w_new.abs())
                .max(if active { MIN_ACTIVE_LONG_DENOM } else { MIN_PASSIVE_LONG_DENOM });
            wd.slip_ratio = ((v_w_new - v_x_new) / v_denom_x).clamp(-2.0, 2.0);
            wd.slip_angle = (-v_y_new).atan2(v_x_new.abs().max(MIN_LAT_DENOM));
            wd.load = w.press * n / weight;
            if tells {
                wd.note((v_w_new - v_x_new).hypot(v_y_new));
            }
            foot.spun += omega_new * w.radius * h;
            wd.wobble_phase = (wd.wobble_phase + omega_new * h).rem_euclid(std::f32::consts::TAU);

            // Tire shredding: sustained fast driving on a flat tire (`<= 0.05` pressure above ~30 km/h) shreds rubber off the rim (#2168).
            let fi = w.foot_idx as usize;
            if fi < 4 && !veh.tire_shredded(fi) && veh.tire_pressure[fi] <= TIRE_FLAT_PRESSURE {
                let roll_speed = v_x_new.abs().max(v_w_new.abs());
                if roll_speed >= TIRE_SHRED_MIN_SPEED {
                    veh.tire_flat_dist[fi] += roll_speed.min(TIRE_SHRED_RATE_CAP) * h;
                    if veh.tire_flat_dist[fi] >= TIRE_SHRED_DIST_CELLS {
                        veh.tire_shredded |= 1u8 << fi;
                        veh.tire_punctured |= 1u8 << fi;
                        veh.tire_pressure[fi] = 0.0;
                    }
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
            veh.last_max_ellipse = max_e;
        }
    }

    // 5. Bounded driving assists & rollover recovery for actively driven (`told`) vehicles (#307 boxes 14 & 15).
    {
        let new_rolls = dot(b.vel, flat);
        let body_up = turn(b.rot, [0.0, 1.0, 0.0]);
        if live.on >= 2 && body_up[1] > 0.85 {
            if told && !recent_hit {
                let slip_now = if new_rolls > 15.0 { dot(b.vel, right).atan2(new_rolls) } else { 0.0 };
                let slip_allow = 0.45 + (1.0 - surf).max(0.0) * 0.35 + 0.08 * sport;
                let inv_i_yy = dot(body_up, b.turn_resist(body_up));
                let i_yy = if inv_i_yy > 1e-8 { 1.0 / inv_i_yy } else { 0.0 };
                if i_yy > 0.0 && yaw_budget > 0.0 {
                    let spin_y = dot(b.spin, body_up);
                    let dw = if handbrake > 0.1 && veh.steer_now.abs() > 0.1 && new_rolls > 25.0 {
                        let over = slip_now.abs();
                        let hold = (1.0 - ((over - slip_allow) / 0.42).clamp(0.0, 1.0)) * handbrake;
                        let want_yaw = -veh.steer_now
                            * (1.1 + (new_rolls / live.top.max(1.0)).min(1.0) * 0.95)
                            * (1.0 + (1.0 - surf).max(0.0) * 0.35)
                            * hold;
                        // A slide held by hand is turned by its tyres alone.
                        if by_hand { 0.0 } else { (want_yaw - spin_y) * (h * 4.2).min(1.0) }
                    } else if handbrake < 0.05 && (turning == 0.0 || slides > 0.0 && turning * rear_slip > 0.0 && spin_y * rear_slip > 0.0) {
                        // With the wheel let go. Opposite lock in a slide asks for no less, until the car stops turning into it.
                        let settle = (2.6 + 1.4 * heavy - 0.4 * sport).max(1.5);
                        -spin_y * (settle * h).min(1.0) * if turning == 0.0 { 1.0 } else { slides }
                    } else {
                        0.0
                    };
                    if dw != 0.0 {
                        let j_yaw = (dw * i_yy).clamp(-yaw_budget, yaw_budget);
                        b.spin = add(b.spin, b.turn_resist(scale(body_up, j_yaw)));
                    }
                }
            }
            veh.overturned = 0.0;
        } else if live.on == 0
            && !flies
            && body_up[1] < 0.45
            && dot(b.vel, b.vel) < 35.0 * 35.0
            && (b.apart < 0.15 || (veh.overturned >= 0.35 && b.apart < 0.45))
            && live.impact_cool <= 0.0
            && dot(b.spin, b.spin) <= 6.5 * 6.5
        {
            let settled = dot(b.vel, b.vel) < 20.0 * 20.0 && dot(b.spin, b.spin) < 2.25;
            if veh.overturned >= 0.35 || settled {
                veh.overturned += h;
            } else {
                veh.overturned = 0.0;
            }
            if told && veh.overturned >= 0.35 && (turning.abs() > 0.1 || (go.abs() > 0.1 && veh.overturned > 1.2)) {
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
        } else if live.on == 0 {
            veh.overturned = 0.0;
            if told && !recent_hit {
                let damp = (1.0 - 1.4 * h).max(0.0);
                b.spin[0] *= damp;
                b.spin[2] *= damp;
            }
        } else {
            veh.overturned = 0.0;
        }
    }

    // 6. Optional flight mode (for flying cars) + upright two-wheeler stabilization + jump.
    let touching = live.on > 0 || b.apart < 0.05;
    if let Some(fl) = veh.flight.as_mut() {
        if fl.can_fly() {
            if fl.hover > 0.0 || rise > 0.0 {
                fl.aloft = true;
            } else if rise < 0.0 && touching {
                fl.aloft = false;
            }
        }
    }
    let aloft_now = veh.flight.is_some_and(|fl| fl.can_fly() && fl.aloft);
    let rolling_barrel = veh.flight.is_some_and(|fl| fl.rolling > 0.0);

    if live.upright > 0.0 {
        if !aloft_now && !rolling_barrel {
            live.heading = flat[2].atan2(flat[0]);
            let want_up = if live.on >= 1 {
                unit(add([0.0, 1.0, 0.0], add(scale(flat, -road_grade), scale(right, -road_cross))))
            } else {
                [0.0, 1.0, 0.0]
            };
            let body_up = turn(b.rot, [0.0, 1.0, 0.0]);
            let k = (live.upright * h).min(1.0);
            if live.on >= 1 {
                let body_right = cross(front, body_up);
                let roll_angle = dot(want_up, body_right).atan2(dot(want_up, body_up));
                let want_roll = (roll_angle * 10.0).clamp(-12.0, 12.0);
                let spin_roll = dot(b.spin, front);
                let new_roll = spin_roll + (want_roll - spin_roll) * k;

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
            step_upright_attitude(
                b,
                live.front,
                live.upright,
                live.turns,
                live.steer,
                !live.feet.is_empty(),
                &mut live.heading,
                flat,
                go,
                turning,
                veh.flight.as_mut(),
                h,
            );
        }
    }

    if let Some(fl) = veh.flight.as_mut() {
        step_flight_lift(fl, b, ground, o, None, live.heading, live.power, live.top, go, side, rise, touching, h);
    }
    if live.fall != 1.0 && !aloft_now {
        b.vel[1] += G * h * (1.0 - live.fall);
    }
    if live.hop {
        live.hop = false;
        if live.jump > 0.0 && touching && !aloft_now {
            b.vel[1] = b.vel[1].max(0.0) + live.jump;
        }
    }
}

#[cfg(test)]
mod tire_tests {
    use super::super::tests::{car, fast_car, level, run, skidpad, the};
    use super::super::{
        LIVING_DAMAGE_TIRE_PRESSURE, LIVING_DAMAGE_TIRE_PUNCTURED, LIVING_DAMAGE_TIRE_SHREDDED,
    };
    use super::*;

    /// Foot index of Front-Left on `car(...)` (`feet = [RL, RR, FL, FR]` with `front = +X`, left = `-Z`).
    const CAR_FL: usize = 2;
    const CAR_FR: usize = 3;

    fn world_hub(bodies: &Bodies, id: u32, foot_idx: usize) -> V {
        let b = the(bodies, id);
        let f = &b.live.as_ref().unwrap().feet[foot_idx];
        let susp = if f.road.is_finite() { f.pressed - SAG * f.reach } else { 0.0 };
        let local = [f.at[0], f.at[1] + susp, f.at[2]];
        bodies.origin.world(add(b.pos, turn(b.rot, sub(local, b.com)))).map(|v| v as f32)
    }

    fn world_corner(bodies: &Bodies, id: u32, foot_idx: usize) -> V {
        let b = the(bodies, id);
        let f = &b.live.as_ref().unwrap().feet[foot_idx];
        bodies.origin.world(add(b.pos, turn(b.rot, sub(f.at, b.com)))).map(|v| v as f32)
    }

    #[test]
    fn tire_annulus_hit_punctures_only_struck_corner_and_rejects_hub_or_body() {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let id = car(&mut bodies, low);
        run(&mut bodies, 0.5, id, [0.0; 3]);

        let fl_hub = world_hub(&bodies, id, CAR_FL);
        let r_outer = WheelDyn::radius_from_reach(the(&bodies, id).live.as_ref().unwrap().feet[CAR_FL].reach);

        // Shot directly at hub center (alloy rim/hub): must NOT puncture rubber.
        assert_eq!(bodies.puncture_tire_at(id, fl_hub), None, "hub center shot must not puncture tire");
        assert_eq!(bodies.puncture_tire_at(id, [fl_hub[0] + r_outer * 0.3, fl_hub[1], fl_hub[2]]), None, "inner alloy rim shot must not puncture tire");
        // Shot outside tire outer crown (chassis body): must NOT puncture.
        assert_eq!(bodies.puncture_tire_at(id, [fl_hub[0], fl_hub[1] + r_outer * 1.35, fl_hub[2]]), None, "fender shot must not puncture tire");
        // NaN / invalid body / out-of-range wheel rejected safely.
        assert_eq!(bodies.puncture_tire_at(id, [f32::NAN, fl_hub[1], fl_hub[2]]), None);
        assert!(!bodies.puncture_tire(id, 4));
        assert!(!bodies.puncture_tire(999_999, 0));

        // Shot into FL rubber sidewall annulus (0.80 * r_outer above hub): punctures ONLY FL.
        let hit_pt = [fl_hub[0] + r_outer * 0.80, fl_hub[1], fl_hub[2] - 0.5];
        assert_eq!(bodies.puncture_tire_at(id, hit_pt), Some(CAR_FL), "rubber annulus shot must puncture FL");
        // Repeat shot into an already-punctured tire returns None/false (no repeat hiss).
        assert_eq!(bodies.puncture_tire_at(id, hit_pt), None, "repeat shot into punctured tire must not re-puncture");
        assert!(!bodies.puncture_tire(id, CAR_FL), "repeat puncture_tire on punctured wheel returns false");
        let veh = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap();
        assert_eq!(veh.tire_punctured, 1u8 << CAR_FL, "only FL punctured bit set");
        assert_eq!(veh.tire_shredded, 0);
    }

    #[test]
    fn tire_deflation_is_deterministic_tilts_chassis_and_recovers_on_repair() {
        let sim_deflate = || {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = car(&mut bodies, low);
            run(&mut bodies, 0.5, id, [0.0; 3]);
            let fl_y_before = world_corner(&bodies, id, CAR_FL)[1];
            let fr_y_before = world_corner(&bodies, id, CAR_FR)[1];
            assert!((fl_y_before - fr_y_before).abs() < 0.05, "intact car stands level");

            assert!(bodies.puncture_tire(id, CAR_FL));
            // Mid-deflation check (~0.40 s): pressure strictly in (0, 1).
            run(&mut bodies, 0.40, id, [0.0; 3]);
            let p_mid = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap().tire_pressure[CAR_FL];
            assert!(p_mid > 0.25 && p_mid < 0.75, "progressive deflation mid-way expected in (0.25, 0.75), got {p_mid}");

            // Complete deflation (~1.2 s total) + settle.
            run(&mut bodies, 1.10, id, [0.0; 3]);
            let veh = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap();
            let p_end = veh.tire_pressure[CAR_FL];
            assert_eq!(p_end, 0.0, "deflation finishes at 0.0 within 1.5 s");
            assert_eq!(veh.tire_pressure[CAR_FR], 1.0, "unpunctured FR stays 1.0");
            let fl_y_after = world_corner(&bodies, id, CAR_FL)[1];
            let fr_y_after = world_corner(&bodies, id, CAR_FR)[1];
            (p_mid, fl_y_before - fl_y_after, fr_y_after - fl_y_after, bodies, id)
        };

        let (p_mid_a, fl_drop_a, tilt_a, mut bodies, id) = sim_deflate();
        let (p_mid_b, fl_drop_b, tilt_b, _, _) = sim_deflate();
        assert_eq!(p_mid_a.to_bits(), p_mid_b.to_bits(), "deflation must be bit-exact deterministic");
        assert_eq!(fl_drop_a.to_bits(), fl_drop_b.to_bits(), "ride-height drop must be deterministic");
        assert!(fl_drop_a >= 0.75 && fl_drop_a <= 1.20, "FL corner must drop ~8-10 cm when flat (dropped {fl_drop_a:.3} cells)");
        assert!(tilt_a >= 0.45 && tilt_b >= 0.45, "chassis must visibly tilt toward flat FL (FR - FL = {tilt_a:.3} cells)");

        // Snapshot round-trip & repair.
        let snap = bodies.damage_snapshot(id).expect("damage_snapshot succeeds");
        assert_eq!(f32::from_bits(snap[LIVING_DAMAGE_TIRE_PRESSURE + CAR_FL]), 0.0);
        assert_eq!(snap[LIVING_DAMAGE_TIRE_PUNCTURED], 1u32 << CAR_FL);
        assert_eq!(snap[LIVING_DAMAGE_TIRE_SHREDDED], 0);

        let mut bad = snap;
        bad[LIVING_DAMAGE_TIRE_PRESSURE] = f32::NAN.to_bits();
        assert!(!bodies.restore_damage(id, &bad), "NaN tire_pressure must be rejected");

        assert!(bodies.repair(id), "repair succeeds");
        run(&mut bodies, 0.6, id, [0.0; 3]);
        let veh = the(&bodies, id).live.as_ref().unwrap().vehicle().unwrap();
        assert_eq!(veh.tire_pressure, [1.0; 4]);
        assert_eq!(veh.tire_punctured, 0);
        assert_eq!(veh.tire_shredded, 0);
        let fl_y_rep = world_corner(&bodies, id, CAR_FL)[1];
        let fr_y_rep = world_corner(&bodies, id, CAR_FR)[1];
        assert!((fl_y_rep - fr_y_rep).abs() < 0.08, "repaired car stands level again (diff={:.3})", fl_y_rep - fr_y_rep);
    }

    #[test]
    fn flat_tire_pulls_asymmetrically_loses_grip_and_shreds_at_speed() {
        let drive_straight = |flat_fl: bool| -> (f32, f32, f32) {
            let mut bodies = Bodies::new();
            let low = level(&mut bodies);
            let id = fast_car(&mut bodies, low, 2);
            run(&mut bodies, 0.4, id, [0.0; 3]);
            if flat_fl {
                // `fast_car` feet are front-first: `[FL=0, FR=1, RL=2, RR=3]`.
                assert!(bodies.puncture_tire(id, 0));
                run(&mut bodies, 1.1, id, [0.0; 3]);
            }
            let z0 = the(&bodies, id).pos[2];
            // Accelerate straight (turn = 0) for 2.0 s, then brake for 1.0 s.
            run(&mut bodies, 2.0, id, [1.0, 0.0, 0.0]);
            let z_after_drive = the(&bodies, id).pos[2] - z0;
            let spd_drive = the(&bodies, id).vel[0];
            run(&mut bodies, 1.0, id, [-1.0, 0.0, 0.0]);
            let z_after_brake = the(&bodies, id).pos[2] - z0;
            (z_after_drive, z_after_brake, spd_drive)
        };

        let (z_drv_ok, _, spd_ok) = drive_straight(false);
        let (z_drv_flat, z_brk_flat, spd_flat) = drive_straight(true);
        // Front = +X, right = +Z, left = -Z -> flat FL pulls strongly toward -Z (left)!
        assert!(z_drv_ok.abs() < 1.5, "intact car drives straight (dz={z_drv_ok:.2})");
        assert!(z_drv_flat < -4.0, "flat FL must pull left under throttle (dz={z_drv_flat:.2})");
        assert!(z_brk_flat < z_drv_flat - 1.0, "flat FL must continue pulling left under braking (z_drv={z_drv_flat:.2}, z_brk={z_brk_flat:.2})");
        assert!(spd_flat < spd_ok * 0.96, "flat FL rolling drag must reduce acceleration (flat={spd_flat:.1} vs ok={spd_ok:.1})");

        // Sustained fast driving on flat FL shreds the rubber off the rim; slow limping does not!
        let mut slow_b = Bodies::new();
        let slow_low = level(&mut slow_b);
        let slow_id = car(&mut slow_b, slow_low);
        run(&mut slow_b, 0.4, slow_id, [0.0; 3]);
        assert!(slow_b.puncture_tire(slow_id, CAR_FL));
        run(&mut slow_b, 1.2, slow_id, [0.0; 3]);
        run(&mut slow_b, 3.0, slow_id, [0.22, 0.0, 0.0]);
        let slow_veh = the(&slow_b, slow_id).live.as_ref().unwrap().vehicle().unwrap();
        assert_eq!(slow_veh.tire_shredded, 0, "slow limping (<30 km/h) must not shred flat tire");

        let mut fast_b = Bodies::new();
        let fast_low = skidpad(&mut fast_b);
        let fast_id = fast_car(&mut fast_b, fast_low, 2);
        run(&mut fast_b, 0.4, fast_id, [0.0; 3]);
        assert!(fast_b.puncture_tire(fast_id, 0));
        run(&mut fast_b, 1.1, fast_id, [0.0; 3]);
        let fl_y_flat = world_corner(&fast_b, fast_id, 0)[1];
        // Drive hard at speed (~4–6 s above 30 km/h, plus ~2 s acceleration from rest) on the wide skidpad so flat-roll distance reaches TIRE_SHRED_DIST_CELLS.
        run(&mut fast_b, 6.5, fast_id, [0.95, 0.35, 0.0]);
        let fast_b_ref = the(&fast_b, fast_id);
        let fast_live = fast_b_ref.live.as_ref().unwrap();
        let fast_veh = fast_live.vehicle().unwrap();
        assert_ne!(
            fast_veh.tire_shredded & 1,
            0,
            "sustained high-speed flat driving must shred FL tire (pos={:?}, vel={:?}, on={}, p={:?}, dist={:?})",
            fast_b_ref.pos, fast_b_ref.vel, fast_live.on, fast_veh.tire_pressure, fast_veh.tire_flat_dist
        );
        // Step one more frame while rolling on the shredded rim and verify a real SCRAPE wire record is emitted with live surface kind.
        fast_b.out.clear();
        fast_b.drive(fast_id, 0.95, 0.35, 0.0, false, false);
        fast_b.advance(1.0 / 60.0);
        let mut saw_scrape = false;
        let mut wi = 0usize;
        while wi + 2 <= fast_b.out.len() {
            let tag = fast_b.out[wi];
            let len = fast_b.out[wi + 1] as usize;
            if tag == SCRAPE && len >= SCRAPE_WORDS && fast_b.out[wi + 2] == fast_id {
                let kind = fast_b.out[wi + 2 + 6] as u16;
                assert_eq!(crate::kinds::material(kind), crate::kinds::ASPHALT, "asphalt skidpad rim scrape reports ASPHALT");
                saw_scrape = true;
            }
            wi += 2 + len;
        }
        assert!(saw_scrape, "rolling on shredded bare rim must emit SCRAPE wire telemetry");
        // Verify rolling on a shredded bare rim over GRASS reports GRASS (not hardcoded asphalt).
        {
            let mut grass_b = Bodies::new();
            let grass_runs: Vec<crate::scratch::Run> = (2398..2400)
                .flat_map(|y| (3800..4400).map(move |z| crate::scratch::Run { x0: 0, x1: 2000, y, z, kind: crate::kinds::kind(crate::kinds::GRASS, 0) }))
                .collect();
            grass_b.ground.push(crate::Edit::Runs(grass_runs), false, None);
            let gid = fast_car(&mut grass_b, [200, 2403, 4100], 2);
            run(&mut grass_b, 0.4, gid, [0.0; 3]);
            let mut snap = grass_b.damage_snapshot(gid).unwrap();
            snap[LIVING_DAMAGE_TIRE_PRESSURE] = 0.0f32.to_bits();
            snap[LIVING_DAMAGE_TIRE_PUNCTURED] = 1;
            snap[LIVING_DAMAGE_TIRE_SHREDDED] = 1;
            assert!(grass_b.restore_damage(gid, &snap));
            run(&mut grass_b, 1.5, gid, [1.0, 0.0, 0.0]);
            grass_b.out.clear();
            grass_b.drive(gid, 1.0, 0.0, 0.0, false, false);
            grass_b.advance(1.0 / 60.0);
            let mut saw_grass = false;
            let mut gi = 0usize;
            while gi + 2 <= grass_b.out.len() {
                let tag = grass_b.out[gi];
                let len = grass_b.out[gi + 1] as usize;
                if tag == SCRAPE && len >= SCRAPE_WORDS && grass_b.out[gi + 2] == gid {
                    let kind = grass_b.out[gi + 2 + 6] as u16;
                    assert_eq!(crate::kinds::material(kind), crate::kinds::GRASS, "grass bare-rim scrape reports GRASS");
                    saw_grass = true;
                }
                gi += 2 + len;
            }
            assert!(saw_grass, "rolling on shredded bare rim over grass must emit GRASS SCRAPE telemetry");
        }
        // Come to rest and check extra ~2 cm bare-rim radius drop vs flat rubber.
        run(&mut fast_b, 3.0, fast_id, [0.0; 3]);
        let fl_y_shred = world_corner(&fast_b, fast_id, 0)[1];
        assert!(fl_y_shred < fl_y_flat - 0.14, "shredded bare rim must drop ~2 cm lower than flat rubber (flat={fl_y_flat:.3}, shred={fl_y_shred:.3})");
        assert!(!fast_b.puncture_tire(fast_id, 0), "shredded bare rim rejects repeat puncture");

        // Opposite lock (+0.9 right steer) with flat or shredded FL must STILL turn right (negative spin[1] in +X fwd/+Z right frame, i.e., yaw into +Z) at 80 km/h!
        let check_opposite_lock_80kmh = |shredded: bool| -> f32 {
            let mut b = Bodies::new();
            let lo = skidpad(&mut b);
            let id = fast_car(&mut b, lo, 2);
            run(&mut b, 0.4, id, [0.0; 3]);
            // Accelerate to ~80 km/h (~222 cells/s) intact first.
            run(&mut b, 2.0, id, [1.0, 0.0, 0.0]);
            let mut snap = b.damage_snapshot(id).unwrap();
            snap[LIVING_DAMAGE_TIRE_PRESSURE] = 0.0f32.to_bits();
            snap[LIVING_DAMAGE_TIRE_PUNCTURED] = 1;
            snap[LIVING_DAMAGE_TIRE_SHREDDED] = u32::from(shredded);
            assert!(b.restore_damage(id, &snap));
            let z0 = the(&b, id).pos[2];
            run(&mut b, 1.0, id, [0.6, 0.9, 0.0]);
            the(&b, id).pos[2] - z0
        };
        let dz_opp_flat = check_opposite_lock_80kmh(false);
        let dz_opp_shred = check_opposite_lock_80kmh(true);
        assert!(dz_opp_flat > 8.0, "opposite lock at 80 km/h with flat FL must turn right (+z), got dz={dz_opp_flat:.2}");
        assert!(dz_opp_shred > 2.0, "opposite lock at 80 km/h with shredded FL must still turn right (+z), got dz={dz_opp_shred:.2}");

        // Compare sustained turning lateral acceleration (intact > flat front axle > shredded front axle).
        let turn_lat_g = |flat_front: bool, shred_front: bool| -> f32 {
            let mut b = Bodies::new();
            let lo = skidpad(&mut b);
            let id = fast_car(&mut b, lo, 2);
            run(&mut b, 0.4, id, [0.0; 3]);
            if flat_front || shred_front {
                let mut snap = b.damage_snapshot(id).unwrap();
                snap[LIVING_DAMAGE_TIRE_PRESSURE] = 0.0f32.to_bits();
                snap[LIVING_DAMAGE_TIRE_PRESSURE + 1] = 0.0f32.to_bits();
                snap[LIVING_DAMAGE_TIRE_PUNCTURED] = 0b0011;
                snap[LIVING_DAMAGE_TIRE_SHREDDED] = if shred_front { 0b0011 } else { 0 };
                assert!(b.restore_damage(id, &snap));
            }
            run(&mut b, 1.4, id, [0.85, 0.0, 0.0]);
            run(&mut b, 1.2, id, [0.75, 0.85, 0.0]);
            let body = the(&b, id);
            let speed = (body.vel[0] * body.vel[0] + body.vel[2] * body.vel[2]).sqrt();
            (speed * body.spin[1].abs()) / G
        };
        let g_intact = turn_lat_g(false, false);
        let g_flat = turn_lat_g(true, false);
        let g_shred = turn_lat_g(true, true);
        assert!(
            g_intact > g_flat + 0.08 && g_flat > g_shred + 0.04,
            "cornering lateral grip must drop intact > flat > shredded (intact={g_intact:.3}g, flat={g_flat:.3}g, shredded={g_shred:.3}g)"
        );

        // Snapshot preserves shredded bit cleanly.
        let snap = fast_b.damage_snapshot(fast_id).unwrap();
        assert_eq!(snap[LIVING_DAMAGE_TIRE_SHREDDED], 1);
        let mut fresh = Bodies::new();
        let f_low = level(&mut fresh);
        let f_id = fast_car(&mut fresh, f_low, 2);
        assert!(fresh.restore_damage(f_id, &snap));
        let rv = the(&fresh, f_id).live.as_ref().unwrap().vehicle().unwrap();
        assert_eq!(rv.tire_shredded, 1);
        assert_eq!(rv.tire_punctured, 1);
        assert_eq!(rv.tire_pressure[0], 0.0);
    }
}

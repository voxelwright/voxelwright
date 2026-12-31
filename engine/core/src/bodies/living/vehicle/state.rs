//! Persistent vehicle and wheel state, motor tuning, damage queries and telemetry.
use super::super::Foot;
use super::*;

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
    pub(super) last_vx: f32,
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
pub(in super::super) struct Rubbing {
    pub step: u64,
    pub most: f32,
    pub of: Rub,
}

/// Words of one wheel in a `WHEELS` record, and of a whole car (#2017).
pub(crate) const WHEEL_WORDS: usize = 3;
pub(crate) const WHEELS_WORDS: usize = 2 + 4 * WHEEL_WORDS;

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
    pub(super) fn note(&mut self, slide: f32) {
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
    fn told(&mut self, foot: &Foot, gone: bool) -> [u32; WHEEL_WORDS] {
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
    /// The way out of the wall its nose is held by, level, and for how much longer that counts (seconds) (`steer_off`).
    pub(crate) nosed: V,
    pub(crate) nosed_for: f32,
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
    pub(in super::super) rubbing: Rubbing,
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
    pub(in super::super) launch_power: f32,
    /// Nitrous / turbo boost: driver request, rechargeable reserve (0..1), active boost flag, recharge cooldown, and air time.
    pub boost_ask: bool,
    pub boost_fuel: f32,
    pub boost_on: bool,
    /// Peak road texture since the last LIVE report, in thirds.
    pub(crate) road_pulse: u32,
    pub(in super::super) boost_cd: f32,
    pub(in super::super) air_time: f32,
    pub overturned: f32,
    /// Optional per-vehicle rain wetness override (0..1; combined with core `Bodies::rain_intensity` via max),
    /// optional explicit surface grip override (<= 0 uses live per-wheel `Ground`), and mean dry base grip.
    pub wetness: f32,
    /// Fraction of the cabin filled by the sea (0..=1), retained through sleep.
    pub flood: f32,
    pub surface_grip: f32,
    pub surf_base: f32,
    /// Last resolved 2D road plane slopes `(road_grade, road_cross)` held/decayed across rank-1 or diagonal contacts.
    pub(in super::super) road_grade: f32,
    pub(in super::super) road_cross: f32,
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
    /// Post-impact lateral grip yield (`0..1`), armed only on meaningful off-center or heavy slams and decaying over ~0.32 s.
    pub(in crate::bodies) impact_slip_loss: f32,
    /// Driven along a line by the solver itself (#712, pilot.rs), until taken off.
    pub pilot: Option<Box<crate::bodies::pilot::Pilot>>,
    /// The wheel angle the pilot asked this substep (radians), set in place of the steering the motor works out.
    pub(in super::super) pilot_steer: Option<f32>,
    /// Optional flight/hover state if a vehicle motor also carries `hover > 0` or `lift > 0`.
    pub flight: Option<FlyerState>,
}

/// Where a vehicle's two axles are along the way it drives (its grid's cells), and how many wheels each has (#2017).
#[derive(Clone, Copy, PartialEq)]
pub(in super::super) struct Axles {
    /// The middle of all its wheels: one ahead of it is of the front axle.
    mid: f32,
    ahead: (f32, f32),
    behind: (f32, f32),
}

impl Axles {
    /// `None` where no wheel stands ahead of another.
    pub(in super::super) fn of(feet: &[Foot], front: u8) -> Option<Self> {
        let along = |f: &Foot| dot(f.at, FRONTS[front as usize]);
        let mid = feet.iter().map(along).sum::<f32>() / feet.len().max(1) as f32;
        let mean = |ahead: bool| {
            let (sum, n) =
                feet.iter().map(along).filter(|&a| (a > mid) == ahead).fold((0.0, 0.0), |(s, n), a| (s + a, n + 1.0));
            (sum / f32::max(n, 1.0), n)
        };
        let (ahead, behind) = (mean(true), mean(false));
        (ahead.1 > 0.0 && behind.1 > 0.0 && ahead.0 - behind.0 > 1.0).then_some(Self { mid, ahead, behind })
    }

    /// Where its weight must be along the way it drives for the front axle to carry `share` of it.
    pub(in super::super) fn middle(&self, share: f32) -> f32 {
        self.behind.0 + share * (self.ahead.0 - self.behind.0)
    }

    /// What a wheel at `along` carries standing still, against an even part each, with `share` on the front axle.
    pub(super) fn carries(&self, along: f32, share: f32) -> f32 {
        let (part, n) = if along > self.mid { (share, self.ahead.1) } else { (1.0 - share, self.behind.1) };
        part * (self.ahead.1 + self.behind.1) / n
    }
}

impl VehicleState {
    pub fn from_motor(feet: &[Foot], front: u8, sport: f32, heavy: f32, hover: f32, lift: f32) -> Self {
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
            nosed: [0.0; 3],
            nosed_for: 0.0,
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
            flood: 0.0,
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
            impact_slip_loss: 0.0,
            pilot: None,
            pilot_steer: None,
            flight,
        }
    }

    /// Updates motor-derived fields in place when an existing vehicle receives a new motor (#1497).
    /// Preserves live runtime state (`pilot`, `elec_stall`, `wetness`, `surface_grip`, `boost_*`,
    /// `overturned`, `air_time`, assist overrides, saved repairable panel cells, flight `aloft`/roll,
    /// and per-wheel spin `omega`) while resetting only what `Live::set` historically cleared.
    pub fn retune_from_motor(&mut self, feet: &[Foot], front: u8, sport: f32, heavy: f32, hover: f32, lift: f32) {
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
        self.impact_slip_loss = 0.0;
    }

    /// Someone took the wheel: from here it says what its tyres do, and nothing of what they did before. An order to a
    /// car that its pilot still steers takes nothing.
    pub(in super::super) fn taken(&mut self) {
        if !self.driven && self.pilot.is_none() {
            self.driven = true;
            self.untold = false;
            self.rub = Rub::default();
            self.wheels.iter_mut().for_each(|w| w.peak = WheelPeaks::default());
        }
    }

    /// Whether it says what its tyres do. Traffic follows its pilot along a line, and nobody hears its tyres.
    #[inline]
    pub(in super::super) fn tells(&self) -> bool {
        self.driven && self.pilot.is_none()
    }

    /// What the car `id` tells of its first four wheels since it last told (`WHEELS`, #2017): its id, how many of them it
    /// has and how many of all its wheels are `on` the ground (from bit 8), and `WheelDyn::told` of each.
    pub(in super::super) fn tell_wheels(&mut self, id: u32, feet: &[Foot], on: u32) -> [u32; WHEELS_WORDS] {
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
        drop.min((nominal_reach - 1.5).max(0.0))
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
    pub fn tire_hit_local(&self, feet: &[Foot], front: u8, local_grid: V) -> Option<usize> {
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
            let susp_off = if foot.road.is_finite() { foot.pressed - SAG * foot.reach } else { 0.0 };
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
        self.flood = 0.0;
        (self.steer_now, self.steer_rad) = (0.0, 0.0);
        self.drift = 0.0;
        (self.burnout_charge, self.launch_timer, self.launch_power) = (0.0, 0.0, 0.0);
        (self.boost_ask, self.boost_on, self.boost_cd, self.air_time, self.overturned) = (false, false, 0.0, 0.0, 0.0);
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

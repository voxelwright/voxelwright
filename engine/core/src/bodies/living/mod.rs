//! Living things (#245, #1497): bodies kept alive and driven each step by typed archetypes (`Vehicle`, `Walker`,
//! `Flyer`, `Boat`, `WallClinger`) replacing the monolithic 67-field `Live` struct.
//!
//! - `vehicle.rs`: Rung-2 wheel-spin vehicle dynamics (per-wheel `omega` + inertia, slip ratio/angle,
//!   combined-slip Brush/Pacejka tyre curves, load-sensitive `mu(Fz)`, drivetrain/differential/LSD,
//!   ABS/TC assists, suspension/ARB, road plane, burnout/launch/boost, crash damage, and pilot).
//! - `walker.rs`: Bipedal figures, walkers, frogs, counter-strafe leg braking, wall climb, and `WallClinger`
//!   gravity-reorienting frames.
//! - `boat.rs`: Motor boats that float, plane, carve and beach (#2542).
//! - `flyer.rs`: Hovercraft, brooms, helicopters, and shared upright/banking attitude control.
//! - `surface.rs`: Surface friction classes (asphalt, curb, offroad, water), surveyed road markings,
//!   speed-dependent rain/hydroplaning, and foot ray casts.
use super::*;

pub mod boat;
pub(in crate::bodies) mod decks;
pub mod flyer;
pub mod surface;
pub mod vehicle;
pub mod walker;

pub use flyer::FlyerState;
pub(in crate::bodies) use surface::{ray, ray_unpredicted};
pub use surface::SurfaceClass;
pub use vehicle::{VehicleState, panel_local_box};
pub(crate) use vehicle::Rub;
use vehicle::Rubbing;
#[cfg(feature = "test-ffi")]
pub(crate) use vehicle::{SCRAPE_WORDS, WHEELS_WORDS, WheelPeaks};
pub(crate) use vehicle::{crush_cells, impact_severity};
pub use walker::{WalkerState, WallClingerState};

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
pub(super) const MAX_FEET: usize = 16;
/// How long a ghost goes through the car its person got out of, apart from it or not: two seconds. Over a line's delay
/// the world has the car behind where its driver stepped out of it, still coming at them (#2447).
pub(in crate::bodies) const THROUGH_STEPS: u64 = 240;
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
pub(in crate::bodies) const QUIET: f32 = 1.0;
/// Which way a thing faces in its own cells.
pub(super) const FRONTS: [V; 4] = [[1.0, 0.0, 0.0], [-1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, 0.0, -1.0]];

/// A wheel or breakaway body panel sheared off a vehicle in a crash: its wheel/panel index,
/// the box of the chassis' cells it is copied from, and how it leaves, for `Bodies::spawn_detached_part`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DetachedPart {
    pub wheel: u8,
    pub panel: Option<u8>,
    pub local_box: ([usize; 3], [usize; 3]),
    pub world_pos: V,
    pub rot: Q,
    pub vel: V,
    pub spin: V,
}

pub(super) struct VehicleImpact {
    body: usize,
    point: V,
    outward: V,
    speed: f32,
    push: f32,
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
    pub road: f32,
    pub rise: f32,
    pub surf: f32,
    pub(super) surf_cell: [i32; 3],
    /// What the surface under it is laid with, where that may be smoother than its cells (`bay::road::profile_on`).
    pub(super) laid: Option<Kind>,
    pub(super) rubble: bool,
    pub(super) sheltered: Option<bool>,
    pub(super) relief: f32,
    pub(super) surf_gen: u64,
    pub(super) surf_base: f32,
    pub(super) surf_class: SurfaceClass,
    /// What is under a figure's foot that is no ground (decks.rs): found anew for each step. After it, what it stands on.
    pub(super) deck: Option<decks::Deck>,
}

/// Explicit typed archetype of a living body (#1497): separates vehicle, walker, flyer, and wall-clinger state.
pub enum Archetype {
    /// Rolling wheeled vehicle (cars, SUVs, trucks, karts, upright 2-wheelers).
    Vehicle(Box<VehicleState>),
    /// Grounded walker or hopper (people, bipedal figures, frogs), with optional flight capability.
    Walker(WalkerState),
    /// Pure flyer / hovercraft / broom / helicopter.
    Flyer(FlyerState),
    /// Motor boat, by `Bodies::set_boat` alone.
    Boat(boat::BoatState),
    /// Gravity-reorienting walker with a custom down frame and optional wall-clinging.
    WallClinger(WallClingerState),
}

/// What a living thing was last told of its mass, and what its weight was fitted to then (`fit_told`, #2017).
struct Told {
    spec: super::ballast::MassSpec,
    /// The way it faced and where its axles were.
    front: u8,
    axles: Option<vehicle::Axles>,
    /// The share of its weight its front axle carries: its springs are made for that. `None`: every wheel's is made for
    /// the same weight.
    share: Option<f32>,
}

/// Whether what moves touches a living thing (#2447, `rules/harm.ts`): it stands on the world and meets its walls either way.
#[derive(Clone, Copy, PartialEq, Eq, Default, Debug)]
pub enum Spared {
    /// It meets everything, as all things do.
    #[default]
    No,
    /// No other body meets it, and no shot, blast, blade or fire reaches it. (A ghost: only what rolls passes through it.)
    Yes,
    /// Hurt like anything, and met by all but what it stands in (`Live::within`): two cars let go of while one is inside
    /// the other would be thrown apart. Clear of the last of those, it is `No`.
    Leaving,
}

/// Solver steps for which a blast told of by the page and the same blast in the world are known for one (`Felt`): 3 s.
const ONE_BLAST: u64 = 360;

/// A blast that pushed a living thing (#2590). A street car is made into a body because of a blast, and told of it (`Bodies::blasted`);
/// the blast itself may come before that or after, and only the first of the two is to reach it.
#[derive(Clone, Copy, Default)]
struct Felt {
    at: [i32; 3],
    radius: i32,
    /// Whether it was told of this one, or stood by when it went off.
    told: bool,
    until: u64,
}

impl Felt {
    /// Whether this blast has come already, by the way named (`told`). It counts for once: a second one at the same place is another.
    fn came(&mut self, at: [i32; 3], radius: i32, told: bool, now: u64) -> bool {
        let same = now < self.until && self.told == told && self.at == at && self.radius == radius;
        if same {
            *self = Felt::default();
        }
        same
    }
}

/// Pushes one living thing away from a blast, and marks it hurt where it stands close enough. False where the blast does not reach it.
fn blow_away(b: &mut Body, centre: V, r: f32) -> bool {
    let away = sub(b.pos, centre);
    let far = dot(away, away).sqrt();
    if b.live.as_ref().is_none_or(|live| live.ghost) || b.spared() || far > r * 3.0 + b.radius {
        return false;
    }
    b.rouse();
    let push = if b.live.as_ref().is_some_and(|live| live.rides() && live.told.is_some()) {
        // A car that was told its weight goes by it and by the side it turns to the blast (#2590: told by its count of cells, a
        // rocket 2 m from one moved it 10 cm, a van of 3 t as far as a car).
        let l = back(b.rot, unit(away));
        let [x, y, z] = b.size.map(|s| s as f32);
        let side = l[0].abs() * y * z + l[1].abs() * x * z + l[2].abs() * x * y;
        (BLAST_ON_CARS * r * r / (far + r) * side * b.inv_mass).min(160.0)
    } else {
        (30.0 * r * r / (far + r) / (b.count as f32).cbrt()).min(160.0)
    };
    b.vel = add(b.vel, scale(add(unit(away), [0.0, 0.35, 0.0]), push));
    b.spin = add(b.spin, scale(unit(cross([0.0, 1.0, 0.0], away)), (push * 0.05).min(4.0)));
    if let Some(live) = &mut b.live {
        live.impact_cool = live.impact_cool.max(0.5);
        if far < r + b.radius * 0.5 {
            live.hurt = true;
            live.blast = unit(sub(centre, b.pos));
        }
    }
    true
}

/// Living body controller: shared motor/input/solver-bridge core + explicit typed `archetype`.
pub struct Live {
    /// Which way is forward in its own cells: 0 to 3 for +x, -x, +z, -z.
    pub front: u8,
    pub feet: Vec<Foot>,
    /// Shared motor parameters.
    pub grip: f32,
    pub power: f32,
    pub top: f32,
    pub steer: f32,
    pub upright: f32,
    pub turns: f32,
    pub jump: f32,
    pub tough: f32,
    pub fall: f32,
    /// Last commanded controls (-1..1) and hold timer.
    pub go: f32,
    pub turn: f32,
    pub rise: f32,
    pub side: f32,
    pub(super) hop: bool,
    pub(super) heard: f32,
    /// Heading yaw (radians: front at `(cos, 0, sin)`).
    pub heading: f32,
    /// Grounded foot count from the last step.
    pub on: u32,
    /// Shared identity / solver-bridge flags (read by `solver_step.rs`, `sleep.rs`, `carve.rs`, `breakup.rs`).
    pub figure: bool,
    pub carved: bool,
    pub ghost: bool,
    /// The one body this ghost goes through: the car its person has just got out of (`let_through`). 0: none.
    pub(in crate::bodies) through: u32,
    /// The solver's step until which it goes through that body even where the two are apart (`THROUGH_STEPS`).
    pub(in crate::bodies) through_until: u64,
    pub(in crate::bodies) quiet: f32,
    pub(in crate::bodies) hurt: bool,
    /// Which way the blast that hurt it stood from its middle, one cell long, in the world's axes; zero when none has (#2590).
    pub(in crate::bodies) blast: V,
    /// The last blast that pushed it, so that none reaches it twice (`blasted`).
    felt: Felt,
    pub(in crate::bodies) was: V,
    pub jolt: f32,
    pub(in crate::bodies) impact_cool: f32,
    /// The hardest blow lately, as what it took of the speed (cells a second), and the solver's step it came in.
    blows: [Blow; 4],
    /// Two most recent solver steps where this vehicle took a fresh vehicle-to-vehicle blow, paired with the other
    /// vehicle's body id (#2017). Holding two slots lets a middle car struck by both a follower and the car ahead
    /// in the same step propagate the chain without one overwriting the other.
    chain: [(u64, u32); 2],
    pub brush: f32,
    /// How far under where a wall pushes this vehicle (`meet_whole`) it came to it first, this step (cells),
    /// paired with the exact push height `came_push_y` used so `struck_at` only un-shifts raised contacts.
    pub(in crate::bodies) came_low: f32,
    pub(in crate::bodies) came_push_y: f32,
    pub(in crate::bodies) hull: Option<Box<super::hull::Hull>>,
    pub(in crate::bodies) given: V,
    pub keep: bool,
    /// Whether other bodies, shots and blasts pass it by (`spare`), and whether it stood in one of them this step.
    pub(in crate::bodies) spared: Spared,
    /// The bodies it stood in when it was let go of, for as long as it stands in them (`Spared::Leaving`).
    pub(in crate::bodies) within: Vec<u32>,
    pub wrecked: bool,
    /// What it was last told of its mass. It outlives what kind of thing its motor makes of it, as its weight does.
    told: Option<Told>,
    /// Typed per-archetype state (`Vehicle`, `Walker`, `Flyer`, `Boat`, `WallClinger`).
    pub archetype: Archetype,
}

impl Live {
    /// It feels no blow of before and rubs on nothing: it was put somewhere, put back, or repaired.
    pub(super) fn forget_blows(&mut self) {
        self.blows = Default::default();
        self.chain = Default::default();
        if let Some(veh) = self.vehicle_mut() {
            veh.rub = Rub::default();
            veh.impact_slip_loss = 0.0;
        }
    }

    fn chain_excluding(&self, other_id: u32) -> u64 {
        self.chain
            .iter()
            .filter(|&&(at, who)| at != 0 && who != 0 && who != other_id)
            .map(|&(at, _)| at)
            .max()
            .unwrap_or(0)
    }

    fn note_chain(&mut self, now: u64, from: u32) {
        if let Some(slot) = self.chain.iter_mut().find(|&&mut (_, who)| who == from) {
            slot.0 = now;
            return;
        }
        let idx = if self.chain[0].0 <= self.chain[1].0 { 0 } else { 1 };
        self.chain[idx] = (now, from);
    }

    pub fn new() -> Live {
        Live {
            front: 0,
            feet: Vec::new(),
            grip: 1.0,
            power: 0.0,
            top: 0.0,
            steer: 0.0,
            upright: 0.0,
            turns: 0.0,
            jump: 0.0,
            tough: 120.0,
            fall: 1.0,
            go: 0.0,
            turn: 0.0,
            rise: 0.0,
            side: 0.0,
            hop: false,
            heard: HOLD,
            heading: 0.0,
            on: 0,
            figure: false,
            carved: false,
            ghost: false,
            through: 0,
            through_until: 0,
            quiet: 0.0,
            hurt: false,
            blast: [0.0; 3],
            felt: Felt::default(),
            was: [0.0; 3],
            jolt: 0.0,
            impact_cool: 0.0,
            blows: [Blow::default(); 4],
            chain: [(0, 0); 2],
            brush: 0.0,
            came_low: 0.0,
            came_push_y: super::vehicle::WALL_PUSHES,
            hull: None,
            given: [0.0; 3],
            keep: false,
            spared: Spared::No,
            within: Vec::new(),
            wrecked: false,
            told: None,
            archetype: Archetype::Walker(WalkerState::default()),
        }
    }

    /// Borrows vehicle state if this living body is an `Archetype::Vehicle`.
    #[inline]
    pub fn vehicle(&self) -> Option<&VehicleState> {
        match &self.archetype {
            Archetype::Vehicle(v) => Some(v),
            _ => None,
        }
    }

    /// Mutably borrows vehicle state if this living body is an `Archetype::Vehicle`.
    #[inline]
    pub fn vehicle_mut(&mut self) -> Option<&mut VehicleState> {
        match &mut self.archetype {
            Archetype::Vehicle(v) => Some(v),
            _ => None,
        }
    }

    /// Borrows walker state if this living body is a `Walker` or `WallClinger`.
    #[inline]
    pub fn walker(&self) -> Option<&WalkerState> {
        match &self.archetype {
            Archetype::Walker(w) => Some(w),
            Archetype::WallClinger(wc) => Some(&wc.walker),
            _ => None,
        }
    }

    /// Mutably borrows walker state if this living body is a `Walker` or `WallClinger`.
    #[inline]
    pub fn walker_mut(&mut self) -> Option<&mut WalkerState> {
        match &mut self.archetype {
            Archetype::Walker(w) => Some(w),
            Archetype::WallClinger(wc) => Some(&mut wc.walker),
            _ => None,
        }
    }

    /// Borrows flight/hover state if this archetype has one (`Flyer`, flying `Walker`, flying `WallClinger`, or flying `Vehicle`).
    #[inline]
    pub fn flight(&self) -> Option<&FlyerState> {
        match &self.archetype {
            Archetype::Flyer(fl) => Some(fl),
            Archetype::Walker(wk) => wk.flight.as_ref(),
            Archetype::WallClinger(wc) => wc.walker.flight.as_ref(),
            Archetype::Vehicle(v) => v.flight.as_ref(),
            Archetype::Boat(_) => None,
        }
    }

    /// Mutably borrows flight/hover state if present.
    #[inline]
    pub fn flight_mut(&mut self) -> Option<&mut FlyerState> {
        match &mut self.archetype {
            Archetype::Flyer(fl) => Some(fl),
            Archetype::Walker(wk) => wk.flight.as_mut(),
            Archetype::WallClinger(wc) => wc.walker.flight.as_mut(),
            Archetype::Vehicle(v) => v.flight.as_mut(),
            Archetype::Boat(_) => None,
        }
    }

    /// Borrows boat state if this living body is an `Archetype::Boat`.
    #[inline]
    pub fn boat(&self) -> Option<&boat::BoatState> {
        match &self.archetype {
            Archetype::Boat(boat) => Some(boat),
            _ => None,
        }
    }

    /// Borrows wall-clinger state if this living body is an `Archetype::WallClinger`.
    #[inline]
    pub fn clinger(&self) -> Option<&WallClingerState> {
        match &self.archetype {
            Archetype::WallClinger(wc) => Some(wc),
            _ => None,
        }
    }

    /// Mutably borrows wall-clinger state if this living body is an `Archetype::WallClinger`.
    #[inline]
    pub fn clinger_mut(&mut self) -> Option<&mut WallClingerState> {
        match &mut self.archetype {
            Archetype::WallClinger(wc) => Some(wc),
            _ => None,
        }
    }

    /// Custom gravity frame quaternion (`Some` only for `WallClinger` with an active rotated frame).
    #[inline]
    pub fn frame(&self) -> Option<Q> {
        self.clinger().and_then(|wc| wc.frame)
    }

    /// Whether this living body is currently flying/hovering aloft.
    #[inline]
    pub fn aloft(&self) -> bool {
        self.flight().is_some_and(|fl| fl.aloft)
    }

    /// Detached breakaway panel bitmask (0 for non-vehicles).
    #[inline]
    pub fn detached_panels(&self) -> u8 {
        self.vehicle().map_or(0, |v| v.detached_panels)
    }

    /// Carved wheel bitmask (0 for non-vehicles).
    #[inline]
    pub(in crate::bodies) fn carved_wheels(&self) -> u8 {
        self.vehicle().map_or(0, |v| v.carved_wheels)
    }

    /// Called by `sleep.rs` when this living body enters sleep.
    #[inline]
    pub(in crate::bodies) fn on_sleep(&mut self) {
        self.quiet = 0.0;
        if let Some(v) = self.vehicle_mut() {
            v.reset_on_sleep();
        }
    }

    /// Called by `carve::after_crop` to shift feet into the cropped grid and mark wheels/panels whose cells were carved away.
    pub(in crate::bodies) fn on_carve_crop(
        &mut self,
        lo: [usize; 3],
        size: [usize; 3],
        cells: &[Kind],
        feet_held: u8,
        solid_near: impl Fn(&[Kind], [usize; 3], V, f32) -> bool,
        foot_reach: impl Fn(&Foot) -> f32,
    ) {
        let lo_f = [lo[0] as f32, lo[1] as f32, lo[2] as f32];
        let mut gone = 0u8;
        for (i, foot) in self.feet.iter_mut().enumerate() {
            foot.at = sub(foot.at, lo_f);
            if i < 8 && feet_held & (1 << i) != 0 && !solid_near(cells, size, foot.at, foot_reach(foot)) {
                gone |= 1 << i;
                self.on = self.on.saturating_sub(u32::from(foot.road.is_finite()));
                foot.pressed = 0.0;
                foot.road = f32::NAN;
                foot.rise = 0.0;
            }
        }
        if let Some(v) = self.vehicle_mut() {
            v.carved_wheels |= gone;
            v.detached_wheels |= gone;
            for i in 0..8 {
                if gone & (1 << i) != 0 {
                    v.wheels[i].reset_motion();
                }
            }
            for (p_idx, saved) in v.detached_panel_cells.iter_mut().enumerate() {
                if saved.is_empty() {
                    continue;
                }
                saved.retain_mut(|(c, _)| {
                    if c[0] >= lo[0] && c[1] >= lo[1] && c[2] >= lo[2] {
                        let nx = c[0] - lo[0];
                        let ny = c[1] - lo[1];
                        let nz = c[2] - lo[2];
                        if nx < size[0] && ny < size[1] && nz < size[2] {
                            *c = [nx, ny, nz];
                            return true;
                        }
                    }
                    false
                });
                if saved.is_empty() {
                    v.carved_panels |= 1u8 << p_idx;
                }
            }
        }
    }

    /// The motor's numbers, as a page or a world process gives them: front, grip, power, top, steer, hover, lift,
    /// upright, turns, jump, tough, then for each foot x, y, z, reach, steers, drives, plus optional trailing
    /// explicit handling traits `(sport, heavy)` in `0..1` (#307 box 19).
    /// Classifies `self.archetype` into `Vehicle`, `Walker`, `Flyer`, or `WallClinger` (#1497). A `Boat` stays one.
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
        let hover = n[5].clamp(0.0, 200.0);
        let lift = n[6].clamp(0.0, 600.0);
        self.upright = n[7].clamp(0.0, 60.0);
        self.turns = n[8].clamp(0.0, 12.0);
        self.jump = n[9].clamp(0.0, 300.0);
        self.tough = n[10].clamp(10.0, 2000.0);
        self.feet = n[11..foot_end]
            .as_chunks::<6>()
            .0
            .iter()
            .take(MAX_FEET)
            .map(|f| Foot {
                at: [f[0], f[1], f[2]],
                reach: f[3].clamp(1.0, 24.0),
                steers: f[4] != 0.0,
                drives: f[5] != 0.0,
                pressed: 0.0,
                spun: 0.0,
                road: f32::NAN,
                rise: 0.0,
                surf: 1.0,
                surf_cell: [i32::MIN; 3],
                laid: None,
                rubble: false,
                sheltered: None,
                relief: 0.0,
                surf_gen: u64::MAX,
                surf_base: 1.0,
                surf_class: SurfaceClass::Asphalt,
                deck: None,
            })
            .collect();
        let (sport, heavy) = if rem == 2 {
            (n[foot_end].clamp(0.0, 1.0), n[foot_end + 1].clamp(0.0, 1.0))
        } else {
            (0.0, 0.0)
        };

        // Preserve live archetype state across motor retunes (#1141, #1497):
        // - Active WallClinger frame/base/cling + walker climb/climbing/reel + flight `aloft`/roll.
        // - Existing Vehicle updates in place (keeping pilot, wheel omega, boost, wetness, stall, flight, saved panels).
        // - Existing Walker / Flyer keeps `climbing`, `reel`, and flight `aloft`/roll.
        let has_flight = hover > 0.0 || lift > 0.0;
        let is_vehicle = !self.feet.is_empty() && !(self.steer == 0.0 && self.upright > 0.0) && !self.figure;
        let prev_flight = self.flight().copied();
        let prev_walker = self.walker().copied();

        if let Archetype::WallClinger(wc) = &mut self.archetype
            && (wc.frame.is_some() || wc.base.is_some() || wc.cling)
        {
            wc.walker.flight = FlyerState::retune_opt(wc.walker.flight, hover, lift);
            return true;
        }

        // A boat stays one (`set_boat`), and has no feet.
        if self.boat().is_some() {
            self.feet.clear();
            return true;
        }

        if is_vehicle {
            if let Archetype::Vehicle(veh) = &mut self.archetype {
                veh.retune_from_motor(&self.feet, self.front, sport, heavy, hover, lift);
            } else {
                let mut veh = VehicleState::from_motor(&self.feet, self.front, sport, heavy, hover, lift);
                veh.flight = FlyerState::retune_opt(prev_flight, hover, lift);
                self.archetype = Archetype::Vehicle(Box::new(veh));
            }
        } else if has_flight && self.feet.is_empty() {
            self.archetype = Archetype::Flyer(
                FlyerState::retune_opt(prev_flight, hover, lift).unwrap_or_else(|| FlyerState::new(hover, lift)),
            );
        } else {
            let mut wk = prev_walker.unwrap_or_default();
            wk.flight = FlyerState::retune_opt(prev_flight, hover, lift);
            self.archetype = Archetype::Walker(wk);
        }
        true
    }

    /// Applies an electrical arc shock (e.g. from snapped overhead wires or energized floodwater)
    /// that temporarily stalls vehicle drive torque without breaking suspension or collision momentum (#601).
    pub fn apply_electrical_shock(&mut self, intensity: f32, duration: f32) {
        if !intensity.is_finite() || intensity <= 0.0 || !duration.is_finite() || duration <= 0.0 {
            return;
        }
        let stall = (duration * intensity.clamp(0.2, 2.0)).clamp(0.15, 8.0);
        if let Some(v) = self.vehicle_mut() {
            v.elec_stall = v.elec_stall.max(stall);
            v.burnout_charge = 0.0;
            v.launch_timer = 0.0;
            v.boost_on = false;
        }
    }

    /// Whether this vehicle's powertrain is currently stalled by an electrical hazard.
    #[inline]
    pub fn is_stalled(&self) -> bool {
        self.vehicle().is_some_and(VehicleState::is_stalled)
    }

    /// Whether wheel/foot `index` has been sheared off.
    #[inline]
    pub fn wheel_detached(&self, index: usize) -> bool {
        self.vehicle().is_some_and(|v| v.wheel_detached(index))
    }

    /// Number of wheels still attached to the chassis.
    #[inline]
    pub fn attached_wheel_count(&self) -> usize {
        (0..self.feet.len()).filter(|&i| !self.wheel_detached(i)).count()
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

    /// Whether it rides on feet that roll (a car, SUV, truck, kart, or scooter): `Archetype::Vehicle`.
    #[inline]
    pub(in crate::bodies) fn rides(&self) -> bool {
        matches!(self.archetype, Archetype::Vehicle(_))
    }

    /// What goes up over the top of a step or a slope it meets low down: a wheel over a riser, a boat's bow up a beach.
    #[inline]
    pub(in crate::bodies) fn climbs_steps(&self) -> bool {
        self.rides() || self.boat().is_some()
    }

    /// Which of its own ways is across it, if it drives: `FRONTS` is along x or along z.
    pub(in crate::bodies) fn across(&self) -> Option<usize> {
        self.rides().then_some(if self.front < 2 { 2 } else { 0 })
    }

    /// A rolling vehicle that goes through what is thin and gives (`breach.rs`).
    pub(in crate::bodies) fn breaks_through(&self) -> bool {
        !self.ghost && !self.figure && matches!(&self.archetype, Archetype::Vehicle(v) if v.breaks)
    }

    /// Whether it is being told to go somewhere.
    #[inline]
    pub(in crate::bodies) fn going(&self) -> bool {
        self.heard < HOLD && (self.go != 0.0 || self.rise != 0.0 || self.side != 0.0)
    }

    /// Where each of its feet looks for the ground as its body now lies: from where, which way, and how far.
    pub(in crate::bodies) fn foot_rays(&self, b: &Body) -> Vec<(V, V, f32)> {
        let down = turn(b.rot, [0.0, -1.0, 0.0]);
        let veh = self.vehicle();
        self.feet
            .iter()
            .enumerate()
            .filter(|&(i, _)| !self.wheel_detached(i))
            .map(|(i, f)| {
                let reach = veh.map_or(f.reach, |v| v.effective_foot_reach(i, f.reach));
                (add(b.pos, turn(b.rot, sub(f.at, b.com))), down, reach)
            })
            .collect()
    }

    /// Whether a foot of its stands on the ground, and which bodies its feet stand on in its place (decks.rs). A car that is
    /// only drawn is neither: whoever stands on one does not sleep, for it may drive off or be told of no more.
    pub(in crate::bodies) fn stands_on(&self) -> (bool, impl Iterator<Item = u32> + '_) {
        let decks = self.feet.iter().filter_map(|f| f.deck);
        (self.on as usize > decks.clone().count(), decks.map(|d| d.id).filter(|&id| id != 0))
    }

    /// Whether it needs nothing under it: it flies and is in the air, or it feels none of the world's pull (`fall`).
    #[inline]
    pub(in crate::bodies) fn holds_itself_up(&self) -> bool {
        self.flight().is_some_and(FlyerState::holds_itself_up) || self.fall == 0.0
    }

    /// Whether it is told nothing and has nothing left to do (ready to sleep once still).
    #[inline]
    pub(in crate::bodies) fn idle(&self) -> bool {
        let boost_ask = self.vehicle().is_some_and(|v| v.boost_ask);
        let launching = self.vehicle().is_some_and(|v| v.launch_timer > 0.0);
        let deflating = self.vehicle().is_some_and(VehicleState::has_deflating_tire);
        let barrel_rolling = self.flight().is_some_and(|fl| fl.rolling != 0.0);
        (self.heard >= HOLD
            || (self.go == 0.0 && self.turn == 0.0 && self.rise == 0.0 && self.side == 0.0 && !boost_ask))
            && !self.hop
            && !barrel_rolling
            && !launching
            && !deflating
    }

    /// One motor step on its body, dispatched by explicit `Archetype`.
    fn step(&mut self, b: &mut Body, ground: &mut Ground, o: Origin, rain_intensity: f32, h: f32) {
        // Move archetype out temporarily so archetype step functions receive split `&mut Live` + `&mut State`
        // with zero allocation and zero cloning.
        let mut arch = std::mem::replace(&mut self.archetype, Archetype::Flyer(FlyerState::default()));
        match &mut arch {
            Archetype::Vehicle(veh) => vehicle::step_vehicle(self, veh, b, ground, o, rain_intensity, h),
            Archetype::Walker(wk) => walker::step_walker(self, wk, b, ground, o, rain_intensity, h),
            Archetype::Flyer(fl) => flyer::step_flyer(self, fl, b, ground, o, h),
            Archetype::Boat(_) => boat::step_boat(self, b, h),
            Archetype::WallClinger(wc) => walker::step_wall_clinger(self, wc, b, ground, o, rain_intensity, h),
        }
        self.archetype = arch;
    }

    fn apply_impact(&mut self, b: &Body, impact: VehicleImpact) -> Vec<DetachedPart> {
        if !matches!(self.archetype, Archetype::Vehicle(_)) {
            return Vec::new();
        }
        let mut arch = std::mem::replace(&mut self.archetype, Archetype::Flyer(FlyerState::default()));
        let detached = match &mut arch {
            Archetype::Vehicle(veh) => vehicle::apply_vehicle_impact_inner(self, veh, b, impact),
            _ => Vec::new(),
        };
        self.archetype = arch;
        detached
    }
}

impl Default for Live {
    fn default() -> Self {
        Self::new()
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
    /// What the meeting did to each of the two: the speed it took or gave (cells a second, #2017). Two things may close
    /// fast and touch by a corner, and `speed` is then no measure of the blow.
    pub took: [f32; 2],
    /// The way `a` was pushed, one long. `b` was pushed the other way.
    pub way: V,
}
/// The slowest two things may meet and be told of (cells a second), and how many meetings a call tells of.
pub const STRUCK_FROM: f32 = 8.0;
pub(super) const CRUSH_FROM: f32 = 35.0;
/// Normal upright road landings and driveable ramp entries only crush below this speed if a violent slam.
const BELLY_CRUSH_FROM: f32 = 120.0;
/// STRUCK bit 5 tells the stunt scorer and loose cargo about wheel-side ground loads.
const STRUCK_ROAD_LOAD: u32 = 32;
/// First blow taking down street furniture, never a bounce off the falling post.
pub(super) const STRUCK_POST: u32 = 64;
/// What `a` took here is no more than it still feels of a harder blow (`Live::feels`), and the same for `b`: the rebound,
/// the car behind settling against it, the second corner. Marked and told, for damage and the score count every one.
pub const STRUCK_AGAIN: [u32; 2] = [128, 256];
/// How long a vehicle feels a blow, in steps (half a second), which fades evenly over it.
const FELT_STEPS: f32 = 60.0;
/// A blow is new at this many times what a vehicle still feels of the last one, from the same thing and the same way.
const NEW_BLOW: f32 = 1.5;
/// One crash often takes two or three steps, the second harder than the first: so soon after (in steps), it takes twice as
/// much again to be new.
const SPLIT_STEPS: u64 = 6;
/// Another thing, or a push another way, is new from this share of what is still felt: the wall behind the car it clipped.
const OTHER_BLOW: f32 = 0.5;
/// A distinct dynamic vehicle (or a vehicle checked by a third vehicle in a parked-row chain) is felt from this share of
/// what is still felt, once past `SPLIT_STEPS` and above `CHAIN_MIN` cells/s (~5.4 km/h) so light settling taps stay quiet (#2017).
const CHAIN_BLOW: f32 = 0.18;
const CHAIN_MIN: f32 = 15.0;
/// Two faces of the standing world this far apart along the push (cells) are two things.
const OTHER_FACE: f32 = 10.0;

/// A blow a vehicle still feels: what it took (cells a second), at which step, from what (a body's id, 0 for the standing
/// world), which way it was pushed, and where.
#[derive(Clone, Copy, Default)]
struct Blow {
    hard: f32,
    at: u64,
    from: u32,
    way: V,
    on: V,
    /// True when `from` was a rolling vehicle (`Live::rides`) at impact time.
    vehicle: bool,
}
impl Blow {
    /// What is left of it at step `now`.
    fn left(&self, now: u64) -> f32 {
        self.hard * (1.0 - now.saturating_sub(self.at) as f32 / FELT_STEPS).max(0.0)
    }
}
/// Slower than this along what it touches (cells a second, 5 km/h) a car's body leans and does not scrape.
const RUBS_FROM: f32 = 14.0;
/// A kerb that a car drives over or along pushes at its hull no higher than this over the lowest of it (cells).
const KERB_REACH: f32 = 1.5;
/// And what is there so many cells over the place it touches is a wall all the same.
const KERB_HIGH: i32 = 2;

#[inline]
fn road_load(rot: Q, inward: V, speed: f32) -> bool {
    speed < BELLY_CRUSH_FROM && inward[1] > 0.7 && back(rot, inward)[1] > 0.7
}
pub const STRUCK_MOST: usize = 8;

/// Words in the packed vehicle physical damage snapshot (`living_damage_get` / `living_damage_set`, #1151, #2168).
pub const LIVING_DAMAGE_WORDS: usize = 27;
pub const LIVING_DAMAGE_WEAR: usize = 0;
pub const LIVING_DAMAGE_FLAGS: usize = 1;
pub const LIVING_DAMAGE_DETACHED_WHEELS: usize = 2;
pub const LIVING_DAMAGE_CARVED_WHEELS: usize = 3;
pub const LIVING_DAMAGE_DETACHED_PANELS: usize = 4;
pub const LIVING_DAMAGE_WHEEL_HEALTH: usize = 5;
pub const LIVING_DAMAGE_PANEL_HEALTH: usize = 9;
pub const LIVING_DAMAGE_HULL_CRUSH: usize = 15;
pub const LIVING_DAMAGE_TIRE_PRESSURE: usize = 21;
pub const LIVING_DAMAGE_TIRE_PUNCTURED: usize = 25;
pub const LIVING_DAMAGE_TIRE_SHREDDED: usize = 26;

/// Floats in what a rolling vehicle was told it is (`living_spec_get`, #2017): what its motor, mass and controls came to
/// in the core, read back so that a check can hold a record against the car that is really driven.
#[cfg(feature = "test-ffi")]
pub const LIVING_SPEC_FLOATS: usize = 20;

impl Body {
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

    /// What it is made of where something that it pushes along `n` touches it at `at`: there, or a way in. (A hull is
    /// as wide as the car is anywhere, and its doors may be some cells in from it. A touch on an edge lies on the box
    /// round the body or a hair past it.)
    fn stuff_met(&self, at: V, n: V) -> Kind {
        [0.0, 0.3, 0.6, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0]
            .into_iter()
            .map(|deep| {
                let (c, _) = self.cell_at(sub(at, scale(n, deep)));
                [0, 1, 2].map(|a| c[a].clamp(0, self.size[a] as i32 - 1))
            })
            .find(|&c| self.solid(c))
            .map_or(self.stuff as Kind, |c| self.cells[self.at(c[0] as usize, c[1] as usize, c[2] as usize)])
    }
}

/// Removes collision sample points underneath a living body's wheel feet so wheels do not catch on road risers (#332).
pub(crate) fn off_the_wheels(b: &mut Body) {
    let Some(live) = b.live.as_ref() else { return };
    let carved_wheels = live.carved_wheels();
    let feet: Vec<(V, f32)> = live
        .feet
        .iter()
        .enumerate()
        .filter(|&(i, _)| i >= 8 || carved_wheels & (1 << i) == 0)
        .map(|(_, f)| (f.at, f.reach))
        .collect();
    let com = b.com;
    b.points.retain(|p| {
        let q = add(*p, com);
        !feet
            .iter()
            .any(|(at, reach)| q[1] < at[1] && (q[0] - at[0]).abs() <= *reach && (q[2] - at[2]).abs() <= *reach)
    });
}

/// Clamps collision sample points inside a vehicle's crushed `Hull` (#332).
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

/// Puts the cells of a car's lost panels back where nothing is. Whether any were.
fn panels_back(cells: &mut [Kind], size: [usize; 3], lost: &[Vec<([usize; 3], Kind)>]) -> bool {
    let mut any = false;
    for &(c, k) in lost.iter().flatten() {
        if c[0] < size[0] && c[1] < size[1] && c[2] < size[2] {
            let cell = &mut cells[c[0] + size[0] * (c[2] + size[2] * c[1])];
            if *cell == 0 {
                (*cell, any) = (k, true);
            }
        }
    }
    any
}

/// Fits a weight over a whole living thing's cells to what its maker tells of its mass, the share its front axle carries
/// among it. Not weighed yet (`carve::reweigh`). False for one with no cells.
fn fit_told(b: &mut Body, spec: super::ballast::MassSpec) -> bool {
    let live = b.live.as_mut().unwrap();
    let axles = vehicle::Axles::of(&live.feet, live.front);
    // Past this an axle would carry next to nothing: no car, and one that stands on two wheels.
    let share = spec.front.filter(|s| spec.com.is_none() && s.is_finite() && axles.is_some()).map(|s| s.clamp(0.25, 0.75));
    let mut fitted = spec;
    if let (Some(share), Some(axles)) = (share, &axles) {
        let (own, fwd) = (super::ballast::weigh(&b.cells, b.size, b.born, None).com, FRONTS[live.front as usize]);
        fitted.com = Some(add(own, scale(fwd, axles.middle(share) - dot(own, fwd))));
    }
    let Some(ballast) = super::ballast::fit(&b.cells, b.size, b.born, fitted) else { return false };
    live.told = Some(Told { spec, front: live.front, axles, share });
    b.ballast = Some(Box::new(ballast));
    true
}

/// What a blast that empties a ball `r` cells round gives a car's side `far` cells off, times `r * r / (far + r)`: kg
/// cells/s to a square cell. A rocket (12 cells) 2 m from a car's door gives it some 600 N s to the square metre, about
/// what 4 kg of explosive does at 3 m, and a car of 1.5 t 2.5 m/s.
const BLAST_ON_CARS: f32 = 17.0;

impl Bodies {
    /// Wakes any sleeping non-ghost figure whose torso and head are embedded in solid voxels so
    /// `advance()` never skips stepping an embedded sleeper when all bodies are asleep (#2975).
    pub(in crate::bodies) fn wake_buried_figures(&mut self) {
        let o = self.origin;
        for i in 0..self.list.len() {
            if !self.list[i].asleep {
                continue;
            }
            let buried = if let Some(live) = self.list[i].live.as_ref()
                && live.figure
                && !live.ghost
            {
                let frame = match &live.archetype {
                    Archetype::WallClinger(wc) => wc.frame,
                    _ => None,
                };
                walker::figure_body_buried(&mut self.ground, o, &self.list[i], live, frame)
            } else {
                false
            };
            if buried {
                self.list[i].rouse();
            }
        }
    }

    /// Every living thing that is awake is moved by its motor.
    pub(in crate::bodies) fn motors(&mut self, h: f32) {
        for i in 0..self.list.len() {
            self.motor_of(i, h);
        }
    }

    /// One living thing's motor, if it is awake (or a sleeping figure that became embedded in solid voxels, #2975).
    pub(in crate::bodies) fn motor_of(&mut self, i: usize, h: f32) {
        if self.list[i].asleep {
            let buried_figure = if let Some(live) = self.list[i].live.as_ref()
                && live.figure
                && !live.ghost
            {
                let frame = match &live.archetype {
                    Archetype::WallClinger(wc) => wc.frame,
                    _ => None,
                };
                walker::figure_body_buried(&mut self.ground, self.origin, &self.list[i], live, frame)
            } else {
                false
            };
            if buried_figure {
                self.list[i].rouse();
            } else {
                if let Some(live) = &mut self.list[i].live {
                    let has_wet = live.vehicle().is_some_and(|v| v.wetness > 0.0);
                    if has_wet {
                        live.heard += h;
                        if live.heard >= HOLD {
                            if let Some(v) = live.vehicle_mut() {
                                v.wetness = 0.0;
                                v.road_pulse = 0;
                                v.elec_stall = 0.0;
                            }
                        }
                    }
                }
                return;
            }
        }
        let Some(mut live) = self.list[i].live.take() else { return };
        if let Some(f) = live
            .vehicle_mut()
            .and_then(|v| v.pilot.as_mut())
            .and_then(|p| p.follow.as_mut())
        {
            let o = self.origin;
            f.at = self.list.iter().find(|b| b.id == f.lead).map(|b| {
                let at = o.world(b.pos);
                ([at[0], at[2]], [b.vel[0], b.vel[2]])
            });
        }
        if live.figure && !live.ghost {
            self.find_decks(i, &mut live);
        }
        live.step(&mut self.list[i], &mut self.ground, self.origin, self.rain_intensity, h);
        if live.figure && !live.ghost && live.upright > 0.0 && !self.drawn.is_empty() {
            self.keep_out(i, &live);
        }
        live.was = self.list[i].vel;
        self.list[i].live = Some(live);
    }

    /// Wakes every sleeper whose reach touches a box of the world that has changed.
    pub(in crate::bodies) fn stir(&mut self, lo: [i32; 3], hi: [i32; 3]) {
        if lo[0] >= hi[0] || lo[1] >= hi[1] || lo[2] >= hi[2] {
            return;
        }
        let (lo, hi) = (self.origin.corner(lo), self.origin.corner(hi));
        for b in &mut self.list {
            if b.asleep
                && !b.ghostly()
                && (0..3).all(|a| b.pos[a] + b.radius + 2.0 >= lo[a] && b.pos[a] - b.radius - 2.0 <= hi[a])
            {
                b.rouse();
            }
        }
    }

    /// Wakes the sleepers an edit from outside the solver reaches.
    pub fn stir_edit(&mut self, e: &Edit) {
        let (lo, hi) = reach(e);
        self.stir(lo, hi);
    }

    /// A blast's push on the living things near it. One that was told of this blast already (`blasted`) is let be.
    pub(in crate::bodies) fn shove(&mut self, at: [i32; 3], radius: i32) {
        let (centre, now) = (self.origin.corner(at), self.solver_step);
        let r = radius as f32;
        for b in &mut self.list {
            let told = b.live.as_mut().is_some_and(|live| live.felt.came(at, radius, true, now));
            if !told && blow_away(b, centre, r) {
                b.live.as_mut().unwrap().felt = Felt { at, radius, told: false, until: now + ONE_BLAST };
            }
        }
        if !self.joints.cables().is_empty() {
            let cable_force = (r * 16.0).min(180.0);
            for chain in self.joints.cables_mut() {
                chain.apply_impulse_radius(centre, r * 3.0, cable_force);
            }
        }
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

    /// Spawns a living body of cells with its low corner at `low`. A streetcar is 143 cells long (#1861); its whole
    /// box still holds no more cells than a cube 96 on a side. `engine/world.ts` `grid` keeps the same limit.
    pub fn spawn(&mut self, cells: Vec<Kind>, size: [usize; 3], low: [i32; 3], take: bool) -> u32 {
        self.spawned = 0;
        if cells.len() != size[0] * size[1] * size[2] || cells.iter().all(|&k| k == 0) || size.iter().any(|&s| s > 160) || cells.len() > 96 * 96 * 96 {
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
        let along = live.front < 2;
        if !live.set(numbers) {
            return false;
        }
        // The share it was told is of its axles: where those are not what it was fitted to, nor is its middle.
        let refit = live
            .told
            .as_ref()
            .filter(|t| t.spec.front.is_some() && (t.front != live.front || t.axles != vehicle::Axles::of(&live.feet, live.front)))
            .map(|t| t.spec);
        let front = turn(rot, FRONTS[live.front as usize]);
        live.heading = front[2].atan2(front[0]);
        if live.rides() && (live.hull.is_none() || along != (live.front < 2)) {
            // It is known only now that it drives, and which way is across it.
            super::carve::repoint(b);
        }
        off_the_wheels(b);
        b.rouse();
        let hull = b.live.as_ref().unwrap().rides().then(|| Box::new(super::hull::Hull::of(b)));
        b.live.as_mut().unwrap().hull = hull;
        if let Some(spec) = refit {
            self.set_mass_spec(id, spec);
        }
        true
    }

    /// Tells a whole living vehicle its mass, middle of mass and moments (ballast.rs, #1149), or in place of its middle
    /// the share of its weight its front axle carries (#2017). What it is not told is as its cells give it, also where an
    /// earlier telling said otherwise. One that has been cut takes none.
    pub fn set_mass_spec(&mut self, id: u32, spec: super::ballast::MassSpec) -> bool {
        let finite = spec.mass.is_none_or(f32::is_finite) && spec.com.is_none_or(|c| c.iter().all(|v| v.is_finite()));
        let Some(idx) = self
            .list
            .iter()
            .position(|b| b.id == id && b.live.as_ref().is_some_and(|l| !l.carved && !l.figure && !l.ghost))
        else {
            return false;
        };
        if !finite {
            return false;
        }
        let b = &mut self.list[idx];
        let (old_born, old_com) = (b.born, b.com);
        // A lost panel takes no weight with it (`carve::refresh_panel_geometry`): one with a panel off is told of the whole
        // of it, so it is made whole to be weighed and has its hole back after.
        let holed = match b.live.as_ref().and_then(|l| l.vehicle()) {
            Some(veh) if veh.detached_panel_cells.iter().any(|lost| !lost.is_empty()) => {
                let holed = b.cells.clone();
                panels_back(&mut b.cells, b.size, &veh.detached_panel_cells);
                Some(holed)
            }
            _ => None,
        };
        let fitted = fit_told(b, spec);
        if fitted {
            super::carve::reweigh(b);
        }
        if let Some(holed) = holed {
            b.cells = holed;
            super::carve::refresh_panel_geometry(b);
        }
        if !fitted {
            return false;
        }
        self.keep_joints_on(idx, old_born, old_com);
        self.broadphase_stale = true;
        self.list[idx].rouse();
        let b = &self.list[idx];
        // Told a weight alone, its middle is where it was and nothing that is drawn has changed. A car is told its weight
        // as it is spawned (#2017), and its faces are not made and sent a second time for it.
        if b.born == old_born && b.com == old_com {
            return true;
        }
        let faces = super::carve::rebuild_faces(b);
        self.emit_born(b.id, b.count, b.size, b.com, b.born, faces);
        true
    }

    /// Sets a living vehicle's explicit handling traits (`sport` and `heavy`, each `0..1`, #307 box 19).
    pub fn set_traits(&mut self, id: u32, sport: f32, heavy: f32) -> bool {
        if !sport.is_finite() || !heavy.is_finite() {
            return false;
        }
        let Some(b) = self.living(id) else { return false };
        let Some(veh) = b.live.as_mut().and_then(|l| l.vehicle_mut()) else { return false };
        veh.sport = sport.clamp(0.0, 1.0);
        veh.heavy = heavy.clamp(0.0, 1.0);
        true
    }

    fn apply_vehicle_impact(&mut self, impact: VehicleImpact) -> Vec<DetachedPart> {
        let b = &mut self.list[impact.body];
        let Some(mut live) = b.live.take() else { return Vec::new() };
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

    /// Repairs a rolling vehicle's collision hull, breakaway panels, and crash-detached wheels (#333, #1141).
    pub fn repair(&mut self, id: u32) -> bool {
        let Some(at) = self.list.iter().position(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides())) else {
            return false;
        };
        let old_bounds = self.list[at].live.as_ref().and_then(|l| l.hull_bounds());
        let (restored_cells, new_bounds) = {
            let b = &mut self.list[at];
            let saved_panels = {
                let live = b.live.as_mut().unwrap();
                live.hurt = false;
                live.wrecked = false;
                live.forget_blows();
                if let Some(hull) = &mut live.hull {
                    hull.clear_crush();
                }
                let veh = live.vehicle_mut().unwrap();
                veh.detached_wheels = veh.carved_wheels;
                veh.wheel_health = [1.0; 4];
                veh.tire_pressure = [1.0; 4];
                veh.tire_punctured = 0;
                veh.tire_shredded = 0;
                veh.tire_flat_dist = [0.0; 4];
                veh.detached_panels = veh.carved_panels;
                veh.panel_health = [1.0; 6];
                veh.elec_stall = 0.0;
                veh.flood = 0.0;
                std::mem::replace(&mut veh.detached_panel_cells, std::array::from_fn(|_| Vec::new()))
            };
            let restored = panels_back(&mut b.cells, b.size, &saved_panels);
            b.wear = 0.0;
            super::carve::reweigh(b);
            (restored, b.live.as_ref().and_then(|l| l.hull_bounds()))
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
                    let mut avail = need;
                    let trailing: Vec<V> = self.list[at]
                        .points
                        .iter()
                        .copied()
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
                            if let Some(d_up) =
                                Self::first_solid_along(&mut self.ground, origin, w, [0.0, 1.0, 0.0], up_avail + 0.05)
                            {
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
        self.list[at].prev_pose = None;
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
        let ballast = self.list[src_idx].ballast.clone();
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
            let mut parent_born = None;
            if let Some(panel_idx) = part.panel {
                if vehicle::clear_panel_cells_from_body(src, panel_idx as usize, cleared) {
                    let faces = support::faces_of(&src.cells, src.size);
                    parent_born = Some((src.id, src.count, src.size, src.com, src.born, faces));
                }
            }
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
        super::carve::weigh_as_part(&mut body, ballast.as_deref());
        body.lump = true;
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

    /// Tells a living thing what to do until it is told again, or for a second.
    pub fn drive(&mut self, id: u32, go: f32, turn: f32, rise: f32, roll: bool, jump: bool) -> bool {
        let Some(b) = self.living(id) else { return false };
        let live = b.live.as_mut().unwrap();
        let clean = |v: f32| if v.is_finite() { v.clamp(-1.0, 1.0) } else { 0.0 };
        (live.go, live.turn, live.rise) = (clean(go), clean(turn), clean(rise));
        if let Some(v) = live.vehicle_mut() {
            v.boost_ask = false;
            v.taken();
        }
        live.heard = 0.0;
        if roll && live.upright > 0.0 {
            if let Some(fl) = live.flight_mut() {
                fl.trigger_roll();
            }
        }
        live.hop |= jump;
        if !live.idle() {
            b.rouse();
            // (What wakes it is told it, `rouse`.)
            b.live.as_mut().unwrap().heard = 0.0;
        }
        true
    }

    /// Drives a rolling vehicle along a line itself (#712, pilot.rs).
    pub fn pilot(&mut self, id: u32, line: &[f32], offset: f32, speed: f32) -> bool {
        let Some(b) = self.list.iter_mut().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides())) else {
            return false;
        };
        let veh = b.live.as_mut().unwrap().vehicle_mut().unwrap();
        if line.is_empty() {
            if speed < 0.0 {
                veh.pilot = None;
                veh.pilot_steer = None;
                return true;
            }
            let Some(p) = veh.pilot.as_mut() else { return false };
            if offset.is_finite() { p.offset = offset; }
            if speed.is_finite() { p.speed = speed; }
        } else {
            let Some(p) = super::pilot::Pilot::new(line, offset, if speed.is_finite() { speed } else { 0.0 }) else {
                return false;
            };
            veh.pilot = Some(Box::new(p));
            veh.driven = false;
        }
        b.rouse();
        true
    }

    /// Has a piloted vehicle follow another body `gap` cells behind it along its line (#712).
    pub fn follow(&mut self, id: u32, lead: u32, gap: f32) -> bool {
        let Some(p) = self
            .list
            .iter_mut()
            .find(|b| b.id == id)
            .and_then(|b| b.live.as_mut())
            .and_then(|l| l.vehicle_mut())
            .and_then(|v| v.pilot.as_mut())
        else {
            return false;
        };
        p.follow = if gap >= 0.0 && lead != id { Some(super::pilot::Follow::new(lead, gap)) } else { None };
        true
    }

    /// How far a following vehicle is off its gap (cells, + too far back), None when it follows nothing seen.
    pub fn following(&self, id: u32) -> Option<f32> {
        let f = self
            .list
            .iter()
            .find(|b| b.id == id)?
            .live
            .as_ref()?
            .vehicle()?
            .pilot
            .as_ref()?
            .follow
            .as_ref()?;
        f.at.map(|_| f.err)
    }

    /// Where a piloted vehicle is on its line: cells along it and cells right of the lane held.
    pub fn piloted(&self, id: u32) -> Option<(f64, f32)> {
        let p = self
            .list
            .iter()
            .find(|b| b.id == id)?
            .live
            .as_ref()?
            .vehicle()?
            .pilot
            .as_ref()?;
        Some((p.s, p.off))
    }

    /// Whether its driver can hold, steer and catch a slide (#2017), or it slides as it did before.
    pub fn slides(&mut self, id: u32, on: bool) -> bool {
        let Some(veh) = self.living(id).and_then(|b| b.live.as_mut()).and_then(|l| l.vehicle_mut()) else { return false };
        if veh.slides != on {
            veh.drift = 0.0;
        }
        veh.slides = on;
        true
    }

    /// Whether it goes through a thin thing it has the energy to break (#2017), or stops at it as it did before.
    pub fn breaks(&mut self, id: u32, on: bool) -> bool {
        let Some(veh) = self.living(id).and_then(|b| b.live.as_mut()).and_then(|l| l.vehicle_mut()) else { return false };
        veh.breaks = on;
        true
    }

    /// Whether a blow that would break a rolling vehicle spares it (#704).
    pub fn keep(&mut self, id: u32, on: bool) -> bool {
        let Some(b) = self.list.iter_mut().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides())) else {
            return false;
        };
        b.live.as_mut().unwrap().keep = on;
        true
    }

    /// Lets other bodies, shots and blasts pass a living thing by, or not any more (`Spared`).
    pub fn spare(&mut self, id: u32, how: Spared) -> bool {
        let Some(at) = self.list.iter().position(|b| b.id == id && b.live.is_some()) else { return false };
        // (One that nothing passes has nothing to come clear of.)
        let was = self.list[at].spares();
        if how == Spared::Leaving && was != Spared::Yes {
            return true;
        }
        let within = if how == Spared::Leaving { self.list.iter().filter(|b| b.id != id && self.list[at].passes(b) && self.list[at].amid(b)).map(|b| b.id).collect() } else { Vec::new() };
        let live = self.list[at].live.as_mut().unwrap();
        live.spared = if how == Spared::Leaving && within.is_empty() { Spared::No } else { how };
        live.within = within;
        true
    }

    /// Whoever was let go of inside another body (`Spared::Leaving`) meets it again once it is clear of it, asleep or awake.
    pub(in crate::bodies) fn come_clear(&mut self) {
        for at in 0..self.list.len() {
            if self.list[at].spares() != Spared::Leaving {
                continue;
            }
            let mut within = std::mem::take(&mut self.list[at].live.as_mut().unwrap().within);
            within.retain(|&id| self.list.iter().any(|b| b.id == id && self.list[at].amid(b)));
            let live = self.list[at].live.as_mut().unwrap();
            if within.is_empty() {
                live.spared = Spared::No;
            }
            live.within = within;
        }
    }

    /// Punctures wheel `wheel_idx` (`0..4`, foot index) on rolling vehicle `id`, waking the body so pressure bleeds out (#2168).
    pub fn puncture_tire(&mut self, id: u32, wheel_idx: usize) -> bool {
        let Some(b) = self.list.iter_mut().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides())) else {
            return false;
        };
        let live = b.live.as_mut().unwrap();
        let feet_len = live.feet.len();
        let Some(veh) = live.vehicle_mut() else {
            return false;
        };
        if !veh.puncture_tire(wheel_idx, feet_len) {
            return false;
        }
        b.rouse();
        true
    }

    /// Tests a world-space projectile impact point against all attached wheels' rubber tire annuli on rolling vehicle `id`.
    /// Punctures the struck wheel and returns its foot index `0..4`, or `None` if the impact missed every tire annulus
    /// (e.g. hit the inner alloy rim/hub, chassis body, a detached wheel, or an already-shredded bare rim, #2168).
    pub fn puncture_tire_at(&mut self, id: u32, world_point: V) -> Option<usize> {
        if world_point.iter().any(|v| !v.is_finite()) {
            return None;
        }
        let local_origin_point = self.origin.heard(world_point);
        let b = self.list.iter_mut().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides()))?;
        let local_grid = add(back(b.rot, sub(local_origin_point, b.pos)), b.com);
        let live = b.live.as_mut()?;
        let front = live.front;
        let hit_idx = {
            let veh = live.vehicle()?;
            veh.tire_hit_local(&live.feet, front, local_grid)
        }?;
        let feet_len = live.feet.len();
        let veh = live.vehicle_mut()?;
        if !veh.puncture_tire(hit_idx, feet_len) {
            return None;
        }
        b.rouse();
        Some(hit_idx)
    }

    /// Reads a rolling vehicle's authoritative physical damage snapshot as `LIVING_DAMAGE_WORDS` packed u32 words (#1151, #2168).
    pub fn damage_snapshot(&self, id: u32) -> Option<[u32; LIVING_DAMAGE_WORDS]> {
        let b = self.list.iter().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides()))?;
        let live = b.live.as_ref()?;
        let veh = live.vehicle()?;
        let mut out = [0u32; LIVING_DAMAGE_WORDS];
        out[LIVING_DAMAGE_WEAR] = b.wear.clamp(0.0, 1.0).to_bits();
        out[LIVING_DAMAGE_FLAGS] = (live.wrecked as u32) | ((live.carved as u32) << 1) | ((live.hurt as u32) << 2);
        out[LIVING_DAMAGE_DETACHED_WHEELS] = veh.detached_wheels as u32;
        out[LIVING_DAMAGE_CARVED_WHEELS] = veh.carved_wheels as u32;
        out[LIVING_DAMAGE_DETACHED_PANELS] = veh.detached_panels as u32;
        for i in 0..4 {
            out[LIVING_DAMAGE_WHEEL_HEALTH + i] = veh.wheel_health[i].clamp(0.0, 1.0).to_bits();
        }
        for i in 0..6 {
            out[LIVING_DAMAGE_PANEL_HEALTH + i] = veh.panel_health[i].clamp(0.0, 1.0).to_bits();
        }
        let crush = live.hull.as_ref().map_or([0.0; 6], |h| h.crush_depths());
        for i in 0..6 {
            out[LIVING_DAMAGE_HULL_CRUSH + i] = crush[i].max(0.0).to_bits();
        }
        for i in 0..4 {
            out[LIVING_DAMAGE_TIRE_PRESSURE + i] = veh.tire_pressure[i].clamp(0.0, 1.0).to_bits();
        }
        out[LIVING_DAMAGE_TIRE_PUNCTURED] = (veh.tire_punctured & 0x0f) as u32;
        out[LIVING_DAMAGE_TIRE_SHREDDED] = (veh.tire_shredded & 0x0f) as u32;
        Some(out)
    }

    /// What a rolling vehicle is, as the core holds it: mass (kg), middle of mass (its grid's cells), the moment about
    /// each of its own axes (kg·m²), `sport`, `heavy`, grip, power, top, steer, tough, front, feet, driving feet, then the
    /// controls it holds (go, turn, rise).
    #[cfg(feature = "test-ffi")]
    pub fn vehicle_spec(&self, id: u32) -> Option<[f32; LIVING_SPEC_FLOATS]> {
        let b = self.list.iter().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides()))?;
        let live = b.live.as_ref()?;
        let veh = live.vehicle()?;
        // `invert` reads a small determinant as none, so a car's inverse inertia is brought near one first.
        const NEAR_ONE: f32 = 1.0e6;
        let moment = super::invert(&b.inv_inertia.map(|row| scale(row, NEAR_ONE))).map(|row| scale(row, NEAR_ONE));
        let told = if live.heard < HOLD { [live.go, live.turn, live.rise] } else { [0.0; 3] };
        Some([
            1.0 / b.inv_mass,
            b.com[0],
            b.com[1],
            b.com[2],
            moment[0][0] / super::ballast::KG_M2,
            moment[1][1] / super::ballast::KG_M2,
            moment[2][2] / super::ballast::KG_M2,
            veh.sport,
            veh.heavy,
            live.grip,
            live.power,
            live.top,
            live.steer,
            live.tough,
            live.front as f32,
            live.feet.len() as f32,
            live.feet.iter().filter(|f| f.drives).count() as f32,
            told[0],
            told[1],
            told[2],
        ])
    }

    /// Restores a rolling vehicle's authoritative physical damage snapshot from `LIVING_DAMAGE_WORDS` packed u32 words (#1151).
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
        let mut tire_pressure = [1.0f32; 4];
        for i in 0..4 {
            tire_pressure[i] = f32::from_bits(words[LIVING_DAMAGE_TIRE_PRESSURE + i]);
        }
        if !wear.is_finite()
            || wheel_health.iter().any(|v| !v.is_finite())
            || panel_health.iter().any(|v| !v.is_finite())
            || hull_crush.iter().any(|v| !v.is_finite())
            || tire_pressure.iter().any(|v| !v.is_finite())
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
        let mut tire_punctured = (words[LIVING_DAMAGE_TIRE_PUNCTURED] & 0x0f) as u8;
        let tire_shredded = (words[LIVING_DAMAGE_TIRE_SHREDDED] & 0x0f) as u8;

        let b = &mut self.list[at];
        b.wear = wear.clamp(0.0, 1.0);
        let mut panels_to_clear: [bool; 6] = [false; 6];
        let front = {
            let live = b.live.as_mut().unwrap();
            live.wrecked = (flags & 1) != 0;
            live.carved |= (flags & 2) != 0;
            live.hurt = (flags & 4) != 0;
            let front = live.front;
            let mut dw_mask = 0u8;
            if let Some(veh) = live.vehicle_mut() {
                veh.carved_wheels |= carved_wheels;
                veh.detached_wheels = detached_wheels | veh.carved_wheels;
                veh.detached_panels = detached_panels;
                veh.tire_shredded = tire_shredded;
                for i in 0..4 {
                    if (tire_shredded & (1u8 << i)) != 0 {
                        veh.tire_pressure[i] = 0.0;
                        tire_punctured |= 1u8 << i;
                        veh.tire_flat_dist[i] = vehicle::TIRE_SHRED_DIST_CELLS;
                    } else {
                        veh.tire_pressure[i] = tire_pressure[i].clamp(0.0, 1.0);
                        veh.tire_flat_dist[i] = 0.0;
                    }
                }
                veh.tire_punctured = tire_punctured;
                for i in 0..4 {
                    if (veh.detached_wheels & (1u8 << i)) != 0 {
                        veh.wheel_health[i] = 0.0;
                    } else {
                        veh.wheel_health[i] = wheel_health[i].clamp(0.0, 1.0);
                        if veh.wheel_health[i] <= 0.0 {
                            veh.detached_wheels |= 1u8 << i;
                        }
                    }
                    if (veh.detached_wheels & (1u8 << i)) != 0 {
                        veh.wheels[i].reset_motion();
                    }
                }
                dw_mask = veh.detached_wheels;
                for i in 0..6 {
                    if (veh.detached_panels & (1u8 << i)) != 0 {
                        veh.panel_health[i] = 0.0;
                    } else {
                        veh.panel_health[i] = panel_health[i].clamp(0.0, 1.0);
                        if veh.panel_health[i] <= 0.0 {
                            veh.detached_panels |= 1u8 << i;
                        }
                    }
                    if (veh.detached_panels & (1u8 << i)) != 0 && veh.detached_panel_cells[i].is_empty() {
                        panels_to_clear[i] = true;
                    }
                }
            }
            for i in 0..4 {
                if (dw_mask & (1u8 << i)) != 0 && i < live.feet.len() {
                    live.feet[i].pressed = 0.0;
                    live.feet[i].road = f32::NAN;
                    live.feet[i].rise = 0.0;
                }
            }
            front
        };
        let mut cleared_any_panel = false;
        for (p_idx, &clear) in panels_to_clear.iter().enumerate() {
            if !clear {
                continue;
            }
            let (lo, hi) = vehicle::panel_box_in_current(b, front, p_idx);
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
            if vehicle::clear_panel_cells_from_body(b, p_idx, cleared) {
                cleared_any_panel = true;
            }
        }
        if let Some(hull) = b.live.as_mut().and_then(|l| l.hull.as_mut()) {
            hull.restore_crush(hull_crush);
        }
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

    /// Sets how much of a rolling vehicle's crumple reserve is spent (`0` whole, `1` spent, #704).
    pub fn set_wear(&mut self, id: u32, wear: f32) -> bool {
        let Some(b) = self.list.iter_mut().find(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.rides())) else {
            return false;
        };
        if wear.is_finite() {
            b.wear = wear.clamp(0.0, 1.0);
        }
        true
    }

    /// A driving bonus adds to the same tank the motor burns. It never starts the motor or changes throttle.
    pub fn refill(&mut self, id: u32, share: f32) -> bool {
        if !share.is_finite() || share <= 0.0 { return false; }
        let Some(b) = self.living(id) else { return false };
        let live = b.live.as_mut().unwrap();
        if !live.rides() || live.wrecked { return false; }
        let Some(veh) = live.vehicle_mut() else { return false };
        veh.boost_fuel = (veh.boost_fuel + share).min(1.0);
        true
    }

    /// Extra driving state for a living vehicle (#28, #307).
    pub fn drive_aux(&mut self, id: u32, boost: f32, wetness: f32, surface_grip: f32) -> bool {
        let Some(b) = self.living(id) else { return false };
        let Some(veh) = b.live.as_mut().and_then(|l| l.vehicle_mut()) else { return true };
        if boost.is_finite() {
            veh.boost_ask = boost > 0.5;
        }
        veh.wetness = if wetness.is_finite() { wetness.clamp(0.0, 1.0) } else { 0.0 };
        if surface_grip.is_finite() {
            veh.surface_grip = if surface_grip > 0.0 { surface_grip.clamp(0.3, 1.5) } else { 0.0 };
        }
        if veh.boost_ask {
            b.rouse();
        }
        true
    }

    /// Puts a living thing at a place and orientation, still.
    pub fn place(&mut self, id: u32, pos: V, rot: Q) -> bool {
        let long = (rot[0] * rot[0] + rot[1] * rot[1] + rot[2] * rot[2] + rot[3] * rot[3]).sqrt();
        if !(long > 0.5 && long < 2.0) || pos.iter().any(|v| !v.is_finite()) {
            return false;
        }
        let pos = self.origin.heard(pos);
        let Some(at) = self.list.iter().position(|b| b.id == id && b.live.is_some()) else { return false };
        self.broadphase_stale = true;
        if self.list[at].ghostly() {
            // (Out of the car they left before this: they meet it where they are put now.)
            self.clear_of(at);
            let b = &mut self.list[at];
            let from = b.aabb();
            (b.pos, b.rot) = (pos, rot.map(|v| v / long));
            let rot = b.rot;
            b.turned = b.points.iter().map(|&p| turn(rot, p)).collect();
            b.lie_as_a_ghost();
            self.clear_of(at);
            self.moved(at, from);
            return true;
        }
        self.lets_go(at);
        let prev_pos = self.list[at].pos;
        let local_move = (0..3).all(|a| (pos[a] - prev_pos[a]).abs() <= 20.0);
        {
            let b = &mut self.list[at];
            b.rouse();
            b.prev_pose = None;
            (b.pos, b.rot, b.vel, b.spin) = (pos, rot.map(|v| v / long), [0.0; 3], [0.0; 3]);
        }
        let still_buried_local = local_move
            && self.list[at].live.as_ref().is_some_and(|live| {
                let frame = match &live.archetype {
                    Archetype::WallClinger(wc) => wc.frame,
                    _ => None,
                };
                walker::figure_body_buried(&mut self.ground, self.origin, &self.list[at], live, frame)
            });
        let b = &mut self.list[at];
        let front = turn(b.rot, FRONTS[b.live.as_ref().unwrap().front as usize]);
        let live = b.live.as_mut().unwrap();
        live.heading = front[2].atan2(front[0]);
        live.impact_cool = 0.0;
        live.forget_blows();
        // (A jump asked before it was put here was asked of where it stood then.)
        live.hop = false;
        if let Some(veh) = live.vehicle_mut() {
            veh.reset_on_place();
        }
        if let Some(wk) = live.walker_mut() {
            if still_buried_local {
                wk.reset_sea_on_local_place();
            } else {
                wk.reset_on_place();
            }
        }
        for foot in &mut live.feet {
            (foot.road, foot.rise, foot.surf) = (f32::NAN, 0.0, 1.0);
            foot.surf_cell = [i32::MIN; 3];
        }
        self.clear(id);
        true
    }

    /// Someone's body (#264): a box figure moved by its walker motor.
    pub fn figure(&mut self, size: [usize; 3], low: [i32; 3]) -> u32 {
        self.spawned = 0;
        if size.iter().any(|&s| s == 0 || s > 32) {
            return 0;
        }
        // If spawned embedded inside solid voxels (e.g. exiting fly mode inside a building or after a stall, #1705),
        // relocate immediately to the nearest clear standing spot so the body never spawns trapped inside walls.
        let low = if walker::figure_core_buried(&mut self.ground, low, size) {
            walker::find_clear_figure_low(&mut self.ground, low, size).unwrap_or(low)
        } else {
            low
        };
        self.aim(low);
        let mut body = Body::new(
            self.next,
            vec![crate::kinds::kind(crate::kinds::WOOD, crate::kinds::OWN); size[0] * size[1] * size[2]],
            size,
            low,
        )
        .seat(self.origin);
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

    /// A ghost (`Live::ghost`): a box for a body moved elsewhere.
    pub fn ghost(&mut self, size: [usize; 3], low: [i32; 3]) -> u32 {
        self.spawned = 0;
        if size.iter().any(|&s| s == 0 || s > 32) {
            return 0;
        }
        self.aim(low);
        let mut body = Body::new(
            self.next,
            vec![crate::kinds::kind(crate::kinds::WOOD, crate::kinds::OWN); size[0] * size[1] * size[2]],
            size,
            low,
        )
        .seat(self.origin);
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

    /// Lets a ghost through one body, the car its person has just got out of (#2447): it stood in the car's side and
    /// shoved a parked one 40 cm. For `THROUGH_STEPS`, and after that for as long as the two overlap. Everything else
    /// meets the ghost all the while. False when there is no such ghost or body.
    pub fn let_through(&mut self, ghost: u32, body: u32) -> bool {
        let until = self.solver_step + THROUGH_STEPS;
        let Some(at) = self.list.iter().position(|b| b.id == ghost && b.ghostly()) else { return false };
        if let Some(live) = &mut self.list[at].live {
            (live.through, live.through_until) = (body, until);
        }
        !self.clear_of(at)
    }

    /// Whether the ghost at `at` goes through nothing. It meets the body it was let through again once its time is over
    /// and it is out of that body's box.
    pub(in crate::bodies) fn clear_of(&mut self, at: usize) -> bool {
        let (id, until) = self.list[at].live.as_ref().map_or((0, 0), |live| (live.through, live.through_until));
        if id == 0 {
            return true;
        }
        let early = self.solver_step < until;
        if self.list.iter().any(|b| b.id == id && (early || self.list[at].in_the_box_of(b))) {
            return false;
        }
        if let Some(live) = &mut self.list[at].live {
            live.through = 0;
        }
        true
    }

    /// A push on a living thing: so much speed added to it at once (cells a second).
    pub fn kick(&mut self, id: u32, speed: V) -> bool {
        let Some(b) = self.living(id) else { return false };
        if speed.iter().any(|v| !v.is_finite()) {
            return false;
        }
        b.rouse();
        b.vel = add(b.vel, speed.map(|v| v.clamp(-2000.0, 2000.0)));
        if let Some(live) = &mut b.live {
            let speed_sq = dot(speed, speed);
            let horiz_sq = speed[0] * speed[0] + speed[2] * speed[2];
            if horiz_sq >= 225.0 || (speed[1] < 0.0 && speed_sq >= 225.0) {
                if let Some(wk) = live.walker_mut() {
                    wk.reel = 0.35;
                }
            }
            if live.rides() && speed_sq >= 25.0 {
                live.impact_cool = live.impact_cool.max(0.35);
            }
        }
        true
    }

    /// Tells one living thing of a blast it was not alive for: a car of the street, made into a body because of that blast. It
    /// is pushed and hurt by the rule that pushes and hurts what lives already (`shove`), from where it stands now, and once:
    /// the page may have the body made before the blast itself gets here. Returns whether the blast reached it.
    pub fn blasted(&mut self, id: u32, at: [i32; 3], radius: i32) -> bool {
        let (centre, now) = (self.origin.corner(at), self.solver_step);
        let Some(b) = self.living(id) else { return false };
        if radius <= 0 || b.live.as_mut().unwrap().felt.came(at, radius, false, now) || !blow_away(b, centre, radius as f32) {
            return false;
        }
        b.live.as_mut().unwrap().felt = Felt { at, radius, told: true, until: now + ONE_BLAST };
        true
    }

    /// Tells what goes on legs where to face and how to go.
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

    /// Takes a living thing out of the world at once, leaving nothing.
    pub fn vanish(&mut self, id: u32) -> bool {
        let Some(at) = self.list.iter().position(|b| b.id == id && b.live.is_some()) else { return false };
        let body = self.take_out(at, false);
        self.detach_removed_body(body.id);
        self.record(BROKE, &[body.id]);
        true
    }

    /// How a living thing falls (`fall`) and climbs (`climb`, for `Walker` / `WallClinger`).
    pub fn ways(&mut self, id: u32, fall: f32, climb: f32) -> bool {
        let Some(b) = self.living(id) else { return false };
        if !fall.is_finite() || !climb.is_finite() {
            return false;
        }
        let live = b.live.as_mut().unwrap();
        live.fall = fall.clamp(0.0, 3.0);
        if let Some(wk) = live.walker_mut() {
            wk.climb = climb.clamp(0.0, 100_000.0);
        }
        b.rouse();
        true
    }

    /// Sets custom down direction and wall-clinging mode, transitioning into or out of `Archetype::WallClinger`.
    pub fn down(&mut self, id: u32, way: V, cling: bool) -> bool {
        let Some(b) = self.living(id) else { return false };
        if way.iter().any(|v| !v.is_finite()) {
            return false;
        }
        let long = dot(way, way).sqrt();
        let base = if long < 1e-3 || (way[1] / long) < -0.9999 {
            None
        } else {
            let d = scale(way, 1.0 / long);
            let (axis, cos) = (cross([0.0, -1.0, 0.0], d), -d[1]);
            if cos < -0.9999 {
                Some([1.0, 0.0, 0.0, 0.0])
            } else {
                let s = ((1.0 + cos) * 2.0).sqrt();
                Some([axis[0] / s, axis[1] / s, axis[2] / s, s * 0.5])
            }
        };
        let live = b.live.as_mut().unwrap();
        // Only walkers/wall-clingers support custom gravity and wall-cling frames; refuse on vehicles/pure flyers
        // so calling `down` never discards `VehicleState` or repairable panel cells (#1497).
        let cur_walker = match &live.archetype {
            Archetype::Walker(wk) => *wk,
            Archetype::WallClinger(wc) => wc.walker,
            Archetype::Vehicle(_) | Archetype::Flyer(_) | Archetype::Boat(_) => return false,
        };
        if base.is_some() || cling {
            live.archetype = Archetype::WallClinger(WallClingerState {
                walker: cur_walker,
                base,
                frame: base,
                cling,
                turning: 0,
                lost: 0.0,
                fresh: 0.0,
            });
        } else if matches!(live.archetype, Archetype::WallClinger(_)) {
            live.archetype = Archetype::Walker(cur_walker);
        }
        b.rouse();
        true
    }

    /// A living thing lives no more: it becomes an ordinary loose body.
    pub fn end(&mut self, id: u32) -> bool {
        let Some(b) = self.living(id) else { return false };
        b.live = None;
        b.rouse();
        true
    }

    /// Pure check against a vehicle's pre-step blow memory and the partner's latest chain step (`other_chain`).
    fn blow_again(live: &Live, now: u64, took: f32, from: u32, from_vehicle: bool, other_chain: u64, way: V, on: V) -> bool {
        let same = |b: &Blow| {
            b.from == from && dot(b.way, way) > 0.5 && (from != 0 || dot(sub(on, b.on), way).abs() < OTHER_FACE)
        };
        live.blows.iter().any(|b| {
            let soon = now.saturating_sub(b.at) < SPLIT_STEPS;
            let chained = from_vehicle
                && b.vehicle
                && (b.from != from || (other_chain > b.at && other_chain <= now));
            if chained && !soon && took >= CHAIN_MIN {
                return took <= b.left(now) * CHAIN_BLOW;
            }
            let new = match (same(b), soon) {
                (true, true) => 2.0 * NEW_BLOW,
                (true, false) | (false, true) => NEW_BLOW,
                (false, false) => OTHER_BLOW,
            };
            took <= b.left(now) * new
        })
    }

    fn record_blow(
        live: &mut Live,
        now: u64,
        again: bool,
        took: f32,
        from: u32,
        from_vehicle: bool,
        other_chain: u64,
        way: V,
        on: V,
    ) {
        let same = |b: &Blow| {
            b.from == from && dot(b.way, way) > 0.5 && (from != 0 || dot(sub(on, b.on), way).abs() < OTHER_FACE)
        };
        // It takes the place of the last from there, or of the one least felt.
        let slot = live.blows.iter().position(same).unwrap_or_else(|| {
            (0..live.blows.len()).min_by(|&a, &b| live.blows[a].left(now).total_cmp(&live.blows[b].left(now))).unwrap()
        });
        let chain_refresh = !again && from_vehicle && other_chain > live.blows[slot].at && other_chain <= now;
        if took > live.blows[slot].left(now) || chain_refresh {
            live.blows[slot] = Blow { hard: took, at: now, from, way, on, vehicle: from_vehicle };
        }
        if !again && from_vehicle && took >= CHAIN_MIN {
            live.note_chain(now, from);
        }
    }

    /// Whether a vehicle that loses `took` to `from` (a body's id, 0 for the standing world), pushed `way` at `on`, still
    /// feels a blow that this is more of: a bounce, a rub, one that took two steps. From the same thing the same way it has
    /// to be harder than what is left to be new. From something else, or another way, half as hard will do; from another
    /// rolling vehicle (or one just checked by a third rolling vehicle in a chain), `CHAIN_BLOW` suffices once past `SPLIT_STEPS`.
    pub(super) fn feels(&mut self, i: usize, took: f32, from: u32, way: V, on: V) -> bool {
        let now = self.solver_step;
        let self_id = self.list[i].id;
        let (from_vehicle, other_chain) = if from != 0 {
            self.list
                .iter()
                .find(|b| b.id == from)
                .and_then(|b| b.live.as_ref())
                .filter(|l| l.rides())
                .map_or((false, 0), |l| (true, l.chain_excluding(self_id)))
        } else {
            (false, 0)
        };
        let Some(live) = self.list[i].live.as_mut().filter(|l| l.rides()) else { return false };
        let again = Self::blow_again(live, now, took, from, from_vehicle, other_chain, way, on);
        Self::record_blow(live, now, again, took, from, from_vehicle, other_chain, way, on);
        again
    }

    /// Notes what the body of a car someone drives slides along in this step (`SCRAPE`, #2017): the standing world or
    /// another vehicle, by the pushes along the face that the solver gave its touches. A touch that closes faster than it
    /// slides is a blow and no scrape, and what it stands on or drives over is the road.
    fn rubs(&mut self, a: usize, b: usize, touches: std::ops::Range<usize>) {
        for me in [a, b] {
            let drives = |l: &Live| !l.wrecked && l.heard < HOLD && l.vehicle().is_some_and(|v| v.tells());
            if me == NONE || !self.list[me].live.as_ref().is_some_and(|l| drives(l)) {
                continue;
            }
            let other = if me == a { b } else { a };
            if other != NONE && (self.list[other].ghostly() || !self.list[other].live.as_ref().is_some_and(|l| l.rides())) {
                continue;
            }
            let (mut all, mut most, mut high) = (0.0f32, (0.0f32, 0.0f32, a), false);
            for k in touches.clone() {
                let t = &self.touches[k];
                let one = &self.list[a];
                let mut going = add(one.vel, cross(one.spin, t.ra));
                if b != NONE {
                    let two = &self.list[b];
                    going = sub(going, add(two.vel, cross(two.spin, t.rb)));
                } else if t.n[1] > 0.7 && back(one.rot, t.n)[1] > 0.7 {
                    continue;
                }
                let along = sub(going, scale(t.n, dot(going, t.n)));
                let slid = dot(along, along).sqrt();
                let rub = (t.rubbed[0] * t.rubbed[0] + t.rubbed[1] * t.rubbed[1]).sqrt();
                if rub <= 0.0 || slid < RUBS_FROM || -t.closing > slid {
                    continue;
                }
                // (The road pushes up, and here only at a car that stands on its nose or lies over.)
                high |= b != NONE || t.n[1] > 0.7 || back(one.rot, t.ra)[1] + one.com[1] > KERB_REACH;
                all += rub;
                if rub > most.0 {
                    most = (rub, slid, k);
                }
            }
            let (rub, slid, k) = most;
            if rub <= 0.0 {
                continue;
            }
            let (ra, n) = (self.touches[k].ra, self.touches[k].n);
            let at = add(self.list[a].pos, ra);
            // A low car meets a wall no higher than others meet a kerb: what stands on past it is a wall.
            if !high && !self.met_first(at, n, self.touches[k].depth).is_some_and(|c| self.ground.stops(c[0], c[1] + KERB_HIGH, c[2])) {
                continue;
            }
            // Between two walls, or in a row of cars, it rubs on all of them in the one step.
            let step = self.solver_step;
            let before = self.list[me].live.as_ref().and_then(|l| l.vehicle()).map(|v| v.rubbing).filter(|r| r.step == step);
            let mut now = before.unwrap_or(Rubbing { step, ..Rubbing::default() });
            if rub > now.most {
                // (The place may lie as deep in either as the two overlap: its outside is looked at first.)
                let over = scale(n, self.touches[k].depth.max(0.0));
                let kind = if other == NONE {
                    self.met_first(at, n, self.touches[k].depth).map_or(0, |c| surface::wall_kind_at(&mut self.ground, c))
                } else if other == a {
                    self.list[a].stuff_met(sub(at, over), scale(n, -1.0))
                } else {
                    self.list[b].stuff_met(add(at, over), n)
                };
                now.most = rub;
                now.of = Rub { at, slid, kind, ..now.of };
            }
            now.of.drag += all * self.list[me].inv_mass / STEP;
            if let Some(veh) = self.list[me].live.as_mut().and_then(|l| l.vehicle_mut()) {
                veh.rubbing = now;
                if now.of.drag > veh.rub.drag {
                    veh.rub = now.of;
                }
            }
        }
    }

    /// Of this step's touches, the hardest meetings are kept to be told (`STRUCK`) and vehicle crashes applied.
    pub(in crate::bodies) fn meetings(&mut self) -> usize {
        struct Meet {
            found: Option<usize>,
            side: usize,
            body: usize,
            self_id: u32,
            other: usize,
            from: u32,
            from_vehicle: bool,
            took: f32,
            way: V,
            on: V,
        }
        let from = self.struck.len();
        let mut found: Vec<(Struck, usize)> = Vec::new();
        let mut meets: Vec<Meet> = Vec::new();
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
            if push > 0.0 {
                self.rubs(a, b, start..end);
            }
            let body = &self.list[a];
            let closing_speed = -self.touches[hardest].closing;
            // In a pileup two bumpers can already be travelling together when a
            // third car stops the front one (#1924). Hull contacts share a normal,
            // but a middle car can pass most of the impulse on. Bound each
            // side's share by the change it actually took along the push.
            // Keep the original approach speed for crush and restitution.
            let mut reported = closing_speed;
            if closing_speed < STRUCK_FROM {
                if b == NONE || push <= 0.0 {
                    continue;
                }
                let n = self.touches[hardest].n;
                let transmitted = |body: &Body, sign: f32| {
                    let live = body.live.as_ref().filter(|l| l.hull.is_some() && !l.ghost)?;
                    let change = sign * dot(sub(body.vel, live.was), n);
                    Some(change.min(push * body.inv_mass))
                };
                let (Some(one), Some(two)) = (transmitted(body, 1.0), transmitted(&self.list[b], -1.0)) else {
                    continue;
                };
                reported = one.max(two);
                if reported < STRUCK_FROM {
                    continue;
                }
                hardest = (start..end).max_by(|&i, &j| self.touches[i].pushed.total_cmp(&self.touches[j].pushed)).unwrap();
            }
            let touch = &self.touches[hardest];
            let fig_a = body.live.as_ref().is_some_and(|l| l.figure);
            let fig_b = b != NONE && self.list[b].live.as_ref().is_some_and(|l| l.figure);
            let road = b == NONE
                && body.live.as_ref().is_some_and(|l| l.rides())
                && road_load(body.rot, touch.n, closing_speed)
                && self.touches[start..end]
                    .iter()
                    .all(|t| t.pushed <= 0.0 || -t.closing < CRUSH_FROM || road_load(body.rot, t.n, -t.closing));
            let flags = body.live.is_some() as u32
                | if road { STRUCK_ROAD_LOAD } else { 0 }
                | if b != NONE && self.list[b].live.is_some() { 2 } else { 0 }
                | if fig_a { 8 } else { 0 }
                | if fig_b { 16 } else { 0 };
            // What each side took: all that was pushed between the two, and no more of it than its speed changed by along
            // that way. A car in the middle of a row passes most of a push on.
            let sum = self.touches[start..end].iter().fold([0.0f32; 3], |s, t| add(s, scale(t.n, t.pushed)));
            let all = dot(sum, sum).sqrt();
            let way = if all > 0.0 { scale(sum, 1.0 / all) } else { self.touches[hardest].n };
            let took = [(a, 1.0), (b, -1.0)].map(|(i, sign)| {
                if i == NONE {
                    return 0.0;
                }
                let body = &self.list[i];
                let given = all * body.inv_mass;
                body.live.as_ref().map_or(given, |l| given.min((sign * dot(sub(body.vel, l.was), way)).max(0.0)))
            });
            let body = &self.list[a];
            let touch = &self.touches[hardest];
            let told = if b != NONE
                && flags & 24 == 0
                && (body.felled.is_some() && flags & 2 != 0 || self.list[b].felled.is_some() && flags & 1 != 0)
            {
                let (one, two) = (body.inv_mass, self.list[b].inv_mass);
                closing_speed * (one.min(two) / (one + two)).sqrt()
            } else {
                reported
            };
            let found_idx = if told >= STRUCK_FROM {
                let idx = found.len();
                found.push((
                    Struck {
                        a: body.id,
                        b: if b == NONE { 0 } else { self.list[b].id },
                        at: self.struck_at(touch),
                        speed: told,
                        push,
                        kinds: [0, 0],
                        flags,
                        took,
                        way,
                    },
                    hardest,
                ));
                Some(idx)
            } else {
                None
            };
            if flags & 24 == 0 && !road {
                let on = self.struck_at(&self.touches[hardest]);
                for (side, (i, other)) in [(a, b), (b, a)].into_iter().enumerate() {
                    if i == NONE || !self.list[i].live.as_ref().is_some_and(|l| l.rides()) {
                        continue;
                    }
                    let (from_id, from_vehicle) = if other == NONE {
                        (0, false)
                    } else {
                        (self.list[other].id, self.list[other].live.as_ref().is_some_and(|l| l.rides()))
                    };
                    meets.push(Meet {
                        found: found_idx,
                        side,
                        body: i,
                        self_id: self.list[i].id,
                        other,
                        from: from_id,
                        from_vehicle,
                        took: took[side],
                        way: scale(way, [1.0, -1.0][side]),
                        on,
                    });
                }
            }
            if push > 0.0 && flags & 24 == 0 {
                for (side, (idx, other)) in [(a, b), (b, a)].into_iter().enumerate() {
                    if idx == NONE || (other != NONE && self.list[other].ghostly()) {
                        continue;
                    }
                    let body_rot = self.list[idx].rot;
                    let mut loss = 0.0f32;
                    let dv = took[side];
                    // Gate post-impact lateral grip yield on meaningful off-center or heavy slams using the
                    // angular velocity delta actually imparted by this contact pair (`delta_yaw`, not pre-existing
                    // drift spin) so brushing trivial debris while drifting never loosens the tyres:
                    // - Dynamic body/car hits: arm when `dv >= 12` or `delta_yaw >= 0.25` and off-center leverage
                    //   (`yaw_lever >= 4.5` and `delta_yaw >= 0.25`) or heavy linear slam (`dv >= 110`).
                    // - Static wall hits: require a heavy steep slam (`closing >= 78%` of approach speed and `dv >= 115`)
                    //   so wall grazes and outer-fender corner glances never make tyres feel icy.
                    let speed_before = self.list[idx]
                        .live
                        .as_ref()
                        .map_or(0.0, |l| dot(l.was, l.was).sqrt());
                    let wall_graze = other == NONE && (dv < 115.0 || closing_speed < speed_before * 0.78);
                    if !road && !wall_graze {
                        let body_up = turn(body_rot, [0.0, 1.0, 0.0]);
                        let mut torque_vec = [0.0f32; 3];
                        let mut total_j = 0.0f32;
                        let sign = if idx == a { 1.0f32 } else { -1.0 };
                        for t in &self.touches[start..end] {
                            if t.pushed <= 0.0 {
                                continue;
                            }
                            let r = if idx == a { t.ra } else { t.rb };
                            let j_vec = scale(t.n, t.pushed * sign);
                            torque_vec = add(torque_vec, cross(r, j_vec));
                            total_j += t.pushed;
                        }
                        if total_j > 0.0 {
                            let yaw_lever = dot(body_up, torque_vec).abs() / total_j;
                            let delta_yaw = dot(self.list[idx].turn_resist(torque_vec), body_up).abs();
                            if dv >= 12.0 || delta_yaw >= 0.25 {
                                let contact_dv = dv + delta_yaw * yaw_lever;
                                let imp_t = ((contact_dv - 18.0) / 35.0).clamp(0.0, 1.0);
                                let off_t = if yaw_lever >= 4.5 && delta_yaw >= 0.25 {
                                    ((yaw_lever - 3.5) / 10.0).clamp(0.0, 1.0)
                                } else {
                                    0.0
                                };
                                let heavy_t = ((dv - 110.0) / 90.0).clamp(0.0, 1.0);
                                loss = (imp_t * off_t.max(heavy_t * 0.65)).clamp(0.0, 1.0);
                            }
                        }
                    }
                    if let Some(live) = &mut self.list[idx].live {
                        let recovering_ground = other == NONE
                            && live.vehicle().is_some_and(|v| v.overturned >= 0.35)
                            && closing_speed < CRUSH_FROM;
                        if live.rides() && !recovering_ground {
                            live.impact_cool = live.impact_cool.max(0.45);
                            if live.upright == 0.0 && loss > 0.0 {
                                if let Some(veh) = live.vehicle_mut() {
                                    veh.impact_slip_loss = (veh.impact_slip_loss + loss).min(1.0);
                                }
                            }
                        }
                    }
                }
            }
            if push <= 0.0 || closing_speed < CRUSH_FROM || flags & 24 != 0 {
                continue;
            }
            for (idx, other) in [(a, b), (b, a)] {
                if idx == NONE
                    || self.list[idx].live.as_ref().is_none_or(|live| live.hull.is_none() || live.ghost)
                    || (other != NONE && self.list[other].ghostly())
                {
                    continue;
                }
                let rot = self.list[idx].rot;
                let Some(hit) = self.touches[start..end]
                    .iter()
                    .filter(|t| {
                        if t.pushed <= 0.0 || -t.closing < CRUSH_FROM {
                            return false;
                        }
                        if other == NONE {
                            let inward = if idx == a { t.n } else { scale(t.n, -1.0) };
                            if road_load(rot, inward, -t.closing) {
                                return false;
                            }
                        }
                        true
                    })
                    .max_by(|x, y| y.closing.total_cmp(&x.closing).then(x.pushed.total_cmp(&y.pushed)))
                else {
                    continue;
                };
                let (r, outward) = if idx == a { (hit.ra, scale(hit.n, -1.0)) } else { (hit.rb, hit.n) };
                let inward = scale(outward, -1.0);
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
        if !meets.is_empty() {
            // Resolve vehicle blow suppression and same-step chain transfers independently of contact/spawn order (#2017):
            // evaluate every vehicle contact against pre-step blow memory via a monotone fixed point, then commit in
            // canonical strength order.
            let now = self.solver_step;
            let mut felt = vec![false; meets.len()];
            let base_chain: Vec<u64> = meets
                .iter()
                .map(|m| {
                    if !m.from_vehicle || m.other == NONE {
                        return 0;
                    }
                    self.list[m.other].live.as_ref().map_or(0, |l| l.chain_excluding(m.self_id))
                })
                .collect();
            let same_step_chain = |k: usize, felt: &[bool]| -> u64 {
                let m = &meets[k];
                let mut other_chain = base_chain[k];
                if m.from_vehicle {
                    for (j, peer) in meets.iter().enumerate() {
                        if felt[j]
                            && peer.self_id == m.from
                            && peer.from_vehicle
                            && peer.from != m.self_id
                            && peer.took >= CHAIN_MIN
                        {
                            other_chain = other_chain.max(now);
                            break;
                        }
                    }
                }
                other_chain
            };
            // Monotone fixed point on `{false, true}^N`: each pass flips at least one entry or exits, so it always
            // converges in at most `meets.len()` passes to the unique order-independent least fixed point.
            for _ in 0..meets.len().max(1) {
                let mut changed = false;
                for (k, m) in meets.iter().enumerate() {
                    if felt[k] {
                        continue;
                    }
                    let other_chain = same_step_chain(k, &felt);
                    let live = self.list[m.body].live.as_ref().expect("rides meet has live");
                    if !Self::blow_again(live, now, m.took, m.from, m.from_vehicle, other_chain, m.way, m.on) {
                        felt[k] = true;
                        changed = true;
                    }
                }
                if !changed {
                    break;
                }
            }
            let chain_used: Vec<u64> = (0..meets.len()).map(|k| same_step_chain(k, &felt)).collect();
            for (k, m) in meets.iter().enumerate() {
                if !felt[k] {
                    if let Some(fi) = m.found {
                        found[fi].0.flags |= STRUCK_AGAIN[m.side];
                    }
                }
            }
            let mut order: Vec<usize> = (0..meets.len()).collect();
            order.sort_by(|&a, &b| {
                meets[b]
                    .took
                    .total_cmp(&meets[a].took)
                    .then_with(|| felt[b].cmp(&felt[a]))
                    .then_with(|| meets[b].from_vehicle.cmp(&meets[a].from_vehicle))
            });
            for k in order {
                let m = &meets[k];
                if let Some(live) = self.list[m.body].live.as_mut() {
                    Self::record_blow(live, now, !felt[k], m.took, m.from, m.from_vehicle, chain_used[k], m.way, m.on);
                }
            }
        }
        self.limit_strikes(&mut found, |(hit, _)| hit);
        for (mut s, k) in found {
            let (a, b, ra, n, deep) = {
                let t = &self.touches[k];
                (t.a, t.b, t.ra, t.n, t.depth)
            };
            let theirs = if b == NONE {
                self.met_first(s.at, n, deep).map_or(0, |c| self.ground.kind(c[0], c[1], c[2]))
            } else {
                self.list[b].stuff_met(s.at, n)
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

    /// The world's cell that a touch is with, looked for from the face the body came through: a fast car's point is in
    /// the second layer of a wall before it is known to have met the first, and boards before bricks were told as bricks
    /// (#2017). `at` is the point and `deep` how far it is in. (Under zero it had still to go, and has gone by now.)
    pub(in crate::bodies) fn met_first(&mut self, at: V, n: V, deep: f32) -> Option<[i32; 3]> {
        self.met(add(at, scale(n, deep.max(0.0))), n).or_else(|| self.met(at, n))
    }

    pub(in crate::bodies) fn met(&mut self, p: V, n: V) -> Option<[i32; 3]> {
        super::vehicle::met_cell(p, n, self.origin, &mut self.ground)
    }

    pub(in crate::bodies) fn broke(&mut self, id: u32, from: usize) {
        for s in &mut self.struck[from..] {
            if s.a == id || s.b == id {
                s.flags |= 4;
            }
        }
    }

    /// Tells how each awake living thing is doing (`LIVE` stream).
    pub(in crate::bodies) fn tell_live(&mut self) {
        let mut words: Vec<u32> = Vec::new();
        let mut wheels: Vec<u32> = Vec::new();
        let mut rubs: Vec<u32> = Vec::new();
        for b in &mut self.list {
            let Some(live) = &mut b.live else { continue };
            if b.asleep {
                // What its wheels did before it slept is no news once it wakes.
                if let Archetype::Vehicle(veh) = &mut live.archetype {
                    veh.untold = false;
                    veh.rub = Rub::default();
                }
                continue;
            }
            // Not between steps: an answer that moved nothing would say that a wheel which slides does not.
            if let Archetype::Vehicle(veh) = &mut live.archetype
                && veh.tells()
                && veh.untold
            {
                wheels.extend(veh.tell_wheels(b.id, &live.feet, live.on));
                let rub = std::mem::take(&mut veh.rub);
                if rub.drag > 0.0 {
                    let at = self.origin.words(rub.at);
                    let rub: [u32; vehicle::SCRAPE_WORDS] = [b.id, at[0], at[1], at[2], rub.slid.to_bits(), rub.drag.to_bits(), rub.kind as u32];
                    rubs.extend(rub);
                }
            }
            let front = turn(b.rot, FRONTS[live.front as usize]);
            let touches = b.touched;
            let told = if live.heard < HOLD { [live.go, live.turn, live.rise] } else { [0.0; 3] };
            let mut flags = live.aloft() as u32;
            let mut q = live.frame().unwrap_or([0.0, 0.0, 0.0, 1.0]);
            let hull_crushed = live.hull.as_ref().is_some_and(|h| h.is_crushed());
            let wrecked = live.wrecked;
            if let Some(veh) = live.vehicle_mut() {
                flags |= 64;
                let horizontal = (b.vel[0] * b.vel[0] + b.vel[2] * b.vel[2]).sqrt();
                let pulse = std::mem::take(&mut veh.road_pulse) as f32 / 3.0;
                q = [veh.steer_rad, horizontal, pulse, 1.0];
                if veh.boost_on { flags |= 2; }
                if veh.launch_timer > 0.0 { flags |= 4; }
                if veh.detached_wheels & !veh.carved_wheels != 0
                    || veh.detached_panels != 0
                    || hull_crushed
                    || veh.has_tire_damage()
                {
                    flags |= 8;
                }
                if veh.is_stalled() { flags |= 16; }
                if wrecked { flags |= 32; }
                flags |= ((veh.boost_fuel.clamp(0.0, 1.0) * 255.0).round() as u32) << 8;
                flags |= ((veh.burnout_charge.clamp(0.0, 1.0) * 255.0).round() as u32) << 16;
                flags |= ((veh.detached_wheels & 0x0f) as u32) << 24;
                flags |= ((b.wear.clamp(0.0, 1.0) * 15.0).round() as u32) << 28;
            }
            words.extend([
                b.id,
                dot(b.vel, front).to_bits(),
                live.on,
                touches,
                told[0].to_bits(),
                told[1].to_bits(),
                told[2].to_bits(),
                flags,
                q[0].to_bits(),
                q[1].to_bits(),
                q[2].to_bits(),
                q[3].to_bits(),
            ]);
        }
        if !words.is_empty() {
            self.record(LIVE, &words);
        }
        if !wheels.is_empty() {
            self.record(WHEELS, &wheels);
        }
        if !rubs.is_empty() {
            self.record(SCRAPE, &rubs);
        }
    }

    /// Apply the same budget per step and across the steps in one answer.
    /// Reserve one place for the hardest non-road hit on a car receiving
    /// drive commands (including coasting). Falling debris can fill all eight.
    fn limit_strikes<T>(&self, strikes: &mut Vec<T>, hit: impl Fn(&T) -> &Struck) {
        strikes.sort_unstable_by(|x, y| hit(y).push.total_cmp(&hit(x).push));
        if strikes.len() <= STRUCK_MOST {
            return;
        }
        let mut best = strikes.len();
        for body in &self.list {
            let Some(live) = &body.live else { continue };
            if live.heard >= HOLD || !live.vehicle().is_some_and(|v| v.pilot.is_none()) {
                continue;
            }
            if let Some(i) = strikes[..best].iter().position(|item| {
                let s = hit(item);
                s.push > 0.0 && s.flags & STRUCK_ROAD_LOAD == 0 && (s.a == body.id || s.b == body.id)
            }) {
                best = i;
                if best < STRUCK_MOST {
                    break;
                }
            }
        }
        if best >= STRUCK_MOST && best < strikes.len() {
            strikes.swap(STRUCK_MOST - 1, best);
        }
        strikes.truncate(STRUCK_MOST);
    }

    /// Tells the hardest meetings since the last call.
    /// Where the first of a touch's two bodies was struck: for a vehicle at a wall the place that came first, its bumper, and
    /// not the height the wall pushes it at. Dents and cracked glass go by it.
    fn struck_at(&self, t: &super::Touch) -> V {
        let body = &self.list[t.a];
        let (low, push_y) = body.live.as_ref().map_or((0.0, super::vehicle::WALL_PUSHES), |l| (l.came_low, l.came_push_y));
        let raised = t.b == NONE && low > 0.0 && (t.ra[1] - push_y).abs() < 1e-4;
        add(body.pos, if raised { [t.ra[0], t.ra[1] - low, t.ra[2]] } else { t.ra })
    }

    pub(in crate::bodies) fn tell_struck(&mut self) {
        let mut struck = std::mem::take(&mut self.struck);
        self.limit_strikes(&mut struck, |hit| hit);
        for s in &struck {
            let at = self.origin.words(s.at);
            self.record(
                STRUCK,
                &[
                    s.a,
                    s.b,
                    at[0],
                    at[1],
                    at[2],
                    s.speed.to_bits(),
                    s.push.to_bits(),
                    s.kinds[0] as u32,
                    s.kinds[1] as u32,
                    s.flags,
                    s.took[0].to_bits(),
                    s.took[1].to_bits(),
                    s.way[0].to_bits(),
                    s.way[1].to_bits(),
                    s.way[2].to_bits(),
                ],
            );
        }
    }
}

#[cfg(test)]
pub mod tests;

#[cfg(test)]
mod boat_tests;

#[cfg(test)]
mod handling_tests;

#[cfg(test)]
#[path = "../road_tests.rs"]
mod road_tests;
#[cfg(test)]
mod house_tests;

#[cfg(test)]
mod rung2_tests;

#[cfg(test)]
mod spared_tests;

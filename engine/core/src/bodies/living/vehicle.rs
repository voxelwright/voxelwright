//! Rung-2 wheel-spin vehicle dynamics, combined-slip Brush/Pacejka tyre curves, load-sensitive `mu(Fz)`,
//! drivetrain/differential, ABS/TC assists, suspension/ARB, and vehicle crash damage (#307, #584, #1497).
//!
//! Persistent data lives in `state`. The values below are scratch for one `step_vehicle` call.
//! Each stage sees the same initial motion in `Step` and reads the body for velocities after impulses.
use super::super::*;
use super::flyer::FlyerState;
use super::surface::{SurfaceClass, kick};
use super::{AERO_DRAG, FRONTS, HOLD, Live, MAX_FEET, ROLL_RESIST, SAG};

mod brakes;
mod chassis;
mod contacts;
mod drivetrain;
mod friction;
mod grip;
mod impact;
mod state;
mod steering;
mod suspension;
#[cfg(test)]
mod tire_tests;
mod tyres;

pub(crate) use friction::{brush_tyre_envelope, lateral_effective_mass, load_sensitivity, project_friction_ellipse};
pub use impact::panel_local_box;
pub(super) use impact::{apply_vehicle_impact_inner, clear_panel_cells_from_body, panel_box_in_current};
pub(crate) use impact::{crush_cells, impact_severity};
pub use state::*;
pub(crate) use suspension::road_climb;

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
pub(crate) const TIRE_FLAT_DROP_CELLS: f32 = 1.25;
/// Additional suspension-reach drop once flat rubber shreds off the rim (cells; adds ~2 cm actual chassis-corner drop).
pub(crate) const TIRE_SHRED_EXTRA_DROP_CELLS: f32 = 0.30;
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

/// Inputs and motion sampled before any wheel impulse. The road plane uses last step's contacts.
struct Step {
    h: f32,
    go: f32,
    turning: f32,
    side: f32,
    rise: f32,
    handbrake: f32,
    mass: f32,
    /// Attached wheels and attached driven wheels, each floored at one for division.
    n: f32,
    drivers: f32,
    rolls: f32,
    lat_vel: f32,
    env_rain: f32,
    wet: f32,
    sport: f32,
    heavy: f32,
    /// The vehicle reports tyre telemetry.
    tells: bool,
    /// The driver's last input is still current.
    told: bool,
    flies: bool,
    aloft: bool,
    stalled: bool,
    boost_req: bool,
    front: V,
    flat: V,
    right: V,
    down: V,
    road: RoadPlane,
}

#[derive(Clone, Copy)]
struct RoadPlane {
    share_on: f32,
    road_grade: f32,
    road_cross: f32,
    slope_denom: f32,
}

/// Launch and boost multipliers before drive torque is distributed.
struct Power {
    in_burnout: bool,
    launch_surge: f32,
    boost_thrust: f32,
    boost_jet: f32,
    boost_top: f32,
}

struct Steering {
    local_fwd: V,
    local_right: V,
    sin: f32,
    cos: f32,
    pull_speed_scale: f32,
    rear_slip: f32,
    slides: f32,
    power_slide: f32,
    recent_hit: bool,
    by_hand: bool,
}

/// Nominal load and mass per attached wheel, including wheels currently off the road.
struct Load {
    weight: f32,
    fz_nom: f32,
    share: f32,
}

struct Surfaces {
    surf_base_sum: f32,
    surf_sum: f32,
}

/// Axle counts and impulse budgets after the differential and traction control.
struct Drive {
    steer_cnt: f32,
    rear_cnt: f32,
    yaw_budget: f32,
    top_dir_fwd: f32,
    rev_limit_speed: f32,
    total_drive_flat: f32,
    has_split_axles: bool,
}

fn begin_step(live: &mut Live, veh: &mut VehicleState, b: &Body, o: Origin, rain_intensity: f32, h: f32) -> Step {
    steering::fly_pilot(live, veh, b, o, h);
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
    let rise = if veh.flight.is_some_and(|fl| fl.hover > 0.0 && fl.lift == 0.0) { 0.0 } else { raw_rise };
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

    let road = suspension::road_plane(live, veh, b, flat, right, attached_count, h);
    let n = attached_count.max(1) as f32;
    let drivers =
        live.feet.iter().enumerate().filter(|&(i, f)| f.drives && !veh.wheel_detached(i)).count().max(1) as f32;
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
    veh.impact_slip_loss = (veh.impact_slip_loss - h * 3.1).max(0.0);
    veh.abs_active = false;
    veh.tc_active = false;
    #[cfg(test)]
    {
        veh.last_max_ellipse = 0.0;
    }

    Step {
        h,
        go,
        turning,
        side,
        rise,
        handbrake,
        mass,
        n,
        drivers,
        rolls,
        lat_vel,
        env_rain,
        wet,
        sport,
        heavy,
        tells,
        told,
        flies,
        aloft,
        stalled,
        boost_req,
        front,
        flat,
        right,
        down,
        road,
    }
}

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
    let step = &begin_step(live, veh, b, o, rain_intensity, h);
    let power = &drivetrain::launch(live, veh, b, step);
    let steering = &steering::steer(live, veh, b, step);

    // Launch and steering read the previous grounded count. Rebuild it only now.
    live.on = 0;
    let mut wheels = [EMPTY_WHEEL; MAX_FEET];
    let (wheels, surfaces, load) = contacts::gather(live, veh, b, ground, o, step, steering, &mut wheels);
    suspension::anti_roll(live, wheels, step);
    let surf = suspension::apply_loads(live, veh, b, wheels, step, &load, surfaces);

    // Sample every contact after suspension and before applying any tyre impulse.
    let drive = &drivetrain::distribute(live, veh, b, wheels, step, power, &load);
    if !wheels.is_empty() {
        let jet = tyres::prepare(live, veh, b, wheels, step, power, steering, &load, drive);
        chassis::apply_drag_and_thrust(live, veh, b, wheels, step, &load, steering, jet);
        grip::solve(live, veh, b, wheels, step, &load, power, drive);
    }

    chassis::stabilize(live, veh, b, step, steering, surf, drive.yaw_budget);
    chassis::upright_and_flight(live, veh, b, ground, o, step);
    steering::steer_off(live, veh, b, step);
}

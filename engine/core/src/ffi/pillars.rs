//! Wave 2C-1 systemic physics, stress/pancake, live wires, steam/updrafts, cables, contraptions, ragdoll reflexes, and multi-sensory AI FFI exports (#1499).

use super::{INSTANCE, moving};
use crate::*;
use std::cell::RefCell;

// ── Wave 2C-1: Systemic physics, contraptions, ragdoll reflexes & multi-sensory AI FFI (#601) ──

const STRESS_CREAK_STRIDE: usize = 10;
const PANCAKE_STRIDE: usize = 6;
const ELECTRIC_ARC_STRIDE: usize = 7;
const STEAM_STRIDE: usize = 5;
const THERMAL_PLUME_STRIDE: usize = 7;
const CABLE_SNAP_STRIDE: usize = 11;
const JOINT_YIELD_STRIDE: usize = 4;
const JOINT_CREAK_STRIDE: usize = 4;
const SENSOR_READING_STRIDE: usize = 3;
const SIGHT_SAMPLE_FLOATS: usize = 5;
const MAX_PERCEPTION_MEDIA: usize = 128;

#[derive(Clone, Copy)]
struct PerceptionMediaVolume {
    pos: [f32; 3],
    radius: f32,
    smoke: f32,
    steam: f32,
}

struct PillarsScratch {
    stress_creaks: Vec<f32>,
    pancakes: Vec<f32>,
    electric_arcs: Vec<f32>,
    elec_sample: [f32; 3],
    steam_events: Vec<f32>,
    updraft_vec: [f32; 3],
    thermal_plumes: Vec<f32>,
    cable_snaps: Vec<f32>,
    joint_yields: Vec<f32>,
    joint_creaks: Vec<f32>,
    sensor_readings: Vec<f32>,
    hand_tip: [f32; 3],
    sight_sample: [f32; SIGHT_SAMPLE_FLOATS],
    perception_media: Vec<PerceptionMediaVolume>,
}

impl PillarsScratch {
    const fn new() -> Self {
        Self {
            stress_creaks: Vec::new(),
            pancakes: Vec::new(),
            electric_arcs: Vec::new(),
            elec_sample: [0.0; 3],
            steam_events: Vec::new(),
            updraft_vec: [0.0; 3],
            thermal_plumes: Vec::new(),
            cable_snaps: Vec::new(),
            joint_yields: Vec::new(),
            joint_creaks: Vec::new(),
            sensor_readings: Vec::new(),
            hand_tip: [0.0; 3],
            sight_sample: [0.0; SIGHT_SAMPLE_FLOATS],
            perception_media: Vec::new(),
        }
    }

    pub(super) fn clear(&mut self) {
        self.stress_creaks.clear();
        self.pancakes.clear();
        self.electric_arcs.clear();
        self.elec_sample = [0.0; 3];
        self.steam_events.clear();
        self.updraft_vec = [0.0; 3];
        self.thermal_plumes.clear();
        self.cable_snaps.clear();
        self.joint_yields.clear();
        self.joint_creaks.clear();
        self.sensor_readings.clear();
        self.hand_tip = [0.0; 3];
        self.sight_sample = [0.0; SIGHT_SAMPLE_FLOATS];
        self.perception_media.clear();
    }
}

thread_local! {
    static PILLARS_BUF: RefCell<PillarsScratch> = const { RefCell::new(PillarsScratch::new()) };
}

pub(super) fn clear_pillars_scratch() {
    PILLARS_BUF.with_borrow_mut(|p| p.clear());
}

#[inline]
fn failure_mode_code(mode: support::StructuralFailureMode) -> u32 {
    match mode {
        support::StructuralFailureMode::Intact => 0,
        support::StructuralFailureMode::Creaking => 1,
        support::StructuralFailureMode::PlasticYield => 2,
        support::StructuralFailureMode::BrittleShear => 3,
        support::StructuralFailureMode::CompressionCrush => 4,
    }
}

#[inline]
fn cable_kind_from_u32(kind: u32) -> joints::CableKind {
    match kind {
        0 => joints::CableKind::TrolleyWire,
        1 => joints::CableKind::PowerLine,
        2 => joints::CableKind::AwningRope,
        3 => joints::CableKind::GuyCable,
        _ => joints::CableKind::TrolleyWire,
    }
}

#[inline]
fn cable_kind_to_u32(kind: joints::CableKind) -> u32 {
    match kind {
        joints::CableKind::TrolleyWire => 0,
        joints::CableKind::PowerLine => 1,
        joints::CableKind::AwningRope => 2,
        joints::CableKind::GuyCable => 3,
    }
}

#[inline]
fn unit3_or(v: [f32; 3], fallback: [f32; 3]) -> [f32; 3] {
    let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if len.is_finite() && len > 1e-6 {
        [v[0] / len, v[1] / len, v[2] / len]
    } else {
        fallback
    }
}

#[inline]
fn body_rot_of(bodies: &bodies::Bodies, id: u32) -> Option<[f32; 4]> {
    if id == 0 {
        Some([0.0, 0.0, 0.0, 1.0])
    } else {
        bodies.list.iter().find(|b| b.id == id).map(|b| b.rot)
    }
}

#[inline]
fn wake_body(bodies: &mut bodies::Bodies, id: u32) {
    if id != 0 {
        if let Some(b) = bodies.list.iter_mut().find(|b| b.id == id) {
            b.asleep = false;
        }
    }
}

// ── Lane 4A: Structural stress analysis, creaks & pancake crush ──

/// Runs material-weighted structural stress analysis over `[x0..x0+sx, y0..y0+sy, z0..z0+sz)` (clamped to `<= 128`
/// per axis and `<= 262_144` cells). Queues creaks for `stress_creaks_drain()` and returns peak normalized stress.
#[unsafe(no_mangle)]
pub extern "C" fn stress_analyze(x0: i32, y0: i32, z0: i32, sx: u32, sy: u32, sz: u32) -> f32 {
    let (nx, ny, nz) = (sx as usize, sy as usize, sz as usize);
    if nx == 0 || ny == 0 || nz == 0 || nx > 128 || ny > 128 || nz > 128 {
        return 0.0;
    }
    let Some(total) = nx.checked_mul(ny).and_then(|v| v.checked_mul(nz)) else {
        return 0.0;
    };
    if total > 262_144 {
        return 0.0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let field = moving(i).analyze_structural_stress([x0, y0, z0], [nx, ny, nz]);
        if field.max_stress.is_finite() { field.max_stress } else { 0.0 }
    })
}

/// Drains structural stress-creak events into `stress_creaks_ptr()` (stride `10` floats:
/// `[x, y, z, material, stress, cantilever_cells, failure_mode, bend_x, bend_y, bend_z]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn stress_creaks_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_stress_creaks());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.stress_creaks.clear();
            p.stress_creaks.reserve(drained.len() * STRESS_CREAK_STRIDE);
            for ev in &drained {
                p.stress_creaks.extend_from_slice(&[
                    ev.pos[0] as f32,
                    ev.pos[1] as f32,
                    ev.pos[2] as f32,
                    ev.material as f32,
                    ev.stress,
                    ev.cantilever_cells as f32,
                    failure_mode_code(ev.failure_mode) as f32,
                    ev.bend_axis[0],
                    ev.bend_axis[1],
                    ev.bend_axis[2],
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn stress_creaks_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.stress_creaks.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn stress_creaks_stride() -> usize {
    STRESS_CREAK_STRIDE
}

/// Evaluates and commits an upper-floor impact pancaking crush cascade downward from `(x, y, z)`.
/// Queues any resulting `PancakeEvent` for `pancake_drain()` and returns the number of collapsed stages.
#[unsafe(no_mangle)]
pub extern "C" fn pancake_crush(x: i32, y: i32, z: i32, mass_kg: f32, speed: f32, radius: i32) -> usize {
    if !mass_kg.is_finite() || mass_kg <= 0.0 || !speed.is_finite() || speed <= 0.0 {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        let ev = b.apply_pancake_crush([x, y, z], mass_kg, speed, radius);
        ev.stages
    })
}

/// Drains pancake crush events into `pancake_ptr()` (stride `6` floats:
/// `[x, y, z, stages, crushed_cells, target_body_id]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn pancake_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_pancake_events());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.pancakes.clear();
            p.pancakes.reserve(drained.len() * PANCAKE_STRIDE);
            for ev in &drained {
                p.pancakes.extend_from_slice(&[
                    ev.pos[0] as f32,
                    ev.pos[1] as f32,
                    ev.pos[2] as f32,
                    ev.stages as f32,
                    ev.crushed_cells as f32,
                    ev.target_body_id as f32,
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pancake_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.pancakes.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn pancake_stride() -> usize {
    PANCAKE_STRIDE
}

// ── Lane 4A: Live wires, conductive shallow water & electric arcs ──

/// Registers a live electrical source at world `(x, y, z)` and propagates conduction across shallow water.
/// Returns its non-zero live wire ID, or `0` on invalid input.
#[unsafe(no_mangle)]
pub extern "C" fn water_live_wire_add(x: f32, y: f32, z: f32, voltage: f32, radius: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        let id = b.water.add_live_wire([x, y, z], voltage, radius);
        if id != 0 {
            b.water.propagate_electricity(b.sea_level);
        }
        id
    })
}

/// Updates a live wire's world position and active state, re-propagating water conduction. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn water_live_wire_update(id: u32, x: f32, y: f32, z: f32, active: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else { return 0 };
        let ok = b.water.update_live_wire(id, [x, y, z], active != 0);
        if ok {
            b.water.propagate_electricity(b.sea_level);
        }
        ok as u32
    })
}

/// Removes a live wire by ID and re-propagates water conduction. Returns `1` if removed.
#[unsafe(no_mangle)]
pub extern "C" fn water_live_wire_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else { return 0 };
        let ok = b.water.remove_live_wire(id);
        if ok {
            b.water.propagate_electricity(b.sea_level);
        }
        ok as u32
    })
}

#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn water_live_wire_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.water.live_wires().len()))
}

/// Propagates live-wire electricity across connected shallow-water layers and returns the energized layer count.
#[unsafe(no_mangle)]
pub extern "C" fn water_propagate_electricity() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        b.water.propagate_electricity(b.sea_level);
        b.water.energized_layers()
    })
}

/// Samples electrical hazard intensity (`0..=1`) at world `(x, y, z)`, storing `[intensity, water_conducted, source_id]`
/// at `water_electricity_sample_ptr()` and returning `intensity`.
#[unsafe(no_mangle)]
pub extern "C" fn water_electricity_at(x: f32, y: f32, z: f32) -> f32 {
    let (intensity, water_conducted, src_id) = INSTANCE.with_borrow(|i| {
        i.bodies
            .as_ref()
            .map_or((0.0, false, 0), |b| b.water.electricity_sample(x, y, z, b.sea_level))
    });
    PILLARS_BUF.with_borrow_mut(|p| {
        p.elec_sample = [intensity, if water_conducted { 1.0 } else { 0.0 }, src_id as f32];
    });
    intensity
}

#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn water_electricity_sample_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.elec_sample.as_ptr())
}

/// Drains electrical arc events into `water_electric_arcs_ptr()` (stride `7` floats:
/// `[source_id, x, y, z, intensity, water_conducted, target_body_id]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn water_electric_arcs_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_electric_arcs());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.electric_arcs.clear();
            p.electric_arcs.reserve(drained.len() * ELECTRIC_ARC_STRIDE);
            for ev in &drained {
                p.electric_arcs.extend_from_slice(&[
                    ev.source_id as f32,
                    ev.pos[0],
                    ev.pos[1],
                    ev.pos[2],
                    ev.intensity,
                    if ev.water_conducted { 1.0 } else { 0.0 },
                    ev.target_body_id as f32,
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn water_electric_arcs_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.electric_arcs.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn water_electric_arcs_stride() -> usize {
    ELECTRIC_ARC_STRIDE
}

// ── Lane 4A: Water/fire coupled extinguish, steam events & thermal updrafts ──

/// Runs coupled shallow-water / sea / rain fire quenching, recording `SteamEvent`s for `fire_steam_drain()`.
/// Pass `rain_intensity < 0` (or NaN) to use `bodies.rain_intensity`. Returns count of extinguished fire cells.
#[unsafe(no_mangle)]
pub extern "C" fn fire_extinguish_coupled(rain_intensity: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        let rain = if rain_intensity.is_finite() && rain_intensity >= 0.0 {
            rain_intensity.clamp(0.0, 1.0)
        } else {
            b.rain_intensity
        };
        let events = b.fire.extinguish_in_water_coupled(&mut b.water, b.sea_level, rain);
        events.len()
    })
}

/// Drains coupled steam burst events into `fire_steam_ptr()` (stride `5` floats:
/// `[x, y, z, intensity, water_evaporated]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn fire_steam_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_steam_events());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.steam_events.clear();
            p.steam_events.reserve(drained.len() * STEAM_STRIDE);
            for ev in &drained {
                p.steam_events.extend_from_slice(&[
                    ev.pos[0],
                    ev.pos[1],
                    ev.pos[2],
                    ev.intensity,
                    ev.water_evaporated,
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fire_steam_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.steam_events.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fire_steam_stride() -> usize {
    STEAM_STRIDE
}

/// Samples the thermal updraft acceleration vector `[ax, ay, az]` (`cells/s^2`) at world `(x, y, z)`.
/// Returns pointer to `3` `f32`s.
#[unsafe(no_mangle)]
pub extern "C" fn fire_updraft_at(x: f32, y: f32, z: f32) -> *const f32 {
    let acc = INSTANCE.with_borrow(|i| {
        i.bodies.as_ref().map_or([0.0; 3], |b| b.updraft_at([x, y, z]))
    });
    PILLARS_BUF.with_borrow_mut(|p| {
        p.updraft_vec = acc;
        p.updraft_vec.as_ptr()
    })
}

/// Clusters active flames into deterministic rising thermal plumes at `fire_thermal_plumes_ptr()` (stride `7` floats:
/// `[ox, oy, oz, radius, height, strength, cell_count]`). Returns plume count.
#[unsafe(no_mangle)]
pub extern "C" fn fire_thermal_plumes_query() -> usize {
    INSTANCE.with_borrow(|i| {
        let plumes = i.bodies.as_ref().map_or_else(Vec::new, |b| b.thermal_plumes());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.thermal_plumes.clear();
            p.thermal_plumes.reserve(plumes.len() * THERMAL_PLUME_STRIDE);
            for pl in &plumes {
                p.thermal_plumes.extend_from_slice(&[
                    pl.origin[0],
                    pl.origin[1],
                    pl.origin[2],
                    pl.radius,
                    pl.height,
                    pl.strength,
                    pl.cell_count as f32,
                ]);
            }
            plumes.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fire_thermal_plumes_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.thermal_plumes.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fire_thermal_plumes_stride() -> usize {
    THERMAL_PLUME_STRIDE
}

// ── Lane 4A: Breakable XPBD cable spans, severing & snap drain ──

/// Creates a breakable XPBD overhead cable span from `(sx, sy, sz)` to `(ex, ey, ez)` in world cells.
/// `kind`: `0` = TrolleyWire, `1` = PowerLine, `2` = AwningRope, `3` = GuyCable. Returns non-zero cable ID or `0`.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn cable_span_add(
    sx: f32,
    sy: f32,
    sz: f32,
    ex: f32,
    ey: f32,
    ez: f32,
    segments: u32,
    kind: u32,
) -> u32 {
    let segs = (segments as usize).clamp(2, 64);
    INSTANCE.with_borrow_mut(|i| {
        moving(i).add_cable_span([sx, sy, sz], [ex, ey, ez], segs, cable_kind_from_u32(kind), None)
    })
}

/// As `cable_span_add`, with voxel anchor cells `(ax, ay, az)` and `(bx, by, bz)` for anchor invalidation.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn cable_span_add_anchored(
    sx: f32,
    sy: f32,
    sz: f32,
    ex: f32,
    ey: f32,
    ez: f32,
    segments: u32,
    kind: u32,
    ax: i32,
    ay: i32,
    az: i32,
    bx: i32,
    by: i32,
    bz: i32,
) -> u32 {
    let segs = (segments as usize).clamp(2, 64);
    INSTANCE.with_borrow_mut(|i| {
        moving(i).add_cable_span(
            [sx, sy, sz],
            [ex, ey, ez],
            segs,
            cable_kind_from_u32(kind),
            Some(([ax, ay, az], [bx, by, bz])),
        )
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn cable_span_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| i.bodies.as_mut().map_or(0, |b| b.joints.remove_cable(id) as u32))
}

#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn cable_span_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.cables().len()))
}

/// Severs cable segments within `radius` cells of world `(x, y, z)`. Records snap events for `cable_snaps_drain()`
/// and registers loose energized tips as live electrical sources in `water`. Returns count of severed segments.
#[unsafe(no_mangle)]
pub extern "C" fn cable_sever_at(x: f32, y: f32, z: f32, radius: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        let severed = b.sever_cables_at([x, y, z], radius);
        if severed > 0 && !b.water.live_wires().is_empty() {
            b.water.propagate_electricity(b.sea_level);
        }
        severed
    })
}

/// Drains cable snap events into `cable_snaps_ptr()` (stride `11` floats:
/// `[chain_id, segment_index, px, py, pz, vx, vy, vz, tension, kind, energized]`). Returns snap count.
#[unsafe(no_mangle)]
pub extern "C" fn cable_snaps_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_cable_snaps());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.cable_snaps.clear();
            p.cable_snaps.reserve(drained.len() * CABLE_SNAP_STRIDE);
            for ev in &drained {
                p.cable_snaps.extend_from_slice(&[
                    ev.chain_id as f32,
                    ev.segment_index as f32,
                    ev.pos[0],
                    ev.pos[1],
                    ev.pos[2],
                    ev.recoil_vel[0],
                    ev.recoil_vel[1],
                    ev.recoil_vel[2],
                    ev.tension,
                    cable_kind_to_u32(ev.kind) as f32,
                    if ev.energized { 1.0 } else { 0.0 },
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn cable_snaps_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.cable_snaps.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn cable_snaps_stride() -> usize {
    CABLE_SNAP_STRIDE
}

// ── Lane 4A: Thrusters, 6-DOF contraption joints & sensors ──

/// Attaches a directional thruster to `body_id` in body-local coordinates (`fuel_seconds <= 0` or non-finite = infinite).
/// Returns non-zero thruster ID, or `0` if body not found or inputs are invalid.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn thruster_add(
    body_id: u32,
    lx: f32,
    ly: f32,
    lz: f32,
    dx: f32,
    dy: f32,
    dz: f32,
    max_thrust: f32,
    throttle: f32,
    fuel_seconds: f32,
) -> u32 {
    if body_id == 0
        || !lx.is_finite()
        || !ly.is_finite()
        || !lz.is_finite()
        || !dx.is_finite()
        || !dy.is_finite()
        || !dz.is_finite()
        || !max_thrust.is_finite()
        || max_thrust <= 0.0
    {
        return 0;
    }
    let dir = unit3_or([dx, dy, dz], [1.0, 0.0, 0.0]);
    let thr = if throttle.is_finite() { throttle.clamp(0.0, 1.0) } else { 0.0 };
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        if !b.list.iter().any(|body| body.id == body_id) {
            return 0;
        }
        let mut thruster = joints::Thruster::new(body_id, [lx, ly, lz], dir, max_thrust).with_throttle(thr);
        if fuel_seconds.is_finite() && fuel_seconds > 0.0 {
            thruster = thruster.with_fuel(fuel_seconds);
        }
        let id = b.joints.add_thruster(thruster);
        if thr > 0.0 {
            wake_body(b, body_id);
        }
        id
    })
}

/// Updates a thruster's throttle (`0..=1`) and wakes its host body when active. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn thruster_set_throttle(id: u32, throttle: f32) -> u32 {
    if !throttle.is_finite() {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| moving(i).set_thruster_throttle(id, throttle) as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn thruster_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| i.bodies.as_mut().map_or(0, |b| b.joints.remove_thruster(id) as u32))
}

#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn thruster_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.thrusters().len()))
}

/// Adds a motorized revolute axle between `a` and `b` (`0` = static world) at world `pivot` along world `axis`.
/// Returns non-zero joint ID, or `0` on invalid input/missing body.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_axle(
    a: u32,
    b: u32,
    px: f32,
    py: f32,
    pz: f32,
    ax: f32,
    ay: f32,
    az: f32,
    target_vel: f32,
    max_torque: f32,
    break_force: f32,
) -> u32 {
    if (a == 0 && b == 0)
        || !px.is_finite()
        || !py.is_finite()
        || !pz.is_finite()
        || !ax.is_finite()
        || !ay.is_finite()
        || !az.is_finite()
        || !target_vel.is_finite()
        || !max_torque.is_finite()
        || max_torque < 0.0
    {
        return 0;
    }
    let axis = unit3_or([ax, ay, az], [0.0, 1.0, 0.0]);
    INSTANCE.with_borrow_mut(|i| {
        let bodies = moving(i);
        let pivot = bodies.origin.heard([px, py, pz]);
        let local_pt = |id: u32| -> Option<[f32; 3]> {
            if id == 0 {
                Some(pivot)
            } else {
                bodies.list.iter().find(|x| x.id == id).map(|x| {
                    joints::quat_inv_rotate(x.rot, [pivot[0] - x.pos[0], pivot[1] - x.pos[1], pivot[2] - x.pos[2]])
                })
            }
        };
        let local_dir = |id: u32| -> Option<[f32; 3]> {
            if id == 0 {
                Some(axis)
            } else {
                bodies.list.iter().find(|x| x.id == id).map(|x| unit3_or(joints::quat_inv_rotate(x.rot, axis), axis))
            }
        };
        let (Some(la), Some(lb), Some(aa), Some(ab)) = (local_pt(a), local_pt(b), local_dir(a), local_dir(b)) else {
            return 0;
        };
        let mut hj = joints::HingeJoint::new(aa, ab);
        hj.motor = joints::Motor1D::velocity(target_vel, max_torque);
        let mut joint = joints::Joint::hinge(a, b, la, lb, hj);
        if break_force.is_finite() && break_force > 0.0 {
            joint = joint.with_break(break_force, f32::INFINITY);
        }
        let id = bodies.joints.add(joint);
        wake_body(bodies, a);
        wake_body(bodies, b);
        id
    })
}

/// Adds a motorized prismatic piston between `a` and `b` (`0` = static world) along body-A local `axis`.
/// Returns non-zero joint ID, or `0` on invalid input/missing body.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_piston(
    a: u32,
    b: u32,
    lax: f32,
    lay: f32,
    laz: f32,
    lbx: f32,
    lby: f32,
    lbz: f32,
    ax: f32,
    ay: f32,
    az: f32,
    min_travel: f32,
    max_travel: f32,
    target_pos: f32,
    max_force: f32,
    break_force: f32,
) -> u32 {
    if (a == 0 && b == 0)
        || ![lax, lay, laz, lbx, lby, lbz, ax, ay, az, min_travel, max_travel, target_pos, max_force]
            .iter()
            .all(|v| v.is_finite())
        || min_travel > max_travel
        || max_force < 0.0
    {
        return 0;
    }
    let axis = unit3_or([ax, ay, az], [1.0, 0.0, 0.0]);
    INSTANCE.with_borrow_mut(|i| {
        let bodies = moving(i);
        let (Some(qa), Some(qb)) = (body_rot_of(bodies, a), body_rot_of(bodies, b)) else {
            return 0;
        };
        let la = if a == 0 { bodies.origin.heard([lax, lay, laz]) } else { [lax, lay, laz] };
        let lb = if b == 0 { bodies.origin.heard([lbx, lby, lbz]) } else { [lbx, lby, lbz] };
        let mut sj = joints::SliderJoint::new(axis);
        sj.rel_rot = joints::quat_mul(joints::quat_conj(qa), qb);
        sj.limits = Some(joints::Limits1D::new(min_travel, max_travel));
        sj.motor = joints::Motor1D::position(target_pos.clamp(min_travel, max_travel), joints::Softness::MOTOR, max_force);
        let mut joint = joints::Joint::slider(a, b, la, lb, sj);
        if break_force.is_finite() && break_force > 0.0 {
            joint = joint.with_break(break_force, f32::INFINITY);
        }
        let id = bodies.joints.add(joint);
        wake_body(bodies, a);
        wake_body(bodies, b);
        id
    })
}

/// Adds an isotropic 6-DOF compliant spring-damper joint between `a` and `b` (`0` = static world).
/// Returns non-zero joint ID, or `0` on invalid input/missing body.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_spring_6dof(
    a: u32,
    b: u32,
    lax: f32,
    lay: f32,
    laz: f32,
    lbx: f32,
    lby: f32,
    lbz: f32,
    lin_hz: f32,
    lin_zeta: f32,
    ang_hz: f32,
    ang_zeta: f32,
    max_force: f32,
    max_torque: f32,
) -> u32 {
    if (a == 0 && b == 0)
        || ![lax, lay, laz, lbx, lby, lbz, lin_hz, lin_zeta, ang_hz, ang_zeta, max_force, max_torque]
            .iter()
            .all(|v| v.is_finite())
        || max_force < 0.0
        || max_torque < 0.0
    {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let bodies = moving(i);
        let (Some(qa), Some(qb)) = (body_rot_of(bodies, a), body_rot_of(bodies, b)) else {
            return 0;
        };
        let la = if a == 0 { bodies.origin.heard([lax, lay, laz]) } else { [lax, lay, laz] };
        let lb = if b == 0 { bodies.origin.heard([lbx, lby, lbz]) } else { [lbx, lby, lbz] };
        let mut cfg = joints::Spring6DofJoint::isotropic(
            joints::Softness::new(lin_hz.max(0.0), lin_zeta.max(0.0)),
            joints::Softness::new(ang_hz.max(0.0), ang_zeta.max(0.0)),
            max_force,
            max_torque,
        );
        cfg.rel_rot = joints::quat_mul(joints::quat_conj(qa), qb);
        let id = bodies.joints.add(joints::Joint::spring_6dof(a, b, la, lb, cfg));
        wake_body(bodies, a);
        wake_body(bodies, b);
        id
    })
}

/// Configures motor drive on a `Hinge` or `Slider` joint: `mode` `0` = off, `1` = velocity (`target`), `2` = position (`target`).
/// Pass `max_effort < 0` to keep existing effort cap. Returns `1` if updated.
#[unsafe(no_mangle)]
pub extern "C" fn joints_set_motor(joint_id: u32, mode: u32, target: f32, max_effort: f32) -> u32 {
    if mode > 2 || !target.is_finite() || !max_effort.is_finite() {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let Some(bodies) = i.bodies.as_mut() else { return 0 };
        let pair = match bodies.joints.get_mut(joint_id) {
            Some(j) if !j.broken => {
                let motor = match &mut j.kind {
                    joints::JointKind::Hinge(h) => &mut h.motor,
                    joints::JointKind::Slider(s) => &mut s.motor,
                    _ => return 0,
                };
                match mode {
                    0 => {
                        motor.enabled = false;
                    }
                    1 => {
                        motor.enabled = true;
                        motor.target_pos = None;
                        motor.target_vel = target;
                    }
                    2 => {
                        motor.enabled = true;
                        motor.target_pos = Some(target);
                    }
                    _ => return 0,
                }
                if max_effort >= 0.0 {
                    motor.max_effort = max_effort;
                }
                (j.body_a, j.body_b)
            }
            _ => return 0,
        };
        wake_body(bodies, pair.0);
        wake_body(bodies, pair.1);
        1
    })
}

/// Instantaneous normalized load ratio (`>= 1.0` at break/yield) for joint `joint_id`.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn joints_stress_ratio(joint_id: u32, dt: f32) -> f32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0.0, |b| b.joints.stress_ratio(joint_id, dt)))
}

/// Drains plastic joint yield events into `joints_yields_ptr()` (stride `4` floats:
/// `[joint_id, yielded_angle, delta_angle, torque]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn joints_yields_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_joint_yields());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.joint_yields.clear();
            p.joint_yields.reserve(drained.len() * JOINT_YIELD_STRIDE);
            for ev in &drained {
                p.joint_yields.extend_from_slice(&[
                    ev.joint_id as f32,
                    ev.yielded_angle,
                    ev.delta_angle,
                    ev.torque,
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn joints_yields_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.joint_yields.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn joints_yields_stride() -> usize {
    JOINT_YIELD_STRIDE
}

/// Drains joint stress-creak events into `joints_creaks_ptr()` (stride `4` floats:
/// `[joint_id, stress_ratio, force, torque]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn joints_creaks_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_joint_creaks());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.joint_creaks.clear();
            p.joint_creaks.reserve(drained.len() * JOINT_CREAK_STRIDE);
            for ev in &drained {
                p.joint_creaks.extend_from_slice(&[
                    ev.joint_id as f32,
                    ev.stress_ratio,
                    ev.force,
                    ev.torque,
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn joints_creaks_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.joint_creaks.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn joints_creaks_stride() -> usize {
    JOINT_CREAK_STRIDE
}

/// Adds a contraption sensor on `body_id` wired to an actuator action.
/// - `kind_tag`: `0` = Proximity (`p0..p2` local_origin, `p3..p5` local_dir, `p6` range, `p7` cone_cos),
///   `1` = Speed (`p0` threshold, `p1` trigger_above!=0, `p2` has_axis!=0, `p3..p5` axis_local),
///   `2` = Altitude (`p0` threshold_y, `p1` trigger_above!=0),
///   `3` = Tilt (`p0` max_tilt_rad).
/// - `action_tag`: `0` = SetThrusterThrottle, `1` = SetMotorVelocity, `2` = SetMotorPosition,
///   `3` = SetWinchSpeed, `4` = BreakJoint.
///
/// Returns non-zero sensor ID, or `0` on invalid input/missing body.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sensor_add(
    body_id: u32,
    kind_tag: u32,
    p0: f32,
    p1: f32,
    p2: f32,
    p3: f32,
    p4: f32,
    p5: f32,
    p6: f32,
    p7: f32,
    action_tag: u32,
    target_id: u32,
    on_val: f32,
    off_val: f32,
) -> u32 {
    if body_id == 0
        || ![p0, p1, p2, p3, p4, p5, p6, p7, on_val, off_val].iter().all(|v| v.is_finite())
    {
        return 0;
    }
    let kind = match kind_tag {
        0 => {
            if p6 <= 0.0 {
                return 0;
            }
            joints::SensorKind::Proximity {
                local_origin: [p0, p1, p2],
                local_dir: unit3_or([p3, p4, p5], [0.0, 0.0, -1.0]),
                range: p6,
                cone_cos: p7.clamp(-1.0, 1.0),
            }
        }
        1 => joints::SensorKind::Speed {
            threshold: p0.max(0.0),
            axis_local: if p2 != 0.0 { Some(unit3_or([p3, p4, p5], [1.0, 0.0, 0.0])) } else { None },
            trigger_above: p1 != 0.0,
        },
        2 => joints::SensorKind::Altitude {
            threshold_y: p0,
            trigger_above: p1 != 0.0,
        },
        3 => joints::SensorKind::Tilt {
            max_tilt_rad: p0.max(0.0),
        },
        _ => return 0,
    };
    let action = match action_tag {
        0 => joints::SensorAction::SetThrusterThrottle {
            thruster_id: target_id,
            on_throttle: on_val.clamp(0.0, 1.0),
            off_throttle: off_val.clamp(0.0, 1.0),
        },
        1 => joints::SensorAction::SetMotorVelocity {
            joint_id: target_id,
            on_vel: on_val,
            off_vel: off_val,
        },
        2 => joints::SensorAction::SetMotorPosition {
            joint_id: target_id,
            on_pos: on_val,
            off_pos: off_val,
        },
        3 => joints::SensorAction::SetWinchSpeed {
            joint_id: target_id,
            on_speed: on_val,
            off_speed: off_val,
        },
        4 => joints::SensorAction::BreakJoint { joint_id: target_id },
        _ => return 0,
    };
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        if !b.list.iter().any(|body| body.id == body_id) {
            return 0;
        }
        b.joints.add_sensor(body_id, kind, action)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn sensor_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| i.bodies.as_mut().map_or(0, |b| b.joints.remove_sensor(id) as u32))
}

#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn sensor_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.sensors().len()))
}

/// Evaluates all enabled contraption sensors against live `Bodies` and `Ground`, applying bound actuator actions
/// and writing `[sensor_id, triggered, value]` records to `sensor_readings_ptr()`. Returns reading count.
#[unsafe(no_mangle)]
pub extern "C" fn sensor_eval_all() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else {
            PILLARS_BUF.with_borrow_mut(|p| p.sensor_readings.clear());
            return 0;
        };
        if b.joints.sensors().is_empty() {
            PILLARS_BUF.with_borrow_mut(|p| p.sensor_readings.clear());
            return 0;
        }
        let solver_bodies: Vec<joints::SolverBody> = b
            .list
            .iter()
            .map(|body| {
                joints::SolverBody::from_local_inertia(
                    body.id,
                    body.pos,
                    body.rot,
                    body.vel,
                    body.spin,
                    body.inv_mass,
                    body.inv_inertia,
                    body.asleep,
                )
            })
            .collect();
        let origin = b.origin;
        let ground = &mut b.ground;
        let readings = b.joints.evaluate_sensors(&solver_bodies, |ray_o, ray_d, max_r| {
            let steps = (max_r * 2.0).ceil().clamp(1.0, 256.0) as i32;
            for k in 1..=steps {
                let s = (k as f32 * 0.5).min(max_r);
                let pt = [ray_o[0] + ray_d[0] * s, ray_o[1] + ray_d[1] * s, ray_o[2] + ray_d[2] * s];
                let c = origin.cell(pt);
                if ground.solid(c[0], c[1], c[2]) {
                    return Some(s);
                }
            }
            None
        });
        let sensor_broken = b.joints.take_sensor_broken_joints();
        if !sensor_broken.is_empty() {
            b.wake_joint_bodies(&sensor_broken);
        }
        PILLARS_BUF.with_borrow_mut(|p| {
            p.sensor_readings.clear();
            p.sensor_readings.reserve(readings.len() * SENSOR_READING_STRIDE);
            for r in &readings {
                p.sensor_readings.extend_from_slice(&[
                    r.sensor_id as f32,
                    if r.triggered { 1.0 } else { 0.0 },
                    r.value,
                ]);
            }
            readings.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn sensor_readings_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.sensor_readings.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn sensor_readings_stride() -> usize {
    SENSOR_READING_STRIDE
}

// ── Lane 4A: Ragdoll PD survival reflex triggers ──

/// Enables all four autonomous PD survival reflexes on ragdoll `id`. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_enable_reflexes(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_enable_reflexes(id) as u32)
}

/// Triggers a PD blast-cover survival pose on ragdoll `id` from world `(bx, by, bz)`. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_blast_cover(id: u32, bx: f32, by: f32, bz: f32, intensity: f32) -> u32 {
    if !bx.is_finite() || !by.is_finite() || !bz.is_finite() || !intensity.is_finite() || intensity <= 0.0 {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_blast_cover(id, [bx, by, bz], intensity) as u32)
}

/// Attempts to latch hand bone `hand_bone` (`ForearmL = 4` or `ForearmR = 6`) of ragdoll `id` onto world `(ax, ay, az)`.
/// Returns `1` if latched.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_try_grab(id: u32, hand_bone: u32, ax: f32, ay: f32, az: f32) -> u32 {
    let Some(hand) = ragdoll::BoneId::from_index(hand_bone as usize) else {
        return 0;
    };
    if !ax.is_finite() || !ay.is_finite() || !az.is_finite() {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_try_grab(id, hand, [ax, ay, az]) as u32)
}

/// Releases a latched hand anchor (`ForearmL = 4` or `ForearmR = 6`) on ragdoll `id`. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_release_grab(id: u32, hand_bone: u32) -> u32 {
    let Some(hand) = ragdoll::BoneId::from_index(hand_bone as usize) else {
        return 0;
    };
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_release_grab(id, hand) as u32)
}

/// Initiates procedural prone/supine `GetUp` stand-up recovery on ragdoll `id`. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_stand_up(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else { return 0 };
        let Some(active) = b.ragdolls.iter_mut().find(|r| r.id == id) else { return 0 };
        active.ragdoll.begin_get_up();
        active.ragdoll.reflex_state.active = ragdoll::SurvivalReflex::StandingUp;
        1
    })
}

/// Returns the currently active `SurvivalReflex` discriminant for ragdoll `id`
/// (`0` = None, `1` = StumbleRecovery, `2` = BlastCover, `3` = GrabCling, `4` = StandingUp).
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_active_reflex(id: u32) -> u32 {
    INSTANCE.with_borrow(|i| {
        i.bodies
            .as_ref()
            .and_then(|b| b.ragdolls.iter().find(|r| r.id == id))
            .map_or(0, |r| r.ragdoll.active_reflex() as u32)
    })
}

/// Writes world-space `[x, y, z]` of hand bone `hand_bone`'s distal tip on ragdoll `id` and returns its 3-float pointer.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_hand_tip(id: u32, hand_bone: u32) -> *const f32 {
    let tip = ragdoll::BoneId::from_index(hand_bone as usize)
        .and_then(|hand| {
            INSTANCE.with_borrow(|i| {
                let b = i.bodies.as_ref()?;
                let r = b.ragdolls.iter().find(|r| r.id == id)?;
                Some(b.origin.told(r.ragdoll.hand_tip_world(hand)))
            })
        })
        .unwrap_or([0.0; 3]);
    PILLARS_BUF.with_borrow_mut(|p| {
        p.hand_tip = tip;
        p.hand_tip.as_ptr()
    })
}

// ── Lane 5A: Smoke/steam/luminance-aware perception & live-rubble EQS cover ──

/// Clears all transient smoke/steam optical-extinction volumes used by `perception_sample_sight`.
#[unsafe(no_mangle)]
pub extern "C" fn perception_media_clear() {
    PILLARS_BUF.with_borrow_mut(|p| p.perception_media.clear());
}

/// Registers a spherical smoke/steam extinction volume at world `(x, y, z)` with `radius` (cells) and optical depth
/// per cell `smoke_density` / `steam_density`. Returns the current volume count (`0..=128`).
#[unsafe(no_mangle)]
pub extern "C" fn perception_media_add(
    x: f32,
    y: f32,
    z: f32,
    radius: f32,
    smoke_density: f32,
    steam_density: f32,
) -> usize {
    if ![x, y, z, radius, smoke_density, steam_density].iter().all(|v| v.is_finite()) || radius <= 0.0 {
        return PILLARS_BUF.with_borrow(|p| p.perception_media.len());
    }
    PILLARS_BUF.with_borrow_mut(|p| {
        if p.perception_media.len() < MAX_PERCEPTION_MEDIA {
            p.perception_media.push(PerceptionMediaVolume {
                pos: [x, y, z],
                radius: radius.min(256.0),
                smoke: smoke_density.max(0.0),
                steam: steam_density.max(0.0),
            });
        }
        p.perception_media.len()
    })
}

/// Samples visibility (`0..=1`) and optional glass reflection glimpse from `(ax, ay, az)` to `(bx, by, bz)`
/// weighted by target `luminance` (`0..=1`), active fire smoke plumes, and registered smoke/steam media volumes.
/// Writes `[visibility, has_glimpse, gx, gy, gz]` to `perception_sight_sample_ptr()` and returns `visibility`.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn perception_sample_sight(
    ax: f32,
    ay: f32,
    az: f32,
    bx: f32,
    by: f32,
    bz: f32,
    luminance: f32,
) -> f32 {
    if ![ax, ay, az, bx, by, bz, luminance].iter().all(|v| v.is_finite()) {
        PILLARS_BUF.with_borrow_mut(|p| p.sight_sample = [0.0; SIGHT_SAMPLE_FLOATS]);
        return 0.0;
    }
    let sample = INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        let plumes = b.fire.thermal_plumes();
        PILLARS_BUF.with_borrow(|p| {
            let media = &p.perception_media;
            perception::sample_sight(&mut b.ground, [ax, ay, az], [bx, by, bz], luminance, |[cx, cy, cz]| {
                let wx = cx as f32 + 0.5;
                let wy = cy as f32 + 0.5;
                let wz = cz as f32 + 0.5;
                let mut smoke = 0.0f32;
                let mut steam = 0.0f32;
                for pl in &plumes {
                    let dy = wy - pl.origin[1];
                    if dy >= 0.0 && dy <= pl.height {
                        let dx = wx - pl.origin[0];
                        let dz = wz - pl.origin[2];
                        let r = pl.radius * (1.0 + 0.35 * (dy / pl.height.max(1.0)));
                        let d2 = dx * dx + dz * dz;
                        if d2 < r * r {
                            let falloff = 1.0 - (d2 / (r * r));
                            smoke += 0.14 * falloff;
                        }
                    }
                }
                for m in media {
                    let dx = wx - m.pos[0];
                    let dy = wy - m.pos[1];
                    let dz = wz - m.pos[2];
                    let r2 = m.radius * m.radius;
                    let d2 = dx * dx + dy * dy + dz * dz;
                    if d2 < r2 {
                        let falloff = 1.0 - (d2 / r2);
                        smoke += m.smoke * falloff;
                        steam += m.steam * falloff;
                    }
                }
                [smoke, steam]
            })
        })
    });
    PILLARS_BUF.with_borrow_mut(|p| {
        let (has_glimpse, gx, gy, gz) = match sample.glimpse {
            Some([x, y, z]) => (1.0, x as f32, y as f32, z as f32),
            None => (0.0, 0.0, 0.0, 0.0),
        };
        p.sight_sample = [sample.visibility, has_glimpse, gx, gy, gz];
    });
    sample.visibility
}

/// Pointer to `[visibility, has_glimpse, gx, gy, gz]` (`5` floats) from the last `perception_sample_sight`.
#[unsafe(no_mangle)]
pub extern "C" fn perception_sight_sample_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.sight_sample.as_ptr())
}

/// Adapter combining static `Ground`, dynamic/landed `Body` rubble voxels, active fire, and electrified water
/// so `eqs::query_cover` evaluates live dynamic cover and avoids hazardous footing (#601).
pub(crate) struct LiveBodiesWorld<'a> {
    bodies: &'a mut bodies::Bodies,
    nearby_bodies: Vec<usize>,
    nearby_flames: Vec<[i32; 3]>,
}

impl<'a> LiveBodiesWorld<'a> {
    pub(crate) fn new(bodies: &'a mut bodies::Bodies, center: [f32; 3], radius: f32) -> Self {
        let reach = radius.clamp(8.0, 512.0) + 32.0;
        let c_local = bodies.origin.heard(center);
        let mut nearby_bodies = Vec::new();
        for (idx, body) in bodies.list.iter().enumerate() {
            if body.count == 0 || body.live.as_ref().is_some_and(|l| l.ghost || l.figure) {
                continue;
            }
            let dx = body.pos[0] - c_local[0];
            let dy = body.pos[1] - c_local[1];
            let dz = body.pos[2] - c_local[2];
            let max_d = reach + body.radius + 4.0;
            if dx * dx + dy * dy + dz * dz <= max_d * max_d {
                nearby_bodies.push(idx);
            }
        }
        let mut nearby_flames = Vec::new();
        let rx = reach as i32;
        let cx = center[0].floor() as i32;
        let cy = center[1].floor() as i32;
        let cz = center[2].floor() as i32;
        for &fc in bodies.fire.alight.keys() {
            if (fc[0] - cx).abs() <= rx && (fc[1] - cy).abs() <= 96 && (fc[2] - cz).abs() <= rx {
                nearby_flames.push(fc);
            }
        }
        Self { bodies, nearby_bodies, nearby_flames }
    }
}

impl nav::heightfield::VoxelSource for LiveBodiesWorld<'_> {
    #[inline]
    fn kind(&mut self, x: i32, y: i32, z: i32) -> tree::Kind {
        self.bodies.ground.kind(x, y, z)
    }

    fn tile_region(&mut self, tx: i32, tz: i32, y_lo: i32, y_hi: i32) -> Option<support::Region> {
        nav::heightfield::VoxelSource::tile_region(&mut self.bodies.ground, tx, tz, y_lo, y_hi)
    }

    fn tile_region_slab_into(
        &mut self,
        tx: i32,
        tz: i32,
        y0: i32,
        y1: i32,
        low: [i32; 3],
        size: [usize; 3],
        region: &mut Option<support::Region>,
        buf: &mut Vec<tree::Kind>,
    ) -> bool {
        nav::heightfield::VoxelSource::tile_region_slab_into(
            &mut self.bodies.ground, tx, tz, y0, y1, low, size, region, buf,
        )
    }

    fn tile_edited(&mut self, tx: i32, tz: i32) -> bool {
        nav::heightfield::VoxelSource::tile_edited(&mut self.bodies.ground, tx, tz)
    }

    fn fast_bay_spans(
        &mut self,
        tx: i32,
        tz: i32,
        y_lo: i32,
        y_hi: i32,
        min_foot: i32,
    ) -> Option<(Vec<nav::heightfield::NavSpan>, [u8; nav::heightfield::TILE_COL_COUNT])> {
        nav::heightfield::VoxelSource::fast_bay_spans(&mut self.bodies.ground, tx, tz, y_lo, y_hi, min_foot)
    }

    fn tile_y_bounds(&mut self, tx: i32, tz: i32, edit_y: Option<(i32, i32)>) -> (i32, i32) {
        nav::heightfield::VoxelSource::tile_y_bounds(&mut self.bodies.ground, tx, tz, edit_y)
    }

    fn min_foot_y(&self) -> i32 {
        nav::heightfield::VoxelSource::min_foot_y(&self.bodies.ground)
    }
}

impl perception::VoxelQuery for LiveBodiesWorld<'_> {
    #[inline]
    fn is_solid_fast(&mut self, x: i32, y: i32, z: i32) -> bool {
        self.bodies.ground.solid(x, y, z)
    }

    #[inline]
    fn voxel_kind(&mut self, x: i32, y: i32, z: i32) -> tree::Kind {
        self.bodies.ground.kind(x, y, z)
    }

    fn landed_kind(&mut self, cell: [i32; 3]) -> tree::Kind {
        if self.nearby_bodies.is_empty() {
            return 0;
        }
        let p = self.bodies.origin.heard([cell[0] as f32 + 0.5, cell[1] as f32 + 0.5, cell[2] as f32 + 0.5]);
        for &idx in &self.nearby_bodies {
            let Some(b) = self.bodies.list.get(idx) else { continue };
            let rel = [p[0] - b.pos[0], p[1] - b.pos[1], p[2] - b.pos[2]];
            let r = b.radius + 1.0;
            if rel[0] * rel[0] + rel[1] * rel[1] + rel[2] * rel[2] > r * r {
                continue;
            }
            let local = joints::quat_inv_rotate(b.rot, rel);
            let lx = (local[0] + b.com[0]).floor() as i32;
            let ly = (local[1] + b.com[1]).floor() as i32;
            let lz = (local[2] + b.com[2]).floor() as i32;
            if lx >= 0 && ly >= 0 && lz >= 0 {
                let (ux, uy, uz) = (lx as usize, ly as usize, lz as usize);
                if ux < b.size[0] && uy < b.size[1] && uz < b.size[2] {
                    let k = b.cells[ux + b.size[0] * (uz + b.size[2] * uy)];
                    if k != 0 {
                        return k;
                    }
                }
            }
        }
        0
    }

    fn hazardous_footing(&mut self, feet: [i32; 3]) -> bool {
        if self.bodies.water.electricity_at(
            feet[0] as f32 + 0.5,
            feet[1] as f32 + 0.5,
            feet[2] as f32 + 0.5,
            self.bodies.sea_level,
        ) > 0.15
        {
            return true;
        }
        for &fc in &self.nearby_flames {
            let dx = fc[0] - feet[0];
            let dy = fc[1] - feet[1];
            let dz = fc[2] - feet[2];
            if dx * dx + dz * dz <= 9 && (-4..=12).contains(&dy) {
                return true;
            }
        }
        false
    }

    #[inline]
    fn as_ground_mut(&mut self) -> Option<&mut bodies::Ground> {
        Some(&mut self.bodies.ground)
    }
}

/// Finds up to 32 scored cover positions within `radius` cells of `(ox, oy, oz)` occluded from threat `(tx, ty, tz)`,
/// accounting for live landed dynamic rubble/bodies as cover and avoiding fire/electrified-water hazards.
/// Writes `[x, y, z, score]` entries to `eqs_results_ptr()` and returns the result count.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn eqs_find_cover_live(
    ox: f32,
    oy: f32,
    oz: f32,
    tx: f32,
    ty: f32,
    tz: f32,
    radius: f32,
) -> usize {
    if ![ox, oy, oz, tx, ty, tz, radius].iter().all(|v| v.is_finite()) || radius <= 0.0 {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
        i.nav.sync_edits(&bodies.ground);
        let mut live = LiveBodiesWorld::new(bodies, [ox, oy, oz], radius);
        eqs::query_cover(&mut i.nav.cache, &mut live, ox, oy, oz, tx, ty, tz, radius)
    })
}

//! Surface friction classes, surveyed road contact sampling, wetness/hydroplaning, and foot rays (#307, #1497).
use super::super::*;

/// Coarse surface friction class derived from the live ground voxel material under a wheel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SurfaceClass {
    /// Paved asphalt road / steel bridge deck (`base = 1.0`).
    Asphalt,
    /// Concrete/masonry sidewalk, curb, or stone (`base = 0.92`).
    Curb,
    /// Unpaved off-road grass, earth, sand, or leaves (`base = 0.64`).
    Offroad,
    /// Shallow water (`base = 0.55`).
    Water,
}

/// Maps a voxel material id (`kinds.rs`) to its coarse `SurfaceClass`.
#[inline]
pub(crate) fn surface_class(mat: u8) -> SurfaceClass {
    match mat {
        GRASS | EARTH | SAND | LEAVES => SurfaceClass::Offroad,
        WATER => SurfaceClass::Water,
        CONCRETE | BRICK | ROCK | PLASTER | ROOFING | WOOD => SurfaceClass::Curb,
        _ => SurfaceClass::Asphalt,
    }
}

/// Dry base peak-grip multiplier for a ground cell's material:
/// - `1.00` paved/built asphalt, concrete, bridges, and rooftops (`surfaces.md`)
/// - `0.64` off-road grass/earth/sand/leaves
/// - `0.55` shallow water cells
#[inline]
pub(crate) fn material_base_grip(mat: u8) -> f32 {
    match surface_class(mat) {
        SurfaceClass::Asphalt | SurfaceClass::Curb => 1.0,
        SurfaceClass::Offroad => 0.64,
        SurfaceClass::Water => 0.55,
    }
}

/// Peak-to-sliding friction ratio `mu_slide / mu_peak` for the Brush/Pacejka breakaway plateau
/// (Wong dry asphalt peak/slide ≈ 1.16 -> `0.86`, lower on wet road, wet paint, curb, and off-road).
#[inline]
pub(crate) fn surface_slide_ratio(class: SurfaceClass, wet: f32, paint_factor: f32) -> f32 {
    let dry = match class {
        SurfaceClass::Asphalt => 0.86,
        SurfaceClass::Curb => 0.83,
        SurfaceClass::Offroad => 0.80,
        SurfaceClass::Water => 0.72,
    };
    let w = wet.clamp(0.0, 1.0);
    let p = paint_factor.clamp(0.0, 1.0);
    (dry * (1.0 - 0.09 * w - 0.08 * w * p)).clamp(0.62, 0.95)
}

/// Extra rolling resistance coefficient (N/N) above paved asphalt `ROLL_RESIST` (0.01) for rough/soft surfaces.
#[inline]
pub(crate) fn surface_extra_rr(class: SurfaceClass) -> f32 {
    match class {
        SurfaceClass::Asphalt => 0.0,
        SurfaceClass::Curb => 0.004,
        SurfaceClass::Offroad => 0.025,
        SurfaceClass::Water => 0.035,
    }
}

/// Live cell kind at a grounded foot's hit cell, honoring all world edits (craters, placed patches) without
/// allocating 512 KB `Ground::kept` sectors on edited or unedited Bay and procedural town columns (#307).
#[inline]
pub(crate) fn surface_kind_at(ground: &mut Ground, cell: [i32; 3]) -> Kind {
    ground.live_kind_no_alloc(cell[0], cell[1], cell[2])
}

/// The same of a cell of a wall. The town's houses are known only sector by sector, and `live_kind_no_alloc` takes
/// what of them nobody has edited for concrete, so there the sector is made, once, as a blow makes it.
pub(crate) fn wall_kind_at(ground: &mut Ground, cell: [i32; 3]) -> Kind {
    let [x, y, z] = cell;
    if !crate::bay::on() && !ground.box_hits_col(x, z, y, y) && y > crate::city::ground(x, z) {
        return ground.kind(x, y, z);
    }
    surface_kind_at(ground, cell)
}

pub(crate) fn road_contact(
    ground: &mut Ground,
    cell: [i32; 3],
    fx: f32,
    fz: f32,
    travel: [f32; 2],
) -> crate::bay::road::Contact {
    crate::bay::road::contact(cell, fx, fz, travel, |x, z| {
        let Some(y) = crate::bay::road::original(x, z) else {
            return false;
        };
        let k = surface_kind_at(ground, [x, y, z]);
        material(k) == ASPHALT && !rubble(k) && !ground.solid_no_alloc(x, y + 1, z)
    })
}

/// Speed-dependent wet grip multiplier: combines low-speed wet-film reduction (Bosch) with quadratic
/// hydroplaning grip loss approaching/above ~100 km/h (278 cells/s, NASA Horne / Michelin). Applied
/// consistently to both live ground materials and explicit `surface_grip` overrides.
#[inline]
pub(crate) fn wet_surface_factor(base: f32, wet: f32, speed: f32) -> f32 {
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

#[inline]
pub(crate) fn qmul(a: Q, b: Q) -> Q {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

/// A turn of `angle` about one of the axes.
#[inline]
pub(crate) fn about(axis: usize, angle: f32) -> Q {
    let mut q = [0.0, 0.0, 0.0, (angle * 0.5).cos()];
    q[axis] = (angle * 0.5).sin();
    q
}

/// A push at a point of a body (`r` from its middle of mass): `j` is weight times a change of speed.
#[inline]
pub(crate) fn kick(b: &mut Body, r: V, j: V) {
    b.vel = add(b.vel, scale(j, b.inv_mass));
    b.spin = add(b.spin, b.turn_resist(cross(r, j)));
}

fn ray_hit_with(ground: &mut Ground, o: Origin, p: V, way: V, reach: f32, use_predicted: bool) -> Option<(f32, [i32; 3])> {
    let steps = (reach * 4.0).ceil() as i32;
    for k in 0..=steps {
        let s = (k as f32 * 0.25).min(reach);
        let q = add(p, scale(way, s));
        let cell = o.cell(q);
        let hit = if use_predicted {
            ground.stops(cell[0], cell[1], cell[2])
        } else {
            ground.stops_unpredicted(cell[0], cell[1], cell[2])
        };
        if hit {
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

/// How far along a line from `p` the standing world begins, within `reach`, and which world cell was hit.
pub(crate) fn ray_hit(ground: &mut Ground, o: Origin, p: V, way: V, reach: f32) -> Option<(f32, [i32; 3])> {
    ray_hit_with(ground, o, p, way, reach, true)
}

/// How far along a line from `p` the standing world begins, within `reach`: none if it does not.
pub(in crate::bodies) fn ray(ground: &mut Ground, o: Origin, p: V, way: V, reach: f32) -> Option<f32> {
    ray_hit(ground, o, p, way, reach).map(|(d, _)| d)
}

/// Unpredicted variant of [`ray`] used by `asleep_unsupported` so speculative in-flight blast
/// openings do not falsely flag sleepers before authoritative wakeups (#2855).
pub(in crate::bodies) fn ray_unpredicted(ground: &mut Ground, o: Origin, p: V, way: V, reach: f32) -> Option<f32> {
    ray_hit_with(ground, o, p, way, reach, false).map(|(d, _)| d)
}

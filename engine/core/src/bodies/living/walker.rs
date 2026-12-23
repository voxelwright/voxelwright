//! Walker (people, bipedal figures, frogs) and WallClinger (custom gravity frame / wall-walking) archetypes (#1497).
use super::super::*;
use super::flyer::{FlyerState, step_flight_lift, step_upright_attitude};
use super::surface::{kick, qmul, ray, ray_hit, road_contact, surface_kind_at};
use super::{DAMP, FRONTS, HOLD, Live, MAX_FEET, SAG, WADE};

/// Seconds a living figure's torso and head may remain inside solid `stops` voxels before
/// emergency unstick relocates it out of the solid (#1705). Long enough for `way_back`/`way_deep`
/// to resolve shallow wall bumps naturally, and well under the flight recorder's 0.6 s `inside_solid` threshold.
const FIGURE_BURIED_UNSTICK_S: f32 = 0.15;

/// 16 unit-length horizontal escape directions (cardinals first, then 45° diagonals, then 22.5° octants).
const ESCAPE_DIRS: [[f32; 2]; 16] = [
    [0.0, -1.0], [0.0, 1.0], [1.0, 0.0], [-1.0, 0.0],
    [0.70710677, -0.70710677], [-0.70710677, -0.70710677],
    [0.70710677, 0.70710677], [-0.70710677, 0.70710677],
    [0.38268343, -0.9238795], [-0.38268343, -0.9238795],
    [0.9238795, -0.38268343], [-0.9238795, -0.38268343],
    [0.9238795, 0.38268343], [-0.9238795, 0.38268343],
    [0.38268343, 0.9238795], [-0.38268343, 0.9238795],
];

/// Returns true if the figure's chest and head center cells are both inside solid `stops` voxels
/// (matching the flight recorder's `inside_solid` check).
#[inline]
pub(super) fn figure_core_buried(ground: &mut Ground, low: [i32; 3], size: [usize; 3]) -> bool {
    let (Some(cx), Some(cz), Some(chest_y), Some(head_y)) = (
        low[0].checked_add((size[0] / 2) as i32),
        low[2].checked_add((size[2] / 2) as i32),
        low[1].checked_add((size[1] / 2) as i32),
        low[1].checked_add(size[1].saturating_sub(2).max(1) as i32),
    ) else {
        return false;
    };
    ground.stops(cx, chest_y, cz) && ground.stops(cx, head_y, cz)
}

/// Returns true when the figure's body box `[low..low+size)` has no solid `stops` cells.
#[inline]
pub(super) fn figure_box_clear(ground: &mut Ground, low: [i32; 3], size: [usize; 3]) -> bool {
    let (sx, sy, sz) = (size[0] as i32, size[1] as i32, size[2] as i32);
    let (Some(hi_x), Some(hi_y), Some(hi_z)) = (
        low[0].checked_add(sx),
        low[1].checked_add(sy),
        low[2].checked_add(sz),
    ) else {
        return false;
    };
    let cx = low[0] + sx / 2;
    let cz = low[2] + sz / 2;
    // Fast center-column reject before scanning the full box.
    if ground.stops(cx, low[1] + sy / 2, cz)
        || ground.stops(cx, low[1] + (sy - 2).max(0), cz)
        || ground.stops(cx, low[1] + 1.min(sy - 1), cz)
    {
        return false;
    }
    for y in low[1]..hi_y {
        for z in low[2]..hi_z {
            for x in low[0]..hi_x {
                if ground.stops(x, y, z) {
                    return false;
                }
            }
        }
    }
    true
}

/// Returns true when the column at the figure's center has loaded terrain (rejects unloaded Bay `BED = -30`).
#[inline]
fn figure_column_loaded(low: [i32; 3], size: [usize; 3]) -> bool {
    let (Some(cx), Some(cz)) = (
        low[0].checked_add((size[0] / 2) as i32),
        low[2].checked_add((size[2] / 2) as i32),
    ) else {
        return false;
    };
    crate::city::ground(cx, cz) > -25
}

/// Returns true when a clear figure box at `low` has solid non-water ground within leg reach beneath it.
#[inline]
fn figure_has_floor(ground: &mut Ground, low: [i32; 3], size: [usize; 3]) -> bool {
    let (Some(cx), Some(cz)) = (
        low[0].checked_add((size[0] / 2) as i32),
        low[2].checked_add((size[2] / 2) as i32),
    ) else {
        return false;
    };
    for dy in 1..=8 {
        let Some(y) = low[1].checked_sub(dy) else { break };
        if ground.stops(cx, y, cz) {
            return true;
        }
    }
    false
}

/// Finds the nearest clear world-cell `low` corner for an embedded figure (#1705):
/// 1. Small local lift (stepping out of a kerb/floor lip),
/// 2. Expanding horizontal rings up to 11.2 m (with dense inner rings so narrow doorways are never skipped),
/// 3. Straight upward search up to 26 m onto a roof (when buried deep inside a wide building),
/// 4. Nearest clear air pocket over loaded terrain (never over unloaded Bay `BED`).
pub(super) fn find_clear_figure_low(ground: &mut Ground, low: [i32; 3], size: [usize; 3]) -> Option<[i32; 3]> {
    for dy in [1, 2, 3, 4, 6, 8] {
        let Some(ny) = low[1].checked_add(dy) else { continue };
        let cand = [low[0], ny, low[2]];
        if figure_box_clear(ground, cand, size) && figure_has_floor(ground, cand, size) {
            return Some(cand);
        }
    }
    let mut air_fallback: Option<[i32; 3]> = None;
    for radius in [2.0f32, 4.0, 7.0, 11.0, 16.0, 22.0, 30.0, 40.0, 52.0, 65.0, 80.0, 96.0, 112.0] {
        for &[dx_u, dz_u] in &ESCAPE_DIRS {
            let dx = (dx_u * radius).round() as i32;
            let dz = (dz_u * radius).round() as i32;
            for dy in [0, 3, -3, 6, -6, 10, -10, 15, -15] {
                let (Some(nx), Some(ny), Some(nz)) = (
                    low[0].checked_add(dx),
                    low[1].checked_add(dy),
                    low[2].checked_add(dz),
                ) else {
                    continue;
                };
                let cand = [nx, ny, nz];
                if !figure_box_clear(ground, cand, size) {
                    continue;
                }
                if figure_has_floor(ground, cand, size) {
                    return Some(cand);
                }
                if air_fallback.is_none() && figure_column_loaded(cand, size) {
                    air_fallback = Some(cand);
                }
            }
        }
    }
    // Deep inside a wide solid structure: climb straight up to the first open roof surface.
    let (Some(cx), Some(cz), Some(mid_y)) = (
        low[0].checked_add((size[0] / 2) as i32),
        low[2].checked_add((size[2] / 2) as i32),
        low[1].checked_add((size[1] / 2) as i32),
    ) else {
        return air_fallback;
    };
    let mut was_solid = ground.stops(cx, mid_y, cz);
    for dy in 1..=260 {
        let Some(y) = low[1].checked_add(dy) else { break };
        let solid = ground.stops(cx, y, cz);
        if was_solid && !solid {
            if let Some(ry) = y.checked_add(2) {
                let cand = [low[0], ry, low[2]];
                if figure_box_clear(ground, cand, size) {
                    return Some(cand);
                }
            }
        }
        was_solid = solid;
    }
    air_fallback
}

/// State unique to grounded walkers and hoppers (people, creatures, frogs), plus optional flight capability.
#[derive(Clone, Copy, Debug, Default)]
pub struct WalkerState {
    /// Max wall height climbed when walking into a wall (cells); `0` for steps/kerbs only.
    pub climb: f32,
    /// Height where the current wall-climb started (`None` when grounded or not climbing).
    pub(super) climbing: Option<f32>,
    /// Remaining seconds of knockback reel during which legs yield to a blow.
    pub(super) reel: f32,
    /// Seconds the figure's chest and head have both been inside solid `stops` voxels (#1705).
    pub(super) buried: f32,
    /// Last known clear, grounded world-cell `low` corner for fast embedded recovery (#1705).
    pub(super) last_safe: Option<[i32; 3]>,
    /// Optional flight/hover propulsion (e.g. a walking figure whose motor also has `lift > 0`).
    pub flight: Option<FlyerState>,
}

impl WalkerState {
    /// Clears embedded-recovery state when the figure is explicitly teleported/placed elsewhere (#1705).
    pub(in crate::bodies) fn reset_on_place(&mut self) {
        self.buried = 0.0;
        self.last_safe = None;
    }
}

/// State unique to gravity-reorienting walkers (`Bodies::down` with custom down vector or `cling`).
#[derive(Clone, Copy, Debug, Default)]
pub struct WallClingerState {
    /// Underlying walker state (climbing, reel, optional flight).
    pub walker: WalkerState,
    /// Base orientation quaternion from local upright (+Y) to world frame (`None` = world down).
    pub base: Option<Q>,
    /// Current orientation quaternion (rotates as the clinger wraps onto walls and over edges).
    pub frame: Option<Q>,
    /// Whether this walker clings onto walls ahead and wraps over edges.
    pub cling: bool,
    /// Queued quarter-turn direction: `+1` onto a wall ahead, `-1` over an edge, `0` none.
    pub(super) turning: i8,
    /// Seconds spent with no floor under its feet.
    pub(super) lost: f32,
    /// Seconds since the floor rotated during which upward push is capped so legs do not bounce off.
    pub(super) fresh: f32,
}

/// Core walker motor step, executed either in the world frame (`frame == None`) or in a `WallClinger`'s
/// rotated down-frame (`frame == Some(q)`).
#[allow(clippy::too_many_arguments)]
fn step_walker_inner(
    live: &mut Live,
    wk: &mut WalkerState,
    clinger: Option<&mut WallClingerState>,
    b: &mut Body,
    ground: &mut Ground,
    o: Origin,
    rain_intensity: f32,
    h: f32,
    frame: Option<Q>,
) {
    let w = |v: V| frame.map_or(v, |q| turn(q, v));
    live.heard += h;
    let told = live.heard < HOLD;
    let (go, turning, raw_rise) = if told { (live.go, live.turn, live.rise) } else { (0.0, 0.0, 0.0) };
    let side = if told { live.side } else { 0.0 };
    let rise = if wk.flight.is_some_and(|fl| fl.hover > 0.0 && fl.lift == 0.0) {
        0.0
    } else {
        raw_rise
    };

    let legs = live.steer == 0.0 && live.upright > 0.0 && !live.feet.is_empty();
    let is_figure = live.figure && !live.ghost;
    let buried_now = if is_figure {
        let chest_cell = o.cell(b.pos);
        let head_off = (b.size[1] as f32 - b.com[1] - 2.0).max(1.0);
        let head_cell = o.cell(add(b.pos, w([0.0, head_off, 0.0])));
        ground.stops(chest_cell[0], chest_cell[1], chest_cell[2])
            && ground.stops(head_cell[0], head_cell[1], head_cell[2])
    } else {
        false
    };
    if is_figure {
        if buried_now {
            wk.buried += h;
            if wk.buried >= FIGURE_BURIED_UNSTICK_S {
                let cur_low = o.cell(sub(b.pos, b.com));
                let target = wk
                    .last_safe
                    .filter(|&safe| {
                        safe[0].abs_diff(cur_low[0]) <= 120
                            && safe[1].abs_diff(cur_low[1]) <= 120
                            && safe[2].abs_diff(cur_low[2]) <= 120
                            && figure_box_clear(ground, safe, b.size)
                            && figure_has_floor(ground, safe, b.size)
                    })
                    .or_else(|| find_clear_figure_low(ground, cur_low, b.size));
                wk.buried = 0.0;
                if let Some(clear_low) = target {
                    b.prev_pose = None;
                    b.pos = add(o.corner(clear_low), b.com);
                    b.vel = [0.0; 3];
                    b.spin = [0.0; 3];
                    b.still = 0.0;
                    if frame.is_none() {
                        b.rot = [0.0, 0.0, 0.0, 1.0];
                    }
                    for foot in &mut live.feet {
                        foot.pressed = 0.0;
                    }
                    wk.last_safe = Some(clear_low);
                    return;
                }
            }
        } else {
            wk.buried = 0.0;
            if frame.is_none() && live.on > 0 {
                let cur_low = o.cell(sub(b.pos, b.com));
                let moved_enough = wk.last_safe.is_none_or(|prev| {
                    (cur_low[0] - prev[0]).abs() >= 2
                        || (cur_low[1] - prev[1]).abs() >= 2
                        || (cur_low[2] - prev[2]).abs() >= 2
                });
                if moved_enough && figure_box_clear(ground, cur_low, b.size) {
                    wk.last_safe = Some(cur_low);
                }
            }
        }
    }
    let stride = {
        let (ahead, right) = (
            [live.heading.cos(), 0.0, live.heading.sin()],
            [-live.heading.sin(), 0.0, live.heading.cos()],
        );
        let want = add(scale(ahead, go), scale(right, side));
        let long = dot(want, want).sqrt().max(1.0);
        // Waded through a bush at half the pace with the whole body in it (`brush == 2`), a third slower knee deep.
        scale(want, live.top / long / (1.0 + live.brush * WADE))
    };
    let mass = 1.0 / b.inv_mass;
    let up = [0.0, 1.0, 0.0];
    let front = turn(b.rot, FRONTS[live.front as usize]);
    let flat = if front[0] * front[0] + front[2] * front[2] > 1e-3 {
        unit([front[0], 0.0, front[2]])
    } else {
        [live.heading.cos(), 0.0, live.heading.sin()]
    };
    let n = live.feet.len().max(1) as f32;
    let down = if legs { [0.0, -1.0, 0.0] } else { turn(b.rot, [0.0, -1.0, 0.0]) };
    let wet = if rain_intensity.is_finite() { rain_intensity.clamp(0.0, 1.0) } else { 0.0 };

    live.on = 0;
    let mut pushes = [([0.0f32; 3], [0.0f32; 3]); MAX_FEET * 2];
    let mut n_pushes = 0usize;
    let bay_on = crate::bay::on();
    let surveyed = bay_on && legs && frame.is_none();
    let surf_gen = ((ground.edit_gen & 0x7FFF_FFFF) << 33)
        | (u64::from(if bay_on { crate::bay::pack_gen() } else { 0 }) << 1)
        | u64::from(bay_on);

    for foot in &mut live.feet {
        let local_r = sub(foot.at, b.com);
        let r = turn(b.rot, local_r);
        let start = add(b.pos, w(r));
        let refine = surveyed && down[1] < -0.7;
        let cast = ray_hit(ground, o, start, w(down), foot.reach + if refine { 1.0 } else { 0.0 });
        let (mut fx, mut fz) = (0.0, 0.0);
        let mut surface = None;
        let hit = cast.and_then(|(mut far, cell)| {
            if refine && (cell != foot.surf_cell || surf_gen != foot.surf_gen) {
                let kind = surface_kind_at(ground, cell);
                let mat = material(kind);
                foot.surf_cell = cell;
                foot.surf_gen = surf_gen;
                foot.rubble = rubble(kind);
                foot.laid = (!foot.rubble).then_some(mat);
                foot.sheltered = None;
            }
            if refine
                && let Some(laid) = foot.laid
                && far > 0.0
                && !ground.solid_no_alloc(cell[0], cell[1] + 1, cell[2])
            {
                let q = sub(add(start, scale(down, far)), o.corner(cell));
                (fx, fz) = (q[0], q[2]);
                surface = crate::bay::road::profile_on(laid, cell, fx, fz);
                if let Some((y, _)) = surface {
                    far = ((start[1] - y) / -down[1]).max(0.0);
                }
            }
            (far <= foot.reach).then_some((far, cell))
        });
        // The top of a car, where that is over the ground (decks.rs). It goes, and whoever stands on it goes with it.
        let deck = foot.deck.take().filter(|d| frame.is_none() && hit.is_none_or(|(far, _)| d.far < far));
        foot.deck = deck;
        let under = deck.map_or([0.0; 3], |d| d.vel);
        if deck.is_some() {
            surface = None;
        }
        let Some((far, hit_cell)) = deck.map(|d| (d.far, [0; 3])).or(hit) else {
            foot.pressed += (0.0 - foot.pressed) * (h * 30.0).min(1.0);
            foot.road = f32::NAN;
            foot.surf = 1.0;
            continue;
        };
        // While a living figure is buried inside solid voxels, suppress foot spring/drive forces
        // so it cannot walk horizontally deeper into solid walls before unstick runs (#1705).
        if buried_now {
            foot.pressed = 0.0;
            continue;
        }
        live.on += 1;
        let contact = if surface.is_some() {
            let v = b.speed_at(r);
            road_contact(ground, hit_cell, fx, fz, [v[0] * h, v[2] * h])
        } else {
            crate::bay::road::Contact::default()
        };
        let foot_wet = if surface.is_some() && wet > 0.0 {
            let covered = foot.sheltered.get_or_insert_with(|| {
                let [x, y, z] = hit_cell;
                ground.under(x, y + 320, z, 317) != i32::MIN
            });
            if *covered { 0.0 } else { wet }
        } else {
            wet
        };
        let relief = contact.lift();
        // What goes on legs takes a step up over a thirtieth of a second, not at once.
        foot.pressed += (foot.reach - far + relief - foot.pressed) * (h * 30.0).min(1.0);
        let weight = mass * G * live.fall.max(0.05);
        let spring = weight / (n * SAG * foot.reach);
        let damp = 2.0 * DAMP * (spring * mass / n).sqrt();
        let v_up = dot(sub(b.speed_at(r), under), up);
        let press = (spring * foot.pressed - damp * v_up).clamp(0.0, weight * 4.0 / n);
        if n_pushes < pushes.len() {
            pushes[n_pushes] = (r, scale(up, press * h));
            n_pushes += 1;
        }
        let foot_at = add(r, scale(down, far));
        let h_cg = dot(foot_at, down);
        if legs && wk.reel > 0.0 {
            continue;
        }
        if legs {
            // At the height of its middle: a person who stops does not pitch over their own feet.
            let at = sub(foot_at, scale(down, h_cg));
            let v = sub(b.speed_at(at), under);
            let vh = [v[0], 0.0, v[2]];
            let v_mag = (vh[0] * vh[0] + vh[2] * vh[2]).sqrt();
            let s_mag = (stride[0] * stride[0] + stride[2] * stride[2]).sqrt();
            let more = [stride[0] - vh[0], 0.0, stride[2] - vh[2]];
            let long = dot(more, more).sqrt();
            // On-foot horizontal friction and counter-strafe braking (#863):
            // - Coasting: `0.62 * power` (~240 ms full stop).
            // - Opposing strafe: ramps smoothly up to `1.65 * power` (~91 ms stop).
            // - Normal drive: `1.0 * power`.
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
            let shoe = 1.0 - (1.0 - contact.grip(foot_wet)) * 0.5;
            let most = (live.power * accel_scale * mass / n * h).min(live.grip * shoe * press * h * 4.0);
            if long > 1e-4 && n_pushes < pushes.len() {
                pushes[n_pushes] = (at, scale(more, (long * mass / n).min(most) / long));
                n_pushes += 1;
            }
        }
    }
    for &(at, push) in &pushes[..n_pushes] {
        kick(b, at, push);
    }

    wk.reel = (wk.reel - h).max(0.0);
    let touching = live.on > 0 || b.apart < 0.05;
    if let Some(fl) = wk.flight.as_mut() {
        if fl.can_fly() {
            if fl.hover > 0.0 || rise > 0.0 {
                fl.aloft = true;
            } else if rise < 0.0 && touching {
                fl.aloft = false;
            }
        }
    }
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
        wk.flight.as_mut(),
        h,
    );
    let aloft = if let Some(fl) = wk.flight.as_mut() {
        step_flight_lift(fl, b, ground, o, frame, live.heading, live.power, live.top, go, side, rise, touching, h);
        fl.can_fly() && fl.aloft
    } else {
        false
    };

    if live.fall != 1.0 && !aloft {
        b.vel[1] += G * h * (1.0 - live.fall);
    }

    let ahead = [live.heading.cos(), 0.0, live.heading.sin()];
    // Told to go on against a wall, what can climb goes up it.
    if legs && wk.climb > 0.0 && go > 0.0 && !aloft {
        let reach = b.radius.min(4.0) + 2.5;
        let low = add(b.pos, w(scale(down, b.com[1] + 2.0)));
        let wall = ray(ground, o, b.pos, w(ahead), reach).is_some()
            || ray(ground, o, low, w(ahead), reach).is_some();
        if live.on > 0 && wk.climbing.is_none_or(|from| b.pos[1] < from) {
            wk.climbing = Some(b.pos[1]);
        }
        if wall && wk.climbing.is_some_and(|from| b.pos[1] - from < wk.climb) {
            b.vel[1] = (b.vel[1] + G * h * live.fall).max(live.top * 0.5 * go.max(0.6));
        }
    } else if live.on > 0 {
        wk.climbing = None;
    }

    // Wall-clinging transitions (only active on `WallClinger`).
    if let Some(wc) = clinger {
        wc.lost = if live.on > 0 { 0.0 } else { wc.lost + h };
        if wc.fresh > 0.0 {
            wc.fresh -= h;
            b.vel[1] = b.vel[1].min(4.0);
        }
        if legs && wc.cling && go > 0.0 && !aloft {
            let under = b.com[1] + 4.0;
            let reach = b.radius.min(4.0) + 1.5;
            if live.on > 0 && ray(ground, o, b.pos, w(ahead), reach).is_some() {
                wc.turning = 1;
            } else if ray(ground, o, b.pos, w(ahead), reach + 4.0).is_none()
                && ray(ground, o, add(b.pos, w([0.0, -under + 3.0, 0.0])), w(ahead), reach + 1.0).is_some()
            {
                b.vel[1] = (b.vel[1] + G * h * live.fall).max(live.top * 0.3 * go.max(0.6));
                (b.vel[0], b.vel[2]) = (stride[0], stride[2]);
                wc.lost = 0.0;
            } else if live.on == 0 && (0.0..0.25).contains(&wc.lost) {
                let from = add(b.pos, w(add(scale(ahead, 5.0), [0.0, -under - 2.0, 0.0])));
                if ray(ground, o, from, w(scale(ahead, -1.0)), 9.0).is_some_and(|far| far > 0.0) {
                    wc.turning = -1;
                }
            }
        }
    }

    // In the air what goes on legs can still be steered a little.
    if legs && live.on == 0 && !aloft && (go != 0.0 || side != 0.0) {
        let more = [stride[0] - b.vel[0], 0.0, stride[2] - b.vel[2]];
        let (long, most) = (dot(more, more).sqrt(), live.power * 0.2 * h);
        b.vel = add(b.vel, scale(more, most.min(long) / long.max(1e-4)));
    }
    if live.hop {
        live.hop = false;
        if live.jump > 0.0 && touching && !aloft {
            if legs {
                b.vel[1] = b.vel[1].max(0.0) + live.jump;
            } else {
                let way = if live.upright > 0.0 { ahead } else { flat };
                b.vel = add(scale(way, go * live.top), [0.0, b.vel[1].max(0.0) + live.jump, 0.0]);
            }
        }
    }
}

/// Motor step for `Archetype::Walker`.
pub(super) fn step_walker(
    live: &mut Live,
    wk: &mut WalkerState,
    b: &mut Body,
    ground: &mut Ground,
    o: Origin,
    rain_intensity: f32,
    h: f32,
) {
    step_walker_inner(live, wk, None, b, ground, o, rain_intensity, h, None);
}

/// Motor step for `Archetype::WallClinger` (rotates into custom down-frame, runs walker step, rotates back).
pub(super) fn step_wall_clinger(
    live: &mut Live,
    wc: &mut WallClingerState,
    b: &mut Body,
    ground: &mut Ground,
    o: Origin,
    rain_intensity: f32,
    h: f32,
) {
    let round = wc.turning < 0;
    if wc.turning != 0 {
        let right = [-live.heading.sin(), 0.0, live.heading.cos()];
        let half = wc.turning as f32 * std::f32::consts::FRAC_PI_4;
        let quarter = [right[0] * half.sin(), right[1] * half.sin(), right[2] * half.sin(), half.cos()];
        wc.frame = Some(qmul(wc.frame.unwrap_or([0.0, 0.0, 0.0, 1.0]), quarter));
        (wc.lost, wc.fresh) = if wc.turning > 0 { (0.0, 0.4) } else { (-0.7, 0.0) };
        wc.turning = 0;
    } else if wc.cling && wc.lost > 0.6 && wc.frame != wc.base {
        wc.frame = wc.base;
    }
    let Some(q) = wc.frame else {
        let mut wk = wc.walker;
        step_walker_inner(live, &mut wk, Some(wc), b, ground, o, rain_intensity, h, None);
        wc.walker = wk;
        return;
    };
    let back = [-q[0], -q[1], -q[2], q[3]];
    b.vel[1] += G * h;
    (b.vel, b.spin, b.rot) = (turn(back, b.vel), turn(back, b.spin), qmul(back, b.rot));
    b.vel[1] -= G * h;
    if round {
        let ahead = [live.heading.cos(), 0.0, live.heading.sin()];
        b.vel[1] = b.vel[1].max((2.0 * G * live.fall.max(0.2) * (b.com[1] + 8.0)).sqrt());
        let on = dot(b.vel, ahead);
        b.vel = add(b.vel, scale(ahead, (live.top * 0.4 - on).max(0.0)));
    }
    let mut wk = wc.walker;
    step_walker_inner(live, &mut wk, Some(wc), b, ground, o, rain_intensity, h, Some(q));
    wc.walker = wk;
    (b.vel, b.spin, b.rot) = (turn(q, b.vel), turn(q, b.spin), qmul(q, b.rot));
}

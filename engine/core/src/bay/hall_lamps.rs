//! The built-in lights of the one building with rooms that somebody is in, or
//! is about to enter (#2580). They are cells of its plan, so they show, collide
//! and break as any others do. By day the glow of a few cells does not light a
//! closed stair, so the page asks here which of them to tell the local lights.
use super::plan::Light;
use super::*;

/// How near its street door somebody outside has to be, cells.
const DOOR: f64 = 60.;

/// Nearest first, for an eye in world cells.
pub(crate) fn hall_lights(eye: [f64; 3]) -> Vec<Light> {
    let [x, y, z] = eye;
    let column = [x, z].map(|v| v.floor() as i32);
    STATE.with(|st| {
        state_with_ref(&st.packs, |packs| {
            let near = |b: &Building| {
                let far = |k: usize| (b.low[k].saturating_sub(column[k])).max(column[k].saturating_sub(b.high[k]));
                b.stands() && far(0).max(far(1)) <= DOOR as i32
            };
            packs
                .iter()
                .filter(|p| p.lowest_floor.is_some())
                .flat_map(|p| p.buildings.iter().filter(|b| near(b)).map(move |b| (p, b)))
                .filter_map(|(p, b)| {
                    let plan = &b.rooms()?.plan;
                    let inside = p.point_inside(b, column[0], column[1]);
                    let off = if inside { -1. } else { plan.distance_to_door(x, z) };
                    (off <= DOOR).then_some((off, inside, plan))
                })
                .min_by(|a, b| a.0.total_cmp(&b.0))
                .map_or_else(Vec::new, |(_, inside, plan)| plan.lights_near([x, y, z], inside))
        })
    })
}

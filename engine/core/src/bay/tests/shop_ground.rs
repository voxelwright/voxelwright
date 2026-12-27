//! What the page is told before it cuts a shop, a shopfront or a garage beside a building with its own rooms.
use super::occupied::{rules, stage, survey};
use super::*;
use building_rules::{encode_plans, outline};
use room_guard::{FREE, TAKEN, UNKNOWN, bay_rooms_at};

/// The survey's one building, its west wall leaning in so that a wedge of its box is not its own.
fn leaning() -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let (mut raw, mut row) = survey();
    let last = 64 + 65 * 65 * 2 + 128 * 128 * 4 + 24 + 3 * 12;
    raw[last..last + 4].copy_from_slice(&250i32.to_le_bytes());
    let mut p = pack::read(&raw).unwrap();
    p.apply_placement(&[]);
    let b = &p.buildings[0];
    assert_eq!((b.low, b.high), ([200, 200], [400, 400]));
    row.outline = outline(&p.verts[b.first..b.first + b.count]);
    let plain = PlaceRules::default().encode_wrl1();
    let on = [plain.as_slice(), &encode_plans(&[row]).unwrap()].concat();
    (raw, plain, on)
}

/// Whole columns from west to east and north to south, high ends out, asked for as a room that faces north would be.
fn square([x0, z0, x1, z1]: [i32; 4]) -> i32 {
    let (w, d) = (f64::from(x1 - x0), f64::from(z1 - z0));
    bay_rooms_at(f64::from(x0) + 0.5, f64::from(z0) + 0.5, 0., -1., -0.5, w - 0.5, -0.5, d - 0.5)
}

#[test]
fn a_city_without_floor_plans_never_refuses_and_never_waits() {
    reset();
    let (raw, plain, _) = leaning();
    assert_eq!(square([210, 210, 390, 390]), FREE);
    assert_eq!(rules(&plain), 0);
    assert_eq!(square([210, 210, 390, 390]), FREE, "no tile is no reason to wait");
    stage(&raw);
    assert_eq!(load(), 1);
    assert_eq!(square([210, 210, 390, 390]), FREE);
    assert_eq!(bay_rooms_at(f64::NAN, 0., 0., -1., 0., 1., 0., 1.), FREE);
    reset();
}

#[test]
fn only_columns_of_the_building_itself_are_refused() {
    reset();
    let (raw, plain, on) = leaning();
    assert_eq!(rules(&on), 0);
    assert_eq!(square([300, 300, 310, 310]), UNKNOWN, "a tile that is not here cannot say the ground is free");
    assert_eq!(square([500, 300, 560, 360]), FREE, "a shop far from every plan waited for a tile");
    stage(&raw);
    assert_eq!(load(), 1);
    assert_eq!(square([300, 300, 310, 310]), TAKEN);
    // The shop next door shares the party wall and even one column more is too many.
    assert_eq!(square([400, 210, 480, 300]), FREE);
    assert_eq!(square([399, 210, 480, 300]), TAKEN);
    // A wedge of the survey box belongs to nobody here.
    assert_eq!(square([200, 380, 236, 400]), FREE);
    assert_eq!(square([200, 380, 256, 400]), TAKEN);
    assert_eq!(bay_rooms_at(f64::NAN, 0., 0., -1., 0., 1., 0., 1.), TAKEN);
    assert_eq!(bay_rooms_at(300., 300., 0., -1., -1e9, 1e9, 0., 1.), TAKEN);
    // The tile leaves and comes back, then the older rules do.
    assert_eq!(drop(0, 0, 10), 0);
    assert_eq!(square([300, 300, 310, 310]), UNKNOWN);
    stage(&raw);
    assert_eq!(load(), 1);
    assert_eq!(square([300, 300, 310, 310]), TAKEN);
    assert_eq!(rules(&plain), 0);
    assert_eq!(square([300, 300, 310, 310]), FREE);
    reset();
}

#[test]
fn turned_rooms_are_refused_by_the_columns_they_would_write() {
    reset();
    let (raw, _, on) = leaning();
    assert_eq!(rules(&on), 0);
    stage(&raw);
    assert_eq!(load(), 1);
    let (mut own, mut steps) = (vec![false; 640 * 640], 0);
    STATE.with(|st| {
        let packs = st.packs.borrow();
        let (p, b) = (&packs[0], &packs[0].buildings[0]);
        for z in 0..640 {
            for x in 0..640 {
                let porch = b.rooms().unwrap().door.porch(x, z);
                steps += i32::from(porch && !p.point_inside(b, x, z));
                own[(z * 640 + x) as usize] = porch || p.point_inside(b, x, z);
            }
        }
    });
    assert!(steps > 50, "the street door has no ground of its own");
    let (mut free, mut taken) = (0, 0);
    for turn in 0..24 {
        let (nz, nx) = (f64::from(turn) * 0.2618 + 0.05).sin_cos();
        for (x, z) in (140i32..=460).step_by(16).flat_map(|x| (140i32..=460).step_by(16).map(move |z| (x, z))) {
            let [left, right, front, back] = [-22.3, 31.7, -12.0, 44.0];
            let (at_x, at_z) = (f64::from(x) + 0.3, f64::from(z) + 0.7);
            let hit = (z - 70..z + 70i32).flat_map(|v| (x - 70..x + 70).map(move |u| (u, v))).any(|(u, v)| {
                let (dx, dz) = (f64::from(u) + 0.5 - at_x, f64::from(v) + 0.5 - at_z);
                own[usize::try_from(v * 640 + u).unwrap()]
                    && (left..right).contains(&(dz * nx - dx * nz))
                    && (front..back).contains(&-(dx * nx + dz * nz))
            });
            let said = bay_rooms_at(at_x, at_z, nx, nz, left, right, front, back);
            assert_eq!(said, if hit { TAKEN } else { FREE }, "turn {turn} at {x} {z}");
            if hit { taken += 1 } else { free += 1 }
        }
    }
    assert!(free > 500 && taken > 500, "{free} free, {taken} taken");
    reset();
}

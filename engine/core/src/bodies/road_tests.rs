//! Run the real springs and tyre solver over a surveyed road (#1406).
use super::surface::{road_contact, surface_kind_at};
use super::tests::{car, person, records, run, spot, the};
use super::super::*;
use crate::kinds::{OWN, kind};

pub(super) struct Street;
impl Drop for Street {
    fn drop(&mut self) {
        crate::bay::clear();
    }
}

pub(super) fn street(metres_per_rise: usize, lines: &[[i32; 5]]) -> Street {
    ground(|x, _| 20 + (x as usize).checked_div(metres_per_rise).unwrap_or(0) as i16, lines)
}

/// All road, its top cell at `(x, z)` metres as high as `height` says.
pub(super) fn ground(height: impl Fn(f32, f32) -> i16, lines: &[[i32; 5]]) -> Street {
    surfaced(height, lines, 0)
}

fn put(bytes: &[u8]) {
    let ptr = crate::bay::room(bytes.len());
    // SAFETY: room reserves this many writable bytes in the thread-local input.
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    }
}

/// A tile of the survey from (x0, z0), with a height every `step` cells: 10 in the finest, 20 in the next.
fn tile(height: &impl Fn(f32, f32) -> i16, class: u8, at: [i32; 2], step: i32) {
    tile_of(height, |_| class, at, step);
}

/// The same, of a class for each x.
fn tile_of(height: &impl Fn(f32, f32) -> i16, class: impl Fn(i32) -> u8, [x0, z0]: [i32; 2], step: i32) {
    let mut bytes = Vec::new();
    for w in [0x3159_4142i32, x0, z0, step * 100, step, 101, x0, z0, step / 2, 201, x0, z0, 0, 0, 0, 0] {
        bytes.extend(w.to_le_bytes());
    }
    for (size, by) in [(101, step), (201, step / 2)] {
        for i in 0..size * size {
            let [x, z] = [x0 + i % size * by, z0 + i / size * by].map(|v| v as f32 / 10.0);
            bytes.extend(height(x, z).to_le_bytes());
        }
    }
    bytes.extend((0..201 * 201).map(|i| class(x0 + i % 201 * (step / 2))));
    bytes.resize(bytes.len() + 201 * 201, 0); // no tint
    put(&bytes);
    assert!(crate::bay::load() > 0);
}

/// The same, all of one class: 0 for a road, 1 for a pavement, which lies a kerb higher, 65 for a stair of the map.
fn surfaced(height: impl Fn(f32, f32) -> i16, lines: &[[i32; 5]], class: u8) -> Street {
    crate::bay::clear();
    let street = Street;
    tile(&height, class, [0, 0], 10);
    let mut bytes: Vec<u8> = Vec::new();
    for w in [0x4b52_414d, 0, lines.len() as i32]
        .iter()
        .chain(lines.iter().flatten())
    {
        bytes.extend(w.to_le_bytes());
    }
    put(&bytes);
    assert_eq!(crate::bay::marks(), lines.len() as i32);
    street
}

#[test]
fn a_cut_between_two_intact_contacts_removes_the_stud() {
    let _street = street(0, &[[100, 101, 900, 101, 2]]);
    let mut bodies = Bodies::new();
    let sweep = |ground: &mut Ground| road_contact(ground, [160, 20, 104], 0.0, 0.1, [0.0, 6.0]);
    let intact = sweep(&mut bodies.ground);
    assert!(intact.stud > 0.3 && intact.grip(1.0) < 0.95);
    bodies.change_boxes(vec![crate::scratch::BoxRun {
        x0: 158,
        x1: 163,
        y0: 20,
        y1: 21,
        z0: 99,
        z1: 104,
        kind: 0,
    }]);
    for z in [98, 104] {
        assert_eq!(
            material(surface_kind_at(&mut bodies.ground, [160, 20, z])),
            ASPHALT
        );
    }
    let cut = sweep(&mut bodies.ground);
    assert_eq!(cut.lift(), 0.0);
    assert_eq!(cut.grip(1.0), 1.0);
}

#[test]
fn lane_surfaces_have_distinct_wet_grip_and_wheel_paths() {
    let _street = street(
        0,
        &[
            [100, 100, 400, 100, 8],
            [100, 150, 400, 150, 10],
            [100, 200, 400, 200, 11],
            [100, 250, 400, 250, 13 | 20 << 24],
            [100, 300, 400, 300, 13 | 95 << 24],
        ],
    );
    let mut bodies = Bodies::new();
    let mut at = |x, z| road_contact(&mut bodies.ground, [x, 20, z], 0.0, 0.0, [0.0; 2]);
    let bus = at(137, 100);
    let stop = at(137, 200);
    let bike = at(137, 150);
    assert!(bus.grip(1.0) > stop.grip(1.0) && bus.grip(1.0) < 1.0);
    assert!(bike.grip(1.0) < at(152, 150).grip(1.0));
    assert!(bus.lift() < stop.lift() && stop.lift() > 0.02);
    let old = at(137, 258);
    let new = at(137, 308);
    assert!(old.grip(1.0) < new.grip(1.0) && old.grip(0.0) > old.grip(1.0));
    assert!(old.lift() < at(137, 250).lift() && old.lift() < new.lift());
}

#[test]
fn one_wheel_crosses_a_repair_and_an_inset_iron_cover() {
    let lines = [[145, 101, 165, 101, 14 | 5 << 24], [180, 101, 187, 101, 15]];
    let drive = |cover: bool| {
        let _street = street(0, if cover { &lines } else { &lines[..1] });
        let mut bodies = Bodies::new();
        let mut sample = |x, z| road_contact(&mut bodies.ground, [x, 20, z], 0.5, 0.0, [0.0; 2]);
        assert!(sample(145, 101).lift() > sample(154, 101).lift());
        assert_eq!(sample(183, 101).lift() < -0.05, cover);
        assert_eq!(sample(183, 117).lift(), 0.0);
        let id = car(&mut bodies, [100, 22, 100]);
        bodies.set_env(Some(0.0), 0.8);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        assert!(bodies.kick(id, [140.0, 0.0, 0.0]));
        let mut hit = [false; 4];
        let mut pulse = 0;
        let mut vertical = [0.0; 125];
        for speed in &mut vertical {
            bodies.drive(id, 0.35, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            *speed = the(&bodies, id).vel[1];
            for (i, foot) in the(&bodies, id)
                .live
                .as_ref()
                .unwrap()
                .feet
                .iter()
                .enumerate()
            {
                if foot.relief < -0.05 {
                    hit[i] = true;
                    assert!(foot.surf < 0.5);
                }
            }
            for r in records(&bodies.out, LIVE) {
                pulse = pulse.max((f32::from_bits(r[10]) * 3.0).round() as u32);
            }
        }
        (vertical, hit, pulse)
    };
    let (plain, _, _) = drive(false);
    let (covered, hit, pulse) = drive(true);
    // Same wet drive and same repair. A recessed lid should move the
    // chassis perceptibly, well below the kick of mounting a full kerb.
    let peak = plain.into_iter().zip(covered).map(|(a, b)| (a - b).abs() * 0.1).fold(0.0f32, f32::max);
    eprintln!("wet cover peak chassis velocity difference {peak:.4} m/s");
    assert!((0.001..0.10).contains(&peak));
    eprintln!("wet cover crossed by wheels {hit:?}, peak pulse {pulse}");
    assert_eq!(hit, [true, false, true, false]);
    assert!(pulse >= 2);
}

#[test]
fn running_follows_the_grade() {
    // A 5% grade has alternating flat and rising samples. Keep its
    // extra bounce below 1 cm/s, including the survey's rounding.
    for (spacing, limit) in [(1, 0.5), (2, 0.1)] {
        let rise = 10 / spacing as i32;
        let slope = rise as f32 * 0.01;
        let _street = street(spacing, &[]);
        let mut bodies = Bodies::new();
        let id = person(&mut bodies, [100, 25 + rise, 100], 45.0);
        let mut peak = 0.0f32;
        for step in 0..360 {
            bodies.walk(id, 0.0, 1.0, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(STEP);
            if step >= 180 {
                let v = the(&bodies, id).vel;
                peak = peak.max((v[1] - slope * v[0]).abs());
            }
        }
        eprintln!("{rise}% grade, peak vertical speed error {peak:.4} cells/s");
        assert!(spot(&bodies, id)[0] > 200.0);
        assert!(peak < limit, "a runner should not hop at cell boundaries");
    }
}

/// How far over the surveyed road somebody's foot starts (cells), and where they are.
fn over_road(bodies: &Bodies, id: u32) -> (f32, V) {
    let b = the(bodies, id);
    let at = add(spot(bodies, id), sub(b.live.as_ref().unwrap().feet[0].at, b.com));
    let cell = at.map(|v| v.floor() as i32);
    let road = (-6..14)
        .find_map(|d| {
            crate::bay::road::profile([cell[0], cell[1] - d, cell[2]], at[0] - cell[0] as f32, at[2] - cell[2] as f32)
        })
        .expect("a road under them");
    (at[1] - road.0, at)
}

/// The same for who stands still there.
fn stood_over(x: f32, y: f32, z: f32) -> f32 {
    let mut bodies = Bodies::new();
    let id = person(&mut bodies, [x as i32 - 2, y as i32, z as i32 - 1], 70.0);
    for _ in 0..240 {
        bodies.walk(id, 0.0, 0.0, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(STEP);
    }
    over_road(&bodies, id).0
}

#[test]
fn a_runner_keeps_the_height_they_stand_at_on_a_slope() {
    use std::f32::consts::{FRAC_PI_2, PI};
    let mut worst = 0.0f32;
    for percent in [0, 5, 10, 15, 22, 30] {
        let _street = ground(|x, _| (20.0 + x * percent as f32 * 0.1).round() as i16, &[]);
        for (way, heading, from) in [("up", 0.0, 150), ("down", PI, 850), ("across", FRAC_PI_2, 500)] {
            for (pace, top) in [("walk", 15.0), ("jog", 37.0), ("sprint", 70.0)] {
                for hz in [30, 60, 120] {
                    let mut bodies = Bodies::new();
                    let z = if way == "across" { 150 } else { 500 };
                    let id = person(&mut bodies, [from, 24 + from * percent / 100, z], 70.0);
                    let (mut sum, mut n, mut low, mut high, mut rise) = (0.0, 0.0, f32::MAX, f32::MIN, 0.0);
                    for frame in 0..hz * 4 {
                        bodies.walk(id, heading, top / 70.0, 0.0, 0.0, false);
                        bodies.out.clear();
                        bodies.advance(1.0 / hz as f32);
                        if frame >= hz * 5 / 2 {
                            let over = over_road(&bodies, id).0;
                            (sum, n, low, high) = (sum + over, n + 1.0, over.min(low), over.max(high));
                            rise += the(&bodies, id).vel[1];
                        }
                    }
                    let (_, at) = over_road(&bodies, id);
                    let stood = stood_over(at[0], at[1], at[2]);
                    let off = sum / n - stood;
                    // What a leg damped against the world would be off by: `damp * v / spring`.
                    let lag = -2.0 * super::DAMP * (super::SAG * 6.0 / G).sqrt() * rise / n;
                    if hz == 60 {
                        eprintln!("{percent}% {way} at a {pace}: off by {off:.3}, damped against the world {lag:.3}");
                    }
                    worst = worst.max((low - stood).abs()).max((high - stood).abs());
                }
            }
        }
    }
    assert!(worst < 0.3, "up to {worst:.2} cells from where they stand");
}

/// The same where the road falls to one side as well, whichever way they run over it.
#[test]
fn a_runner_keeps_their_height_on_a_road_that_climbs_both_ways() {
    let _street = ground(|x, z| (230.0 + (x - 50.0) * 0.9 - (z - 50.0) * 1.2).round() as i16, &[]);
    for eighth in 0..8 {
        let heading = eighth as f32 * std::f32::consts::FRAC_PI_4;
        let mut bodies = Bodies::new();
        let id = person(&mut bodies, [500, 234, 500], 70.0);
        let (mut stood, mut worst) = (0.0, 0.0f32);
        for step in 0..540 {
            bodies.walk(id, heading, if step < 180 { 0.0 } else { 1.0 }, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(STEP);
            let over = over_road(&bodies, id).0;
            if step < 180 {
                stood = over;
            } else if step >= 360 {
                worst = worst.max((over - stood).abs());
            }
        }
        eprintln!("heading {heading:.2} over a grade of 9 % and 12 %: up to {worst:.3} cells from where they stand");
        assert!(worst < 0.3);
    }
}

/// One column of cells over the width a runner takes: `kind` from `y0` up to `y1`.
fn column(x: i32, y0: i32, y1: i32, kind: u16) -> crate::scratch::BoxRun {
    crate::scratch::BoxRun { x0: x, x1: x + 1, y0, y1, z0: 490, z1: 511, kind }
}

const BOARDS: u16 = kind(crate::kinds::WOOD, OWN);

/// A level floor of boards whose upper side is at `top`, and room over it.
fn level(x: i32, top: i32) -> Vec<crate::scratch::BoxRun> {
    vec![column(x, top - 20, top, BOARDS), column(x, top, top + 70, 0)]
}

/// Down a hill at a sprint to `edge`, where its survey ends and what `cut` makes of each column goes on. The most steps on end
/// that nothing was under them, and how far from where they stand they came (cells over the hill, or over `floor`).
fn off_the_survey(percent: i32, class: u8, edge: i32, cut: impl Fn(i32, i32) -> Vec<crate::scratch::BoxRun>, floor: Option<i32>) -> (i32, f32, f32) {
    let hill = |x: f32| 231.0 + (x - 400.5) * percent as f32 * 0.01;
    let _street = surfaced(|x, _| (230.0 + (x - 40.0) * percent as f32 * 0.1).round() as i16, &[], class);
    let mut bodies = Bodies::new();
    let id = person(&mut bodies, [200, 236 - percent * 2, 500], 70.0);
    let mut edits = vec![];
    for x in edge..610 {
        let y = crate::bay::ground(x, 501);
        edits.extend(cut(x, y + (0..4).take_while(|up| bodies.ground.kind(x, y + up + 1, 501) != 0).count() as i32));
    }
    bodies.change_boxes(edits);
    let (mut stood, mut air, mut longest, mut low, mut high) = (0.0, 0, 0, f32::MAX, f32::MIN);
    for step in 0..830 {
        bodies.walk(id, 0.0, if step < 180 { 0.0 } else { 1.0 }, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(STEP);
        let b = the(&bodies, id);
        let live = b.live.as_ref().unwrap();
        let at = add(spot(&bodies, id), sub(live.feet[0].at, b.com));
        let over = at[1] - floor.filter(|_| at[0] >= edge as f32).map_or_else(|| hill(at[0]), |y| y as f32);
        if step < 180 {
            stood = over;
        } else if at[0] > edge as f32 - 20.0 && at[0] < 600.0 {
            air = if live.on == 0 { air + 1 } else { 0 };
            (longest, low, high) = (longest.max(air), low.min(over - stood), high.max(over - stood));
        }
    }
    eprintln!("{percent}% from {edge}, class {class}: off the ground for up to {longest} steps, from {low:.2} to {high:.2} cells over where they stand");
    (longest, low, high)
}

/// Bare cells that go on down the hill carry a runner as its survey does (#3167): boards, rubble, a road with its top gone.
#[test]
fn a_runner_is_not_thrown_off_where_the_survey_ends() {
    let rubble = kind(crate::kinds::CONCRETE, OWN) | crate::kinds::RUBBLE;
    for edge in [400, 408, 416] {
        for percent in [-30, -22, -15, 15, 22, 30] {
            for (class, laid) in [(0, BOARDS), (0, rubble), (0, 0), (1, BOARDS)] {
                let (air, ..) = off_the_survey(percent, class, edge, |x, y| vec![column(x, y, y + 1, laid)], None);
                assert!(air == 0, "{air} steps in the air on {percent}% from {edge}, {laid} on class {class}");
            }
        }
        // Boards with gaps of road between them.
        let (air, _, high) = off_the_survey(-30, 0, edge, |x, y| if x / 6 % 2 == 0 { vec![column(x, y, y + 1, BOARDS)] } else { vec![] }, None);
        assert!(air == 0 && high < 2.0);
    }
    // And where there is nothing under them they fall.
    let (air, low, _) = off_the_survey(-22, 0, 400, |x, y| vec![column(x, y - 90, y + 1, 0)], None);
    assert!(air > 60 && low < -20.0, "{air} steps over a drop");
}

/// A level floor at the foot of a hill is a floor at once, and so is one a step of 20 cm lower.
#[test]
fn a_level_floor_off_a_hill_has_no_slope() {
    let mut wrong = vec![];
    for percent in [-5, -10, -15, -22, -30] {
        for edge in [400i32, 408, 416] {
            let top = 231 + ((edge - 400) * percent + 50).div_euclid(100);
            for down in [0, 2] {
                let (air, low, high) = off_the_survey(percent, 0, edge, |x, _| level(x, top - down), Some(top - down));
                let deepest = if down == 0 { -1.8 } else { -1.0 };
                if low < deepest || high > 0.75 + down as f32 || air > 3 * down / 2 {
                    wrong.push(format!("{percent}% from {edge}, {down} down: {air} steps in the air, {low:.2} to {high:.2}"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// Someone who stands at (x, 500) and then sprints along x: where their feet are and how fast they go, and whether anything is under them.
fn sprint(bodies: &mut Bodies, x: i32, top: i32, steps: i32) -> Vec<(V, V, bool)> {
    sprint_while(bodies, x, top, steps, |_, _| {})
}

/// The same, with what is to be done before each step, by where they are.
fn sprint_while(bodies: &mut Bodies, x: i32, top: i32, steps: i32, first: impl FnMut(&mut Bodies, f32)) -> Vec<(V, V, bool)> {
    run_at(bodies, x, top, steps, 1.0, first)
}

/// The same at `pace`, as a share of a sprint.
fn run_at(bodies: &mut Bodies, x: i32, top: i32, steps: i32, pace: f32, mut first: impl FnMut(&mut Bodies, f32)) -> Vec<(V, V, bool)> {
    let id = person(bodies, [x, top + 5, 500], 70.0);
    (0..steps).map(|step| {
        let at = spot(bodies, id)[0];
        first(bodies, at);
        bodies.walk(id, 0.0, if step < 180 { 0.0 } else { pace }, 0.0, 0.0, false);
        bodies.out.clear();
        bodies.advance(STEP);
        let b = the(bodies, id);
        let live = b.live.as_ref().unwrap();
        (add(spot(bodies, id), sub(live.feet[0].at, b.com)), b.vel, live.on > 0)
    }).collect()
}

/// The most steps on end with nothing under them, of those that `within` says.
fn longest_in_air(run: &[(V, V, bool)], within: impl Fn(f32) -> bool) -> i32 {
    let (mut air, mut longest) = (0, 0);
    for (at, _, on) in run {
        air = if *on || !within(at[0]) { 0 } else { air + 1 };
        longest = longest.max(air);
    }
    longest
}

/// A stair of the map is no road (#3167). Up it a runner comes as far as on the same treads where no survey is near, each of which
/// stops them a little: with the slope of the hill it would be 10 m further on 30 %. (Only while a tread has thrown them back for
/// a moment do they go down it.) Down it they come as far too, and hardly leave the treads, as they do on those.
#[test]
fn a_stair_of_the_map_has_the_slope_of_its_hill_only_on_the_way_down() {
    for percent in [-30, -22, -15, 15, 22, 30] {
        let height = |x: f32, _| (230.0 + percent as f32 * 0.1 * (x - 40.0)).round() as i16;
        let (tops, real) = {
            let _street = surfaced(height, &[], 65);
            let mut bodies = Bodies::new();
            let tops: Vec<i32> = (150..800).map(|x| bodies.ground.under(x, 400, 501, 400)).collect();
            (tops, sprint(&mut bodies, 200, height(20.0, 0.0) as i32, 850))
        };
        let _street = ground(|_, _| 0, &[]);
        let mut bodies = Bodies::new();
        bodies.change_boxes((150..).zip(&tops).map(|(x, top)| column(x, top - 20, *top, BOARDS)).collect());
        let built = sprint(&mut bodies, 200, height(20.0, 0.0) as i32, 850);
        let apart = real.iter().zip(&built).map(|(a, b)| {
            let (by, faster) = (sub(a.0, b.0), sub(a.1, b.1));
            dot(by, by).sqrt().max(dot(faster, faster).sqrt())
        }).fold(0.0, f32::max);
        let (far, air) = (real[849].0[0] - built[849].0[0], [&real, &built].map(|run| longest_in_air(run, |_| true)));
        eprintln!("{percent}% stair of the map: {far:.2} cells further than on the built one, {apart:.4} apart at most, {air:?} steps in the air");
        assert!(far.abs() < 4.0, "{percent}%: {far:.2} cells further");
        assert!(air[0] <= 3 && (percent > 0 || air[1] > 3), "{percent}%: {air:?} steps in the air");
    }
}

/// A level floor stays level over a hill that ends under it, whether it lies on the survey or in a trench.
#[test]
fn a_level_floor_over_a_bend_in_the_survey_has_no_slope() {
    for percent in [-30, -22, -15, 15, 22, 30] {
        for top in [231, 229] {
            let _street = ground(|x, _| (230.0 + percent as f32 * 0.1 * (x - 40.0).min(0.0)).round() as i16, &[]);
            let mut bodies = Bodies::new();
            bodies.change_boxes((120..800).flat_map(|x| level(x, top)).collect());
            let run = sprint(&mut bodies, 200, top, 850);
            let off = run[180..].iter().map(|(at, ..)| (at[1] - run[179].0[1]).abs()).fold(0.0, f32::max);
            eprintln!("{percent}% that ends under a floor at {top}: up to {off:.3} cells from where they stand");
            assert!(off < 0.05, "{percent}% under {top}: {off:.2}");
        }
    }
}

/// Who runs down a street onto a stair of the map is not thrown over it: where a leg braked for every slope they were in the
/// air for 10, 10 and 52 steps (before #3167), and where it did so on the treads alone for 24, 33 and 74.
#[test]
fn a_runner_goes_from_a_steep_road_down_onto_a_stair() {
    for (road, flight, most, far) in [(-22, -22, 3, 3.5), (-30, -30, 3, 3.5), (-30, -50, 6, 4.5)] {
        let (mut longest, mut highest) = (0, 0.0f32);
        for edge in [1000.0f32, 1003.0, 1005.0, 1008.0] {
            crate::bay::clear();
            let _street = Street;
            let hill = |x: f32| 900.0 + (x - edge) * 0.01 * if x < edge { road } else { flight } as f32;
            let height = |x: f32, _: f32| hill(x * 10.0).round() as i16;
            tile(&height, 0, [0, 0], 10);
            tile(&height, 65, [1000, 0], 10);
            let run = sprint(&mut Bodies::new(), 680, hill(680.0) as i32, 1250);
            longest = longest.max(longest_in_air(&run, |x| x > edge - 10.0));
            let over = |at: V| at[1] - hill(at[0]);
            highest = run[180..].iter().map(|(at, ..)| over(*at) - over(run[179].0)).fold(highest, f32::max);
            assert!(run[1249].0[0] > edge + 250.0, "{road}% to {flight}%: {:?}", run[1249].0);
        }
        eprintln!("{road}% road onto a {flight}% stair: {longest} steps in the air, up to {highest:.2} cells over");
        assert!(longest <= most && highest < far, "{road}% to {flight}%: {longest} steps, {highest:.2} cells");
    }
}

/// A level floor that somebody built over the top of that stair is a floor like any other there: the stair under it gives it no slope.
#[test]
fn a_level_floor_over_the_top_of_a_stair_has_no_slope() {
    let height = |x: f32, _: f32| (900.0 - 3.0 * (x - 100.0)).round() as i16;
    for up in [0, 1, 2] {
        let [stair, road] = [65, 0].map(|class| {
            crate::bay::clear();
            let _street = Street;
            tile(&height, 0, [0, 0], 10);
            tile(&height, class, [1000, 0], 10);
            let mut bodies = Bodies::new();
            bodies.change_boxes((1000..1400).flat_map(|x| level(x, 901 + up)).collect());
            sprint(&mut bodies, 800, height(80.0, 0.0) as i32, 850)
        });
        let apart = stair.iter().zip(&road).map(|(a, b)| sub(a.0, b.0)).map(|by| dot(by, by).sqrt()).fold(0.0, f32::max);
        eprintln!("a floor {up} up over a stair: {apart:.4} cells from one over a road");
        assert!(stair[849].0[0] > 1100.0 && apart < 0.01, "{up} up: {apart:.3}");
    }
}

/// Real tops of the city, as its map has them: the heights a metre apart along the way, and what lies there each half metre.
/// Who ran up them went on upwards over the edge with all the speed of the climb: 89 steps in the air and 98 cm up over the paved
/// ramp at the end of the stair at Miraloma Drive, 76 and 82 cm over the top of Andrew Street (#3167).
#[test]
fn a_runner_stays_down_over_the_top_of_a_climb() {
    const MIRALOMA: [i16; 32] = [0, 0, 1, 1, 1, 2, 3, 3, 5, 7, 8, 12, 17, 21, 27, 33, 39, 44, 49, 54, 59, 64, 67, 74, 80, 79, 79, 79, 79, 79, 79, 79];
    const ANDREW: [i16; 29] = [0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 12, 14, 15, 16, 18, 20, 22, 24, 28, 35, 37, 37, 37, 36, 38, 39, 40, 41, 41];
    let mut wrong = vec![];
    for (name, heights, class) in [
        ("Miraloma", &MIRALOMA[..], (|i| match i { 12..=16 | 46..=50 => 1, 17..=45 => 65, _ => 0 }) as fn(i32) -> u8),
        ("Andrew", &ANDREW[..], |_| 0),
    ] {
        let height = |x: f32, _: f32| 200 + heights[((x - 30.0).round() as i32).clamp(0, heights.len() as i32 - 1) as usize];
        for (pace, start) in [(1.0, 309), (1.0, 307), (1.0, 304), (37.0 / 70.0, 309)] {
            crate::bay::clear();
            let _street = Street;
            tile_of(&height, |x| class((x - 300).div_euclid(5)), [0, 0], 10);
            let mut bodies = Bodies::new();
            let run = run_at(&mut bodies, start, 200, 1000, pace, |_, _| {});
            let air = longest_in_air(&run[180..], |_| true);
            let over = |at: V| at[1] - level_at(at[0], &height);
            let high = run[180..].iter().map(|(at, ..)| over(*at) - over(run[179].0)).fold(f32::MIN, f32::max);
            let far = run[999].0[0];
            eprintln!("{name} at {pace:.2} from {start}: {air} steps in the air, up to {high:.2} cells over, to {far:.0}");
            if air > 3 || high > 3.0 || far < 540.0 {
                wrong.push(format!("{name} at {pace:.2} from {start}: {air} steps, {high:.2} cells, to {far:.0}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// How high the ground is at `x`, between the heights of `height` at each metre.
fn level_at(x: f32, height: &impl Fn(f32, f32) -> i16) -> f32 {
    let (at, part) = ((x * 0.1).floor(), (x * 0.1).fract());
    f32::from(height(at, 0.0)) * (1.0 - part) + f32::from(height(at + 1.0, 0.0)) * part
}

/// On an even hill a leg follows all of the climb until its top is near, whatever whole cells make of it, and a steep bridge over
/// level ground is a hill of its own, that the ground under it does not end.
#[test]
fn a_leg_gives_up_a_climb_only_at_its_top() {
    for percent in [15, 22, 30] {
        let up_to = |top: f32| {
            let _street = ground(|x, _| (200.0 + percent as f32 * 0.1 * (x.min(top) - 20.0)).round() as i16, &[]);
            sprint(&mut Bodies::new(), 200, 200, 1000)
        };
        let [run, endless] = [60.0, 100.0].map(up_to);
        let before = run.iter().take_while(|(at, ..)| at[0] < 560.0).count();
        let air = longest_in_air(&run[180..], |_| true);
        let over = |at: V| at[1] - percent as f32 * 0.01 * at[0];
        let low = run[180..before].iter().map(|(at, ..)| over(*at) - over(run[179].0)).fold(f32::MAX, f32::min);
        eprintln!("{percent}% up to a level road: {low:.2} cells at the lowest before its top, {air} steps in the air");
        assert!(run[..before].iter().zip(&endless).all(|(a, b)| a == b), "{percent}%: they slow down before its top is near");
        assert!(low > -1.5 && air == 0 && run[999].0[0] > 640.0, "{percent}%: {low:.2} cells, {air} steps");
    }
    let _street = street(0, &[]);
    crate::bay::landmarks(true);
    assert_eq!(crate::landmarks::load(&crate::landmarks::a_bridge_at(9006, [1.0, 7.75, 14.5]).encode_lnd1()), 1);
    assert_eq!(crate::bay::hero(9006, 500, 500, 20, 0), 1);
    let run = sprint(&mut Bodies::new(), 200, 53, 900);
    crate::landmarks::drop_pack(9006);
    let over = |at: V| at[1] - 0.15 * at[0];
    let off = run[180..].iter().filter(|(at, ..)| at[0] < 900.0).map(|(at, ..)| (over(*at) - over(run[179].0)).abs()).fold(0.0, f32::max);
    eprintln!("up a bridge of 15% over level ground: up to {off:.2} cells from where they stand, to {:?}", run[899].0);
    assert!(off < 1.0 && run[899].0[0] > 560.0, "{off:.2} cells, to {:?}", run[899].0);
}

/// Where the finest survey is whole it has the say, and nobody asks the heights beside it how steep a road is: at a bend or a wall
/// they make a slope of what is none. Nor has a floor the slope of a hill that it lies more than two cells off.
#[test]
fn the_slope_of_a_hill_is_only_for_what_lies_on_it_and_where_its_survey_is_not_whole() {
    let _street = ground(|x, _| (400.0 - 3.0 * (x - 40.0)).round() as i16, &[]);
    for (x, known) in [(500, false), (700, false), (985, true)] {
        assert_eq!(crate::bay::road::coarse_grade(x, 500, 0.5, 0.5).is_some(), known, "at {x}");
    }
    let run = |over: i32| {
        let mut bodies = Bodies::new();
        let tops: Vec<i32> = (150..900).map(|x| crate::bay::ground(x, 501) + 1 + over).collect();
        bodies.change_boxes((150..).zip(&tops).map(|(x, top)| column(x, top - 3, *top, BOARDS)).collect());
        longest_in_air(&sprint(&mut bodies, 200, tops[50], 850)[180..], |_| true)
    };
    let air = [1, 2, 3, 4].map(run);
    eprintln!("boards 1 to 4 cells over a hill of 30%: {air:?} steps in the air");
    assert!(air[..2].iter().all(|&n| n == 0) && air[2..].iter().all(|&n| n > 3), "{air:?}");
}

/// A level landing of a metre between two flights throws nobody over the second (11 steps before #3167, 33 with a slope that
/// faded out from the top of a stair).
#[test]
fn a_runner_goes_down_over_a_landing_between_two_flights() {
    for (percent, landing) in [(30, 10), (30, 15), (22, 10), (22, 30)] {
        crate::bay::clear();
        let _street = Street;
        let hill = |x: f32| 900.0 - percent as f32 * 0.01 * (x - 502.0 - (x - 562.0).clamp(0.0, landing as f32));
        let height = |x: f32, _: f32| hill(x * 10.0).round() as i16;
        tile_of(&height, |x| if x < 502 { 0 } else if (562..562 + landing).contains(&x) { 1 } else { 65 }, [0, 0], 10);
        let run = sprint(&mut Bodies::new(), 212, hill(212.0) as i32, 980);
        let air = longest_in_air(&run, |x| x > 490.0);
        eprintln!("{percent}% over a landing of {landing}: {air} steps in the air");
        assert!(air <= 3 && run[979].0[0] > 660.0, "{percent}%, a landing of {landing}: {air} steps, {:?}", run[979].0);
    }
}

/// Who turns round on the first treads of a stair they ran up comes down it on their feet (16 and 29 steps before #3167, 40 and
/// 53 on treads with no slope).
#[test]
fn a_runner_who_turns_round_on_a_stair_keeps_their_feet_on_it() {
    for (percent, far) in [(25, 30.0), (30, 25.0)] {
        crate::bay::clear();
        let _street = Street;
        let hill = |x: f32| 300.0 + percent as f32 * 0.01 * (x - 509.0);
        let height = |x: f32, _: f32| hill(x * 10.0).round() as i16;
        tile_of(&height, |x| if x < 479 { 0 } else if x < 509 { 1 } else { 65 }, [0, 0], 10);
        let mut bodies = Bodies::new();
        let id = person(&mut bodies, [219, hill(219.0) as i32 + 5, 500], 70.0);
        let (mut back, mut air, mut longest) = (false, 0, 0);
        for step in 0..1000 {
            back |= spot(&bodies, id)[0] >= 509.0 + far;
            bodies.walk(id, 0.0, if step < 180 { 0.0 } else if back { -1.0 } else { 1.0 }, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(STEP);
            air = if step < 180 || the(&bodies, id).live.as_ref().unwrap().on > 0 { 0 } else { air + 1 };
            longest = longest.max(air);
        }
        let x = spot(&bodies, id)[0];
        eprintln!("round after {far} cells up {percent}%: {longest} steps in the air, back to {x:.0}");
        assert!(back && x < 460.0 && longest <= 8, "{percent}%: {longest} steps, back to {x:.0}");
    }
}

/// The coarse tile knows of no stairs. The fine one may lay its treads under who already runs down them, near the top or far
/// down, and they stay on their feet (10 steps in the air before #3167).
#[test]
fn a_stair_that_comes_late_under_a_runner_keeps_them_on_their_feet() {
    let height = |x: f32, _: f32| (900.0 - 3.0 * (x - 100.0)).round() as i16;
    for from in [1003.0, 1030.0, 1080.0] {
        crate::bay::clear();
        let _street = Street;
        tile(&height, 0, [0, 0], 10);
        tile(&height, 1, [0, 0], 20);
        let mut late = true;
        let mut bodies = Bodies::new();
        let run = sprint_while(&mut bodies, 700, height(70.0, 0.0) as i32, 1100, |bodies, x| {
            if late && x >= from {
                late = false;
                tile(&height, 65, [1000, 0], 10);
                bodies.ground.forget_columns(904, -96, 2096, 1096);
            }
        });
        let air = longest_in_air(&run, |x| x > 970.0);
        eprintln!("a stair that comes at {from}: {air} steps in the air");
        assert!(!late && air <= 3, "at {from}: {air} steps");
        assert!(run[1099].0[0] > 1200.0, "they run on: {:?}", run[1099].0);
    }
}

/// Where the fine tile ahead has not come, the coarse one is the ground, and a runner keeps to it. Where there is none, they fall.
#[test]
fn a_runner_keeps_to_a_road_whose_fine_survey_is_late() {
    for percent in [-30, -22, -15, 15, 30] {
        let height = |x: f32, _: f32| (600.0 + percent as f32 * 0.1 * (x - 100.0)).round() as i16;
        for coarse in [true, false] {
            crate::bay::clear();
            let _street = Street;
            tile(&height, 0, [0, 0], 10);
            if coarse {
                tile(&height, 0, [0, 0], 20);
            }
            let run = sprint(&mut Bodies::new(), 700, height(70.0, 0.0) as i32, 1000);
            let over = |at: V| at[1] - percent as f32 * 0.01 * at[0];
            let off = run.iter().filter(|(at, ..)| (960.0..1400.0).contains(&at[0])).map(|(at, ..)| (over(*at) - over(run[179].0)).abs()).fold(0.0, f32::max);
            let air = longest_in_air(&run, |x| x > 960.0);
            eprintln!("{percent}% past a fine tile, coarse {coarse}: {air} steps in the air, {off:.2} cells off");
            assert!(if coarse { air == 0 && off < 0.5 } else { air > 200 }, "{percent}%, coarse {coarse}: {air} steps, {off:.2} cells");
        }
    }
}

/// The tile that is late may be the one across a corner: nobody steps on it, and the road beside it is made from its heights too.
/// Along every one of its four sides' corners, and where a runner comes at it cornerwise. Without the coarse tile they fall.
#[test]
fn a_runner_keeps_to_a_road_beside_a_corner_whose_fine_survey_is_late() {
    let mut wrong = vec![];
    for percent in [-30, -15, 30] {
        for late in [[0, 0], [1000, 0], [0, 1000], [1000, 1000]] {
            // (Cornerwise it is the late one that they come to, out of the one across from it.)
            for (way, coarse) in [("past", true), ("into", true), ("into", false)] {
                crate::bay::clear();
                let _street = Street;
                let side = late.map(|v| if v == 0 { -1.0 } else { 1.0 });
                let slope = percent as f32 * 0.01;
                // (Along x to the side it is on, in the last cells before its own; or along both.)
                let go = if way == "past" { [side[0], 0.0] } else { side.map(|v| v * std::f32::consts::FRAC_1_SQRT_2) };
                let hill = |x: f32, z: f32| 600.0 + slope * ((x - 1000.0) * go[0] + (z - 1000.0) * go[1]);
                let height = |x: f32, z: f32| hill(x * 10.0, z * 10.0).round() as i16;
                for at in [[0, 0], [1000, 0], [0, 1000], [1000, 1000]] {
                    if at != late {
                        tile(&height, 0, at, 10);
                    }
                }
                if coarse {
                    tile(&height, 0, [0, 0], 20);
                }
                let from = [1000.0 - go[0] * 300.0, if way == "past" { 1000.0 - side[1] * 5.0 } else { 1000.0 - go[1] * 300.0 }];
                let mut bodies = Bodies::new();
                let id = person(&mut bodies, [from[0] as i32 - 2, hill(from[0], from[1]) as i32 + 5, from[1] as i32 - 1], 70.0);
                let (mut stood, mut air, mut longest, mut off) = (0.0, 0, 0, 0.0f32);
                for step in 0..1000 {
                    bodies.walk(id, go[1].atan2(go[0]), if step < 180 { 0.0 } else { 1.0 }, 0.0, 0.0, false);
                    bodies.out.clear();
                    bodies.advance(STEP);
                    let at = spot(&bodies, id);
                    let over = at[1] - hill(at[0], at[2]);
                    let along = (at[0] - 1000.0) * go[0] + (at[2] - 1000.0) * go[1];
                    if step == 179 {
                        stood = over;
                    } else if step > 179 && (-40.0..250.0).contains(&along) {
                        off = off.max((over - stood).abs());
                        air = if the(&bodies, id).live.as_ref().unwrap().on > 0 { 0 } else { air + 1 };
                        longest = longest.max(air);
                    }
                }
                let ok = if coarse { longest == 0 && off < 1.0 } else { longest > 30 };
                eprintln!("{percent}% {way} a late tile at {late:?}, coarse {coarse}: {longest} steps in the air, {off:.2} cells off");
                if !ok {
                    wrong.push(format!("{percent}% {way} {late:?}, coarse {coarse}: {longest} steps, {off:.2} cells"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// KNOWN LIMIT: cells somebody built on past the outermost tile, where no survey of any kind is, have no slope: who runs down
/// them off a surveyed road of 30 % leaves the floor for a moment (4 steps before #3167).
#[test]
fn a_ramp_built_past_the_end_of_the_map_still_throws_a_runner_off() {
    let top = |x: i32| 231 - ((x - 1000) as f32 * 0.3).round() as i32;
    let _street = ground(|x, _| (230.0 - 3.0 * (x - 100.0)).round() as i16, &[]);
    let mut bodies = Bodies::new();
    bodies.change_boxes((1000..1300).map(|x| column(x, top(x) - 3, top(x), BOARDS)).collect());
    let run = sprint(&mut bodies, 800, 290, 850);
    let air = longest_in_air(&run, |x| x > 980.0 && x < 1155.0);
    eprintln!("built on past the map: {air} steps in the air");
    assert!((1..=33).contains(&air), "{air} steps");
    let (at, ..) = run[849];
    assert!(at[0] > 1100.0 && (at[1] - 3.6 - top(at[0] as i32) as f32).abs() < 3.0, "they come down and run on: {at:?}");
}

/// What a leg ran on before says nothing of where it is now. Someone who ran down a hill and is then put elsewhere, taken
/// back, stood on a wall or left to sleep goes on as anybody would who is there as they are and never saw the hill.
#[test]
fn a_leg_remembers_no_slope() {
    let _street = ground(|x, _| (230.0 - 3.0 * (x - 40.0)).round() as i16, &[]);
    let mut wrong = vec![];
    for how in ["place", "rewind", "wall", "sleep"] {
        let edge = if how == "sleep" { 400 } else { 480 };
        let mut pair = [[200, 295, 500], [490, 236, 500]].map(|low| {
            let mut bodies = Bodies::new();
            let id = person(&mut bodies, low, 70.0);
            // (Where they slept, steps go on down: on a level floor no slope would show.)
            let top = |x: i32| if how == "sleep" { 231 - (x - 420).max(0) / 10 * 2 } else { 231 };
            bodies.change_boxes((edge..760).flat_map(|x| level(x, top(x))).collect());
            (bodies, id)
        });
        let go = |bodies: &mut Bodies, id, ahead| {
            bodies.walk(id, 0.0, ahead, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(STEP);
        };
        let [(ran, id), (fresh, other)] = &mut pair;
        for step in 0..if how == "sleep" { 1000 } else { 510 } {
            go(ran, *id, if (180..540).contains(&step) { 1.0 } else { 0.0 });
            go(fresh, *other, 0.0);
        }
        let there = [500.0, 243.1, 501.5];
        match how {
            "place" => assert!(ran.place(*id, there, [0.0, 0.0, 0.0, 1.0])),
            "rewind" => assert!(ran.set_pose(*id, there, [0.0, 0.0, 0.0, 1.0], [70.0, 0.0, 0.0], [0.0; 3])),
            "wall" => for (bodies, id) in [(&mut *ran, *id), (&mut *fresh, *other)] {
                bodies.change_boxes(vec![crate::scratch::BoxRun { x0: 320, x1: 600, y0: 210, y1: 300, z0: 507, z1: 508, kind: BOARDS }]);
                assert!(bodies.down(id, [0.0, 0.0, 1.0], true));
            },
            _ => {}
        }
        let b = the(ran, *id);
        assert!(how != "sleep" || b.asleep);
        let (at, rot, vel, spin) = (spot(ran, *id), b.rot, b.vel, b.spin);
        let pressed = b.live.as_ref().unwrap().feet[0].pressed;
        assert!(fresh.set_pose(*other, at, rot, vel, spin));
        let twin = fresh.list.iter_mut().find(|b| b.id == *other).unwrap();
        twin.live.as_mut().unwrap().feet[0].pressed = pressed;
        let mut apart = 0.0f32;
        for _ in 0..360 {
            go(ran, *id, 1.0);
            go(fresh, *other, 1.0);
            let by = sub(spot(ran, *id), spot(fresh, *other));
            apart = apart.max(dot(by, by).sqrt());
        }
        eprintln!("{how}: up to {apart:.3} cells from one who never ran there");
        if apart > 0.1 {
            wrong.push(format!("{how}: {apart:.2} cells off"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:?}");
}

/// Over the brow of a hill at a sprint, and into the foot of one: the legs follow the road and never leave it.
#[test]
fn a_sprint_over_a_brow_stays_on_the_road() {
    for percent in [-22, 22] {
        let _street = ground(|x, _| (200.0 + (x - 40.0).max(0.0) * percent as f32 * 0.1).round() as i16, &[]);
        let mut bodies = Bodies::new();
        let id = person(&mut bodies, [200, 204, 500], 70.0);
        let (mut stood, mut worst) = (0.0, 0.0f32);
        for step in 0..600 {
            bodies.walk(id, 0.0, if step < 180 { 0.0 } else { 1.0 }, 0.0, 0.0, false);
            bodies.out.clear();
            bodies.advance(STEP);
            let over = over_road(&bodies, id).0;
            if step < 180 {
                stood = over;
                continue;
            }
            worst = worst.max((over - stood).abs());
            assert!(the(&bodies, id).live.as_ref().unwrap().on > 0, "in the air {over:.2} cells over a grade of {percent}%");
        }
        eprintln!("onto {percent}% at a sprint, up to {worst:.2} cells from where they stand");
        assert!(spot(&bodies, id)[0] > 430.0 && worst < 1.2);
    }
}

#[test]
fn braking_on_wet_paint_takes_longer() {
    let stop = |rain, lines: &[[i32; 5]]| {
        let _street = street(0, lines);
        let mut bodies = Bodies::new();
        bodies.set_env(Some(0.0), rain);
        let id = car(&mut bodies, [100, 22, 100]);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let start = spot(&bodies, id)[0];
        assert!(bodies.kick(id, [180.0, 0.0, 0.0]));
        for _ in 0..720 {
            bodies.drive(id, -1.0, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            if the(&bodies, id).vel[0] < 1.0 {
                return (spot(&bodies, id)[0] - start) * 0.1;
            }
        }
        panic!("failed to stop");
    };
    let dry = stop(0.0, &[]);
    let wet = stop(1.0, &[]);
    let paint = stop(1.0, &[[0, 101, 999, 101, 1], [0, 117, 999, 117, 1]]);
    let bus = stop(1.0, &[[0, 109, 999, 109, 8]]);
    let worn = stop(1.0, &[[0, 109, 999, 109, 13 | 31 << 24]]);
    eprintln!("18 m/s braking, dry {dry:.2} m, wet {wet:.2} m, wet transit {bus:.2} m, wet worn {worn:.2} m, wet lines {paint:.2} m");
    // Simcade handling targets at 18 m/s. Keep each stop within one metre
    // of its intended mark, even if grip on every surface drifts together.
    for (surface, metres, target) in [("dry", dry, 13.0), ("wet", wet, 18.0), ("transit", bus, 21.0)] {
        assert!((metres - target).abs() <= 1.0, "{surface} stop {metres:.2} m, expected {target} ± 1 m");
    }
    assert!(wet < bus && bus < paint && wet < worn);
    assert!(dry < wet && paint > 1.1 * wet);
}

#[test]
fn blast_hands_only_the_cut_tyre_to_the_voxel_floor_on_the_next_step() {
    let _street = street(0, &[]);
    for paged in [false, true] {
        let mut bodies = Bodies::new();
        let id = car(&mut bodies, [100, 22, 100]);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        let feet = &the(&bodies, id).live.as_ref().unwrap().feet;
        let centre = feet[0].surf_cell;
        assert_eq!(centre[1], 20);
        let intact = feet[1].road;
        // Same crater as a hit, without the separate impulse on the chassis.
        if paged {
            // Use the exact worker intent and its returned patch, including
            // the off-screen case where no maker has supplied this road yet.
            let [x, y, z] = centre;
            let mut store = crate::paged::Store::new(1 << 20);
            let mut patch = Vec::new();
            store.mutate(1, 0, &mut crate::Scratch::new(), &[0, x, y, z, 1, 0], &mut patch).unwrap();
            assert!(!patch.is_empty());
            bodies.ground.confirm(&patch, &store.damage).unwrap();
            assert!(bodies.ground.edits.is_empty());
        } else {
            bodies.ground.push(Edit::Ball { centre, radius: 1, kind: 0 }, false, None);
        }
        bodies.advance(STEP);
        let feet = &the(&bodies, id).live.as_ref().unwrap().feet;
        let tyre = &feet[0];
        assert_eq!(tyre.surf_cell[1], 19);
        assert!((tyre.road - 20.0).abs() < 1e-4);
        assert_eq!(tyre.rise, 0.0);
        assert!((feet[1].road - intact).abs() < 1e-4);
    }
}

#[test]
fn smoke_samples_a_blast_without_baking_every_intersected_sector() {
    let _street = street(0, &[]);
    let mut ground = Ground::new();
    ground.push(Edit::Ball { centre: [128, 20, 128], radius: 9, kind: 0 }, false, None);
    let mut cold = Vec::new();
    ground.sample_solid_box(96, 4, 96, 4, 16, 8, 16, &mut cold);
    assert_eq!(ground.mem_stats().3, 0);
    for y in 0..8 {
        for z in 0..16 {
            for x in 0..16 {
                assert_eq!(cold[(x + 16 * z + 256 * y) as usize] != 0,
                    ground.solid(96 + x * 4, 4 + y * 4, 96 + z * 4));
            }
        }
    }
}

#[test]
fn reflectors_load_one_side_then_a_cut_removes_support() {
    let _street = street(0, &[[100, 101, 900, 101, 2]]);
    let mut bodies = Bodies::new();
    let id = car(&mut bodies, [100, 22, 100]);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    assert!(bodies.kick(id, [150.0, 0.0, 0.0]));
    let mut pulses = 0;
    let mut split = 0.0f32;
    for _ in 0..60 {
        bodies.drive(id, 0.2, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(STEP);
        let b = the(&bodies, id);
        let feet = &b.live.as_ref().unwrap().feet;
        split = split.max(feet[1].surf - feet[0].surf);
        if records(&bodies.out, LIVE)
            .iter()
            .any(|r| r[7] & 64 != 0 && f32::from_bits(r[10]) == 1.0)
        {
            pulses += 1;
        }
    }
    eprintln!("split grip {split:.3}, strong pulse ticks {pulses}");
    assert!(split > 0.05 && (2..15).contains(&pulses));
    bodies.change_boxes(vec![crate::scratch::BoxRun {
        x0: 150,
        x1: 250,
        y0: 10,
        y1: 21,
        z0: 85,
        z1: 135,
        kind: 0,
    }]);
    bodies.advance(STEP);
    assert_eq!(the(&bodies, id).live.as_ref().unwrap().on, 0);
}

#[test]
fn suspension_follows_a_surveyed_hill_at_speed() {
    // A 5% grade has alternating flat and rising samples. Keep its
    // extra bounce below 1 cm/s, including the survey's rounding.
    for (spacing, limit) in [(1, 0.5), (2, 0.1)] {
        let rise = 10 / spacing as i32;
        let slope = rise as f32 * 0.01;
        let _street = street(spacing, &[]);
        let mut bodies = Bodies::new();
        let id = car(&mut bodies, [100, 26 + rise, 100]);
        run(&mut bodies, 1.5, id, [0.0; 3]);
        assert!(bodies.kick(id, [150.0, slope * 150.0, 0.0]));
        let mut peak = 0.0f32;
        for step in 0..240 {
            bodies.drive(id, 0.3, 0.0, 0.0, false, false);
            bodies.out.clear();
            bodies.advance(STEP);
            if step >= 120 {
                let b = the(&bodies, id);
                peak = peak.max((b.vel[1] - slope * b.vel[0]).abs());
                assert_eq!(b.live.as_ref().unwrap().on, 4);
            }
        }
        eprintln!("driving uphill, {rise}% grade, peak vertical speed error {peak:.4} cells/s");
        assert!(spot(&bodies, id)[0] > 350.0 && peak < limit);
    }
}

#[test]
fn damage_reduces_grip_at_just_that_tyre() {
    let _street = street(0, &[]);
    let grip = |wet: f32, health: f32| {
        let mut bodies = Bodies::new();
        bodies.set_env(Some(0.0), wet);
        let id = car(&mut bodies, [100, 22, 100]);
        run(&mut bodies, 1.0, id, [0.0; 3]);
        bodies.list[0].live.as_mut().unwrap().vehicle_mut().unwrap().wheel_health[0] = health;
        assert!(bodies.kick(id, [100.0, 0.0, 0.0]));
        bodies.advance(STEP);
        let feet = &the(&bodies, id).live.as_ref().unwrap().feet;
        [feet[0].surf, feet[1].surf]
    };
    let dry = grip(0.0, 0.4);
    let wet = grip(1.0, 0.4);
    let intact = grip(1.0, 1.0);
    assert!(dry[0] < dry[1] && wet[0] / intact[0] < dry[0] / dry[1]);
    assert_eq!(wet[1], intact[1]);
}

#[test]
fn a_roof_shelters_pavement_until_removed() {
    let _street = street(0, &[]);
    let mut bodies = Bodies::new();
    bodies.set_env(Some(0.0), 1.0);
    let id = car(&mut bodies, [100, 22, 100]);
    let mut roof = crate::scratch::BoxRun {
        x0: 80,
        x1: 170,
        y0: 72,
        y1: 74,
        z0: 80,
        z1: 145,
        kind: kind(CONCRETE, OWN),
    };
    bodies.change_boxes(vec![roof]);
    run(&mut bodies, 0.5, id, [0.0; 3]);
    let grip = |b: &Bodies| the(b, id).live.as_ref().unwrap().feet[0].surf;
    assert_eq!(grip(&bodies), 1.0);
    roof.kind = 0;
    bodies.change_boxes(vec![roof]);
    run(&mut bodies, 0.1, id, [0.1, 0.0, 0.0]);
    assert!(grip(&bodies) < 0.9);
}

#[test]
fn lane_change_feels_paint_but_stays_quieter_than_a_stud() {
    // 36 km/h with a shallow 9 degree crossing. A small change in spring
    // travel still needs to survive quantisation into thirds in LIVE.
    let _street = street(0, &[[100, 93, 300, 125, 1]]);
    let mut bodies = Bodies::new();
    let id = car(&mut bodies, [100, 22, 100]);
    run(&mut bodies, 1.0, id, [0.0; 3]);
    assert!(bodies.kick(id, [100.0, 0.0, 0.0]));
    let mut level = 0;
    for _ in 0..120 {
        bodies.drive(id, 0.1, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(STEP);
        for r in records(&bodies.out, LIVE) {
            level = level.max((f32::from_bits(r[10]) * 3.0).round() as u32);
        }
    }
    assert_eq!(level, 1);
}

/// #2325: a bridge told by its shapes is a stair of whole cells under a smooth roadway. Its painted lines and joints are cells
/// of other stuff, and each was a kerb of up to 5 cm under a wheel; and a cell taken off its top went on holding one up.
#[test]
fn a_shaped_bridge_is_smooth_across_its_lines_and_a_hole_in_it_is_a_hole() {
    let _street = street(0, &[]);
    crate::bay::landmarks(true);
    assert_eq!(crate::landmarks::load(&crate::landmarks::a_bridge(9005).encode_lnd1()), 1);
    assert_eq!(crate::bay::hero(9005, 500, 500, 20, 0), 1);
    let mut bodies = Bodies::new();
    // Up the lane beside its middle line, over four painted lines and four joints.
    let id = car(&mut bodies, [130, 62, 520]);
    run(&mut bodies, 1.5, id, [0.0; 3]);
    assert!(bodies.kick(id, [150.0, 4.5, 0.0]));
    let mut peak = 0.0f32;
    for step in 0..240 {
        bodies.drive(id, 0.3, 0.0, 0.0, false, false);
        bodies.advance(STEP);
        let b = the(&bodies, id);
        if step >= 60 {
            peak = peak.max((b.vel[1] - 0.03 * b.vel[0]).abs());
            assert_eq!(b.live.as_ref().unwrap().on, 4);
        }
    }
    let at = spot(&bodies, id);
    eprintln!("up a shaped bridge to {at:?}, peak vertical speed error {peak:.4} cells/s");
    assert!(at[0] > 420.0 && peak < 0.5, "{peak} cells/s over its lines");
    // The top cell of the deck gone from under it: down by one, and no less.
    let mut bodies = Bodies::new();
    let id = car(&mut bodies, [480, 73, 520]);
    run(&mut bodies, 1.5, id, [0.0; 3]);
    let before = spot(&bodies, id)[1];
    let gone: Vec<_> = (470..540).flat_map(|x| (505..550).map(move |z| (x, z))).map(|(x, z)| {
        let y = (60..80).rev().find(|&y| surface_kind_at(&mut bodies.ground, [x, y, z]) != 0).expect("a deck");
        crate::scratch::BoxRun { x0: x, x1: x + 1, y0: y, y1: y + 1, z0: z, z1: z + 1, kind: 0 }
    }).collect();
    bodies.change_boxes(gone);
    run(&mut bodies, 1.5, id, [0.1, 0.0, 0.0]);
    let fell = before - spot(&bodies, id)[1];
    crate::landmarks::drop_pack(9005);
    assert!((0.4..1.6).contains(&fell), "it went down {fell} cells into a hole one deep");
}

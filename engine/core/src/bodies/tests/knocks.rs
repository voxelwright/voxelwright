//! What a crash takes from a car and what it gives to what it hit (#2590): walls met at an angle, other cars, people.
use super::*;

/// How a car stood to a wall: its speed along and into it (cells a second), and how far its nose points off along it.
#[derive(Clone, Copy, Debug, Default)]
struct Way { along: f32, into: f32, off: f32 }

/// What a car's meeting with a wall came to.
#[derive(Default, Debug)]
struct Hit {
    met: Way,
    /// The hardest it came back off the wall in the first half second (cells a second).
    back: f32,
    half: Way,
    two: Way,
    /// The furthest any of its points went past the wall's face (cells).
    deep: f32,
    crushes: u32,
    /// How far its nose pitched up or down, at the most (degrees).
    tipped: f32,
    /// The hardest blow the page was told of: its speed (cells a second), and how high over the car's middle it was told (cells).
    told: (f32, f32),
}

/// What a car is driven into, 6 m tall and 1 m thick or more.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Wall {
    /// A flat concrete wall.
    Flat,
    /// A row of stucco houses as Clay St's stand (read off its tiles, #2590): each 11 m wide and 0.5 m in or out of its
    /// neighbour's line, with pilasters 0.2 m out of it and doors 0.5 m back.
    Houses,
    /// The first house after an alley: its front begins there, and its side stands across the way as far back as it is built.
    End,
    /// Houses 10 m wide with a passage 2 m wide and 5 m deep between each two, as Clay St has them. A pilaster stands 0.3 m
    /// out of the end of each.
    Passages,
}

impl Wall {
    /// How far out of the line the wall stands `u` cells along it.
    fn out(self, u: i32) -> f32 {
        if self == Wall::Flat {
            return 0.0;
        }
        if self == Wall::End {
            return if u < 0 { -DEEP } else { 0.0 };
        }
        if self == Wall::Passages {
            return match u.rem_euclid(120) { 0..4 => 3.0, 100.. => -50.0, _ => 0.0 };
        }
        let house = if u.div_euclid(110) % 2 == 0 { 0.0 } else { 5.0 };
        house + match u.rem_euclid(110) {
            0..4 | 36..40 | 70..74 => 2.0,
            50..60 => -5.0,
            _ => 0.0,
        }
    }
    fn of(self) -> Kind { if self == Wall::Flat { kind(CONCRETE, OWN) } else { kind(crate::kinds::PLASTER, OWN) } }
}

/// How a car is driven into a wall `deg` degrees off its way at `kmh`: with the driver's foot at `go`, and from half a
/// second after the blow at `then`. The wall is drawn `over` degrees over the grid: at nought along it, with the car
/// turned, and at `deg` with the car along it. `past` moves the wall along itself (cells). `turn` is how far the wheel is
/// held over from a fifth of a second after the blow, below nought away from the wall.
#[derive(Clone, Copy)]
struct Drive { car: &'static str, wall: Wall, deg: f32, kmh: f32, go: f32, then: f32, over: f32, past: i32, turn: f32 }

/// How far back the side of a house goes (cells).
const DEEP: f32 = 120.0;
/// How far Clay St runs off the grid of cells (degrees).
const CLAY: f32 = 9.4;

/// A car of the fleet, kept as a player's is, driven into a wall so.
fn into_wall(Drive { car, wall, deg, kmh, go, then, over, past, turn: steer }: Drive) -> Hit {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let low = [low[0], low[1], 4065];
    let id = if car == "turbo" { living::tests::fleet(&mut bodies, car, low) } else { pileup::page_car(&mut bodies, car, low).0 };
    living::tests::run(&mut bodies, 0.5, id, [0.0; 3]);
    assert!(bodies.keep(id, true));
    let at = living::tests::spot(&bodies, id);
    // The way the car goes, the way the wall runs and the way into it, in the world's x and z.
    let s = deg.to_radians().sin();
    let (off, tilt) = ((deg - over).to_radians().sin_cos(), over.to_radians().sin_cos());
    let (ahead, along, into) = ([off.1, off.0], [tilt.1, -tilt.0], [tilt.0, tilt.1]);
    if over != deg {
        let half = (over - deg).to_radians() * 0.5;
        assert!(bodies.place(id, at, [0.0, half.sin(), 0.0, half.cos()]));
    }
    // The wall's face lies 5 m beyond the nose along the way the car goes, and nothing of it beside the car.
    let reach = (living::tests::the(&bodies, id).size[0] as f32 * 0.5 + 50.0).max(20.0 / s);
    let on = [at[0] + ahead[0] * reach, at[2] + ahead[1] * reach];
    let mut runs = Vec::new();
    for y in 2400..2460 {
        for x in (on[0] as i32 - 600)..(on[0] as i32 + 600) {
            for z in 3900..4250 {
                let across = (x as f32 + 0.5 - on[0]) * into[0] + (z as f32 + 0.5 - on[1]) * into[1];
                let u = (x as f32 + 0.5 - on[0]) * along[0] + (z as f32 + 0.5 - on[1]) * along[1];
                if across > -wall.out(u.floor() as i32 + past) && across < if wall == Wall::End { DEEP } else { 16.0 } { runs.push(Run { x0: x, x1: x + 1, y, z, kind: wall.of() }); }
            }
        }
    }
    bodies.ground.push(Edit::Runs(runs), false, None);
    let speed = kmh / 0.36;
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [ahead[0] * speed, 0.0, ahead[1] * speed];
    let way = |bodies: &Bodies| {
        let b = living::tests::the(bodies, id);
        let f = turn(b.rot, [1.0, 0.0, 0.0]);
        Way { along: b.vel[0] * along[0] + b.vel[2] * along[1], into: b.vel[0] * into[0] + b.vel[2] * into[1], off: (f[0] * into[0] + f[2] * into[1]).atan2(f[0] * along[0] + f[2] * along[1]).to_degrees() }
    };
    let mut hit = Hit::default();
    let crushed = bodies.crushes;
    let mut struck = None;
    for frame in 0..60 * 5 {
        let before = way(&bodies);
        bodies.drive(id, if struck.is_some_and(|when| frame > when + 30) { then } else { go }, if struck.is_some_and(|when| frame > when + 12) { steer } else { 0.0 }, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        for s in super::contacts::records(&bodies.out, STRUCK).iter().filter(|s| s[0] == id) {
            let speed = f32::from_bits(s[5]);
            if speed > hit.told.0 {
                hit.told = (speed, f32::from_bits(s[3]) - living::tests::spot(&bodies, id)[1]);
            }
        }
        let b = living::tests::the(&bodies, id);
        let now = way(&bodies);
        let face = b.points.iter().map(|&p| { let w = bodies.origin.told(add(b.pos, turn(b.rot, p))); (w[0] - on[0]) * into[0] + (w[2] - on[1]) * into[1] }).fold(f32::MIN, f32::max);
        if struck.is_none() && face > -2.5 - 7.0 && before.into - now.into > before.into * 0.15 {
            struck = Some(frame);
            hit.met = before;
        }
        let Some(when) = struck else { continue };
        hit.deep = hit.deep.max(face);
        hit.tipped = hit.tipped.max(living::tests::tipped(b));
        if frame <= when + 30 { hit.back = hit.back.max(-now.into); }
        if frame == when + 30 { hit.half = now; }
        if frame == when + 120 {
            hit.two = now;
            break;
        }
    }
    hit.crushes = bodies.crushes - crushed;
    hit
}

/// Where along the row of houses it is met: every 2.7 m of two houses.
const PLACES: [i32; 8] = [0, 27, 54, 81, 110, 137, 164, 191];

/// A car that meets a street's front at up to 45 degrees scrapes on along it, wherever it meets it: it keeps most of its
/// speed along the front, its nose comes round to it, none of the front is broken into a hole that catches it, and its
/// driver's foot takes it on. Rubbing at 0.24 of what the front pushes takes 1.1 x 0.24 of the speed into it: 21 of 140
/// cells a second at 30 degrees and 60 km/h, 30 of 113 at 45. (Before #2590 each pilaster, door and house's end was met as a
/// wall across its way: in some places it stood there after two seconds, its nose up to 109 degrees round.)
#[test]
fn a_car_that_glances_off_a_row_of_houses_scrapes_on() {
    let cases: Vec<Drive> = [true, false].into_iter().flat_map(|grid| [(10.0f32, 60.0f32), (30.0, 30.0), (30.0, 60.0), (30.0, 90.0), (45.0, 60.0)].into_iter()
        .flat_map(move |(deg, kmh)| PLACES.map(|past| Drive { car: "turbo", wall: Wall::Houses, deg, kmh, go: 0.7, then: 0.7, over: if grid { 0.0 } else { deg }, past, turn: 0.0 }))).collect();
    let hits: Vec<(Drive, Hit)> = std::thread::scope(|on| cases.chunks(cases.len().div_ceil(4)).map(|c| on.spawn(move || c.iter().map(|&d| (d, into_wall(d))).collect::<Vec<_>>())).collect::<Vec<_>>().into_iter().flat_map(|t| t.join().unwrap()).collect());
    let mut wrong = String::new();
    for of in hits.chunks(PLACES.len()) {
        let Drive { deg, kmh, over, .. } = of[0].0;
        let kept = |h: &Hit| h.half.along / h.met.along;
        let mut all: Vec<f32> = of.iter().map(|(_, h)| kept(h)).collect();
        all.sort_by(f32::total_cmp);
        if all[PLACES.len() / 2] < 0.75 {
            wrong += &format!("\n  {deg} degrees, {kmh} km/h, {over} degrees over the grid: the middle place keeps {:.2} of the speed along it", all[PLACES.len() / 2]);
        }
        for (Drive { past, .. }, h) in of {
            // (At 45 degrees one place in eight is a house's end met with a whole headlamp.)
            if kept(h) < if deg > 40.0 { 0.33 } else { 0.6 } || h.half.off.abs() > 45.0 || h.two.along < 15.0 / 0.36 || h.tipped > 30.0 {
                wrong += &format!("\n  {deg} degrees, {kmh} km/h, {over} degrees over the grid, {past} cells on: {:.0} cells/s along it, {:.0} half a second on with its nose {:.0} degrees off it, {:.0} after two seconds, tipped {:.0} degrees", h.met.along, h.half.along, h.half.off, h.two.along, h.tipped);
            }
        }
    }
    assert!(wrong.is_empty(), "glances that were not scrapes:{wrong}");
}

/// A wheel whose hub is in the wall it scrapes along stands on the road beside that wall. (Its ray met the wall's cell it
/// began in and took it for the road: that side's springs were pressed home and the car went over, #2590.)
#[test]
fn a_car_that_scrapes_along_a_flat_wall_is_not_rolled_over_by_it() {
    for grid in [true, false] {
        for (deg, kmh) in [(30.0f32, 60.0f32), (45.0, 60.0), (45.0, 90.0)] {
            let hit = into_wall(Drive { car: "turbo", wall: Wall::Flat, deg, kmh, go: 0.7, then: 0.7, over: if grid { 0.0 } else { deg }, past: 0, turn: 0.0 });
            // A car leans some 5 degrees in the hardest bend, and goes over from 45 to 50.
            assert!(hit.tipped < 20.0, "{deg} degrees, {kmh} km/h, on the grid {grid}: tipped {:.0} degrees", hit.tipped);
            assert!(hit.two.along > hit.met.along * 0.9, "{deg} degrees, {kmh} km/h, on the grid {grid}: {:.0} cells/s along the wall, {:.0} two seconds on with the foot down", hit.met.along, hit.two.along);
        }
    }
}

/// Square into a wall a car stops with a short rebound, a tenth or so of its speed as cars in crash tests have, and backs
/// off at once when asked to, as it does nose in at 60 degrees.
#[test]
fn a_car_that_hits_a_wall_square_stops_and_can_back_off() {
    for (deg, kmh) in [(90.0f32, 30.0f32), (90.0, 60.0), (90.0, 90.0), (60.0, 30.0), (60.0, 60.0)] {
        for (wall, grid) in [(Wall::Flat, true), (Wall::Flat, false), (Wall::Houses, false)] {
            let hit = into_wall(Drive { car: "turbo", wall, deg, kmh, go: 0.7, then: -1.0, over: if grid { 0.0 } else { deg }, past: 0, turn: 0.0 });
            let what = format!("{wall:?} at {deg} degrees and {kmh} km/h, on the grid {grid}");
            assert!(hit.back < hit.met.into * 0.25, "{what}: thrown back at {:.0} cells/s of {:.0}", hit.back, hit.met.into);
            if deg == 90.0 { assert!(hit.half.along.hypot(hit.half.into) < hit.met.into * 0.25, "{what}: {:?} half a second on", hit.half); }
            let gone = hit.two.along.hypot(hit.two.into);
            assert!(gone > 30.0, "{what}: 1.5 s in reverse and it goes at {gone:.0} cells/s");
        }
    }
}

/// The table a change to how a car meets a wall is judged by: `cargo test --lib walls_table -- --ignored --nocapture`.
#[test]
#[ignore]
fn walls_table() {
    let cases: Vec<(Wall, bool, f32, f32)> = [(Wall::Flat, true), (Wall::Flat, false), (Wall::Houses, true), (Wall::Houses, false)].into_iter()
        .flat_map(|(wall, grid)| [10.0f32, 30.0, 45.0, 60.0, 90.0].into_iter().flat_map(move |deg| [30.0f32, 60.0, 90.0].map(|kmh| (wall, grid, deg, kmh)))).collect();
    let lines: Vec<String> = std::thread::scope(|on| cases.chunks(15).map(|cases| on.spawn(move || cases.iter().map(|&(wall, grid, deg, kmh)| {
        let many: &[i32] = if wall == Wall::Flat { &[0] } else { &PLACES };
        let hits: Vec<(Hit, Hit)> = many.iter().map(|&past| [0.0, 0.7].map(|go| into_wall(Drive { car: "turbo", wall, deg, kmh, go, then: go, over: if grid { 0.0 } else { deg }, past, turn: 0.0 }))).map(|[a, b]| (a, b)).collect();
        let span = |of: &dyn Fn(&(Hit, Hit)) -> f32| { let mut v: Vec<f32> = hits.iter().map(of).collect(); v.sort_by(f32::total_cmp); if v.len() == 1 { format!("{:.0}", v[0]) } else { format!("{:.0}/{:.0}/{:.0}", v[0], v[v.len() / 2], v[v.len() - 1]) } };
        format!("{wall:?} {} {deg:.0} deg {kmh:.0} km/h: along {} into {} | coasting, 0.5 s on: along {} nose {} back off it {} | throttle, 0.5 s: along {} nose {} 2 s: along {} nose {} | tip {} deep {} broke {}",
            if grid { "on" } else { "off" }, span(&|h| h.0.met.along), span(&|h| h.0.met.into), span(&|h| h.0.half.along), span(&|h| h.0.half.off), span(&|h| h.0.back),
            span(&|h| h.1.half.along), span(&|h| h.1.half.off), span(&|h| h.1.two.along), span(&|h| h.1.two.off), span(&|h| h.0.tipped.max(h.1.tipped)), span(&|h| h.0.deep.max(h.1.deep)), span(&|h| (h.0.crushes + h.1.crushes) as f32))
    }).collect::<Vec<_>>())).collect::<Vec<_>>().into_iter().flat_map(|t| t.join().unwrap()).collect());
    println!("{}", lines.join("\n"));
}

/// What one car's blow does to another: the speeds of both along the first one's way before and a fifth of a second
/// after, how fast the second turns then (degrees a second), and after 3 s how far it was shoved (cells) and turned.
#[derive(Default, Debug)]
struct Shoved { before: [f32; 2], after: [f32; 2], share: f32, mine: f32, turns: f32, went: f32, turned: f32, high: f32 }

/// `one` at `kmh` into `two`, which goes at `other`, square or `off` cells off its middle, from behind or into its side.
fn into_car(one: &str, two: &str, kmh: f32, other: f32, off: f32, side: bool) -> Shoved {
    use pileup::page_car;
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let (a, la, _) = page_car(&mut bodies, one, low);
    let (b, lb, wb) = page_car(&mut bodies, two, [low[0] + 200, low[1], low[2] + 60]);
    for _ in 0..60 { bodies.advance(1.0 / 60.0); }
    let (p, q) = (living::tests::spot(&bodies, a), living::tests::spot(&bodies, b));
    assert!(bodies.place(a, p, [0.0, 0.0, 0.0, 1.0]));
    let h = std::f32::consts::FRAC_1_SQRT_2;
    // (Placed by the middle of its box, not of its mass.)
    let lean = { let b = living::tests::the(&bodies, b); b.size[0] as f32 * 0.5 - b.com[0] };
    let (at, turned) = if side { ([p[0] + 30.0 + la + wb, q[1], p[2] + off + lean], [0.0, h, 0.0, h]) } else { ([p[0] + 30.0 + la + lb, q[1], p[2] + off], [0.0, 0.0, 0.0, 1.0]) };
    assert!(bodies.place(b, at, turned));
    let set = |bodies: &mut Bodies, id: u32, v: f32| { let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap(); b.vel = [v, 0.0, 0.0]; b.asleep = false; };
    set(&mut bodies, a, kmh / 0.36);
    if other != 0.0 { set(&mut bodies, b, other / 0.36); }
    let mass = |id: u32, bodies: &Bodies| 1.0 / living::tests::the(bodies, id).inv_mass;
    let (ma, mb) = (mass(a, &bodies), mass(b, &bodies));
    let yaw = |bodies: &Bodies| { let f = turn(living::tests::the(bodies, b).rot, [1.0, 0.0, 0.0]); f[2].atan2(f[0]).to_degrees() };
    let (mut told, mut hit, mut from, mut faced, mut round) = (Shoved::default(), None, [0.0f32; 3], 0.0f32, 0.0f32);
    for k in 0..400 {
        let was = [a, b].map(|id| living::tests::the(&bodies, id).vel[0]);
        let before = living::tests::spot(&bodies, b);
        let looks = yaw(&bodies);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        if hit.is_none() && living::tests::records(&bodies.out, STRUCK).iter().any(|s| s[0] == a || s[1] == a) {
            (hit, told.before, from, faced) = (Some(k), was, before, looks);
        }
        let Some(when) = hit else { continue };
        let turned = (yaw(&bodies) - faced + 540.0).rem_euclid(360.0) - 180.0;
        faced = yaw(&bodies);
        round += turned;
        let now = living::tests::spot(&bodies, b);
        told.high = told.high.max(now[1] - from[1]);
        if k == when + 12 {
            told.after = [a, b].map(|id| living::tests::the(&bodies, id).vel[0]);
            let closing = told.before[0] - told.before[1];
            // What of the closing speed the two together came to, and what each lost or won, against one lump of both.
            told.share = (told.after[1] - told.before[1]) / (closing * ma / (ma + mb));
            told.mine = (told.before[0] - told.after[0]) / (closing * mb / (ma + mb));
            told.turns = living::tests::the(&bodies, b).spin[1].to_degrees();
        }
        if k == when + 180 {
            (told.went, told.turned) = ((now[0] - from[0]).hypot(now[2] - from[2]), round);
            break;
        }
    }
    assert!(hit.is_some(), "{one} into {two}: the two never met");
    told
}

/// One car into another leaves the two as their weights and speeds say: a blow of steel on steel gives back little, so the
/// two come out near the speed of one lump of both, the heavier is shoved less, and struck off its middle it spins.
#[test]
fn a_struck_car_is_shoved_by_the_weights_and_the_speed_they_met_at() {
    let mut shoved = Vec::new();
    for (one, two) in [("toro", "parked"), ("toro", "pickup"), ("pickup", "parked")] {
        for (kmh, other) in [(60.0f32, 0.0f32), (90.0, 0.0), (90.0, 30.0), (60.0, -30.0)] {
            let s = into_car(one, two, kmh, other, 0.0, false);
            let what = format!("{one} at {kmh} km/h into {two} at {other}");
            assert!((0.8..1.3).contains(&s.share), "{what}: it wins {:.2} of what one lump of the two would", s.share);
            assert!((0.8..1.35).contains(&s.mine), "{what}: the striker loses {:.2} of what one lump of the two would", s.mine);
            assert!(s.high < 4.0, "{what}: thrown {:.1} cells up", s.high);
            if other == 0.0 && kmh == 60.0 { shoved.push(s.after[1]); }
        }
        let s = into_car(one, two, 60.0, 0.0, 14.0, true);
        assert!((20.0..200.0).contains(&s.turns.abs()), "{one} into the side of {two}, 1.4 m off its middle: it turns at {:.0} degrees a second", s.turns);
    }
    assert!(shoved[1] < shoved[0] && shoved[0] < shoved[2], "a pickup is shoved less by a car than a car is, and that less than by a pickup: {shoved:?}");
}

/// A rocket (as the page fires it: the wave, and the hole it makes) `gap` cells from the door of a car: the car's
/// greatest speed, how high it goes and how far, and whether it is whole. Broken, it is its hulk that is looked at.
fn rocket_by(name: &str, gap: f32) -> (f32, f32, f32, bool) {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let runs = (2300..2398).flat_map(|y| (3950..4200).map(move |z| Run { x0: 600, x1: 1000, y, z, kind: kind(crate::kinds::ASPHALT, OWN) })).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    let (id, _, wide) = pileup::page_car(&mut bodies, name, low);
    for _ in 0..60 { bodies.advance(1.0 / 60.0); }
    let at = living::tests::spot(&bodies, id);
    let on = [at[0] + 6.0, at[1], at[2] - wide - gap];
    bodies.shockwave_blast(on, 40.0, 8.0, 24);
    bodies.blast(on.map(|v| v.round() as i32), 12, None, false);
    let (mut fast, mut high, mut went) = (0.0f32, 0.0f32, 0.0f32);
    for _ in 0..120 {
        bodies.advance(1.0 / 60.0);
        let b = bodies.list.iter().max_by_key(|b| b.count).unwrap();
        let now = bodies.place_of(b).map(|v| v as f32);
        (fast, high, went) = (fast.max(dot(b.vel, b.vel).sqrt()), high.max(now[1] - at[1]), (now[0] - at[0]).hypot(now[2] - at[2]));
    }
    (fast, high, went, bodies.list.iter().any(|b| b.id == id))
}

/// A blast shoves a car by its weight, so that it is seen to: some 4 kg of explosive 3 m off give a square metre some
/// 600 N s, which is 2.5 m/s for a car of 1.5 t and less for a pickup of 3 t. One that breaks it throws the hulk a few
/// metres, and not over the roofs. (By its count of cells it was 0.8 m/s for both, and neither moved, #2590.)
#[test]
fn a_blast_shoves_a_car_by_its_weight() {
    let (car, high, went, whole) = rocket_by("parked", 20.0);
    assert!(whole && (15.0..50.0).contains(&car) && high < 5.0 && went > 2.0, "2 m off a car: {car:.0} cells/s, {high:.1} up, {went:.1} on, whole {whole}");
    let (pickup, _, _, whole) = rocket_by("pickup", 20.0);
    assert!(whole && pickup < car * 0.9, "2 m off a pickup: {pickup:.0} cells/s, a car {car:.0}, whole {whole}");
    let (far, ..) = rocket_by("parked", 40.0);
    assert!(far < car * 0.75, "4 m off a car: {far:.0} cells/s, {car:.0} at 2 m");
    for name in ["parked", "pickup"] {
        let (fast, high, went, whole) = rocket_by(name, 2.0);
        assert!(!whole && (10.0..100.0).contains(&went) && high < 20.0, "at the door of a {name}: {fast:.0} cells/s, {high:.1} up, {went:.1} on, whole {whole}");
    }
}

/// What became of a car that drove at a street tree: its speed along its way as it came to it, half a second and two
/// seconds after (cells a second), how far past the tree it got then (cells), how far it was tipped, and whether the stem
/// still stands.
#[derive(Debug)]
struct Treed { met: f32, half: f32, two: f32, past: f32, tipped: f32, stands: bool }

/// A tree as a tile of the city makes it: a round stem `wide` cells across under a crown, `high` over the street.
fn tree(at: [i32; 2], wide: i32, high: i32) -> Vec<Run> {
    let (stem, crown) = (kind(WOOD, OWN), kind(LEAVES, OWN));
    let r = wide as f32 * 0.5;
    let round = (high as f32 * 0.4).max(14.0) as i32;
    let mut runs = Vec::new();
    for y in 0..high {
        for dz in -round..=round {
            for dx in -round..=round {
                let far = (dx * dx + dz * dz) as f32;
                let mid = (high + (high / 2).max(18)) / 2;
                let ball = far + ((y - mid) * (y - mid)) as f32 * (round * round) as f32 / ((high - mid) * (high - mid)) as f32;
                let leaves = ball <= (round * round) as f32 && ball >= ((round - 5) * (round - 5)) as f32;
                let what = if far <= r * r && y < high - high / 8 { stem } else if leaves { crown } else { continue };
                runs.push(Run { x0: at[0] + dx, x1: at[0] + dx + 1, y: 2400 + y, z: at[1] + dz, kind: what });
            }
        }
    }
    runs
}

/// A car of 1.4 t with its foot down driven at such a tree at `kmh`, its middle `aside` cells off the stem's, `deg` over
/// the grid; from half a second after it came to it with its foot at `then`.
fn into_tree(wide: i32, high: i32, kmh: f32, (aside, deg): (f32, f32), then: f32) -> Treed {
    let mut bodies = Bodies::new();
    let low = living::tests::level(&mut bodies);
    let id = living::tests::fleet(&mut bodies, "turbo", [low[0], low[1], 4065]);
    assert!(bodies.set_mass_spec(id, super::super::ballast::MassSpec { mass: Some(1400.0), ..Default::default() }));
    living::tests::run(&mut bodies, 0.5, id, [0.0; 3]);
    assert!(bodies.keep(id, true) && bodies.breaks(id, true));
    let at = living::tests::spot(&bodies, id);
    let (s, c) = deg.to_radians().sin_cos();
    let half = -deg.to_radians() * 0.5;
    assert!(bodies.place(id, at, [0.0, half.sin(), 0.0, half.cos()]));
    let reach = 60.0;
    let on = [at[0] + c * reach - s * aside, at[2] + s * reach + c * aside];
    let foot = on.map(|v| v.floor() as i32);
    bodies.ground.push(Edit::Runs(tree(foot, wide, high)), false, None);
    let speed = kmh / 0.36;
    bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [c * speed, 0.0, s * speed];
    let along = |bodies: &Bodies| { let b = living::tests::the(bodies, id); b.vel[0] * c + b.vel[2] * s };
    let mut told = Treed { met: 0.0, half: 0.0, two: 0.0, past: 0.0, tipped: 0.0, stands: true };
    let nose = living::tests::the(&bodies, id).size[0] as f32 * 0.5;
    let mut met = None;
    for frame in 0..60 * 6 {
        let before = along(&bodies);
        bodies.drive(id, if met.is_some_and(|when| frame > when + 30) { then } else { 0.7 }, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let now = living::tests::spot(&bodies, id);
        told.past = (now[0] - on[0]) * c + (now[2] - on[1]) * s;
        if met.is_none() && told.past > -nose - 3.0 - before / 60.0 {
            (met, told.met) = (Some(frame), before);
        }
        let Some(when) = met else { continue };
        told.tipped = told.tipped.max(living::tests::tipped(living::tests::the(&bodies, id)));
        if frame == when + 30 { told.half = along(&bodies); }
        if frame == when + 120 { told.two = along(&bodies); break; }
    }
    told.stands = bodies.ground.kind(foot[0], 2408, foot[1]) != 0;
    told
}

/// Where a car meets a tree: its middle so far off the stem's (cells), and so many degrees over the grid.
const MEETS: [(f32, f32); 6] = [(0.0, 0.0), (4.0, 0.0), (8.0, 0.0), (-8.0, 0.0), (0.0, 20.0), (7.0, 40.0)];

/// A sapling 4 to 5.5 m high breaks before a car at 60 km/h as its thin trunk would, wherever on its front the car meets
/// it: it costs a few km/h, its crown goes over to the side and the car drives on. (It took all of the speed at any speed,
/// and the car stood under it with the foot down. Three cells wide, it also went between the car's points, #2590.)
#[test]
fn a_young_street_tree_breaks_and_the_car_drives_on() {
    let mut wrong = String::new();
    for high in [39, 56] {
        for kmh in [60.0f32, 90.0] {
            for at in MEETS {
                let t = into_tree(3, high, kmh, at, 0.7);
                if t.half < t.met * 0.9 || t.two < t.met || t.tipped > 25.0 || t.stands {
                    wrong += &format!("\n  {high} cells high at {kmh} km/h, {at:?}: {t:?}");
                }
            }
        }
    }
    let [thin, thick] = [39, 56].map(|high| into_tree(3, high, 60.0, MEETS[0], 0.7).half);
    assert!(wrong.is_empty() && thick < thin - 10.0, "a taller one costs more: {thick:.0} cells/s left of it, {thin:.0} of the low one; and trees that did not break:{wrong}");
}

/// A tree 12 m high stops a car at 60 km/h, and one of 5.5 m a car at walking pace. It stands there unhurt, nothing of it
/// comes down on the car, and the car can back off.
#[test]
fn a_big_tree_stops_a_car_and_stands() {
    for (wide, high, kmh) in [(5, 121, 60.0f32), (5, 121, 90.0), (5, 90, 30.0), (3, 56, 15.0)] {
        for at in MEETS {
            let t = into_tree(wide, high, kmh, at, -1.0);
            // (At 90 km/h a corner of it goes by the stem.)
            assert!(t.stands && t.half < t.met * 0.25 && (t.two < -25.0 || kmh > 60.0), "{wide} wide, {high} high at {kmh} km/h, {at:?}: {t:?}");
        }
    }
}

/// The solver's core keeps the cells of the city's own trees while the page draws their stems (#2647): a plane 9 m high
/// that a survey tile makes stops a car at 40 km/h. The same core told that the stems are drawn, which only the
/// makers of the picture are, has nothing there to meet.
#[test]
fn a_surveyed_tree_stops_a_car_in_the_core_that_keeps_its_trunks() {
    let tree = [250, 162, 190, 2 | (25 << 8) | (1 << 17)];
    let drive = |drawn: bool| {
        crate::bay::reset();
        let bytes = crate::bay::tests::palm_test_pack(&[tree], 0);
        let ptr = crate::bay::room(bytes.len());
        // SAFETY: `bay::room` gives `bytes.len()` writable bytes in this thread's buffer.
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
        assert_eq!(crate::bay::load(), 1);
        crate::bay::trees::set_trunks_drawn(drawn);
        let mut bodies = Bodies::new();
        let id = living::tests::fleet(&mut bodies, "turbo", [130, 104, 153]);
        assert!(bodies.set_mass_spec(id, super::super::ballast::MassSpec { mass: Some(1400.0), ..Default::default() }));
        living::tests::run(&mut bodies, 0.5, id, [0.0; 3]);
        assert!(bodies.keep(id, true) && bodies.breaks(id, true));
        assert_eq!(bodies.ground.solid(250, 110, 162), !drawn);
        bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [40.0 / 0.36, 0.0, 0.0];
        living::tests::run(&mut bodies, 1.2, id, [0.3, 0.0, 0.0]);
        let on = living::tests::spot(&bodies, id)[0];
        crate::bay::reset();
        on
    };
    let (kept, left_out) = (drive(false), drive(true));
    assert!(kept < 235.0 && left_out > 250.0, "the car's middle got to x {kept:.0} with the trunk and {left_out:.0} without it, at 250");
}

/// A driver who holds the throttle and steers away comes off a wall met at 60 degrees, or square: the car stopped with its
/// nose flat on it, and nothing but reverse got it off (#2590). With the wheel straight it stands there as it did.
#[test]
fn a_driver_who_steers_away_comes_off_a_wall() {
    for (wall, deg, kmh) in [(Wall::Flat, 60.0f32, 30.0f32), (Wall::Flat, 60.0, 60.0), (Wall::Houses, 60.0, 60.0), (Wall::Flat, 70.0, 60.0), (Wall::Flat, 90.0, 60.0)] {
        for grid in [true, false] {
            let hit = into_wall(Drive { car: "turbo", wall, deg, kmh, go: 0.7, then: 0.7, over: if grid { 0.0 } else { deg }, past: 0, turn: -1.0 });
            let what = format!("{wall:?} at {deg} degrees and {kmh} km/h, on the grid {grid}: {hit:?}");
            assert!(hit.half.along.hypot(hit.half.into) < hit.met.into * 0.7, "it is still stopped by it: {what}");
            assert!(hit.two.along.hypot(hit.two.into) > 30.0 && hit.two.along > 0.0 && hit.two.into < 5.0 && hit.tipped < 20.0, "{what}");
        }
    }
    let held = into_wall(Drive { car: "turbo", wall: Wall::Flat, deg: 90.0, kmh: 60.0, go: 0.7, then: 0.7, over: 0.0, past: 0, turn: 0.0 });
    assert!(held.two.along.hypot(held.two.into) < 5.0, "with the wheel straight: {held:?}");
}

/// Clay St runs 9.4 degrees off the grid of cells. Its walls were read as if they ran along it, and at 45 degrees a car stood
/// nose in at the wall on one side of the street with the driver's foot down (#2590).
#[test]
fn a_car_turns_along_a_wall_that_runs_a_little_off_the_grid() {
    let mut wrong = String::new();
    for car in ["turbo", "toro", "raked"] {
        for (deg, kmh) in [(30.0f32, 60.0f32), (45.0, 60.0), (45.0, 90.0)] {
            for over in [CLAY, -CLAY] {
                let hit = into_wall(Drive { car, wall: Wall::Flat, deg, kmh, go: 0.7, then: 0.7, over, past: 0, turn: 0.0 });
                if hit.two.along < hit.met.along * 0.7 || hit.tipped > 25.0 {
                    wrong += &format!("\n  {car}, {deg} degrees, {kmh} km/h, {over} over the grid: {:.0} cells/s along it, {:.0} two seconds on, tipped {:.0} degrees", hit.met.along, hit.two.along, hit.tipped);
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong}");
}

/// A car that goes along the houses at 10 degrees goes on past the end of the next one after a passage, which is in the way
/// of less than half of its width. (`Front` took the end for the front and turned the touches on the front to face the car:
/// with 0.2 to 0.6 m of a house in the way it stood still in one step, in 22 of the 157 places it met Clay St's walls, #2590.)
#[test]
fn a_car_goes_past_the_end_of_a_house_that_has_less_than_half_of_it() {
    let cases: Vec<Drive> = ["raked", "turbo"].into_iter().flat_map(|car| [60.0f32, 90.0].into_iter().flat_map(move |kmh| [0.0f32, CLAY, -CLAY].into_iter()
        .flat_map(move |over| (0..120).step_by(10).map(move |past| Drive { car, wall: Wall::Passages, deg: 10.0, kmh, go: 0.7, then: 0.7, over, past, turn: 0.0 })))).collect();
    let all = cases.len();
    let wrong: Vec<String> = std::thread::scope(|on| cases.chunks(all.div_ceil(4)).map(|c| on.spawn(move || c.iter().filter_map(|&d| {
        let (Drive { car, kmh, over, past, .. }, hit) = (d, into_wall(d));
        (hit.half.along < hit.met.along * 0.5 || hit.tipped > 30.0).then(|| format!("\n  {car} at {kmh} km/h, {over:+} degrees over the grid, {past} cells on: {:.0} cells/s along it, {:.0} half a second on, tipped {:.0} degrees", hit.met.along, hit.half.along, hit.tipped))
    }).collect::<Vec<_>>())).collect::<Vec<_>>().into_iter().flat_map(|t| t.join().unwrap()).collect());
    assert!(wrong.is_empty(), "{} of {all} stopped by the end of a house:{}", wrong.len(), wrong.concat());
}

/// The side of the first house after an alley takes a car's speed, and no longer throws it on its side: the bumper met it
/// first, half a metre under the car's middle, and took the whole blow there (#2590).
#[test]
fn a_house_after_an_alley_does_not_roll_a_car_over() {
    let mut wrong = String::new();
    for (deg, kmh) in [(30.0f32, 90.0f32), (45.0, 60.0), (45.0, 90.0)] {
        for past in [-9, -6, -3, 0, 3, 6, 9] {
            let hit = into_wall(Drive { car: "raked", wall: Wall::End, deg, kmh, go: 0.7, then: 0.7, over: CLAY, past, turn: 0.0 });
            if hit.tipped > 25.0 {
                wrong += &format!("\n  {deg} degrees, {kmh} km/h, {past} cells on: tipped {:.0} degrees", hit.tipped);
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong}");
}

/// The wall pushes a car at the height of its middle, but the page is told of the blow where the bumper came to it: told half a
/// metre up, one hit on a pole at 140 km/h was three times as hard on the windscreen and broke it out (#2590).
#[test]
fn a_blow_on_a_wall_is_told_of_at_the_bumper() {
    for (deg, over) in [(90.0f32, 0.0f32), (45.0, CLAY)] {
        let hit = into_wall(Drive { car: "raked", wall: Wall::Flat, deg, kmh: 60.0, go: 0.7, then: 0.7, over, past: 0, turn: 0.0 });
        assert!(hit.told.0 > 50.0 && hit.told.1 < -3.0, "at {deg} degrees it was told of at {:.0} cells/s, {:.1} cells over its middle", hit.told.0, hit.told.1);
    }
}

/// A glancing impact (10-30 degrees, outer 25-55 cm of bumper) against the corner of the first house after an alley
/// deflects and slides cleanly around the corner onto the street frontage instead of stopping the car dead (#2590).
/// A deep center-nose hit on the alley-side wall still stops the car cleanly, and a 1-cell thin fence end never lets
/// a car slide through it.
#[test]
fn a_glancing_hit_on_an_alley_end_corner_slides_round_it() {
    let mut wrong = String::new();
    // Choose `past` from the exact geometric bumper overlap (`overlap` cells of outer fender into the alley-end wall):
    // for a car of half-width ~9.5 cells approaching at `deg`, `u_corner = (overlap - 9.5) / sin(deg)` and `past = -u_corner`.
    for (deg, kmh) in [(10.0f32, 60.0f32), (20.0, 60.0), (30.0, 60.0), (20.0, 90.0), (30.0, 90.0)] {
        let s = deg.to_radians().sin();
        for over in [0.0f32, CLAY, -CLAY] {
            for overlap in [2.5f32, 4.0, 5.5] {
                let past = ((9.5 - overlap) / s).round() as i32;
                let hit = into_wall(Drive { car: "raked", wall: Wall::End, deg, kmh, go: 0.7, then: 0.7, over, past, turn: 0.0 });
                let kept = hit.half.along / hit.met.along.max(1.0);
                let two_speed = hit.two.along.hypot(hit.two.into);
                // Must keep >= 50% forward speed past the corner, never spin nose-in into the alley (`off <= 30 deg`),
                // keep rolling cleanly 2 s on (`two_speed >= 35 km/h` and `two.along > 0`), and never tip over.
                if kept < 0.50 || hit.half.off > 30.0 || hit.two.along <= 0.0 || two_speed < 35.0 / 0.36 || hit.tipped > 25.0 {
                    wrong += &format!(
                        "\n  {deg:.0} deg, {kmh:.0} km/h, over {over:+.1}, overlap {overlap:.1} cells (past {past}): met {:.0}, half {:.0} ({:.2}), two ({:.0}, {:.0}) speed {:.0}, off {:.0} deg, tipped {:.0} deg",
                        hit.met.along, hit.half.along, kept, hit.two.along, hit.two.into, two_speed, hit.half.off, hit.tipped
                    );
                }
            }
        }
    }
    // Also verify balanced sedan ("turbo") at 10-30 deg on Clay St off-grid alignment.
    for (deg, kmh) in [(10.0f32, 60.0f32), (20.0, 60.0), (30.0, 90.0)] {
        let past = ((9.5 - 4.0) / deg.to_radians().sin()).round() as i32;
        let hit = into_wall(Drive { car: "turbo", wall: Wall::End, deg, kmh, go: 0.7, then: 0.7, over: CLAY, past, turn: 0.0 });
        let kept = hit.half.along / hit.met.along.max(1.0);
        if kept < 0.50 || hit.half.off > 30.0 || hit.two.along < 25.0 / 0.36 || hit.tipped > 25.0 {
            wrong += &format!(
                "\n  turbo {deg:.0} deg, {kmh:.0} km/h, over {CLAY:+.1}: met {:.0}, half {:.0} ({:.2}), two {:.0}, off {:.0} deg, tipped {:.0} deg",
                hit.met.along, hit.half.along, kept, hit.two.along, hit.half.off, hit.tipped
            );
        }
    }
    // Deep center-nose impact into the alley-side wall (past = -4 => >10 cells overlap) must still stop the car.
    let dead_on = into_wall(Drive { car: "raked", wall: Wall::End, deg: 20.0, kmh: 60.0, go: 0.7, then: 0.0, over: CLAY, past: -4, turn: 0.0 });
    assert!(
        dead_on.half.along < dead_on.met.along * 0.35,
        "center-nose alley-end impact must still stop the car (met {:.0}, half {:.0})",
        dead_on.met.along, dead_on.half.along
    );
    assert!(wrong.is_empty(), "alley-end corner glances that stopped or tipped:{wrong}");
}

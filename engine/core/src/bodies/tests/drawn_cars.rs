//! The street's own cars, which only the page moves, are solid to a ragdoll (drawn.rs, #1405): somebody run down went
//! through the next car along, as nothing in the solver knew of it.
use super::*;
use crate::ragdoll::BoneId;

const DT: f32 = 1.0 / 60.0;
/// Where the road's top is (`living::tests::level`).
const ROAD: f32 = 2400.0;

/// A drawn car as the page has it: where its middle stands on the road, how it is turned, how fast it goes.
#[derive(Clone)]
struct Drawn {
    rows: Vec<[f32; 4]>,
    size: [usize; 3],
    at: [f32; 3],
    rot: Q,
    vel: V,
}

impl Drawn {
    /// Like the tests' own car, with its nose `ahead` along its own x from `at`.
    fn new(at: [f32; 3], yaw: f32, speed: f32) -> Drawn {
        let mut bodies = Bodies::new();
        let low = living::tests::level(&mut bodies);
        let id = living::tests::car(&mut bodies, low);
        let b = living::tests::the(&bodies, id);
        let (mx, mz) = (b.size[0] as f32 / 2.0, b.size[2] as f32 / 2.0);
        let rows = (0..b.size[1]).map(|y| {
            let mut row = [f32::MAX, f32::MIN, f32::MAX, f32::MIN];
            for z in 0..b.size[2] {
                for x in 0..b.size[0] {
                    if b.cells[b.at(x, y, z)] != 0 {
                        let (x, z) = (x as f32 - mx, z as f32 - mz);
                        row = [row[0].min(x), row[1].max(x + 1.0), row[2].min(z), row[3].max(z + 1.0)];
                    }
                }
            }
            if row[0] > row[1] { [0.0; 4] } else { row }
        }).collect();
        let rot = living::surface::about(1, yaw);
        Drawn { rows, size: b.size, at, rot, vel: turn(rot, [speed, 0.0, 0.0]) }
    }

    fn words(&self) -> Vec<f32> {
        let mut out = vec![self.at[0], self.at[1], self.at[2], self.rot[0], self.rot[1], self.rot[2], self.rot[3], self.vel[0], self.vel[1], self.vel[2], self.rows.len() as f32];
        out.extend(self.rows.iter().flatten());
        out
    }

    fn goes(&mut self) { self.at = add(self.at, scale(self.vel, DT)) }

    /// A place of the world, in the car's own axes from its middle on the road.
    fn local(&self, p: [f32; 3]) -> V { back(self.rot, sub(p, self.at)) }

    /// Told by its cells' outline and not by the solver.
    fn holds(&self, p: [f32; 3]) -> bool {
        let [x, y, z] = self.local(p);
        y >= 0.0 && self.rows.get(y as usize).is_some_and(|r| x >= r[0] && x < r[1] && z >= r[2] && z < r[3])
    }
}

fn bones(bodies: &Bodies, id: u32) -> Vec<(V, V, f32)> {
    bodies.ragdolls.iter().find(|r| r.id == id).expect("the ragdoll is there").ragdoll.bones.iter().map(|b| (bodies.origin.told(b.pos), b.vel, b.mass)).collect()
}

/// The middle of somebody's mass, and how fast it goes.
fn middle(bones: &[(V, V, f32)]) -> (V, V) {
    let m: f32 = bones.iter().map(|b| b.2).sum();
    let mean = |of: fn(&(V, V, f32)) -> V| bones.iter().fold([0.0f32; 3], |s, b| add(s, scale(of(b), b.2 / m)));
    (mean(|b| b.0), mean(|b| b.1))
}

/// What became of them: as `crashes::RunDown`.
#[derive(Debug, Default)]
struct Went { high: f32, fastest: f32, deep: f32, kicked: f32 }

/// When the car is in the solver and not drawn, in frames from the blow: from, to. And for how many frames after it came to
/// life, and before it was let go, the page told of the drawn one too (below none: frames with neither).
#[derive(Clone, Copy)]
struct Lives { from: usize, to: usize, both: i32 }

/// Somebody run down by a drawn car at `speed`, struck as the page strikes them, for two seconds, by a car that keeps going
/// as the street's does; and `lives` for some of it.
fn run_down(speed: f32, ahead: f32, aside: f32, yaw: f32, lives: Option<Lives>) -> Went {
    let mut bodies = Bodies::new();
    living::tests::level(&mut bodies);
    let mut car = Drawn::new([2000.0, ROAD, 4075.0], yaw, speed);
    let way = turn(car.rot, [1.0, 0.0, 0.0]);
    let at = add(car.at, turn(car.rot, [ahead - car.size[0] as f32 / 2.0, 0.0, aside - car.size[2] as f32 / 2.0]));
    let id = bodies.ragdoll_spawn(at, yaw);
    let push = 55.0 * speed.min(60.0);
    assert!(bodies.ragdoll_hit(id, BoneId::Pelvis.index() as u32, [push * way[0], push * 0.15, push * way[2]], 0.0));
    let (stood, _) = middle(&bones(&bodies, id));
    let (mut went, mut was, mut live) = (Went::default(), [0.0f32; 2], None);
    for frame in 0..120 {
        car.goes();
        if let Some(l) = lives {
            if frame == l.from {
                // As traffic-wake.ts has it: the same cells, set where the drawn one is and going as it goes.
                let woke = living::tests::car(&mut bodies, [100, 2403, 4055]);
                let com = living::tests::the(&bodies, woke).com;
                let off = turn(car.rot, sub(com, [car.size[0] as f32 / 2.0, 0.0, car.size[2] as f32 / 2.0]));
                assert!(bodies.place(woke, add(car.at, off), car.rot) && bodies.kick(woke, car.vel));
                live = Some(woke);
            }
            if frame == l.to {
                let woke = live.take().unwrap();
                let b = living::tests::the(&bodies, woke);
                let off = turn(b.rot, sub(b.com, [car.size[0] as f32 / 2.0, 0.0, car.size[2] as f32 / 2.0]));
                let at = bodies.origin.told(sub(b.pos, off));
                (car.at, car.rot) = ([at[0], ROAD, at[2]], living::surface::about(1, yaw));
                assert!(bodies.vanish(woke));
            }
        }
        let drawn = lives.is_none_or(|l| {
            let (f, from, to) = (frame as i32, l.from as i32, l.to as i32);
            f < from + l.both || f >= to - l.both
        });
        assert_eq!(bodies.set_drawn_cars(&if drawn { car.words() } else { Vec::new() }), Some(drawn as usize));
        if let Some(woke) = live { bodies.drive(woke, 0.4, 0.0, 0.0, false, false); }
        bodies.advance(DT);
        if let Some(woke) = live {
            // (Where the one in the solver is now, for whoever judges and for the page's drawn one.)
            let b = living::tests::the(&bodies, woke);
            let off = turn(b.rot, sub(b.com, [car.size[0] as f32 / 2.0, 0.0, car.size[2] as f32 / 2.0]));
            (car.at, car.rot) = (bodies.origin.told(sub(b.pos, off)), b.rot);
        }
        let all = bones(&bodies, id);
        assert!(all.iter().all(|b| b.0.iter().chain(&b.1).all(|v| v.is_finite())), "lost after {frame} frames");
        let (at, v) = middle(&all);
        went.high = went.high.max(at[1] - stood[1]);
        went.fastest = went.fastest.max(dot(v, v).sqrt());
        let hips = all[BoneId::Pelvis.index()].1[1];
        if frame >= 18 { went.kicked = went.kicked.max(hips - was[0].max(0.0)); }
        was = [was[1], hips];
        let inside: Vec<_> = all.iter().filter(|b| car.holds(b.0)).collect();
        if inside.len() > 2 {
            let x = inside.iter().map(|b| car.local(b.0)[0]).sum::<f32>() / inside.len() as f32;
            went.deep = went.deep.max(0.5 - x / car.size[0] as f32);
        }
    }
    went
}

/// What holds for a car in the solver (`crashes::somebody_run_down_is_not_thrown_over_the_roofs`) holds for a drawn one.
fn thrown_as_by_a_car(went: &Went, speed: f32, what: &str) {
    assert!(went.deep < 0.6, "{what}: driven through, {:.2} of the car's length behind its nose", went.deep);
    assert!(went.high < 13.0, "{what}: their middle went up {:.1} cells", went.high);
    assert!(went.fastest > speed * 0.5 && went.fastest < speed * 1.5, "{what}: they went at {:.0} cells/s, the car at {speed:.0}", went.fastest);
    assert!(went.kicked < 100.0, "{what}: kicked up at {:.0} cells/s", went.kicked);
}

#[test]
fn a_drawn_car_runs_somebody_down_as_a_simulated_one_does() {
    let mut worst = Went::default();
    for kmh in [20.0f32, 35.0, 50.0] {
        for (yaw, ahead) in [(0.0f32, 44.0f32), (0.6, 42.0), (-2.2, 40.0), (1.57, 36.0)] {
            for aside in [9.0f32, 4.0, 15.0] {
                let speed = kmh / 0.36;
                let went = run_down(speed, ahead, aside, yaw, None);
                thrown_as_by_a_car(&went, speed, &format!("{kmh} km/h at {ahead}, {aside}, turned {yaw}"));
                worst = Went { high: worst.high.max(went.high), fastest: worst.fastest.max(went.fastest / speed), deep: worst.deep.max(went.deep), kicked: worst.kicked.max(went.kicked) };
            }
        }
    }
    println!("run down by a drawn car: {worst:.2?} at most (its speed as a share of the car's)");
}

/// A traffic car comes to life as it meets them, and goes back to being drawn: for a frame or a few there are two of it in
/// one place, or none. It strikes once, and nobody goes through it.
#[test]
fn a_car_that_comes_to_life_under_somebody_does_not_strike_twice() {
    let speed = 40.0 / 0.36;
    let mut worst = Went::default();
    for from in [0usize, 2, 6, 15, 40] {
        for both in [5i32, 1, 0, -2] {
            for aside in [9.0f32, 4.0] {
                let went = run_down(speed, 44.0, aside, 0.0, Some(Lives { from, to: from + 30, both }));
                thrown_as_by_a_car(&went, speed, &format!("alive from frame {from}, both {both}, at {aside}"));
                worst = Went { high: worst.high.max(went.high), fastest: worst.fastest.max(went.fastest / speed), deep: worst.deep.max(went.deep), kicked: worst.kicked.max(went.kicked) };
            }
        }
    }
    println!("by a car that comes to life: {worst:.2?} at most");
}

/// Somebody thrown across the road meets the traffic there: a car that crosses in front of them, one that stands, and none
/// of them ends in it or behind it without having gone over it.
#[test]
fn nobody_flies_through_the_next_car_along() {
    for (speed, what) in [(0.0f32, "one that stands"), (110.0, "one that crosses")] {
        for k in 0..6 {
            let mut bodies = Bodies::new();
            living::tests::level(&mut bodies);
            // It goes along z, and they along x into its side, 30 cells off, at hip height or a little over.
            let mut car = Drawn::new([2040.0, ROAD, 4075.0 - speed * 0.3 + k as f32 * 4.0 - 8.0], -std::f32::consts::FRAC_PI_2, speed);
            let id = bodies.ragdoll_spawn([2000.0, ROAD + 1.0, 4075.0], 0.0);
            assert!(bodies.ragdoll_hit(id, BoneId::Chest.index() as u32, [1.0, 0.0, 0.0], 0.0));
            for b in &mut bodies.ragdolls.last_mut().unwrap().ragdoll.bones { b.vel = [110.0, 10.0, 0.0]; }
            let (mut inside, mut most, mut fastest, mut met) = (0, 0, 0.0f32, false);
            for _ in 0..90 {
                car.goes();
                bodies.set_drawn_cars(&car.words());
                bodies.advance(DT);
                let all = bones(&bodies, id);
                let deep = all.iter().filter(|b| car.holds(b.0)).count();
                inside = if deep > 4 { inside + 1 } else { 0 };
                most = most.max(inside);
                let (at, v) = middle(&all);
                fastest = fastest.max(dot(v, v).sqrt());
                met |= car.local(at)[2].abs() < 16.0 && car.local(at)[0].abs() < 22.0;
            }
            assert!(met, "{what}, {k}: they met");
            assert!(most < 4, "{what}, {k}: five bones and more were in it for {most} frames on end");
            assert!(fastest < 190.0, "{what}, {k}: they left it at {fastest:.0} cells/s");
        }
    }
}

/// A car in the solver that has run deep into the end of a drawn bus is not that bus: whoever lies on its other end still
/// lies there. Any car with its middle inside had taken the whole bus for itself.
#[test]
fn another_car_run_into_a_bus_leaves_the_bus_there() {
    let mut bodies = Bodies::new();
    living::tests::level(&mut bodies);
    let mut bus = Drawn::new([2000.0, ROAD, 4075.0], 0.0, 0.0);
    for row in bus.rows.iter_mut().filter(|r| r[1] > r[0]) { (row[0], row[1]) = (-60.0, 60.0) }
    let other = living::tests::car(&mut bodies, [100, 2403, 4055]);
    let b = living::tests::the(&bodies, other);
    let off = sub(b.com, [b.size[0] as f32 / 2.0, 0.0, b.size[2] as f32 / 2.0]);
    assert!(bodies.place(other, add([2045.0, ROAD, 4075.0], off), bus.rot));
    let id = bodies.ragdoll_spawn([1955.0, ROAD + 10.5, 4075.0], 0.0);
    assert!(bodies.ragdoll_hit(id, BoneId::Chest.index() as u32, [0.0, -3000.0, 0.0], 0.0));
    for _ in 0..120 {
        assert_eq!(bodies.set_drawn_cars(&bus.words()), Some(1));
        bodies.advance(DT);
    }
    let up = bones(&bodies, id)[BoneId::Pelvis.index()].0[1] - ROAD;
    assert!(up > 5.0, "they lie on the bus, hips {up:.1} up");
}

/// One at rest on a drawn car's roof comes down when it drives off, and when the page tells of it no more.
#[test]
fn whoever_lies_on_a_drawn_car_wakes_as_it_goes() {
    for how in ["drives off", "is not told of", "is told away"] {
        let mut bodies = Bodies::new();
        living::tests::level(&mut bodies);
        let mut car = Drawn::new([2000.0, ROAD, 4075.0], 0.0, 0.0);
        let id = bodies.ragdoll_spawn([1999.0, ROAD + 10.5, 4075.0], 0.0);
        assert!(bodies.ragdoll_hit(id, BoneId::Chest.index() as u32, [0.0, -3000.0, 0.0], 0.0));
        let pelvis = |bodies: &Bodies| bones(bodies, id)[BoneId::Pelvis.index()].0[1];
        let mut rested = false;
        for _ in 0..28 * 60 {
            bodies.set_drawn_cars(&car.words());
            bodies.advance(DT);
            if bodies.ragdolls.iter().find(|r| r.id == id).unwrap().resting() { rested = true; break }
        }
        assert!(rested && pelvis(&bodies) > ROAD + 5.0, "{how}: they came to rest on it: {rested}, hips {:.1} up", pelvis(&bodies) - ROAD);
        for frame in 0..90 {
            if how == "drives off" { car.vel = [(frame as f32 * 4.0).min(200.0), 0.0, 0.0]; car.goes(); }
            match how { "is not told of" => {}, "is told away" => { bodies.set_drawn_cars(&[]); } _ => { bodies.set_drawn_cars(&car.words()); } }
            bodies.advance(DT);
        }
        assert!(pelvis(&bodies) < ROAD + 5.0, "{how}: they came down, hips {:.1} up", pelvis(&bodies) - ROAD);
    }
}

/// Words that are no cars leave none, and do not hurt what is there.
#[test]
fn words_that_are_no_cars_are_not_taken() {
    let mut bodies = Bodies::new();
    let car = Drawn::new([2000.0, ROAD, 4075.0], 0.0, 0.0).words();
    let with = |k: usize, v: f32| { let mut w = car.clone(); w[k] = v; w };
    assert_eq!(bodies.set_drawn_cars(&car), Some(1));
    for (what, words) in [
        ("cut short", car[..car.len() - 1].to_vec()), ("no place", with(0, f32::NAN)), ("no turn", with(6, 0.0)), ("no rows", with(10, 0.0)),
        ("too many rows", with(10, 1e9)), ("a row that is no number", with(12, f32::INFINITY)), ("too many", car.repeat(33)),
    ] {
        assert_eq!(bodies.set_drawn_cars(&words), None, "{what}");
        assert_eq!(bodies.drawn.count(), 0, "{what}: none is left");
    }
    assert_eq!(bodies.set_drawn_cars(&car.repeat(32)), Some(32));
    assert_eq!(bodies.set_drawn_cars(&[]), Some(0));
}

//! Cars that strike cars hard (#72): a car at 150 km/h into a line of three, and a car that comes to life already
//! inside the one that struck it (as the street's drawn cars did, page/street.ts `wake`). Read from where the
//! bodies are: no car is left inside another, none on another's roof, and each can still be driven away.
//!
//!   cargo test --release pileup -- --nocapture
use super::living::tests::{level, shell, spot, the, tipped};
use super::*;
use crate::kinds::{OWN, STEEL, kind};

const SIZE: [usize; 3] = [48, 16, 22];
/// Overlap of two cars' outlines on the road that is a fault when it lasts (0.4 m), and at once (0.8 m): the
/// telemetry's own numbers (#64, page/recorder.ts `vehicle_overlap`).
const LASTS: f32 = 4.0;
const DEEP: f32 = 8.0;

/// A car as the street's are (the SUV of sf/cars.mjs): a steel shell 4.8 m by 2.2 m, hollow, its floor 0.2 m up and
/// its side windows open, so nothing in it is shut in; 150 km/h at the top, `tough` 280.
fn suv(bodies: &mut Bodies, low: [i32; 3]) -> u32 {
    let mut cells = shell(SIZE, kind(STEEL, OWN));
    let at = |x: usize, y: usize, z: usize| x + SIZE[0] * (z + SIZE[2] * y);
    for y in 0..2 { for z in 0..SIZE[2] { for x in 0..SIZE[0] { cells[at(x, y, z)] = 0; } } }
    for y in 9..14 { for x in 14..34 { for z in [0, SIZE[2] - 1] { cells[at(x, y, z)] = 0; } } }
    let id = bodies.spawn(cells, SIZE, low, false);
    let mut numbers = vec![0.0, 0.88, 56.0, 420.0, 0.716, 0.0, 0.0, 0.0, 0.0, 0.0, 280.0];
    for (x, z, reach, front) in [(38.56, 2.7, 5.94, true), (38.56, 19.3, 5.94, true), (9.62, 2.7, 7.09, false), (9.62, 19.3, 7.09, false)] {
        numbers.extend([x, 3.88, z, reach, front as u32 as f32, 1.0]);
    }
    assert!(bodies.motor(id, &numbers));
    id
}

/// A level plain 3 km by 200 m high over the town, as `level` is but wide: cars knocked aside stay on it. Returns
/// where a car's low corner goes.
fn plain(bodies: &mut Bodies) -> [i32; 3] {
    let runs: Vec<Run> = (2398..2400).flat_map(|y| (3000..5000).map(move |z| Run { x0: 0, x1: 30000, y, z, kind: kind(crate::kinds::ASPHALT, OWN) })).collect();
    bodies.ground.push(Edit::Runs(runs), false, None);
    [760, 2403, 4055]
}

/// How far two of the SUVs' live collision hulls on the road are into each other (cells; under 0 they are apart).
fn into(a: &Body, b: &Body) -> f32 {
    outlines(a, b, SIZE[0] as f32 * 0.5, SIZE[2] as f32 * 0.5)
}

/// How far the live collision hulls on the road of two cars are into each other (falling back to `long` and `wide`
/// half-extents when a body has no hull): uses each car's current `hull_bounds()` so legitimate physical nose/rear
/// crush from car-vs-car impacts (#1141) is not mistaken for interpenetration while real clipping still fails.
fn outlines(a: &Body, b: &Body, long: f32, wide: f32) -> f32 {
    let box_of = |body: &Body| -> (V, f32, f32) {
        if let Some((lo, hi)) = body.live.as_ref().and_then(|l| l.hull_bounds()) {
            let mid = [(lo[0] + hi[0]) * 0.5, (lo[1] + hi[1]) * 0.5, (lo[2] + hi[2]) * 0.5];
            (add(body.pos, turn(body.rot, mid)), (hi[0] - lo[0]) * 0.5, (hi[2] - lo[2]) * 0.5)
        } else {
            (body.pos, long, wide)
        }
    };
    let (ca, la, wa) = box_of(a);
    let (cb, lb, wb) = box_of(b);
    let (fa, fb) = (turn(a.rot, [1.0, 0.0, 0.0]), turn(b.rot, [1.0, 0.0, 0.0]));
    let flat = |f: V| { let l = (f[0] * f[0] + f[2] * f[2]).sqrt().max(1e-6); [f[0] / l, f[2] / l] };
    let (fa, fb) = (flat(fa), flat(fb));
    let (ra, rb) = ([-fa[1], fa[0]], [-fb[1], fb[0]]);
    let d = [cb[0] - ca[0], cb[2] - ca[2]];
    let mut gap = f32::MIN;
    for u in [fa, ra, fb, rb] {
        let reach_a = la * (fa[0] * u[0] + fa[1] * u[1]).abs() + wa * (ra[0] * u[0] + ra[1] * u[1]).abs();
        let reach_b = lb * (fb[0] * u[0] + fb[1] * u[1]).abs() + wb * (rb[0] * u[0] + rb[1] * u[1]).abs();
        gap = gap.max((d[0] * u[0] + d[1] * u[1]).abs() - reach_a - reach_b);
    }
    -gap
}

/// What was seen of a set of cars over a run: the deepest any two were into each other and the longest any two stayed
/// more than `LASTS` in (seconds), how high the highest stood over where it stands on the road, and how many broke.
#[derive(Default, Debug)]
struct Seen { deepest: f32, longest: f32, highest: f32, broke: usize }

/// Runs the solver for some seconds with `go` told to the first of `ids`, watching every pair.
fn watch(bodies: &mut Bodies, ids: &[u32], seconds: f32, go: f32, stands: f32, seen: &mut Seen, streaks: &mut Vec<f32>) {
    streaks.resize(ids.len() * ids.len(), 0.0);
    for _ in 0..(seconds * 60.0) as usize {
        bodies.drive(ids[0], go, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        let alive: Vec<Option<&Body>> = ids.iter().map(|&id| bodies.list.iter().find(|b| b.id == id && b.live.is_some())).collect();
        seen.broke = alive.iter().filter(|b| b.is_none()).count();
        for i in 0..ids.len() {
            let Some(a) = alive[i] else { continue };
            seen.highest = seen.highest.max(a.pos[1] - stands);
            for j in i + 1..ids.len() {
                let Some(b) = alive[j] else { continue };
                // Only cars at one height are in each other: one that flies over another is not.
                let deep = if (a.pos[1] - b.pos[1]).abs() < SIZE[1] as f32 { into(a, b) } else { 0.0 };
                seen.deepest = seen.deepest.max(deep);
                let streak = &mut streaks[i * ids.len() + j];
                *streak = if deep >= LASTS { *streak + 1.0 / 60.0 } else { 0.0 };
                seen.longest = seen.longest.max(*streak);
            }
        }
    }
}

/// At rest: no two outlines overlap, each car stands on the road on its wheels, and each drives away when told.
fn stands_clear_and_drives(bodies: &mut Bodies, ids: &[u32], stands: f32, what: &str) {
    for (i, &a) in ids.iter().enumerate() {
        let body = the(bodies, a);
        assert!((body.pos[1] - stands).abs() < 2.0, "{what}: car {i} rests {:.1} cells off where a car stands on the road (on another's roof, or sunk)", body.pos[1] - stands);
        assert!(tipped(body) < 12.0, "{what}: car {i} rests tipped {:.0} degrees", tipped(body));
        for (j, &b) in ids.iter().enumerate().skip(i + 1) {
            let deep = into(body, the(bodies, b));
            assert!(deep < 1.0, "{what}: cars {i} and {j} rest {deep:.1} cells into each other");
        }
    }
    // Told to go, forward and then back, each moves: none is held by another.
    for (i, &id) in ids.iter().enumerate() {
        let mut went = 0.0f32;
        for go in [1.0, -1.0] {
            let start = spot(bodies, id);
            for _ in 0..90 {
                bodies.drive(id, go, 0.0, 0.0, false, false);
                bodies.out.clear();
                bodies.advance(1.0 / 60.0);
            }
            let at = spot(bodies, id);
            went = went.max(((at[0] - start[0]).powi(2) + (at[2] - start[2]).powi(2)).sqrt());
        }
        assert!(went > 20.0, "{what}: car {i} told to go for 1.5 s each way moved {went:.1} cells: it is held");
    }
}

/// Lets cars stand until they sleep, and says how high a car's middle then is.
fn settle(bodies: &mut Bodies, ids: &[u32]) -> f32 {
    for _ in 0..150 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    the(bodies, ids[0]).pos[1]
}

fn speed(bodies: &mut Bodies, id: u32, vel: V) {
    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
    (b.vel, b.asleep) = (vel, false);
}

/// Post Street (#1924). A car already pushing traffic loses speed when the
/// next car joins the line. The rear pair has no initial closing speed.
#[test]
fn a_pileup_reports_the_blow_through_the_car_already_being_pushed() {
    for (count, approach, lead, heavy) in [
        (3, 282.0, 115.0, false),
        (4, 56.6, 0.0, false),
        (3, 100.0, 0.0, true),
        (3, 282.0, 282.0, false),
    ] {
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let ids: Vec<_> = (0..count).map(|i| suv(&mut bodies, [low[0] + 60 * i, low[1], low[2]])).collect();
        settle(&mut bodies, &ids);
        let rear = ids[0];
        let x = the(&bodies, rear).pos[0];
        for (i, &id) in ids.iter().enumerate() {
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            b.pos[0] = x + i as f32 * (SIZE[0] as f32 - 0.1);
            // A light car sandwiched between two much heavier vehicles.
            if heavy && i != 1 {
                b.inv_mass *= 0.2;
                b.inv_inertia = b.inv_inertia.map(|row| scale(row, 0.2));
            }
            speed(&mut bodies, id, [if i + 1 == ids.len() { lead } else { approach }, 0.0, 0.0]);
        }
        bodies.drive(rear, 1.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(STEP);
        let after = the(&bodies, rear).vel[0];
        let hits = living::tests::records(&bodies.out, STRUCK);
        if approach == lead {
            assert!(hits.is_empty(), "travelling together without a blow: {hits:?}");
            assert!((approach - after).abs() < 1.0);
            continue;
        }
        assert!(after < approach * 0.85, "the pileup must actually slow the rear car");
        let hit = hits.iter().find(|s| s[0] == rear && s[1] == ids[1] && s[9] & 3 == 3)
            .unwrap_or_else(|| panic!("missing transmitted blow at {approach} -> {after} cells/s: {hits:?}"));
        let felt = f32::from_bits(hit[5]);
        assert!((felt - (approach - after)).abs() < 1.0, "reported {felt} for {approach} -> {after}");
        for pair in ids[..ids.len() - 1].windows(2) {
            let hit = hits.iter().find(|s| s[..2] == *pair).expect("a transmitted impact");
            let largest_loss = pair.iter().map(|&id| (approach - the(&bodies, id).vel[0]).abs()).fold(0.0, f32::max);
            let felt = f32::from_bits(hit[5]);
            assert!(felt <= largest_loss + 1.0, "pair {pair:?} reported {felt} for at most {largest_loss}");
        }
        assert!(hits.iter().any(|s| s[0] == ids[ids.len() - 2] && s[1] == ids[ids.len() - 1]),
            "the original collision must also be reported");
    }
}

/// A car at 150 km/h into the back of three parked nose to tail 0.8 m apart: the telemetry's fault (two outlines
/// 0.4 m into each other for 0.2 s, or 0.8 m at all) is never seen, none ends on another, and all four drive away.
#[test]
fn a_car_at_150_kmh_into_a_line_of_three_leaves_none_inside_another() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let ids: Vec<u32> = [0, 300, 356, 412].iter().map(|dx| suv(&mut bodies, [low[0] + dx, low[1], low[2]])).collect();
    let stands = settle(&mut bodies, &ids);
    speed(&mut bodies, ids[0], [420.0, 0.0, 0.0]);
    let (mut seen, mut streaks) = (Seen::default(), Vec::new());
    watch(&mut bodies, &ids, 4.0, 1.0, stands, &mut seen, &mut streaks);
    watch(&mut bodies, &ids, 3.0, 0.0, stands, &mut seen, &mut streaks);
    eprintln!("150 km/h into three: {seen:?}; they rest at x {:?}", ids.iter().map(|&id| bodies.list.iter().find(|b| b.id == id).map(|b| b.pos[0].round())).collect::<Vec<_>>());
    assert_eq!(seen.broke, 0, "a car of the street's toughness is whole after it");
    assert!(seen.deepest < DEEP, "two cars were {:.1} cells into each other (the telemetry's fault at {DEEP})", seen.deepest);
    assert!(seen.longest < 0.2, "two cars stayed over {LASTS} cells into each other for {:.2} s", seen.longest);
    assert!(seen.highest < SIZE[1] as f32 * 0.5, "a car rose {:.1} cells: onto another", seen.highest);
    stands_clear_and_drives(&mut bodies, &ids, stands, "150 km/h into three");
}

/// A car that comes to life with the one that struck it already in it, as the street's drawn cars did (the page
/// learns of the touch a frame or three late): 1.5 m in with both standing, and 3.3 m in with the striker still at
/// 150 km/h, which is further than out through its side (2.2 m). It is put clear ahead of what struck it, in its
/// lane: not left wedged, not put out sideways into the kerb, not lifted onto the other's roof.
///
/// And struck square from behind, it stays in its lane (#335). Of the touches between two cars those kept lay to
/// one side (`keep`), and eight rounds of pushes do not settle a car between two others: what was left over was a
/// turn, four and a half degrees on the first blow, and the car rolled 86 cells out of its lane on it.
#[test]
fn a_car_put_down_inside_another_comes_out_along_the_road() {
    for moving in [false, true] {
        let what = if moving { "woken inside a car at 150 km/h" } else { "woken inside a standing car" };
        let mut bodies = Bodies::new();
        let low = level(&mut bodies);
        let mut ids = vec![suv(&mut bodies, low)];
        // A third stands 0.8 m ahead of where the woken one is to be, as the next parked car does.
        let ahead = if moving { 15 } else { 33 };
        ids.push(suv(&mut bodies, [low[0] + ahead + 56, low[1], low[2]]));
        let stands = settle(&mut bodies, &ids);
        let at = spot(&bodies, ids[0]);
        if moving {
            speed(&mut bodies, ids[0], [420.0, 0.0, 0.0]);
        }
        // Born elsewhere, then put where it was drawn, inside the first.
        let woken = suv(&mut bodies, [low[0], low[1] + 60, low[2] + 200]);
        assert!(bodies.place(woken, [at[0] + ahead as f32, at[1] + 1.0, at[2]], [0.0, 0.0, 0.0, 1.0]));
        if moving {
            let (put, striker) = (spot(&bodies, woken), spot(&bodies, ids[0]));
            assert!(put[0] - striker[0] >= SIZE[0] as f32 && (put[2] - at[2]).abs() < 1.0, "it is put clear ahead of what struck it, in its lane ({:.1} ahead, {:.1} aside)", put[0] - striker[0], put[2] - at[2]);
            assert!(bodies.kick(woken, [330.0, 6.0, 0.0]));
        }
        ids.insert(1, woken);
        let (mut seen, mut streaks) = (Seen::default(), Vec::new());
        watch(&mut bodies, &ids, 4.0, if moving { 1.0 } else { 0.0 }, stands, &mut seen, &mut streaks);
        watch(&mut bodies, &ids, 3.0, 0.0, stands, &mut seen, &mut streaks);
        eprintln!("{what}: {seen:?}; they rest at x {:?}", ids.iter().map(|&id| bodies.list.iter().find(|b| b.id == id).map(|b| b.pos[0].round())).collect::<Vec<_>>());
        assert_eq!(seen.broke, 0, "{what}: all whole");
        assert!(seen.longest < 0.2, "{what}: two cars stayed over {LASTS} cells into each other for {:.2} s", seen.longest);
        assert!(seen.highest < SIZE[1] as f32 * 0.5, "{what}: a car rose {:.1} cells: onto another", seen.highest);
        let aside = ids.iter().map(|&id| (spot(&bodies, id)[2] - at[2]).abs()).fold(0.0, f32::max);
        assert!(aside < 12.0, "{what}: one ended {aside:.1} cells out of its lane");
        stands_clear_and_drives(&mut bodies, &ids, stands, what);
    }
}

/// Where each car of `a_car_put_down_inside_another_comes_out_along_the_road`'s scene is a second after the woken one
/// is put, in the world's cells, with every place counted from `origin` all the way through.
fn put_down_ends(moving: bool, origin: Origin) -> Vec<[f64; 3]> {
    let mut bodies = Bodies::new();
    bodies.fixed = true;
    bodies.recentre_on(origin);
    let low = level(&mut bodies);
    let ahead = if moving { 15 } else { 33 };
    let mut ids = vec![suv(&mut bodies, low), suv(&mut bodies, [low[0] + ahead + 56, low[1], low[2]])];
    settle(&mut bodies, &ids);
    let at = spot(&bodies, ids[0]);
    if moving {
        speed(&mut bodies, ids[0], [420.0, 0.0, 0.0]);
    }
    let woken = suv(&mut bodies, [low[0], low[1] + 60, low[2] + 200]);
    assert!(bodies.place(woken, [at[0] + ahead as f32, at[1] + 1.0, at[2]], [0.0, 0.0, 0.0, 1.0]));
    if moving {
        assert!(bodies.kick(woken, [330.0, 6.0, 0.0]));
    }
    ids.insert(1, woken);
    let (mut seen, mut streaks) = (Seen::default(), Vec::new());
    watch(&mut bodies, &ids, 1.0, if moving { 1.0 } else { 0.0 }, 0.0, &mut seen, &mut streaks);
    assert_eq!(bodies.origin, origin, "the origin was held");
    ids.iter().map(|&id| bodies.place_of(the(&bodies, id))).collect()
}

/// The scene of a car woken inside another ends the same wherever places are counted from (#321), the origin held
/// at each of a row of cells through the cars' road and either side of it. Worked out from places counted from the
/// origin, where two vehicles touch (hull.rs `meet`) was rounded to the step an `f32` keeps at the cars' distance
/// from it: with the origin at x 760 to 840 or 1320 the woken car ended 86 cells out of its lane, and elsewhere in it,
/// and a second after it was put the cars were 4 cells apart between origins 0 and 760. With that mended it ended 86
/// cells out at every origin, which was the contacts and not the origin (#335: the test above). Read a second in.
#[test]
fn a_car_put_down_inside_another_ends_the_same_wherever_places_are_counted_from() {
    let origins = [(0, 4055), (400, 4055), (720, 4055), (760, 4055), (800, 4055), (840, 4055), (1000, 4055), (1320, 4055), (800, 3600), (800, 3900), (800, 4300), (1320, 4500)];
    for moving in [false, true] {
        let first = put_down_ends(moving, Origin { x: origins[0].0, z: origins[0].1 });
        for &(x, z) in &origins[1..] {
            let ends = put_down_ends(moving, Origin { x, z });
            for (car, (a, b)) in first.iter().zip(&ends).enumerate() {
                let off = (0..3).map(|k| (a[k] - b[k]).powi(2)).sum::<f64>().sqrt();
                assert!(off < 1.0, "moving {moving}: with the origin at ({x}, {z}) car {car} ends {off:.1} cells from where it ends with it at {:?}: {b:?} against {a:?}", origins[0]);
            }
        }
    }
}

/// Struck other ways at 150 km/h: square in the side, half a car's width off its line, and two meeting nose to nose
/// at 108 km/h each. However they meet, none passes into another and each drives away.
#[test]
fn cars_struck_in_the_side_off_centre_and_head_on_part_cleanly() {
    let side = [0.0, std::f32::consts::FRAC_1_SQRT_2, 0.0, std::f32::consts::FRAC_1_SQRT_2];
    for (what, off, rot, back) in [("into its side", 0.0, Some(side), 0.0), ("half a width off its line", 11.0, None, 0.0), ("nose to nose", 0.0, None, -300.0)] {
        let mut bodies = Bodies::new();
        let low = plain(&mut bodies);
        let ids = vec![suv(&mut bodies, low), suv(&mut bodies, [low[0] + 300, low[1], low[2]])];
        let stands = settle(&mut bodies, &ids);
        let at = spot(&bodies, ids[1]);
        assert!(bodies.place(ids[1], [at[0], at[1], at[2] + off], rot.unwrap_or([0.0, 0.0, 0.0, 1.0])));
        speed(&mut bodies, ids[0], [if back < 0.0 { 300.0 } else { 420.0 }, 0.0, 0.0]);
        if back < 0.0 {
            speed(&mut bodies, ids[1], [back, 0.0, 0.0]);
        }
        let (mut seen, mut streaks) = (Seen::default(), Vec::new());
        watch(&mut bodies, &ids, 3.0, 1.0, stands, &mut seen, &mut streaks);
        watch(&mut bodies, &ids, 4.0, 0.0, stands, &mut seen, &mut streaks);
        eprintln!("{what}: {seen:?}; they rest at {:?}", ids.iter().map(|&id| bodies.list.iter().find(|b| b.id == id).map(|b| [b.pos[0].round(), b.pos[2].round()])).collect::<Vec<_>>());
        assert_eq!(seen.broke, 0, "{what}: both whole");
        assert!(seen.deepest < DEEP && seen.longest < 0.2, "{what}: two cars were {:.1} cells into each other, and over {LASTS} for {:.2} s", seen.deepest, seen.longest);
        assert!(seen.highest < SIZE[1] as f32 * 0.5, "{what}: a car rose {:.1} cells: onto the other", seen.highest);
        stands_clear_and_drives(&mut bodies, &ids, stands, what);
    }
}

/// One that comes down on another's roof from above stays on it: it is not thrown out sideways through the other, and
/// is pushed up only as far as the roof.
#[test]
fn a_car_let_fall_onto_another_lands_on_its_roof() {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let ids = vec![suv(&mut bodies, low)];
    let stands = settle(&mut bodies, &ids);
    let over = suv(&mut bodies, [low[0] + 6, low[1] + 40, low[2] + 2]);
    for _ in 0..180 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let (under, upper) = (the(&bodies, ids[0]), the(&bodies, over));
    eprintln!("let fall onto another: the lower at {:?}, the upper at {:?}, {:.1} over where a car stands", under.pos.map(f32::round), upper.pos.map(f32::round), upper.pos[1] - stands);
    assert!((upper.pos[1] - stands - SIZE[1] as f32 + 2.0).abs() < 4.0, "the upper rests a car's height up, on the roof ({:.1} over where a car stands)", upper.pos[1] - stands);
    assert!((upper.pos[0] - under.pos[0]).abs() < 12.0 && (upper.pos[2] - under.pos[2]).abs() < 8.0, "and over the lower still");
}

/// As the page does it on the town's main street, which climbs 6% there (test/crash-stack.mjs): the engine's own car
/// at 150 km/h reaches a drawn car, which comes to life four frames on, or eight, born in the sky and put where it
/// was drawn, the next parked car 0.8 m ahead of it. After eight the striker's middle is past the drawn car's own:
/// it is still put ahead of the striker, not left behind in it. And moved out along a hill, each keeps its height
/// over the road: put where the road is two cells higher, it sprang up and came down on the next one's roof.
#[test]
fn a_car_woken_on_a_hill_with_the_striker_in_its_place_is_not_thrown_onto_the_next() {
    for frames in [4, 8] {
        woken_on_a_hill(frames);
    }
}

fn woken_on_a_hill(frames: usize) {
    use super::living::tests::car;
    let mut bodies = Bodies::new();
    let ground = |x: i32| city::ground(x, 4070);
    let stand = |bodies: &mut Bodies, x: i32, y: i32| {
        let id = car(bodies, [x - 21, y, 4061]);
        let mut numbers = vec![0.0, 1.3, 60.0, 420.0, 0.55, 0.0, 0.0, 0.0, 0.0, 0.0, 280.0];
        for (x, z, front) in [(7.0, 1.0, false), (7.0, 17.0, false), (35.0, 1.0, true), (35.0, 17.0, true)] {
            numbers.extend([x, 3.0, z, 6.0, front as u32 as f32, !front as u32 as f32]);
        }
        assert!(bodies.motor(id, &numbers));
        id
    };
    let mut ids = vec![stand(&mut bodies, 2000, ground(2000) + 5), stand(&mut bodies, 2350, ground(2350) + 5)];
    settle(&mut bodies, &ids);
    let over = |bodies: &Bodies, id: u32| { let p = spot(bodies, id); p[1] - city::ground(p[0] as i32, 4070) as f32 };
    let stands = over(&bodies, ids[0]);
    speed(&mut bodies, ids[0], [420.0, 0.0, 0.0]);
    let step = |bodies: &mut Bodies, id: u32| { bodies.drive(id, 1.0, 0.0, 0.0, false, false); bodies.out.clear(); bodies.advance(1.0 / 60.0); };
    // Read in the world's cells: counted from the origin, which moves with the striker, its x never got there (#321).
    while spot(&bodies, ids[0])[0] + 21.0 < 2279.0 { step(&mut bodies, ids[0]); }
    let woken = stand(&mut bodies, 2300, ground(2300) + 3000);
    let com = sub(spot(&bodies, woken), [2279.0, (ground(2300) + 3000) as f32, 4061.0]);
    for _ in 0..frames { step(&mut bodies, ids[0]); }
    let was = spot(&bodies, ids[0])[0];
    assert!(bodies.place(woken, [2279.0 + com[0], ground(2300) as f32 + 1.0 + com[1], 4061.0 + com[2]], [0.0, 0.0, 0.0, 1.0]));
    assert!(bodies.kick(woken, [340.0, 6.0, 0.0]));
    ids.insert(1, woken);
    assert!(spot(&bodies, woken)[0] - was >= 42.0, "after {frames} frames the striker's middle was {:.0} cells from the drawn car's: it is put ahead of the striker ({:.0})", 2300.0 - was, spot(&bodies, woken)[0] - was);
    eprintln!("on a hill, {frames} frames: put at {:?}", ids.iter().map(|&id| [spot(&bodies, id)[0].round(), (over(&bodies, id) - stands).round()]).collect::<Vec<_>>());
    let (mut highest, mut longest, mut streak, mut on_another) = (0.0f32, 0.0f32, 0.0f32, 0usize);
    for k in 0..420 {
        step(&mut bodies, ids[0]);
        if k == 120 { ids.iter().for_each(|&id| { bodies.drive(id, 0.0, 0.0, 0.0, false, false); }); }
        let mut deep = 0.0f32;
        for i in 0..3 {
            for j in i + 1..3 {
                let far = outlines(the(&bodies, ids[i]), the(&bodies, ids[j]), 21.0, 9.0);
                deep = deep.max(far);
                // One over another: their outlines 2 cells in each other, one 6 or more higher over its road than the other over its own.
                on_another += (far > 2.0 && (over(&bodies, ids[i]) - over(&bodies, ids[j])).abs() >= 6.0) as usize;
            }
        }
        streak = if deep >= LASTS { streak + 1.0 / 60.0 } else { 0.0 };
        longest = longest.max(streak);
        highest = ids.iter().map(|&id| over(&bodies, id) - stands).fold(highest, f32::max);
    }
    eprintln!("on a hill, {frames} frames: highest {highest:.1} over where a car stands, {on_another} frames one over another, longest {longest:.2} s over {LASTS} cells; at rest {:?}", ids.iter().map(|&id| [spot(&bodies, id)[0].round(), (over(&bodies, id) - stands).round()]).collect::<Vec<_>>());
    assert!(longest < 0.2, "two stayed over {LASTS} cells into each other for {longest:.2} s");
    // (How high one's middle rose says little on a hill at this speed: it pitches and leaves the road at each change of slope.)
    assert_eq!(on_another, 0, "one was over another for {on_another} frames (the highest rose {highest:.1} cells; a car is 10 high)");
}

/// A steel crate that stands between a parked car and a steel wall, when that car is struck from behind at 144 km/h.
/// Over six steps from the blow: whether the crate broke, the fastest it was left going into the wall while it was
/// whole and the furthest its face was in it, and the fastest the car against it was left going.
fn pinned(size: [usize; 3]) -> (bool, f32, f32, f32) {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let ids = vec![suv(&mut bodies, low), suv(&mut bodies, [low[0] + 50, low[1], low[2]])];
    settle(&mut bodies, &ids);
    // The parked car's nose is put four tenths past a whole cell, and the crate a tenth into the wall behind it: so
    // three tenths into the car's nose.
    let nose = |bodies: &Bodies| spot(bodies, ids[1])[0] - the(bodies, ids[1]).com[0] + SIZE[0] as f32;
    let face = nose(&bodies).ceil() as i32;
    let by = face as f32 + 0.4 - nose(&bodies);
    bodies.list.iter_mut().find(|b| b.id == ids[1]).unwrap().pos[0] += by;
    let ends = face + size[0] as i32;
    let wall: Vec<Run> = (2400..2440).flat_map(|y| (low[2] - 10..low[2] + 32).map(move |z| Run { x0: ends, x1: ends + 20, y, z, kind: kind(STEEL, OWN) })).collect();
    bodies.ground.push(Edit::Runs(wall), false, None);
    let id = bodies.next;
    bodies.next += 1;
    let mut crate_ = Body::new(id, vec![kind(STEEL, OWN); size[0] * size[1] * size[2]], size, [face, 2400, low[2] + 11 - size[2] as i32 / 2]).seat(bodies.origin);
    crate_.pos[0] += 0.1;
    bodies.list.push(crate_);
    speed(&mut bodies, ids[0], [400.0, 0.0, 0.0]);
    let (mut fastest, mut deepest, mut car) = (f32::MIN, f32::MIN, f32::MIN);
    for _ in 0..6 {
        bodies.out.clear();
        bodies.advance(STEP);
        car = car.max(the(&bodies, ids[1]).vel[0]);
        if let Some(b) = bodies.list.iter().find(|b| b.id == id) {
            (fastest, deepest) = (fastest.max(b.vel[0]), deepest.max(bodies.place_of(b)[0] as f32 - b.com[0] + size[0] as f32 - ends as f32));
        }
    }
    (!bodies.list.iter().any(|b| b.id == id), fastest, deepest, car)
}

/// What is pinned between a struck car and a wall is held by the wall, and stops the car: a steel crate between a
/// parked car and a steel wall, when another car strikes the parked one from behind at 144 km/h, is crushed there or
/// stays, and neither it nor the car against it is left going on into the wall.
///
/// Eight rounds do not get there: they left the crate going into the wall at 74 cells a second, three quarters of a
/// cell in, and the car behind it at 71. Nor did the rounds more for vehicles that met (`PILE_ROUNDS`) as they were:
/// they pushed the car's touches on the crate again and not the crate's on the wall and the road, so nothing of the
/// wall's answered them (74, and the car at 75). They are pushed on with every touch of the pile now.
#[test]
fn what_is_pinned_between_a_struck_car_and_a_wall_is_held_by_the_wall() {
    for size in [[6usize, 10, 12], [8, 12, 16]] {
        let (broke, fastest, deepest, car) = pinned(size);
        eprintln!("a crate {size:?} pinned: broke {broke}; whole, it was left going into the wall at {fastest:+.2} cells a second at most, {deepest:.3} cells in; the car against it at {car:+.2}");
        assert!(car < 8.0, "a crate {size:?}: the car against it is left going on at {car:.2} cells a second");
        assert!(fastest < 8.0 && deepest < 0.45, "a crate {size:?}: it is left going into the wall at {fastest:.2} cells a second, {deepest:.3} cells in");
    }
}

/// A pile of cars: so many SUVs parked in four lanes a cell apart, shut in by steel walls ahead and to one side, and
/// the first of each lane sent into the rest at 150 km/h. Returns the cars and how high one's middle stands.
fn pile(cars: usize) -> (Bodies, Vec<u32>, f32) {
    let mut bodies = Bodies::new();
    let low = level(&mut bodies);
    let (lanes, pitch) = (4, [SIZE[0] as i32 + 1, SIZE[2] as i32 + 1]);
    let ids: Vec<u32> = (0..cars).map(|k| suv(&mut bodies, [low[0] + (k / lanes) as i32 * pitch[0], low[1], low[2] + (k % lanes) as i32 * pitch[1]])).collect();
    let stands = settle(&mut bodies, &ids);
    // Shut in: a wall across the road a cell past the last row, and one along it a cell past the last lane.
    let (ahead, beside) = (low[0] + cars.div_ceil(lanes) as i32 * pitch[0] + 1, low[2] + lanes as i32 * pitch[1] + 1);
    let mut walls: Vec<Run> = (2400..2430).flat_map(|y| (low[2] - 40..beside + 10).map(move |z| Run { x0: ahead, x1: ahead + 10, y, z, kind: kind(STEEL, OWN) })).collect();
    walls.extend((2400..2430).flat_map(|y| (beside..beside + 10).map(move |z| Run { x0: low[0] - 100, x1: ahead, y, z, kind: kind(STEEL, OWN) })));
    bodies.ground.push(Edit::Runs(walls), false, None);
    for &id in &ids[..lanes] {
        speed(&mut bodies, id, [420.0, 0.0, 0.0]);
    }
    SPENT.with(|s| *s.borrow_mut() = [0.0; 11]);
    (bodies, ids, stands)
}

/// The unified island TGS-Soft solver keeps per-island contact sweeps bounded for a 16-car pileup without needing
/// the retired 56-round `PILE_ROUNDS` fallback (#1496).
#[test]
fn the_rounds_more_for_a_pile_of_cars_make_no_more_pushes_than_their_bound() {
    let (mut bodies, ids, _) = pile(16);
    for _ in 0..30 {
        for &id in &ids {
            bodies.drive(id, 1.0, 0.0, 0.0, false, false);
        }
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let [sweeps, _most_sweeps, steps, most_pushes] = SPENT.with(|s| { let s = s.borrow(); [s[7], s[8], s[9], s[10]] });
    assert!(steps >= 30.0 && sweeps >= steps, "the cars met and ran island TGS sweeps: {sweeps} sweeps in {steps} steps");
    assert!(most_pushes <= 4096.0, "dense 16-car pileup pushes must stay tightly bounded (<= 4096 pushes/step), got {most_pushes}");
}

/// What the unified island TGS-Soft solver spends on a pile of cars (#335, #1496): `pile`, with every one of the cars
/// driven on at full throttle so that it is held together. For four seconds at sixty frames a second: what the
/// touches' pushes cost a frame, on average and at most (milliseconds), and what was seen of the cars.
///
///   cargo test --release --lib what_a_pile_of_cars_costs -- --ignored --nocapture
#[test]
#[ignore = "a measurement, not a check: it prints what the unified island solver costs for 16, 24 and 32 cars in a pile"]
fn what_a_pile_of_cars_costs() {
    let run = |cars: usize| {
        let (mut bodies, ids, stands) = pile(cars);
        let (mut seen, mut streaks, mut worst, mut was) = (Seen::default(), Vec::new(), 0.0f64, 0.0f64);
        let frames = 240;
        for _ in 0..frames {
            for &id in &ids {
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            }
            watch(&mut bodies, &ids, 1.0 / 60.0, 1.0, stands, &mut seen, &mut streaks);
            let now = SPENT.with(|s| s.borrow()[2]);
            (worst, was) = (worst.max(now - was), now);
        }
        let s = SPENT.with(|s| *s.borrow());
        (s[2] / frames as f64 * 1e3, worst * 1e3, s[7] / s[9].max(1.0), s[8], s[10], seen)
    };
    for cars in [16, 24, 32] {
        // The least of three runs: others work on this machine.
        let (mut mean, mut most, mut last) = (f64::MAX, f64::MAX, None);
        for _ in 0..3 {
            let r = run(cars);
            (mean, most) = (mean.min(r.0), most.min(r.1));
            last = Some(r);
        }
        let (_, _, sweeps, most_sweeps, most_work, seen) = last.unwrap();
        eprintln!("{cars} cars (unified island TGS-Soft): {mean:.3} ms a frame, {most:.3} at most; {sweeps:.1} sweeps/step, {most_sweeps:.0} max sweeps, {most_work:.0} max pushes; {seen:?}");
    }
}

/// Deeply penetrated fast car whose center crossed the target's midpoint is pushed back out against its velocity,
/// and crushed/offset hulls never pass through each other.
#[test]
fn crushed_and_deep_penetrated_cars_do_not_pass_through_each_other() {
    let mut bodies = Bodies::new();
    let low = plain(&mut bodies);
    let striker = suv(&mut bodies, low);
    let target = suv(&mut bodies, [low[0] + 150, low[1], low[2]]);
    let stands = settle(&mut bodies, &[striker, target]);
    // Crush striker's nose and offset vertically/laterally slightly, then send it past target's midpoint at 150 km/h.
    {
        let b = bodies.list.iter_mut().find(|b| b.id == striker).unwrap();
        let h = b.live.as_mut().unwrap().hull.as_mut().unwrap();
        h.crush_local([1.0, 0.0, 0.0], 8.0);
    }
    let pt = spot(&bodies, target);
    // Place crushed striker past target's midpoint (`a.mid > b.mid`) at 150 km/h (+420 cells/s).
    assert!(bodies.place(striker, [pt[0] + 8.0, stands + 1.0, pt[2]], [0.0, 0.0, 0.0, 1.0]));
    speed(&mut bodies, striker, [420.0, 0.0, 0.0]);
    bodies.out.clear();
    bodies.advance(1.0 / 60.0);
    let (v_striker, v_target) = (the(&bodies, striker).vel[0], the(&bodies, target).vel[0]);
    assert!(
        v_striker < 250.0 && v_target > 170.0,
        "striker past midpoint must push BACK against +vel and transfer momentum to target (v_striker={v_striker:.1}, v_target={v_target:.1})"
    );
    for _ in 0..89 {
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
    }
    let gap_x = (spot(&bodies, striker)[0] - spot(&bodies, target)[0]).abs();
    let deep = into(the(&bodies, striker), the(&bodies, target));
    assert!(
        gap_x < 30.0 && deep < 1.0,
        "striker must not pass through target and cars must part cleanly (gap_x={gap_x:.1}, deep={deep:.2})"
    );
}

/// Microbenchmark (#1496): measures `Bodies::step()` under a dense 16-car pileup combined with 64 tumbling loose
/// masonry/wood debris bodies over 4 seconds (480 physics steps), reporting mean/p95/max ms per step and BVH stats.
///
///   cargo test --release --lib what_dense_vehicles_and_debris_cost -- --ignored --nocapture
#[test]
#[ignore = "a measurement, not a check: benchmarks Bodies::step() under dense vehicle piles and loose debris"]
fn what_dense_vehicles_and_debris_cost() {
    let mut best_mean = f64::MAX;
    let mut best_p95 = f64::MAX;
    let mut best_max = f64::MAX;
    let mut last_stats = crate::broadphase::BvhStats::default();
    let mut last_awake = 0usize;

    for _ in 0..3 {
        let (mut bodies, ids, _stands) = pile(16);
        let center = spot(&bodies, ids[0]);
        let cx = center[0] as i32;
        let cy = center[1] as i32;
        let cz = center[2] as i32;
        for k in 0..64i32 {
            let ox = (k % 8 - 4) * 14;
            let oz = (k / 8 - 4) * 14;
            let mat = if k % 2 == 0 { BRICK } else { WOOD };
            let d = super::contacts::body(&mut bodies, [4, 4, 4], mat, [cx + ox, cy + 28 + (k % 4) * 6, cz + oz]);
            super::contacts::of(&mut bodies, d).vel = [((k % 5) - 2) as f32 * 12.0, -20.0, (((k / 5) % 5) - 2) as f32 * 12.0];
        }
        bodies.reset_bvh_stats();
        SPENT.with(|s| *s.borrow_mut() = [0.0; 11]);
        let mut step_ms = Vec::with_capacity(480);
        for _ in 0..240 {
            for &id in &ids {
                bodies.drive(id, 1.0, 0.0, 0.0, false, false);
            }
            for _ in 0..2 {
                let mut rest_budget = 8usize;
                let t0 = std::time::Instant::now();
                bodies.step(STEP, &mut rest_budget);
                step_ms.push(t0.elapsed().as_secs_f64() * 1e3);
            }
            bodies.out.clear();
        }
        step_ms.sort_by(f64::total_cmp);
        let mean = step_ms.iter().sum::<f64>() / step_ms.len() as f64;
        let p95 = step_ms[(step_ms.len() * 95) / 100];
        let max = *step_ms.last().unwrap();
        best_mean = best_mean.min(mean);
        best_p95 = best_p95.min(p95);
        best_max = best_max.min(max);
        last_stats = bodies.bvh_stats();
        last_awake = bodies.busy();
    }
    let sp = SPENT.with(|s| *s.borrow());
    eprintln!(
        "16 cars + 64 debris Bodies::step() (best of 3): mean {best_mean:.4} ms/step, p95 {best_p95:.4} ms, max {best_max:.4} ms; end awake={last_awake}, bvh={last_stats:?}\n  phase ms/step (480 steps): world={:.4} pairs={:.4} solve={:.4} knock={:.4} break={:.4} settle={:.4} (avg touches={:.1})",
        sp[0] * 1e3 / 480.0,
        sp[1] * 1e3 / 480.0,
        sp[2] * 1e3 / 480.0,
        sp[3] * 1e3 / 480.0,
        sp[4] * 1e3 / 480.0,
        sp[5] * 1e3 / 480.0,
        sp[6] / 480.0,
    );
}

/// How one car comes out of a hit on another at 55 mph (#2504): how much of its speed along the road it has left a
/// quarter of a second after, how far it is turned at most in the second and a half after (degrees), and how much of
/// its forward speed the hardest blow told took. `off` is how far the other's middle is off its line, `ahead` how far
/// on it stands, `degrees` how far the first is turned towards it, and `wet` how wet the road is.
fn hit_at_55(ahead: i32, off: f32, degrees: f32, other: f32, wet: f32) -> (f32, f32, f32) {
    hit_listed(ahead, off, degrees, other, wet, false)
}

/// The same, with the car that is hit the older of the two if `other_first`, and so the first of the pair.
fn hit_listed(ahead: i32, off: f32, degrees: f32, other: f32, wet: f32, other_first: bool) -> (f32, f32, f32) {
    const GOES: f32 = 246.0;
    let mut bodies = Bodies::new();
    let low = plain(&mut bodies);
    bodies.set_env(Some(0.0), wet);
    let places = [low, [low[0] + ahead, low[1], low[2] + 60]];
    let mut ids = vec![suv(&mut bodies, places[other_first as usize]), suv(&mut bodies, places[!other_first as usize])];
    if other_first {
        ids.swap(0, 1);
    }
    let stands = settle(&mut bodies, &ids);
    let (one, two) = (spot(&bodies, ids[0]), spot(&bodies, ids[1]));
    assert!(bodies.place(ids[1], [two[0], two[1], one[2] + off], [0.0, 0.0, 0.0, 1.0]));
    let a = degrees.to_radians();
    assert!(bodies.place(ids[0], one, [0.0, -(a * 0.5).sin(), 0.0, (a * 0.5).cos()]));
    speed(&mut bodies, ids[0], [GOES * a.cos(), 0.0, GOES * a.sin()]);
    speed(&mut bodies, ids[1], [other, 0.0, 0.0]);
    let (mut struck, mut left, mut turned, mut felt) = (None, 0.0, 0.0f32, 0.0f32);
    for k in 0..240 {
        bodies.drive(ids[0], 1.0, 0.0, 0.0, false, false);
        bodies.out.clear();
        bodies.advance(1.0 / 60.0);
        for s in living::tests::records(&bodies.out, STRUCK).iter().filter(|s| ids.contains(&s[0]) && ids.contains(&s[1])) {
            struck.get_or_insert(k);
            felt = felt.max(f32::from_bits(s[5]));
        }
        let b = the(&bodies, ids[0]);
        let front = turn(b.rot, [1.0, 0.0, 0.0]);
        let Some(when) = struck else { continue };
        if k <= when + 90 {
            turned = turned.max((front[2].atan2(front[0]).to_degrees() - degrees).abs());
        }
        if k == when + 15 {
            left = (b.vel[0] * b.vel[0] + b.vel[2] * b.vel[2]).sqrt() / GOES;
        }
        assert!((b.pos[1] - stands).abs() < 4.0, "{off} off its line, {degrees} degrees: it is thrown {:.1} cells up", b.pos[1] - stands);
    }
    assert!(struck.is_some(), "{off} off its line, {degrees} degrees: the two never met");
    let deep = into(the(&bodies, ids[0]), the(&bodies, ids[1]));
    assert!(deep < 1.0, "{off} off its line, {degrees} degrees: they end {deep:.1} cells into each other");
    (left, turned, felt)
}

/// A car whose corner clips another's slides off it and drives on, and one that hits it square is stopped by it as
/// hard as ever (#2504). Met as two boxes, end to end, a corner caught by 10 cm cost what a square hit does: 55 mph
/// fell to 29 where square it fell to 27, and the car was thrown 66 degrees round. Two cars are 22 cells wide, so
/// 21 off is caught by 10 cm and 20 by 20 cm.
#[test]
fn a_clipped_corner_slides_off_and_a_square_hit_does_not() {
    for side in [1.0f32, -1.0] {
        for off in [21.0f32, 20.0] {
            let (left, turned, felt) = hit_at_55(120, off * side, 0.0, 0.0, 0.0);
            eprintln!("clipped by {} cells on side {side}: {left:.2} left, turned {turned:.0}, felt {felt:.0}", 22.0 - off);
            assert!(left > 0.75, "clipped by {} cells it has {left:.2} of its speed left", 22.0 - off);
            assert!(turned < 30.0, "clipped by {} cells it is turned {turned:.0} degrees", 22.0 - off);
        }
        // Into the flank of one standing beside its lane.
        for (off, degrees) in [(41.0f32, 8.0f32), (57.0, 15.0)] {
            let (left, turned, felt) = hit_at_55(120, off * side, degrees * side, 0.0, 0.0);
            eprintln!("into its flank at {degrees} degrees on side {side}: {left:.2} left, turned {turned:.0}, felt {felt:.0}");
            assert!(left > 0.75 && turned < 45.0, "into its flank at {degrees} degrees: {left:.2} of its speed left, turned {turned:.0}");
        }
    }
    // Caught by half a metre it is slowed, not stopped, and still points down the road, on a wet one too. With corners
    // of 45 cm it was left with half its speed and thrown round.
    for wet in [0.0f32, 1.0] {
        for side in [1.0f32, -1.0] {
            let (left, turned, felt) = hit_at_55(120, 17.0 * side, 0.0, 0.0, wet);
            eprintln!("clipped by 5 cells on side {side}, wet {wet}: {left:.2} left, turned {turned:.0}, felt {felt:.0}");
            assert!(left > 0.6 && turned < 45.0, "clipped by 5 cells, wet {wet}: {left:.2} left, turned {turned:.0}");
        }
    }
    // Caught by 40 cm in moving traffic it is slowed, and still pointing down the road.
    let (left, turned, felt) = hit_at_55(120, 18.0, 0.0, 110.0, 0.0);
    eprintln!("clipped by 4 cells in traffic: {left:.2} left, turned {turned:.0}, felt {felt:.0}");
    assert!(left > 0.7 && turned < 20.0, "clipped by 4 cells in traffic: {left:.2} of its speed left, turned {turned:.0}");
    // A metre's catch turns it no more than it did: met by round corners it was thrown round 46 to 54 degrees.
    for wet in [0.0f32, 1.0] {
        let (left, turned, felt) = hit_at_55(120, 38.0, 15.0, 0.0, wet);
        eprintln!("caught by a metre at 15 degrees, wet {wet}: {left:.2} left, turned {turned:.0}, felt {felt:.0}");
        assert!(turned < 35.0, "caught by a metre at 15 degrees, wet {wet}: turned {turned:.0}");
    }
    // Straight on, by 80 cm to 1.2 m: within 5 degrees of the 61, 53 and 41 it was turned before the corners were round,
    // whichever of the two is listed first. With round corners taking over once the first blow had slowed it: 76, 68, 49.
    for (off, was) in [(14.0f32, 61.0f32), (12.0, 53.0), (10.0, 41.0)] {
        for other_first in [false, true] {
            let (left, turned, felt) = hit_listed(120, off, 0.0, 0.0, 0.0, other_first);
            eprintln!("caught by {} cells, the other first {other_first}: {left:.2} left, turned {turned:.0}, felt {felt:.0}", 22.0 - off);
            assert!(turned < was + 5.0, "caught by {} cells: turned {turned:.0}, {was} before", 22.0 - off);
            assert!(left > 0.49, "caught by {} cells: {left:.2} of its speed left", 22.0 - off);
        }
    }
    // Square, and half its width off: what it did before the corners were round.
    for (what, off, most) in [("square", 0.0f32, 0.56), ("half off", 11.0, 0.56)] {
        let (left, turned, felt) = hit_at_55(120, off, 0.0, 0.0, 0.0);
        eprintln!("{what}: {left:.2} left, turned {turned:.0}, felt {felt:.0}");
        assert!(left < most && left > 0.4, "{what}: {left:.2} of its speed left");
        assert!(felt > 230.0, "{what}: the blow told took {felt:.0} cells a second of the 246 it closed at");
    }
}

/// The page's own cars, with the weights and turning it tells them (`engine/page/living/motor.ts`, `CURB`): the red Toro,
/// the same with a nose as a drawn car has it (`raked`: its bumper 0.8 m ahead of its bonnet's top), and what stands parked. Returns the car and half its length and width.
pub(super) fn page_car(bodies: &mut Bodies, name: &str, low: [i32; 3]) -> (u32, f32, f32) {
    let (size, motor, feet, tail, mass): ([usize; 3], [f32; 11], [[f32; 6]; 4], [f32; 2], f32) = match name {
        "toro" | "raked" => (
            [45, 12, 21],
            [0.0, 1.66, 190.0, 675.0, 0.56, 0.0, 0.0, 0.0, 0.0, 0.0, 380.0],
            [[34.15, 3.11, 2.45, 5.1833, 1.0, 0.0], [34.15, 3.11, 18.55, 5.1833, 1.0, 0.0], [7.65, 3.29, 2.15, 5.4833, 0.0, 1.0], [7.65, 3.29, 18.85, 5.4833, 0.0, 1.0]],
            [1.0, 0.05],
            1590.0,
        ),
        "pickup" => (
            [57, 19, 24],
            [0.0, 1.25, 150.0, 500.0, 0.48, 0.0, 0.0, 0.0, 0.0, 0.0, 620.0],
            [[46.893, 3.612, 3.634, 6.02, 1.0, 0.0], [46.893, 3.612, 20.366, 6.02, 1.0, 0.0], [11.568, 3.612, 3.634, 6.02, 0.0, 1.0], [11.568, 3.612, 20.366, 6.02, 0.0, 1.0]],
            [0.3, 0.7],
            3050.0,
        ),
        _ => (
            [46, 14, 20],
            [0.0, 1.52, 160.0, 580.0, 0.62, 0.0, 0.0, 0.0, 0.0, 0.0, 400.0],
            [[34.8, 3.43, 2.085, 5.7167, 1.0, 0.0], [34.8, 3.43, 17.915, 5.7167, 1.0, 0.0], [10.3, 3.61, 2.1, 6.0167, 0.0, 1.0], [10.3, 3.61, 17.9, 6.0167, 0.0, 1.0]],
            [0.95, 0.0],
            1540.0,
        ),
    };
    let mut cells = shell(size, kind(STEEL, OWN));
    if name == "raked" {
        let ends = |y: usize| size[0] - y.saturating_sub(4).min(8);
        for (at, cell) in cells.iter_mut().enumerate() {
            let (x, z, y) = (at % size[0], at / size[0] % size[2], at / size[0] / size[2]);
            let skin = x == 0 || z == 0 || z == size[2] - 1 || y == size[1] - 1 || x + 1 == ends(y) || x >= ends(y + 1);
            *cell = if x < ends(y) && skin { kind(STEEL, OWN) } else { 0 };
        }
    }
    cells[..2 * size[0] * size[2]].fill(0);
    let id = bodies.spawn(cells, size, low, false);
    let numbers: Vec<f32> = motor.into_iter().chain(feet.into_iter().flatten()).chain(tail).collect();
    assert!(bodies.motor(id, &numbers));
    let mut spec = super::ballast::MassSpec { mass: Some(mass), ..Default::default() };
    if name == "toro" || name == "raked" {
        (spec.front, spec.moments) = (Some(0.40), Some([0.0, 3800.0, 0.0]));
    }
    assert!(bodies.set_mass_spec(id, spec));
    (id, size[0] as f32 * 0.5, size[2] as f32 * 0.5)
}

/// The red Toro on a wet street clips a parked car by 20 cm, straight on at 55 mph with the throttle held, and its driver
/// steers back a quarter of a second late (#2504). It is still in its lane and still going a second later, off a pickup
/// of twice its weight too, and the blow gave the two of them nothing. By the line between the round corners alone the
/// pickup turned it 82 degrees and put it 6.2 m aside; end to end, as it was, it kept a fifth of its speed.
#[test]
fn a_small_clip_of_a_heavy_parked_car_leaves_the_toro_in_its_lane() {
    for other in ["parked", "pickup"] {
        for side in [1.0f32, -1.0] {
            let mut bodies = Bodies::new();
            let low = plain(&mut bodies);
            bodies.set_env(Some(0.0), 1.0);
            let (one, l1, w1) = page_car(&mut bodies, "toro", low);
            let (two, l2, w2) = page_car(&mut bodies, other, [low[0] + 200, low[1], low[2] + 60]);
            settle(&mut bodies, &[one, two]);
            let (p, q) = (spot(&bodies, one), spot(&bodies, two));
            assert!(bodies.place(one, p, [0.0, 0.0, 0.0, 1.0]));
            assert!(bodies.place(two, [p[0] + 100.0 + l1 + l2, q[1], p[2] + side * (w1 + w2 - 2.0)], [0.0, 0.0, 0.0, 1.0]));
            speed(&mut bodies, one, [246.0, 0.0, 0.0]);
            let going = |bodies: &Bodies| -> f32 {
                [one, two].iter().map(|&id| the(bodies, id)).map(|b| 0.5 * dot(b.vel, b.vel) / b.inv_mass + 0.5 * b.spin[1] * b.spin[1] / b.inv_inertia[1][1]).sum()
            };
            let (mut hit, mut was, mut before, mut most, mut lane) = (None, 0.0f32, 0.0f32, 0.0f32, 0.0f32);
            for k in 0..240 {
                let b = the(&bodies, one);
                let front = turn(b.rot, [1.0, 0.0, 0.0]);
                if hit.is_none() {
                    (before, lane) = (b.vel[0].hypot(b.vel[2]), b.pos[2]);
                }
                let (yaw, aside, fast) = (front[2].atan2(front[0]), b.pos[2] - lane, b.vel[0].hypot(b.vel[2]));
                let lead = yaw + 0.25 * 60.0 * (yaw - was) + (aside * 0.006).clamp(-0.2, 0.2);
                was = yaw;
                let since = hit.map_or(0, |h| k - h);
                most = most.max(yaw.to_degrees().abs());
                if since == 60 {
                    eprintln!("{other} on side {side}: turned {most:.0}, {:.2} of its speed and {aside:.1} cells aside a second later", fast / before);
                    assert!(most < 20.0, "{other} on side {side}: turned {most:.0} degrees");
                    assert!(aside.abs() < 25.0, "{other} on side {side}: {aside:.1} cells aside a second later");
                    assert!(fast > 0.8 * before, "{other} on side {side}: {:.2} of its speed a second later", fast / before);
                    break;
                }
                let steer = if since > 15 && lead.abs() > 0.06 { -lead.signum() } else { 0.0 };
                bodies.drive(one, 1.0, steer, 0.0, false, false);
                bodies.out.clear();
                let had = going(&bodies);
                bodies.advance(1.0 / 60.0);
                if hit.is_none() && living::tests::records(&bodies.out, STRUCK).iter().any(|s| s[0] == one || s[1] == one) {
                    hit = Some(k);
                    assert!(going(&bodies) < had, "{other} on side {side}: the blow gave the two of them speed");
                }
            }
            assert!(hit.is_some(), "{other} on side {side}: the two never met");
        }
    }
}

/// Two cars that first met end to end meet so until they have been apart, and the next hit is a new one (#2504).
#[test]
fn a_hit_that_began_end_on_stays_so_until_the_two_are_apart() {
    for other_first in [false, true] {
        let mut bodies = Bodies::new();
        let low = plain(&mut bodies);
        let places = [low, [low[0] + 120, low[1], low[2] + 60]];
        let mut ids = vec![suv(&mut bodies, places[other_first as usize]), suv(&mut bodies, places[!other_first as usize])];
        if other_first {
            ids.swap(0, 1);
        }
        settle(&mut bodies, &ids);
        let edge = (ids[0].min(ids[1]), ids[0].max(ids[1]));
        let (one, two) = (spot(&bodies, ids[0]), spot(&bodies, ids[1]));
        // By a metre, then well apart, then by the other corner and 20 cm.
        for (off, end_on) in [(12.0f32, true), (-20.0, false)] {
            assert!(bodies.place(ids[1], [two[0], two[1], one[2] + off], [0.0, 0.0, 0.0, 1.0]));
            assert!(bodies.place(ids[0], one, [0.0, 0.0, 0.0, 1.0]));
            for _ in 0..CONTACT_TTL {
                bodies.advance(STEP);
            }
            assert!(!bodies.recent_contacts.contains_key(&edge), "{off} off: they are apart, and still counted as one hit");
            speed(&mut bodies, ids[0], [246.0, 0.0, 0.0]);
            let mut touched = 0;
            for _ in 0..240 {
                bodies.out.clear();
                bodies.advance(STEP);
                if let Some(met) = bodies.recent_contacts.get(&edge) {
                    touched += 1;
                    assert_eq!(met.end_on, end_on, "{off} off, {touched} steps into the hit");
                }
            }
            assert!(touched > 0, "{off} off: the two never met");
        }
    }
}

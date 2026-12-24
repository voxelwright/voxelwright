use super::record::{HOUSE_BYTES, KNOTS};
use super::*;
use crate::fittings::{Proxy, Sort};
use std::collections::VecDeque;

/// A record as it comes from the pack: the lot's width and depth in cm, the sides on a street, the trade, and the ground.
fn site(size: [u16; 2], [streets, trade]: [u8; 2], ground: [[i16; KNOTS]; 4]) -> Site {
    let mut b = [0u8; HOUSE_BYTES];
    let mut put = |at: usize, v: &[u8]| b[at..at + v.len()].copy_from_slice(v);
    put(8, &5_199_718i32.to_le_bytes());
    put(12, &6_689_868i32.to_le_bytes());
    put(16, &(-164_900i32).to_le_bytes());
    put(20, &543i32.to_le_bytes());
    put(24, &size[0].to_le_bytes());
    put(26, &size[1].to_le_bytes());
    put(29, &[3, streets, trade]);
    put(36, &1909u32.to_le_bytes());
    for (i, v) in ground.iter().flatten().enumerate() {
        put(40 + i * 2, &v.to_le_bytes());
    }
    let mut bytes = b"HSE1".to_vec();
    bytes.extend(1u32.to_le_bytes());
    bytes.extend(b);
    record::decode(&bytes).expect("sound").remove(0)
}

/// The corner of Clay and Powell (sf/architecture/whole.json): 18 by 21 metres on two slopes.
pub(crate) fn corner() -> Site {
    site([1797, 2104], [0b11, record::GROCERY], [
        [300, 280, 250, 210, 180, 150, 110, 80, 40], [330, 360, 380, 410, 440, 460, 480, 500, 530],
        [40, 70, 90, 120, 150, 170, 190, 210, 240], [530, 510, 480, 440, 410, 380, 340, 310, 270],
    ])
}

/// A lot in the middle of the block over it, 8.5 by 20.2 metres: flats over garages.
fn between() -> Site {
    site([852, 2020], [0b1, record::GARAGES], [
        [160, 140, 130, 120, 100, 90, 70, 60, 40], [160; KNOTS], [40; KNOTS], [160, 140, 130, 120, 100, 90, 70, 60, 40],
    ])
}

/// Cells of 10 cm on the world's own grid round a house that stands turned: a column at (x, z) holds the bits of its rows.
struct Cells {
    from: [i32; 2],
    n: [i32; 2],
    solid: Vec<[u64; 5]>,
}

const TURN: f32 = -0.1649;

fn world(h: &House, x: i32, z: i32) -> (f32, f32) {
    let (px, pz) = ((x as f32 + 0.5) * 0.1, (z as f32 + 0.5) * 0.1);
    let (c, s) = (TURN.cos(), TURN.sin());
    (px * c + pz * s + h.origin[0], pz * c - px * s + h.origin[1])
}

impl Cells {
    /// The house, and the pavement round it.
    fn of(h: &House, site: &Site) -> Self {
        let (from, n) = ([-30, -70], [260, 340]);
        let mut solid = vec![[0u64; 5]; (n[0] * n[1]) as usize];
        for z in 0..n[1] {
            for x in 0..n[0] {
                let at = world(h, x + from[0], z + from[1]);
                let (a, o) = h.at(at.0, at.1);
                let pavement = match (a < 0.0, o < 0.0) {
                    (true, true) => site.ground(0, 0.0).max(site.ground(1, 0.0)),
                    (false, true) => site.ground(0, a),
                    (true, false) => site.ground(1, o),
                    _ => 0.0,
                };
                for part in 0..5usize {
                    let mut out = [0; 64];
                    h.column(at, 0.05 + part as f32 * 6.4, 0.1, 0..64, &mut out);
                    solid[(z * n[0] + x) as usize][part] = out.iter().enumerate().fold(0, |b, (i, k)| {
                        b | u64::from(*k != 0 || (part * 64 + i) as f32 * 4.0 + 2.0 < pavement) << i
                    });
                }
            }
        }
        Self { from, n, solid }
    }

    fn held(&self, x: i32, y: i32, z: i32) -> bool {
        let (i, j) = (x - self.from[0], z - self.from[1]);
        (0..self.n[0]).contains(&i) && (0..self.n[1]).contains(&j) && (0..320).contains(&y)
            && self.solid[(j * self.n[0] + i) as usize][(y >> 6) as usize] >> (y & 63) & 1 != 0
    }

    /// Whether somebody 1.8 m tall and 50 cm wide can stand with their feet at `y`.
    fn stands(&self, x: i32, y: i32, z: i32) -> bool {
        [(0, 0), (2, 0), (-2, 0), (0, 2), (0, -2), (1, 1), (-1, -1), (1, -1), (-1, 1)].iter().all(|(i, j)| (y + 4..y + 18).all(|y| !self.held(x + i, y, z + j)))
            && (y..y + 18).all(|y| !self.held(x, y, z))
    }

    /// Everywhere they come to from a place, up and down 40 cm at a step.
    fn walked(&self, from: [i32; 3]) -> std::collections::HashSet<[i32; 3]> {
        let mut seen = std::collections::HashSet::from([from]);
        let mut next = VecDeque::from([from]);
        while let Some([x, y, z]) = next.pop_front() {
            for (i, j) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                let (x, z) = (x + i, z + j);
                let Some(to) = (y - 4..=y + 4).rev().find(|&t| self.held(x, t - 1, z) && !self.held(x, t, z)) else { continue };
                if self.stands(x, to, z) && seen.insert([x, to, z]) {
                    next.push_back([x, to, z]);
                }
            }
        }
        seen
    }
}

/// Every room has a lamp in it, and somebody walking comes to stand within reach of each: answers those they do not.
fn dark_rooms(h: &House, been: &std::collections::HashSet<[i32; 3]>) -> Vec<[f32; 3]> {
    let near = |l: &[f32; 3]| been.iter().any(|p| {
        let (a, o) = { let (u, w) = world(h, p[0], p[2]); h.at(u, w) };
        let under = l[1] - p[1] as f32 * 4.0;
        (a - l[0]).hypot(o - l[2]) < 1.2 * Q && under > 0.0 && under < 4.5 * Q
    });
    h.lamps.iter().map(|l| l.at).filter(|l| l[2] > 0.0 && !near(l)).map(|l| l.map(|v| v / Q)).collect()
}

/// A place of the house's frame (metres) in the cells above.
fn cell([a, y, o]: [f32; 3]) -> [i32; 3] {
    let (c, s) = (TURN.cos(), TURN.sin());
    [((a * c - o * s) * 10.0).floor() as i32, (y * 10.0).round() as i32, ((a * s + o * c) * 10.0).floor() as i32]
}

#[test]
fn a_record_makes_a_house_within_its_limits() {
    let h = make(&corner());
    let [solids, parts, places] = h.counts();
    println!("{solids} solids, {parts} parts, {places} places, {} faces, {} lamps, {} bytes", h.faces.len(), h.lamps.len(), h.heap_bytes());
    assert!(h.heap_bytes() < 512 * 1024, "{} bytes", h.heap_bytes());
    assert!(places < 4096 && solids < 12_288 && h.faces.len() < 256 && h.lamps.len() < 128);
    // No sixteenth of a tile makes a column ask more places than this.
    assert!(h.starts.windows(2).all(|w| w[1] - w[0] < 200));
}

#[test]
fn a_whole_column_and_a_single_read_are_the_same_house() {
    let h = make(&corner());
    let mut out = [0; 64];
    for i in 0..4000 {
        let roll = |k| crate::hash::hash(i, k, 5) as u32;
        let s = 0.1 * f32::from(1u16 << (roll(1) % 5));
        let at = ((roll(2) % 2200) as f32 * 0.01 - 2.0, (roll(3) % 2500) as f32 * 0.01 - 2.0);
        h.column(at, s * 0.5, s, 0..64, &mut out);
        let row = (roll(4) % 64) as usize;
        assert_eq!(out[row], h.kind_at(at, (row as f32 + 0.5) * s, s), "{at:?} row {row} of {s}");
        out.fill(0);
    }
}

/// Cloth, names and iron over the pavement are meshes (`crate::fittings`): of cells there is an awning's soffit, inside it.
#[test]
fn what_hangs_over_the_pavement_is_no_cell() {
    let site = corner();
    let h = make(&site);
    let count = |sort| h.fittings.iter().filter(|f| f.sort == sort).count();
    println!("{} awnings, {} boards", count(Sort::Awning), count(Sort::Fascia));
    assert!(count(Sort::Awning) == 3 && count(Sort::Fascia) == 4);
    let cloth: Vec<Kind> = h.fittings.iter().filter(|f| f.sort == Sort::Awning).flat_map(|f| [f.kinds[0], f.kinds[1]]).collect();
    // How far along an awning, over its top line and out from the wall a place is.
    let within = |f: &Fitting, [a, y, o]: [f32; 3]| {
        let place = Place { part: 0, turn: (12 - f.turn) & 7, at: [f.at[0], 0.0, f.at[2]].map(|v| (v * PLACED) as i16), lo: [0; 3], hi: [0; 3] };
        let (la, lo) = place.local(a, o);
        [la.abs() - f32::from(f.size[0]) * 0.5, y - f.at[1], -lo - f32::from(f.size[2])]
    };
    let (mut soffit, mut out) = (0, [0; 64]);
    for (from, n) in [([-44, -44], [764, 44]), ([-44, 0], [44, 840])] {
        for o in (0..n[1]).step_by(2) {
            for a in (0..n[0]).step_by(2) {
                let (a, o) = ((from[0] + a) as f32 + 0.5, (from[1] + o) as f32 + 0.5);
                for part in 0..5 {
                    out.fill(0);
                    h.column((a / Q + h.origin[0], o / Q + h.origin[1]), 0.0125 + part as f32 * 1.6, 0.025, 0..64, &mut out);
                    for (i, k) in out.iter().enumerate().filter(|(_, k)| **k != 0) {
                        let at = [a, (part * 64) as f32 + i as f32 + 0.5, o];
                        assert_ne!(crate::kinds::material(*k), crate::kinds::STEEL, "iron at {at:?}");
                        if cloth.contains(k) {
                            soffit += 1;
                            assert!(h.fittings.iter().filter(|f| f.proxy == Proxy::Enclosed).any(|f| {
                                let [side, up, front] = within(f, at);
                                let hem = up + f32::from(f.size[1]);
                                side < -4.0 && front < -4.0 && hem > 4.0 && hem < 8.0
                            }), "cloth at {at:?}");
                        }
                    }
                }
            }
        }
    }
    assert!(soffit > 1000, "{soffit}");
}

/// A fitting falls when half of what is behind it is gone (`bodies::fittings`), so all of it has to be there to begin with.
#[test]
fn what_hangs_on_a_wall_has_the_wall_behind_it() {
    for site in [corner(), corner().mirrored(), between()] {
        let h = make(&site);
        for f in &h.fittings {
            let [a0, y0, a1, y1] = f.anchor.map(i32::from);
            let place = Frame3 { at: f.at, turn: (12 - f.turn) & 7 };
            let (mut held, mut all) = (0, 0);
            for a in a0..a1 {
                for y in y0..y1 {
                    let [x, _, z] = cell(place.of([-(a as f32 + 0.5) * 4.0, 0.0, 2.0]).map(|v| v / Q));
                    let y = (f.at[1] * 0.25).floor() as i32 + y;
                    all += 1;
                    held += i32::from(h.kind_at(world(&h, x, z), y as f32 * 0.1 + 0.05, 0.1) != 0);
                }
            }
            println!("{:?} {:?} at {:?}: {held} of {all}", f.sort, f.text, f.at);
            assert!(all > 0 && held * 10 >= all * 9, "{:?} {:?} at {:?}: {held} of {all}", f.sort, f.text, f.at);
        }
    }
}

/// A name reads from left to right to who stands before it, and hangs where its house has it, in a mirrored one too.
#[test]
fn a_fitting_looks_to_its_street() {
    for site in [corner(), corner().mirrored()] {
        let h = make(&site);
        for (f, p) in h.fittings.iter().zip(h.hung(&site)) {
            assert!(!p.mirrored);
            let yaw = f32::from(p.yaw16) * std::f32::consts::TAU / 65536.0;
            // Where a step along it and a step out from the wall come to in the house's frame.
            let step = |x: f32, z: f32| {
                let (s, c) = yaw.sin_cos();
                let [x, z] = [x * c + z * s, z * c - x * s];
                let (c, s) = ((site.turn as f32 * 1e-6).cos(), (site.turn as f32 * 1e-6).sin());
                [x * c + z * s, z * c - x * s]
            };
            let (along, out) = (step(1.0, 0.0), step(0.0, 1.0));
            // On the front the street is to low o and `a` runs to the left of who looks at it; on a side street it is off the lot.
            let front = f.at[2] < 20.0 && f.at[0] > 0.0 && f.at[0] < f32::from(site.width);
            let want = if front { [[-1.0, 0.0], [0.0, -1.0]] } else if f.at[0] < 20.0 { [[0.0, 1.0], [-1.0, 0.0]] } else { [[0.0, -1.0], [1.0, 0.0]] };
            for (got, want) in [(along, want[0]), (out, want[1])] {
                assert!((got[0] - want[0]).hypot(got[1] - want[1]) < 0.01, "{:?} at {:?}: {got:?} for {want:?}", f.sort, f.at);
            }
            let [x, y, z] = registry::pos32_to_cells(p.pos32);
            let (c, s) = ((f64::from(site.turn) * 1e-6).cos(), (f64::from(site.turn) * 1e-6).sin());
            let [dx, dz] = [x - f64::from(site.corner[0]) * 0.1, z - f64::from(site.corner[1]) * 0.1];
            let told = [dx * c + dz * s, y - f64::from(site.foot), dz * c - dx * s].map(|v| v as f32 * 4.0);
            assert!((0..3).all(|i| (told[i] - f.at[i]).abs() < 0.1), "{told:?} for {:?}", f.at);
        }
    }
}

/// A place told along, up and back from a wall that stands at `at`, in the house's frame.
struct Frame3 {
    at: [f32; 3],
    turn: u8,
}

impl Frame3 {
    fn of(&self, [a, y, o]: [f32; 3]) -> [f32; 3] {
        let [c, s] = EIGHTHS[usize::from(self.turn & 7)];
        [self.at[0] + a * c - o * s, self.at[1] + y, self.at[2] + a * s + o * c]
    }
}

#[test]
fn it_stands_on_its_lot() {
    let h = make(&corner());
    let [w, d] = h.lot.map(|v| f32::from(v) / Q);
    let mut out = [0; 64];
    // Over the lines to its neighbours only the coping reaches, by an inch; the pavement half a metre out is free for 1.8 m.
    for i in 0..400 {
        let t = i as f32 / 400.0;
        for at in [(w + 0.06, t * d), (t * w, d + 0.06)] {
            for part in 0..5 {
                out.fill(0);
                h.column(at, 0.05 + part as f32 * 6.4, 0.1, 0..64, &mut out);
                assert!(out.iter().all(|k| *k == 0), "over the line at {at:?}");
            }
        }
        for at in [(t * w, -0.5), (-0.5, t * d)] {
            out.fill(0);
            let ground = if at.1 < 0.0 { corner().ground(0, at.0 * Q) } else { corner().ground(1, at.1 * Q) } / Q;
            h.column(at, ground + 0.05, 0.1, 0..18, &mut out);
            assert!(out[..18].iter().all(|k| *k == 0), "in the way at {at:?}: {out:?}");
        }
    }
}

/// Boards, glass and stone from the pavement to the belt under the flats: brick there is a hole in the shop's front.
#[test]
fn a_shop_front_shows_no_brick() {
    let (site, h) = (corner(), make(&corner()));
    let plan = edwardian::Plan::of(&site);
    let end = f32::from(plan.stair[0]) / Q - 0.5;
    let top = f32::from(plan.first()) / Q - 0.9;
    for side in [0, 1] {
        for i in 1..(end * 20.0) as i32 {
            let t = i as f32 / 20.0;
            let foot = site.ground(side, t * Q) / Q;
            for j in 1..((top - foot) * 40.0) as i32 {
                let y = foot + (j as f32 + 0.5) / 40.0;
                let seen = (-20..8).map(|o| (o as f32 + 0.5) / 40.0).map(|o| h.kind_at(if side == 0 { (t, o) } else { (o, t) }, y, 0.025)).find(|k| *k != 0);
                assert!(seen.is_none_or(|k| k & 15 != u16::from(crate::kinds::BRICK)), "brick on side {side}, {t:.2} m along and {:.2} m up", y - foot);
            }
        }
    }
}

#[test]
fn one_can_walk_from_the_street_to_every_floor_and_the_roof() {
    let site = corner();
    let h = make(&site);
    let cells = Cells::of(&h, &site);
    // From the pavement of the front, by whichever doors.
    let street = cells.walked(cell([9.0, site.ground(0, 9.0 * Q) / Q, -1.2]));
    let dark = dark_rooms(&h, &street);
    println!("not come to: {dark:?}");
    // (The garage is shut: only a car opens it.)
    assert!(dark.iter().all(|l| l[0] < 6.7 && l[2] > 17.0), "nobody comes to {dark:?}");
    let on = |y: f32, a: [f32; 2]| {
        let y = (y * 10.0).round() as i32;
        street.iter().filter(|p| (p[1] - y).abs() <= 1 && {
            let (a0, o) = { let (u, w) = world(&h, p[0], p[2]); h.at(u, w) };
            o > 8.0 && a0 > a[0] * Q && a0 < a[1] * Q
        }).count()
    };
    let rooms = [
        ("the shop's upper hall", 3.3, [0.0, 4.8], 1500), ("the shop's lower hall", 2.1, [4.8, 10.6], 2500), ("the launderette", 0.6, [13.0, 18.0], 1500),
        ("the mezzanine", 3.6, [13.0, 18.0], 2000), ("the first floor", 7.7, [0.0, 18.0], 9000), ("the second", 10.7, [0.0, 18.0], 9000),
        ("the third", 13.7, [0.0, 18.0], 9000), ("the roof", 16.7, [0.0, 18.0], 15000),
    ];
    for (what, y, a, _) in rooms {
        println!("{what}: {} places to stand", on(y, a));
    }
    for (what, y, a, least) in rooms {
        assert!(on(y, a) >= least, "{what}: only {} places to stand", on(y, a));
    }
}

#[test]
fn one_can_walk_to_every_flat_between_two_neighbours() {
    let site = between();
    let h = make(&site);
    let [solids, parts, places] = h.counts();
    println!("{solids} solids, {parts} parts, {places} places, {} bytes", h.heap_bytes());
    assert!(h.heap_bytes() < 160 * 1024);
    let street = Cells::of(&h, &site).walked(cell([4.3, site.ground(0, 172.0) / Q, -1.2]));
    let dark = dark_rooms(&h, &street);
    println!("not come to: {dark:?}");
    // (Garages are shut: only a car opens them.)
    let first = f32::from(edwardian::Plan::of(&site).first()) / Q;
    assert!(dark.iter().all(|l| l[1] < first), "nobody comes to {dark:?}");
    // Each floor has a flat to either side of the stair.
    for floor in 0..=3 {
        let y = first + f32::from(floor as i16) * 3.0;
        for a in [[0.2, 3.0], [5.6, 8.4]] {
            for (room, o) in [("the living room", [0.3, 5.2]), ("the kitchen", [11.3, 14.0]), ("the bedroom", [15.0, 20.0])] {
                let n = street.iter().filter(|p| (p[1] - (y * 10.0).round() as i32).abs() <= 1 && {
                    let (x, z) = { let (u, w) = world(&h, p[0], p[2]); h.at(u, w) };
                    z > o[0] * Q && z < o[1] * Q && x > a[0] * Q && x < a[1] * Q
                }).count();
                println!("floor {floor}, {room} at {a:?}: {n} places to stand");
                assert!(floor == 3 || n >= 100, "floor {floor}, {room} at {a:?}: only {n} places to stand");
            }
        }
    }
}

#[test]
fn a_corner_on_the_right_is_the_left_one_in_a_mirror() {
    let left = corner();
    let right = left.mirrored();
    assert_eq!(right.mirrored(), left);
    let (l, r) = (make(&left), make(&right));
    assert_eq!([l.clears[0], l.clears[2]], [r.clears[2], r.clears[0]]);
    let w = f32::from(left.width);
    // (The letters are the right way round on both.)
    let gold = |k: u8| k == crate::kinds::STEEL;
    let (mut told, mut same) = (0, 0);
    for i in 0..60_000 {
        let roll = |k| crate::hash::hash(i, k, 9) as u32;
        // (Off the lines cells end on, where a mirror may round the other way.)
        let [a, y, o] = [(roll(1) % 900) as f32 - 90.0 + 0.37, (roll(2) % 900) as f32 + 0.41, (roll(3) % 960) as f32 - 60.0 + 0.43];
        let read = |h: &House, a: f32| crate::kinds::material(h.kind_at((a / Q + h.origin[0], o / Q + h.origin[1]), y / Q, 0.025));
        let (k, m) = (read(&l, a), read(&r, w - a));
        if k == 0 && m == 0 || gold(k) || gold(m) { continue; }
        told += 1;
        same += u32::from(k == m);
    }
    println!("{same} of {told} the same");
    assert!(told > 5000 && f64::from(same) > f64::from(told) * 0.98, "{same} of {told}");
}

/// Of an evening some of a block's windows are lit and some are not, and it is people who are in or out: not every third lamp.
#[test]
fn of_an_evening_some_are_in_and_some_are_not() {
    let (mut lit, mut all, mut dark_flats, mut flats) = (0, 0, 0, 0);
    for seed in 0..24 {
        let mut at = corner();
        at.seed = 40 + seed * 977;
        let h = make(&at);
        // The rooms over the shop whose windows look to either street, by floor.
        let first = 308.0;
        let mut floors = std::collections::BTreeMap::<i32, Vec<bool>>::new();
        for l in h.lamps.iter().filter(|l| l.at[1] > first && l.at[2] > 0.0 && (l.at[0] < 240.0 || l.at[2] < 220.0)) {
            floors.entry(((l.at[1] - first) / 120.0) as i32).or_default().push(!l.out);
        }
        assert_eq!(floors.len(), 3);
        for on in floors.values() {
            flats += 1;
            dark_flats += usize::from(on.iter().filter(|&&l| l).count() <= 2);
            all += on.len();
            lit += on.iter().filter(|&&l| l).count();
        }
        assert!(h.lamps.iter().filter(|l| l.at[1] < first && l.at[2] > 0.0 && l.warm == 0.5).all(|l| !l.out), "the shop is open");
    }
    println!("{lit} of {all} lamps on, {dark_flats} of {flats} floors dark");
    assert!((0.35..0.75).contains(&(lit as f32 / all as f32)), "{lit} of {all}");
    assert!(dark_flats * 20 > flats && dark_flats * 3 < flats, "{dark_flats} of {flats} floors dark");
}

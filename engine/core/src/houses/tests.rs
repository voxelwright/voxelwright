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

/// A corner lot of 18 by 21 metres on two slopes, as steep as Nob Hill's.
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
                let w = f32::from(site.width);
                let d = f32::from(site.depth);
                let pavement = if o < 0.0 {
                    if a < 0.0 {
                        site.ground(0, 0.0).max(site.ground(1, 0.0))
                    } else if a > w {
                        site.ground(0, w).max(site.ground(2, 0.0))
                    } else {
                        site.ground(0, a)
                    }
                } else if a < 0.0 {
                    site.ground(1, o)
                } else if a > w && o < d {
                    site.ground(2, o)
                } else {
                    0.0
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
        let roll = |k| crate::hash::hash(i, k, 5);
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
    let plan = edwardian::plan_of(&site);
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
    let first = f32::from(edwardian::plan_of(&site).first()) / Q;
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
        let roll = |k| crate::hash::hash(i, k, 9);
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

/// Deterministic 64-bit FNV-1a fingerprint over every structural field and sampled cells of a [`House`].
fn house_fingerprint(h: &House) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    mix(&(h.solids.len() as u64).to_le_bytes());
    for s in &h.solids {
        mix(&s.kind.to_le_bytes());
        mix(&[s.form, s.flags]);
        for v in s.lo { mix(&v.to_le_bytes()); }
        for v in s.hi { mix(&v.to_le_bytes()); }
        for v in s.p { mix(&v.to_le_bytes()); }
        mix(&s.count.to_le_bytes());
        for v in s.step { mix(&v.to_le_bytes()); }
    }
    mix(&(h.parts.len() as u64).to_le_bytes());
    for p in &h.parts {
        mix(&p.first.to_le_bytes());
        mix(&p.count.to_le_bytes());
        mix(&[p.flags]);
    }
    mix(&(h.places.len() as u64).to_le_bytes());
    for p in &h.places {
        mix(&p.part.to_le_bytes());
        mix(&[p.turn]);
        for v in p.at { mix(&v.to_le_bytes()); }
        for v in p.lo { mix(&v.to_le_bytes()); }
        for v in p.hi { mix(&v.to_le_bytes()); }
    }
    for v in h.lo { mix(&v.to_le_bytes()); }
    for v in h.hi { mix(&v.to_le_bytes()); }
    for v in h.lot { mix(&v.to_le_bytes()); }
    for v in h.clears { mix(&v.to_le_bytes()); }
    mix(&(h.digs.len() as u64).to_le_bytes());
    for d in &h.digs {
        for v in d.lo { mix(&v.to_le_bytes()); }
        for v in d.hi { mix(&v.to_le_bytes()); }
        mix(&d.y.to_le_bytes());
    }
    mix(&(h.faces.len() as u64).to_le_bytes());
    for f in &h.faces {
        for v in f.from { mix(&v.to_bits().to_le_bytes()); }
        for v in f.to { mix(&v.to_bits().to_le_bytes()); }
        for v in f.n { mix(&v.to_bits().to_le_bytes()); }
        for v in f.y { mix(&v.to_bits().to_le_bytes()); }
        mix(&[u8::from(f.indoors)]);
    }
    mix(&(h.lamps.len() as u64).to_le_bytes());
    for l in &h.lamps {
        for v in l.at { mix(&v.to_bits().to_le_bytes()); }
        mix(&l.warm.to_bits().to_le_bytes());
        mix(&[u8::from(l.out)]);
    }
    mix(&(h.fittings.len() as u64).to_le_bytes());
    for f in &h.fittings {
        mix(&[f.sort as u8, f.form, f.proxy as u8, f.turn, u8::from(f.lit)]);
        for v in f.at { mix(&v.to_bits().to_le_bytes()); }
        for v in f.size { mix(&v.to_le_bytes()); }
        for v in f.kinds { mix(&v.to_le_bytes()); }
        for v in f.anchor { mix(&v.to_le_bytes()); }
        mix(&f.mass.to_le_bytes());
        mix(&f.seed.to_le_bytes());
        if let Some(t) = &f.text {
            mix(&(t.len() as u64).to_le_bytes());
            mix(t.as_bytes());
        }
    }
    mix(&(h.lattices.len() as u64).to_le_bytes());
    for l in &h.lattices {
        for v in l.at { mix(&v.to_bits().to_le_bytes()); }
        mix(&[l.turn]);
        for v in l.a { mix(&v.to_le_bytes()); }
        for v in l.o { mix(&v.to_le_bytes()); }
        for v in l.y { mix(&v.to_le_bytes()); }
    }
    mix(&(h.skins.len() as u64).to_le_bytes());
    for s in &h.skins {
        mix(&s.of.to_le_bytes());
        for v in s.to { mix(&v.to_le_bytes()); }
        mix(&s.chance);
    }
    for i in 0..2000 {
        let roll = |k| crate::hash::hash(i, k, 31337);
        let s = 0.025 * f32::from(1u16 << (roll(1) % 4));
        let a = (roll(2) % 2400) as f32 * 0.01 - 2.0;
        let o = (roll(3) % 2400) as f32 * 0.01 - 2.0;
        let y = (roll(4) % 2000) as f32 * 0.01;
        mix(&h.kind_at((a, o), y, s).to_le_bytes());
    }
    hash
}

#[test]
fn edwardian_style_zero_is_bit_for_bit_unchanged() {
    assert_eq!(HouseStyle::Edwardian.as_u8(), 0);
    assert_eq!(corner().house_style(), HouseStyle::Edwardian);
    assert_eq!(house_fingerprint(&make(&corner())), 0xb4e0_e8b2_9326_6c92, "Edwardian corner() output drifted");
    assert_eq!(house_fingerprint(&make(&corner().mirrored())), 0x2a07_97b7_3a5c_bd6b, "Edwardian mirrored corner() output drifted");
    assert_eq!(house_fingerprint(&make(&between())), 0xd8b8_4053_adc3_c00d, "Edwardian between() output drifted");
}

/// Builds a valid test [`Site`] with explicit style, lot cm dimensions, storeys over street, streets mask, trade, scheme, seed, and ground knots.
#[allow(clippy::too_many_arguments)]
fn styled_site(style: HouseStyle, size_cm: [u16; 2], floors: u8, streets: u8, trade: u8, scheme: u8, seed: u32, ground: [[i16; KNOTS]; 4]) -> Site {
    let mut b = [0u8; HOUSE_BYTES];
    let mut put = |at: usize, v: &[u8]| b[at..at + v.len()].copy_from_slice(v);
    put(0, &record::key([1000, 2000], [1000 + i32::from(size_cm[0]) / 10, 2000 + i32::from(size_cm[1]) / 10]).to_le_bytes());
    put(8, &5_199_718i32.to_le_bytes());
    put(12, &6_689_868i32.to_le_bytes());
    put(16, &(-164_900i32).to_le_bytes());
    put(20, &543i32.to_le_bytes());
    put(24, &size_cm[0].to_le_bytes());
    put(26, &size_cm[1].to_le_bytes());
    put(28, &[style.as_u8(), floors, streets, trade, scheme]);
    put(36, &seed.to_le_bytes());
    for (i, v) in ground.iter().flatten().enumerate() {
        put(40 + i * 2, &v.to_le_bytes());
    }
    let mut bytes = b"HSE1".to_vec();
    bytes.extend(1u32.to_le_bytes());
    bytes.extend(b);
    record::decode(&bytes).expect("sound styled site").remove(0)
}

fn level_ground(cm: i16) -> [[i16; KNOTS]; 4] {
    [[cm; KNOTS]; 4]
}

fn medium_lot(style: HouseStyle) -> Site {
    styled_site(style, [1000, 1800], 3, 0b1, record::GROCERY, 0, 2580, level_ground(40))
}

#[test]
fn hse1_roundtrip_all_styles_and_rejects_unknown_style_codes() {
    let sites: Vec<Site> = HouseStyle::ALL
        .iter()
        .enumerate()
        .map(|(i, &st)| styled_site(st, [600 + (i as u16) * 300, 1600 + (i as u16) * 100], 2 + (i as u8 % 4), if i % 2 == 0 { 0b1 } else { 0b11 }, i as u8 % 2, (i as u8) % 4, 1900 + i as u32 * 13, level_ground(60)))
        .collect();
    let encoded = record::encode(&sites);
    assert_eq!(encoded.len(), 8 + sites.len() * HOUSE_BYTES);
    // Spare bytes [33..36] stay zero in every wire record.
    for i in 0..sites.len() {
        let rec = &encoded[8 + i * HOUSE_BYTES..8 + (i + 1) * HOUSE_BYTES];
        assert_eq!(&rec[33..36], &[0, 0, 0]);
        assert_eq!(rec[28], i as u8);
    }
    let decoded = record::decode(&encoded).expect("round-trip decode");
    assert_eq!(decoded, sites);
    for (s, &want) in decoded.iter().zip(&HouseStyle::ALL) {
        assert_eq!(s.house_style(), want);
    }
    // Trailing section bytes are preserved by `decode_prefix`.
    let mut with_tail = encoded.clone();
    with_tail.extend_from_slice(b"ARC1\x00\x00\x00\x00");
    let (prefix_sites, rest) = record::decode_prefix(&with_tail).expect("decode_prefix");
    assert_eq!(prefix_sites, sites);
    assert_eq!(rest, b"ARC1\x00\x00\x00\x00");

    // Unknown reserved style codes (`>= 5`) are cleanly rejected by `decode_prefix` / `decode`.
    for bad in [5u8, 6, 42, 255] {
        let mut corrupt = record::encode(&sites[..1]);
        corrupt[8 + 28] = bad;
        assert!(record::decode_prefix(&corrupt).is_none(), "style={bad} must be rejected");
        assert!(record::decode(&corrupt).is_none(), "style={bad} must be rejected");
        assert_eq!(HouseStyle::from_u8(bad), None);
    }
    // Direct Rust construction with an unknown raw style gracefully falls back to Edwardian without panicking.
    let mut fallback = sites[0].clone();
    fallback.style = 99;
    assert_eq!(fallback.house_style(), HouseStyle::Edwardian);
    assert_eq!(house_fingerprint(&make(&fallback)), house_fingerprint(&make(&sites[0])));
}

#[test]
fn all_four_new_styles_have_distinct_truthful_wall_materials_and_no_fake_awnings() {
    use crate::kinds::{BRICK, CONCRETE, GLASS, PLASTER, ROCK, WOOD, material};
    let expected = [
        (HouseStyle::BrickCommercial, BRICK, "BrickCommercial"),
        (HouseStyle::StuccoApartment, PLASTER, "StuccoApartment"),
        (HouseStyle::VictorianFlat, WOOD, "VictorianFlat"),
        (HouseStyle::ModernFlat, CONCRETE, "ModernFlat"),
    ];
    for (style, want_mat, name) in expected {
        for scheme in 0..4u8 {
            let site = styled_site(style, [1000, 1800], 3, 0b1, record::GROCERY, scheme, 2580 + u32::from(scheme), level_ground(40));
            let h = make(&site);
            // Zero synthetic striped awnings on any of the four non-Edwardian styles.
            assert_eq!(
                h.fittings.iter().filter(|f| f.sort == Sort::Awning).count(),
                0,
                "{name} scheme={scheme} must not invent synthetic striped awnings"
            );
            // Sample upper-storey front exterior wall plane (`o = 0.05 m`, `y = 6.0..12.5 m`) excluding glass/air.
            let mut counts = [0usize; 16];
            let mut total = 0usize;
            for xi in 8..92 {
                let a = xi as f32 * 0.1;
                for yi in 60..125 {
                    let y = yi as f32 * 0.1 + 0.05;
                    let k = h.kind_at((a, 0.05), y, 0.025);
                    let m = material(k);
                    if k != 0 && m != GLASS {
                        counts[usize::from(m)] += 1;
                        total += 1;
                    }
                }
            }
            assert!(total > 200, "{name} scheme={scheme}: expected solid facade samples, got {total}");
            assert!(
                counts[usize::from(want_mat)] * 10 >= total * 4,
                "{name} scheme={scheme}: expected dominant material {want_mat}, counts={counts:?} (total={total})"
            );
        }
    }
    // Verify StuccoApartment specifically carries a dark stone (`ROCK`/`CONCRETE`) ground base band.
    let stucco = make(&medium_lot(HouseStyle::StuccoApartment));
    let stucco_ref = &stucco;
    let stone_base = (5..95)
        .flat_map(|xi| (12..34).map(move |yi| stucco_ref.kind_at((xi as f32 * 0.1, 0.05), yi as f32 * 0.1 + 0.05, 0.025)))
        .filter(|&k| matches!(material(k), ROCK | CONCRETE))
        .count();
    assert!(stone_base > 100, "StuccoApartment must render a stone base band on ground storey, got {stone_base}");
}

#[test]
fn flat_facades_never_project_bays_while_victorian_projects_twin_canted_bays() {
    use crate::kinds::{GLASS, STEEL, material};
    let sample_bay_projection = |h: &House| -> usize {
        // Sample `o in -0.85..-0.35 m` across upper-floor heights well below the cornice (`y in 5.8..11.2 m`).
        let mut hits = 0usize;
        for xi in 6..94 {
            let a = xi as f32 * 0.1;
            for yi in 58..112 {
                let y = yi as f32 * 0.1 + 0.05;
                for oi in 4..9 {
                    let o = -(oi as f32) * 0.1;
                    let k = h.kind_at((a, o), y, 0.025);
                    if k != 0 && material(k) != STEEL {
                        hits += 1;
                    }
                }
            }
        }
        hits
    };

    for style in [HouseStyle::BrickCommercial, HouseStyle::StuccoApartment, HouseStyle::ModernFlat] {
        let h = make(&medium_lot(style));
        assert_eq!(sample_bay_projection(&h), 0, "{style:?} flat facade must emit zero projecting bay voxels");
        assert!(h.lattices.is_empty(), "{style:?} flat facade must have zero angled bay lattices");
    }

    // BrickCommercial on a >= 9 m, >= 2-storey lot emits wrought-iron STEEL fire-escape landings cleanly above the ground storey.
    let comm = make(&medium_lot(HouseStyle::BrickCommercial));
    let comm_ref = &comm;
    let fe_steel = (35..65)
        .flat_map(|xi| (54..130).map(move |yi| (xi, yi)))
        .flat_map(|(xi, yi)| (2..6).map(move |oi| comm_ref.kind_at((xi as f32 * 0.1, -(oi as f32) * 0.1), yi as f32 * 0.1 + 0.05, 0.025)))
        .filter(|&k| material(k) == STEEL)
        .count();
    assert!(fe_steel > 40, "BrickCommercial should emit central wrought-iron fire escape steel voxels, got {fe_steel}");

    // VictorianFlat projects twin canted bays cleanly with angled lattices and bay glazing.
    let vic = make(&medium_lot(HouseStyle::VictorianFlat));
    let vic_ref = &vic;
    let vic_proj = sample_bay_projection(vic_ref);
    assert!(vic_proj > 400, "VictorianFlat must project twin canted bay windows, got {vic_proj}");
    assert!(vic.lattices.len() >= 4, "VictorianFlat 10 m lot should have twin canted bays (>=4 angled lattices), got {}", vic.lattices.len());
    let vic_bay_glass = (5..95)
        .flat_map(|xi| (58..112).map(move |yi| (xi, yi)))
        .flat_map(|(xi, yi)| (4..10).map(move |oi| vic_ref.kind_at((xi as f32 * 0.1, -(oi as f32) * 0.1), yi as f32 * 0.1 + 0.05, 0.025)))
        .filter(|&k| material(k) == GLASS)
        .count();
    assert!(vic_bay_glass > 30, "VictorianFlat canted bays must contain exterior bay glazing, got {vic_bay_glass}");
}

#[test]
fn rooflines_distinguish_cornice_stepped_parapet_gabled_crest_and_flat_coping() {
    let crown_overhang = |h: &House, roof_m: f32| -> usize {
        // Deep cornice overhang band: `o in -0.68..-0.28 m` around `[roof_m - 0.5, roof_m + 1.0]`.
        let mut hits = 0usize;
        for xi in 8..92 {
            let a = xi as f32 * 0.1;
            for yi in -5..11 {
                let y = roof_m + yi as f32 * 0.1 + 0.05;
                for oi in 3..7 {
                    if h.kind_at((a, -(oi as f32) * 0.1), y, 0.025) != 0 {
                        hits += 1;
                    }
                }
            }
        }
        hits
    };

    // BrickCommercial (`first = 16 + 176 = 192 q = 4.8 m`, 3 floors -> `roof = 552 q = 13.8 m`).
    let comm = make(&medium_lot(HouseStyle::BrickCommercial));
    assert!(crown_overhang(&comm, 13.8) > 120, "BrickCommercial must have heavy projecting bracketed cornice");

    // StuccoApartment (`first = 16 + 152 = 168 q = 4.2 m`, 3 floors -> `roof = 528 q = 13.2 m`).
    let stucco = make(&medium_lot(HouseStyle::StuccoApartment));
    assert_eq!(crown_overhang(&stucco, 13.2), 0, "StuccoApartment must not emit a deep Victorian cornice overhang");
    // Stepped Deco central crest rises above the flanking parapet (`y = 13.2 + 1.15 = 14.35 m`).
    let center_crest = (42..58).filter(|&xi| stucco.kind_at((xi as f32 * 0.1, 0.05), 14.35, 0.025) != 0).count();
    let edge_parapet = (5..18).filter(|&xi| stucco.kind_at((xi as f32 * 0.1, 0.05), 14.35, 0.025) != 0).count();
    assert!(center_crest >= 12 && edge_parapet == 0, "StuccoApartment must step up at center crest ({center_crest}) above edges ({edge_parapet})");

    // VictorianFlat (`lobby = 16 + 32 = 48 q`, `first = 184 q = 4.6 m`, 3 floors -> `roof = 544 q = 13.6 m`, `top = 14.3 m`).
    let vic = make(&medium_lot(HouseStyle::VictorianFlat));
    let vic_ref = &vic;
    assert!(crown_overhang(vic_ref, 13.6) > 120, "VictorianFlat must have ornate bracketed cornice");
    let gable_cells = (42..58)
        .flat_map(|xi| (145..152).map(move |yi| vic_ref.kind_at((xi as f32 * 0.1, 0.0), yi as f32 * 0.1 + 0.05, 0.025)))
        .filter(|&k| k != 0)
        .count();
    assert!(gable_cells > 20, "VictorianFlat must feature a gabled crest rising above the cornice, got {gable_cells}");

    // ModernFlat (`first = 16 + 136 = 152 q = 3.8 m`, 3 floors -> `roof = 512 q = 12.8 m`, `top = 13.15 m`).
    let modern = make(&medium_lot(HouseStyle::ModernFlat));
    assert_eq!(crown_overhang(&modern, 12.8), 0, "ModernFlat must have zero projecting cornice");
    let above_coping = (5..95).filter(|&xi| modern.kind_at((xi as f32 * 0.1, 0.05), 13.30, 0.025) != 0).count();
    assert_eq!(above_coping, 0, "ModernFlat low coping must finish cleanly below roof + 0.50 m");
}

#[test]
fn window_proportions_and_recesses_differ_truthfully_and_open_into_rooms() {
    use crate::kinds::{CONCRETE, GLASS, material};

    // Helper: measure max contiguous horizontal window opening span (glass + slim mullions cutting the exterior wall)
    // and vertical glass height on floor 1.
    let measure_opening = |h: &House, floor_m: f32, wall_mat: u8, o_samples: &[f32]| -> (f32, f32) {
        let mut best_w = 0.0f32;
        let mut best_h = 0.0f32;
        let y_steps = 48;
        let x_steps = 180;
        let mut col_h = vec![0usize; x_steps];
        for yi in 0..y_steps {
            let y = floor_m + 0.35 + yi as f32 * 0.05;
            let mut run = 0usize;
            let mut run_has_glass = false;
            for xi in 0..x_steps {
                let a = 0.5 + xi as f32 * 0.05;
                let has_glass = o_samples.iter().any(|&o| material(h.kind_at((a, o), y, 0.025)) == GLASS);
                let wall_k = h.kind_at((a, 0.05), y, 0.025);
                let in_opening = has_glass || wall_k == 0 || material(wall_k) != wall_mat;
                if has_glass {
                    col_h[xi] += 1;
                    run_has_glass = true;
                }
                if in_opening {
                    run += 1;
                    if run_has_glass {
                        best_w = best_w.max(run as f32 * 0.05);
                    }
                } else {
                    run = 0;
                    run_has_glass = false;
                }
            }
        }
        for h_steps in col_h {
            best_h = best_h.max(h_steps as f32 * 0.05);
        }
        (best_w, best_h)
    };

    // 1. BrickCommercial: deep-recessed glass (air at outer wall face `o = 0.025 m`, glass at `o = 0.15 m`), stone lintel above.
    let comm = make(&medium_lot(HouseStyle::BrickCommercial));
    let mut deep_recess_hits = 0usize;
    let mut lintel_hits = 0usize;
    for xi in 10..90 {
        let a = xi as f32 * 0.1;
        let y_mid = 4.8 + 1.4; // middle of first upper storey window
        if comm.kind_at((a, 0.025), y_mid, 0.025) == 0 && material(comm.kind_at((a, 0.16), y_mid, 0.025)) == GLASS {
            deep_recess_hits += 1;
            // Stone lintel directly above opening (`y = 4.8 + 0.60 + 1.80 + 0.10 = 7.30 m`).
            if material(comm.kind_at((a, -0.025), 7.30, 0.025)) == CONCRETE {
                lintel_hits += 1;
            }
            // Open interior room directly behind the glass (`o = 0.50 m`).
            assert_eq!(comm.kind_at((a, 0.50), y_mid, 0.025), 0, "BrickCommercial window at a={a} must open into room");
        }
    }
    assert!(deep_recess_hits >= 10, "BrickCommercial must have deep-recessed upper sash windows, got {deep_recess_hits}");
    assert!(lintel_hits >= 10, "BrickCommercial upper windows must carry flat stone lintels, got {lintel_hits}");

    // 2. StuccoApartment: wide grouped/tripartite window (`w >= 2.0 m`, wider than tall).
    let stucco = make(&medium_lot(HouseStyle::StuccoApartment));
    let (stucco_w, stucco_h) = measure_opening(&stucco, 4.2, crate::kinds::PLASTER, &[0.11, 0.13]);
    assert!(stucco_w >= 2.0 && stucco_w > stucco_h * 1.25, "StuccoApartment tripartite opening must be wide: w={stucco_w:.2} h={stucco_h:.2}");

    // 3. VictorianFlat: tall narrow sash windows (`h > w * 1.5`).
    let vic = make(&medium_lot(HouseStyle::VictorianFlat));
    // Measure tall narrow stair/wall sash near `a = 5.0 m` (`o = 0.08..0.14 m`).
    let (vic_w, vic_h) = measure_opening(&vic, 4.6, crate::kinds::WOOD, &[0.08, 0.11, 0.13]);
    assert!(vic_h > vic_w * 1.25 && vic_h >= 1.50, "VictorianFlat sash must be tall and narrow: w={vic_w:.2} h={vic_h:.2}");

    // 4. ModernFlat: wide horizontal ribbon window band (`w >= 3.5 m`, aspect ratio `w > h * 2.5`).
    let modern = make(&medium_lot(HouseStyle::ModernFlat));
    let (mod_w, mod_h) = measure_opening(&modern, 3.8, CONCRETE, &[0.08, 0.10]);
    assert!(mod_w >= 3.5 && mod_w > mod_h * 2.5, "ModernFlat ribbon window must be wide and horizontal: w={mod_w:.2} h={mod_h:.2}");
}

#[test]
fn all_four_new_styles_are_walkable_from_sidewalk_into_every_room_floor_and_roof() {
    let cases = [
        (HouseStyle::BrickCommercial, "BrickCommercial", medium_lot(HouseStyle::BrickCommercial), 4.8f32),
        (HouseStyle::StuccoApartment, "StuccoApartment", medium_lot(HouseStyle::StuccoApartment), 4.2),
        (HouseStyle::VictorianFlat, "VictorianFlat", medium_lot(HouseStyle::VictorianFlat), 4.6),
        (HouseStyle::ModernFlat, "ModernFlat", medium_lot(HouseStyle::ModernFlat), 3.8),
        // Also verify sloped-street walkability for BrickCommercial corner & ModernFlat hillside.
        (
            HouseStyle::BrickCommercial,
            "BrickCommercial sloped corner",
            styled_site(
                HouseStyle::BrickCommercial,
                [1800, 2100],
                3,
                0b11,
                record::GROCERY,
                1,
                2581,
                [
                    [200, 185, 170, 155, 140, 125, 110, 95, 80],
                    [200, 215, 230, 245, 260, 275, 290, 305, 320],
                    [80, 95, 110, 125, 140, 155, 170, 185, 200],
                    [320, 305, 290, 275, 260, 245, 230, 215, 200],
                ],
            ),
            7.6,
        ),
    ];

    for (style, label, site, expected_first_m) in cases {
        let h = make(&site);
        let cells = Cells::of(&h, &site);
        let start_a = f32::from(site.width) / Q * 0.5;
        let start_y = site.ground(0, start_a * Q) / Q;
        let street = cells.walked(cell([start_a, start_y, -1.5]));
        let dark = dark_rooms(&h, &street);
        assert!(dark.is_empty(), "{label} ({style:?}): unreachable lit rooms {dark:?}");

        let on_band = |y_lo: f32, y_hi: f32| -> usize {
            street
                .iter()
                .filter(|p| {
                    let ym = p[1] as f32 * 0.1;
                    if ym < y_lo || ym > y_hi {
                        return false;
                    }
                    let (u, w) = world(&h, p[0], p[2]);
                    let (a, o) = h.at(u, w);
                    o > 12.0 && a > 8.0 && a < f32::from(site.width) - 8.0
                })
                .count()
        };

        // Ground floor interior walkable from the sidewalk.
        let ground_places = on_band(0.0, expected_first_m - 0.5);
        assert!(ground_places >= 400, "{label}: ground floor has only {ground_places} walkable places");

        // Every upper floor + roof walkable via the stair hall.
        for floor in 0..=usize::from(site.floors) {
            let y = expected_first_m + floor as f32 * 3.0;
            let places = on_band(y - 0.35, y + 0.35);
            assert!(places >= 400, "{label} floor {floor} (y≈{y:.1} m): only {places} walkable places");
        }

        // Verify any wall-mounted fittings (e.g., BrickCommercial fascia signs) have solid wall behind them.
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
            assert!(all > 0 && held * 10 >= all * 9, "{label} fitting {:?} {:?}: {held} of {all} backed", f.sort, f.text);
        }
    }
}

#[test]
fn all_styles_survive_narrow_medium_wide_lots_and_two_to_five_storeys_without_panics() {
    let lots: [([u16; 2], u8); 4] = [
        ([600, 1600], 0b1),   // narrow 6 m mid-block
        ([1000, 1800], 0b1),  // medium 10 m mid-block
        ([1800, 2100], 0b11), // wide 18 m corner
        ([400, 600], 0b1),    // extreme minimum 4 m x 6 m lot allowed by HSE1
    ];
    let sloped = [
        [120, 110, 100, 90, 80, 70, 60, 50, 40],
        [120, 130, 140, 150, 160, 170, 180, 190, 200],
        [40, 50, 60, 70, 80, 90, 100, 110, 120],
        [200, 190, 180, 170, 160, 150, 140, 130, 120],
    ];
    for style in [HouseStyle::BrickCommercial, HouseStyle::StuccoApartment, HouseStyle::VictorianFlat, HouseStyle::ModernFlat] {
        for (idx, &(size_cm, streets)) in lots.iter().enumerate() {
            for floors in 1..=5u8 {
                let trade = if idx % 2 == 0 { record::GROCERY } else { record::GARAGES };
                let ground = if idx == 2 { sloped } else { level_ground(40) };
                let site = styled_site(style, size_cm, floors, streets, trade, 255, 4000 + u32::from(floors) * 31 + idx as u32, ground);
                let h = make(&site);
                let [solids, _parts, places] = h.counts();
                assert!(h.heap_bytes() < 512 * 1024, "{style:?} {size_cm:?} f={floors}: {} bytes", h.heap_bytes());
                let max_lamps = 32 * usize::from(floors) + 32;
                assert!(places < 4096 && solids < 12_288 && h.faces.len() < 256 && h.lamps.len() < max_lamps, "{style:?} {size_cm:?} f={floors}: counts={:?} faces={} lamps={}", h.counts(), h.faces.len(), h.lamps.len());
                assert!(h.starts.windows(2).all(|w| w[1] - w[0] < 200), "{style:?} {size_cm:?} f={floors}: dense tile");

                // Spot-check column vs kind_at consistency.
                let mut out = [0; 64];
                h.column((2.0, 0.05), 0.05, 0.1, 0..64, &mut out);
                for row in [5usize, 20, 45, 60] {
                    assert_eq!(out[row], h.kind_at((2.0, 0.05), (row as f32 + 0.5) * 0.1, 0.1));
                }
                // Right-corner mirror must also build cleanly without panicking.
                if streets == 0b11 {
                    let mirrored = make(&site.mirrored());
                    assert!(mirrored.heap_bytes() < 512 * 1024);
                }
            }
        }
    }
}

/// Builds a valid test [`Site`] with full WS4 data fields (`wall_ci`, `eave_2dm`, `detail_flags`, `trade`, `floors`).
#[allow(clippy::too_many_arguments)]
fn data_site(
    style: HouseStyle,
    size_cm: [u16; 2],
    floors: u8,
    streets: u8,
    trade: HouseTrade,
    scheme: u8,
    wall_ci: u8,
    eave_2dm: u8,
    detail_flags: u8,
    seed: u32,
    ground: [[i16; KNOTS]; 4],
) -> Site {
    let mut b = [0u8; HOUSE_BYTES];
    let mut put = |at: usize, v: &[u8]| b[at..at + v.len()].copy_from_slice(v);
    put(0, &record::key([1000, 2000], [1000 + i32::from(size_cm[0]) / 10, 2000 + i32::from(size_cm[1]) / 10]).to_le_bytes());
    put(8, &5_199_718i32.to_le_bytes());
    put(12, &6_689_868i32.to_le_bytes());
    put(16, &(-164_900i32).to_le_bytes());
    put(20, &543i32.to_le_bytes());
    put(24, &size_cm[0].to_le_bytes());
    put(26, &size_cm[1].to_le_bytes());
    put(28, &[style.as_u8(), floors, streets, trade.as_u8(), scheme, wall_ci, eave_2dm, detail_flags]);
    put(36, &seed.to_le_bytes());
    for (i, v) in ground.iter().flatten().enumerate() {
        put(40 + i * 2, &v.to_le_bytes());
    }
    let mut bytes = b"HSE1".to_vec();
    bytes.extend(1u32.to_le_bytes());
    bytes.extend(b);
    record::decode(&bytes).expect("sound data site").remove(0)
}

#[test]
fn hse1_v2_data_fields_roundtrip_and_reject_invalid_values() {
    use record::{BayOverride, HouseTrade, RoofOverride, WindowOverride, pack_detail_flags};

    let flags_all = [
        0u8,
        pack_detail_flags(BayOverride::None, RoofOverride::Flat, WindowOverride::Ribbon, false, false),
        pack_detail_flags(BayOverride::Canted, RoofOverride::Parapet, WindowOverride::Grouped, true, false),
        pack_detail_flags(BayOverride::Square, RoofOverride::Cornice, WindowOverride::Sash, true, true),
        pack_detail_flags(BayOverride::StyleDefault, RoofOverride::StyleDefault, WindowOverride::StyleDefault, false, true),
    ];
    let mut sites = Vec::new();
    for (i, &trade) in HouseTrade::ALL.iter().enumerate() {
        let style = HouseStyle::ALL[i % HouseStyle::ALL.len()];
        let wall_ci = [0u8, 1, crate::kinds::grey(5), crate::kinds::colour(12, 2), record::MAX_WALL_CI][i];
        let eave_2dm = [0u8, 28, 78, 128, 255][i];
        let floors = [0u8, 1, 4, 7, 10][i];
        sites.push(data_site(style, [1200, 1800], floors, 0b11, trade, 255, wall_ci, eave_2dm, flags_all[i], 3000 + i as u32, level_ground(40)));
    }
    let encoded = record::encode(&sites);
    assert_eq!(encoded.len(), 8 + sites.len() * HOUSE_BYTES, "HOUSE_BYTES wire size must stay 112");
    let decoded = record::decode(&encoded).expect("round-trip decode");
    assert_eq!(decoded, sites);

    // Check typed accessors on every decoded record.
    assert_eq!(decoded[0].house_trade(), HouseTrade::Grocery);
    assert_eq!(decoded[0].wall_colour(), None);
    assert_eq!(decoded[0].eave_q(), None);
    assert_eq!(decoded[0].floors, 0);

    assert_eq!(decoded[1].house_trade(), HouseTrade::Garages);
    assert_eq!(decoded[1].wall_colour(), Some(1));
    assert_eq!(decoded[1].eave_q(), Some(28 * 8));
    assert_eq!(decoded[1].bay_override(), BayOverride::None);
    assert_eq!(decoded[1].roof_override(), RoofOverride::Flat);
    assert_eq!(decoded[1].window_override(), WindowOverride::Ribbon);
    assert!(!decoded[1].fire_escape() && !decoded[1].dark_base());

    assert_eq!(decoded[2].house_trade(), HouseTrade::Lobby);
    assert_eq!(decoded[2].bay_override(), BayOverride::Canted);
    assert_eq!(decoded[2].roof_override(), RoofOverride::Parapet);
    assert_eq!(decoded[2].window_override(), WindowOverride::Grouped);
    assert!(decoded[2].fire_escape() && !decoded[2].dark_base());

    assert_eq!(decoded[3].house_trade(), HouseTrade::Cafe);
    assert_eq!(decoded[3].bay_override(), BayOverride::Square);
    assert_eq!(decoded[3].roof_override(), RoofOverride::Cornice);
    assert_eq!(decoded[3].window_override(), WindowOverride::Sash);
    assert!(decoded[3].fire_escape() && decoded[3].dark_base());

    assert_eq!(decoded[4].house_trade(), HouseTrade::Stoop);
    assert_eq!(decoded[4].wall_colour(), Some(247));
    assert_eq!(decoded[4].eave_q(), Some(255 * 8));
    assert_eq!(decoded[4].floors, 10);

    // Reject invalid wall_ci (> 247), floors (> 10), and trade (> 4).
    let base = record::encode(&sites[..1]);
    for bad_ci in [248u8, 250, 255] {
        let mut c = base.clone();
        c[8 + 33] = bad_ci;
        assert!(record::decode(&c).is_none(), "wall_ci={bad_ci} must be rejected");
    }
    for bad_floors in [11u8, 12, 255] {
        let mut c = base.clone();
        c[8 + 29] = bad_floors;
        assert!(record::decode(&c).is_none(), "floors={bad_floors} must be rejected");
    }
    for bad_trade in [5u8, 6, 99, 255] {
        let mut c = base.clone();
        c[8 + 31] = bad_trade;
        assert!(record::decode(&c).is_none(), "trade={bad_trade} must be rejected");
        assert_eq!(HouseTrade::from_u8(bad_trade), None);
    }

    // Direct Rust constructor safety: out-of-range raw wall_ci / trade clamp & fall back cleanly without panicking.
    let mut raw = decoded[1].clone();
    raw.wall_ci = 252;
    raw.trade = 99;
    assert_eq!(raw.wall_colour(), Some(record::MAX_WALL_CI));
    assert_eq!(raw.house_trade(), HouseTrade::Grocery);
    let _ = make(&raw);
}

#[test]
fn wall_ci_tints_outer_facade_preserving_each_styles_material() {
    use crate::kinds::{BRICK, CONCRETE, PLASTER, WOOD, colour, grey, material};

    let cases = [
        (HouseStyle::Edwardian, 0u8, BRICK, "Edwardian brick"),
        (HouseStyle::Edwardian, 2u8, WOOD, "Edwardian wood"),
        (HouseStyle::BrickCommercial, 0u8, BRICK, "BrickCommercial"),
        (HouseStyle::StuccoApartment, 0u8, PLASTER, "StuccoApartment"),
        (HouseStyle::VictorianFlat, 0u8, WOOD, "VictorianFlat"),
        (HouseStyle::ModernFlat, 0u8, CONCRETE, "ModernFlat"),
    ];
    for target_ci in [colour(12, 2), colour(1, 5), grey(4), record::MAX_WALL_CI] {
        for (style, scheme, want_mat, label) in cases {
            let site = data_site(style, [1000, 1800], 3, 0b1, HouseTrade::Grocery, scheme, target_ci, 0, 0, 2600, level_ground(40));
            let h = make(&site);
            let (mut mat_hits, mut exact_ci_hits) = (0usize, 0usize);
            for xi in 8..92 {
                let a = xi as f32 * 0.1;
                for yi in 60..124 {
                    let y = yi as f32 * 0.1 + 0.05;
                    let k = h.kind_at((a, 0.05), y, 0.025);
                    if k != 0 && material(k) == want_mat {
                        mat_hits += 1;
                        if common::material_colour(k) == target_ci {
                            exact_ci_hits += 1;
                        }
                    }
                }
            }
            assert!(mat_hits > 150, "{label} wall_ci={target_ci}: expected cladding material {want_mat}, got {mat_hits} hits");
            assert!(
                exact_ci_hits * 10 >= mat_hits * 7,
                "{label} wall_ci={target_ci}: expected exact palette byte {target_ci} on >=70% of cladding ({exact_ci_hits}/{mat_hits})"
            );
        }
    }
}

#[test]
fn eave_2dm_produces_accurate_building_heights_and_equal_upper_storeys() {
    use crate::kinds::{ROOFING, material};

    // Helper: detect main roof deck height (in metres) by finding the ROOFING layer with widest coverage over the interior.
    let roof_deck_m = |h: &House, max_y_m: f32| -> f32 {
        let (mut best_y, mut best_hits) = (0.0f32, 0usize);
        for yi in 20..(max_y_m * 10.0) as i32 {
            let y = yi as f32 * 0.1 + 0.05;
            let mut hits = 0usize;
            for xi in (15..85).step_by(5) {
                for oi in (20..120).step_by(10) {
                    if material(h.kind_at((xi as f32 * 0.1, oi as f32 * 0.1), y, 0.1)) == ROOFING {
                        hits += 1;
                    }
                }
            }
            if hits > best_hits {
                best_hits = hits;
                best_y = y;
            }
        }
        best_y
    };

    // 1. Single-storey 5.6 m commercial building (`floors = 0`, `eave_2dm = 28`).
    let s1 = data_site(HouseStyle::BrickCommercial, [1200, 1600], 0, 0b1, HouseTrade::Cafe, 0, 0, 28, 0, 4101, level_ground(40));
    let h1 = make(&s1);
    let r1 = roof_deck_m(&h1, 10.0);
    assert!((r1 - 5.55).abs() <= 0.15, "1-storey 5.6 m roof deck expected ~5.55 m, got {r1:.2} m");
    // Verify 1-storey building is walkable from street into interior with zero stairs-to-nowhere.
    let cells1 = Cells::of(&h1, &s1);
    let walked1 = cells1.walked(cell([6.0, 0.4, -1.2]));
    assert!(dark_rooms(&h1, &walked1).is_empty(), "1-storey 5.6 m cafe must have zero unreachable rooms");

    // 2. 3-storey 15.6 m sloped corner (`floors = 2` upper storeys over street, `eave_2dm = 78`, 13% SF slope).
    let sloped = [
        [260, 232, 205, 178, 150, 122, 95, 68, 40],
        [260, 285, 310, 335, 360, 385, 410, 435, 460],
        [40, 65, 90, 115, 140, 165, 190, 215, 240],
        [460, 432, 405, 378, 350, 322, 295, 268, 240],
    ];
    let s3 = data_site(HouseStyle::Edwardian, [1800, 2000], 2, 0b11, HouseTrade::Grocery, 0, 0, 78, 0, 4102, sloped);
    let f3 = common::allocate_floors(&s3, 104, common::SHOP_STOREY);
    assert_eq!(f3.len(), 3);
    assert_eq!(*f3.last().unwrap(), 78 * 8, "3-storey sloped corner roof must equal 15.6 m (624 q)");
    for w in f3.windows(2) {
        let h_m = f32::from(w[1] - w[0]) / Q;
        assert!((2.7..=4.2).contains(&h_m), "storey height {h_m:.2} m out of [2.7, 4.2] m");
    }
    let h3 = make(&s3);
    let r3 = roof_deck_m(&h3, 20.0);
    assert!((r3 - 15.55).abs() <= 0.15, "3-storey 15.6 m sloped corner roof expected ~15.55 m, got {r3:.2} m");

    // 3. 7-storey 25.6 m apartment (`floors = 6` upper storeys + ground, `eave_2dm = 128`).
    let s7 = data_site(HouseStyle::StuccoApartment, [1400, 1800], 6, 0b1, HouseTrade::Lobby, 0, 0, 128, 0, 4103, level_ground(40));
    let f7 = common::allocate_floors(&s7, 16, 152);
    assert_eq!(f7.len(), 7);
    assert_eq!(*f7.last().unwrap(), 128 * 8, "7-storey 25.6 m apartment roof must equal 25.6 m (1024 q)");
    let d7: Vec<i16> = f7.windows(2).map(|w| w[1] - w[0]).collect();
    assert!(d7.iter().all(|&h| h == d7[0] && (common::MIN_UPPER_Q..=common::MAX_UPPER_Q).contains(&h)), "7-storey upper rhythm must be equal & bounded: {d7:?}");
    let h7 = make(&s7);
    assert!(h7.heap_bytes() < 512 * 1024);
    let r7 = roof_deck_m(&h7, 30.0);
    assert!((r7 - 25.55).abs() <= 0.15, "7-storey 25.6 m roof expected ~25.55 m, got {r7:.2} m");

    // 4. 8-storey 34.4 m tower (`floors = 7` upper storeys + ground, `eave_2dm = 172`).
    let s8 = data_site(HouseStyle::BrickCommercial, [1600, 2000], 7, 0b11, HouseTrade::Lobby, 0, 0, 172, 0, 4104, level_ground(40));
    let f8 = common::allocate_floors(&s8, 16, common::SHOP_STOREY);
    assert_eq!(f8.len(), 8);
    assert_eq!(*f8.last().unwrap(), 172 * 8, "8-storey 34.4 m tower roof must equal 34.4 m (1376 q)");
    let d8: Vec<i16> = f8.windows(2).map(|w| w[1] - w[0]).collect();
    assert!(d8.iter().all(|&h| h == d8[0] && h <= common::MAX_UPPER_Q && f32::from(h) / Q <= 4.4), "8-storey tower must have equal storeys <= 4.2 m: {d8:?}");
    let h8 = make(&s8);
    assert!(h8.heap_bytes() < 512 * 1024);
    let r8 = roof_deck_m(&h8, 38.0);
    assert!((r8 - 34.35).abs() <= 0.15, "8-storey 34.4 m roof expected ~34.35 m, got {r8:.2} m");

    // 5. Extreme tall/short eave clamping & 10-upper-floor tower survival (0 stretched > 4.4 m or squished < 2.4 m).
    let tall_mismatch = data_site(HouseStyle::ModernFlat, [1200, 1800], 2, 0b1, HouseTrade::Garages, 0, 0, 220, 0, 4105, level_ground(40));
    let ft = common::allocate_floors(&tall_mismatch, 16, 136);
    assert!(ft.windows(2).all(|w| w[1] - w[0] <= common::MAX_UPPER_Q), "never stretch storeys past 4.2 m: {ft:?}");

    let short_mismatch = data_site(HouseStyle::ModernFlat, [1200, 1800], 6, 0b1, HouseTrade::Garages, 0, 0, 60, 0, 4106, level_ground(40));
    let fs = common::allocate_floors(&short_mismatch, 16, 136);
    assert!(fs.windows(2).all(|w| w[1] - w[0] >= common::MIN_UPPER_Q), "never squish storeys below 2.7 m: {fs:?}");

    let tower10 = data_site(HouseStyle::StuccoApartment, [1400, 1800], 10, 0b1, HouseTrade::Lobby, 0, 0, 200, 0, 4107, level_ground(40));
    let h10 = make(&tower10);
    assert!(h10.heap_bytes() < 512 * 1024, "11-storey tower must fit memory budget");
}

#[test]
fn detail_flags_visibly_override_bays_roofs_windows_fire_escapes_and_dark_base() {
    use crate::kinds::{CONCRETE, STEEL, grey, material};
    use record::{BayOverride, RoofOverride, WindowOverride, pack_detail_flags};

    let sample_bay = |h: &House| -> usize {
        let mut hits = 0usize;
        for xi in 6..94 {
            let a = xi as f32 * 0.1;
            for yi in 58..112 {
                let y = yi as f32 * 0.1 + 0.05;
                for oi in 4..9 {
                    let k = h.kind_at((a, -(oi as f32) * 0.1), y, 0.025);
                    if k != 0 && material(k) != STEEL {
                        hits += 1;
                    }
                }
            }
        }
        hits
    };
    let crown_overhang = |h: &House, roof_m: f32| -> usize {
        let mut hits = 0usize;
        for xi in 8..92 {
            let a = xi as f32 * 0.1;
            for yi in -5..11 {
                let y = roof_m + yi as f32 * 0.1 + 0.05;
                for oi in 3..7 {
                    if h.kind_at((a, -(oi as f32) * 0.1), y, 0.025) != 0 {
                        hits += 1;
                    }
                }
            }
        }
        hits
    };

    // 1. `bay_override`: None flattens VictorianFlat; Canted adds angled bays to BrickCommercial; Square adds box bays without diagonal lattices.
    let vic_flat = make(&data_site(
        HouseStyle::VictorianFlat, [1000, 1800], 3, 0b1, HouseTrade::Stoop, 0, 0, 0,
        pack_detail_flags(BayOverride::None, RoofOverride::StyleDefault, WindowOverride::StyleDefault, false, false),
        5001, level_ground(40),
    ));
    assert_eq!(sample_bay(&vic_flat), 0, "BayOverride::None must remove projecting bays on VictorianFlat");
    assert!(vic_flat.lattices.is_empty(), "BayOverride::None must emit zero bay lattices");

    let comm_canted = make(&data_site(
        HouseStyle::BrickCommercial, [1000, 1800], 3, 0b1, HouseTrade::Grocery, 0, 0, 0,
        pack_detail_flags(BayOverride::Canted, RoofOverride::StyleDefault, WindowOverride::StyleDefault, false, false),
        5002, level_ground(40),
    ));
    assert!(sample_bay(&comm_canted) > 300, "BayOverride::Canted must emit projecting canted bays on BrickCommercial");
    assert!(comm_canted.lattices.len() >= 2, "BayOverride::Canted must register angled bay lattices");

    let stucco_square = make(&data_site(
        HouseStyle::StuccoApartment, [1000, 1800], 3, 0b1, HouseTrade::Lobby, 0, 0, 0,
        pack_detail_flags(BayOverride::Square, RoofOverride::StyleDefault, WindowOverride::StyleDefault, false, false),
        5003, level_ground(40),
    ));
    assert!(sample_bay(&stucco_square) > 300, "BayOverride::Square must emit projecting rectangular box bays");
    assert!(stucco_square.lattices.is_empty(), "BayOverride::Square must stay axis-aligned with zero diagonal lattices");

    // 2. `roof_override`: Flat strips BrickCommercial cornice; Cornice adds deep bracketed overhang to ModernFlat; Parapet adds stepped crest to ModernFlat.
    let comm_flat_roof = make(&data_site(
        HouseStyle::BrickCommercial, [1000, 1800], 3, 0b1, HouseTrade::Grocery, 0, 0, 0,
        pack_detail_flags(BayOverride::StyleDefault, RoofOverride::Flat, WindowOverride::StyleDefault, false, false),
        5004, level_ground(40),
    ));
    assert_eq!(crown_overhang(&comm_flat_roof, 13.8), 0, "RoofOverride::Flat must suppress cornice overhang on BrickCommercial");

    let mod_cornice = make(&data_site(
        HouseStyle::ModernFlat, [1000, 1800], 3, 0b1, HouseTrade::Garages, 0, 0, 0,
        pack_detail_flags(BayOverride::StyleDefault, RoofOverride::Cornice, WindowOverride::StyleDefault, false, false),
        5005, level_ground(40),
    ));
    assert!(crown_overhang(&mod_cornice, 12.8) > 100, "RoofOverride::Cornice must add projecting cornice to ModernFlat");

    let mod_parapet = make(&data_site(
        HouseStyle::ModernFlat, [1000, 1800], 3, 0b1, HouseTrade::Garages, 0, 0, 0,
        pack_detail_flags(BayOverride::StyleDefault, RoofOverride::Parapet, WindowOverride::StyleDefault, false, false),
        5006, level_ground(40),
    ));
    assert_eq!(crown_overhang(&mod_parapet, 12.8), 0, "RoofOverride::Parapet must have zero deep cornice overhang");
    let center_step = (42..58).filter(|&xi| mod_parapet.kind_at((xi as f32 * 0.1, 0.05), 13.95, 0.025) != 0).count();
    let edge_step = (5..18).filter(|&xi| mod_parapet.kind_at((xi as f32 * 0.1, 0.05), 13.95, 0.025) != 0).count();
    assert!(center_step >= 12 && edge_step == 0, "RoofOverride::Parapet must emit stepped central parapet ({center_step} vs {edge_step})");

    // 3. `window_override`: Ribbon widens BrickCommercial glazing; Sash narrows ModernFlat glazing.
    let count_glass = |h: &House, floor_m: f32| -> usize {
        (6..94)
            .flat_map(|xi| (4..24).map(move |yi| (xi, yi)))
            .filter(|&(xi, yi)| {
                let a = xi as f32 * 0.1;
                let y = floor_m + yi as f32 * 0.1;
                [0.08f32, 0.11, 0.14].iter().any(|&o| material(h.kind_at((a, o), y, 0.025)) == crate::kinds::GLASS)
            })
            .count()
    };
    let mod_ribbon = make(&data_site(HouseStyle::ModernFlat, [1000, 1800], 3, 0b1, HouseTrade::Garages, 0, 0, 0, 0, 5007, level_ground(40)));
    let mod_sash = make(&data_site(
        HouseStyle::ModernFlat, [1000, 1800], 3, 0b1, HouseTrade::Garages, 0, 0, 0,
        pack_detail_flags(BayOverride::StyleDefault, RoofOverride::StyleDefault, WindowOverride::Sash, false, false),
        5007, level_ground(40),
    ));
    assert_ne!(house_fingerprint(&mod_ribbon), house_fingerprint(&mod_sash), "WindowOverride::Sash must alter ModernFlat facade");
    assert!(count_glass(&mod_ribbon, 3.8) != count_glass(&mod_sash, 3.8), "WindowOverride::Sash must change glazing layout on ModernFlat");

    let comm_ribbon = make(&data_site(
        HouseStyle::BrickCommercial, [1000, 1800], 3, 0b1, HouseTrade::Grocery, 0, 0, 0,
        pack_detail_flags(BayOverride::StyleDefault, RoofOverride::StyleDefault, WindowOverride::Ribbon, false, false),
        5008, level_ground(40),
    ));
    let comm_grouped = make(&data_site(
        HouseStyle::BrickCommercial, [1000, 1800], 3, 0b1, HouseTrade::Grocery, 0, 0, 0,
        pack_detail_flags(BayOverride::StyleDefault, RoofOverride::StyleDefault, WindowOverride::Grouped, false, false),
        5008, level_ground(40),
    ));
    assert_ne!(house_fingerprint(&comm_ribbon), house_fingerprint(&comm_grouped), "WindowOverride::Ribbon vs Grouped must differ");

    // 4. `fire_escape`: adds wrought-iron exterior STEEL balconies on qualifying fronts (`w >= 9 m`, `floors >= 2`).
    let fe_steel = |h: &House| -> usize {
        (10..90)
            .flat_map(|xi| (52..130).map(move |yi| (xi, yi)))
            .flat_map(|(xi, yi)| (2..6).map(move |oi| h.kind_at((xi as f32 * 0.1, -(oi as f32) * 0.1), yi as f32 * 0.1 + 0.05, 0.025)))
            .filter(|&k| material(k) == STEEL)
            .count()
    };
    let stucco_no_fe = make(&data_site(HouseStyle::StuccoApartment, [1000, 1800], 3, 0b1, HouseTrade::Lobby, 0, 0, 0, 0, 5009, level_ground(40)));
    let stucco_fe = make(&data_site(
        HouseStyle::StuccoApartment, [1000, 1800], 3, 0b1, HouseTrade::Lobby, 0, 0, 0,
        record::DETAIL_FIRE_ESCAPE, 5009, level_ground(40),
    ));
    assert_eq!(fe_steel(&stucco_no_fe), 0, "StuccoApartment default must have zero fire-escape steel");
    assert!(fe_steel(&stucco_fe) > 40, "DETAIL_FIRE_ESCAPE must emit wrought-iron fire escape steel on StuccoApartment");

    // 5. `dark_base`: emits matte dark charcoal CONCRETE (grey(10)) plinth band on ground storey.
    let ed_dark = &make(&data_site(
        HouseStyle::Edwardian, [1000, 1800], 3, 0b1, HouseTrade::Lobby, 0, 0, 0,
        record::DETAIL_DARK_BASE, 5010, level_ground(40),
    ));
    let dark_plinth = (4..96)
        .flat_map(|xi| (8..34).map(move |yi| ed_dark.kind_at((xi as f32 * 0.1, 0.05), yi as f32 * 0.1 + 0.05, 0.025)))
        .filter(|&k| material(k) == CONCRETE && common::material_colour(k) == grey(10))
        .count();
    assert!(dark_plinth > 150, "DETAIL_DARK_BASE must emit dark plinth voxels on ground storey, got {dark_plinth}");
}

#[test]
fn rooftops_emit_bulkhead_skylight_and_tall_mechanical_penthouse_with_roof_access() {
    use crate::kinds::{CONCRETE, GLASS, STEEL, material};

    // 1. Single-storey (`floors == 0`): zero roof stair bulkhead rising above parapet.
    let s0 = data_site(HouseStyle::ModernFlat, [1200, 1600], 0, 0b1, HouseTrade::Cafe, 0, 0, 24, 0, 6001, level_ground(40));
    let h0 = &make(&s0);
    let above_s0 = (15..105)
        .flat_map(|xi| (15..145).map(move |oi| h0.kind_at((xi as f32 * 0.1, oi as f32 * 0.1), 6.2, 0.1)))
        .filter(|&k| k != 0)
        .count();
    assert_eq!(above_s0, 0, "1-storey building must have no stair bulkhead rising above its 4.8 m roof");

    // 2. Wide 5-storey apartment (`16 m x 18 m`, `floors = 4` -> `roof = 4.2 + 4 * 3.0 = 16.2 m`):
    //    must generate enclosed stair bulkhead, wide glazed skylight/lightwell, and mechanical penthouse with steel vents/grilles!
    let wide_tall = data_site(HouseStyle::StuccoApartment, [1600, 1800], 4, 0b1, HouseTrade::Lobby, 0, 0, 0, 0, 6002, level_ground(40));
    let ht = &make(&wide_tall);
    let roof_m = 16.2f32;
    // Enclosed stair bulkhead stands over the stair hall (`a ~ 7.0..9.0 m`, `y = roof + 1.5 m`).
    let bulkhead_wall = (66..94)
        .flat_map(|xi| (20..76).map(move |oi| ht.kind_at((xi as f32 * 0.1, oi as f32 * 0.1), roof_m + 1.5, 0.1)))
        .filter(|&k| k != 0)
        .count();
    assert!(bulkhead_wall > 30, "multi-storey building must emit enclosed stair bulkhead walls, got {bulkhead_wall}");
    // Wide building (`>= 14 m x 14 m`) must emit a glazed skylight/lightwell frame (`PANE` glass above roof).
    let skylight_glass = (10..150)
        .flat_map(|xi| (25..155).map(move |oi| (xi, oi)))
        .filter(|&(xi, oi)| {
            [0.45f32, 0.65, 0.85].iter().any(|&dy| material(ht.kind_at((xi as f32 * 0.1, oi as f32 * 0.1), roof_m + dy, 0.025)) == GLASS)
        })
        .count();
    assert!(skylight_glass > 60, "wide >=14 m building must emit glazed skylight/lightwell frame, got {skylight_glass}");
    // Tall block (`floors >= 4`) must emit mechanical penthouse (`CONCRETE` + `STEEL` exhaust stacks rising to `roof + 2.5 m`).
    let mech_penthouse = (10..150)
        .flat_map(|xi| (95..168).map(move |oi| ht.kind_at((xi as f32 * 0.1, oi as f32 * 0.1), roof_m + 1.8, 0.1)))
        .filter(|&k| matches!(material(k), CONCRETE | STEEL))
        .count();
    assert!(mech_penthouse > 100, "tall floors>=4 block must emit mechanical penthouse on roof, got {mech_penthouse}");

    // Verify walkable sidewalk -> stair -> every upper floor -> open roof bulkhead door -> roof deck!
    let cells = Cells::of(ht, &wide_tall);
    let walked = cells.walked(cell([8.0, 0.4, -1.2]));
    let dark = dark_rooms(ht, &walked);
    assert!(dark.is_empty(), "5-storey wide block must have zero unreachable rooms: {dark:?}");
    let roof_walk = walked
        .iter()
        .filter(|p| {
            let ym = p[1] as f32 * 0.1;
            ym >= roof_m - 0.25 && ym <= roof_m + 0.25
        })
        .count();
    assert!(roof_walk >= 800, "5-storey roof deck must be broadly walkable via bulkhead door, got {roof_walk} places");
}

#[test]
fn all_five_trades_across_styles_and_sloped_corners_are_walkable_and_light_built_crashable() {
    use crate::kinds::{GLASS, material};

    let steep_corner = [
        [240, 215, 190, 165, 140, 115, 90, 65, 40],   // 11.1% front slope across 18 m
        [240, 265, 290, 315, 340, 365, 390, 415, 440], // 10.0% side slope across 20 m
        [40, 65, 90, 115, 140, 165, 190, 215, 240],
        [440, 415, 390, 365, 340, 315, 290, 265, 240],
    ];
    let steep_mid = [
        [180, 162, 145, 128, 110, 92, 75, 58, 40], // 14% front slope across 10 m
        [180; KNOTS],
        [40; KNOTS],
        [180, 162, 145, 128, 110, 92, 75, 58, 40],
    ];

    // Cover every trade (0..=4) across all 5 styles, including steep 10–14% sloped corners and mid-block slopes.
    let matrix = [
        ("Edwardian Cafe sloped corner", HouseStyle::Edwardian, [1800, 2000], 2, 0b11, HouseTrade::Cafe, 0, 78, 0, steep_corner),
        ("BrickCommercial Grocery sloped corner", HouseStyle::BrickCommercial, [1800, 2000], 2, 0b11, HouseTrade::Grocery, 0, 78, 0, steep_corner),
        ("BrickCommercial Cafe mid-block", HouseStyle::BrickCommercial, [1200, 1800], 2, 0b1, HouseTrade::Cafe, 0, 0, 0, steep_mid),
        ("StuccoApartment Lobby sloped corner", HouseStyle::StuccoApartment, [1800, 2000], 2, 0b11, HouseTrade::Lobby, 0, 78, 0, steep_corner),
        ("VictorianFlat Stoop sloped mid-block", HouseStyle::VictorianFlat, [1000, 1800], 2, 0b1, HouseTrade::Stoop, 0, 0, 0, steep_mid),
        ("ModernFlat Garages sloped mid-block", HouseStyle::ModernFlat, [1200, 1800], 2, 0b1, HouseTrade::Garages, 0, 0, 0, steep_mid),
        ("Edwardian Lobby 1-storey", HouseStyle::Edwardian, [1200, 1600], 0, 0b1, HouseTrade::Lobby, 0, 28, 0, level_ground(40)),
        ("ModernFlat Garages 1-storey", HouseStyle::ModernFlat, [1200, 1600], 0, 0b1, HouseTrade::Garages, 0, 28, 0, level_ground(40)),
        ("VictorianFlat Stoop 1-storey", HouseStyle::VictorianFlat, [1200, 1600], 0, 0b1, HouseTrade::Stoop, 0, 28, 0, level_ground(40)),
    ];

    for (idx, (label, style, size_cm, floors, streets, trade, wall_ci, eave_2dm, flags, ground)) in matrix.into_iter().enumerate() {
        let site = data_site(style, size_cm, floors, streets, trade, 0, wall_ci, eave_2dm, flags, 7000 + idx as u32, ground);
        let h = make(&site);
        let cells = Cells::of(&h, &site);
        let w_m = f32::from(site.width) / Q;
        let start_a = w_m * 0.5;
        let start_y = site.ground(0, start_a * Q) / Q;
        let walked = cells.walked(cell([start_a, start_y, -1.3]));

        // Every lit interior room must be reachable on foot from the sloped street sidewalk!
        let dark = dark_rooms(&h, &walked);
        assert!(dark.is_empty(), "{label}: unreachable lit rooms {dark:?}");

        let interior_places = walked
            .iter()
            .filter(|p| {
                let (u, w) = world(&h, p[0], p[2]);
                let (a, o) = h.at(u, w);
                o > 12.0 && a > 8.0 && a < f32::from(site.width) - 8.0
            })
            .count();
        let min_places = if floors == 0 { 500 } else { 2000 };
        assert!(interior_places >= min_places, "{label}: only {interior_places} walkable interior places");

        // Multi-storey buildings must reach the roof deck via the enclosed bulkhead door.
        if floors >= 1 {
            let max_walked_y = walked.iter().map(|p| p[1] as f32 * 0.1).fold(0.0f32, f32::max);
            let min_expected_roof = if eave_2dm > 0 { f32::from(eave_2dm) * 0.2 - 0.6 } else { 9.5 };
            assert!(max_walked_y >= min_expected_roof, "{label}: walker topped out at {max_walked_y:.2} m (< roof ~{min_expected_roof:.2} m)");
        }

        // Ground interior must contain destructible `LIGHT_BUILT` furnishings/stock (crashable by vehicles!).
        let mut light_built_hits = 0usize;
        for ai in (10..(size_cm[0] / 10 - 10)).step_by(2) {
            for oi in (12..(size_cm[1] / 10 - 12)).step_by(3) {
                for yi in 4..48 {
                    if h.light_built((ai as f32 * 0.1, oi as f32 * 0.1), yi as f32 * 0.1 + 0.05) != 0 {
                        light_built_hits += 1;
                    }
                }
            }
        }
        assert!(light_built_hits >= 40, "{label}: expected destructible LIGHT_BUILT ground interior, got {light_built_hits} cells");

        // Retail shopfronts (`Grocery` & `Cafe`) must expose breakable `GLASS` glazing along the street front.
        if matches!(trade, HouseTrade::Grocery | HouseTrade::Cafe) {
            let mut glass_hits = 0usize;
            for ai in 8..(size_cm[0] / 10 - 8) {
                let a = ai as f32 * 0.1;
                let g = site.ground(0, a * Q) / Q;
                for dy in 4..26 {
                    let y = g + dy as f32 * 0.1;
                    if [0.08f32, 0.11, 0.14].iter().any(|&o| material(h.kind_at((a, o), y, 0.025)) == GLASS) {
                        glass_hits += 1;
                    }
                }
            }
            assert!(glass_hits >= 50, "{label}: expected breakable GLASS street shopfront, got {glass_hits}");
        }

        // Wall-mounted fascia signs must retain >= 90% solid wall backing.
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
            assert!(all > 0 && held * 10 >= all * 9, "{label} fitting {:?} {:?}: {held} of {all} backed", f.sort, f.text);
        }
    }
}

#[test]
fn htun_codec_roundtrip_and_live_tuning_effect() {
    use super::tuning::{self, HTUN_BYTES, HouseTuning};

    let custom = HouseTuning {
        storey_scale: 1.15,
        ground_scale: 0.90,
        win_w_scale: 1.20,
        win_h_scale: 0.85,
        sill_offset_q: 6.0,
        bay_w_scale: 1.10,
        bay_out_scale: 1.35,
        cornice_out_scale: 1.50,
        parapet_offset_q: 12.0,
        brick_wear_pct: 32.0,
        win_trim_scale: 1.40,
        floor_belt_scale: 0.0,
    };
    let encoded = custom.encode();
    assert_eq!(encoded.len(), HTUN_BYTES);
    let (decoded, rest) = HouseTuning::decode_prefix(&encoded).expect("valid HTUN v1");
    assert!(rest.is_empty());
    assert_eq!(decoded, custom);
    assert!(!decoded.is_default());

    // Invalid magic, version, or flags must be rejected cleanly.
    let mut bad = encoded;
    bad[0] = b'X';
    assert!(HouseTuning::decode_prefix(&bad).is_none());
    bad = encoded;
    bad[4] = 9;
    assert!(HouseTuning::decode_prefix(&bad).is_none());
    bad = encoded;
    bad[8] = 1;
    assert!(HouseTuning::decode_prefix(&bad).is_none());

    // NaN / extreme values clamp safely.
    let clamped = HouseTuning { storey_scale: f32::NAN, bay_out_scale: 99.0, brick_wear_pct: -5.0, ..HouseTuning::DEFAULT }.clamped();
    assert_eq!(clamped.storey_scale, 1.0);
    assert_eq!(clamped.bay_out_scale, 1.60);
    assert_eq!(clamped.brick_wear_pct, -1.0);

    // Neutral default must leave data-driven buildings 100% identical, while active tuning alters proportions cleanly.
    tuning::reset();
    let site = data_site(HouseStyle::BrickCommercial, [2100, 1500], 3, 0b1, HouseTrade::Grocery, 0, 32, 68, 0, 0x101, level_ground(40));
    let base = make(&site);
    tuning::set(HouseTuning::DEFAULT);
    let def = make(&site);
    assert_eq!(base.solids, def.solids);
    assert_eq!(base.places.len(), def.places.len());
    assert_eq!(base.hi, def.hi);

    tuning::set(custom);
    let tuned = make(&site);
    tuning::reset();
    assert!(tuned.hi[1] > base.hi[1], "expected taller tuned building ({} > {})", tuned.hi[1], base.hi[1]);
    assert_ne!(tuned.solids, base.solids, "expected tuned geometry solids to change");
    assert!(tuned.skins.iter().any(|s| s.chance[0] == 32), "expected brick_wear_pct=32 override in skins");
}

pub(crate) fn deep_house_fingerprint(h: &House) -> u64 {
    let mut hsh: u64 = house_fingerprint(h);
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            hsh ^= u64::from(b);
            hsh = hsh.wrapping_mul(0x0100_0000_01b3);
        }
    };
    mix(&h.key.to_le_bytes());
    mix(&h.fitting_key.to_le_bytes());
    for v in h.lot { mix(&v.to_le_bytes()); }
    for v in h.clears { mix(&v.to_le_bytes()); }
    mix(&(h.digs.len() as u32).to_le_bytes());
    for d in &h.digs {
        for v in d.lo { mix(&v.to_le_bytes()); }
        for v in d.hi { mix(&v.to_le_bytes()); }
        mix(&d.y.to_le_bytes());
    }
    mix(&(h.faces.len() as u32).to_le_bytes());
    for f in &h.faces {
        for v in f.from { mix(&v.to_bits().to_le_bytes()); }
        for v in f.to { mix(&v.to_bits().to_le_bytes()); }
        for v in f.n { mix(&v.to_bits().to_le_bytes()); }
        for v in f.y { mix(&v.to_bits().to_le_bytes()); }
        mix(&[u8::from(f.indoors)]);
    }
    mix(&(h.lamps.len() as u32).to_le_bytes());
    for l in &h.lamps {
        for v in l.at { mix(&v.to_bits().to_le_bytes()); }
        mix(&l.warm.to_bits().to_le_bytes());
        mix(&[u8::from(l.out)]);
    }
    mix(&(h.fittings.len() as u32).to_le_bytes());
    for fit in &h.fittings {
        mix(&[fit.sort as u8, fit.turn]);
        for v in fit.at { mix(&v.to_bits().to_le_bytes()); }
        for v in fit.size { mix(&v.to_le_bytes()); }
        for v in fit.anchor { mix(&v.to_le_bytes()); }
        if let Some(txt) = &fit.text {
            mix(txt.as_bytes());
        }
        mix(&fit.seed.to_le_bytes());
    }
    mix(&(h.lattices.len() as u32).to_le_bytes());
    for lat in &h.lattices {
        for v in lat.at { mix(&v.to_bits().to_le_bytes()); }
        mix(&[lat.turn]);
        for v in lat.a { mix(&v.to_le_bytes()); }
        for v in lat.o { mix(&v.to_le_bytes()); }
        for v in lat.y { mix(&v.to_le_bytes()); }
    }
    mix(&(h.skins.len() as u32).to_le_bytes());
    for sk in &h.skins {
        mix(&sk.of.to_le_bytes());
        for t in sk.to { mix(&t.to_le_bytes()); }
        mix(&sk.chance);
    }
    hsh
}

fn synthetic_parity_sites() -> Vec<(String, Site)> {
    use record::{ORN_ARCHED_LINTELS, ORN_AWNING, ORN_PILASTERS, ORN_RECESSED_ENTRY, ORN_SPANDREL_PANELS, ORN_WARM_TRIM, pack_detail_flags};
    let mut out = Vec::new();
    let slope_ground = |lo: i16, hi: i16| -> [[i16; KNOTS]; 4] {
        let mut ramp = [0i16; KNOTS];
        for (i, v) in ramp.iter_mut().enumerate() {
            *v = lo + (hi - lo) * i as i16 / (KNOTS as i16 - 1);
        }
        [ramp, [lo; KNOTS], [hi; KNOTS], ramp]
    };
    for (si, &style) in HouseStyle::ALL.iter().enumerate() {
        for (ti, &trade) in HouseTrade::ALL.iter().enumerate() {
            let streets = match (si + ti) % 4 {
                0 => 0b0001,
                1 => 0b0011,
                2 => 0b0101,
                _ => 0b1111,
            };
            let df = match ti % 4 {
                0 => 0,
                1 => pack_detail_flags(BayOverride::Canted, RoofOverride::Cornice, WindowOverride::Sash, true, true),
                2 => pack_detail_flags(BayOverride::Square, RoofOverride::Parapet, WindowOverride::Grouped, false, false),
                _ => pack_detail_flags(BayOverride::None, RoofOverride::Flat, WindowOverride::Ribbon, true, false),
            };
            let mut s = data_site(
                style,
                [1400 + (si as u16) * 150, 1500 + (ti as u16) * 120],
                ((si + ti) % 4) as u8,
                streets,
                trade,
                255,
                if ti == 0 { 0 } else { 22 + (si * 10 + ti) as u8 },
                if ti == 0 { 0 } else { 52 + (ti as u8) * 12 },
                df,
                (si as u32) * 100 + ti as u32 + 7,
                if streets == 0b0011 { slope_ground(20, 120) } else { level_ground(20) },
            );
            if si == 3 && ti == 3 {
                s.extras.roof_extra = RoofExtra::GablePeak as u8;
                s.width = 320;
            } else if si == 1 && ti == 0 {
                s.extras.ornament = ORN_PILASTERS | ORN_ARCHED_LINTELS | ORN_SPANDREL_PANELS | ORN_AWNING | ORN_RECESSED_ENTRY | ORN_WARM_TRIM;
                s.extras.bay_cols = 4;
                s.extras.shop_bays = 3;
            } else if si == 0 && ti == 2 {
                s.extras.wing_seams = 0b0100;
            }
            out.push((format!("{style:?}_{trade:?}_s{streets}"), s));
        }
    }
    out
}

#[test]
fn v7_step1_bit_identical_fingerprint_harness() {
    use std::fmt::Write as _;
    super::tuning::reset();
    let mut rows = String::new();
    for (label, site) in synthetic_parity_sites() {
        let h = make(&site);
        let _ = writeln!(rows, "syn\t{label}\t{:016x}\t{}\t{}", deep_house_fingerprint(&h), h.solids.len(), h.places.len());
    }
    if let Ok(path) = std::env::var("VW_HSE1_PACK") {
        let raw = std::fs::read(&path).expect("read VW_HSE1_PACK");
        let (mut sites, rest) = record::decode_prefix(&raw).expect("decode HSE1");
        if !rest.is_empty() {
            let (extras, tail) = record::decode_extras_prefix(rest).expect("decode HSX");
            assert!(tail.is_empty(), "unexpected trailing bytes");
            assert_eq!(extras.len(), sites.len());
            for (s, ex) in sites.iter_mut().zip(extras) {
                s.extras = ex;
            }
        }
        for (i, site) in sites.iter().enumerate() {
            let h = make(site);
            let _ = writeln!(
                rows,
                "pack\t{i:03}_{:016x}\t{:016x}\t{}\t{}",
                site.key,
                deep_house_fingerprint(&h),
                h.solids.len(),
                h.places.len()
            );
        }
    }
    if let Ok(out_path) = std::env::var("VW_WRITE_BASELINE") {
        std::fs::write(&out_path, &rows).expect("write baseline");
    }
    if let Ok(ref_path) = std::env::var("VW_CHECK_BASELINE") {
        let expected = std::fs::read_to_string(&ref_path).expect("read baseline");
        if rows != expected {
            for (a, b) in expected.lines().zip(rows.lines()) {
                if a != b {
                    panic!("House fingerprint drift!\n  baseline: {a}\n  current : {b}");
                }
            }
            panic!("House fingerprint count mismatch!");
        }
    }
}

#[test]
fn hsx2_enlarged_roundtrip_and_hsx1_legacy_compat_and_rejections() {
    use record::*;
    let full = HouseExtras {
        roof_extra: RoofExtra::GablePeak as u8,
        ornament: ORN_PILASTERS | ORN_ARCHED_LINTELS | ORN_WARM_TRIM,
        bay_cols: 5,
        trim_ci: 44,
        wing_seams: 0b0101,
        shop_bays: 3,
        ground_pattern: GroundPattern::GarageStoop as u8,
        side_ground: SideGround::Plain as u8,
        cladding: Cladding::Stucco as u8,
        bay_extra: BayExtra::Round as u8,
        ornament2: ORN2_RAILING | ORN2_FASCIA | ORN2_BLADE | ORN2_BALCONY,
        entry_style: EntryStyle::ArchedPortal as u8,
        base_ci: 12,
        win_extra: WindowExtra::Tripartite as u8,
        roof_access: RoofAccess::Hatch as u8,
        shop_units: 2,
    };
    let encoded = encode_extras(&[HouseExtras::DEFAULT, full]);
    assert!(encoded.starts_with(b"HSX2"));
    assert_eq!(encoded.len(), 8 + 2 * HOUSE_EXTRAS_BYTES);
    let (decoded, rest) = decode_extras_prefix(&encoded).expect("decode HSX2");
    assert!(rest.is_empty());
    assert_eq!(decoded, vec![HouseExtras::DEFAULT, full]);

    // Legacy 8-byte HSX1 section still loads cleanly and zero-extends bytes 6..16.
    let mut legacy = Vec::with_capacity(8 + HSX1_BYTES);
    legacy.extend_from_slice(b"HSX1");
    legacy.extend_from_slice(&1u32.to_le_bytes());
    legacy.extend_from_slice(&[RoofExtra::GablePeak as u8, ORN_PILASTERS, 4, 33, 0b0010, 2, 0, 0]);
    let (leg_dec, leg_rest) = decode_extras_prefix(&legacy).expect("decode legacy HSX1");
    assert!(leg_rest.is_empty());
    assert_eq!(leg_dec.len(), 1);
    assert_eq!(leg_dec[0].roof_extra, RoofExtra::GablePeak as u8);
    assert_eq!(leg_dec[0].ornament, ORN_PILASTERS);
    assert_eq!(leg_dec[0].bay_cols, 4);
    assert_eq!(leg_dec[0].trim_ci, 33);
    assert_eq!(leg_dec[0].wing_seams, 0b0010);
    assert_eq!(leg_dec[0].shop_bays, 2);
    assert_eq!(leg_dec[0].ground_pattern, 0);
    assert_eq!(leg_dec[0].ornament2, 0);

    // Reject non-zero reserved padding in HSX1, out-of-range base_ci / trim_ci / pad in HSX2, or bad magic/length.
    let mut bad_leg = legacy.clone();
    bad_leg[8 + 6] = 1;
    assert!(decode_extras_prefix(&bad_leg).is_none());

    let mut bad_base = encoded.clone();
    bad_base[8 + HOUSE_EXTRAS_BYTES + 12] = MAX_WALL_CI + 1;
    assert!(decode_extras_prefix(&bad_base).is_none());

    let mut bad_ra = encoded.clone();
    bad_ra[8 + HOUSE_EXTRAS_BYTES + 14] = 9;
    assert!(decode_extras_prefix(&bad_ra).is_none());

    let mut bad_shop_units = encoded.clone();
    bad_shop_units[8 + HOUSE_EXTRAS_BYTES + 15] = 9;
    assert!(decode_extras_prefix(&bad_shop_units).is_none());

    assert!(decode_extras_prefix(&encoded[..encoded.len() - 1]).is_none());
    assert!(decode_extras_prefix(b"HSX9\x00\x00\x00\x00").is_none());

    // HouseChoices::resolve translates style + overrides cleanly.
    let mut s = data_site(HouseStyle::VictorianFlat, [1200, 1400], 2, 0b0001, HouseTrade::Garages, 255, 0, 0, 0, 42, level_ground(0));
    s.extras = full;
    let ch = HouseChoices::resolve(&s);
    assert_eq!(ch.cladding.kind, Cladding::Stucco);
    assert_eq!(ch.ground.pattern, GroundPattern::GarageStoop);
    assert_eq!(ch.ground.side_ground, SideGround::Plain);
    assert_eq!(ch.bay.extra, BayExtra::Round);
    assert_eq!(ch.entry.portal, EntryStyle::ArchedPortal);
    assert!(ch.trim.railings && ch.trim.fascia_sign && ch.trim.blade_sign && ch.trim.balconies);
}

#[test]
fn step2_garage_stoop_cladding_round_turret_and_sockets() {
    use crate::kinds::{BRICK, LEAVES, PLASTER, WOOD, material};
    use record::*;

    // 1. Composite GarageStoop: emits BOTH street-level sectional garage door AND raised exterior stoop + walkable elevated stair hall.
    let mut base_gar = data_site(HouseStyle::VictorianFlat, [900, 1200], 2, 0b0001, HouseTrade::Garages, 0, 26, 56, 0, 77, level_ground(0));
    let h_gar = make(&base_gar);
    base_gar.extras.ground_pattern = GroundPattern::GarageStoop as u8;
    let h_gs = make(&base_gar);
    assert_ne!(deep_house_fingerprint(&h_gar), deep_house_fingerprint(&h_gs), "GarageStoop must produce distinct composite geometry");
    // Verify stoop steps project cleanly into front apron (`o <= -30`) at sidewalk grade, while raised front doorway sits at y = STOOP_RISE (32 q = 0.8 m).
    let has_stoop_proj = h_gs.places.iter().any(|pl| {
        let pt = &h_gs.parts[usize::from(pl.part)];
        let slice = &h_gs.solids[pt.first as usize..(pt.first + pt.count) as usize];
        slice.iter().any(|s| pl.at[2] + s.lo[2] <= -30 && pl.at[1] <= 4)
    });
    assert!(has_stoop_proj, "GarageStoop must project exterior stoop steps onto front apron");
    // Verify open walkable doorway air at stoop threshold (`y = 1.0..2.0 m` above street grade at door mid `w/2 = 4.5 m`, `o = 0.15 m`).
    let at = world(&h_gs, 45, 1);
    let mut col = [0u16; 64];
    h_gs.column(at, 0.05, 0.1, 0..32, &mut col);
    assert!(col[10..20].iter().all(|&k| k == 0), "GarageStoop raised doorway must have clear walkable air at y=1.0..2.0 m, got {:?}", &col[8..22]);

    // 2. Decoupled cladding switches exterior wall material truthfully across styles (Brick -> Stucco, Stucco -> Clapboard + Brick).
    let mut s_bc = data_site(HouseStyle::BrickCommercial, [900, 1050], 2, 0b0001, HouseTrade::Grocery, 0, 36, 54, 0, 11, level_ground(0));
    let h_bc_brick = make(&s_bc);
    assert!(h_bc_brick.solids.iter().any(|s| material(s.kind) == BRICK));
    s_bc.extras.cladding = Cladding::Stucco as u8;
    let h_bc_stucco = make(&s_bc);
    assert!(h_bc_stucco.solids.iter().any(|s| material(s.kind) == PLASTER), "Cladding::Stucco on BrickCommercial must emit PLASTER wall");
    assert!(h_bc_stucco.skins.is_empty(), "Cladding::Stucco must disable brick tonal wear skin");

    let mut s_sa = data_site(HouseStyle::StuccoApartment, [900, 1050], 2, 0b0001, HouseTrade::Lobby, 0, 36, 54, 0, 12, level_ground(0));
    s_sa.extras.cladding = Cladding::Clapboard as u8;
    let h_sa_wood = make(&s_sa);
    assert!(h_sa_wood.solids.iter().any(|s| material(s.kind) == WOOD), "Cladding::Clapboard on StuccoApartment must emit WOOD wall");
    s_sa.extras.cladding = Cladding::Brick as u8;
    let h_sa_brick = make(&s_sa);
    assert!(!h_sa_brick.skins.is_empty(), "Cladding::Brick on StuccoApartment must enable brick tonal wear skin");

    // 3. BayExtra::Round emits curved BOW solids cleanly inside `o <= INTO` without leaking into interior rooms.
    let mut s_round = data_site(HouseStyle::StuccoApartment, [950, 1100], 2, 0b0001, HouseTrade::Lobby, 0, 36, 54, 0, 21, level_ground(0));
    let h_flat = make(&s_round);
    s_round.extras.bay_extra = BayExtra::Round as u8;
    let h_round = make(&s_round);
    assert_ne!(deep_house_fingerprint(&h_flat), deep_house_fingerprint(&h_round));
    assert!(h_round.solids.iter().any(|s| s.form == BOW), "BayExtra::Round must emit BOW half-ellipse geometry");

    // 4. BayExtra::Turret on a 2-street corner emits an octagonal corner turret with spire cleanly clear of the stair hall.
    let mut s_tur = data_site(HouseStyle::VictorianFlat, [1100, 1100], 2, 0b0011, HouseTrade::Grocery, 0, 36, 58, 0, 31, level_ground(0));
    let h_notur = make(&s_tur);
    s_tur.extras.bay_extra = BayExtra::Turret as u8;
    let h_tur = make(&s_tur);
    assert_ne!(deep_house_fingerprint(&h_notur), deep_house_fingerprint(&h_tur));
    assert!(h_tur.solids.iter().any(|s| s.form == OCT), "BayExtra::Turret on corner must emit OCT turret geometry");

    // 5. Verified sockets: ORN2_FASCIA, ORN2_BRACKET, ORN2_PLANT each produce distinct, clean facade geometry.
    let mut s_sock = data_site(HouseStyle::StuccoApartment, [1000, 1050], 2, 0b0001, HouseTrade::Grocery, 0, 36, 54, 0, 41, level_ground(0));
    let h_plain = make(&s_sock);
    s_sock.extras.ornament2 = ORN2_FASCIA;
    let h_fascia = make(&s_sock);
    assert_ne!(deep_house_fingerprint(&h_plain), deep_house_fingerprint(&h_fascia), "ORN2_FASCIA must emit commercial fascia entablature");

    s_sock.extras.ornament2 = ORN2_BRACKET;
    let h_br = make(&s_sock);
    assert_ne!(deep_house_fingerprint(&h_plain), deep_house_fingerprint(&h_br), "ORN2_BRACKET must emit eave brackets on parapet rooflines");

    s_sock.extras.ornament2 = ORN2_PLANT;
    let h_plant = make(&s_sock);
    assert_ne!(deep_house_fingerprint(&h_plain), deep_house_fingerprint(&h_plant), "ORN2_PLANT must emit flanking entry planters");
    let has_leaves = h_plant.solids.iter().any(|s| material(s.kind) == LEAVES);
    assert!(has_leaves, "ORN2_PLANT planter must include LEAVES greenery");
}

#[test]
fn step3_side_ground_balconies_richer_roofs_entries_and_tripartite() {
    use crate::kinds::{BRICK, ROOFING, STEEL, material};
    use record::*;

    // 1. Side-street ground treatments (`Plain | Windows | Garages | Shop`) each produce distinct side geometry.
    let mut s_side = data_site(HouseStyle::BrickCommercial, [1100, 1400], 2, 0b0011, HouseTrade::Grocery, 0, 36, 56, 0, 81, level_ground(0));
    let mut side_fps = Vec::new();
    for sg in [SideGround::Auto, SideGround::Plain, SideGround::Windows, SideGround::Garages, SideGround::Shop] {
        s_side.extras.side_ground = sg as u8;
        let h = make(&s_side);
        side_fps.push((sg, deep_house_fingerprint(&h)));
    }
    assert_ne!(side_fps[1].1, side_fps[2].1, "SideGround::Plain and Windows must differ");
    assert_ne!(side_fps[2].1, side_fps[3].1, "SideGround::Windows and Garages must differ");
    assert_ne!(side_fps[3].1, side_fps[4].1, "SideGround::Garages and Shop must differ");
    assert_ne!(side_fps[1].1, side_fps[4].1, "SideGround::Plain and Shop must differ");

    // 2. Balconies (`ORN2_BALCONY`) emit projecting wrought-iron steel in front of upper flat windows.
    let mut s_balc = data_site(HouseStyle::StuccoApartment, [1000, 1100], 2, 0b0001, HouseTrade::Lobby, 0, 36, 54, 0, 82, level_ground(0));
    let h_no_balc = make(&s_balc);
    s_balc.extras.ornament2 = ORN2_BALCONY;
    let h_balc = make(&s_balc);
    assert_ne!(deep_house_fingerprint(&h_no_balc), deep_house_fingerprint(&h_balc), "ORN2_BALCONY must alter upper facade");
    let balc_steel = (10..90)
        .flat_map(|xi| (42..102).map(move |yi| (xi, yi)))
        .filter(|&(xi, yi)| material(h_balc.kind_at((xi as f32 * 0.1, -0.275), yi as f32 * 0.1 + 0.05, 0.025)) == STEEL)
        .count();
    assert!(balc_steel > 20, "ORN2_BALCONY must emit wrought-iron steel railing at o ~ -0.28 m, got {balc_steel}");

    // 3. Richer roof forms (`Pediment`, `Mansard`, `Hipped`, `TileEave`, `ShapedParapet`, `HipBand`) are marked drawn, distinct, and walkable.
    for extra in [RoofExtra::Pediment, RoofExtra::Mansard, RoofExtra::Hipped, RoofExtra::TileEave, RoofExtra::ShapedParapet, RoofExtra::HipBand] {
        assert!(extra.is_drawn(), "{extra:?} must report is_drawn() == true");
    }
    assert!(!RoofExtra::PagodaEave.is_drawn());

    let mut s_roof = data_site(HouseStyle::StuccoApartment, [1200, 1800], 2, 0b0011, HouseTrade::Lobby, 0, 36, 0, 0, 83, level_ground(40));
    let h_base_roof = make(&s_roof);
    let mut roof_fps = vec![deep_house_fingerprint(&h_base_roof)];
    for extra in [RoofExtra::Pediment, RoofExtra::Mansard, RoofExtra::TileEave, RoofExtra::ShapedParapet] {
        s_roof.extras.roof_extra = extra as u8;
        let h = make(&s_roof);
        let fp = deep_house_fingerprint(&h);
        assert!(!roof_fps.contains(&fp), "{extra:?} must produce unique roof geometry");
        roof_fps.push(fp);
        if extra == RoofExtra::Mansard {
            assert!(h.solids.iter().any(|s| material(s.kind) == ROOFING && s.form == SLOPE_O), "Mansard must emit sloped ROOFING");
        }
        if matches!(extra, RoofExtra::TileEave | RoofExtra::ShapedParapet) {
            assert!(h.solids.iter().any(|s| material(s.kind) == BRICK), "{extra:?} must emit terracotta clay coping/tiles");
        }
        // Verify full sidewalk -> rooms -> roof deck walkability on every roof form.
        let cells = Cells::of(&h, &s_roof);
        let walked = cells.walked(cell([6.0, 0.4, -1.2]));
        let dark = dark_rooms(&h, &walked);
        assert!(dark.is_empty(), "{extra:?}: unreachable lit rooms {dark:?}");
    }

    // 4. Richer entry portals (`ArchedPortal`, `RecessedAlcove`) are distinct and 100% walkable from street into all rooms.
    let mut s_ent = data_site(HouseStyle::StuccoApartment, [1200, 1800], 2, 0b0001, HouseTrade::Lobby, 0, 36, 0, 0, 84, level_ground(40));
    let h_deco = make(&s_ent);
    for ent in [EntryStyle::ArchedPortal, EntryStyle::RecessedAlcove] {
        s_ent.extras.entry_style = ent as u8;
        let h = make(&s_ent);
        assert_ne!(deep_house_fingerprint(&h_deco), deep_house_fingerprint(&h), "{ent:?} must differ from DecoPortal");
        let cells = Cells::of(&h, &s_ent);
        let walked = cells.walked(cell([6.0, 0.4, -1.2]));
        let dark = dark_rooms(&h, &walked);
        assert!(dark.is_empty(), "{ent:?}: unreachable lit rooms {dark:?}");
    }

    // 5. Tripartite windows (`WindowExtra::Tripartite`) produce distinct 3-part window geometry.
    let mut s_tri = data_site(HouseStyle::StuccoApartment, [1000, 1100], 2, 0b0001, HouseTrade::Lobby, 0, 36, 54, 0, 85, level_ground(0));
    let h_std_win = make(&s_tri);
    s_tri.extras.win_extra = WindowExtra::Tripartite as u8;
    let h_tri = make(&s_tri);
    assert_ne!(deep_house_fingerprint(&h_std_win), deep_house_fingerprint(&h_tri), "WindowExtra::Tripartite must alter upper windows");
}

#[test]
fn shallow_corner_rooms_buff_brick_skin_and_hillside_apron_cap() {
    use crate::kinds::{BRICK, colour, material};
    let material_colour = |k: Kind| ((k >> 4) & 0xFF) as u8;

    // 1. Shallow corner wing (`w = 20.4 m`, `d = 9.5 m`, `streets = FRONT | RIGHT`): previously routed into
    // `corner_flat` which assumed `d >= 16 m` and emitted partitions/lamps up to 5 m past the rear wall.
    let shallow_corner = data_site(HouseStyle::ModernFlat, [2040, 950], 2, 0b0101, HouseTrade::Garages, 0, 36, 48, 0, 1234, level_ground(40));
    let h_sc = make(&shallow_corner);
    let max_o_q = i32::from(shallow_corner.depth) + 8;
    assert!(
        h_sc.hi[2] <= max_o_q,
        "shallow corner house geometry overflowed rear wall: hi.o={} > max {} (lot.d={})",
        h_sc.hi[2],
        max_o_q,
        shallow_corner.depth
    );
    for lamp in &h_sc.lamps {
        assert!(
            lamp.at[2] <= f32::from(shallow_corner.depth) + 4.0,
            "shallow corner house lamp floated outside rear wall: o={} > lot.d={}",
            lamp.at[2],
            shallow_corner.depth
        );
    }
    let cells = Cells::of(&h_sc, &shallow_corner);
    let walked = cells.walked(cell([10.2, 0.4, -1.2]));
    let max_wy = walked.iter().map(|p| p[1]).max().unwrap_or(0);
    let dark = dark_rooms(&h_sc, &walked);
    assert!(dark.is_empty(), "shallow corner house (max_wy={max_wy}, walked={}) has unreachable lit rooms: {dark:?}", walked.len());

    // 2. Buff brick fallback scheme (`BrickCommercial`, scheme #3 `brick(3, 7)`, `wall_ci == 0`) must never
    // speckle with bright saturated yellow/gold (`colour(3, 4)` or `colour(3, 5)`).
    let buff_site = data_site(HouseStyle::BrickCommercial, [1200, 1400], 2, 0b0001, HouseTrade::Grocery, 3, 0, 56, 0, 99, level_ground(0));
    let h_buff = make(&buff_site);
    assert!(!h_buff.skins.is_empty(), "buff BrickCommercial must still apply subtle brick tonal wear");
    let bright_gold = colour(3, 4);
    let bright_amber = colour(3, 5);
    for sk in &h_buff.skins {
        assert_eq!(material(sk.of), BRICK);
        for &to in &sk.to {
            let ci = material_colour(to);
            assert!(
                ci != bright_gold && ci != bright_amber,
                "buff brick skin must not jump to bright yellow/gold (got ci={ci}, own={})",
                material_colour(sk.of)
            );
        }
    }

    // 3. Recessed hillside apron cap: caps protruding raw DEM terrain strictly inside street aprons (`o < 0`),
    // stays None inside the lot (`o >= 0`), outside `clears`, and along wing seams / non-street walls.
    let mut apron_site = data_site(HouseStyle::ModernFlat, [1200, 950], 2, 0b0011, HouseTrade::Garages, 0, 36, 48, 0, 7, [
        [0, 10, 20, 30, 40, 50, 60, 70, 80],
        [0; KNOTS],
        [80; KNOTS],
        [0; KNOTS],
    ]);
    apron_site.extras.wing_seams = 0b0010; // LEFT is a sibling wing seam, only FRONT is an open street apron.
    let h_apron = make(&apron_site);
    let mid_front = h_apron.apron_cap(h_apron.origin[0] + 6.0, h_apron.origin[1] - 0.8);
    assert!(
        mid_front.is_some_and(|v| (v - 0.40).abs() < 1e-3),
        "expected mid-front apron cap ~0.40 m, got {mid_front:?}"
    );
    assert!(h_apron.apron_cap(h_apron.origin[0] + 6.0, h_apron.origin[1] + 0.5).is_none(), "must not cap inside lot");
    assert!(h_apron.apron_cap(h_apron.origin[0] + 6.0, h_apron.origin[1] - 4.0).is_none(), "must not cap outside front_clear");
    assert!(h_apron.apron_cap(h_apron.origin[0] - 0.5, h_apron.origin[1] + 4.0).is_none(), "must not cap across wing seam");
    assert!(h_apron.apron_cap(h_apron.origin[0] + 12.5, h_apron.origin[1] + 4.0).is_none(), "must not cap non-street wall");
}

#[test]
fn round1_diagonal_clapboard_guard_tall_window_stretch_and_narrow_garage_stoop() {
    // 1. Axis-aligned VictorianFlat emits fine clapboard groove bars; 45-degree rotated VictorianFlat suppresses them
    //    so diagonal SoMa/Mission walls never rasterize with perforated comb/waffle gaps (#2580).
    let mut aligned = data_site(HouseStyle::VictorianFlat, [750, 1250], 2, 0b0001, HouseTrade::Stoop, 0, 76, 39, 0, 11, level_ground(0));
    aligned.turn = 0;
    let mut rotated = aligned.clone();
    rotated.turn = 785_398; // ~45 deg in microradians
    assert!(aligned.is_axis_aligned());
    assert!(!rotated.is_axis_aligned());
    let h_aligned = make(&aligned);
    let h_rotated = make(&rotated);
    let has_clap = |h: &House| {
        h.parts.iter().any(|p| {
            let ss = &h.solids[p.first as usize..(p.first + p.count) as usize];
            ss.len() >= 15 && ss.iter().all(|s| (s.flags & 0b1000_0000) != 0 && s.lo[2] == -1 && s.hi[2] == 0 && s.hi[1] - s.lo[1] == 1)
        })
    };
    assert!(has_clap(&h_aligned), "axis-aligned VictorianFlat must retain fine clapboard grooves");
    assert!(!has_clap(&h_rotated), "45-deg rotated VictorianFlat must suppress protruding clapboard groove bars");

    // 2. Tall 2-storey civic building (9.6 m eave, floors=1) splits storeys evenly up to 5.0 m and stretches windows
    //    above the normal 1.6 m cap instead of leaving a wide blank wall band.
    let tall_civic = data_site(HouseStyle::StuccoApartment, [1110, 1500], 1, 0b0001, HouseTrade::Lobby, 0, 4, 48, 0, 22, level_ground(0));
    let floors_tall = common::allocate_floors(&tall_civic, 0, 140);
    assert_eq!(floors_tall.len(), 2);
    let upper_h = floors_tall[1] - floors_tall[0];
    assert!(upper_h >= 180, "expected tall 2-storey civic upper height >= 4.5 m (180 q), got {upper_h}");
    let (_, normal_wh) = common::stretch_upper_window(108, 28, 64);
    let (_, tall_wh) = common::stretch_upper_window(upper_h - fittings::SLAB, 28, 64);
    assert_eq!(normal_wh, 64, "normal 2.7 m storey window height must stay unchanged");
    assert!(tall_wh >= 90, "tall high-ceiling storey must stretch upper window height, got {tall_wh}");

    // 3. Narrow SF 25-27 ft garage_stoop rowhouse (w = 8.1 m = 810 cm = 324 q) places the stair on one side with ONE
    //    wide garage instead of two cramped garages flanking a centered stoop.
    let mut rowhouse = data_site(HouseStyle::StuccoApartment, [810, 1300], 1, 0b0001, HouseTrade::Garages, 0, 2, 28, 0, 33, level_ground(40));
    rowhouse.extras.ground_pattern = GroundPattern::GarageStoop as u8;
    let choices = choices::HouseChoices::resolve(&rowhouse);
    let (door, stair) = common::layout_stair_for(&rowhouse, &choices, rowhouse.width, rowhouse.depth, false);
    let gp = common::plan_ground(&rowhouse, &choices, rowhouse.width, stair, door);
    assert_eq!(gp.garages.len(), 1, "8.1 m garage_stoop rowhouse should have 1 wide garage + side stoop, got {}", gp.garages.len());
    assert!(door < 100, "narrow garage_stoop entry should sit on the side, got door={door}");
    // Verify the house still compiles and is 100% walkable from the sidewalk in front of the stoop steps with zero dark rooms!
    let h_row = make(&rowhouse);
    let cells = Cells::of(&h_row, &rowhouse);
    let start_a = f32::from(rowhouse.width) / Q * 0.5;
    let start_y = rowhouse.ground(0, start_a * Q) / Q;
    let walked = cells.walked(cell([start_a, start_y, -1.3]));
    let dark = dark_rooms(&h_row, &walked);
    assert!(dark.is_empty(), "narrow side-stair garage_stoop rowhouse has unreachable lit rooms: {dark:?}");
}

#[test]
fn round3c_symmetric_flat_windows_light_stucco_frames_dark_brick_control_and_narrow_arched_civic() {
    use super::common::material_colour;
    use super::fittings::Paint;
    use super::record::{ORN2_DARK_SASH, ORN_ARCHED_LINTELS};
    use crate::kinds::{BRICK, CONCRETE, PLASTER, ROOFING, STEEL, WHITE, WOOD, colour, grey, kind, material};

    // 1. 7.6 m stucco ModernFlat with grouped windows (`bf5856d1574440ae` archetype):
    //    must lay out 2 EQUAL-width symmetric 3-pane upper windows (not lopsided narrow+wide around side stair).
    let mut flat_stucco = data_site(HouseStyle::ModernFlat, [762, 1574], 2, 0b0001, HouseTrade::Garages, 0, 4, 45, 0x25, 101, level_ground(0));
    flat_stucco.extras.cladding = Cladding::Stucco as u8;
    let ch_mod = choices::HouseChoices::resolve(&flat_stucco);
    let (door_m, stair_m) = common::layout_stair_for(&flat_stucco, &ch_mod, flat_stucco.width, flat_stucco.depth, false);
    let up_mod = common::plan_upper_layout(&flat_stucco, &ch_mod, flat_stucco.width, flat_stucco.depth, false, stair_m, door_m);
    assert_eq!(up_mod.front_wins.len(), 2, "7.6 m flat stucco should have 2 equal columns, got {}", up_mod.front_wins.len());
    assert_eq!(up_mod.front_wins[0].w, up_mod.front_wins[1].w, "flat-front columns must have identical widths");
    assert!(up_mod.front_wins[0].w >= 88 && up_mod.front_wins[0].panes == 3, "expected wide 3-pane windows, got w={} panes={}", up_mod.front_wins[0].w, up_mod.front_wins[0].panes);
    assert!((up_mod.front_wins[0].at + up_mod.front_wins[1].at - flat_stucco.width).abs() <= 2, "windows must sit symmetrically around facade centerline");

    // 2. Era/cladding frame colour:
    //    - Light-sash stucco ModernFlat gets crisp matte WHITE frames (no metallic lilac-grey tint);
    //    - Dark-sash 1980-on stucco (`ORN2_DARK_SASH`), concrete ModernFlat, and 1-storey garages KEEP dark steel;
    //    - Pre-1946 BrickCommercial without `ORN2_DARK_SASH` gets light sashes, while `ORN2_DARK_SASH` keeps dark.
    let mut p_stucco_mod = Paint {
        body: kind(CONCRETE, grey(3)), base: kind(CONCRETE, grey(9)), trim: kind(STEEL, grey(12)), shade: kind(CONCRETE, grey(6)),
        accent: kind(CONCRETE, grey(10)), sash: kind(STEEL, grey(12)), shop: kind(CONCRETE, grey(10)), shop_light: kind(STEEL, grey(12)),
        gold: kind(STEEL, grey(4)), gilt: kind(WOOD, colour(2, 5)), door: kind(WOOD, colour(2, 5)), roof: kind(ROOFING, grey(10)),
        iron: kind(STEEL, grey(13)), room: [kind(PLASTER, WHITE); 4], floor: kind(WOOD, colour(2, 7)), cloth: [kind(PLASTER, grey(2)); 2],
    };
    common::apply_paint_overrides(&mut p_stucco_mod, &flat_stucco);
    assert_eq!(material(p_stucco_mod.body), PLASTER);
    assert_eq!(p_stucco_mod.sash, kind(WOOD, WHITE), "light-sash stucco ModernFlat must get crisp matte white window frames");
    assert_eq!(p_stucco_mod.trim, kind(CONCRETE, WHITE), "light-sash stucco ModernFlat must get crisp matte white trim");

    let mut dark_stucco_80s = flat_stucco.clone();
    dark_stucco_80s.extras.ornament2 = ORN2_DARK_SASH;
    let mut p_dark_80s = Paint { body: kind(CONCRETE, grey(3)), trim: kind(STEEL, grey(12)), sash: kind(STEEL, grey(12)), ..p_stucco_mod };
    common::apply_paint_overrides(&mut p_dark_80s, &dark_stucco_80s);
    assert_eq!(material_colour(p_dark_80s.sash), grey(12), "1980-on dark-sash stucco must KEEP dark steel frames");

    let mut p_conc_mod = Paint { body: kind(CONCRETE, grey(3)), trim: kind(STEEL, grey(12)), sash: kind(STEEL, grey(12)), ..p_stucco_mod };
    let conc_mod = data_site(HouseStyle::ModernFlat, [1200, 1800], 1, 0b0001, HouseTrade::Garages, 0, 46, 36, 0x25, 102, level_ground(0));
    common::apply_paint_overrides(&mut p_conc_mod, &conc_mod);
    assert_eq!(material_colour(p_conc_mod.sash), grey(12), "raw concrete ModernFlat must KEEP dark frames");

    let mut garage_1f = data_site(HouseStyle::ModernFlat, [1500, 2600], 0, 0b0001, HouseTrade::Garages, 0, 3, 22, 0x25, 103, level_ground(0));
    garage_1f.extras.cladding = Cladding::Stucco as u8;
    garage_1f.extras.ornament2 = ORN2_DARK_SASH;
    let mut p_gar_1f = Paint { body: kind(CONCRETE, grey(3)), trim: kind(STEEL, grey(12)), sash: kind(STEEL, grey(12)), ..p_stucco_mod };
    common::apply_paint_overrides(&mut p_gar_1f, &garage_1f);
    assert_eq!(material_colour(p_gar_1f.trim), grey(12), "1-storey commercial stucco garage must KEEP dark steel trim/door");

    let mut brick_dark = data_site(HouseStyle::BrickCommercial, [2060, 1800], 2, 0b0001, HouseTrade::Grocery, 0, 26, 52, 0x5d, 104, level_ground(0));
    let mut p_brick_light = Paint { body: kind(BRICK, colour(1, 5)), trim: kind(CONCRETE, colour(3, 1)), sash: kind(WOOD, grey(12)), ..p_stucco_mod };
    common::apply_paint_overrides(&mut p_brick_light, &brick_dark);
    assert_eq!(p_brick_light.sash, kind(WOOD, WHITE), "light-sash BrickCommercial gets painted white sashes");
    brick_dark.extras.ornament2 = ORN2_DARK_SASH;
    let mut p_brick_dark = Paint { body: kind(BRICK, colour(1, 5)), trim: kind(CONCRETE, colour(3, 1)), sash: kind(WOOD, grey(12)), ..p_stucco_mod };
    common::apply_paint_overrides(&mut p_brick_dark, &brick_dark);
    assert_eq!(material_colour(p_brick_dark.sash), grey(12), "dark-sash BrickCommercial keeps dark sashes");

    // 3. Wide flat-front bay grouping: 20.6 m brick commercial (`bf78be8d`) gets 4 balanced bays (not 6-7 crowded ones).
    let ch_wide = choices::HouseChoices::resolve(&brick_dark);
    let (door_w, stair_w) = common::layout_stair_for(&brick_dark, &ch_wide, brick_dark.width, brick_dark.depth, false);
    let up_wide = common::plan_upper_layout(&brick_dark, &ch_wide, brick_dark.width, brick_dark.depth, false, stair_w, door_w);
    assert_eq!(up_wide.front_wins.len(), 4, "20.6 m wide commercial brick should lay out 4 balanced bays, got {}", up_wide.front_wins.len());

    let stucco_apt = data_site(HouseStyle::StuccoApartment, [900, 1500], 1, 0b0001, HouseTrade::Garages, 0, 46, 36, 0x25, 106, level_ground(0));
    let mut p_stucco_apt = Paint { body: kind(PLASTER, colour(3, 1)), trim: kind(CONCRETE, colour(3, 1)), sash: kind(WOOD, grey(12)), ..p_stucco_mod };
    common::apply_paint_overrides(&mut p_stucco_apt, &stucco_apt);
    assert_eq!(p_stucco_apt.sash, kind(WOOD, WHITE), "non-arched StuccoApartment gets crisp matte white wood sashes");

    // 4. Arched pre-1906 2-storey civic hall (`bee4c6a3574798f3` archetype): 3 single slender centered dark-sash arches;
    //    multi-storey 4f arched institutional (`bf0ca69a464491a8` archetype): paired slender arches grouped with piers.
    let mut civic = data_site(HouseStyle::StuccoApartment, [1040, 1500], 1, 0b0001, HouseTrade::Lobby, 0, 157, 48, 0x0d, 105, level_ground(0));
    civic.extras.ornament = ORN_ARCHED_LINTELS;
    let mut p_civ = Paint { body: kind(PLASTER, colour(3, 1)), trim: kind(CONCRETE, colour(3, 1)), sash: kind(WOOD, grey(12)), ..p_stucco_mod };
    common::apply_paint_overrides(&mut p_civ, &civic);
    assert_eq!(material_colour(p_civ.sash), grey(12), "arched historic civic stucco must KEEP dark window sashes");
    let ch_civ = choices::HouseChoices::resolve(&civic);
    let (door_c, stair_c) = common::layout_stair_for(&civic, &ch_civ, civic.width, civic.depth, false);
    let up_civ = common::plan_upper_layout(&civic, &ch_civ, civic.width, civic.depth, false, stair_c, door_c);
    assert_eq!(up_civ.front_wins.len(), 3, "10.4 m 2-storey arched hall should have 3 centered arches, got {}", up_civ.front_wins.len());
    for w in &up_civ.front_wins {
        assert!(w.w <= 44 && !w.paired, "arched civic hall window must stay narrow & tall (w<=44 q), got w={} paired={}", w.w, w.paired);
    }

    let mut tall_arched = data_site(HouseStyle::StuccoApartment, [900, 1500], 3, 0b0001, HouseTrade::Lobby, 0, 116, 102, 0x0d, 107, level_ground(0));
    tall_arched.extras.ornament = ORN_ARCHED_LINTELS;
    let ch_ta = choices::HouseChoices::resolve(&tall_arched);
    let (door_ta, stair_ta) = common::layout_stair_for(&tall_arched, &ch_ta, tall_arched.width, tall_arched.depth, false);
    let up_ta = common::plan_upper_layout(&tall_arched, &ch_ta, tall_arched.width, tall_arched.depth, false, stair_ta, door_ta);
    assert_eq!(up_ta.front_wins.len(), 4, "9.0 m 4-storey arched wing should emit 2 paired groups (4 narrow arches), got {}", up_ta.front_wins.len());
    assert!(
        (up_ta.front_wins[1].at - up_ta.front_wins[0].at) < (up_ta.front_wins[2].at - up_ta.front_wins[1].at),
        "multi-storey arched windows must cluster into pairs with wider masonry piers between pairs"
    );
    assert!(make(&flat_stucco).solids.len() > 100 && make(&civic).solids.len() > 100 && make(&tall_arched).solids.len() > 100);
}

#[test]
fn flat_window_count_matches_python_score_blind_parity_matrix() {
    use super::record::{ORN_ARCHED_LINTELS, pack_detail_flags};
    // Exact 24-case parity matrix shared with `engine/bay/test_score_blind.py::test_window_count_matches_rust_parity_matrix`:
    // (width_cm, total_floors, style, win_override, arched, expected_count).
    let cases = [
        (500u16, 2u8, HouseStyle::ModernFlat, WindowOverride::Grouped, false, 1usize),
        (760, 3, HouseStyle::ModernFlat, WindowOverride::Grouped, false, 2),
        (1100, 3, HouseStyle::ModernFlat, WindowOverride::Grouped, false, 3),
        (1500, 3, HouseStyle::ModernFlat, WindowOverride::Grouped, false, 3),
        (2060, 3, HouseStyle::ModernFlat, WindowOverride::Grouped, false, 4),
        (2800, 4, HouseStyle::ModernFlat, WindowOverride::Grouped, false, 6),
        (600, 2, HouseStyle::ModernFlat, WindowOverride::Ribbon, false, 1),
        (1200, 2, HouseStyle::ModernFlat, WindowOverride::Ribbon, false, 2),
        (1840, 3, HouseStyle::ModernFlat, WindowOverride::Ribbon, false, 3),
        (2600, 4, HouseStyle::ModernFlat, WindowOverride::Ribbon, false, 5),
        (600, 3, HouseStyle::StuccoApartment, WindowOverride::Sash, false, 2),
        (1200, 3, HouseStyle::StuccoApartment, WindowOverride::Sash, false, 3),
        (2000, 4, HouseStyle::StuccoApartment, WindowOverride::Sash, false, 4),
        (600, 3, HouseStyle::BrickCommercial, WindowOverride::Sash, false, 1),
        (1300, 3, HouseStyle::BrickCommercial, WindowOverride::Sash, false, 3),
        (2060, 3, HouseStyle::BrickCommercial, WindowOverride::Sash, false, 4),
        (2800, 5, HouseStyle::BrickCommercial, WindowOverride::Sash, false, 6),
        (400, 2, HouseStyle::StuccoApartment, WindowOverride::Sash, true, 1),
        (1040, 2, HouseStyle::StuccoApartment, WindowOverride::Sash, true, 3),
        (1700, 2, HouseStyle::StuccoApartment, WindowOverride::Sash, true, 5),
        (500, 4, HouseStyle::StuccoApartment, WindowOverride::Sash, true, 2),
        (900, 4, HouseStyle::StuccoApartment, WindowOverride::Sash, true, 4),
        (1400, 4, HouseStyle::StuccoApartment, WindowOverride::Sash, true, 6),
        (2100, 4, HouseStyle::StuccoApartment, WindowOverride::Sash, true, 10),
    ];
    for (w_cm, total_floors, style, win_ov, arched, want) in cases {
        let df = pack_detail_flags(BayOverride::None, RoofOverride::Flat, win_ov, false, false);
        let mut s = data_site(style, [w_cm, 1500], total_floors - 1, 0b0001, HouseTrade::Garages, 0, 4, 45, df, 777, level_ground(0));
        if arched {
            s.extras.ornament = ORN_ARCHED_LINTELS;
        }
        let ch = choices::HouseChoices::resolve(&s);
        let (door, stair) = common::layout_stair_for(&s, &ch, s.width, s.depth, false);
        let up = common::plan_upper_layout(&s, &ch, s.width, s.depth, false, stair, door);
        assert_eq!(
            up.front_wins.len(),
            want,
            "Rust/Python window-count drift for w_cm={w_cm} (w_q={}) floors={total_floors} style={style:?} win={win_ov:?} arched={arched}",
            s.width
        );
    }
}

#[test]
fn round4_narrow_side_ground_shop_places_door_and_full_frontage() {
    use crate::kinds::{GLASS, material};
    use record::{ORN2_FASCIA, SideGround};

    // 1-storey narrow side-street cafe (7.6 m depth, matching bcdd269759d220a7) with explicit SideGround::Shop
    // must place a centered street-level doorway reaching near grade AND flank it with storefront glazing
    // spanning >55% of the 7.6 m side street (instead of a single 3.1 m window with no doorway).
    let mut s = data_site(
        HouseStyle::StuccoApartment,
        [2400, 760],
        0,
        0b0111, // front + left + right streets
        HouseTrade::Cafe,
        0,
        4,
        45,
        0,
        904,
        level_ground(0),
    );
    s.extras.side_ground = SideGround::Shop as u8;
    s.extras.ornament2 = ORN2_FASCIA;
    let h = make(&s);

    // Sample the LEFT side street plane (`a_m` near 0, `o_m` across 0.0..7.6 m in 10 cm steps) in landmark meters.
    let mut low_door_cols = 0usize;
    let mut shop_cols = 0usize;
    for oi in 0..76 {
        let o_m = (oi as f32 + 0.5) * 0.1;
        let mut has_low_door = false;
        let mut has_glass = false;
        for yi in 2..28 {
            let y_m = (yi as f32 + 0.5) * 0.1;
            // Sample outer LEFT wall skin (`a_m = 0.05..0.25 m`) for glass or recessed doorway air opening.
            for ai in 0..=2 {
                let a_m = (ai as f32 + 0.5) * 0.1;
                let k = h.kind_at((a_m, o_m), y_m, 0.1);
                let m = material(k);
                if m == GLASS {
                    has_glass = true;
                    if yi <= 10 && (24..=52).contains(&oi) {
                        has_low_door = true;
                    }
                }
                if k == 0 && ai == 0 && yi <= 10 && (28..=48).contains(&oi) {
                    has_low_door = true;
                }
            }
        }
        if has_low_door {
            low_door_cols += 1;
        }
        if has_glass || has_low_door {
            shop_cols += 1;
        }
    }
    assert!(low_door_cols >= 6, "narrow SideGround::Shop must place a street-level doorway (got {low_door_cols} low door cols)");
    assert!(shop_cols >= 42, "narrow SideGround::Shop must span >55% of 7.6 m side frontage (got {shop_cols}/76 cols)");
    assert!(!h.fittings.is_empty(), "narrow SideGround::Shop cafe must emit doorway awning fitting");
}

#[test]
fn round4_side_shop_doors_are_walkable_all_five_shapes_both_sides() {
    use record::{ORN2_FASCIA, ORN_RECESSED_ENTRY, SideGround};
    // Every narrow/medium SideGround::Shop archetype (both Cafe and Grocery, 1..3 storeys, 6.2..10.2 m depth,
    // including 3-street lots `0b0111` and recessed shop entries) must admit a 1.8 m x 0.5 m walker straight
    // from the side pavement into the shop floor on BOTH left and right sides (never rounding the corner).
    let shapes = [
        ("bcdd cafe 7.6m 1f", HouseStyle::StuccoApartment, [1800u16, 760u16], 0u8, HouseTrade::Cafe, 0b0111u8, 0u8),
        ("be44 cafe 6.24m 2f", HouseStyle::StuccoApartment, [1800, 624], 1, HouseTrade::Cafe, 0b0011, 0),
        ("bf6b grocery 8.35m 2f", HouseStyle::StuccoApartment, [1800, 835], 1, HouseTrade::Grocery, 0b0111, 0),
        ("bf6b vic grocery 8.35m 2f", HouseStyle::VictorianFlat, [1800, 835], 1, HouseTrade::Grocery, 0b0011, 0),
        ("bfa8 grocery 9.5m 3f", HouseStyle::Edwardian, [1800, 950], 2, HouseTrade::Grocery, 0b0011, ORN_RECESSED_ENTRY),
        ("bd59 grocery 10.24m 2f", HouseStyle::StuccoApartment, [1800, 1024], 1, HouseTrade::Grocery, 0b0011, 0),
        ("bd59 vic grocery 10.24m 2f", HouseStyle::VictorianFlat, [1800, 1024], 1, HouseTrade::Grocery, 0b0011, 0),
    ];
    for (label, style, size, floors, trade, base_streets, orn) in shapes {
        for left in [true, false] {
            let streets = if base_streets == 0b0111 {
                0b0111
            } else if left {
                0b0011
            } else {
                0b0101
            };
            let side_idx = if left { record::LEFT } else { record::RIGHT };
            let (w, d) = (f32::from(size[0]) / 100.0, f32::from(size[1]) / 100.0);
            for seed in 0..4u32 {
                let mut s = data_site(style, size, floors, streets, trade, 0, 4, 0, 0, 900 + seed * 7919, level_ground(40));
                s.extras.side_ground = SideGround::Shop as u8;
                s.extras.ornament = orn;
                s.extras.ornament2 = ORN2_FASCIA;
                let h = make(&s);
                let cells = Cells::of(&h, &s);
                let a0 = if left { -1.2 } else { w + 1.2 };
                // Restrict flood strictly to the side pavement + interior behind o > 0.45 m so walker cannot enter via front door.
                let ok = |p: &[i32; 3]| {
                    let (u, z) = world(&h, p[0], p[2]);
                    let (a, o) = h.at(u, z);
                    let (a, o) = (a / Q, o / Q);
                    o > 0.45 && o < d - 0.1 && a > -1.6 && a < w + 1.6 && p[1] < 25
                };
                let from = cell([a0, s.ground(side_idx, d * 0.5 * Q) / Q, d * 0.5]);
                let mut seen = std::collections::HashSet::from([from]);
                let mut next = VecDeque::from([from]);
                while let Some([x, y, z]) = next.pop_front() {
                    for (i, j) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                        let (x, z) = (x + i, z + j);
                        let Some(to) = (y - 4..=y + 4).rev().find(|&t| cells.held(x, t - 1, z) && !cells.held(x, t, z)) else {
                            continue;
                        };
                        if ok(&[x, to, z]) && cells.stands(x, to, z) && seen.insert([x, to, z]) {
                            next.push_back([x, to, z]);
                        }
                    }
                }
                let depth_in = seen
                    .iter()
                    .map(|p| {
                        let (u, z) = world(&h, p[0], p[2]);
                        let a = h.at(u, z).0 / Q;
                        if left { a } else { w - a }
                    })
                    .fold(-9.0f32, f32::max);
                let inside = seen
                    .iter()
                    .filter(|p| {
                        let (u, z) = world(&h, p[0], p[2]);
                        let a = h.at(u, z).0 / Q;
                        (if left { a } else { w - a }) > 0.6
                    })
                    .count();
                assert!(
                    depth_in >= 1.5 && inside >= 25,
                    "{label} (left={left}, seed={seed}): side-shop door blocked — reached {depth_in:.2} m in, {inside} interior cells"
                );
            }
        }
    }
}

#[test]
fn round4_low_roof_hatch_shrinks_house_stairbox_and_stays_walkable() {
    use record::RoofAccess;
    // 1. Every flat-roofed style for 2-3 storey houses/flats (`RoofAccess::Hatch`, `floors <= 2`) must keep the
    //    stairway exit <= 0.50 m above the roof deck (zero bulkhead voxels at `roof + 0.6..2.5 m`) while keeping
    //    the roof deck broadly reachable on foot from the street sidewalk!
    let low_cases = [
        ("ModernFlat 2f house", HouseStyle::ModernFlat, [770u16, 1490u16], 1u8, 0b0011u8, 32u8, 37u8),
        ("ModernFlat 3f house", HouseStyle::ModernFlat, [780, 1280], 2, 0b0101, 50, 37),
        ("Edwardian 3f flats", HouseStyle::Edwardian, [806, 2056], 2, 0b1101, 72, 46),
        ("StuccoApartment 3f house", HouseStyle::StuccoApartment, [820, 1450], 2, 0b0001, 50, 37),
        ("VictorianFlat 2f flats", HouseStyle::VictorianFlat, [800, 1500], 1, 0b0001, 44, 0),
        ("BrickCommercial 3f flats", HouseStyle::BrickCommercial, [850, 1500], 2, 0b0001, 54, 0),
    ];
    for (label, style, size, floors, streets, eave_2dm, df) in low_cases {
        let mut s = data_site(style, size, floors, streets, HouseTrade::Garages, 0, 4, eave_2dm, df, 404, level_ground(40));
        s.extras.roof_access = RoofAccess::Hatch as u8;
        let h = make(&s);
        let choices = choices::HouseChoices::resolve(&s);
        let floor_qs = common::allocate_floors(&s, 40, common::effective_parapet(&choices, &s));
        let roof_m = f32::from(*floor_qs.last().unwrap()) / Q;
        let (door, stair) = common::layout_stair_for(&s, &choices, s.width, s.depth, (streets & 0b10) != 0);
        let top_up = floor_qs[floor_qs.len() - 1] - floor_qs[floor_qs.len() - 2];
        let max_end = (306 - 42).min(s.depth - fittings::WALL - 52).max(160);
        let (_, _, flight_end, opening_from) = common::flight_params(top_up, max_end);
        // Check over the entire stair-hatch footprint (`s0 - 6 .. s1 + 6`, `opening_from - 32 .. flight_end + 8`)
        // that NOTHING rises above `roof + 0.50 m` (0.55..2.55 m), AND nothing in the stair band rises above `roof + 1.0 m`.
        let a_lo = ((f32::from(stair[0] - 6) / Q) * 10.0).floor() as i32;
        let a_hi = ((f32::from(stair[1] + 6) / Q) * 10.0).ceil() as i32;
        let o_lo = ((f32::from((opening_from - 32).max(fittings::WALL + 2)) / Q) * 10.0).floor() as i32;
        let o_hi = ((f32::from((flight_end + 8).min(s.depth - fittings::WALL - 4)) / Q) * 10.0).ceil() as i32;
        let mut high_voxels = 0usize;
        for ai in a_lo.max(4)..a_hi.min((i32::from(size[0]) / 10) - 4) {
            for oi in o_lo..o_hi {
                for yi in 0..20 {
                    let y_m = roof_m + 0.55 + yi as f32 * 0.1;
                    let a_m = if (streets & 0b0110) == 0b0100 {
                        f32::from(size[0]) / 100.0 - (ai as f32 + 0.5) * 0.1
                    } else {
                        (ai as f32 + 0.5) * 0.1
                    };
                    if h.kind_at((a_m, (oi as f32 + 0.5) * 0.1), y_m, 0.1) != 0 {
                        high_voxels += 1;
                    }
                }
            }
        }
        assert_eq!(high_voxels, 0, "{label}: low roof hatch must have 0 stairwell voxels above roof+0.55 m (got {high_voxels})");

        // Verify roof stays reachable on foot from the street front door!
        let cells = Cells::of(&h, &s);
        let entry_a = if (streets & 0b0110) == 0b0100 {
            f32::from(s.width - door) / Q
        } else {
            f32::from(door) / Q
        };
        let walked = cells.walked(cell([entry_a, s.ground(0, entry_a * Q) / Q, -1.2]));
        let roof_walk = walked
            .iter()
            .filter(|p| {
                let ym = p[1] as f32 * 0.1;
                (ym - roof_m).abs() <= 0.3
            })
            .count();
        assert!(roof_walk >= 200, "{label}: roof deck must remain walkable on foot via low hatch (got {roof_walk} roof cells)");
    }

    // 2. Taller buildings (`floors >= 3`, i.e. 4+ storeys) and apartments (`RoofAccess::Auto`) MUST keep the full bulkhead!
    let mut tall_even_if_flag = data_site(HouseStyle::ModernFlat, [1000, 1500], 3, 0b0001, HouseTrade::Garages, 0, 4, 0, 37, 405, level_ground(40));
    tall_even_if_flag.extras.roof_access = RoofAccess::Hatch as u8;
    let h_tall = &make(&tall_even_if_flag);
    let ch_t = choices::HouseChoices::resolve(&tall_even_if_flag);
    let roof_t = f32::from(*common::allocate_floors(&tall_even_if_flag, 40, common::effective_parapet(&ch_t, &tall_even_if_flag)).last().unwrap()) / Q;
    let (_, st_t) = common::layout_stair_for(&tall_even_if_flag, &ch_t, tall_even_if_flag.width, tall_even_if_flag.depth, false);
    let tall_bulkhead = ((st_t[0] / 4 - 2)..(st_t[1] / 4 + 2))
        .flat_map(|ai| (15..75).map(move |oi| h_tall.kind_at(((ai as f32 + 0.5) * 0.1, (oi as f32 + 0.5) * 0.1), roof_t + 1.5, 0.1)))
        .filter(|&k| k != 0)
        .count();
    assert!(tall_bulkhead > 25, "4+ storey building must keep full stair bulkhead even if hatch flag set (got {tall_bulkhead})");

    let apt_3f = data_site(HouseStyle::StuccoApartment, [1200, 1600], 2, 0b0001, HouseTrade::Garages, 0, 4, 0, 37, 406, level_ground(40));
    let h_apt = &make(&apt_3f);
    let ch_a = choices::HouseChoices::resolve(&apt_3f);
    let roof_a = f32::from(*common::allocate_floors(&apt_3f, 40, common::effective_parapet(&ch_a, &apt_3f)).last().unwrap()) / Q;
    let (_, st_a) = common::layout_stair_for(&apt_3f, &ch_a, apt_3f.width, apt_3f.depth, false);
    let apt_bulkhead = ((st_a[0] / 4 - 2)..(st_a[1] / 4 + 2))
        .flat_map(|ai| (15..75).map(move |oi| h_apt.kind_at(((ai as f32 + 0.5) * 0.1, (oi as f32 + 0.5) * 0.1), roof_a + 1.5, 0.1)))
        .filter(|&k| k != 0)
        .count();
    assert!(apt_bulkhead > 25, "3-storey apartment (RoofAccess::Auto) must keep full stair bulkhead (got {apt_bulkhead})");
}

#[test]
fn round5a_hsb1_codec_roundtrip_and_rejections() {
    use record::{BAY_SHAPE_CANTED, BAY_SHAPE_ROUND, BAY_SHAPE_SQUARE, BaySpec, FRONT, LEFT, RIGHT, decode_bays_prefix, encode_bays};
    let rows = vec![
        (0u32, BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 134, w: 142, out: 46 }),
        (0u32, BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 346, w: 142, out: 48 }),
        (1u32, BaySpec { side: RIGHT as u8, shape: BAY_SHAPE_SQUARE, at: 88, w: 130, out: 36 }),
        (2u32, BaySpec { side: LEFT as u8, shape: BAY_SHAPE_ROUND, at: 160, w: 120, out: 32 }),
    ];
    let encoded = encode_bays(&rows);
    let (decoded, rest) = decode_bays_prefix(&encoded).expect("decode HSB1");
    assert!(rest.is_empty());
    assert_eq!(decoded, rows);

    // Trailing bytes after HSB1 are preserved for order-independent section decoding.
    let mut with_tail = encoded.clone();
    with_tail.extend_from_slice(b"TAIL");
    let (dec2, rest2) = decode_bays_prefix(&with_tail).expect("decode HSB1 with tail");
    assert_eq!(dec2, rows);
    assert_eq!(rest2, b"TAIL");

    // Reject invalid side, invalid shape, out-of-range width/depth, bad magic, and truncated buffers.
    let mut bad_side = encoded.clone();
    bad_side[8 + 4] = 4;
    assert!(decode_bays_prefix(&bad_side).is_none());

    let mut bad_shape = encoded.clone();
    bad_shape[8 + 5] = 3;
    assert!(decode_bays_prefix(&bad_shape).is_none());

    let mut bad_w = encoded.clone();
    bad_w[8 + 8..8 + 10].copy_from_slice(&40u16.to_le_bytes());
    assert!(decode_bays_prefix(&bad_w).is_none());

    let mut bad_out = encoded.clone();
    bad_out[8 + 10..8 + 12].copy_from_slice(&250u16.to_le_bytes());
    assert!(decode_bays_prefix(&bad_out).is_none());

    assert!(decode_bays_prefix(&encoded[..encoded.len() - 1]).is_none());
    assert!(decode_bays_prefix(b"HSB9\x00\x00\x00\x00").is_none());
}

#[test]
fn round5a_outline_bays_exact_positions_shapes_mirroring_and_all_five_styles() {
    use record::{BAY_SHAPE_CANTED, BAY_SHAPE_SQUARE, BaySpec, FRONT, RIGHT};

    // 1. 21 m StuccoApartment with 4 canted outline bays (`bec31687` geometry):
    //    upper walls MUST project into `o < -0.5 m` at all 4 bay centers and remain flat (`o = -0.5 m` empty) in the gaps!
    let mut bec = data_site(HouseStyle::StuccoApartment, [2100, 1500], 3, 0b0001, HouseTrade::Lobby, 0, 46, 62, 37, 501, level_ground(40));
    bec.bays = vec![
        BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 134, w: 142, out: 46 },
        BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 346, w: 142, out: 48 },
        BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 538, w: 134, out: 44 },
        BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 748, w: 138, out: 46 },
    ];
    let h_bec = make(&bec);
    // Sample across the 1st upper floor slab + sill spandrel + window height (`y = 4.2..6.6 m`) at `o = -0.3..-1.2 m`:
    // the projecting bay shell (floor slab, spandrel wall, window frame) must sit outward at all 4 exact centers while
    // the flat gaps between them stay completely empty past `o = -0.3 m`!
    let proj_at = |h: &House, a_m: f32, o_from: i32, o_to: i32| -> usize {
        (o_from..=o_to)
            .flat_map(|oi| (42..=66).step_by(2).map(move |yi| h.kind_at((a_m, -(oi as f32) * 0.1), yi as f32 * 0.1, 0.1)))
            .filter(|&k| k != 0)
            .count()
    };
    for at_m in [3.35f32, 8.65, 13.45, 18.70] {
        let proj = proj_at(&h_bec, at_m, 3, 12);
        assert!(proj >= 10, "bec31687 canted bay at a={at_m} m must project outward (got {proj} voxels)");
    }
    for gap_m in [6.0f32, 11.1, 16.0] {
        let proj = proj_at(&h_bec, gap_m, 3, 12);
        assert_eq!(proj, 0, "flat gap at a={gap_m} m between outline bays must not project (got {proj} voxels)");
    }

    // 2. 7.9 m ModernFlat with 1 flush-left square bay (`b4df669b` geometry):
    //    left half projects (`o = -0.3..-1.0 m`), right half stays flat, and nothing protrudes past left party wall (`a < 0`).
    let mut sq_left = data_site(HouseStyle::ModernFlat, [790, 1500], 2, 0b0001, HouseTrade::Garages, 0, 46, 48, 37, 502, level_ground(40));
    sq_left.bays = vec![BaySpec { side: FRONT as u8, shape: BAY_SHAPE_SQUARE, at: 76, w: 150, out: 37 }];
    let h_sq = &make(&sq_left);
    let left_proj = proj_at(h_sq, 1.9, 3, 10);
    let right_proj = proj_at(h_sq, 5.8, 3, 10);
    let past_party = (1..=6)
        .flat_map(|ai| (42..=66).step_by(2).map(move |yi| h_sq.kind_at((-(ai as f32) * 0.1, -0.5), yi as f32 * 0.1, 0.1)))
        .filter(|&k| k != 0)
        .count();
    assert!(left_proj >= 10, "flush-left square bay must project on left half (got {left_proj})");
    assert_eq!(right_proj, 0, "flat right half must remain flush (got {right_proj})");
    assert_eq!(past_party, 0, "flush-left bay must not protrude past left party wall (got {past_party})");

    // 3. Right-corner BrickCommercial (`streets = FRONT | RIGHT`, triggers `site.mirrored()`) with 1 front + 2 right bays:
    //    verifies mirrored coordinate mapping puts the front bay at its exact unmirrored `a` AND right bays past `a > w`!
    let mut rc = data_site(HouseStyle::BrickCommercial, [1600, 1200], 3, 0b0101, HouseTrade::Grocery, 0, 26, 60, 0, 503, level_ground(40));
    rc.bays = vec![
        BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 140, w: 128, out: 38 }, // a = 3.5 m (left side!)
        BaySpec { side: RIGHT as u8, shape: BAY_SHAPE_CANTED, at: 100, w: 124, out: 38 }, // o = 2.5 m
        BaySpec { side: RIGHT as u8, shape: BAY_SHAPE_CANTED, at: 350, w: 124, out: 38 }, // o = 8.75 m
    ];
    let h_rc = &make(&rc);
    let front_left_hit = proj_at(h_rc, 3.5, 3, 10);
    let front_right_hit = proj_at(h_rc, 12.5, 3, 10);
    let right_proj = |o_m: f32| -> usize {
        (3..=10)
            .flat_map(|ai| (42..=66).step_by(2).map(move |yi| h_rc.kind_at((16.0 + ai as f32 * 0.1, o_m), yi as f32 * 0.1, 0.1)))
            .filter(|&k| k != 0)
            .count()
    };
    let right_bay1 = right_proj(2.5);
    let right_bay2 = right_proj(8.75);
    let right_gap = right_proj(5.6);
    assert!(front_left_hit >= 10, "mirrored right-corner must preserve front bay at exact a=3.5 m (got {front_left_hit})");
    assert_eq!(front_right_hit, 0, "mirrored right-corner must not flip front bay to a=12.5 m (got {front_right_hit})");
    assert!(right_bay1 >= 10 && right_bay2 >= 10, "right-side outline bays must project past a=16 m ({right_bay1}, {right_bay2})");
    assert_eq!(right_gap, 0, "flat gap on right side must stay flush (got {right_gap})");

    // 4. Every architectural style supports outline bays cleanly and remains walkable from the street.
    for style in HouseStyle::ALL {
        let mut s = data_site(style, [1200, 1500], 2, 0b0001, HouseTrade::Lobby, 0, 46, 52, 0, 510 + style as u32, level_ground(40));
        s.bays = vec![
            BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 120, w: 120, out: 36 },
            BaySpec { side: FRONT as u8, shape: BAY_SHAPE_SQUARE, at: 360, w: 132, out: 32 },
        ];
        let h = &make(&s);
        let b0 = proj_at(h, 3.0, 3, 9);
        let b1 = proj_at(h, 9.0, 3, 9);
        // Check masonry/wall flatness in the middle gap (excluding optional wrought-iron `STEEL` fire escape).
        let mid_gap_wall = (4..=9)
            .flat_map(|oi| (50..=66).step_by(2).map(move |yi| h.kind_at((6.0, -(oi as f32) * 0.1), yi as f32 * 0.1, 0.1)))
            .filter(|&k| k != 0 && crate::kinds::material(k) != crate::kinds::STEEL)
            .count();
        assert!(b0 >= 10 && b1 >= 10, "{style:?}: both outline bays must project (got {b0}, {b1})");
        assert_eq!(mid_gap_wall, 0, "{style:?}: middle flat gap wall must stay flush (got {mid_gap_wall})");
    }
}

#[test]
fn round5b_one_storey_shop_height_narrow_door_slope_count_sides_and_bay_sign() {
    use fittings::{DARK, PANE, SLAB};
    use record::{BAY_SHAPE_SQUARE, BaySpec, FRONT, HouseExtras, ORN2_FASCIA, SideGround};

    // 1. Tall single-storey shop (`eave = 5.4 m`, `be805ebf` geometry, `shop_units = 1`):
    //    display + transom glazing MUST rise well past 3.0 m (>= 55% of wall height above street, with continuous
    //    over-door transom glazing), while a multi-storey shop keeps its ~3.0 m podium cap!
    let mut s_tall = data_site(HouseStyle::StuccoApartment, [820, 2500], 0, 0b0001, HouseTrade::Cafe, 0, 5, 27, 0, 601, level_ground(20));
    s_tall.extras.ornament2 = ORN2_FASCIA;
    s_tall.extras.shop_units = 1;
    let h_tall = &make(&s_tall);
    let mut glass_y_max = 0.0f32;
    let mut high_transom_cols = 0usize;
    for ai in 8..74 {
        let a_m = ai as f32 * 0.1;
        let mut saw_high = false;
        for yi in 5..54 {
            let y_m = yi as f32 * 0.1;
            let k = h_tall.kind_at((a_m, 0.12), y_m, 0.1);
            if k == PANE || k == 0 {
                if y_m >= 3.2 && y_m <= 4.3 {
                    saw_high = true;
                }
                if y_m > glass_y_max && y_m <= 4.5 {
                    glass_y_max = y_m;
                }
            }
        }
        if saw_high {
            high_transom_cols += 1;
        }
    }
    let wall_h_m = 5.4 - 0.2;
    let glass_share = (glass_y_max - 0.5) / wall_h_m;
    assert!(
        glass_y_max >= 3.7 && glass_share >= 0.55 && high_transom_cols >= 48,
        "tall 1-storey shop must fill wall height with tall transoms (max_y={glass_y_max:.2} m, share={glass_share:.2}, transom_cols={high_transom_cols})"
    );
    // Tall 1-storey transoms MUST have opaque DARK interior backing behind PANE (zero see-through corner sky),
    // while lower display glazing stays crystal clear into the interior, and a dropped ceiling closes tall shops!
    let backed_transom_cols = (10..34)
        .filter(|&ai| h_tall.kind_at((ai as f32 * 0.1, 0.175), 3.3, 0.025) == DARK)
        .count();
    assert!(backed_transom_cols >= 14, "1-storey tall transom must have DARK backing at o=0.175 m (got {backed_transom_cols})");
    let clear_display_cols = (10..34)
        .filter(|&ai| h_tall.kind_at((ai as f32 * 0.1, 0.175), 1.8, 0.025) == 0)
        .count();
    assert!(clear_display_cols >= 14, "1-storey lower display window must stay clear into the room (got {clear_display_cols})");
    assert!(
        (32..=36).any(|yi| h_tall.kind_at((4.0, 3.0), yi as f32 * 0.1, 0.1) != 0),
        "tall 1-storey shop must place a dropped interior ceiling slab at y~3.3 m"
    );
    // Multi-storey shop stays below the 3.2 m podium cap (regression control).
    let mut s_multi = data_site(HouseStyle::StuccoApartment, [920, 1600], 2, 0b0001, HouseTrade::Grocery, 0, 46, 56, 0, 602, level_ground(20));
    s_multi.extras.ornament2 = ORN2_FASCIA;
    let h_multi = &make(&s_multi);
    let multi_high_glass = (10..82)
        .filter(|&ai| h_multi.kind_at((ai as f32 * 0.1, 0.12), 3.4, 0.1) == PANE)
        .count();
    assert_eq!(multi_high_glass, 0, "multi-storey shopfront must keep its ~3 m cap (got {multi_high_glass} panes at 3.4 m)");

    // 2. Narrow 8.2 m twin shop (`be39ee8e` width with `shop_units = 2`):
    //    BOTH left (`0.3..3.9 m`) and right (`4.3..7.9 m`) sub-zones MUST have wide display glass (>= 1.8 m each),
    //    eliminating the bare-door blank-wall bug!
    let mut s_twin = data_site(HouseStyle::StuccoApartment, [820, 2400], 0, 0b0001, HouseTrade::Cafe, 0, 146, 29, 0, 603, level_ground(10));
    s_twin.extras.ornament2 = ORN2_FASCIA;
    s_twin.extras.shop_units = 2;
    let h_twin = &make(&s_twin);
    let glass_cols_in = |h: &House, a0: usize, a1: usize| -> usize {
        (a0..a1)
            .filter(|&ai| (10..=22).any(|yi| h.kind_at((ai as f32 * 0.1, 0.12), yi as f32 * 0.1, 0.1) == PANE))
            .count()
    };
    let left_glass = glass_cols_in(h_twin, 4, 40);
    let right_glass = glass_cols_in(h_twin, 42, 78);
    assert!(
        left_glass >= 18 && right_glass >= 18,
        "8.2 m twin shop must place wide display glazing in BOTH sub-zones (left={left_glass} dm, right={right_glass} dm)"
    );

    // 3. Whole-front shop count on a stepped slope (`bb712e93` 30.8 m with 3.1 m drop, `shop_units = 1`,
    //    and `bc73bea1` 26.6 m with 1.2 m drop, `shop_units = 2`):
    //    fascia name boards MUST match the whole-front shop count (1 and 2, NEVER 4!).
    let slope_bb = [
        [104, 144, 172, 220, 260, 296, 348, 384, 416],
        [96, 92, 64, 64, 48, 28, 16, 12, 0],
        [416, 416, 396, 360, 336, 312, 280, 248, 224],
        [8, 48, 84, 120, 144, 204, 248, 224, 224],
    ];
    let mut s_bb = data_site(HouseStyle::StuccoApartment, [3080, 1130], 0, 0b0011, HouseTrade::Grocery, 0, 36, 37, 0, 604, slope_bb);
    s_bb.extras.ornament2 = ORN2_FASCIA;
    s_bb.extras.side_ground = SideGround::Shop as u8;
    s_bb.extras.shop_units = 1;
    let h_bb = &make(&s_bb);
    let bb_signs = h_bb.fittings.iter().filter(|f| f.sort == crate::fittings::Sort::Fascia).count();
    assert_eq!(bb_signs, 1, "30.8 m sloped 1-shop building must emit exactly 1 front signboard, got {bb_signs}");

    let slope_bc = [
        [48, 64, 80, 96, 112, 128, 144, 156, 168],
        [48, 48, 48, 48, 48, 48, 48, 48, 48],
        [168, 168, 168, 168, 168, 168, 168, 168, 168],
        [48, 64, 80, 96, 112, 128, 144, 156, 168],
    ];
    let mut s_bc = data_site(HouseStyle::StuccoApartment, [2660, 2290], 0, 0b0011, HouseTrade::Cafe, 0, 1, 36, 0, 605, slope_bc);
    s_bc.extras.ornament2 = ORN2_FASCIA;
    s_bc.extras.side_ground = SideGround::Shop as u8;
    s_bc.extras.shop_units = 2;
    let h_bc = &make(&s_bc);
    let bc_signs = h_bc.fittings.iter().filter(|f| f.sort == crate::fittings::Sort::Fascia).count();
    assert_eq!(bc_signs, 2, "26.6 m sloped 2-shop building must emit exactly 2 front signboards, got {bc_signs}");

    // 4. Long 1-storey shop side (`d = 31.0 m`, single-tenant `shop_units = 1`):
    //    glazes 12–14 m from the corner and keeps the rear stretch commercial (ZERO small residential windows at y = 1.4..2.4 m!).
    let mut s_side1 = data_site(HouseStyle::StuccoApartment, [3000, 3100], 0, 0b0011, HouseTrade::Grocery, 0, 146, 32, 0, 606, level_ground(20));
    s_side1.extras.ornament2 = ORN2_FASCIA;
    s_side1.extras.side_ground = SideGround::Shop as u8;
    s_side1.extras.shop_units = 1;
    let h_side1 = &make(&s_side1);
    let rear_side_panes = (160..295)
        .filter(|&oi| (12..=28).any(|yi| h_side1.kind_at((0.12, oi as f32 * 0.1), yi as f32 * 0.1, 0.1) == PANE))
        .count();
    assert_eq!(rear_side_panes, 0, "single-tenant 1-storey shop rear side must have zero residential windows (got {rear_side_panes})");
    // Provisional Rule C1: single-tenant 1-storey shop side > 15 m glazes only ~6 m from the corner (1.0..7.0 m),
    // leaving 8.0..29.5 m solid with zero glazing panes.
    let mid_side_panes = (80..160)
        .filter(|&oi| (12..=34).any(|yi| h_side1.kind_at((0.12, oi as f32 * 0.1), yi as f32 * 0.1, 0.1) == PANE))
        .count();
    let corner_side_panes = (12..68)
        .filter(|&oi| (12..=34).any(|yi| h_side1.kind_at((0.12, oi as f32 * 0.1), yi as f32 * 0.1, 0.1) == PANE))
        .count();
    assert!(
        corner_side_panes >= 24 && mid_side_panes == 0,
        "single-tenant 1-storey side > 15 m must glaze first ~6 m only (corner={corner_side_panes}, 8..16m={mid_side_panes})"
    );

    // 5. Bay-underside sign clearance (`bd4e6ed1` geometry: SquareBay overhanging front shopfront):
    //    front signboard Y must sit cleanly below the SquareBay corbel bottom (`first - SLAB - 14 = first - 22`).
    let mut s_bay_sign = data_site(HouseStyle::StuccoApartment, [780, 1896], 2, 0b0001, HouseTrade::Grocery, 0, 148, 72, 0, 607, level_ground(40));
    s_bay_sign.extras.ornament2 = ORN2_FASCIA;
    s_bay_sign.bays = vec![BaySpec { side: FRONT as u8, shape: BAY_SHAPE_SQUARE, at: 242, w: 154, out: 27 }];
    let h_bs = &make(&s_bay_sign);
    let ch_bs = choices::HouseChoices::resolve(&s_bay_sign);
    let first_bs = common::allocate_floors(&s_bay_sign, 40, common::effective_parapet(&ch_bs, &s_bay_sign))[0];
    let corbel_bottom_m = f32::from(first_bs - SLAB - 14) / Q;
    for f in h_bs.fittings.iter().filter(|f| f.sort == crate::fittings::Sort::Fascia) {
        let sign_top_m = f.at[1] / Q;
        assert!(
            sign_top_m <= corbel_bottom_m - 0.05,
            "front shop signboard (y={sign_top_m:.2} m) must sit cleanly below overhanging bay corbel ({corbel_bottom_m:.2} m)",
        );
    }

    // 6. Narrow side-shop interior follows real placed door:
    //    - Level `bcdd2697` (57.7 m x 7.6 m) places a walkable side door AND places an inboard backdrop screen at `a ~ 3.1 m`.
    //    - Sloped `bd597e89` (78 cm drop) cancels the side door AND keeps its interior counter/screen intact.
    let mut s_bcdd = data_site(HouseStyle::StuccoApartment, [2400, 760], 0, 0b0011, HouseTrade::Cafe, 0, 136, 26, 0, 608, level_ground(20));
    s_bcdd.extras.side_ground = SideGround::Shop as u8;
    s_bcdd.extras.shop_units = 4;
    let h_bcdd = &make(&s_bcdd);
    let backdrop_solid = (12..=56)
        .filter(|&oi| h_bcdd.kind_at((3.3, oi as f32 * 0.1), 1.6, 0.1) != 0)
        .count();
    assert!(backdrop_solid >= 20, "bcdd2697 narrow side cafe must place inboard backdrop partition at a~3.3 m (got {backdrop_solid})");

    // 7. HSX2 byte 15 (`shop_units`) roundtrips 0..=8 and rejects >8.
    let mut ex = HouseExtras { shop_units: 7, ..HouseExtras::DEFAULT };
    let enc = ex.encode_bytes();
    assert_eq!(enc[15], 7);
    assert_eq!(HouseExtras::read(&enc).unwrap().shop_units, 7);
    ex.shop_units = 9;
    assert!(HouseExtras::read(&ex.encode_bytes()).is_none());

    // 8. Multi-storey & single-storey narrow sub-shops (`sub_w = 80..146 q`, e.g. be446691 & c0aea69c):
    //    NEVER emit a bare shop door in a blank wall when both centered flanks fall under 38 q;
    //    sweep widths 6.5..28.5 m across 1f..4f Cafe/Grocery fronts and verify EVERY front shop has display glass!
    for &(style, fl, trade, streets) in &[
        (HouseStyle::StuccoApartment, 1u8, HouseTrade::Cafe, 0b0011u8),
        (HouseStyle::BrickCommercial, 3, HouseTrade::Cafe, 0b0011),
        (HouseStyle::StuccoApartment, 1, HouseTrade::Grocery, 0b0001),
        (HouseStyle::Edwardian, 2, HouseTrade::Grocery, 0b0011),
        (HouseStyle::StuccoApartment, 0, HouseTrade::Cafe, 0b0001),
    ] {
        for w_cm in (660u16..=2860).step_by(200) {
            let eave = if fl == 0 { 28 } else { 32 + fl * 16 };
            let mut s = data_site(style, [w_cm, 1500], fl, streets, trade, 0, 36, eave, 0, 610 + u32::from(w_cm) + u32::from(fl), level_ground(20));
            s.extras.ornament2 = ORN2_FASCIA;
            if fl == 0 && w_cm <= 900 {
                s.extras.shop_units = 2;
            }
            let h = &make(&s);
            let front_signs: Vec<_> = h.fittings.iter().filter(|f| f.sort == crate::fittings::Sort::Fascia && f.at[2] <= 8.0).collect();
            assert!(!front_signs.is_empty(), "{style:?} fl={fl} w={w_cm}: expected front shop signs");
            for f in front_signs {
                let cx_dm = (f.at[0] / 4.0).round() as i32;
                let lo = (cx_dm - 24).max(2);
                let hi = (cx_dm + 24).min(i32::from(w_cm) / 10 - 2);
                let panes = (lo..=hi)
                    .filter(|&ai| (8..=26).any(|yi| h.kind_at((ai as f32 * 0.1, 0.12), yi as f32 * 0.1, 0.1) == PANE))
                    .count();
                assert!(
                    panes >= 6,
                    "{style:?} fl={fl} w={w_cm}: shop {:?} at x={:.2} m has bare door with no display glass (panes={panes})",
                    f.text,
                    f.at[0] / Q,
                );
            }
        }
    }
}

#[test]
fn round5c_sloped_roofs_land_on_measured_eave_and_tall_shops_stretch_cleanly() {
    // 1. Steep 5 m front slope, 4-storey garage apartments (`bec31687` geometry: eave=13.8 m, fl=3, fg=[7..506]).
    let bec_ground = [
        [7, 36, 105, 184, 245, 301, 373, 436, 506],
        [10, 20, 35, 50, 68, 84, 100, 114, 126],
        [506, 490, 470, 450, 430, 410, 390, 370, 350],
        [126, 155, 185, 215, 245, 275, 305, 330, 350],
    ];
    let s_bec = data_site(HouseStyle::StuccoApartment, [2100, 960], 3, 0b0001, HouseTrade::Garages, 0, 46, 69, 0, 701, bec_ground);
    let [_, bec_roof, _] = CoarseShell::new(&s_bec).heights();
    assert!((bec_roof - 13.8).abs() <= 0.6, "bec31687 sloped 4f roof must land within 0.6 m of 13.8 m, got {bec_roof:.2} m");
    let h_bec = make(&s_bec);
    let cells_bec = Cells::of(&h_bec, &s_bec);
    let walked_bec = cells_bec.walked(cell([10.5, 2.45, -1.2]));
    let dark_bec = dark_rooms(&h_bec, &walked_bec);
    assert!(dark_bec.is_empty(), "bec31687 must stay 100% walkable with zero unreachable rooms: {dark_bec:?}");

    // 2. Sloped 2-storey house with garage_stoop (`bbf7deb6` geometry: eave=11.0 m, fl=1, fg=[535..648]).
    let bbf_ground = [
        [544, 535, 543, 571, 616, 635, 642, 648, 645],
        [540, 470, 400, 330, 260, 190, 120, 60, 6],
        [645, 580, 515, 450, 385, 320, 255, 190, 125],
        [6, 20, 35, 50, 65, 80, 95, 110, 125],
    ];
    let mut s_bbf = data_site(HouseStyle::StuccoApartment, [900, 1470], 1, 0b0001, HouseTrade::Garages, 0, 46, 55, 0, 702, bbf_ground);
    s_bbf.extras.ground_pattern = GroundPattern::GarageStoop as u8;
    let [_, bbf_roof, _] = CoarseShell::new(&s_bbf).heights();
    assert!((bbf_roof - 11.0).abs() <= 0.6, "bbf7deb6 sloped 2f house roof must land within 0.6 m of 11.0 m, got {bbf_roof:.2} m");
    let h_bbf = make(&s_bbf);
    // Verify bbf7deb6 retains a real sectional garage door (WOOD panel at o=0.08 m inside the PLASTER wall)
    // on its front street instead of stranding the downhill garage span behind the stair!
    let gar_cols = (26..84)
        .filter(|&ai| {
            (62..76).any(|yi| crate::kinds::material(h_bbf.kind_at((ai as f32 * 0.1, 0.08), yi as f32 * 0.1, 0.025)) == crate::kinds::WOOD)
        })
        .count();
    assert!(gar_cols >= 16, "bbf7deb6 sloped 2f garage house must still emit an exterior garage door (cols={gar_cols})");
    let cells_bbf = Cells::of(&h_bbf, &s_bbf);
    let walked_bbf = cells_bbf.walked(cell([1.5, 5.4, -1.2]));
    let dark_bbf = dark_rooms(&h_bbf, &walked_bbf);
    assert!(dark_bbf.is_empty(), "bbf7deb6 must stay 100% walkable with zero unreachable rooms: {dark_bbf:?}");

    // 3. Steep 4.8 m slope 2-storey house (`bb6fd68f` geometry: eave=6.6 m, fl=1, fg=[490..14]).
    let bb6_ground = [
        [490, 433, 376, 310, 244, 178, 122, 78, 14],
        [490, 500, 510, 520, 530, 540, 550, 555, 560],
        [14, 24, 34, 44, 54, 64, 74, 84, 94],
        [560, 500, 440, 380, 320, 260, 200, 140, 94],
    ];
    let s_bb6 = data_site(HouseStyle::ModernFlat, [2270, 1290], 1, 0b0001, HouseTrade::Garages, 0, 46, 33, 0, 703, bb6_ground);
    let [_, bb6_roof, _] = CoarseShell::new(&s_bb6).heights();
    assert!((bb6_roof - 6.6).abs() <= 0.6, "bb6fd68f steep 2f house roof must land within 0.6 m of 6.6 m, got {bb6_roof:.2} m");
    let h_bb6 = make(&s_bb6);
    let cells_bb6 = Cells::of(&h_bb6, &s_bb6);
    let walked_bb6 = cells_bb6.walked(cell([18.5, 0.95, -1.2]));
    let dark_bb6 = dark_rooms(&h_bb6, &walked_bb6);
    assert!(dark_bb6.is_empty(), "bb6fd68f must stay 100% walkable with zero unreachable rooms: {dark_bb6:?}");

    // 4. Tall 4-storey commercial shop building (`bfa39e95` geometry: eave=27.0 m, fl=3, fg=[460..500]):
    //    must hit 27.0 m within 0.6 m, stretch upper windows past 3.0 m height, and stay 100% walkable!
    let bfa_ground = [
        [500, 499, 490, 481, 480, 471, 470, 460, 460],
        [500, 475, 450, 425, 400, 370, 340, 315, 289],
        [460, 440, 420, 400, 380, 360, 340, 320, 300],
        [289, 290, 292, 294, 295, 296, 298, 299, 300],
    ];
    let s_bfa = data_site(HouseStyle::StuccoApartment, [4300, 4290], 3, 0b0011, HouseTrade::Grocery, 0, 46, 135, 0, 704, bfa_ground);
    let [bfa_first, bfa_roof, _] = CoarseShell::new(&s_bfa).heights();
    assert!((bfa_roof - 27.0).abs() <= 0.6, "bfa39e95 tall 4f shop roof must land within 0.6 m of 27.0 m, got {bfa_roof:.2} m");
    let upper_step_m = (bfa_roof - bfa_first) / 3.0;
    assert!(upper_step_m >= 5.0, "bfa39e95 tall commercial upper storeys should exceed 5.0 m, got {upper_step_m:.2} m");
    let (_, tall_wh) = common::stretch_upper_window((upper_step_m * Q) as i16 - fittings::SLAB, 28, 64);
    assert!(tall_wh >= 120, "bfa39e95 tall commercial upper windows should stretch >= 3.0 m (120 q), got {tall_wh} q");
    let h_bfa = make(&s_bfa);
    assert!(h_bfa.heap_bytes() < 512 * 1024, "bfa39e95 tall shop must stay within memory budget");
    // Verify full street-to-roof walkability on a tall 4-storey 27 m commercial shop fitting within `Cells::of`'s 26x34 m grid.
    let s_bfa_walk = data_site(HouseStyle::StuccoApartment, [1800, 2000], 3, 0b0011, HouseTrade::Grocery, 0, 46, 135, 0, 705, bfa_ground);
    let [_, bfa_w_roof, _] = CoarseShell::new(&s_bfa_walk).heights();
    assert!((bfa_w_roof - 27.0).abs() <= 0.6, "18x20 m tall 4f shop roof must land within 0.6 m of 27.0 m, got {bfa_w_roof:.2} m");
    let h_bfa_walk = make(&s_bfa_walk);
    let cells_bfa = Cells::of(&h_bfa_walk, &s_bfa_walk);
    let walked_bfa = cells_bfa.walked(cell([9.0, 4.8, -1.2]));
    let dark_bfa = dark_rooms(&h_bfa_walk, &walked_bfa);
    assert!(dark_bfa.is_empty(), "tall 4f 27 m shop building must stay 100% walkable: {dark_bfa:?}");
}

#[test]
fn r5d_bays_tall_shop_and_second_fronts() {
    use fittings::PANE;
    use record::{BAY_SHAPE_CANTED, FRONT, ORN2_FASCIA};

    // 1. Uphill bay slope clearance (`bec31687` exact geometry: 21 m steep front rising 0.07 -> 5.06 m, 4 canted bays):
    //    downhill bays (3.35 m, 8.65 m) start at floor 0 (5.70 m); uphill bays (13.45 m, 18.70 m) clear < 2.4 m at
    //    floor 0 so they start at floor 1 (8.40 m) with flat windows on floor 0. CoarseShell matches exact!
    let bec_ground = [
        [7, 36, 105, 184, 245, 301, 373, 436, 506],
        [10, 18, 32, 46, 60, 80, 93, 112, 126],
        [488, 428, 392, 389, 381, 376, 375, 384, 400],
        [126, 152, 175, 200, 224, 259, 290, 321, 400],
    ];
    let mut s_bec = data_site(HouseStyle::StuccoApartment, [2100, 962], 3, 0b0011, HouseTrade::Garages, 0, 46, 69, 0, 801, bec_ground);
    s_bec.bays = vec![
        BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 134, w: 142, out: 46 },
        BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 346, w: 142, out: 48 },
        BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 538, w: 134, out: 44 },
        BaySpec { side: FRONT as u8, shape: BAY_SHAPE_CANTED, at: 748, w: 138, out: 46 },
    ];
    let (_, plan_bec, bays_bec) = super::stucco_apartment::shell_plan(&s_bec, &s_bec);
    let floors_bec = &plan_bec.floors;
    let front_starts: Vec<Option<usize>> = bays_bec
        .iter()
        .filter(|pb| usize::from(pb.side) == FRONT)
        .map(|pb| common::bay_start_floor(&s_bec, floors_bec, *pb))
        .collect();
    assert_eq!(front_starts, vec![Some(0), Some(0), Some(1), Some(1)], "bec31687 uphill bays must step up to floor 1 while downhill bays start at floor 0");
    let h_bec = make(&s_bec);
    let shell_bec = CoarseShell::new(&s_bec);
    let f0_slab = (f32::from(floors_bec[0]) - 2.0) / Q;
    let f1_slab = (f32::from(floors_bec[1]) - 2.0) / Q;
    let f0_mid = (f32::from(floors_bec[0]) + 40.0) / Q;
    let f1_mid = (f32::from(floors_bec[1]) + 40.0) / Q;
    // Downhill bay (3.35 m) projects at floor 0 AND floor 1; uphill bay (18.70 m) projects ONLY at floor 1+!
    assert_ne!(h_bec.kind_at((3.35, -0.6), f0_slab, 0.2), 0, "downhill bay floor slab must project at floor 0");
    assert_eq!(h_bec.kind_at((18.70, -0.6), f0_slab, 0.2), 0, "uphill bay must NOT project into pavement at floor 0");
    assert_ne!(h_bec.kind_at((18.70, -0.6), f1_slab, 0.2), 0, "uphill bay floor slab must project at floor 1");
    assert_eq!(shell_bec.kind_at((18.70, -0.5), f0_mid, 0.8), 0, "CoarseShell uphill bay must stay recessed at floor 0");
    assert_ne!(shell_bec.kind_at((18.70, -0.5), f1_mid, 0.8), 0, "CoarseShell uphill bay must project at floor 1");
    // Uphill floor-0 wall directly beneath the lifted bay gets a real flat window!
    let uphill_f0_glass = (176..198)
        .filter(|&ai| ((floors_bec[0] + 16)..(floors_bec[1] - 12)).any(|yi| h_bec.kind_at((ai as f32 * 0.1, 0.12), yi as f32 / Q, 0.1) == PANE))
        .count();
    assert!(uphill_f0_glass >= 6, "lifted uphill bay must draw a flat window on floor 0 (got {uphill_f0_glass} dm)");

    // 2. Tall multi-storey commercial shopfront + Rule A street-side rhythm + Rule C2 side glazing (`bfa39e95`):
    //    43 m x 42.9 m, 4 storeys, eave 27 m, fg 4.6..5.0 m.
    let bfa_ground = [
        [500, 499, 490, 481, 480, 471, 470, 460, 460],
        [500, 475, 450, 425, 400, 370, 340, 315, 289],
        [460, 440, 420, 400, 380, 360, 340, 320, 300],
        [289, 290, 292, 294, 295, 296, 298, 299, 300],
    ];
    let mut s_bfa = data_site(HouseStyle::StuccoApartment, [4300, 4290], 3, 0b0011, HouseTrade::Grocery, 0, 46, 135, 0, 802, bfa_ground);
    s_bfa.extras.side_ground = SideGround::Shop as u8;
    s_bfa.extras.ornament2 = ORN2_FASCIA;
    let ch_bfa = choices::HouseChoices::resolve(&s_bfa);
    let (door_bfa, stair_bfa) = common::layout_stair_for(&s_bfa, &ch_bfa, s_bfa.width, s_bfa.depth, true);
    let upper_bfa = common::plan_upper_layout(&s_bfa, &ch_bfa, s_bfa.width, s_bfa.depth, true, stair_bfa, door_bfa);
    // Rule A: 42.9 m flagged street side must scale smoothly like the main front (>= 8 columns, NOT capped at 3!).
    assert!(
        upper_bfa.side_wins.len() >= 8,
        "42.9 m flagged street side must scale to >= 8 columns like front (got {})",
        upper_bfa.side_wins.len()
    );
    let h_bfa = make(&s_bfa);
    // Tall front shopfront transoms grow >= 3.8 m above grade (y >= 8.8 m over 5.0 m grade) with DARK backing!
    let front_tall_panes = (40..390)
        .filter(|&ai| h_bfa.kind_at((ai as f32 * 0.1, 0.12), 8.6, 0.1) == PANE)
        .count();
    assert!(front_tall_panes >= 80, "bfa39e95 tall multi-storey front shopfront must grow glass+transoms past 3.6 m above grade (got {front_tall_panes} dm)");
    // Rule C2: tall downtown side shop continues past 15 m all the way along the 42.9 m side street!
    let far_side_shop_panes = (160..390)
        .filter(|&oi| (55..90).any(|yi| h_bfa.kind_at((0.12, oi as f32 * 0.1), yi as f32 * 0.1, 0.1) == PANE))
        .count();
    assert!(far_side_shop_panes >= 80, "bfa39e95 tall downtown side shop must glaze past 15 m (got {far_side_shop_panes} dm)");

    // Rule A negative control: unflagged party wall / non-street rear stays blank (zero windows)!
    let mut s_party = data_site(HouseStyle::StuccoApartment, [1800, 3200], 3, 0b0001, HouseTrade::Garages, 0, 46, 70, 0, 803, level_ground(20));
    let ch_p = choices::HouseChoices::resolve(&s_party);
    let (dp, sp) = common::layout_stair_for(&s_party, &ch_p, s_party.width, s_party.depth, false);
    let up_p = common::plan_upper_layout(&s_party, &ch_p, s_party.width, s_party.depth, false, sp, dp);
    assert!(up_p.side_wins.is_empty() && up_p.right_wins.is_none() && up_p.back_wins.is_none(), "non-street walls must remain blank");
    // Flagging BACK + RIGHT scales smoothly too!
    s_party.streets = 0b1111;
    let up_all = common::plan_upper_layout(&s_party, &ch_p, s_party.width, s_party.depth, true, sp, dp);
    assert!(up_all.side_wins.len() >= 6 && up_all.right_wins.as_ref().is_some_and(|v| v.len() >= 6) && up_all.back_wins.as_ref().is_some_and(|v| v.len() >= 4));

    // 3. Rule C2 multi-storey side shop controls:
    //    - `b619a6a0` (`shop_units = 4`, d = 29.9 m): full-side shop glazing past 15 m!
    //    - `be32968d` (`shop_units = 0`, normal height, d = 16.0 m) & `bc89fed8` (`floors = 1`, 2 storeys, tall): keep 11.5 m stop!
    let mut s_rfs = data_site(HouseStyle::StuccoApartment, [3000, 2990], 4, 0b0011, HouseTrade::Grocery, 0, 46, 80, 0, 804, level_ground(20));
    s_rfs.extras.side_ground = SideGround::Shop as u8;
    s_rfs.extras.shop_units = 4;
    let h_rfs = make(&s_rfs);
    let rfs_far_panes = (150..275)
        .filter(|&oi| (10..=26).any(|yi| h_rfs.kind_at((0.12, oi as f32 * 0.1), yi as f32 * 0.1, 0.1) == PANE))
        .count();
    assert!(rfs_far_panes >= 60, "multi-storey shop with >=3 retail/food/service NAICS must glaze past 15 m (got {rfs_far_panes} dm)");

    let mut s_2f = data_site(HouseStyle::StuccoApartment, [3000, 2480], 1, 0b0011, HouseTrade::Grocery, 0, 46, 51, 0, 805, level_ground(20));
    s_2f.extras.side_ground = SideGround::Shop as u8;
    let h_2f = make(&s_2f);
    // Past 11.5 m, 2-storey non-multi-tenant building does NOT emit floor-to-sill shopfronts (only small upper rear windows >= 1.2 m).
    let low_display_far = (140..220)
        .filter(|&oi| h_2f.kind_at((0.12, oi as f32 * 0.1), 0.9, 0.1) == PANE)
        .count();
    assert_eq!(low_display_far, 0, "2-storey bc89fed8-like shop must keep 11.5 m stop (got {low_display_far} low panes past 14 m)");

    // 4. Rule A zero-loss + zero-front-drift regression (`be32968d050af9ba` + full width/mode sweep):
    //    `be32968d` (w=39 m, d=16 m, streets=front+right, HSB1 front bay) must keep 4 columns on its RIGHT street side!
    let mut s_be32 = data_site(HouseStyle::StuccoApartment, [3900, 1600], 4, 0b0101, HouseTrade::Cafe, 0, 3, 85, 38, 2511539046, level_ground(10));
    s_be32.extras.side_ground = SideGround::Shop as u8;
    s_be32.extras.ornament2 = ORN2_FASCIA;
    s_be32.extras.wing_seams = 1 << record::BACK;
    s_be32.bays.push(BaySpec {
        side: record::FRONT as u8,
        shape: BAY_SHAPE_CANTED,
        at: 121,
        w: 128,
        out: 27,
    });
    let o_be32 = s_be32.mirrored();
    let ch_be32 = choices::HouseChoices::resolve(&o_be32);
    let (d_be32, st_be32) = common::layout_stair_for(&o_be32, &ch_be32, o_be32.width, o_be32.depth, true);
    let up_be32 = common::plan_upper_layout(&o_be32, &ch_be32, o_be32.width, o_be32.depth, true, st_be32, d_be32);
    assert_eq!(
        up_be32.side_wins.len(),
        4,
        "be32968d 16 m RIGHT street side must keep all 4 window columns (got {})",
        up_be32.side_wins.len()
    );
    // HSB1 site with a bay on LEFT only must keep unchanged front fallback columns (`fill_flat_gap`, not `flat_street_win_specs`).
    let mut s_hsb_side = data_site(HouseStyle::StuccoApartment, [2000, 1400], 3, 0b0011, HouseTrade::Garages, 0, 3, 60, 0, 901, level_ground(10));
    s_hsb_side.bays.push(BaySpec {
        side: record::LEFT as u8,
        shape: BAY_SHAPE_CANTED,
        at: 280,
        w: 120,
        out: 28,
    });
    let ch_hs = choices::HouseChoices::resolve(&s_hsb_side);
    let (d_hs, st_hs) = common::layout_stair_for(&s_hsb_side, &ch_hs, s_hsb_side.width, s_hsb_side.depth, true);
    let up_hs = common::plan_upper_layout(&s_hsb_side, &ch_hs, s_hsb_side.width, s_hsb_side.depth, true, st_hs, d_hs);
    assert_eq!(up_hs.front_wins.len(), 5, "HSB1 front fallback on 20 m front must keep 5 fill_flat_gap columns (got {})", up_hs.front_wins.len());

    // Sweep 6 m..50 m street sides across all window modes (Grouped/Ribbon/Sash/Arched): Rule A must NEVER lose columns!
    for &(style, detail_flags, ornament) in &[
        (HouseStyle::StuccoApartment, 0u8, 0u8),
        (HouseStyle::ModernFlat, 0u8, 0u8),
        (HouseStyle::Edwardian, 0u8, 0u8),
        (HouseStyle::VictorianFlat, 0u8, 0u8),
        (HouseStyle::BrickCommercial, 0u8, 0u8),
        (HouseStyle::StuccoApartment, 0u8, record::ORN_ARCHED_LINTELS),
    ] {
        for d_dm in (600..=5000).step_by(200) {
            let mut s = data_site(style, [1400, d_dm], 3, 0b0111, HouseTrade::Garages, 0, 3, 60, detail_flags, 902, level_ground(10));
            s.extras.ornament = ornament;
            let ch = choices::HouseChoices::resolve(&s);
            let (door, stair) = common::layout_stair_for(&s, &ch, s.width, s.depth, true);
            let up = common::plan_upper_layout(&s, &ch, s.width, s.depth, true, stair, door);
            let arched_narrow = ch.window.arched_lintels && ch.window.extra != record::WindowExtra::Tripartite;
            let d = s.depth;
            let wide = d - 48;
            let old_left = if arched_narrow {
                common::window_centers_in(28, d - 28, 108).len()
            } else {
                match up.win_mode {
                    common::EffectiveWin::Ribbon => if wide < 72 { 0 } else if wide >= 340 { 2 } else { 1 },
                    common::EffectiveWin::Grouped => if wide < 76 { 0 } else { ((f32::from(wide) / 168.0).round() as usize).clamp(1, 3) },
                    common::EffectiveWin::RecessedSash
                    | common::EffectiveWin::EdwardianSash
                    | common::EffectiveWin::VictorianSash => common::window_centers_in(28, d - 28, 132).len(),
                }
            };
            if up.placed_bays.is_empty() {
                assert!(
                    up.side_wins.len() >= old_left,
                    "Rule A lost LEFT columns for style={style:?} df={detail_flags} d_dm={d_dm}: {} < {old_left}",
                    up.side_wins.len()
                );
            }
            if let Some(rw) = &up.right_wins {
                let old_right = if arched_narrow {
                    common::window_centers_in(28, d - 28, 108).len()
                } else {
                    match up.win_mode {
                        common::EffectiveWin::Ribbon => if wide < 72 { 0 } else if wide >= 340 { 2 } else { 1 },
                        common::EffectiveWin::Grouped => if wide < 76 { 0 } else { ((f32::from(wide) / 168.0).round() as usize).clamp(1, 3) },
                        common::EffectiveWin::RecessedSash => common::window_centers_in(28, d - 28, 148).len(),
                        common::EffectiveWin::EdwardianSash | common::EffectiveWin::VictorianSash => {
                            common::window_centers_in(28, d - 28, 136).len()
                        }
                    }
                };
                assert!(
                    rw.len() >= old_right,
                    "Rule A lost RIGHT columns for style={style:?} df={detail_flags} d_dm={d_dm}: {} < {old_right}",
                    rw.len()
                );
            }
        }
    }
}

#[test]
#[ignore]
fn audit_pack_roof_heights() {
    let path = std::env::var("ROOF_AUDIT_HSE").expect("set ROOF_AUDIT_HSE=<path.hse>");
    let bytes = std::fs::read(&path).expect("read hse");
    let (mut sites, mut rest) = record::decode_prefix(&bytes).expect("decode HSE1");
    while !rest.is_empty() {
        if let Some((extras, tail)) = record::decode_extras_prefix(rest) {
            for (s, ex) in sites.iter_mut().zip(extras) {
                s.extras = ex;
            }
            rest = tail;
        } else if let Some((bays, tail)) = record::decode_bays_prefix(rest) {
            for (hi, b) in bays {
                if let Some(s) = sites.get_mut(hi as usize) {
                    s.bays.push(b);
                }
            }
            rest = tail;
        } else {
            break;
        }
    }
    for (i, s) in sites.iter().enumerate() {
        let [first, roof, rim] = CoarseShell::new(s).heights();
        let target = f32::from(s.eave_2dm) * 0.2;
        let is_sec = s.extras.has(record::ORN_SECONDARY_WING);
        let fg = s.ground_knots()[record::FRONT];
        let fg_min = *fg.iter().min().unwrap();
        let fg_max = *fg.iter().max().unwrap();
        println!(
            "ROW {i} sec={} style={:?} trade={:?} gp={:?} fl={} eave={:.2} first={:.2} roof={:.2} rim={:.2} err={:+.2} fg=[{},{}] st={}",
            u8::from(is_sec),
            s.house_style(),
            s.house_trade(),
            s.extras.ground_pattern_kind(),
            s.floors,
            target,
            first,
            roof,
            rim,
            roof - target,
            fg_min,
            fg_max,
            s.streets,
        );
    }
}

#[test]
#[ignore]
fn audit_pack_bays_and_cost() {
    let path = std::env::var("AUDIT_HSE").expect("set AUDIT_HSE=<path.hse>");
    let bytes = std::fs::read(&path).expect("read hse");
    let (mut sites, mut rest) = record::decode_prefix(&bytes).expect("decode HSE1");
    while !rest.is_empty() {
        if let Some((extras, tail)) = record::decode_extras_prefix(rest) {
            for (s, ex) in sites.iter_mut().zip(extras) {
                s.extras = ex;
            }
            rest = tail;
        } else if let Some((bays, tail)) = record::decode_bays_prefix(rest) {
            for (hi, b) in bays {
                if let Some(s) = sites.get_mut(hi as usize) {
                    s.bays.push(b);
                }
            }
            rest = tail;
        } else {
            break;
        }
    }
    let mut total_bays = 0usize;
    let mut low_bays = 0usize;
    let mut all_bytes = 0usize;
    let mut all_us = 0u128;
    let mut corner_n = 0usize;
    let mut corner_bytes = 0usize;
    let mut corner_us = 0u128;
    let mut corner_max_bytes = 0usize;
    for (i, s) in sites.iter().enumerate() {
        let right = s.on_street(record::RIGHT) && !s.on_street(record::LEFT);
        let flipped = right.then(|| s.mirrored());
        let oriented = flipped.as_ref().unwrap_or(s);
        let (_, plan, bays) = match s.house_style() {
            HouseStyle::BrickCommercial => super::brick_commercial::shell_plan(s, oriented),
            HouseStyle::VictorianFlat => super::victorian_flat::shell_plan(s, oriented),
            HouseStyle::Edwardian => super::edwardian::shell_plan(s, oriented),
            HouseStyle::StuccoApartment => super::stucco_apartment::shell_plan(s, oriented),
            HouseStyle::ModernFlat => super::modern_flat::shell_plan(s, oriented),
        };
        let open_st = oriented.streets & !oriented.extras.wing_seams;
        for pb in &bays {
            if oriented.floors == 0 || open_st & (1 << pb.side) == 0 || pb.mode == common::EffectiveBay::None {
                continue;
            }
            total_bays += 1;
            let g_hi = common::round4(oriented.ground_between(usize::from(pb.side), f32::from(pb.at - pb.w / 2), f32::from(pb.at + pb.w / 2))[1]);
            let raw_clear_q = plan.first() - fittings::SLAB - g_hi;
            let start_opt = common::bay_start_floor(oriented, &plan.floors, *pb);
            if raw_clear_q < common::BAY_MIN_CLEAR_Q {
                println!(
                    "SLOPE_BAY row={i} key={:016x} side={} at={:.1}m w={:.1}m first={:.2}m g_hi={:.2}m raw_soffit={:.2}m -> start={:?} fl={}",
                    s.key,
                    pb.side,
                    f32::from(pb.at) / Q,
                    f32::from(pb.w) / Q,
                    f32::from(plan.first()) / Q,
                    f32::from(g_hi) / Q,
                    f32::from(raw_clear_q) / Q,
                    start_opt,
                    s.floors,
                );
            }
            if let Some(si) = start_opt {
                let eff_clear_q = plan.floors[si] - fittings::SLAB - g_hi;
                if eff_clear_q < common::BAY_MIN_CLEAR_Q {
                    low_bays += 1;
                }
            }
        }
        let t0 = std::time::Instant::now();
        let h = make(s);
        let dt_us = t0.elapsed().as_micros();
        let hb = h.heap_bytes();
        all_bytes += hb;
        all_us += dt_us;
        let is_multi_street = (s.streets & !s.extras.wing_seams).count_ones() >= 2;
        if is_multi_street {
            corner_n += 1;
            corner_bytes += hb;
            corner_us += dt_us;
            corner_max_bytes = corner_max_bytes.max(hb);
        }
    }
    let n = sites.len().max(1);
    let cn = corner_n.max(1);
    println!(
        "SUMMARY path={path} wings={} total_bays={} low_bays(<2.4m)={} | all: avg_bytes={} avg_ms={:.3} | multi_street({}): avg_bytes={} max_bytes={} avg_ms={:.3}",
        sites.len(),
        total_bays,
        low_bays,
        all_bytes / n,
        (all_us as f64 / n as f64) / 1000.0,
        corner_n,
        corner_bytes / cn,
        corner_max_bytes,
        (corner_us as f64 / cn as f64) / 1000.0,
    );
}

#[test]
#[ignore]
fn audit_rule_a_window_counts() {
    let path = std::env::var("AUDIT_HSE").expect("set AUDIT_HSE=<path.hse>");
    let bytes = std::fs::read(&path).expect("read hse");
    let (mut sites, mut rest) = record::decode_prefix(&bytes).expect("decode HSE1");
    while !rest.is_empty() {
        if let Some((extras, tail)) = record::decode_extras_prefix(rest) {
            for (s, ex) in sites.iter_mut().zip(extras) {
                s.extras = ex;
            }
            rest = tail;
        } else if let Some((bays, tail)) = record::decode_bays_prefix(rest) {
            for (hi, b) in bays {
                if let Some(s) = sites.get_mut(hi as usize) {
                    s.bays.push(b);
                }
            }
            rest = tail;
        } else {
            break;
        }
    }
    let old_secondary = |span_len: i16, win_mode: common::EffectiveWin, arched: bool, tripartite: bool| -> usize {
        if arched && !tripartite {
            return common::window_centers_in(28, span_len - 28, 108).len();
        }
        let wide = span_len - 48;
        match win_mode {
            common::EffectiveWin::Ribbon => if wide < 72 { 0 } else if wide >= 340 { 2 } else { 1 },
            common::EffectiveWin::Grouped => if wide < 76 { 0 } else { ((f32::from(wide) / 168.0).round() as usize).clamp(1, 3) },
            common::EffectiveWin::RecessedSash => common::window_centers_in(28, span_len - 28, 148).len(),
            common::EffectiveWin::EdwardianSash | common::EffectiveWin::VictorianSash => common::window_centers_in(28, span_len - 28, 136).len(),
        }
    };
    let old_left_none = |side_lo: i16, d: i16, win_mode: common::EffectiveWin, arched_narrow: bool| -> usize {
        if arched_narrow {
            return common::window_centers_in(side_lo.max(28), d - 28, 108).len();
        }
        let wide = d - 24 - side_lo;
        match win_mode {
            common::EffectiveWin::Ribbon => if wide < 72 { 0 } else if wide >= 340 { 2 } else { 1 },
            common::EffectiveWin::Grouped => if wide < 76 { 0 } else { ((f32::from(wide) / 168.0).round() as usize).clamp(1, 3) },
            common::EffectiveWin::RecessedSash
            | common::EffectiveWin::EdwardianSash
            | common::EffectiveWin::VictorianSash => common::window_centers_in(side_lo.max(28), d - 28, 132).len(),
        }
    };
    let old_fill_gap = |lo: i16, hi: i16, win_mode: common::EffectiveWin, arched_narrow: bool, tripartite: bool| -> usize {
        let span = hi - lo;
        if span < 52 {
            return 0;
        }
        let pitch = if arched_narrow {
            124.0
        } else if tripartite {
            152.0
        } else {
            match win_mode {
                common::EffectiveWin::Ribbon => 168.0,
                common::EffectiveWin::Grouped => 140.0,
                common::EffectiveWin::RecessedSash => 136.0,
                common::EffectiveWin::EdwardianSash | common::EffectiveWin::VictorianSash => 128.0,
            }
        };
        ((f32::from(span) / pitch).round() as usize).clamp(1, 8)
    };

    let mut changed = 0usize;
    let mut lost = 0usize;
    let mut front_changed = 0usize;
    for (i, s) in sites.iter().enumerate() {
        if s.floors == 0 || s.is_legacy_edwardian() {
            continue;
        }
        let right = s.on_street(record::RIGHT) && !s.on_street(record::LEFT);
        let flipped = right.then(|| s.mirrored());
        let o = flipped.as_ref().unwrap_or(s);
        let ch = choices::HouseChoices::resolve(o);
        let (w, d) = (o.width, o.depth);
        let corner = o.on_street(record::LEFT);
        let (door, stair) = common::layout_stair_for(o, &ch, w, d, corner);
        let up = common::plan_upper_layout(o, &ch, w, d, corner, stair, door);
        let win_mode = up.win_mode;
        let arched = ch.window.arched_lintels;
        let tripartite = ch.window.extra == record::WindowExtra::Tripartite;
        let arched_narrow = arched && !tripartite;
        let has_turret = up.has_turret;
        let turret_clear = if has_turret { 116 } else { fittings::WALL };

        // Compute exact AFTER column counts for each flagged non-seam side (FRONT=0, LEFT=1, RIGHT=2, BACK=3)
        let after_counts = [
            up.front_wins.len(),
            if corner && !o.extras.seam_on(record::LEFT) { up.side_wins.len() } else { 0 },
            if o.on_street(record::RIGHT) && !o.extras.seam_on(record::RIGHT) {
                up.right_wins.as_ref().map_or_else(|| old_secondary(d, win_mode, arched, tripartite), Vec::len)
            } else { 0 },
            if o.on_street(record::BACK) && !o.extras.seam_on(record::BACK) {
                up.back_wins.as_ref().map_or_else(|| old_secondary(w, win_mode, arched, tripartite), Vec::len)
            } else { 0 },
        ];
        // Compute exact BEFORE (c29a01a8c) column counts
        let has_hsb1 = !o.bays.is_empty() && !up.placed_bays.is_empty();
        let branch = if has_hsb1 {
            "HSB1"
        } else if ch.bay.mode == common::EffectiveBay::None {
            "NONE"
        } else {
            "RULE_BAY"
        };
        let bay_on = |side: usize| up.placed_bays.iter().any(|pb| usize::from(pb.side) == side);
        let before_counts = if has_hsb1 {
            [
                if bay_on(record::FRONT) {
                    up.front_wins.len() // gap-fill max 8 vs 16 check
                } else {
                    old_fill_gap(turret_clear.max(fittings::WALL + 18), (w - fittings::WALL - 18).max(turret_clear + 40), win_mode, arched_narrow, tripartite)
                },
                if corner && !o.extras.seam_on(record::LEFT) {
                    if bay_on(record::LEFT) {
                        up.side_wins.len()
                    } else {
                        let slo = if has_turret { 116 } else { 24 };
                        old_fill_gap(slo, (d - 24).max(slo), win_mode, arched_narrow, tripartite)
                    }
                } else { 0 },
                if o.on_street(record::RIGHT) && !o.extras.seam_on(record::RIGHT) {
                    if bay_on(record::RIGHT) { up.right_wins.as_ref().map_or(0, Vec::len) } else { old_secondary(d, win_mode, arched, tripartite) }
                } else { 0 },
                if o.on_street(record::BACK) && !o.extras.seam_on(record::BACK) {
                    if bay_on(record::BACK) { up.back_wins.as_ref().map_or(0, Vec::len) } else { old_secondary(w, win_mode, arched, tripartite) }
                } else { 0 },
            ]
        } else if ch.bay.mode == common::EffectiveBay::None {
            [
                after_counts[0], // FRONT logic identical in NONE branch
                if corner && !o.extras.seam_on(record::LEFT) {
                    old_left_none(if has_turret { 116 } else { 24 }, d, win_mode, arched_narrow)
                } else { 0 },
                if o.on_street(record::RIGHT) && !o.extras.seam_on(record::RIGHT) {
                    old_secondary(d, win_mode, arched, tripartite)
                } else { 0 },
                if o.on_street(record::BACK) && !o.extras.seam_on(record::BACK) {
                    old_secondary(w, win_mode, arched, tripartite)
                } else { 0 },
            ]
        } else {
            [
                after_counts[0],
                after_counts[1],
                if o.on_street(record::RIGHT) && !o.extras.seam_on(record::RIGHT) {
                    old_secondary(d, win_mode, arched, tripartite)
                } else { 0 },
                if o.on_street(record::BACK) && !o.extras.seam_on(record::BACK) {
                    old_secondary(w, win_mode, arched, tripartite)
                } else { 0 },
            ]
        };

        let side_names = ["FRONT", if right { "RIGHT(mir)" } else { "LEFT" }, if right { "LEFT(mir)" } else { "RIGHT" }, "BACK"];
        let side_lens = [w, d, d, w];
        for sd in 0..4 {
            let b_n = before_counts[sd];
            let a_n = after_counts[sd];
            if b_n != a_n {
                changed += 1;
                if a_n < b_n {
                    lost += 1;
                }
                if sd == 0 {
                    front_changed += 1;
                }
                let len_m = f32::from(side_lens[sd]) / Q;
                let sp_m = if a_n > 0 { len_m / a_n as f32 } else { 0.0 };
                println!(
                    "DIFF row={i:3} key={:016x} side={:10} len={:5.1}m before={:2} after={:2} ({:+2}) pitch={:4.2}m branch={:8} win={:?} arch={} tri={}",
                    s.key,
                    side_names[sd],
                    len_m,
                    b_n,
                    a_n,
                    a_n as i32 - b_n as i32,
                    sp_m,
                    branch,
                    win_mode,
                    u8::from(arched),
                    u8::from(tripartite),
                );
            }
        }
    }
    println!("RULE_A_SUMMARY path={path} changed_sides={changed} lost_sides={lost} front_changed={front_changed}");
}

#[test]
fn r5f_narrow_one_bay_garage_under_bay_and_handedness() {
    // 1. Mathematical world-space handedness check (`record.rs::lot_lines`):
    //    Standing on the street looking into the lot along `inward = back = (-s, c)` with +Y up,
    //    right-handed screen-right is `forward × up = (-back_z, 0, back_x) = (-c, 0, -s) = -along`.
    //    Therefore `at = 0` is street-facing RIGHT and `at = w` is street-facing LEFT for every lot turn.
    for turn_mrad in [0i32, 785_398, 1_570_796, -1_200_000] {
        let mut s = data_site(HouseStyle::ModernFlat, [800, 1400], 2, 0b0001, HouseTrade::Garages, 0, 46, 48, 0, 11, level_ground(40));
        s.turn = turn_mrad;
        let front = s.lot_lines()[record::FRONT];
        let screen_right = [-front.inward[1], front.inward[0]];
        let dot = screen_right[0] * front.way[0] + screen_right[1] * front.way[1];
        assert!((dot + 1.0).abs() < 1e-5, "turn={turn_mrad}: expected screen_right == -along (dot=-1), got {dot}");
    }

    let check_walkable = |s: &Site, h: &House| -> Vec<[f32; 3]> {
        let cells = Cells::of(h, s);
        let start_a = f32::from(s.width) / Q * 0.5;
        let start_y = s.ground(0, start_a * Q) / Q;
        let walked = cells.walked(cell([start_a, start_y, -1.3]));
        dark_rooms(h, &walked)
    };

    // 2. Narrow 1-bay right-side bay (`bay.at < w/2`, like b4df669b w=316q bay@76q = 24%):
    //    Door shifts from 52 (under bay) to w - WALL - 42 = 264 (flat left side), garage lands under bay!
    let mut s_right_bay = data_site(HouseStyle::ModernFlat, [790, 1500], 2, 0b0001, HouseTrade::Garages, 0, 46, 48, 39, 910, level_ground(40));
    s_right_bay.bays = vec![record::BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_SQUARE, at: 76, w: 150, out: 37 }];
    let ch_r = choices::HouseChoices::resolve(&s_right_bay);
    let (door_r, stair_r) = common::layout_stair_for(&s_right_bay, &ch_r, s_right_bay.width, s_right_bay.depth, false);
    assert_eq!(door_r, s_right_bay.width - 52, "right-side bay should move door to flat left end");
    let gp_r = common::plan_ground(&s_right_bay, &ch_r, s_right_bay.width, stair_r, door_r);
    assert_eq!(gp_r.garages.len(), 1, "expected 1 garage under bay");
    assert!(gp_r.garages[0].a[0] <= 76 && 76 <= gp_r.garages[0].a[1], "garage {:?} must cover bay at 76", gp_r.garages[0].a);
    let dark_r = check_walkable(&s_right_bay, &make(&s_right_bay));
    assert!(dark_r.is_empty(), "right-bay garage house has unreachable rooms: {dark_r:?}");

    // 3. Narrow 1-bay left-side bay (`bay.at > w/2`, like bd2cdea4 w=367q StuccoApartment garage_stoop bay@215q = 59%):
    //    Door shifts from centered w/2 (183) to flat right end 52, giving 1 clean garage covering bay@215!
    let mut s_left_bay = data_site(HouseStyle::StuccoApartment, [917, 1500], 2, 0b0001, HouseTrade::Garages, 0, 46, 48, 38, 911, level_ground(40));
    s_left_bay.extras.ground_pattern = record::GroundPattern::GarageStoop as u8;
    s_left_bay.bays = vec![record::BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_CANTED, at: 215, w: 204, out: 33 }];
    let ch_l = choices::HouseChoices::resolve(&s_left_bay);
    let (door_l, stair_l) = common::layout_stair_for(&s_left_bay, &ch_l, s_left_bay.width, s_left_bay.depth, false);
    assert_eq!(door_l, 52, "left-side bay on 9.17 m garage_stoop should move door to flat right end");
    let gp_l = common::plan_ground(&s_left_bay, &ch_l, s_left_bay.width, stair_l, door_l);
    assert_eq!(gp_l.garages.len(), 1);
    assert!(gp_l.garages[0].a[0] <= 215 && 215 <= gp_l.garages[0].a[1], "garage {:?} must cover bay at 215", gp_l.garages[0].a);
    let dark_l = check_walkable(&s_left_bay, &make(&s_left_bay));
    assert!(dark_l.is_empty(), "left-bay garage_stoop house has unreachable rooms: {dark_l:?}");

    // 4. Narrow deep LEFT corner (`d >= 640 q`, like bdca2695) with bay@118:
    //    Moving stair to w-52 leaves `stair[0] - PARTITION - WALL <= 330`, so `use_corner_flat` guard must fall back
    //    to flipped `through_flat` rather than leaving empty dark upper floors!
    let mut s_corner = data_site(HouseStyle::ModernFlat, [898, 1800], 2, 0b0011, HouseTrade::Garages, 0, 46, 48, 39, 912, level_ground(40));
    s_corner.bays = vec![record::BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_SQUARE, at: 118, w: 178, out: 28 }];
    let h_corner = make(&s_corner);
    let dark_c = check_walkable(&s_corner, &h_corner);
    assert!(dark_c.is_empty(), "narrow deep corner 1-bay garage house has unreachable rooms: {dark_c:?}");
    assert!(h_corner.lamps.len() >= 6, "narrow deep corner upper flats must be furnished & lit, got {} lamps", h_corner.lamps.len());

    // 5. Mirrored RIGHT-only corner (`streets = 0b0101`, like bbb89699): bay at 264 unmirrored -> 98 mirrored (< w/2).
    let mut s_mir = data_site(HouseStyle::VictorianFlat, [906, 1500], 1, 0b0101, HouseTrade::Garages, 0, 46, 36, 31, 913, level_ground(40));
    s_mir.extras.ground_pattern = record::GroundPattern::GarageStoop as u8;
    s_mir.bays = vec![record::BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_SQUARE, at: 264, w: 186, out: 56 }];
    let m_mir = s_mir.mirrored();
    let ch_m = choices::HouseChoices::resolve(&m_mir);
    let (door_m, stair_m) = common::layout_stair_for(&m_mir, &ch_m, m_mir.width, m_mir.depth, true);
    let gp_m = common::plan_ground(&m_mir, &ch_m, m_mir.width, stair_m, door_m);
    assert_eq!(gp_m.garages.len(), 1);
    assert!(gp_m.garages[0].a[0] <= m_mir.bays[0].at && m_mir.bays[0].at <= gp_m.garages[0].a[1]);
    let dark_m = check_walkable(&s_mir, &make(&s_mir));
    assert!(dark_m.is_empty(), "mirrored right-only corner 1-bay garage house has unreachable rooms: {dark_m:?}");

    // 6. Controls that MUST stay unchanged: centered single bay, twin bays, wide > 12 m, non-garage trade, 1-storey.
    let mut s_center = data_site(HouseStyle::StuccoApartment, [1134, 1500], 1, 0b0001, HouseTrade::Garages, 0, 46, 36, 38, 914, level_ground(40));
    s_center.bays = vec![record::BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_CANTED, at: 239, w: 164, out: 35 }];
    let ch_ct = choices::HouseChoices::resolve(&s_center);
    let (door_ct, _) = common::layout_stair_for(&s_center, &ch_ct, s_center.width, s_center.depth, false);
    assert_eq!(door_ct, s_center.width / 2, "centered single bay (|239-227|<24) must keep centered door");

    let mut s_twin = s_right_bay.clone();
    s_twin.bays.push(record::BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_SQUARE, at: 240, w: 120, out: 37 });
    let (door_tw, _) = common::layout_stair_for(&s_twin, &ch_r, s_twin.width, s_twin.depth, false);
    assert_eq!(door_tw, 52, "twin front bays must keep default door=52");

    let mut s_wide = data_site(HouseStyle::StuccoApartment, [1250, 1500], 2, 0b0001, HouseTrade::Garages, 0, 46, 48, 39, 915, level_ground(40));
    s_wide.bays = vec![record::BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_SQUARE, at: 100, w: 140, out: 36 }];
    let ch_w = choices::HouseChoices::resolve(&s_wide);
    let (door_w, _) = common::layout_stair_for(&s_wide, &ch_w, s_wide.width, s_wide.depth, false);
    assert_eq!(door_w, s_wide.width / 2, "wide >12m lot must keep default centered door");

    let mut s_shop = data_site(HouseStyle::ModernFlat, [790, 1500], 2, 0b0001, HouseTrade::Grocery, 0, 46, 48, 39, 916, level_ground(40));
    s_shop.bays = s_right_bay.bays.clone();
    let ch_sh = choices::HouseChoices::resolve(&s_shop);
    let (door_sh, _) = common::layout_stair_for(&s_shop, &ch_sh, s_shop.width, s_shop.depth, false);
    assert_eq!(door_sh, 52, "non-garage Grocery trade must keep default door=52");
}

#[test]
#[ignore]
fn r5f_audit_pack_door_changes() {
    let path = std::env::var("R5F_AUDIT_PACK").expect("set R5F_AUDIT_PACK to an encoded .hse1 file");
    let raw = std::fs::read(&path).expect("read R5F_AUDIT_PACK");
    let (mut sites, mut rest) = record::decode_prefix(&raw).expect("decode HSE1");
    while !rest.is_empty() {
        if let Some((extras, tail)) = record::decode_extras_prefix(rest) {
            for (s, ex) in sites.iter_mut().zip(extras) {
                s.extras = ex;
            }
            rest = tail;
        } else if let Some((bays, tail)) = record::decode_bays_prefix(rest) {
            for (hi, b) in bays {
                if let Some(s) = sites.get_mut(hi as usize) {
                    s.bays.push(b);
                }
            }
            rest = tail;
        } else {
            break;
        }
    }
    let mut changed = 0usize;
    let mut unchanged = 0usize;
    let mut dark_fail = 0usize;
    for (i, s) in sites.iter().enumerate() {
        let right = s.on_street(record::RIGHT) && !s.on_street(record::LEFT);
        let flipped = right.then(|| s.mirrored());
        let o = flipped.as_ref().unwrap_or(s);
        let ch = choices::HouseChoices::resolve(o);
        let (w, d) = (o.width, o.depth);
        let corner = o.on_street(record::LEFT);
        let (after_door, after_stair) = common::layout_stair_for(o, &ch, w, d, corner);
        // Simulate BEFORE door by clearing front bays only for the door calculation:
        let mut o_nobay = o.clone();
        o_nobay.bays.clear();
        let (before_door, before_stair) = common::layout_stair_for(&o_nobay, &ch, w, d, corner);
        if after_door != before_door || after_stair != before_stair {
            changed += 1;
            // Probe walkability with site's real rotation (and +40 cm vertical datum shift if min ground == 0 so
            // `Cells::held`'s `0..320` range includes the floor slab below `y == 0`).
            let walk_dark = |site_in: &Site, door_local: i16| -> Vec<[f32; 3]> {
                let mut rec = site_in.encode_record();
                // Match `Cells::of` / `world()` test grid angle (`TURN`) and shift datum +40 cm so `y = 0` stays inside `0..320`.
                let turn_mrad = (TURN * 1e6).round() as i32;
                rec[16..20].copy_from_slice(&turn_mrad.to_le_bytes());
                if rec[34] > 0 {
                    rec[34] = rec[34].saturating_add(2);
                }
                for chunk in rec[40..112].chunks_exact_mut(2) {
                    let v = i16::from_le_bytes([chunk[0], chunk[1]]).saturating_add(40);
                    chunk.copy_from_slice(&v.to_le_bytes());
                }
                let mut blob = Vec::with_capacity(8 + rec.len());
                blob.extend_from_slice(b"HSE1");
                blob.extend_from_slice(&1u32.to_le_bytes());
                blob.extend_from_slice(&rec);
                let mut sp = record::decode(&blob).expect("re-decode shifted site")[0].clone();
                sp.extras = site_in.extras;
                sp.bays = site_in.bays.clone();
                let hp = make(&sp);
                let cells = Cells::of(&hp, &sp);
                let door_world_a = if right { w - door_local } else { door_local };
                let sa = f32::from(door_world_a) / Q;
                let sy = sp.ground(0, sa * Q) / Q;
                dark_rooms(&hp, &cells.walked(cell([sa, sy, -1.3])))
            };
            let dark = walk_dark(s, after_door);
            let mut s_before = s.clone();
            s_before.bays.clear();
            let dark_b = walk_dark(&s_before, before_door);
            if dark.len() > dark_b.len() {
                dark_fail += 1;
                println!("   REGRESSION dark_coords={dark:?} before_dark={dark_b:?}");
            }
            let gp_b = common::plan_ground(o, &ch, w, before_stair, before_door);
            let gp_a = common::plan_ground(o, &ch, w, after_stair, after_door);
            let fb = o.bays.iter().find(|b| usize::from(b.side) == record::FRONT).unwrap();
            println!(
                "CHANGED row={i:3} key={:016x} w={:3}q mir={} bay_at={:3}q door:{:3}->{:3} gar_n:{}->{} dark:{}->{}",
                s.key, w, u8::from(right), fb.at, before_door, after_door, gp_b.garages.len(), gp_a.garages.len(), dark_b.len(), dark.len()
            );
        } else {
            unchanged += 1;
        }
    }
    println!("R5F_SUMMARY path={path} total={} changed={changed} unchanged={unchanged} dark_fail={dark_fail}", sites.len());
    assert_eq!(dark_fail, 0, "changed narrow 1-bay garage houses must have zero unreachable dark rooms");
}

#[test]
fn r6f_square_bay_return_walls_and_flush_edges() {
    use fittings::PANE;
    use record::{BAY_SHAPE_SQUARE, FRONT};

    // Reproduce exact Sunset/Parkside 6F geometries:
    //  1. Flush-left mid-block (`b55676b5`: w=7.6 m, bay at=226q, w=144q, out=28q -> +s at 298q = 6q from w=304q)
    //  2. Flush-right mid-block mirror (w=7.6 m, bay at=78q, w=144q, out=28q -> -s at 6q from 0)
    //  3. Corner lot (`b7550ec0`: w=7.9 m, streets=front+left, bay at=220q, w=164q, out=24q -> +s at 302q)
    //  4. Corner lot flush-left (`streets=front+left`, bay right against RIGHT party wall at w-4)
    //  5. Mirrored right-corner lot (`streets=front+right`, bay flush near a=4)
    let cases: [(&str, u16, u8, i16, i16, i16, bool, bool); 5] = [
        ("flush_left_midblock", 760, 0b0001, 226, 144, 28, false, true),
        ("flush_right_midblock", 760, 0b0001, 78, 144, 28, true, false),
        ("corner_b7550ec0", 790, 0b0011, 220, 164, 24, false, false),
        ("corner_flush_party", 790, 0b0011, 240, 144, 28, false, true),
        ("mirrored_right_corner", 760, 0b0101, 76, 144, 28, true, false),
    ];

    for (label, w_cm, streets, bay_at, bay_w, bay_out, lo_is_party_flush, hi_is_party_flush) in cases {
        let mut s = data_site(HouseStyle::ModernFlat, [w_cm, 1400], 1, streets, HouseTrade::Garages, 0, 136, 35, 0, 960, level_ground(40));
        s.bays = vec![BaySpec { side: FRONT as u8, shape: BAY_SHAPE_SQUARE, at: bay_at, w: bay_w, out: bay_out }];
        let h = make(&s);
        let [first_m, roof_m, _] = CoarseShell::new(&s).heights();
        let y_mid = first_m + 1.3;
        let y_low = first_m + 0.35; // Below window sill (solid wall band on both cheeks even when out >= 28)
        let w_m = f32::from(s.width) / Q;
        let out_m = f32::from(bay_out) / Q;
        let lo_a = f32::from(bay_at - bay_w / 2) / Q;
        let hi_a = f32::from(bay_at + bay_w / 2) / Q;

        // 1. ZERO floating fin in front of the bay (`o` from `-2*out` to `-out - 0.15 m`)!
        let fin_o = -(out_m * 1.5);
        for check_a in [lo_a + 0.05, (lo_a + hi_a) * 0.5, hi_a - 0.05] {
            let k = h.kind_at((check_a, fin_o), y_mid, 0.1);
            assert_eq!(k, 0, "{label}: floating fin in front of SquareBay at a={check_a:.2} o={fin_o:.2} y={y_mid:.2} (kind={k})");
        }

        // 2. BOTH return walls MUST be solid between main wall (`o = 0`) and bay front (`o = -out`)!
        let cheek_o = -(out_m * 0.5);
        let k_lo = h.kind_at((lo_a + 0.08, cheek_o), y_low, 0.1);
        let k_hi = h.kind_at((hi_a - 0.08, cheek_o), y_low, 0.1);
        assert_ne!(k_lo, 0, "{label}: missing -s return wall at a={:.2} o={cheek_o:.2} y={y_low:.2}", lo_a + 0.08);
        assert_ne!(k_hi, 0, "{label}: missing +s return wall at a={:.2} o={cheek_o:.2} y={y_low:.2}", hi_a - 0.08);

        // 3. ZERO backwards interior return wall protruding into the room at `o = +0.45 m` behind either cheek!
        let wall_kind = crate::kinds::kind(crate::kinds::PLASTER, 136);
        for (side_name, check_a) in [("-s", lo_a + 0.08), ("+s", hi_a - 0.08)] {
            let k_in = h.kind_at((check_a, 0.45), y_mid, 0.1);
            assert_ne!(k_in, wall_kind, "{label}: {side_name} cheek protrudes backwards into room at a={check_a:.2} o=0.45 y={y_mid:.2}");
        }

        // 4. ZERO overhang past a non-street party wall (`a < -0.05` when !LEFT street, `a > w + 0.05` when !RIGHT street)!
        if streets & (1 << record::LEFT) == 0 {
            for yi in [y_low, y_mid, roof_m - 0.15] {
                let k = h.kind_at((-0.08, cheek_o), yi, 0.1);
                assert_eq!(k, 0, "{label}: bay overhangs LEFT party wall at a=-0.08 y={yi:.2} (kind={k})");
            }
        }
        if streets & (1 << record::RIGHT) == 0 {
            for yi in [y_low, y_mid, roof_m - 0.15] {
                let k = h.kind_at((w_m + 0.08, cheek_o), yi, 0.1);
                assert_eq!(k, 0, "{label}: bay overhangs RIGHT party wall at a={:.2} y={yi:.2} (kind={k})", w_m + 0.08);
            }
        }

        // 5. Flush party-wall cheeks must NOT punch a window facing straight into the neighbour!
        if lo_is_party_flush {
            let k = h.kind_at((lo_a + 0.08, cheek_o), y_mid, 0.1);
            assert_ne!(k, PANE, "{label}: flush -s party cheek must not have a window pane");
            assert_ne!(k, 0, "{label}: flush -s party cheek must remain solid wall at mid height");
        }
        if hi_is_party_flush {
            let k = h.kind_at((hi_a - 0.08, cheek_o), y_mid, 0.1);
            assert_ne!(k, PANE, "{label}: flush +s party cheek must not have a window pane");
            assert_ne!(k, 0, "{label}: flush +s party cheek must remain solid wall at mid height");
        }

        // 6. Walkability preserved (zero unreachable rooms).
        let cells = Cells::of(&h, &s);
        let sa = w_m * 0.5;
        let sy = s.ground(0, sa * Q) / Q;
        let walked = cells.walked(cell([sa, sy, -1.3]));
        let dark = dark_rooms(&h, &walked);
        assert!(dark.is_empty(), "{label}: unreachable rooms: {dark:?}");
    }
}

#[test]
fn r6c2_back_street_ground_floor_is_never_blank() {
    use fittings::{DARK, PANE};

    // 1. Exact `b4f16ebf` (Sheet 05) geometry: 3-storey ModernFlat, 8.3 x 25.4 m, streets = FRONT | BACK, Garages.
    let s_b4f = data_site(HouseStyle::ModernFlat, [830, 2540], 2, 0b1001, HouseTrade::Garages, 0, 1, 44, 0, 962, level_ground(40));
    let h_b4f = make(&s_b4f);
    let d_m = f32::from(s_b4f.depth) / Q;
    let body_b4f = crate::kinds::kind(crate::kinds::PLASTER, 1);
    // Sample along the BACK street ground floor (`o = d - 0.12 m` door panel plane, `y = 0.8..2.6 m`):
    let non_wall_back = (10..73)
        .filter(|&ai| (8..=25).any(|yi| h_b4f.kind_at((ai as f32 * 0.1, d_m - 0.12), yi as f32 * 0.1, 0.1) != body_b4f))
        .count();
    let back_gar_lites = (24..76)
        .filter(|&ai| (18..=26).any(|yi| h_b4f.kind_at((ai as f32 * 0.1, d_m - 0.10), yi as f32 * 0.1, 0.025) == DARK))
        .count();
    let back_win_panes = (4..24)
        .filter(|&ai| (8..=26).any(|yi| h_b4f.kind_at((ai as f32 * 0.1, d_m - 0.10), yi as f32 * 0.1, 0.1) == PANE))
        .count();
    assert!(
        non_wall_back >= 30 && back_gar_lites >= 12,
        "b4f16ebf BACK street ground floor must emit a real garage door (non_wall={non_wall_back}, lites={back_gar_lites})"
    );
    assert!(
        back_win_panes >= 4,
        "b4f16ebf BACK street entry bay beside garage must emit a framed window (panes={back_win_panes})"
    );
    let cells_b4f = Cells::of(&h_b4f, &s_b4f);
    let walked_b4f = cells_b4f.walked(cell([1.3, 0.4, -1.3]));
    let dark_b4f = dark_rooms(&h_b4f, &walked_b4f);
    assert!(dark_b4f.is_empty(), "b4f16ebf BACK street must keep 100% walkability: {dark_b4f:?}");

    // 2. StuccoApartment Garages + BACK street emits a sectional WOOD garage door on BACK.
    let s_st = data_site(HouseStyle::StuccoApartment, [900, 1600], 1, 0b1001, HouseTrade::Garages, 0, 46, 36, 0, 963, level_ground(40));
    let h_st = make(&s_st);
    let d_st = f32::from(s_st.depth) / Q;
    let back_wood = (10..80)
        .filter(|&ai| (8..=22).any(|yi| crate::kinds::material(h_st.kind_at((ai as f32 * 0.1, d_st - 0.10), yi as f32 * 0.1, 0.025)) == crate::kinds::WOOD))
        .count();
    assert!(back_wood >= 18, "StuccoApartment BACK street Garages must emit sectional WOOD door (wood_dm={back_wood})");

    // 3. VictorianFlat Stoop + BACK street emits ground-floor sash windows on BACK.
    let s_vic = data_site(HouseStyle::VictorianFlat, [900, 1600], 1, 0b1001, HouseTrade::Stoop, 0, 46, 40, 0, 964, level_ground(40));
    let h_vic = make(&s_vic);
    let d_vic = f32::from(s_vic.depth) / Q;
    let vic_panes = (10..80)
        .filter(|&ai| (12..=32).any(|yi| h_vic.kind_at((ai as f32 * 0.1, d_vic - 0.10), yi as f32 * 0.1, 0.1) == PANE))
        .count();
    assert!(vic_panes >= 6, "VictorianFlat BACK street Stoop must emit ground sash windows (panes={vic_panes})");

    // 4. Negative controls: non-street BACK (`0b0001`) and BACK wing seam stay completely solid at ground level.
    let s_mid = data_site(HouseStyle::ModernFlat, [830, 1600], 2, 0b0001, HouseTrade::Garages, 0, 1, 44, 0, 965, level_ground(40));
    let h_mid = make(&s_mid);
    let d_mid = f32::from(s_mid.depth) / Q;
    let mid_panes = (6..78)
        .filter(|&ai| (8..=26).any(|yi| h_mid.kind_at((ai as f32 * 0.1, d_mid - 0.10), yi as f32 * 0.1, 0.1) == PANE))
        .count();
    assert_eq!(mid_panes, 0, "non-street BACK wall must remain solid");

    let mut s_seam = s_b4f.clone();
    s_seam.extras.wing_seams = 1 << record::BACK;
    let h_seam = make(&s_seam);
    let seam_non_wall = (10..73)
        .filter(|&ai| (8..=25).any(|yi| h_seam.kind_at((ai as f32 * 0.1, d_m - 0.12), yi as f32 * 0.1, 0.1) != body_b4f))
        .count();
    assert_eq!(seam_non_wall, 0, "BACK wing seam must not emit street openings (got {seam_non_wall})");
}

#[test]
fn r6b1_stucco_garage_stoop_has_no_uncalibrated_black_base_band() {
    use crate::kinds::{CONCRETE, PLASTER, ROCK, material};

    // 1. Exact Sheet 11 (`b67966c9`) sloped corner StuccoApartment `garage_stoop` with `!dark_base` and `base_ci == 0`:
    //    Side street wall down to pavement must remain continuous smooth stucco (`PLASTER`), NEVER near-black `ROCK`/`CONCRETE`!
    let slope_11 = [
        [20, 20, 20, 20, 20, 20, 20, 20, 20],
        [20, 30, 42, 54, 68, 82, 96, 110, 124],
        [20, 30, 42, 54, 68, 82, 96, 110, 124],
        [124, 124, 124, 124, 124, 124, 124, 124, 124],
    ];
    let mut s11 = data_site(HouseStyle::StuccoApartment, [820, 1750], 1, 0b0011, HouseTrade::Garages, 0, 6, 36, 0, 966, slope_11);
    s11.extras.ground_pattern = record::GroundPattern::GarageStoop as u8;
    s11.extras.side_ground = record::SideGround::Windows as u8;
    let h11 = make(&s11);
    let body_11 = crate::kinds::kind(PLASTER, 6);
    // Sample side-street outer face (`a = 0.05`, `o = 1.0..15.0 m`, `y = 0.25..0.95 m` right above pavement):
    let mut dark_side_cells = 0usize;
    let mut stucco_side_cells = 0usize;
    for oi in 10..=150 {
        let o_m = oi as f32 * 0.1;
        let gy = s11.ground(record::LEFT, o_m * Q) / Q;
        let k = h11.kind_at((0.05, o_m), gy + 0.25, 0.1);
        if matches!(material(k), ROCK | CONCRETE) {
            dark_side_cells += 1;
        } else if k == body_11 {
            stucco_side_cells += 1;
        }
    }
    assert_eq!(dark_side_cells, 0, "sloped stucco garage_stoop side wall must have ZERO black rock/concrete plinth cells (got {dark_side_cells})");
    assert!(stucco_side_cells >= 80, "sloped stucco garage_stoop side wall must stay continuous stucco down to pavement (got {stucco_side_cells})");

    // 2. Flat-front StuccoApartment `garage_stoop` (Sheet 22 `b5124ec7`) pier beside garage stays stucco, not black rock!
    let mut s22 = data_site(HouseStyle::StuccoApartment, [790, 1450], 1, 0b0001, HouseTrade::Garages, 0, 83, 32, 0, 967, level_ground(20));
    s22.extras.ground_pattern = record::GroundPattern::GarageStoop as u8;
    let h22 = make(&s22);
    let k_pier = h22.kind_at((0.25, 0.05), 0.45, 0.1);
    assert_eq!(k_pier, crate::kinds::kind(PLASTER, 83), "stucco garage_stoop front pier must stay stucco (got {k_pier})");

    // 3. Stucco-clad VictorianFlat / Edwardian / BrickCommercial with `garage_stoop` also emit zero uncalibrated dark base band.
    for style in [HouseStyle::VictorianFlat, HouseStyle::Edwardian, HouseStyle::BrickCommercial] {
        let mut s = data_site(style, [820, 1450], 1, 0b0011, HouseTrade::Garages, 0, 6, 36, 0, 968, slope_11);
        s.extras.ground_pattern = record::GroundPattern::GarageStoop as u8;
        s.extras.cladding = record::Cladding::Stucco as u8;
        let h = make(&s);
        let k = h.kind_at((0.05, 3.0), 0.65, 0.1);
        assert_eq!(k, body_11, "{style:?} stucco-clad garage_stoop must stay continuous stucco (got {k})");
    }

    // 4. Positive control: explicit `DETAIL_DARK_BASE` STILL emits dark concrete plinth!
    let mut s_dark = s11.clone();
    s_dark.detail_flags |= record::DETAIL_DARK_BASE;
    let h_dark = make(&s_dark);
    let k_dark = h_dark.kind_at((0.05, 3.0), 0.65, 0.1);
    assert_eq!(material(k_dark), CONCRETE, "explicit DETAIL_DARK_BASE must still emit concrete plinth");
}

#[test]
fn r6i_plain_square_bay_for_post_1930_and_trimmed_pre_1930() {
    use record::{BAY_SHAPE_SQUARE, FRONT};

    // 1. Post-1930 ModernFlat (`b53fe6c7` Sheet 03 / `b55676b5` Sheet 06) and post-1930 StuccoApartment (`bay_extra = 4`):
    //    SquareBay must render as a plain wall-coloured box: ZERO stepped corbel base beneath `first - SLAB`,
    // 1. Known-year >= 1930 ModernFlat with explicit `bay_extra = 4` (`PlainSquare`) renders a plain wall-coloured box:
    let body_mod = crate::kinds::kind(crate::kinds::PLASTER, 136);
    let mut s_mod = data_site(HouseStyle::ModernFlat, [770, 1400], 1, 0b0001, HouseTrade::Garages, 0, 136, 33, 0, 970, level_ground(30));
    s_mod.extras.cladding = record::Cladding::Stucco as u8;
    s_mod.extras.bay_extra = record::BayExtra::PlainSquare as u8;
    s_mod.bays = vec![BaySpec { side: FRONT as u8, shape: BAY_SHAPE_SQUARE, at: 78, w: 140, out: 28 }];
    let h_mod = make(&s_mod);
    let [first_m, _roof_m, _] = CoarseShell::new(&s_mod).heights();
    let bay_a = 78.0 / Q;
    let bay_o = -28.0 / Q;

    // Below `first - SLAB` (`first_m - 0.30 m`): stepped corbel base MUST be absent (air = 0)!
    let k_corbel = h_mod.kind_at((bay_a, bay_o + 0.12), first_m - 0.32, 0.05);
    assert_eq!(k_corbel, 0, "ModernFlat plain SquareBay must NOT emit stepped corbel beneath bay (got kind={k_corbel})");

    // Below the front window sill (`first_m + 0.25 m`, `o = bay_o + 0.02 m`): solid wall_kind, NOT dark accent panel!
    let k_apron = h_mod.kind_at((bay_a, bay_o + 0.02), first_m + 0.25, 0.05);
    assert_eq!(k_apron, body_mod, "ModernFlat plain SquareBay under-window apron must stay wall_kind, not dark panel (got kind={k_apron})");

    // Front floor-belt projection lip (`o = bay_o - 0.04 m`, `y = first_m - 0.05 m`): NO projecting trim belt!
    let k_belt = h_mod.kind_at((bay_a, bay_o - 0.04), first_m - 0.05, 0.05);
    assert_eq!(k_belt, 0, "ModernFlat plain SquareBay must NOT emit projecting trim belt (got kind={k_belt})");

    // 1b. Missing-year fallback `ModernFlat` (`bay_extra = 0`, e.g. `bdca2695`) must KEEP its previous trimmed bay!
    let mut s_mod_auto = s_mod.clone();
    s_mod_auto.extras.bay_extra = 0;
    let h_mod_auto = make(&s_mod_auto);
    assert_ne!(
        h_mod_auto.kind_at((bay_a, bay_o + 0.12), first_m - 0.32, 0.05),
        0,
        "ModernFlat with bay_extra = 0 (missing recorded year) must keep previous trimmed square bay"
    );

    // 2. Post-1930 StuccoApartment with `bay_extra = 4` (`PlainSquare`) also renders plain wall-coloured box!
    let body_st = crate::kinds::kind(crate::kinds::PLASTER, 83);
    let mut s_st = data_site(HouseStyle::StuccoApartment, [790, 1450], 1, 0b0001, HouseTrade::Garages, 0, 83, 32, 0, 971, level_ground(20));
    s_st.extras.bay_extra = 4; // BayExtra::PlainSquare
    s_st.bays = vec![BaySpec { side: FRONT as u8, shape: BAY_SHAPE_SQUARE, at: 236, w: 152, out: 28 }];
    let h_st = make(&s_st);
    let [first_st, _, _] = CoarseShell::new(&s_st).heights();
    let st_a = 236.0 / Q;
    let st_o = -28.0 / Q;
    assert_eq!(h_st.kind_at((st_a, st_o + 0.12), first_st - 0.32, 0.05), 0, "PlainSquare StuccoApartment must have no corbel");
    assert_eq!(h_st.kind_at((st_a, st_o + 0.02), first_st + 0.25, 0.05), body_st, "PlainSquare StuccoApartment apron must be wall_kind");
    assert_eq!(
        h_st.kind_at((st_a, st_o + 0.02), first_st - 0.05, 0.025),
        body_st,
        "PlainSquare interior wood floor slab must stay inset behind the outer bay wall"
    );

    // 3. Pre-1930 control (`Edwardian` & pre-1930 `StuccoApartment` with `bay_extra = 0`): STILL keeps corbel & trim!
    let mut s_old = data_site(HouseStyle::Edwardian, [790, 1450], 1, 0b0001, HouseTrade::Garages, 0, 83, 36, 0, 972, level_ground(20));
    s_old.bays = vec![BaySpec { side: FRONT as u8, shape: BAY_SHAPE_SQUARE, at: 236, w: 152, out: 28 }];
    let h_old = make(&s_old);
    let [first_old, _, _] = CoarseShell::new(&s_old).heights();
    let k_old_corbel = h_old.kind_at((st_a, st_o + 0.12), first_old - 0.32, 0.05);
    assert_ne!(k_old_corbel, 0, "Pre-1930 Edwardian SquareBay must KEEP its corbel base");
}

#[test]
fn r6g_modern_flat_residential_garage_doors_and_frames() {
    use crate::kinds::{CONCRETE, WHITE, WOOD, kind, material};

    // 1. 1-storey stucco residential ModernFlat (`Sh08` / `Sh14` archetype) without `ORN2_DARK_SASH`
    //    must get crisp light window frames (not forced dark steel by `garage_only`)!
    let mut s1f = data_site(HouseStyle::ModernFlat, [980, 1400], 0, 0b0011, HouseTrade::Garages, 0, 1, 24, 0, 980, level_ground(30));
    s1f.extras.cladding = record::Cladding::Stucco as u8;
    let h1f = make(&s1f);
    let mut white_frame_hits = 0usize;
    for ai in 10..90 {
        for yi in 10..26 {
            let k = h1f.kind_at((ai as f32 * 0.1, 0.05), yi as f32 * 0.1, 0.025);
            if k == kind(WOOD, WHITE) || k == kind(CONCRETE, WHITE) {
                white_frame_hits += 1;
            }
        }
    }
    assert!(white_frame_hits >= 12, "1-storey light-sash stucco ModernFlat must get white frames (hits={white_frame_hits})");

    // 2. Across 100 light-sash stucco ModernFlat seeds (85% of residential), ~76.5% (~65% of all residential)
    //    must get varied light painted WOOD garage doors (not 100% dark CONCRETE and not 100% identical white!).
    let sample_garage = |s: &Site| -> Kind {
        let ch = HouseChoices::resolve(s);
        let (door, stair) = common::layout_stair_for(s, &ch, s.width, s.depth, s.on_street(record::LEFT));
        let gp = common::plan_ground(s, &ch, s.width, stair, door);
        let g = gp.garages.first().expect("ModernFlat Garages must have a front garage bay");
        let gar_a = f32::from((g.a[0] + g.a[1]) / 2) / Q;
        let gar_y = f32::from(g.floor) / Q + 0.9;
        make(s).kind_at((gar_a, 0.14), gar_y, 0.025)
    };
    let mut light_doors = 0usize;
    let mut dark_doors = 0usize;
    let mut light_kinds = std::collections::HashSet::new();
    for seed in 1u32..=100 {
        let mut s = data_site(HouseStyle::ModernFlat, [780, 1400], 1, 0b0001, HouseTrade::Garages, 0, 46, 33, 0, seed * 17, level_ground(20));
        s.extras.cladding = record::Cladding::Stucco as u8;
        let k = sample_garage(&s);
        if material(k) == WOOD {
            light_doors += 1;
            light_kinds.insert(k);
        } else if material(k) == CONCRETE {
            dark_doors += 1;
        }
    }
    assert!(
        (65..=88).contains(&light_doors) && (12..=35).contains(&dark_doors),
        "light-sash ModernFlat residential garage doors must split ~76.5% light / ~23.5% dark (got light={light_doors}, dark={dark_doors})"
    );
    assert!(
        light_kinds.len() >= 3,
        "light ModernFlat garage doors must vary between white, wall-colour, and warm tints (distinct={})",
        light_kinds.len()
    );

    // 3. Dark-sash (`ORN2_DARK_SASH`) commercial/industrial ModernFlat stays dark!
    let mut s_ind = data_site(HouseStyle::ModernFlat, [780, 1400], 1, 0b0001, HouseTrade::Garages, 0, 46, 33, 0, 999, level_ground(20));
    s_ind.extras.cladding = record::Cladding::Stucco as u8;
    s_ind.extras.ornament2 = record::ORN2_DARK_SASH;
    let k_ind = sample_garage(&s_ind);
    assert_eq!(material(k_ind), CONCRETE, "ORN2_DARK_SASH ModernFlat must keep dark concrete garage door (got kind={k_ind})");
}

#[test]
fn r6a_hip_band_and_full_hip_roof_geometry() {
    use crate::kinds::{GLASS, ROOFING, STEEL, material};

    // 1. Plain sloping shingle `HipBand` (`roof_extra = 8 | (8 << 4)` -> 1.6 m rise) on a 2f house with a
    //    projecting front SquareBay (`Sh22` archetype: w=7.9 m, d=12.3 m, gutter eave_2dm=32 -> 6.4 m, peak ~8.0 m).
    let mut s_band = data_site(HouseStyle::StuccoApartment, [790, 1230], 1, 0b0001, HouseTrade::Garages, 0, 46, 32, 0, 6101, level_ground(10));
    s_band.extras.cladding = record::Cladding::Stucco as u8;
    s_band.extras.bay_extra = record::BayExtra::PlainSquare as u8;
    s_band.extras.roof_access = record::RoofAccess::Hatch as u8;
    s_band.extras.roof_extra = 8 | (8 << 4); // HipBand + 1.6 m rise
    s_band.bays = vec![BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_SQUARE, at: 236, w: 154, out: 28 }];
    let h_band = make(&s_band);
    let shell_band = CoarseShell::new(&s_band);
    let [_, roof_m, _] = shell_band.heights();
    assert!((roof_m - 6.4).abs() <= 0.15, "HipBand gutter must land on eave_2dm=32 (6.4 m), got {roof_m:.2}");

    // Must follow the projecting bay (`at = 5.90 m`, `o = -0.60 m`) with sloping ROOFING while recessed half at `o = -0.60 m` stays air.
    let bay_a = 236.0 / Q;
    let flat_a = 1.6;
    assert_eq!(material(h_band.kind_at((bay_a, -0.55), roof_m + 0.15, 0.025)), ROOFING, "HipBand must step forward over projecting bay");
    assert_eq!(h_band.kind_at((flat_a, -0.55), roof_m + 0.15, 0.025), 0, "HipBand must stay clear ahead of recessed half");
    // Main front band rises smoothly from gutter to `roof_m + 1.6 m` over depth, with NO dormers and NO iron cresting.
    assert_eq!(material(h_band.kind_at((flat_a, 0.45), roof_m + 0.35, 0.025)), ROOFING, "HipBand front slope must rise in ROOFING");
    assert_eq!(material(h_band.kind_at((flat_a, 1.30), roof_m + 1.55, 0.025)), ROOFING, "HipBand must reach coded 1.6 m rise");
    assert_eq!(h_band.kind_at((flat_a, 1.30), roof_m + 2.05, 0.025), 0, "HipBand must not exceed rise + trim");
    // Rear flat deck behind band stays open and lower than the front shingle ridge.
    assert_eq!(h_band.kind_at((flat_a, 6.0), roof_m + 0.60, 0.025), 0, "HipBand must keep flat rear deck clear");
    for ai in 6..74 {
        for yi in 2..20 {
            let k = h_band.kind_at((ai as f32 * 0.1, 0.40), roof_m + yi as f32 * 0.1, 0.025);
            assert_ne!(material(k), GLASS, "Plain HipBand must have no mansard dormers");
            assert_ne!(material(k), STEEL, "Plain HipBand must have no wrought-iron cresting");
        }
    }
    assert!(shell_band.bounds(0.0)[4] >= roof_m + 1.55, "CoarseShell bounds must enclose HipBand peak");
    let cells_band = Cells::of(&h_band, &s_band);
    let walked_band = cells_band.walked(cell([1.8, 0.2, -1.2]));
    assert!(dark_rooms(&h_band, &walked_band).is_empty(), "HipBand house must remain 100% walkable");

    // 2. Simple 4-sided full hipped roof (`roof_extra = 4 | (10 << 4)` -> 2.0 m rise) on 1f corner bungalow (`Sh08` archetype).
    let mut s_hip = data_site(HouseStyle::ModernFlat, [980, 2110], 0, 0b0101, HouseTrade::Garages, 0, 46, 23, 0, 6102, level_ground(30));
    s_hip.extras.cladding = record::Cladding::Stucco as u8;
    s_hip.extras.roof_extra = 4 | (10 << 4); // Hipped + 2.0 m rise
    let h_hip = make(&s_hip);
    let shell_hip = CoarseShell::new(&s_hip);
    let [_, hip_roof, _] = shell_hip.heights();
    assert!((hip_roof - 4.6).abs() <= 0.15, "Hipped gutter must land on eave_2dm=23 (4.6 m), got {hip_roof:.2}");
    // Central horizontal ridge (long axis along `o`, centered at `a = 4.9 m`, `o = 10.5 m`) reaches `hip_roof + 2.0 m`.
    assert_eq!(material(h_hip.kind_at((4.9, 10.5), hip_roof + 1.95, 0.05)), ROOFING, "Hipped ridge must reach coded 2.0 m rise");
    assert_eq!(h_hip.kind_at((4.9, 10.5), hip_roof + 2.45, 0.05), 0, "Hipped peak must terminate cleanly above ridge");
    // All 4 sides slope downward toward the eaves: ROOFING near gutter, air well above near each edge.
    for (label, pos) in [
        ("front", (4.9, 0.35)),
        ("back", (4.9, 20.75)),
        ("left", (0.35, 10.5)),
        ("right", (9.45, 10.5)),
    ] {
        assert_eq!(material(h_hip.kind_at(pos, hip_roof + 0.12, 0.05)), ROOFING, "Hipped {label} slope missing near eave");
        assert_eq!(h_hip.kind_at(pos, hip_roof + 1.50, 0.05), 0, "Hipped {label} edge must slope below ridge");
    }
    // Non-street party edge (`left` when `streets = FRONT | RIGHT`) must not overhang into neighbour lot (`a < -0.05 m`).
    assert_eq!(h_hip.kind_at((-0.15, 10.5), hip_roof + 0.05, 0.05), 0, "Hipped party edge must not overhang neighbour");
    assert!(shell_hip.bounds(0.0)[4] >= hip_roof + 1.95, "CoarseShell bounds must enclose Hipped peak");

    // 3. Corner `HipBand` (`streets = FRONT | LEFT`, open backyard on `BACK`) must hip cleanly down at `o = d`
    //    instead of terminating in a full-height vertical fin over the backyard (`Sh17`/`Sh11` regression guard).
    let mut s_corner = data_site(HouseStyle::ModernFlat, [910, 2030], 1, 0b0011, HouseTrade::Garages, 0, 46, 32, 0, 6103, level_ground(10));
    s_corner.extras.roof_extra = 8 | (7 << 4); // HipBand + 1.4 m rise
    let h_corner = make(&s_corner);
    let [_, c_roof, _] = CoarseShell::new(&s_corner).heights();
    // Mid-side at `o = 10.0 m` reaches full 1.4 m rise inboard at `a = 1.15 m`, while open back corner `o = 20.15 m` slopes cleanly down.
    assert_eq!(material(h_corner.kind_at((1.15, 10.0), c_roof + 1.25, 0.05)), ROOFING, "Corner HipBand mid-side must reach full rise");
    assert_eq!(h_corner.kind_at((1.15, 20.15), c_roof + 0.80, 0.05), 0, "Corner HipBand must hip down cleanly at open backyard (no vertical fin)");
}

#[test]
fn garage_stoop_steps_down_one_step_at_a_time_and_shingle_palette_matches_sf_split() {
    use crate::kinds::{ROOFING, colour, grey, material};

    // 1. Tight 2-storey `GarageStoop` with `avail_gh = 128..135` keeps a 3-step stoop (`stoop_rise = 24`)
    //    rather than halving directly from 4 steps (`32`) to 2 steps (`16`).
    let mut s = data_site(HouseStyle::ModernFlat, [790, 1230], 1, 0b0001, HouseTrade::Garages, 0, 46, 31, 0, 7101, level_ground(16));
    s.extras.ground_pattern = record::GroundPattern::GarageStoop as u8;
    let choices = choices::HouseChoices::resolve(&s);
    let (door, stair) = common::layout_stair_for(&s, &choices, s.width, s.depth, false);
    let gp = common::plan_ground(&s, &choices, s.width, stair, door);
    // eave_2dm=31 -> 248 q, floors=1 -> -108 q, street_y=round4(16*0.4+1)=8 q -> avail_gh = 132 q in [128, 136).
    assert!(gp.garage_stoop, "avail_gh=132 must keep GarageStoop active");
    assert_eq!(gp.stoop_rise, 24, "avail_gh=132 must step down 4->3 steps (stoop_rise=24), not halve to 16");
    let h = make(&s);
    let cells = Cells::of(&h, &s);
    let walked = cells.walked(cell([f32::from(door) / Q, f32::from(gp.street_y) / Q + 0.15, -1.2]));
    assert!(dark_rooms(&h, &walked).is_empty(), "3-step GarageStoop must remain 100% walkable");

    // `avail_gh = 124` (`street_y = 16`) steps down to 2 steps (`stoop_rise = 16`), and `>= 136` keeps 4 steps (`32`).
    let mut s2 = data_site(HouseStyle::ModernFlat, [790, 1230], 1, 0b0001, HouseTrade::Garages, 0, 46, 31, 0, 7101, level_ground(36));
    s2.extras.ground_pattern = record::GroundPattern::GarageStoop as u8;
    let gp2 = common::plan_ground(&s2, &choices, s2.width, stair, door);
    assert_eq!(gp2.stoop_rise, 16, "avail_gh=124 must use 2-step stoop (16)");
    let mut s4 = s.clone();
    s4.eave_2dm = 33;
    let gp4 = common::plan_ground(&s4, &choices, s4.width, stair, door);
    assert_eq!(gp4.stoop_rise, 32, "avail_gh=148 must keep full 4-step stoop (32)");

    // 2. Shingle palette across 20 consecutive seeds: 70% grey (including lighter weathered grey(8)),
    //    25% muted brown (`colour(2|3, 9)`), 5% warm chestnut (`colour(1, 9)`).
    let mut greys = 0usize;
    let mut light_greys = 0usize;
    let mut muted_browns = 0usize;
    let mut warm_browns = 0usize;
    for seed in 0..20u32 {
        let k = fittings::hip_shingle_kind(seed);
        assert_eq!(material(k), ROOFING);
        let ci = common::material_colour(k);
        if ci == grey(11) || ci == grey(10) {
            greys += 1;
        } else if ci == grey(8) {
            greys += 1;
            light_greys += 1;
        } else if ci == colour(2, 9) || ci == colour(3, 9) {
            muted_browns += 1;
        } else if ci == colour(1, 9) {
            warm_browns += 1;
        } else {
            panic!("unexpected shingle palette byte {ci} for seed {seed}");
        }
    }
    assert_eq!(greys, 14, "expected 70% grey/charcoal shingles");
    assert_eq!(light_greys, 3, "expected 15% lighter weathered grey shingles");
    assert_eq!(muted_browns, 5, "expected 25% muted weathered brown shingles");
    assert_eq!(warm_browns, 1, "expected 5% warm brown shingles");
}

#[test]
fn hip_band_party_ends_slope_down_without_overhang_and_wing_seams_stay_straight() {
    use crate::kinds::{ROOFING, material};

    let rise_m = 1.6f32;
    let hi_probe = 0.8 * rise_m; // 1.28 m above gutter: sheer vertical triangle hits ROOFING here; sloped hip is air.

    // 1. Mid-row house (`streets = FRONT`, `wing_seams = 0`): both party walls slope down, full rise inboard, zero overhang.
    let mut s_mid = data_site(HouseStyle::ModernFlat, [790, 1230], 1, 0b0001, HouseTrade::Garages, 0, 46, 32, 0, 6201, level_ground(10));
    s_mid.extras.roof_extra = 8 | (8 << 4); // HipBand + 1.6 m rise
    let h_mid = make(&s_mid);
    let [_, mid_roof, _] = CoarseShell::new(&s_mid).heights();
    assert_eq!(h_mid.kind_at((0.15, 1.30), mid_roof + hi_probe, 0.025), 0, "mid-row LEFT party wall must slope down (no vertical triangle)");
    assert_eq!(h_mid.kind_at((7.75, 1.30), mid_roof + hi_probe, 0.025), 0, "mid-row RIGHT party wall must slope down (no vertical triangle)");
    assert_eq!(material(h_mid.kind_at((3.95, 1.30), mid_roof + 1.55, 0.025)), ROOFING, "mid-row HipBand must still reach full rise inboard");
    assert_eq!(h_mid.kind_at((-0.15, 0.50), mid_roof + 0.05, 0.025), 0, "LEFT party wall must have zero overhang into neighbour lot");
    assert_eq!(h_mid.kind_at((8.05, 0.50), mid_roof + 0.05, 0.025), 0, "RIGHT party wall must have zero overhang into neighbour lot");

    // 2. Flush-left projecting half (`b0 = 0`, `wing_seams = 0`): hips cleanly down at party wall with zero overhang.
    let mut s_fl = s_mid.clone();
    s_fl.bays = vec![BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_SQUARE, at: 80, w: 160, out: 28 }];
    let h_fl = make(&s_fl);
    let [_, fl_roof, _] = CoarseShell::new(&s_fl).heights();
    assert_eq!(h_fl.kind_at((0.15, 0.40), fl_roof + hi_probe, 0.025), 0, "flush-left bay party end must slope down");
    assert_eq!(h_fl.kind_at((0.15, -0.35), fl_roof + 0.50, 0.025), 0, "flush-left projecting overhang party end must slope down");
    assert_eq!(h_fl.kind_at((-0.15, -0.35), fl_roof + 0.05, 0.025), 0, "flush-left bay must have zero overhang into left neighbour");
    assert_eq!(material(h_fl.kind_at((2.00, 0.80), fl_roof + 1.50, 0.025)), ROOFING, "flush-left bay must reach full rise inboard");

    // 3. Flush-right projecting half (`b1 = w`, `wing_seams = 0`): hips cleanly down at party wall with zero overhang.
    let mut s_fr = s_mid.clone();
    s_fr.bays = vec![BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_SQUARE, at: 236, w: 156, out: 28 }];
    let h_fr = make(&s_fr);
    let [_, fr_roof, _] = CoarseShell::new(&s_fr).heights();
    assert_eq!(h_fr.kind_at((7.75, 0.40), fr_roof + hi_probe, 0.025), 0, "flush-right bay party end must slope down");
    assert_eq!(h_fr.kind_at((8.05, -0.35), fr_roof + 0.05, 0.025), 0, "flush-right bay must have zero overhang into right neighbour");
    assert_eq!(material(h_fr.kind_at((5.80, 0.80), fr_roof + 1.50, 0.025)), ROOFING, "flush-right bay must reach full rise inboard");

    // 4. Wing seam on LEFT (`wing_seams = 1 << LEFT`): main band AND flush-left half stay straight at full rise along the seam,
    //    while the non-seam RIGHT party end still slopes cleanly down.
    let mut s_seam = s_fl.clone();
    s_seam.extras.wing_seams = 1 << record::LEFT;
    let h_seam = make(&s_seam);
    let [_, seam_roof, _] = CoarseShell::new(&s_seam).heights();
    assert_eq!(material(h_seam.kind_at((0.15, 1.30), seam_roof + 1.45, 0.025)), ROOFING, "LEFT wing seam must stay straight at full rise");
    assert_eq!(material(h_seam.kind_at((0.15, 0.40), seam_roof + 1.25, 0.025)), ROOFING, "flush-left half on LEFT wing seam must stay straight");
    assert_eq!(h_seam.kind_at((7.75, 1.30), seam_roof + hi_probe, 0.025), 0, "non-seam RIGHT party wall must still slope down");

    // 5. Corner side-street band (`streets = FRONT | LEFT`): open BACK party end slopes down, BACK wing seam stays straight.
    let mut s_corner_seam = data_site(HouseStyle::ModernFlat, [910, 2030], 1, 0b0011, HouseTrade::Garages, 0, 46, 32, 0, 6202, level_ground(10));
    s_corner_seam.extras.roof_extra = 8 | (7 << 4); // HipBand + 1.4 m rise
    s_corner_seam.extras.wing_seams = 1 << record::BACK;
    let h_cseam = make(&s_corner_seam);
    let [_, cs_roof, _] = CoarseShell::new(&s_corner_seam).heights();
    assert_eq!(material(h_cseam.kind_at((1.15, 20.15), cs_roof + 1.20, 0.05)), ROOFING, "corner side band on BACK wing seam must stay straight");
}

#[test]
fn hip_band_and_hipped_clamp_canted_bay_lattices_below_fascia_and_shingles() {
    // R068 (`b569aeaf`) archetype: corner StuccoApartment with canted bay on LEFT and HipBand roof.
    let mut s_r068 = data_site(HouseStyle::StuccoApartment, [770, 1809], 1, 0b0011, HouseTrade::Garages, 0, 47, 36, 38, 4061383951, level_ground(75));
    s_r068.extras.ground_pattern = record::GroundPattern::GarageStoop as u8;
    s_r068.extras.roof_extra = 8 | (8 << 4); // HipBand + 1.6 m rise
    s_r068.bays = vec![BaySpec { side: record::LEFT as u8, shape: record::BAY_SHAPE_CANTED, at: 608, w: 126, out: 34 }];
    let h_r068 = make(&s_r068);
    let [_, roof_m, _] = CoarseShell::new(&s_r068).heights();
    let roof_q = (roof_m * Q).round() as i16;
    assert!(h_r068.lattices.len() >= 2, "canted bay must still register angled cheek lattices below eave");
    for lat in &h_r068.lattices {
        assert!(
            lat.y[1] <= roof_q - 4,
            "HipBand must cap slanted bay lattice top below fascia/shingles (roof_q={roof_q}, got lat.y={:?})",
            lat.y
        );
    }

    // Full `Hipped` roof with a front canted bay also caps bay lattices below fascia/shingles.
    let mut s_hip = data_site(HouseStyle::StuccoApartment, [820, 1400], 1, 0b0001, HouseTrade::Garages, 0, 47, 34, 0, 6203, level_ground(20));
    s_hip.extras.roof_extra = 4 | (8 << 4); // Hipped + 1.6 m rise
    s_hip.bays = vec![BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_CANTED, at: 164, w: 132, out: 32 }];
    let h_hip = make(&s_hip);
    let [_, hip_roof_m, _] = CoarseShell::new(&s_hip).heights();
    let hip_roof_q = (hip_roof_m * Q).round() as i16;
    assert!(h_hip.lattices.len() >= 2, "Hipped canted bay must still register angled cheek lattices");
    for lat in &h_hip.lattices {
        assert!(
            lat.y[1] <= hip_roof_q - 4,
            "Hipped must cap slanted bay lattice top below fascia/shingles (roof_q={hip_roof_q}, got lat.y={:?})",
            lat.y
        );
    }

    // Control: flat/corniced canted bay keeps its bay-cornice lattice above `roof_q`.
    let mut s_flat = s_r068.clone();
    s_flat.extras.roof_extra = 0;
    let h_flat = make(&s_flat);
    let [_, flat_roof_m, _] = CoarseShell::new(&s_flat).heights();
    let flat_roof_q = (flat_roof_m * Q).round() as i16;
    assert!(
        h_flat.lattices.iter().any(|lat| lat.y[1] > flat_roof_q),
        "flat/corniced canted bay must retain lattice coverage over its bay cornice/parapet"
    );
}

#[test]
fn garage_stoop_door_and_rise_matches_python_roof_lidar_parity_matrix() {
    // Exact 13-case parity matrix mirrored in
    // `engine/bay/test_roof_lidar.py::RoofLidarTests::test_garage_stoop_door_and_rise_matches_rust_parity_matrix`:
    // (width_cm, hse_floors, eave_2dm, front_knots, bay_at_q_or_None, expected_door_q, expected_stoop_rise_q).
    let slope_up_right: [i16; 9] = [0, 8, 16, 24, 32, 40, 48, 56, 64];
    let slope_mid: [i16; 9] = [0, 5, 10, 15, 20, 25, 30, 35, 40];
    let cases: &[(u16, u8, u8, [i16; 9], Option<i16>, i16, i16)] = &[
        (780, 1, 31, [0; 9], None, 52, 32),
        (780, 1, 31, [10; 9], None, 52, 32),
        (780, 1, 31, [18; 9], None, 52, 24),
        (780, 1, 31, [28; 9], None, 52, 24),
        (780, 1, 31, [38; 9], None, 52, 16),
        (780, 1, 31, [48; 9], None, 52, 16),
        (780, 1, 31, [58; 9], None, 52, 0),
        (1000, 1, 31, slope_mid, None, 200, 24),
        (780, 1, 32, slope_up_right, Some(80), 260, 16),
        (780, 1, 32, slope_up_right, Some(232), 52, 32),
        (780, 1, 32, slope_up_right, Some(156), 52, 32),
        (800, 2, 46, [25; 9], None, 52, 32),
        (800, 2, 45, [25; 9], None, 52, 24),
    ];
    for &(w_cm, fl, e2, front_knots, bay_at_q, want_door, want_rise) in cases {
        let mut ground = level_ground(0);
        ground[0] = front_knots;
        let mut s = data_site(HouseStyle::StuccoApartment, [w_cm, 1400], fl, 0b0001, HouseTrade::Garages, 0, 46, e2, 0, 7201, ground);
        s.extras.ground_pattern = record::GroundPattern::GarageStoop as u8;
        if let Some(at_q) = bay_at_q {
            s.bays = vec![BaySpec { side: record::FRONT as u8, shape: record::BAY_SHAPE_SQUARE, at: at_q, w: 128, out: 28 }];
        }
        let ch = choices::HouseChoices::resolve(&s);
        let (door, stair) = common::layout_stair_for(&s, &ch, s.width, s.depth, false);
        let gp = common::plan_ground(&s, &ch, s.width, stair, door);
        assert_eq!(
            (door, gp.stoop_rise),
            (want_door, want_rise),
            "Rust/Python stoop drift for w_cm={w_cm} (w_q={}) fl={fl} e2={e2} knots0={} bay_at_q={bay_at_q:?}",
            s.width,
            front_knots[0]
        );
    }
}

#[test]
#[ignore]
fn r6_audit_pack_stoop_steps() {
    let path = std::env::var("R6_AUDIT_PACK").expect("set R6_AUDIT_PACK to an encoded .hse1 file");
    let raw = std::fs::read(&path).expect("read R6_AUDIT_PACK");
    let (mut sites, mut rest) = record::decode_prefix(&raw).expect("decode HSE1");
    while !rest.is_empty() {
        if let Some((extras, tail)) = record::decode_extras_prefix(rest) {
            for (s, ex) in sites.iter_mut().zip(extras) {
                s.extras = ex;
            }
            rest = tail;
        } else if let Some((bays, tail)) = record::decode_bays_prefix(rest) {
            for (hi, b) in bays {
                if let Some(s) = sites.get_mut(hi as usize) {
                    s.bays.push(b);
                }
            }
            rest = tail;
        } else {
            break;
        }
    }
    for (i, s) in sites.iter().enumerate() {
        let right = s.on_street(record::RIGHT) && !s.on_street(record::LEFT);
        let flipped = right.then(|| s.mirrored());
        let o = flipped.as_ref().unwrap_or(s);
        let ch = choices::HouseChoices::resolve(o);
        let (w, d) = (o.width, o.depth);
        let corner = o.on_street(record::LEFT);
        let (door, stair) = common::layout_stair_for(o, &ch, w, d, corner);
        let gp = common::plan_ground(o, &ch, w, stair, door);
        let avail_gh = i32::from(o.eave_2dm) * 8 - i32::from(o.floors) * i32::from(common::MIN_UPPER_Q) - i32::from(gp.street_y);
        println!("STOOP\t{i}\t{}\t{}\t{}\t{}\t{}\t{}\t{}", o.eave_2dm, o.extras.roof_extra, door, gp.street_y, avail_gh, gp.garage_stoop as u8, gp.stoop_rise);
    }
}

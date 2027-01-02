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
        Self::on_grid(h, site, [-30, -70], [260, 340], |x, z| world(h, x, z))
    }

    fn on_grid(h: &House, site: &Site, from: [i32; 2], n: [i32; 2], sample: impl Fn(i32, i32) -> (f32, f32)) -> Self {
        let mut solid = vec![[0u64; 5]; (n[0] * n[1]) as usize];
        for z in 0..n[1] {
            for x in 0..n[0] {
                let at = sample(x + from[0], z + from[1]);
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
        self.walked_within(from, |_, _, _| true)
    }

    fn walked_within(&self, from: [i32; 3], within: impl Fn(i32, i32, i32) -> bool) -> std::collections::HashSet<[i32; 3]> {
        let mut seen = std::collections::HashSet::from([from]);
        let mut next = VecDeque::from([from]);
        while let Some([x, y, z]) = next.pop_front() {
            for (i, j) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                let (x, z) = (x + i, z + j);
                let Some(to) = (y - 4..=y + 4).rev().find(|&t| self.held(x, t - 1, z) && !self.held(x, t, z)) else { continue };
                if within(x, to, z) && self.stands(x, to, z) && seen.insert([x, to, z]) {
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
        let place = Place { part: 0, turn: (12 - f.turn) & 7, flags: 0, at: [f.at[0], 0.0, f.at[2]].map(|v| (v * PLACED) as i32), way: 0, up: 1, rise: 1, fine_bits: 0, lo: [0; 3], hi: [0; 3] };
        let (la, lo) = place.local(&[], a, o);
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
                    let y = (f.at[1] * 0.25).floor() as i32 + y;
                    all += 1;
                    // (In the first cell behind it, or on a turned lot the next.)
                    held += i32::from([2.0, 5.0].iter().any(|&back| {
                        let [x, _, z] = cell(place.of([-(a as f32 + 0.5) * 4.0, 0.0, back]).map(|v| v / Q));
                        h.kind_at(world(&h, x, z), y as f32 * 0.1 + 0.05, 0.1) != 0
                    }));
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
/// The page lays clapboards on the paint a house names and on no other (`House::boards`). It laid them on all painted wood,
/// so that sills, casings, cornices and the posts of shops were as striped as the wall round them.
#[test]
fn a_house_tells_its_boards_from_its_trim() {
    use crate::kinds::{BRICK, WOOD};
    let mut clad = 0;
    for style in [HouseStyle::VictorianFlat, HouseStyle::Edwardian, HouseStyle::BrickCommercial, HouseStyle::StuccoApartment, HouseStyle::ModernFlat] {
        for seed in 1..9 {
            let mut site = between();
            (site.style, site.seed) = (style as u8, seed);
            let h = make(&site);
            // The paint of the wood a street sees: how much of it there is in each.
            let mut paint = [0u32; 256];
            let mut brick = 0;
            for a in 0..160 {
                for y in 0..260 {
                    let seen = (-60..12).map(|o| h.kind_at((a as f32 * 0.05 + 0.27 + h.origin[0], o as f32 * 0.025 + h.origin[1]), y as f32 * 0.05 + 0.02, 0.025)).find(|k| *k != 0);
                    match seen.map(|k| ((k & 15) as u8, common::material_colour(k))) {
                        Some((WOOD, c)) if c != 0 => paint[usize::from(c)] += 1,
                        Some((BRICK, _)) => brick += 1,
                        _ => {}
                    }
                }
            }
            if h.boards == fittings::NO_BOARDS { continue; }
            let own = paint[usize::from(h.boards)];
            assert!(own > 1000 && own > brick, "{style:?} {seed}: {own} of its boards' paint seen, {brick} of brick");
            assert!(paint.iter().sum::<u32>() > own, "{style:?} {seed}: no trim in another paint");
            clad += 1;
        }
    }
    assert!(clad >= 6, "{clad} houses in boards");
}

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
        for v in p.at { mix(&(v as i16).to_le_bytes()); }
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
    // (Told again for its windows in cells of 40 cm, which are one pane and have no curtains, for the rim of its courts, and for
    // the clear glass of its shops, and for bricks the page draws: #2580; broad curtain folds & cohesive sofa pillows: #3224.)
    assert_eq!(house_fingerprint(&make(&corner())), 0x312c_1c3c_e4af_905c, "Edwardian corner() output drifted");
    assert_eq!(house_fingerprint(&make(&corner().mirrored())), 0xa6db_edad_1b2b_031c, "Edwardian mirrored corner() output drifted");
    assert_eq!(house_fingerprint(&make(&between())), 0x350c_e189_95a6_6b61, "Edwardian between() output drifted");
}

/// One brick in ten was a run of 40 cm of the next tone, half as light: a wall of dark blots. The page draws its bricks, and
/// one a tuning asks for is of the next hue, as light as its own.
#[test]
fn a_brick_is_as_light_as_the_brick_beside_it() {
    use super::{common::material_colour, record::MAX_WALL_CI, tuning::{self, HouseTuning}};
    use crate::kinds::{kind, material, BRICK};
    let tone = |ci: u8| if ci < 16 { None } else { Some((ci - 16) % 10) };
    for own in 1..=MAX_WALL_CI {
        let mut house = House::default();
        common::clad_body(&mut house, kind(BRICK, own), true);
        assert!(house.skins.is_empty(), "{own}");
        tuning::set(HouseTuning { brick_wear_pct: 32.0, ..HouseTuning::DEFAULT });
        common::clad_body(&mut house, kind(BRICK, own), true);
        tuning::reset();
        assert_eq!(house.skins.len(), 1);
        for &to in &house.skins[0].to {
            let ci = material_colour(to);
            assert!((1..=MAX_WALL_CI).contains(&ci) && material(to) == BRICK, "{own}: {ci}");
            assert!(tone(ci) == tone(own) && (own >= 16 || ci.abs_diff(own) <= 1), "{own} has {ci} in it");
        }
    }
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

pub(crate) fn level_ground(cm: i16) -> [[i16; KNOTS]; 4] {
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

    // Unknown reserved style codes are cleanly rejected by `decode_prefix` / `decode`.
    let first = HouseStyle::Works as u8 + 1;
    for bad in [first, first + 1, 42, 255] {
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
fn all_four_new_styles_have_distinct_truthful_wall_materials_and_awnings_over_their_shops_only() {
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
            // A cloth belongs to a shop's window: it hangs over the pavement and clear of the heads there, and no lobby has one.
            let cloths = |h: &House| h.fittings.iter().filter(|f| f.sort == Sort::Awning).map(|f| f.at).collect::<Vec<_>>();
            for at in cloths(&h) {
                assert!(at[1] - 24.0 - 16.0 >= 88.0 && at[1] < 200.0, "{name} scheme={scheme}: a cloth {} over the pavement", at[1] - 16.0);
            }
            let lobby = make(&styled_site(style, [1000, 1800], 3, 0b1, HouseTrade::Lobby as u8, scheme, 2580 + u32::from(scheme), level_ground(40)));
            assert!(cloths(&lobby).is_empty(), "{name} scheme={scheme} has a cloth over its lobby");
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
                    let y = (f.at[1] * 0.25).floor() as i32 + y;
                    all += 1;
                    // (In the first cell behind it, or on a turned lot the next.)
                    held += i32::from([2.0, 5.0].iter().any(|&back| {
                        let [x, _, z] = cell(place.of([-(a as f32 + 0.5) * 4.0, 0.0, back]).map(|v| v / Q));
                        h.kind_at(world(&h, x, z), y as f32 * 0.1 + 0.05, 0.1) != 0
                    }));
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
pub(crate) fn data_site(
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

pub(crate) fn measured_gable_site(rise: u8) -> Site {
    let mut site = data_site(HouseStyle::ModernFlat, [860, 1780], 1, 1, HouseTrade::Garages, 0, 36, 31, 37, 48, level_ground(40));
    let mut row = [0; record::HOUSE_EXTRAS_BYTES];
    row[0] = RoofExtra::GablePeak as u8;
    row[11] = EntryStyle::RecessedAlcove as u8;
    row[14] = rise;
    site.extras = HouseExtras::read(&row).expect("measured gable");
    assert_eq!(site.extras.encode_bytes(), row);
    site
}

#[test]
fn measured_gable_checks_the_rise_and_excludes_a_private_stair() {
    for rise in [0, 10, 18, 30] {
        let mut bytes = measured_gable_site(rise).extras.encode_bytes();
        bytes[15] = 1;
        // A zero rise carries no measured plan. The loader checks the
        // style and shape separately, even for a traditional roof.
        assert_eq!(HouseExtras::read(&bytes).is_some(), rise == 0);
        bytes[15] = 32;
        assert!(HouseExtras::read(&bytes).is_none());
    }
    for (kind, rise) in [(0, 18), (2, 18), (1, 1), (1, 9), (1, 31), (1, 255)] {
        let mut bytes = [0; record::HOUSE_EXTRAS_BYTES];
        bytes[0] = kind;
        bytes[14] = rise;
        assert!(HouseExtras::read(&bytes).is_none());
    }
}

#[test]
fn measured_gable_follows_the_ridge_and_closes_both_ends() {
    for rise in [10, 18, 30] {
        let site = measured_gable_site(rise);
        let house = make(&site);
        let w = site.width;
        let deck = i16::from(site.eave_2dm) * 8;
        let peak = deck + 4 * i16::from(rise);
        let at = |x: i16, y: i16, z: i16| {
            let mid = |n: i16| (f32::from(n) + 0.5) / Q;
            house.kind_at((house.origin[0] + mid(x), house.origin[1] + mid(z)), mid(y), 0.025)
        };
        for z in [4, 120, site.depth - 100, site.depth - 4] {
            for x in (0..w).step_by(7) {
                let height = (deck..=peak + 8).rfind(|&y| at(x, y, z) != 0).expect("roof covering") + 1;
                let expected = deck + (peak - deck) * x.min(w - x) / (w / 2);
                assert!((height - expected).abs() <= 6, "rise {rise}, at {x},{z} got {height}, expected {expected}");
            }
            for x in [w / 3, w / 2, 2 * w / 3] {
                let end = z == 4 || z == site.depth - 4;
                assert_eq!(at(x, deck + 12, z) != 0, end, "open attic with closed ends at {x},{z}");
            }
        }
        // No top flight through the ceiling, even on the stair side of the hall.
        for z in (12..300).step_by(5) {
            for x in (12..w - 12).step_by(5) {
                assert_ne!(at(x, deck - 6, z), 0, "ceiling hole at {x},{z}");
            }
        }
    }
}

#[test]
fn measured_gable_survives_the_whole_cell_grid_at_a_distance() {
    let site = measured_gable_site(18);
    let house = make(&site);
    // Rotate a world grid over the front and back thirds, outside the court.
    // Check the ordinary columns, even where quarter cells are unavailable.
    let width = f32::from(site.width) / Q;
    for size in [0.2, 0.4, 0.8, 1.6] {
        for degrees in [0.0f32, 9.0] {
            let (sin, cos) = degrees.to_radians().sin_cos();
            let mut checked = 0;
            for i in -32..=32 {
                for j in -44..=44 {
                    let x = width * 0.5 + (i as f32 * cos - j as f32 * sin) * size;
                    let z = 9.0 + (i as f32 * sin + j as f32 * cos) * size;
                    if x <= 0.0 || x >= width || !((1.0..5.0).contains(&z) || (13.0..17.0).contains(&z)) {
                        continue;
                    }
                    let mut cells = [0; 64];
                    let at = (house.origin[0] + x, house.origin[1] + z);
                    house.column(at, size * 0.5, size, 0..64, &mut cells);
                    let height = (1 + cells.iter().rposition(|&k| k != 0).expect("house")) as f32 * size;
                    let expected = 6.2 + 1.8 * x.min(width - x) * 2.0 / width;
                    assert!((height - expected).abs() <= size * 0.5 + 0.11,
                        "{degrees} degrees, {size} m, x {x} z {z}, got {height}, expected {expected}");
                    checked += 1;
                }
            }
            assert!(checked > 10);
        }
    }
}

#[test]
fn measured_gable_covers_the_court_lining_and_keeps_the_projecting_trim() {
    use crate::kinds::{ROOFING, material};
    let mut site = measured_gable_site(18);
    site.depth = 768;
    let house = make(&site);
    for i in 6..80 {
        let x = house.origin[0] + (i as f32 + 0.5) * 0.1;
        // Cross the rear rim of the light court at several vertical offsets.
        for j in 0..4 {
            let mut cells = [0; 64];
            house.column((x, house.origin[1] + 11.1), 5.8 + j as f32 * 0.025, 0.1, 0..64, &mut cells);
            let top = cells.into_iter().rev().find(|&k| k != 0).expect("roof");
            assert_eq!(material(top), ROOFING, "exposed lining at {i}, phase {j}");
        }
        let rake = (x, house.origin[1] - 0.25);
        assert!(house.fine_within(rake, 0.05, [6.0, 8.1], 0.1), "unresolved rake at {i}");
    }
}

#[test]
fn measured_gable_shrinks_the_garage_only_as_far_as_the_eave_requires() {
    let mut ground = level_ground(40);
    ground[record::FRONT] = [0, 5, 10, 15, 20, 25, 30, 35, 40];
    for (eave, first) in [(29, 124), (31, 140), (33, 152), (35, 152)] {
        let mut site = data_site(HouseStyle::ModernFlat, [860, 1780], 1, 1, HouseTrade::Garages, 0, 36, eave, 37, 48, ground);
        site.extras = measured_gable_site(18).extras;
        let plan = modern_flat::test_plan(&site);
        assert_eq!(plan.first(), first, "eave {eave}");
        assert_eq!(plan.roof(), i16::from(eave) * 8);
        assert!(plan.first() - plan.lobby - fittings::SLAB >= 96);
        if eave >= 33 {
            site.extras.gable_rise_dm = 0;
            assert_eq!(plan.floors, modern_flat::test_plan(&site).floors);
        }
    }
}

#[test]
fn measured_gable_keeps_the_flat_accessible_and_the_court_open() {
    let mut site = measured_gable_site(18);
    site.depth = 768; // A 19.2 m lot has room for the court as well as the rear bedroom.
    let h = make(&site);
    let street = Cells::of(&h, &site).walked(cell([4.0, 0.4, -1.2]));
    assert!(street.iter().any(|p| p[1] >= 30 && p[2] >= 110), "did not reach the rear of the flat");
    assert!(street.iter().all(|p| p[1] < 60), "flight into an uninhabitable attic");
    assert!(dark_rooms(&h, &street).is_empty(), "room unreachable through stair hall");
    // Probe the same rays through the far roof fill and the near attic.
    // The court cut must leave the shaft open at every drawing level.
    for size in [0.025, 0.1, 0.2, 0.4, 0.8, 1.6] {
        let court = (5..81).filter(|&i| {
            let at = (h.origin[0] + i as f32 * 0.1, h.origin[1] + 9.8);
            (49..=81).all(|y| h.kind_at(at, y as f32 * 0.1, size) == 0)
        }).count();
        assert!(court >= 12, "no open light court at {size} m");
    }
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
                    let y = (f.at[1] * 0.25).floor() as i32 + y;
                    all += 1;
                    // (In the first cell behind it, or on a turned lot the next.)
                    held += i32::from([2.0, 5.0].iter().any(|&back| {
                        let [x, _, z] = cell(place.of([-(a as f32 + 0.5) * 4.0, 0.0, back]).map(|v| v / Q));
                        h.kind_at(world(&h, x, z), y as f32 * 0.1 + 0.05, 0.1) != 0
                    }));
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

fn deep_house_fingerprint(h: &House) -> u64 {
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
        yards: 0b1010,
        shop_bays: 3,
        ground_pattern: GroundPattern::GarageStoop as u8,
        side_ground: SideGround::Plain as u8,
        cladding: Cladding::Stucco as u8,
        bay_extra: BayExtra::Round as u8,
        ornament2: ORN2_RAILING | ORN2_FASCIA | ORN2_BLADE | ORN2_BALCONY,
        entry_style: EntryStyle::ArchedPortal as u8,
        base_ci: 12,
        win_extra: WindowExtra::Tripartite as u8,
        gable_rise_dm: 0,
        single_home: true,
        roof_light: 11,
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

    let mut bad_pad = encoded.clone();
    bad_pad[8 + HOUSE_EXTRAS_BYTES + 14] = 1;
    assert!(decode_extras_prefix(&bad_pad).is_none());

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
fn raised_stoop_meets_the_lobby_without_a_drop() {
    for (style, trade) in [
        (HouseStyle::StuccoApartment, HouseTrade::Garages),
        (HouseStyle::VictorianFlat, HouseTrade::Stoop),
    ] {
        let mut ground = level_ground(40);
        ground[record::FRONT] = [0, 10, 20, 30, 40, 50, 60, 70, 80];
        let mut site = data_site(style, [900, 1600], 2, 1, trade, 0, 36, 0, 0, 77, ground);
        if trade == HouseTrade::Garages {
            site.extras.ground_pattern = GroundPattern::GarageStoop as u8;
        }
        let h = make(&site);
        // The centre door stands on 40 cm of grade. Check the approach and four
        // treads, then shift the collision grid in quarter-cell increments inside.
        for u in -2..=2 {
            let approach = [(-48, 0), (-36, 2), (-28, 4), (-16, 6), (-8, 8)];
            for (o, feet) in approach.into_iter().chain((0..24).map(|o| (o, 8))) {
                let at = (h.origin[0] + 4.5 + u as f32 * 0.1, h.origin[1] + (o as f32 + 0.5) / Q);
                let mut col = [0; 64];
                h.column(at, 0.45, 0.1, 0..feet + 18, &mut col);
                let top = col[..feet + 18].iter().rposition(|&k| k != 0).map_or(0, |i| i + 1);
                assert_eq!(top, feet, "{style:?} at u={u} cells, depth={o} quarter cells");
            }
        }
    }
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
        slice.iter().any(|s| pl.at[2] + i32::from(s.lo[2]) <= -30 && pl.at[1] <= 4)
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

    let mut s_sa = data_site(HouseStyle::StuccoApartment, [900, 1050], 2, 0b0001, HouseTrade::Lobby, 0, 36, 54, 0, 12, level_ground(0));
    s_sa.extras.cladding = Cladding::Clapboard as u8;
    let h_sa_wood = make(&s_sa);
    assert!(h_sa_wood.solids.iter().any(|s| material(s.kind) == WOOD), "Cladding::Clapboard on StuccoApartment must emit WOOD wall");
    s_sa.extras.cladding = Cladding::Brick as u8;
    let h_sa_brick = make(&s_sa);
    assert!(h_sa_brick.solids.iter().any(|s| material(s.kind) == BRICK), "Cladding::Brick on StuccoApartment must emit BRICK wall");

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
    // (A shop has a band of its own whether it is asked for or not: `dress.rs`.)
    let mut s_sock = data_site(HouseStyle::StuccoApartment, [1000, 1050], 2, 0b0001, HouseTrade::Garages, 0, 36, 54, 0, 41, level_ground(0));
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

/// Sample the finished ground wall and the room 40 cm in, in quarter cells.
fn lobby_side_glass(h: &House, right: bool, o: i16) -> Option<crate::tree::Kind> {
    use crate::kinds::{GLASS, material};
    let at = |x: f32| if right { f32::from(h.lot[0]) - x } else { x };
    (28..116).step_by(4).find_map(|y| {
        let sample = |x| h.kind_at((at(x) / Q, (f32::from(o) + 0.5) / Q), (y as f32 + 0.5) / Q, 0.025);
        (material(sample(5.5)) == GLASS).then(|| sample(16.5))
    })
}

#[test]
fn lobby_side_windows_clear_the_painted_elevator_and_partition() {
    use crate::kinds::{CONCRETE, material};
    for (depth, back) in [(1600, 320), (1400, 280)] {
        let mut lot = data_site(HouseStyle::StuccoApartment, [1400, depth], 2, 3, HouseTrade::Lobby, 0, 36, 0, 0, 81, level_ground(0));
        lot.extras.side_ground = SideGround::Windows as u8;
        for (site, right) in [(lot.clone(), false), (lot.mirrored(), true)] {
            let h = make(&site);
            let x = if right { 14.0 - 0.4125 } else { 0.4125 };
            let glass = |o| lobby_side_glass(&h, right, o);
            // Check the solid shaft itself, independently of the window planner.
            for o in back - 64..back - 4 {
                assert_eq!(material(h.kind_at((x, (f32::from(o) + 0.5) / Q), 1.6, 0.025)), CONCRETE);
                assert_eq!(glass(o), None, "shaft at {o} on depth {depth}, right={right}");
            }
            assert!((back..back + fittings::PARTITION).all(|o| glass(o).is_none()), "partition");
            assert!((40..back - 70).any(|o| glass(o) == Some(0)), "reception");
            assert!((back + fittings::PARTITION..site.depth - 12).any(|o| glass(o) == Some(0)), "rear office");
        }
    }
}

#[test]
fn lobby_side_windows_only_light_the_vestibule_on_a_stair_flank() {
    let mut lot = data_site(HouseStyle::ModernFlat, [760, 1100], 2, 3, HouseTrade::Lobby, 0, 36, 0, 0, 81, level_ground(0));
    lot.extras.side_ground = SideGround::Windows as u8;
    let h = make(&lot);
    assert!((60..lot.depth).all(|o| lobby_side_glass(&h, false, o).is_none()));
    assert!((20..54).any(|o| lobby_side_glass(&h, false, o) == Some(0)));
    lot.extras.wing_seams = 1 << record::LEFT;
    let h = make(&lot);
    assert!((20..54).all(|o| lobby_side_glass(&h, false, o).is_none()));
}

#[test]
fn lobby_side_windows_on_a_deep_single_storey_reach_both_office_walls() {
    let mut lot = data_site(HouseStyle::Edwardian, [1400, 6100], 0, 7, HouseTrade::Lobby, 0, 36, 0, 0, 81, level_ground(0));
    lot.extras.side_ground = SideGround::Windows as u8;
    let h = make(&lot);
    for right in [false, true] {
        let glass = |o| lobby_side_glass(&h, right, o);
        assert!((40..340).any(|o| glass(o) == Some(0)));
        assert!((340..345).all(|o| glass(o).is_none()));
        assert!((2100..2400).any(|o| glass(o) == Some(0)));
    }
}

#[test]
fn lobby_side_windows_leave_the_waiting_room_and_office_fittings_on_solid_wall() {
    let mut lot = data_site(HouseStyle::StuccoApartment, [1400, 1400], 2, 7, HouseTrade::Lobby, 0, 36, 0, 0, 81, level_ground(0));
    lot.extras.side_ground = SideGround::Windows as u8;
    let h = make(&lot);
    // The right waiting room has a print over the sofa. Both offices have a bookcase.
    assert!((130..170).all(|o| lobby_side_glass(&h, true, o).is_none()));
    for right in [false, true] {
        let glass = |o| lobby_side_glass(&h, right, o);
        assert!((396..440).all(|o| glass(o).is_none()));
        assert!((40..280).any(|o| glass(o) == Some(0)));
        assert!((285..396).any(|o| glass(o) == Some(0)));
        assert!((440..552).any(|o| glass(o) == Some(0)));
    }
}

#[test]
fn lobby_side_windows_use_the_clear_end_of_a_room_on_a_slope() {
    for (right, depth, grade) in [
        (false, 800, [0, 0, 20, 60, 140, 180, 200, 240, 280]),
        (true, 1100, [0, 0, 70, 160, 200, 240, 280, 320, 360]),
    ] {
        let mut ground = level_ground(0);
        ground[if right { record::RIGHT } else { record::LEFT }] = grade;
        let mut lot = data_site(HouseStyle::StuccoApartment, [1400, depth], 2, 7, HouseTrade::Lobby, 0, 36, 43, 0, 81, ground);
        lot.extras.side_ground = SideGround::Windows as u8;
        let h = make(&lot);
        // The middle of reception is too high outside. Across the hall
        // only the short run between the bookcase and the print fits.
        assert!((40..110).any(|o| lobby_side_glass(&h, right, o) == Some(0)), "right={right}");
        assert!((160..lot.depth).all(|o| lobby_side_glass(&h, right, o).is_none()));
    }
}

#[test]
fn lobby_side_windows_keep_a_view_over_reception_at_minimum_height() {
    let mut lot = data_site(HouseStyle::BrickCommercial, [1400, 1600], 2, 7, HouseTrade::Lobby, 0, 36, 43, 0, 81, level_ground(0));
    lot.extras.side_ground = SideGround::Windows as u8;
    lot.extras.wing_seams = 1 << record::RIGHT;
    let h = make(&lot);
    // The 128 q storey still fits a lower sash above the 53 q desk lamp.
    assert!((40..250).any(|o| {
        let at = |x| h.kind_at((x, o as f32 / Q), 1.55, 0.025);
        crate::kinds::material(at(0.1375)) == crate::kinds::GLASS && at(0.4125) == 0
    }));
    assert!((20..lot.depth).all(|o| lobby_side_glass(&h, true, o).is_none()));
}

fn side_panels(h: &House) -> Vec<(i16, i16, i16)> {
    h.places.iter().filter_map(|p| {
        if !matches!(p.turn & 7, 2 | 6) {
            return None;
        }
        let part = h.parts[usize::from(p.part)];
        let cut = h.solids[part.first as usize..(part.first + part.count) as usize].get(1)?;
        (cut.kind == 0 && cut.lo[1] == 0 && matches!(cut.lo[2], -3 | -2) && cut.hi[2] == fittings::WALL + 1
            && cut.hi[0] >= 44 && cut.hi[1] >= 72).then_some(((p.at[2] / 8) as i16, (p.at[1] / 8) as i16, cut.hi[0]))
    }).collect()
}

#[test]
fn requested_side_garage_needs_a_parking_room_on_that_wall() {
    use crate::kinds::{GLASS, material};
    for trade in [HouseTrade::Stoop, HouseTrade::Grocery, HouseTrade::Cafe, HouseTrade::Lobby] {
        let mut lot = data_site(HouseStyle::StuccoApartment, [1400, 1400], 2, 3, trade, 0, 36, 0, 0, 81, level_ground(0));
        lot.extras.side_ground = SideGround::Garages as u8;
        for (site, x) in [(lot.clone(), 0.125), (lot.mirrored(), 13.875)] {
            let h = make(&site);
            assert!(side_panels(&h).is_empty(), "{trade:?}");
            let glass = |o: i16| (36..120).any(|y| material(h.kind_at((x, f32::from(o) / Q), y as f32 / Q, 0.025)) == GLASS);
            assert!((24..272).any(glass), "missing side daylight for {trade:?}");
            if trade == HouseTrade::Stoop {
                assert!(!(280..285).any(glass), "partition");
                assert!((300..540).any(glass), "rear room");
                let mut fresh = site;
                fresh.extras.side_ground = SideGround::Windows as u8;
                assert_eq!(deep_house_fingerprint(&h), deep_house_fingerprint(&make(&fresh)));
            }
        }
    }
    // The garage is across the stair, not against the street wall.
    let mut lot = data_site(HouseStyle::ModernFlat, [1080, 900], 2, 3, HouseTrade::Garages, 0, 36, 0, 0, 81, level_ground(0));
    lot.extras.side_ground = SideGround::Garages as u8;
    assert!(side_panels(&make(&lot)).is_empty());
}

#[test]
fn requested_side_garage_checks_the_exposed_wall_even_on_a_split_wing() {
    let mut lot = data_site(HouseStyle::StuccoApartment, [1450, 800], 2, 3, HouseTrade::Garages, 0, 36, 0, 0, 91, level_ground(40));
    lot.extras.side_ground = SideGround::Garages as u8;
    lot.extras.wing_seams = 1 << record::FRONT;
    for mut site in [lot.clone(), lot.mirrored()] {
        let h = make(&site);
        let [(mid, 16, radius)] = side_panels(&h)[..] else { panic!("expected a level return") };
        let left = site.on_street(record::LEFT);
        for a in 8..196 {
            let x = if left { a as f32 + 0.5 } else { (site.width - a) as f32 - 0.5 };
            for o in mid - 40..mid + 40 {
                let at = (x / Q, (f32::from(o) + 0.5) / Q);
                assert_ne!(h.kind_at(at, 0.38, 0.025), 0);
                assert!((0..18).all(|y| h.kind_at(at, 0.45 + y as f32 * 0.1, 0.025) == 0));
            }
        }
        assert!(mid - radius >= 112);
        site.extras.wing_seams |= 1 << if left { record::LEFT } else { record::RIGHT };
        assert!(side_panels(&make(&site)).is_empty());
    }
    lot.width = 400; // Less than 4.7 m to the hall.
    assert!(side_panels(&make(&lot)).is_empty());
}

#[test]
fn opening_grade_finds_the_crest_and_dip_between_the_jambs() {
    let lot = site([1200, 1360], [0b11, record::GARAGES],
        [[100, 100, 100, 120, 80, 100, 100, 100, 100]; 4]);
    // Front and back knots are 60 q apart, the sides 68 q. Neither
    // extreme is a jamb or one of the eight regular subdivisions.
    for side in [record::FRONT, record::BACK, record::LEFT, record::RIGHT] {
        assert_eq!(lot.opening_grade(side, 216, 65), [32.0, 48.0]);
        let [low, high] = lot.ground_between(side, 151.0, 281.0);
        assert!(low > 32.0 && high < 48.0);
        // Only the ascending part of the next segment touches this window.
        assert_eq!(lot.opening_grade(side, 160, 10), [lot.ground(side, 150.0), lot.ground(side, 170.0)]);
    }
}

#[test]
fn requested_side_garage_on_one_floor_respects_the_store_and_grade() {
    // At depth 544 the grade knot lies between the regular samples.
    for (rise, expected) in [(0, 1), (10, 1), (11, 0), (-11, 0)] {
        let mut grade = level_ground(100);
        grade[record::LEFT][4] += rise;
        let mut lot = data_site(HouseStyle::StuccoApartment, [1200, 1360], 0, 3, HouseTrade::Garages, 0, 36, 0, 0, 91, grade);
        lot.extras.side_ground = SideGround::Garages as u8;
        let cuts = side_panels(&make(&lot));
        assert_eq!(cuts.len(), expected);
        for (mid, floor, radius) in cuts {
            assert_eq!(floor, 40);
            assert!(mid + radius <= common::garage_partition(lot.depth).unwrap() - 36);
        }
    }
}

#[test]
fn requested_side_garage_moves_both_returns_ahead_of_the_store() {
    let mut site = data_site(HouseStyle::ModernFlat, [1400, 2000], 0, 7, HouseTrade::Garages, 0, 36, 0, 0, 81, level_ground(0));
    site.extras.side_ground = SideGround::Garages as u8;
    for depth in [450, 800] {
        site.depth = depth;
        let cuts = side_panels(&make(&site));
        assert_eq!(cuts.len(), 2);
        for (mid, _, r) in cuts {
            assert!(mid - r >= 112 && mid + r <= common::garage_partition(depth).unwrap() - 36);
        }
    }
    site.depth = 248;
    site.extras.entry_style = EntryStyle::Standard as u8;
    let h = make(&site);
    // The side leaf must clear the front door's full inward swing.
    let entry = h.places.iter().find(|p| {
        if p.turn != 6 || p.at[0] != 0 { return false; }
        let part = h.parts[usize::from(p.part)];
        let cut = h.solids[part.first as usize];
        cut.kind == 0 && cut.lo == [-24, 0, -6] && cut.hi == [24, 98, 9]
    }).expect("walk-in return");
    assert!(entry.at[2] / 8 - 24 >= 46);
}

#[test]
fn requested_side_garage_lights_the_entry_before_the_stairs() {
    use crate::kinds::{GLASS, material};
    for trade in [HouseTrade::Stoop, HouseTrade::Garages] {
        let mut lot = data_site(HouseStyle::VictorianFlat, [760, 1100], 2, 3, trade, 0, 36, 0, 0, 81, level_ground(0));
        lot.extras.side_ground = SideGround::Garages as u8;
        let h = make(&lot);
        assert!(side_panels(&h).is_empty());
        let daylight = |h: &House| (20..54).any(|o| (60..100).any(|y| {
            let at = |x| h.kind_at((x, o as f32 / Q), y as f32 / Q, 0.025);
            material(at(0.1375)) == GLASS && at(0.3) == 0
        }));
        assert!(daylight(&h));
        lot.extras.wing_seams = 1 << record::LEFT;
        assert!(!daylight(&make(&lot)));
    }
}

#[test]
fn requested_side_garage_keeps_the_sash_and_clears_wall_art() {
    let mut site = data_site(HouseStyle::VictorianFlat, [1400, 1000], 2, 3, HouseTrade::Stoop, 0, 36, 0, 0, 81, level_ground(0));
    site.extras.side_ground = SideGround::Garages as u8;
    let h = make(&site);
    assert!(h.places.iter().any(|p| {
        let cut = h.solids[h.parts[usize::from(p.part)].first as usize];
        p.turn == 6 && p.at[0] == 0 && p.at[1] / 8 < 120 && cut.kind == 0 && cut.lo == [-17, 0, -6]
    }), "parlor sash");
    site.floors = 0;
    site.trade = HouseTrade::Cafe.as_u8();
    let h = make(&site);
    assert!(h.places.iter().any(|p| {
        let cut = h.solids[h.parts[usize::from(p.part)].first as usize];
        p.turn == 6 && p.at[0] == 0 && p.at[1] / 8 >= 74 && cut.kind == 0 && cut.hi[2] == 9
    }), "daylight above the print");
}

#[test]
fn shallow_side_garage_keeps_the_corner_clear_until_a_door_fits() {
    let mut site = Site::level([0, 0], 0, 0);
    site.style = HouseStyle::StuccoApartment.as_u8();
    site.trade = HouseTrade::Garages.as_u8();
    site.extras.side_ground = SideGround::Garages as u8;
    // Reserve 112 at the corner and 28 at the back. The first door needs another 120.
    // A store can shift the bay forward. Only one of two requests fits.
    for (depth, expected) in [(160, 0), (231, 0), (232, 0), (259, 0), (260, 1), (520, 1), (521, 1)] {
        site.depth = depth;
        let h = make(&site);
        assert_eq!(h.lot, [site.width, depth]);
        assert_eq!(side_panels(&h).len(), expected, "depth {depth}");
    }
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

    // 3. Richer roof forms (`Pediment`, `Mansard`, `TileEave`, `ShapedParapet`) are marked drawn, distinct, and walkable.
    for extra in [RoofExtra::Pediment, RoofExtra::Mansard, RoofExtra::TileEave, RoofExtra::ShapedParapet] {
        assert!(extra.is_drawn(), "{extra:?} must report is_drawn() == true");
    }
    assert!(!RoofExtra::Hipped.is_drawn() && !RoofExtra::PagodaEave.is_drawn());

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

    // 2. Recessed hillside apron cap: caps protruding raw DEM terrain strictly inside street aprons (`o < 0`),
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

#[path = "shop_tests.rs"]
mod shops;

#[test]
fn recessed_apartment_entry_lights_the_stair_between_garages() {
    use crate::kinds::{GLASS, material};

    let mut ground = level_ground(200);
    ground[record::FRONT] = [0, 40, 80, 120, 160, 200, 240, 280, 320];
    let mut site = data_site(HouseStyle::StuccoApartment, [2200, 1600], 3, 3, HouseTrade::Garages, 0, 36, 0, 0, 81, ground);
    site.extras.entry_style = EntryStyle::RecessedAlcove as u8;
    for (lot, door, sign) in [(site.clone(), 13.75, 1.0), (site.mirrored(), 8.25, -1.0)] {
        let h = make(&lot);
        let at = |x: f32, y: f32, z: i32| material(h.kind_at((door + sign * x, (z as f32 + 0.5) / Q), 2.0 + y, 0.025));
        // The wide jambs stand outside the original threshold. Their bases
        // must not put a new obstruction on the sloping public sidewalk.
        for x in [-1.075, 1.075] {
            for y in [0.1, 0.6, 1.8] {
                assert!((-8..0).all(|z| at(x, y, z) == 0), "jamb over the walk at {x}, {y}");
                assert_ne!(at(x, y, 1), 0, "missing jamb at {x}, {y}");
            }
        }
        // Sight lines from the street through both sidelights into the same open hall.
        for x in [-0.75, 0.75] {
            assert!((0..16).all(|z| at(x, 0.5, z) != 0), "open gap below recessed glazing");
            for y in [1.2, 1.6, 1.9] {
                let pane: Vec<_> = (-10..56).filter(|&z| at(x, y, z) != 0).collect();
                assert!(!pane.is_empty() && pane.iter().all(|&z| (12..16).contains(&z) && at(x, y, z) == GLASS), "blocked sidelight at {x}, {y}: {pane:?}");
            }
        }
        // A clear 80 cm path under the transom, with the first flight just beyond.
        for x in -4..=4 {
            for y in 1..=20 {
                assert!((-6..56).all(|z| at(x as f32 * 0.1, y as f32 * 0.1, z) == 0));
            }
        }
        assert!((0..32).any(|z| at(0.0, 2.4, z) == GLASS));
        assert!((100..120).any(|z| at(-0.5, 0.1, z) != 0));
        // Even 2.2 m spans more than 20 cm of rise on this slope.
        assert!(sectional_fronts(&h).is_empty());
        assert!((20..70).any(|i| at(i as f32 * 0.1, 2.0, 4) == GLASS), "daylight in the single workroom");
        assert!((-100..-40).any(|i| at(i as f32 * 0.1, 0.4, 4) == GLASS), "daylight in the uphill street's wide workroom");
    }
}

#[test]
fn recessed_apartment_entry_keeps_the_narrow_portal_when_space_is_reserved() {
    use crate::kinds::{GLASS, material};

    let apartment = |ground| {
        let mut site = data_site(HouseStyle::StuccoApartment, [1600, 1600], 3, 1, HouseTrade::Garages, 0, 36, 0, 0, 81, ground);
        site.extras.entry_style = EntryStyle::RecessedAlcove as u8;
        site
    };
    let site = apartment(level_ground(0));
    let mut low = site.clone();
    low.eave_2dm = 57; // 3.3 m ground storey, including the slab and belt
    let mut planter = site.clone();
    planter.extras.ornament2 = record::ORN2_PLANT;
    let mut ground = level_ground(0);
    ground[record::FRONT] = [0, 0, 0, 0, 0, 160, 160, 160, 160];
    let steep = apartment(ground);
    let mut seam = site.clone();
    seam.extras.wing_seams = 1 << record::FRONT;
    let mut fascia = site;
    fascia.extras.ornament2 = record::ORN2_FASCIA;
    for lot in [low, planter, steep, seam, fascia] {
        let h = make(&lot);
        assert_ne!(h.kind_at((8.75, 0.1), 1.5, 0.025), 0, "wall beside the old opening");
        assert_eq!(material(h.kind_at((8.0, 0.7), 2.4, 0.025)), GLASS, "original recessed transom");
    }
}

#[test]
fn garage_side_access_follows_rooms_and_grade() {
    use crate::kinds::{GLASS, WOOD, material};
    use record::SideGround;

    // A double garage, then a partition at 8.25 m and a store. Reverse the
    // slope to put the level approach beside the store instead of the car.
    for (grade, range) in [
        ([250, 220, 190, 160, 130, 100, 70, 40, 10], 20..70),
        ([20, 50, 80, 110, 140, 170, 200, 230, 260], 95..145),
        ([0; KNOTS], 0..0),
    ] {
        let mut ground = level_ground(200);
        ground[record::LEFT] = grade;
        let mut s = data_site(HouseStyle::StuccoApartment, [2200, 1600], 3, 3, HouseTrade::Garages, 0, 36, 0, 0, 81, ground);
        s.extras.side_ground = SideGround::Garages as u8;
        for (lot, x, sign) in [(s.clone(), 0.0, 1.0), (s.mirrored(), 22.0, -1.0)] {
            let h = make(&lot);
            let at = |a: f32, o: i32, y: f32| h.kind_at((x + sign * a, o as f32 * 0.1), y, 0.025);
            let clear = |o| (0..14).all(|i| (1..18).all(|j| at(0.05 + i as f32 * 0.1, o, 2.05 + j as f32 * 0.1) == 0));
            let entry: Vec<_> = (5..155).filter(|&o| clear(o)).collect();
            if range.is_empty() {
                assert!(entry.is_empty(), "no door above a two-metre drop");
            } else {
                assert!((8..=12).contains(&entry.len()) && entry.iter().all(|o| range.contains(o)), "door at {entry:?}, expected {range:?}");
                let o = entry[entry.len() / 2];
                assert!((s.ground(record::LEFT, o as f32 * 4.0) - 80.0).abs() <= 8.0);
                assert!((0..14).all(|i| at(0.05 + i as f32 * 0.1, o, 1.95) != 0));
            }
            for room in [5..78, 88..155] {
                let panes = room.filter(|&o| material(at(0.125, o, 3.45)) == GLASS && at(0.3, o, 3.45) == 0).count();
                assert!(panes >= 6, "missing clear side glazing, got {panes} samples");
            }
            assert_ne!(at(0.3, 83, 3.0), 0, "storage partition");
            assert!((5..155).all(|o| material(at(0.09, o, 1.4)) != WOOD), "vehicle door below slab");
            for a in [3.3, 9.6] {
                assert_eq!(material(h.kind_at((x + sign * a, 0.125), 2.6, 0.025)), WOOD, "front parking bay");
            }
        }
    }
}

#[test]
fn garage_side_access_preserves_vehicle_bays_and_seams() {
    use crate::kinds::{WOOD, material};
    use record::SideGround;

    // Room for a rear side bay, no storage partition. Keep its sectional door.
    let mut lot = data_site(HouseStyle::StuccoApartment, [2200, 800], 2, 3, HouseTrade::Garages, 0, 36, 0, 0, 91, level_ground(0));
    lot.extras.side_ground = SideGround::Garages as u8;
    assert_eq!(material(make(&lot).kind_at((0.125, 5.05), 0.6, 0.025)), WOOD);

    // A short return with no room for a vehicle still has a pedestrian approach.
    lot.depth = 248;
    let open = |h: &House| (5..57).any(|o| (0..12).all(|a| h.kind_at((a as f32 * 0.1 + 0.05, o as f32 * 0.1), 1.0, 0.025) == 0));
    assert!(open(&make(&lot)));
    lot.extras.wing_seams = 1 << record::LEFT;
    assert!(!open(&make(&lot)));
}

#[test]
fn garage_side_bays_require_parking_space_at_street_height() {
    use crate::kinds::{GLASS, WOOD, material};
    use record::SideGround;

    // The first requested vehicle door faces parking, the second faces storage.
    // Test both a close pair of front bays and a pair with wide side clearance.
    for width in [1700, 2200] {
        let mut lot = data_site(HouseStyle::StuccoApartment, [width, 1350], 2, 3, HouseTrade::Garages, 0, 36, 0, 0, 91, level_ground(0));
        lot.extras.side_ground = SideGround::Garages as u8;
        let h = make(&lot);
        let at = |o, y| material(h.kind_at((0.125, o), y, 0.025));
        assert_eq!(at(6.0, 0.6), WOOD, "keep the side parking bay");
        assert!((85..130).all(|o| at(o as f32 * 0.1, 0.6) != WOOD), "no vehicle door into storage");
        assert!((85..130).any(|o| at(o as f32 * 0.1, 1.3) == GLASS));
        assert!((0..40).all(|i| h.kind_at((0.25 + i as f32 * 0.1, 5.3), 1.0, 0.025) == 0), "no rack in the bay");

        let mut ground = level_ground(200);
        ground[record::LEFT] = [200, 160, 120, 80, 40, 0, 0, 0, 0];
        let mut steep = data_site(HouseStyle::StuccoApartment, [width, 800], 2, 3, HouseTrade::Garages, 0, 36, 0, 0, 91, ground);
        steep.extras.side_ground = SideGround::Garages as u8;
        let h = make(&steep);
        assert_ne!(material(h.kind_at((0.125, 5.05), 0.6, 0.025)), WOOD, "no vehicle door two metres below parking");
    }
}

#[test]
fn shallow_side_garage_reserves_the_corner_even_without_a_bay() {
    for depth in 160..=259 {
        let (start, mut bays) = common::side_bays(depth, 116);
        assert_eq!(start, 112, "depth {depth}");
        assert_eq!(bays.next(), None, "depth {depth}");
    }
    let (start, bays) = common::side_bays(260, 116);
    assert_eq!(start, 112);
    assert_eq!(bays.collect::<Vec<_>>(), [(172, 88)]);
}

#[test]
fn recessed_doors_clear_the_first_tread() {
    use record::{EntryStyle, HouseTrade};
    // A short hall starts its stair 1.5 m inside the front. The other corner
    // puts both the flight and its entrance on the opposite hand.
    let mut blocked = Vec::new();
    for entry in [EntryStyle::RecessedAlcove, EntryStyle::ModernSide] {
        for (streets, hand) in [(0b011, 1.0), (0b101, -1.0)] {
            for trade in [HouseTrade::Garages, HouseTrade::Lobby, HouseTrade::Grocery] {
                let mut site = data_site(HouseStyle::ModernFlat, [1350, 850], 1, streets, trade, 0, 0, 32, 0, 17, level_ground(40));
                site.extras.entry_style = entry as u8;
                let h = make(&site);
                // Quarter cells relative to the door centre and the level pavement.
                let door = if hand > 0.0 { 5.0 } else { 8.5 };
                let at = |u: i32, o: i32, y: i32| {
                    let mid = |q: i32| (q as f32 + 0.5) / Q;
                    h.kind_at((h.origin[0] + door + hand * mid(u), h.origin[1] + mid(o)), 0.4 + mid(y), 0.025)
                };
                if entry == EntryStyle::RecessedAlcove {
                    // The open leaf's glazing must not cut through either jamb.
                    for u in [-22, 21] {
                        for o in 24..32 {
                            let jamb = at(u, o, 44);
                            assert!(jamb != 0 && crate::kinds::material(jamb) != crate::kinds::GLASS, "hollow or glazed jamb at {u},{o}");
                        }
                    }
                }
                assert_ne!(at(-15, 62, 2), 0, "missing first tread");
                assert_eq!(at(-15, 55, 2), 0, "expected level approach");
                // Half a metre clear over the approach and tread, and room to turn
                // into the opposite foyer doorway centred at 74 q.
                let clear = |u: i32, o: i32| (28..68).all(|y| at(u, o, y) == 0);
                if !(-30..-10).all(|u| (44..69).all(|o| clear(u, o))) {
                    blocked.push((entry, hand, trade, "stair"));
                } else if !(10..30).all(|u| (66..82).all(|o| clear(u, o))) {
                    blocked.push((entry, hand, trade, "foyer"));
                } else {
                    let length = match (entry, trade) {
                        (EntryStyle::RecessedAlcove, HouseTrade::Lobby) => 42,
                        (EntryStyle::RecessedAlcove, HouseTrade::Garages) => {
                            for edge in [-24..-16, 16..24] {
                                assert!(edge.into_iter().any(|u| (24..43).all(|o| at(u, o, 8) != 0)), "missing paired leaf");
                            }
                            continue;
                        }
                        (EntryStyle::RecessedAlcove, _) => 38,
                        (_, HouseTrade::Lobby) => 44,
                        (_, HouseTrade::Garages) => 42,
                        _ => 40,
                    };
                    assert!((16..25).any(|u| (20..20 + length).all(|o| at(u, o, 8) != 0)), "{entry:?} missing leaf");
                }
            }
        }
    }
    assert!(blocked.is_empty(), "{blocked:?}");
}

#[test]
fn compact_stair_reaches_the_foyer_flats_and_roof() {
    use record::HouseTrade;
    // Independent heights in decimetres, including two partial first risers on a grade.
    // The deeper control keeps the ordinary straight stair.
    let mut grade = level_ground(50);
    grade[0][..3].fill(60);
    for (depth, eave, ground, heights, turn) in [
        (780, 72, level_ground(40), [4, 60, 102, 144], 14),
        (775, 71, level_ground(40), [4, 58, 100, 142], 14),
        (825, 71, grade, [5, 58, 100, 142], 14),
        (775, 73, grade, [5, 62, 104, 146], 16),
        (1800, 0, level_ground(40), [4, 42, 72, 102], 0),
    ] {
        let site = data_site(HouseStyle::StuccoApartment, [1600, depth], 2, 1, HouseTrade::Lobby, 0, 0, eave, 0, 6002, ground);
        let h = make(&site);
        let cells = Cells::of(&h, &site);
        let walked = cells.walked_within(cell([8.0, heights[0] as f32 * 0.1, -1.2]), |x, _, z| {
            let (u, v) = world(&h, x, z);
            let (a, o) = h.at(u, v);
            o >= -60.0 && o < f32::from(site.depth) && (o > 8.0 || (a - 320.0).abs() < 20.0)
        });
        // Cross both turns and stand near the rear guard, clear of the void under the stair.
        let step_up = turn.max(14);
        for (y, depth_dm) in [(step_up, 55), (2 * step_up, 20), (step_up, 70)] {
            let reached = walked.iter().any(|&[x, height, z]| {
                let (u, v) = world(&h, x, z);
                let (a, o) = h.at(u, v);
                height == heights[0] + y && (a - 320.0).abs() < 6.0 && (o - (4 * depth_dm) as f32).abs() < 6.0
            });
            assert_eq!(reached, turn != 0, "depth {depth}, turn at {depth_dm} dm");
        }
        for y in heights {
            for sign in [-1.0, 1.0] {
                assert!(walked.iter().any(|&[x, height, z]| {
                    let (u, v) = world(&h, x, z);
                    let (a, o) = h.at(u, v);
                    height == y && (a - 320.0) * sign > 60.0 && o > 12.0
                }), "depth {depth}, no access to side {sign} at height {y}");
            }
        }
    }
}

/// Front jamb cuts in a sectional door, in the built house's frame.
fn sectional_fronts(h: &House) -> Vec<(i16, i16, i16)> {
    h.places.iter().filter_map(|p| {
        if p.at[2] != 0 || p.turn & 7 != 0 {
            return None;
        }
        let part = h.parts[usize::from(p.part)];
        let solids = &h.solids[part.first as usize..(part.first + part.count) as usize];
        let cut = solids.get(1)?;
        (cut.kind == 0 && cut.lo[1..] == [0, -3] && cut.hi[1..] == [86, fittings::WALL + 1] && cut.hi[0] >= 38)
            .then_some(((p.at[0] / 8) as i16, (p.at[1] / 8) as i16, cut.hi[0] * 2))
    }).collect()
}

#[test]
fn wide_front_uses_one_slab_across_both_openings() {
    for (rise, count) in [(0, 2), (12, 1), (24, 1), (-24, 1), (60, 0)] {
        let mut ground = level_ground(0);
        ground[record::FRONT] = std::array::from_fn(|i| i as i16 * rise);
        let site = data_site(HouseStyle::StuccoApartment, [2200, 1600], 3, 3, HouseTrade::Garages, 0, 36, 0, 0, 81, ground);
        let choices = HouseChoices::resolve(&site);
        let (door, stair) = common::layout_stair_for(&site, &choices, site.width, site.depth, true);
        let gp = common::plan_ground(&site, &choices, site.width, stair, door);
        let zone = gp.zones[0];
        for (lot, reverse) in [(site.clone(), false), (site.mirrored(), true)] {
            let h = make(&lot);
            let local = |x: i16| if reverse { site.width - x } else { x };
            let doors: Vec<_> = sectional_fronts(&h).into_iter().filter(|&(x, _, _)| local(x) < stair[0]).collect();
            assert_eq!(doors.len(), count, "rise {rise}, {doors:?}");
            for (x, y, width) in doors {
                assert_eq!(y, zone.floor);
                assert!(width >= 88);
                if rise.abs() == 24 {
                    assert_eq!(width, 88);
                }
                for a in x - width / 2..=x + width / 2 {
                    assert!((lot.ground(record::FRONT, f32::from(a)) - f32::from(y)).abs() <= 4.0);
                }
                for a in x - 40..x + 40 {
                    for o in (10..196).step_by(4) {
                        let at = ((f32::from(a) + 0.5) / Q, (o as f32 + 0.5) / Q);
                        assert_ne!(h.kind_at(at, (f32::from(y) - 0.5) / Q, 0.025), 0);
                        for dy in (0..72).step_by(4) {
                            assert_eq!(h.kind_at(at, (f32::from(y) + dy as f32 + 0.5) / Q, 0.025), 0);
                        }
                    }
                }
            }
            if count == 0 {
                use crate::kinds::{GLASS, WOOD, material};
                let at = |a, y, o| material(h.kind_at((f32::from(local(a)) / Q, o as f32 / Q), f32::from(zone.floor + y) / Q, 0.025));
                let mid = (zone.a[0] + zone.a[1]) / 2;
                assert_eq!(at(mid, 34, 318), WOOD, "bench against the store partition");
                assert!((40..stair[0] - 40).any(|a| at(a, 60, 5) == GLASS && at(a, 60, 12) == 0));
                assert!((40..stair[0] - 40).all(|a| at(a, 3, 298) == 0), "no wheel stop");
            }
        }
    }
}

#[test]
fn wide_front_reserves_depth_before_the_store() {
    let lot = data_site(HouseStyle::StuccoApartment, [2200, 900], 3, 3, HouseTrade::Garages, 0, 36, 0, 0, 81, level_ground(0));
    assert_eq!(common::garage_partition(lot.depth), Some(200));
    let h = make(&lot);
    let doors: Vec<_> = sectional_fronts(&h).into_iter().filter(|&(x, _, _)| x < 500).collect();
    assert_eq!(doors.len(), 2);
    for (x, _, _) in doors {
        for a in x - 40..x + 40 {
            assert!((10..196).all(|o| h.kind_at(((f32::from(a) + 0.5) / Q, (o as f32 + 0.5) / Q), 0.05, 0.025) == 0));
        }
    }
    let mut short = lot;
    short.depth = 220;
    assert!(sectional_fronts(&make(&short)).iter().all(|&(x, _, _)| x > 500));
}

#[test]
fn wide_front_without_a_drive_keeps_a_level_side_bay() {
    use crate::kinds::{WOOD, material};
    // At the centre of the wide room the slab is 1.4 m above the foot.
    let mut ground = level_ground(140);
    ground[record::FRONT] = std::array::from_fn(|i| i as i16 * 60);
    let mut lot = data_site(HouseStyle::StuccoApartment, [2200, 800], 2, 3, HouseTrade::Garages, 0, 36, 0, 0, 91, ground);
    lot.extras.side_ground = SideGround::Garages as u8;
    let h = make(&lot);
    assert!(sectional_fronts(&h).iter().all(|&(x, _, _)| x > 500));
    assert_eq!(material(h.kind_at((0.125, 5.05), 2.0, 0.025)), WOOD);
    assert!((3..52).all(|i| h.kind_at((i as f32 * 0.1, 5.05), 2.0, 0.025) == 0));
}

#[test]
fn short_garage_lobby_keeps_the_letter_boxes_off_the_sidelight() {
    use crate::kinds::{GLASS, STEEL, material};

    let mut site = data_site(HouseStyle::StuccoApartment, [2000, 800], 2, 3, HouseTrade::Garages, 0, 36, 67, 0, 91, level_ground(100));
    site.extras.entry_style = EntryStyle::RecessedAlcove as u8;
    for (lot, door, hand) in [(site.clone(), 12.5, 1.0), (site.mirrored(), 7.5, -1.0)] {
        let h = make(&lot);
        let bays = sectional_fronts(&h);
        for side in [-1.0, 1.0] {
            assert!(bays.iter().any(|&(x, _, _)| (f32::from(x) / Q - door) * side > 1.0));
        }
        let mid = |q: i16| (f32::from(q) + 0.5) / Q;
        let at = |a, o, y| material(h.kind_at((h.origin[0] + door + hand * mid(a), h.origin[1] + mid(o)), 1.0 + mid(y), 0.025));
        // Keep brass on the wall between the recessed window and the garage passage.
        assert_eq!(at(39, 36, 44), STEEL);
        for a in 24..38 {
            for o in 13..15 {
                for y in 40..66 {
                    assert_eq!(at(a, o, y), GLASS, "sidelight at {a}, {o}, {y}");
                }
            }
        }
    }
}

#[test]
fn wide_front_workroom_opens_before_the_short_halls_first_flight() {
    let mut grade = level_ground(100);
    grade[record::FRONT] = std::array::from_fn(|i| i as i16 * 50);
    let mut site = data_site(HouseStyle::ModernFlat, [2000, 800], 2, 3, HouseTrade::Garages, 0, 36, 60, 0, 91, grade);
    site.extras.entry_style = EntryStyle::RecessedAlcove as u8;
    let choices = HouseChoices::resolve(&site);
    let (door, stair) = common::layout_stair_for(&site, &choices, site.width, site.depth, true);
    let gp = common::plan_ground(&site, &choices, site.width, stair, door);
    let zone = gp.zones[0];
    assert!(gp.workroom(zone.a));
    let h = make(&site);
    assert!(zone.floor < gp.lobby);
    // A cut one quarter cell into the hall can leave a trench on some grid alignments.
    for a in stair[0] - fittings::PARTITION..=stair[0] + 2 {
        let at = (f32::from(a) / Q, 38.0 / Q);
        assert_ne!(h.kind_at(at, (f32::from(gp.lobby) - 0.5) / Q, 0.025), 0);
        assert_eq!(h.kind_at(at, (f32::from(gp.lobby) + 40.0) / Q, 0.025), 0);
    }
    let cells = Cells::on_grid(&h, &site, [0, 0], [200, 80], |x, z| ((x as f32 + 0.5) * 0.1, (z as f32 + 0.5) * 0.1));
    let from = [i32::from(door / 4), i32::from(gp.lobby / 4), 10];
    assert!(cells.stands(from[0], from[1], from[2]));
    let walked = cells.walked_within(from, |x, y, z| (3..197).contains(&x) && (3..77).contains(&z) && y <= from[1]);
    assert!(walked.contains(&[i32::from((zone.a[0] + zone.a[1]) / 8), i32::from(zone.floor / 4), 66]), "no route from the hall to the bench");
}

#[test]
fn short_garage_hall_connects_a_raised_stoop_to_both_parking_rooms() {
    let mut site = data_site(HouseStyle::StuccoApartment, [2000, 800], 2, 3, HouseTrade::Garages, 0, 36, 0, 0, 91, level_ground(100));
    site.extras.ground_pattern = GroundPattern::GarageStoop as u8;
    let h = make(&site);
    let choices = HouseChoices::resolve(&site);
    let (door, stair) = common::layout_stair_for(&site, &choices, site.width, site.depth, true);
    let gp = common::plan_ground(&site, &choices, site.width, stair, door);
    assert_eq!(gp.lobby - gp.street_y, common::STOOP_RISE);
    assert_eq!(gp.zones.len(), 2);
    let cells = Cells::on_grid(&h, &site, [0, -20], [200, 100], |x, z| ((x as f32 + 0.5) * 0.1, (z as f32 + 0.5) * 0.1));
    let from = [i32::from(door / 4), i32::from(gp.street_y / 4), -15];
    assert!(cells.stands(from[0], from[1], from[2]));
    let lobby = i32::from(gp.lobby / 4);
    // Stay on the approach until inside. No going around through a garage door.
    let walked = cells.walked_within(from, |x, y, z| {
        (3..197).contains(&x) && z < 77 && y <= lobby && (z >= 3 || (x - from[0]).abs() < 5)
    });
    assert!(walked.contains(&[from[0], lobby, 10]));
    for zone in &gp.zones {
        assert!(gp.garage_front(zone.a).is_some() && !gp.workroom(zone.a));
        assert!(walked.contains(&[i32::from((zone.a[0] + zone.a[1]) / 8), i32::from(zone.floor / 4), 46]));
    }
}

#[test]
fn wide_front_checks_both_flanks_beside_a_raised_stoop() {
    let mut grade = level_ground(0);
    grade[record::FRONT] = std::array::from_fn(|i| i as i16 * 40);
    let mut site = data_site(HouseStyle::StuccoApartment, [2200, 1600], 3, 1, HouseTrade::Garages, 0, 36, 0, 0, 81, grade);
    site.extras.ground_pattern = GroundPattern::GarageStoop as u8;
    assert!(sectional_fronts(&make(&site)).is_empty());
    site.extras.wing_seams = 1 << record::FRONT;
    assert_eq!(sectional_fronts(&make(&site)).len(), 4, "party frontage outside the street rule");
}

#[test]
fn parking_room_keeps_a_supported_lane_past_the_open_hall_door() {
    // Two 3.175 m rooms. The original rack and open leaf left only 79 q.
    for style in [HouseStyle::Edwardian, HouseStyle::VictorianFlat, HouseStyle::StuccoApartment, HouseStyle::BrickCommercial, HouseStyle::ModernFlat] {
        let lot = data_site(style, [900, 900], 2, 1, HouseTrade::Garages, 0, 26, 56, 0, 77, level_ground(40));
        let mut h = make(&lot);
        let mut cuts = Vec::new();
        for p in &h.places {
            let part = &mut h.parts[usize::from(p.part)];
            let solids = &h.solids[part.first as usize..(part.first + part.count) as usize];
            let Some(c) = solids.get(1) else { continue };
            if p.at[2] == 0 && c.kind == 0 && c.lo[1] == 0 && matches!(c.lo[2], -3 | -2)
                && c.hi[0] >= 38 && matches!(c.hi[1], 86 | 88) && c.hi[2] == fittings::WALL + 1 {
                cuts.push(((p.at[0] / 8) as i16, (p.at[1] / 8) as i16, c.hi[0]));
                part.count = 2; // raise only the shutter, leaving surround and cut
            }
        }
        assert_eq!(cuts.len(), if style == HouseStyle::ModernFlat { 1 } else { 2 }, "{style:?}");
        for (x, y, half) in cuts {
            assert_eq!(y, 16);
            assert!(half >= 44);
            let mut run = 0;
            for a in x - half..x + half {
                let clear = (-2..196).all(|o| {
                    let at = ((a as f32 + 0.5) / Q, (o as f32 + 0.5) / Q);
                    let mut col = [0; 64];
                    h.column(at, (y as f32 - 0.5) / Q, 0.025, 0..64, &mut col);
                    if (o >= 8 && col[0] == 0) || col[1..].iter().any(|&k| k != 0) {
                        return false;
                    }
                    col.fill(0);
                    h.column(at, (y as f32 + 63.5) / Q, 0.025, 0..9, &mut col);
                    col[..9].iter().all(|&k| k == 0)
                });
                run = if clear { run + 1 } else { 0 };
                if run >= 80 { break; }
            }
            assert_eq!(run, 80, "{style:?} blocked at {x}");
        }
    }
}

#[test]
fn parking_room_daylight_and_bench_on_both_sides_of_a_short_hall() {
    use crate::kinds::{GLASS, WOOD, material};
    let mut grade = level_ground(100);
    grade[record::FRONT] = std::array::from_fn(|i| i as i16 * 40);
    let lot = data_site(HouseStyle::StuccoApartment, [900, 900], 2, 1, HouseTrade::Garages, 0, 26, 56, 0, 77, grade);
    let choices = HouseChoices::resolve(&lot);
    let (door, stair) = common::layout_stair_for(&lot, &choices, lot.width, lot.depth, false);
    let gp = common::plan_ground(&lot, &choices, lot.width, stair, door);
    let h = make(&lot);
    assert!(sectional_fronts(&h).is_empty());
    let cells = Cells::on_grid(&h, &lot, [0, 0], [90, 90], |x, z| ((x as f32 + 0.5) * 0.1, (z as f32 + 0.5) * 0.1));
    let from = [i32::from(door / 4), i32::from(gp.lobby / 4), 10];
    assert!(cells.stands(from[0], from[1], from[2]) && cells.held(from[0], from[1] - 1, from[2]));
    let been = cells.walked_within(from, |x, y, z| (3..87).contains(&x) && (3..87).contains(&z) && y <= 30);
    assert_eq!(gp.zones.len(), 2);
    for z in &gp.zones {
        let [lo, hi] = z.a;
        assert!(gp.workroom(z.a));
        let at = |x, y, o| material(h.kind_at((f32::from(x) / Q, o as f32 / Q), f32::from(z.floor + y) / Q, 0.025));
        assert!((lo..hi).any(|x| at(x, 58, 5) == GLASS && at(x, 58, 14) == 0));
        let back = gp.garage_back(z.a, lot.depth).unwrap();
        let reached = |x, o| been.contains(&[i32::from(x / 4), i32::from(z.floor / 4), i32::from(o / 4)]);
        assert!((lo..hi).any(|x| at(x, 34, back - 12) == WOOD && reached(x, back - 48)), "bench {lo}");
        assert!(reached((lo + hi) / 2, back + 52), "store {lo}");
    }
}

#[test]
fn parking_room_short_hall_reaches_both_flanks() {
    let mut site = data_site(HouseStyle::ModernFlat, [1800, 900], 1, 1, HouseTrade::Garages, 0, 36, 32, 0, 17, level_ground(40));
    for entry in [EntryStyle::RecessedAlcove, EntryStyle::ModernSide, EntryStyle::Standard, EntryStyle::DecoPortal, EntryStyle::ArchedPortal] {
        site.extras.entry_style = entry as u8;
        let h = make(&site);
        let cells = Cells::on_grid(&h, &site, [0, 0], [180, 90], |x, z| ((x as f32 + 0.5) * 0.1, (z as f32 + 0.5) * 0.1));
        let been = cells.walked_within([50, 4, 10], |x, y, z| (3..177).contains(&x) && (3..87).contains(&z) && y <= 5);
        for x in [20, 120] {
            assert!(been.contains(&[x, 4, 38]), "{entry:?} blocked at {x}");
        }
    }
}

#[test]
fn parking_room_shifts_on_a_cross_slope_and_reserves_either_stair() {
    let mut grade = level_ground(100);
    grade[record::FRONT] = std::array::from_fn(|i| 46 + i as i16 * 10);
    let site = data_site(HouseStyle::StuccoApartment, [1000, 1600], 2, 3, HouseTrade::Garages, 0, 36, 0, 0, 91, grade);
    for (lot, flip) in [(site.clone(), false), (site.mirrored(), true)] {
        let (x, floor, width) = sectional_fronts(&make(&lot)).into_iter().find(|&(x, _, _)| (x > 200) == flip).unwrap();
        assert!((if flip { lot.width - x } else { x }) < 81);
        assert!((88..116).contains(&width));
        for a in x - width / 2..=x + width / 2 {
            assert!((lot.ground(record::FRONT, f32::from(a)) - f32::from(floor)).abs() <= 4.0);
        }
    }
    // The rise is confined to the hall. Both car thresholds are level.
    for change in [-90, -70, 70, 90] {
        let mut grade = level_ground(100);
        grade[record::FRONT][4] += change;
        let lot = data_site(HouseStyle::StuccoApartment, [900, 1600], 2, 1, HouseTrade::Garages, 0, 36, 0, 0, 91, grade);
        assert_eq!(sectional_fronts(&make(&lot)).len(), if change.abs() == 70 { 2 } else { 0 }, "change {change}");
    }
}

#[test]
fn parking_room_return_faces_the_same_slab() {
    use crate::kinds::{GLASS, WOOD, material};
    // The left flank is just below the double-bay width, with enough
    // depth across the room to park from the side.
    let mut lot = data_site(HouseStyle::StuccoApartment, [1450, 800], 2, 3, HouseTrade::Garages, 0, 36, 0, 0, 91, level_ground(40));
    lot.extras.side_ground = SideGround::Garages as u8;
    let h = make(&lot);
    assert_eq!(material(h.kind_at((0.125, 5.05), 1.0, 0.025)), WOOD);
    for a in 10..196 {
        let at = ((a as f32 + 0.5) / Q, 5.05);
        assert_ne!(h.kind_at(at, 0.38, 0.025), 0);
        assert!((0..18).all(|y| h.kind_at(at, 0.45 + y as f32 * 0.1, 0.025) == 0));
    }

    let mut grade = level_ground(40);
    grade[record::FRONT] = std::array::from_fn(|i| i as i16 * 50);
    let mut steep = data_site(HouseStyle::StuccoApartment, [1450, 800], 2, 3, HouseTrade::Garages, 0, 36, 0, 0, 91, grade);
    steep.extras = lot.extras;
    let h = make(&steep);
    assert!(sectional_fronts(&h).is_empty());
    assert_ne!(material(h.kind_at((0.125, 5.05), 1.0, 0.025)), WOOD);
    assert!((20..72).any(|o| material(h.kind_at((0.125, o as f32 * 0.1), 2.6, 0.025)) == GLASS));
}

#[test]
fn parking_room_paired_openings_leave_both_piers() {
    // Odd room widths round the quarter points towards the outside walls.
    let lot = data_site(HouseStyle::StuccoApartment, [2080, 1600], 3, 1, HouseTrade::Garages, 0, 36, 0, 0, 81, level_ground(40));
    let cuts = sectional_fronts(&make(&lot));
    assert_eq!(cuts.len(), 4);
    for (x, _, width) in cuts {
        assert!(x.min(lot.width - x) - width / 2 >= fittings::WALL + 12);
    }
}

pub(crate) fn single_home_site(style: HouseStyle) -> Site {
    let mut site = data_site(style, [800, 1800], 1, 1, HouseTrade::Garages, 0, 36, 36, 0, 620, level_ground(40));
    let mut row = [0; record::HOUSE_EXTRAS_BYTES];
    row[15] = 1;
    site.extras = HouseExtras::read(&row).expect("one household");
    assert_eq!(site.extras.encode_bytes(), row);
    site
}

#[test]
fn single_home_record_builds_the_fitted_rooms_instead_of_two_flats() {
    for style in [HouseStyle::StuccoApartment, HouseStyle::Edwardian] {
        let mut site = single_home_site(style);
        assert!(fits_single_home(&site));
        let home = make(&site);
        site.extras = HouseExtras::DEFAULT;
        assert_ne!(deep_house_fingerprint(&make(&site)), deep_house_fingerprint(&home));
        if style == HouseStyle::StuccoApartment {
            let expected = stucco_apartment::house_with_rooms(&site, |b, p, plan, site, ground| {
                rooms::family::Floor::fit(plan, site, ground).unwrap().build(b, p);
                check_family_parts(b, plan.first());
            });
            assert_eq!(deep_house_fingerprint(&home), deep_house_fingerprint(&expected));
        }
    }
}

#[test]
fn edwardian_home_keeps_both_courts_and_a_walkable_private_stair() {
    for (trade, depth) in [(HouseTrade::Garages, 820), (HouseTrade::Stoop, 680)] {
        let mut site = single_home_site(HouseStyle::Edwardian);
        site.trade = trade.as_u8();
        site.depth = depth;
        assert!(fits_single_home(&site));
        let home = make(&site);
        let plan = edwardian::data_plan(&site).plan;
        check_family_walk(&home, &site, plan.first(), plan.roof());
        check_family_courts(&home, &site, plan.first());
    }
}

#[test]
fn private_ground_parlours_go_dark_when_the_household_is_away() {
    for style in [HouseStyle::StuccoApartment, HouseStyle::Edwardian] {
        let mut site = single_home_site(style);
        site.trade = HouseTrade::Stoop.as_u8();
        for width in [320, 374] {
            site.width = width;
            for away in [true, false] {
                site.seed = (0..256).find(|&seed| {
                    site.seed = seed;
                    (site.choice(2500) < 40.0 / 256.0) == away
                }).unwrap();
                assert!(fits_single_home(&site));
                let house = make(&site);
                let plan = if style == HouseStyle::Edwardian {
                    edwardian::data_plan(&site).plan
                } else {
                    stucco_apartment::plan_of(&site).plan
                };
                let parlours = house.lamps.iter().filter(|l| {
                    l.at[1] < f32::from(plan.first()) && l.at[2] > 20.0 && (l.at[0] - f32::from(plan.door())).abs() > 40.0
                }).collect::<Vec<_>>();
                assert!(parlours.len() >= 4);
                assert_eq!(parlours.iter().all(|lamp| lamp.out), away, "{style:?} {width}");
            }
        }
    }
}

#[test]
fn family_floor_has_one_kitchen_and_one_hall_serving_both_flanks() {
    for (width, depth, trade, eave, rise) in [
        (310, 632, HouseTrade::Garages, 46, 184), (313, 840, HouseTrade::Stoop, 0, 128),
        (324, 720, HouseTrade::Stoop, 0, 128), (374, 721, HouseTrade::Garages, 0, 152),
    ] {
        let mut site = data_site(HouseStyle::StuccoApartment, [800, 1800], 1, 1, trade, 0, 0, 0, 0, 620, level_ground(40));
        site.width = width;
        site.depth = depth;
        site.eave_2dm = eave;
        if width == 374 {
            site.detail_flags = BayOverride::Canted.as_bits();
        }
        let levels = std::cell::Cell::new((0, 0));
        let h = stucco_apartment::house_with_rooms(&site, |b, p, plan, site, ground| {
            levels.set((plan.first(), plan.roof()));
            assert_eq!(plan.first() - plan.lobby, rise);
            if width == 374 {
                assert_eq!(plan.front.bays.len(), 2);
            }
            rooms::family::Floor::fit(plan, site, ground).unwrap().build(b, p);
            check_family_parts(b, plan.first());
            for low in [true, false] {
                assert_eq!(b.placed_at_floor(&format!("room door {} {low} true", p.trim), plan.first()), 0);
            }
            assert_eq!(b.placed_at_floor("letter boxes", plan.lobby), 0);
        });
        let (floor, roof) = levels.get();
        check_family_walk(&h, &site, floor, roof);
        check_family_courts(&h, &site, floor);
        // Tall units belong on the inner wall or at the end away from the court.
        let rear = if depth >= 721 { 448 } else { 424 };
        for (a, o) in [(30, rear + 52), (width - 30, rear + 52), (width - 30, 320)] {
            assert_eq!(h.kind_at((h.origin[0] + a as f32 / Q, h.origin[1] + o as f32 / Q), (floor + 60) as f32 / Q, 0.025), 0);
        }
        let baseline = make(&site);
        // Keep the street facade and all three party walls. Sample inside the actual
        // masonry, including the stretches on either side of both light courts.
        let sample = |house: &House, a: i16, o: i16| {
            let mut c = [[0; 64]; 2];
            for (i, col) in c.iter_mut().enumerate() {
                house.column((house.origin[0] + a as f32 / Q, house.origin[1] + o as f32 / Q), 0.05 + 6.4 * i as f32, 0.1, 0..64, col);
            }
            c
        };
        for a in 1..width {
            for o in [-30, -18, -6, 2, 6, depth - 4] {
                assert_eq!(sample(&h, a, o), sample(&baseline, a, o));
            }
        }
        // The only new roof openings are inside the two compact light courts.
        let deck = |house: &House, a: i16, o: i16| {
            let mut c = [0; 64];
            house.column((house.origin[0] + a as f32 / Q, house.origin[1] + o as f32 / Q), (roof - 6) as f32 / Q, 0.1, 0..32, &mut c);
            c
        };
        for a in (2..width).step_by(4) {
            for o in (2..depth).step_by(4) {
                if depth >= 721 || !(345..424).contains(&o) || (width / 2 - a).abs() < 80 {
                    assert_eq!(deck(&h, a, o), deck(&baseline, a, o), "deck {a} {o}");
                }
            }
        }
        for o in 1..depth {
            for a in [4, width - 4] {
                assert_eq!(sample(&h, a, o), sample(&baseline, a, o));
            }
        }
    }
}

fn check_family_courts(h: &House, site: &Site, floor: i16) {
    let rear = if site.depth >= 721 { 448 } else { 424 };
    for edge in [44, site.width - 44] {
        // The sash faces open sky across the court, including the narrow ends.
        let at = |o: f32| (h.origin[0] + edge as f32 / Q, h.origin[1] + o / Q);
        let glass = (1..=8).any(|k| {
            h.kind_at(at((rear - k) as f32 + 0.5), (floor + 48) as f32 / Q, 0.025) == fittings::PANE
        });
        assert!(glass, "missing court glass at {edge}");
        let flank = if edge == 44 { site.width / 2 } else { site.width - site.width / 2 };
        let inner = flank - 45 - if flank - 53 >= 124 { 44 } else { 36 } - 8;
        for x in (10..inner).step_by(4) {
            let a = if edge == 44 { x } else { site.width - x };
            for o in (355..rear - 8).step_by(4) {
                let mut column = [0; 64];
                h.column((h.origin[0] + a as f32 / Q, h.origin[1] + o as f32 / Q), (floor + 106) as f32 / Q, 0.1, 0..32, &mut column);
                assert!(column[..32].iter().all(|&k| k == 0), "covered court at {a}, {o}");
            }
        }
    }
}

fn check_family_parts(b: &build::Builder, y: i16) {
    for (part, count) in [("kitchen ", 1), ("bathroom ", 1), ("bed ", 3), ("table ", 1), ("sofa ", 1), ("room door ", 4)] {
        assert_eq!(b.placed_at_floor(part, y), count, "{part}");
    }
    assert!(b.placed_at_floor("wardrobe ", y) >= 3);
}

fn check_family_walk(h: &House, site: &Site, floor: i16, roof: i16) {
    // Constrain the approach to the street door and the ascent to the hall.
    // Upstairs, count only standing places on the actual slab, clear of all furniture.
    let door = f32::from(site.width / 2);
    let grade = site.ground(0, door);
    let cells = Cells::on_grid(h, site, [-55, -40], [180, 280], |x, z| world(h, x, z));
    let walked = cells.walked_within(cell([door / Q, grade / Q, -1.2]), |x, y, z| {
        let (u, v) = world(h, x, z);
        let (a, o) = h.at(u, v);
        o >= -60.0 && o < f32::from(site.depth - 8) && y * 4 <= i32::from(floor)
            && (o > 8.0 || (a - door).abs() < 20.0)
            && (y * 4 == i32::from(floor) || (a - door).abs() < 40.0)
    });
    let landing = walked.iter().find(|&&[x, y, z]| {
        let (u, v) = world(h, x, z);
        let (a, o) = h.at(u, v);
        y * 4 == i32::from(floor) && (a - door).abs() < 8.0 && (o - 388.0).abs() < 8.0
    }).expect("street to landing");
    let upper = cells.walked_within(*landing, |_, y, _| (i32::from(floor)..=i32::from(roof)).contains(&(y * 4)));
    assert!(upper.iter().any(|&[x, y, z]| {
        let (u, v) = world(h, x, z);
        y * 4 == i32::from(roof) && h.at(u, v).1 > 320.0
    }), "landing to roof on {} x {}", site.width, site.depth);
    let rear = if site.depth >= 721 { 448.0 } else { 424.0 };
    for (room, a, o) in [
        ("front bedroom", 80.0, 120.0), ("living", door + 78.0, 66.0), ("dining", door + 70.0, 160.0),
        ("kitchen", door + 82.0, 274.0), ("bath", door + 12.0, f32::from(site.depth) - 68.0),
        ("left bedroom", 68.0, rear + 92.0), ("right bedroom", f32::from(site.width) - 68.0, rear + 92.0),
    ] {
        let reached = walked.iter().any(|&[x, y, z]| {
            let (u, v) = world(h, x, z);
            let (ax, oz) = h.at(u, v);
            y * 4 == i32::from(floor) && (ax - a).hypot(oz - o) < 16.0
        });
        assert!(reached, "{room} on {} x {}, highest {:?}, want {floor}", site.width, site.depth, walked.iter().map(|p| p[1] * 4).max());
    }
}

#[test]
fn family_floor_declines_unsupported_sites_and_keeps_the_default_pair() {
    let site = data_site(HouseStyle::StuccoApartment, [800, 1800], 1, 1, HouseTrade::Garages, 0, 0, 0, 0, 620, level_ground(40));
    let default = stucco_apartment::house_with_rooms(&site, |b, p, plan, site, ground| {
        assert!(rooms::family::Floor::fit(plan, site, ground).is_some());
        rooms::stairs_and_flats(b, p, plan, site, ground);
        for part in ["bed ", "kitchen ", "bathroom "] {
            assert_eq!(b.placed_at_floor(part, plan.first()), 2);
        }
        for change in 0..8 {
            let mut other = plan.clone();
            match change {
                0 => other.stair = [12, 92],
                1 => other.wing_seams = 2,
                2 => other.floors[1] = other.first() + 96,
                3 => other.lobby = other.first() - 188,
                4 => other.front = common::Rhythm { windows: vec![other.door()], bays: vec![] },
                5 => other.d = 631,
                6 => other.lobby = other.first() - 124,
                _ => other.d = 857,
            }
            assert!(rooms::family::Floor::fit(&other, site, ground).is_none(), "{change}");
        }
    });
    assert_eq!(deep_house_fingerprint(&default), deep_house_fingerprint(&make(&site)));
    let mut twin = site.clone();
    twin.detail_flags = BayOverride::Canted.as_bits();
    twin.extras.ornament = record::ORN_TWIN_BAYS;
    stucco_apartment::house_with_rooms(&twin, |_, _, plan, site, ground| {
        assert_eq!(plan.front.bays.len(), 2);
        assert!(rooms::family::Floor::fit(plan, site, ground).is_none());
    });
    for (width, floors, streets, trade) in [
        (309, 1, 1, HouseTrade::Garages), (375, 1, 1, HouseTrade::Garages), (320, 2, 1, HouseTrade::Stoop),
        (320, 1, 3, HouseTrade::Stoop), (320, 1, 5, HouseTrade::Garages), (320, 1, 1, HouseTrade::Lobby),
        (320, 1, 1, HouseTrade::Cafe),
    ] {
        let mut other = site.clone();
        other.width = width;
        other.floors = floors;
        other.streets = streets;
        other.trade = trade.as_u8();
        stucco_apartment::house_with_rooms(&other, |_, _, plan, site, ground| {
            assert!(rooms::family::Floor::fit(plan, site, ground).is_none());
        });
    }
}

#[test]
fn family_floor_lamps_share_one_household_and_leave_the_lobby_lit() {
    let mut site = data_site(HouseStyle::StuccoApartment, [800, 1800], 1, 1, HouseTrade::Stoop, 0, 0, 0, 0, 620, level_ground(40));
    for away in [true, false] {
        site.seed = (0..256).find(|&seed| {
            site.seed = seed;
            (site.choice(2500) < 40.0 / 256.0) == away
        }).unwrap();
        stucco_apartment::house_with_rooms(&site, |b, p, plan, site, ground| {
            rooms::family::Floor::fit(plan, site, ground).unwrap().build(b, p);
            assert!(!b.out);
            assert!(b.house.lamps.iter().any(|lamp| !lamp.out && lamp.at[1] < f32::from(plan.first())));
            let lit = |lamp: &&Lamp| !lamp.out && lamp.at[1] > f32::from(plan.first()) && (lamp.at[0] - f32::from(plan.door())).abs() > 40.0;
            assert_eq!(b.house.lamps.iter().filter(lit).count() == 0, away);
        });
    }
}

/// The roof is as light as it was seen from above, whatever the style and whoever plans the building.
#[test]
fn a_roof_is_as_light_as_it_was_measured() {
    use super::common::material_colour;
    use crate::kinds::*;
    let lightness = |k: Kind| {
        let c = material_colour(k);
        if c < 16 { f32::from(c) } else { [2.0, 2.0, 4.0, 5.0, 6.0, 8.0, 10.0, 5.0, 8.0, 10.0][usize::from((c - 16) % 10)] }
    };
    for style in [HouseStyle::Edwardian, HouseStyle::BrickCommercial, HouseStyle::StuccoApartment, HouseStyle::VictorianFlat, HouseStyle::ModernFlat, HouseStyle::SteppedMasonry, HouseStyle::Works] {
        let mut warm = 0;
        for seed in 0..40 {
            // (In cells of 40 cm, 80 cm and 1.6 m: a deck is 10 cm thick.)
            let size = [0.4, 0.8, 1.6][seed as usize % 3];
            let top = |light: u8| {
                let mut site = data_site(style, [1000, 1800], 2, 1, HouseTrade::Garages, 0, 36, 0, 0, seed, level_ground(40));
                site.extras.roof_light = light;
                let h = make(&site);
                // The commonest kind of the highest cells: the deck, whatever stands on it.
                let mut seen = std::collections::HashMap::new();
                for a in 2..9 {
                    for o in 2..17 {
                        let mut out = [0; 64];
                        h.column((h.origin[0] + a as f32 + 0.5, h.origin[1] + o as f32 + 0.5), size * 0.5, size, 0..64, &mut out);
                        *seen.entry(out.iter().rev().copied().find(|k| *k != 0).unwrap_or(0)).or_insert(0) += 1;
                    }
                }
                seen.into_iter().filter(|(k, _)| material(*k) == ROOFING).max_by_key(|(_, n)| *n).map(|(k, _)| k).unwrap_or_else(|| panic!("{style:?} {seed}: no roof"))
            };
            let (pale, usual, dark) = (top(2), top(5), top(9));
            // (The warm tones have three steps of lightness, the greys one for each.)
            assert!(lightness(pale) <= lightness(usual) && lightness(usual) <= lightness(dark) && lightness(pale) < lightness(dark), "{style:?} {seed}: {pale:?} {usual:?} {dark:?}");
            warm += i32::from(material_colour(usual) >= 16);
        }
        assert!((4..24).contains(&warm), "{style:?}: {warm} of 40 warm");
    }
}

/// Curtains and blinds were told to the nearest level only, and from across the street every window of an old street was a
/// dark hole. What hangs behind a pane is there as far as the pane is seen through, in cells of 10 cm and of 20; from a
/// block away, in cells as wide as a curtain, some windows still have their blinds down and the rest are dark.
#[test]
fn a_window_has_its_curtains_as_far_as_it_is_seen_into() {
    use crate::kinds::{GLASS, PLASTER, material};
    for site in [corner(), between(), medium_lot(HouseStyle::VictorianFlat), medium_lot(HouseStyle::BrickCommercial)] {
        let h = make(&site);
        let style = site.house_style();
        let [near, mid, far] = [0.1f32, 0.2, 0.4].map(|size| {
            let mut hung = 0;
            for t in (6..site.width as i32 - 6).step_by(4) {
                for y in (200..420).step_by(6) {
                    // What is met first, through any glass: a cloth, where walls and frames are of wood or brick.
                    let met = (-40..14).map(|d| h.kind_at((t as f32 / Q, d as f32 * 0.05 + 0.025), y as f32 / Q, size)).find(|&k| k != 0 && material(k) != GLASS);
                    hung += i32::from(met.is_some_and(|k| k != fittings::DARK && material(k) == PLASTER));
                }
            }
            hung
        });
        assert!(near > 40, "{style:?}: {near} of curtain");
        assert!(mid * 10 > near * 6, "{style:?}: {near} of curtain in cells of 10 cm, {mid} in cells of 20");
        assert!(far > 0 && far * 2 < mid, "{style:?}: {mid} of curtain in cells of 20 cm, {far} in cells of 40");
    }
}

/// Verifies that the batched sector column path (`collect_sector_places` + `column_with_places`),
/// `fine_bounds_in_box`, `quarters`, and compact `Scratch::sector_quarter_blocks` + `tree::encode_fine_with_words`
/// produce the exact same cells one by one as `kind_at`, `in_lot`, and `sector_fine_runs` across all styles,
/// polygonal `Form` buildings, LOD levels 0 to 4, and ten distinct turns (#2580).
#[test]
fn batched_column_and_quarters_equal_kind_at_all_styles_forms_levels_and_ten_turns() {
    use super::form::{Corner, Form, Look, Ring, Use, Volume};
    use crate::scratch::{Run, Scratch};
    use crate::tree;

    let mut cases: Vec<(String, House)> = Vec::new();
    for (idx, &style) in HouseStyle::ALL.iter().enumerate() {
        let s = styled_site(
            style,
            [1100 + (idx as u16 % 3) * 250, 1750],
            3 + (idx as u8 % 2),
            if idx % 2 == 0 { 0b1 } else { 0b11 },
            record::GROCERY,
            (idx as u8) % 4,
            2580 + idx as u32 * 17,
            level_ground(40),
        );
        cases.push((format!("style:{style:?}"), make(&s)));
    }
    // Also exercise a taller tower building (`floors = 10`, the HSE1 maximum).
    {
        let s_tall = styled_site(HouseStyle::ModernFlat, [1800, 1800], 10, 0b11, record::LOBBY, 2, 7000, level_ground(40));
        cases.push(("style:tall_tower".into(), make(&s_tall)));
    }
    // Polygonal Form buildings: plain, L-shaped stepped multi-volume, and diagonal-edge polygon.
    {
        let mut s_plain = styled_site(HouseStyle::ModernFlat, [1200, 1600], 3, 0b11, record::LOBBY, 1, 7001, level_ground(40));
        s_plain.form = Some(std::sync::Arc::new(Form::plain(&s_plain, 440)));
        cases.push(("form:plain".into(), make(&s_plain)));

        let mut s_l = styled_site(HouseStyle::StuccoApartment, [1400, 1800], 4, 0b11, record::CAFE, 2, 7002, level_ground(40));
        let c = |a: i16, o: i16, street: bool| Corner { at: [a, o], ground: 100, blind: if street { 0 } else { 200 }, street };
        let outer = Ring::new(vec![vec![c(0, 0, true), c(560, 0, true), c(560, 320, false), c(320, 320, false), c(320, 720, false), c(0, 720, true)]]).unwrap();
        let upper = Ring::new(vec![vec![c(0, 0, true), c(320, 0, true), c(320, 320, false), c(0, 320, true)]]).unwrap();
        s_l.form = Form::new(Look { storeys: 4, variant: 1, ..Look::default() }, vec![outer, upper], vec![
            Volume { ring: 0, usage: Use::Rooms, top: 140 },
            Volume { ring: 1, usage: Use::Rooms, top: 280 },
        ]).map(Into::into);
        cases.push(("form:stepped_l".into(), make(&s_l)));

        let mut s_diag = styled_site(HouseStyle::BrickCommercial, [1200, 1600], 3, 0b1, record::GROCERY, 0, 7003, level_ground(40));
        let diag_ring = Ring::new(vec![vec![c(0, 0, true), c(480, 0, true), c(420, 620, false), c(60, 640, false)]]).unwrap();
        s_diag.form = Form::new(Look { storeys: 3, variant: 0, ..Look::default() }, vec![diag_ring], vec![
            Volume { ring: 0, usage: Use::Rooms, top: 160 },
        ]).map(Into::into);
        cases.push(("form:diagonal".into(), make(&s_diag)));
    }

    // Ten distinct turns covering axis-aligned, 45-degree, negative, and arbitrary SF street angles.
    let turns: [f32; 10] = [0.0, -0.1649, 0.27, std::f32::consts::FRAC_PI_4, 1.15, std::f32::consts::FRAC_PI_2, 2.13, std::f32::consts::PI, -0.83, -2.41];
    let mut sector_places = Vec::new();
    let mut near = Vec::new();
    let mut quarters = Box::new([[0 as Kind; 256]; 16]);

    for (label, house) in &cases {
        let [lo_u, lo_y, lo_w, hi_u, _hi_y, hi_w] = house.reach();
        let mid_u = 0.5 * (lo_u + hi_u);
        let mid_w = 0.5 * (lo_w + hi_w);

        for lod in 0..5u32 {
            let size = 0.1 * (1u32 << lod) as f32;
            let bit = 1u8 << lod;
            let foot_m = (lo_y - 0.5).floor();
            let mid0 = foot_m + size * 0.5;
            let rows_range = 0..64usize;

            for (ti, &angle) in turns.iter().enumerate() {
                let (sn, cs) = angle.sin_cos();
                let axis = [cs, sn];
                // Sample a row of 12 columns crossing the building along the turned world grid.
                let mut cols: Vec<(f32, f32)> = Vec::with_capacity(12);
                let (mut u_min, mut u_max, mut w_min, mut w_max) = (f32::INFINITY, f32::NEG_INFINITY, f32::INFINITY, f32::NEG_INFINITY);
                for step in -5..7i32 {
                    let dx = (step as f32 * 1.3 + (ti as f32) * 0.17) * size.max(0.4);
                    let dz = ((step % 3 - 1) as f32 * 1.1) * size.max(0.4);
                    let u = mid_u + dx * cs + dz * sn;
                    let w = mid_w + dz * cs - dx * sn;
                    u_min = u_min.min(u);
                    u_max = u_max.max(u);
                    w_min = w_min.min(w);
                    w_max = w_max.max(w);
                    cols.push((u, w));
                }
                let (a0, o0) = house.at(u_min, w_min);
                let (a1, o1) = house.at(u_max, w_max);
                let y_span = [(mid0 - size) * Q, (mid0 + 65.0 * size) * Q];
                let collected = house.collect_sector_places([a0, a1], y_span, [o0, o1], bit, 24, &mut sector_places);
                let places_opt = collected.map(|_| sector_places.as_slice());

                let pad_q = size * 0.75 * Q;
                let fine_bounds = house.fine_bounds_in_box(
                    [a0 - pad_q, a1 + pad_q],
                    [foot_m * Q, (foot_m + 64.0 * size) * Q],
                    [o0 - pad_q, o1 + pad_q],
                    bit,
                );

                for &(u, w) in &cols {
                    // 1. Batched `column_with_places` (using sector pre-filter) vs unbatched `column` and `kind_at` cell-by-cell.
                    let mut out = [0 as Kind; 64];
                    let mut out_unbatched = [0 as Kind; 64];
                    let in_lot = house.column_with_places(places_opt, (u, w), mid0, size, bit, rows_range.clone(), &mut out);
                    house.column((u, w), mid0, size, rows_range.clone(), &mut out_unbatched);
                    assert_eq!(in_lot, house.in_lot(u, w), "{label} lod={lod} turn={ti} in_lot mismatch at ({u},{w})");
                    assert_eq!(out, out_unbatched, "{label} lod={lod} turn={ti} batched vs unbatched column mismatch at ({u},{w})");
                    let (mid_q, s_q) = (mid0 * Q, size * Q);
                    for cy in 0..64 {
                        let y = (mid_q + cy as f32 * s_q) / Q;
                        let expected = house.kind_at((u, w), y, size);
                        assert_eq!(out[cy], expected, "{label} lod={lod} turn={ti} cy={cy} kind_at mismatch at ({u},{w})");
                    }

                    // 2. `fine_bounds_in_box` must never suppress a column where `quarters` produces non-zero `told`.
                    let held = house.quarters((u, w), axis, foot_m, size, &mut near, &mut quarters);
                    if held != 0 {
                        let fb = fine_bounds.unwrap_or_else(|| panic!("{label} lod={lod} turn={ti}: fine_bounds_in_box returned None when quarters held={held:#x}"));
                        let (ha, ho) = house.at(u, w);
                        assert!(
                            ha + pad_q >= fb[0] && ha - pad_q <= fb[1] && ho + pad_q >= fb[2] && ho - pad_q <= fb[3],
                            "{label} lod={lod} turn={ti}: fine_bounds_in_box missed active quarter column"
                        );
                    }
                    // Verify `quarters` subcolumn values against naive `each` for every active cell on the first 2 turns.
                    if held != 0 && ti < 2 {
                        let (foot_q, whole_q) = (foot_m * Q, size * Q);
                        let fine_q = whole_q * 0.25;
                        let mid_q = foot_q + fine_q * 0.5;
                        let (ca, co) = house.at(u, w);
                        let half_q = whole_q * 0.75;
                        let mut near_ref = Vec::new();
                        for (da, d_o) in [(-half_q, -half_q), (half_q, -half_q), (-half_q, half_q), (half_q, half_q)] {
                            near_ref.extend_from_slice(house.over(ca + da, co + d_o));
                        }
                        near_ref.sort_unstable();
                        near_ref.dedup();
                        let mut rem = held;
                        while rem != 0 {
                            let cy = rem.trailing_zeros() as usize;
                            rem &= rem - 1;
                            for sub in 0..16usize {
                                let (sx, sz) = (((sub % 4) as f32 - 1.5) * fine_q, ((sub / 4) as f32 - 1.5) * fine_q);
                                let (sa, so) = (ca + sx * cs + sz * sn, co + sz * cs - sx * sn);
                                let mut ref_col = [0 as Kind; 256];
                                house.each(&near_ref, (sa, so), [foot_q, foot_q + 64.0 * whole_q], bit, false, |k, _, y0, y1| {
                                    let (from, to) = (row(y0, mid_q, fine_q).max(0), row(y1, mid_q, fine_q).min(256));
                                    if from < to {
                                        ref_col[from as usize..to as usize].fill(k);
                                    }
                                });
                                for qy in 0..4usize {
                                    let r = cy * 4 + qy;
                                    let mut expected_q = ref_col[r];
                                    if expected_q != 0 && !house.skins.is_empty() {
                                        expected_q = house.worn(expected_q, sa, foot_q + (r as f32 + 0.5) * fine_q, so);
                                    }
                                    assert_eq!(
                                        quarters[sub][r], expected_q,
                                        "{label} lod={lod} turn={ti} cy={cy} sub={sub} qy={qy} quarters mismatch"
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Verify `Scratch::sector_quarter_blocks` (compact + expanded) + `tree::encode_fine_with_words`
    //    produces the exact same encoded tree words as `Scratch::sector_fine_runs(..., 2)` + `tree::encode_fine`.
    let house = &cases[0].1;
    let [lo_u, lo_y, lo_w, hi_u, _, hi_w] = house.reach();
    let mut s_runs = Scratch::new();
    let mut s_q_exp = Scratch::new();
    let mut s_q_cmp = Scratch::new();
    s_runs.finer = true;
    s_q_exp.finer = true;
    s_q_cmp.finer = true;
    s_q_cmp.quarter_compact = true;
    s_runs.start(0, 0, 0, 0);
    s_q_exp.start(0, 0, 0, 0);
    s_q_cmp.start(0, 0, 0, 0);

    let mut runs = Vec::new();
    let mut qblocks = Vec::new();
    let foot_m = lo_y.floor();
    for cx in 0..8usize {
        for cz in 0..8usize {
            let u = lo_u + (cx as f32 + 0.5) * 0.8;
            let w = lo_w + (cz as f32 + 0.5) * 0.8;
            if u > hi_u || w > hi_w { continue; }
            let held = house.quarters((u, w), [1.0, 0.0], foot_m, 0.1, &mut near, &mut quarters);
            let mut rem = held;
            while rem != 0 {
                let cy = rem.trailing_zeros() as usize;
                rem &= rem - 1;
                let cell = tree::at(cx, cy, cz);
                let mut q = [0 as Kind; 64];
                for qy in 0..4 {
                    for qz in 0..4 {
                        for qx in 0..4 {
                            let k = crate::scratch::plain(quarters[qx + 4 * qz][cy * 4 + qy]);
                            q[qx + 4 * qz + 16 * qy] = k;
                            if k != 0 {
                                runs.push(Run {
                                    x0: (cx * 4 + qx) as i32,
                                    x1: (cx * 4 + qx + 1) as i32,
                                    y: (cy * 4 + qy) as i32,
                                    z: (cz * 4 + qz) as i32,
                                    kind: k,
                                });
                            }
                        }
                    }
                }
                qblocks.push((cell as u32, q));
            }
        }
    }
    assert!(!qblocks.is_empty(), "test house must emit at least one quarter block");
    assert!(s_runs.sector_fine_runs(&runs, 2));
    assert!(s_q_exp.sector_quarter_blocks(&qblocks));
    assert!(s_q_cmp.sector_quarter_blocks(&qblocks));
    assert_eq!(s_runs.cells, s_q_exp.cells);
    assert_eq!(s_runs.cells, s_q_cmp.cells);
    let (mut t_runs, mut t_exp, mut t_cmp) = (Vec::new(), Vec::new(), Vec::new());
    let w_runs = tree::encode_fine(&s_runs.cells, &s_runs.fine_of, &s_runs.fine, &mut t_runs);
    let w_exp = tree::encode_fine_with_words(&s_q_exp.cells, &s_q_exp.fine_of, &s_q_exp.fine, s_q_exp.fine_q(), s_q_exp.fine_words(), &mut t_exp);
    let w_cmp = tree::encode_fine_with_words(&s_q_cmp.cells, &s_q_cmp.fine_of, &s_q_cmp.fine, s_q_cmp.fine_q(), s_q_cmp.fine_words(), &mut t_cmp);
    assert_eq!(w_runs, w_exp);
    assert_eq!(w_runs, w_cmp);
    assert_eq!(t_runs, t_exp, "expanded quarter blocks tree words must be bit-identical to fine_runs");
    assert_eq!(t_runs, t_cmp, "compact quarter blocks tree words must be bit-identical to fine_runs");
}

/// A tile asks every house near it where its garages are, to lower the kerb before them. One whose record leaves no place
/// for a garage is not built to be asked, so the record may never say no of a house that has one.
#[test]
fn a_record_says_which_houses_can_have_a_garage() {
    let (mut with, mut spared, mut outlined) = (0, 0, 0);
    for style in HouseStyle::ALL {
        for trade in 0..5u8 {
            for streets in [0b1, 0b11, 0b101, 0b1111] {
                for ringed in [false, true] {
                    let mut site = styled_site(style, [1000, 1800], 3, streets, trade, 0, 2580, level_ground(40));
                    if ringed {
                        let at = [[0i16, 0], [400, 0], [400, 720], [0, 720]];
                        let on = [streets & 1 != 0, streets & 4 != 0, streets & 8 != 0, streets & 2 != 0];
                        let ring = at.iter().zip(on).map(|(&at, street)| form::Corner { at, ground: 40, blind: 0, street }).collect();
                        let volumes = vec![form::Volume { ring: 0, usage: form::Use::Rooms, top: 110 }];
                        site.form = form::Form::new(form::Look::default(), vec![form::Ring::new(vec![ring]).unwrap()], volumes).map(Into::into);
                        assert!(site.form.is_some());
                    }
                    let has = !make(&site).garage_sills.is_empty();
                    let may = record::raw_may_have_garage(&site.encode_record(), ringed);
                    assert!(may || !has, "{style:?} {trade} {streets:b} {ringed}: its garage is not told of");
                    with += usize::from(has);
                    outlined += usize::from(has && ringed);
                    spared += usize::from(!may);
                }
            }
        }
    }
    assert!(with > 30 && outlined > 15 && spared > 80, "{with} with a garage, {outlined} of them outlined, {spared} spared");
}

/// From a roof or a hill a street is seen in cells of 40 cm, and its fronts came out as crumbs: a pane a hand thick is met
/// by one cell in five, its sill by another. Wherever the cells of the world fall on a front, a window is a window there
/// and the wall beside it is a wall.
#[test]
fn a_houses_windows_are_all_there_from_afar() {
    use crate::kinds::{GLASS, material};
    for style in [HouseStyle::Edwardian, HouseStyle::VictorianFlat, HouseStyle::BrickCommercial, HouseStyle::StuccoApartment, HouseStyle::ModernFlat] {
        // (A record that tells nothing of its walls is a house of the first street, which is kept as it was.)
        let mut site = medium_lot(style);
        site.wall_ci = 3;
        let h = make(&site);
        let open = |k: Kind| k == fittings::DARK || material(k) == GLASS;
        let met = |t: f32, y: f32, from: f32, step: f32, size: f32| (0..60).map(|i| h.kind_at((t, from + i as f32 * step), y, size)).find(|&k| k != 0);
        let near = |t: f32, y: f32| met(t, y, -1.225, 0.05, 0.1).is_some_and(open);
        let (mut panes, mut dark, mut walls, mut bare) = (0, 0, 0, 0);
        for t in (5..95).map(|i| i as f32 * 0.1 + 0.05) {
            for y in (45..125).step_by(2).map(|i| i as f32 * 0.1 + 0.05) {
                let round = [[-0.2, 0.0], [0.2, 0.0], [0.0, -0.3], [0.0, 0.3], [0.0, 0.0]].map(|[a, b]| near(t + a, y + b));
                let whole = round.iter().all(|&o| o);
                if !whole && round.iter().any(|&o| o) {
                    continue;
                }
                for phase in 0..4 {
                    let seen = met(t, y, -1.6 + phase as f32 * 0.1 + 0.05, 0.4, 0.4).unwrap_or(0);
                    if whole {
                        (panes, dark) = (panes + 1, dark + i32::from(open(seen)));
                    } else {
                        (walls, bare) = (walls + 1, bare + i32::from(!open(seen)));
                    }
                }
            }
        }
        assert!(panes > 200 && walls > 1000, "{style:?}: {panes} {walls}");
        assert!(dark * 100 > panes * 85, "{style:?}: {dark} of {panes} looks at a pane meet one");
        assert!(bare * 100 > walls * 85, "{style:?}: {bare} of {walls} looks at a wall meet one");
    }
}

/// Seen from a hill, every roof of the city was hemmed in white teeth: the walls between houses are of pale plaster, and
/// so were their heads and the caps on them. The roof is turned up over them.
#[test]
fn a_roof_is_turned_up_over_the_walls_that_look_on_no_street() {
    for style in [HouseStyle::Edwardian, HouseStyle::VictorianFlat, HouseStyle::BrickCommercial, HouseStyle::StuccoApartment, HouseStyle::ModernFlat] {
        let mut site = medium_lot(style);
        site.wall_ci = 3;
        let h = make(&site);
        for s in [0.1f32, 0.2, 0.4] {
            let head = (0..300).rev().map(|i| h.kind_at((0.1, 9.05), i as f32 * 0.1 + 0.05, s)).find(|&k| k != 0).unwrap();
            assert_eq!(crate::kinds::material(head), crate::kinds::ROOFING, "{style:?} in cells of {s} m");
        }
    }
}

/// A house of every style, turned 30 degrees, and a tower on a podium.
fn turned_sites() -> Vec<Site> {
    use super::form::{Corner, Form, Look, Ring, Use, Volume};
    let mut sites: Vec<Site> = HouseStyle::ALL.into_iter().map(|style| {
        let mut site = medium_lot(style);
        (site.turn, site.corner, site.eave_2dm) = (523_599, [100_000, 100_000], 73);
        site
    }).collect();
    let corner = |a: i16, o: i16| Corner { at: [a, o], ground: 0, blind: 0, street: true };
    let ring = |[a0, a1]: [i16; 2], [o0, o1]: [i16; 2]| Ring::new(vec![vec![corner(a0, o0), corner(a1, o0), corner(a1, o1), corner(a0, o1)]]).unwrap();
    let rooms = |ring, top| Volume { ring, usage: Use::Rooms, top };
    let form = Form::new(Look::default(), vec![ring([0, 1200], [0, 1000]), ring([200, 1000], [200, 800])], vec![rooms(0, 180), rooms(1, 720)]).unwrap();
    for style in [HouseStyle::PostwarGrid, HouseStyle::GlassCurtain] {
        let mut tower = Site::level([100_000, 100_000], 523_599, 100);
        (tower.key, tower.style, tower.width, tower.depth) = (999, style.as_u8(), 1200, 1000);
        tower.form = Some(std::sync::Arc::new(form.clone()));
        sites.push(tower);
    }
    sites
}

/// What stands over a column must not depend on what this core has built before: a page and a server ask in different orders,
/// and a cell of a cornice whose middle is past its end was there for the one that asked first only (#2844).
#[test]
fn a_column_is_the_same_whether_the_house_was_asked_for_before() {
    let sites = turned_sites();
    let mut past = 0;
    for (i, site) in sites.iter().enumerate() {
        let id = crate::landmarks::HOUSES + i as u32;
        let h = make(site);
        let r = h.reach();
        let mid = [(r[0] + r[3]) * 0.5, (r[2] + r[5]) * 0.5];
        for s_m in [0.1f32, 0.2, 0.4] {
            let out = s_m * 0.6;
            for k in 0..40 {
                let [u, w] = [0, 1].map(|a| r[[0, 2][a]] + (r[[3, 5][a]] - r[[0, 2][a]]) * (k as f32 + 0.5) / 40.0);
                for (u, w) in [(r[0] - out, w), (r[3] + out, w), (u, r[2] - out), (u, r[5] + out), (u, mid[1])] {
                    let want = store::house_column_presence(&h, u, w, s_m);
                    let mut store = store::HouseStore::default();
                    store.raise(std::slice::from_ref(site), None);
                    let first = crate::landmarks::HOUSES;
                    assert_eq!(store.column_presence(first, u, w, s_m).0, want, "house {id} asked first at {u},{w} of {s_m}");
                    assert_eq!(store.column_presence(first, u, w, s_m).0, want, "house {id} asked again at {u},{w} of {s_m}");
                    past += u32::from(want != 0 && (u < r[0] || u >= r[3] || w < r[2] || w >= r[5]));
                }
            }
        }
    }
    assert!(past > 20, "{past} columns past the end of a house");
}

/// The page draws the head of a wall, and a machine, where a look meets a cell of one (#2840): in cells of 20 to 80 cm there must be
/// one everywhere along it, up to its top, and none that stands further out of it than the page looks.
#[test]
fn what_the_page_is_told_of_a_roof_has_cells_in_every_size() {
    let sites = turned_sites();
    let mut store = store::HouseStore::default();
    store.raise(&sites, None);
    let (mut parapets, mut machines, mut asked, mut own, mut missed) = (0, 0, 0, 0, Vec::new());
    let (sin, cos) = std::f32::consts::FRAC_PI_6.sin_cos();
    for (i, site) in sites.iter().enumerate() {
        let h = make(site);
        let mut walls = Vec::new();
        store.for_each_far_walls(&[crate::landmarks::HOUSES + i as u32], [10_000, 10_000], 15.0, |w| walls.push(w));
        for w in &walls {
            let Some(head) = w.head else { continue };
            let machine = head.sort == heads::HeadSort::Machine;
            if head.sort == heads::HeadSort::Screen { continue; }
            if machine { machines += 1 } else { parapets += 1 }
            let kinds = [head.cap, head.body];
            for c in if machine { 1..3 } else { 1..4 }.map(|level| (1 << level) as f32) {
                let deep = if machine { f32::from(head.thick) * 0.25 } else { (f32::from(head.thick) * 0.25).max(c) };
                let axis = if w.n[0].abs() > w.n[1].abs() { (c, 0.0) } else { (0.0, c) };
                // (The last ten centimetres of 80 may have none, and a machine is as high as its cells' middles.)
                let mid = (((w.top - if machine { 0.52 } else { 0.13 } * c) / c).floor() + 0.5) * c;
                let mut u = -w.half + c;
                while u < w.half - c {
                    let (x, z) = (w.x + w.n[1] * u - w.n[0] * deep * 0.5, w.z - w.n[0] * u - w.n[1] * deep * 0.5);
                    let across = |mid: f32| [0.0, 1.0, -1.0].map(|k| {
                        let cell = |v: f32| ((v / c).floor() + 0.5) * c;
                        // (The field's corner is the lot's own here.)
                        let (x, z) = (cell(x + axis.0 * k), cell(z + axis.1 * k));
                        h.kind_at(((x * cos + z * sin) * 0.1 + h.origin[0], (z * cos - x * sin) * 0.1 + h.origin[1]), (mid - site.foot as f32) * 0.1, c * 0.1) & 0xff0f
                    });
                    // (At a corner they are of the other wall's head, and chimneys stand in some. At the back of some lots a yard is cut
                    // out of the wall.)
                    let there = across(mid) != [0; 3];
                    own += u32::from(across(mid).into_iter().any(|kind| kinds.contains(&kind)));
                    let cut = !machine && across(w.top - f32::from(head.high) * 0.25 - 1.5 * c) == [0; 3];
                    if !there && !cut { missed.push(format!("style {} {:?} {:?} cell {c} at {u} of {}", site.style, head.sort, w.n, w.half)); }
                    asked += u32::from(!cut);
                    u += 0.37 * c;
                }
            }
        }
    }
    assert!(missed.len() * 200 < asked as usize, "{} of {asked} places have no cell: {missed:#?}", missed.len());
    assert!(parapets > 20 && machines > 3 && asked > 5000 && own * 10 > asked * 9, "{parapets} heads, {machines} machines, {asked} places, {own} of the kinds told");
}

/// Regression (#3224): a wide ground-floor lobby room (like 3745 24th St) carries flush white skirting along its exterior
/// wall to match interior partitions, broad soft curtain folds without 1 q comb fins, cohesive sofa cushions without
/// wall-colored cutouts or overhanging arm throws, and evenly spaced ceiling lights across the full wing width.
#[test]
fn ground_floor_lobby_skirting_curtains_sofa_and_wide_lighting() {
    use crate::kinds::{PLASTER, WHITE, colour, kind};

    let site = styled_site(
        HouseStyle::StuccoApartment,
        [2963, 889],
        1,
        0b11,
        record::LOBBY,
        255,
        3_495_653_257,
        level_ground(20),
    );
    let h = make(&site);
    let white = kind(PLASTER, WHITE);

    // 1. Ground-floor exterior front wall must have flush white interior skirting at the lobby floor level.
    let mut skirting_hits = 0usize;
    for a_q in (40i16..660).step_by(20) {
        let u = h.origin[0] + f32::from(a_q) / Q;
        let w = h.origin[1] + f32::from(fittings::WALL - 2) / Q;
        if [6.0f32, 10.0, 14.0].into_iter().any(|y_q| crate::scratch::plain(h.kind_at((u, w), y_q / Q, 0.1)) == white) {
            skirting_hits += 1;
        }
    }
    assert!(skirting_hits >= 20, "expected flush white skirting along ground-floor exterior wall, got {skirting_hits} hits");

    // 2. Window curtains at NEAREST must use continuous >= 2 q drapery and broad (>= 4 q) pleats, never 1 q razor fins.
    let curtain_cloths = [kind(PLASTER, colour(3, 0)), kind(PLASTER, colour(2, 1))];
    let mut found_curtain_drape = false;
    let mut found_curtain_pleat = false;
    for solid in &h.solids {
        if solid.flags & (FINE | NEAREST) == (FINE | NEAREST)
            && curtain_cloths.contains(&solid.kind)
            && solid.lo[2] > fittings::WALL
            && solid.hi[2] <= fittings::WALL + 4
            && solid.hi[1] - solid.lo[1] >= 24
        {
            let wide = solid.hi[0] - solid.lo[0];
            let thick = solid.hi[2] - solid.lo[2];
            assert!(wide >= 4, "curtain fold must be >= 4 q wide (not a 1 q razor fin), got {solid:?}");
            if solid.count == 1 && thick >= 2 {
                found_curtain_drape = true;
            }
            if solid.count > 1 && wide >= 4 {
                found_curtain_pleat = true;
            }
        }
    }
    assert!(found_curtain_drape && found_curtain_pleat, "expected broad continuous curtain drape + soft pleats");

    // 3. Sofa parts must not use wall-paint beige cushions or overhanging armrest throws.
    let wall_beiges = [kind(PLASTER, colour(3, 0)), kind(PLASTER, colour(3, 1))];
    for n in 0..6u8 {
        let mut b = build::Builder::default();
        let of = furniture::cloths(n);
        let id = furniture::sofa(&mut b, 56, of);
        let part = b.house.parts[usize::from(id)];
        let solids = &b.house.solids[part.first as usize..(part.first + part.count) as usize];
        assert!(solids.iter().all(|s| !wall_beiges.contains(&s.kind)), "sofa palette {n} uses wall-beige solid: {solids:?}");
        assert!(solids.iter().all(|s| s.hi[0] <= 28 && s.lo[0] >= -28), "sofa width 56 overhangs armrest: {solids:?}");
        assert!(solids.iter().any(|s| s.count >= 2), "56 q loveseat should segment into >= 2 cushions");
    }

    // 4. Wide (~17 m) ground-floor lobby wing must receive multiple spaced ceiling lamps so its far half is lit.
    let lobby_lamps = h.lamps.iter().filter(|l| l.at[0] > 40.0 && l.at[0] < 680.0 && l.at[1] < 140.0 && l.at[2] > 20.0 && l.at[2] < 340.0).count();
    assert!(lobby_lamps >= 3, "expected >= 3 spaced ceiling lamps across 17 m lobby wing, got {lobby_lamps}");
}

/// Regression (#3224): interior doorways opening into a stair hall must never be obstructed immediately
/// behind the threshold by a rising stair flight, stringer, mid-landing, or balustrade.
#[test]
fn interior_doorways_clear_of_stairs_and_railings() {
    // 1. Exact reported building: 3745 24th St (StuccoApartment, 29.63 x 8.89 m, 1 upper floor, Lobby).
    let site_3745 = styled_site(
        HouseStyle::StuccoApartment,
        [2963, 889],
        1,
        0b11,
        record::LOBBY,
        255,
        3_495_653_257,
        level_ground(20),
    );
    let sp = stucco_apartment::plan_of(&site_3745);
    let (left_doors, right_doors) = common::ground_lobby_doors(&sp.plan, &sp.ground);
    assert!(!left_doors.is_empty(), "3745 24th St should have a left lobby foyer doorway");
    let h = make(&site_3745);
    let [s0, s1] = sp.plan.stair;
    let check_door_clear = |label: &str, h: &House, a_range: [i16; 2], is_left: bool, full_depth: bool, door_o: i16, door_y: i16| {
        // Probe up to 14 q inside the stair hall (`[s0 + 4, s0 + 14]` / `[s1 - 14, s1 - 4]`) on
        // `Stoop` (`raised_stoop`) and `Garages` (`street_door` / 2-leaf `recessed_alcove`) when
        // `door_o < 56`, where the open front-entry leaf stands ~17-18 q into the hall while leaving
        // a walkable foyer lane past the threshold; probe the full 24 q depth everywhere else
        // (including all `Lobby` doorways where `deco_lobby_portal` / `arched_portal` leaves fold
        // inside their vestibules). Any rising stair flight, stringer, or balustrade occupies
        // `[s0, s0 + 40]`, so both depths catch all stair/railing obstructions.
        let probe_a = if !full_depth && door_o < 56 {
            if is_left { [a_range[0], a_range[0] + 10] } else { [a_range[1] - 10, a_range[1]] }
        } else {
            a_range
        };
        // Walkable solid floor directly beneath the stair-hall threshold.
        let mut floor_solid = 0usize;
        for a in (probe_a[0]..=probe_a[1]).step_by(4) {
            for o in (door_o - 8..=door_o + 8).step_by(4) {
                let at = (h.origin[0] + f32::from(a) / Q, h.origin[1] + f32::from(o) / Q);
                if h.kind_at(at, (f32::from(door_y) - 2.0) / Q, 0.025) != 0 {
                    floor_solid += 1;
                }
            }
        }
        assert!(floor_solid >= 6, "{label}: doorway at o={door_o} y={door_y} lacks solid stair-hall floor ({floor_solid} hits)");
        // Full unobstructed headroom across the threshold into the stair hall (no rising stair treads, stringer, or rail).
        for a in (probe_a[0]..=probe_a[1]).step_by(4) {
            for o in (door_o - 10..=door_o + 10).step_by(4) {
                let at = (h.origin[0] + f32::from(a) / Q, h.origin[1] + f32::from(o) / Q);
                for y in (door_y + 4..=door_y + 72).step_by(4) {
                    let k = h.kind_at(at, f32::from(y) / Q, 0.025);
                    assert_eq!(k, 0, "{label}: doorway at o={door_o} y={door_y} blocked in stair hall at a={a} o={o} y={y} (kind={k})");
                }
            }
        }
    };
    for &(door_o, door_y) in &left_doors {
        // Full 24 q (`60 cm`) clearance behind the 3745 24th St doorway: zero stairs, railings, OR protruding street door leaf.
        check_door_clear("3745 24th St left", &h, [s0 + 4, s0 + 24], true, true, door_o, door_y);
    }
    for &(door_o, door_y) in &right_doors {
        check_door_clear("3745 24th St right", &h, [s1 - 24, s1 - 4], false, true, door_o, door_y);
    }

    // Real 3D grid walkability BFS from inside the left lobby room through the open doorway into the stair hall and upstairs.
    let nx = (site_3745.width / 4) as i32;
    let nz = (site_3745.depth / 4) as i32;
    let cells = Cells::on_grid(&h, &site_3745, [0, 0], [nx, nz], |x, z| {
        (h.origin[0] + (x as f32 + 0.5) * 0.1, h.origin[1] + (z as f32 + 0.5) * 0.1)
    });
    let lobby_y = i32::from(sp.ground.lobby / 4);
    let room_start = [i32::from((s0 - 36) / 4), lobby_y, 20];
    assert!(cells.stands(room_start[0], room_start[1], room_start[2]), "player start in left lobby room must be walkable");
    let walked = cells.walked_within(room_start, |x, y, z| (3..nx - 3).contains(&x) && (3..nz - 3).contains(&z) && y >= lobby_y - 2);
    let hall_mid = [i32::from((s0 + s1) / 8), lobby_y, i32::from(left_doors[0].0 / 4)];
    assert!(walked.contains(&hall_mid), "cannot walk from 3745 24th St lobby room through open door into stair hall at {hall_mid:?}");
    let first_y = i32::from(sp.plan.first() / 4);
    assert!(walked.iter().any(|&[x, y, _]| y == first_y && x >= i32::from(s0 / 4) && x <= i32::from(s1 / 4)),
        "cannot walk from 3745 24th St lobby room through open door and up the stairs to first floor y={first_y}");

    // 2. Broad multi-storey sweep across styles, trades, shallow/medium/deep lots, and flat/sloped grades.
    let mut sloped = level_ground(20);
    sloped[record::FRONT] = std::array::from_fn(|i| 20 + i as i16 * 35);
    let styles = [
        HouseStyle::StuccoApartment,
        HouseStyle::VictorianFlat,
        HouseStyle::ModernFlat,
        HouseStyle::BrickCommercial,
    ];
    let trades = [HouseTrade::Lobby, HouseTrade::Stoop, HouseTrade::Garages];
    let sizes = [[1200u16, 760u16], [1800, 889], [2200, 1050], [1800, 1400], [2400, 1800]];
    let mut checked_doors = 0usize;
    for style in styles {
        for trade in trades {
            for size in sizes {
                for &(floors, grade_idx) in &[(1u8, 0usize), (2, 0), (1, 1)] {
                    let grade = if grade_idx == 0 { level_ground(20) } else { sloped };
                    let site = data_site(style, size, floors, 0b1, trade, 0, 36, 0, 0, 777, grade);
                    let choices = HouseChoices::resolve(&site);
                    let (door, stair) = common::layout_stair_for(&site, &choices, site.width, site.depth, false);
                    let gp = common::plan_ground(&site, &choices, site.width, stair, door);
                    if gp.single_storey {
                        continue;
                    }
                    let h = make(&site);
                    // Probe the actual built stair-hall partitions at ground floor to locate every ground doorway.
                    let [ps0, ps1] = stair;
                    let lobby_y = gp.lobby;
                    for (side_name, is_left, wall_a, hall_range) in [
                        ("left", true, ps0 - fittings::PARTITION, [ps0 + 4, ps0 + 24]),
                        ("right", false, ps1, [ps1 - 24, ps1 - 4]),
                    ] {
                        // Scan along the stair partition at mid-door height (`lobby_y + 40`) to find doorway centers.
                        let mut o = fittings::WALL + 8;
                        while o < site.depth - fittings::WALL - 8 {
                            let at = (h.origin[0] + f32::from(wall_a + 2) / Q, h.origin[1] + f32::from(o) / Q);
                            if h.kind_at(at, f32::from(lobby_y + 40) / Q, 0.025) == 0 {
                                let start = o;
                                while o < site.depth - fittings::WALL - 8
                                    && h.kind_at((h.origin[0] + f32::from(wall_a + 2) / Q, h.origin[1] + f32::from(o) / Q), f32::from(lobby_y + 40) / Q, 0.025) == 0
                                {
                                    o += 2;
                                }
                                let width = o - start;
                                if (24..=46).contains(&width) {
                                    let mid_o = (start + o) / 2;
                                    let tag = format!("{style:?} {trade:?} {size:?} f={floors} g={grade_idx} {side_name}");
                                    check_door_clear(&tag, &h, hall_range, is_left, trade == HouseTrade::Lobby, mid_o, lobby_y);
                                    checked_doors += 1;
                                }
                            } else {
                                o += 2;
                            }
                        }
                    }
                }
            }
        }
    }
    assert!(checked_doors >= 80, "expected to verify >= 80 ground stair-hall doorways across multi-storey matrix, got {checked_doors}");
}

/// The 1925 corner apartments of #3295 as the pack has them: an eave 9.2 m over the foot, a street 10 cm over it, a hill
/// that climbs behind, and one storey told over the lobby.
fn told_a_storey_short() -> ([u8; HOUSE_BYTES], HouseExtras) {
    let mut b = site([2963, 889], [0b11, record::LOBBY], [
        [20, 20, 19, 10, 10, 10, 9, 7, 1], [20, 20, 30, 32, 40, 44, 50, 57, 60],
        [1, 11, 26, 64, 87, 114, 136, 159, 186], [60, 80, 101, 120, 86, 111, 238, 308, 186],
    ]).encode_record();
    b[28..30].copy_from_slice(&[HouseStyle::StuccoApartment as u8, 1]);
    b[34..36].copy_from_slice(&[46, 45]);
    (b, HouseExtras { yards: 4, ornament2: record::ORN2_BRACKET, ..HouseExtras::DEFAULT })
}

fn read_back(b: &[u8; HOUSE_BYTES], extras: &HouseExtras) -> Site {
    Site::decode_from_raw(b, &extras.encode_bytes(), 16, None).expect("sound")
}

#[test]
fn a_home_of_nine_metres_before_a_hill_has_three_storeys() {
    let (b, extras) = told_a_storey_short();
    let site = read_back(&b, &extras);
    assert_eq!(site.floors, 2, "two storeys over the lobby");
    let mut told = site.clone();
    told.floors = 1;
    let [now, then] = [&site, &told].map(|s| stucco_apartment::plan_of(s).plan.floors);
    assert_eq!((now.len(), then.len()), (3, 2));
    assert_eq!(now.last(), then.last(), "the same roof, at the measured eave: the baked far tiles still fit");
    assert_eq!(now.last(), Some(&(46 * 8)));
    assert!(now.windows(2).all(|f| f[1] - f[0] <= 132), "no storey is stretched over 3.3 m: {now:?}");
    assert!(then[1] - then[0] >= 160, "one of two was: {then:?}");

    // Every way to read a pack counts alike.
    let mut pack = record::encode(std::slice::from_ref(&told));
    pack.extend(record::encode_extras(&[extras]));
    assert_eq!(record::decode(&pack).expect("sound")[0].floors, 2);
    let tops = |b: &[u8; HOUSE_BYTES]| {
        let mut out = Vec::new();
        record::raw_far_walls(b, &extras.encode_bytes(), 16, 0, &[], None, [0, 0], 0.0, None, None, |w| out.push(format!("{w:?}")));
        out
    };
    let mut three = b;
    three[29] = 2;
    assert!(!tops(&b).is_empty());
    assert_eq!(tops(&b), tops(&three));
}

#[test]
fn only_a_plain_home_with_room_for_it_gets_the_missed_storey() {
    let (b, extras) = told_a_storey_short();
    let floors = |change: &dyn Fn(&mut [u8; HOUSE_BYTES], &mut HouseExtras)| {
        let (mut b, mut extras) = (b, extras);
        change(&mut b, &mut extras);
        read_back(&b, &extras).floors
    };
    // What else is a home by its front.
    assert_eq!(floors(&|b, _| b[31] = record::GARAGES), 2);
    assert_eq!(floors(&|b, _| b[35] = 2 | 3 << 2 | 1 << 4), 2, "bays over a lobby");
    // What two storeys can be this tall in.
    for trade in [record::GROCERY, record::CAFE, record::STOOP] {
        assert_eq!(floors(&|b, _| b[31] = trade), 1, "trade {trade}");
    }
    assert_eq!(floors(&|b, _| b[35] = 1 | 3 << 2 | 1 << 4), 1, "an office: sashes and no bays");
    assert_eq!(floors(&|b, _| b[35] = 1 | 1 << 2 | 2 << 4), 1, "a flat roof over a lobby");
    assert_eq!(floors(&|b, _| b[28] = HouseStyle::BrickCommercial as u8), 1);
    assert_eq!(floors(&|b, _| b[28] = HouseStyle::DarkOffice as u8), 1);
    // A gable's eave may be its ridge, a wing has the storeys of its building, and a private house is planned for two.
    assert_eq!(floors(&|_, e| e.single_home = true), 1);
    assert_eq!(floors(&|_, e| e.roof_extra = RoofExtra::GablePeak as u8), 1);
    assert_eq!(floors(&|_, e| e.roof_extra = RoofExtra::Mansard as u8), 1);
    assert_eq!(floors(&|_, e| e.wing_seams = 1 << record::BACK), 1);
    assert_eq!(floors(&|_, e| e.ornament = record::ORN_SECONDARY_WING), 1);
    // Under 9 m over the street: a lower eave, or a street that stands over the foot because the lot falls away behind it.
    assert_eq!(floors(&|b, _| b[34] = 45), 1);
    assert_eq!(floors(&|b, _| b[34] = 0), 1);
    let street = |b: &mut [u8; HOUSE_BYTES], cm: [i16; KNOTS]| {
        for (i, v) in cm.iter().enumerate() {
            b[40 + i * 2..42 + i * 2].copy_from_slice(&v.to_le_bytes());
        }
    };
    assert_eq!(floors(&|b, _| street(b, [150; KNOTS])), 1);
    assert_eq!(floors(&|b, _| { street(b, [150; KNOTS]); b[34] = 53 }), 2);
    // 9 m over the middle of the street, but no room over its high end.
    assert_eq!(floors(&|b, _| street(b, [0, 0, 0, 0, 10, 20, 40, 60, 80])), 1);
    // A count that was not two storeys is nobody's mistake.
    assert_eq!(floors(&|b, _| b[29] = 0), 0);
    assert_eq!(floors(&|b, _| b[29] = 2), 2);
}

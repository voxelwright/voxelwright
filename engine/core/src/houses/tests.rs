use super::record::{HOUSE_BYTES, KNOTS};
use super::*;
use std::collections::VecDeque;

/// The corner of Clay and Powell (sf/architecture/whole.json): 18 by 21 metres on two slopes.
fn corner() -> Site {
    let mut b = [0u8; HOUSE_BYTES];
    let mut put = |at: usize, v: &[u8]| b[at..at + v.len()].copy_from_slice(v);
    put(8, &5_199_718i32.to_le_bytes());
    put(12, &6_689_868i32.to_le_bytes());
    put(16, &(-164_900i32).to_le_bytes());
    put(20, &543i32.to_le_bytes());
    put(24, &1797u16.to_le_bytes());
    put(26, &2104u16.to_le_bytes());
    put(29, &[3, 0b11]);
    put(36, &1909u32.to_le_bytes());
    let ground: [[i16; KNOTS]; 4] = [
        [300, 280, 250, 210, 180, 150, 110, 80, 40], [330, 360, 380, 410, 440, 460, 480, 500, 530],
        [40, 70, 90, 120, 150, 170, 190, 210, 240], [530, 510, 480, 440, 410, 380, 340, 310, 270],
    ];
    for (i, v) in ground.iter().flatten().enumerate() {
        put(40 + i * 2, &v.to_le_bytes());
    }
    let mut bytes = b"HSE1".to_vec();
    bytes.extend(1u32.to_le_bytes());
    bytes.extend(b);
    record::decode(&bytes).expect("sound").remove(0)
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
            // (But for the cut-off corner's step.)
            if at.0 < 1.6 && at.1 < 1.6 { continue; }
            out.fill(0);
            let ground = if at.1 < 0.0 { corner().ground(0, at.0 * Q) } else { corner().ground(1, at.1 * Q) } / Q;
            h.column(at, ground + 0.05, 0.1, 0..18, &mut out);
            assert!(out[..18].iter().all(|k| *k == 0), "in the way at {at:?}: {out:?}");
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

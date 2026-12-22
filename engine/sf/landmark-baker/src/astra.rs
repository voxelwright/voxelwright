//! OpenAI HQ, Mission Bay (#2355). The public stair faces south (+z).
//! Coordinates in metres from the finished floor. The street is 2.8 m below.
//
//           north
//   ┌────────┐    ┌────────┐
//   │ stair  │    │        │
//   │        ├────┤        │
//   ╰────────┴────┴────────╯
//       entrance     Astra
//            steps
//        Nelson Rising Ln
use crate::kinds::*;
use crate::tree::Kind;

pub const REACH: [f32; 6] = [-38., -4., -34., 38., 50., 44.];

const IVORY: Kind = kind(PLASTER, WHITE);
const STONE: Kind = kind(CONCRETE, grey(3));
const INK: Kind = kind(STEEL, grey(13));
const NIGHT: Kind = kind(ROOFING, grey(14));
const GOLD: Kind = kind(STEEL, colour(3, 4));
const CEDAR: Kind = kind(WOOD, colour(2, 3));
const LAGOON: Kind = kind(GLASS, colour(13, 3));
const PEARL: Kind = kind(LAMP, WHITE);
const HONEY: Kind = kind(LAMP, colour(3, 2));
const JADE: Kind = kind(LEAVES, colour(9, 5));

fn length(x: f32, z: f32) -> f32 {
    (x * x + z * z).sqrt()
}

// Signed distance to a plan with quarter-circle corners.
fn rounded(x: f32, z: f32, half_x: f32, half_z: f32, r: f32) -> f32 {
    let u = x.abs() - half_x + r;
    let v = z.abs() - half_z + r;
    length(u.max(0.), v.max(0.)) + u.max(v).min(0.) - r
}

fn period(x: f32, pitch: f32) -> f32 {
    (x - (x / pitch).round() * pitch).abs()
}

// Letterpress, rows from cap height down, westmost dot in the high bit.
type Glyph = (u8, [u16; 9]);
const OPEN_AI: &[Glyph] = &[
    (7, [28, 54, 99, 99, 99, 54, 28, 0, 0]),
    (6, [0, 0, 62, 51, 51, 51, 62, 48, 48]),
    (6, [0, 0, 30, 51, 63, 48, 31, 0, 0]),
    (6, [0, 0, 62, 51, 51, 51, 51, 0, 0]),
    (8, [24, 60, 60, 102, 126, 195, 195, 0, 0]),
    (2, [3, 3, 3, 3, 3, 3, 3, 0, 0]),
];
const ASTRA: &[Glyph] = &[
    (5, [14, 17, 17, 31, 17, 17, 17, 0, 0]),
    (5, [15, 16, 16, 14, 1, 1, 30, 0, 0]),
    (5, [31, 4, 4, 4, 4, 4, 4, 0, 0]),
    (5, [30, 17, 17, 30, 20, 18, 17, 0, 0]),
    (5, [14, 17, 17, 31, 17, 17, 17, 0, 0]),
    (1, [0; 9]),
    (5, [14, 16, 16, 30, 17, 17, 14, 0, 0]),
    (1, [0, 0, 0, 0, 0, 0, 1, 0, 0]),
    (5, [30, 1, 1, 14, 1, 1, 30, 0, 0]),
];

fn letter(glyphs: &[Glyph], u: f32, v: f32) -> bool {
    if u < 0. || !(0. ..9.).contains(&v) {
        return false;
    }
    let mut col = u as u32;
    for &(width, rows) in glyphs {
        let n = u32::from(width);
        if col < n {
            return rows[v as usize] & (1 << (n - 1 - col)) != 0;
        }
        if col == n {
            return false;
        }
        col -= n + 1;
    }
    false
}

// A four-pointed star with concave sides, repeated on the orbit and the canopy.
fn star(x: f32, y: f32) -> f32 {
    let (a, b) = (x.abs(), y.abs());
    a.max(b) + 2.4 * a.min(b)
}

// The robot has one round body, two enamel eyes, a raised mitten with a voxel heart,
// and a brass orbit tilted behind it. The feet and orbit both anchor into the plinth.
fn astra(x: f32, y: f32, z: f32, s: f32) -> Kind {
    let r = length(x, z);
    if y < 2.4 {
        let base = rounded(x, z, 5.2, 3.8, 0.8);
        if base < 0.6 && y < 0.2 {
            return INK;
        }
        if y < 0.2 && r < 8.4 {
            return if r > 7.8 {
                STONE
            } else {
                kind(GLASS, colour(12, 4))
            };
        }
        if r < 8.4 && r > 7.8 && y < 0.6 {
            return IVORY;
        }
        if base < 0.2 && y < 0.4 {
            return GOLD;
        }
        if base < 0. && y < 2.2 {
            if s <= 0.2 && z > 3.4 && letter(ASTRA, (x + 4.6) * 5., (2.0 - y) * 5.) {
                return HONEY;
            }
            return NIGHT;
        }
        if base < 0.2 && y >= 2.2 {
            return GOLD;
        }
        return 0;
    }
    let dy = y - 7.2;
    let body = length(length(x, z), dy);
    if body <= 4.0 {
        if z > 2.6 {
            let eye = length(x.abs() - 1.2, (dy - 0.4).abs().max(0.6) - 0.6);
            if eye < 0.46 {
                return PEARL;
            }
            if (x.abs() - 2.25).abs() < 0.58 && (dy + 0.68).abs() < 0.22 {
                return kind(PLASTER, colour(0, 1));
            }
            if x.abs() < 0.84 && (dy + 1.25 - 0.58 * x * x).abs() < 0.18 {
                return PEARL;
            }
        }
        return if z < -0.8 {
            kind(STEEL, colour(15, 6))
        } else {
            NIGHT
        };
    }
    let a = x.abs();
    if length(length((a - 1.9) * 0.8, (z - 0.6) * 0.62), (y - 2.9).max(0.)) < 1.0 {
        return if y < 2.65 { GOLD } else { INK };
    }
    // Two lobes and single stair-stepped point. The small pearl glint faces the lane.
    let heart = (x + 5.6).abs();
    if z.abs() < 0.8 && (9. ..12.6).contains(&y) {
        let row = ((y - 9.) / 0.4) as usize;
        if heart < [0.4, 0.8, 1.2, 1.6, 2., 2.4, 2.4, 2.4, 2.][row]
            && !(row == 8 && heart < 0.8 || row == 7 && heart < 0.4)
        {
            if z > 0.4 && (x + 7.).abs() < 0.35 && (y - 11.6).abs() < 0.45 {
                return PEARL;
            }
            return if z < 0. {
                kind(PLASTER, colour(0, 5))
            } else {
                kind(LAMP, colour(0, 4))
            };
        }
    }
    let hand = if x < 0. { 8.3 } else { 5.6 };
    if length(length(a - 5.5, z), y - hand) < 1.12 {
        return IVORY;
    }
    if (3.2..5.6).contains(&a) && length(y - 7.2 - (hand - 7.2) * (a - 3.2) / 2.3, z) < 0.6 {
        return INK;
    }
    let orbit = length(x, (dy - 0.38 * x) * 1.38);
    if z.abs() < 0.55 && star(x - 4.8, y - 12.4) < 1.9 {
        return HONEY;
    }
    if length(orbit - 6.6, z + 1.8) < 0.28
        || (length(x - 4.8, y - 12.4) < 0.3 && (-2. ..0.).contains(&z))
    {
        return GOLD;
    }
    0
}

fn tree(x: f32, y: f32, z: f32) -> Kind {
    let r = length(x, z);
    if y < 0.8 && r < 2.6 {
        return if r > 2.2 { CEDAR } else { JADE };
    }
    if y < 4.6 && r < 0.34 {
        return kind(WOOD, colour(2, 6));
    }
    let crown = length(r, (y - 4.8) * 1.16)
        .min(length(length(x - 1.4, z - 0.4), (y - 5.6) * 1.24) + 0.42)
        .min(length(length(x + 1.6, z), y - 4.2) + 0.55);
    if crown < 2.5 {
        return if y > 5.4 {
            kind(LEAVES, colour(7, 3))
        } else {
            JADE
        };
    }
    0
}

// Broad civic steps down to the existing grade. The low walls carry strips of
// light, and continue as seats on the two planted flanks.
fn plaza(x: f32, y: f32, z: f32, s: f32) -> Kind {
    let a = x.abs();
    if z > 29.6 {
        let step = (z - 29.6).ceil().min(14.) * 0.2;
        if a < 14. {
            if y > -step {
                return 0;
            }
            if y < -step - 0.4 {
                return STONE;
            }
            return if (a - 10.6).abs() < 0.2 {
                GOLD
            } else {
                kind(CONCRETE, grey(1))
            };
        }
        if a < 15.2 && y < 0.6 - step {
            return if y > 0.4 - step { HONEY } else { INK };
        }
        if a > 35. || z > 41.6 {
            return 0;
        }
        let h = -((z - 29.6) / 3.).floor() * 0.6;
        if y < h + 0.4 {
            return if y > h && a > 16. && a < 34. && period(z - 29.6, 3.) > 0.4 {
                JADE
            } else {
                STONE
            };
        }
        return 0;
    }
    if y < 0. {
        if y < -0.4 {
            return STONE;
        }
        let orbit = length(x - 13., z - 19.);
        if z > 8. && ((orbit - 9.4).abs() < 0.16 || (a - 10.6).abs() < 0.16) {
            return GOLD;
        }
        if z > 8. && (period(x, 3.2) < 0.16 || period(z, 3.2) < 0.16) {
            return kind(CONCRETE, grey(5));
        }
        return if z < 5. && a < 9. {
            CEDAR
        } else {
            kind(CONCRETE, grey(2))
        };
    }
    if x < -10. && z > 10. && y < 2. && (x + 18.).abs() < 5. && (z - 18.).abs() < 1.4 && y > 1. {
        let d = length(period(x, 1.6), period(z - 18., 1.6));
        if d < 0.58 && y < 1.8 - d {
            return if d < 0.3 {
                kind(LEAVES, colour(0, 2))
            } else {
                kind(LEAVES, colour(7, 3))
            };
        }
    }
    if z >= 10. && (x - 13.).abs() < 9. && z < 28. && y < 15. {
        return astra(x - 13., y, z - 19., s);
    }
    if y < 8. && (a - 30.).abs() < 4.4 && z > 8. {
        return tree(a - 30., y, period(z - 13., 10.));
    }
    if x < -10. && z > 10. && y < 1.2 {
        let seat = rounded(x + 18., z - 18., 6.4, 2.8, 2.);
        if seat < 0. {
            return if y < 0.4 {
                STONE
            } else if y < 0.6 {
                CEDAR
            } else if seat < -0.8 {
                JADE
            } else {
                0
            };
        }
    }
    0
}

// Two flights per storey, west one climbs north, east one climbs south.
// Both end onto the same two-metre landing at the front of the stairwell.
fn stair(x: f32, y: f32, z: f32) -> Kind {
    let h = y.rem_euclid(4.);
    if x.abs() < 0.2 && z.abs() < 2. {
        return IVORY;
    }
    if z < -2. {
        return if (1.6..2.).contains(&h) { CEDAR } else { 0 };
    }
    let tread = if x < 0. { 2. - z } else { 6. + z };
    let top = (tread / 0.4).ceil() * 0.2;
    if (top - h).rem_euclid(4.) < 0.4 {
        CEDAR
    } else {
        0
    }
}

// A scale city on the lobby table. Smaller blocks cluster round the spire and the pyramid.
fn model(x: f32, y: f32, z: f32) -> Kind {
    let r = length(x, z);
    if r > 4. {
        return 0;
    }
    if y < 0.8 {
        return if r < 3.2 { INK } else { 0 };
    }
    if y < 1. {
        return if r > 3.6 { GOLD } else { LAGOON };
    }
    // The miniature suspension bridge runs across the water facing the entrance.
    if z > 1.4 {
        let a = x.abs();
        let tower = (a - 1.6).abs() < 0.2 && y < 2.8;
        let cable = if a < 1.6 {
            1.8 + 0.32 * x * x
        } else {
            2.6 - (a - 1.6) * 0.8
        };
        if (z - 2.2).abs() < 0.4
            && a < 3.
            && (tower || (1.4..1.6).contains(&y) || (y - cable).abs() < 0.14)
        {
            return kind(PLASTER, colour(0, 4));
        }
        return 0;
    }
    let (i, j) = ((x / 0.8).round(), (z / 0.8).round());
    if i == 1. && j == 0. && y < 4.8 {
        return if y > 4.2 { PEARL } else { IVORY };
    }
    if i == -2. && j == -1. && y < 4.0 && (x + 1.6).abs().max((z + 0.8).abs()) < (4. - y) * 0.14 {
        return GOLD;
    }
    if r < 3.4 && period(x + z, 0.8) < 0.3 && y < 1.2 + (i * 7. + j * 11.).rem_euclid(5.) * 0.2 {
        return STONE;
    }
    0
}

// The gold-lined circular opening is a through cut. The rooms behind it
// part into two wings so you can see daylight through it from the lane.
fn court(x: f32, y: f32, z: f32, s: f32) -> Kind {
    let r = length(x, y - 20.);
    if r < 11.4 {
        let d = star(x, y - 20.);
        if d < 4.2 && z.abs() < 0.8 {
            return if d > 3.2 { GOLD } else { HONEY };
        }
        if x.abs() < 0.22 && z.abs() < 0.22 && y > 20. {
            return GOLD;
        }
        if (r - 7.2).abs() < 0.21 && z.abs() < 0.24 {
            return GOLD;
        }
        return 0;
    }
    if z < 8.6 {
        if r < 11.8 {
            return if z > 8. { HONEY } else { GOLD };
        }
        if z > 7.6 {
            return IVORY;
        }
        return if period(z, 1.6) < s.max(0.21) {
            GOLD
        } else {
            CEDAR
        };
    }
    0
}

fn outline(x: f32, z: f32, level: i32) -> f32 {
    let (cx, rx, rz) = match level {
        0 | 1 => (0., 34., 19.),
        2 | 3 => (0., 35.2, 19.6),
        4 | 5 => (-0.8, 33.6, 18.4),
        6 | 7 => (-2., 32., 17.2),
        8 => (-2., 33.6, 18.4),
        9 => (-12., 21., 15.6),
        10 => (-17., 14., 13.6),
        _ => return f32::INFINITY,
    };
    rounded(x - cx, z + 12., rx, rz, 9.)
}

pub fn campus(x: f32, y: f32, z: f32, s: f32) -> Kind {
    if y < 0. || z > 9. {
        return plaza(x, y, z, s);
    }
    let a = x.abs();
    let level = (y / 4.).floor() as i32;
    let h = y.rem_euclid(4.);
    // The double-height lobby, with a deep projecting sign canopy.
    if (-18. ..6.8).contains(&x) && (4. ..9.).contains(&z) && (3.4..8.4).contains(&y) {
        if z > 8.4 && y < 8.0 && y > 3.8 {
            let u = x + 14.;
            let v = y - 6.;
            if (length(u, v) - 1.6).abs() < 0.2 || star(u, v) < 1.3 {
                return HONEY;
            }
            return if letter(OPEN_AI, (x + 10.8) / 0.4, (7.8 - y) / 0.4) {
                PEARL
            } else {
                INK
            };
        }
        if y < 3.8 {
            return if z > 8.6 { HONEY } else { CEDAR };
        }
        return if y >= 8. { IVORY } else { INK };
    }
    if (7.2..32.8).contains(&y) && a < 13. {
        if z < -6. && a < 11.4 && (8. ..31.2).contains(&y) {
            return 0;
        }
        if length(x, y - 20.) < 12.8 && z >= -6. {
            return court(x, y, z, s);
        }
    }
    // The full floor plate supports the level above, even where the
    // skybridge projects farther than the windows immediately below.
    let slab = h >= 3.2 && (level != 0 || x < -12.);
    let mut edge = outline(x, z, level);
    if slab {
        edge = edge.min(outline(x, z, level + 1));
    }
    if level >= 9 && y < 50. {
        if x > 10. && outline(x, z, 8) < 0. {
            if y < 37. && outline(x, z, 8) > -0.8 {
                return JADE;
            }
            for tx in [15., 24.] {
                let plant = tree(x - tx, y - 36., z + 6.);
                if plant != 0 {
                    return plant;
                }
            }
        }
        if level >= 11 && outline(x, z, 10) < 0. {
            if outline(x, z, 10) > -0.6 && y < 45. {
                return if h > 0.8 { GOLD } else { LAGOON };
            }
            if (x + 9.).abs() < 4. && (z + 12.).abs() < 4. {
                return tree(x + 9., (y - 44.) * 1.4, z + 12.);
            }
            if (x + 16.).abs() < 0.6 && (z + 12.).abs() < 4. && y < 44.6 {
                return CEDAR;
            }
        }
    }
    if edge > 0. {
        return 0;
    }
    if (-24. ..-18.).contains(&x) && (-16. ..-10.).contains(&z) {
        return stair(x + 21., y, z + 12.);
    }
    // An open skylight above the city table, with a brass collar and a
    // pendant light ring in the double-height room.
    let atrium = length(x, z + 13.);
    if level == 1 && atrium < 5.6 {
        if h > 3.2 {
            return if atrium > 5. { GOLD } else { 0 };
        }
        if (atrium - 4.4).abs() < 0.24 && (h - 1.8).abs() < 0.24 {
            return PEARL;
        }
        if h > 1.8 && (a - 4.4).abs() < 0.2 && (z + 13.).abs() < 0.2
            || h > 2.8 && a > 4.4 && (z + 13.).abs() < 0.2
        {
            return GOLD;
        }
    }
    if y < 6. && (a - 9.).abs() < 3. && (z + 13.).abs() < 4. {
        return tree(a - 9., y * 1.4, z + 13.);
    }
    if y < 4.8 && atrium < 5. {
        return model(x, y, z + 13.);
    }
    if slab {
        if edge > -0.8 || h > 3.6 {
            return IVORY;
        }
        if edge > -2.4 {
            return if period(x, 1.6) < 0.2 { GOLD } else { CEDAR };
        }
        if period(x, 6.4) < 0.21 && period(z, 6.4) < 1.8 {
            return PEARL;
        }
        return STONE;
    }
    // The doorway also cuts through the planted sill.
    if level == 9 && x > 4. && (z + 8.).abs() < 2. && h < 2.8 {
        return 0;
    }
    if edge > -2.4 {
        if level >= 2 && edge > -1.4 {
            if h < 0.4 {
                return IVORY;
            }
            let clump = period(x + z, 6.4);
            if edge < -0.2 && (h < 0.8 || h < 1.4 - 0.5 * clump) {
                return if h < 0.8 {
                    JADE
                } else {
                    kind(LEAVES, colour(7, 3))
                };
            }
        }
        return 0;
    }
    if z > 0. && level == 0 && (-8. ..2.).contains(&x) {
        return 0;
    }
    if edge > -3. {
        let bay = if z > -4. || z < -20. { x } else { z };
        if period(bay, 3.2) < 0.22 {
            return INK;
        }
        if period(bay, 12.8) < 1.6 && a > 12. && period(bay, 0.8) < 0.22 {
            return CEDAR;
        }
        return LAGOON;
    }
    if (a - 21.).abs() < 0.6 && period(z + 2., 10.) < 0.6 {
        return CEDAR;
    }
    if level > 1 && z < -6. && a < 12.2 && level < 8 {
        return if z > -6.6 { IVORY } else { LAGOON };
    }
    // Paired worktables beside the windows on the upper floors.
    if level >= 2 && (a - 20.).abs() < 3.2 && (z + 5.6).abs() < 0.8 {
        if (0.6..0.8).contains(&h) {
            return CEDAR;
        }
        if h < 0.6 && period(x, 2.4) < 0.2 {
            return INK;
        }
        if (0.8..1.6).contains(&h) && (z + 5.6).abs() < 0.2 && period(x, 2.) < 0.6 {
            return INK;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{SF_JOBS, bake_landmark, heroes::OPENAI_HQ};

    #[test]
    fn from_the_lane_to_the_roof_and_the_heart() {
        let pack = bake_landmark(SF_JOBS.iter().find(|j| j.id == OPENAI_HQ).unwrap());
        let near = pack.volume_for_step(1).unwrap();
        let k = |x, y, z| near.sample_metres(x, y, z);
        // A clear two metres above every tread, including both landings.
        let walk = |x: f32, y: f32, z: f32| {
            assert_ne!(k(x, y - 0.1, z), 0, "missing tread at {x} {y} {z}");
            for i in 0..10 {
                assert_eq!(
                    k(x, y + 0.1 + i as f32 * 0.2, z),
                    0,
                    "blocked at {x} {y} {z}"
                );
            }
        };
        for i in 0..14 {
            walk(-4., -2.8 + i as f32 * 0.2, 43.1 - i as f32);
        }
        for i in 0..180 {
            walk(-4., 0., 29.5 - i as f32 * 0.2);
        }
        for i in 0..94 {
            walk(-4. - i as f32 * 0.2, 0., -6.2);
        }
        for i in 0..19 {
            walk(-22.5, 0., -6.2 - i as f32 * 0.2);
        }
        // Cross behind the suspended star, then out to the east terrace above.
        for i in 0..164 {
            let x = -19.5 + i as f32 * 0.2;
            walk(x, 32., -8.);
            walk(x, 36., -8.);
        }
        for level in 0..11 {
            let floor = level as f32 * 4.;
            for i in 0..10 {
                walk(-22.5, floor + 0.2 + i as f32 * 0.2, -10.1 - i as f32 * 0.4);
                walk(-19.5, floor + 2.2 + i as f32 * 0.2, -13.9 + i as f32 * 0.4);
            }
            for i in 0..16 {
                walk(-22.5 + i as f32 * 0.2, floor + 2., -15.);
                walk(-22.5 + i as f32 * 0.2, floor + 4., -9.);
            }
        }
        for step in [2, 4] {
            let v = pack.volume_for_step(step).unwrap();
            assert_eq!(v.sample_metres(13., 7.4, 22.4), NIGHT);
            for x in [11.8, 14.2] {
                assert_eq!(v.sample_metres(x, 7.4, 22.4), PEARL);
            }
            assert_eq!(v.sample_metres(7.4, 10.8, 19.2), kind(LAMP, colour(0, 4)));
            assert_eq!(v.sample_metres(0., 20., 0.), HONEY);
            for z in -30..10 {
                assert_eq!(v.sample_metres(4., 21., z as f32), 0, "sky court");
            }
        }
    }
}

//! The year in a doorstep's mosaic, five tiles wide and seven high to a figure. (A shop's name is no cells: `name_board`.)

use super::build::Builder;
use super::*;

/// Rows top down, five bits each, the leftmost the highest.
const FIGURES: &[(char, [u8; 7])] = &[
    ('0', [14, 17, 19, 21, 25, 17, 14]), ('1', [4, 12, 4, 4, 4, 4, 14]), ('2', [14, 17, 1, 2, 4, 8, 31]),
    ('5', [31, 16, 30, 1, 1, 17, 14]), ('9', [14, 17, 17, 15, 1, 2, 12]),
];

/// How wide a line of it is, `size` quarter cells to a tile.
fn wide(text: &str, size: i16) -> i16 {
    text.chars().map(|c| if c == ' ' { 4 } else { 6 }).sum::<i16>() * size - size
}

/// It is laid in a floor at height `y`, read by who comes in from low `o`.
pub fn floor(b: &mut Builder, line: &str, kind: Kind, [a, y, o]: [i16; 3], size: i16) {
    if b.is_mirrored() {
        return b.flip(f32::from(a), |b| floor(b, line, kind, [0, y, o], size));
    }
    let mut pen = a + wide(line, size) / 2;
    for c in line.chars() {
        let Some((_, rows)) = FIGURES.iter().find(|(l, _)| *l == c) else {
            pen -= 4 * size;
            continue;
        };
        for (r, bits) in rows.iter().enumerate() {
            for x in (0..5).filter(|x| bits >> (4 - x) & 1 != 0) {
                let back = o - r as i16 * size;
                b.put(Solid::new(kind, [pen - (x + 1) * size, pen - x * size], [y - 1, y], [back, back + size]).fine().seen(NEAREST));
            }
        }
        pen -= 6 * size;
    }
}

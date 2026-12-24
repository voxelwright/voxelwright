//! Sign letters, five quarter cells wide and seven high for each stroke of the brush, cut out as solids.

use super::build::Builder;
use super::*;

/// Rows top down, five bits each, the leftmost the highest.
const LETTERS: &[(char, [u8; 7])] = &[
    ('A', [14, 17, 17, 31, 17, 17, 17]), ('B', [30, 17, 17, 30, 17, 17, 30]), ('C', [14, 17, 16, 16, 16, 17, 14]),
    ('D', [30, 17, 17, 17, 17, 17, 30]), ('E', [31, 16, 16, 30, 16, 16, 31]), ('F', [31, 16, 16, 30, 16, 16, 16]),
    ('G', [14, 17, 16, 23, 17, 17, 15]), ('H', [17, 17, 17, 31, 17, 17, 17]), ('I', [14, 4, 4, 4, 4, 4, 14]),
    ('J', [7, 2, 2, 2, 2, 18, 12]), ('K', [17, 18, 20, 24, 20, 18, 17]), ('L', [16, 16, 16, 16, 16, 16, 31]),
    ('M', [17, 27, 21, 21, 17, 17, 17]), ('N', [17, 25, 21, 19, 17, 17, 17]), ('O', [14, 17, 17, 17, 17, 17, 14]),
    ('P', [30, 17, 17, 30, 16, 16, 16]), ('Q', [14, 17, 17, 17, 21, 18, 13]), ('R', [30, 17, 17, 30, 20, 18, 17]),
    ('S', [15, 16, 16, 14, 1, 1, 30]), ('T', [31, 4, 4, 4, 4, 4, 4]), ('U', [17, 17, 17, 17, 17, 17, 14]),
    ('V', [17, 17, 17, 17, 17, 10, 4]), ('W', [17, 17, 17, 21, 21, 21, 10]), ('X', [17, 17, 10, 4, 10, 17, 17]),
    ('Y', [17, 17, 10, 4, 4, 4, 4]), ('Z', [31, 1, 2, 4, 8, 16, 31]), ('&', [12, 18, 20, 8, 21, 18, 13]),
    ('0', [14, 17, 19, 21, 25, 17, 14]), ('1', [4, 12, 4, 4, 4, 4, 14]), ('2', [14, 17, 1, 2, 4, 8, 31]),
    ('5', [31, 16, 30, 1, 1, 17, 14]), ('9', [14, 17, 17, 15, 1, 2, 12]),
];

/// How wide a line of text is, `size` quarter cells to a stroke.
pub fn wide(text: &str, size: i16) -> i16 {
    text.chars().map(|c| if c == ' ' { 4 } else { 6 }).sum::<i16>() * size - size
}

/// Text standing out from `o` to `o - proud`, its middle at `a` and its foot at `y`, read from the street.
pub fn text(b: &mut Builder, line: &str, kind: Kind, [a, y, o]: [i16; 3], size: i16, proud: i16, levels: u8) {
    if b.is_mirrored() {
        // A mirrored house has its name the right way round.
        return b.flip(f32::from(a), |b| text(b, line, kind, [0, y, o], size, proud, levels));
    }
    // Seen from the street, `a` runs to the left.
    let mut pen = a + wide(line, size) / 2;
    for c in line.chars() {
        let Some((_, rows)) = LETTERS.iter().find(|(l, _)| *l == c) else {
            pen -= 4 * size;
            continue;
        };
        for (r, bits) in rows.iter().enumerate() {
            let mut x = 0;
            while x < 5 {
                let from = x;
                while x < 5 && bits >> (4 - x) & 1 != 0 {
                    x += 1;
                }
                if x > from {
                    let low = y + (6 - r as i16) * size;
                    b.put(Solid::new(kind, [pen - x * size, pen - from * size], [low, low + size], [o - proud, o]).fine().seen(levels));
                }
                x += 1;
            }
        }
        pen -= 6 * size;
    }
}

/// Text laid in a floor at height `y`, read by who comes in from low `o`.
pub fn floor(b: &mut Builder, line: &str, kind: Kind, [a, y, o]: [i16; 3], size: i16) {
    if b.is_mirrored() {
        return b.flip(f32::from(a), |b| floor(b, line, kind, [0, y, o], size));
    }
    let mut pen = a + wide(line, size) / 2;
    for c in line.chars() {
        let Some((_, rows)) = LETTERS.iter().find(|(l, _)| *l == c) else {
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

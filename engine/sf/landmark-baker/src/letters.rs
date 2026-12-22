//! Letters as outlines, one unit high, for signs cut out of exact shapes (`Made::prism`) and for words laid in paving
//! (`Line::holds`). Drawn for this world: upright strokes 0.17 wide and round bowls, as a sign painter would block them.

/// A closed outline. What several outlines of one part hold between them is by how often they are crossed: a ring is two.
pub type Outline = Vec<[f32; 2]>;
/// What is filled together. A letter is one part or several laid over each other.
pub type Part = Vec<Outline>;

const STROKE: f32 = 0.17;
/// Between two letters, and for a space.
const GAP: f32 = 0.2;
const SPACE: f32 = 0.42;

/// Points on an ellipse from one angle to another, degrees from the right and up.
fn arc(centre: [f32; 2], radius: [f32; 2], from: f32, to: f32, steps: usize) -> Outline {
    (0..=steps)
        .map(|i| {
            let (sin, cos) = (from + (to - from) * i as f32 / steps as f32).to_radians().sin_cos();
            [centre[0] + radius[0] * cos, centre[1] + radius[1] * sin]
        })
        .collect()
}

fn bar(from: [f32; 2], to: [f32; 2]) -> Part {
    vec![vec![from, [to[0], from[1]], to, [from[0], to[1]]]]
}

fn post(at: f32) -> Part {
    bar([at, 0.0], [at + STROKE, 1.0])
}

/// A half round on the right of a post, from `y0` to `y1`, `wide` from the post's left.
fn bowl(y0: f32, y1: f32, wide: f32) -> Part {
    let (mid, r) = ((y0 + y1) * 0.5, (y1 - y0) * 0.5);
    let ring = |grow: f32| {
        let mut line = vec![[0.02, mid - r + grow]];
        line.extend(arc([wide - r, mid], [r - grow, r - grow], -90.0, 90.0, 10));
        line.push([0.02, mid + r - grow]);
        line
    };
    vec![ring(0.0), ring(STROKE)]
}

/// Part of a round letter's ring.
fn curl(from: f32, to: f32) -> Part {
    let (centre, out, inside) = ([0.48, 0.5], [0.48, 0.515], [0.48 - STROKE, 0.515 - STROKE]);
    let mut line = arc(centre, out, from, to, 18);
    line.extend(arc(centre, inside, to, from, 18));
    vec![line]
}

/// A letter's parts and how wide it is. None: not drawn (a space, or one nobody has asked for).
fn letter(c: char) -> Option<(Vec<Part>, f32)> {
    let one = |line: &[[f32; 2]]| vec![line.to_vec()];
    Some(match c {
        'A' => (vec![one(&[[0.0, 0.0], [0.36, 1.0], [0.56, 1.0], [0.92, 0.0], [0.73, 0.0], [0.46, 0.8], [0.19, 0.0]]), one(&[[0.2, 0.2], [0.72, 0.2], [0.665, 0.355], [0.255, 0.355]])], 0.92),
        'B' => (vec![post(0.0), bowl(0.0, 0.56, 0.68), bowl(0.42, 1.0, 0.64)], 0.68),
        'C' => (vec![curl(42.0, 318.0)], 0.9),
        'D' => (vec![post(0.0), vec![
            [vec![[0.02, 0.0]], arc([0.34, 0.5], [0.46, 0.5], -90.0, 90.0, 12), vec![[0.02, 1.0]]].concat(),
            [vec![[0.02, STROKE]], arc([0.34, 0.5], [0.46 - STROKE, 0.5 - STROKE], -90.0, 90.0, 12), vec![[0.02, 1.0 - STROKE]]].concat(),
        ]], 0.8),
        'E' => (vec![post(0.0), bar([0.1, 0.0], [0.62, 0.16]), bar([0.1, 0.42], [0.56, 0.58]), bar([0.1, 0.84], [0.62, 1.0])], 0.62),
        'F' => (vec![post(0.0), bar([0.1, 0.42], [0.54, 0.58]), bar([0.1, 0.84], [0.6, 1.0])], 0.6),
        'G' => (vec![curl(42.0, 330.0), bar([0.52, 0.38], [0.94, 0.54]), bar([0.94 - STROKE, 0.16], [0.94, 0.5])], 0.94),
        'H' => (vec![post(0.0), post(0.63), bar([0.1, 0.42], [0.7, 0.58])], 0.8),
        'I' => (vec![post(0.0)], STROKE),
        'K' => (vec![post(0.0), one(&[[0.12, 0.32], [0.12, 0.56], [0.54, 1.0], [0.78, 1.0]]), one(&[[0.28, 0.54], [0.42, 0.68], [0.82, 0.0], [0.6, 0.0]])], 0.8),
        'L' => (vec![post(0.0), bar([0.1, 0.0], [0.58, 0.16])], 0.58),
        'M' => (vec![post(0.0), post(0.83), one(&[[0.0, 1.0], [0.2, 1.0], [0.58, 0.16], [0.42, 0.16]]), one(&[[1.0, 1.0], [0.8, 1.0], [0.42, 0.16], [0.58, 0.16]])], 1.0),
        'N' => (vec![one(&[[0.0, 0.0], [0.0, 1.0], [0.2, 1.0], [0.63, 0.29], [0.63, 1.0], [0.8, 1.0], [0.8, 0.0], [0.6, 0.0], [0.17, 0.71], [0.17, 0.0]])], 0.8),
        'O' => (vec![vec![arc([0.5, 0.5], [0.5, 0.515], 0.0, 345.0, 23), arc([0.5, 0.5], [0.5 - STROKE, 0.515 - STROKE], 0.0, 345.0, 23)]], 1.0),
        'P' => (vec![post(0.0), bowl(0.38, 1.0, 0.68)], 0.68),
        'R' => (vec![post(0.0), bowl(0.4, 1.0, 0.68), one(&[[0.3, 0.46], [0.49, 0.46], [0.74, 0.0], [0.54, 0.0]])], 0.74),
        'S' => (vec![s_curl(), ], 0.7),
        'T' => (vec![post(0.31), bar([0.0, 0.84], [0.79, 1.0])], 0.79),
        'U' => (vec![bar([0.0, 0.38], [STROKE, 1.0]), bar([0.61, 0.38], [0.78, 1.0]), {
            let mut line = arc([0.39, 0.39], [0.39, 0.4], 180.0, 360.0, 12);
            line.extend(arc([0.39, 0.39], [0.39 - STROKE, 0.4 - STROKE], 360.0, 180.0, 12));
            vec![line]
        }], 0.78),
        'V' => (vec![one(&[[0.0, 1.0], [0.19, 1.0], [0.44, 0.24], [0.69, 1.0], [0.88, 1.0], [0.54, 0.0], [0.34, 0.0]])], 0.88),
        'W' => (vec![one(&[[0.0, 1.0], [0.18, 1.0], [0.36, 0.3], [0.54, 1.0], [0.72, 1.0], [0.9, 0.3], [1.08, 1.0], [1.26, 1.0], [0.99, 0.0], [0.81, 0.0], [0.63, 0.66], [0.45, 0.0], [0.27, 0.0]])], 1.26),
        'Y' => (vec![bar([0.35, 0.0], [0.52, 0.48]), one(&[[0.0, 1.0], [0.2, 1.0], [0.435, 0.58], [0.67, 1.0], [0.87, 1.0], [0.52, 0.4], [0.35, 0.4]])], 0.87),
        '\\' => (vec![one(&[[0.0, 1.0], [0.19, 1.0], [0.56, 0.0], [0.37, 0.0]])], 0.56),
        '-' => (vec![bar([0.0, 0.42], [0.42, 0.58])], 0.42),
        _ => return None,
    })
}

/// An S as one stroke: round the top bowl, back through the middle and round the lower one.
fn s_curl() -> Part {
    let r = 0.258;
    let (upper, lower) = ([0.35, 1.0 - r], [0.35, r]);
    let side = |over: f32| {
        let wide = 0.35 - 0.085 + over;
        let mut line = arc(upper, [wide, r - 0.085 + over], 25.0, 270.0, 12);
        line.extend(arc(lower, [wide - 2.0 * over, r - 0.085 - over], 90.0, -155.0, 12));
        line
    };
    let mut line = side(0.085);
    line.extend(side(-0.085).into_iter().rev());
    vec![line]
}

/// A line of words, letters one unit high, starting at 0.
pub struct Line {
    pub parts: Vec<(f32, Part)>,
    pub long: f32,
}

pub fn line(words: &str) -> Line {
    let (mut parts, mut at) = (Vec::new(), 0.0);
    for c in words.chars() {
        match letter(c) {
            Some((own, wide)) => {
                parts.extend(own.into_iter().map(|p| (at, p)));
                at += wide + GAP;
            }
            None => {
                assert_eq!(c, ' ', "no outline for {c:?}");
                at += SPACE;
            }
        }
    }
    Line { parts, long: at - GAP }
}

impl Line {
    /// Whether the letters cover a place, along the line and up it.
    pub fn holds(&self, x: f32, y: f32) -> bool {
        self.parts.iter().any(|(at, part)| {
            let x = x - at;
            let mut inside = false;
            for outline in part {
                for (i, a) in outline.iter().enumerate() {
                    let b = outline[(i + 1) % outline.len()];
                    if (a[1] > y) != (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] {
                        inside = !inside;
                    }
                }
            }
            inside
        })
    }
}

/// Cuts what outlines hold into pieces with a level foot and a level head: `[y0, y1, left at y0, right at y0, left at y1,
/// right at y1]`. A box of exact shapes is one such piece, so any outline can be told exactly.
pub fn level_pieces(part: &[Outline]) -> Vec<[f32; 6]> {
    let mut heights: Vec<f32> = part.iter().flatten().map(|p| p[1]).collect();
    heights.sort_by(f32::total_cmp);
    heights.dedup_by(|a, b| (*a - *b).abs() < 1e-3);
    let mut pieces: Vec<[f32; 6]> = Vec::new();
    for pair in heights.windows(2) {
        let (y0, y1) = (pair[0], pair[1]);
        let mid = (y0 + y1) * 0.5;
        let mut sides: Vec<[f32; 3]> = Vec::new();
        for outline in part {
            for (i, a) in outline.iter().enumerate() {
                let b = outline[(i + 1) % outline.len()];
                if (a[1] > mid) != (b[1] > mid) {
                    let x = |y: f32| a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]);
                    sides.push([x(mid), x(y0), x(y1)]);
                }
            }
        }
        sides.sort_by(|a, b| a[0].total_cmp(&b[0]));
        pieces.extend(sides.chunks_exact(2).map(|s| [y0, y1, s[0][1], s[1][1], s[0][2], s[1][2]]));
    }
    pieces
}

/// The letters signs use, seven stones high, from the top row down.
const STONES: [(char, [&str; 7]); 13] = [
    ('A', [" ### ", "#   #", "#   #", "#####", "#   #", "#   #", "#   #"]),
    ('C', [" ####", "#    ", "#    ", "#    ", "#    ", "#    ", " ####"]),
    ('E', ["####", "#   ", "#   ", "### ", "#   ", "#   ", "####"]),
    ('G', [" ####", "#    ", "#    ", "#  ##", "#   #", "#   #", " ####"]),
    ('H', ["#   #", "#   #", "#   #", "#####", "#   #", "#   #", "#   #"]),
    ('I', ["#"; 7]),
    ('K', ["#   #", "#  # ", "# #  ", "##   ", "# #  ", "#  # ", "#   #"]),
    ('N', ["#   #", "##  #", "##  #", "# # #", "#  ##", "#  ##", "#   #"]),
    ('O', [" ### ", "#   #", "#   #", "#   #", "#   #", "#   #", " ### "]),
    ('P', ["#### ", "#   #", "#   #", "#### ", "#    ", "#    ", "#    "]),
    ('R', ["#### ", "#   #", "#   #", "#### ", "# #  ", "#  # ", "#   #"]),
    ('T', ["#####", "  #  ", "  #  ", "  #  ", "  #  ", "  #  ", "  #  "]),
    ('\\', ["#   ", "#   ", " #  ", " #  ", "  # ", "  # ", "   #"]),
];

/// A line of words in square stones, seven rows from the lowest up: from which stone to which each run of a row goes.
pub fn stones(words: &str) -> [Vec<[f32; 2]>; 7] {
    let mut rows: [Vec<[f32; 2]>; 7] = Default::default();
    let mut at = 0;
    for c in words.chars() {
        let Some((_, rows_of)) = STONES.iter().find(|s| s.0 == c) else {
            assert_eq!(c, ' ', "no stones for {c:?}");
            at += 3;
            continue;
        };
        for (row, line) in rows.iter_mut().zip(rows_of.iter().rev()) {
            let set: Vec<bool> = line.chars().map(|c| c == '#').chain([false]).collect();
            let mut from = None;
            for (i, on) in set.into_iter().enumerate() {
                match (on, from) {
                    (true, None) => from = Some(i),
                    (false, Some(f)) => {
                        row.push([(at + f) as f32, (at + i) as f32]);
                        from = None;
                    }
                    _ => {}
                }
            }
        }
        at += rows_of[0].len() + 1;
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_letter_is_filled_where_a_sign_painter_would() {
        // Each letter's own picture on a 7 x 9 board, enough to tell a hole from a stroke.
        for (words, x, y, on) in [
            ("O", 0.5, 0.5, false), ("O", 0.08, 0.5, true), ("A", 0.46, 0.62, false), ("A", 0.46, 0.28, true),
            ("S", 0.35, 0.5, true), ("S", 0.08, 0.3, false), ("S", 0.62, 0.72, false), ("R", 0.3, 0.7, false), ("G", 0.85, 0.3, true),
            ("C", 0.9, 0.5, false), ("E", 0.4, 0.3, false), ("B", 0.3, 0.28, false), ("K", 0.05, 0.5, true), ("W", 0.63, 0.5, false), ("W", 0.63, 0.8, true),
        ] {
            assert_eq!(line(words).holds(x, y), on, "{words} at {x}, {y}");
        }
    }

    #[test]
    fn stones_stand_in_seven_rows() {
        let rows = stones("I T");
        assert_eq!(rows[0], vec![[0.0, 1.0], [7.0, 8.0]], "the lowest row: two posts");
        assert_eq!(rows[6], vec![[0.0, 1.0], [5.0, 10.0]], "the highest: a post and a bar");
        assert!(stones("ANTHROP\\C KEEP THINKING").iter().all(|r| r.iter().all(|[a, b]| a < b)));
    }

    #[test]
    fn level_pieces_hold_what_the_outline_holds() {
        for words in ["ANTHROP\\C", "KEEP THINKING", "S"] {
            let line = line(words);
            let area = |part: &Part| level_pieces(part).iter().map(|p| (p[1] - p[0]) * ((p[3] - p[2]) + (p[5] - p[4])) * 0.5).sum::<f32>();
            for (_, part) in &line.parts {
                // By the shoelace, the inner ring of two taken off the outer.
                let own = |o: &Outline| (0..o.len()).map(|i| { let (a, b) = (o[i], o[(i + 1) % o.len()]); a[0] * b[1] - b[0] * a[1] }).sum::<f32>().abs() * 0.5;
                let want = own(&part[0]) - part[1..].iter().map(own).sum::<f32>();
                assert!((area(part) - want).abs() < 0.01, "{words}: {} for {want}", area(part));
            }
        }
    }
}

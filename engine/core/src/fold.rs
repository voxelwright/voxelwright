//! What was done to a world's cells, as the last word on each (#2447).
//!
//! A shared world is kept as all that was done to it, and whoever joins is told all of it. Most of that is worth
//! nothing: a fire writes one burnt cell at a time, rubble lies down and is moved again. One evening's grass fire was
//! 5.7 million rows of one cell, 122 MB; as the last word on each cell, joined where neighbours are alike, it is
//! 884 thousand rows. Rows are put here in the order they were done. What the last of them said is taken out again
//! by box, as records of the solver's own `EDIT`, each within one 64³ sector, so a page that hears one makes one place again.

use crate::bodies::EDIT;
use crate::hash::FastMap;

/// Cells in a line along x that are one kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Span {
    x0: i32,
    x1: i32,
    kind: i32,
}

/// The last word on each cell anything was said of.
#[derive(Default)]
pub struct LastWords {
    /// By line `[y, z]`: spans in order of x, none over another, and none beside one of its own kind.
    lines: FastMap<[i32; 2], Vec<Span>>,
}

impl LastWords {
    /// The cells from `x0` up to `x1` of a line are `kind` now, whatever was said of them before.
    pub fn put(&mut self, x0: i32, x1: i32, y: i32, z: i32, kind: i32) {
        if x0 >= x1 {
            return;
        }
        let line = self.lines.entry([y, z]).or_default();
        let from = line.partition_point(|s| s.x1 < x0);
        let (mut to, mut new, mut left, mut right) = (from, Span { x0, x1, kind }, None, None);
        while let Some(&s) = line.get(to).filter(|s| s.x0 <= x1) {
            if s.kind == kind {
                new.x0 = new.x0.min(s.x0);
                new.x1 = new.x1.max(s.x1);
            } else {
                if s.x0 < x0 {
                    left = Some(Span { x1: x0, ..s });
                }
                if s.x1 > x1 {
                    right = Some(Span { x0: x1, ..s });
                }
            }
            to += 1;
        }
        // One for one is what most rows are, and costs no move of the rest of the line.
        if to == from + 1 && left.is_none() && right.is_none() {
            line[from] = new;
        } else {
            line.splice(from..to, [left, Some(new), right].into_iter().flatten());
        }
    }

    /// Takes out what was said of the cells of a box, and adds it to `out` as `EDIT` records: the tag, how many words
    /// follow, the box round the rows, and the rows.
    pub fn take(&mut self, low: [i32; 3], high: [i32; 3], out: &mut Vec<i32>) {
        let mut rows: Vec<([i32; 3], [i32; 2], Span)> = Vec::new();
        let side = |a: usize| (high[a] as i64 - low[a] as i64).max(0) as u64;
        let mut cut = |key: [i32; 2], line: &mut Vec<Span>| {
            let from = line.partition_point(|s| s.x1 <= low[0]);
            let to = from + line[from..].partition_point(|s| s.x0 < high[0]);
            if from == to {
                return;
            }
            let (first, last) = (line[from], line[to - 1]);
            for s in &line[from..to] {
                let (mut x, end) = (s.x0.max(low[0]), s.x1.min(high[0]));
                while x < end {
                    let next = ((x >> 6) as i64 + 1).saturating_mul(64).min(end as i64) as i32;
                    rows.push(([x >> 6, key[1] >> 6, key[0] >> 6], key, Span { x0: x, x1: next, kind: s.kind }));
                    x = next;
                }
            }
            let left = (first.x0 < low[0]).then_some(Span { x1: low[0], ..first });
            let right = (last.x1 > high[0]).then_some(Span { x0: high[0], ..last });
            line.splice(from..to, [left, right].into_iter().flatten());
        };
        if side(1).saturating_mul(side(2)) < self.lines.len() as u64 {
            for y in low[1]..high[1] {
                for z in low[2]..high[2] {
                    if let Some(line) = self.lines.get_mut(&[y, z]) {
                        cut([y, z], line);
                    }
                }
            }
        } else {
            self.lines.retain(|&key, line| {
                if (low[1]..high[1]).contains(&key[0]) && (low[2]..high[2]).contains(&key[1]) {
                    cut(key, line);
                }
                !line.is_empty()
            });
        }
        rows.sort_unstable_by_key(|(sector, line, s)| (*sector, *line, s.x0));
        for of in rows.chunk_by(|a, b| a.0 == b.0) {
            let mut round = [i32::MAX, i32::MAX, i32::MAX, i32::MIN, i32::MIN, i32::MIN];
            for (_, [y, z], s) in of {
                for (a, (lo, hi)) in [(s.x0, s.x1), (*y, y + 1), (*z, z + 1)].into_iter().enumerate() {
                    round[a] = round[a].min(lo);
                    round[a + 3] = round[a + 3].max(hi);
                }
            }
            out.extend([EDIT as i32, (6 + of.len() * 5) as i32]);
            out.extend(round);
            for (_, [y, z], s) in of {
                out.extend([s.x0, s.x1, *y, *z, s.kind]);
            }
        }
    }

    /// Whether nothing is said of any cell.
    pub fn is_empty(&self) -> bool {
        self.lines.values().all(|line| line.is_empty())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hash::hash3;
    use std::collections::BTreeMap;

    const ALL: ([i32; 3], [i32; 3]) = ([i32::MIN; 3], [i32::MAX; 3]);

    /// The rows of records, each held to its own box and to one sector.
    fn rows_of(words: &[i32]) -> Vec<[i32; 5]> {
        let (mut at, mut rows) = (0, Vec::new());
        while at < words.len() {
            assert_eq!(words[at], EDIT as i32);
            let end = at + 2 + words[at + 1] as usize;
            let b = &words[at + 2..at + 8];
            assert!((0..3).all(|a| b[a] >> 6 == (b[a + 3] - 1) >> 6), "a record is within one sector: {b:?}");
            for r in words[at + 8..end].as_chunks::<5>().0 {
                assert!(r[0] < r[1] && r[0] >= b[0] && r[1] <= b[3] && r[2] >= b[1] && r[2] < b[4] && r[3] >= b[2] && r[3] < b[5]);
                rows.push(*r);
            }
            at = end;
        }
        rows
    }

    fn paint(cells: &mut BTreeMap<[i32; 3], i32>, rows: &[[i32; 5]]) {
        for r in rows {
            for x in r[0]..r[1] {
                cells.insert([x, r[2], r[3]], r[4]);
            }
        }
    }

    #[test]
    fn the_last_word_on_a_cell_is_all_that_is_left() {
        let mut f = LastWords::default();
        f.put(0, 10, 5, 5, 7);
        f.put(3, 5, 5, 5, 0);
        f.put(4, 5, 5, 5, 7);
        let mut out = Vec::new();
        f.take(ALL.0, ALL.1, &mut out);
        assert_eq!(rows_of(&out), [[0, 3, 5, 5, 7], [3, 4, 5, 5, 0], [4, 10, 5, 5, 7]]);
        assert!(f.is_empty());
    }

    #[test]
    fn a_fire_told_a_cell_at_a_time_is_a_row_a_line() {
        let mut f = LastWords::default();
        for n in 0..64 * 64 {
            // Every cell of a patch, in no order.
            let n = (n * 1789) % (64 * 64);
            f.put(n % 64, n % 64 + 1, 3, n / 64, 1025);
        }
        let mut out = Vec::new();
        f.take(ALL.0, ALL.1, &mut out);
        assert_eq!(rows_of(&out).len(), 64);
    }

    #[test]
    fn taken_by_box_and_put_again_it_is_what_was_done_in_order() {
        let (mut f, mut done, mut told) = (LastWords::default(), BTreeMap::new(), BTreeMap::new());
        let r = |n: i32, k: i32, most: u32| (hash3(n, k, 0, 77) % most) as i32;
        for n in 0..4000 {
            let (x, y, z) = (r(n, 1, 160) - 80, r(n, 2, 12) - 6, r(n, 3, 90) - 45);
            let row = [x, x + 1 + r(n, 4, 9), y, z, r(n, 5, 3)];
            f.put(row[0], row[1], y, z, row[4]);
            paint(&mut done, &[row]);
            if n % 97 == 0 {
                // Something that must come after what was said of its cells: those are told first, and no others.
                let low = [r(n, 6, 160) - 80, r(n, 7, 12) - 6, r(n, 8, 90) - 45];
                let high = [low[0] + 40, low[1] + if n % 2 == 0 { 5 } else { 400 }, low[2] + 30];
                let mut out = Vec::new();
                f.take(low, high, &mut out);
                let rows = rows_of(&out);
                assert!(rows.iter().all(|r| r[0] >= low[0] && r[1] <= high[0] && r[2] >= low[1] && r[2] < high[1] && r[3] >= low[2] && r[3] < high[2]));
                paint(&mut told, &rows);
                for (c, k) in done.range([low[0], i32::MIN, i32::MIN]..[high[0], i32::MIN, i32::MIN]) {
                    if c[1] >= low[1] && c[1] < high[1] && c[2] >= low[2] && c[2] < high[2] {
                        assert_eq!(told.get(c), Some(k), "{c:?} at {n}");
                    }
                }
            }
        }
        let mut out = Vec::new();
        f.take(ALL.0, ALL.1, &mut out);
        paint(&mut told, &rows_of(&out));
        assert_eq!(told, done);
        assert!(f.is_empty());
    }
}

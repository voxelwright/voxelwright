//! What is drawn of a landmark and is no cell to the solver goes with the cells it is on (#3198).
//!
//! A landmark's shapes can be told in quarter cells (`landmark_shapes::QUARTERED`). A cell its surface only grazes, with its
//! middle outside, is drawn and is air to the solver. Nothing that takes solid cells away ever named those, and a monument
//! that had come down left its whole skin hanging, one cell thick.
use super::*;

/// The most cells looked at together: half a megabyte for each set of bits. A phone never gives memory back.
const MOST: i64 = 1 << 22;

/// A bit for each cell of a box.
struct Bits {
    low: [i32; 3],
    size: [usize; 3],
    /// Words in a row along x.
    across: usize,
    words: Vec<u64>,
}

impl Bits {
    fn new(low: [i32; 3], size: [usize; 3]) -> Self {
        let across = size[0].div_ceil(64);
        Self { low, size, across, words: vec![0; across * size[1] * size[2]] }
    }

    fn row(&self, y: usize, z: usize) -> usize {
        (y * self.size[2] + z) * self.across
    }

    fn fill(&mut self, x0: i32, x1: i32, y: i32, z: i32) {
        let row = self.row((y - self.low[1]) as usize, (z - self.low[2]) as usize);
        for x in x0 - self.low[0]..x1 - self.low[0] {
            let x = x as usize;
            self.words[row + x / 64] |= 1 << (x % 64);
        }
    }

    /// It and every cell beside one of it, over an edge or a corner too. What is past the box is nothing.
    fn grown(&self) -> Self {
        let [_, ny, nz] = self.size;
        let mut out = Self { words: self.words.clone(), ..*self };
        for row in out.words.chunks_exact_mut(self.across) {
            let mut before = 0;
            for i in 0..row.len() {
                let (was, after) = (row[i], row.get(i + 1).copied().unwrap_or(0));
                row[i] |= was << 1 | before >> 63 | was >> 1 | after << 63;
                before = was;
            }
        }
        // Then a layer's rows from their neighbours, then the layers from theirs.
        for (step, many) in [(self.across, nz), (self.across * nz, ny)] {
            let from = out.words.clone();
            for (i, word) in out.words.iter_mut().enumerate() {
                let at = i / step % many;
                if at > 0 { *word |= from[i - step]; }
                if at + 1 < many { *word |= from[i + step]; }
            }
        }
        out
    }

    fn each(&self, mut f: impl FnMut([i32; 3], usize, u64)) {
        for (i, &word) in self.words.iter().enumerate() {
            let (row, mut left) = (i / self.across, word);
            while left != 0 {
                let bit = left.trailing_zeros() as usize;
                left &= left - 1;
                let at = [i % self.across * 64 + bit, row / self.size[2], row % self.size[2]];
                f(std::array::from_fn(|a| self.low[a] + at[a] as i32), i, 1 << bit);
            }
        }
    }
}

impl Bodies {
    /// The air to clear with an edit, which is not in the world yet (or only empties, and just was): what lies against the
    /// cells it empties and against nothing that stays. Nothing but by a landmark drawn in quarter cells.
    pub(super) fn skin_of(&mut self, edit: &[Run]) -> Vec<Run> {
        let gone = || edit.iter().filter(|r| r.kind == 0 && r.x0 < r.x1);
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for r in gone() {
            lo = [lo[0].min(r.x0), lo[1].min(r.y), lo[2].min(r.z)];
            hi = [hi[0].max(r.x1), hi[1].max(r.y + 1), hi[2].max(r.z + 1)];
        }
        if lo[0] > hi[0] || !crate::bay::quarter_landmark_near(lo, hi) {
            return Vec::new();
        }
        let mut out = Vec::new();
        self.skin_in(edit, lo.map(|v| v - 1), hi.map(|v| v + 1), &mut out);
        out
    }

    /// The skin from `lo` to below `hi`, told from that box and a cell more each way. A big one is halved first.
    fn skin_in(&mut self, edit: &[Run], lo: [i32; 3], hi: [i32; 3], out: &mut Vec<Run>) {
        let (low, high) = (lo.map(|v| v - 1), hi.map(|v| v + 1));
        let meets = |r: &Run| r.x0 < high[0] && r.x1 > low[0] && (low[1]..high[1]).contains(&r.y) && (low[2]..high[2]).contains(&r.z);
        // An edit can take cells far apart: where it empties nothing there is nothing to look at.
        if !edit.iter().any(|r| r.kind == 0 && r.x0 < r.x1 && meets(r)) {
            return;
        }
        let long: [i64; 3] = std::array::from_fn(|a| i64::from(high[a]) - i64::from(low[a]));
        if long.iter().try_fold(1i64, |n, &v| n.checked_mul(v)).is_none_or(|n| n > MOST) {
            let part: Vec<Run> = edit.iter().copied().filter(meets).collect();
            let axis = (0..3).max_by_key(|&a| long[a]).unwrap_or(0);
            let half = lo[axis].midpoint(hi[axis]);
            let (mut below, mut over) = (hi, lo);
            (below[axis], over[axis]) = (half, half);
            self.skin_in(&part, lo, below, out);
            self.skin_in(&part, over, hi, out);
            return;
        }
        let size = long.map(|v| v as usize);
        let mut goes = Bits::new(low, size);
        let mut stays = Bits::new(low, size);
        for r in edit.iter().filter(|r| r.x0 < r.x1 && meets(r)) {
            let bits = if r.kind == 0 { &mut goes } else { &mut stays };
            bits.fill(r.x0.max(low[0]), r.x1.min(high[0]), r.y, r.z);
        }
        let mut skin = goes.grown();
        // What may hold the skin lies a cell further.
        skin.grown().each(|[x, y, z], i, bit| {
            if goes.words[i] & bit == 0 && self.ground.kind_no_alloc(x, y, z) != 0 {
                stays.words[i] |= bit;
            }
        });
        for ((s, g), h) in skin.words.iter_mut().zip(&goes.words).zip(&stays.grown().words) {
            *s &= !g & !h;
        }
        let from = out.len();
        skin.each(|at, _, _| {
            if (0..3).any(|a| at[a] < lo[a] || at[a] >= hi[a]) {
                return;
            }
            let [x, y, z] = at;
            match out[from..].last_mut() {
                Some(r) if r.x1 == x && r.y == y && r.z == z => r.x1 += 1,
                _ => out.push(Run { x0: x, x1: x + 1, y, z, kind: 0 }),
            }
        });
    }
}

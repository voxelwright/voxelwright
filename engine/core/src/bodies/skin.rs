//! What is drawn of a landmark and is no cell to the solver goes with the cells it is on (#3198).
//!
//! A landmark's shapes can be told in quarter cells (`landmark_shapes::QUARTERED`). A cell its surface only grazes, with its
//! middle outside, is drawn and is air to the solver. Nothing that takes solid cells away ever named those, and a monument
//! that had come down left its whole skin hanging, one cell thick.
use super::*;

/// The most words of bits in one set, of the three held at once: 512 KiB each, and 128 KiB on a phone, which never gives memory
/// back. Words and not cells: a row along x takes a whole word however short it is.
const fn most(tier: Tier) -> i64 {
    if matches!(tier, Tier::Phone) { 1 << 14 } else { 1 << 16 }
}

/// How many words a box of this many cells takes. None where that is past counting.
fn words(long: [i64; 3]) -> Option<i64> {
    (long[0].max(0) as u64).div_ceil(64).try_into().ok().and_then(|n: i64| n.checked_mul(long[1])).and_then(|n| n.checked_mul(long[2]))
}

/// A bit for each cell of a box. None is ever set past the end of a row.
#[derive(Clone)]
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
        #[cfg(test)]
        tests::made(across * size[1] * size[2]);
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

    /// Adds every cell beside one of it, over an edge or a corner too, in place. What is past the box is nothing.
    fn grow(&mut self) {
        let [nx, ny, nz] = self.size;
        // (The bits of a row's last word that are cells.)
        let last = u64::MAX >> ((64 - nx % 64) % 64);
        for row in self.words.chunks_exact_mut(self.across) {
            let mut before = 0;
            for i in 0..row.len() {
                let (was, after) = (row[i], row.get(i + 1).copied().unwrap_or(0));
                row[i] |= was << 1 | before >> 63 | was >> 1 | after << 63;
                before = was;
            }
            if let Some(word) = row.last_mut() { *word &= last; }
        }
        // Then a layer's rows from their neighbours, then the layers from theirs.
        for (step, many) in [(self.across, nz), (self.across * nz, ny)] {
            for block in self.words.chunks_exact_mut(step * many) {
                for i in 0..step {
                    let mut before = 0;
                    for at in (i..block.len()).step_by(step) {
                        let (was, after) = (block[at], block.get(at + step).copied().unwrap_or(0));
                        block[at] |= before | after;
                        before = was;
                    }
                }
            }
        }
    }

    /// The cell of a bit of a word.
    fn cell(&self, i: usize, bit: usize) -> [i32; 3] {
        let row = i / self.across;
        let at = [i % self.across * 64 + bit, row / self.size[2], row % self.size[2]];
        std::array::from_fn(|a| self.low[a] + at[a] as i32)
    }

    /// Leaves the cells that `keep` answers for.
    fn retain(&mut self, mut keep: impl FnMut([i32; 3]) -> bool) {
        for i in 0..self.words.len() {
            let mut left = self.words[i];
            while left != 0 {
                let bit = left.trailing_zeros() as usize;
                left &= left - 1;
                if !keep(self.cell(i, bit)) { self.words[i] &= !(1 << bit); }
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
            hi = [hi[0].max(r.x1), hi[1].max(r.y.saturating_add(1)), hi[2].max(r.z.saturating_add(1))];
        }
        if lo[0] > hi[0] || !crate::bay::quarter_landmark_near(lo, hi) {
            return Vec::new();
        }
        let mut out = Vec::new();
        self.skin_in(edit, lo.map(|v| v.saturating_sub(1)), hi.map(|v| v.saturating_add(1)), &mut out);
        out
    }

    /// The skin from `lo` to below `hi`, told from that box and a cell more each way. A big one is halved first.
    fn skin_in(&mut self, edit: &[Run], lo: [i32; 3], hi: [i32; 3], out: &mut Vec<Run>) {
        let (low, high) = (lo.map(|v| v.saturating_sub(1)), hi.map(|v| v.saturating_add(1)));
        let meets = |r: &Run| r.x0 < high[0] && r.x1 > low[0] && (low[1]..high[1]).contains(&r.y) && (low[2]..high[2]).contains(&r.z);
        // An edit can take cells far apart: where it empties nothing there is nothing to look at.
        if !edit.iter().any(|r| r.kind == 0 && r.x0 < r.x1 && meets(r)) {
            return;
        }
        let long: [i64; 3] = std::array::from_fn(|a| i64::from(high[a]) - i64::from(low[a]));
        if words(long).is_none_or(|n| n > most(self.tier)) {
            // (Copied only where there is less of it here.)
            let part: Vec<Run>;
            let edit = if edit.iter().all(meets) { edit } else {
                part = edit.iter().copied().filter(meets).collect();
                &part
            };
            let axis = (0..3).max_by_key(|&a| long[a]).unwrap_or(0);
            let half = lo[axis].midpoint(hi[axis]);
            let (mut below, mut over) = (hi, lo);
            (below[axis], over[axis]) = (half, half);
            self.skin_in(edit, lo, below, out);
            self.skin_in(edit, over, hi, out);
            return;
        }
        let size = long.map(|v| v as usize);
        let fill = |bits: &mut Bits, built: bool| {
            for r in edit.iter().filter(|r| (r.kind != 0) == built && r.x0 < r.x1 && meets(r)) {
                bits.fill(r.x0.max(low[0]), r.x1.min(high[0]), r.y, r.z);
            }
        };
        let mut goes = Bits::new(low, size);
        fill(&mut goes, false);
        let mut skin = goes.clone();
        skin.grow();
        // What may hold the skin lies a cell further.
        let mut stays = skin.clone();
        stays.grow();
        for (s, g) in stays.words.iter_mut().zip(&goes.words) { *s &= !g; }
        stays.retain(|[x, y, z]| self.ground.kind_no_alloc(x, y, z) != 0);
        fill(&mut stays, true);
        stays.grow();
        for ((s, g), h) in skin.words.iter_mut().zip(&goes.words).zip(&stays.words) {
            *s &= !g & !h;
        }
        drop((goes, stays));
        let from = out.len();
        skin.retain(|at| {
            if (0..3).all(|a| at[a] >= lo[a] && at[a] < hi[a]) {
                let [x, y, z] = at;
                match out[from..].last_mut() {
                    Some(r) if r.x1 == x && r.y == y && r.z == z => r.x1 += 1,
                    _ => out.push(Run { x0: x, x1: x + 1, y, z, kind: 0 }),
                }
            }
            true
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    thread_local!(static BIGGEST: Cell<usize> = const { Cell::new(0) });

    pub(super) fn made(words: usize) {
        BIGGEST.with(|b| b.set(b.get().max(words)));
    }

    /// A box three cells wide takes a word for each of its rows. Told by its cells it came to 8 MB a set (#3198).
    #[test]
    fn a_thin_box_keeps_to_the_words_it_may_take() {
        assert_eq!(words([3, 1024, 1024]), Some(1 << 20));
        assert_eq!(words([65, 2, 3]), Some(12));
        assert_eq!(words([i64::from(u32::MAX), i64::from(u32::MAX), i64::from(u32::MAX)]), None);
        for tier in [Tier::Phone, Tier::Tablet, Tier::Desktop] {
            let mut b = Bodies::new();
            b.set_budget(tier, 64, 128, 12_000);
            BIGGEST.with(|b| b.set(0));
            // A pole up, one across, and a cell at the far corner: a box of 1 x 1022 x 1022.
            let up = (0..1022).map(|y| Run { x0: 5000, x1: 5001, y: 2000 + y, z: 5000, kind: 0 });
            let along = (1..1022).map(|z| Run { x0: 5000, x1: 5001, y: 2000, z: 5000 + z, kind: 0 });
            let edit: Vec<Run> = up.chain(along).collect();
            let mut out = Vec::new();
            b.skin_in(&edit, [4999, 1999, 4999], [5002, 3023, 6023], &mut out);
            let most = most(tier) as usize;
            let took = BIGGEST.with(Cell::get);
            assert!(took > 0 && took <= most, "{took} words of {most} for {tier:?}");
            // The halves told apart make what one box would: every cell round the two poles, once.
            let cells: i64 = out.iter().map(|r| i64::from(r.x1 - r.x0)).sum();
            assert_eq!(cells, 3 * (1024 * 3 + 1021 * 3) - 2043);
        }
    }

    #[test]
    fn what_is_past_the_end_of_a_row_stays_nothing() {
        for nx in [1, 3, 63, 64, 65, 127, 130] {
            let mut bits = Bits::new([0; 3], [nx, 4, 5]);
            bits.fill(nx as i32 - 1, nx as i32, 1, 2);
            bits.grow();
            bits.grow();
            let (mut cells, mut past) = (0, 0);
            for (i, word) in bits.words.iter().enumerate() {
                for bit in (0..64).filter(|bit| word & 1 << bit != 0) {
                    cells += 1;
                    past += usize::from(i % bits.across * 64 + bit >= nx);
                }
            }
            // (From y 1 and z 2 two cells each way are all four layers and all five rows.)
            assert_eq!((cells, past), (nx.min(3) * 20, 0), "{nx} across");
        }
    }

    /// At the end of the numbers there is nothing further, and nothing to overflow.
    #[test]
    fn a_box_at_the_edge_of_the_numbers_is_told_too() {
        let mut b = Bodies::new();
        for v in [i32::MAX - 1, i32::MIN] {
            let edit = [Run { x0: v, x1: v + 1, y: v + 1, z: v + 1, kind: 0 }];
            assert!(b.skin_of(&edit).is_empty());
            // (What empties nothing of the box asked about has no sector built: the last of them has no end that is a number.)
            let (lo, hi, mut out) = ([v; 3], [v + 1; 3], Vec::new());
            b.skin_in(&[Run { x0: 0, x1: 1, y: 0, z: 0, kind: 0 }], lo.map(|v| v.saturating_sub(1)), hi.map(|v| v.saturating_add(1)), &mut out);
            assert!(out.is_empty());
        }
    }
}

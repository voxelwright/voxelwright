//! Putting the ground back as it was made (#2447, engine/mends.mjs): what of a box is not as its tiles, or the town's
//! rules, make it. Nothing is remembered of what a cell was before a shot: the ground is asked again.
use super::*;

impl Ground {
    /// Rows (x0, x1, y, z, kind) that put the cells of a box back to the ground's own, bottom up, added to `out`: a cell
    /// that is already so is in none. The box is what of `lo..hi` lies in the sector of its low corner. One sector is
    /// made without its edits and one read with them, whatever the box holds.
    pub(crate) fn mend_rows(&mut self, lo: [i32; 3], hi: [i32; 3], out: &mut Vec<i32>) {
        let side = SIDE as i32;
        let key = lo.map(|v| v.div_euclid(side));
        let hi: [i32; 3] = std::array::from_fn(|a| hi[a].min((key[a] + 1) * side));
        if (0..3).any(|a| lo[a] >= hi[a]) || !self.sector_edits.contains_key(&key) {
            return;
        }
        let size: [usize; 3] = std::array::from_fn(|a| (hi[a] - lo[a]) as usize);
        let now = self.region(lo, size);
        fill_of(&mut self.scratch, key[0], key[1], key[2], 0, std::iter::empty());
        let from = lo.map(|v| v.rem_euclid(side) as usize);
        for y in 0..size[1] {
            for z in 0..size[2] {
                let made = &self.scratch.cells[at_cell(from[0], from[1] + y, from[2] + z)..][..size[0]];
                let is = &now.cells[now.at(0, y, z)..][..size[0]];
                if made == is {
                    continue;
                }
                let mut x = 0;
                while x < size[0] {
                    if made[x] == is[x] {
                        x += 1;
                        continue;
                    }
                    let start = x;
                    while x < size[0] && made[x] != is[x] && made[x] == made[start] {
                        x += 1;
                    }
                    out.extend([lo[0] + start as i32, lo[0] + x as i32, lo[1] + y as i32, lo[2] + z as i32, crate::scratch::plain(made[start]) as i32]);
                }
            }
        }
    }
}

impl Bodies {
    /// The bodies that reach into a box of cells and have come to rest there as what is left of something: not a living
    /// thing, nothing held or on a joint. They go with the hole they came of. (Some rock where they lie for minutes and
    /// never sleep: one slow for its age is at rest.) And how many others do.
    fn ruins_in(&self, lo: [i32; 3], hi: [i32; 3]) -> (Vec<u32>, usize) {
        let (lo, hi) = (self.origin.corner(lo), self.origin.corner(hi));
        let meets = |a: V, b: V| (0..3).all(|k| a[k] < hi[k] && b[k] > lo[k]);
        let (mut ruins, mut other) = (Vec::new(), 0);
        for b in &self.list {
            let at = b.aabb();
            if !meets(at.min, at.max) {
                continue;
            }
            let rests = b.asleep || (b.age > 5.0 && dot(b.vel, b.vel) < 9.0 && dot(b.spin, b.spin) < 1.0);
            if rests && b.live.is_none() && !self.held(b.id) && !self.jointed(b.id) {
                ruins.push(b.id);
            } else {
                other += 1;
            }
        }
        other += self.ragdolls.iter().filter(|r| { let (a, b) = r.bounds(); meets(a, b) }).count();
        (ruins, other)
    }

    /// How many bodies reach into a box of cells that keep it as it is: a car, someone lying down, a piece that moves.
    pub(crate) fn bodies_in(&self, lo: [i32; 3], hi: [i32; 3]) -> usize {
        self.ruins_in(lo, hi).1
    }

    /// How many cells burn in a box of cells: the world's, and those of bodies there.
    pub(crate) fn burning_in(&self, lo: [i32; 3], hi: [i32; 3]) -> usize {
        let fire = &self.fire;
        let inside = |c: &[i32; 3]| (0..3).all(|a| c[a] >= lo[a] && c[a] < hi[a]);
        let (from, to) = (self.origin.corner(lo), self.origin.corner(hi));
        fire.alight.keys().chain(&fire.settled).chain(&fire.laying).filter(|c| inside(c)).count()
            + fire.dynamic_flames.iter().filter(|p| (0..3).all(|a| p[a] >= from[a] && p[a] < to[a])).count()
    }

    /// Takes away what lies at rest in a box of cells (`ruins_in`), each told as gone.
    pub(crate) fn clear_ruins(&mut self, lo: [i32; 3], hi: [i32; 3]) {
        for id in self.ruins_in(lo, hi).0 {
            self.clear_away(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What burns is counted where it burns, and nowhere else.
    #[test]
    fn burning_is_counted_in_its_box() {
        let mut b = Bodies::new();
        let (x, z) = (700, 4000);
        let top = crate::city::ground(x, z);
        let wood = crate::kinds::LEAVES as Kind;
        b.ground.push(Edit::Runs((0..6).map(|y| Run { x0: x, x1: x + 6, y: top + y, z, kind: wood }).collect()), false, None);
        b.ignite([x + 3, top + 3, z], 4, false);
        let all = b.fire.burning();
        assert!(all > 0, "it burns");
        assert_eq!(b.burning_in([x - 16, top - 16, z - 16], [x + 22, top + 22, z + 17]), all);
        assert_eq!(b.burning_in([x + 30, top - 16, z - 16], [x + 60, top + 22, z + 17]), 0);
    }

    /// A blast in the town's ground and what was put on it: the rows put every cell back as it was, and only those.
    #[test]
    fn mend_rows_are_what_was_there_before() {
        let mut b = Bodies::new();
        let (x, z) = (700, 4000);
        let top = crate::city::ground(x, z);
        let (lo, hi) = ([x - 40, top - 40, z - 40], [x + 40, top + 40, z + 40]);
        let size = [80; 3];
        let before = b.ground.region(lo, size).cells;
        b.ground.push(Edit::Ball { centre: [x, top, z], radius: 10, kind: 0 }, false, None);
        b.ground.push(Edit::Runs(vec![Run { x0: x - 5, x1: x + 9, y: top + 20, z, kind: 7 }]), false, None);
        let hurt = b.ground.region(lo, size).cells;
        let gone = hurt.iter().zip(&before).filter(|(a, b)| a != b).count();
        assert!(gone > 500, "the blast did something: {gone}");
        let mut rows = Vec::new();
        let side = SIDE as i32;
        for sx in lo[0].div_euclid(side)..=(hi[0] - 1).div_euclid(side) {
            for sy in lo[1].div_euclid(side)..=(hi[1] - 1).div_euclid(side) {
                for sz in lo[2].div_euclid(side)..=(hi[2] - 1).div_euclid(side) {
                    let low = [sx * side, sy * side, sz * side];
                    let l: [i32; 3] = std::array::from_fn(|a| low[a].max(lo[a]));
                    b.ground.mend_rows(l, hi, &mut rows);
                }
            }
        }
        let cells: usize = rows.chunks(5).map(|r| (r[1] - r[0]) as usize).sum();
        assert_eq!(cells, gone, "a row for each changed cell and no other");
        let back = rows.chunks(5).map(|r| Run { x0: r[0], x1: r[1], y: r[2], z: r[3], kind: r[4] as Kind }).collect();
        b.ground.push(Edit::Runs(back), false, None);
        assert!(b.ground.region(lo, size).cells == before, "every cell is what it was");
        let mut none = Vec::new();
        b.ground.mend_rows([x, top - 1, z], hi, &mut none);
        assert!(none.is_empty(), "what is as it was made needs nothing");
    }
}

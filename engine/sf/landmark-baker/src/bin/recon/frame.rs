//! Fit the room side of the frontage. These are ordinary finished members.
//! The steelwork and movement joints below must be buried even behind glazing.
use super::*;
use std::collections::HashMap;

pub(super) struct Front {
    depth: usize,
    width: usize,
    along_x: bool,
    reverse: bool,
    first: Vec<usize>,
}

impl Front {
    pub fn new(r: &Region, inward: i32) -> Self {
        let [nx, ny, nz] = r.size;
        let along_x = inward.abs() == 1;
        let (depth, width) = if along_x { (nx, nz) } else { (nz, nx) };
        let mut f = Self {
            depth,
            width,
            along_x,
            reverse: inward < 0,
            first: vec![depth; ny * width],
        };
        for row in 0..ny * width {
            f.first[row] = (0..depth)
                .find(|&x| r.cells[f.cell(x, row)] != 0)
                .unwrap_or(depth);
        }
        f
    }

    fn cell(&self, x: usize, row: usize) -> usize {
        let x = if self.reverse { self.depth - 1 - x } else { x };
        if self.along_x {
            row * self.depth + x
        } else {
            (row / self.width * self.depth + x) * self.width + row % self.width
        }
    }

    fn behind(&self, i: usize) -> bool {
        let (x, row) = if self.along_x {
            (i % self.depth, i / self.depth)
        } else {
            (
                i / self.width % self.depth,
                i / (self.width * self.depth) * self.width + i % self.width,
            )
        };
        let x = if self.reverse { self.depth - 1 - x } else { x };
        x > self.first[row]
    }

    // Square 20 cm posts on 60 cm centres from the lower slab to the
    // underside of the bay. Set back past the deepest part of the shop
    // and carry the feet across a gap above the two-cell ground slab.
    pub fn posts(
        &self,
        r: &mut Region,
        grade: usize,
        slab: usize,
        allowed: &dyn Fn(usize) -> bool,
    ) {
        for z in (0..self.width).filter(|z| z % 6 < 2) {
            let mut back = 0;
            for y in grade + 4..slab {
                let row = y * self.width + z;
                let x = self.first[row];
                if x == self.depth {
                    continue;
                }
                let cell = r.cells[self.cell(x, row)];
                if material(cell) == EARTH {
                    continue;
                }
                back = back.max(x);
            }
            if back == 0 || back + 10 >= self.depth {
                continue;
            }
            for x in back + 1..=back + 2 {
                let at = |y| self.cell(x, y * self.width + z);
                if !(grade..slab).all(|y| {
                    r.cells[at(y)] != 0 || (allowed(at(y)) && (y < grade + 4 || self.behind(at(y))))
                }) {
                    continue;
                }
                for y in grade..(slab + 2).min(r.size[1]) {
                    let i = at(y);
                    if r.cells[i] == 0 && allowed(i) {
                        // A bright wall tint makes curtains of light behind the glass.
                        r.cells[i] = kind(CONCRETE, 14);
                    }
                }
            }
        }
    }

    // An exposed return may only continue the finish of the adjoining
    // trim around a diagonal corner. A short foot must meet solid material
    // below a set-back detail. Never bridge across an opening with steel.
    fn contact(
        &self,
        r: &Region,
        top: usize,
        allowed: &dyn Fn(usize) -> bool,
    ) -> Option<(usize, usize, u16)> {
        let layer = self.width * self.depth;
        if !self.behind(top)
            || top / layer < 8
            || matches!(material(r.cells[top]), EARTH | GLASS | 0)
        {
            return None;
        }
        for step in 1..=7 {
            let i = top - step * layer;
            if r.cells[i] != 0 {
                return (step >= 2 && !matches!(material(r.cells[i]), GLASS | EARTH)).then_some((
                    i,
                    top,
                    kind(WOOD, (r.cells[top] >> 8) as u8),
                ));
            }
            if !allowed(i) {
                break;
            }
        }
        None
    }

    fn elbow(&self, r: &Region, i: usize, allowed: &dyn Fn(usize) -> bool) -> Option<u16> {
        if !allowed(i) || !self.behind(i) || r.cells[i] != 0 {
            return None;
        }
        let layer = self.width * self.depth;
        for j in neighbours(i, r.size).filter(|&j| j / layer == i / layer) {
            let k = r.cells[j];
            if matches!(material(k), WOOD | PLASTER)
                && neighbours(i, r.size).any(|p| {
                    p / layer == i / layer && p.abs_diff(i) != j.abs_diff(i) && r.cells[p] == k
                })
            {
                return Some(k);
            }
        }
        // At a mitred end an isolated finish cell can touch the return
        // at just one corner. Continue its own tint one step straight back.
        let step = if self.along_x { 1 } else { self.width as isize };
        let nose = i.wrapping_add_signed(if self.reverse { step } else { -step });
        if neighbours(i, r.size).any(|p| p == nose)
            && matches!(material(r.cells[nose]), WOOD | PLASTER)
            && neighbours(nose, r.size).all(|p| r.cells[p] == 0)
            && neighbours(i, r.size)
                .any(|p| p != nose && matches!(material(r.cells[p]), WOOD | PLASTER | CONCRETE))
        {
            return Some(r.cells[nose]);
        }
        None
    }

    pub fn finish(&self, r: &mut Region, loose: &[bool], allowed: &dyn Fn(usize) -> bool) {
        let layer = self.width * self.depth;
        let mut left = loose.to_vec();
        'piece: for i in 0..left.len() {
            if !left[i] {
                continue;
            }
            let mut cells = vec![i];
            left[i] = false;
            let mut j = 0;
            while j < cells.len() {
                for p in neighbours(cells[j], r.size) {
                    if left[p] {
                        left[p] = false;
                        cells.push(p);
                    }
                }
                j += 1;
            }
            for &top in &cells {
                if let Some((base, end, k)) = self.contact(r, top, allowed)
                    && !loose[base]
                {
                    for p in (base + layer..end).step_by(layer) {
                        r.cells[p] = k;
                    }
                    continue 'piece;
                }
            }
            for &p in &cells {
                for j in neighbours(p, r.size) {
                    if let Some(k) = self.elbow(r, j, allowed)
                        && neighbours(j, r.size).any(|n| {
                            !loose[n] && matches!(material(r.cells[n]), WOOD | PLASTER | CONCRETE)
                        })
                    {
                        r.cells[j] = k;
                        continue 'piece;
                    }
                }
            }
        }
    }

    // Derive permissible finishes from the input, independently of repair
    // records. A foot is one uninterrupted run, never isolated pixels.
    pub fn match_finish(&self, r: &mut Region, after: &[u16], allowed: &dyn Fn(usize) -> bool) {
        let layer = self.width * self.depth;
        let mut additions = Vec::new();
        for (i, &got) in after.iter().enumerate() {
            if got == 0 || r.cells[i] != 0 {
                continue;
            }
            if self.elbow(r, i, allowed) == Some(got) {
                additions.push((i, got));
            }
            if material(got) == WOOD
                && i + layer < after.len()
                && let Some((a, b, k)) = self.contact(r, i + layer, allowed)
                && (a + layer..b).step_by(layer).all(|j| after[j] == k)
            {
                additions.extend((a + layer..b).step_by(layer).map(|j| (j, k)));
            }
        }
        for (i, k) in additions {
            r.cells[i] = k;
        }
    }
}

// Follow the solver's own load paths. A lateral joint uses the stronger
// end. A vertical joint needs a strong bearing underneath. At a finished
// jamb or a pane, interrupt the largest buried branch feeding the load.
pub(super) fn distribute(r: &mut Region, seen: &[bool]) {
    let layer = r.size[0] * r.size[2];
    let mut cuts = Vec::new();
    for _ in 0..180 {
        let Some(mut edges) = support::bearings(r) else {
            break;
        };
        edges.sort_by_key(|b| b.holder);
        let mut pending = Vec::new();
        let mut columns = HashSet::new();
        let hidden = |i: usize, k: u16| !seen[i] && !matches!(material(k), GLASS | EARTH);
        for &b in &edges {
            let (p, q) = (b.holder, b.cell);
            let vertical = p + layer == q;
            let limit = b.limit(r);
            if b.load <= limit {
                continue;
            }
            if let Some(t) = [p, q].into_iter().find(|&i| {
                (i == p || !vertical) && material(r.cells[i]) != STEEL && hidden(i, r.cells[i])
            }) {
                r.cells[t] = kind(STEEL, (r.cells[t] >> 8) as u8);
            } else if !vertical || columns.insert(p % layer) {
                pending.push((b, limit));
            }
        }
        if pending.is_empty() {
            break;
        }
        let mut joints = Vec::new();
        for &(b, limit) in &pending {
            let mut stack = vec![(b.cell, b.load, 1)];
            let mut best = None;
            while let Some((u, load, depth)) = stack.pop() {
                if hidden(u, r.cells[u]) {
                    let score = (load.min(b.load - limit + 50), std::cmp::Reverse(depth));
                    if best.is_none_or(|(old, _)| score > old) {
                        best = Some((score, u));
                    }
                }
                for next in &edges[edges.partition_point(|v| v.holder < u)..] {
                    if next.holder != u {
                        break;
                    }
                    stack.push((next.cell, next.load, depth + 1));
                }
            }
            if let Some((_, u)) = best {
                joints.push(u);
            }
        }
        // If the entire load is exposed, divert it at the nearest concealed
        // joint on the way down to the foundation instead.
        if joints.is_empty() {
            let parent: HashMap<_, _> = edges.iter().map(|b| (b.cell, b.holder)).collect();
            for (b, _) in pending {
                let mut u = b.holder;
                while let Some(&p) = parent.get(&u) {
                    if hidden(p, r.cells[p]) {
                        joints.push(p);
                        break;
                    }
                    u = p;
                }
            }
        }
        if joints.is_empty() {
            break;
        }
        for i in joints {
            if r.cells[i] != 0 {
                cuts.push((i, r.cells[i]));
                r.cells[i] = 0;
            }
        }
    }
    // Too many breaks in a lintel can leave glazing beyond its span.
    // Restore nearby connections only when the game confirms improvement.
    let mut bad = support::loose(r);
    let Some(first) = bad.iter().position(|&v| v) else {
        return;
    };
    if support::overloads(r).is_some_and(|v| !v.is_empty()) {
        return;
    }
    let nx = r.size[0];
    cuts.sort_by_key(|&(i, _)| {
        (
            (i % nx).abs_diff(first % nx)
                + (i % layer / nx).abs_diff(first % layer / nx)
                + (i / layer).abs_diff(first / layer) / 4,
            i,
        )
    });
    for (i, k) in cuts.into_iter().take(12) {
        r.cells[i] = k;
        let trial = support::loose(r);
        if trial.iter().filter(|&&v| v).count() < bad.iter().filter(|&&v| v).count() {
            bad = trial;
            if !bad.contains(&true) {
                break;
            }
        } else {
            r.cells[i] = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn posts_behind_glass_have_a_dark_interior_finish() {
        let mut r = Region::new([0; 3], [32, 16, 16]);
        for y in 0..12 {
            let i = r.at(3, y, 6);
            r.cells[i] = if y == 11 {
                kind(PLASTER, 1)
            } else {
                kind(GLASS, 4)
            };
        }
        Front::new(&r, 1).posts(&mut r, 0, 12, &|_| true);
        assert_eq!(r.cells[r.at(3, 6, 6)], kind(GLASS, 4));
        assert_eq!(r.cells[r.at(4, 6, 6)], kind(CONCRETE, 14));
    }
}

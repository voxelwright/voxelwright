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

pub(super) struct Posts {
    // Columns are indexed along the shop. Neighbours in a pair form
    // one 20 cm post. A candidate needs cover over its whole width.
    columns: Vec<Vec<(usize, u16)>>,
    covered: Vec<bool>,
}

impl Posts {
    pub fn place(&self, r: &mut Region) {
        for (z, column) in self.columns.iter().enumerate() {
            if z % 6 < 2 {
                for &(i, k) in column {
                    r.cells[i] = k;
                }
            }
        }
    }

    // Try moving each open post onto the nearest opaque bearing.
    // Moving every post in one go can send the load back through glass.
    // The game must confirm the new load path before removing the old one.
    pub fn align(&self, r: &mut Region, reference: &Region) {
        for z in (0..self.columns.len() - 1).step_by(6) {
            if self.covered[z] && self.covered[z + 1] {
                continue;
            }
            let old = self.columns[z..z + 2].iter().flatten();
            if old.clone().next().is_none() || old.clone().any(|&(i, k)| r.cells[i] != k) {
                continue;
            }
            let span = village_core::kinds::spans(GLASS) as usize;
            let next = (z.saturating_sub(span)..=(z + span).min(self.columns.len() - 2))
                .filter(|&p| self.covered[p] && self.covered[p + 1])
                .min_by_key(|&p| p.abs_diff(z));
            // Removing the finish must not expose a buried joint or
            // punch through to a void cut by the load solver.
            if old
                .clone()
                .any(|&(i, _)| neighbours(i, r.size).any(|j| r.cells[j] != reference.cells[j]))
            {
                continue;
            }
            let mut edits = Vec::new();
            for &(i, _) in old {
                edits.push((i, r.cells[i]));
                r.cells[i] = 0;
            }
            if let Some(p) = next {
                for &(i, k) in self.columns[p..p + 2].iter().flatten() {
                    if r.cells[i] == 0 {
                        edits.push((i, 0));
                        r.cells[i] = k;
                    }
                }
            }
            if support::loose(r).contains(&true) {
                for (i, k) in edits.into_iter().rev() {
                    r.cells[i] = k;
                }
            }
        }
    }

    // Recreate only whole columns at the permitted positions. A partial
    // post still has to match the surface check, including its finish.
    pub fn audit(&self, reference: &mut Region, after: &[u16]) -> usize {
        let mut open = HashSet::new();
        for (z, column) in self.columns.iter().enumerate() {
            if column.is_empty() || (z % 6 >= 2 && !self.covered[z]) {
                continue;
            }
            let present = column.iter().any(|&(i, _)| after[i] != 0);
            for &(i, k) in column {
                reference.cells[i] = if present { k } else { 0 };
            }
            if present && !self.covered[z] {
                open.insert(z / 6);
            }
        }
        open.len()
    }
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

    // Aim from three pavement positions at each street-facing glass cell.
    // Trace the whole ray, including any obstruction before the pane.
    // Only the first opaque cell behind glass is visible. Count it once.
    pub fn pavement(
        &self,
        r: &Region,
        base: usize,
        inferred: &[bool],
        original: &[u16],
    ) -> (usize, usize) {
        let mut visible = HashSet::new();
        let height = r.size[1];
        let eye = (base + 17).min(height - 1);
        for (row, &x) in self.first.iter().enumerate() {
            if x == self.depth || material(r.cells[self.cell(x, row)]) != GLASS {
                continue;
            }
            for z in [self.width / 4, self.width / 2, 3 * self.width / 4] {
                let mut pos = [-60, eye as i32, z as i32];
                let target = [
                    x as i32,
                    (row / self.width) as i32,
                    (row % self.width) as i32,
                ];
                let dir: [i32; 3] = std::array::from_fn(|i| target[i] - pos[i]);
                let stride = dir.map(|v| 1. / f64::from(v.abs()));
                let mut next = stride.map(|s| s * 0.5);
                let mut through = false;
                while pos[0] < self.depth as i32
                    && (0..height as i32).contains(&pos[1])
                    && (0..self.width as i32).contains(&pos[2])
                {
                    if pos[0] >= 0 {
                        let i = self.cell(
                            pos[0] as usize,
                            pos[1] as usize * self.width + pos[2] as usize,
                        );
                        match material(r.cells[i]) {
                            GLASS => through = true,
                            0 => (),
                            _ => {
                                if through && (inferred[i] || original[i] != r.cells[i]) {
                                    visible.insert(i);
                                }
                                break;
                            }
                        }
                    }
                    let t = next[0].min(next[1]).min(next[2]);
                    for axis in 0..3 {
                        if next[axis] <= t + 1e-12 {
                            pos[axis] += dir[axis].signum();
                            next[axis] += stride[axis];
                        }
                    }
                }
            }
        }
        let posts = visible
            .iter()
            .filter(|&&i| original[i] == 0 && material(r.cells[i]) == CONCRETE)
            .count();
        (visible.len(), posts)
    }

    // Square 20 cm posts on 60 cm centres from the lower slab to the
    // underside of the bay. Set back past the deepest part of the shop
    // and carry the feet across a gap above the two-cell ground slab.
    pub fn posts(
        &self,
        r: &Region,
        grade: usize,
        slab: usize,
        allowed: &dyn Fn(usize) -> bool,
    ) -> Posts {
        // A pair needs two opaque columns over its full height. Move
        // within the glass span, never behind only half a mullion.
        let covered = |z: usize| {
            (grade + 4..slab).all(|y| {
                let row = y * self.width + z;
                let x = self.first[row];
                x < self.depth
                    && matches!(
                        material(r.cells[self.cell(x, row)]),
                        PLASTER | WOOD | CONCRETE
                    )
            })
        };
        let covered: Vec<_> = (0..self.width).map(covered).collect();
        let mut columns = vec![Vec::new(); self.width];
        for (z, column) in columns.iter_mut().enumerate() {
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
                        // Copy the room finish the pane would otherwise show.
                        // A fixed dark tint silhouettes the post against pale rooms.
                        let row = y * self.width + z;
                        let tint = (back + 3..(back + 63).min(self.depth))
                            .map(|d| r.cells[self.cell(d, row)])
                            .find(|&k| !matches!(material(k), 0 | GLASS))
                            .filter(|&k| matches!(material(k), PLASTER | CONCRETE))
                            .map_or(14, |k| (k >> 8) as u8);
                        column.push((i, kind(CONCRETE, tint)));
                    }
                }
            }
        }
        Posts { columns, covered }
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
    fn pavement_counts_each_visible_guess_once_through_several_panes() {
        for inward in [1, -1, 2, -2] {
            let mut r = Region::new([0; 3], [32; 3]);
            let f = Front::new(&r, inward);
            let row = 17 * 32 + 16;
            for x in [4, 5] {
                r.cells[f.cell(x, row)] = kind(GLASS, 2);
            }
            let mut inferred = vec![false; r.cells.len()];
            let original = r.cells.clone();
            r.cells[f.cell(6, row)] = kind(CONCRETE, 3);
            r.cells[f.cell(7, row)] = kind(PLASTER, 2);
            inferred[f.cell(7, row)] = true;
            let f = Front::new(&r, inward);
            assert_eq!(f.pavement(&r, 0, &inferred, &original), (1, 1));
            assert_eq!(f.pavement(&r, 0, &inferred, &r.cells), (0, 0));
            inferred[f.cell(6, row)] = true;
            assert_eq!(f.pavement(&r, 0, &inferred, &r.cells), (1, 0));
            r.cells[f.cell(3, row)] = kind(WOOD, 4);
            assert_eq!(f.pavement(&r, 0, &inferred, &original), (0, 0));
        }
    }

    #[test]
    fn move_the_pair_only_to_a_wide_enough_pier() {
        let mut r = Region::new([0; 3], [32; 3]);
        r.cells[..32 * 32].fill(EARTH.into());
        for y in 1..12 {
            for z in 4..12 {
                let i = r.at(3, y, z);
                r.cells[i] = if matches!(z, 5 | 9 | 10) {
                    kind(WOOD, 2)
                } else {
                    kind(GLASS, 4)
                };
            }
        }
        let f = Front::new(&r, 1);
        let posts = f.posts(&r, 1, 12, &|_| true);
        posts.place(&mut r);
        let mut reference = Region::new([0; 3], r.size);
        reference.cells.copy_from_slice(&r.cells);
        assert_eq!(material(r.cells[r.at(4, 6, 6)]), CONCRETE);
        posts.align(&mut r, &reference);
        for z in [5, 6, 7] {
            assert_eq!(r.cells[r.at(4, 6, z)], 0);
        }
        for z in [9, 10] {
            assert_eq!(material(r.cells[r.at(4, 6, z)]), CONCRETE);
        }
        assert_eq!(posts.audit(&mut reference, &r.cells), 0);
        assert!(reference.cells == r.cells);
    }

    #[test]
    fn posts_behind_glass_match_the_room_or_stay_dark() {
        let mut r = Region::new([0; 3], [32, 16, 16]);
        for y in 0..12 {
            let i = r.at(3, y, 6);
            r.cells[i] = if y == 11 {
                kind(PLASTER, 1)
            } else {
                kind(GLASS, 4)
            };
        }
        let wall = r.at(18, 7, 6);
        r.cells[wall] = kind(PLASTER, 3);
        Front::new(&r, 1).posts(&r, 0, 12, &|_| true).place(&mut r);
        assert_eq!(r.cells[r.at(3, 6, 6)], kind(GLASS, 4));
        assert_eq!(r.cells[r.at(4, 6, 6)], kind(CONCRETE, 14));
        assert_eq!(r.cells[r.at(4, 7, 6)], kind(CONCRETE, 3));
        assert_eq!(r.cells[r.at(5, 7, 6)], kind(CONCRETE, 3));
    }
}

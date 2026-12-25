//! Street trees that come down (#2647, Slice A7).
//!
//! The page draws a surveyed street tree as one mesh, by the tree's ID. Cut at its trunk it comes loose as cells, and as
//! cells it broke on the road and became world again, so it went from a mesh to blocks as it fell. A palm did not even
//! come down as one: its fronds do not touch, and each was a body. Here what comes loose with a surveyed stem in it is
//! that tree: its leaves go with it whether or not they touch, it stays whole, it lies as the body it is, and it is told as
//! `FELLED` with the tree's ID and `TREE`, for the page to draw its mesh where the body is.
//!
//! What is solid and what it weighs is still its cells. Nothing here asks whether anyone draws a mesh: the world is the
//! same for whoever does not.
use super::knock::{BY_CAR, CUT};
use super::support::Loose;
use super::*;
use crate::bay::trees::{self, Stem};

/// In FELLED.how, distinguishes a tree's ID in word 1 from a furniture type.
pub(super) const TREE: u32 = 1 << 9;

/// Of a piece's cells, what share may be neither wood nor leaves: a building that comes down with a tree in it is a building.
const OTHER: f32 = 0.02;
/// How many of a stem's heights a piece must hold to be the tree (cells).
const HOLDS: usize = 6;
/// For how long after a tree came loose the rest of its crown is let go behind it (seconds): a phone asks after it later.
const REST: f32 = 3.0;
/// What of its cells a tree must keep to be drawn as one.
const KEEPS: f32 = 0.6;

/// How many felled trees lie about at once: each keeps its box of cells, up to 2 MB, and its mesh. The page has room for
/// the most of these (`MAX_DOWN`, page/fallen-trees.ts).
fn lie_about(tier: Tier) -> usize {
    match tier {
        Tier::Phone => 3,
        Tier::Tablet => 6,
        Tier::Desktop => 12,
    }
}

/// A surveyed tree that has come down.
#[derive(Clone, Copy, Debug)]
pub(super) struct Timber {
    pub(super) stem: Stem,
    /// How many cells over the stem's foot the lowest of it is that came loose, and how many still stand below.
    cut: i32,
    stump: i32,
    /// `BY_CAR`, or else `CUT`: what a blast parted may be let go steps later, when nothing says it was one.
    how: u32,
    /// How many cells it had when it came loose.
    whole: usize,
}

impl Body {
    /// Makes a body of trees of what has come loose. What a car broke goes over to the side it was pushed (`Crown`); what
    /// was cut or blasted would stand on its cut and go to sleep so.
    pub(super) fn fell_as(&mut self, mut timber: Vec<Timber>) {
        for t in &mut timber {
            t.whole = self.count;
        }
        self.persist_sleep = true;
        self.passing = false;
        if let Some(t) = timber.first().filter(|t| t.how != BY_CAR) {
            let (vel, spin) = (self.vel, self.spin);
            self.tip(t.stem.foot);
            (self.vel, self.spin) = (add(self.vel, vel), add(self.spin, spin));
        }
        self.timber = timber;
    }

    /// It is a tree no more, and lies down as cells like any other piece.
    pub(super) fn come_apart(&mut self) {
        self.timber.clear();
        self.persist_sleep = false;
    }

    /// The trees it is, after cells of it went. With too few left it is none.
    pub(super) fn still_timber(&mut self) -> Vec<Timber> {
        if self.timber.iter().any(|t| (self.count as f32) < t.whole as f32 * KEEPS) {
            self.come_apart();
        }
        self.timber.clone()
    }
}

/// How many of a piece's cells are leaves, and how many wood.
fn grown(p: &Loose) -> (usize, usize) {
    p.runs.iter().fold((0, 0), |(leaves, wood), r| {
        let n = (r.x1 - r.x0) as usize;
        match material(r.kind) {
            LEAVES => (leaves + n, wood),
            WOOD => (leaves, wood + n),
            _ => (leaves, wood),
        }
    })
}

/// Whether nothing but a tree is in it.
fn is_tree(p: &Loose, (leaves, wood): (usize, usize)) -> bool {
    (p.cells - (leaves + wood).min(p.cells)) as f32 <= p.cells as f32 * OTHER
}

/// How far over its foot the lowest cell of a stem's wood is in a piece that holds enough of it to be the tree: some of
/// its heights, and not only the stump.
fn holds(p: &Loose, stem: &Stem) -> Option<i32> {
    let mut rows = vec![false; stem.high.max(0) as usize];
    for r in p.runs.iter().filter(|r| material(r.kind) == WOOD) {
        let up = r.y - stem.foot[1];
        if (r.z - stem.foot[2]).abs() <= stem.near && r.x0 <= stem.foot[0] + stem.near && r.x1 > stem.foot[0] - stem.near
            && let Some(row) = usize::try_from(up).ok().and_then(|up| rows.get_mut(up))
        {
            *row = true;
        }
    }
    let low = rows.iter().position(|&r| r)?;
    let top = rows.iter().rposition(|&r| r)?;
    (rows.iter().filter(|&&r| r).count() >= HOLDS && top * 2 >= rows.len()).then_some(low as i32)
}

/// Whether a piece hangs within a tree's crown.
fn in_crown(p: &Loose, stem: &Stem) -> bool {
    let away = |a: usize| ((p.low[a] + p.high[a]) / 2 - stem.foot[a]).abs();
    p.low[1] > stem.foot[1] && away(0) <= stem.reach + 2 && away(2) <= stem.reach + 2
}

impl Bodies {
    /// Parts loose pieces into the surveyed trees among them, their crowns whole, and the rest. What is left of the crown
    /// of a tree that has come loose already goes as dust: it has one body.
    pub(super) fn timber_of(&mut self, mut pieces: Vec<Loose>) -> (Vec<(Loose, Vec<Timber>)>, Vec<Loose>) {
        if !crate::bay::on() || !pieces.iter().any(|p| p.runs.iter().any(|r| matches!(material(r.kind), WOOD | LEAVES))) {
            return (Vec::new(), pieces);
        }
        // The biggest first, and of two as big the first: which piece is the tree is the same however often it is asked.
        let mut order: Vec<usize> = (0..pieces.len()).collect();
        order.sort_by_key(|&i| std::cmp::Reverse(pieces[i].cells));
        let is: Vec<(usize, usize)> = pieces.iter().map(grown).collect();
        let mut made: Vec<(usize, Vec<Timber>)> = Vec::new();
        for i in order {
            let p = &pieces[i];
            if is[i].1 < HOLDS || !is_tree(p, is[i]) {
                continue;
            }
            let mut of = Vec::new();
            // (A palm leans, and its foot may be out of the box of what hangs over it.)
            const LEANS: i32 = 6;
            for stem in trees::stems_in([p.low[0] - LEANS, p.low[2] - LEANS], [p.high[0] + LEANS, p.high[2] + LEANS]) {
                let down = |of: &[Timber]| of.iter().any(|t| t.stem.id == stem.id);
                if self.list.iter().any(|b| down(&b.timber)) || made.iter().any(|(_, of)| down(of)) {
                    continue;
                }
                let Some(cut) = holds(p, &stem) else { continue };
                let how = if self.crowns.iter().any(|c| c.over(stem.foot, stem.near)) { BY_CAR } else { CUT };
                of.push(Timber { stem, cut, stump: 0, how, whole: 0 });
            }
            if !of.is_empty() {
                made.push((i, of));
            }
        }
        for t in made.iter_mut().flat_map(|(_, of)| of) {
            t.stump = (1..t.cut).take_while(|&up| self.stem_stands(&t.stem, up)).count() as i32;
        }
        // What of a crown each other piece is: of a tree here, or of one that fell a moment ago.
        let mut trees: Vec<(Loose, Vec<Timber>)> = made.iter().map(|(i, of)| (std::mem::replace(&mut pieces[*i], nothing()), of.clone())).collect();
        let mut rest = Vec::with_capacity(pieces.len());
        for (i, p) in pieces.into_iter().enumerate() {
            if p.runs.is_empty() {
                continue;
            }
            if is[i].0 <= is[i].1 || !is_tree(&p, is[i]) {
                rest.push(p);
            } else if let Some((tree, _)) = trees.iter_mut().find(|(_, of)| of.iter().any(|t| in_crown(&p, &t.stem))) {
                tree.cells += p.cells;
                for a in 0..3 {
                    (tree.low[a], tree.high[a]) = (tree.low[a].min(p.low[a]), tree.high[a].max(p.high[a]));
                }
                tree.runs.extend(p.runs);
            } else if self.list.iter().any(|b| b.age < REST && b.timber.iter().any(|t| in_crown(&p, &t.stem))) {
                let mid = [0, 1, 2].map(|a| ((p.low[a] + p.high[a]) as f32 * 0.5).to_bits());
                self.record(DUST, &[mid[0], mid[1], mid[2], p.runs[0].kind as u32, p.cells as u32]);
            } else {
                rest.push(p);
            }
        }
        for (tree, of) in &mut trees {
            for t in of.iter() {
                self.gather_fronds(&t.stem, tree);
            }
        }
        (trees, rest)
    }

    /// The fronds of a palm that the box asked after did not reach come too: what held them up was the box's edge, and they
    /// stayed in the air.
    fn gather_fronds(&mut self, stem: &Stem, tree: &mut Loose) {
        let Some([foot, top]) = stem.fronds else { return };
        let r = stem.reach + 2;
        let low = [stem.foot[0] - r, foot - 2, stem.foot[2] - r];
        let side = (2 * r + 1) as usize;
        let of = self.ground.region(low, [side, (top - foot + 6).max(1) as usize, side]);
        // (A leaf between two trees is of the nearer.)
        let others = trees::stems_in([low[0] - r, low[2] - r], [low[0] + 3 * r, low[2] + 3 * r]);
        let away = |s: &Stem, x: i32, z: i32| (x - s.foot[0]).pow(2) + (z - s.foot[2]).pow(2);
        let mut runs: Vec<Run> = Vec::new();
        for (i, &kind) in of.cells.iter().enumerate().filter(|(_, k)| material(**k) == LEAVES) {
            let (x, z) = (low[0] + (i % side) as i32, low[2] + (i / side % side) as i32);
            let y = low[1] + (i / (side * side)) as i32;
            let far = away(stem, x, z);
            if others.iter().any(|s| s.id != stem.id && away(s, x, z) < far) {
                continue;
            }
            match runs.last_mut() {
                Some(l) if l.y == y && l.z == z && l.x1 == x && l.kind == kind => l.x1 += 1,
                _ => runs.push(Run { x0: x, x1: x + 1, y, z, kind }),
            }
        }
        for l in &runs {
            tree.cells += (l.x1 - l.x0) as usize;
            for (a, v) in [l.x0, l.y, l.z].into_iter().enumerate() {
                (tree.low[a], tree.high[a]) = (tree.low[a].min(v), tree.high[a].max(v + 1));
            }
            tree.high[0] = tree.high[0].max(l.x1);
        }
        self.change(runs.iter().map(|l| Run { kind: 0, ..*l }).collect());
        tree.runs.extend(runs);
    }

    /// Whether a stem's own wood is in the world so many cells over its foot.
    fn stem_stands(&mut self, stem: &Stem, up: i32) -> bool {
        let ([x, y, z], n) = (stem.foot, stem.near);
        (-n..=n).any(|dz| (-n..=n).any(|dx| material(self.ground.kind(x + dx, y + up, z + dz)) == WOOD))
    }

    /// Tells which trees a body is; with body 0, that they are gone and nothing of them lies anywhere.
    pub(super) fn tell_timber(&mut self, body: u32, timber: &[Timber]) {
        for t in timber {
            let [x, y, z] = t.stem.foot.map(|v| v as u32);
            self.record(FELLED, &[body, t.stem.id, x, y, z, (t.cut as f32).to_bits(), (t.stump as f32).to_bits(), TREE | t.how]);
        }
    }

    /// Once a call: takes away a felled tree that stands again, its cells given back, and those there is no room for, the
    /// farthest from the last one first.
    pub(super) fn tend_timber(&mut self, back: &[([i32; 3], [i32; 3])]) {
        let mut lie: Vec<(u32, Timber)> = self.list.iter().filter_map(|b| Some((b.id, *b.timber.first()?))).collect();
        let Some(&(_, last)) = lie.iter().max_by_key(|l| l.0) else { return };
        if !back.is_empty() {
            // Just over where it was parted: a stump that never fell is not the tree.
            let up = |t: &Timber| t.cut + 2;
            let given = |t: &Timber| {
                let post = [t.stem.foot[0], t.stem.foot[1] + up(t), t.stem.foot[2]];
                back.iter().any(|(lo, hi)| (0..3).all(|k| post[k] >= lo[k] && post[k] < hi[k]))
            };
            lie.retain(|(id, t)| {
                let again = given(t) && self.stem_stands(&t.stem, up(t));
                if again {
                    self.clear_away(*id);
                }
                !again
            });
        }
        let room = lie_about(self.tier);
        if lie.len() > room {
            let over = lie.len() - room;
            let off = |t: &Timber, a: usize| (t.stem.foot[a] - last.stem.foot[a]).unsigned_abs();
            lie.sort_by_key(|(id, t)| (std::cmp::Reverse(off(t, 0).max(off(t, 2))), *id));
            for (id, _) in lie.into_iter().filter(|&(id, _)| !self.held(id) && !self.jointed(id)).take(over).collect::<Vec<_>>() {
                self.clear_away(id);
            }
        }
    }
}

fn nothing() -> Loose {
    Loose { runs: Vec::new(), cells: 0, low: [0; 3], high: [0; 3] }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kinds::kind;
    use living::tests::{records, run, the};

    const PALM: i32 = 1 << 16;
    const FAN: i32 = 1 << 18;
    /// A plane 9 m and one 14 m high, a sapling of 5 m and both sorts of palm.
    const TREES: [[i32; 4]; 5] = [
        [200, 200, 190, 2 | 25 << 8 | 1 << 17],
        [200, 200, 240, 2 | 35 << 8 | 1 << 17],
        [200, 200, 150, 2 | 12 << 8],
        [200, 200, 240, 2 | 18 << 8 | PALM | FAN],
        [200, 200, 200, 2 | 25 << 8 | PALM],
    ];

    /// The bodies of a street with these trees.
    fn street(trees: &[[i32; 4]], tier: Tier) -> Bodies {
        crate::bay::reset();
        let bytes = crate::bay::tests::palm_test_pack(trees, 0);
        let ptr = crate::bay::room(bytes.len());
        // SAFETY: `bay::room` gives `bytes.len()` writable bytes in this thread's buffer.
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
        assert_eq!(crate::bay::load(), 1);
        let mut bodies = Bodies::new();
        bodies.tier = tier;
        bodies
    }

    /// All that is told in these seconds.
    fn told(bodies: &mut Bodies, seconds: f32) -> Vec<u32> {
        let mut all = Vec::new();
        for _ in 0..(seconds * 60.0) as usize {
            all.append(&mut bodies.out);
            bodies.advance(1.0 / 60.0);
        }
        all.append(&mut bodies.out);
        all
    }

    /// Blown off its foot, a street tree is one body that is told by the tree's ID, with all of its crown; the same every
    /// time it is asked. It does not break on the road and is not laid down as cells: it lies there as the tree it is.
    /// (A palm was a body a frond, or half of its crown stayed in the air, and a plane broke in five.)
    #[test]
    fn a_felled_street_tree_is_one_body_with_its_id_and_lies_whole() {
        for tier in [Tier::Desktop, Tier::Phone] {
            // (A phone asks after 9.6 m over a blast: what is taller waits for a bigger one.)
            for (tree, radius) in TREES.into_iter().flat_map(|t| [(t, 4), (t, 12)]).filter(|&(t, r)| tier == Tier::Desktop || r == 12 || t[2] <= 200) {
                let fell = || {
                    let mut bodies = street(&[tree], tier);
                    let leaves = |bodies: &mut Bodies| bodies.ground.region([120, 104, 120], [160; 3]).cells.iter().filter(|&&k| material(k) == LEAVES).count();
                    let all = leaves(&mut bodies);
                    bodies.blast([tree[0], 108, tree[1]], radius, None, false);
                    let out = told(&mut bodies, 12.0);
                    let left = leaves(&mut bodies);
                    (bodies, out, all, left)
                };
                let (bodies, out, all, left) = fell();
                let felled = records(&out, FELLED);
                assert_eq!(felled.len(), 1, "{tier:?} {tree:?} r {radius}: {felled:?}");
                let f = &felled[0];
                assert_eq!((f[1], [f[2], f[3], f[4]], f[7]), (trees::tree_id(tree), [200, 100, 200], TREE | CUT));
                let (cut, stump) = (f32::from_bits(f[5]), f32::from_bits(f[6]));
                assert!((8.0..=radius as f32 + 10.0).contains(&cut) && (0.0..=8.0).contains(&stump), "parted at {cut}, {stump} of it stands");
                let body = the(&bodies, f[0]);
                let has = body.cells.iter().filter(|&&k| material(k) == LEAVES).count();
                assert!(has * 100 >= all * 99 && left * 200 <= all, "{tier:?} {tree:?}: {has} of {all} leaves on it, {left} in the air");
                assert_eq!(bodies.list.iter().filter(|b| b.cells.iter().any(|&k| material(k) == LEAVES)).count(), 1);
                assert!(body.persist_sleep && !records(&out, BROKE).iter().chain(&records(&out, GONE)).any(|r| r[0] == f[0]));
                let up = turn(body.rot, [0.0, 1.0, 0.0])[1];
                assert!(up < 0.8, "{tier:?} {tree:?} r {radius} stands on its stump, up {up:.2}");
                assert!(fell().1 == out, "{tier:?} {tree:?}: told otherwise the second time");
            }
        }
        crate::bay::reset();
    }

    /// The street's tree that a car breaks is told as one a car broke, and goes over to the side as it did.
    #[test]
    fn a_street_tree_a_car_breaks_is_told_by_its_id() {
        let tree = [250, 162, 150, 1 | 12 << 8];
        for tier in [Tier::Desktop, Tier::Phone] {
            let mut bodies = street(&[tree], tier);
            let id = living::tests::fleet(&mut bodies, "turbo", [130, 104, 153]);
            assert!(bodies.set_mass_spec(id, ballast::MassSpec { mass: Some(1400.0), ..Default::default() }));
            run(&mut bodies, 0.5, id, [0.0; 3]);
            assert!(bodies.keep(id, true) && bodies.breaks(id, true));
            bodies.out.clear();
            bodies.list.iter_mut().find(|b| b.id == id).unwrap().vel = [90.0 / 0.36, 0.0, 0.0];
            let out = told(&mut bodies, 4.0);
            let felled = records(&out, FELLED);
            assert_eq!(felled.iter().map(|f| (f[1], f[7])).collect::<Vec<_>>(), [(trees::tree_id(tree), TREE | BY_CAR)], "{tier:?}");
            let up = turn(the(&bodies, felled[0][0]).rot, [0.0, 1.0, 0.0])[1];
            assert!(up < 0.7, "{tier:?}: it went over, up {up:.2}");
        }
        crate::bay::reset();
    }

    /// Past the room there is, the tree that lies farthest from the last one goes; one whose cells are given back stands
    /// again and is not on the ground as well, and can be felled again.
    #[test]
    fn felled_trees_are_kept_to_a_number_and_go_when_they_stand_again() {
        let trees: Vec<[i32; 4]> = (0..5).map(|k| [40 + 80 * k, 200, 150, 2 | 12 << 8]).collect();
        let mut bodies = street(&trees, Tier::Phone);
        let mut out = Vec::new();
        for t in &trees {
            bodies.blast([t[0], 108, t[1]], 6, None, false);
            out.extend(told(&mut bodies, 1.0));
        }
        let felled = records(&out, FELLED);
        assert_eq!(felled.iter().map(|f| f[1]).collect::<Vec<_>>(), trees.iter().map(|&t| trees::tree_id(t)).collect::<Vec<_>>());
        let gone: Vec<u32> = records(&out, GONE).iter().map(|r| r[0]).collect();
        let lies: Vec<bool> = felled.iter().map(|f| bodies.list.iter().any(|b| b.id == f[0])).collect();
        assert_eq!(lies, [false, false, true, true, true], "the farthest from the last go");
        assert!(felled[..2].iter().all(|f| gone.contains(&f[0])));
        // As a retired edit gives cells back (`world_retire_edits`): the world is as it was there, and says so.
        let last = felled[4][0];
        for at in (0..bodies.ground.edits.len()).rev() {
            bodies.ground.clear_edit(at);
        }
        bodies.gave_back(vec![([350, 100, 190], [370, 150, 210])]);
        let out = told(&mut bodies, 0.1);
        assert!(records(&out, GONE).iter().any(|r| r[0] == last) && !bodies.list.iter().any(|b| b.id == last));
        assert!(bodies.list.iter().any(|b| b.id == felled[3][0]), "the box gives back one tree");
        bodies.blast([360, 108, 200], 6, None, false);
        assert_eq!(records(&told(&mut bodies, 1.0), FELLED).iter().map(|f| f[1]).collect::<Vec<_>>(), [trees::tree_id(trees[4])]);
        crate::bay::reset();
    }

    /// A shot at a felled palm leaves it a palm, though its fronds touch nothing, and it is told so again as it is drawn
    /// anew. With its stem cut through it is a tree no more and falls apart as cells do.
    #[test]
    fn a_felled_tree_that_is_shot_stays_one_until_its_stem_is_cut() {
        let tree = TREES[4];
        let mut bodies = street(&[tree], Tier::Desktop);
        bodies.blast([200, 108, 200], 4, None, false);
        let id = records(&told(&mut bodies, 0.5), FELLED)[0][0];
        let place = |bodies: &Bodies, up: f32| {
            let b = the(bodies, id);
            let off = sub([200.5 - b.born[0] as f32, up - b.born[1] as f32, 200.5 - b.born[2] as f32], b.com);
            bodies.origin.told(add(b.pos, turn(b.rot, off)))
        };
        let at = place(&bodies, 190.0);
        assert!(bodies.carve_sphere(id, at, 5.0) > 0);
        let out = std::mem::take(&mut bodies.out);
        assert_eq!(records(&out, FELLED).iter().map(|f| (f[0], f[1])).collect::<Vec<_>>(), [(id, trees::tree_id(tree))]);
        assert_eq!(records(&out, BORN).len(), 1, "no frond is a body of its own");
        let at = place(&bodies, 140.0);
        assert!(bodies.carve_sphere(id, at, 6.0) > 0);
        assert!(records(&bodies.out, FELLED).is_empty() && records(&bodies.out, BORN).len() > 1);
        assert!(!the(&bodies, id).persist_sleep, "and lies down as cells");
        crate::bay::reset();
    }

    /// What holds a tree and a wall is no tree, and neither is a stump.
    #[test]
    fn a_wall_with_a_tree_in_it_and_a_stump_are_no_tree() {
        let stem = Stem { id: 7, foot: [0, 0, 0], high: 60, near: 3, reach: 20, fronds: None };
        let trunk = |from: i32, to: i32, wall: i32| {
            let mut runs: Vec<Run> = (from..to).map(|y| Run { x0: -1, x1: 2, y, z: 0, kind: kind(WOOD, 0) }).collect();
            runs.extend((0..wall).map(|y| Run { x0: 5, x1: 25, y, z: 0, kind: kind(BRICK, 0) }));
            Loose { cells: runs.iter().map(|r| (r.x1 - r.x0) as usize).sum(), runs, low: [-1, 0, 0], high: [25, 60, 1] }
        };
        let tree = |p: &Loose| is_tree(p, grown(p)) && holds(p, &stem).is_some();
        assert!(tree(&trunk(10, 60, 0)));
        assert!(!tree(&trunk(10, 60, 5)) && !tree(&trunk(0, 25, 0)));
    }
}

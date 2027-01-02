//! What a fire leaves with nothing under it comes down (#3198).
//!
//! A monument of what burns to nothing was blown off its legs and alight. It was asked about after every blast, and the fire
//! went on for minutes: what its last cells held stayed in the air, a leg of eight metres among it. So where such a cell burns
//! out, what touched it is followed from cell to cell, down before anything else. What comes to the earth stands. What ends in
//! the air is asked about in a box its size, or burns up with the rest if it is no more than a speck.
//! What came to rest on a part of it that a wide box let go later is looked at the same way, once the last of it is down.
//! (Wood leaves char that stands, and is asked about by what it carried: `release_burnt_support`.)
use super::*;
use std::collections::VecDeque;

/// How long after a cell of a block burnt out it is looked at, seconds: its others go about then, and are looked at with it.
const AFTER: f32 = 3.0;
/// How long the last pieces of it are waited for, seconds.
const LANDED: f32 = 20.0;
/// The cells followed in one call.
const A_CALL: usize = 600;
/// What is no more cells than this is a speck.
const SPECK: usize = 64;

/// How many blocks of four cells wait that something burnt out of, how many that are looked at once all is down, and how many
/// cells one thing is followed through. What goes on further is followed in blocks (`adrift`).
pub(super) struct Most {
    burnt: usize,
    pub(super) laid: usize,
    through: usize,
}

pub(super) const fn most(tier: Tier) -> Most {
    if matches!(tier, Tier::Phone) {
        Most { burnt: 1 << 10, laid: 1 << 12, through: 1 << 11 }
    } else {
        Most { burnt: 1 << 12, laid: 1 << 14, through: 1 << 15 }
    }
}

/// The cells beside one, over an edge or a corner too: what is pushed last is followed first, and that is straight down.
const BESIDE: [[i32; 3]; 26] = {
    let mut out = [[0; 3]; 26];
    let (mut n, mut i) = (0, 0);
    while i < 27 {
        let at = [[0, 1, -1][i % 3], [1, 0, -1][i / 9], [0, 1, -1][i / 3 % 3]];
        if at[0] != 0 || at[1] != 0 || at[2] != 0 {
            out[n] = at;
            n += 1;
        }
        i += 1;
    }
    (out[17], out[25]) = (out[25], out[17]);
    out
};

/// One thing on its way to be followed.
#[derive(Default)]
struct Climb {
    seen: crate::hash::FastSet<[i32; 3]>,
    next: Vec<[i32; 3]>,
    from: [i32; 3],
}

#[derive(Default)]
pub(crate) struct Undercut {
    /// Blocks a cell of has burnt out, and when each is looked at. In that order.
    waits: VecDeque<([i32; 3], f32)>,
    known: crate::hash::FastSet<[i32; 3]>,
    clock: f32,
    /// The cells beside the block looked at now which are still to be followed.
    seeds: Vec<[i32; 3]>,
    climb: Option<Climb>,
    /// What was found to stand, in the world of `stood_at`.
    stood: crate::hash::FastSet<[i32; 3]>,
    stood_at: u64,
    /// Cells where something came to rest while a wide box was asked about, or that lay against what one let go, and whether
    /// one has let something go since.
    laid: Vec<[i32; 3]>,
    let_go: bool,
    /// Those of them still to be looked at, now that it is all down.
    down: Vec<[i32; 3]>,
    /// How long nothing of it has been asked about, seconds.
    quiet: f32,
}

impl Undercut {
    /// A cell that leaves nothing has burnt out.
    pub(crate) fn burnt(&mut self, at: [i32; 3], tier: Tier) {
        let block = at.map(|v| v >> 2);
        if self.known.len() < most(tier).burnt && self.known.insert(block) {
            self.waits.push_back((block, self.clock + AFTER));
        }
    }

    /// There was no room to ask about what is at a cell.
    fn again(&mut self, at: [i32; 3]) {
        let block = at.map(|v| v >> 2);
        if self.known.insert(block) {
            self.waits.push_back((block, self.clock + AFTER));
        }
    }

    /// A wide box let something go: what has come to rest may have lain on that.
    pub(super) fn let_go(&mut self) {
        self.let_go = true;
    }

    /// What was followed through these cells stands, or is followed on in blocks. No more than `most` are kept.
    fn stands(&mut self, seen: crate::hash::FastSet<[i32; 3]>, most: usize) {
        if self.stood.len() + seen.len() > most {
            self.stood = Default::default();
        }
        self.stood.extend(seen.into_iter().take(most));
    }

    pub(super) fn waiting(&self) -> bool {
        self.let_go || !self.down.is_empty() || !self.waits.is_empty() || !self.seeds.is_empty() || self.climb.is_some()
    }
}

fn block_of(c: &[i32; 3]) -> [i32; 3] {
    c.map(|v| v >> 2)
}

/// One cell of each block, the highest first. Where that is more than `most`, those with nothing left in them go, and then the
/// lowest: the street holds those.
fn keep_highest(ground: &mut Ground, cells: &mut Vec<[i32; 3]>, most: usize) {
    cells.sort_unstable_by_key(|c| (std::cmp::Reverse(c[1] >> 2), block_of(c)));
    cells.dedup_by_key(|c| block_of(c));
    if cells.len() > most {
        cells.retain(|c| {
            let [x, y, z] = c.map(|v| v & !3);
            (0..64).any(|i| ground.kind_unpredicted_no_alloc(x + (i & 3), y + (i >> 4), z + (i >> 2 & 3)) != 0)
        });
        cells.truncate(most);
    }
}

impl Bodies {
    /// These came to rest and are cells again.
    pub(super) fn laid(&mut self, runs: &[Run]) {
        if self.fire.undercut.let_go || !self.far.is_empty() {
            self.look_later(runs.iter().map(|r| [r.x0, r.y, r.z]));
        }
    }

    /// What is at these cells is looked at once the last of what a wide box let go is down.
    pub(super) fn look_later(&mut self, cells: impl IntoIterator<Item = [i32; 3]>) {
        let most = most(self.tier).laid;
        let u = &mut self.fire.undercut;
        for at in cells {
            if u.laid.last().is_some_and(|l| block_of(l) == block_of(&at)) { continue; }
            if u.laid.len() >= most { keep_highest(&mut self.ground, &mut u.laid, most / 2); }
            u.laid.push(at);
        }
    }

    /// Follows what stood on what burnt out, as far as one call goes.
    pub(super) fn follow_burnt(&mut self, dt: f32) {
        if !self.fire.undercut.waiting() {
            if self.far.is_empty() && !self.fire.undercut.laid.is_empty() { self.fire.undercut.laid = Vec::new(); }
            return;
        }
        let mut u = std::mem::take(&mut self.fire.undercut);
        u.clock += dt.max(0.0);
        if !u.let_go {
            if self.far.is_empty() { u.laid = Vec::new(); }
        } else if self.is_down() {
            u.quiet += dt.max(0.0);
            // (What lands late can break what it lands on. Something else may never lie still, and is not waited for.)
            if u.quiet > LANDED || !self.list.iter().any(|b| b.live.is_none() && !b.asleep) {
                u.down.append(&mut u.laid);
                keep_highest(&mut self.ground, &mut u.down, most(self.tier).laid);
                (u.let_go, u.quiet) = (false, 0.0);
            }
        } else {
            u.quiet = 0.0;
        }
        let mut left = if self.blocks_held() { 0 } else { A_CALL };
        while left > 0 {
            if u.stood_at != self.ground.edit_gen {
                // (Given back, not kept empty: a phone has no room for it.)
                u.stood = Default::default();
                u.stood_at = self.ground.edit_gen;
            }
            let Some(mut climb) = u.climb.take() else {
                if let Some(from) = u.seeds.pop() {
                    if !u.stood.contains(&from) && self.ground.kind_unpredicted_no_alloc(from[0], from[1], from[2]) != 0 {
                        u.climb = Some(Climb { seen: [from].into_iter().collect(), next: vec![from], from });
                    }
                    continue;
                }
                let block = if let Some(&(block, _)) = u.waits.front().filter(|(_, due)| *due <= u.clock) {
                    u.waits.pop_front();
                    u.known.remove(&block);
                    block
                } else if let Some(at) = u.down.pop() {
                    at.map(|v| v >> 2)
                } else {
                    break;
                };
                left = left.saturating_sub(8);
                let low = block.map(|v| (v << 2) - 1);
                for i in 0..6 * 6 * 6 {
                    let [x, y, z] = [low[0] + i % 6, low[1] + i / 36, low[2] + i / 6 % 6];
                    let kind = self.ground.kind_unpredicted_no_alloc(x, y, z);
                    if kind != 0 && !support::is_ground(kind) { u.seeds.push([x, y, z]); }
                }
                continue;
            };
            let through = most(self.tier).through;
            let mut stands = false;
            while let Some(at) = climb.next.pop() {
                left = left.saturating_sub(1);
                for by in BESIDE {
                    let to: [i32; 3] = std::array::from_fn(|a| at[a] + by[a]);
                    if climb.seen.contains(&to) { continue; }
                    let kind = self.ground.kind_unpredicted_no_alloc(to[0], to[1], to[2]);
                    if kind == 0 { continue; }
                    if support::is_ground(kind) || u.stood.contains(&to) {
                        stands = true;
                        break;
                    }
                    climb.seen.insert(to);
                    climb.next.push(to);
                }
                if stands || left == 0 || climb.seen.len() > through { break; }
            }
            if stands {
                u.stands(climb.seen, through);
            } else if climb.seen.len() > through {
                if self.trace_hold(climb.from) {
                    u.stands(climb.seen, through);
                } else {
                    // (Not known to stand: it has to be followed when its turn comes. The rest of it here is not tried again now.)
                    u.seeds.retain(|s| !climb.seen.contains(s));
                    u.again(climb.from);
                }
            } else if !climb.next.is_empty() {
                u.climb = Some(climb);
            } else {
                u.seeds.retain(|s| !climb.seen.contains(s));
                if !self.comes_down(&climb) {
                    u.again(climb.from);
                }
            }
        }
        if !u.waiting() {
            // A phone is given all of it back.
            // (But for what came to rest while a wide box is still asked about: that may let go of what it lies on.)
            let laid = if self.far.is_empty() { Vec::new() } else { std::mem::take(&mut u.laid) };
            u = Undercut { laid, ..Undercut::default() };
        }
        self.fire.undercut = u;
    }

    /// Whether nothing more is asked about or poured of what came down.
    fn is_down(&self) -> bool {
        self.far.is_empty() && self.followed.is_empty() && self.support_jobs.is_empty() && self.tall_far.is_empty()
            && self.spilt.is_empty() && self.spilt_sbv.is_empty() && self.pours.is_empty()
    }

    /// Takes away what was followed to its end in the air, or has it asked about. Answers whether it did.
    fn comes_down(&mut self, loose: &Climb) -> bool {
        if loose.seen.len() <= SPECK {
            let mut cells: Vec<[i32; 3]> = loose.seen.iter().copied().collect();
            cells.sort_unstable_by_key(|c| (c[1], c[2], c[0]));
            self.change_burnout(cells.into_iter().map(|[x, y, z]| Run { x0: x, x1: x + 1, y, z, kind: 0 }).collect());
            return true;
        }
        let (mut lo, mut hi) = (loose.from, loose.from);
        for c in &loose.seen {
            for a in 0..3 { (lo[a], hi[a]) = (lo[a].min(c[a]), hi[a].max(c[a])); }
        }
        let long = [0, 1, 2].map(|a| (hi[a] - lo[a]) as usize + 1);
        let size = [long[0].max(long[2]) + 16, long[1] + 24];
        let asked = [size[0], size[1], size[0]];
        let widest = self.blast_support_size(64, false);
        // (A box cut down to what a phone may ask about would hold it at its sides.)
        if size[0] > widest[0] || size[1] > widest[1] || self.support_job_size(asked) != asked {
            return self.trace_hold(loose.from);
        }
        if self.support_jobs.len() >= self.support_job_limit() {
            return false;
        }
        let _cause = anomalies::scope_cause(anomalies::CAUSE_FIRE_BURN, 0, 0);
        let at = [lo[0].midpoint(hi[0]), lo[1], lo[2].midpoint(hi[2])];
        self.release_box_below(at, 0, asked, 8, usize::MAX);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kinds::{OWN, kind};

    const X: i32 = 700;
    const Z: i32 = 4060;
    const DT: f32 = 1.0 / 60.0;
    const CLAY: Kind = kind(ROOFING, OWN);

    fn built(tier: Tier, runs: Vec<Run>) -> Bodies {
        let mut b = Bodies::new();
        b.set_budget(tier, 64, 128, 12_000);
        b.ground.push(Edit::Runs(runs), false, None);
        b
    }

    /// A wall of sixty metres is followed down to the street in one call. All that was seen of it was kept as standing.
    #[test]
    fn what_is_known_to_stand_keeps_to_its_room_under_a_tall_wall() {
        for tier in [Tier::Phone, Tier::Desktop] {
            let ground = crate::city::ground(X, Z);
            let top = ground + 620;
            let wall = (ground..top).flat_map(|y| (0..6).map(move |z| Run { x0: X, x1: X + 60, y, z: Z + z, kind: CLAY })).collect();
            let mut b = built(tier, wall);
            let (room, mut known) = (most(tier).through, 0);
            for x in (X..X + 60).step_by(8) { b.fire.undercut.burnt([x, top, Z], tier); }
            for _ in 0..60 * 30 {
                b.follow_burnt(DT);
                let u = &b.fire.undercut;
                known = known.max(u.stood.len());
                assert!(u.stood.len() <= room, "{tier:?}: {} cells are known to stand, of {room}", u.stood.len());
                // (One cell has 26 beside it.)
                assert!(u.climb.as_ref().is_none_or(|c| c.seen.len() <= room + 26), "{tier:?}: one thing is followed through more than {room}");
                if !u.waiting() { break; }
            }
            assert!(known > 0 && !b.fire.undercut.waiting(), "{tier:?}: it was all looked at");
        }
    }

    /// What is too big to follow here waits while as many are followed as can be. It was noted as standing all the same, and was
    /// passed over when its turn came.
    #[test]
    fn what_there_was_no_room_to_follow_is_asked_about_later() {
        let tier = Tier::Phone;
        let foot = crate::city::ground(X, Z) + 60;
        let from = [X + 5, foot, Z + 5];
        let block = (foot..foot + 30).flat_map(|y| (0..10).map(move |z| Run { x0: X, x1: X + 10, y, z: Z + z, kind: CLAY })).collect();
        let mut b = built(tier, block);
        let solid = |b: &mut Bodies| b.ground.kind_no_alloc(from[0], from[1], from[2]) != 0;
        assert!(3000 > most(tier).through && solid(&mut b));
        for k in 0..adrift::WAITS as i32 { assert!(b.trace_hold([X + 400 + k * 8, foot + 400, Z])); }
        b.fire.undercut.burnt([from[0], foot - 1, from[2]], tier);
        let was = b.ground.edit_gen;
        for _ in 0..60 * 8 {
            b.follow_burnt(DT);
            assert!(b.fire.undercut.stood.is_empty(), "what is not followed is not known to stand");
            assert!(b.fire.undercut.waiting(), "it is still to be asked about");
        }
        assert_eq!(b.followed.len(), adrift::WAITS);
        b.followed.clear();
        for _ in 0..60 * 4 { b.follow_burnt(DT); }
        assert_eq!(b.ground.edit_gen, was, "nothing has changed in the world");
        assert!(!b.followed.is_empty(), "its turn came");
        for _ in 0..60 * 40 {
            if b.busy() == 0 { break; }
            b.out.clear();
            b.advance(DT);
        }
        assert!(b.busy() == 0 && !solid(&mut b), "and it came down");
    }

    /// The last of a fire was looked at while a wide box was asked about: what had come to rest meanwhile was forgotten.
    #[test]
    fn what_came_to_rest_is_kept_while_a_wide_box_is_asked_about() {
        let mut b = built(Tier::Desktop, Vec::new());
        let at = [X, crate::city::ground(X, Z) + 200, Z];
        b.schedule_far(Bodies::far_low(at), at, 32, false, false);
        b.laid(&[Run { x0: at[0], x1: at[0] + 1, y: at[1], z: at[2], kind: CLAY }]);
        b.fire.undercut.burnt(at, Tier::Desktop);
        for _ in 0..60 * 4 { b.follow_burnt(DT); }
        assert!(!b.fire.undercut.waiting() && b.far.len() == 1, "the fire is done with and the box is not");
        assert_eq!(b.fire.undercut.laid, [at]);
        b.far.clear();
        b.follow_burnt(DT);
        assert!(b.fire.undercut.laid.is_empty(), "with no box left it is given back");
    }
}

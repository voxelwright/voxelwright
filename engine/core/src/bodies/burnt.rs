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

    pub(super) fn waiting(&self) -> bool {
        self.let_go || !self.down.is_empty() || !self.waits.is_empty() || !self.seeds.is_empty() || self.climb.is_some()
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
        let block = |c: &[i32; 3]| c.map(|v| v >> 2);
        for at in cells {
            if u.laid.last().is_some_and(|l| block(l) == block(&at)) { continue; }
            if u.laid.len() >= most {
                u.laid.sort_unstable_by_key(|c| (std::cmp::Reverse(c[1] >> 2), block(c)));
                u.laid.dedup_by_key(|c| block(c));
                // What has come down again since is not waited for. Of the rest the highest are kept: the street holds the others.
                if u.laid.len() > most / 2 {
                    u.laid.retain(|c| {
                        let [x, y, z] = c.map(|v| v & !3);
                        (0..64).any(|i| self.ground.kind_unpredicted_no_alloc(x + (i & 3), y + (i >> 4), z + (i >> 2 & 3)) != 0)
                    });
                }
                u.laid.truncate(most / 2);
            }
            u.laid.push(at);
        }
    }

    /// Follows what stood on what burnt out, as far as one call goes.
    pub(super) fn follow_burnt(&mut self, dt: f32) {
        if !self.fire.undercut.waiting() {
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
                (u.let_go, u.quiet) = (false, 0.0);
            }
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
                if stands || left == 0 { break; }
            }
            if stands {
                if u.stood.len() + climb.seen.len() > most(self.tier).through { u.stood = Default::default(); }
                u.stood.extend(climb.seen);
            } else if climb.seen.len() > most(self.tier).through {
                if !self.trace_hold(climb.from) { u.again(climb.from); }
                u.stood.extend(climb.seen);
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
            u = Undercut { clock: 0.0, ..Undercut::default() };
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

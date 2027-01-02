use super::*;

/// How many pieces hung on a wide box's own faces are followed after it let something go (`adrift`).
const HUNG_MOST: usize = 4;

impl Found {
    fn start_slab(&mut self, edits_gen_at: u64) {
        self.edits_gen_at = edits_gen_at;
        self.next = 0;
        self.keys.clear();
        let lo = self.part.low;
        let hi = [0, 1, 2].map(|a| lo[a] + self.part.size[a] as i32);
        let s = SIDE as i32;
        for sy in lo[1].div_euclid(s)..=(hi[1] - 1).div_euclid(s) {
            for sz in lo[2].div_euclid(s)..=(hi[2] - 1).div_euclid(s) {
                for sx in lo[0].div_euclid(s)..=(hi[0] - 1).div_euclid(s) {
                    self.keys.push([sx, sy, sz]);
                }
            }
        }
    }
}

/// How much wood goes with a pane a blast has emptied (#3175), in cells: the base under it, and the posts beside it.
/// Joinery is as thick whatever broke it, so these do not grow with the blast.
const FRAME_UNDER: i32 = 4;
const FRAME_BESIDE: i32 = 2;

/// How far from a blast the frame of a pane goes with it: 17 cells for a rocket's 12. Wood by itself gives to 12-15 of a
/// rocket and further the bigger the blast, so this grows as that does, or a bigger charge would leave the frame that a
/// rocket takes. None under a rocket: a round, a tool or a small charge breaks the glass and leaves the frame.
fn frame_reach(radius: i32) -> Option<i32> {
    (radius >= FAR_FROM).then(|| radius.saturating_mul(17) / 12)
}

/// The most cells of one piece of a broken frame: bigger ones lay across the opening and stopped who ran in (#3175).
const SPLINTER: usize = 8;

/// A broken frame's cells as pieces of joined cells, none over `SPLINTER`, in an order of their own.
fn splinters(frame: impl IntoIterator<Item = ([i32; 3], Kind)>) -> Vec<Vec<([i32; 3], Kind)>> {
    let mut left: std::collections::BTreeMap<[i32; 3], Kind> = frame.into_iter().collect();
    let mut pieces = Vec::new();
    while let Some(first) = left.pop_first() {
        let mut piece = vec![first];
        let mut i = 0;
        while let Some(&([x, y, z], _)) = piece.get(i) {
            for next in [[x + 1, y, z], [x - 1, y, z], [x, y + 1, z], [x, y - 1, z], [x, y, z + 1], [x, y, z - 1]] {
                if piece.len() < SPLINTER && let Some(joined) = left.remove_entry(&next) {
                    piece.push(joined);
                }
            }
            i += 1;
        }
        pieces.push(piece);
    }
    pieces
}

impl Bodies {
    #[cfg(test)]
    pub(crate) fn has_found_far(&self) -> bool {
        self.far.iter().any(|f| f.found.is_some())
    }

    /// Has a wide box round a place asked about in a moment (`far`). Boxes are whole sectors, so charges set near
    /// one another ask about the same box, and one that is waiting waits again from now.
    pub(super) fn ask_far(&mut self, at: [i32; 3], radius: i32) {
        self.schedule_far(Self::far_low(at), at, radius, false, false);
    }

    pub(super) fn far_low(at: [i32; 3]) -> [i32; 3] {
        let s = SIDE as i32;
        [
            (at[0] - WIDE[0] as i32 / 2 + s / 2).div_euclid(s) * s,
            (at[1] - s).div_euclid(s) * s,
            (at[2] - WIDE[2] as i32 / 2 + s / 2).div_euclid(s) * s,
        ]
    }

    /// The page already holds cuts committed by earlier steps. Check any
    /// remaining loose stock after the replacement has received the repairs.
    pub(super) fn replay_display_far(&mut self, at: [i32; 3], radius: i32, layers: i32) {
        let low = Self::far_low(at);
        if self.ground.overlaps_display(low, WIDE) {
            self.schedule_far(low, at, radius, true, false);
            // The active slots can already be full on a second rehire.
            let from_y = low[1] + layers.clamp(0, WIDE[1] as i32);
            if let Some(job) = self.far.iter_mut().find(|j| j.display_only && j.impacts.contains(&(at, radius))) {
                job.from_y = from_y;
            } else if let Some(job) = self.display_passes.last_mut().filter(|j| j.impacts.contains(&(at, radius))) {
                job.from_y = from_y;
            }
        }
    }

    pub(super) fn display_impact_count(&self) -> usize {
        self.far.iter().map(|f| f.impacts.len()).sum::<usize>()
            + self.display_passes.iter().map(|p| p.impacts.len()).sum::<usize>()
    }

    /// How many wide boxes wait at once.
    pub(super) fn far_cap(&self) -> usize {
        if self.tier == Tier::Phone { 2 } else { 16 }
    }

    pub(super) fn schedule_far(&mut self, low: [i32; 3], at: [i32; 3], radius: i32, display_only: bool, wave: bool) {
        self.schedule_far_from(low, at, radius, display_only, wave, low[1]);
    }

    /// As `schedule_far`, of what is loose from the height `from_y` up. A box that waits already is asked from the lower of
    /// the two heights.
    pub(super) fn schedule_far_from(&mut self, low: [i32; 3], at: [i32; 3], radius: i32, display_only: bool, wave: bool, from_y: i32) {
        let impact = (at, radius);
        if !display_only {
            if self.scars.len() >= DISPLAY_HIT_LIMIT { self.scars.remove(0); }
            self.scars.push(impact);
        }
        // A normal wave and a displaced check can share a box. Never let
        // one inherit the other's impacts, progress or right to make debris.
        let existing = self.far.iter().position(|f| {
            f.low == low && f.display_only == display_only && (!display_only || f.impacts.contains(&impact))
        });
        let mut next = Far::new(low, if wave { 0.22 } else { FAR_AFTER }, display_only);
        next.from_y = from_y.max(low[1]);
        next.rest_at = (from_y > low[1]).then_some(at);
        if let Some(k) = existing {
            next.from_y = next.from_y.min(self.far[k].from_y);
            next.rest_at = next.rest_at.or(self.far[k].rest_at);
            if self.far[k].found.is_none() && self.far[k].solved.is_none() {
                self.far[k].from_y = next.from_y;
                self.far[k].rest_at = next.rest_at;
            }
            if wave && self.far[k].impacts.contains(&impact) && self.far[k].found.is_none() && self.far[k].solved.is_none() { return; }
            next.impacts = std::mem::take(&mut self.far[k].impacts);
        }
        if (!next.impacts.is_empty() || self.ground.overlaps_display(low, WIDE)) && !next.impacts.contains(&impact) {
            if self.display_impact_count() + next.impacts.len() < DISPLAY_HIT_LIMIT {
                next.impacts.push(impact);
            } else {
                self.display_overflow = true;
            }
        }
        if let Some(k) = existing {
            // An ordinary wave can join a box not yet gathered. One that has
            // found which blocks stand, or decided, starts over: what it found
            // is from before the wave's floor fell (#1924).
            if wave && self.far[k].solved.is_none() && self.far[k].found.is_none() {
                self.far[k].impacts = next.impacts;
                return;
            }
            next.inherited = std::mem::take(&mut self.far[k].inherited);
            self.ground.unpin_box_if(low, WIDE);
            self.far[k] = next;
        } else {
            if self.far.len() >= self.far_cap() {
                // Recovery never evicts a live collapse. For a new live
                // check, give up a recovery slot first if one is available.
                if display_only {
                    self.defer_display(next);
                    return;
                }
                let k = self.far.iter().position(|f| f.display_only).unwrap_or(0);
                let removed = self.far.remove(k);
                self.ground.unpin_box_if(removed.low, WIDE);
                if let Some(at) = removed.rest_at.filter(|_| !removed.display_only) {
                    self.ask_later(at, removed.from_y);
                }
                self.defer_display(removed);
            }
            self.far.push(next);
        }
        if anomalies::enabled() {
            anomalies::record(anomalies::EVENT_FAR_ENQUEUED, 0, 0, super::stats::count(WIDE.iter().product()));
        }
        self.prune_ground_mutations();
    }

    /// Every tower box is queued here.
    pub(super) fn queue_tall_far(&mut self, job: TallFar) {
        if anomalies::enabled() {
            anomalies::record(anomalies::EVENT_FAR_ENQUEUED, 0, 0, super::stats::count(TALL_WIDE.iter().product()));
        }
        self.tall_far.push(job);
    }

    fn defer_display(&mut self, job: Far) {
        if job.impacts.is_empty() { return; }
        if !job.display_only {
            // Only overlapping jobs already in the queue could have used
            // these scars. Keep that input until their own scan finishes.
            for waiting in &mut self.far {
                if waiting.display_only || !(0..3).all(|a| waiting.low[a].abs_diff(job.low[a]) < WIDE[a] as u32) {
                    continue;
                }
                for &scar in &self.scars {
                    if job.impacts.contains(&scar) && !waiting.inherited.contains(&scar) {
                        if waiting.inherited.len() == DISPLAY_HIT_LIMIT { waiting.inherited.remove(0); }
                        waiting.inherited.push(scar);
                    }
                }
            }
            self.scars.retain(|scar| !job.impacts.contains(scar));
        }
        self.display_passes.push(DisplayPass { low: job.low, from_y: job.from_y, impacts: job.impacts });
    }

    fn finish_far(&mut self, k: usize) {
        self.far.remove(k);
        if !self.display_passes.is_empty() {
            let pass = self.display_passes.remove(0);
            let mut job = Far::new(pass.low, 0.0, true);
            job.impacts = pass.impacts;
            job.from_y = pass.from_y;
            self.far.push(job);
        }
    }

    /// The ordinary gather anchors all four side faces. A floor reaching
    /// opposite faces can therefore stand over a cut. Only escalate a weakened
    /// section, using the 4³ blocks we already gathered and repaired. A single
    /// floor slab above an open lobby must not count as an entire shaft.
    fn tower_cut(&self, blocks: &support::Blocks) -> Option<([i32; 3], i32)> {
        if !crate::bay::on() { return None; }
        // Use the center of three layers outside the nominal crater. At
        // four cells per layer the reference center is two metres higher.
        const SHAFT_OFFSET: usize = TALL_CHARGE as usize / support::BLOCK;
        let r = &blocks.region;
        let [nx, ny, nz] = r.size;
        let layer = nx * nz;
        let plane = |y: usize| &blocks.count[y * layer..(y + 1) * layer];
        let area = |y| plane(y).iter().map(|&n| n as u64).sum::<u64>();
        let mut checked = 0u64;
        for &(at, radius) in self.scars.iter().rev() {
            if !(FAR_FROM..TALL_CHARGE).contains(&radius) || Self::far_low(at) != r.low { continue; }
            let y = (at[1] - r.low[1]) as usize / blocks.by;
            let reference = y + SHAFT_OFFSET;
            debug_assert!(y > 0 && reference + 1 < ny && y < 64);
            if checked & (1 << y) != 0 { continue; }
            checked |= 1 << y;
            let above = plane(reference);
            let spans_x = above.chunks_exact(nx).any(|row| row[0] > 0)
                && above.chunks_exact(nx).any(|row| row[nx - 1] > 0);
            let spans_z = above[..nx].iter().any(|&v| v > 0) && above[layer - nx..].iter().any(|&v| v > 0);
            if !spans_x && !spans_z { continue; }
            let weakest = |i| area(i).min(area(i - 1)).min(area(i + 1));
            let cut = weakest(y);
            let shaft = weakest(reference);
            if cut * 100 < shaft * support::TOWER_SHEAR_PERCENT { return Some((at, radius)); }
        }
        None
    }

    /// What a narrow box could not say: a thing wider than the box round a blast stands on that box's sides, which
    /// are taken for ground, however little is left under it. So a moment after a charge a box twice as wide is asked
    /// about in blocks of four cells (support.rs `far_loose`), and what is loose there, of what a charge reached,
    /// comes out as bodies. The work is spread over the solver's calls, at most `most` dense sectors sampled in each,
    /// streaming directly into `support::Blocks` without pinning 100 × 172 KB `Sector::Bits` slots (#541).
    /// Tall undermined skyscrapers collapse progressively in bounded-memory vertical waves rather than hovering or
    /// allocating a 50+ MB `Region` at once. Returns how many bodies were made.
    #[cfg(test)]
    pub(super) fn far(&mut self, most: usize) -> usize {
        let made = self.far_slice(most, true);
        if self.far.iter().any(|f| f.solved.is_some()) { made + self.far_slice(most, true) } else { made }
    }

    /// The box `far_slice` works on next: one already decided, or else the first whose wait is over.
    fn next_far(&self) -> Option<usize> {
        self.far.iter().position(|f| f.solved.is_some()).or_else(|| self.far.iter().position(|f| f.wait <= 0.0))
    }

    /// Whether the box `far_slice` would work on is to wait this call out behind a support job that let a building's
    /// worth go in it: not more than `FAR_HELD` calls in a row, whatever the blasts.
    pub(super) fn far_held(&mut self) -> bool {
        const FAR_HELD: u8 = 2;
        let Some(k) = self.next_far() else { return false };
        let f = &mut self.far[k];
        if f.held >= FAR_HELD { return false; }
        f.held += 1;
        true
    }

    /// Whether that box is to be decided, or let go: either is a call's work.
    pub(super) fn far_is_gathered(&self) -> bool {
        self.next_far().map(|k| &self.far[k]).is_some_and(|f| {
            f.solved.is_some() || (!self.far_waits_for_support() && f.found.as_ref().is_some_and(|f| f.next >= f.keys.len()))
        })
    }

    /// On phones, let active narrow SupportJobs finish and release their Region/solver buffers back to
    /// dlmalloc before starting a wide Far block gather so the two collapse pipelines never overlap (#544).
    /// A crush's small box is no bigger than one judged at once inside the step, and they come three a second while
    /// a building falls: waiting for those too, `far` would never run (#1924).
    pub(super) fn far_waits_for_support(&self) -> bool {
        self.tier == Tier::Phone && self.support_jobs.iter().any(|j| j.size().iter().product::<usize>() > CRUSH_CELLS)
    }

    /// `release`: whether a box all gathered may be decided in this slice, or one decided let go.
    pub(super) fn far_slice(&mut self, mut most: usize, release: bool) -> usize {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("far: gather and ask");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Far);
        let next = self.next_far();
        if let Some(k) = next { self.far[k].held = 0; }
        // One decided has dropped its region already and waits for nothing: it goes on the next call.
        if let Some(k) = next.filter(|&k| self.far[k].solved.is_some()) {
            return if release { self.let_go_far(k) } else { 0 };
        }
        if self.far_waits_for_support() {
            return 0;
        }
        let Some(k) = next else {
            self.ground.unpin_box();
            return 0;
        };
        let low = self.far[k].low;
        // The next slab may stand on a repair below its fine gather.
        // Reuse the coarse sector repair pass, retaining the exact cursor.
        let job = &mut self.far[k];
        if job.display_only && job.found.is_some()
            && self.ground.changed_since(job.edit_gen, low, [0, 1, 2].map(|a| low[a] + WIDE[a] as i32))
        {
            job.blocks = job.found.take().map(|found| found.blocks);
            job.repair_rounds = 0;
        }
        #[cfg(test)]
        let t0 = std::time::Instant::now();
        if self.far[k].found.is_none() {
            let nx_sec = WIDE[0] / SIDE;
            let ny_sec = WIDE[1] / SIDE;
            let nz_sec = WIDE[2] / SIDE;
            let total_sec = nx_sec * ny_sec * nz_sec;
            let s = SIDE as i32;
            let base = [low[0].div_euclid(s), low[1].div_euclid(s), low[2].div_euclid(s)];
            let (mut blocks, mut next_sector, mut edit_gen, mut repair_sectors, mut repair_next, mut repair_rounds) =
                match self.far[k].blocks.take() {
                    Some(b) => (
                        b,
                        self.far[k].next_sector,
                        self.far[k].edit_gen,
                        std::mem::take(&mut self.far[k].repair_sectors),
                        self.far[k].repair_next,
                        self.far[k].repair_rounds,
                    ),
                    None => {
                        let by = support::BLOCK;
                        let region = Region::new(low, [WIDE[0] / by, WIDE[1] / by, WIDE[2] / by]);
                        let count = vec![0u8; region.cells.len()];
                        (
                            support::Blocks { region, count, by },
                            0,
                            self.ground.edit_gen,
                            Vec::new(),
                            0,
                            0,
                        )
                    }
                };
            let mut made = 0usize;
            // Phase 1: finish the forward scan over `0..total_sec` monotonically so continuous local edits
            // never starve `next_sector` before the bounded post-pass repair phase (#541).
            while next_sector < total_sec {
                let sy = next_sector / (nx_sec * nz_sec);
                let rem = next_sector % (nx_sec * nz_sec);
                let sz = rem / nx_sec;
                let sx = rem % nx_sec;
                let key = [base[0] + sx as i32, base[1] + sy as i32, base[2] + sz as i32];
                let scanned = self.ground.sample_sector_blocks4(key, sx, sy, sz, false, &mut blocks);
                next_sector += 1;
                if scanned {
                    made += 1;
                    super::stats::tally(|t| t.far_sectors += 1);
                    if made >= most && next_sector < total_sec {
                        self.far[k].blocks = Some(blocks);
                        self.far[k].next_sector = next_sector;
                        self.far[k].edit_gen = edit_gen;
                        self.far[k].repair_sectors = repair_sectors;
                        self.far[k].repair_next = repair_next;
                        self.far[k].repair_rounds = repair_rounds;
                        return 0;
                    }
                }
            }
            // Phase 2: once the forward pass completes, drain any queued repairs and re-sample sectors
            // mutated since `edit_gen` (Bay pack loads, regrows, fills, or support-removing clears),
            // bounded to at most 8 post-pass rounds so continuous per-tick edits cannot livelock `Far`.
            loop {
                while repair_next < repair_sectors.len() {
                    if made >= most {
                        self.far[k].blocks = Some(blocks);
                        self.far[k].next_sector = next_sector;
                        self.far[k].edit_gen = edit_gen;
                        self.far[k].repair_sectors = repair_sectors;
                        self.far[k].repair_next = repair_next;
                        self.far[k].repair_rounds = repair_rounds;
                        return 0;
                    }
                    let lin = repair_sectors[repair_next] as usize;
                    let sy = lin / (nx_sec * nz_sec);
                    let rem = lin % (nx_sec * nz_sec);
                    let sz = rem / nx_sec;
                    let sx = rem % nx_sec;
                    let key = [base[0] + sx as i32, base[1] + sy as i32, base[2] + sz as i32];
                    let scanned = self.ground.sample_sector_blocks4(key, sx, sy, sz, true, &mut blocks);
                    repair_next += 1;
                    if scanned {
                        made += 1;
                        super::stats::tally(|t| t.far_sectors += 1);
                    }
                }
                repair_sectors.clear();
                repair_next = 0;
                if self.ground.edit_gen == edit_gen || repair_rounds >= 8 {
                    edit_gen = self.ground.edit_gen;
                    break;
                }
                self.ground.collect_far_repair_sectors(
                    edit_gen,
                    low,
                    nx_sec,
                    ny_sec,
                    nz_sec,
                    total_sec,
                    &mut repair_sectors,
                );
                edit_gen = self.ground.edit_gen;
                if repair_sectors.is_empty() {
                    break;
                }
                if repair_sectors.len() > 1 {
                    repair_sectors.sort_unstable();
                    repair_sectors.dedup();
                }
                repair_rounds = repair_rounds.saturating_add(1);
                if made >= most {
                    self.far[k].blocks = Some(blocks);
                    self.far[k].next_sector = next_sector;
                    self.far[k].edit_gen = edit_gen;
                    self.far[k].repair_sectors = repair_sectors;
                    self.far[k].repair_next = repair_next;
                    self.far[k].repair_rounds = repair_rounds;
                    return 0;
                }
            }
            most = most.saturating_sub(made);
            self.far[k].next_sector = next_sector;
            self.far[k].edit_gen = edit_gen;
            self.far[k].repair_sectors = Vec::new();
            self.far[k].repair_next = 0;
            self.far[k].repair_rounds = repair_rounds;
            // Only the authoritative base pass can start a tower collapse.
            // Recovery replays committed edits and must never release twice.
            if !self.far[k].display_only && self.far[k].from_y == low[1]
                && let Some((at, radius)) = self.tower_cut(&blocks)
                && {
                    let _cause = anomalies::scope_cause(anomalies::CAUSE_FAR_RELEASE, 0, 0);
                    self.ask_tall_far(at, radius)
                }
            {
                self.finish_far(k);
                self.prune_ground_mutations();
                return 0;
            }
            super::stats::tally(|t| t.far_solves += 1);
            let job = &self.far[k];
            let loose = if job.display_only {
                support::far_loose(&blocks, &job.impacts)
            } else {
                // Keep an active box's own impacts if the recent history rolls over.
                let recent = self.scars.len();
                for &impact in job.impacts.iter().chain(&job.inherited) {
                    if !self.scars[..recent].contains(&impact) { self.scars.push(impact); }
                }
                let loose = support::far_loose(&blocks, &self.scars);
                self.scars.truncate(recent);
                loose
            };
            if self.tier == Tier::Phone {
                crate::support::trim_phone_scratch();
            }
            let Some((mut lo, mut hi)) = support::far_box(&blocks, &loose).filter(|(_, hi)| hi[1] > job.from_y) else {
                self.finish_far(k);
                self.prune_ground_mutations();
                return 0;
            };
            lo[1] = lo[1].max(job.from_y);
            // Bound `part: Region` memory on tall/wide collapses (<= 1.2 MB on phone, 5 MB tablet, 12 MB desktop) by
            // taking the bottom vertical slab first and scheduling a follow-up wave immediately above it (#544: on
            // phone snap down to `by = 4` so a full 320x320 box stays <= 410K cells = 0.8 MB instead of 3.28M = 6.6 MB).
            let max_far_cells: usize = match self.tier {
                Tier::Phone => 600_000,
                Tier::Tablet => 2_500_000,
                Tier::Desktop => 6_000_000,
            };
            let dx = (hi[0] - lo[0]).max(1) as usize;
            let dz = (hi[2] - lo[2]).max(1) as usize;
            let dy = (hi[1] - lo[1]).max(1) as usize;
            let top = hi[1];
            if dx.saturating_mul(dz).saturating_mul(dy) > max_far_cells {
                let by = support::BLOCK as i32;
                let min_dy = if self.tier == Tier::Phone { by } else { 32 };
                let max_dy = (max_far_cells / dx.saturating_mul(dz).max(1)).max(min_dy as usize) as i32;
                let snapped_dy = ((max_dy / by) * by).max(min_dy);
                if lo[1] + snapped_dy < hi[1] {
                    hi[1] = lo[1] + snapped_dy;
                }
            }
            // A display pass only repeats what was let go, which its own later boxes do too.
            // (Before `part` is made: what it is told with is not held beside that.)
            let hung = if job.display_only { Vec::new() } else { support::hung(&blocks, &loose, HUNG_MOST) };
            let edge = if job.display_only { Vec::new() } else { support::edge(&blocks, &loose, burnt::most(self.tier).laid / 4) };
            let part = Region::new(lo, [(hi[0] - lo[0]) as usize, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize]);
            let mut found = Found { blocks, loose, hung, edge, part, keys: Vec::new(), next: 0, top, edits_gen_at: self.ground.edit_gen, asked_at: self.ground.edit_gen };
            found.start_slab(self.ground.edit_gen);
            #[cfg(test)]
            if std::env::var("TIMES").is_ok() { eprintln!("    far at {low:?}: asked in {:.0} ms ({made} sectors made); loose from {lo:?} to {hi:?} (clamped={}), {} sectors to gather", t0.elapsed().as_secs_f32() * 1e3, hi[1] < top, found.keys.len()) }
            self.far[k].found = Some(found);
            self.prune_ground_mutations();
        }
        let found = self.far[k].found.as_mut().unwrap();
        if found.next < found.keys.len() {
            let s = SIDE as i32;
            let plo = found.part.low;
            let [pnx, pny, pnz] = found.part.size;
            let phi = [plo[0] + pnx as i32, plo[1] + pny as i32, plo[2] + pnz as i32];
            let sbox = (
                [plo[0].div_euclid(s), plo[1].div_euclid(s), plo[2].div_euclid(s)],
                [(phi[0] - 1).div_euclid(s), (phi[1] - 1).div_euclid(s), (phi[2] - 1).div_euclid(s)],
            );
            let mut last_col = None;
            while found.next < found.keys.len() {
                if most == 0 {
                    return 0;
                }
                let key = found.keys[found.next];
                let cold = self.ground.region_sector(key[0], key[1], key[2], &mut last_col, sbox, true, false, &mut found.part);
                found.next += 1;
                super::stats::tally(|t| t.far_gathered += 1);
                if cold {
                    most -= 1;
                }
            }
        }
        if !release {
            return 0;
        }
        let display_only = self.far[k].display_only;
        let mut found = self.far[k].found.take().unwrap();
        let next_y = found.part.low[1] + found.part.size[1] as i32;
        let clamped_top = next_y < found.top;
        // Reconcile any fills/regrows/edits applied while `Found` was gathering sectors over multiple steps so
        // air-to-leaf fills or WOOD-to-LEAVES bridge edits inside `found.part` are reflected before `release_far`.
        // Reconcile sector-by-sector (`region_sector` with `avoid_evict: true, regather: true`) rather than
        // cell-by-cell via `ground.kind`, which thrashed `Ground::kept` when a wide box spanned > `keep_limit`
        // sectors (#544).
        if self.ground.edit_gen != found.edits_gen_at {
            let plo = found.part.low;
            let [pnx, pny, pnz] = found.part.size;
            let phi = [plo[0] + pnx as i32, plo[1] + pny as i32, plo[2] + pnz as i32];
            let all_fills = found.edits_gen_at < self.ground.dropped_mutation_gen;
            let s = SIDE as i32;
            let mut sectors: Vec<[i32; 3]> = Vec::new();
            let push_box_sectors = |lo: [i32; 3], hi: [i32; 3], out: &mut Vec<[i32; 3]>| {
                let sx0 = lo[0].div_euclid(s);
                let sx1 = (hi[0] - 1).div_euclid(s);
                let sy0 = lo[1].div_euclid(s);
                let sy1 = (hi[1] - 1).div_euclid(s);
                let sz0 = lo[2].div_euclid(s);
                let sz1 = (hi[2] - 1).div_euclid(s);
                for sz in sz0..=sz1 {
                    for sx in sx0..=sx1 {
                        for sy in sy0..=sy1 {
                            out.push([sx, sy, sz]);
                        }
                    }
                }
            };
            if !all_fills {
                for &(mgen, _, mlo, mhi) in &self.ground.recent_mutations {
                    if mgen <= found.edits_gen_at {
                        continue;
                    }
                    let lo = [mlo[0].max(plo[0]), mlo[1].max(plo[1]), mlo[2].max(plo[2])];
                    let hi = [mhi[0].min(phi[0]), mhi[1].min(phi[1]), mhi[2].min(phi[2])];
                    if lo[0] < hi[0] && lo[1] < hi[1] && lo[2] < hi[2] {
                        push_box_sectors(lo, hi, &mut sectors);
                    }
                }
            } else {
                push_box_sectors(plo, phi, &mut sectors);
            }
            if !sectors.is_empty() {
                // Sort by (sz, sx, sy) so `last_col` reuses `city::span` across vertical slices and dedup visits each sector once.
                sectors.sort_unstable_by_key(|&[sx, sy, sz]| (sz, sx, sy));
                sectors.dedup();
                let sbox = (
                    [plo[0].div_euclid(s), plo[1].div_euclid(s), plo[2].div_euclid(s)],
                    [(phi[0] - 1).div_euclid(s), (phi[1] - 1).div_euclid(s), (phi[2] - 1).div_euclid(s)],
                );
                let mut last_col = None;
                super::stats::tally(|t| t.far_gathered = t.far_gathered.saturating_add(super::stats::count(sectors.len())));
                for [sx, sy, sz] in sectors {
                    self.ground.region_sector(sx, sy, sz, &mut last_col, sbox, true, true, &mut found.part);
                }
            }
        }
        // `found.part` is now fully reconciled against `self.ground` at the current `edit_gen`, so
        // `release_far_waves_with_kind` needs zero per-cell `ground.solid`/`ground.kind` probes (#544).
        let (pieces, dust, mut waves) = support::release_far_waves_with_kind(
            &mut found.part,
            &found.blocks,
            &found.loose,
            true,
            clamped_top,
            |_c, _want_kind| (true, None),
        );
        if self.tier == Tier::Phone {
            crate::support::trim_phone_scratch();
        }
        // A display pass leaves the wood intact. Snapping a wave back
        // to a sector could keep finding that same slab. Walk the original
        // loose blocks bottom to top instead, reusing the bounded buffer.
        if display_only && clamped_top {
            self.recover_display_cuts(&pieces, &dust);
            self.far[k].from_y = next_y;
            found.part.low[1] = next_y;
            found.part.size[1] = found.part.size[1].min((found.top - next_y) as usize);
            found.part.cells.truncate(found.part.size.iter().product());
            found.part.cells.fill(0);
            found.start_slab(self.ground.edit_gen);
            self.far[k].found = Some(found);
            self.prune_ground_mutations();
            return 0;
        }
        // The slab was cut off at its top, and nothing in it reached so far: rubble lay lowest. The rest is asked about all the
        // same. A phone, whose slabs are a few metres, left a whole crown over its own rubble.
        if clamped_top && waves.is_empty() {
            waves.extend(support::loose_over(&found.blocks, &found.loose, next_y));
        }
        // Drop the multi-megabyte `part` and `blocks` before splitting & creating bodies.
        let (low, size, asked_at) = (found.part.low, found.part.size, found.asked_at);
        let (hung, edge) = (std::mem::take(&mut found.hung), std::mem::take(&mut found.edge));
        drop(found);
        // What stands in one piece across several houses is not one stiff thing.
        let mut pieces: Vec<support::Loose> = pieces.into_iter().flat_map(parts).collect();
        // They are held over a call: only what they are.
        for p in &mut pieces { p.runs.shrink_to_fit(); }
        pieces.shrink_to_fit();
        let mut dust = dust;
        dust.shrink_to_fit();
        #[cfg(test)]
        if std::env::var("TIMES").is_ok() { eprintln!("    far at {low:?}: last gather and pieces {:.0} ms; {} bodies of {} cells", t0.elapsed().as_secs_f32() * 1e3, pieces.len(), pieces.iter().map(|p| p.cells).sum::<usize>()) }
        let mut reach = ([i32::MAX; 3], [i32::MIN; 3]);
        for r in pieces.iter().flat_map(|p| p.runs.iter()).chain(dust.iter()) {
            reach.0 = [reach.0[0].min(r.x0), reach.0[1].min(r.y), reach.0[2].min(r.z)];
            reach.1 = [reach.1[0].max(r.x1), reach.1[1].max(r.y + 1), reach.1[2].max(r.z + 1)];
        }
        // Which blocks stand was asked when the box was first gathered: a fill next to what it found loose since then
        // may hold it up, which the fine cells cannot tell. Ask again, twice at most, so it cannot be put off for ever.
        if !display_only && self.far[k].restarts < 2 && self.refilled_near(asked_at, reach) {
            self.ask_far_again(k);
            return 0;
        }
        self.far[k].solved = Some(Solved { pieces, dust, waves, over: if clamped_top { next_y } else { i32::MIN }, hung, edge, low, size, reach, edits_gen_at: self.ground.edit_gen });
        self.prune_ground_mutations();
        // Deciding what a tower comes down as and making it come down are each a slow step's work (#1924). Nothing
        // is pending for a display pass: it makes no bodies. Nor for one decided again after its first went stale.
        if display_only || self.far[k].at_once { self.let_go_far(k) } else { 0 }
    }

    /// Whether anything filled in or grew back within a cell of `reach` since `since`, or the edits since are no longer
    /// all known.
    fn refilled_near(&self, since: u64, reach: ([i32; 3], [i32; 3])) -> bool {
        let (lo, hi) = (reach.0.map(|c| c - 1), reach.1.map(|c| c + 1));
        since < self.ground.dropped_mutation_gen
            || self.ground.recent_mutations.iter().any(|&(g, fill, a, b)| fill && g > since && (0..3).all(|i| a[i] < hi[i] && b[i] > lo[i]))
    }

    /// Asks the box at `k` again from the start, keeping its impacts. That time it decides and lets go in one call.
    fn ask_far_again(&mut self, k: usize) {
        let f = &mut self.far[k];
        let mut again = Far::new(f.low, 0.0, f.display_only);
        again.impacts = std::mem::take(&mut f.impacts);
        again.inherited = std::mem::take(&mut f.inherited);
        again.from_y = f.from_y;
        again.rest_at = f.rest_at;
        again.at_once = true;
        again.restarts = f.restarts.saturating_add(1);
        *f = again;
        let low = self.far[k].low;
        self.ground.unpin_box_if(low, WIDE);
        self.prune_ground_mutations();
    }

    /// What a wide box was found to let go leaves the world and is bodies, all in this call, as the world now stands.
    fn let_go_far(&mut self, k: usize) -> usize {
        let _cause = anomalies::scope_cause(anomalies::CAUSE_FAR_RELEASE, 0, 0);
        let display_only = self.far[k].display_only;
        let solved = self.far[k].solved.take().unwrap();
        // Something filled or grew back next to what it found loose since, or the edits since are no longer all
        // known: what stands may have changed, which no recheck of the loose cells can tell. Ask the box again, and
        // that time decide and let go in one call, so it cannot be put off for ever.
        if self.far[k].restarts < 2 && self.refilled_near(solved.edits_gen_at, solved.reach) {
            self.ask_far_again(k);
            return 0;
        }
        super::stats::tally(|t| t.far_releases += 1);
        super::stats::tally(|t| t.far_cells = t.far_cells.max(super::stats::count(solved.size.iter().product())));
        self.finish_far(k);
        let (pieces, dust) = self.recheck_loose(solved.pieces, solved.dust, solved.edits_gen_at, solved.low, solved.size, false);
        let let_go = !pieces.is_empty() || !dust.is_empty();
        let made = if display_only {
            self.recover_display_cuts(&pieces, &dust);
            0
        } else {
            self.take(pieces, dust, None, usize::MAX)
        };
        // Progressive tall-tower collapse: schedule follow-up wide boxes at each sheared upper plane so a
        // 260 m skyscraper (Transamerica Pyramid) pancakes smoothly wave-by-wave to the ground.
        for w in solved.waves {
            let next_low = Self::far_low(w);
            if display_only && !self.ground.overlaps_display(next_low, WIDE) { continue; }
            // Over a slab the next one starts at its top. From the lowest loose block up again it found what had come to
            // rest there since, and on a phone it would go round on that for good under a crown nothing held.
            self.schedule_far_from(next_low, w, 32, display_only, true, solved.over);
        }
        if let_go {
            self.fire.undercut.let_go();
            self.look_later(solved.edge);
            for at in solved.hung {
                self.trace_hold(at);
            }
        }
        made
    }

    pub(super) fn fitting_chip(in_shop: bool, hit_materials: u16) -> bool {
        let fittings = (1 << GLASS) | (1 << WOOD);
        in_shop && hit_materials & !fittings == 0
    }

    pub(super) fn blast_support_size(&self, radius: i32, tall_owned: bool) -> [usize; 3] {
        let max_side = match self.tier {
            Tier::Phone => 96,
            Tier::Tablet => SETTLE[0].min(128),
            Tier::Desktop => SETTLE[0],
        };
        let max_y = if self.tier == Tier::Phone { 144 } else { SETTLE[1] };
        let rel_side = ((radius.max(4) * 8 + 32) as usize).min(max_side);
        if tall_owned {
            let side = rel_side.min(if self.tier == Tier::Phone { 96 } else { 112 });
            [side, max_y.min(144), side]
        } else {
            [rel_side, max_y, rel_side]
        }
    }

    /// A blast at a point. The centre drops as rubble and the outer shell flies out in lumps.
    /// Glass shatters, charged cells go off in turn, and what is left unheld comes loose.
    /// `after` is how many of the solver's own edits the blast's maker had heard of; `spark` is whether it sets things
    /// alight. Returns how many bodies were made.
    pub fn blast(&mut self, at: [i32; 3], radius: i32, after: Option<usize>, spark: bool) -> usize {
        let _cause = anomalies::scope_cause(anomalies::CAUSE_BLAST, 0, 0);
        self.fell_round(at, radius, self.ground.edit_insert_at(after));
        let far = radius * 3 + 2;
        let edit = Edit::Ball { centre: at, radius, kind: 0 };
        let (lo, hi) = reach(&edit);
        let s = SIDE as i32;

        let insert_at = self.ground.edit_insert_at(after);
        let commutes = insert_at == self.ground.edits.len()
            || !self.ground.boxes[insert_at..].iter().any(|(a, b)| (0..3).all(|i| a[i] < hi[i] && b[i] > lo[i]));

        // Duplicate identical blast with no intervening fill in its reach empties zero cells: record and return in O(1).
        if commutes && self.ground.is_duplicate_blast(at, radius, (lo, hi)) {
            let last = insert_at == self.ground.edits.len();
            self.ground.insert_edit_record(insert_at, edit, false, (lo, hi));
            self.ground.push_latest((lo, hi));
            self.ground.record_mutation(!last, (lo, hi));
            return 0;
        }

        // Tall skyscrapers (> 36 m) are owned exclusively by `TallFar` so `Far` never runs a competing 23 MB pass on them,
        // and local `release_box` stays tight (`<= 96x144x96` on phone, `<= 112x144x112` on desktop/tablet).
        let tall_owned = radius >= TALL_CHARGE && self.ask_tall_far(at, radius);
        let rel_size = self.blast_support_size(radius, tall_owned);
        let rel_low = [at[0] - rel_size[0] as i32 / 2, at[1] - 48.min(rel_size[1] as i32 / 2), at[2] - rel_size[2] as i32 / 2];
        let rel_sbox = (
            rel_low.map(|v| v.div_euclid(s)),
            [
                (rel_low[0] + rel_size[0] as i32 - 1).div_euclid(s),
                (rel_low[1] + rel_size[1] as i32 - 1).div_euclid(s),
                (rel_low[2] + rel_size[2] as i32 - 1).div_euclid(s),
            ],
        );

        #[cfg(test)]
        let t0 = std::time::Instant::now();
        let mut caught_seeds: Vec<[i32; 3]> = Vec::new();
        let mut lumps: Map<[i32; 3], Vec<([i32; 3], Kind)>> = Map::default();
        let mut loose: Vec<([i32; 3], Kind)> = Vec::new();
        let (wide, tall) = ((radius / 3).clamp(5, 14), (radius / 4).clamp(4, 11));
        // Keep the existing 40% radius for the pulverised core. Throw the same shell as before,
        // but never also put those flying bricks straight back in the opening as rubble (#2965).
        let core_r2 = (radius * radius) as f32 * 0.16;
        let wander = |a: i32, b: i32, seed: u32| (hash3(a >> 2, b >> 2, seed as i32, 11) & 3) as i32;
        let lump_of = |c: [i32; 3]| [
            (c[0] + wander(c[1], c[2], 1)).div_euclid(wide),
            (c[1] + wander(c[0], c[2], 2)).div_euclid(tall),
            (c[2] + wander(c[0], c[1], 3)).div_euclid(wide),
        ];
        let frame_reach = frame_reach(radius);
        let mut panes: Vec<[i32; 3]> = Vec::new();

        // A one-cell chip needs the actual material set, including glass in
        // cold sectors. Skipping those sectors would make support depend on cache state.
        let in_shop = radius == 1 && self.ground.walk_in_fitting(at);
        let mut hit_materials = 0u16;
        let skinned = crate::bay::quarter_landmark_near(lo, hi);
        let mut broke: Vec<Run> = Vec::new();
        let emptied = |c: [i32; 3], kind: Kind, d2: i64| {
            if skinned {
                match broke.last_mut() {
                    Some(r) if r.x1 == c[0] && r.y == c[1] && r.z == c[2] => r.x1 += 1,
                    _ => broke.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }),
                }
            }
            // Rubble holds nothing up.
            if !crate::kinds::rubble(kind) {
                hit_materials |= 1u16 << material(kind);
            }
            if material(kind) == GLASS && frame_reach.is_some_and(|r| d2 <= i64::from(r + FRAME_UNDER).pow(2)) && !crate::kinds::rubble(kind) {
                panes.push(c);
            }
            if material(kind) == GLASS || charged(kind) {
                return;
            }
            if (d2 as f32) < core_r2 {
                loose.push((c, kind));
                return;
            }
            lumps.entry(lump_of(c)).or_default().push((c, kind));
        };
        if commutes {
            self.ground.blast_stream(at, radius, Some(insert_at), Some(rel_sbox), radius != 1, |c| caught_seeds.push(c), emptied);
        } else {
            self.ground.blast_stream_overlap(at, radius, after, Some(rel_sbox), |c| caught_seeds.push(c), emptied);
        }
        // The frame goes with its pane, as an edit of the solver's own: who hears of the blast hears of that after it.
        if let Some(reach) = frame_reach {
            let frame = self.frame_round(&panes, at, reach);
            self.change(frame.iter().map(|&([x, y, z], _)| Run { x0: x, x1: x + 1, y, z, kind: 0 }).collect());
            // Pieces of its own beside the blast's: no blast has a lump this far out.
            for (i, piece) in splinters(frame).into_iter().enumerate() {
                lumps.insert([i32::MAX, i as i32, 0], piece);
            }
        }
        #[cfg(test)]
        let t1 = std::time::Instant::now();
        // Where it only just broke through a landmark, the skin of the far side is past its reach and has nothing behind it.
        let skin = self.skin_of(&broke);
        drop(broke);
        // (Not `change`, which would take the skin of the skin: a second cell of air, and what is drawn in it.)
        self.change_only(skin);
        if !caught_seeds.is_empty() {
            self.go_up(&caught_seeds);
        }
        self.invalidate_joint_world_anchors();
        self.wake_in_cells(at, at.map(|c| c + 1), far);
        self.shove(at, radius);
        let made = self.lumps_from_map(lumps, loose, at, radius, usize::MAX);
        #[cfg(test)]
        if std::env::var("TIMES").is_ok() { eprintln!("    blast of {radius}: stream {:.0} ms, lumps {:.0} ms", (t1 - t0).as_secs_f32() * 1e3, t1.elapsed().as_secs_f32() * 1e3) }
        // What can burn round the blast, and is still there, may catch: about one cell in twelve.
        if spark {
            self.ignite(at, radius + radius / 2, true);
        }
        // A hammer blow is asked about in a small box, a charge in the whole one, and then in a wider one.
        if radius >= FAR_FROM && !tall_owned {
            self.ask_far(at, radius);
        }
        // A bottle stands directly on its shelf. A chip through both must
        // release loose stock without re-evaluating the storeys above (#1443).
        // Keep the usual structural check outside the room and for masonry.
        // A shot into the hole that the last one left breaks nothing, or only splinters lying in it: nothing above has less
        // to stand on (#2504).
        let local = (radius == 1 && hit_materials == 0) || Self::fitting_chip(in_shop, hit_materials);
        let size = if local { Self::DISPLAY_SUPPORT } else { rel_size };
        made + self.release_box(at, radius, size, usize::MAX)
    }

    /// The wood that held the panes a blast has emptied (`panes`): up to `FRAME_UNDER` cells under the glass or
    /// `FRAME_BESIDE` beside it, no further than `reach` from the blast. In order of height, z and x.
    fn frame_round(&mut self, panes: &[[i32; 3]], at: [i32; 3], reach: i32) -> Vec<([i32; 3], Kind)> {
        let Some(&first) = panes.first() else { return Vec::new() };
        let mut near: Vec<[i32; 3]> = Vec::new();
        let (lo, hi) = panes.iter().fold((first, first), |(lo, hi), c| ([0, 1, 2].map(|a| lo[a].min(c[a])), [0, 1, 2].map(|a| hi[a].max(c[a]))));
        // One bit for each cell round the panes, so that each is asked once however much glass it is beside.
        let low = [lo[0] - FRAME_BESIDE, lo[1] - FRAME_UNDER, lo[2] - FRAME_BESIDE];
        let size = [hi[0] + FRAME_BESIDE + 1 - low[0], hi[1] + 1 - low[1], hi[2] + FRAME_BESIDE + 1 - low[2]].map(|v| v as usize);
        let mut seen = vec![0u64; (size[0] * size[1] * size[2]).div_ceil(64)];
        for &[x, y, z] in panes {
            for cy in y - FRAME_UNDER..=y {
                for cz in z - FRAME_BESIDE..=z + FRAME_BESIDE {
                    for cx in x - FRAME_BESIDE..=x + FRAME_BESIDE {
                        let i = (cx - low[0]) as usize + size[0] * ((cz - low[2]) as usize + size[2] * (cy - low[1]) as usize);
                        if seen[i >> 6] >> (i & 63) & 1 != 0 { continue; }
                        seen[i >> 6] |= 1 << (i & 63);
                        let d = [cx - at[0], cy - at[1], cz - at[2]].map(i64::from);
                        if d[0] * d[0] + d[1] * d[1] + d[2] * d[2] <= i64::from(reach).pow(2) { near.push([cx, cy, cz]); }
                    }
                }
            }
        }
        near.sort_unstable_by_key(|c| (c[1], c[2], c[0]));
        near.into_iter()
            .map(|c| (c, self.ground.kind(c[0], c[1], c[2])))
            .filter(|&(_, kind)| material(kind) == WOOD && !crate::kinds::rubble(kind) && !charged(kind))
            .collect()
    }

    /// Check the footprint without scheduling a second collapse on recovery.
    pub(super) fn tall_far_center(at: [i32; 3]) -> Option<(i32, i32)> {
        let s = SIDE as i32;
        let probe_y = at[1] + 140;
        let (mut cx, mut cz) = (at[0], at[2]);
        let mut tall = false;
        if crate::bay::on() {
            // Find a tall building column near `at` (blast may be on an outer wall or inside a fresh crater).
            let mut seed: Option<[i32; 2]> = None;
            'find: for r in [0i32, 32, 64, 112] {
                for &(dx, dz) in &[(0, 0), (r, 0), (-r, 0), (0, r), (0, -r), (r, r), (-r, r), (r, -r), (-r, -r)] {
                    let (px, pz) = (at[0] + dx, at[2] + dz);
                    let (_, top, _) = crate::bay::column_built(px, pz);
                    if top > at[1] + 360 {
                        seed = Some([px, pz]);
                        break 'find;
                    }
                    if r == 0 {
                        break;
                    }
                }
            }
            if let Some([sx0, sz0]) = seed {
                tall = true;
                let (mut x_lo, mut x_hi) = (sx0, sx0);
                while sx0 - x_lo < 440 && crate::bay::column_built(x_lo - 16, sz0).1 > probe_y { x_lo -= 16; }
                while x_hi - sx0 < 440 && crate::bay::column_built(x_hi + 16, sz0).1 > probe_y { x_hi += 16; }
                let mx = (x_lo + x_hi) / 2;
                let (mut z_lo, mut z_hi) = (sz0, sz0);
                while sz0 - z_lo < 440 && crate::bay::column_built(mx, z_lo - 16).1 > probe_y { z_lo -= 16; }
                while z_hi - sz0 < 440 && crate::bay::column_built(mx, z_hi + 16).1 > probe_y { z_hi += 16; }
                let mz = (z_lo + z_hi) / 2;
                // Second X and Z cross-pass to converge accurately on tapered/L-shaped towers even from a corner blast.
                let (mut x_lo2, mut x_hi2) = (mx, mx);
                while mx - x_lo2 < 440 && crate::bay::column_built(x_lo2 - 16, mz).1 > probe_y { x_lo2 -= 16; }
                while x_hi2 - mx < 440 && crate::bay::column_built(x_hi2 + 16, mz).1 > probe_y { x_hi2 += 16; }
                cx = (x_lo2 + x_hi2) / 2;
                let (mut z_lo2, mut z_hi2) = (mz, mz);
                while mz - z_lo2 < 440 && crate::bay::column_built(cx, z_lo2 - 16).1 > probe_y { z_lo2 -= 16; }
                while z_hi2 - mz < 440 && crate::bay::column_built(cx, z_hi2 + 16).1 > probe_y { z_hi2 += 16; }
                cz = (z_lo2 + z_hi2) / 2;
            }
        } else {
            let (_, last) = city::span(at[0].div_euclid(s), at[2].div_euclid(s), 0);
            if last * s + s > at[1] + 360 {
                tall = true;
            }
        }
        tall.then_some((cx, cz))
    }

    /// Schedules a coarse 64 m skyscraper collapse check (`TallFar`, `by = 8`) when a charge strikes a tall building
    /// (`> 36 m` above the blast), auto-centering the 64 m box on the building's actual footprint so 50-60 m wide
    /// skyscrapers like the Transamerica Pyramid sit completely clear of the box's side walls.
    /// Returns `true` when `TallFar` owns this blast so `Bodies::far` skips duplicate wide-box work.
    pub(super) fn ask_tall_far(&mut self, at: [i32; 3], radius: i32) -> bool {
        let Some((cx, cz)) = Self::tall_far_center(at) else { return false };
        let s = SIDE as i32;
        if self.scars.len() >= DISPLAY_HIT_LIMIT {
            self.scars.remove(0);
        }
        self.scars.push((at, radius));
        let low = [
            (cx - TALL_WIDE[0] as i32 / 2 + s / 2).div_euclid(s) * s,
            (at[1] - s).div_euclid(s) * s,
            (cz - TALL_WIDE[2] as i32 / 2 + s / 2).div_euclid(s) * s,
        ];
        // Deduplicate overlapping base-blast skyscraper jobs (within 2 horizontal / 1 vertical sector) while never
        // hijacking an in-flight upward progressive-collapse `cascade` wave.
        match self.tall_far.iter_mut().find(|f| {
            !f.cascade
                && (f.low[0] - low[0]).abs() <= 2 * s
                && (f.low[1] - low[1]).abs() <= s
                && (f.low[2] - low[2]).abs() <= 2 * s
        }) {
            Some(waiting) => {
                if waiting.blocks.is_some() {
                    waiting.recheck = true;
                    waiting.recheck_low = Some(low);
                } else {
                    waiting.low = low;
                    waiting.wait = waiting.wait.min(0.25);
                }
            }
            None => {
                let tall_cap = if self.tier == Tier::Phone { 3 } else { 8 };
                if self.tall_far.len() >= tall_cap {
                    // Evict an idle base job first if present, preserving active upward cascades.
                    if let Some(ev) = self.tall_far.iter().position(|f| !f.cascade) {
                        self.tall_far.remove(ev);
                    } else {
                        self.tall_far.remove(0);
                    }
                }
                self.queue_tall_far(TallFar { low, wait: 0.25, blocks: None, next_col: 0, next_sy: 0, recheck: false, recheck_low: None, cascade: false, cleave: None });
            }
        }
        true
    }

    /// Advances one queued 64 m skyscraper collapse job (`TallFar`): samples `8x8x8` coarse blocks column-by-column
    /// with strict per-frame work budgets (`<= 1` edited sector fill per frame, skipping empty air columns for free),
    /// runs `support::tall_far_loose` with true overburden weight + horizontal cross-section shear, clears loose slabs
    /// in bounded vertical waves, spawns tumbling facade chunks + billowing dust, and schedules the next upward
    /// wave until the whole tower reaches the ground.
    pub(super) fn tall_far_step(&mut self, mut budget_fills: usize) -> usize {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("tall far");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Tall);
        let _cause = anomalies::scope_cause(anomalies::CAUSE_TALL_FAR, 0, 0);
        if self.tier == Tier::Phone && (!self.support_jobs.is_empty() || !self.far.is_empty() || !self.followed.is_empty()) {
            return 0;
        }
        // Prioritize active upward collapse cascades over newly queued base scans so an ongoing collapse never pauses.
        let Some(k) = self
            .tall_far
            .iter()
            .position(|f| f.cascade && f.wait <= 0.0)
            .or_else(|| self.tall_far.iter().position(|f| f.wait <= 0.0))
        else {
            return 0;
        };
        let low = self.tall_far[k].low;
        let s = SIDE as i32;
        let (sx_n, sy_n, sz_n) = (TALL_WIDE[0] / SIDE, TALL_WIDE[1] / SIDE, TALL_WIDE[2] / SIDE);
        let total_cols = sx_n * sz_n;
        if self.tall_far[k].blocks.is_none() {
            let bsize = [TALL_WIDE[0] / TALL_BLOCK, TALL_WIDE[1] / TALL_BLOCK, TALL_WIDE[2] / TALL_BLOCK];
            let region = Region::new(low, bsize);
            let count = vec![0u8; region.cells.len()];
            self.tall_far[k].blocks = Some(support::Blocks { region, count, by: TALL_BLOCK });
            self.tall_far[k].next_col = 0;
            self.tall_far[k].next_sy = 0;
        }
        let base_s = low.map(|v| v.div_euclid(s));
        let mut work_cols = 0usize;
        let max_cols_per_frame = if self.tier == Tier::Desktop { 8 } else { 6 };
        let initial_fills = budget_fills;
        while self.tall_far[k].next_col < total_cols {
            let idx = self.tall_far[k].next_col;
            let start_sy = self.tall_far[k].next_sy;
            let dst_sx = idx % sx_n;
            let dst_sz = idx / sx_n;
            let blocks = self.tall_far[k].blocks.as_mut().unwrap();
            let (next_sy, did_work) = self.ground.sample_col_coarse8(
                base_s[0] + dst_sx as i32,
                base_s[1],
                base_s[2] + dst_sz as i32,
                dst_sx,
                dst_sz,
                start_sy,
                sy_n,
                &mut budget_fills,
                blocks,
            );
            if next_sy < sy_n {
                self.tall_far[k].next_sy = next_sy;
                return 0;
            }
            self.tall_far[k].next_col += 1;
            self.tall_far[k].next_sy = 0;
            if did_work {
                work_cols += 1;
                super::stats::tally(|t| t.tall_columns += 1);
                if work_cols >= max_cols_per_frame {
                    return 0;
                }
            }
        }
        // Defer wave emission to the next frame if this frame already spent time sampling columns/fills,
        // keeping wave-firing latency completely separate from column sampling.
        if work_cols > 0 || budget_fills < initial_fills {
            return 0;
        }

        let TallFar { low, blocks: Some(mut blocks), recheck, recheck_low, cascade, cleave, .. } = self.tall_far.remove(k) else { unreachable!() };
        super::stats::tally(|t| t.tall_solves += 1);
        let [bnx, bny, bnz] = blocks.region.size;
        super::stats::tally(|t| t.tall_cells = t.tall_cells.saturating_add(super::stats::count(bnx * bny * bnz)));
        let blayer = bnx * bnz;
        let top_y = low[1] + TALL_WIDE[1] as i32;
        let mut overburden = vec![0u32; blayer];
        let top_off = (bny - 1) * blayer;
        let top2_off = bny.saturating_sub(2) * blayer;
        const QUINCUNX: [(i32, i32); 5] = [(4, 4), (0, 0), (7, 0), (0, 7), (7, 7)];
        for bz in 0..bnz {
            let wz0 = low[2] + (bz as i32) * TALL_BLOCK as i32;
            for bx in 0..bnx {
                let col = bz * bnx + bx;
                if blocks.count[top_off + col] == 0 && blocks.count[top2_off + col] == 0 {
                    continue;
                }
                let wx0 = low[0] + (bx as i32) * TALL_BLOCK as i32;
                let roof_y = if crate::bay::on() {
                    let mut best = i32::MIN;
                    for &(ox, oz) in &QUINCUNX {
                        best = best.max(crate::bay::column_built(wx0 + ox, wz0 + oz).1);
                    }
                    best
                } else {
                    city::span((wx0 + 4).div_euclid(s), (wz0 + 4).div_euclid(s), 0).1 * s + s
                };
                if roof_y > top_y {
                    overburden[col] = ((roof_y - top_y).min(3200) as u32) * 64;
                }
            }
        }

        // A Cleave's kerf is thinner than a block: the blocks it straddles are taken for air while what is loose is
        // asked, then given back, and those under a block that came loose clear only over the sheet (#254).
        let planes: Vec<CleavePlane> = self.cleaves.iter().copied().chain(cleave.map(|c| c.0)).collect();
        let severed = sever(&mut blocks, &planes);
        let mut loose = support::tall_far_loose(&blocks, &overburden, &self.scars);
        if self.tier == Tier::Phone {
            crate::support::trim_phone_scratch();
        }
        // A cut lets go of the piece it freed, over its sheet: not of whatever else the box's rule finds loose round
        // it or under it.
        if let Some((plane, foot)) = cleave {
            for by in 0..bny {
                for bz in 0..bnz {
                    for bx in 0..bnx {
                        let c = [low[0] + bx as i32 * 8, low[1] + by as i32 * 8, low[2] + bz as i32 * 8];
                        let out = c[0] + 8 <= foot[0] || c[0] >= foot[2] || c[2] + 8 <= foot[1] || c[2] >= foot[3];
                        if out || plane.side(c.map(|v| v as f32 + 4.0)) <= 0.0 {
                            loose[bx + bnx * (bz + bnz * by)] = false;
                        }
                    }
                }
            }
        }
        let clip = unsever(&mut blocks, &severed, &mut loose, &planes);
        let clip_at = |i: usize| if clip.is_empty() { i32::MIN } else { clip.get(&i).copied().unwrap_or(i32::MIN) };
        // Find vertical range of loose non-ground built blocks.
        let (mut lo_by, mut hi_by, mut loose_count) = (bny, 0usize, 0usize);
        for by in 0..bny {
            let y_off = by * blayer;
            for i in y_off..y_off + blayer {
                if loose[i] && blocks.count[i] > 0 && !support::is_ground(blocks.region.cells[i]) {
                    lo_by = lo_by.min(by);
                    hi_by = hi_by.max(by + 1);
                    loose_count += 1;
                }
            }
        }
        if loose_count == 0 {
            let next = recheck_low.unwrap_or(low);
            if recheck && !self.tall_far.iter().any(|f| f.low == next) {
                self.queue_tall_far(TallFar { low: next, wait: 0.15, blocks: None, next_col: 0, next_sy: 0, recheck: false, recheck_low: None, cascade, cleave });
            }
            return 0;
        }

        // Collapse in bounded vertical waves (`>= 8` layers = `6.4 m` = 1 full sector tall so `next_low[1]` strictly climbs).
        let avg_blocks_per_layer = loose_count / (hi_by - lo_by).max(1);
        let max_layers = if avg_blocks_per_layer <= 220 {
            16
        } else if avg_blocks_per_layer <= 450 {
            12
        } else {
            8
        };
        let slice_hi_by = (lo_by + max_layers).min(hi_by);
        let top_loose = (0..blayer).any(|col| {
            overburden[col] > 0 && (loose[top_off + col] || loose[top2_off + col])
        });
        #[cfg(test)]
        if std::env::var("TIMES").is_ok() { eprintln!("    tall wave at {low:?}: loose {loose_count} in layers {lo_by}..{hi_by} of {bny}, this wave to {slice_hi_by}; {} blocks severed, {} clipped, cascade {cascade}", severed.len(), clip.len()) }
        // What a cut freed has no plan of the city's over it: it goes on up while it reaches the box's top.
        let hits_top = slice_hi_by < hi_by || (hi_by + 1 >= bny && (top_loose || cleave.is_some()));

        // Compute top-plane centroid (for follow-up wave) and collect outer-perimeter blocks (for facade chunks + dust).
        let (mut top_sx, mut top_sz, mut top_cnt) = (0i64, 0i64, 0i64);
        let (mut mid_sx, mut mid_sy, mut mid_sz, mut mid_cnt) = (0i64, 0i64, 0i64, 0i64);
        let mut perim: Vec<(usize, usize, usize, Kind)> = Vec::new();
        let is_loose_built = |bx: usize, by: usize, bz: usize| -> bool {
            let i = bx + bnx * (bz + bnz * by);
            loose[i] && blocks.count[i] > 0 && !support::is_ground(blocks.region.cells[i])
        };
        for by in lo_by..slice_hi_by {
            let wy = low[1] + (by as i32) * 8 + 4;
            for bz in 0..bnz {
                let wz = low[2] + (bz as i32) * 8 + 4;
                for bx in 0..bnx {
                    let i = bx + bnx * (bz + bnz * by);
                    if !loose[i] || blocks.count[i] == 0 || support::is_ground(blocks.region.cells[i]) {
                        continue;
                    }
                    let wx = low[0] + (bx as i32) * 8 + 4;
                    mid_sx += wx as i64;
                    mid_sy += wy as i64;
                    mid_sz += wz as i64;
                    mid_cnt += 1;
                    if by + 1 == slice_hi_by {
                        top_sx += wx as i64;
                        top_sz += wz as i64;
                        top_cnt += 1;
                    }
                    let on_edge = bx == 0 || bx + 1 == bnx || bz == 0 || bz + 1 == bnz
                        || !is_loose_built(bx - 1, by, bz)
                        || !is_loose_built(bx + 1, by, bz)
                        || !is_loose_built(bx, by, bz - 1)
                        || !is_loose_built(bx, by, bz + 1);
                    if on_edge {
                        perim.push((bx, by, bz, blocks.region.cells[i]));
                    }
                }
            }
        }

        let center = if mid_cnt > 0 {
            [(mid_sx / mid_cnt) as f32, (mid_sy / mid_cnt) as f32, (mid_sz / mid_cnt) as f32]
        } else {
            [low[0] as f32 + 320.0, low[1] as f32 + 128.0, low[2] as f32 + 320.0]
        };

        // Build per-slice clearing mask with a multi-ring air-only halo (`blocks.count == 0`, NEVER touching any
        // non-loose solid block of a neighboring building):
        // - Ring 1 & 2 (1.6 m horizontally + 1 layer up): clears sloped facade edges, `What::By` cornices/ribs, and
        //   coarse 2 m / 4 m LOD 3-4 pack footprints that extend past the fine 0.25 m outline.
        // - Ring 3 (2.4 m horizontally, only > 120 m up in open sky): clears coarse 4 m pack shifts on narrow spires
        //   and high elevator wings (e.g. Transamerica Pyramid y = 120..263 m).
        let slice_ny = slice_hi_by - lo_by;
        let mut clear_mask = vec![false; slice_ny * blayer];
        let mut ring1 = vec![false; slice_ny * blayer];
        let approx_g = city::ground(center[0] as i32, center[2] as i32);
        let is_empty_air = |bx: usize, by: usize, bz: usize| -> bool {
            let ni = bx + bnx * (bz + bnz * by);
            blocks.count[ni] == 0 && !support::is_ground(blocks.region.cells[ni])
        };
        for by in lo_by..slice_hi_by {
            let ly = by - lo_by;
            for bz in 0..bnz {
                for bx in 0..bnx {
                    if !is_loose_built(bx, by, bz) {
                        continue;
                    }
                    clear_mask[ly * blayer + bz * bnx + bx] = true;
                    // Ring 1: air-only 8-connected horizontal halo + 1 layer up within the slice.
                    for dz in -1isize..=1 {
                        let nz_i = bz as isize + dz;
                        if nz_i < 0 || nz_i >= bnz as isize {
                            continue;
                        }
                        let nz = nz_i as usize;
                        for dx in -1isize..=1 {
                            if dx == 0 && dz == 0 {
                                continue;
                            }
                            let nx_i = bx as isize + dx;
                            if nx_i < 0 || nx_i >= bnx as isize {
                                continue;
                            }
                            let nx = nx_i as usize;
                            if is_empty_air(nx, by, nz) {
                                let dst = ly * blayer + nz * bnx + nx;
                                clear_mask[dst] = true;
                                ring1[dst] = true;
                            }
                        }
                    }
                    if by + 1 < slice_hi_by && is_empty_air(bx, by + 1, bz) {
                        let dst = (ly + 1) * blayer + bz * bnx + bx;
                        clear_mask[dst] = true;
                        ring1[dst] = true;
                    }
                }
            }
        }
        // Ring 2+: expand strictly from empty-air frontier blocks into empty air (`blocks.count == 0`, never crossing
        // any non-loose solid building) so coarse LOD 3-5 packs (up to 3.2 m/voxel at >160-200 m spires/wings) clear
        // cleanly without ever clipping neighboring structures.
        for ly in 0..slice_ny {
            let by = lo_by + ly;
            let wy = low[1] + (by as i32) * 8;
            let extra_rings: usize = if wy > approx_g + 2000 {
                7 // total 8 rings (6.4 m) in open sky > 200 m for LOD 5 (3.2 m) spire/wing pack quantization
            } else if wy > approx_g + 1600 {
                5 // total 6 rings (4.8 m) in open sky > 160 m for LOD 5 upper wings
            } else if wy > approx_g + 1200 {
                2 // total 3 rings (2.4 m) in open sky > 120 m for LOD 4
            } else {
                1 // total 2 rings (1.6 m) near surrounding roofs
            };
            let mut frontier: Vec<(usize, usize)> = Vec::new();
            let mut next_frontier: Vec<(usize, usize)> = Vec::new();
            for bz in 0..bnz {
                for bx in 0..bnx {
                    if ring1[ly * blayer + bz * bnx + bx] {
                        frontier.push((bx, bz));
                    }
                }
            }
            for _ in 0..extra_rings {
                if frontier.is_empty() {
                    break;
                }
                next_frontier.clear();
                for &(bx, bz) in &frontier {
                    for (dx, dz) in [(-1isize, 0isize), (1, 0), (0, -1), (0, 1), (-1, -1), (1, -1), (-1, 1), (1, 1)] {
                        let nx_i = bx as isize + dx;
                        let nz_i = bz as isize + dz;
                        if nx_i < 0 || nx_i >= bnx as isize || nz_i < 0 || nz_i >= bnz as isize {
                            continue;
                        }
                        let (nx, nz) = (nx_i as usize, nz_i as usize);
                        let dst = ly * blayer + nz * bnx + nx;
                        if !clear_mask[dst] && is_empty_air(nx, by, nz) {
                            clear_mask[dst] = true;
                            next_frontier.push((nx, nz));
                        }
                    }
                }
                std::mem::swap(&mut frontier, &mut next_frontier);
            }
        }

        // Precompute 4-corner maximum ground height per cleared `(bx, bz)` column so sloped sidewalks/kerbs are never carved.
        let mut col_ground = vec![i32::MIN; blayer];
        for bz in 0..bnz {
            let wz0 = low[2] + (bz as i32) * 8;
            for bx in 0..bnx {
                let col = bz * bnx + bx;
                let mut any_in_col = false;
                for ly in 0..slice_ny {
                    if clear_mask[ly * blayer + col] {
                        any_in_col = true;
                        break;
                    }
                }
                if any_in_col {
                    let wx0 = low[0] + (bx as i32) * 8;
                    let g_max = city::ground(wx0, wz0)
                        .max(city::ground(wx0 + 7, wz0))
                        .max(city::ground(wx0, wz0 + 7))
                        .max(city::ground(wx0 + 7, wz0 + 7));
                    col_ground[col] = g_max;
                }
            }
        }

        // Spawn up to 8-10 dramatic tumbling facade/structural chunks from the outer shell before clearing world cells.
        let body_cap = self.body_limit();
        let mut made = 0usize;
        if !perim.is_empty() && self.list.len() < body_cap {
            let want = (body_cap - self.list.len()).min(if self.tier == Tier::Desktop { 10 } else { 8 });
            let step = (perim.len() / want.max(1)).max(1);
            for idx in (0..perim.len()).step_by(step).take(want) {
                let (bx, by, bz, rep_kind) = perim[idx];
                let wx0 = low[0] + (bx as i32) * 8;
                let wy0 = (low[1] + (by as i32) * 8).max(col_ground[bz * bnx + bx] + 2);
                let wz0 = low[2] + (bz as i32) * 8;
                let (cw, ch, cd) = (8usize, 10usize, 8usize);
                let mut grid = vec![0 as Kind; cw * ch * cd];
                let mut solid_n = 0usize;
                let fallback = if rep_kind != 0 { rep_kind } else { crate::kinds::kind(CONCRETE, crate::kinds::WHITE) };
                for dy in 0..ch {
                    for dz in 0..cd {
                        for dx in 0..cw {
                            // Carve ragged concrete corners deterministically so chunks look fractured, not identical cubes.
                            let edge = (dx == 0 || dx + 1 == cw) as u32 + (dy == 0 || dy + 1 == ch) as u32 + (dz == 0 || dz + 1 == cd) as u32;
                            if edge >= 2 && (hash3(wx0 + dx as i32, wy0 + dy as i32, wz0 + dz as i32, 41) & 3) != 0 {
                                continue;
                            }
                            grid[dx + cw * (dz + cd * dy)] = fallback;
                            solid_n += 1;
                        }
                    }
                }
                if solid_n < 16 {
                    continue;
                }
                let mut body = Body::new(self.next, grid, [cw, ch, cd], [wx0, wy0, wz0]).seat(self.origin);
                self.next += 1;
                body.limit_points(LUMP_POINTS);
                body.lump = true;
                body.broken = 1;
                let from = self.origin.told(body.pos);
                let out = unit([from[0] - center[0], 0.0, from[2] - center[2]]);
                let h = |seed: u32| hash3(wx0, wy0, wz0, seed) as f32 / u32::MAX as f32 - 0.5;
                body.vel = [out[0] * (22.0 + h(1) * 18.0), -20.0 + h(2) * 16.0, out[2] * (22.0 + h(3) * 18.0)];
                body.spin = [h(4) * 3.0, h(5) * 2.5, h(6) * 3.0];
                self.born(&body);
                self.list.push(body);
                self.broadphase_stale = true;
                made += 1;
            }
        }

        // Emit billowing dust clouds along the collapse perimeter.
        if !perim.is_empty() {
            let dust_n = perim.len().min(14);
            let d_step = (perim.len() / dust_n.max(1)).max(1);
            for idx in (0..perim.len()).step_by(d_step).take(dust_n) {
                let (bx, by, bz, kind) = perim[idx];
                let px = (low[0] + (bx as i32) * 8 + 4) as f32;
                let py = (low[1] + (by as i32) * 8 + 4) as f32;
                let pz = (low[2] + (bz as i32) * 8 + 4) as f32;
                self.record(DUST, &[px.to_bits(), py.to_bits(), pz.to_bits(), kind as u32, 240]);
            }
        }

        // Emit greedy 3D-merged `BoxRun`s (400x smaller than 1-cell `Run`s: ~50-150 boxes = 2 KB per wave instead of 1 MB!).
        let mut clear_boxes: Vec<BoxRun> = Vec::with_capacity(256);
        let mut layer_slabs: Vec<BoxRun> = Vec::with_capacity(bnz * 2);
        let mut prev_layer_start = 0usize;
        for by in lo_by..slice_hi_by {
            let ly = by - lo_by;
            let y0 = low[1] + (by as i32) * 8;
            let cap_top = !hits_top && by + 1 == slice_hi_by;
            layer_slabs.clear();
            for bz in 0..bnz {
                let z0 = low[2] + (bz as i32) * 8;
                let z1 = z0 + 8;
                let mut bx = 0usize;
                while bx < bnx {
                    if !clear_mask[ly * blayer + bz * bnx + bx] {
                        bx += 1;
                        continue;
                    }
                    let start_bx = bx;
                    let min_y = (col_ground[bz * bnx + bx] + 2).max(y0).max(clip_at(bx + bnx * (bz + bnz * by)));
                    let all_sky_above = cap_top
                        && (by + 1 >= bny || blocks.count[(by + 1) * blayer + bz * bnx + bx] == 0);
                    bx += 1;
                    while bx < bnx && clear_mask[ly * blayer + bz * bnx + bx] {
                        let col = bz * bnx + bx;
                        let gy = (col_ground[col] + 2).max(y0).max(clip_at(bx + bnx * (bz + bnz * by)));
                        let sky_here = cap_top && (by + 1 >= bny || blocks.count[(by + 1) * blayer + col] == 0);
                        if gy != min_y || sky_here != all_sky_above {
                            break;
                        }
                        bx += 1;
                    }
                    let y1 = if all_sky_above {
                        if y0 > approx_g + 1200 {
                            let (_, span_last) = city::span(
                                (low[0] + (start_bx as i32) * 8).div_euclid(s),
                                z0.div_euclid(s),
                                0,
                            );
                            (y0 + 200).max((span_last + 1) * s)
                        } else {
                            y0 + 40
                        }
                    } else {
                        y0 + 8
                    };
                    if min_y < y1 {
                        let rx0 = low[0] + (start_bx as i32) * 8;
                        let rx1 = low[0] + (bx as i32) * 8;
                        // Merge identical `(x0, x1, y0, y1)` across adjacent `z` strips!
                        if let Some(prev) = layer_slabs.iter_mut().rev().find(|p| p.z1 == z0 && p.x0 == rx0 && p.x1 == rx1 && p.y0 == min_y && p.y1 == y1) {
                            prev.z1 = z1;
                        } else {
                            layer_slabs.push(BoxRun { x0: rx0, x1: rx1, y0: min_y, y1, z0, z1, kind: 0 });
                        }
                    }
                }
            }
            // Merge identical `(x0, x1, z0, z1)` vertically across adjacent `by` layers!
            let next_start = clear_boxes.len();
            for slab in layer_slabs.drain(..) {
                if let Some(below) = clear_boxes[prev_layer_start..next_start]
                    .iter_mut()
                    .find(|p| p.y1 == slab.y0 && p.x0 == slab.x0 && p.x1 == slab.x1 && p.z0 == slab.z0 && p.z1 == slab.z1)
                {
                    below.y1 = slab.y1;
                } else {
                    clear_boxes.push(slab);
                }
            }
            if clear_boxes.len() > next_start {
                prev_layer_start = next_start;
            }
        }
        // Pre-mark sectors wholly above ground that this wave empties to 100% air as `Kept::Same(0)` + `Sector::Air`
        // BEFORE `self.change_tower_boxes(low, clear_boxes)`: both `Ground::push` and `Ground::boxes_update` skip them in O(1),
        // and falling chunks tumbling through the emptied 260 m of sky never trigger 11 ms `fill_of` rebuilds!
        let max_ground = col_ground.iter().copied().filter(|&g| g != i32::MIN).max().unwrap_or(i32::MIN);
        if max_ground != i32::MIN {
            const B8: usize = 8;
            for dst_sy in 0..sy_n {
                let y_lo = low[1] + (dst_sy as i32) * s;
                if y_lo <= max_ground + 128 {
                    continue;
                }
                let by0 = dst_sy * B8;
                let by1 = by0 + B8;
                if by1 <= lo_by || by0 >= slice_hi_by {
                    continue;
                }
                for dst_sz in 0..sz_n {
                    let bz0 = dst_sz * B8;
                    for dst_sx in 0..sx_n {
                        let bx0 = dst_sx * B8;
                        let mut any_cleared = false;
                        let mut any_remaining = false;
                        'chk: for by in by0..by1 {
                            let in_wave = by >= lo_by && by < slice_hi_by;
                            for bz in bz0..bz0 + B8 {
                                for bx in bx0..bx0 + B8 {
                                    let i = bx + bnx * (bz + bnz * by);
                                    if blocks.region.cells[i] == 0 {
                                        continue;
                                    }
                                    if in_wave && loose[i] && blocks.count[i] > 0 && !support::is_ground(blocks.region.cells[i]) && clip_at(i) == i32::MIN {
                                        any_cleared = true;
                                    } else {
                                        any_remaining = true;
                                        break 'chk;
                                    }
                                }
                            }
                        }
                        if any_cleared && !any_remaining {
                            self.ground.mark_air([base_s[0] + dst_sx as i32, base_s[1] + dst_sy as i32, base_s[2] + dst_sz as i32]);
                        }
                    }
                }
            }
        }
        // Tower waves clear whole structural slabs without classifying
        // individual cells. They belong to transient tower debris, outside
        // the local and regular wide display-cut protocol.
        self.change_tower_boxes(low, clear_boxes);

        // Schedule the next upward progressive pancake wave if more building remains above this slice.
        if hits_top && top_cnt > 0 {
            let next_cx = (top_sx / top_cnt) as i32;
            let next_cz = (top_sz / top_cnt) as i32;
            let next_y = low[1] + (slice_hi_by as i32) * 8;
            // Keep the horizontal footprint aligned to the tower base unless the upper centroid moved significantly,
            // so narrow side wings (e.g. Transamerica Pyramid elevator wings) stay inside the 64 m box.
            let old_cx = low[0] + TALL_WIDE[0] as i32 / 2;
            let old_cz = low[2] + TALL_WIDE[2] as i32 / 2;
            let use_cx = if (next_cx - old_cx).abs() <= 96 { old_cx } else { next_cx };
            let use_cz = if (next_cz - old_cz).abs() <= 96 { old_cz } else { next_cz };
            let next_low = [
                (use_cx - TALL_WIDE[0] as i32 / 2 + s / 2).div_euclid(s) * s,
                (next_y - 24).div_euclid(s) * s,
                (use_cz - TALL_WIDE[2] as i32 / 2 + s / 2).div_euclid(s) * s,
            ];
            if self.scars.len() >= DISPLAY_HIT_LIMIT {
                self.scars.remove(0);
            }
            self.scars.push(([next_cx, next_y, next_cz], 40));
            if !self.tall_far.iter().any(|f| f.low == next_low) {
                let tall_cap = if self.tier == Tier::Phone { 3 } else { 8 };
                if self.tall_far.len() >= tall_cap {
                    if let Some(ev) = self.tall_far.iter().position(|f| !f.cascade) {
                        self.tall_far.remove(ev);
                    } else {
                        self.tall_far.remove(0);
                    }
                }
                self.queue_tall_far(TallFar { low: next_low, wait: 0.05, blocks: None, next_col: 0, next_sy: 0, recheck: false, recheck_low: None, cascade: true, cleave });
            }
        } else if recheck && !self.tall_far.iter().any(|f| f.low == low) {
            let next = recheck_low.unwrap_or(low);
            self.queue_tall_far(TallFar { low: next, wait: 0.15, blocks: None, next_col: 0, next_sy: 0, recheck: false, recheck_low: None, cascade: false, cleave });
        }
        made
    }
}

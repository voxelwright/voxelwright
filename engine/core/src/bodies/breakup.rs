use super::*;

impl Bodies {
    /// Converts collected blast lumps and inner loose rubble into thrown rigid bodies, rubble heaps, and dust.
    pub(super) fn lumps_from_map(
        &mut self,
        lumps: Map<[i32; 3], Vec<([i32; 3], Kind)>>,
        mut loose: Vec<([i32; 3], Kind)>,
        at: [i32; 3],
        radius: i32,
        max_lumps: usize,
    ) -> usize {
        let mut keys: Vec<[i32; 3]> = lumps.keys().copied().collect();
        keys.sort_unstable();
        let body_cap = self.body_limit();
        let small_cap = self.debris_small_limit();
        let mut made = 0;
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let retire_on_cap = self.tier == Tier::Phone;
        let mut made_here: Vec<u32> = Vec::new();
        for key in keys {
            let cells = &lumps[&key];
            // What is too small to be a body, or past the active body limit, becomes dust rather than flooding `heap()`.
            if made >= max_lumps || (cells.len() < SMALL && debris >= small_cap) {
                let (p, kind) = cells[0];
                self.record(DUST, &[(p[0] as f32).to_bits(), (p[1] as f32).to_bits(), (p[2] as f32).to_bits(), kind as u32, cells.len() as u32]);
                continue;
            }
            if cells.len() < 3 {
                loose.extend(cells.iter().copied());
                continue;
            }
            if self.list.len() >= body_cap {
                let outcome = if retire_on_cap {
                    self.retire_oldest_debris_for(&made_here, Some(at))
                } else {
                    sleep::RetireOutcome::None
                };
                match outcome {
                    sleep::RetireOutcome::Awake => debris = debris.saturating_sub(1),
                    sleep::RetireOutcome::Asleep => {}
                    sleep::RetireOutcome::None => {
                        let (p, kind) = cells[0];
                        self.record(DUST, &[(p[0] as f32).to_bits(), (p[1] as f32).to_bits(), (p[2] as f32).to_bits(), kind as u32, cells.len() as u32]);
                        continue;
                    }
                }
            }
            let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
            for (c, _) in cells {
                for a in 0..3 {
                    lo[a] = lo[a].min(c[a]);
                    hi[a] = hi[a].max(c[a] + 1);
                }
            }
            let size = [(hi[0] - lo[0]) as usize, (hi[1] - lo[1]) as usize, (hi[2] - lo[2]) as usize];
            let mut grid = vec![0 as Kind; size[0] * size[1] * size[2]];
            for (c, kind) in cells {
                grid[(c[0] - lo[0]) as usize + size[0] * ((c[2] - lo[2]) as usize + size[2] * (c[1] - lo[1]) as usize)] = *kind;
            }
            let mut body = Body::new(self.next, grid, size, lo).seat(self.origin);
            self.next += 1;
            body.lump = true;
            // A lump meets only the world, and lies where it lands: a few points do. With all a body's size allows
            // (112 for a lump of a hundred cells) 1,700 bodies were tried at 150,000 points a call, and in the page
            // the solver ran four times behind.
            body.limit_points(LUMP_POINTS);
            body.passing = max_lumps != usize::MAX && body.count < 40;
            self.throw(&mut body, at, radius);
            self.born(&body);
            made_here.push(body.id);
            self.list.push(body);
            self.broadphase_stale = true;
            made += 1;
            debris += 1;
        }
        if max_lumps == usize::MAX {
            // Solid-core skyscraper craters can vaporize 40,000+ inner concrete cells at once; cap instant heap
            // rubble per blast so the crater stays carved open and `EDIT` runs stay compact, turning the rest to dust.
            const BLAST_HEAP_CAP: usize = 4_000;
            if loose.len() > BLAST_HEAP_CAP {
                let extra = loose.len() - BLAST_HEAP_CAP;
                let step = loose.len().div_ceil(BLAST_HEAP_CAP);
                let mut kept = Vec::with_capacity(BLAST_HEAP_CAP);
                for (idx, item) in loose.iter().copied().enumerate() {
                    if idx % step == 0 {
                        kept.push(item);
                    }
                }
                if let Some(&(p, kind)) = loose.first() {
                    self.record(DUST, &[(p[0] as f32).to_bits(), (p[1] as f32).to_bits(), (p[2] as f32).to_bits(), kind as u32, extra.min(4096) as u32]);
                }
                loose = kept;
            }
            loose.sort_unstable_by_key(|&(c, _)| (c[1], c[2], c[0]));
            self.heap_around(&loose, &made_here);
        } else if !loose.is_empty() {
            // Crash crumbs cost no solver bodies or subsequent world/GPU sector rebuilds.
            self.record(DUST, &[(at[0] as f32).to_bits(), (at[1] as f32).to_bits(), (at[2] as f32).to_bits(), loose[0].1 as u32, loose.len() as u32]);
        }
        made
    }

    /// A body that lands hard breaks what it lands on: where it struck, the world is emptied as by a small blast (as
    /// far as each material gives), what was there comes out as lumps, and what that leaves unheld comes loose.
    /// `push` is how hard it struck: its weight times the speed it lost.
    pub(super) fn crush(&mut self, at: [i32; 3], push: f32, fragments: bool) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("crush");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Break);
        let radius = (crate::math::fast_cbrt_pos(push / 500.0) as i32).clamp(2, 6);
        let far = radius * 3 + 4;
        self.wake_in_cells(at, at.map(|c| c + 1), far);
        // A thing of the street that something heavy falls on goes down whole.
        self.fell_round(at, radius, self.ground.edits.len());
        let hit_mat = material(self.ground.kind(at[0], at[1], at[2]));
        let _chip = (!fragments && radius <= 3).then(|| anomalies::scope_cause_within(anomalies::CAUSE_BLAST_CHIP, u32::from(hit_mat)));
        // Detect street/park trees (wood trunk at/adjacent to impact with a canopy up to 32 m
        // above — real SF palms at 488 Folsom reach 29 m with canopies starting >22 m up, #930) so a severed trunk
        // uses a canopy-sized upward support box and does not leave its crown hovering in mid-air.
        // Grazing loose `LEAVES` with no trunk nearby uses a bounded `[48,64,48]` foliage box instead of
        // queuing a 1 M-cell `release_tree` + city-wide `Far` job (#2855).
        let tree = self.tree_over(at);
        // Falling intact structures still need the wider support query and solid rubble to topple correctly.
        // Vehicles and already loose fragments use a bounded, cheap impact path; for trees reserve at least 1
        // body slot for the newly severed upper trunk + canopy so burst() cannot starve release_box.
        let budget = if fragments { CRASH_LUMPS } else { usize::MAX };
        let burst_budget = if fragments && tree.is_some() { budget.saturating_sub(1) } else { budget };
        let before = self.next;
        if self.burst(at, radius, burst_budget) {
            if let Some((top, crown)) = tree {
                // Struck beside its stem, in the air, it is still the stem's wood that gave.
                let gave = if hit_mat == 0 { WOOD } else { hit_mat };
                self.release_tree(at, radius, top, crown, before, budget, gave);
                return;
            }
            let size = if hit_mat == LEAVES {
                [48, 64, 48]
            } else {
                match radius { 0..=3 if fragments => [20, 32, 20], 4..=5 if fragments => [28, 48, 28], _ => [48, 96, 48] }
            };
            let remaining = if fragments { budget.saturating_sub((self.next - before) as usize) } else { budget };
            self.release_box_below_tagged(at, radius, size, 48.min(size[1] as i32 / 2), remaining, 0);
        }
    }

    /// The tree over a cell its stem is at or beside: how high it goes, and where its leaves begin (world cells).
    pub(super) fn tree_over(&mut self, at: [i32; 3]) -> Option<(i32, i32)> {
        let has_wood_near = (-2..=2).any(|dx| (-2..=2).any(|dz| {
            (0..=6).any(|dy| material(self.ground.kind(at[0] + dx, at[1] + dy, at[2] + dz)) == WOOD)
        }));
        let (mut tree_top, mut crown_bot) = (at[1] + 128, i32::MAX);
        if has_wood_near {
            let mut y = at[1] + 6;
            while y <= at[1] + 320 {
                for (dx, dz) in [(0, 0), (6, 0), (-6, 0), (0, 6), (0, -6), (14, 0), (-14, 0), (0, 14), (0, -14)] {
                    let m = material(self.ground.kind(at[0] + dx, y, at[2] + dz));
                    if m == LEAVES {
                        crown_bot = crown_bot.min(y);
                        tree_top = tree_top.max(y);
                    } else if m == WOOD && (dx == 0 && dz == 0) {
                        tree_top = tree_top.max(y);
                    }
                }
                y += 6;
            }
        }
        (crown_bot < i32::MAX).then_some((tree_top, crown_bot))
    }

    /// Lets down a tree whose stem was cut at `at`, `radius` round it. `before` is the first body its pieces were given,
    /// of `budget` in all, and `gave` the material that was struck (gone by now), for `anomalies`.
    pub(super) fn release_tree(&mut self, at: [i32; 3], radius: i32, tree_top: i32, crown_bot: i32, before: u32, budget: usize, gave: u8) {
        let _cause = anomalies::scope_cause_within(anomalies::CAUSE_RELEASE_TREE, u32::from(gave));
        let size = [80, (tree_top - at[1] + 36).clamp(160, 360) as usize, 80];
        let remaining = budget.saturating_sub((self.next - before) as usize);
        let canopy_pass = self.tier == Tier::Phone && size[1] > 96;
        let crush_tag = if canopy_pass {
            let tag = self.next_crush_tag;
            self.next_crush_tag = self.next_crush_tag.wrapping_add(1).max(1);
            let burst_made: Vec<u32> = (before..self.next).collect();
            self.crush_groups.push((tag, remaining, burst_made));
            tag
        } else {
            0
        };
        // On Desktop/Tablet Bay when the support queue is idle, settle normal street-tree crushes
        // (`<= 20 m`) synchronously (~2-4 ms) instead of reopening `support_jobs` seconds after a barrage (#2855).
        if self.tier != Tier::Phone && crate::bay::on() && self.support_jobs.is_empty() && size[1] <= 200 {
            self.release_box_below_sync_tagged(at, radius, size, 14, remaining, crush_tag);
        } else {
            self.release_box_below_tagged(at, radius, size, 14, remaining, crush_tag);
        }
        if canopy_pass {
            // On Phone, the volume-capped trunk box crops horizontal width when tall (e.g. 35x312x35); queue
            // a wide 64x96x64 pass at canopy height once the narrow pass has dropped the trunk (#930).
            let cbot = if crown_bot < i32::MAX { (crown_bot - 12).max(at[1] + 40) } else { at[1] + 64 };
            let mut y = cbot;
            while y <= tree_top {
                self.release_box_below_tagged([at[0], y, at[2]], 0, [64, 96, 64], 8, remaining, crush_tag);
                y += 80;
            }
            self.prune_crush_groups();
        }
        self.ask_far(at, radius.max(4));
    }

    /// A blast of the solver's own making. It does not go into the world as a blast: what it empties goes in as rows
    /// of the solver's own, which is how the page hears of it, and comes out as lumps and rubble. Whether it emptied
    /// anything.
    pub(super) fn burst(&mut self, at: [i32; 3], radius: i32, max_lumps: usize) -> bool {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("crush: empty and lumps");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Break);
        let mut gone_cells: Vec<[i32; 3]> = Vec::new();
        let mut caught_seeds: Vec<[i32; 3]> = Vec::new();
        let mut lumps: Map<[i32; 3], Vec<([i32; 3], Kind)>> = Map::default();
        let mut loose: Vec<([i32; 3], Kind)> = Vec::new();
        let (wide, tall) = ((radius / 3).clamp(5, 14), (radius / 4).clamp(4, 11));
        let r2_f = (radius * radius) as f32;
        let inner_r2 = r2_f * 0.45;
        let core_r2 = r2_f * 0.16;
        let wander = |a: i32, b: i32, seed: u32| (hash3(a >> 2, b >> 2, seed as i32, 11) & 3) as i32;
        self.ground.blast_stream(
            at,
            radius,
            None,
            None,
            false,
            |c| caught_seeds.push(c),
            |c, kind, d2| {
                gone_cells.push(c);
                if material(kind) == GLASS || charged(kind) {
                    return;
                }
                let d2f = d2 as f32;
                if d2f < inner_r2 {
                    loose.push((c, kind));
                }
                if d2f < core_r2 {
                    return;
                }
                let key = [
                    (c[0] + wander(c[1], c[2], 1)).div_euclid(wide),
                    (c[1] + wander(c[0], c[2], 2)).div_euclid(tall),
                    (c[2] + wander(c[0], c[1], 3)).div_euclid(wide),
                ];
                lumps.entry(key).or_default().push((c, kind));
            },
        );
        if gone_cells.is_empty() {
            return false;
        }
        gone_cells.sort_unstable_by_key(|c| (c[1], c[2], c[0]));
        let mut gone: Vec<Run> = Vec::new();
        for c in gone_cells {
            match gone.last_mut() {
                Some(r) if r.y == c[1] && r.z == c[2] && r.x1 == c[0] => r.x1 += 1,
                _ => gone.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }),
            }
        }
        self.change(gone);
        if !caught_seeds.is_empty() {
            self.go_up(&caught_seeds);
        }
        self.lumps_from_map(lumps, loose, at, radius, max_lumps);
        true
    }

    /// Things that go up when hit, hit at these cells. Each thing (cells of the kind that touch, the world over) is
    /// gone from the world at once, and a blast of its own, bigger the more of it there was, goes off where its
    /// middle was a moment later: so a row of them goes off one after another, each caught by the last.
    pub(super) fn go_up(&mut self, seeds: &[[i32; 3]]) {
        let mut seen: crate::hash::FastSet<[i32; 3]> = Default::default();
        for &seed in seeds {
            if seen.contains(&seed) || !charged(self.ground.kind(seed[0], seed[1], seed[2])) {
                continue;
            }
            let (mut cells, mut stack) = (Vec::new(), vec![seed]);
            seen.insert(seed);
            while let Some(c) = stack.pop() {
                cells.push(c);
                if cells.len() >= 20_000 {
                    break;
                }
                for d in [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] {
                    let n = [c[0] + d[0], c[1] + d[1], c[2] + d[2]];
                    if !seen.contains(&n) && charged(self.ground.kind(n[0], n[1], n[2])) {
                        seen.insert(n);
                        stack.push(n);
                    }
                }
            }
            let n = cells.len() as i64;
            let middle = [0, 1, 2].map(|a| (cells.iter().map(|c| c[a] as i64).sum::<i64>() / n) as i32);
            cells.sort_unstable_by_key(|c| (c[1], c[2], c[0]));
            self.change(cells.iter().map(|c| Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }).collect());
            // A drum 80 cm across empties 2.5 m round it; a tank as far as the biggest charge there is.
            let radius = ((crate::math::fast_cbrt_pos(n as f32) * 4.0) as i32).clamp(10, 40);
            let wait = 0.2 + (hash3(middle[0], middle[1], middle[2], 53) % 100) as f32 * 0.002;
            self.fuses.push((middle, radius, wait));
        }
    }

    /// A fuse that has run out: the blast goes off. It sets alight what burns, is told (`BURST`) for its fire and
    /// smoke, and what it leaves unheld comes loose as after any charge.
    pub(super) fn went_off(&mut self, at: [i32; 3], radius: i32) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("fuse");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Break);
        let _cause = anomalies::scope_cause(anomalies::CAUSE_BLAST, 0, 0);
        self.record(BURST, &[(at[0] as f32).to_bits(), (at[1] as f32).to_bits(), (at[2] as f32).to_bits(), radius as u32]);
        self.burst(at, radius, usize::MAX);
        self.ignite(at, radius + radius / 2, true);
        if radius >= FAR_FROM {
            self.ask_far(at, radius);
        }
        self.release_in(at, radius, ((radius.max(4) * 8 + 32) as usize).min(SETTLE[0]));
    }

    /// A ball of one kind, `radius` cells across its half, sent from a place at a speed: a cannon's shot. What it
    /// strikes hard enough breaks (`crush`), and so may it.
    pub fn throw_ball(&mut self, from: V, speed: V, radius: i32, kind: Kind) {
        let side = (2 * radius + 1) as usize;
        let mut grid = vec![0 as Kind; side * side * side];
        for y in -radius..=radius {
            for z in -radius..=radius {
                for x in -radius..=radius {
                    if x * x + y * y + z * z <= radius * radius {
                        grid[(x + radius) as usize + side * ((z + radius) as usize + side * (y + radius) as usize)] = kind;
                    }
                }
            }
        }
        let low = [from[0].round() as i32 - radius, from[1].round() as i32 - radius, from[2].round() as i32 - radius];
        self.aim(low);
        let mut body = Body::new(self.next, grid, [side; 3], low).seat(self.origin);
        self.next += 1;
        body.vel = speed;
        self.born(&body);
        self.list.push(body);
        self.broadphase_stale = true;
    }

    /// A blast's push on a body: stronger near, and on small things, with a little spin.
    pub(super) fn throw(&self, body: &mut Body, at: [i32; 3], radius: i32) {
        let away = sub(body.pos, self.origin.corner(at));
        let far = dot(away, away).sqrt();
        let r = radius as f32;
        // What a blast throws out lands near: flung as far as it was, a wall lay thinly across the whole street and
        // there was no heap at its foot.
        let push = (30.0 * r * r / (far + r) / crate::math::fast_cbrt_pos(body.count as f32).max(1.0)).min(160.0) * if body.lump { 0.45 } else { 1.0 };
        let h = |seed: u32| hash3(body.born[0], body.born[1], body.born[2], seed) as f32 / u32::MAX as f32 - 0.5;
        body.thrown = radius > 0;
        body.vel = add(body.vel, scale(add(unit(away), [h(4) * 0.5, 0.35 + h(5) * 0.3, h(6) * 0.5]), push));
        body.spin = add(body.spin, scale([h(1), h(2), h(3)], (push * 0.12).min(9.0)));
    }

    /// A body knocked harder than it can take comes apart where it is: its cells go to whichever of a few points in
    /// it is nearest, and each share is a body moving as that part of the whole was. Crumbs of it are dust.
    /// Rolling vehicles instead stay one intact charred wreck hulk with glass blown out, lamps extinguished, and
    /// 2–4 breakaway panels ejected (#584).
    pub(super) fn shatter(&mut self, whole: Body) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("shatter");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Break);
        let from_vehicle = whole.live.as_ref().is_some_and(|l| l.rides());
        if from_vehicle {
            self.shatter_vehicle(whole);
            return;
        }
        // Each solid cell by its place in the whole's grid, and the share it goes to: five bytes a cell, each list made
        // once at its size. As `[x, y, z]`s grown by doubling, then copied into shares, a big piece had asked for 20 MB
        // at once, and the core's memory grew by it in the middle of a fight (#1924).
        let (sx, sz) = (whole.size[0], whole.size[2]);
        let xyz = |i: u32| {
            let i = i as usize;
            [i % sx, i / (sx * sz), i / sx % sz]
        };
        let mut solid: Vec<u32> = Vec::with_capacity(whole.cells.iter().filter(|&&k| k != 0).count());
        solid.extend((0..whole.cells.len()).filter(|&i| whole.cells[i] != 0).map(|i| i as u32));
        let parts = (whole.count / 40).clamp(2, 5);
        let seeds: Vec<[usize; 3]> = (0..parts).map(|k| xyz(solid[hash3(whole.born[0], whole.born[1] + k as i32, whole.born[2], whole.id) as usize % solid.len()])).collect();
        // What each share comes to, summed in the order of the whole's grid as its cells are dealt out, so that only the
        // shares that become bodies go through the cells again.
        struct Share {
            count: usize,
            first: usize,
            lo: [usize; 3],
            hi: [usize; 3],
            middle: [f32; 3],
        }
        let mut shares: Vec<Share> = (0..parts).map(|_| Share { count: 0, first: 0, lo: [usize::MAX; 3], hi: [0; 3], middle: [0.0; 3] }).collect();
        let mut near_of: Vec<u8> = Vec::with_capacity(solid.len());
        for &i in &solid {
            let c = xyz(i);
            let near = (0..parts).min_by_key(|&k| (0..3).map(|a| (c[a] as i32 - seeds[k][a] as i32).pow(2)).sum::<i32>()).unwrap();
            near_of.push(near as u8);
            let share = &mut shares[near];
            if share.count == 0 {
                share.first = i as usize;
            }
            share.count += 1;
            for a in 0..3 {
                share.lo[a] = share.lo[a].min(c[a]);
                share.hi[a] = share.hi[a].max(c[a] + 1);
            }
            share.middle = add(share.middle, [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5]);
        }
        self.detach_removed_body(whole.id);
        self.record(BROKE, &[whole.id]);
        let body_cap = self.body_limit();
        let small_cap = self.debris_small_limit();
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let retire_on_cap = self.tier == Tier::Phone;
        let focus = Some(self.origin.cell(whole.pos));
        let mut made_here: Vec<u32> = Vec::new();
        for (k, Share { count, first, lo, hi, middle }) in shares.into_iter().enumerate() {
            // Where the share's middle is in the whole, and so in the world.
            let r = turn(whole.rot, sub(scale(middle, 1.0 / count.max(1) as f32), whole.com));
            if count < 4 || (count < SMALL && debris >= small_cap) {
                if count > 0 {
                    let p = self.origin.words(add(whole.pos, r));
                    self.record(DUST, &[p[0], p[1], p[2], whole.cells[first] as u32, count as u32]);
                }
                continue;
            }
            if self.list.len() >= body_cap {
                let outcome = if retire_on_cap {
                    self.retire_oldest_debris_for(&made_here, focus)
                } else {
                    sleep::RetireOutcome::None
                };
                match outcome {
                    sleep::RetireOutcome::Awake => debris = debris.saturating_sub(1),
                    sleep::RetireOutcome::Asleep => {}
                    sleep::RetireOutcome::None => {
                        if count > 0 {
                            let p = self.origin.words(add(whole.pos, r));
                            self.record(DUST, &[p[0], p[1], p[2], whole.cells[first] as u32, count as u32]);
                        }
                        continue;
                    }
                }
            }
            let frag_is_sbv = whole.is_sbv_tracked();
            if frag_is_sbv && self.active_sbv_count() >= self.active_sbv_limit
                && !self.evict_one_sbv_fast(false, &made_here)
            {
                if count > 0 {
                    let p = self.origin.words(add(whole.pos, r));
                    self.record(DUST, &[p[0], p[1], p[2], whole.cells[first] as u32, count as u32]);
                }
                continue;
            }
            let size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
            let mut grid = vec![0 as Kind; size[0] * size[1] * size[2]];
            for (&i, _) in solid.iter().zip(&near_of).filter(|&(_, &near)| near as usize == k) {
                let c = xyz(i);
                grid[c[0] - lo[0] + size[0] * (c[2] - lo[2] + size[2] * (c[1] - lo[1]))] = whole.cells[i as usize];
            }
            let born = [whole.born[0] + lo[0] as i32, whole.born[1] + lo[1] as i32, whole.born[2] + lo[2] as i32];
            let mut body = Body::new(self.next, grid, size, born);
            carve::weigh_as_part(&mut body, whole.ballast.as_deref());
            let mut body = body.seat(self.origin);
            self.next += 1;
            // Its own middle of mass, as it sat in the whole.
            let own = turn(whole.rot, sub(add([lo[0] as f32, lo[1] as f32, lo[2] as f32], body.com), whole.com));
            body.pos = add(whole.pos, own);
            body.rot = whole.rot;
            body.vel = add(whole.speed_at(own), scale(unit(r), 6.0));
            body.spin = whole.spin;
            body.broken = whole.broken + 1;
            body.sbv_dynamic = frag_is_sbv;
            body.sbv_lod = if frag_is_sbv { whole.sbv_lod } else { 0 };
            body.passing = whole.passing || body.count < 40;
            body.lump = whole.lump || body.count < 80;
            body.limit_points(if body.count < 80 { LUMP_POINTS } else { 48 });
            if self.persist_debris || whole.persist_sleep {
                body.persist_sleep = body.qualifies_for_persist_sleep();
            }
            debris += 1;
            self.born(&body);
            made_here.push(body.id);
            if frag_is_sbv {
                self.push_sbv_body(body);
            } else {
                self.list.push(body);
                self.broadphase_stale = true;
            }
        }
    }

    /// Emits current body poses, live states, and ragdoll poses into `self.out`.
    pub(super) fn emit_poses(&mut self) {
        // Traffic and the host pair MOVES with whole-step LIVE velocities. Keep
        // that stream authoritative and publish a second sample for drawing.
        let start = self.out.len();
        self.out.extend([MOVES, 0]);
        self.draw_moves.clear();
        self.draw_moves.extend([DRAWN, 0]);
        let alpha = (self.owed / STEP).clamp(0.0, 1.0);
        for b in &self.list {
            // A ghost is where whoever it stands for is: nobody need be told.
            if b.live.as_ref().is_some_and(|live| live.ghost) {
                continue;
            }
            let (pos, rot) = b.draw_pose(alpha);
            self.out.extend(self.origin.placed(b));
            self.draw_moves.extend(self.origin.drawn_words(b.id, pos, rot));
        }
        self.out[start + 1] = (self.out.len() - start - 2) as u32;
        self.draw_moves[1] = (self.draw_moves.len() - 2) as u32;
        self.tell_live();
        if !self.ragdolls.is_empty() {
            let alpha = (1.0 + self.ragdoll_owed / crate::ragdoll::RAGDOLL_STEP).clamp(0.0, 1.0);
            let poses: Vec<[u32; 18]> = self.ragdolls.iter().map(|r| pack_pose_words(r, alpha, self.origin)).collect();
            for p in &poses {
                self.record(POSE, p);
            }
        }
    }

    /// Fatal vehicle destruction (#584): emits `BROKE` for `whole.id`, spawns 1 intact charred chassis hulk
    /// (glass stripped into explicit `MAT_GLASS` `DUST` bursts, `LAMP` voxels extinguished to dark char `grey(14)`,
    /// `passing = true`, `SKIN_CLIP` `cut_kind = 4`: the panels gone, then which way the blast stood in the car's own axes), plus 2–4 deterministically ejected breakaway panels
    /// (`passing = true`, `SKIN_CLIP` `cut_kind = 5`) skipping panels already detached in `detached_panels`.
    fn shatter_vehicle(&mut self, whole: Body) {
        let (front, already_detached) = whole
            .live
            .as_ref()
            .map_or((0u8, 0u8), |l| (l.front, l.detached_panels()));
        let parent_id = if whole.skin_parent != 0 { whole.skin_parent } else { whole.id };
        let orig_born = whole.orig_born;
        // Where the blast stood that broke it, in the car's own axes: a page crumples the wreck from that side (#2590).
        let blast = whole.live.as_ref().filter(|l| l.hurt).map_or([0.0; 3], |l| back(whole.rot, l.blast));
        let char_kind = crate::kinds::kind(crate::kinds::STEEL, crate::kinds::grey(14));

        self.detach_removed_body(whole.id);
        self.record(BROKE, &[whole.id]);

        let body_cap = self.body_limit();
        let small_cap = self.debris_small_limit();
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let retire_on_cap = self.tier == Tier::Phone;
        let focus = Some(self.origin.cell(whole.pos));
        let mut made_here: Vec<u32> = Vec::new();

        // Pick 3–4 breakaway panels deterministically from [hood, frontBumper, rearBumper, doorL, doorR],
        // always prioritizing hood (2), one side door (4 or 5), and one bumper (0 or 1), while keeping
        // total detached panels (already_detached + newly ejected) <= 5.
        let seed_base = whole.id ^ 0x5041_4E4C;
        let max_new = 5usize.saturating_sub(already_detached.count_ones() as usize);
        let want_panels = (3 + (hash3(whole.born[0], whole.born[1], whole.born[2], seed_base) as usize % 2)).min(4).min(max_new);
        let door_a = if (hash3(whole.born[0] + 3, whole.born[1], whole.born[2], seed_base) & 1) == 0 { 4 } else { 5 };
        let door_b = door_a ^ 1;
        let bump_a = if (hash3(whole.born[0] + 7, whole.born[1], whole.born[2], seed_base.wrapping_add(1)) & 1) == 0 { 0 } else { 1 };
        let bump_b = bump_a ^ 1;
        let mut ejected_panels = Vec::with_capacity(want_panels);
        let try_push = |p: usize, out: &mut Vec<usize>| {
            if out.len() < want_panels && (already_detached & (1u8 << p)) == 0 && !out.contains(&p) {
                out.push(p);
            }
        };
        try_push(2, &mut ejected_panels);
        if (already_detached & (1u8 << door_a)) == 0 {
            try_push(door_a, &mut ejected_panels);
        } else {
            try_push(door_b, &mut ejected_panels);
        }
        if (already_detached & (1u8 << bump_a)) == 0 {
            try_push(bump_a, &mut ejected_panels);
        } else {
            try_push(bump_b, &mut ejected_panels);
        }
        for &p in &[bump_b, door_b, 0usize, 1, 4, 5] {
            try_push(p, &mut ejected_panels);
        }
        let mut all_detached_panels = already_detached;
        for &p in &ejected_panels {
            all_detached_panels |= 1u8 << p;
        }

        // Build 1 intact wrecked chassis hulk: strip all GLASS (collect for explicit glass-shard DUST bursts)
        // and extinguish all LAMP voxels to dark char (`grey(14)`).
        let [wx, wy, wz] = whole.size;
        let whole_n = wx * wy * wz;
        let mut ext_air = vec![false; whole_n];
        let mut q = Vec::with_capacity(whole_n / 2);
        let seed_air = |x: usize, y: usize, z: usize, ext_air: &mut Vec<bool>, q: &mut Vec<usize>| {
            let idx = whole.at(x, y, z);
            if !ext_air[idx] && whole.cells[idx] == 0 {
                ext_air[idx] = true;
                q.push(idx);
            }
        };
        for y in 0..wy {
            for z in 0..wz {
                for x in 0..wx {
                    if x == 0 || x + 1 == wx || y == 0 || y + 1 == wy || z == 0 || z + 1 == wz {
                        seed_air(x, y, z, &mut ext_air, &mut q);
                    }
                }
            }
        }
        let mut head = 0usize;
        while head < q.len() {
            let idx = q[head];
            head += 1;
            let x = idx % wx;
            let rem = idx / wx;
            let z = rem % wz;
            let y = rem / wz;
            if x > 0 { seed_air(x - 1, y, z, &mut ext_air, &mut q); }
            if x + 1 < wx { seed_air(x + 1, y, z, &mut ext_air, &mut q); }
            if z > 0 { seed_air(x, y, z - 1, &mut ext_air, &mut q); }
            if z + 1 < wz { seed_air(x, y, z + 1, &mut ext_air, &mut q); }
            if y > 0 { seed_air(x, y - 1, z, &mut ext_air, &mut q); }
            if y + 1 < wy { seed_air(x, y + 1, z, &mut ext_air, &mut q); }
        }
        let is_ext_shell = |x: usize, y: usize, z: usize| -> bool {
            let k = whole.cells[whole.at(x, y, z)];
            if k == 0 || material(k) == GLASS {
                return false;
            }
            x == 0 || x + 1 == wx || y == 0 || y + 1 == wy || z == 0 || z + 1 == wz
                || ext_air[whole.at(x - 1, y, z)]
                || ext_air[whole.at(x + 1, y, z)]
                || ext_air[whole.at(x, y, z - 1)]
                || ext_air[whole.at(x, y, z + 1)]
                || ext_air[whole.at(x, y - 1, z)]
                || ext_air[whole.at(x, y + 1, z)]
        };
        let mut glass_cells: Vec<([usize; 3], Kind)> = Vec::new();
        let mut lo = [usize::MAX; 3];
        let mut hi = [0usize; 3];
        let mut hulk_count = 0usize;
        for y in 0..wy {
            for z in 0..wz {
                for x in 0..wx {
                    let k = whole.cells[whole.at(x, y, z)];
                    if k == 0 {
                        continue;
                    }
                    if material(k) == GLASS {
                        glass_cells.push(([x, y, z], k));
                        continue;
                    }
                    lo[0] = lo[0].min(x);
                    lo[1] = lo[1].min(y);
                    lo[2] = lo[2].min(z);
                    hi[0] = hi[0].max(x + 1);
                    hi[1] = hi[1].max(y + 1);
                    hi[2] = hi[2].max(z + 1);
                    hulk_count += 1;
                }
            }
        }
        if !glass_cells.is_empty() {
            let chunks = (glass_cells.len() / 12).clamp(1, 6);
            let step = glass_cells.len().div_ceil(chunks);
            for chunk in glass_cells.chunks(step) {
                let mut sum = [0.0f32; 3];
                for &(c, _) in chunk {
                    let local = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                    let world = add(whole.pos, turn(whole.rot, sub(local, whole.com)));
                    sum = add(sum, world);
                }
                let p = self.origin.words(scale(sum, 1.0 / chunk.len() as f32));
                self.record(DUST, &[p[0], p[1], p[2], chunk[0].1 as u32, chunk.len() as u32]);
            }
        }

        let h_signed = |salt: u32| {
            hash3(whole.born[0], whole.born[1], whole.born[2], whole.id.wrapping_add(salt)) as f32
                / u32::MAX as f32
                - 0.5
        };

        // Spawn the intact wrecked chassis hulk.
        if hulk_count >= 4 {
            let mut can_spawn_hulk = true;
            if self.list.len() >= body_cap {
                let outcome = if retire_on_cap {
                    self.retire_oldest_debris_for(&made_here, focus)
                } else {
                    sleep::RetireOutcome::None
                };
                match outcome {
                    sleep::RetireOutcome::Awake => debris = debris.saturating_sub(1),
                    sleep::RetireOutcome::Asleep => {}
                    sleep::RetireOutcome::None => can_spawn_hulk = false,
                }
            }
            if can_spawn_hulk {
                let size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
                let mut grid = vec![0 as Kind; size[0] * size[1] * size[2]];
                for y in lo[1]..hi[1] {
                    for z in lo[2]..hi[2] {
                        for x in lo[0]..hi[0] {
                            let mut k = whole.cells[whole.at(x, y, z)];
                            if k == 0 || material(k) == GLASS {
                                continue;
                            }
                            if material(k) == crate::kinds::LAMP {
                                k = char_kind;
                            }
                            grid[x - lo[0] + size[0] * (z - lo[2] + size[2] * (y - lo[1]))] = k;
                        }
                    }
                }
                let born = [
                    whole.born[0] + lo[0] as i32,
                    whole.born[1] + lo[1] as i32,
                    whole.born[2] + lo[2] as i32,
                ];
                let mut hulk = Body::new(self.next, grid, size, born);
                carve::weigh_as_part(&mut hulk, whole.ballast.as_deref());
                let mut hulk = hulk.seat(self.origin);
                self.next += 1;
                let own = turn(
                    whole.rot,
                    sub(add([lo[0] as f32, lo[1] as f32, lo[2] as f32], hulk.com), whole.com),
                );
                hulk.pos = add(whole.pos, own);
                hulk.rot = whole.rot;
                // Lift and yaw the surviving chassis without adding a rollover.
                let kick_vel = [h_signed(11) * 8.0, 16.0 + h_signed(12).abs() * 3.0, h_signed(13) * 8.0];
                let kick_spin = [h_signed(14) * 0.25, h_signed(15) * 2.2, h_signed(16) * 0.25];
                hulk.vel = add(whole.speed_at(own), kick_vel);
                hulk.spin = add(whole.spin, kick_spin);
                hulk.broken = whole.broken + 1;
                hulk.passing = false;
                hulk.persist_sleep = true;
                hulk.lump = whole.lump || hulk.count < 80;
                hulk.orig_born = orig_born;
                hulk.skin_parent = parent_id;
                hulk.limit_points(if hulk.count < 80 { LUMP_POINTS } else { 48 });
                debris += 1;
                self.born(&hulk);
                if let Some(words) = build_skin_clip_words(
                    &hulk,
                    parent_id,
                    SKIN_CUT_WRECK_HULK,
                    [all_detached_panels as f32, blast[0], blast[1], blast[2], 0.0, 0.0, 0.0, 0.0],
                ) {
                    self.record(SKIN_CLIP, &words);
                }
                made_here.push(hulk.id);
                self.list.push(hulk);
                self.broadphase_stale = true;
            } else {
                let p = self.origin.words(whole.pos);
                self.record(DUST, &[p[0], p[1], p[2], char_kind as u32, hulk_count as u32]);
            }
        }

        // Spawn 3–4 ejected breakaway panels with outward explosion impulse + SKIN_CLIP (cut_kind = 5).
        // Extract ONLY exterior-shell coarse cells so thin panel colliders match `keepExteriorPanelShell`
        // and rest flush on asphalt with zero levitation.
        for (pi, &panel_idx) in ejected_panels.iter().enumerate() {
            let (p_lo, p_hi) = living::panel_local_box(whole.size, front, panel_idx);
            let mut c_lo = [usize::MAX; 3];
            let mut c_hi = [0usize; 3];
            let mut p_count = 0usize;
            for y in p_lo[1]..p_hi[1].min(wy) {
                for z in p_lo[2]..p_hi[2].min(wz) {
                    for x in p_lo[0]..p_hi[0].min(wx) {
                        if is_ext_shell(x, y, z) {
                            c_lo[0] = c_lo[0].min(x);
                            c_lo[1] = c_lo[1].min(y);
                            c_lo[2] = c_lo[2].min(z);
                            c_hi[0] = c_hi[0].max(x + 1);
                            c_hi[1] = c_hi[1].max(y + 1);
                            c_hi[2] = c_hi[2].max(z + 1);
                            p_count += 1;
                        }
                    }
                }
            }
            let use_ext_only = p_count >= 4;
            if !use_ext_only {
                c_lo = [usize::MAX; 3];
                c_hi = [0usize; 3];
                p_count = 0;
                for y in p_lo[1]..p_hi[1].min(wy) {
                    for z in p_lo[2]..p_hi[2].min(wz) {
                        for x in p_lo[0]..p_hi[0].min(wx) {
                            let k = whole.cells[whole.at(x, y, z)];
                            if k != 0 && material(k) != GLASS {
                                c_lo[0] = c_lo[0].min(x);
                                c_lo[1] = c_lo[1].min(y);
                                c_lo[2] = c_lo[2].min(z);
                                c_hi[0] = c_hi[0].max(x + 1);
                                c_hi[1] = c_hi[1].max(y + 1);
                                c_hi[2] = c_hi[2].max(z + 1);
                                p_count += 1;
                            }
                        }
                    }
                }
            }
            let (use_lo, use_hi, synth) = if p_count >= 4 {
                (c_lo, c_hi, false)
            } else {
                // Fallback compact 2x1x2 charred panel chunk centered in the panel zone when cells were hollow/carved.
                let mx = (p_lo[0] + p_hi[0]) / 2;
                let my = (p_lo[1] + p_hi[1]) / 2;
                let mz = (p_lo[2] + p_hi[2]) / 2;
                let x0 = mx.min(wx.saturating_sub(2));
                let y0 = my.min(wy.saturating_sub(1));
                let z0 = mz.min(wz.saturating_sub(2));
                ([x0, y0, z0], [(x0 + 2).min(wx).max(x0 + 1), (y0 + 1).min(wy).max(y0 + 1), (z0 + 2).min(wz).max(z0 + 1)], true)
            };
            let p_size = [use_hi[0] - use_lo[0], use_hi[1] - use_lo[1], use_hi[2] - use_lo[2]];
            let panel_cells = if synth { p_size[0] * p_size[1] * p_size[2] } else { p_count };
            if panel_cells < SMALL && debris >= small_cap {
                let mid = [
                    (use_lo[0] + use_hi[0]) as f32 * 0.5,
                    (use_lo[1] + use_hi[1]) as f32 * 0.5,
                    (use_lo[2] + use_hi[2]) as f32 * 0.5,
                ];
                let r = turn(whole.rot, sub(mid, whole.com));
                let p = self.origin.words(add(whole.pos, r));
                self.record(DUST, &[p[0], p[1], p[2], char_kind as u32, panel_cells as u32]);
                continue;
            }
            if self.list.len() >= body_cap {
                let outcome = if retire_on_cap {
                    self.retire_oldest_debris_for(&made_here, focus)
                } else {
                    sleep::RetireOutcome::None
                };
                match outcome {
                    sleep::RetireOutcome::Awake => debris = debris.saturating_sub(1),
                    sleep::RetireOutcome::Asleep => {}
                    sleep::RetireOutcome::None => {
                        let p = self.origin.words(whole.pos);
                        self.record(DUST, &[p[0], p[1], p[2], char_kind as u32, panel_cells as u32]);
                        continue;
                    }
                }
            }
            let mut grid = vec![0 as Kind; p_size[0] * p_size[1] * p_size[2]];
            if synth {
                grid.fill(char_kind);
            } else {
                for y in use_lo[1]..use_hi[1] {
                    for z in use_lo[2]..use_hi[2] {
                        for x in use_lo[0]..use_hi[0] {
                            let mut k = whole.cells[whole.at(x, y, z)];
                            if k == 0 || material(k) == GLASS || (use_ext_only && !is_ext_shell(x, y, z)) {
                                continue;
                            }
                            if material(k) == crate::kinds::LAMP {
                                k = char_kind;
                            }
                            grid[x - use_lo[0] + p_size[0] * (z - use_lo[2] + p_size[2] * (y - use_lo[1]))] = k;
                        }
                    }
                }
            }
            let born = [
                whole.born[0] + use_lo[0] as i32,
                whole.born[1] + use_lo[1] as i32,
                whole.born[2] + use_lo[2] as i32,
            ];
            let mut panel = Body::new(self.next, grid, p_size, born);
            carve::weigh_as_part(&mut panel, whole.ballast.as_deref());
            let mut panel = panel.seat(self.origin);
            self.next += 1;
            let own = turn(
                whole.rot,
                sub(add([use_lo[0] as f32, use_lo[1] as f32, use_lo[2] as f32], panel.com), whole.com),
            );
            panel.pos = add(whole.pos, own);
            panel.rot = whole.rot;
            let local_fwd: [f32; 3] = match front {
                0 => [1.0, 0.0, 0.0],
                1 => [-1.0, 0.0, 0.0],
                2 => [0.0, 0.0, 1.0],
                _ => [0.0, 0.0, -1.0],
            };
            let fwd_raw = turn(whole.rot, local_fwd);
            let fwd_h = [fwd_raw[0], 0.0, fwd_raw[2]];
            let fwd_w = if dot(fwd_h, fwd_h) > 1e-4 { unit(fwd_h) } else { [1.0, 0.0, 0.0] };
            let right_w = [-fwd_w[2], 0.0, fwd_w[0]];
            let out_horiz = [own[0], 0.0, own[2]];
            let base_dir = if dot(out_horiz, out_horiz) > 1e-4 { unit(out_horiz) } else if dot(own, own) > 1e-4 { unit(own) } else { [0.0, 1.0, 0.0] };
            // Break centerline symmetry for front/rear bumpers, hood, and trunk so ejected panels scatter off-axis
            // to opposite sides (zero collinear "stretched car" line!), and add strong pitch/roll tumble on tall narrow
            // bumpers and doors so they land flopped flat/tilted rather than balancing vertically like planks.
            let skew = match panel_idx {
                0 => scale(right_w, -0.82), // frontBumper: clear left-front
                1 => scale(right_w, -0.78), // rearBumper: clear left-rear
                2 => scale(right_w, 0.92),  // hood: opposite right-front
                3 => scale(right_w, 0.85),  // trunk: opposite right-rear
                4 => scale(fwd_w, -0.35),   // doorL: angled slightly aft
                _ => scale(fwd_w, 0.30),    // doorR: angled slightly forward
            };
            let skewed = add(base_dir, skew);
            let out_dir = if dot(skewed, skewed) > 1e-4 { unit(skewed) } else { base_dir };
            let salt = 40 + (pi as u32) * 7;
            // Deliberate outward + upward explosion impulse on each ejected breakaway panel,
            // tuned so ejected hoods/bumpers/doors scatter off-axis 2-4m and flop cleanly onto asphalt.
            let speed_mul = match panel_idx {
                0 | 2 => 1.18,
                1 => 1.38, // rearBumper: fly clear past the rear corner so it flops flat on asphalt instead of leaning on the tail
                3 => 1.15,
                _ => 1.0,
            };
            let eject_out = (24.0 + h_signed(salt).abs() * 12.0) * speed_mul;
            let eject_up = (17.0 + if panel_idx == 1 { 4.0 } else { 0.0 }) + h_signed(salt + 1).abs() * 8.0;
            panel.vel = add(whole.speed_at(own), add(scale(out_dir, eject_out), [0.0, eject_up, 0.0]));
            let tumble_axis = unit(cross(out_dir, [0.0, 1.0, 0.0]));
            let flop_spin = match panel_idx {
                // Tall narrow bumpers (0, 1): strong pitch+roll tumble so they flop flat/tilted, never stand vertically!
                0 => add(
                    scale(right_w, 10.2 + h_signed(salt + 2) * 2.2),
                    scale(fwd_w, -4.8),
                ),
                1 => add(
                    scale(right_w, -13.5 + h_signed(salt + 2) * 2.2),
                    scale(fwd_w, 6.2),
                ),
                // Doors (4, 5): strong roll tumble around longitudinal axis so doors lay flat on asphalt.
                4 | 5 => add(
                    scale(fwd_w, if panel_idx == 4 { -8.8 } else { 8.8 } + h_signed(salt + 2) * 2.0),
                    scale(right_w, h_signed(salt + 3) * 2.4),
                ),
                // Hood / trunk (2, 3): tumbling pitch + slight roll.
                _ => scale(tumble_axis, 5.5 + h_signed(salt + 2).abs() * 3.5),
            };
            panel.spin = add(
                whole.spin,
                add(
                    flop_spin,
                    [h_signed(salt + 3) * 1.5, h_signed(salt + 4) * 2.4, h_signed(salt + 5) * 1.5],
                ),
            );
            panel.broken = whole.broken + 1;
            panel.passing = false;
            panel.persist_sleep = true;
            panel.lump = true;
            panel.orig_born = orig_born;
            panel.skin_parent = parent_id;
            panel.limit_points(LUMP_POINTS);
            debris += 1;
            self.born(&panel);
            if let Some(words) = build_skin_clip_words(
                &panel,
                parent_id,
                SKIN_CUT_BREAKAWAY_PANEL,
                [panel_idx as f32, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            ) {
                self.record(SKIN_CLIP, &words);
            }
            made_here.push(panel.id);
            self.list.push(panel);
            self.broadphase_stale = true;
        }
    }

    /// Emits current struck events, flame positions, body poses, and ragdoll poses without advancing simulation time
    /// or pumping any queue (`ignite`, `heal`, and stopped-time `hang_tick` callers use this instead of `advance(0)`).
    pub fn flush(&mut self) {
        self.last_dt = 0.0;
        self.last_pose_dt = 0.0;
        self.tell_struck();
        if !self.fire.alight.is_empty() || !self.fire.dynamic_flames.is_empty() {
            self.tell_fire();
        }
        self.emit_poses();
    }
}

/// A piece this big that a wide box let go is taken apart as it comes loose, unless it is a tall thin thing.
pub(super) const APART: usize = 24_000;
/// How far apart the middles of its parts are, in cells: a room's width, so walls and floors come down as panels.
pub(super) const PART: i32 = 48;

/// Cached 3x3x3 neighborhood of Voronoi fracture centers so `parts()` and `sitting()` avoid recomputing
/// 81 `hash3` calls on every single voxel (~40x faster, bit-exact with `nearest_middle`).
pub(super) struct VoronoiGrid {
    apart: i32,
    cached_g: [i32; 3],
    valid: bool,
    centers: [([i32; 3], [i32; 3]); 27],
}

impl VoronoiGrid {
    pub(super) fn new(apart: i32) -> Self {
        VoronoiGrid { apart, cached_g: [0; 3], valid: false, centers: [([0; 3], [0; 3]); 27] }
    }

    /// Limit the run to one grid box so both ends use the same 27 candidates.
    /// Squared-distance differences are linear in x. If both ends choose
    /// the same centre, every cell in between does too, including ties.
    pub(super) fn run(&mut self, [x, y, z]: [i32; 3], end: i32) -> ([i32; 3], i32) {
        let first = self.nearest([x, y, z]);
        let mut hi = end.min(x.saturating_add(self.apart - x.rem_euclid(self.apart)));
        if hi <= x + 1 || self.nearest([hi - 1, y, z]) == first {
            return (first, hi);
        }
        hi -= 1;
        let mut lo = x;
        while lo + 1 < hi {
            let mid = lo + (hi - lo) / 2;
            if self.nearest([mid, y, z]) == first { lo = mid; } else { hi = mid; }
        }
        (first, hi)
    }

    #[inline]
    pub(super) fn nearest(&mut self, c: [i32; 3]) -> [i32; 3] {
        let apart = self.apart;
        let g = [c[0].div_euclid(apart), c[1].div_euclid(apart), c[2].div_euclid(apart)];
        if !self.valid || g != self.cached_g {
            self.cached_g = g;
            self.valid = true;
            let mut k = 0usize;
            for dz in -1..=1 {
                for dy in -1..=1 {
                    for dx in -1..=1 {
                        let b = [g[0] + dx, g[1] + dy, g[2] + dz];
                        let m = [
                            b[0] * apart + (hash3(b[0], b[1], b[2], 31) % apart as u32) as i32,
                            b[1] * apart + (hash3(b[0], b[1], b[2], 32) % apart as u32) as i32,
                            b[2] * apart + (hash3(b[0], b[1], b[2], 33) % apart as u32) as i32,
                        ];
                        self.centers[k] = (b, m);
                        k += 1;
                    }
                }
            }
        }
        let (mut best, mut near) = ([0; 3], i32::MAX);
        for &(b, m) in &self.centers {
            let dx = c[0] - m[0];
            let dy = c[1] - m[1];
            let dz = c[2] - m[2];
            let far = dx * dx + dy * dy + dz * dz;
            if far < near {
                best = b;
                near = far;
            }
        }
        best
    }
}

/// Which building a column is in (`bay::building_at`), or `None` outside every building or off the Bay. A test may
/// lay out buildings of its own (`TEST_BUILDINGS`): the town's are not told apart.
pub(super) fn building_of(x: i32, z: i32) -> Option<u64> {
    #[cfg(test)]
    if let Some(id) = TEST_BUILDINGS.with_borrow(|b| b.iter().find(|(r, _)| x >= r[0] && x < r[2] && z >= r[1] && z < r[3]).map(|r| r.1)) {
        return Some(id);
    }
    if crate::bay::on() { crate::bay::building_at(x, z) } else { None }
}
/// The same, and outside every building the one whose sills, hoods and awnings reach out there (`bay::building_out_to`).
pub(super) fn building_out_to(x: i32, z: i32) -> Option<u64> {
    building_of(x, z).or_else(|| if crate::bay::on() { crate::bay::building_out_to(x, z) } else { None })
}
#[cfg(test)]
thread_local! { pub(super) static TEST_BUILDINGS: std::cell::RefCell<Vec<([i32; 4], u64)>> = const { std::cell::RefCell::new(Vec::new()) }; }

/// Whether a Cleave's flood may go from what is in building `a` to what is in `b` (`building_of`): not across the
/// wall of one building into the next. Taking up the first building met, if it has none yet.
#[inline]
pub(super) fn same_building(whose: &mut Option<u64>, b: Option<u64>) -> bool {
    match (*whose, b) {
        (Some(w), Some(b)) => w == b,
        (None, Some(b)) => {
            *whose = Some(b);
            true
        }
        _ => true,
    }
}

/// Whether a cell is the ground for a Cleave: earth, rock and paving (support.rs `is_ground`), or the concrete of a kerb
/// or a pavement at the ground's own height. A cut follows what it was drawn across through anything else.
pub(super) fn groundish(c: [i32; 3], kind: Kind) -> bool {
    support::is_ground(kind) || material(kind) == CONCRETE && c[1] <= city::ground(c[0], c[2]) + 3
}

/// A piece that came loose, as the parts that fall: itself, or, if it is big and not a tall thin thing (which goes
/// over whole), its cells shared out among middles scattered one to a box of `PART` cells.
/// Takes for air every built block of `blocks` that straddles a Cleave's kerf (`CleavePlane::straddles`), so that what
/// is loose is asked as if the cut were a block wide: a block that straddles it is built, and what stood over the cut
/// would stand on it (#254). Returns what it took, to be given back (`unsever`): each block, its kind and its count, and
/// the sheet.
pub(super) fn sever(blocks: &mut support::Blocks, planes: &[CleavePlane]) -> Vec<(usize, Kind, u8, usize)> {
    let mut cut = Vec::new();
    let (r, by) = (&mut blocks.region, blocks.by as i32);
    let [nx, ny, nz] = r.size;
    let reach = by as f32 * 0.87;
    // Only the sheets that pass through the box.
    let mid = [0, 1, 2].map(|a| r.low[a] as f32 + (r.size[a] as i32 * by) as f32 * 0.5);
    let half = [0, 1, 2].map(|a| (r.size[a] as i32 * by) as f32 * 0.5);
    let near: Vec<usize> = (0..planes.len())
        .filter(|&k| {
            let p = &planes[k];
            let spread = half[0] * p.up[0].abs() + half[1] * p.up[1].abs() + half[2] * p.up[2].abs();
            p.side(mid).abs() <= spread + KERF && p.in_cut(mid, (dot(half, half)).sqrt() + reach)
        })
        .collect();
    if near.is_empty() {
        return cut;
    }
    for y in 0..ny {
        for z in 0..nz {
            for x in 0..nx {
                let i = x + nx * (z + nz * y);
                let k = r.cells[i];
                if k == 0 || blocks.count[i] == 0 || support::is_ground(k) {
                    continue;
                }
                let m = [r.low[0] + x as i32 * by, r.low[1] + y as i32 * by, r.low[2] + z as i32 * by].map(|v| v as f32 + by as f32 * 0.5);
                if let Some(&p) = near.iter().find(|&&p| planes[p].straddles(m, by as f32)) {
                    cut.push((i, k, blocks.count[i], p));
                    r.cells[i] = 0;
                    blocks.count[i] = 0;
                }
            }
        }
    }
    cut
}

/// Gives back what `sever` took. A block given back under a block that came loose (by layers, for a sheet that lies
/// flatter than steep) is loose too, but only over the sheet: says, for each such block, the lowest whole cell over its
/// kerf, under which it is not to be cleared. Under a steeper sheet the block stays.
pub(super) fn unsever(blocks: &mut support::Blocks, cut: &[(usize, Kind, u8, usize)], loose: &mut [bool], planes: &[CleavePlane]) -> Map<usize, i32> {
    let mut clip: Map<usize, i32> = Map::default();
    for &(i, k, n, _) in cut {
        blocks.region.cells[i] = k;
        blocks.count[i] = n;
    }
    let [nx, ny, nz] = blocks.region.size;
    let (layer, by) = (nx * nz, blocks.by as i32);
    // The highest first, so that a block under another given back hears of it.
    let mut order: Vec<&(usize, Kind, u8, usize)> = cut.iter().collect();
    order.sort_unstable_by_key(|c| std::cmp::Reverse(c.0));
    for &&(i, _, _, p) in &order {
        let p = &planes[p];
        if p.up[1] < 0.5 || i / layer + 1 >= ny {
            continue;
        }
        let j = i + layer;
        if !loose[j] || blocks.count[j] == 0 || support::is_ground(blocks.region.cells[j]) {
            continue;
        }
        loose[i] = true;
        let (x, z) = ((i % nx) as i32, (i / nx % nz) as i32);
        let (x0, z0) = (blocks.region.low[0] + x * by, blocks.region.low[2] + z * by);
        let mut top = f32::MIN;
        for (cx, cz) in [(x0, z0), (x0 + by, z0), (x0, z0 + by), (x0 + by, z0 + by)] {
            let h = p.eye[1] - (p.up[0] * (cx as f32 - p.eye[0]) + p.up[2] * (cz as f32 - p.eye[2])) / p.up[1];
            top = top.max(h);
        }
        clip.insert(i, (top + KERF).ceil() as i32);
    }
    clip
}

pub(super) fn parts(piece: support::Loose) -> Vec<support::Loose> {
    let size = [0, 1, 2].map(|a| piece.high[a] - piece.low[a]);
    if piece.cells < APART || size[1] >= 2 * size[0].max(size[2]) {
        return vec![piece];
    }
    let mut vor = VoronoiGrid::new(PART);
    let mut shares: Map<[i32; 3], support::Loose> = Map::default();
    let mut put = |x0: i32, x1: i32, r: &Run, to: [i32; 3]| {
        let part = shares.entry(to).or_insert_with(|| support::Loose { runs: Vec::new(), cells: 0, low: [i32::MAX; 3], high: [i32::MIN; 3] });
        part.runs.push(Run { x0, x1, ..*r });
        part.cells += (x1 - x0) as usize;
        part.low = [part.low[0].min(x0), part.low[1].min(r.y), part.low[2].min(r.z)];
        part.high = [part.high[0].max(x1), part.high[1].max(r.y + 1), part.high[2].max(r.z + 1)];
    };
    for r in &piece.runs {
        let (mut from, mut of) = (r.x0, vor.nearest([r.x0, r.y, r.z]));
        let mut x = r.x0;
        while x < r.x1 {
            let (to, end) = vor.run([x, r.y, r.z], r.x1);
            if to != of {
                put(from, x, r, of);
                (from, of) = (x, to);
            }
            x = end;
        }
        put(from, r.x1, r, of);
    }
    let mut keys: Vec<[i32; 3]> = shares.keys().copied().collect();
    keys.sort_unstable();
    keys.into_iter().map(|k| shares.remove(&k).unwrap()).collect()
}

/// A body this big, of stuff that breaks, is looked at for what sits when it stops.
pub(super) const BREAKS: usize = 600;
/// How far apart the middles of its chunks are, in cells.
pub(super) const CHUNK: i32 = 24;

/// Whether a big body mostly of this breaks up where it is not held up: masonry does, steel and wood hold together.
/// What a body is made of, from how many of its cells are of each material: the commonest, the higher material on a
/// tie. The one rule for every body, born whole (`Body::new`) or left after a carve (`carve::carve_body`), so a body
/// does not change what it is made of because a few of its cells were cut away (#334).
pub(crate) fn made_of(counts: &[u32; 16]) -> u8 {
    (0..16).max_by_key(|&m| counts[m]).unwrap_or(0) as u8
}

pub(super) fn brittle(material: u8) -> bool {
    matches!(material, BRICK | PLASTER | CONCRETE | ROOFING | ROCK | ASPHALT)
}

/// Whether half or more of a body's cells are masonry (`brittle`), all its kinds of masonry counted together: what
/// `rest` goes by for whether a big body that has stopped is one stiff thing (`sitting`). Masonry is not: what of it
/// has nothing under it comes down in chunks. Wood and steel are. What a body is made of (`Body::stuff`, `made_of`)
/// is its commonest single stuff, which is what it breaks as when knocked and is not changed by this: of a wall of
/// brick, plaster and roofing on a wood frame that is the wood, at two fifths of the cells.
pub(super) fn mostly_masonry(body: &Body) -> bool {
    brittle(body.stuff) || body.cells.iter().filter(|&&k| k != 0 && brittle(material(k))).count() * 2 >= body.count
}

/// World-space integer cell box `[lo, hi)` enclosing `body` at `(pos, rot)`.
pub(super) fn body_cell_bounds(origin: Origin, body: &Body, pos: V, rot: Q) -> ([i32; 3], [i32; 3]) {
    let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
    for d in 0..8 {
        let c = [
            if d & 1 == 0 { 0.0 } else { body.size[0] as f32 },
            if d & 2 == 0 { 0.0 } else { body.size[1] as f32 },
            if d & 4 == 0 { 0.0 } else { body.size[2] as f32 },
        ];
        let w = add(pos, turn(rot, sub(c, body.com)));
        for a in 0..3 {
            lo[a] = lo[a].min(w[a]);
            hi[a] = hi[a].max(w[a]);
        }
    }
    (origin.out(lo.map(|v| (v + 0.01).floor() as i32)), origin.out(hi.map(|v| (v - 0.01).ceil() as i32)))
}

/// Whether `rot` is genuinely tilted past ~10 deg from every world-vertical axis (independent of yaw around Y).
/// Keeps nearly-flat cantilevers (0.8-1.0 deg, or yawed flat roofs) from using lateral wall grazes as props.
pub(super) fn tilted_to_lean(rot: Q) -> bool {
    let up = [
        turn(rot, [1.0, 0.0, 0.0])[1].abs(),
        turn(rot, [0.0, 1.0, 0.0])[1].abs(),
        turn(rot, [0.0, 0.0, 1.0])[1].abs(),
    ];
    up[0].max(up[1]).max(up[2]) < 0.985
}

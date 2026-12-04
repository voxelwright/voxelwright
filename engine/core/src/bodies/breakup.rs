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
                let step = (loose.len() + BLAST_HEAP_CAP - 1) / BLAST_HEAP_CAP;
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
            self.heap(&loose);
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
        let radius = ((push / 500.0).cbrt() as i32).clamp(2, 6);
        let far = radius * 3 + 4;
        self.wake_in_cells(at, at.map(|c| c + 1), far);
        let hit_mat = material(self.ground.kind(at[0], at[1], at[2]));
        // Detect street/park trees (leaves at impact or canopy above a struck wood trunk) so a severed trunk
        // uses a tall upward-biased support box and does not leave its crown hovering in mid-air, without
        // widening masonry/house collapse crushes.
        let is_tree = hit_mat == LEAVES || (hit_mat == WOOD && {
            let mut has_canopy = false;
            let mut y = at[1] + 6;
            while y <= at[1] + 120 {
                if material(self.ground.kind(at[0], y, at[2])) == LEAVES
                    || material(self.ground.kind(at[0] + 6, y, at[2])) == LEAVES
                    || material(self.ground.kind(at[0] - 6, y, at[2])) == LEAVES
                    || material(self.ground.kind(at[0], y, at[2] + 6)) == LEAVES
                    || material(self.ground.kind(at[0], y, at[2] - 6)) == LEAVES
                {
                    has_canopy = true;
                    break;
                }
                y += 6;
            }
            has_canopy
        });
        // Falling intact structures still need the wider support query and solid rubble to topple correctly.
        // Vehicles and already loose fragments use a bounded, cheap impact path; for trees reserve at least 1
        // body slot for the newly severed upper trunk + canopy so burst() cannot starve release_box.
        let budget = if fragments { CRASH_LUMPS } else { usize::MAX };
        let burst_budget = if fragments && is_tree { budget.saturating_sub(1) } else { budget };
        let before = self.next;
        if self.burst(at, radius, burst_budget) {
            let size = if is_tree {
                [64, 160, 64]
            } else {
                match radius { 0..=3 if fragments => [20, 32, 20], 4..=5 if fragments => [28, 48, 28], _ => [48, 96, 48] }
            };
            let below = if is_tree { 14 } else { 48.min(size[1] as i32 / 2) };
            let remaining = if fragments { budget.saturating_sub((self.next - before) as usize) } else { budget };
            self.release_box_below(at, radius, size, below, remaining);
            if is_tree {
                self.ask_far(at, radius.max(4));
            }
        }
    }

    /// A blast of the solver's own making. It does not go into the world as a blast: what it empties goes in as rows
    /// of the solver's own, which is how the page hears of it, and comes out as lumps and rubble. Whether it emptied
    /// anything.
    pub(super) fn burst(&mut self, at: [i32; 3], radius: i32, max_lumps: usize) -> bool {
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
        let mut seen: std::collections::HashSet<[i32; 3], BuildHasherDefault<Mix>> = Default::default();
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
            let radius = (((n as f32).cbrt() * 4.0) as i32).clamp(10, 40);
            let wait = 0.2 + (hash3(middle[0], middle[1], middle[2], 53) % 100) as f32 * 0.002;
            self.fuses.push((middle, radius, wait));
        }
    }

    /// A fuse that has run out: the blast goes off. It sets alight what burns, is told (`BURST`) for its fire and
    /// smoke, and what it leaves unheld comes loose as after any charge.
    pub(super) fn went_off(&mut self, at: [i32; 3], radius: i32) {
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
        let push = (30.0 * r * r / (far + r) / (body.count as f32).cbrt()).min(160.0) * if body.lump { 0.45 } else { 1.0 };
        let h = |seed: u32| hash3(body.born[0], body.born[1], body.born[2], seed) as f32 / u32::MAX as f32 - 0.5;
        body.thrown = radius > 0;
        body.vel = add(body.vel, scale(add(unit(away), [h(4) * 0.5, 0.35 + h(5) * 0.3, h(6) * 0.5]), push));
        body.spin = add(body.spin, scale([h(1), h(2), h(3)], (push * 0.12).min(9.0)));
    }

    /// A body knocked harder than it can take comes apart where it is: its cells go to whichever of a few points in
    /// it is nearest, and each share is a body moving as that part of the whole was. Crumbs of it are dust.
    pub(super) fn shatter(&mut self, whole: Body) {
        let solid: Vec<[usize; 3]> = (0..whole.cells.len()).filter(|&i| whole.cells[i] != 0).map(|i| [i % whole.size[0], i / (whole.size[0] * whole.size[2]), i / whole.size[0] % whole.size[2]]).collect();
        let parts = (whole.count / 40).clamp(2, 5);
        let seeds: Vec<[usize; 3]> = (0..parts).map(|k| solid[hash3(whole.born[0], whole.born[1] + k as i32, whole.born[2], whole.id) as usize % solid.len()]).collect();
        let mut shares: Vec<Vec<[usize; 3]>> = vec![Vec::new(); parts];
        for c in &solid {
            let near = (0..parts).min_by_key(|&k| (0..3).map(|a| (c[a] as i32 - seeds[k][a] as i32).pow(2)).sum::<i32>()).unwrap();
            shares[near].push(*c);
        }
        let from_vehicle = whole.live.as_ref().is_some_and(|l| l.rides());
        self.detach_removed_body(whole.id);
        self.record(BROKE, &[whole.id]);
        let body_cap = self.body_limit();
        let small_cap = self.debris_small_limit();
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let retire_on_cap = self.tier == Tier::Phone;
        let focus = Some(self.origin.cell(whole.pos));
        let mut made_here: Vec<u32> = Vec::new();
        for share in shares {
            let (mut lo, mut hi) = ([usize::MAX; 3], [0usize; 3]);
            for c in &share {
                for a in 0..3 {
                    lo[a] = lo[a].min(c[a]);
                    hi[a] = hi[a].max(c[a] + 1);
                }
            }
            // Where the share's middle is in the whole, and so in the world.
            let middle = share.iter().fold([0.0f32; 3], |m, c| add(m, [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5]));
            let r = turn(whole.rot, sub(scale(middle, 1.0 / share.len().max(1) as f32), whole.com));
            if share.len() < 4 || (share.len() < SMALL && debris >= small_cap) {
                if let Some(c) = share.first() {
                    let p = self.origin.words(add(whole.pos, r));
                    self.record(DUST, &[p[0], p[1], p[2], whole.cells[whole.at(c[0], c[1], c[2])] as u32, share.len() as u32]);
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
                        if let Some(c) = share.first() {
                            let p = self.origin.words(add(whole.pos, r));
                            self.record(DUST, &[p[0], p[1], p[2], whole.cells[whole.at(c[0], c[1], c[2])] as u32, share.len() as u32]);
                        }
                        continue;
                    }
                }
            }
            let size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
            let mut grid = vec![0 as Kind; size[0] * size[1] * size[2]];
            for c in &share {
                let mut cell_kind = whole.cells[whole.at(c[0], c[1], c[2])];
                // Extinguish headlight/taillight voxels on wrecked vehicle chunks so detached wrecks never glow.
                if from_vehicle && material(cell_kind) == crate::kinds::LAMP {
                    cell_kind = crate::kinds::kind(GLASS, crate::kinds::grey(11));
                }
                grid[c[0] - lo[0] + size[0] * (c[2] - lo[2] + size[2] * (c[1] - lo[1]))] = cell_kind;
            }
            let born = [whole.born[0] + lo[0] as i32, whole.born[1] + lo[1] as i32, whole.born[2] + lo[2] as i32];
            let mut body = Body::new(self.next, grid, size, born).seat(self.origin);
            self.next += 1;
            // Its own middle of mass, as it sat in the whole.
            let own = turn(whole.rot, sub(add([lo[0] as f32, lo[1] as f32, lo[2] as f32], body.com), whole.com));
            body.pos = add(whole.pos, own);
            body.rot = whole.rot;
            body.vel = add(whole.speed_at(own), scale(unit(r), 6.0));
            body.spin = whole.spin;
            body.broken = whole.broken + 1;
            // Wrecked vehicle chunks tumble dramatically then clear into dust instead of baking jagged debris into roads.
            body.passing = whole.passing || from_vehicle || body.count < 40;
            body.lump = whole.lump || body.count < 80;
            body.limit_points(if body.count < 80 { LUMP_POINTS } else { 48 });
            if !from_vehicle && (self.persist_debris || whole.persist_sleep) {
                body.persist_sleep = body.qualifies_for_persist_sleep();
            }
            debris += 1;
            self.born(&body);
            made_here.push(body.id);
            self.list.push(body);
            self.broadphase_stale = true;
        }
    }

    /// Emits current body poses, live states, and ragdoll poses into `self.out`.
    pub(super) fn emit_poses(&mut self) {
        let mut words: Vec<u32> = Vec::with_capacity(self.list.len() * 8);
        for b in &self.list {
            // A ghost is where whoever it stands for is: nobody need be told.
            if b.live.as_ref().is_some_and(|live| live.ghost) {
                continue;
            }
            words.extend(self.origin.placed(b));
        }
        self.record(MOVES, &words);
        self.tell_live();
        if !self.ragdolls.is_empty() {
            let alpha = (1.0 + self.ragdoll_owed / crate::ragdoll::RAGDOLL_STEP).clamp(0.0, 1.0);
            let poses: Vec<[u32; 18]> = self.ragdolls.iter().map(|r| pack_pose_words(r, alpha, self.origin)).collect();
            for p in &poses {
                self.record(POSE, p);
            }
        }
    }

    /// Emits current struck events, flame positions, body poses, and ragdoll poses without advancing simulation time
    /// or pumping any queue (`ignite`, `heal`, and stopped-time `hang_tick` callers use this instead of `advance(0)`).
    pub fn flush(&mut self) {
        self.last_dt = 0.0;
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
        for x in r.x0 + 1..r.x1 {
            let to = vor.nearest([x, r.y, r.z]);
            if to != of {
                put(from, x, r, of);
                (from, of) = (x, to);
            }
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

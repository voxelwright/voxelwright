use super::*;

// ── The Cleave, holding and letting go, and poses put from outside (#226) ───────────────────────────────────────

impl Bodies {
    pub(super) fn held(&self, id: u32) -> bool {
        self.hangs.iter().any(|h| h.0 == id) || self.orbits.iter().any(|o| o.0 == id) || self.outgoing.iter().any(|o| o.0 == id)
    }

    /// Whether `id` hangs where the Cleave lifted it.
    pub fn hang_of(&self, id: u32) -> Option<&CleaveHang> {
        self.hangs.iter().find(|h| h.0 == id).map(|h| &h.1)
    }

    /// How many bodies are held in orbit or waiting to be let go.
    pub fn captured(&self) -> usize {
        self.orbits.len() + self.outgoing.len()
    }

    pub(super) fn jointed(&self, id: u32) -> bool {
        self.joints.active_count() > 0 && self.joints.joints().iter().any(|j| !j.broken && (j.body_a == id || j.body_b == id))
    }

    /// Takes the held bodies out of the list, each with where it was, in order. Holds whose bodies are gone are dropped.
    pub(super) fn take_held(&mut self) -> Vec<(usize, Body)> {
        if self.hangs.is_empty() && self.orbits.is_empty() && self.outgoing.is_empty() {
            return Vec::new();
        }
        let mut ids: Vec<u32> = self.hangs.iter().map(|h| h.0).chain(self.orbits.iter().map(|o| o.0)).chain(self.outgoing.iter().map(|o| o.0)).collect();
        ids.sort_unstable();
        let mut held = Vec::new();
        let mut kept = Vec::with_capacity(self.list.len());
        for (i, mut b) in std::mem::take(&mut self.list).into_iter().enumerate() {
            if ids.binary_search(&b.id).is_ok() {
                if b.bvh_proxy != crate::broadphase::NO_PROXY {
                    self.broadphase.bvh.destroy_proxy(b.bvh_proxy);
                    b.bvh_proxy = crate::broadphase::NO_PROXY;
                }
                held.push((i, b));
            } else {
                kept.push(b);
            }
        }
        self.list = kept;
        for (i, b) in self.list.iter().enumerate() {
            if b.bvh_proxy != crate::broadphase::NO_PROXY {
                self.broadphase.bvh.update_user_index(b.bvh_proxy, i);
            }
        }
        let mut found: Vec<u32> = held.iter().map(|(_, b)| b.id).collect();
        found.sort_unstable();
        let there = |id: &u32| found.binary_search(id).is_ok();
        self.hangs.retain(|h| there(&h.0));
        self.orbits.retain(|o| there(&o.0));
        self.outgoing.retain(|o| there(&o.0));
        held
    }

    /// Puts what `take_held` took back where it was.
    pub(super) fn put_held(&mut self, held: Vec<(usize, Body)>) {
        if held.is_empty() {
            return;
        }
        for (i, b) in held {
            let at = i.min(self.list.len());
            self.list.insert(at, b);
        }
        self.broadphase_stale = true;
    }

    /// Lets go of up to `OUT` flung bodies, the outermost first.
    pub(super) fn let_out(&mut self) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("let out");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Break);
        for _ in 0..OUT {
            let Some((id, vel, spin, _)) = self.outgoing.pop() else { break };
            if let Some(b) = self.list.iter_mut().find(|b| b.id == id) {
                b.rouse();
                (b.vel, b.spin, b.apart) = (vel, spin, 1.0);
            }
        }
    }

    /// Moves what the Cleave holds on by `real_dt` seconds of the clock on the wall (not the world's, which may be
    /// slowed): lifted off the cut over its `snap_dur`, held, then let go, sliding and tipping. What is held in orbit
    /// is carried round too. Returns how many bodies still hang. Their poses are told in `advance`'s `MOVES`.
    pub fn hang_tick(&mut self, real_dt: f32) -> usize {
        if !real_dt.is_finite() || real_dt <= 0.0 {
            return self.hangs.len();
        }
        self.cleave_clock += real_dt;
        // Gather what a Cleave freed on the wall clock (`real_dt`), so slow motion never stalls the Cleave beat, in 60 Hz
        // slices: at most `QUEUE_SLICES` a call so a slow frame never multiplies sector scans, with the rest carried so
        // 30 frames a second keep pace (#254, #334).
        if !self.lifting.is_empty() || !self.cleave_boxes.is_empty() {
            self.hang_queue_owed = (self.hang_queue_owed + real_dt.min(0.1)).min(QUEUE_BACKLOG);
            let mut slices = 0u32;
            while self.hang_queue_owed >= QUEUE_TICK && slices < QUEUE_SLICES && (!self.lifting.is_empty() || !self.cleave_boxes.is_empty()) {
                self.hang_queue_owed -= QUEUE_TICK;
                if slices == 0 {
                    self.recentre();
                    self.ground.pin_body_sectors(&self.list, self.origin);
                }
                slices += 1;
                if !self.lifting.is_empty() {
                    let tier = (self.tier == Tier::Desktop) as usize;
                    self.lift_step(LIFT_SECTORS[tier][1], LIFT_CELLS[tier][1]);
                } else if !self.cleave_boxes.is_empty() {
                    let (low, size, at) = self.cleave_boxes.remove(0);
                    self.cleave_box(low, size, at);
                }
            }
        } else {
            self.hang_queue_owed = 0.0;
        }
        if self.hangs.is_empty() && self.orbits.is_empty() {
            return 0;
        }
        let index: Map<u32, usize> = self.list.iter().enumerate().map(|(i, b)| (b.id, i)).collect();
        let lifting = !self.lifting.is_empty();
        let mut k = 0;
        while k < self.hangs.len() {
            let (id, h) = &mut self.hangs[k];
            let Some(&i) = index.get(id) else {
                self.hangs.remove(k);
                continue;
            };
            h.elapsed += real_dt;
            let u = (h.elapsed / h.snap_dur.max(1e-4)).min(1.0);
            let e = 1.0 - (1.0 - u) * (1.0 - u) * (1.0 - u);
            let b = &mut self.list[i];
            b.prev_pose = None;
            b.pos = add(h.start_pos, scale(h.lift_vec, e));
            // While a cut is still lifting what it freed, what it lifted already waits for it (a second and a half at most).
            let waits = lifting && h.elapsed < h.snap_dur + h.hang_dur + 1.5;
            if h.elapsed >= h.snap_dur + h.hang_dur && !waits {
                b.rouse();
                (b.vel, b.spin, b.apart) = (h.release_vel, h.release_spin, 1.0);
                self.hangs.remove(k);
            } else {
                (b.vel, b.spin) = ([0.0; 3], [0.0; 3]);
                k += 1;
            }
        }
        let vel_dt = real_dt.max(STEP);
        let mut ok = 0;
        while ok < self.orbits.len() {
            let (id, o) = &mut self.orbits[ok];
            let Some(&i) = index.get(id) else {
                self.orbits.remove(ok);
                continue;
            };
            o.t += real_dt;
            o.angle += real_dt * ORBIT_SPEED / o.dist.max(1.0);
            let round = add(o.center, [o.angle.cos() * o.dist, o.height, o.angle.sin() * o.dist]);
            let e = (o.t / ORBIT_EASE).min(1.0);
            let ease = e * e * (3.0 - 2.0 * e);
            let b = &mut self.list[i];
            let to = add(o.from, scale(sub(round, o.from), ease));
            b.vel = scale(sub(to, b.pos), 1.0 / vel_dt);
            b.prev_pose = None;
            b.pos = to;
            b.spin = o.spin;
            // Orbiting bodies are removed from `Bodies::step()` by `take_held()`, so integrate their orientation here.
            b.rot = crate::joints::quat_integrate(b.rot, o.spin, real_dt);
            ok += 1;
        }
        self.broadphase_stale = true;
        self.hangs.len()
    }

    /// Takes hold of what lies loose within `radius` of `center`, the nearest first and no more than `max_count`
    /// (nor more than `HOLD` in all): each is lifted out of the solver and carried round the middle by `hang_tick`.
    /// Living things and jointed bodies are left alone. Returns how many were taken.
    pub fn capture_orbit(&mut self, center: V, radius: f32, max_count: usize) -> usize {
        let center = self.origin.heard(center);
        let room = HOLD.saturating_sub(self.captured()).min(max_count);
        if room == 0 || radius <= 0.0 {
            return 0;
        }
        let mut near: Vec<(f32, u32)> = Vec::new();
        for b in &self.list {
            if b.live.is_some() || b.count == 0 {
                continue;
            }
            let d = sub(b.pos, center);
            let d2 = dot(d, d);
            if d2 <= radius * radius {
                near.push((d2, b.id));
            }
        }
        near.retain(|&(_, id)| !self.held(id) && !self.jointed(id));
        near.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        near.truncate(room);
        for &(_, id) in &near {
            let Some(i) = self.list.iter().position(|b| b.id == id) else { continue };
            // What rested on it is woken before it is taken away: what slept with it, and on it (sleep.rs, #370).
            self.lets_go(i);
            self.wake_body_and_island(i);
            let b = &self.list[i];
            let d = sub(b.pos, center);
            let h = |seed: u32| hash3(id as i32, b.born[0], b.born[2], seed) as f32 / u32::MAX as f32 - 0.5;
            let flat = (d[0] * d[0] + d[2] * d[2]).sqrt();
            let angle = if flat > 1e-3 { d[2].atan2(d[0]) } else { h(1) * std::f32::consts::TAU };
            let orbit = CaptureOrbit {
                center,
                dist: flat.clamp(4.0, radius.max(4.0)),
                height: d[1] * 0.3,
                angle,
                from: b.pos,
                t: 0.0,
                spin: [h(2) * 4.0, h(3) * 4.0, h(4) * 4.0],
            };
            self.orbits.push((id, orbit));
        }
        near.len()
    }

    /// Flings what is held in orbit: each goes out from the middle (and along `dir`, if it is not zero) at about
    /// `speed`, a quarter of its speed round kept. They are let go `OUT` a call of `advance`, the outermost first, so
    /// they are never all in one place at once. Returns how many were flung.
    pub fn capture_fling(&mut self, dir: V, speed: f32) -> usize {
        if self.orbits.is_empty() {
            return 0;
        }
        let along = if dot(dir, dir) > 1e-12 { unit(dir) } else { [0.0; 3] };
        let index: Map<u32, usize> = self.list.iter().enumerate().map(|(i, b)| (b.id, i)).collect();
        let orbits = std::mem::take(&mut self.orbits);
        let n = orbits.len();
        for (id, o) in orbits {
            let Some(&i) = index.get(&id) else { continue };
            let b = &self.list[i];
            let h = |seed: u32| hash3(id as i32, b.born[0], b.born[1], seed) as f32 / u32::MAX as f32;
            let d = sub(b.pos, o.center);
            let flat = (d[0] * d[0] + d[2] * d[2]).sqrt();
            let out = if flat > 0.3 { [d[0] / flat, 0.0, d[2] / flat] } else { let a = h(1) * std::f32::consts::TAU; [a.cos(), 0.0, a.sin()] };
            let sp = speed * (0.6 + 0.8 * h(2));
            let mut vel = add(scale(b.vel, 0.25), scale(add(out, along), sp));
            vel[1] += sp * (0.1 + 0.3 * h(3));
            self.outgoing.push((id, vel, o.spin, dot(d, d)));
        }
        // The outermost last: `let_out` pops it first.
        self.outgoing.sort_by(|a, b| a.3.total_cmp(&b.3).then(a.0.cmp(&b.0)));
        n
    }

    /// Puts a body where it was (a rewind, resumed): its place, turn, speed and spin, awake. A hold on it is let go.
    /// Returns false if there is no such body, or if that is no place or speed for one.
    pub fn set_pose(&mut self, id: u32, pos: V, rot: Q, vel: V, spin: V) -> bool {
        if !pos.iter().chain(&vel).chain(&spin).all(|v| v.is_finite()) {
            return false;
        }
        let pos = self.origin.heard(pos);
        let Some(i) = self.list.iter().position(|b| b.id == id) else { return false };
        let l = (rot[0] * rot[0] + rot[1] * rot[1] + rot[2] * rot[2] + rot[3] * rot[3]).sqrt();
        let rot = if l > 1e-8 && l.is_finite() {
            let inv = 1.0 / l;
            [rot[0] * inv, rot[1] * inv, rot[2] * inv, rot[3] * inv]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        };
        let b = &mut self.list[i];
        b.prev_pose = None;
        (b.pos, b.rot, b.vel, b.spin, b.still, b.apart) = (pos, rot, vel, spin, 0.0, 1.0);
        // Its contact points are turned afresh from its turn on the next step; the joints read its inertia from it.
        b.turned.clear();
        // What it felt since is undone with the rest.
        if let Some(live) = &mut b.live {
            live.forget_blows();
        }
        self.hangs.retain(|h| h.0 != id);
        self.orbits.retain(|o| o.0 != id);
        self.outgoing.retain(|o| o.0 != id);
        // What slept with it or on it where it was wakes (sleep.rs), and it is awake where it is put.
        self.lets_go(i);
        self.list[i].rouse();
        self.broadphase_stale = true;
        true
    }

    /// The Cleave: everything in the wedge of the sheet through `eye` with normal `normal`, between the ways `e1` and
    /// `e1` turned by `theta` toward `e2`, within `reach` cells, comes apart along it.
    ///
    /// Moving bodies the sheet crosses are sliced (`carve_plane`). In the world every solid cell whose middle is within
    /// `KERF` of the sheet goes (water stays), told as `EDIT` and `DUST`: the sheet is walked only through the sectors it
    /// crosses that may hold something (`kerf_cells`). What the cut left standing on nothing is found by blocks from
    /// just over the kerf (`cleave_flood`), however wide or tall it is: what is no taller than `LIFT_TALL` over the cut
    /// is gathered out of the world a few sectors a call (`lift_step`) and comes away whole; what is taller comes down
    /// as a skyscraper does (`TallFar`). Where what stands over the cut is still held, a fine box asks what the cut
    /// left unheld there (`support::release`), a few at once and the rest one a call of `advance`. Every piece over the
    /// sheet that this cut made (and every sliced half over it) is lifted off the cut and held in the air
    /// (`CleaveHang`), then let go sliding along `slide` and tipping over its far edge; what comes loose later is held
    /// too, and let go with it. The sheet is kept (`CleavePlane`), so that later questions asked in blocks do not
    /// join across its kerf. Returns how many pieces it lifted at once.
    pub fn cleave_wedge(&mut self, eye: V, normal: V, e1: V, e2: V, theta: f32, reach: f32, slide: V) -> usize {
        self.cutting = Some(Vec::new());
        let lifted = self.cleave_wedge_in(eye, normal, e1, e2, theta, reach, slide);
        self.cutting = None;
        lifted
    }

    pub(super) fn cleave_wedge_in(&mut self, eye: V, normal: V, e1: V, e2: V, theta: f32, reach: f32, slide: V) -> usize {
        if theta.is_nan() || theta <= 0.0 || reach.is_nan() || reach <= 0.0 || dot(normal, normal) < 1e-12 || dot(e1, e1) < 1e-12 || dot(e2, e2) < 1e-12 {
            return 0;
        }
        let n = unit(normal);
        let up = if n[1] < 0.0 { scale(n, -1.0) } else { n };
        let (e1, e2) = (unit(e1), unit(e2));
        let theta = theta.min(std::f32::consts::TAU);
        let reach = reach.min(CLEAVE_REACH);
        let (ct, st) = (theta.cos(), theta.sin());
        let first = self.next;
        let tier = (self.tier == Tier::Desktop) as usize;
        // How what is over the cut goes: down the sheet if it slopes, along the stroke if it lies flat; lifted straight
        // off the cut, never down (a steep cut parts its halves by less); turning over toward the slide.
        let slide = if dot(slide, slide) > 1e-12 {
            unit(slide)
        } else {
            let down = add([0.0, -1.0, 0.0], scale(up, up[1]));
            if dot(down, down) > 0.09 { unit(down) } else { unit(sub(add(scale(e1, ct), scale(e2, st)), e1)) }
        };
        let lift_dir = unit([up[0], up[1].max(0.0), up[2]]);
        let lift = scale(lift_dir, CLEAVE_LIFT * (0.35 + 0.65 * up[1].abs()));
        let spin = scale(cross(up, slide), CLEAVE_TIP);
        let mut plane = CleavePlane { eye, up, e1, e2, theta, ct, st, reach, at: self.cleave_clock, lift, slide, spin, boxes: [[0.0; 4]; CLEAVE_TARGETS], nbox: 0 };
        // What the stroke was drawn across, through and through, and where on the sheet that is.
        #[cfg(test)]
        let ts = std::time::Instant::now();
        let (struck, boxes) = self.cleave_targets(&plane, tier);
        #[cfg(test)]
        let target_ms = ts.elapsed().as_secs_f32() * 1e3;
        plane.nbox = boxes.len() as u8;
        plane.boxes[..boxes.len()].copy_from_slice(&boxes);
        if self.cleaves.len() >= 8 {
            self.cleaves.remove(0);
        }
        self.cleaves.push(plane);
        self.cleave_fine_boxes = 0;
        self.cleft_cells = 0;

        // 1. Moving bodies the sheet crosses under the stroke, as near as the ground is cut, are sliced along it.
        let near = CleavePlane { reach: reach.min(CLEAVE_GROUND), ..plane };
        let crossed: Vec<u32> = self
            .list
            .iter()
            .filter(|b| b.count > 0 && !self.held(b.id) && !b.live.as_ref().is_some_and(|l| l.figure || l.ghost))
            .map(|b| (b, self.origin.told(b.pos)))
            .filter(|(b, at)| dot(n, sub(*at, eye)).abs() <= b.radius + KERF && near.in_wedge(*at, b.radius))
            .map(|(b, _)| b.id)
            .collect();
        if let Some(cut) = self.cutting.as_mut() {
            cut.extend_from_slice(&crossed);
        }
        for &id in &crossed {
            self.carve_plane(id, eye, n, KERF * 2.0);
        }

        // 2. The world's kerf, in sector order, so that what each cell is made of is asked of few sectors at a time.
        #[cfg(test)]
        let (t0, fills0) = (std::time::Instant::now(), self.ground.fills);
        // The ground under the stroke near the eye is cut where the sheet meets it; of all else, only what the stroke
        // was drawn across.
        let kerf = self.kerf_cells(&near);
        #[cfg(test)]
        let t1 = std::time::Instant::now();
        let mut cut: Vec<([i32; 3], Kind)> = struck;
        for c in kerf {
            let kind = self.ground.kind(c[0], c[1], c[2]);
            if kind != 0 && material(kind) != WATER && groundish(c, kind) {
                cut.push((c, kind));
            }
        }
        if !cut.is_empty() {
            let chunks = (cut.len() / 16).clamp(1, 8);
            let per = cut.len().div_ceil(chunks);
            for chunk in cut.chunks(per) {
                // Cells of the world, summed in an `f64`: in San Francisco an `f32` sum of a few thousand of them is
                // out by tens of cells.
                let mut sum = [0.0f64; 3];
                for (c, _) in chunk {
                    (0..3).for_each(|a| sum[a] += c[a] as f64 + 0.5);
                }
                let p = sum.map(|v| (v / chunk.len() as f64) as f32);
                self.record(DUST, &[p[0].to_bits(), p[1].to_bits(), p[2].to_bits(), chunk[0].1 as u32, chunk.len() as u32]);
            }
            let mut runs: Vec<Run> = Vec::new();
            cut.sort_unstable_by_key(|(c, _)| (c[1], c[2], c[0]));
            for (c, _) in &cut {
                match runs.last_mut() {
                    Some(r) if r.y == c[1] && r.z == c[2] && r.x1 == c[0] => r.x1 += 1,
                    _ => runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }),
                }
            }
            self.change(runs);

            // 3. The cut's cells in tiles a fine box across, each with the blocks just over the kerf there (the
            // nearest the eye first): what the flood starts from, and where a fine box may be asked.
            let side = if tier == 0 { CLEAVE_PHONE_SIDE.min(SETTLE[0]) } else { SETTLE[0] } as i32;
            let tile = side - 32;
            let mut tiles: Vec<([i32; 2], [i32; 3], [i32; 3], Vec<[i32; 3]>)> = Vec::new();
            let mut seeded: Map<[i32; 3], ()> = Map::default();
            for (c, _) in &cut {
                let key = [c[0].div_euclid(tile), c[2].div_euclid(tile)];
                let t = match tiles.iter().position(|t| t.0 == key) {
                    Some(t) => t,
                    None => {
                        tiles.push((key, *c, [c[0] + 1, c[1] + 1, c[2] + 1], Vec::new()));
                        tiles.len() - 1
                    }
                };
                for a in 0..3 {
                    tiles[t].1[a] = tiles[t].1[a].min(c[a]);
                    tiles[t].2[a] = tiles[t].2[a].max(c[a] + 1);
                }
                let mid = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                for d in [2.5f32, 5.0] {
                    let q = add(mid, scale(up, d));
                    let b = [(q[0].floor() as i32) >> 2, (q[1].floor() as i32) >> 2, (q[2].floor() as i32) >> 2];
                    if plane.side(block_mid(b)) > 0.0 && seeded.insert(b, ()).is_none() {
                        tiles[t].3.push(b);
                    }
                }
            }
            let near = |t: &([i32; 2], [i32; 3], [i32; 3], Vec<[i32; 3]>)| {
                let m = [(t.1[0] + t.2[0]) as f32 * 0.5 - eye[0], (t.1[2] + t.2[2]) as f32 * 0.5 - eye[2]];
                m[0] * m[0] + m[1] * m[1]
            };
            tiles.sort_by(|a, b| near(a).total_cmp(&near(b)).then(a.0.cmp(&b.0)));

            // 4. What stands over the cut on nothing: gathered and let go, or brought down as a skyscraper.
            let seeds: Vec<[i32; 3]> = tiles.iter().flat_map(|t| t.3.iter().copied()).collect();
            #[cfg(test)]
            let t2 = std::time::Instant::now();
            let (marks, found) = self.cleave_flood(&seeds, tier);
            #[cfg(test)]
            let (t3, flooded, pieces) = (std::time::Instant::now(), marks.len(), found.len());
            let planes = self.cleaves.clone();
            let this = planes.len() - 1;
            for piece in found {
                self.cleft_cells += piece.blocks.len() * support::BLOCK.pow(3);
                if piece.tall {
                    self.cleave_tall(&plane, piece.lo, piece.hi);
                } else {
                    self.lifting.push(lifting(piece, &marks, planes.clone(), this));
                }
            }
            self.lift_step(LIFT_SECTORS[tier][0], LIFT_CELLS[tier][0]);
            #[cfg(test)]
            let t4 = std::time::Instant::now();

            // 5. Where what stands over the cut is still held (or nothing stands over it), a fine box asks what the cut
            // left unheld: the nearest few now, the rest one a call.
            let held: Vec<([i32; 3], [usize; 3])> = tiles
                .iter()
                .filter(|t| t.3.iter().any(|b| marks.get(b) == Some(&0)))
                .map(|(_, tlo, thi, _)| {
                    let mid = [(tlo[0] + thi[0]) / 2, (tlo[2] + thi[2]) / 2];
                    ([mid[0] - side / 2, tlo[1] - 48, mid[1] - side / 2], [side as usize, SETTLE[1], side as usize])
                })
                .collect();
            for (k, (low, size)) in held.into_iter().enumerate() {
                if k < CLEAVE_NOW[tier] {
                    self.cleave_fine_boxes += 1;
                    self.cleave_box(low, size, plane.at);
                } else if self.cleave_boxes.len() < 16 {
                    self.cleave_boxes.push((low, size, plane.at));
                }
            }
            #[cfg(test)]
            if std::env::var("TIMES").is_ok() {
                let ms = |a: std::time::Instant, b: std::time::Instant| (b - a).as_secs_f32() * 1e3;
                eprintln!(
                    "    cleave: targets {target_ms:.0} ms, kerf {:.0} ms ({} cells), kinds {:.0} ms, flood {:.0} ms ({flooded} blocks, {pieces} pieces), first gather {:.0} ms, {} fine boxes {:.0} ms ({} queued); {} sectors made or kept again",
                    ms(t0, t1), cut.len(), ms(t1, t2), ms(t2, t3), ms(t3, t4), self.cleave_fine_boxes, t4.elapsed().as_secs_f32() * 1e3, self.cleave_boxes.len(), self.ground.fills - fills0
                );
            }
        }

        // 6. Every piece over the sheet that this cut made is lifted off it and held, every one by the same amount.
        self.hang_above(&plane, first, &crossed, None)
    }

    /// What a Cleave's stroke was drawn across, and its slice of each through and through: the cells to cut, and the
    /// box round each slice on the sheet (`CleavePlane::boxes`).
    ///
    /// Rays are cast from the eye along the sheet across the stroke, out to the cut's reach, as the eye saw it: the
    /// first thing each meets is something the stroke passed over (the ground, or what stands behind what it struck,
    /// it did not). From there the sheet is followed through that thing, cell by cell within `KERF` of it, wherever it
    /// goes: past the reach (to `CLEAVE_REACH`), past the stroke's ends, all of it, but not into the ground, nor across the wall it shares with
    /// another of the Bay's buildings. A thing is cut if the stroke crossed `CLEAVE_SHARE` of it as the eye sees it,
    /// or its middle third lay over it; one only touched by the stroke's end is left whole.
    pub(super) fn cleave_targets(&mut self, p: &CleavePlane, tier: usize) -> (Vec<([i32; 3], Kind)>, Vec<[f32; 4]>) {
        let half = p.theta * 0.5;
        let mid = add(scale(p.e1, half.cos()), scale(p.e2, half.sin()));
        let across = sub(scale(p.e2, half.cos()), scale(p.e1, half.sin()));
        // How far round from the stroke's middle a point is, as the eye sees it on the sheet.
        let angle = |c: [i32; 3]| {
            let v = sub([c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5], p.eye);
            dot(v, across).atan2(dot(v, mid))
        };
        let rays = ((p.theta / 0.003).ceil() as usize).clamp(24, 720);
        let step = p.theta / rays as f32;
        let ids = crate::bay::on() || cfg!(test);

        // 1. The first thing each ray meets, and which rays met it. A sector that may hold nothing is crossed at once.
        let mut maybe: Map<[i32; 3], bool> = Map::default();
        let mut hits: Vec<([i32; 3], Kind, f32)> = Vec::with_capacity(rays);
        for k in 0..rays {
            let a = step * (k as f32 + 0.5);
            let d = add(scale(p.e1, a.cos()), scale(p.e2, a.sin()));
            let mut t = 0.5f32;
            while t < p.reach {
                let q = add(p.eye, scale(d, t));
                let c = q.map(|v| v.floor() as i32);
                let key = c.map(|v| v >> 6);
                let holds = *maybe.entry(key).or_insert_with(|| match self.ground.sectors.get(&key) {
                    Some(&slot) => !matches!(self.ground.slots[slot as usize], Sector::Air),
                    None => self.ground.sector_edits.contains_key(&key) || key[1] <= city::span(key[0], key[2], 0).1,
                });
                if !holds {
                    // (on to where the ray leaves the sector)
                    let mut out = f32::INFINITY;
                    for i in 0..3 {
                        if d[i].abs() > 1e-6 {
                            let wall = if d[i] > 0.0 { ((key[i] + 1) << 6) as f32 } else { (key[i] << 6) as f32 };
                            out = out.min((wall - q[i]) / d[i]);
                        }
                    }
                    t += out.max(0.0) + 0.01;
                    continue;
                }
                if self.ground.solid(c[0], c[1], c[2]) {
                    let kind = self.ground.kind(c[0], c[1], c[2]);
                    if kind != 0 && material(kind) != WATER && !groundish(c, kind) {
                        hits.push((c, kind, a - half));
                    }
                    if kind != 0 {
                        break;
                    }
                }
                t += 0.5;
            }
        }

        #[cfg(test)]
        let (rays_ms, n_hits, t_rays, fills0) = (0.0f32, hits.len(), std::time::Instant::now(), self.ground.fills);
        // 2. Each thing met, followed along the sheet from where it was met: its cells in the kerf, joined face to face.
        struct Slice {
            from: usize,
            to: usize,
            lo: f32,
            hi: f32,
            hit_lo: f32,
            hit_hi: f32,
            middle: bool,
        }
        let mut owner: Map<[i32; 3], u32> = Map::default();
        let mut cells: Vec<([i32; 3], Kind)> = Vec::new();
        let mut slices: Vec<Slice> = Vec::new();
        let mut columns: Map<[i32; 2], Option<u64>> = Map::default();
        let mut building = |x: i32, z: i32| if ids { *columns.entry([x, z]).or_insert_with(|| building_of(x, z)) } else { None };
        let far = (CLEAVE_REACH + 64.0) * (CLEAVE_REACH + 64.0);
        let budget = CLEAVE_SLICE[tier];
        let mut used = 0usize;
        // (what the stroke's middle met first, so that it is followed whole: anything else is given up once it is
        // too wide for the stroke to have crossed `CLEAVE_SHARE` of it)
        hits.sort_by(|a, b| a.2.abs().total_cmp(&b.2.abs()));
        let widest = (p.theta + step) / CLEAVE_SHARE;
        const NOT: u32 = u32::MAX;
        for (seed, seed_kind, a) in hits {
            let middle = a.abs() <= p.theta / 6.0;
            if let Some(&o) = owner.get(&seed) {
                if o != NOT {
                    let s = &mut slices[o as usize];
                    (s.hit_lo, s.hit_hi, s.middle) = (s.hit_lo.min(a), s.hit_hi.max(a), s.middle || middle);
                }
                continue;
            }
            // (what was followed and given up counts toward the work, not toward what is cut)
            if cells.len() >= 2 * budget {
                continue;
            }
            let id = slices.len() as u32;
            let from = cells.len();
            let mut whose = building(seed[0], seed[2]);
            owner.insert(seed, id);
            cells.push((seed, seed_kind));
            let (mut lo, mut hi) = (angle(seed), angle(seed));
            let mut next = from;
            let mut whole = true;
            'flood: while next < cells.len() {
                let c = cells[next].0;
                next += 1;
                for o in [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] {
                    let n = [c[0] + o[0], c[1] + o[1], c[2] + o[2]];
                    if owner.contains_key(&n) {
                        continue;
                    }
                    let m = [n[0] as f32 + 0.5, n[1] as f32 + 0.5, n[2] as f32 + 0.5];
                    let v = sub(m, p.eye);
                    if p.side(m).abs() > KERF || dot(v, v) > far || !self.ground.solid(n[0], n[1], n[2]) {
                        continue;
                    }
                    let kind = self.ground.kind(n[0], n[1], n[2]);
                    if kind == 0 || material(kind) == WATER || groundish(n, kind) {
                        owner.insert(n, NOT);
                        continue;
                    }
                    // (the next building's cells are left for its own flood)
                    if !same_building(&mut whose, building(n[0], n[2])) {
                        continue;
                    }
                    owner.insert(n, id);
                    cells.push((n, kind));
                    let an = angle(n);
                    (lo, hi) = (lo.min(an), hi.max(an));
                    if (!middle && hi - lo > widest) || used + (cells.len() - from) > budget {
                        whole = false;
                        break 'flood;
                    }
                }
            }
            if !whole {
                // (too wide for this stroke to have meant it, or too big for one cut: never cut part of a thing, which
                // would free nothing. Its cells stay known, so that the rays that meet them later are not followed
                // again.)
                #[cfg(test)]
                if middle {
                    self.cleave_too_big += 1;
                }
                slices.push(Slice { from, to: from, lo: 0.0, hi: std::f32::consts::TAU, hit_lo: a, hit_hi: a, middle: false });
                continue;
            }
            used += cells.len() - from;
            slices.push(Slice { from, to: cells.len(), lo, hi, hit_lo: a, hit_hi: a, middle });
        }

        // 3. What the stroke was drawn across: cut through, and boxed on the sheet.
        let mut struck: Vec<([i32; 3], Kind)> = Vec::new();
        let mut boxes: Vec<[f32; 4]> = Vec::new();
        for s in &slices {
            let span = s.hi - s.lo;
            let share = (s.hit_hi - s.hit_lo + step) / span.max(step);
            if !(s.middle || share >= CLEAVE_SHARE) {
                continue;
            }
            let mut b = [f32::INFINITY, f32::NEG_INFINITY, f32::INFINITY, f32::NEG_INFINITY];
            for &(c, kind) in &cells[s.from..s.to] {
                let v = sub([c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5], p.eye);
                let (x, y) = (dot(v, p.e1), dot(v, p.e2));
                b = [b[0].min(x), b[1].max(x), b[2].min(y), b[3].max(y)];
                struck.push((c, kind));
            }
            let pad = support::BLOCK as f32;
            let b = [b[0] - pad, b[1] + pad, b[2] - pad, b[3] + pad];
            if boxes.len() < CLEAVE_TARGETS {
                boxes.push(b);
            } else {
                let l = boxes.last_mut().unwrap();
                *l = [l[0].min(b[0]), l[1].max(b[1]), l[2].min(b[2]), l[3].max(b[3])];
            }
        }
        #[cfg(test)]
        if std::env::var("TIMES").is_ok() {
            let _ = rays_ms;
            eprintln!("    targets: {rays} rays, {n_hits} hits; floods {:.0} ms, {} sectors filled", t_rays.elapsed().as_secs_f32() * 1e3, self.ground.fills - fills0);
            for s in &slices {
                eprintln!("    slice: {} cells, seen over {:.3}..{:.3} rad, struck over {:.3}..{:.3}, middle {}", s.to - s.from, s.lo, s.hi, s.hit_lo, s.hit_hi, s.middle);
                let mut mats = [0usize; 16];
                let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
                for &(c, k) in &cells[s.from..s.to] {
                    mats[material(k) as usize] += 1;
                    for i in 0..3 { lo[i] = lo[i].min(c[i]); hi[i] = hi[i].max(c[i]); }
                }
                eprintln!("      materials {mats:?}, box {lo:?}..{hi:?}");
            }
        }
        (struck, boxes)
    }

    /// The cells in a Cleave's kerf (#254): every solid cell whose middle is within `KERF` of the sheet and in its
    /// wedge, in sector order. The sheet is walked sector by sector, only through those it crosses that may hold
    /// something: a sector over the roofs that no edit reached is neither made nor looked in. In each, every column
    /// along the sheet's steepest way is asked only of the few cells the kerf crosses in it, each once (a fan of
    /// samples from the eye asked a million and a half, most of them of the sky, on every cut).
    pub(super) fn kerf_cells(&mut self, p: &CleavePlane) -> Vec<[i32; 3]> {
        let s = SIDE as i32;
        // The wedge's box: the eye and points round its arc, with what the arc bulges past its chords.
        const ARC: usize = 32;
        let (mut lo, mut hi) = (p.eye, p.eye);
        for k in 0..=ARC {
            let a = p.theta * k as f32 / ARC as f32;
            let q = add(p.eye, scale(add(scale(p.e1, a.cos()), scale(p.e2, a.sin())), p.reach));
            for i in 0..3 {
                lo[i] = lo[i].min(q[i]);
                hi[i] = hi[i].max(q[i]);
            }
        }
        let bulge = p.reach * (1.0 - (p.theta / (2.0 * ARC as f32)).cos()) + KERF + 2.0;
        let slo = lo.map(|v| ((v - bulge).floor() as i32).div_euclid(s));
        let shi = hi.map(|v| ((v + bulge).floor() as i32).div_euclid(s));
        // Down the sheet's steepest way (`a`) a column crosses the kerf in a few cells; the other two ways are `u`, `v`.
        let a = if p.up[0].abs() >= p.up[1].abs() && p.up[0].abs() >= p.up[2].abs() { 0 } else if p.up[1].abs() >= p.up[2].abs() { 1 } else { 2 };
        let (u, v) = ((a + 1) % 3, (a + 2) % 3);
        let thick = KERF / p.up[a].abs();
        let half = 32.0 * (p.up[0].abs() + p.up[1].abs() + p.up[2].abs());
        let mut cells: Vec<[i32; 3]> = Vec::new();
        for sy in slo[1]..=shi[1] {
            for sz in slo[2]..=shi[2] {
                for sx in slo[0]..=shi[0] {
                    let key = [sx, sy, sz];
                    let mid = [(sx * s + 32) as f32, (sy * s + 32) as f32, (sz * s + 32) as f32];
                    if p.side(mid).abs() > half + KERF + 1.0 || !p.in_wedge(mid, 56.0) {
                        continue;
                    }
                    // Whether it may hold anything, asked without making it.
                    let all_solid = match self.ground.sectors.get(&key) {
                        Some(&slot) => match self.ground.slots[slot as usize] {
                            Sector::Air => continue,
                            Sector::Solid => true,
                            Sector::Bits(..) => false,
                        },
                        None => {
                            let (lowest, highest) = city::span(sx, sz, 0);
                            let edited = self.ground.sector_edits.contains_key(&key);
                            if !edited && sy > highest {
                                continue;
                            }
                            !edited && sy < lowest
                        }
                    };
                    let slot = if all_solid { usize::MAX } else { self.ground.slot(key) };
                    let bits = match slot {
                        usize::MAX => None,
                        slot => match &self.ground.slots[slot] {
                            Sector::Air => continue,
                            Sector::Solid => None,
                            Sector::Bits(bits, _, _) => Some(bits),
                        },
                    };
                    let base = [sx * s, sy * s, sz * s];
                    for cv in 0..s {
                        for cu in 0..s {
                            let (mu, mv) = ((base[u] + cu) as f32 + 0.5, (base[v] + cv) as f32 + 0.5);
                            let t0 = p.eye[a] - (p.up[u] * (mu - p.eye[u]) + p.up[v] * (mv - p.eye[v])) / p.up[a];
                            let from = ((t0 - thick - 0.5).ceil() as i32).max(base[a]);
                            let to = ((t0 + thick - 0.5).floor() as i32).min(base[a] + s - 1);
                            for ca in from..=to {
                                let mut c = [0; 3];
                                (c[a], c[u], c[v]) = (ca, base[u] + cu, base[v] + cv);
                                let m = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                                if p.side(m).abs() > KERF || !p.in_wedge(m, 0.0) {
                                    continue;
                                }
                                let solid = bits.is_none_or(|bits| {
                                    let i = at((c[0] & 63) as usize, (c[1] & 63) as usize, (c[2] & 63) as usize);
                                    bits[i >> 6] >> (i & 63) & 1 != 0
                                });
                                if solid {
                                    cells.push(c);
                                }
                            }
                        }
                    }
                }
            }
        }
        cells.sort_unstable_by_key(|c| ([c[1] >> 6, c[2] >> 6, c[0] >> 6], c[1], c[2], c[0]));
        cells
    }

    /// What a Cleave left standing on nothing (#254): from each block (`support::BLOCK` a side) just over its kerf, every
    /// block joined to it, breadth first, until one is the ground (a block all ground, or a sector all solid) or a block
    /// already found held. A cut is thinner than a block, so two blocks either side of a sheet where it was cut are not
    /// joined (`CleavePlane::parts`); and leaves join only leaves, wood and the ground (a crown that brushes a wall
    /// neither holds it up nor is held by it). No box bounds it, so whatever is wider or taller than a box is asked
    /// whole; but a piece of more than `LIFT_BLOCKS` blocks, or taller than `LIFT_TALL` over its cut, is let be as
    /// `tall` once found so (the skyscraper collapse's), and the flood stops after `FLOOD_BLOCKS` in all. Returns each
    /// block's mark (0 held, else one more than its piece's place in the list) and the pieces held by nothing.
    pub(super) fn cleave_flood(&mut self, seeds: &[[i32; 3]], tier: usize) -> (Map<[i32; 3], u32>, Vec<Flooded>) {
        let planes = self.cleaves.clone();
        let mut marks: Map<[i32; 3], u32> = Map::default();
        let mut found: Vec<Flooded> = Vec::new();
        let mut queue: std::collections::VecDeque<([i32; 3], Kind)> = std::collections::VecDeque::new();
        let mut spent = 0usize;
        // What stands over a cut through one building and leans on the next is not held by it, nor holds it up.
        let ids = crate::bay::on() || cfg!(test);
        let mut columns: Map<[i32; 2], Option<u64>> = Map::default();
        let mut building = |b: [i32; 3]| if ids { *columns.entry([b[0], b[2]]).or_insert_with(|| building_of(b[0] * 4 + 2, b[2] * 4 + 2)) } else { None };
        for &seed in seeds {
            if spent >= FLOOD_BLOCKS[tier] {
                break;
            }
            if marks.contains_key(&seed) {
                continue;
            }
            // A tall piece's flood stops early, so the rest of it is known by where it stands.
            let c = [seed[0] * 4, seed[1] * 4, seed[2] * 4];
            if let Some(t) = found.iter().position(|f| {
                f.tall && (f.lo[0] - 8..f.hi[0] + 8).contains(&c[0]) && (f.lo[2] - 8..f.hi[2] + 8).contains(&c[2]) && (f.lo[1] - 8..f.lo[1] + LIFT_TALL + 8).contains(&c[1])
            }) {
                marks.insert(seed, t as u32 + 1);
                continue;
            }
            let (k, count) = self.ground.block(seed);
            if count == 0 {
                continue;
            }
            let id = found.len() as u32 + 1;
            let lo = [seed[0] * 4, seed[1] * 4, seed[2] * 4];
            let mut piece = Flooded { blocks: Vec::new(), across: Vec::new(), lo, hi: lo.map(|v| v + 4), tall: false };
            let mut held = false;
            let mut whose = building(seed);
            marks.insert(seed, id);
            queue.clear();
            queue.push_back((seed, k));
            'flood: while let Some((b, kb)) = queue.pop_front() {
                piece.blocks.push(b);
                let mb = block_mid(b);
                for d in [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]] {
                    let nb = [b[0] + d[0], b[1] + d[1], b[2] + d[2]];
                    if let Some(&m) = marks.get(&nb) {
                        if m == 0 {
                            held = true;
                            break 'flood;
                        }
                        continue;
                    }
                    let (kn, cn) = self.ground.block(nb);
                    if kn == 0 {
                        continue;
                    }
                    let mn = block_mid(nb);
                    if let Some(p) = planes.iter().position(|p| p.side(mb).abs() < 6.0 && p.parts(mb, mn, 4.0)) {
                        if cn > 0 {
                            piece.across.push((nb, p as u8, planes[p].side(mb) > 0.0));
                        }
                        continue;
                    }
                    if cn == 0 {
                        held = true;
                        break 'flood;
                    }
                    if !joins(kb, kn) || !same_building(&mut whose, building(nb)) {
                        continue;
                    }
                    marks.insert(nb, id);
                    queue.push_back((nb, kn));
                    for a in 0..3 {
                        piece.lo[a] = piece.lo[a].min(nb[a] * 4);
                        piece.hi[a] = piece.hi[a].max(nb[a] * 4 + 4);
                    }
                }
                if piece.blocks.len() + queue.len() > LIFT_BLOCKS[tier] || piece.hi[1] - piece.lo[1] > LIFT_TALL {
                    piece.tall = true;
                    break;
                }
            }
            piece.blocks.extend(queue.drain(..).map(|(b, _)| b));
            spent += piece.blocks.len();
            if held {
                for b in &piece.blocks {
                    marks.insert(*b, 0);
                }
                continue;
            }
            found.push(piece);
        }
        (marks, found)
    }

    /// Gathers what cuts freed (`Lifting`) out of the world, `most` sectors at most, and lets go of what is gathered,
    /// about `cells` cells' worth of parts at most (at least one part): the first piece waiting, then the next. Each
    /// part leaves the world and is a body held in the air with what its cut lifted. Returns how many bodies were made.
    pub(super) fn lift_step(&mut self, mut most: usize, mut cells: usize) -> usize {
        let mut made = 0;
        while !self.lifting.is_empty() {
            let job = &mut self.lifting[0];
            if job.next < job.sectors.len() {
                if most == 0 {
                    break;
                }
                most -= 1;
                let (key, blocks) = std::mem::take(&mut job.sectors[job.next]);
                job.next += 1;
                self.ground.fill(key);
                let job = &mut self.lifting[0];
                let world = &self.ground.scratch.cells;
                for (b, near) in blocks {
                    let part = job.vor.nearest([b[0] * 4 + 2, b[1] * 4 + 2, b[2] * 4 + 2]);
                    let l = [(b[0] & 15) as usize * 4, (b[1] & 15) as usize * 4, (b[2] & 15) as usize * 4];
                    for dy in 0..4 {
                        for dz in 0..4 {
                            for dx in 0..4 {
                                let k = world[at(l[0] + dx, l[1] + dy, l[2] + dz)];
                                if k == 0 || material(k) == WATER {
                                    continue;
                                }
                                let c = [b[0] * 4 + dx as i32, b[1] * 4 + dy as i32, b[2] * 4 + dz as i32];
                                if let Some((p, over)) = near {
                                    let m = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                                    if (job.planes[p as usize].side(m) > 0.0) != over {
                                        continue;
                                    }
                                }
                                for a in 0..3 {
                                    job.low[a] = job.low[a].min(c[a]);
                                    job.high[a] = job.high[a].max(c[a] + 1);
                                }
                                job.cells += 1;
                                job.parts.entry(part).or_default().push((c, k));
                            }
                        }
                    }
                }
                continue;
            }
            // All of it gathered: a small piece, or one standing taller than twice its width, comes away whole.
            if !job.parts.is_empty() {
                let size = [0, 1, 2].map(|a| job.high[a] - job.low[a]);
                let mut keys: Vec<[i32; 3]> = job.parts.keys().copied().collect();
                keys.sort_unstable_by_key(|k| std::cmp::Reverse((k[1], k[2], k[0])));
                let mut parts: Vec<Vec<([i32; 3], Kind)>> = keys.iter().map(|k| job.parts.remove(k).unwrap()).collect();
                if job.cells < APART || size[1] >= 2 * size[0].max(size[2]) {
                    parts = vec![parts.concat()];
                }
                let plane = job.planes[job.plane];
                let (mut sum, mut n) = ([0.0f64; 3], 0usize);
                for &(c, _) in parts.iter().flatten() {
                    let m = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                    if plane.side(m) < 12.0 {
                        (sum, n) = ([sum[0] + m[0] as f64, sum[1] + m[1] as f64, sum[2] + m[2] as f64], n + 1);
                    }
                }
                job.pivot = (n > 0).then(|| sum.map(|v| (v / n as f64) as f32));
                job.ready = parts;
                job.edit_gen = self.ground.edit_gen;
            }
            if job.ready.is_empty() {
                self.lifting.remove(0);
                continue;
            }
            if cells == 0 {
                break;
            }
            // Let go of parts, the lowest first, as many as the call has room for.
            let mut batch: Vec<support::Loose> = Vec::new();
            while cells > 0 {
                let job = &mut self.lifting[0];
                let Some(mut part) = job.ready.pop() else { break };
                part.sort_unstable_by_key(|(c, _)| (c[1], c[2], c[0]));
                let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
                for &(c, _) in &part {
                    for a in 0..3 {
                        low[a] = low[a].min(c[a]);
                        high[a] = high[a].max(c[a] + 1);
                    }
                }
                // A cell that has left the world since it was gathered (another piece, a blast) is not taken twice.
                if self.ground.changed_since(job.edit_gen, low, high) {
                    part.retain(|(c, _)| self.ground.solid(c[0], c[1], c[2]));
                }
                let mut runs: Vec<Run> = Vec::new();
                for &(c, k) in &part {
                    match runs.last_mut() {
                        Some(r) if r.y == c[1] && r.z == c[2] && r.x1 == c[0] && r.kind == k => r.x1 += 1,
                        _ => runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: k }),
                    }
                }
                cells = cells.saturating_sub(part.len());
                if !runs.is_empty() {
                    batch.push(support::Loose { runs, cells: part.len(), low, high });
                }
            }
            let (low, high) = batch.iter().fold(([i32::MAX; 3], [i32::MIN; 3]), |(l, h), p| ([0, 1, 2].map(|a| l[a].min(p.low[a])), [0, 1, 2].map(|a| h[a].max(p.high[a]))));
            let first = self.next;
            let (plane, pivot) = (self.lifting[0].planes[self.lifting[0].plane], self.lifting[0].pivot);
            if !batch.is_empty() {
                self.wake_in_cells(low, high, 2);
                made += self.take_cleave(batch, Vec::new());
                self.hang_above(&plane, first, &[], pivot);
            }
        }
        made
    }

    /// A fine box a cut asked about (`cleave_wedge`): what is unheld in it comes loose, and what of that is over the
    /// cut (`at`, if it is still kept) is held in the air with what the cut lifted.
    pub(super) fn cleave_box(&mut self, low: [i32; 3], size: [usize; 3], at: f32) -> usize {
        let top = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        self.wake_in_cells(low, top, 2);
        let first = self.next;
        let mut region = self.ground.region(low, size);
        region.sectors(|x, y, z, region| region.leave_fittings([x, y, z]));
        let (pieces, dust) = support::release(&mut region, None);
        if self.tier == Tier::Phone {
            crate::support::trim_phone_scratch();
        }
        let made = self.take_cleave(pieces, dust);
        if let Some(plane) = self.cleaves.iter().rev().find(|p| p.at == at).copied() {
            self.hang_above(&plane, first, &[], None);
        }
        made
    }

    /// A piece a cut freed that is too tall to come away whole (`cleave_flood`): a skyscraper's coarse collapse
    /// (`TallFar`) is asked of a box round where it stands on the cut, with the cut's sheet, at once.
    pub(super) fn cleave_tall(&mut self, plane: &CleavePlane, lo: [i32; 3], hi: [i32; 3]) {
        let s = SIDE as i32;
        let (cx, cz) = ((lo[0] + hi[0]) / 2, (lo[2] + hi[2]) / 2);
        let low = [
            (cx - TALL_WIDE[0] as i32 / 2 + s / 2).div_euclid(s) * s,
            (lo[1] - s).div_euclid(s) * s,
            (cz - TALL_WIDE[2] as i32 / 2 + s / 2).div_euclid(s) * s,
        ];
        if self.scars.len() >= 48 {
            self.scars.remove(0);
        }
        self.scars.push(([cx, lo[1] + 8, cz], ((hi[0] - lo[0]).max(hi[2] - lo[2]) / 4 + 4).clamp(12, 160)));
        let foot = [lo[0] - 24, lo[2] - 24, hi[0] + 24, hi[2] + 24];
        // Another piece of the same tower (its flood stopped early, so it was found in parts) widens the footprint.
        if let Some(f) = self.tall_far.iter_mut().find(|f| f.low == low) {
            if let Some((_, have)) = &mut f.cleave {
                *have = [have[0].min(foot[0]), have[1].min(foot[1]), have[2].max(foot[2]), have[3].max(foot[3])];
            }
            return;
        }
        if self.tall_far.len() >= 8 {
            if let Some(ev) = self.tall_far.iter().position(|f| !f.cascade) {
                self.tall_far.remove(ev);
            } else {
                self.tall_far.remove(0);
            }
        }
        self.queue_tall_far(TallFar { low, wait: 0.0, blocks: None, next_col: 0, next_sy: 0, recheck: false, recheck_low: None, cascade: false, cleave: Some((*plane, foot)) });
    }

    /// Lifts off the cut and holds every body over `plane` that was made since `first` (and those of `crossed`), by
    /// the same amount, turning as one about `pivot` (or the middle of what of them lies on the cut). What comes loose
    /// after the cut is held for what is left of the cut's hold, at least a third of a second; whatever is held
    /// already is held as long, so that all of it is let go at once. Returns how many it held.
    pub(super) fn hang_above(&mut self, plane: &CleavePlane, first: u32, crossed: &[u32], pivot: Option<V>) -> usize {
        // (the sheet and the pivot are in the world's own cells, `Origin`: each body's place is told to them)
        let o = self.origin;
        let upper: Vec<usize> = (0..self.list.len())
            .filter(|&i| {
                let b = &self.list[i];
                (b.id >= first || crossed.contains(&b.id)) && b.live.is_none() && plane.side(o.told(b.pos)) > 0.0
            })
            .collect();
        if upper.is_empty() {
            return 0;
        }
        // What it turns about is counted as the bodies' places are: from the origin, not the world's first cell.
        let near_cut: Vec<V> = upper.iter().map(|&i| self.list[i].pos).filter(|&p| plane.side(o.told(p)) < 12.0).collect();
        let pool: Vec<V> = if near_cut.is_empty() { upper.iter().map(|&i| self.list[i].pos).collect() } else { near_cut };
        let pivot = pivot.map(|p| o.heard(p)).unwrap_or_else(|| scale(pool.iter().fold([0.0; 3], |s, p| add(s, *p)), 1.0 / pool.len() as f32));
        let age = self.cleave_clock - plane.at;
        let hold = if age <= 0.0 { 1.0 } else { (1.0 - age).max(0.35) };
        let due = 0.2 + hold;
        for (_, h) in &mut self.hangs {
            let left = h.snap_dur + h.hang_dur - h.elapsed;
            if left < due {
                h.hang_dur += due - left;
            }
        }
        for &i in &upper {
            // What sleeps with it or on it wakes before it is lifted from under it (sleep.rs, #370): it is out of the
            // list while it hangs (`take_held`), where no step would wake the rest of its island.
            self.lets_go(i);
            let b = &mut self.list[i];
            let r = sub(b.pos, pivot);
            let mut vel = add(scale(plane.slide, CLEAVE_SLIDE), cross(plane.spin, r));
            vel[1] += CLEAVE_HOP;
            b.rouse();
            (b.vel, b.spin) = ([0.0; 3], [0.0; 3]);
            let hang = CleaveHang { hang_dur: hold, ..CleaveHang::new(b.pos, plane.lift, vel, plane.spin) };
            let id = b.id;
            self.hangs.retain(|h| h.0 != id);
            self.hangs.push((id, hang));
        }
        upper.len()
    }

    /// How much a cut still has to do: pieces being gathered, and fine boxes waiting.
    pub fn cleave_waiting(&self) -> usize {
        self.lifting.len() + self.cleave_boxes.len()
    }

    /// What still needs the wall's clock (`hang_tick`): bodies held in the air or in orbit, and what a cut has yet to lift.
    pub fn hanging(&self) -> usize {
        self.hangs.len() + self.orbits.len() + self.cleave_waiting()
    }
}

/// What a flood from a cut found held by nothing (`Bodies::cleave_flood`): its blocks, the blocks across a kerf from
/// it (each with the sheet and the side the piece is on), the box of cells round it, and whether it is too big or too
/// tall to come away whole.
pub(super) struct Flooded {
    blocks: Vec<[i32; 3]>,
    across: Vec<([i32; 3], u8, bool)>,
    lo: [i32; 3],
    hi: [i32; 3],
    tall: bool,
}

/// The middle of a block (`support::BLOCK` cells a side) at block coordinates `b`.
#[inline]
pub(super) fn block_mid(b: [i32; 3]) -> V {
    [(b[0] * 4 + 2) as f32, (b[1] * 4 + 2) as f32, (b[2] * 4 + 2) as f32]
}

/// Whether two touching blocks of these kinds hold one another: leaves only to leaves, wood and the ground.
#[inline]
pub(super) fn joins(a: Kind, b: Kind) -> bool {
    let leafy = |k: Kind| material(k) == LEAVES;
    let carries_leaves = |k: Kind| leafy(k) || material(k) == WOOD || support::is_ground(k);
    !(leafy(a) && !carries_leaves(b) || leafy(b) && !carries_leaves(a))
}

/// A piece a flood found (`Flooded`), as it is to be gathered: its blocks by sector, each with the sheet whose kerf it
/// straddles (if any) and the side of it the piece is on; the blocks across a kerf from it, for their cells on its side.
pub(super) fn lifting(piece: Flooded, marks: &Map<[i32; 3], u32>, planes: Vec<CleavePlane>, plane: usize) -> Lifting {
    let id = marks.get(&piece.blocks[0]).copied().unwrap_or(u32::MAX);
    let mut by_sector: Map<[i32; 3], Vec<([i32; 3], Option<(u8, bool)>)>> = Map::default();
    for &b in &piece.blocks {
        let m = block_mid(b);
        let near = planes.iter().position(|p| p.straddles(m, 4.0)).map(|p| (p as u8, planes[p].side(m) > 0.0));
        by_sector.entry([b[0] >> 4, b[1] >> 4, b[2] >> 4]).or_default().push((b, near));
    }
    let mut across = piece.across;
    across.sort_unstable();
    across.dedup_by_key(|a| a.0);
    for (b, p, over) in across {
        if marks.get(&b) != Some(&id) {
            by_sector.entry([b[0] >> 4, b[1] >> 4, b[2] >> 4]).or_default().push((b, Some((p, over))));
        }
    }
    let mut sectors: Vec<([i32; 3], Vec<([i32; 3], Option<(u8, bool)>)>)> = by_sector.into_iter().collect();
    sectors.sort_unstable_by_key(|s| (s.0[1], s.0[2], s.0[0]));
    Lifting {
        planes,
        plane,
        sectors,
        next: 0,
        parts: Map::default(),
        vor: VoronoiGrid::new(LIFT_PART),
        cells: 0,
        low: [i32::MAX; 3],
        high: [i32::MIN; 3],
        ready: Vec::new(),
        edit_gen: 0,
        pivot: None,
    }
}

/// The turn nearest to `q` that keeps the world's axes on the body's, and whether `q` was within a few degrees of it.
pub(crate) fn squared(q: Q) -> (Q, bool) {
    // Where the body's axes point, each snapped to the nearest of the world's.
    let axes = [turn(q, [1.0, 0.0, 0.0]), turn(q, [0.0, 1.0, 0.0]), turn(q, [0.0, 0.0, 1.0])];
    let snap = |v: V| {
        let a = if v[0].abs() >= v[1].abs() && v[0].abs() >= v[2].abs() { 0 } else if v[1].abs() >= v[2].abs() { 1 } else { 2 };
        let mut s = [0.0f32; 3];
        s[a] = v[a].signum();
        (s, v[a].abs())
    };
    let (x, cx) = snap(axes[0]);
    let (y, cy) = snap(axes[1]);
    let z = cross(x, y);
    // Within about eight degrees on both, and the two snapped axes square to one another.
    if cx < 0.99 || cy < 0.99 || dot(z, z) < 0.5 {
        return (q, false);
    }
    // The quaternion of the matrix whose columns are x, y, z.
    let m = [[x[0], y[0], z[0]], [x[1], y[1], z[1]], [x[2], y[2], z[2]]];
    let trace = m[0][0] + m[1][1] + m[2][2];
    let out = if trace > 0.0 {
        let s = (trace + 1.0).sqrt() * 2.0;
        [(m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s, s / 4.0]
    } else if m[0][0] > m[1][1] && m[0][0] > m[2][2] {
        let s = (1.0 + m[0][0] - m[1][1] - m[2][2]).sqrt() * 2.0;
        [s / 4.0, (m[0][1] + m[1][0]) / s, (m[0][2] + m[2][0]) / s, (m[2][1] - m[1][2]) / s]
    } else if m[1][1] > m[2][2] {
        let s = (1.0 + m[1][1] - m[0][0] - m[2][2]).sqrt() * 2.0;
        [(m[0][1] + m[1][0]) / s, s / 4.0, (m[1][2] + m[2][1]) / s, (m[0][2] - m[2][0]) / s]
    } else {
        let s = (1.0 + m[2][2] - m[0][0] - m[1][1]).sqrt() * 2.0;
        [(m[0][2] + m[2][0]) / s, (m[1][2] + m[2][1]) / s, s / 4.0, (m[1][0] - m[0][1]) / s]
    };
    (out, true)
}

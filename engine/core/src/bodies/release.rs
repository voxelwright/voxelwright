use super::*;

enum ReleaseSource {
    Support(u32), // crush group, or zero for an ordinary support check
    Cleave,
}

impl Bodies {
    pub(crate) fn record(&mut self, tag: u32, words: &[u32]) {
        if tag == BROKE {
            super::stats::tally(|s| s.fractures = s.fractures.saturating_add(1));
        }
        self.out.push(tag);
        self.out.push(words.len() as u32);
        self.out.extend_from_slice(words);
    }

    /// Like `change`, for fire burn-out runs (`WOOD -> CHAR`, `GRASS -> EARTH`, or `-> 0`):
    /// burn-outs never turn air into solid support, so they must not mark `is_fill = true`
    /// and restart in-flight `Far` jobs via `refilled_near` (#2855).
    pub(crate) fn change_burnout(&mut self, runs: Vec<Run>) {
        let before = self.ground.edit_gen;
        self.change(runs);
        if self.ground.edit_gen != before
            && let Some(last) = self.ground.recent_mutations.back_mut()
            && last.0 == self.ground.edit_gen
        {
            last.1 = false;
        }
    }

    /// An edit of the solver's own: into its world, and told.
    pub(crate) fn change(&mut self, mut runs: Vec<Run>) {
        let skin = self.skin_of(&runs);
        runs.extend(skin);
        self.change_only(runs);
    }

    /// As `change`, of these cells and no more: no skin of a landmark goes with them (`skin`).
    pub(super) fn change_only(&mut self, mut runs: Vec<Run>) {
        if runs.is_empty() {
            return;
        }
        if !runs.is_sorted_by_key(|r| (r.y, r.z, r.x0)) {
            runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
        }
        if runs.capacity() > runs.len().saturating_add(256) {
            runs.shrink_to_fit();
        }
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for r in &runs {
            lo = [lo[0].min(r.x0), lo[1].min(r.y), lo[2].min(r.z)];
            hi = [hi[0].max(r.x1), hi[1].max(r.y.saturating_add(1)), hi[2].max(r.z.saturating_add(1))];
        }
        let mut words: Vec<u32> = Vec::with_capacity(6 + runs.len() * 5);
        words.extend(lo.iter().chain(hi.iter()).map(|&v| v as u32));
        for r in &runs {
            words.extend_from_slice(&[r.x0 as u32, r.x1 as u32, r.y as u32, r.z as u32, r.kind as u32]);
        }
        let emptied = runs.iter().any(|r| r.kind == 0);
        self.record(EDIT, &words);
        self.wake_in_cells(lo, hi, 2);
        self.stir(lo, hi);
        self.ground.push(Edit::Runs(runs), true, None);
        self.was_cut(lo, hi);
        if emptied && self.joints.active_count() > 0 {
            self.invalidate_joint_world_anchors();
        }
    }

    /// Compact 3D box-clearing/fill edit (`EDIT_BOXES = 15`, wire tag `5`): 64-500x smaller than 1-cell `Run`s.
    pub(crate) fn change_boxes(&mut self, boxes: Vec<BoxRun>) {
        self.record_boxes(boxes, EDIT_BOXES);
    }

    /// A wave stays within the sector-aligned tower footprint, but the last
    /// strips can extend far above it. Count the union in each sector layer
    /// and cut between layers so the solver and page replay identical edits.
    pub(super) fn change_tower_boxes(&mut self, low: [i32; 3], boxes: Vec<BoxRun>) {
        use crate::paged::MAX_EDIT_SECTORS;
        const NX: usize = TALL_WIDE[0] / SIDE;
        const NZ: usize = TALL_WIDE[2] / SIDE;
        const { assert!(NX < 16 && NX * NZ <= MAX_EDIT_SECTORS) };
        let s = SIDE as i32;
        let Some(top) = boxes.iter().map(|b| b.y1).max() else { return };
        let mut bottom = low[1];
        let mut used = 0;
        for y in (low[1]..top).step_by(SIDE) {
            let mut rows = [0u16; NZ];
            for b in &boxes {
                if b.y1 <= y || b.y0 >= y + s {
                    continue;
                }
                let x0 = (b.x0 - low[0]) / s;
                let x1 = (b.x1 - 1 - low[0]) / s;
                let mask = ((1u16 << (x1 - x0 + 1)) - 1) << x0;
                let z0 = ((b.z0 - low[2]) / s) as usize;
                let z1 = ((b.z1 - 1 - low[2]) / s) as usize;
                for row in &mut rows[z0..=z1] {
                    *row |= mask;
                }
            }
            let count = rows.iter().map(|row| row.count_ones() as usize).sum::<usize>();
            if used + count > MAX_EDIT_SECTORS {
                let mut part = Vec::with_capacity(boxes.len());
                for b in &boxes {
                    if b.y0 < y && b.y1 > bottom {
                        part.push(BoxRun { y0: b.y0.max(bottom), y1: b.y1.min(y), ..*b });
                    }
                }
                self.change_boxes(part);
                bottom = y;
                used = 0;
            }
            used += count;
        }
        let mut boxes = boxes;
        if bottom != low[1] {
            boxes.retain_mut(|b| {
                b.y0 = b.y0.max(bottom);
                b.y1 > bottom
            });
        }
        self.change_boxes(boxes);
    }

    pub(crate) fn record_boxes(&mut self, boxes: Vec<BoxRun>, tag: u32) {
        if boxes.is_empty() {
            return;
        }
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for b in &boxes {
            lo = [lo[0].min(b.x0), lo[1].min(b.y0), lo[2].min(b.z0)];
            hi = [hi[0].max(b.x1), hi[1].max(b.y1), hi[2].max(b.z1)];
        }
        let mut words: Vec<u32> = Vec::with_capacity(6 + boxes.len() * 7);
        words.extend(lo.iter().chain(hi.iter()).map(|&v| v as u32));
        for b in &boxes {
            words.extend_from_slice(&[b.x0 as u32, b.x1 as u32, b.y0 as u32, b.y1 as u32, b.z0 as u32, b.z1 as u32, b.kind as u32]);
        }
        let emptied = boxes.iter().any(|b| b.kind == 0);
        self.record(tag, &words);
        self.wake_in_cells(lo, hi, 2);
        self.stir(lo, hi);
        self.ground.push(Edit::Boxes(boxes), true, None);
        self.was_cut(lo, hi);
        if tag == DISPLAY_CUT {
            // Keep a solver serial for ordering, but never retire these
            // cells with a transient group on the page or in this solver.
            *self.ground.edit_roles.last_mut().unwrap() = EditRole::DisplayCut;
        }
        if emptied && self.joints.active_count() > 0 {
            self.invalidate_joint_world_anchors();
        }
    }

    pub(super) fn emit_born(&mut self, id: u32, count: usize, size: [usize; 3], com: V, born: [i32; 3], faces: Vec<u32>) {
        let had = self.list.iter_mut().find(|b| b.id == id);
        let (carved, timber) = had.map_or((false, Vec::new()), |b| (b.live.as_ref().is_some_and(|l| l.carved), b.still_timber()));
        let mut words = Vec::with_capacity(11 + faces.len());
        words.extend_from_slice(&[id, count as u32 | (carved as u32) << 31, size[0] as u32, size[1] as u32, size[2] as u32]);
        words.extend(com.iter().map(|v| v.to_bits()));
        words.extend(born.iter().map(|&v| v as u32));
        words.extend(faces);
        self.record(BORN, &words);
        // Told as born again it is drawn anew: that it is a tree is told anew too.
        self.tell_timber(id, &timber);
    }

    pub(super) fn born(&mut self, body: &Body) {
        let faces = support::faces_of(&body.cells, body.size);
        self.emit_born(body.id, body.count, body.size, body.com, body.born, faces);
    }

    /// Carves a world-space sphere out of a moving body, updating or splitting it in place.
    /// Returns the number of cells removed. (These four are asked from outside, in the world's cells.)
    pub fn carve_sphere(&mut self, body_id: u32, center: [f32; 3], radius: f32) -> usize {
        self.carve_sphere_at(body_id, self.origin.heard(center), radius)
    }

    /// The same, of a place counted as the bodies' are.
    pub(super) fn carve_sphere_at(&mut self, body_id: u32, center: V, radius: f32) -> usize {
        self.carve_body(body_id, |b, next| carve::carve_sphere(b, center, radius, next))
    }

    /// Carves a world-space sphere out of a moving body with material-resistance options.
    pub fn carve_sphere_with(&mut self, body_id: u32, center: [f32; 3], radius: f32, opts: carve::CarveOptions) -> usize {
        let center = self.origin.heard(center);
        self.carve_body(body_id, |b, next| carve::carve_sphere_with(b, center, radius, opts, next))
    }

    /// Carves a world-space capsule (swept blade or bullet tunnel) out of a moving body.
    /// Returns the number of cells removed.
    pub fn carve_capsule(&mut self, body_id: u32, a: [f32; 3], b: [f32; 3], radius: f32) -> usize {
        let (a, b) = (self.origin.heard(a), self.origin.heard(b));
        self.carve_body(body_id, |body, next| carve::carve_capsule(body, a, b, radius, next))
    }

    /// Slices a moving body along a world-space plane of given kerf thickness.
    /// Returns the number of cells removed.
    pub fn carve_plane(&mut self, body_id: u32, point: [f32; 3], normal: [f32; 3], thickness: f32) -> usize {
        let point = self.origin.heard(point);
        self.carve_body(body_id, |body, next| carve::carve_plane(body, point, normal, thickness, next))
    }

    /// Replays a durable cut (`SKIN_CUT_SPHERE = 1`, `SKIN_CUT_PLANE = 2`, `SKIN_CUT_CAPSULE = 3`) in the vehicle's
    /// original uncropped coarse grid frame (`orig_born`), without spawning duplicate debris chunks or dust (#1151).
    /// Updates the surviving body in place and emits its `BORN` + `SKIN_CLIP` records. Returns removed cell count.
    pub fn restore_cut(&mut self, body_id: u32, cut_kind: u32, orig_params: [f32; 8]) -> usize {
        if orig_params.iter().any(|v| !v.is_finite()) {
            return 0;
        }
        let Some(idx) = self.list.iter().position(|b| b.id == body_id) else {
            return 0;
        };
        if self.list[idx].live.as_ref().is_none_or(|l| !l.rides() || l.figure || l.ghost) {
            return 0;
        }
        let (old_born, orig_born, old_com, skin_parent) = {
            let b = &self.list[idx];
            let sp = if b.skin_parent != 0 { b.skin_parent } else { b.id };
            (b.born, b.orig_born, b.com, sp)
        };
        let pre_off = [
            old_born[0].wrapping_sub(orig_born[0]) as f32,
            old_born[1].wrapping_sub(orig_born[1]) as f32,
            old_born[2].wrapping_sub(orig_born[2]) as f32,
        ];
        // Translate saved `orig_born` local coordinates directly into the current local grid (zero world-space float round-trip).
        let to_cur_local = |p_orig: [f32; 3]| -> V {
            [p_orig[0] - pre_off[0], p_orig[1] - pre_off[1], p_orig[2] - pre_off[2]]
        };
        let mut next = self.next;
        let report = match cut_kind {
            SKIN_CUT_SPHERE => {
                let r = orig_params[3];
                if r.is_nan() || r <= 0.0 {
                    return 0;
                }
                let local = carve::LocalSphere { center: to_cur_local([orig_params[0], orig_params[1], orig_params[2]]), radius: r };
                carve::carve_sphere_local(&mut self.list[idx], local, carve::CarveOptions::HARD, &mut next)
            }
            SKIN_CUT_PLANE => {
                let half = orig_params[6];
                if half.is_nan() || half <= 0.0 {
                    return 0;
                }
                let local = carve::LocalPlane {
                    point: to_cur_local([orig_params[0], orig_params[1], orig_params[2]]),
                    normal: [orig_params[3], orig_params[4], orig_params[5]],
                    half_thickness: half,
                };
                carve::carve_plane_local(&mut self.list[idx], local, &mut next)
            }
            SKIN_CUT_CAPSULE => {
                let r = orig_params[6];
                if r.is_nan() || r <= 0.0 {
                    return 0;
                }
                let local = carve::LocalCapsule {
                    a: to_cur_local([orig_params[0], orig_params[1], orig_params[2]]),
                    b: to_cur_local([orig_params[3], orig_params[4], orig_params[5]]),
                    radius: r,
                };
                carve::carve_capsule_local(&mut self.list[idx], local, carve::CarveOptions::HARD, &mut next)
            }
            _ => return 0,
        };
        if report.destroyed {
            let body = self.take_out(idx, false);
            self.detach_removed_body(body.id);
            self.broadphase_stale = true;
            self.record(BROKE, &[body.id]);
            return report.removed;
        }
        if report.removed == 0 {
            return 0;
        }
        self.broadphase_stale = true;
        self.list[idx].rouse();
        if let Some(live) = self.list[idx].live.as_mut() {
            live.carved = true;
        }
        self.keep_joints_on(idx, old_born, old_com);
        let (id, count, size, com, born, faces, skin_words) = {
            let b = &self.list[idx];
            let sw = build_skin_clip_words(b, skin_parent, cut_kind, orig_params);
            (b.id, b.count, b.size, b.com, b.born, carve::rebuild_faces(b), sw)
        };
        self.emit_born(id, count, size, com, born, faces);
        if let Some(words) = skin_words {
            self.record(SKIN_CLIP, &words);
        }
        report.removed
    }

    pub(super) fn carve_body(&mut self, body_id: u32, f: impl FnOnce(&mut Body, &mut u32) -> carve::CarveReport) -> usize {
        let Some(idx) = self.list.iter().position(|b| b.id == body_id) else {
            return 0;
        };
        // A person's own body (and whoever it stands for elsewhere) is not cut as cells are (#332).
        if self.list[idx].live.as_ref().is_some_and(|l| l.figure || l.ghost) || self.list[idx].spared() {
            return 0;
        }
        let (old_pos, old_rot, old_com, old_radius, old_born, orig_born, skin_parent) = {
            let b = &self.list[idx];
            let sp = if b.skin_parent != 0 {
                b.skin_parent
            } else if b.live.as_ref().is_some_and(|l| l.rides()) {
                b.id
            } else {
                0
            };
            (b.pos, b.rot, b.com, b.radius, b.born, b.orig_born, sp)
        };
        let is_skinned = skin_parent != 0;
        let pre_off = [
            old_born[0].wrapping_sub(orig_born[0]) as f32,
            old_born[1].wrapping_sub(orig_born[1]) as f32,
            old_born[2].wrapping_sub(orig_born[2]) as f32,
        ];
        let mut next = self.next;
        let report = f(&mut self.list[idx], &mut next);
        self.next = next;
        if report.removed == 0 {
            return 0;
        }
        let mut orig_params = report.cut_params;
        match report.cut_kind {
            SKIN_CUT_SPHERE | SKIN_CUT_PLANE => {
                orig_params[0] += pre_off[0];
                orig_params[1] += pre_off[1];
                orig_params[2] += pre_off[2];
            }
            SKIN_CUT_CAPSULE => {
                orig_params[0] += pre_off[0];
                orig_params[1] += pre_off[1];
                orig_params[2] += pre_off[2];
                orig_params[3] += pre_off[0];
                orig_params[4] += pre_off[1];
                orig_params[5] += pre_off[2];
            }
            _ => {}
        }
        self.broadphase_stale = true;
        // Its fire is in its old cells: it is taken, and given back to whichever piece each burning cell is now in.
        let burning = self.fire.take_body(body_id);
        let emit_dust_group = |bodies: &mut Bodies, cells: &[([usize; 3], Kind)]| {
            if cells.is_empty() {
                return;
            }
            let n = cells.len();
            let chunks = (n / 16).clamp(1, 8);
            let step = n.div_ceil(chunks);
            for chunk in cells.chunks(step) {
                let mut sum = [0.0f32; 3];
                for &(c, _) in chunk {
                    let local = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                    let world = add(old_pos, turn(old_rot, sub(local, old_com)));
                    sum = add(sum, world);
                }
                let p = scale(sum, 1.0 / chunk.len() as f32);
                let kind = chunk[0].1;
                let p = bodies.origin.words(p);
                bodies.record(DUST, &[p[0], p[1], p[2], kind as u32, chunk.len() as u32]);
            }
        };
        if is_skinned {
            // Keep MAT_GLASS dust chunks separate from steel/paint dust on vehicles so the page spawns sparkling glass shards (#584).
            let (glass_cells, other_cells): (Vec<_>, Vec<_>) =
                report.removed_cells.iter().copied().partition(|&(_, k)| material(k) == GLASS);
            emit_dust_group(self, &glass_cells);
            emit_dust_group(self, &other_cells);
        } else {
            emit_dust_group(self, &report.removed_cells);
        }
        let reach = old_radius.ceil() as i32 + 2;
        let center = self.origin.cell(old_pos);
        self.stir(center.map(|c| c - reach), center.map(|c| c + reach));

        if report.destroyed {
            let body = self.take_out(idx, false);
            self.detach_removed_body(body.id);
            if body.live.is_some() {
                // A living thing of which nothing is left is told as no more (`BROKE`, nothing born of it, as
                // `vanish` tells it): what the page's living and the world's records let it go on. Told as `GONE`,
                // its rider and its record stayed (#332).
                self.record(BROKE, &[body.id]);
            } else {
                let words = self.origin.placed(&body);
                self.record(GONE, &words);
            }
            return report.removed;
        }

        self.list[idx].rouse();
        if let Some(live) = self.list[idx].live.as_mut() {
            live.carved = true;
        }
        self.keep_joints_on(idx, old_born, old_com);
        // It lives on, cut: told as born again under its own id (the page draws it anew, and a car keeps its rider and
        // its look). It did not break: `BROKE` would tell the page it is no more (#332).
        let (id, count, size, com, born, faces, skin_words) = {
            let b = &self.list[idx];
            let sw = if is_skinned {
                build_skin_clip_words(b, skin_parent, report.cut_kind, orig_params)
            } else {
                None
            };
            (b.id, b.count, b.size, b.com, b.born, carve::rebuild_faces(b), sw)
        };
        self.emit_born(id, count, size, com, born, faces);
        if let Some(words) = skin_words {
            self.record(SKIN_CLIP, &words);
        }
        let mut placed: Vec<u32> = Vec::with_capacity(8 * (1 + report.split_bodies.len()));
        placed.extend(self.origin.placed(&self.list[idx]));
        let mut kept: Vec<(u32, [i32; 3], [usize; 3])> = vec![(id, born, size)];
        // What it split into is held to the same budgets as what a blast frees: a crumb is dust, and past the device's
        // body budget a piece is dust rather than one more body.
        // The biggest first: when the budget runs short it is the smallest that are dust. Nothing cut here (the body
        // itself, already told as born, or a piece of it) is let go to make room for another (#332).
        let (body_cap, small_cap) = (self.body_limit(), self.debris_small_limit());
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let focus = Some(self.origin.cell(self.list[idx].pos));
        let mut islands = report.split_bodies;
        islands.sort_by_key(|b| std::cmp::Reverse(b.count));
        for mut island in islands {
            let crumb = island.count < 4 || (island.count < SMALL && debris >= small_cap);
            if crumb || (self.list.len() >= body_cap && {
                let spared: Vec<u32> = kept.iter().map(|k| k.0).collect();
                match self.retire_oldest_debris_for(&spared, focus) {
                    sleep::RetireOutcome::Awake => {
                        debris = debris.saturating_sub(1);
                        false
                    }
                    sleep::RetireOutcome::Asleep => false,
                    sleep::RetireOutcome::None => true,
                }
            }) {
                let at = self.origin.words(island.pos);
                let k = island.cells.iter().copied().find(|&k| k != 0).unwrap_or(0);
                self.record(DUST, &[at[0], at[1], at[2], k as u32, island.count as u32]);
                continue;
            }
            let island_is_sbv = island.is_sbv_tracked();
            if island_is_sbv && self.active_sbv_count() >= self.active_sbv_limit {
                let spared: Vec<u32> = kept.iter().map(|k| k.0).collect();
                if !self.evict_one_sbv_fast(false, &spared) {
                    let at = self.origin.words(island.pos);
                    let k = island.cells.iter().copied().find(|&k| k != 0).unwrap_or(0);
                    self.record(DUST, &[at[0], at[1], at[2], k as u32, island.count as u32]);
                    continue;
                }
            }
            if is_skinned {
                island.passing = false;
                island.persist_sleep = true;
            }
            island.rouse();
            let faces = carve::rebuild_faces(&island);
            self.emit_born(island.id, island.count, island.size, island.com, island.born, faces);
            if is_skinned {
                if let Some(words) = build_skin_clip_words(&island, skin_parent, report.cut_kind, orig_params) {
                    self.record(SKIN_CLIP, &words);
                }
            }
            placed.extend(self.origin.placed(&island));
            kept.push((island.id, island.born, island.size));
            debris += 1;
            if island_is_sbv {
                self.push_sbv_body(island);
            } else {
                self.list.push(island);
            }
        }
        // Where each piece is, told with its birth: drawn otherwise at its first cell's place, unturned, until the next
        // step says where it is (#332).
        self.record(MOVES, &placed);
        if let Some(cut) = self.cutting.as_mut() {
            cut.extend(kept.iter().map(|k| k.0));
        }
        if let Some(cells) = burning {
            self.give_fire_back(old_born, cells, &kept);
        }
        report.removed
    }

    /// After a body's cells changed (carved, cropped, or charred and weighed again), its joints are kept on the cells
    /// they held: their anchors are counted from its new middle and corner, and those on cells now gone snap.
    /// `old_born` and `old_com` are its corner and middle before. One owner for carving and fire (#332).
    pub(super) fn keep_joints_on(&mut self, idx: usize, old_born: [i32; 3], old_com: V) {
        if self.joints.active_count() == 0 {
            return;
        }
        let body_id = self.list[idx].id;
        let (new_born, new_com) = (self.list[idx].born, self.list[idx].com);
        let born_delta = [new_born[0] - old_born[0], new_born[1] - old_born[1], new_born[2] - old_born[2]];
        let com_shift = [
            born_delta[0] as f32 + new_com[0] - old_com[0],
            born_delta[1] as f32 + new_com[1] - old_com[1],
            born_delta[2] as f32 + new_com[2] - old_com[2],
        ];
        let body_ref = &self.list[idx];
        let snapped = self.joints.invalidate_body_cells(body_id, |c| {
            let shifted = [
                c[0] as i32 - born_delta[0],
                c[1] as i32 - born_delta[1],
                c[2] as i32 - born_delta[2],
            ];
            body_ref.solid(shifted)
        });
        // Keep surviving joints anchored to the same physical voxels after tight cropping.
        if born_delta != [0, 0, 0] || dot(com_shift, com_shift) > 1e-10 {
            let mut active_ids: Vec<u32> = Vec::new();
            for j in self.joints.joints() {
                if !j.broken && (j.body_a == body_id || j.body_b == body_id) {
                    active_ids.push(j.id);
                }
            }
            for jid in active_ids {
                if let Some(j) = self.joints.get_mut(jid) {
                    if j.body_a == body_id {
                        j.local_a = sub(j.local_a, com_shift);
                        if let crate::joints::VoxelAnchorKind::BodyCell { body_id: bid, cell } = j.anchor_a.kind {
                            if bid == body_id {
                                j.anchor_a = crate::joints::VoxelAnchor::body_cell(
                                    bid,
                                    [
                                        (cell[0] as i32 - born_delta[0]).max(0) as usize,
                                        (cell[1] as i32 - born_delta[1]).max(0) as usize,
                                        (cell[2] as i32 - born_delta[2]).max(0) as usize,
                                    ],
                                );
                            }
                        }
                    }
                    if j.body_b == body_id {
                        j.local_b = sub(j.local_b, com_shift);
                        if let crate::joints::VoxelAnchorKind::BodyCell { body_id: bid, cell } = j.anchor_b.kind {
                            if bid == body_id {
                                j.anchor_b = crate::joints::VoxelAnchor::body_cell(
                                    bid,
                                    [
                                        (cell[0] as i32 - born_delta[0]).max(0) as usize,
                                        (cell[1] as i32 - born_delta[1]).max(0) as usize,
                                        (cell[2] as i32 - born_delta[2]).max(0) as usize,
                                    ],
                                );
                            }
                        }
                    }
                }
            }
        }
        self.wake_joint_bodies(&snapped);
    }

    /// Hands a carved body's fire (`cells`, in its grid before the carve, whose corner was `old_born`) to whichever of
    /// the pieces it left (`kept`: id, corner and size) now holds each burning cell; a cell carved away goes out.
    pub(super) fn give_fire_back(&mut self, old_born: [i32; 3], cells: Vec<([usize; 3], u8)>, kept: &[(u32, [i32; 3], [usize; 3])]) {
        let mut given: Vec<(u32, Vec<([usize; 3], u8)>)> = Vec::new();
        for (c, ticks) in cells {
            let at = [old_born[0] + c[0] as i32, old_born[1] + c[1] as i32, old_born[2] + c[2] as i32];
            for &(id, born, size) in kept {
                let local = [at[0] - born[0], at[1] - born[1], at[2] - born[2]];
                if (0..3).any(|a| local[a] < 0 || local[a] as usize >= size[a]) {
                    continue;
                }
                let Some(b) = self.list.iter().find(|b| b.id == id) else { continue };
                if !b.solid(local) {
                    continue;
                }
                let local = local.map(|v| v as usize);
                match given.iter_mut().find(|(gid, _)| *gid == id) {
                    Some((_, list)) => list.push((local, ticks)),
                    None => given.push((id, vec![(local, ticks)])),
                }
                break;
            }
        }
        for (id, cells) in given {
            self.fire.put_body(id, cells);
        }
    }

    /// What is no longer held round a point comes loose and is a body. `radius` is how big the blast there was:
    /// what it loosened is thrown from it, small pieces harder than big. Returns how many bodies were made.
    ///
    /// Runs synchronously for explicit `bodies_release` callers (`make/place.ts` stand checks and world edit checks).
    /// Blasts, secondary fuses, and impact crushes go through the time-sliced `release_box_below` path (#259).
    pub fn release(&mut self, at: [i32; 3], radius: i32) -> usize {
        let _cause = anomalies::scope_explicit();
        self.release_box_below_sync(
            at,
            radius,
            [SETTLE[0], SETTLE[1], SETTLE[0]],
            48.min(SETTLE[1] as i32 / 2),
            usize::MAX,
        )
    }

    /// The same, asked of a box `side` cells across (22 m tall, most of it above the point): a small change needs
    /// only a narrow box, which is quick.
    pub fn release_in(&mut self, at: [i32; 3], radius: i32, side: usize) -> usize {
        self.release_box(at, radius, [side, SETTLE[1], side], usize::MAX)
    }

    /// As `release`, asked in a box of a given size round the place. A thing that reaches the box's top is left alone,
    /// so a blast asks in one as tall as ever, however narrow. A landing's dent asks in a small one: it is asked eight
    /// times a second while a house comes down, and the asking is most of what the solver then does.
    pub(super) fn release_box(&mut self, at: [i32; 3], radius: i32, size: [usize; 3], max_bodies: usize) -> usize {
        self.release_box_below(at, radius, size, 48.min(size[1] as i32 / 2), max_bodies)
    }

    /// Synchronous support release used by `release()` (`bodies_release`).
    pub(super) fn release_box_below_sync(&mut self, at: [i32; 3], radius: i32, size: [usize; 3], below: i32, max_bodies: usize) -> usize {
        self.release_box_below_sync_tagged(at, radius, size, below, max_bodies, 0)
    }

    pub(super) fn release_box_below_sync_tagged(&mut self, at: [i32; 3], radius: i32, size: [usize; 3], below: i32, max_bodies: usize, crush_tag: u32) -> usize {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("support at once");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Support);
        // Phone tier: cap every support-analysis box by volume (<= 80*112*80 = 716_800 cells) so tall, narrow
        // tree boxes keep full height up to 36 m while mover SupportScratch never blows Wasm memory (#255, #930).
        let size = if self.tier == Tier::Phone {
            const PHONE_SYNC_MAX: usize = 80 * 112 * 80;
            let sy = size[1].min(360);
            if size[0] * sy * size[2] > PHONE_SYNC_MAX {
                let cap_xz = ((PHONE_SYNC_MAX / sy.max(1)) as f64).sqrt().floor() as usize;
                let s_xz = cap_xz.max(32);
                [size[0].min(s_xz), sy, size[2].min(s_xz)]
            } else {
                [size[0].min(80), sy, size[2].min(80)]
            }
        } else {
            size
        };
        let side = size[0];
        let low = [at[0] - side as i32 / 2, at[1] - below.min(size[1] as i32 / 2), at[2] - side as i32 / 2];
        self.release_from(low, size, (at, radius), max_bodies, crush_tag)
    }

    /// What nothing holds up in the box of `size` from `low` on comes loose: at once, or after what is still being asked in
    /// some of the same place.
    pub(super) fn release_within(&mut self, low: [i32; 3], size: [usize; 3], (at, radius): ([i32; 3], i32), max_bodies: usize, crush_tag: u32) {
        let waits = self.support_jobs.iter().any(|j| (0..3).all(|a| low[a] < j.low()[a] + j.size()[a] as i32 && j.low()[a] < low[a] + size[a] as i32));
        if !waits {
            self.release_from(low, size, (at, radius), max_bodies, crush_tag);
            return;
        }
        self.wake_in_cells(low, [0, 1, 2].map(|a| low[a] + size[a] as i32), 2);
        if self.support_jobs.len() >= self.support_job_limit() {
            self.finish_front_support_job();
        }
        let mut job = crate::support::SupportJob::new_deferred(low, size, Some((at, radius)), max_bodies, self.ground.edit_gen);
        job.set_phone(self.tier == Tier::Phone);
        job.set_crush_tag(crush_tag);
        self.queue_support(job);
    }

    /// Lets go, at once, of cells that are known to hang on nothing. Nothing else near them is asked about.
    pub(super) fn release_cells(&mut self, cells: &[[i32; 3]], max_bodies: usize) -> usize {
        if cells.is_empty() {
            return 0;
        }
        let (lo, hi) = breach::bounds(cells.iter().copied());
        // (With air all round them in their box: what is at the edge of one counts as held.)
        let (low, size) = (lo.map(|v| v - 1), [0, 1, 2].map(|a| (hi[a] - lo[a] + 3) as usize));
        let mut near = self.ground.region(low, size);
        near.sectors(|sx, sy, sz, region| region.leave_fittings([sx, sy, sz]));
        let mut region = Region::new(low, size);
        for c in cells {
            let [x, y, z] = [0, 1, 2].map(|a| (c[a] - low[a]) as usize);
            let i = region.at(x, y, z);
            region.cells[i] = near.cells[i];
        }
        self.wake_in_cells(low, hi.map(|v| v + 2), 2);
        let at = Some((lo, 0));
        let (pieces, dust) = support::release(&mut region, at);
        self.take_release(pieces, dust, at, max_bodies, ReleaseSource::Support(0))
    }

    /// What nothing holds up in the box of `size` from `low` on comes loose, at once.
    pub(super) fn release_from(&mut self, low: [i32; 3], size: [usize; 3], (at, radius): ([i32; 3], i32), max_bodies: usize, crush_tag: u32) -> usize {
        let hi = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        super::stats::tally(|t| t.sync_releases += 1);
        super::stats::tally(|t| t.sync_cells = t.sync_cells.saturating_add(super::stats::count(size[0] * size[1] * size[2])));
        if anomalies::enabled() {
            let cells = super::stats::count(size.iter().product());
            if cells > anomalies::LARGE_SOLVE_CELLS {
                anomalies::record(anomalies::EVENT_SOLVE_CELLS_LARGE, 0, 0, cells);
            }
        }
        self.wake_in_cells(low, hi, 2);
        #[cfg(test)]
        let t0 = std::time::Instant::now();
        #[cfg(test)]
        let mut sync_cold = 0usize;
        let mut region = {
            let mut region = Region::new(low, size);
            if size[0] > 0 && size[1] > 0 && size[2] > 0 {
                let s = SIDE as i32;
                let sbox = (
                    low.map(|v| v.div_euclid(s)),
                    [
                        (low[0] + size[0] as i32 - 1).div_euclid(s),
                        (low[1] + size[1] as i32 - 1).div_euclid(s),
                        (low[2] + size[2] as i32 - 1).div_euclid(s),
                    ],
                );
                let mut last_col: Option<(i32, i32, (i32, i32))> = None;
                region.sectors(|sx, sy, sz, region| {
                    let _c = self.ground.region_sector(sx, sy, sz, &mut last_col, sbox, false, false, region);
                    #[cfg(test)]
                    if _c { sync_cold += 1; }
                });
            }
            region
        };
        #[cfg(test)]
        let t1 = std::time::Instant::now();
        let (pieces, dust) = support::release(&mut region, Some((at, radius)));
        if self.tier == Tier::Phone {
            crate::support::trim_phone_scratch();
        }
        #[cfg(test)]
        let t2 = std::time::Instant::now();
        #[cfg(test)]
        if std::env::var("TIMES").is_ok() { eprintln!("    release in {size:?}: gathered in {:.0} ms, asked in {:.0} ms, {} pieces", (t1 - t0).as_secs_f32() * 1e3, (t2 - t1).as_secs_f32() * 1e3, pieces.len()) }
        let (pieces, dust) = self.keep_houses_round_shop(pieces, dust, low, size, Some((at, radius)), max_bodies, crush_tag);
        let made = self.take_release(pieces, dust, Some((at, radius)), max_bodies, ReleaseSource::Support(crush_tag));
        #[cfg(test)]
        {
            let gms = (t1 - t0).as_secs_f64() * 1e3;
            let sms = (t2 - t1).as_secs_f64() * 1e3;
            let tms = t2.elapsed().as_secs_f64() * 1e3;
            tests::SF_PROF.with(|p| {
                let mut p = p.borrow_mut();
                p.gather_ms += gms;
                p.gather_max_ms = p.gather_max_ms.max(gms);
                p.gather_cold_sectors += sync_cold;
                p.solve_ms += sms;
                p.solve_max_ms = p.solve_max_ms.max(sms);
                p.take_ms += tms;
                p.take_max_ms = p.take_max_ms.max(tms);
                p.jobs_done += 1;
            });
        }
        made
    }

    /// Drops `Ground::recent_mutations` entries older than every started `SupportJob` and streaming `Far`
    /// job and piece being followed (or up to `edit_gen` when none remain) so the bounded mutation log stays empty at rest (#259, #541).
    pub(super) fn prune_ground_mutations(&mut self) {
        let support_min = self
            .support_jobs
            .iter()
            .filter(|j| !j.is_unstarted())
            .map(|j| j.edits_gen_at().min(j.gather_fill_gen()))
            .min();
        let far_min = self
            .far
            .iter()
            .filter(|f| f.blocks.is_some() || f.found.is_some() || f.solved.is_some())
            .map(|f| match (&f.solved, &f.found) {
                (Some(solved), _) => solved.edits_gen_at,
                (_, Some(found)) if !f.display_only => found.asked_at.min(found.edits_gen_at),
                _ => f.edit_gen,
            })
            .min();
        let followed_min = self.followed.iter().filter_map(adrift::Followed::read_since).min();
        let min_gen = [support_min, far_min, followed_min].into_iter().flatten().min().unwrap_or(self.ground.edit_gen);
        self.ground.prune_mutations_before(min_gen);
    }

    /// Invalidates any `Far` job already in its post-`far_loose` `Found` gathering phase whose horizontal
    /// footprint overlaps newly loaded/regrown columns `[lo, hi)` so a mid-gather pack arrival cannot release
    /// an intact building (#541). Streaming `Far` jobs (`blocks.is_some()`) repair automatically via `recent_mutations`.
    pub(super) fn invalidate_far_found_columns(&mut self, lo: [i32; 2], hi: [i32; 2]) {
        for f in &mut self.far {
            if (f.found.is_some() || f.solved.is_some())
                && f.low[0] < hi[0]
                && f.low[0].saturating_add(WIDE[0] as i32) > lo[0]
                && f.low[2] < hi[1]
                && f.low[2].saturating_add(WIDE[2] as i32) > lo[1]
            {
                f.found = None;
                f.solved = None;
                f.blocks = None;
                f.next_sector = 0;
                f.repair_sectors.clear();
                f.repair_next = 0;
                f.repair_rounds = 0;
            }
        }
    }

    /// Advances a deferred `SupportJob`'s `Gather` phase by one budgeted slice, repairing any sectors
    /// overlapped by `is_fill` mutations (`Ground::recent_mutations`) before transitioning into `SeedPack`
    /// so multi-slice gathers never tear newly built/rested structures across sector seams (#259).
    pub(super) fn gather_support_job_slice(
        job: &mut support::SupportJob,
        ground: &mut Ground,
        cold_budget: usize,
        fast_budget: usize,
        finish_column: bool,
        avoid_evict: bool,
    ) -> (bool, bool, usize) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("support job: gather");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Support);
        let (sbox, closed) = (job.sector_box(), job.closed);
        let mut last_col: Option<(i32, i32, (i32, i32))> = None;
        let mut total_cold = 0usize;
        let mut did_cold = false;
        let (mut pass_done, cold_used, fast_used, pass_cold) = job.gather_pass(
            cold_budget,
            fast_budget,
            finish_column,
            ground.edit_gen,
            |sx, sy, sz, regather, region| {
                let c = ground.region_sector(sx, sy, sz, &mut last_col, sbox, avoid_evict, regather, region);
                if closed {
                    ground.close_walk_ins([sx, sy, sz], region);
                }
                if c {
                    total_cold += 1;
                }
                c
            },
        );
        did_cold |= pass_cold;
        if pass_done && job.can_start_repair() && ground.edit_gen != job.gather_fill_gen() {
            let mut repairs = Vec::new();
            ground.collect_fill_repair_sectors(job.gather_fill_gen(), job.low(), job.size(), &mut repairs);
            job.set_repair_sectors(repairs, ground.edit_gen);
            if job.has_repairs() {
                let rem_cold = cold_budget.saturating_sub(cold_used);
                let rem_fast = fast_budget.saturating_sub(fast_used);
                if rem_cold > 0 && rem_fast > 0 {
                    let (rep_done, _, _, rep_cold) = job.gather_pass(
                        rem_cold,
                        rem_fast,
                        false,
                        ground.edit_gen,
                        |sx, sy, sz, regather, region| {
                            let c = ground.region_sector(sx, sy, sz, &mut last_col, sbox, avoid_evict, regather, region);
                if closed {
                    ground.close_walk_ins([sx, sy, sz], region);
                }
                            if c {
                                total_cold += 1;
                            }
                            c
                        },
                    );
                    did_cold |= rep_cold;
                    pass_done = rep_done;
                } else {
                    pass_done = false;
                }
            }
        }
        if pass_done && job.is_gather_ready_to_finish() {
            job.finish_gather();
            (true, did_cold, total_cold)
        } else {
            (false, did_cold, total_cold)
        }
    }

    /// Pieces found loose in the box at `low` when the world stood at `edits_gen_at`, as they are now: what an edit
    /// emptied since is no longer theirs, and what changed kind is told as it is.
    /// `all` asks after every cell: not all that a `closed` job finds loose is there.
    pub(super) fn recheck_loose(&mut self, pieces: Vec<support::Loose>, dust: Vec<Run>, edits_gen_at: u64, low: [i32; 3], size: [usize; 3], all: bool) -> (Vec<support::Loose>, Vec<Run>) {
        if self.ground.edit_gen == edits_gen_at && !all {
            return (pieces, dust);
        }
        let (jlow, jhi) = (low, [0, 1, 2].map(|a| low[a] + size[a] as i32));
        let all_fills = all || edits_gen_at < self.ground.dropped_mutation_gen;
        let mut clear_boxes: Vec<([i32; 3], [i32; 3])> = Vec::new();
        let mut fill_boxes: Vec<([i32; 3], [i32; 3])> = Vec::new();
        if !all_fills {
            for &(mgen, is_fill, lo, hi) in &self.ground.recent_mutations {
                if mgen <= edits_gen_at {
                    continue;
                }
                if lo[0] >= jhi[0]
                    || hi[0] <= jlow[0]
                    || lo[1] >= jhi[1]
                    || hi[1] <= jlow[1]
                    || lo[2] >= jhi[2]
                    || hi[2] <= jlow[2]
                {
                    continue;
                }
                if is_fill {
                    fill_boxes.push((lo, hi));
                } else {
                    clear_boxes.push((lo, hi));
                }
            }
        }
        if !all_fills && clear_boxes.is_empty() && fill_boxes.is_empty() {
            (pieces, dust)
        } else {
            // Cells come a row at a time, and a tower is 260,000 of them against every edit since: the edits that
            // reach a row are found once for the row (#1924).
            let on_row = |boxes: &[([i32; 3], [i32; 3])], y: i32, z: i32, row: &mut Vec<(i32, i32)>| {
                row.clear();
                row.extend(boxes.iter().filter(|(lo, hi)| y >= lo[1] && y < hi[1] && z >= lo[2] && z < hi[2]).map(|(lo, hi)| (lo[0], hi[0])));
            };
            let in_any = |row: &[(i32, i32)], x: i32| row.iter().any(|&(x0, x1)| x >= x0 && x < x1);
            let (mut row, mut row_fills, mut row_clears) = (None, Vec::new(), Vec::new());
            support::revalidate_loose(pieces, dust, |x, y, z, k| {
                let key = [x >> 6, y >> 6, z >> 6];
                if let Some((kept, _)) = self.ground.kept.get(&key) {
                    return match kept {
                        Kept::Same(k0) => *k0,
                        Kept::Cells(cells) => cells[at_cell((x & 63) as usize, (y & 63) as usize, (z & 63) as usize)],
                    };
                }
                if row != Some((y, z)) {
                    row = Some((y, z));
                    on_row(&fill_boxes, y, z, &mut row_fills);
                    on_row(&clear_boxes, y, z, &mut row_clears);
                }
                if all_fills || in_any(&row_fills, x) {
                    return self.ground.kind(x, y, z);
                }
                if in_any(&row_clears, x) {
                    return if self.ground.solid(x, y, z) { k } else { 0 };
                }
                k
            })
        }
    }

    /// A shop's room is opened up in a house that the rule for what stands was never asked about, and most fail it: any
    /// hit near one, a hand's breadth of brick from an upstairs wall too, let go of the storeys over it (#2504). So what
    /// is loose of the houses round a shop, the one next door that leans on it too, is asked about once more, by a job of
    /// its own, as if the room were closed: it comes down when it would without a shop. What is the room's own, or
    /// rubble, is let go here.
    #[allow(clippy::too_many_arguments)]
    fn keep_houses_round_shop(
        &mut self,
        mut pieces: Vec<support::Loose>,
        mut dust: Vec<Run>,
        low: [i32; 3],
        size: [usize; 3],
        shove: Option<([i32; 3], i32)>,
        max_bodies: usize,
        crush_tag: u32,
    ) -> (Vec<support::Loose>, Vec<Run>) {
        if pieces.is_empty() && dust.is_empty() || !self.ground.overlaps_walk_in(low, [0, 1, 2].map(|a| low[a] + size[a] as i32)) {
            return (pieces, dust);
        }
        let found = pieces.len() + dust.len();
        pieces.retain(|p| !self.ground.of_house(&p.runs));
        dust.retain(|r| !self.ground.of_house(std::slice::from_ref(r)));
        if pieces.len() + dust.len() < found {
            self.ask_support(low, size, shove, max_bodies, crush_tag, true);
        }
        (pieces, dust)
    }

    /// Every support job is queued here.
    pub(super) fn queue_support(&mut self, job: support::SupportJob) {
        if anomalies::enabled() {
            let cells = super::stats::count(job.size().iter().product());
            if self.support_jobs.is_empty() {
                anomalies::record(anomalies::EVENT_SUPPORT_REOPENED, 0, 0, cells);
            }
            if cells > anomalies::LARGE_SOLVE_CELLS {
                anomalies::record(anomalies::EVENT_SOLVE_CELLS_LARGE, 0, 0, cells);
            }
        }
        self.support_jobs.push(job);
    }

    /// Widens an unstarted queued job whose box overlaps this one, if the union stays within the per-tier merged
    /// ceiling: an already-started job must finish and revalidate first. Whether one took it in.
    fn widen_queued_support(&mut self, low: [i32; 3], size: [usize; 3], shove: Option<([i32; 3], i32)>, max_bodies: usize, crush_tag: u32, closed: bool) -> bool {
        let asked_at = self.ground.edit_gen;
        let merged = if self.tier == Tier::Phone { [64, 96, 64] } else { crate::SETTLE_MERGED };
        let telling = anomalies::enabled();
        self.support_jobs.iter_mut().any(|j| {
            let before = if telling { j.size().iter().product::<usize>() } else { 0 };
            if !j.try_merge_unstarted(low, size, shove, max_bodies, asked_at, merged, crush_tag, closed) {
                return false;
            }
            if telling {
                let cells = j.size().iter().product::<usize>();
                if cells > before && super::stats::count(cells) > anomalies::LARGE_SOLVE_CELLS {
                    anomalies::record(anomalies::EVENT_SOLVE_CELLS_LARGE, 0, 0, super::stats::count(cells));
                }
            }
            true
        })
    }

    /// Queues a support job, or widens one that waits. `closed` as in `SupportJob`.
    fn ask_support(&mut self, low: [i32; 3], size: [usize; 3], shove: Option<([i32; 3], i32)>, max_bodies: usize, crush_tag: u32, closed: bool) {
        let asked_at = self.ground.edit_gen;
        if self.widen_queued_support(low, size, shove, max_bodies, crush_tag, closed) {
            return;
        }
        let mut job = support::SupportJob::new_deferred(low, size, shove, max_bodies, asked_at);
        job.set_phone(self.tier == Tier::Phone);
        job.set_crush_tag(crush_tag);
        job.closed = closed;
        self.queue_support(job);
    }

    /// Revalidates a completed [`support::SupportJob`] against live `Ground` mutations (including
    /// middle-inserted `after = Some(k)` edits, `world_regrow`/`forget_columns`, and `forget_all`,
    /// dropping cleared cells while preserving solid cells with their current live kind, #259, #332)
    /// and hands the pieces to `take()`. Returns how many cells came loose.
    pub(super) fn take_finished_support_job(&mut self, job: support::SupportJob) -> usize {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("support job: recheck");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Support);
        let (display_only, closed) = (job.display_only, job.closed);
        let shove = job.shove();
        let max_bodies = job.max_bodies();
        let edits_gen_at = job.edits_gen_at();
        let crush_tag = job.crush_tag();
        let jlow = job.low();
        let jsize = job.size();
        let (pieces, dust) = job.finish_pieces();
        if pieces.is_empty() && dust.is_empty() {
            self.prune_crush_groups();
            self.prune_ground_mutations();
            #[cfg(test)]
            tests::SF_PROF.with(|p| p.borrow_mut().jobs_done += 1);
            return 0;
        }
        #[cfg(test)]
        let t_rev = std::time::Instant::now();
        #[cfg(test)]
        let fills_before_rev = self.ground.fills;
        let (pieces, dust) = self.recheck_loose(pieces, dust, edits_gen_at, jlow, jsize, closed);
        let (pieces, dust) = if closed || display_only {
            (pieces, dust)
        } else {
            self.keep_houses_round_shop(pieces, dust, jlow, jsize, shove, max_bodies, crush_tag)
        };
        #[cfg(test)]
        let rev_ms = t_rev.elapsed().as_secs_f64() * 1e3;
        #[cfg(test)]
        let rev_fills = self.ground.fills.saturating_sub(fills_before_rev) as usize;
        #[cfg(test)]
        let t_take = std::time::Instant::now();
        let let_go = pieces.iter().map(|p| p.cells).sum::<usize>() + dust.iter().map(|r| (r.x1 - r.x0) as usize).sum::<usize>();
        if !pieces.is_empty() || !dust.is_empty() {
            if display_only {
                self.recover_display_cuts(&pieces, &dust);
            } else {
                self.take_release(pieces, dust, shove, max_bodies, ReleaseSource::Support(crush_tag));
                if closed {
                    // What of the shop hung on it was not asked about.
                    self.ask_support(jlow, jsize, None, max_bodies, crush_tag, false);
                }
            }
        }
        self.prune_crush_groups();
        self.prune_ground_mutations();
        #[cfg(test)]
        {
            let take_ms = t_take.elapsed().as_secs_f64() * 1e3;
            tests::SF_PROF.with(|p| {
                let mut p = p.borrow_mut();
                p.reval_ms += rev_ms;
                p.reval_max_ms = p.reval_max_ms.max(rev_ms);
                p.reval_fills += rev_fills;
                p.take_ms += take_ms;
                p.take_max_ms = p.take_max_ms.max(take_ms);
                p.jobs_done += 1;
            });
        }
        let_go
    }

    /// Finishes the front queued `SupportJob` synchronously when `support_jobs` reaches its hard cap so
    /// bursts of non-overlapping blasts never grow the queue without bound or drop releases (#259).
    pub(super) fn finish_front_support_job(&mut self) {
        if self.support_jobs.is_empty() {
            return;
        }
        #[cfg(test)]
        let tf = std::time::Instant::now();
        self.refresh_display_gather();
        let mut job = self.support_jobs.remove(0);
        let [nx, ny, nz] = job.size();
        super::stats::tally(|t| t.forced_jobs += 1);
        super::stats::tally(|t| t.forced_cells = t.forced_cells.saturating_add(super::stats::count(nx * ny * nz)));
        if anomalies::enabled() {
            anomalies::record(anomalies::EVENT_FORCED_FLUSH, 0, 0, super::stats::count(nx * ny * nz));
        }
        while job.needs_gather() {
            let (_, _, cold) = Self::gather_support_job_slice(&mut job, &mut self.ground, usize::MAX, usize::MAX, false, true);
            super::stats::tally(|t| t.cold_sectors += super::stats::count(cold));
        }
        while !job.step(usize::MAX / 2) {}
        self.take_finished_support_job(job);
        #[cfg(test)]
        tests::SF_PROF.with(|p| {
            let mut p = p.borrow_mut();
            p.forced_flushes += 1;
            p.forced_flush_ms += tf.elapsed().as_secs_f64() * 1e3;
        });
    }

    pub(super) fn support_job_size(&self, size: [usize; 3]) -> [usize; 3] {
        // Phone tier: keep total SupportJob volume <= 64*96*64 (393_216 cells, <= ~4 MB in-flight #255, #544),
        // shrinking horizontal width to preserve tall narrow tree heights up to 36 m (#930).
        if self.tier == Tier::Phone {
            const PHONE_JOB_MAX: usize = 64 * 96 * 64;
            let sy = size[1].min(360);
            if size[0] * sy * size[2] > PHONE_JOB_MAX {
                let cap_xz = ((PHONE_JOB_MAX / sy.max(1)) as f64).sqrt().floor() as usize;
                let s_xz = cap_xz.max(32);
                [size[0].min(s_xz), sy, size[2].min(s_xz)]
            } else {
                [size[0].min(64), sy, size[2].min(64)]
            }
        } else {
            size
        }
    }

    /// Like `release_box`, with an explicit downward margin (`below` cells under `at[1]`) so street-level vehicle
    /// impacts bias their scan window upward to catch tall severed tree trunks and canopies without leaving them floating.
    ///
    /// Enqueues a deferred time-sliced [`support::SupportJob`] so neither sector gathering (`Ground::region`) nor
    /// `support::release` stalls the mover on a single call (#259, #332). Overlapping unstarted boxes whose union fits
    /// within the per-tier merged ceiling coalesce into one job; a hard queue cap (`4` phone, `8` desktop/tablet)
    /// bounds worst-case burst depth by finishing the front job.
    pub(super) fn release_box_below(&mut self, at: [i32; 3], radius: i32, size: [usize; 3], below: i32, max_bodies: usize) -> usize {
        self.release_box_below_tagged(at, radius, size, below, max_bodies, 0)
    }

    pub(super) fn release_box_below_tagged(&mut self, at: [i32; 3], radius: i32, size: [usize; 3], below: i32, max_bodies: usize, crush_tag: u32) -> usize {
        #[cfg(test)]
        if tests::SYNC_RELEASE_FOR_BENCH.with(|c| c.get()) {
            return self.release_box_below_sync_tagged(at, radius, size, below, max_bodies, crush_tag);
        }
        let size = self.support_job_size(size);
        let side = size[0];
        let low = [at[0] - side as i32 / 2, at[1] - below.min(size[1] as i32 / 2), at[2] - side as i32 / 2];
        let hi = [low[0] + size[0] as i32, low[1] + size[1] as i32, low[2] + size[2] as i32];
        // Small impact boxes (`crush()` `[20,32,20]`, `[28,48,28]`) run synchronously ONLY when they do not overlap any
        // queued `SupportJob`: purely deterministic geometry (never gated on LRU `Ground::kept` cache state), and never
        // jumping ahead of a queued blast job (#259). A `[48,96,48]` one reaches a dozen sectors, which were built in
        // the step that struck (#1924): it waits its turn like a blast's, while the queue has room for a blast besides.
        let vol = size[0].saturating_mul(size[1]).saturating_mul(size[2]);
        let overlaps_queued = self.support_jobs.iter().any(|j| {
            let jl = j.low();
            let js = j.size();
            let jh = [jl[0] + js[0] as i32, jl[1] + js[1] as i32, jl[2] + js[2] as i32];
            low[0] < jh[0] && jl[0] < hi[0]
                && low[1] < jh[1] && jl[1] < hi[1]
                && low[2] < jh[2] && jl[2] < hi[2]
        });
        // On Desktop/Tablet Bay when the support queue is already idle, settle a stray `[48,96,48]`
        // falling-wall crush synchronously (~2 ms) instead of reopening `support_jobs` seconds after
        // a barrage finishes; while blasts are queued or on Phone, keep queueing it normally (#2855).
        let at_once = vol <= AT_ONCE_CELLS
            || (vol <= CRUSH_CELLS
                && (self.support_jobs.len() + 2 >= self.support_job_limit().min(5)
                    || (self.tier != Tier::Phone && crate::bay::on() && self.support_jobs.is_empty())));
        if at_once && !overlaps_queued {
            return self.release_box_below_sync_tagged(at, radius, size, below, max_bodies, crush_tag);
        }
        self.wake_in_cells(low, hi, 2);
        let edits_gen_at = self.ground.edit_gen;
        if self.widen_queued_support(low, size, Some((at, radius)), max_bodies, crush_tag, false) {
            return 0;
        }
        if self.support_jobs.len() >= self.support_job_limit() {
            self.finish_front_support_job();
        }
        let mut job = crate::support::SupportJob::new_deferred(
            low,
            size,
            Some((at, radius)),
            max_bodies,
            edits_gen_at,
        );
        job.set_phone(self.tier == Tier::Phone);
        job.set_crush_tag(crush_tag);
        self.queue_support(job);
        0
    }

    pub(super) fn prune_crush_groups(&mut self) {
        let jobs = &self.support_jobs;
        self.crush_groups.retain(|(tag, _, _)| jobs.iter().any(|j| j.crush_tag() == *tag));
    }

    /// Maximum active bodies allowed simultaneously (single owner: `BUDGET.maxBodies` via `world_budget`, #255).
    #[inline]
    pub(super) fn body_limit(&self) -> usize {
        self.max_bodies
    }

    /// Keeps what waits to be laid as rubble to `RUBBLE_WAITS` cells in each of its queues (#1924). What stops in the city is
    /// laid 1,024 or 2,048 cells to a 60 Hz slice, and a street of falling buildings brings cells far faster: 5.4 million
    /// waited, 119 MB and a minute and a half of laying, seen by nobody meanwhile. Past the cap the slabs that have waited
    /// longest, none of them begun, are given up as dust (the one being laid is finished), and of loose cells the highest,
    /// which would be laid last.
    pub(crate) fn bound_rubble(&mut self) {
        let most = RUBBLE_WAITS[(self.tier != Tier::Phone) as usize];
        let mut left: usize = self.pours.iter().map(settle::Pour::left).sum();
        while left > most && self.pours.len() > 1 {
            left -= self.pours.remove(1).map_or(0, |p| p.left());
        }
        for waits in [&mut self.spilt, &mut self.spilt_sbv] {
            if waits.len() > most {
                // (An eighth under the cap, so that it is not gone through again on every call.)
                let keep = most - most / 8;
                waits.select_nth_unstable_by_key(keep, |c| c.0[1]);
                waits.truncate(keep);
                waits.shrink_to(most);
            }
        }
    }

    /// Small-fragment budget before new small pieces (`< SMALL` cells) turn directly into dust.
    #[inline]
    pub(super) fn debris_small_limit(&self) -> usize {
        match self.tier {
            Tier::Phone => 32,
            Tier::Tablet => 72,
            Tier::Desktop => DEBRIS,
        }
    }

    /// Retires the oldest/furthest eligible loose debris body to dust so new blasts stay within `body_limit` on phones (#255, #477).
    #[cfg(test)]
    pub(super) fn retire_oldest_debris(&mut self) -> bool {
        self.retire_oldest_debris_for(&[], None) != sleep::RetireOutcome::None
    }

    /// Retires one eligible loose debris body to dust (never one of `spared`, `cutting`, living, persistent, held,
    /// jointed, burning, or supporting any protected/evicted-Bay body; sleeping loose debris is retired cleanly
    /// without waking unrelated lower bodies in its island such as a parked car, #477).
    pub(super) fn retire_oldest_debris_for(&mut self, spared: &[u32], focus: Option<[i32; 3]>) -> sleep::RetireOutcome {
        let Some((idx, was_asleep)) = self.pick_retire_debris(spared, focus) else {
            return sleep::RetireOutcome::None;
        };
        let old = if was_asleep {
            self.take_out_retired_sleeper(idx, true)
        } else {
            self.take_out(idx, true)
        };
        self.detach_removed_body(old.id);
        let words = self.origin.placed(&old);
        let at = self.origin.words(old.pos);
        self.record(DUST, &[at[0], at[1], at[2], old.stuff as u32, (old.count as u32).min(6)]);
        self.record(GONE, &words);
        self.broadphase_stale = true;
        if was_asleep {
            sleep::RetireOutcome::Asleep
        } else {
            sleep::RetireOutcome::Awake
        }
    }

    pub(super) const DISPLAY_SUPPORT: [usize; 3] = [20, 32, 20];

    pub(crate) fn support_job_limit(&self) -> usize {
        if self.tier == Tier::Phone { 4 } else { 8 }
    }

    /// A cold gather and its solve can land in different ticks. Rechecking
    /// only the loose cells misses a new connection through a neighbouring prop.
    pub(super) fn refresh_display_gather(&mut self) -> bool {
        let job = &mut self.support_jobs[0];
        if job.is_unstarted() || self.ground.edit_gen == job.gather_fill_gen() { return false; }
        let low = job.low();
        let size = job.size();
        if !self.ground.changed_since(job.gather_fill_gen(), low, [0, 1, 2].map(|a| low[a] + size[a] as i32)) { return false; }
        if !job.display_only && !self.ground.overlaps_display(low, size) { return false; }
        let mut fresh = support::SupportJob::new_deferred(low, size, job.shove(), job.max_bodies(), self.ground.edit_gen);
        fresh.set_phone(self.tier == Tier::Phone);
        fresh.set_crush_tag(job.crush_tag());
        fresh.display_only = job.display_only;
        fresh.closed = job.closed;
        *job = fresh;
        true
    }

    /// Worker messages are FIFO. No step interleaves the replay batches.
    /// Use the live gather budget, even if the old worker lost a whole burst.
    pub(super) fn resume_display_locals(&mut self) {
        while self.support_jobs.len() < self.support_job_limit() {
            let Some(check) = self.display_locals.pop_front() else { break };
            let mut job = support::SupportJob::new_deferred(
                check.low, check.size, Some(check.impact), 0, self.ground.edit_gen,
            );
            job.set_phone(self.tier == Tier::Phone);
            job.display_only = true;
            self.queue_support(job);
        }
    }

    // TallFar clears whole slabs as transient debris, without producing display cuts.
    pub(crate) fn display_support_pending(&self) -> bool {
        !self.display_locals.is_empty() || !self.support_jobs.is_empty() || !self.far.is_empty() || !self.followed.is_empty() || !self.display_passes.is_empty()
    }

    // The page only stores this token. Zero starts a fresh check. The
    // low two bits retire each pass separately and the rest count the
    // layers already checked in the original wide box. -1 retires both.
    const LOCAL_DONE: i32 = 1;
    const WIDE_DONE: i32 = 2;
    pub(crate) fn display_progress(&self, at: [i32; 3], radius: i32, previous: i32) -> i32 {
        let impact = (at, radius);
        let local = previous & Self::LOCAL_DONE == 0 && (
            self.display_locals.iter().any(|job| job.impact == impact)
            || self.support_jobs.iter().any(|job| {
                // Even a merged support box contains the original hit.
                let low = job.low();
                let size = job.size();
                (0..3).all(|a| at[a] >= low[a] && at[a].abs_diff(low[a]) < size[a] as u32)
            })
        );
        let wide = if radius < FAR_FROM || previous & Self::WIDE_DONE != 0 {
            None
        } else {
            self.far.iter().filter(|job| job.impacts.contains(&impact)).map(|job| job.from_y - job.low[1])
                .chain(self.display_passes.iter().filter(|job| job.impacts.contains(&impact)).map(|job| job.from_y - job.low[1]))
                .min()
        };
        match wide {
            Some(layers) => (layers.max(previous >> 2) << 2) | if local { 0 } else { Self::LOCAL_DONE },
            None if local => Self::WIDE_DONE,
            None => -1,
        }
    }

    /// Report saturation once, separately from a completed burst.
    pub(crate) fn display_status(&mut self) -> u32 {
        if std::mem::take(&mut self.display_overflow) { 2 } else { self.display_support_pending() as u32 }
    }

    /// Replay the one crater omitted from the edit batch. Use the live
    /// material scan while the original cells are still present, without
    /// impulses, fire or a second batch of rubble.
    #[cfg(test)]
    pub(crate) fn replay_display_blast(&mut self, at: [i32; 3], radius: i32) {
        self.resume_display_blast(at, radius, 0);
    }

    pub(crate) fn resume_display_blast(&mut self, at: [i32; 3], radius: i32, progress: i32) {
        let crater = Edit::Ball { centre: at, radius, kind: 0 };
        if self.ground.is_duplicate_blast(at, radius, reach(&crater)) {
            self.ground.push(crater, false, None);
            return;
        }
        let in_shop = radius == 1 && self.ground.walk_in_fitting(at);
        let mut hit_materials = 0u16;
        if in_shop {
            self.ground.blast_stream(at, radius, Some(self.ground.edits.len()), None, false,
                |_| {}, |_, kind, _| if !crate::kinds::rubble(kind) { hit_materials |= 1u16 << material(kind) });
        } else {
            self.ground.push(crater, false, None);
        }
        let tall = radius >= TALL_CHARGE && Self::tall_far_center(at).is_some();
        let size = if Self::fitting_chip(in_shop, hit_materials) {
            Self::DISPLAY_SUPPORT
        } else {
            self.support_job_size(self.blast_support_size(radius, tall))
        };
        let low = [at[0] - size[0] as i32 / 2, at[1] - 48.min(size[1] as i32 / 2), at[2] - size[2] as i32 / 2];
        // Even a small chip can be queued behind an overlapping job.
        // Decide support after replaying later props and already saved cuts.
        if progress & Self::LOCAL_DONE == 0 && self.ground.overlaps_display(low, size) {
            if self.display_locals.len() < DISPLAY_HIT_LIMIT {
                self.display_locals.push_back(DisplayLocal { low, size, impact: (at, radius) });
            } else {
                self.display_overflow = true;
            }
        }
        if progress & Self::WIDE_DONE == 0 && radius >= FAR_FROM && !tall {
            self.replay_display_far(at, radius, progress >> 2);
        }
    }

    pub(super) fn recover_display_cuts(&mut self, pieces: &[support::Loose], dust: &[Run]) {
        let (_, display) = self.release_cuts(pieces, dust);
        self.record_boxes(display, DISPLAY_CUT);
    }

    fn release_cuts(&self, pieces: &[support::Loose], dust: &[Run]) -> (Vec<Run>, Vec<BoxRun>) {
        let mut taken: Vec<Run> = Vec::new();
        let mut display = Vec::new();
        for r in dust.iter().chain(pieces.iter().flat_map(|p| p.runs.iter())) {
            // Only inspect potential stock, while we still know its original
            // material. Even one continuous row can cross an ordinary edit.
            if !display_glass(r.kind) {
                taken.push(Run { kind: 0, ..*r });
                continue;
            }
            let stock = |x| self.ground.walk_in_kind([x, r.y, r.z]) == Some(r.kind);
            let mut x0 = r.x0;
            while x0 < r.x1 {
                let keep = stock(x0);
                let mut x1 = x0 + 1;
                while x1 < r.x1 && stock(x1) == keep { x1 += 1; }
                if keep {
                    display.push(BoxRun { x0, x1, y0: r.y, y1: r.y + 1, z0: r.z, z1: r.z + 1, kind: 0 });
                } else {
                    taken.push(Run { x0, x1, kind: 0, ..*r });
                }
                x0 = x1;
            }
        }
        (taken, display)
    }

    /// Pieces that have come loose leave the world and are bodies; crumbs of them are dust. A blast throws them.
    pub(super) fn take(&mut self, pieces: Vec<support::Loose>, dust: Vec<Run>, thrown: Option<([i32; 3], i32)>, max_bodies: usize) -> usize {
        self.take_release(pieces, dust, thrown, max_bodies, ReleaseSource::Support(0))
    }

    pub(super) fn take_cleave(&mut self, pieces: Vec<support::Loose>, dust: Vec<Run>) -> usize {
        self.take_release(pieces, dust, None, usize::MAX, ReleaseSource::Cleave)
    }

    fn take_release(&mut self, pieces: Vec<support::Loose>, dust: Vec<Run>, thrown: Option<([i32; 3], i32)>, max_bodies: usize, source: ReleaseSource) -> usize {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("bodies from pieces");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Break);
        if let Some(p) = pieces.first() {
            self.aim(p.low);
        }
        let (taken, display, crush_tag) = match source {
            ReleaseSource::Support(tag) => {
                let (taken, display) = self.release_cuts(&pieces, &dust);
                (taken, display, tag)
            }
            // Cleave's kerf and lift have no replayable crater. Keep the
            // whole operation in the same transient history on phones.
            ReleaseSource::Cleave => {
                let runs = dust.iter().chain(pieces.iter().flat_map(|p| &p.runs));
                (runs.map(|r| Run { kind: 0, ..*r }).collect(), Vec::new(), 0)
            }
        };
        for r in &dust {
            let words = [(r.x0 as f32 + 0.5).to_bits(), (r.y as f32 + 0.5).to_bits(), (r.z as f32 + 0.5).to_bits(), r.kind as u32, (r.x1 - r.x0) as u32];
            self.record(DUST, &words);
        }
        self.change(taken);
        self.record_boxes(display, DISPLAY_CUT);
        // What nothing threw (a fire ate what held it, a wide box let it go) and is small comes down as rubble at
        // once, and is told as dust. As bodies, a burning street's crumbs were 500 new ones a second for as long as it
        // burnt (asked once a second, where the fire last ate), and the solver never caught up.
        let (trees, pieces) = self.timber_of(pieces);
        let quiet = thrown.is_none_or(|(_, radius)| radius == 0);
        let (crumbs, mut pieces): (Vec<support::Loose>, Vec<support::Loose>) = pieces.into_iter().partition(|p| quiet && p.cells < SMALL);
        if !crumbs.is_empty() {
            let mut loose: Vec<([i32; 3], Kind)> = Vec::new();
            for p in &crumbs {
                let words = [((p.low[0] + p.high[0]) as f32 * 0.5).to_bits(), ((p.low[1] + p.high[1]) as f32 * 0.5).to_bits(), ((p.low[2] + p.high[2]) as f32 * 0.5).to_bits(), p.runs[0].kind as u32, p.cells as u32];
                self.record(DUST, &words);
                loose.extend(p.runs.iter().flat_map(|r| (r.x0..r.x1).map(move |x| ([x, r.y, r.z], r.kind))));
            }
            loose.sort_unstable_by_key(|&(c, _)| (c[1], c[2], c[0]));
            self.heap(&loose);
        }
        let max_bodies = if crush_tag != 0
            && let Some((_, rem, _)) = self.crush_groups.iter().find(|(t, _, _)| *t == crush_tag)
        {
            max_bodies.min(*rem)
        } else {
            max_bodies
        };
        let body_cap = self.body_limit();
        let small_cap = self.debris_small_limit();
        // When loose pieces would exceed remaining body slots, prioritize the largest structural slabs so giant
        // collapsing sections always become rigid bodies while tiny splinters gracefully become dust.
        if self.list.len().saturating_add(trees.len() + pieces.len()) > body_cap || trees.len() + pieces.len() > max_bodies {
            pieces.sort_unstable_by_key(|p| std::cmp::Reverse(p.cells));
        }
        let mut made = 0;
        let mut debris = self.list.iter().filter(|b| b.live.is_none() && !b.asleep).count();
        let retire_on_cap = self.tier == Tier::Phone;
        let focus = thrown.map(|(at, _)| at).or_else(|| pieces.first().map(|p| p.low));
        // Every body made in this call (or in the same multi-job tree crush) is spared: past the cap, the largest
        // older debris is retired instead so a canopy job never retires the trunk its own crush spawned (#332, #930).
        let mut made_here: Vec<u32> = if crush_tag != 0
            && let Some((_, _, prior)) = self.crush_groups.iter().find(|(t, _, _)| *t == crush_tag)
        {
            prior.clone()
        } else {
            Vec::new()
        };
        for (p, timber) in trees.into_iter().chain(pieces.into_iter().map(|p| (p, Vec::new()))) {
            if made >= max_bodies || (timber.is_empty() && p.cells < SMALL && debris >= small_cap) {
                self.tell_timber(0, &timber);
                let mid = [((p.low[0] + p.high[0]) as f32 * 0.5).to_bits(), ((p.low[1] + p.high[1]) as f32 * 0.5).to_bits(), ((p.low[2] + p.high[2]) as f32 * 0.5).to_bits()];
                self.record(DUST, &[mid[0], mid[1], mid[2], p.runs[0].kind as u32, p.cells as u32]);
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
                        let mid = [((p.low[0] + p.high[0]) as f32 * 0.5).to_bits(), ((p.low[1] + p.high[1]) as f32 * 0.5).to_bits(), ((p.low[2] + p.high[2]) as f32 * 0.5).to_bits()];
                        self.record(DUST, &[mid[0], mid[1], mid[2], p.runs[0].kind as u32, p.cells as u32]);
                        self.tell_timber(0, &timber);
                        continue;
                    }
                }
            }
            made += 1;
            debris += 1;
            let size = [(p.high[0] - p.low[0]) as usize, (p.high[1] - p.low[1]) as usize, (p.high[2] - p.low[2]) as usize];
            let mut body = Body::new(self.next, support::grid_of(&p.runs, p.low, size), size, p.low).seat(self.origin);
            self.next += 1;
            if max_bodies != usize::MAX {
                body.limit_points(LUMP_POINTS);
                body.lump = true;
                body.passing = body.count < 40;
            } else if thrown.is_none() || self.list.len() > 80 {
                // Wide-box collapsing building chunks and crowded small/medium blast debris use bounded collision
                // hulls; keep large structural panels (`count >= BREAKS`) non-lump so collapsing houses still
                // collide, tip, and shatter into rubble instead of landing flat and re-baking mid-air.
                if body.count < BREAKS {
                    body.limit_points(if body.count < SMALL || self.list.len() > 80 { LUMP_POINTS } else { 64 });
                    if body.count < SMALL || self.list.len() > 80 {
                        body.lump = true;
                    }
                } else {
                    body.limit_points(64);
                }
            }
            if self.persist_debris {
                body.persist_sleep = body.qualifies_for_persist_sleep();
            }
            if let Some((at, radius)) = thrown {
                self.throw(&mut body, at, radius);
            }
            if !timber.is_empty() {
                body.fell_as(timber);
            }
            self.born(&body);
            self.tell_timber(body.id, &body.timber);
            made_here.push(body.id);
            if crush_tag != 0
                && let Some((_, rem, prior)) = self.crush_groups.iter_mut().find(|(t, _, _)| *t == crush_tag)
            {
                *rem = rem.saturating_sub(1);
                prior.push(body.id);
            }
            self.list.push(body);
            self.broadphase_stale = true;
        }
        made
    }
}

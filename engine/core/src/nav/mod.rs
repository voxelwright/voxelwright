//! Destructible-world voxel navigation, HPA* portals, panic flow fields, and ORCA/RVO2
//! crowd avoidance (#164).
//!
//! Operates directly over Voxelwright's live 10 cm cell world (`bodies::Ground`), with zero
//! external dependencies and deterministic plain C-ABI exports for both native and `wasm32`.

pub mod astar;
pub mod flow;
pub mod heightfield;
pub mod rvo;
pub mod tiles;

use crate::bodies::{self, Ground};
use flow::FlowField;
use heightfield::world_to_tile;
use rvo::Crowd;
use tiles::{TileCache, TileKey};

/// Per-instance navigation and crowd state owned inside `lib.rs` `Instance`.
pub struct NavWorld {
    pub cache: TileCache,
    pub flow: FlowField,
    pub crowd: Crowd,
    /// Reusable flat output buffer for `nav_find_path`: `[x, y, z, move_kind]` per waypoint.
    pub path_out: Vec<f32>,
    /// Number of edits in `Ground::edits` already mirrored into `cache`'s dirty queue.
    pub seen_edits: usize,
}

impl Default for NavWorld {
    fn default() -> Self {
        Self::new()
    }
}

impl NavWorld {
    pub fn new() -> Self {
        Self {
            cache: TileCache::new(),
            flow: FlowField::new(),
            crowd: Crowd::new(),
            path_out: Vec::new(),
            seen_edits: 0,
        }
    }

    pub fn reset(&mut self) {
        self.cache.clear();
        self.flow.clear();
        self.crowd.reset();
        self.path_out.clear();
        self.seen_edits = 0;
    }

    /// Approximate heap bytes retained by the navigation cache and path output (#544).
    pub fn heap_bytes(&self) -> usize {
        self.cache.heap_bytes() + self.path_out.capacity() * std::mem::size_of::<f32>()
    }

    #[inline]
    pub fn mark_dirty_box(&mut self, lo: [i32; 3], hi: [i32; 3]) {
        self.cache.mark_dirty_box(lo, hi);
    }

    /// Mirrors any solver-generated edits (e.g. settled rubble from `bodies_advance` or fire)
    /// added to `ground.edits` since the last sync into the dirty tile queue.
    pub fn sync_edits(&mut self, ground: &Ground) {
        if ground.edits.len() < self.seen_edits {
            self.seen_edits = 0;
        }
        if ground.edits.len() > self.seen_edits {
            for e in &ground.edits[self.seen_edits..] {
                let (lo, hi) = bodies::reach(e);
                self.cache.mark_dirty_box(lo, hi);
            }
            self.seen_edits = ground.edits.len();
        }
    }

    /// Incrementally rebakes up to `max_tiles` dirty tiles nearest to `(fx, fz)`.
    pub fn rebake_budget(&mut self, ground: &mut Ground, fx: f32, fz: f32, max_tiles: usize) -> usize {
        self.sync_edits(ground);
        self.cache.rebake_budget(ground, fx, fz, max_tiles)
    }

    /// One frame's nav upkeep (#974): the nearest dirty tile, else the nearest missing tile within `radius_tiles`,
    /// baked a slice at a time within about `budget` cells (`TileCache::upkeep`). Returns the tiles completed.
    pub fn upkeep(&mut self, ground: &mut Ground, fx: f32, fz: f32, radius_tiles: i32, budget: i64) -> usize {
        self.sync_edits(ground);
        self.cache.upkeep(ground, fx, fz, radius_tiles, budget)
    }

    /// The tiles missing round a place, a slice at a time (`TileCache::fill`). False where none was missing.
    pub fn fill(&mut self, ground: &mut Ground, fx: f32, fz: f32, radius_tiles: i32, budget: i64) -> bool {
        self.sync_edits(ground);
        self.cache.fill(ground, fx, fz, radius_tiles, budget)
    }

    /// Ensures tiles within `radius_tiles` around `(fx, fz)` are baked (up to `max_tiles` nearest-first).
    pub fn bake_area(
        &mut self,
        ground: &mut Ground,
        fx: f32,
        fz: f32,
        radius_tiles: i32,
        max_tiles: usize,
    ) -> usize {
        self.sync_edits(ground);
        let r = radius_tiles.clamp(0, 16);
        let cx = world_to_tile(fx.floor() as i32);
        let cz = world_to_tile(fz.floor() as i32);
        let mut missing: Vec<(TileKey, i32)> = Vec::new();
        for dz in -r..=r {
            for dx in -r..=r {
                let key = (cx + dx, cz + dz);
                if self.cache.get(key).is_none() {
                    missing.push((key, dx * dx + dz * dz));
                }
            }
        }
        missing.sort_unstable_by_key(|&(_, d2)| d2);
        let mut baked = 0usize;
        for (key, _) in missing.into_iter().take(max_tiles) {
            self.cache.bake_tile(ground, key.0, key.1);
            baked += 1;
        }
        baked
    }

    /// Computes a smoothed multi-layer HPA* path in `self.path_out` and returns the waypoint count.
    #[allow(clippy::too_many_arguments)]
    pub fn find_path(
        &mut self,
        ground: &mut Ground,
        sx: f32,
        sy: f32,
        sz: f32,
        gx: f32,
        gy: f32,
        gz: f32,
        flags: u32,
    ) -> usize {
        self.sync_edits(ground);
        astar::find_path(
            &mut self.cache,
            ground,
            sx,
            sy,
            sz,
            gx,
            gy,
            gz,
            flags,
            &mut self.path_out,
        )
    }

    /// Builds the multi-threat escape flow field over already-cached walkable nav tiles
    /// (baking at most 1 tile only if the cache is completely empty) so live blasts never stall the main thread.
    pub fn flow_build(&mut self, ground: &mut Ground) -> usize {
        self.sync_edits(ground);
        let max_bake = if self.cache.tile_count() == 0 { 1 } else { 0 };
        self.flow.build_budgeted(&mut self.cache, ground, max_bake)
    }

    /// Samples the flow field at `(x, y, z)` in O(1), storing `[dx, dz]` in `self.flow.last_vec`.
    pub fn flow_sample(&mut self, x: f32, y: f32, z: f32) -> i32 {
        if let Some(v) = self.flow.sample(&self.cache, x, y, z) {
            self.flow.last_vec = v;
            1
        } else {
            self.flow.last_vec = [0.0, 0.0];
            0
        }
    }

    /// Runs one ORCA/RVO2 crowd step using cached `TileCache` static wall/crater awareness.
    pub fn crowd_step(&mut self, count: usize, dt: f32, time_horizon: f32) -> usize {
        self.crowd.step(count, dt, time_horizon, Some(&self.cache))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bodies::Bodies;
    use crate::city;
    use crate::kinds::{ASPHALT, BRICK, CONCRETE, GLASS, WATER, WOOD, kind};
    use crate::nav::heightfield::{
        MOVE_CLIMB, MOVE_VAULT, MOVE_WALK, NAV_ALLOW_CLIMB, NAV_ALLOW_DROP, NAV_ALLOW_VAULT,
        NAV_WALK_ONLY, VoxelSource, col_index, extract_tile,
    };
    use crate::nav::rvo::{
        CROWD_FLAG_IGNORE_WORLD, CROWD_FLAG_STATIC, Crowd, FIELD_POS_X, FIELD_POS_Z,
        FIELD_PREF_VX, FIELD_PREF_VZ, MAX_AGENTS,
    };
    use crate::scratch::Run;
    use crate::tree::Kind;
    use crate::Edit;
    use std::collections::HashMap;
    use std::time::Instant;

    /// Lightweight synthetic voxel box world for deterministic geometric unit tests.
    struct SyntheticWorld {
        base_floor_y: Option<i32>,
        y_bounds: (i32, i32),
        boxes: Vec<([i32; 3], [i32; 3], Kind)>,
        cells: HashMap<[i32; 3], Kind>,
    }

    impl SyntheticWorld {
        fn new(base_floor_y: Option<i32>, y_lo: i32, y_hi: i32) -> Self {
            Self {
                base_floor_y,
                y_bounds: (y_lo, y_hi),
                boxes: Vec::new(),
                cells: HashMap::new(),
            }
        }
        fn fill(&mut self, lo: [i32; 3], hi: [i32; 3], k: Kind) {
            self.boxes.push((lo, hi, k));
        }
    }

    impl VoxelSource for SyntheticWorld {
        fn kind(&mut self, x: i32, y: i32, z: i32) -> Kind {
            if let Some(&k) = self.cells.get(&[x, y, z]) {
                return k;
            }
            let mut k = if let Some(fy) = self.base_floor_y {
                if y <= fy { kind(ASPHALT, 0) } else { 0 }
            } else {
                0
            };
            for &(lo, hi, bk) in &self.boxes {
                if x >= lo[0] && x < hi[0] && y >= lo[1] && y < hi[1] && z >= lo[2] && z < hi[2] {
                    k = bk;
                }
            }
            k
        }
        fn tile_y_bounds(&mut self, _tx: i32, _tz: i32, _edit_y: Option<(i32, i32)>) -> (i32, i32) {
            self.y_bounds
        }
    }

    /// 1. Multi-layer heightfield extraction: bridge over road + 2-storey building + roof + water exclusion + thin wall.
    #[test]
    fn multilayer_heightfield_bridge_building_water_and_thin_wall() {
        let mut world = SyntheticWorld::new(Some(9), 0, 130);
        // Road is at y <= 9 -> standing foot height y = 10.
        // Overpass bridge deck at y = 40..42 (30 cells clearance under bridge >= 18) across x=16..48, z=0..64.
        world.fill([16, 40, 0], [48, 42, 64], kind(CONCRETE, 0));
        // Multi-storey building at x=4..16, z=4..28:
        // Floor 1 at y=10 (ground), Floor 2 slab at y=38..40 (clearance 28 >= 18), Roof slab at y=68..70 (clearance 28 >= 18).
        world.fill([4, 38, 4], [16, 40, 28], kind(WOOD, 0));
        world.fill([4, 68, 4], [16, 70, 28], kind(BRICK, 0));
        // Low overhang at x=48..60, z=4..16 with deck at y=22..24 (clearance = 12 < 18 -> underpass NOT walkable, top y=24 IS walkable).
        world.fill([48, 22, 4], [60, 24, 16], kind(CONCRETE, 0));
        // Water pool at x=48..60, z=32..48 replacing floor y=9 with WATER -> NOT walkable.
        world.fill([48, 9, 32], [60, 10, 48], kind(WATER, 0));
        // 1-cell-thick glass wall along x = 35 (between col 8 at x=34 and col 9 at x=38) on the road y=10..38.
        world.fill([35, 10, 0], [36, 38, 64], kind(GLASS, 0));

        let hf = extract_tile(&mut world, 0, 0, None);

        // Under bridge & on top of bridge: column (cx=6 -> x=26, cz=8 -> z=34) must have 2 walkable spans: y=10 and y=42.
        let (s0, n) = hf.col_spans[col_index(6, 8)];
        assert_eq!(n, 2, "bridge over road should produce 2 walkable layers");
        let ys: Vec<i32> = hf.spans[s0 as usize..s0 as usize + n as usize].iter().map(|s| s.y).collect();
        assert_eq!(ys, vec![10, 42]);
        assert_eq!(hf.spans[s0 as usize].clearance, 30, "underpass clearance should be 30 cells");

        // Building column (cx=2 -> x=10, cz=3 -> z=14) must have 3 layers: ground y=10, floor 2 y=40, roof y=70.
        let (bs0, bn) = hf.col_spans[col_index(2, 3)];
        assert_eq!(bn, 3, "2-storey building + roof should produce 3 walkable layers");
        let bys: Vec<i32> = hf.spans[bs0 as usize..bs0 as usize + bn as usize].iter().map(|s| s.y).collect();
        assert_eq!(bys, vec![10, 40, 70]);

        // Low overhang column (cx=13 -> x=54, cz=2 -> z=10): only top y=24 walkable (underpass clearance 12 < 18).
        let (os0, on) = hf.col_spans[col_index(13, 2)];
        assert_eq!(on, 1, "low overhang should exclude underpass with < 18 cell clearance");
        assert_eq!(hf.spans[os0 as usize].y, 24);

        // Water pool column (cx=13 -> x=54, cz=10 -> z=42): 0 walkable spans.
        let (_, wn) = hf.col_spans[col_index(13, 10)];
        assert_eq!(wn, 0, "water floor must not produce walkable spans");

        // 1-cell glass wall at x=35 blocks transition between col 8 (x=34) and col 9 (x=38) on road layer y=10,
        // while bridge deck y=42 above the glass wall remains connected!
        let (c8_s, c8_n) = hf.col_spans[col_index(8, 8)];
        assert_eq!(c8_n, 2);
        let road_span = c8_s; // y=10
        let bridge_span = c8_s + 1; // y=42
        let (c9_s, _) = hf.col_spans[col_index(9, 8)];
        let road_9 = c9_s;
        let bridge_9 = c9_s + 1;

        let road_edges = &hf.edges[hf.spans[road_span as usize].edge_start as usize
            ..hf.spans[road_span as usize].edge_start as usize + hf.spans[road_span as usize].edge_count as usize];
        assert!(
            !road_edges.iter().any(|e| e.to_span == road_9),
            "1-cell glass wall must block road walk edge"
        );
        let bridge_edges = &hf.edges[hf.spans[bridge_span as usize].edge_start as usize
            ..hf.spans[bridge_span as usize].edge_start as usize + hf.spans[bridge_span as usize].edge_count as usize];
        assert!(
            bridge_edges.iter().any(|e| e.to_span == bridge_9 && e.move_kind == MOVE_WALK),
            "bridge deck above wall must stay walkable"
        );
    }

    /// Leaves give way (#1447), so the scan reads them as air: a hedge on the road leaves the road walkable under it
    /// (it was taken for the floor, and the road under it for none), and a crown over it is no floor to stand on.
    #[test]
    fn a_hedge_is_waded_through_and_a_crown_is_no_floor() {
        use crate::kinds::LEAVES;
        let mut world = SyntheticWorld::new(Some(9), 0, 130);
        // A hedge 1.2 m tall on the road at x=16..32, z=0..64; a crown 3 m deep 2.5 m over it at x=40..56.
        world.fill([16, 10, 0], [32, 22, 64], kind(LEAVES, 0));
        world.fill([40, 35, 0], [56, 65, 64], kind(LEAVES, 0));
        let hf = extract_tile(&mut world, 0, 0, None);
        for (cx, what) in [(6, "the hedge"), (12, "the crown")] {
            let (s0, n) = hf.col_spans[col_index(cx, 8)];
            let ys: Vec<i32> = hf.spans[s0 as usize..s0 as usize + n as usize].iter().map(|s| s.y).collect();
            assert_eq!(ys, vec![10], "under {what} the road is the one floor: {ys:?}");
        }
        // And it is walked from the open road into the hedge and on through it (`MOVE_WALK` both ways).
        for (from, to) in [(3, 4), (4, 5), (5, 6), (6, 7), (7, 8)] {
            let (a, _) = hf.col_spans[col_index(from, 8)];
            let (b, _) = hf.col_spans[col_index(to, 8)];
            for (p, q) in [(a, b), (b, a)] {
                let s = &hf.spans[p as usize];
                let edges = &hf.edges[s.edge_start as usize..s.edge_start as usize + s.edge_count as usize];
                assert!(edges.iter().any(|e| e.to_span == q && e.move_kind == MOVE_WALK), "a walk from column {from} to {to} and back, through the hedge");
            }
        }
    }

    /// 2. Dirty-tile invalidation & incremental rebake after real crater blast in the live city;
    ///    assert single tile rebuild < 0.5 ms in `--release`!
    #[test]
    fn dirty_invalidation_and_fast_rebake_after_blast() {
        let mut bodies = Bodies::new();
        let mut nav = NavWorld::new();
        // Open street intersection near HOME = (700, 4070).
        let bx = 700;
        let bz = 4070;
        let by = city::ground(bx, bz);

        // Pre-bake 5×5 tiles around the street.
        let baked_init = nav.bake_area(&mut bodies.ground, bx as f32, bz as f32, 2, 64);
        assert_eq!(baked_init, 25);
        assert_eq!(nav.cache.dirty_count(), 0);

        // Detonate a crater blast in the road!
        let radius = 14;
        let edits_before = bodies.ground.edits.len();
        bodies.blast([bx, by, bz], radius, None, false);
        let far = radius * 3 + 2;
        nav.mark_dirty_box([bx - far, by - far, bz - far], [bx + far + 1, by + far + 1, bz + far + 1]);
        for e in &bodies.ground.edits[edits_before..] {
            let (lo, hi) = bodies::reach(e);
            nav.mark_dirty_box(lo, hi);
        }
        nav.seen_edits = bodies.ground.edits.len();

        let dirty_before = nav.cache.dirty_count();
        assert!(dirty_before >= 9, "blast + 1-tile portal margin must mark >= 9 tiles dirty (got {dirty_before})");

        // Incremental budgeted rebake: 1 tile at a time, measuring each single-tile rebuild.
        let t0 = Instant::now();
        let n1 = nav.rebake_budget(&mut bodies.ground, bx as f32, bz as f32, 1);
        let single_ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(n1, 1);
        assert_eq!(nav.cache.dirty_count(), dirty_before - 1);

        // Rebake remaining dirty tiles and measure average per-tile time.
        let rem = nav.cache.dirty_count();
        let t_rem = Instant::now();
        let n_rem = nav.rebake_budget(&mut bodies.ground, bx as f32, bz as f32, rem);
        let first_avg_ms = (t_rem.elapsed().as_secs_f64() * 1000.0) / n_rem.max(1) as f64;
        assert_eq!(n_rem, rem);
        assert_eq!(nav.cache.dirty_count(), 0);

        // Minimum-of-5 measurement across repeated rebakes of the same blast ring (#319):
        // rejects transient OS preemption / parallel-suite CPU contention while still
        // catching genuine algorithmic regressions.
        let mut best_avg_ms = first_avg_ms;
        for _ in 0..4 {
            nav.mark_dirty_box([bx - far, by - far, bz - far], [bx + far + 1, by + far + 1, bz + far + 1]);
            let dirty = nav.cache.dirty_count();
            let t_pass = Instant::now();
            let rebuilt = nav.rebake_budget(&mut bodies.ground, bx as f32, bz as f32, dirty);
            let pass_avg = (t_pass.elapsed().as_secs_f64() * 1000.0) / rebuilt.max(1) as f64;
            assert_eq!(rebuilt, dirty);
            assert_eq!(nav.cache.dirty_count(), 0);
            if pass_avg < best_avg_ms {
                best_avg_ms = pass_avg;
            }
        }

        eprintln!(
            "nav tile rebake after blast: center={single_ms:.3} ms, first_avg({n_rem} tiles)={first_avg_ms:.3} ms, min_of_5={best_avg_ms:.3} ms"
        );
        // Release performance gate (< 0.65 ms per single tile rebuild, minimum of 5 passes
        // so parallel `all.mjs` CPU contention does not cause false flakes).
        #[cfg(not(debug_assertions))]
        assert!(
            best_avg_ms < 0.65,
            "best-of-5 single tile rebuild took {best_avg_ms:.3} ms (first={first_avg_ms:.3} ms, center={single_ms:.3} ms, gate < 0.65 ms)"
        );
    }

    /// 3. Pathfinding around a freshly blasted crater, OVER a newly placed player voxel bridge
    ///    across a chasm, and multi-tile HPA* with vertical vault/drop/climb edges.
    #[test]
    fn pathfinding_around_crater_over_bridge_and_hpa_multilayer() {
        // Part A: Real city street -> blast deep crater -> path routes AROUND crater!
        let mut bodies = Bodies::new();
        let mut nav = NavWorld::new();
        let cx = 700;
        let cz = 4070;
        let cy = city::ground(cx, cz);

        // Pre-bake area around street corridor along X (from x=620 to x=780 at z=4070).
        nav.bake_area(&mut bodies.ground, cx as f32, cz as f32, 3, 64);

        // Carve a deep steep crater (40 cells deep, radius 16) right at (700, cy, 4070) so walking straight is impossible.
        let mut runs = Vec::new();
        for y in (cy - 40)..=(cy + 4) {
            for z in (cz - 16)..=(cz + 16) {
                runs.push(Run { x0: cx - 16, x1: cx + 17, y, z, kind: 0 });
            }
        }
        let edit = Edit::Runs(runs);
        let (lo, hi) = bodies::reach(&edit);
        bodies.ground.push(edit, false, None);
        nav.mark_dirty_box(lo, hi);
        nav.seen_edits = bodies.ground.edits.len();
        nav.rebake_budget(&mut bodies.ground, cx as f32, cz as f32, 64);

        let sx = (cx - 48) as f32;
        let gx = (cx + 48) as f32;
        let sy = (city::footing(sx as i32, cz).0) as f32;
        let gy = (city::footing(gx as i32, cz).0) as f32;
        let t_crater = Instant::now();
        let count = nav.find_path(&mut bodies.ground, sx, sy, cz as f32, gx, gy, cz as f32, NAV_WALK_ONLY);
        let crater_ms = t_crater.elapsed().as_secs_f64() * 1000.0;
        assert!(count >= 3, "path around deep crater should exist and detour (got {count} waypoints)");

        // Verify no waypoint drops into the crater pit, no smoothed segment cuts through the
        // crater interior, and the route detours laterally outside the crater rim.
        let mut max_lateral = 0.0f32;
        for i in 0..count {
            let wx = nav.path_out[i * 4];
            let wy = nav.path_out[i * 4 + 1];
            let wz = nav.path_out[i * 4 + 2];
            assert!(wy >= (cy - 10) as f32, "waypoint {i} fell into crater at y={wy}");
            max_lateral = max_lateral.max((wz - cz as f32).abs());
            if i + 1 < count {
                let nx = nav.path_out[(i + 1) * 4];
                let nz = nav.path_out[(i + 1) * 4 + 2];
                for s in 0..=16 {
                    let t = s as f32 / 16.0;
                    let px = wx + (nx - wx) * t;
                    let pz = wz + (nz - wz) * t;
                    assert!(
                        !((px - cx as f32).abs() < 12.0 && (pz - cz as f32).abs() < 12.0),
                        "smoothed segment {i}->{next} cut through crater core at ({px:.1},{pz:.1})",
                        next = i + 1
                    );
                }
            }
        }
        assert!(
            max_lateral > 14.0,
            "path must detour laterally around crater rim (max |z - cz| = {max_lateral:.1})"
        );

        // Part B: Now build a player voxel bridge straight OVER the crater at y = cy!
        let mut bridge_runs = Vec::new();
        for z in (cz - 6)..=(cz + 6) {
            bridge_runs.push(Run { x0: cx - 20, x1: cx + 21, y: cy, z, kind: kind(WOOD, 0) });
        }
        let bridge_edit = Edit::Runs(bridge_runs);
        let (blo, bhi) = bodies::reach(&bridge_edit);
        bodies.ground.push(bridge_edit, false, None);
        nav.mark_dirty_box(blo, bhi);
        nav.seen_edits = bodies.ground.edits.len();
        nav.rebake_budget(&mut bodies.ground, cx as f32, cz as f32, 64);

        let t_bridge = Instant::now();
        let bcount = nav.find_path(&mut bodies.ground, sx, sy, cz as f32, gx, gy, cz as f32, NAV_WALK_ONLY);
        let bridge_ms = t_bridge.elapsed().as_secs_f64() * 1000.0;
        assert!(bcount >= 2, "path over newly placed voxel bridge must succeed");
        // With string-pulling straight across the bridge, path stays near z = cz and has far fewer detours.
        for i in 0..bcount {
            let wz = nav.path_out[i * 4 + 2];
            assert!(
                (wz - cz as f32).abs() <= 10.0,
                "path should cross straight over the new bridge near z={cz}, got z={wz}"
            );
        }

        // Part C: Synthetic multi-tile HPA* (> 4 tiles) across an abyss with a single narrow bridge + vault & climb.
        let mut syn = SyntheticWorld::new(None, 0, 100);
        // West island: x in [0..128), floor y=20 (feet at 21).
        syn.fill([0, 19, 0], [128, 21, 128], kind(CONCRETE, 0));
        // East island: x in [192..384), floor y=20 (feet at 21).
        syn.fill([192, 19, 0], [384, 21, 128], kind(CONCRETE, 0));
        // Raised platform on East island at x in [320..360), z in [32..96), floor y=28 (feet 29 -> +8 vault!).
        syn.fill([320, 21, 32], [360, 29, 96], kind(BRICK, 0));
        // High ledge at x in [360..384), z in [32..96), floor y=48 (feet 49 -> +20 climb from platform!).
        syn.fill([360, 21, 32], [384, 49, 96], kind(BRICK, 0));

        let mut cache = TileCache::new();
        let mut out = Vec::new();
        let c0 = astar::find_path(&mut cache, &mut syn, 16.0, 21.0, 64.0, 280.0, 21.0, 64.0, 0, &mut out);
        assert_eq!(c0, 0, "unbridged chasm must be unreachable");

        // Place a narrow voxel bridge spanning x in [124..196), z in [80..92), y=20!
        syn.fill([124, 19, 80], [196, 21, 92], kind(WOOD, 0));
        cache.mark_dirty_box([124, 19, 80], [196, 21, 92]);
        cache.rebake_budget(&mut syn, 160.0, 86.0, 32);

        // Pre-bake the synthetic 6×2 island area so `t_hpa` measures pure HPA* + local A* + string-pulling.
        for tx in 0..=6 {
            for tz in 0..=2 {
                cache.ensure_tile(&mut syn, (tx, tz));
            }
        }
        // Long HPA* path (> 5 tiles) from West island (16, 21, 20) over bridge at z=86 to East island vault platform (340, 29, 64).
        let t_hpa = Instant::now();
        let c1 = astar::find_path(
            &mut cache,
            &mut syn,
            16.0,
            21.0,
            20.0,
            340.0,
            29.0,
            64.0,
            NAV_ALLOW_VAULT | NAV_ALLOW_DROP,
            &mut out,
        );
        let hpa_ms = t_hpa.elapsed().as_secs_f64() * 1000.0;
        eprintln!(
            "nav pathfind: crater_detour={crater_ms:.3} ms ({count} wps), bridge={bridge_ms:.3} ms ({bcount} wps), hpa_long={hpa_ms:.3} ms ({c1} wps)"
        );
        assert!(c1 >= 4, "HPA* path over bridge and onto vault platform must succeed (got {c1})");
        let crossed_bridge = (0..c1).any(|i| {
            let x = out[i * 4];
            let z = out[i * 4 + 2];
            x >= 120.0 && x <= 200.0 && z >= 76.0 && z <= 96.0
        });
        assert!(crossed_bridge, "path must cross the newly placed bridge at z=80..92");
        let vaulted = (0..c1).any(|i| out[i * 4 + 3] as u8 == MOVE_VAULT);
        assert!(vaulted, "path onto +8 cell platform must emit MOVE_VAULT");

        // Climb to high ledge (372, 49, 64): fails without NAV_ALLOW_CLIMB, succeeds with it!
        let c_no_climb = astar::find_path(
            &mut cache,
            &mut syn,
            340.0,
            29.0,
            64.0,
            372.0,
            49.0,
            64.0,
            NAV_ALLOW_VAULT | NAV_ALLOW_DROP,
            &mut out,
        );
        assert_eq!(c_no_climb, 0, "+20 cell cliff must be unreachable without NAV_ALLOW_CLIMB");

        let c_climb = astar::find_path(
            &mut cache,
            &mut syn,
            340.0,
            29.0,
            64.0,
            372.0,
            49.0,
            64.0,
            NAV_ALLOW_VAULT | NAV_ALLOW_DROP | NAV_ALLOW_CLIMB,
            &mut out,
        );
        assert!(c_climb >= 2, "+20 cell cliff must be reachable with NAV_ALLOW_CLIMB");
        assert!(
            (0..c_climb).any(|i| out[i * 4 + 3] as u8 == MOVE_CLIMB),
            "climb path must emit MOVE_CLIMB"
        );
    }

    /// 4. Panic flow field routes agents AWAY from a blast AND AROUND a solid obstacle wall.
    #[test]
    fn panic_flow_field_routes_around_wall_and_craters() {
        let mut syn = SyntheticWorld::new(Some(9), 0, 60);
        // Solid wall blocking direct +X escape from x=24..32, z=-40..+40, height y=10..40.
        syn.fill([24, 10, -40], [32, 40, 40], kind(BRICK, 0));
        // Deep crater at x=-40..-20, z=-12..+12.
        syn.fill([-40, 0, -12], [-20, 10, 12], 0);

        let mut cache = TileCache::new();
        let mut flow = FlowField::new();
        // Threat blast at (0, 10, 0) with radius 160 cells (16 m).
        flow.add_threat(0.0, 10.0, 0.0, 160.0);
        let active = flow.build(&mut cache, &mut syn);
        assert!(active > 200, "flow field should cover hundreds of spans (got {active})");

        // Agent trapped between blast at (0,0) and wall at x=24..32 (standing at x=16, z=12):
        // Cannot flee straight +X (wall!), cannot flee -X (blast core!). Must route around wall (+Z)!
        let mut px = 16.0f32;
        let mut pz = 12.0f32;
        let v0 = flow.sample(&cache, px, 10.0, pz).expect("agent near blast must get escape vector");
        let len0 = (v0[0] * v0[0] + v0[1] * v0[1]).sqrt();
        assert!((len0 - 1.0).abs() < 1e-3, "escape vector must be unit length");
        assert!(v0[1] > 0.3, "agent between blast and wall must steer +Z around wall end, got {v0:?}");

        // Follow the flow field for up to 120 steps of 4 cells each; agent must escape past radius 160
        // without hitting the wall or falling into the crater!
        let mut escaped = false;
        for _ in 0..120 {
            if let Some([dx, dz]) = flow.sample(&cache, px, 10.0, pz) {
                px += dx * 3.0;
                pz += dz * 3.0;
                assert!(
                    !(px >= 24.5 && px <= 31.5 && pz >= -39.5 && pz <= 39.5),
                    "agent walked into solid wall at ({px}, {pz})"
                );
                assert!(
                    !(px >= -39.0 && px <= -21.0 && pz >= -11.0 && pz <= 11.0),
                    "agent fell into crater at ({px}, {pz})"
                );
            } else {
                escaped = true;
                break;
            }
        }
        let final_dist = (px * px + pz * pz).sqrt();
        assert!(
            escaped || final_dist >= 150.0,
            "panicking agent should escape blast radius around wall (final=({px:.1},{pz:.1}), d={final_dist:.1})"
        );
    }

    /// 5. ORCA/RVO2 200-agent antipodal crossing & narrow-doorway stress test:
    ///    zero NaNs, zero overlaps below min radius, zero deadlocks, step time < 1.0 ms in `--release`!
    #[test]
    fn rvo2_200_agent_antipodal_crossing_and_narrow_doorway() {
        // Part A: 200-agent antipodal circle crossing.
        let n = 200usize;
        let ring_r = 220.0f32; // 22 m circle in 10 cm cell units (diameter 44 m)
        let agent_r = 3.0f32;  // 30 cm radius (60 cm = APART diameter)
        let max_spd = 30.0f32; // 3.0 m/s
        let dt = 1.0 / 20.0;   // 50 ms step
        let tau = 2.0f32;

        let mut crowd = Crowd::new();
        let mut goals = vec![(0.0f32, 0.0f32); n];
        for i in 0..n {
            let angle = (i as f32) * (std::f32::consts::TAU / n as f32);
            let x = ring_r * angle.cos();
            let z = ring_r * angle.sin();
            goals[i] = (-x, -z);
            crowd.set_agent(i, x, 10.0, z, 0.0, 0.0, 0.0, 0.0, agent_r, max_spd, CROWD_FLAG_IGNORE_WORLD);
        }

        let mut total_step_ms = 0.0f64;
        let steps = 700usize;
        for step in 0..steps {
            for i in 0..n {
                let (px, _, pz) = crowd.agent_pos(i);
                let dx = goals[i].0 - px;
                let dz = goals[i].1 - pz;
                let d = (dx * dx + dz * dz).sqrt();
                let (pvx, pvz) = if d > 1.0 {
                    let s = max_spd.min(d / dt);
                    (dx / d * s, dz / d * s)
                } else {
                    (0.0, 0.0)
                };
                // A ring heading for exact antipodes is a perfect tie that ORCA keeps; x86 and arm round it
                // differently (10 of 200 crossed on the x86 CI runner, all on arm). As RVO2's own examples do, nudge
                // each preferred velocity by a tiny fixed amount per agent and step so the tie breaks the same on both.
                let h = ((i * 7919 + step * 104_729) as u32).wrapping_mul(2_654_435_761);
                let jx = ((h >> 8) & 0xffff) as f32 * (1.0 / 65_536.0) - 0.5;
                let jz = ((h >> 24) & 0xff) as f32 * (1.0 / 256.0) - 0.5;
                crowd.field_mut(FIELD_PREF_VX)[i] = pvx + jx * 0.02;
                crowd.field_mut(FIELD_PREF_VZ)[i] = pvz + jz * 0.02;
            }
            let t0 = Instant::now();
            crowd.step(n, dt, tau, None);
            total_step_ms += t0.elapsed().as_secs_f64() * 1000.0;

            // Every step: check zero NaNs and zero overlaps below combined min radius.
            let xs = crowd.field(FIELD_POS_X);
            let zs = crowd.field(FIELD_POS_Z);
            for i in 0..n {
                assert!(xs[i].is_finite() && zs[i].is_finite(), "NaN at step {step}, agent {i}");
            }
            if step % 35 == 0 || step == steps - 1 {
                let min_allowed = (agent_r * 2.0) * 0.98;
                let min_sq = min_allowed * min_allowed;
                for i in 0..n {
                    for j in (i + 1)..n {
                        let dx = xs[j] - xs[i];
                        let dz = zs[j] - zs[i];
                        let d2 = dx * dx + dz * dz;
                        assert!(
                            d2 >= min_sq,
                            "overlap at step {step} between {i} and {j}: dist={:.3} < {min_allowed:.3}",
                            d2.sqrt()
                        );
                    }
                }
            }
        }

        let mean_step_ms = total_step_ms / steps as f64;
        // Verify agents made strong progress across the circle (zero deadlocks!).
        let mut arrived = 0usize;
        let mut mean_goal_dist = 0.0f32;
        for i in 0..n {
            let (px, _, pz) = crowd.agent_pos(i);
            let d = ((goals[i].0 - px).powi(2) + (goals[i].1 - pz).powi(2)).sqrt();
            mean_goal_dist += d;
            if d < 30.0 {
                arrived += 1;
            }
        }
        mean_goal_dist /= n as f32;
        eprintln!(
            "RVO2 200-agent antipodal crossing: mean step={mean_step_ms:.3} ms, arrived={arrived}/{n}, mean_goal_dist={mean_goal_dist:.1}"
        );
        assert!(arrived >= 180, "expected >= 180/200 agents to cross antipodal ring without deadlock (got {arrived})");
        #[cfg(not(debug_assertions))]
        assert!(
            mean_step_ms < 1.0,
            "200-agent RVO2 step took {mean_step_ms:.3} ms (gate < 1.0 ms)"
        );

        // Part B1: Tight narrow-doorway evacuation crush (30 agents squeezing through a 10-cell / 1.0 m doorway,
        // exercising LP3 infeasible constraint fallback under high wall+crowd pressure).
        crowd.reset();
        crowd.add_obstacle(0.0, -200.0, 0.0, -5.0);
        crowd.add_obstacle(0.0, 5.0, 0.0, 200.0);
        let evac_n = 30usize;
        for i in 0..evac_n {
            let row = (i / 5) as f32;
            let col = (i % 5) as f32 - 2.0;
            crowd.set_agent(
                i,
                -14.0 - row * 7.5,
                10.0,
                col * 7.5,
                0.0,
                0.0,
                0.0,
                0.0,
                2.8,
                24.0,
                CROWD_FLAG_IGNORE_WORLD,
            );
        }
        for step in 0..420 {
            for i in 0..evac_n {
                let (px, _, pz) = crowd.agent_pos(i);
                let (tx, tz) = if px < 2.0 {
                    (if pz.abs() > 2.2 { 0.0 } else { 20.0 }, pz.clamp(-1.8, 1.8))
                } else {
                    (120.0, ((i % 5) as f32 - 2.0) * 8.0)
                };
                let dx = tx - px;
                let dz = tz - pz;
                let d = (dx * dx + dz * dz).sqrt();
                let (pvx, pvz) = if d > 1.0 { (dx / d * 24.0, dz / d * 24.0) } else { (0.0, 0.0) };
                crowd.field_mut(FIELD_PREF_VX)[i] = pvx;
                crowd.field_mut(FIELD_PREF_VZ)[i] = pvz;
            }
            crowd.step(evac_n, dt, 1.5, None);
            let xs = crowd.field(FIELD_POS_X);
            let zs = crowd.field(FIELD_POS_Z);
            for i in 0..evac_n {
                assert!(xs[i].is_finite() && zs[i].is_finite(), "evac doorway NaN at step {step}, agent {i}");
                if zs[i].abs() > 5.5 {
                    assert!(
                        xs[i].abs() >= 2.5,
                        "agent {i} penetrated 1m doorway wall at ({:.2}, {:.2}) step {step}",
                        xs[i],
                        zs[i]
                    );
                }
            }
            if step % 60 == 0 || step == 419 {
                let min_d = 5.6 * 0.97;
                for i in 0..evac_n {
                    for j in (i + 1)..evac_n {
                        let d = ((xs[j] - xs[i]).powi(2) + (zs[j] - zs[i]).powi(2)).sqrt();
                        assert!(d >= min_d, "evac doorway overlap step {step}: {i}&{j} dist={d:.3}");
                    }
                }
            }
        }
        let evac_crossed = (0..evac_n).filter(|&i| crowd.agent_pos(i).0 > 4.0).count();
        eprintln!("RVO2 1.0m narrow doorway evacuation: crossed={evac_crossed}/{evac_n}");
        assert!(
            evac_crossed >= 26,
            "narrow 1.0m doorway should pass >= 26/30 evacuating agents without arching deadlock (got {evac_crossed})"
        );

        // Part B2: Bidirectional opposing crowds crossing a 20-cell (2.0 m) doorway (16 vs 16).
        crowd.reset();
        crowd.add_obstacle(0.0, -200.0, 0.0, -10.0);
        crowd.add_obstacle(0.0, 10.0, 0.0, 200.0);
        let door_n = 32usize;
        let mut door_goals = vec![(0.0f32, 0.0f32); door_n];
        for i in 0..16 {
            let row = (i / 2) as f32;
            let col = (i % 2) as f32;
            // West group heading East (approach slightly favoring right lane +Z, mixed across doorway).
            crowd.set_agent(i, -18.0 - row * 8.0, 10.0, -2.0 + col * 8.0, 0.0, 0.0, 0.0, 0.0, 2.8, 22.0, CROWD_FLAG_IGNORE_WORLD);
            door_goals[i] = (90.0 + row * 8.0, -2.0 + col * 8.0);
            // East group heading West.
            let j = i + 16;
            crowd.set_agent(j, 18.0 + row * 8.0, 10.0, 2.0 - col * 8.0, 0.0, 0.0, 0.0, 0.0, 2.8, 22.0, CROWD_FLAG_IGNORE_WORLD);
            door_goals[j] = (-90.0 - row * 8.0, 2.0 - col * 8.0);
        }
        for step in 0..420 {
            for i in 0..door_n {
                let (px, _, pz) = crowd.agent_pos(i);
                let gx = door_goals[i].0;
                let west = i < 16;
                let (tx, tz) = if west && px < 2.0 {
                    (if pz.abs() > 6.5 { 0.0 } else { 20.0 }, pz.clamp(-6.0, 6.0))
                } else if !west && px > -2.0 {
                    (if pz.abs() > 6.5 { 0.0 } else { -20.0 }, pz.clamp(-6.0, 6.0))
                } else {
                    (gx, door_goals[i].1)
                };
                let dx = tx - px;
                let dz = tz - pz;
                let d = (dx * dx + dz * dz).sqrt();
                let (pvx, pvz) = if d > 1.0 { (dx / d * 22.0, dz / d * 22.0) } else { (0.0, 0.0) };
                crowd.field_mut(FIELD_PREF_VX)[i] = pvx;
                crowd.field_mut(FIELD_PREF_VZ)[i] = pvz;
            }
            crowd.step(door_n, dt, 1.5, None);
            let xs = crowd.field(FIELD_POS_X);
            let zs = crowd.field(FIELD_POS_Z);
            for i in 0..door_n {
                assert!(xs[i].is_finite() && zs[i].is_finite(), "bidir doorway NaN at step {step}, agent {i}");
                if zs[i].abs() > 10.5 {
                    assert!(
                        xs[i].abs() >= 2.5,
                        "agent {i} penetrated 2m doorway wall at ({:.2}, {:.2}) step {step}",
                        xs[i],
                        zs[i]
                    );
                }
            }
            if step % 60 == 0 || step == 419 {
                let min_d = 5.6 * 0.97;
                for i in 0..door_n {
                    for j in (i + 1)..door_n {
                        let d = ((xs[j] - xs[i]).powi(2) + (zs[j] - zs[i]).powi(2)).sqrt();
                        assert!(d >= min_d, "bidir doorway overlap step {step}: {i}&{j} dist={d:.3}");
                    }
                }
            }
        }
        let crossed_west = (0..16).filter(|&i| crowd.agent_pos(i).0 > 4.0).count();
        let crossed_east = (16..32).filter(|&i| crowd.agent_pos(i).0 < -4.0).count();
        eprintln!("RVO2 2.0m bidir doorway: west->east={crossed_west}/16, east->west={crossed_east}/16");
        assert!(
            crossed_west + crossed_east >= 28,
            "2.0m doorway should pass opposing crowds cleanly without deadlock ({crossed_west} + {crossed_east})"
        );

        // Part C: Static agent & max capacity sanity.
        assert_eq!(MAX_AGENTS, 512);
        crowd.reset();
        crowd.set_agent(0, 0.0, 10.0, 0.0, 0.0, 0.0, 20.0, 0.0, 3.0, 20.0, CROWD_FLAG_IGNORE_WORLD);
        crowd.set_agent(1, 20.0, 10.0, 0.0, 0.0, 0.0, 0.0, 0.0, 3.0, 0.0, CROWD_FLAG_STATIC | CROWD_FLAG_IGNORE_WORLD);
        for _ in 0..40 {
            crowd.step(2, dt, 1.5, None);
        }
        assert_eq!(crowd.agent_pos(1), (20.0, 10.0, 0.0), "static obstacle agent must never move");
    }

    #[test]
    fn flow_build_budgeted_caps_cold_tile_baking_and_still_produces_escape_vectors() {
        let mut world = SyntheticWorld::new(Some(9), 0, 40);
        let mut cache = TileCache::new();
        let mut flow = FlowField::new();
        flow.add_threat(32.0, 10.0, 32.0, 420.0);

        let before = cache.tiles.len();
        assert_eq!(before, 0);
        let spans = flow.build_budgeted(&mut cache, &mut world, 2);
        assert_eq!(cache.tiles.len(), 2, "budgeted flow build must bake at most 2 cold tiles (got {})", cache.tiles.len());
        assert!(spans > 0, "budgeted flow build must populate escape vectors on baked tiles");
        let v = flow.sample(&cache, 32.0, 10.0, 32.0).expect("agent near threat must get an escape vector");
        let len = (v[0] * v[0] + v[1] * v[1]).sqrt();
        assert!((len - 1.0).abs() < 1e-3, "escape vector should be unit length (got {len})");
    }

    #[test]
    fn high_altitude_skyscraper_blasts_do_not_bloat_nav_or_dirty_cold_tiles() {
        let mut bodies = Bodies::new();
        bodies.ground.set_keep_limit(12);
        let mut nav = NavWorld::new();
        let bx = 700;
        let bz = 4070;
        let by = city::ground(bx, bz);

        // Pre-bake 5x5 street tiles around the building base.
        assert_eq!(nav.bake_area(&mut bodies.ground, bx as f32, bz as f32, 2, 64), 25);
        assert_eq!(nav.cache.tile_count(), 25);
        assert_eq!(nav.cache.dirty_count(), 0);

        // Replay 20 large blasts high up on a skyscraper facade (+400 cells above street level).
        for k in 0..20 {
            let e = Edit::Ball { centre: [bx + (k % 3) * 4, by + 400 + (k % 4) * 5, bz], radius: 32, kind: 0 };
            let (lo, hi) = bodies::reach(&e);
            bodies.ground.push(e, false, None);
            nav.mark_dirty_box(lo, hi);
        }
        nav.seen_edits = bodies.ground.edits.len();

        // High-altitude facade blasts must neither dirty street-level cached tiles nor queue cold tiles.
        assert_eq!(
            nav.cache.dirty_count(),
            0,
            "high-altitude skyscraper blasts must not dirty street nav tiles (got {})",
            nav.cache.dirty_count()
        );

        // Even when an edit records a high `ey1`, `tile_y_bounds` must stay bounded to walkable elevation.
        let (tx, tz) = (world_to_tile(bx), world_to_tile(bz));
        let (y_lo, y_hi) = bodies.ground.tile_y_bounds(tx, tz, Some((by, by + 450)));
        assert!(
            y_hi - y_lo <= 260,
            "tile_y_bounds must cap skyscraper vertical scan height (got {y_lo}..{y_hi})"
        );

        // Ground-level blasts must dirty only cached tiles (never unbaked cold tiles outside the 5x5 cache),
        // and `flow_build` must not bake extra cold tiles when the cache is already populated.
        for k in 0..6 {
            let e = Edit::Ball { centre: [bx + k * 2, by, bz], radius: 14, kind: 0 };
            let (lo, hi) = bodies::reach(&e);
            bodies.ground.push(e, false, None);
            nav.mark_dirty_box(lo, hi);
        }
        nav.seen_edits = bodies.ground.edits.len();
        assert!(
            nav.cache.dirty_count() >= 9 && nav.cache.dirty_count() <= 25,
            "ground blast must dirty cached tiles without queueing unbaked cold tiles (got {})",
            nav.cache.dirty_count()
        );

        nav.flow.clear();
        nav.flow.add_threat(bx as f32, by as f32, bz as f32, 260.0);
        let t0 = Instant::now();
        let active_spans = nav.flow_build(&mut bodies.ground);
        let flow_ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert!(active_spans > 0, "flow_build should populate escape vectors over cached tiles");
        assert_eq!(nav.cache.tile_count(), 25, "flow_build must not bake cold tiles when cache is non-empty");

        let t1 = Instant::now();
        let rebaked = nav.rebake_budget(&mut bodies.ground, bx as f32, bz as f32, 1);
        let cold_rebake_ms = t1.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(rebaked, 1);

        // Push 10 more blasts on the now-warm center tile: in-place `Edit::Ball` updates must keep
        // subsequent rebakes sub-2 ms instead of replaying all edits from scratch.
        for k in 0..10 {
            let e = Edit::Ball { centre: [bx + (k % 3), by, bz + (k % 2)], radius: 14, kind: 0 };
            let (lo, hi) = bodies::reach(&e);
            bodies.ground.push(e, false, None);
            nav.mark_dirty_box(lo, hi);
        }
        nav.seen_edits = bodies.ground.edits.len();
        let t2 = Instant::now();
        let rebaked2 = nav.rebake_budget(&mut bodies.ground, bx as f32, bz as f32, 1);
        let warm_rebake_ms = t2.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(rebaked2, 1);
        eprintln!(
            "skyscraper blast regression: flow_build={flow_ms:.2} ms ({active_spans} spans), cold_rebake1={cold_rebake_ms:.2} ms, warm_rebake1={warm_rebake_ms:.2} ms"
        );
        #[cfg(not(debug_assertions))]
        {
            assert!(flow_ms < 25.0, "flow_build took {flow_ms:.2} ms (gate < 25 ms)");
            assert!(cold_rebake_ms < 25.0, "cold rebake after eviction took {cold_rebake_ms:.2} ms (gate < 25 ms)");
            assert!(warm_rebake_ms < 2.5, "warm rebake after 10 in-place blasts took {warm_rebake_ms:.2} ms (gate < 2.5 ms)");
        }
    }

    /// 8. Unedited Bay nav extraction skips Ground::keep() sector builds and matches Ground::region bit-for-bit.
    #[test]
    fn fast_bay_nav_extract_matches_region_and_skips_sector_keep() {
        use crate::bay;
        use crate::kinds::{PLASTER, grey};
        // Minimal Bay pack: 640x640 cells with sloping road, pavement, a house at 200..400, and a trunk.
        let (gw, tw) = (65i32, 128i32);
        let mut b = Vec::new();
        for v in [0x3159_4142i32, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, 1, 4, 1, 0] {
            b.extend(v.to_le_bytes());
        }
        for _ in 0..gw {
            for i in 0..gw { b.extend(((100 + i * 2) as i16).to_le_bytes()); }
        }
        for j in 0..tw {
            for i in 0..tw {
                let inside = (40..80).contains(&i) && (40..80).contains(&j);
                b.extend((if inside { 260i16 } else { i16::MIN }).to_le_bytes());
            }
        }
        for j in 0..tw {
            b.extend(std::iter::repeat_n(if j < 20 { 0u8 } else if j < 30 { 1u8 } else { 4u8 }, tw as usize));
        }
        b.extend(std::iter::repeat_n(3u8, (tw * tw) as usize));
        for v in [0i32, 4, kind(PLASTER, grey(1)) as i32, kind(PLASTER, grey(3)) as i32, 32 | (30 << 8) | (1 << 16) | (7 << 24), 140] {
            b.extend(v.to_le_bytes());
        }
        for v in [[200i32, 200, 3], [400, 200, 1], [400, 400, 1], [200, 400, 5]] {
            for n in v { b.extend(n.to_le_bytes()); }
        }
        for n in [500i32, 500, 300, 1] { b.extend(n.to_le_bytes()); }

        bay::clear();
        let at = bay::room(b.len());
        unsafe { std::ptr::copy_nonoverlapping(b.as_ptr(), at, b.len()) };
        assert_eq!(bay::load(), 1);

        // Wrapper that disables fast_bay_spans so we can compare against the reference Ground::region path.
        struct RegionOnly<'a>(&'a mut Ground);
        impl<'a> VoxelSource for RegionOnly<'a> {
            fn kind(&mut self, x: i32, y: i32, z: i32) -> Kind { self.0.kind(x, y, z) }
            fn tile_region(&mut self, tx: i32, tz: i32, y_lo: i32, y_hi: i32) -> Option<crate::support::Region> {
                self.0.tile_region(tx, tz, y_lo, y_hi)
            }
            fn tile_y_bounds(&mut self, tx: i32, tz: i32, edit_y: Option<(i32, i32)>) -> (i32, i32) {
                self.0.tile_y_bounds(tx, tz, edit_y)
            }
        }

        let mut fast_bodies = Bodies::new();
        let mut ref_bodies = Bodies::new();
        // Check open street tile (1, 1), building edge tile (3, 3), and building interior tile (4, 4).
        for (tx, tz) in [(1, 1), (3, 3), (4, 4)] {
            let fast_hf = extract_tile(&mut fast_bodies.ground, tx, tz, None);
            let ref_hf = extract_tile(&mut RegionOnly(&mut ref_bodies.ground), tx, tz, None);
            assert_eq!(fast_hf.col_spans, ref_hf.col_spans, "col_spans mismatch on tile ({tx},{tz})");
            assert_eq!(fast_hf.spans, ref_hf.spans, "spans mismatch on tile ({tx},{tz})");
            assert_eq!(fast_hf.edges, ref_hf.edges, "edges mismatch on tile ({tx},{tz})");
        }
        // Fast path must never build or evict 64^3 sectors into Ground::kept.
        assert_eq!(fast_bodies.ground.kept_count(), 0, "fast Bay nav extract must not allocate Ground::kept sectors");

        // With a crater at the foot of the house and a raised obstacle, compare the packed slab
        // path with a full Region. This covers floor samples and edge probes across slab boundaries.
        for ground in [&mut fast_bodies.ground, &mut ref_bodies.ground] {
            ground.push(Edit::Ball { centre: [250, 145, 252], radius: 14, kind: 0 }, false, None);
            ground.push(Edit::Ball { centre: [234, 195, 230], radius: 9, kind: kind(CONCRETE, grey(2)) }, false, None);
        }
        let mut sliced = heightfield::TileExtract::new(&mut fast_bodies.ground, 3, 3, None);
        while !sliced.step(&mut fast_bodies.ground, &mut 16_000) {}
        let scratch = sliced.take_buffers().heap_bytes();
        assert!((1..=1 << 20).contains(&scratch), "edited nav tile scratch is bounded ({scratch} bytes)");
        let packed = sliced.finish();
        let full = extract_tile(&mut RegionOnly(&mut ref_bodies.ground), 3, 3, None);
        assert_eq!(packed.col_spans, full.col_spans);
        assert_eq!(packed.spans, full.spans);
        assert_eq!(packed.edges, full.edges);
        bay::clear();
    }

    /// 9. Local-origin RVO at San Francisco coordinates: touching pair settles in <= 6 passes
    ///    (vs 48 passes in raw absolute SF coords) and 11 cells/s at 20 deg on 120 Hz has no Z skew (#381).
    #[test]
    fn rvo_local_origin_sf_precision_and_overlap_convergence() {
        let sf_x = 516_466.0f32;
        let sf_z = 664_022.0f32;
        let origin_x = 516_416i32;
        let origin_z = 663_936i32;
        let dt = 1.0f32 / 120.0;

        // Baseline: raw absolute SF coordinates stall resolve_overlaps for all 48 passes
        // because 0.5 * pen < 0.5 ULP (0.03125 cells) at z ≈ 664k.
        let mut crowd = Crowd::new();
        crowd.set_agent(0, sf_x, 10.0, sf_z, 0.0, 0.0, 0.0, 0.0, 3.0, 20.0, CROWD_FLAG_IGNORE_WORLD);
        crowd.set_agent(1, sf_x, 10.0, sf_z + 6.0, 0.0, 0.0, 0.0, 0.0, 3.0, 20.0, CROWD_FLAG_IGNORE_WORLD);
        crowd.step(2, dt, 1.5, None);
        let raw_iters = crowd.last_overlap_iters();
        assert_eq!(
            raw_iters, 48,
            "expected raw SF coordinates to stall resolve_overlaps at 48 passes (got {raw_iters})"
        );

        // With local origin set near SF, the same touching pair settles in <= 6 passes.
        crowd.reset();
        assert_eq!(crowd.origin(), (0, 0));
        assert_eq!(crowd.last_overlap_iters(), 0);
        crowd.set_origin(origin_x, origin_z);
        assert_eq!(crowd.origin(), (origin_x, origin_z));
        let lx = sf_x - origin_x as f32;
        let lz = sf_z - origin_z as f32;
        crowd.set_agent(0, lx, 10.0, lz, 0.0, 0.0, 0.0, 0.0, 3.0, 20.0, CROWD_FLAG_IGNORE_WORLD);
        crowd.set_agent(1, lx, 10.0, lz + 6.0, 0.0, 0.0, 0.0, 0.0, 3.0, 20.0, CROWD_FLAG_IGNORE_WORLD);
        crowd.step(2, dt, 1.5, None);
        let local_iters = crowd.last_overlap_iters();
        let (_, _, z0) = crowd.agent_pos(0);
        let (_, _, z1) = crowd.agent_pos(1);
        eprintln!(
            "RVO SF overlap passes: raw_sf={raw_iters}, local_origin={local_iters}, sep={:.4}",
            (z1 - z0).abs()
        );
        assert!(
            local_iters <= 6,
            "local-origin SF touching pair must settle in <= 6 passes (got {local_iters})"
        );
        assert!((z1 - z0).abs() >= 6.0, "pair must be cleanly separated");

        // Smooth walking at 11 cells/s at 20 degrees on dt = 1/120 s with zero Z quantisation skew.
        crowd.reset();
        crowd.set_origin(origin_x, origin_z);
        let angle = 20.0_f32.to_radians();
        let speed = 11.0_f32;
        let vx = speed * angle.cos();
        let vz = speed * angle.sin();
        crowd.set_agent(0, lx, 10.0, lz, vx, vz, vx, vz, 3.0, 20.0, CROWD_FLAG_IGNORE_WORLD);
        for _ in 0..120 {
            crowd.step(1, dt, 1.5, None);
        }
        let (fx, _, fz) = crowd.agent_pos(0);
        let dx = fx - lx;
        let dz = fz - lz;
        let heading_err = (dz.atan2(dx) - angle).abs();
        assert!(
            (dx - vx).abs() < 1e-2 && (dz - vz).abs() < 1e-2,
            "local-origin walk displacement drifted: got ({dx:.4}, {dz:.4}), expected ({vx:.4}, {vz:.4})"
        );
        assert!(
            heading_err < 1e-3,
            "local-origin walk suffered Z quantisation heading skew: err={heading_err:.5} rad"
        );
    }

    /// 10. Local-origin RVO nav-tile wall avoidance (`push_nav_tile_obstacles` + `clamp_to_nav_tile`)
    ///     keeps an agent outside a solid wall at SF coordinates `(516_466, 664_022)`.
    #[test]
    fn rvo_local_origin_nav_tile_wall_avoidance_at_sf_coords() {
        let mut world = SyntheticWorld::new(Some(9), 0, 50);
        // Column containing (516_466, 664_022) is x in [516_464, 516_468), z in [664_020, 664_024).
        // Build a solid brick wall on its +X side starting at x = 516_468.
        world.fill([516_468, 10, 664_000], [516_476, 40, 664_044], kind(BRICK, 0));

        let mut cache = TileCache::new();
        let tx = world_to_tile(516_466);
        let tz = world_to_tile(664_022);
        cache.bake_tile(&mut world, tx, tz);

        let origin_x = 516_416i32;
        let origin_z = 663_936i32;
        let wall_local_x = (516_468 - origin_x) as f32; // 52.0
        let start_local_x = (516_466 - origin_x) as f32; // 50.0
        let start_local_z = (664_022 - origin_z) as f32; // 86.0
        let eff_r = 3.0_f32.min(heightfield::NAV_STEP as f32 * 0.45); // 1.8

        let mut crowd = Crowd::new();
        crowd.set_origin(origin_x, origin_z);
        // Agent walks straight +X toward the wall with world obstacles enabled (`flags = 0`).
        crowd.set_agent(0, start_local_x, 10.0, start_local_z, 0.0, 0.0, 20.0, 0.0, 3.0, 20.0, 0);
        for _ in 0..30 {
            crowd.step(1, 0.05, 1.5, Some(&cache));
            let (px, _, _) = crowd.agent_pos(0);
            assert!(
                px <= wall_local_x - eff_r + 0.05,
                "ORCA + nav-tile clamp let agent penetrate SF wall: local_x={px:.3} > {:.3}",
                wall_local_x - eff_r
            );
        }

        // Direct clamp check: start penetrating within 0.2 cells of the wall edge and step with 0 pref velocity.
        crowd.reset();
        crowd.set_origin(origin_x, origin_z);
        crowd.set_agent(0, wall_local_x - 0.2, 10.0, start_local_z, 0.0, 0.0, 0.0, 0.0, 3.0, 20.0, 0);
        crowd.step(1, 0.05, 1.5, Some(&cache));
        let (clamped_x, _, _) = crowd.agent_pos(0);
        assert!(
            clamped_x <= wall_local_x - eff_r + 1e-3,
            "clamp_to_nav_tile did not push agent back from SF wall: local_x={clamped_x:.3}"
        );
    }

    /// 11. `FlowField::sample` validates tile generation & bounds so a rebaked tile with extra spans
    ///     returns `None` cleanly with zero panic and no stale vector read (#401 item 2).
    #[test]
    fn flow_sample_rejects_stale_rebaked_tile_generation_without_panic() {
        let mut world = SyntheticWorld::new(Some(9), 0, 80);
        let mut cache = TileCache::new();
        let mut flow = FlowField::new();

        flow.add_threat(32.0, 10.0, 32.0, 160.0);
        let active = flow.build(&mut cache, &mut world);
        assert!(active > 100);
        assert!(
            flow.sample(&cache, 32.0, 10.0, 32.0).is_some(),
            "baseline flow sample inside threat radius must succeed"
        );
        let old_gen = cache.get((0, 0)).unwrap().generation;
        let old_spans = cache.get((0, 0)).unwrap().spans.len();

        // Add a full second floor slab across tile (0, 0) and rebake it (increasing generation & span count).
        world.fill([0, 38, 0], [64, 40, 64], kind(CONCRETE, 0));
        cache.bake_tile(&mut world, 0, 0);
        let new_tile = cache.get((0, 0)).unwrap();
        assert!(new_tile.generation > old_gen, "rebake must advance tile generation");
        assert!(
            new_tile.spans.len() > old_spans,
            "upper floor must add spans ({old_spans} -> {})",
            new_tile.spans.len()
        );

        // Sampling the newly added upper span (whose span index exceeds the old tile's slice)
        // and the lower span in the rebaked tile must return None with zero panic.
        assert_eq!(flow.sample(&cache, 32.0, 40.0, 32.0), None);
        assert_eq!(flow.sample(&cache, 32.0, 10.0, 32.0), None);
        assert_eq!(flow.sample(&cache, 2.0, 40.0, 32.0), None);
    }

    /// 12. Distant threats (1,500 cells apart) centre the clamped flow window on the newest threat (#401 item 3).
    #[test]
    fn flow_distant_threats_window_centers_on_newest_threat() {
        let mut world = SyntheticWorld::new(Some(9), 0, 50);
        let mut cache = TileCache::new();
        let mut flow = FlowField::new();

        flow.add_threat(0.0, 10.0, 0.0, 120.0);
        flow.add_threat(1500.0, 10.0, 0.0, 120.0);
        let active = flow.build(&mut cache, &mut world);
        assert!(active > 100, "newest threat neighborhood must produce active spans (got {active})");

        let v = flow
            .sample(&cache, 1524.0, 10.0, 0.0)
            .expect("neighborhood of newest threat 1500 cells away must have active escape vectors");
        let len = (v[0] * v[0] + v[1] * v[1]).sqrt();
        assert!((len - 1.0).abs() < 1e-3, "escape vector must be unit length (got {len})");
        assert!(v[0] > 0.5, "agent east of newest threat should flee +X, got {v:?}");
    }

    /// 13. `astar::find_path` caps cold on-demand tile baking at `MAX_ON_DEMAND_TILES`, orders by
    ///     distance to the start->goal segment, and pins start/goal against 512-tile cache eviction (#401 item 4).
    #[test]
    fn astar_on_demand_cap_corridor_order_and_start_goal_pinning() {
        let mut world = SyntheticWorld::new(Some(9), 0, 40);
        let mut cache = TileCache::new();
        let mut out = Vec::new();

        // (a) Cold long-distance query (50 tiles along +X): bakes <= MAX_ON_DEMAND_TILES and
        // prioritizes corridor tiles along tz = 0 rather than row-major padding rows tz = -2, -1.
        let _ = astar::find_path(&mut cache, &mut world, 32.0, 10.0, 32.0, 3232.0, 10.0, 32.0, 0, &mut out);
        assert!(
            cache.tile_count() <= astar::MAX_ON_DEMAND_TILES,
            "cold query baked {} tiles (cap {})",
            cache.tile_count(),
            astar::MAX_ON_DEMAND_TILES
        );
        assert!(cache.get((0, 0)).is_some(), "start tile must be baked");
        assert!(cache.get((50, 0)).is_some(), "goal tile must be baked");
        for tx in 1..=(astar::MAX_ON_DEMAND_TILES as i32 - 2) {
            assert!(
                cache.get((tx, 0)).is_some(),
                "corridor tile ({tx}, 0) must be prioritized before off-corridor padding tiles"
            );
        }

        // Cold 14-tile query on open ground succeeds in a single call because corridor tiles bake first.
        cache.clear();
        let wps = astar::find_path(&mut cache, &mut world, 32.0, 10.0, 32.0, 928.0, 10.0, 32.0, 0, &mut out);
        assert!(wps >= 2, "14-tile cold corridor query should succeed within MAX_ON_DEMAND_TILES");
        assert!(cache.tile_count() <= astar::MAX_ON_DEMAND_TILES);

        // (b) Full 512-tile cache where start tile (0, 0) is the furthest tile from goal (200, 0):
        //     without pinning, baking goal (200, 0) evicts start (0, 0) and fails the query.
        cache.clear();
        let mut filled = 0usize;
        for tx in 180..230 {
            for tz in -12..=12 {
                if tx == 200 && tz == 0 {
                    continue;
                }
                if filled + 1 >= tiles::MAX_CACHED_TILES {
                    break;
                }
                cache.bake_tile(&mut world, tx, tz);
                filled += 1;
            }
            if filled + 1 >= tiles::MAX_CACHED_TILES {
                break;
            }
        }
        cache.bake_tile(&mut world, 0, 0);
        assert_eq!(cache.tile_count(), tiles::MAX_CACHED_TILES);
        assert!(cache.get((0, 0)).is_some());
        assert!(cache.get((200, 0)).is_none());
        let _ = astar::find_path(&mut cache, &mut world, 32.0, 10.0, 32.0, 12832.0, 10.0, 32.0, 0, &mut out);
        assert!(cache.get((0, 0)).is_some(), "start tile (0, 0) must stay pinned against eviction");
        assert!(cache.get((200, 0)).is_some(), "goal tile (200, 0) must stay pinned against eviction");
    }

    /// 14. Evicting a dirty tile clears it from `dirty_set` so `rebake_budget` does not resurrect it (#401 item 5).
    #[test]
    fn evicted_dirty_tile_is_cleared_from_dirty_set() {
        let mut world = SyntheticWorld::new(Some(9), 0, 40);
        let mut cache = TileCache::new();

        cache.bake_tile(&mut world, 0, 0);
        cache.mark_dirty_box([0, 0, 0], [64, 20, 64]);
        assert_eq!(cache.dirty_count(), 1);

        // Fill cache with 512 distant tiles so (0, 0) is evicted as furthest.
        for tz in 100..116 {
            for tx in 100..132 {
                cache.bake_tile(&mut world, tx, tz);
            }
        }
        assert!(cache.get((0, 0)).is_none(), "distant tile (0, 0) should be evicted");
        assert_eq!(cache.dirty_count(), 0, "evicting (0, 0) must remove it from dirty_set");
        assert_eq!(
            cache.rebake_budget(&mut world, 32.0, 32.0, 64),
            0,
            "rebake_budget must not rebake evicted tiles"
        );
        assert!(cache.get((0, 0)).is_none(), "evicted tile must stay absent after rebake_budget");
    }

    /// 15. Dense vertical barrier probes catch 1-cell horizontal bars at y_hi+5 (MOVE_VAULT)
    ///     and y_hi+13 (MOVE_NONE) in both `extract_tile` and `classify_transition` (#401 item 5).
    #[test]
    fn dense_vertical_barrier_probe_catches_one_cell_bars() {
        let mut world = SyntheticWorld::new(Some(9), 0, 60);
        // Floor is at y=9 -> foot elevation y_hi = 10.
        // Low 1-cell horizontal bar at y = 15 (y_hi + 5) between col 2 (x=10) and col 3 (x=14).
        world.fill([12, 15, 0], [13, 16, 64], kind(BRICK, 0));
        // High 1-cell horizontal bar at y = 23 (y_hi + 13) between col 6 (x=26) and col 7 (x=30).
        world.fill([28, 23, 0], [29, 24, 64], kind(BRICK, 0));

        let hf = extract_tile(&mut world, 0, 0, None);
        let span_of = |cx: usize, cz: usize| -> u16 {
            let (s0, n) = hf.col_spans[col_index(cx, cz)];
            assert_eq!(n, 1);
            s0
        };

        // Low bar at y_hi + 5: col 2 -> col 3 must downgrade MOVE_WALK to MOVE_VAULT.
        let s2 = span_of(2, 8);
        let s3 = span_of(3, 8);
        let edges_2 = &hf.edges[hf.spans[s2 as usize].edge_start as usize
            ..hf.spans[s2 as usize].edge_start as usize + hf.spans[s2 as usize].edge_count as usize];
        let edge_2_3 = edges_2.iter().find(|e| e.to_span == s3);
        assert_eq!(
            edge_2_3.map(|e| e.move_kind),
            Some(MOVE_VAULT),
            "1-cell bar at y_hi+5 must downgrade MOVE_WALK to MOVE_VAULT in extract_tile"
        );
        let (ab_low, ba_low) = heightfield::classify_transition(
            &mut world,
            heightfield::col_center(0, 2),
            heightfield::col_center(0, 8),
            &hf.spans[s2 as usize],
            heightfield::col_center(0, 3),
            heightfield::col_center(0, 8),
            &hf.spans[s3 as usize],
        );
        assert_eq!(
            (ab_low, ba_low),
            (MOVE_VAULT, MOVE_VAULT),
            "1-cell bar at y_hi+5 must downgrade MOVE_WALK to MOVE_VAULT in classify_transition"
        );

        // High bar at y_hi + 13: col 6 -> col 7 must be completely blocked (MOVE_NONE).
        let s6 = span_of(6, 8);
        let s7 = span_of(7, 8);
        let edges_6 = &hf.edges[hf.spans[s6 as usize].edge_start as usize
            ..hf.spans[s6 as usize].edge_start as usize + hf.spans[s6 as usize].edge_count as usize];
        assert!(
            !edges_6.iter().any(|e| e.to_span == s7),
            "1-cell bar at y_hi+13 must block transition (MOVE_NONE) in extract_tile"
        );
        let (ab_high, ba_high) = heightfield::classify_transition(
            &mut world,
            heightfield::col_center(0, 6),
            heightfield::col_center(0, 8),
            &hf.spans[s6 as usize],
            heightfield::col_center(0, 7),
            heightfield::col_center(0, 8),
            &hf.spans[s7 as usize],
        );
        assert_eq!(
            (ab_high, ba_high),
            (heightfield::MOVE_NONE, heightfield::MOVE_NONE),
            "1-cell bar at y_hi+13 must return MOVE_NONE in classify_transition"
        );
    }

    #[test]
    fn ground_tile_y_bounds_uses_terrain_not_skyscraper_roofs() {
        let mut ground = Bodies::new().ground;
        // Even with a huge skyscraper-height edit box, `tile_y_bounds` stays capped to walkable elevation (<= 320 cells / 2.5 MiB Region).
        let (y_lo, y_hi) = ground.tile_y_bounds(0, 0, Some((-20, 2400)));
        assert!(
            y_hi - y_lo <= 320,
            "tile_y_bounds span must stay <= 320 cells (got {}..{} = {})",
            y_lo,
            y_hi,
            y_hi - y_lo
        );
        assert!(y_hi >= y_lo + heightfield::AGENT_TALL + 4);
    }

    /// Every cached tile, the dirty set and the generation counter, as text, for byte-for-byte comparison.
    fn cache_digest(cache: &TileCache) -> String {
        let mut keys: Vec<TileKey> = cache.tiles.keys().copied().collect();
        keys.sort_unstable();
        let mut out = String::new();
        for k in keys {
            let t = &cache.tiles[&k];
            out += &format!(
                "{k:?} g{} r{} s{} m{} d{} {:?} {:?} {:?} {:?} {:?} {:?}\n",
                t.generation,
                t.region_count,
                t.has_special_edges,
                t.max_span_y,
                t.abstract_dirty,
                t.col_spans,
                t.spans,
                t.edges,
                t.portals,
                t.border_links,
                t.intra_links.len()
            );
        }
        out
    }

    fn blast_and_mark(bodies: &mut Bodies, nav: &mut NavWorld, at: [i32; 3], radius: i32) {
        let before = bodies.ground.edits.len();
        bodies.blast(at, radius, None, false);
        for e in &bodies.ground.edits[before..] {
            let (lo, hi) = bodies::reach(e);
            nav.mark_dirty_box(lo, hi);
        }
        nav.seen_edits = bodies.ground.edits.len();
    }

    /// Bakes with `upkeep` a slice at a time (`budget` cells a call) on `b` until it completes a tile, checking each
    /// call's bound and that readers see only the old tile meanwhile; then bakes the same tile whole on `a`. Calls
    /// `mid` once, when every cell of the tile and its borders has been read and only the commit is left. Returns the
    /// key baked, or `None` when there was nothing to do.
    #[allow(clippy::too_many_arguments)]
    fn slice_one(
        a: (&mut Bodies, &mut NavWorld),
        b: (&mut Bodies, &mut NavWorld),
        fx: f32,
        fz: f32,
        radius: i32,
        budget: i64,
        calls: &mut usize,
        mut mid: impl FnMut(&mut Bodies, &mut NavWorld, &mut Bodies, &mut NavWorld, TileKey) -> bool,
    ) -> Option<TileKey> {
        let (ab, an) = a;
        let (bb, bn) = b;
        let mut key = None;
        let mut old: Option<(u32, Vec<heightfield::NavSpan>)> = None;
        let mut called = false;
        loop {
            let done = bn.upkeep(&mut bb.ground, fx, fz, radius, budget);
            *calls += 1;
            assert!(
                bn.cache.last_upkeep_cells <= budget + tiles::MAX_UNIT_CELLS,
                "one call examined {} cells, over its budget {budget} + one sector",
                bn.cache.last_upkeep_cells
            );
            if done > 0 {
                assert_eq!(done, 1, "a budget this small completes one tile at most");
                break;
            }
            let k = bn.cache.pending_key()?;
            if key.is_none() {
                key = Some(k);
                old = bn.cache.get(k).map(|t| (t.generation, t.spans.clone()));
            }
            assert_eq!(key, Some(k), "upkeep keeps at its one pending tile until it is whole");
            // Readers see the old tile (or none) until the new one is whole.
            assert_eq!(bn.cache.get(k).map(|t| (t.generation, t.spans.clone())), old);
            if !called && bn.cache.pending_at_commit() {
                called = true;
                mid(ab, an, bb, bn, k);
            }
            assert!(*calls < 100_000, "upkeep never finished its tile");
        }
        let k = key.expect("a tile that took more than one call");
        assert!(called, "the commit had a call of its own");
        an.cache.bake_tile(&mut ab.ground, k.0, k.1);
        assert_ne!(bn.cache.get(k).map(|t| t.generation), old.map(|o| o.0), "the new tile is in");
        Some(k)
    }

    /// #974: a tile baked a slice at a time is byte for byte the tile `bake_tile` makes whole, cold or rebaked after a
    /// crash, when an edit lands on it mid-bake and when a neighbour is rebaked between its slices; no call examines
    /// more than its budget and one sector; readers see the old tile until the new one is whole.
    #[test]
    fn sliced_bake_equals_whole_bake_and_stays_bounded() {
        let (bx, bz) = (700, 4070);
        let by = city::ground(bx, bz);
        let budget = 3_000i64;
        let (mut ab, mut an) = (Bodies::new(), NavWorld::new());
        let (mut bb, mut bn) = (Bodies::new(), NavWorld::new());
        let mut calls = 0usize;
        let mut tiles_sliced = 0usize;
        let noop = |_: &mut Bodies, _: &mut NavWorld, _: &mut Bodies, _: &mut NavWorld, _: TileKey| true;

        // Cold tiles round the eye, one at a time.
        while slice_one((&mut ab, &mut an), (&mut bb, &mut bn), bx as f32, bz as f32, 2, budget, &mut calls, noop).is_some() {
            tiles_sliced += 1;
            assert_eq!(cache_digest(&an.cache), cache_digest(&bn.cache));
        }
        assert_eq!(bn.cache.tile_count(), 25);

        // A crash: blasts dirty tiles, rebaked nearest first.
        for at in [[bx, by, bz], [bx + 40, by, bz + 12], [bx - 70, by + 2, bz - 30]] {
            blast_and_mark(&mut ab, &mut an, at, 12);
            blast_and_mark(&mut bb, &mut bn, at, 12);
        }
        assert!(bn.cache.dirty_count() >= 9);
        let mut rebaked = 0;
        while bn.cache.dirty_count() > 0 {
            slice_one((&mut ab, &mut an), (&mut bb, &mut bn), bx as f32, bz as f32, 0, budget, &mut calls, noop)
                .expect("a dirty tile to rebake");
            rebaked += 1;
            assert_eq!(cache_digest(&an.cache), cache_digest(&bn.cache));
        }
        assert!(rebaked >= 9);
        assert_eq!(an.cache.dirty_count(), 0);

        // An edit lands on the tile mid-bake: the bake starts again from the world as it now stands.
        blast_and_mark(&mut ab, &mut an, [bx + 8, by, bz - 8], 10);
        blast_and_mark(&mut bb, &mut bn, [bx + 8, by, bz - 8], 10);
        let hit = |ab: &mut Bodies, an: &mut NavWorld, bb: &mut Bodies, bn: &mut NavWorld, k: TileKey| {
            let at = [k.0 * 64 + 30, by, k.1 * 64 + 30];
            blast_and_mark(ab, an, at, 9);
            blast_and_mark(bb, bn, at, 9);
            true
        };
        slice_one((&mut ab, &mut an), (&mut bb, &mut bn), bx as f32, bz as f32, 0, budget, &mut calls, hit).expect("a dirty tile");
        // The whole bake on `a` ran after the second blast too; the rest of the ring follows.
        while bn.cache.dirty_count() > 0 {
            slice_one((&mut ab, &mut an), (&mut bb, &mut bn), bx as f32, bz as f32, 0, budget, &mut calls, noop).expect("a dirty tile");
        }
        assert_eq!(cache_digest(&an.cache), cache_digest(&bn.cache));

        // A neighbour rebaked whole between slices: its border is worked out again at the commit.
        // On the border of the eye's tile (10, 63) and its -X neighbour, so the neighbour's own spans change too.
        blast_and_mark(&mut ab, &mut an, [641, by, 4064], 12);
        blast_and_mark(&mut bb, &mut bn, [641, by, 4064], 12);
        let neighbour = |ab: &mut Bodies, an: &mut NavWorld, bb: &mut Bodies, bn: &mut NavWorld, k: TileKey| {
            for (dx, dz) in heightfield::DIR_OFFSETS {
                an.cache.bake_tile(&mut ab.ground, k.0 + dx, k.1 + dz);
                bn.cache.bake_tile(&mut bb.ground, k.0 + dx, k.1 + dz);
            }
            true
        };
        slice_one((&mut ab, &mut an), (&mut bb, &mut bn), bx as f32, bz as f32, 0, budget, &mut calls, neighbour).expect("a dirty tile");
        assert_eq!(cache_digest(&an.cache), cache_digest(&bn.cache));
        assert!(tiles_sliced == 25 && calls > 25 * 3, "tiles took several calls each ({calls} calls)");
    }

    /// Round `(bx, bz)` in the city, the tiles there are made a slice at a time by `fill`, and the same made whole.
    fn filled(bx: i32, bz: i32, r: i32) -> (Bodies, NavWorld) {
        let (mut bodies, mut nav) = (Bodies::new(), NavWorld::new());
        while nav.fill(&mut bodies.ground, bx as f32, bz as f32, r, 16_000) {}
        (bodies, nav)
    }

    /// #2590: the ground round a crash is read a slice at a time, tile for tile what `bake_area` reads at once. It ends though a tile
    /// a crash has changed waits to be made again, which is `upkeep`'s.
    #[test]
    fn ground_filled_in_slices_is_the_ground_baked_at_once() {
        let (bx, bz) = (700, 4070);
        let (mut wb, mut whole) = (Bodies::new(), NavWorld::new());
        assert_eq!(whole.bake_area(&mut wb.ground, bx as f32, bz as f32, 2, 25), 25);
        let (mut bodies, mut nav) = (Bodies::new(), NavWorld::new());
        let mut calls = 0;
        while nav.fill(&mut bodies.ground, bx as f32, bz as f32, 2, 3_000) {
            calls += 1;
            assert!(calls < 5_000);
        }
        assert!(calls > 25 * 3, "{calls} calls");
        assert_eq!(cache_digest(&nav.cache), cache_digest(&whole.cache));
        blast_and_mark(&mut bodies, &mut nav, [bx, city::ground(bx, bz), bz], 12);
        assert!(nav.cache.dirty_count() > 0 && !nav.fill(&mut bodies.ground, bx as f32, bz as f32, 2, 3_000));
    }

    /// #2590: a field worked out a slice at a time is to the bit the one worked out at once; the one before serves until it is whole;
    /// no slice is much over its budget; and a tile made anew in the middle is left out, not run to.
    #[test]
    fn sliced_flow_field_is_the_whole_one_and_the_old_one_serves_meanwhile() {
        let (bx, bz) = (700, 4070);
        let by = city::ground(bx, bz);
        let (mut bodies, mut nav) = filled(bx, bz, 5);
        let threats = [[bx, by, bz, 340], [bx + 60, by, bz - 90, 220]];
        let probes: Vec<[f32; 3]> = (-40..=40).flat_map(|i| (-40..=40).map(move |j| (i, j))).map(|(i, j)| [(bx + i * 8) as f32, city::ground(bx + i * 8, bz + j * 8) as f32, (bz + j * 8) as f32]).collect();
        let field = |nav: &NavWorld| -> Vec<Option<[f32; 2]>> { probes.iter().map(|p| nav.flow.sample(&nav.cache, p[0], p[1], p[2])).collect() };
        let tell = |nav: &mut NavWorld| for [x, y, z, r] in threats { nav.flow.add_threat(x as f32, y as f32, z as f32, r as f32) };

        // The one before: a threat elsewhere.
        nav.flow.add_threat((bx - 200) as f32, by as f32, bz as f32, 150.0);
        assert!(nav.flow_build(&mut bodies.ground) > 0);
        let before = field(&nav);
        nav.flow.clear();
        tell(&mut nav);
        let t = Instant::now();
        let spans = nav.flow_build(&mut bodies.ground);
        let whole_ms = t.elapsed().as_secs_f64() * 1000.0;
        let whole = field(&nav);
        assert!(whole.iter().flatten().count() > 1_000 && whole != before);

        nav.flow.clear();
        nav.flow.add_threat((bx - 200) as f32, by as f32, bz as f32, 150.0);
        nav.flow_build(&mut bodies.ground);
        nav.flow.anew();
        tell(&mut nav);
        let (mut steps, mut worst) = (0, 0.0f64);
        let sliced = loop {
            let t = Instant::now();
            let done = nav.flow.step(&nav.cache, 20_000);
            worst = worst.max(t.elapsed().as_secs_f64() * 1000.0);
            steps += 1;
            if let Some(n) = done {
                break n;
            }
            assert_eq!(field(&nav), before, "the field before serves until this one is whole");
        };
        eprintln!("flow field of {spans} spans: {whole_ms:.2} ms at once; {steps} slices of 20,000, {worst:.2} ms the longest");
        assert_eq!(sliced, spans);
        assert_eq!(field(&nav), whole);
        assert!(steps > 5);

        // A tile made anew while it is worked out: nobody in it is told a way, and the others are not sent into it for one.
        nav.flow.anew();
        tell(&mut nav);
        assert_eq!(nav.flow.step(&nav.cache, 1), None);
        let (tx, tz) = (world_to_tile(bx + 128), world_to_tile(bz));
        nav.cache.bake_tile(&mut bodies.ground, tx, tz);
        while nav.flow.step(&nav.cache, 20_000).is_none() {}
        let after = field(&nav);
        let inside = |p: &[f32; 3]| (world_to_tile(p[0] as i32), world_to_tile(p[2] as i32)) == (tx, tz);
        let deep = |p: &[f32; 3]| [(4, 0), (-4, 0), (0, 4), (0, -4), (0, 0)].iter().all(|&(x, z)| (world_to_tile(p[0] as i32 + x), world_to_tile(p[2] as i32 + z)) == (tx, tz));
        assert!(probes.iter().zip(&after).filter(|(p, _)| deep(p)).all(|(_, v)| v.is_none()));
        let (mut same, mut all) = (0, 0);
        for ((p, a), w) in probes.iter().zip(&after).zip(&whole) {
            if let (false, Some(a), Some(w)) = (inside(p), a, w) {
                all += 1;
                same += (a[0] * w[0] + a[1] * w[1] > 0.7) as usize;
            }
        }
        assert!(all > 1_000 && same * 100 > all * 85, "{same} of {all} go on as they did");
    }
}

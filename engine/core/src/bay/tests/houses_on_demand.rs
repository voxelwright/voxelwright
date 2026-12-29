//! Synthetic city benchmarks and contract tests for on-demand house building and hero indexing (#2580).

use super::*;
use crate::houses::{self, Corner, Form, HouseStyle, Look, Ring, Site, Use, Volume, record};
use std::hint::black_box;
use std::time::Instant;

const TOWER_STYLES: [HouseStyle; 6] = [
    HouseStyle::SteppedMasonry,
    HouseStyle::PostwarGrid,
    HouseStyle::DarkOffice,
    HouseStyle::PostmodernStone,
    HouseStyle::GlassCurtain,
    HouseStyle::ResidentialSlab,
];

fn outline(at: &[[i16; 2]], blind: &[u16]) -> Vec<Corner> {
    at.iter()
        .enumerate()
        .map(|(i, &at)| {
            let blind = blind.get(i).copied().unwrap_or(0);
            Corner { at, ground: (i as i16 % 3) * 20, blind, street: blind == 0 }
        })
        .collect()
}

fn crooked() -> Vec<Corner> {
    outline(
        &[[0, 0], [1200, 0], [1500, 300], [1500, 900], [700, 1300], [0, 900]],
        &[0, 0, 0, 0, 0, 300],
    )
}

fn synthetic_tower(index: usize) -> Site {
    let style = TOWER_STYLES[index % TOWER_STYLES.len()];
    let variant = ((index / TOWER_STYLES.len()) % 3 + 1) as u8;
    let cols = 200usize;
    let gx = (index % cols) as i32;
    let gz = (index / cols) as i32;
    // 60 m (600 cells = 6,000 cm) block spacing: lots ~37.5 m x 32.5 m with 22.5 m empty streets between.
    let cx_cells = 10_000 + gx * 600;
    let cz_cells = 10_000 + gz * 600;
    let rings = vec![
        Ring::new(vec![crooked()]).unwrap(),
        Ring::new(vec![outline(
            &[[200, 200], [1100, 200], [1300, 400], [1300, 800], [700, 1100], [200, 800]],
            &[],
        )])
        .unwrap(),
        Ring::new(vec![outline(
            &[[500, 400], [900, 400], [900, 700], [500, 700]],
            &[],
        )])
        .unwrap(),
    ];
    let volumes = vec![
        Volume { ring: 0, usage: Use::Rooms, top: 420 },
        Volume { ring: 1, usage: Use::Rooms, top: 1310 },
        Volume { ring: 2, usage: Use::Plant, top: 1360 },
    ];
    let mut site = Site::level([cx_cells * 10, cz_cells * 10], 0, 200);
    site.key = record::key([cx_cells, cz_cells], [cx_cells + 375, cz_cells + 325]);
    site.width = 1500;
    site.depth = 1300;
    site.style = style as u8;
    site.seed = 1909u32.wrapping_add((index as u32).wrapping_mul(2654435761));
    site.form = Form::new(Look { variant, ..Look::default() }, rings, volumes).map(Into::into);
    site
}

fn any_house(x: i32, z: i32) -> bool {
    heroes_at(x, z, 1).1 > 0
}

fn encode_city_rules(sites: &[Site]) -> Vec<u8> {
    let mut bytes = PlaceRules::default().encode_wrl1();
    bytes.extend_from_slice(&record::encode(sites));
    let forms: Vec<(u32, &Form)> = sites
        .iter()
        .enumerate()
        .filter_map(|(i, s)| s.form.as_deref().map(|f| (i as u32, f)))
        .collect();
    if !forms.is_empty() {
        bytes.extend_from_slice(&houses::encode_forms(forms.into_iter()));
    }
    bytes
}

/// Returns `(extra_mem_bytes, landmarks_bytes, hero_index_bytes)` AFTER ensuring the spatial
/// `HeroIndex` is materialized (first `heroes_at` builds it lazily without building any house).
fn resident_bytes_with_index() -> (usize, usize, usize) {
    let _ = black_box(heroes_at(10_500, 10_500, 1));
    let index_bytes = STATE.with(|s| s.hero_index.borrow().heap_bytes() + s.near_tiles.borrow().heap_bytes());
    (extra_mem_bytes(), landmarks::heap_bytes(), index_bytes)
}

#[test]
#[ignore]
fn bench_synthetic_city() {
    let counts: Vec<usize> = std::env::var("BENCH_COUNTS")
        .ok()
        .map(|s| s.split(',').filter_map(|v| v.trim().parse().ok()).collect())
        .filter(|v: &Vec<usize>| !v.is_empty())
        .unwrap_or_else(|| vec![12, 2_000, 30_000]);

    for &n in &counts {
        reset();
        crate::fittings::clear();
        let sites: Vec<Site> = (0..n).map(synthetic_tower).collect();
        let rules = encode_city_rules(&sites);
        let wire_bytes = rules.len();

        STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
        let t0 = Instant::now();
        let rc = load_rules();
        let load_ms = t0.elapsed().as_secs_f64() * 1e3;
        assert_eq!(rc, 0, "load_rules failed for n={n}");

        // Warm up once and measure resident memory AFTER the spatial index is built on first query.
        let _ = black_box(heroes_at(10_150, 10_150, 1));
        let (resident_bytes, landmarks_bytes, index_bytes) = resident_bytes_with_index();

        let iters = 50_000usize;
        // Empty street: between blocks (cx + 500, cz + 500 is in the 22.5 m gap)
        let t_empty = Instant::now();
        let mut empty_hits = 0usize;
        for k in 0..iters {
            let idx = k % n;
            let gx = (idx % 200) as i32;
            let gz = (idx / 200) as i32;
            let x = 10_000 + gx * 600 + 500;
            let z = 10_000 + gz * 600 + 500;
            let (_, hn) = heroes_at(black_box(x), black_box(z), 1);
            empty_hits += hn as usize;
        }
        let empty_ns = t_empty.elapsed().as_nanos() as f64 / iters as f64;
        assert_eq!(empty_hits, 0, "empty street probe hit a hero");

        // On a lot: inside the building footprint (cx + 150, cz + 150)
        let t_lot = Instant::now();
        let mut lot_hits = 0usize;
        for k in 0..iters {
            let idx = k % n;
            let gx = (idx % 200) as i32;
            let gz = (idx / 200) as i32;
            let x = 10_000 + gx * 600 + 150;
            let z = 10_000 + gz * 600 + 150;
            let (_, hn) = heroes_at(black_box(x), black_box(z), 1);
            lot_hits += hn as usize;
        }
        let lot_ns = t_lot.elapsed().as_nanos() as f64 / iters as f64;
        assert_eq!(lot_hits, iters, "on-lot probe missed a hero");

        // First-build latency for a tower (sample up to 36 distinct towers across all 6 styles x 3 variants)
        let sample_n = n.min(36);
        let mut build_ms = Vec::with_capacity(sample_n);
        for i in 0..sample_n {
            let t_b = Instant::now();
            let h = black_box(houses::make(&sites[i]));
            build_ms.push(t_b.elapsed().as_secs_f64() * 1e3);
            std::mem::drop(h);
        }
        build_ms.sort_by(f64::total_cmp);
        let med_build = build_ms[build_ms.len() / 2];
        let worst_build = *build_ms.last().unwrap();

        // Also time first query via landmarks::kind_at_world on fresh towers
        let mut query_first_ms = Vec::with_capacity(sample_n);
        for i in 0..sample_n {
            let id = landmarks::HOUSES + i as u32;
            let t_q = Instant::now();
            let k = black_box(landmarks::kind_at_world(id, 15.0, 10.0, 10.0, 15.0, 0.1, [1.0, 0.0]));
            query_first_ms.push(t_q.elapsed().as_secs_f64() * 1e3);
            let _ = k;
        }
        query_first_ms.sort_by(f64::total_cmp);
        let med_q = query_first_ms[query_first_ms.len() / 2];
        let worst_q = *query_first_ms.last().unwrap();

        println!(
            "BENCH n={n:6} | wire={:7.2} MiB | load={:8.2} ms | resident={:8.2} MiB (landmarks={:8.2} MiB, index={:6.2} MiB) | empty={:7.1} ns | lot={:7.1} ns | make_med={:.3} ms make_max={:.3} ms | first_q_med={:.3} ms first_q_max={:.3} ms",
            wire_bytes as f64 / (1024.0 * 1024.0),
            load_ms,
            resident_bytes as f64 / (1024.0 * 1024.0),
            landmarks_bytes as f64 / (1024.0 * 1024.0),
            index_bytes as f64 / (1024.0 * 1024.0),
            empty_ns,
            lot_ns,
            med_build,
            worst_build,
            med_q,
            worst_q,
        );
        reset();
        crate::fittings::clear();
    }
}

/// Promise 1: Loading 30,000 records keeps them resident without building a single House,
/// and lot/let-out/reach/houses_near queries also build zero houses.
#[test]
fn thirty_thousand_records_load_without_building_any() {
    reset();
    crate::fittings::clear();
    let n = 30_000usize;
    let sites: Vec<Site> = (0..n)
        .map(|i| {
            let mut s = Site::level([(10_000 + (i as i32 % 200) * 400) * 10, (10_000 + (i as i32 / 200) * 400) * 10], 0, 200);
            s.key = record::key(
                [10_000 + (i as i32 % 200) * 400, 10_000 + (i as i32 / 200) * 400],
                [10_000 + (i as i32 % 200) * 400 + 180, 10_000 + (i as i32 / 200) * 400 + 210],
            );
            s.style = (i % 11) as u8;
            s.seed = 1909u32.wrapping_add(i as u32);
            s
        })
        .collect();
    let rules = encode_city_rules(&sites);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
    assert_eq!(load_rules(), 0);
    assert_eq!(landmarks::house_count(), n);
    assert_eq!(landmarks::house_built_count(), 0, "no house may be built on load");
    assert_eq!(landmarks::house_total_builds(), 0, "total builds must be 0 on load");
    assert_eq!(landmarks::house_cache_bytes(), 0);

    // Metadata queries must not trigger builds.
    for i in [0usize, 123, 15_000, n - 1] {
        let sort = crate::whole_house(i, 0);
        assert_eq!(sort, f64::from(landmarks::HOUSES + i as u32));
        let wide = crate::whole_house(i, 5);
        let deep = crate::whole_house(i, 6);
        let let_out = crate::whole_house(i, 7);
        assert!(wide > 0.0 && deep > 0.0);
        assert_eq!(let_out == 1.0, sites[i].let_out());
        assert!(landmarks::built_over(sites[i].key));
    }
    let near_n = houses_near(10_000, 10_000, 500);
    assert!(near_n >= 1 && near_n < 20);
    assert_eq!(landmarks::house_built_count(), 0, "metadata and houses_near must not build");
    assert_eq!(landmarks::house_total_builds(), 0);

    // Asking inside one house's reach builds only that one house.
    let id = landmarks::HOUSES + 42;
    let _ = landmarks::kind_at_world(id, 5.0, 5.0, 5.0, 5.0, 0.1, [1.0, 0.0]);
    assert_eq!(landmarks::house_built_count(), 1);
    assert_eq!(landmarks::house_total_builds(), 1);
    reset();
    crate::fittings::clear();
}

/// Promise 2: Determinism across eviction — an evicted and rebuilt house is byte-identical
/// in every sampled cell, quarter-cell, face, lamp, and shop front regardless of ask order.
#[test]
fn eviction_and_rebuild_produce_identical_houses() {
    reset();
    crate::fittings::clear();
    let sites: Vec<Site> = (0..6).map(synthetic_tower).collect();
    let rules = encode_city_rules(&sites);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
    assert_eq!(load_rules(), 0);

    let sample_house = |id: u32| -> (Vec<Kind>, Vec<[f32; 4]>, Vec<[u32; 9]>, Vec<([f32; 2], [f32; 2], [f32; 2], [f32; 2], bool)>) {
        let mut cells = Vec::new();
        for s in [0.1f32, 0.4, 1.6] {
            for u in (1..36).step_by(5) {
                for w in (1..32).step_by(5) {
                    for y in (1..35).step_by(6) {
                        cells.push(landmarks::kind_at_world(
                            id,
                            u as f32 + 0.25,
                            y as f32 + 0.25,
                            y as f32 + 0.25,
                            w as f32 + 0.25,
                            s,
                            [1.0, 0.0],
                        ));
                    }
                }
            }
        }
        let mut lamps = Vec::new();
        for k in 0..256 {
            let Some(l) = landmarks::lamp(id, k) else { break };
            lamps.push(l);
        }
        let mut fronts = Vec::new();
        for k in 0..64 {
            let Some(f) = landmarks::house_front(id, k) else { break };
            // (As bits: a front with no board says so with NaN.)
            fronts.push(f.map(f32::to_bits));
        }
        let mut faces = Vec::new();
        landmarks::house_faces(id, |a, b, n, y, ind, _| faces.push((a, b, n, y, ind)));
        (cells, lamps, fronts, faces)
    };

    let target = landmarks::HOUSES;
    let before = sample_house(target);
    assert!(before.0.iter().any(|&k| k != 0), "tower must have solid cells");
    assert!(!before.2.is_empty(), "tower must have shop fronts");
    assert!(!before.3.is_empty(), "tower must have wall faces");

    // Force eviction by tightening the byte budget to 1 byte (every build evicts immediately),
    // then access other houses in reverse order, then restore a normal budget and re-sample.
    let saved_budget = landmarks::house_budget_bytes();
    landmarks::set_house_budget(1);
    assert_eq!(landmarks::house_built_count(), 0);
    assert_eq!(landmarks::house_cache_bytes(), 0);

    for i in (1..sites.len()).rev() {
        let id = landmarks::HOUSES + i as u32;
        let _ = landmarks::kind_at_world(id, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]);
    }
    let builds_before = landmarks::house_total_builds();
    landmarks::set_house_budget(saved_budget);
    let after = sample_house(target);
    assert!(landmarks::house_total_builds() > builds_before, "target must have been rebuilt after eviction");
    assert_eq!(before, after, "evicted and rebuilt house must be identical");
    reset();
    crate::fittings::clear();
}

/// Promise 3: Strict byte budget is respected across LRU evictions, and LRU evicts the oldest untouched house.
#[test]
fn lru_byte_budget_is_strictly_respected() {
    reset();
    crate::fittings::clear();
    let sites: Vec<Site> = (0..12).map(synthetic_tower).collect();
    let rules = encode_city_rules(&sites);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
    assert_eq!(load_rules(), 0);

    // Measure one tower's cached cost, then set a budget that fits ~2–3 towers.
    let _ = landmarks::kind_at_world(landmarks::HOUSES, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]);
    let one_cost = landmarks::house_cache_bytes();
    assert!(one_cost > 0);
    let budget = one_cost * 2 + one_cost / 2;
    landmarks::set_house_budget(budget);

    for i in 0..sites.len() {
        let id = landmarks::HOUSES + i as u32;
        let _ = landmarks::kind_at_world(id, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]);
        assert!(
            landmarks::house_cache_bytes() <= budget,
            "cache {} exceeded budget {} after house {i}",
            landmarks::house_cache_bytes(),
            budget,
        );
    }
    assert!(landmarks::house_built_count() >= 1 && landmarks::house_built_count() < sites.len());

    // Verify LRU eviction order using identical-style towers (indices 0, 6, 12 would match; use 3 identical towers).
    let same_sites: Vec<Site> = (0..3)
        .map(|i| {
            let mut s = synthetic_tower(0);
            s.corner[0] += i * 6000;
            s.key += i as u64 + 1;
            s
        })
        .collect();
    let same_rules = encode_city_rules(&same_sites);
    STATE.with(|s| s.room.borrow_mut().clone_from(&same_rules));
    assert_eq!(load_rules(), 0);
    landmarks::set_house_budget(one_cost * 2 + one_cost / 2);
    // Build 0, then 1, then re-touch 0 (making 1 the LRU), then build 2 -> 1 must be evicted while 0 stays cached.
    let _ = landmarks::kind_at_world(landmarks::HOUSES, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]);
    let _ = landmarks::kind_at_world(landmarks::HOUSES + 1, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]);
    let _ = landmarks::kind_at_world(landmarks::HOUSES, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]);
    let _ = landmarks::kind_at_world(landmarks::HOUSES + 2, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]);
    assert_eq!(landmarks::house_built_count(), 2);
    let builds_now = landmarks::house_total_builds();
    // 0 must still be a cache hit (no new build).
    let _ = landmarks::kind_at_world(landmarks::HOUSES, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]);
    assert_eq!(landmarks::house_total_builds(), builds_now, "MRU house 0 must remain cached");
    // 1 was evicted and must trigger a rebuild.
    let _ = landmarks::kind_at_world(landmarks::HOUSES + 1, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]);
    assert_eq!(landmarks::house_total_builds(), builds_now + 1, "LRU house 1 must have been evicted");

    // Shrinking the budget immediately evicts down to the new cap.
    landmarks::set_house_budget(one_cost);
    assert!(landmarks::house_cache_bytes() <= one_cost);
    assert!(landmarks::house_built_count() <= 1);

    // Zero budget keeps cache empty while still answering queries without panicking.
    landmarks::set_house_budget(0);
    assert_eq!(landmarks::house_cache_bytes(), 0);
    assert_eq!(landmarks::house_built_count(), 0);
    let k = landmarks::kind_at_world(landmarks::HOUSES, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]);
    assert_eq!(landmarks::house_cache_bytes(), 0);
    let _ = k;

    landmarks::set_house_budget(houses::store::DEFAULT_BUDGET_BYTES);
    reset();
    crate::fittings::clear();
}

/// Promise 4: Spatial hero index preserves exact list order for overlapping heroes (including large landmarks).
#[test]
fn spatial_hero_index_preserves_exact_overlap_order() {
    reset();
    crate::fittings::clear();
    // Place an authored large landmark (bridge) first, then overlapping houses with distinct keys so
    // the hero list contains [bridge, house_a, house_b, house_c] at overlapping coordinates.
    assert_eq!(landmarks::load(&landmarks::a_bridge(37).encode_lnd1()), 1);
    assert_eq!(hero(37, 1000, 1000, 120, 0), 1);

    let mut sites = Vec::new();
    for i in 0..4usize {
        let mut s = Site::level([(960 + i as i32 * 20) * 10, (960 + i as i32 * 20) * 10], 0, 120);
        // Deliberately invert key order vs file order to exercise non-monotonic IDs in hero list.
        s.key = 100 - i as u64;
        sites.push(s);
    }
    let rules = encode_city_rules(&sites);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
    assert_eq!(load_rules(), 0);

    // Exhaustively compare `HeroIndex::at_point` against a linear AABB scan AND `heroes_at` against `heroes_from_slice`.
    let snapshot = all_heroes_snapshot();
    let linear_aabb_sorts = |x: i32, z: i32| -> Vec<u32> {
        snapshot
            .iter()
            .filter(|h| x >= h.low[0] && z >= h.low[1] && x <= h.high[0] && z <= h.high[1])
            .map(|h| h.sort)
            .collect()
    };

    let mut overlap_points = 0usize;
    for z in (880..1260).step_by(17) {
        for x in (880..1260).step_by(17) {
            let idx_sorts = with_hero_index(|all, idx| {
                let mut v = Vec::new();
                idx.at_point(all, x, z, |h| {
                    v.push(h.sort);
                    true
                });
                v
            });
            assert_eq!(idx_sorts, linear_aabb_sorts(x, z), "HeroIndex::at_point order mismatch at ({x}, {z})");

            let (got, gn) = heroes_at(x, z, 1);
            let (want, wn) = heroes_from_slice(&snapshot, x, z, 1);
            assert_eq!(gn, wn, "count mismatch at ({x}, {z})");
            let got_sorts = got.map(|o| o.map(|(h, ..)| h.sort));
            let want_sorts = want.map(|o| o.map(|(h, ..)| h.sort));
            assert_eq!(got_sorts, want_sorts, "order mismatch at ({x}, {z}): got {got_sorts:?} vs want {want_sorts:?}");
            if gn == 2 {
                overlap_points += 1;
            }
        }
    }
    assert!(overlap_points > 20, "test must exercise overlapping hero columns (got {overlap_points})");
    reset();
    crate::fittings::clear();
}

/// A sight line goes through the world cell by cell. Each cell used to go through every house of 51 m round it, and in the
/// generated city that made the page's frames uneven (#2844): a tile of 1.6 m asks the index once, and answers the same.
#[test]
fn a_column_is_answered_by_its_tile_as_by_the_index() {
    reset();
    crate::fittings::clear();
    assert_eq!(landmarks::load(&landmarks::a_bridge(37).encode_lnd1()), 1);
    assert_eq!(hero(37, 1000, 1000, 120, 0), 1);
    let rules = |sites: &[Site]| {
        STATE.with(|s| s.room.borrow_mut().clone_from(&encode_city_rules(sites)));
        assert_eq!(load_rules(), 0);
    };
    let site = |i: i32, step: i32| {
        let mut s = Site::level([(960 + i * step) * 10, (960 + i * step) * 10], i * 200_000, 120);
        s.key = 100 - i as u64;
        s
    };
    let told = |found: ([Option<(Hero, f32, f32)>; 2], u8)| (found.0.map(|o| o.map(|(h, u, w)| (h.sort, h.at, u.to_bits(), w.to_bits()))), found.1);
    let alike = || {
        let mut most = 0;
        for z in (840..1300).step_by(3) {
            for x in (840..1300).step_by(3) {
                for size in [1, 2] {
                    assert_eq!(told(heroes_at(x, z, size)), told(heroes_asked(x, z, size)), "({x}, {z}), cells of {size}");
                }
                most = most.max(with_hero_index(|all, idx| {
                    let mut n = 0;
                    idx.at_point(all, x, z, |_| { n += 1; true });
                    n
                }));
            }
        }
        most
    };
    // A few that meet; then more on one place than a tile keeps; then the city without them.
    rules(&(0..4).map(|i| site(i, 20)).collect::<Vec<_>>());
    assert!(alike() > 1);
    rules(&(0..12).map(|i| site(i, 2)).collect::<Vec<_>>());
    assert!(alike() > hero_index::NEAR_MOST);
    rules(&[site(3, 40)]);
    alike();
    // Again over a line that was just gone along, then over ground nobody asked about.
    let line = |z: i32| {
        let before = hero_index::ASKED.get();
        for x in 2000..2320 {
            let _ = black_box(heroes_at(x, z, 1));
        }
        hero_index::ASKED.get() - before
    };
    assert_eq!([line(2000), line(2000), line(2005)], [20, 0, 0], "320 columns are 20 tiles");
    reset();
    crate::fittings::clear();
}

/// Whoever walks by a sloping roof meets the cells it is drawn and hit with. Asked for the one cell, the hip of this one
/// ends 0.004 quarter cells past the middle of row 27 of its sector or before it, by the rounding of the way there (#2844).
#[test]
fn a_walked_column_is_the_drawn_one_on_a_sloping_roof() {
    reset();
    crate::fittings::clear();
    let mut site = Site::level([10_030, 10_010], -6118, 128);
    (site.style, site.seed, site.eave_2dm, site.key) = (8, 5, 103, 7);
    STATE.with(|s| s.room.borrow_mut().clone_from(&encode_city_rules(&[site])));
    assert_eq!(load_rules(), 0);
    let mut drawn = Scratch::new();
    let (mut solid, mut apart) = (0, 0);
    for sy in 2..7 {
        drawn.start(15, sy, 16, 0);
        make(&mut drawn);
        STATE.with(|st| state_with_ref(&st.packs, |packs| {
            let mut layers = Vec::new();
            for (dx, dz) in (0..64).flat_map(|dz| (0..64).map(move |dx| (dx, dz))) {
                let (x, z) = (15 * 64 + dx, 16 * 64 + dz);
                let (c, mut heroes) = (column(packs, x, z, 1), HeroSlab::NONE);
                for y in sy * 64..sy * 64 + 64 {
                    let cell = drawn.cells[(dx + 64 * (dz + 64 * (y - sy * 64))) as usize];
                    assert_eq!(heroes.kind(&c, [x, y, z], &mut layers), cell, "({x}, {y}, {z})");
                    solid += usize::from(cell != 0);
                    apart += usize::from(kind_at(&c, x, y, z, 1) != cell);
                }
            }
        }));
    }
    assert!(solid > 1000 && apart > 0, "{solid} solid cells, {apart} that one question alone rounds the other way");
    reset();
    crate::fittings::clear();
}

/// The ways of the people on foot ask a column cell by cell, from the knee to the head and from the ground up. A house
/// answers 64 cells at once for it, the same ones (#2844).
#[test]
fn a_house_s_column_is_walked_as_its_cells_are_one_by_one() {
    reset();
    crate::fittings::clear();
    assert_eq!(landmarks::load(&landmarks::a_bridge(37).encode_lnd1()), 1);
    assert_eq!(hero(37, 1100, 1000, 120, 0), 1);
    let sites: Vec<Site> = (0..3).map(|i| {
        let mut s = Site::level([(960 + i * 40) * 10, (960 + i * 30) * 10], i * 300_000, 120);
        s.key = 100 - i as u64;
        s
    }).collect();
    STATE.with(|s| s.room.borrow_mut().clone_from(&encode_city_rules(&sites)));
    assert_eq!(load_rules(), 0);
    let (mut solid, mut shut) = (0, 0);
    STATE.with(|st| state_with_ref(&st.packs, |packs| {
        let mut layers = Vec::new();
        for z in (900..1160).step_by(7) {
            for x in (900..1240).step_by(5) {
                let c = column(packs, x, z, 1);
                let mut heroes = HeroSlab::NONE;
                for y in (60..330).chain([129, 40, 128, 127, -1, 300]) {
                    let one = kind_at(&c, x, y, z, 1);
                    assert_eq!(heroes.kind(&c, [x, y, z], &mut layers), one, "({x}, {y}, {z})");
                    solid += usize::from(one != 0 && c.hero_n > 0);
                }
                for y in (100..200).step_by(3) {
                    let dense = crate::nav::heightfield::probe_barrier_dense(|wy| crate::nav::heightfield::walked(kind_at(&c, x, wy, z, 1)) != 0, y);
                    assert_eq!(nav_barrier_column(x, z, y), dense, "standing at {y} on ({x}, {z})");
                    shut += usize::from(dense != 0);
                }
            }
        }
    }));
    assert!(solid > 1000 && shut > 1000, "{solid} solid cells, {shut} barriers");
    reset();
    crate::fittings::clear();
}

/// A sound and a sight line ask the city cell by cell. Every building of the generated city is a landmark, and a cell over
/// a lot worked out its whole column: under rockets that was 2.6 ms of every frame (#2855). The house answers alone, and
/// answers what the whole column would.
#[test]
fn a_line_through_houses_works_out_no_columns() {
    reset();
    crate::fittings::clear();
    let bytes = crate::bodies::tests::streaming::make_test_bay_pack(10, 20, Some(([420, 60, 520, 160], 180)));
    STATE.with(|s| s.room.borrow_mut().clone_from(&bytes));
    assert_eq!(load(), 1);
    let mut sites: Vec<Site> = (0..4).map(|i| {
        let mut s = Site::level([(100 + i * 90) * 10, (100 + i * 12) * 10], i * 300_000, 20);
        (s.key, s.seed) = (100 - i as u64, 5 + i as u32);
        s
    }).collect();
    let mut tower = synthetic_tower(1);
    (tower.corner, tower.foot, tower.key) = ([1_000, 3_000], 20, 7);
    sites.push(tower);
    STATE.with(|s| s.room.borrow_mut().clone_from(&encode_city_rules(&sites)));
    assert_eq!(load_rules(), 0);
    let whole = |x: i32, y: i32, z: i32| STATE.with(|st| state_with_ref(&st.packs, |packs| kind_at(&column(packs, x, z, 1), x, y, z, 1)));
    let (mut over, mut solid) = (0, 0);
    for (x, z) in (40..560).step_by(7).flat_map(|x| (40..480).step_by(9).map(move |z| (x, z))) {
        for y in (12..60).chain((60..340).step_by(11)) {
            let k = kind_single(x, y, z);
            assert_eq!(k, whole(x, y, z), "({x}, {y}, {z})");
            assert_eq!(solid_single(x, y, z), k != 0, "({x}, {y}, {z})");
            over += usize::from(any_house(x, z));
            solid += usize::from(k != 0 && y > 22 && any_house(x, z));
        }
    }
    assert!(over > 50_000 && solid > 2_000, "{over} cells over lots, {solid} of them of a house");
    // Lines at a head's height and over the roofs, along the row: all but the pavements' own cells.
    bump_public_gen();
    let (mut asked, before) = (0, crate::bodies::stats::column_builds());
    for (y, z) in [(37, 130), (37, 170), (75, 150), (110, 190), (240, 150), (60, 340), (90, 380)] {
        for x in 100..460 {
            let _ = black_box(solid_single(x, y, z));
            asked += usize::from(any_house(x, z));
        }
    }
    let built = crate::bodies::stats::column_builds().wrapping_sub(before) as usize;
    assert!(asked > 1_000 && built * 20 <= asked, "{built} columns worked out for {asked} cells over lots");
    reset();
    crate::fittings::clear();
}

/// Just before a house, where the next sample of the survey is higher than all of a block's own: the pavement and a
/// neighbour's roof there are over the block's `highs`, and were air to the short way (#2855).
#[test]
fn what_is_over_its_block_before_a_house_is_solid() {
    // (Of `make_test_bay_pack`: 16 words, then the ground and the top of 65 x 65 samples 10 cells apart, two bytes each.)
    const W: usize = 65;
    let ground = |b: &mut Vec<u8>, i: usize, h: i16| b[64 + 2 * i..66 + 2 * i].copy_from_slice(&h.to_le_bytes());
    let steep = |b: &mut Vec<u8>| (0..W * W).filter(|i| i / W <= 19).for_each(|i| ground(b, i, 26));
    let roofed = |b: &mut Vec<u8>| {
        (0..W * W).for_each(|i| ground(b, W * W + i, if i % W >= 32 && i / W >= 32 { 100 } else { 110 }));
        b[64 + 4 * W * W..64 + 5 * W * W].fill(BUILT | YARD);
    };
    type Lay<'a> = &'a dyn Fn(&mut Vec<u8>);
    for (lay, corner, [x, z], ys, at) in [(&steep as Lay, [1200, 2180], [220, 192], 20..40, 26), (&roofed as Lay, [2200, 3460], [320, 320], 90..125, 105)] {
        reset();
        crate::fittings::clear();
        let mut bytes = crate::bodies::tests::streaming::make_test_bay_pack(10, 20, None);
        lay(&mut bytes);
        STATE.with(|s| s.room.borrow_mut().clone_from(&bytes));
        assert_eq!(load(), 1);
        let mut site = Site::level(corner, 0, 200);
        site.key = 7;
        STATE.with(|s| s.room.borrow_mut().clone_from(&encode_city_rules(&[site])));
        assert_eq!(load_rules(), 0);
        assert!(any_house(x, z), "the house reaches over ({x}, {z})");
        for (x, z) in (x - 12..x + 12).flat_map(|x| (z - 12..z + 12).map(move |z| (x, z))) {
            for y in ys.clone().filter(|_| any_house(x, z)) {
                let whole = STATE.with(|st| state_with_ref(&st.packs, |packs| kind_at(&column(packs, x, z, 1), x, y, z, 1)));
                assert_eq!(kind_single(x, y, z), whole, "({x}, {y}, {z})");
            }
        }
        assert_ne!(kind_single(x, at, z), 0, "({x}, {at}, {z}) is solid");
    }
    reset();
    crate::fittings::clear();
}

/// The feet of whoever walks through a house are on its lot's ground. Whoever is set down on it from over it, and a
/// thing that stands on its roof, are on the last of its cells; beside it nothing changes (#2844).
#[test]
fn a_house_s_roof_is_where_one_is_set_down_on_it() {
    reset();
    crate::fittings::clear();
    let sites: Vec<Site> = (0..2).map(|i| {
        let mut s = Site::level([(960 + i * 160) * 10, 10_000], i * 300_000, 120);
        s.key = 100 - i as u64;
        s
    }).collect();
    STATE.with(|s| s.room.borrow_mut().clone_from(&encode_city_rules(&sites)));
    assert_eq!(load_rules(), 0);
    let (mut roofs, mut beside) = (0, 0);
    for z in (880..1120).step_by(3) {
        for x in (860..1240).step_by(3) {
            let feet = footing(x, z).0;
            let own = with_hero_index(|all, idx| {
                let mut own = false;
                idx.at_point(all, x, z, |h| {
                    let (u, w) = h.local(x, z, 0.5);
                    own |= landmarks::owns_world(h.sort, u, 0.0, 0.0, w);
                    true
                });
                own
            });
            let top = (feet..feet + 700).rev().find(|&y| kind_single(x, y, z) != 0).map_or(feet, |y| y + 1);
            assert_eq!(roof_footing(x, z), if own { top } else { feet }, "({x}, {z})");
            roofs += usize::from(own && top > feet + 25);
            beside += usize::from(!own && top > feet + 25);
        }
    }
    assert!(roofs > 200, "{roofs} columns with a roof, {beside} under what a house hangs over the street");
    reset();
    crate::fittings::clear();
}

/// Where a landmark and a house meet, the first of them answers. A page may have the landmarks before the houses and a
/// server or a worker after them: it must be the same city (#2844).
#[test]
fn a_landmark_and_a_house_answer_alike_whichever_was_loaded_first() {
    let sites: Vec<Site> = (0..4i32).map(|i| {
        let mut s = Site::level([(960 + i * 20) * 10, (960 + i * 20) * 10], 0, 120);
        s.key = 100 - i as u64;
        s
    }).collect();
    let rules = encode_city_rules(&sites);
    let ask = |landmark_first: bool| {
        reset();
        crate::fittings::clear();
        let landmark = || {
            assert_eq!(landmarks::load(&landmarks::a_bridge(37).encode_lnd1()), 1);
            assert_eq!(hero(37, 1000, 1000, 120, 0), 1);
        };
        if landmark_first {
            landmark();
        }
        STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
        assert_eq!(load_rules(), 0);
        if !landmark_first {
            landmark();
        }
        let mut told = Vec::new();
        for (x, z) in (880..1260).step_by(7).flat_map(|z| (880..1260).step_by(7).map(move |x| (x, z))) {
            told.push(heroes_at(x, z, 1).0.map(|o| o.map(|(h, ..)| h.sort)));
        }
        told
    };
    let (first, last) = (ask(true), ask(false));
    assert!(first.iter().filter(|t| matches!(t, [Some(37), Some(house)] if *house >= landmarks::HOUSES)).count() > 20, "they must meet");
    assert_eq!(first, last);
    reset();
    crate::fittings::clear();
}

/// Promise 5: Records past 65,536 decode, register, query, and build cleanly (including `HSV1` form at index > 65,536).
#[test]
fn record_past_65536_decodes_registers_and_builds() {
    reset();
    crate::fittings::clear();
    let count = 65_600usize;
    let last = count - 1;
    let mut sites: Vec<Site> = (0..count)
        .map(|i| {
            let gx = (i % 300) as i32;
            let gz = (i / 300) as i32;
            let cx = 20_000 + gx * 400;
            let cz = 20_000 + gz * 400;
            let mut s = Site::level([cx * 10, cz * 10], 0, 150);
            s.key = record::key([cx, cz], [cx + 180, cz + 210]);
            s.seed = 100 + i as u32;
            s
        })
        .collect();

    // Put a general tower form on the record past 65,536 to prove HSV1 u32 indexing works past 65,536 too.
    let mut tower_last = synthetic_tower(last);
    tower_last.corner = sites[last].corner;
    tower_last.key = sites[last].key;
    sites[last] = tower_last;

    let rules = encode_city_rules(&sites);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
    assert_eq!(load_rules(), 0);
    assert_eq!(landmarks::house_count(), count);
    assert_eq!(landmarks::house_built_count(), 0);

    let last_id = landmarks::HOUSES + last as u32;
    assert_eq!(crate::whole_house(last, 0), f64::from(last_id));
    assert_eq!(crate::whole_house(last, 7), 1.0);
    assert!(landmarks::built_over(sites[last].key));

    let cx = sites[last].corner[0] / 10 + 100;
    let cz = sites[last].corner[1] / 10 + 100;
    let (hits, n) = heroes_at(cx, cz, 1);
    assert_eq!(n, 1);
    assert_eq!(hits[0].unwrap().0.sort, last_id);

    // Building the record past 65,536 produces solid voxels and shop fronts.
    let front_w = crate::whole_house_front(last, 0, 4);
    assert!(front_w.is_finite() && front_w > 0.0, "expected shop front on house {last}");
    assert_eq!(landmarks::house_built_count(), 1);
    assert!(landmarks::kind_at_world(last_id, 10.0, 10.0, 10.0, 10.0, 0.4, [1.0, 0.0]) != 0);
    reset();
    crate::fittings::clear();
}

/// Promise 6: An unbuildable record never panics and is counted once in `house_build_failures`.
#[test]
fn unbuildable_record_never_panics_and_is_reported_once_by_count() {
    reset();
    crate::fittings::clear();
    let mut bad = Site::level([1000, 1000], 0, 100);
    bad.width = 40; // smaller than planned() minimum (112)
    let placed = landmarks::raise(&[bad]);
    assert_eq!(placed.len(), 1);
    let id = placed[0].0;
    assert_eq!(landmarks::house_build_failures(), 0);

    // Querying it multiple times never panics and counts the failure exactly once.
    for _ in 0..5 {
        assert_eq!(landmarks::kind_at_world(id, 1.0, 1.0, 1.0, 1.0, 0.1, [1.0, 0.0]), 0);
        assert!(landmarks::house_front(id, 0).is_none());
    }
    assert_eq!(landmarks::house_build_failures(), 1);
    assert_eq!(landmarks::house_built_count(), 0);
    reset();
    crate::fittings::clear();
}

/// Verify conservative reach encloses exact `House::reach()` across all styles, variants, and extreme tuning.
#[test]
fn conservative_reach_encloses_actual_reach_across_all_styles_and_tuning() {
    let mut sites: Vec<Site> = Vec::new();
    for &style in &HouseStyle::ALL {
        for streets in [0b0001u8, 0b0011, 0b0101, 0b1111] {
            let mut s = Site::level([1234, 5678], 250_000, 200);
            s.style = style as u8;
            s.streets = streets;
            s.floors = 4;
            sites.push(s);
        }
    }
    for i in 0..18 {
        sites.push(synthetic_tower(i));
    }
    let tunings = [
        houses::HouseTuning::DEFAULT,
        houses::HouseTuning {
            storey_scale: 1.35,
            ground_scale: 1.40,
            bay_out_scale: 1.60,
            cornice_out_scale: 2.00,
            parapet_offset_q: 40.0,
            ..houses::HouseTuning::DEFAULT
        },
    ];
    for tuning in tunings {
        houses::tuning::preview(tuning, || {
            for (idx, site) in sites.iter().enumerate() {
                let origin = site.origin();
                let bound = site.conservative_reach(origin, tuning);
                let mut h = houses::make(site);
                h.origin = origin;
                let actual = h.reach();
                assert!(
                    bound[0] <= actual[0] + 1e-3
                        && bound[1] <= actual[1] + 1e-3
                        && bound[2] <= actual[2] + 1e-3
                        && bound[3] >= actual[3] - 1e-3
                        && bound[4] >= actual[4] - 1e-3
                        && bound[5] >= actual[5] - 1e-3,
                    "site {idx} (style={}, streets={:#b}, form={}): conservative {bound:?} failed to enclose actual {actual:?}",
                    site.style,
                    site.streets,
                    site.form.is_some(),
                );
            }
        });
    }
}

/// Item 1 regression: three adjacent 18x21 m lots at (0,0), (18,0), (0,21) m in ascending key order.
/// At cell (170, 218), the first two have only conservative-reach padding and no solid there;
/// the third owns the column with solid cells and must not be crowded out on either query path.
#[test]
fn three_adjacent_lots_do_not_crowd_out_solid_third_house() {
    reset();
    crate::fittings::clear();
    let corners_m = [(0i32, 0i32), (18, 0), (0, 21), (100, 100)];
    let mut sites: Vec<Site> = corners_m
        .iter()
        .enumerate()
        .map(|(i, &(xm, zm))| {
            let mut s = Site::level([xm * 100, zm * 100], 0, 0);
            s.width = 720; // 18 m
            s.depth = 840; // 21 m
            s.key = 10 + i as u64;
            s
        })
        .collect();
    // Ensure key order is strictly ascending.
    assert!(sites.windows(2).all(|w| w[0].key < w[1].key));
    let rules = encode_city_rules(&sites);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
    assert_eq!(load_rules(), 0);

    let third_id = landmarks::HOUSES + 2;
    let far_id = landmarks::HOUSES + 3;
    let (hits_idx, n_idx) = heroes_at(170, 218, 1);
    let snap_adj = all_heroes_snapshot();
    let (hits_slice, n_slice) = heroes_from_slice(&snap_adj, 170, 218, 1);

    let sorts_idx: Vec<u32> = hits_idx[..n_idx as usize].iter().flatten().map(|(h, ..)| h.sort).collect();
    let sorts_slice: Vec<u32> = hits_slice[..n_slice as usize].iter().flatten().map(|(h, ..)| h.sort).collect();
    assert_eq!(sorts_idx, sorts_slice, "heroes_at and heroes_from_slice must agree");
    assert!(
        sorts_idx.contains(&third_id),
        "third lot ({third_id}) disappeared at (170, 218); got {sorts_idx:?}"
    );
    // Confirm the third lot genuinely has solid cells at (170, 218).
    let (h3, u3, w3) = hits_idx[..n_idx as usize]
        .iter()
        .flatten()
        .find(|(h, ..)| h.sort == third_id)
        .copied()
        .expect("third lot must be present");
    let solid_count = (0..250)
        .filter(|&y| {
            let up = (y - h3.at[1]) as f32 * 0.1 + 0.05;
            landmarks::kind_at_world(h3.sort, u3, up, up, w3, 0.1, h3.along) != 0
        })
        .count();
    assert!(solid_count > 0, "expected solid cells from third lot at (170, 218), got 0");
    // The far-away 4th lot cannot stand at (170, 218) and must never have been built.
    assert!(!sorts_idx.contains(&far_id));
    assert!(landmarks::house_total_builds() <= 3, "far-away house must not be built");

    // Also verify deterministic handling when three houses genuinely have solids at one column:
    // keep the first two in ascending hero order on both query paths.
    sites.clear();
    for i in 0..3usize {
        let mut s = Site::level([0, 0], 0, 0);
        s.width = 720;
        s.depth = 840;
        s.key = 100 + i as u64;
        sites.push(s);
    }
    let rules3 = encode_city_rules(&sites);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules3));
    assert_eq!(load_rules(), 0);
    let (h_idx3, n_idx3) = heroes_at(5, 5, 1);
    let snap3 = all_heroes_snapshot();
    let (h_sl3, n_sl3) = heroes_from_slice(&snap3, 5, 5, 1);
    assert_eq!(n_idx3, 2);
    assert_eq!(n_sl3, 2);
    let s3_idx: Vec<u32> = h_idx3[..2].iter().flatten().map(|(h, ..)| h.sort).collect();
    let s3_sl: Vec<u32> = h_sl3[..2].iter().flatten().map(|(h, ..)| h.sort).collect();
    assert_eq!(s3_idx, vec![landmarks::HOUSES, landmarks::HOUSES + 1]);
    assert_eq!(s3_idx, s3_sl);

    reset();
    crate::fittings::clear();
}

/// Item 2 regression: `Site::let_out` must match `House::let_out` across all styles, trades,
/// and form presence — including formed homes `(0, 1)`, `(0, 4)` and workshops `(11, 0)` —
/// without panicking in `HouseStore`, while general-plan homes/workshops keep `is_coated`/`coats`.
#[test]
fn let_out_matches_built_house_and_general_plan_keeps_glazing() {
    reset();
    crate::fittings::clear();
    let sample_form = synthetic_tower(0).form.clone().unwrap();

    // Reviewer's exact failing cases: formed (style, trade) = (0, 1), (0, 4), (11, 0).
    let mut formed_sites = Vec::new();
    for (idx, &(style, trade)) in [(0u8, 1u8), (0, 4), (11, 0), (5, 1), (5, 4), (11, 2)].iter().enumerate() {
        let mut s = Site::level([(10_000 + idx as i32 * 500) * 10, 10_000 * 10], 0, 200);
        s.key = 9000 + idx as u64;
        s.width = 1500;
        s.depth = 1300;
        s.style = style;
        s.trade = trade;
        s.form = Some(sample_form.clone());
        let built = houses::make(&s);
        assert_eq!(
            s.let_out(),
            built.let_out,
            "Site::let_out mismatch for formed (style={style}, trade={trade})"
        );
        formed_sites.push(s);
    }

    // All 12 styles x 5 trades, plain and formed.
    for &style in &HouseStyle::ALL {
        for &trade in &houses::HouseTrade::ALL {
            for with_form in [false, true] {
                let mut s = Site::level([1000, 1000], 0, 200);
                s.style = style as u8;
                s.trade = trade as u8;
                if with_form {
                    s.width = 1500;
                    s.depth = 1300;
                    s.form = Some(sample_form.clone());
                }
                let built = houses::make(&s);
                assert_eq!(
                    s.let_out(),
                    built.let_out,
                    "Site::let_out mismatch for style={style:?} trade={trade:?} form={with_form}"
                );
            }
        }
    }

    // Load the formed homes/workshops through HouseStore: must not panic on build and must keep glazing.
    let placed = landmarks::raise(&formed_sites);
    for (i, &(id, ..)) in placed.iter().enumerate() {
        let built = houses::make(&formed_sites[i]);
        assert_eq!(landmarks::house_let_out(id), built.let_out);
        let _ = landmarks::kind_at_world(id, 15.0, 10.0, 10.0, 15.0, 0.1, [1.0, 0.0]);
        assert_eq!(
            landmarks::is_coated(id),
            built.glass != 0,
            "general-plan building {i} (style={}, trade={}) lost mirrored glass coating",
            formed_sites[i].style,
            formed_sites[i].trade,
        );
        if built.glass != 0 {
            let coated = landmarks::coats(id, (15.0, 0.2), [1.0, 0.0], 0.4, 8.0);
            assert!(
                coated.iter().any(|&c| c != 0),
                "general-plan building {i} (style={}, trade={}) returned zero coats",
                formed_sites[i].style,
                formed_sites[i].trade,
            );
        }
    }

    reset();
    crate::fittings::clear();
}

/// Item 3 regression: reviewer's three under-predicted reach cases plus a 2,500-site randomised
/// sweep across all 12 styles, 5 trades, plain & formed lots, thin 0.8-4.5 m strips, steep slopes,
/// and tall/low heights. Verifies conservative reach both strictly encloses `House::reach()` and
/// stays tight (not excessively wider than actual bounds).
#[test]
fn conservative_reach_encloses_and_bounds_2500_randomised_sites() {
    let tuning = houses::HouseTuning::DEFAULT;

    let mut under_failures: Vec<String> = Vec::new();
    let mut slack_failures: Vec<String> = Vec::new();
    let mut max_du = 0.0f32;
    let mut max_dw = 0.0f32;
    let mut max_dy = 0.0f32;

    let mut check_site = |label: &str, site: &Site, max_plan_slack: f32, max_height_slack: f32| -> bool {
        if !site.can_build() {
            return false;
        }
        let origin = site.origin();
        let bound = site.conservative_reach(origin, tuning);
        let Ok(mut h) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| houses::make(site))) else {
            return false;
        };
        h.origin = origin;
        let actual = h.reach();
        if !(bound[0] <= actual[0] + 1e-3
            && bound[1] <= actual[1] + 1e-3
            && bound[2] <= actual[2] + 1e-3
            && bound[3] >= actual[3] - 1e-3
            && bound[4] >= actual[4] - 1e-3
            && bound[5] >= actual[5] - 1e-3)
        {
            if under_failures.len() < 25 {
                under_failures.push(format!(
                    "{label} (st={}, tr={}, fl={}, eave={}, w={}, d={}, str={:#b}, form={}): bound={bound:?} actual={actual:?}",
                    site.style, site.trade, site.floors, site.eave_2dm, site.width, site.depth, site.streets, site.form.is_some()
                ));
            }
            return true;
        }
        let du = (bound[3] - bound[0]) - (actual[3] - actual[0]);
        let dw = (bound[5] - bound[2]) - (actual[5] - actual[2]);
        let dy = (bound[4] - bound[1]) - (actual[4] - actual[1]);
        max_du = max_du.max(du);
        max_dw = max_dw.max(dw);
        max_dy = max_dy.max(dy);
        if du > max_plan_slack || dw > max_plan_slack || dy > max_height_slack {
            if slack_failures.len() < 25 {
                slack_failures.push(format!(
                    "{label} (st={}, tr={}, fl={}, eave={}, w={}, d={}, str={:#b}, form={}): du={du:.2} dw={dw:.2} dy={dy:.2} bound={bound:?} actual={actual:?}",
                    site.style, site.trade, site.floors, site.eave_2dm, site.width, site.depth, site.streets, site.form.is_some()
                ));
            }
        }
        true
    };

    // Case 3a: Style 5, 18x4 m lot (shallow lot where lobby desk reaches ~7.225 m behind origin).
    let mut shallow = Site::level([0, 0], 0, 0);
    shallow.style = 5;
    shallow.width = 720; // 18 m
    shallow.depth = 160; // 4 m
    shallow.streets = 1;
    check_site("shallow style 5 (18x4m)", &shallow, 4.0, 4.5);

    // Case 3b: Style 0 with floors=5, eave_2dm=15 (reaches ~20.725 m high).
    let mut low_eave = Site::level([0, 0], 0, 0);
    low_eave.style = 0;
    low_eave.floors = 5;
    low_eave.eave_2dm = 15;
    check_site("style 0 floors=5 eave_2dm=15", &low_eave, 4.0, 4.5);

    // Case 3c: Formed style 5 with 10 m ground slope and 5 m told top (reaches ~14.275 m high).
    let mut sloped_form = Site::level([0, 0], 0, 0);
    sloped_form.style = 5;
    sloped_form.width = 720;
    sloped_form.depth = 600;
    let ring = Ring::new(vec![vec![
        Corner { at: [0, 0], ground: 1000, blind: 0, street: true },
        Corner { at: [720, 0], ground: 1000, blind: 0, street: true },
        Corner { at: [720, 600], ground: 0, blind: 0, street: false },
        Corner { at: [0, 600], ground: 0, blind: 0, street: false },
    ]])
    .unwrap();
    sloped_form.form = Form::new(
        Look::default(),
        vec![ring],
        vec![Volume { ring: 0, usage: Use::Rooms, top: 50 }], // 5 m = 200 q
    )
    .map(Into::into);
    check_site("formed style 5 slope 10m top 5m", &sloped_form, 4.0, 4.5);

    // 2,500 deterministic randomised sites across all 12 styles, 5 trades, plain & formed,
    // thin strips (0.8-4.5 m), steep slopes, tall and low.
    let mut rng = 0x9E37_79B9_7F4A_7C15u64;
    let mut next_u32 = || -> u32 {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        (rng >> 16) as u32
    };
    let mut checked = 0usize;
    for i in 0..2_500usize {
        let style = (i % HouseStyle::ALL.len()) as u8;
        let trade = ((i / HouseStyle::ALL.len()) % houses::HouseTrade::ALL.len()) as u8;
        let with_form = (next_u32() & 1) != 0;
        let thin = (next_u32() % 5) == 0;
        let mut s = Site::level(
            [(next_u32() % 5000) as i32, (next_u32() % 5000) as i32],
            ((next_u32() % 6_283_185) as i32) - 3_141_592,
            100,
        );
        s.style = style;
        s.trade = trade;
        s.seed = next_u32();
        s.streets = (next_u32() & 15) as u8;
        if s.streets == 0 {
            s.streets = 1;
        }
        s.floors = (next_u32() % 9) as u8;
        s.eave_2dm = match next_u32() % 5 {
            0 => 0,
            1 => 10 + (next_u32() % 25) as u8, // very low eave
            2 => 40 + (next_u32() % 80) as u8,
            _ => 80 + (next_u32() % 140) as u8,
        };
        s.detail_flags = (next_u32() & 0xFF) as u8;
        let mut g_knots = [[0i16; record::KNOTS]; 4];
        if (next_u32() % 4) == 0 {
            let max_slope = if with_form || style >= 5 { 1000 } else { 350 };
            let base_cm = if with_form || style >= 5 {
                ((next_u32() % 900) as i16) - 300
            } else {
                ((next_u32() % 300) as i16) - 100
            };
            let slope_cm = ((next_u32() % (max_slope * 2)) as i16) - max_slope as i16;
            for side in 0..4 {
                for k in 0..record::KNOTS {
                    g_knots[side][k] = (base_cm + (slope_cm * k as i16) / 8).clamp(-1000, 2000);
                }
            }
            s.set_ground_knots(g_knots);
        }
        if with_form {
            let w_q: i16 = if thin {
                (32 + (next_u32() % 149) as i16) & !3 // 0.8 m - 4.5 m
            } else {
                (160 + (next_u32() % 1200) as i16) & !3
            };
            let d_q: i16 = if thin && (next_u32() & 1) == 0 {
                (32 + (next_u32() % 149) as i16) & !3
            } else {
                (160 + (next_u32() % 1200) as i16) & !3
            };
            s.width = w_q.max(20);
            s.depth = d_q.max(20);
            let corners = vec![
                Corner { at: [0, 0], ground: g_knots[0][0], blind: 0, street: s.streets & 1 != 0 },
                Corner { at: [w_q, 0], ground: g_knots[0][8], blind: 0, street: s.streets & 4 != 0 },
                Corner { at: [w_q, d_q], ground: g_knots[3][8], blind: 0, street: s.streets & 8 != 0 },
                Corner { at: [0, d_q], ground: g_knots[3][0], blind: 0, street: s.streets & 2 != 0 },
            ];
            let top_dm = match next_u32() % 4 {
                0 => 30 + (next_u32() % 40) as i16,   // 3 - 7 m low
                1 => 80 + (next_u32() % 180) as i16,  // 8 - 26 m mid
                _ => 250 + (next_u32() % 900) as i16, // 25 - 115 m tall
            };
            let mut volumes = vec![Volume { ring: 0, usage: Use::Rooms, top: top_dm }];
            let mut rings = vec![Ring::new(vec![corners]).unwrap()];
            if w_q >= 240 && d_q >= 240 && (next_u32() % 3) == 0 {
                let inset = 60i16;
                let top_ring = Ring::new(vec![vec![
                    Corner { at: [inset, inset], ground: 0, blind: 0, street: false },
                    Corner { at: [w_q - inset, inset], ground: 0, blind: 0, street: false },
                    Corner { at: [w_q - inset, d_q - inset], ground: 0, blind: 0, street: false },
                    Corner { at: [inset, d_q - inset], ground: 0, blind: 0, street: false },
                ]])
                .unwrap();
                rings.push(top_ring);
                volumes.push(Volume { ring: 1, usage: Use::Plant, top: top_dm + 40 });
            }
            let look = Look {
                variant: (next_u32() % 4) as u8,
                storeys: if (next_u32() % 4) == 0 { 1 + (next_u32() % 12) as u16 } else { 0 },
                ..Look::default()
            };
            s.form = Form::new(look, rings, volumes).map(Into::into);
        } else {
            s.width = if thin {
                (112 + (next_u32() % 69) as i16) & !3 // 2.8 - 4.5 m
            } else {
                (140 + (next_u32() % 900) as i16) & !3
            };
            s.depth = if thin && (next_u32() & 1) == 0 {
                (160 + (next_u32() % 21) as i16) & !3 // 4.0 - 4.5 m
            } else {
                (160 + (next_u32() % 1000) as i16) & !3
            };
            if style == HouseStyle::ModernFlat as u8 && (next_u32() % 3) == 0 {
                s.extras.gable_rise_dm = (next_u32() % 35) as u8;
            }
        }
        if check_site(&format!("rand #{i}"), &s, 4.0, 5.5) {
            checked += 1;
        }
    }
    assert!(checked >= 2_000, "expected >= 2,000 buildable sites, got {checked}");
    assert!(
        under_failures.is_empty() && slack_failures.is_empty(),
        "checked={checked} max_du={max_du:.2} max_dw={max_dw:.2} max_dy={max_dy:.2}\nUNDER ({}):\n{}\nSLACK ({}):\n{}",
        under_failures.len(),
        under_failures.join("\n"),
        slack_failures.len(),
        slack_failures.join("\n"),
    );
}

/// Item 4 regression: two BrickCommercial houses with keys `10312684612891328722` and
/// `10473125591208313042` collide on 32-bit fascia id `4166272956` and previously depended on build order.
/// Verifies full `(building_key, ordinal)` identity resolves collisions canonically (smaller key wins)
/// in any registration or build order, and promotes the backup on removal.
#[test]
fn colliding_fitting_ids_resolve_identically_in_any_build_order() {
    let key_a: u64 = 10_312_684_612_891_328_722;
    let key_b: u64 = 10_473_125_591_208_313_042;
    assert_eq!(
        crate::fittings::fitting_id(key_a, 2),
        crate::fittings::fitting_id(key_b, 2),
        "reviewer keys must still exercise the real 32-bit wire-id collision"
    );

    let make_brick = |key: u64, x_cells: i32| {
        let mut s = Site::level([x_cells * 10, 1000 * 10], 0, 100);
        s.key = key;
        s.style = HouseStyle::BrickCommercial as u8;
        s.streets = 0b11;
        s.floors = 2;
        s.trade = 0; // Grocery -> Brick ShopStair with fascia fittings
        s
    };

    let run_order = |build_first: usize| -> (usize, Vec<i32>, Vec<u8>) {
        reset();
        crate::fittings::clear();
        let sites = vec![make_brick(key_a, 1000), make_brick(key_b, 1400)];
        let placed = landmarks::raise(&sites);
        let order = if build_first == 0 { [0usize, 1] } else { [1, 0] };
        for idx in order {
            landmarks::ensure_house_fittings(placed[idx].0);
        }
        let n = crate::fittings::tell(800, 800, 1200);
        assert!(n >= 3, "expected colliding BrickCommercial houses' fittings, got {n}");
        let words = unsafe {
            std::slice::from_raw_parts(crate::fittings::told(), n * crate::fittings::FITTING_STRIDE).to_vec()
        };
        let text = unsafe {
            std::slice::from_raw_parts(crate::fittings::text_ptr(), crate::fittings::text_len()).to_vec()
        };
        (n, words, text)
    };

    let ab = run_order(0);
    let ba = run_order(1);
    assert_eq!(ab, ba, "colliding fitting survivor depended on build order");

    // Also verify forced 32-bit wire-id collision resolves identically in any order.
    let mut store_ab = crate::fittings::FittingsStore::new();
    let mut store_ba = crate::fittings::FittingsStore::new();
    let base = crate::fittings::Fitting {
        sort: crate::fittings::Sort::Fascia,
        form: 0,
        proxy: crate::fittings::Proxy::None,
        at: [0.0; 3],
        turn: 0,
        yaw: 0.0,
        size: [80, 12, 8],
        kinds: [1, 2, 3],
        text: Some("SHOP A".into()),
        anchor: [0, 0, 10, 10],
        mass: 40,
        lit: true,
        seed: 1,
    };
    let mut fa = crate::fittings::PlacedFitting::from_fitting(key_a, 2, &base, [1000, 200, 1000], 0);
    let mut fb = crate::fittings::PlacedFitting::from_fitting(
        key_b,
        2,
        &crate::fittings::Fitting { text: Some("SHOP B".into()), seed: 2, ..base },
        [2000, 200, 1000],
        0,
    );
    fa.id = 4_166_272_956;
    fb.id = 4_166_272_956;
    store_ab.register_keyed((key_a, 2), fa.clone());
    store_ab.register_keyed((key_b, 2), fb.clone());
    store_ba.register_keyed((key_b, 2), fb.clone());
    store_ba.register_keyed((key_a, 2), fa.clone());
    assert_eq!(store_ab.get(4_166_272_956), store_ba.get(4_166_272_956));
    assert_eq!(store_ab.get(4_166_272_956).unwrap().text.as_deref(), Some("SHOP A"));

    reset();
    crate::fittings::clear();
}

/// Item 5 regression & benchmark: 300 downtown towers (~52 MiB built), 10 ordered passes of a
/// lamp scan and 10 ordered passes of a column query. Keeps small query metadata (lamps, fronts,
/// glass/reach) separate from heavy solids so page readers never force rebuilds, and makes the
/// solids cache scan-resistant under ordered sweeps without raising the phone budget (8 MiB).
#[test]
fn downtown_300_towers_resist_ordered_lamp_and_column_scans() {
    let n = 300usize;
    let sites: Vec<Site> = (0..n).map(synthetic_tower).collect();
    let rules = encode_city_rules(&sites);

    let measure = |label: &str, budget: usize| -> (usize, f64, usize, f64) {
        reset();
        crate::fittings::clear();
        STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
        assert_eq!(load_rules(), 0);
        landmarks::set_house_budget(budget);

        // 10 ordered passes of lamp scan
        let mut lamp_builds_after_p1 = 0usize;
        let t_lamp = Instant::now();
        let mut lamp_total = 0usize;
        for pass in 0..10 {
            let b0 = landmarks::house_total_builds();
            for i in 0..n {
                let id = landmarks::HOUSES + i as u32;
                for k in 0..64 {
                    if landmarks::lamp(id, k).is_none() {
                        break;
                    }
                    lamp_total += 1;
                }
            }
            if pass >= 1 {
                lamp_builds_after_p1 += landmarks::house_total_builds() - b0;
            }
        }
        let lamp_ms_per_pass = t_lamp.elapsed().as_secs_f64() * 1e3 / 10.0;
        assert!(lamp_total > 0);

        // Reset cache (fresh load) for 10 ordered passes of column query
        reset();
        crate::fittings::clear();
        STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
        assert_eq!(load_rules(), 0);
        landmarks::set_house_budget(budget);

        let mut col_builds_after_p1 = 0usize;
        let t_col = Instant::now();
        let mut solid_hits = 0usize;
        for pass in 0..10 {
            let b0 = landmarks::house_total_builds();
            for i in 0..n {
                let id = landmarks::HOUSES + i as u32;
                if landmarks::kind_at_world(id, 15.0, 10.0, 10.0, 15.0, 0.4, [1.0, 0.0]) != 0 {
                    solid_hits += 1;
                }
            }
            if pass >= 1 {
                col_builds_after_p1 += landmarks::house_total_builds() - b0;
            }
        }
        let col_ms_per_pass = t_col.elapsed().as_secs_f64() * 1e3 / 10.0;
        assert!(solid_hits > 0);
        println!(
            "SCAN300 {label:8} ({:2} MiB) | lamp: {:6.2} ms/pass (p2..10 builds={:4}) | col: {:6.2} ms/pass (p2..10 builds={:4})",
            budget >> 20,
            lamp_ms_per_pass,
            lamp_builds_after_p1,
            col_ms_per_pass,
            col_builds_after_p1,
        );
        (lamp_builds_after_p1, lamp_ms_per_pass, col_builds_after_p1, col_ms_per_pass)
    };

    let (phone_lamp_b, _, phone_col_b, _) = measure("phone", 8 << 20);
    let (def_lamp_b, _, def_col_b, _) = measure("24MiB", 24 << 20);

    // Check desktop tier via world_budget(0, ...).
    crate::ffi::world_budget(0, 32, 320, 60_000);
    let desktop_budget = landmarks::house_budget_bytes();
    let (desk_lamp_b, _, desk_col_b, _) = measure("desktop", desktop_budget);

    // Phone budget must remain <= 8 MiB.
    crate::ffi::world_budget(2, 8, 48, 1200);
    assert!(landmarks::house_budget_bytes() <= 8 << 20, "phone budget must not be raised");

    // Lamp scans must trigger ZERO rebuilds on passes 2..10 at every budget (metadata cached apart from solids).
    assert_eq!(phone_lamp_b, 0, "phone lamp scan rebuilt houses on passes 2..10: {phone_lamp_b}");
    assert_eq!(def_lamp_b, 0, "24MiB lamp scan rebuilt houses on passes 2..10: {def_lamp_b}");
    assert_eq!(desk_lamp_b, 0, "desktop lamp scan rebuilt houses on passes 2..10: {desk_lamp_b}");

    // Column scans at sub-working-set budgets must resist thrash (not rebuild all 2,700 on passes 2..10).
    assert!(phone_col_b < 2_500, "phone column scan thrashed completely: {phone_col_b}/2700 builds");
    assert!(def_col_b < 1_800, "24MiB column scan thrashed completely: {def_col_b}/2700 builds");
    assert_eq!(desk_col_b, 0, "desktop budget should hold 300 downtown towers without eviction: {desk_col_b}");

    landmarks::set_house_budget(houses::store::DEFAULT_BUDGET_BYTES);
    reset();
    crate::fittings::clear();
}

#[test]
fn fallen_fascia_survives_reload_and_fittings_are_bounded_and_indexed() {
    reset();
    crate::fittings::clear();

    let make_shop_site = |i: usize| -> Site {
        let gx = (i % 60) as i32;
        let gz = (i / 60) as i32;
        let mut s = Site::level([gx * 6000, gz * 6000], 0, 100);
        s.width = 720;
        s.depth = 840;
        s.floors = 2;
        s.style = HouseStyle::BrickCommercial as u8;
        s.seed = (i as u32).wrapping_mul(1664525).wrapping_add(1013904223);
        s.trade = 0; // Grocery -> BrickCommercial ShopStair with fascia fittings
        s.streets = 0b11;
        s.key = 0x8800_0000_0000_0000u64 + i as u64;
        s
    };

    // Part A: fallen fascia must stay fallen across an identical rules reload.
    let single = vec![make_shop_site(0)];
    let rules_single = encode_city_rules(&single);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules_single));
    assert_eq!(load_rules(), 0);

    let n0 = crate::fittings::tell(-100, -100, 500);
    assert!(n0 > 0, "expected BrickCommercial shop to emit fittings");
    assert!(crate::fittings::has_x_index(), "fittings::tell must use spatial X index instead of scanning all entries");

    let first_id = unsafe { *crate::fittings::told() as u32 };
    assert!(crate::fittings::mark_fallen(first_id), "mark_fallen should mark standing fascia");

    // Identical rules reload must keep the fascia fallen.
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules_single));
    assert_eq!(load_rules(), 0);
    let n1 = crate::fittings::tell(-100, -100, 500);
    assert!(n1 > 0);
    let mut found_fallen = false;
    let words = unsafe { std::slice::from_raw_parts(crate::fittings::told(), n1 * crate::fittings::FITTING_STRIDE) };
    for chunk in words.chunks_exact(crate::fittings::FITTING_STRIDE) {
        if chunk[0] as u32 == first_id {
            let flags = ((chunk[1] as u32) >> 24) as u8;
            assert_ne!(flags & crate::fittings::FLAG_FALLEN, 0, "fallen fascia came back standing after identical reload");
            assert_eq!(flags & crate::fittings::FLAG_LIT, 0, "fallen fascia must stay unlit after identical reload");
            found_fallen = true;
        }
    }
    assert!(found_fallen, "fallen fascia missing after reload");

    // Part B: visiting 2,500 houses across the city must bound registered fittings by unloading old houses,
    // and returning to house 0 must re-register its fittings with damage preserved.
    let count = 2_500usize;
    let city: Vec<Site> = (0..count).map(make_shop_site).collect();
    let per_house = crate::fittings::registered_count();
    assert!(per_house > 0);
    let rules_city = encode_city_rules(&city);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules_city));
    assert_eq!(load_rules(), 0);

    // Ensure house 0 is visited first (its fascia is still fallen), then scan all 2,500 houses.
    let _ = crate::fittings::tell(-100, -100, 500);
    for i in 0..count {
        let id = landmarks::HOUSES + i as u32;
        landmarks::ensure_house_fittings(id);
    }
    let reg_after = crate::fittings::registered_count();
    let unbounded_total = count * per_house;
    assert!(
        reg_after < unbounded_total,
        "registered fittings grew without limit: {reg_after} (expected unloading below {unbounded_total})"
    );
    assert!(
        reg_after <= 2_100 * per_house,
        "registered fittings exceeded bounded cap: {reg_after} (per_house={per_house})"
    );

    // Returning to house 0 re-registers its fittings on demand and preserves fallen damage.
    let n_ret = crate::fittings::tell(-100, -100, 500);
    assert!(n_ret > 0, "returning to house 0 must re-register its unloaded fittings");
    let words_ret = unsafe { std::slice::from_raw_parts(crate::fittings::told(), n_ret * crate::fittings::FITTING_STRIDE) };
    let mut ret_fallen = false;
    for chunk in words_ret.chunks_exact(crate::fittings::FITTING_STRIDE) {
        if chunk[0] as u32 == first_id {
            let flags = ((chunk[1] as u32) >> 24) as u8;
            assert_ne!(flags & crate::fittings::FLAG_FALLEN, 0, "fallen fascia lost damage after unload+reload");
            ret_fallen = true;
        }
    }
    assert!(ret_fallen, "house 0 fascia missing on return");

    reset();
    crate::fittings::clear();
}

/// Item 9 regression: calling `landmarks::reach` (or other REGISTRY readers) inside
/// `landmarks::house_faces`, `landmarks::house_grids`, and `landmarks::column_at_world`
/// callbacks must not panic on a live borrow.
#[test]
fn house_faces_and_grids_callbacks_allow_reentrant_landmark_calls() {
    reset();
    crate::fittings::clear();

    let mut site = Site::level([0, 0], 0, 100);
    site.key = 0x9900_0000_0000_0001u64;
    site.width = 720;
    site.depth = 840;
    site.floors = 4;
    site.style = HouseStyle::SteppedMasonry as u8;
    site.streets = 0b11;
    let placed = landmarks::raise(&[site]);
    let id = placed[0].0;

    let mut face_count = 0usize;
    landmarks::house_faces(id, |_from, _to, _n, _y, _indoors, boards| {
        assert_ne!(boards, 0, "a house says what its boards are painted, or that it has none");
        assert!(landmarks::reach(id).is_some(), "reach inside house_faces must succeed");
        let _ = landmarks::house_let_out(id);
        let _ = landmarks::house_lot(id);
        face_count += 1;
    });
    assert!(face_count > 0, "expected faces from raised house");

    let mut grid_count = 0usize;
    landmarks::house_grids(id, |_lattice, boards| {
        assert_ne!(boards, 0, "as its faces do");
        assert!(landmarks::reach(id).is_some(), "reach inside house_grids must succeed");
        let _ = landmarks::house_let_out(id);
        grid_count += 1;
    });
    assert!(grid_count > 0, "expected lattice grids from raised house");

    let mut layers = [landmarks::Layers::default(), landmarks::Layers::default()];
    let mut made = [0u16; 64];
    let _ = landmarks::column_at_world(
        id,
        &mut layers,
        (9.0, 10.0),
        [1.0, 0.0],
        0.1,
        |i| {
            assert!(landmarks::reach(id).is_some(), "reach inside column_at_world must succeed");
            (i as f32 * 0.1, i as f32 * 0.1)
        },
        0..16,
        &mut made,
    );

    reset();
    crate::fittings::clear();
}

/// Item 10 regression: an unformed style 5 (general-plan) house builds a Ring whose `in_lot` is
/// inclusive on all 4 edges (`deep >= 0.0`). `Site::in_lot` must apply the exact same edge rule
/// so `(18.0, 1.0)` on an 18x21 m lot agrees between record and built house.
#[test]
fn unformed_style_5_in_lot_matches_built_ring_on_edges() {
    for style in 0..=11u8 {
        let mut site = Site::level([0, 0], 0, 100);
        site.key = 0xAA00_0000_0000_0000u64 + u64::from(style);
        site.width = 720; // 18 m
        site.depth = 840; // 21 m
        site.floors = 4;
        site.style = style;
        site.streets = 0b11;
        site.form = None;
        let origin = site.origin();
        let mut built = houses::make(&site);
        built.origin = origin;

        let probes = [
            (18.0f32, 1.0f32),
            (0.0, 1.0),
            (1.0, 0.0),
            (1.0, 21.0),
            (0.0, 0.0),
            (18.0, 21.0),
            (9.0, 10.5),
            (18.01, 1.0),
            (-0.01, 1.0),
            (1.0, 21.01),
            (1.0, -0.01),
        ];
        for (u, w) in probes {
            assert_eq!(
                site.in_lot(origin, u, w),
                built.in_lot(u, w),
                "in_lot mismatch for unformed style={style} at ({u}, {w})"
            );
        }
    }
}

/// Item 11 regression: resident memory accounting in `bench_synthetic_city` must include the
/// `HeroIndex` built lazily on the first `heroes_at` query.
#[test]
fn resident_memory_accounting_includes_hero_index() {
    reset();
    crate::fittings::clear();

    let sites: Vec<Site> = (0..500).map(synthetic_tower).collect();
    let rules = encode_city_rules(&sites);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
    assert_eq!(load_rules(), 0);

    let before_query = extra_mem_bytes();
    let before_index = STATE.with(|s| s.hero_index.borrow().heap_bytes());
    assert_eq!(before_index, 0, "hero index should be built lazily on first query");

    let (with_index, landmarks_bytes, index_bytes) = resident_bytes_with_index();
    assert!(index_bytes > 0, "hero index must be non-empty after first query");
    assert_eq!(
        with_index,
        before_query + index_bytes,
        "resident_bytes_with_index must include hero index bytes"
    );
    assert!(with_index >= landmarks_bytes + index_bytes);
    assert_eq!(landmarks::house_built_count(), 0, "measuring index must not build any house");

    reset();
    crate::fittings::clear();
}

/// Bounds resident heap bytes held by `HouseStore` for N synthetic records and forms (#2580).
/// Fails with decoded `Vec<Site>` + `Arc<Form>` + `reaches` + `origins` + `sorted_keys` (~3-5x wire),
/// passes when raw `HSE1`/`HSX2`/`HSV1` bytes are kept with only compact form byte offsets.
#[test]
fn raw_house_records_bound_heap_bytes_for_synthetic_city() {
    reset();
    crate::fittings::clear();
    let n = 10_000usize;
    let mut sites: Vec<Site> = Vec::with_capacity(n);
    for i in 0..n {
        let mut s = if i % 5 == 0 {
            synthetic_tower(i)
        } else {
            let gx = (i % 200) as i32;
            let gz = (i / 200) as i32;
            let cx = 10_000 + gx * 600;
            let cz = 10_000 + gz * 600;
            let mut plain = Site::level([cx * 10, cz * 10], ((i % 7) as i32) * 100_000, 180);
            plain.key = record::key([cx, cz], [cx + 180, cz + 210]);
            plain.style = (i % 5) as u8;
            plain.trade = (i % 5) as u8;
            plain.floors = (i % 5) as u8;
            plain.seed = 42u32.wrapping_add(i as u32);
            plain
        };
        s.extras.roof_light = ((i % 15) + 1) as u8;
        sites.push(s);
    }
    sites.sort_by_key(|s| s.key);
    let mut rules = PlaceRules::default().encode_wrl1();
    rules.extend_from_slice(&record::encode(&sites));
    let extras: Vec<_> = sites.iter().map(|s| s.extras).collect();
    rules.extend_from_slice(&record::encode_extras(&extras));
    let forms: Vec<(u32, &Form)> = sites
        .iter()
        .enumerate()
        .filter_map(|(i, s)| s.form.as_deref().map(|f| (i as u32, f)))
        .collect();
    let form_count = forms.len();
    rules.extend_from_slice(&houses::encode_forms(forms.into_iter()));
    let wire_bytes = rules.len();

    STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
    assert_eq!(load_rules(), 0);
    assert_eq!(landmarks::house_count(), n);
    assert_eq!(landmarks::house_built_count(), 0);

    let held = landmarks::house_records_bytes();
    // Raw buffer + 8 B per form offset + small slack (must stay well below 1.15x raw wire).
    let max_allowed = wire_bytes + form_count * 16 + (64 << 10);
    assert!(
        held <= max_allowed,
        "HouseStore records held {} bytes for {} records ({} forms), exceeding cap {} (wire={})",
        held,
        n,
        form_count,
        max_allowed,
        wire_bytes,
    );
    // Also verify zero per-house `Hero` structs were materialized in `BayState::heroes`.
    let materialized_heroes = STATE.with(|s| s.heroes.borrow().len());
    assert_eq!(materialized_heroes, 0, "load_rules must not duplicate house records into BayState::heroes");

    reset();
    crate::fittings::clear();
}

/// Verifies that on-demand `Site` decoding from raw `HSE1` + `HSX2` + `HSV1` bytes equals
/// full `record::decode` across all 12 architectural styles, all 5 trades, rich `HSX2` extras,
/// and both plain lots and multi-ring/multi-volume `HSV1` forms (#2580).
#[test]
fn decoded_on_demand_sites_match_full_decode_across_all_styles_and_forms() {
    reset();
    crate::fittings::clear();

    let mut sites: Vec<Site> = Vec::new();
    for style in 0u8..=11 {
        for trade in 0u8..=4 {
            for with_form in [false, true] {
                let idx = sites.len();
                let cx = 12_000 + (idx as i32 % 40) * 500;
                let cz = 12_000 + (idx as i32 / 40) * 500;
                let mut s = if with_form {
                    let mut t = synthetic_tower(idx);
                    t.corner = [cx * 10 + 3, cz * 10 + 7];
                    t.turn = -123_456 + (idx as i32) * 5_000;
                    t.key = record::key([cx, cz], [cx + 375, cz + 325]);
                    t
                } else {
                    let mut p = Site::level([cx * 10 + 3, cz * 10 + 7], -123_456 + (idx as i32) * 5_000, 140 + (idx as i32 % 50));
                    p.key = record::key([cx, cz], [cx + 180, cz + 210]);
                    p
                };
                s.style = style;
                s.trade = trade;
                s.floors = (idx % 6) as u8;
                s.streets = ((idx % 15) + 1) as u8;
                s.scheme = (idx % 8) as u8;
                s.wall_ci = ((idx % 200) + 1) as u8;
                s.eave_2dm = ((idx % 80) + 10) as u8;
                s.detail_flags = (idx & 0xFF) as u8;
                s.seed = 0x1234_5678u32.wrapping_add(idx as u32 * 997);
                let mut g = [[0i16; record::KNOTS]; 4];
                for side in 0..4 {
                    for k in 0..record::KNOTS {
                        g[side][k] = ((side * 17 + k * 23 + idx) % 400) as i16 - 100;
                    }
                }
                s.set_ground_knots(g);
                s.extras = houses::HouseExtras {
                    roof_extra: (idx % 7) as u8,
                    ornament: (idx * 37) as u8,
                    bay_cols: (idx % 8) as u8,
                    trim_ci: ((idx % 240) + 1) as u8,
                    wing_seams: (idx % 16) as u8,
                    yards: ((idx / 2) % 16) as u8,
                    shop_bays: (idx % 6) as u8,
                    ground_pattern: (idx % 4) as u8,
                    side_ground: (idx % 5) as u8,
                    cladding: (idx % 7) as u8,
                    bay_extra: (idx % 4) as u8,
                    ornament2: (idx * 53) as u8 & 0x7F,
                    entry_style: (idx % 6) as u8,
                    base_ci: ((idx % 240) + 1) as u8,
                    win_extra: (idx % 4) as u8,
                    gable_rise_dm: 0,
                    single_home: false,
                    roof_light: ((idx % 15) + 1) as u8,
                };
                sites.push(s);
            }
        }
    }

    let mut house_section = record::encode(&sites);
    let extras: Vec<_> = sites.iter().map(|s| s.extras).collect();
    house_section.extend_from_slice(&record::encode_extras(&extras));
    let forms: Vec<(u32, &Form)> = sites
        .iter()
        .enumerate()
        .filter_map(|(i, s)| s.form.as_deref().map(|f| (i as u32, f)))
        .collect();
    house_section.extend_from_slice(&houses::encode_forms(forms.into_iter()));

    let full_decoded = record::decode(&house_section).expect("full record::decode must succeed");
    assert_eq!(full_decoded.len(), sites.len());

    let mut rules = PlaceRules::default().encode_wrl1();
    rules.extend_from_slice(&house_section);
    STATE.with(|s| s.room.borrow_mut().clone_from(&rules));
    assert_eq!(load_rules(), 0);

    let tuning = houses::HouseTuning::DEFAULT;
    for (i, want) in full_decoded.iter().enumerate() {
        let id = landmarks::HOUSES + i as u32;
        let got = landmarks::decode_house_site(id).expect("on-demand site decode must succeed");
        assert_eq!(&got, want, "on-demand decoded Site mismatch at index {i} (style={}, trade={}, form={})", want.style, want.trade, want.form.is_some());
        assert_eq!(landmarks::house_let_out(id), want.let_out());
        assert_eq!(landmarks::reach(id), Some(want.conservative_reach(want.origin(), tuning)));
        assert_eq!(landmarks::survey_lot(id), Some((want.key, want.lot_lines())));
        let origin = want.origin();
        for &(u, w) in &[(-1.0f32, -1.0f32), (0.5, 0.5), (8.0, 8.0), (20.0, 15.0), (45.0, 45.0)] {
            assert_eq!(
                landmarks::erases_tree(id, u, w),
                want.in_lot(origin, u, w),
                "raw in_lot mismatch at index {i} ({u}, {w})"
            );
        }
    }
    assert_eq!(landmarks::house_built_count(), 0, "all record queries must build zero houses");

    // What a house paves round its lot is the strip that it clears once built, though most are never built to be asked.
    let mut paved = 0;
    for (i, site) in full_decoded.iter().enumerate() {
        let mut built = houses::make(site);
        built.origin = site.origin();
        let id = landmarks::HOUSES + i as u32;
        let [wide, deep] = [site.width, site.depth].map(|v| f32::from(v) / houses::Q);
        for k in 0..240 {
            // Along each side, from inside the lot to past the widest strip.
            let (along, out) = (0.03 + (k / 4 % 10) as f32 * 0.1, (k / 40) as f32 * 0.62 - 0.4);
            let (a, o) = match k % 4 {
                0 => (along * wide, -out),
                1 => (along * wide, deep + out),
                2 => (-out, along * deep),
                _ => (wide + out, along * deep),
            };
            let (u, w) = (built.origin[0] + a, built.origin[1] + o);
            let want = built.clears(u, w) && !built.in_lot(u, w);
            assert_eq!(landmarks::paves(id, u, w), want, "style {} trade {} form {} at {a}, {o}", site.style, site.trade, site.form.is_some());
            paved += usize::from(want);
        }
    }
    assert!(paved > 1000, "{paved}");

    reset();
    crate::fittings::clear();
}


/// What a tower weighs is what decides how many of them a phone or a desktop holds. Half of it was the lists of what stands
/// over each tile of its plan: every floor of an outline had a place of its own, and a slanted wall lay on every tile of its box.
#[test]
fn a_tower_weighs_no_more_than_it_is_told_by() {
    let weigh = |i: usize| houses::make(&synthetic_tower(i)).heap_bytes();
    let mean = (0..60).map(weigh).sum::<usize>() / 60;
    assert!(mean < 195_000, "{mean} bytes a tower");
}

/// A small brick pool cannot hold a city street with every front in quarter cells (#2844): the page says in how many of the
/// finest boxes a generated building may have them. A landmark keeps its own whatever is said.
#[test]
fn a_house_has_quarter_cells_in_as_many_boxes_as_it_is_told() {
    use crate::kinds::{STEEL, grey, kind};
    use crate::landmark_shapes::{BOLD, BOX, Frame, LandmarkShapes, QUARTERED, Shape, THIN};
    reset();
    crate::fittings::clear();
    landmarks(true);
    let rope = Shape {
        kind: kind(STEEL, grey(4)), form: BOX, frame: 0, flags: THIN | BOLD | QUARTERED, cells: [1, 1], count: 12, every: 3.0,
        at: [-16.0, 0.0, 0.0], p: [0.04, 0.04, 0.04, 0.04, 30.0, 0.0, 0.0, 0.0],
    };
    let made = landmarks::LandmarkPack {
        id: 9006, flags: 0, reach: [-20.0, 0.0, -5.0, 20.0, 40.0, 5.0], night: [0.0; 12], volumes: vec![], owns_grid: None, surface_grid: None,
        tread_grid: None, mask_grid: None, decks: vec![], shapes: LandmarkShapes::new(vec![], vec![Frame::FOOT], vec![rope]), house: None,
    };
    assert_eq!(landmarks::load(&made.encode_lnd1()), 1);
    assert_eq!(hero(9006, 9_000, 10_100, 200, 0), 1);
    STATE.with(|s| s.room.borrow_mut().clone_from(&encode_city_rules(&[synthetic_tower(0)])));
    assert_eq!(load_rules(), 0);
    let mut s = Scratch::new();
    s.finer = true;
    /// The blocks of finer cells in the sectors round a place, and those sectors' cells and blocks as they were made.
    fn made_round(s: &mut Scratch, x: i32, z: i32, reach: i32, lod: u32) -> (usize, Vec<(Vec<Kind>, Vec<[Kind; 512]>)>) {
        let side = (SIDE as i32) << lod;
        let mut out = Vec::new();
        for sz in (z - reach).div_euclid(side)..=(z + reach).div_euclid(side) {
            for sx in (x - reach).div_euclid(side)..=(x + reach).div_euclid(side) {
                let sy = 260i32.div_euclid(side);
                s.start(sx, sy, sz, lod);
                make(s);
                let clipped = (s.cells.clone(), whole_blocks(s));
                s.start(sx, sy, sz, lod);
                assert!(make_columns(s, &[!0; SIDE]).is_some());
                assert!(clipped.0 == s.cells, "make_columns and make tell the same cells at {sx},{sy},{sz} of box {lod}");
                assert!(clipped.1 == whole_blocks(s), "and the same finer ones");
                out.push(clipped);
            }
        }
        (out.iter().map(|(_, blocks)| blocks.len()).sum(), out)
    }
    fn whole_blocks(s: &Scratch) -> Vec<[Kind; 512]> {
        let mut at: Vec<_> = s.fine_of.iter().filter(|(cell, _)| s.cells[**cell as usize] & crate::kinds::FINE != 0).collect();
        at.sort_unstable();
        at.into_iter().map(|(_, &block)| s.fine[block as usize]).collect()
    }
    let house = |s: &mut Scratch, boxes: u32, lod: u32| {
        s.house_quarters = boxes;
        made_round(s, 10_180, 10_160, 190, lod)
    };
    assert_eq!(s.house_quarters, 2, "every front in full until told");
    let full = [house(&mut s, 2, 0), house(&mut s, 2, 1)];
    assert!(full[0].0 > 500 && full[1].0 > 100, "{} and {} finer blocks", full[0].0, full[1].0);
    let nearest = [house(&mut s, 1, 0), house(&mut s, 1, 1)];
    assert!(nearest[0] == full[0], "the nearest box is as it was");
    let none = [house(&mut s, 0, 0), house(&mut s, 0, 1)];
    assert_eq!((none[0].0, none[1].0, nearest[1].0), (0, 0, 0));
    assert!(none[1] == nearest[1]);
    let stands = |made: &[(Vec<Kind>, Vec<[Kind; 512]>)]| made.iter().flat_map(|(cells, _)| cells).filter(|&&c| c != 0).count();
    for lod in 0..2 {
        let (with, without) = (stands(&full[lod].1), stands(&none[lod].1));
        assert!(without * 10 > with * 9 && without * 10 < with * 11, "the same building in whole cells: {without} of {with} at box {lod}");
    }
    for lod in 0..2 {
        s.house_quarters = 2;
        let (blocks, all) = made_round(&mut s, 9_000, 10_100, 170, lod);
        assert!(blocks > 10, "{blocks} blocks of the ropes at box {lod}");
        s.house_quarters = 0;
        assert!(made_round(&mut s, 9_000, 10_100, 170, lod).1 == all, "a landmark's own quarters stay");
    }
    landmarks::drop_pack(9006);
    reset();
    crate::fittings::clear();
}

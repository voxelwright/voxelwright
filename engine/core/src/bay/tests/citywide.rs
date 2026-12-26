//! Run alone from engine/core: RUSTFLAGS='--cfg citywide_alloc' cargo test --release --lib citywide_cost -- --ignored --nocapture
use super::*;
use crate::houses::{self, House, Site};
use std::{hint::black_box, time::Instant};

// Count net requested bytes, including hash tables and registered fittings. Opt in
// only for this benchmark so ordinary test binaries keep the default allocator.
#[cfg(citywide_alloc)]
mod memory {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;
    thread_local! { static LIVE: Cell<isize> = const { Cell::new(0) }; }
    pub fn bytes() -> isize {
        LIVE.get()
    }
    struct Count;
    #[global_allocator]
    static ALLOC: Count = Count;
    // SAFETY: forward every allocation and matching layout unchanged to System.
    // A const, drop-free TLS counter never allocates or calls the allocator.
    unsafe impl GlobalAlloc for Count {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let p = unsafe { System.alloc(layout) };
            if !p.is_null() {
                LIVE.set(bytes().wrapping_add(layout.size() as isize));
            }
            p
        }
        unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
            LIVE.set(bytes().wrapping_sub(layout.size() as isize));
            unsafe { System.dealloc(p, layout) }
        }
        unsafe fn realloc(&self, p: *mut u8, layout: Layout, size: usize) -> *mut u8 {
            let q = unsafe { System.realloc(p, layout, size) };
            if !q.is_null() {
                LIVE.set(bytes().wrapping_add(size as isize - layout.size() as isize));
            }
            q
        }
    }
}

// 20 by 32.5 m pitch through the inner 300 m, wider streets on the outskirts.
// Every tenth pair shares a survey key. Encode slopes through the real HSE1 reader.
fn district() -> Vec<Site> {
    let mut bytes = b"HSE1".to_vec();
    bytes.extend(1000u32.to_le_bytes());
    for i in 0..1000 {
        let (col, row) = (i % 40, i / 40);
        let seed = hash(col, row, 2580);
        let fringe = |x: i32| x + x.signum() * (x.abs() - 30000).max(0);
        let x = fringe(col * 2000 - 39000);
        let z = fringe(row * 3250 - 39000);
        let mut s = Site::level([x - 900, z - 1000], (row % 3 - 1) * 105_000, 180 + row * 5);
        s.seed = seed;
        s.key = (i + 1 - i32::from(i % 20 == 1)) as u64;
        s.width = if i % 20 <= 1 {
            800
        } else {
            320 + (seed % 10) as i16 * 40
        };
        s.depth = 560 + ((seed >> 8) % 12) as i16 * 40;
        s.style = (seed % 5) as u8;
        s.trade = ((seed >> 12) % 5) as u8;
        s.streets = if col % 5 == 0 { 3 } else { 1 };
        s.floors = 1 + ((seed >> 18) % 4) as u8;
        let mut record = s.encode_record();
        for (n, knot) in record[40..].as_chunks_mut::<2>().0.iter_mut().enumerate() {
            let t = (n % 9) as i16;
            let (a, o) = [(t, 0), (0, t), (8, t), (t, 8)][n / 9];
            let ground = (col as i16 % 7 - 3) * 4 * a + (row as i16 % 9 - 4) * 6 * o;
            knot.copy_from_slice(&ground.to_le_bytes());
        }
        bytes.extend(record);
    }
    let mut sites = houses::record::decode(&bytes).unwrap();
    for site in sites.iter_mut().skip(1).step_by(20) {
        site.extras.ornament |= houses::record::ORN_SECONDARY_WING;
    }
    sites
}

fn capacity<T>(v: &Vec<T>) -> usize {
    v.capacity() * size_of::<T>()
}

fn breakdown(h: &House) -> [usize; 8] {
    let other = capacity(&h.digs) + capacity(&h.skins) + capacity(&h.lattices);
    let faces = capacity(&h.faces);
    let lamps = capacity(&h.lamps);
    let fittings = capacity(&h.fittings)
        + h.fittings
            .iter()
            .filter_map(|f| f.text.as_ref())
            .map(String::capacity)
            .sum::<usize>();
    let heap = h.heap_bytes();
    [
        heap - faces - lamps - other - fittings,
        faces,
        fittings,
        lamps,
        other,
        heap,
        size_of::<House>(),
        heap + size_of::<House>(),
    ]
}

fn time<T>(label: &str, n: usize, f: impl Fn(usize) -> T) {
    let mut times = [0; 11];
    for t in &mut times {
        let start = Instant::now();
        for i in 0..n {
            black_box(f(black_box(i)));
        }
        *t = start.elapsed().as_nanos();
    }
    times.sort();
    println!(
        "{label} median batch ns/call {:.2}",
        times[5] as f64 / n as f64
    );
}

#[test]
#[ignore = "release CPU benchmark for #2580"]
fn citywide_cost() {
    reset();
    let sites = district();
    for site in &sites[..20] {
        black_box(houses::make(site));
    }
    let mut times = Vec::new();
    let mut sizes = Vec::new();
    for site in &sites {
        #[cfg(citywide_alloc)]
        let before = memory::bytes();
        let start = Instant::now();
        let h = houses::make(site);
        let elapsed = start.elapsed().as_nanos();
        let bytes = breakdown(&h);
        #[cfg(citywide_alloc)]
        assert_eq!(memory::bytes() - before, bytes[5] as isize);
        times.push(elapsed);
        sizes.push(bytes);
    }
    times.sort();
    println!(
        "make ns median/p95/max {:?}",
        [times[499], times[949], times[999]]
    );
    for (i, name) in [
        "geometry+index",
        "faces",
        "fittings",
        "lamps",
        "digs+skins+lattices",
        "heap",
        "struct",
        "total",
    ]
    .iter()
    .enumerate()
    {
        let mut v: Vec<_> = sizes.iter().map(|b| b[i]).collect();
        v.sort();
        println!(
            "{name} sum/median/p95/max {:?}",
            [v.iter().sum(), v[499], v[949], v[999]]
        );
    }
    #[cfg(citywide_alloc)]
    let before = memory::bytes();
    let start = Instant::now();
    let frames = landmarks::raise(&sites);
    let elapsed = start.elapsed();
    #[cfg(citywide_alloc)]
    println!(
        "raise bytes incl frames {} frames {}",
        memory::bytes() - before,
        capacity(&frames)
    );
    println!("raise {elapsed:?}");
    for (id, [x, z], foot, turn) in frames {
        assert_eq!(hero(id, x, z, foot, turn), 1);
    }
    time("built_over", 10000, |i| {
        landmarks::built_over((i % 2000) as u64)
    });
    time("lot_lines", 500, |_| landmarks::lot_lines());
    time("lot_lines_in", 500, |i| {
        let x = (i as i32 * 137) % 6000 - 3000;
        landmarks::lot_lines_in([x, -320], [x + 640, 320])
    });
    time("stand", 10000, |i| {
        stand(landmarks::HOUSES + (i % 1100) as u32)
    });
    time("heroes_at", 50000, |i| {
        heroes_at(
            (i * 137 % 8000) as i32 - 4000,
            (i * 313 % 8001) as i32 - 4000,
            1 << (i % 5),
        )
    });
    for linear in [true, false] {
        time(
            if linear {
                "wall scan linear"
            } else {
                "wall scan indexed"
            },
            5000,
            |i| {
                let x = (i % 200) as i32 * 30 - 3000;
                let (low, high) = ([x - 640, -640], [x + 640, 640]);
                STATE.with(|s| {
                    let all = s.heroes.borrow();
                    if linear {
                        all.iter()
                            .filter(|h| h.sort >= landmarks::HOUSES && h.overlaps(low, high))
                            .count()
                    } else {
                        all.overlapping(low, high)
                            .filter(|h| h.sort >= landmarks::HOUSES)
                            .count()
                    }
                })
            },
        );
    }
    for walls in [true, false] {
        time(if walls { "gather" } else { "grids" }, 200, |i| {
            wall_planes::measure_houses(i as i32 * 30 - 3000, 0, walls)
        });
    }
    // Centered surveyed boxes (world.ts, base 8^3). Like boundary.rs, prefilter each
    // sector once, then ask every column. Count each returned ID once per disk.
    let mut near = std::collections::BTreeSet::new();
    for (size, width) in [(1, 16), (2, 20), (4, 12), (8, 8), (16, 8)] {
        let mut hits = [const { std::collections::BTreeSet::new() }; 5];
        let step = SIDE as i32 * size;
        for sz in -width / 2..width / 2 {
            for sx in -width / 2..width / 2 {
                let (x0, z0) = (sx * step, sz * step);
                let local: Vec<_> = STATE.with(|s| {
                    s.heroes
                        .borrow()
                        .iter()
                        .copied()
                        .filter(|h| {
                            h.low[0] < x0 + step
                                && h.low[1] < z0 + step
                                && h.high[0] >= x0
                                && h.high[1] >= z0
                        })
                        .collect()
                });
                for x in (x0..x0 + step).step_by(size as usize) {
                    for z in (z0..z0 + step).step_by(size as usize) {
                        let r2 = (2 * x + size).pow(2) + (2 * z + size).pow(2);
                        for (h, _, _) in heroes_from_slice(&local, x, z, size).0.iter().flatten() {
                            for (j, r) in [500, 1000, 1500, 3000].iter().enumerate() {
                                if r2 <= (2 * r) * (2 * r) {
                                    hits[j].insert(h.sort);
                                }
                            }
                            if r2 > 6000 * 6000 {
                                hits[4].insert(h.sort);
                            }
                            near.insert(h.sort);
                        }
                    }
                }
            }
        }
        let bytes: usize = near
            .iter()
            .map(|id| sizes[(id - landmarks::HOUSES) as usize][7])
            .sum();
        println!(
            "s={size} {:?} cumulative levels {} / {bytes} bytes",
            hits.map(|h| h.len()),
            near.len()
        );
    }
    reset();
}

#[test]
fn indexes_follow_wings_overwrite_drop_and_reset() {
    reset();
    let a = Site::level([0, 0], 0, 0);
    let b = Site::level([2000, 0], 0, 0);
    let id = landmarks::HOUSES;
    landmarks::raise(&[a.clone(), b]);
    assert!(landmarks::built_over(a.key));
    assert_eq!(landmarks::load(&landmarks::a_bridge(id).encode_lnd1()), 1);
    assert!(landmarks::built_over(a.key));
    assert_eq!(landmarks::lot_lines_in([-500; 2], [500; 2]).len(), 1);
    assert_eq!(landmarks::drop_pack(id + 1), 1);
    assert!(!landmarks::built_over(a.key));
    assert!(landmarks::lot_lines_in([-500; 2], [500; 2]).is_empty());
    landmarks::raise(std::slice::from_ref(&a));
    landmarks::raise(&[]);
    assert!(!landmarks::built_over(a.key));
    landmarks::raise(std::slice::from_ref(&a));
    reset();
    assert!(!landmarks::built_over(a.key));
}

#[test]
fn bounded_lots_match_full_tile_bytes() {
    reset();
    let mut sites = district();
    let mut neighbour = Site::level([4080, 2010], 0, 0);
    neighbour.streets = 1;
    sites.push(neighbour);
    landmarks::raise(&sites);
    let full = landmarks::lot_lines();
    let local = landmarks::lot_lines_in([0; 2], [640; 2]);
    assert!(local.len() < full.len() / 4);
    let render = |lots: &[[houses::record::LotLine; 4]], clear: bool| {
        let mut p = read(&pack()).unwrap();
        p.buildings[0].high[0] = 420;
        if clear {
            p.buildings[0].eave_med = i32::from(NONE);
            p.clear_outline(0, lots);
        } else {
            p.line_up(lots);
        }
        let mut bytes = Vec::new();
        write_bayc(&p, &mut bytes);
        (
            bytes,
            p.edge_len.into_iter().map(f32::to_bits).collect::<Vec<_>>(),
        )
    };
    for clear in [true, false] {
        let expected = render(&full, clear);
        assert!(expected != render(&[], clear));
        assert!(expected == render(&local, clear));
    }
    reset();
}

#[test]
fn dense_hero_queries_match_linear_scans() {
    reset();
    let sites = district();
    for (i, (id, [x, z], foot, turn)) in landmarks::raise(&sites).into_iter().enumerate() {
        let (x, z) = if i < 4 { (-320, -320) } else { (x / 3, z / 3) };
        assert_eq!(hero(id, x, z, foot, turn), 1);
    }
    assert_eq!(hero(landmarks::HOUSES, 5000, 5000, 0, 0), 1);
    let all: Vec<_> = STATE.with(|s| s.heroes.borrow().iter().copied().collect());
    for id in landmarks::HOUSES..=landmarks::HOUSES + 1000 {
        let expected = all.iter().find(|h| h.sort == id).map(|h| {
            [
                h.at[0] as f64,
                h.at[1] as f64,
                h.at[2] as f64,
                h.along[1].atan2(h.along[0]) as f64,
            ]
        });
        assert_eq!(
            stand(id).map(|v| v.map(f64::to_bits)),
            expected.map(|v| v.map(f64::to_bits))
        );
    }
    let mut double = 0;
    for i in 0..12000 {
        let [x, z] = if i < 1000 {
            all[i].low
        } else if i < 2000 {
            all[i - 1000].high
        } else {
            [0, 1].map(|j| (hash(i as i32, j, 2580) % 3600) as i32 - 1800)
        };
        let size = 1 << (i % 5);
        let (got, n) = heroes_at(x, z, size);
        let (want, m) = heroes_from_slice(&all, x, z, size);
        assert_eq!(n, m);
        double += usize::from(n == 2);
        for j in 0..usize::from(n) {
            let (g, u, w) = got[j].unwrap();
            let (h, a, b) = want[j].unwrap();
            assert_eq!(
                (
                    g.sort,
                    g.at,
                    g.low,
                    g.high,
                    g.along.map(f32::to_bits),
                    u.to_bits(),
                    w.to_bits()
                ),
                (
                    h.sort,
                    h.at,
                    h.low,
                    h.high,
                    h.along.map(f32::to_bits),
                    a.to_bits(),
                    b.to_bits()
                )
            );
        }
    }
    assert!(double > 500);
    for [x, z] in [
        [0, 0],
        [-320, -320],
        [640, -640],
        [-1100, 925],
        [2200, 1700],
    ] {
        let field = |linear| {
            STATE.with(|s| s.heroes.borrow_mut().linear = linear);
            wall_planes::field_bits(x, z)
        };
        assert!(
            field(true) == field(false),
            "wall planes or grids differed at {x},{z}"
        );
    }
    STATE.with(|s| s.heroes.borrow_mut().retain(|h| h.sort % 2 == 1));
    assert!(stand(landmarks::HOUSES).is_none());
    assert!(stand(landmarks::HOUSES + 1).is_some());
    reset();
    assert!(stand(landmarks::HOUSES + 1).is_none());
}

#[test]
fn oversized_bounds_merge_in_order_and_do_not_fill_the_grid() {
    let mut grid = landmarks::SpatialGrid::default();
    for i in 0..5 {
        if i % 2 == 0 {
            grid.insert(i, [i32::MIN; 2], [i32::MAX; 2]);
        } else {
            grid.insert(i, [-320; 2], [320; 2]);
        }
    }
    assert_eq!(grid.at(-320, 320).collect::<Vec<_>>(), [0, 1, 2, 3, 4]);
    assert_eq!(grid.at(-321, 320).collect::<Vec<_>>(), [0, 2, 4]);
    assert_eq!(grid.area([-320; 2], [320; 2], 5), [0, 1, 2, 3, 4]);
    assert_eq!(grid.area([i32::MIN; 2], [i32::MAX; 2], 5), [0, 1, 2, 3, 4]);
    assert!(grid.any([-320; 2], [320; 2], 5, |i| i == 3));
    assert!(!grid.any([-321; 2], [-321; 2], 5, |i| i == 3));
}

#[test]
#[ignore = "Set HSE_SAMPLE to an encoded HSE1 + HSX2 district"]
fn measured_district() {
    let bytes = std::fs::read(std::env::var("HSE_SAMPLE").unwrap()).unwrap();
    let (mut sites, rest) = houses::record::decode_prefix(&bytes).unwrap();
    if !rest.is_empty() {
        let (extras, tail) = houses::record::decode_extras_prefix(rest).unwrap();
        assert!(tail.is_empty());
        assert_eq!(sites.len(), extras.len());
        for (site, extra) in sites.iter_mut().zip(extras) {
            site.extras = extra;
        }
    }
    let mut sum = 0;
    let mut largest = 0;
    let mut extent = [0f32; 4];
    for site in &sites {
        let h = houses::make(site);
        let n = breakdown(&h)[7] + 2 * size_of::<usize>();
        sum += n;
        largest = largest.max(n);
        let r = h.reach();
        for (dst, v) in extent.iter_mut().zip([
            -r[0],
            -r[2],
            r[3] - site.width as f32 / 40.,
            r[5] - site.depth as f32 / 40.,
        ]) {
            *dst = dst.max(v);
        }
    }
    println!(
        "{} wings, {sum} bytes, max {largest}, overhang {extent:?}, trait {}",
        sites.len(),
        size_of::<crate::place_rules::BuildingTrait>()
    );
    compare_eager(&sites);
}

fn install(sites: &[Site]) {
    reset();
    for (id, [x, z], foot, turn) in landmarks::raise(sites) {
        assert_eq!(hero(id, x, z, foot, turn), 1);
    }
    assert_eq!(landmarks::house_stats(), Default::default());
}

fn compare_eager(sites: &[Site]) {
    install(sites);
    let mut wings = std::collections::HashMap::new();
    let mut eager = Vec::new();
    let mut expected = crate::fittings::FittingsStore::new();
    for (i, site) in sites.iter().enumerate() {
        let mut h = houses::make(site);
        let [dx, dz] = site.corner.map(|v| v.rem_euclid(10) as f32 * 0.01);
        let turn = site.turn as f32 * 1e-6;
        h.origin = [
            dx * turn.cos() + dz * turn.sin(),
            dz * turn.cos() - dx * turn.sin(),
        ];
        h.key = site.key;
        let wing = wings.entry(site.key).or_insert(0u64);
        h.fitting_key = site.key ^ wing.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        *wing += 1;
        for f in h.hung(site) {
            expected.register(f);
        }
        let id = landmarks::HOUSES + i as u32;
        let loose = landmarks::bounds(id).unwrap();
        let reach = h.reach();
        for axis in [0, 2] {
            assert!(
                loose[axis] <= reach[axis] && loose[axis + 3] >= reach[axis + 3],
                "{id} {loose:?} {reach:?}"
            );
        }
        assert_eq!(landmarks::reach(id), Some(reach));
        assert_eq!(
            houses::tests::deep_house_fingerprint(&landmarks::exact(id).unwrap()),
            houses::tests::deep_house_fingerprint(&h)
        );
        let mut faces = Vec::new();
        landmarks::house_faces(id, |a, b, n, y, inside| {
            // A caller can re-enter the registry, even on a cache miss.
            assert!(landmarks::built_over(site.key));
            faces.push((a, b, n, y, inside));
        });
        let m = 1. / houses::Q;
        let point = |p: [f32; 2]| [p[0] * m + h.origin[0], p[1] * m + h.origin[1]];
        assert_eq!(
            faces,
            h.faces
                .iter()
                .map(|f| (
                    point(f.from),
                    point(f.to),
                    f.n,
                    f.y.map(|v| v * m),
                    f.indoors
                ))
                .collect::<Vec<_>>()
        );
        for (j, l) in h.lamps.iter().enumerate() {
            let [a, y, o] = l.at.map(|v| v / houses::Q);
            assert_eq!(
                landmarks::lamp(id, j),
                Some([
                    a + h.origin[0],
                    y,
                    o + h.origin[1],
                    if l.out { 4. } else { 2. } + l.warm
                ])
            );
        }
        assert!(landmarks::lamp(id, h.lamps.len()).is_none());
        for step in [1, 2, 4] {
            let s = step as f32 * 0.1;
            // Full vertical transects across the facade, projecting bays,
            // interior and rear wall at each near cell size.
            for x in 0..(site.width as i32 / (4 * step)) {
                let place = (
                    h.origin[0] + (x as f32 + 0.5) * s,
                    h.origin[1] + [0.05, -0.45, 2.5, site.depth as f32 / 40. - 0.1][x as usize % 4],
                );
                let mut mid = reach[1] + s * 0.5;
                while mid < reach[4] {
                    let (mut want, mut got) = ([0; 64], [0; 64]);
                    h.column(place, mid, s, 0..64, &mut want);
                    landmarks::column_at_world(
                        id,
                        &mut Default::default(),
                        place,
                        [1., 0.],
                        s,
                        |j| (mid + j as f32 * s, 1.),
                        0..64,
                        &mut got,
                    );
                    assert_eq!(got, want);
                    mid += 64. * s;
                }
            }
        }
        eager.push(reach);
    }
    let all: Vec<_> = STATE.with(|s| s.heroes.borrow().iter().copied().collect());
    for h in &all {
        for size in [1, 2, 4] {
            for x in (h.low[0]..h.high[0]).step_by(23) {
                for z in (h.low[1]..h.high[1]).step_by(31) {
                    let want: Vec<_> = all
                        .iter()
                        .zip(&eager)
                        .filter_map(|(hero, r)| {
                            let (a, o) = hero.local(x, z, to_middle(size));
                            (a >= r[0] && a < r[3] && o >= r[2] && o < r[5]).then_some(hero.sort)
                        })
                        .take(2)
                        .collect();
                    assert_eq!(
                        heroes_at(x, z, size)
                            .0
                            .iter()
                            .flatten()
                            .map(|v| v.0.sort)
                            .collect::<Vec<_>>(),
                        want
                    );
                }
            }
        }
    }
    let low = |i: usize| all.iter().map(|h| h.low[i]).min().unwrap();
    let (x, z) = (low(0), low(1));
    assert!(
        all.iter()
            .all(|h| h.high[0] < x + 8192 && h.high[1] < z + 8192)
    );
    let n = expected.tell(x, z, 8192);
    assert!(n > 0);
    assert_eq!(crate::fittings::tell(x, z, 8192), n);
    // SAFETY: tell populated these two buffers and neither is mutated during comparison.
    unsafe {
        assert_eq!(
            std::slice::from_raw_parts(
                crate::fittings::told(),
                n * crate::fittings::FITTING_STRIDE
            ),
            expected.told_words()
        );
        assert_eq!(
            std::slice::from_raw_parts(crate::fittings::text_ptr(), crate::fittings::text_len()),
            expected.text_bytes()
        );
    }
    reset();
}

#[test]
fn sixty_seven_wings_match_eager_cells_hits_faces_lamps_and_fitting_wire() {
    let mut sites = district();
    sites.truncate(67);
    for (i, h) in sites.iter_mut().enumerate() {
        h.corner = [(i as i32 % 11) * 1583 - 8100, (i as i32 / 11) * 2507 - 8100];
        if i < 24 {
            h.key = 1000 + i as u64 / 2;
        }
    }
    compare_eager(&sites);
}

#[test]
fn fallen_awning_and_identical_rebuild_survive_lru_churn() {
    use crate::fittings::{self, Sort};
    let mut a = houses::tests::corner();
    a.corner = [0, 0];
    let mut b = a.clone();
    b.key += 1;
    b.corner = [20000, 0];
    install(&[a.clone(), b]);
    let id = landmarks::HOUSES;
    let generation = pack_gen();
    let h = landmarks::exact(id).unwrap();
    let awning = h.hung(&a).find(|f| f.sort == Sort::Awning).unwrap().id;
    let cap = landmarks::house_stats().resident_bytes;
    landmarks::house_limit(cap);
    assert!(fittings::mark_fallen(awning));
    let before = houses::tests::deep_house_fingerprint(&h);
    let mut columns = [0; 64];
    h.column((4., 0.05), 0.05, 0.1, 0..64, &mut columns);
    std::mem::drop(h);
    landmarks::exact(id + 1).unwrap();
    assert!(landmarks::built_over(a.key));
    assert_eq!(fittings::tell(-100, -100, 500), 0);
    let rebuilt = landmarks::exact(id).unwrap();
    assert_eq!(before, houses::tests::deep_house_fingerprint(&rebuilt));
    let mut after = [0; 64];
    rebuilt.column((4., 0.05), 0.05, 0.1, 0..64, &mut after);
    assert_eq!(columns, after);
    let n = fittings::tell(-100, -100, 500);
    // SAFETY: the query above packed n records. No intervening writes.
    let records =
        unsafe { std::slice::from_raw_parts(fittings::told(), n * fittings::FITTING_STRIDE) };
    let aw = records
        .chunks_exact(fittings::FITTING_STRIDE)
        .find(|r| r[0] as u32 == awning)
        .unwrap();
    assert_eq!((aw[1] >> 24) as u8, fittings::FLAG_FALLEN);
    assert!(!fittings::mark_fallen(awning));
    let stats = landmarks::house_stats();
    assert_eq!(
        (stats.builds, stats.evictions, stats.thrash_rebuilds),
        (3, 2, 1)
    );
    assert_eq!((stats.resident_bytes, stats.resident_houses), (cap, 1));
    assert_eq!(generation, pack_gen());
    reset();
}

#[test]
fn coarse_windows_and_blast_do_not_depend_on_residency() {
    let site = Site::level([2000, 2000], 0, 180);
    install(&[site]);
    let id = landmarks::HOUSES;
    for size in [8, 16] {
        let s = size as f32 * 0.1;
        let mut lit = 0;
        // Midpoints of the legacy 4.4 m shop plus three 3 m upper storeys.
        for y in [5.9, 8.9, 11.9] {
            let mut panes = 0;
            for x in 0..(180 / size) {
                let k = landmarks::kind_at_world(id, (x as f32 + 0.5) * s, y, y, 0.2, s, [1., 0.]);
                if material(k) == GLASS {
                    panes += 1;
                    lit += usize::from(k >> 8 > 248);
                }
            }
            assert!(panes > 0);
        }
        assert!(lit > 0);
    }
    assert_eq!(landmarks::house_stats().builds, 0);
    assert!(landmarks::house_stats().coarse_hits > 0);
    STATE.with(|st| *st.room.borrow_mut() = pack());
    assert_eq!(load(), 1);
    let mut s = Scratch::new();
    let damage = crate::Edit::Ball {
        centre: [280, 248, 204],
        radius: 35,
        kind: 0,
    };
    for lod in [3, 4] {
        crate::fill(&mut s, 0, 0, 0, lod, &[]);
        let intact = s.cells.clone();
        crate::fill(&mut s, 0, 0, 0, lod, std::slice::from_ref(&damage));
        let damaged = s.cells.clone();
        let impact = at(280 >> lod, 248 >> lod, 204 >> lod);
        assert_ne!(intact[impact], 0);
        assert_eq!(damaged[impact], 0);
        landmarks::house_limit(0);
        crate::fill(&mut s, 0, 0, 0, lod, std::slice::from_ref(&damage));
        assert!(s.cells == damaged);
        landmarks::house_limit(landmarks::HOUSE_CACHE_BYTES);
        landmarks::exact(id).unwrap();
    }
    reset();
}

#[test]
fn htun_reload_flushes_exact_geometry() {
    let mut site = Site::level([0, 0], 0, 0);
    site.style = 1;
    reset();
    let load_tuned = |storey_scale| {
        let mut wire = PlaceRules::default().encode_wrl1();
        wire.extend(houses::record::encode(std::slice::from_ref(&site)));
        wire.extend(
            houses::HouseTuning {
                storey_scale,
                ..Default::default()
            }
            .encode(),
        );
        STATE.with(|st| *st.room.borrow_mut() = wire);
        assert!(load_rules() >= 0);
        assert_eq!(landmarks::house_stats(), Default::default());
        landmarks::exact(landmarks::HOUSES).unwrap()
    };
    let a = load_tuned(1.);
    let b = load_tuned(1.25);
    assert!(!std::rc::Rc::ptr_eq(&a, &b));
    assert!(b.reach()[4] > a.reach()[4]);
    reset();
    houses::tuning::reset();
}

#[test]
fn two_cores_and_server_players_get_the_same_near_answers() {
    let run = |reverse: bool| {
        let sites = district();
        install(&sites);
        let cap = 512 * 1024;
        landmarks::house_limit(cap);
        let mut answers = Vec::new();
        for i in 0..48 {
            let player = usize::from(reverse) ^ (i % 2);
            let n = player * 500 + (i / 2) % 12;
            let id = landmarks::HOUSES + n as u32;
            let h = landmarks::exact(id).unwrap();
            let mut cells = [0; 64];
            h.column((1.3, 0.1), 0.05, 0.1, 0..64, &mut cells);
            let [x, z] = sites[n].corner.map(|c| c.div_euclid(10));
            let y = sites[n].foot + 50;
            let result = [0, 5, 10, 15].map(|d| {
                let k = kind_single(x + d, y, z);
                assert_eq!(solid_single(x + d, y, z), k != 0);
                k
            });
            answers.push((id, cells, result, houses::tests::deep_house_fingerprint(&h)));
            assert!(landmarks::house_stats().resident_bytes <= cap);
        }
        assert!(landmarks::house_stats().thrash_rebuilds > 0);
        answers.sort();
        reset();
        answers
    };
    let worker = std::thread::spawn(move || run(true));
    assert_eq!(run(false), worker.join().unwrap());
}

#[test]
fn fine_tile_can_ask_for_fittings_before_geometry_and_after_eviction() {
    let mut a = houses::tests::corner();
    a.corner = [2000, 2000];
    let mut b = a.clone();
    b.key += 1;
    b.corner = [30000, 30000];
    install(&[a, b]);
    STATE.with(|st| *st.room.borrow_mut() = pack());
    assert_eq!(load(), 1);
    let nearby = crate::fittings::tell(0, 0, 640);
    assert!(nearby > 0);
    assert_eq!(crate::fittings::tell(2800, 2800, 640), 0);
    assert_eq!(landmarks::house_stats().builds, 1);
    landmarks::house_limit(0);
    assert_eq!(landmarks::house_stats().resident_bytes, 0);
    assert_eq!(crate::fittings::tell(0, 0, 640), nearby);
    assert_eq!(super::super::drop(0, 0, 10), 0);
    assert_eq!(crate::fittings::tell(0, 0, 640), 0);
    reset();
}

#[test]
fn fine_fittings_are_incremental_nearest_first_and_cancel_on_drop() {
    let a = Site::level([20000, 0], 0, 0);
    let b = Site::level([0, 0], 0, 0);
    install(&[a, b]);
    landmarks::fine_houses(std::iter::once(([-200; 2], [2500; 2])));
    assert_eq!(landmarks::house_stats().builds, 0);
    assert!(landmarks::warm_house(0, 0., 0.));
    assert_eq!(landmarks::house_stats().builds, 1);
    assert!(!landmarks::warm_house(landmarks::HOUSES + 1, 0., 0.));
    landmarks::fine_houses(std::iter::empty());
    assert!(!landmarks::warm_house(0, 0., 0.));
    assert!(landmarks::exact(landmarks::HOUSES).is_some());
    assert_eq!(landmarks::house_stats().builds, 2);
    reset();
}

#[test]
fn pending_fittings_leave_the_near_wall_field_warm() {
    let mut sites = district();
    let fine = sites.len() as u64;
    // A later demand read outside the fine tiles will need cache space.
    sites.push(Site::level([120000, 0], 0, 0));
    let budget = (192 << 20) / 16;
    let load = || {
        install(&sites);
        landmarks::house_limit(budget);
        landmarks::fine_houses(std::iter::once(([-9000; 2], [9000; 2])));
    };
    let fittings = || crate::fittings::tell(-4000, -4000, 8000);
    load();
    let expected = fittings();
    assert!(expected > 0);

    load();
    let walls = wall_planes::field_bits(0, 0);
    let near = landmarks::house_stats().builds;
    assert!(near > 0 && near < fine);

    // After room reads the page drains the remaining fine fittings, two per
    // frame. A pack arrival can then ask for the same walls and grids again.
    for _ in near..fine {
        assert!(landmarks::warm_house(0, 0., 0.));
        assert!(landmarks::house_stats().resident_bytes <= budget);
    }
    assert!(!landmarks::warm_house(0, 0., 0.));
    assert_eq!(fittings(), expected);
    assert_eq!(landmarks::house_stats().builds, fine);
    assert_eq!(landmarks::house_stats().evictions, 0);
    landmarks::exact(landmarks::HOUSES + fine as u32).unwrap();
    assert!(landmarks::house_stats().evictions > 0);
    assert!(wall_planes::field_bits(0, 0) == walls);
    assert_eq!(landmarks::house_stats().thrash_rebuilds, 0);
    reset();
}

#[test]
fn dense_wings_fit_desktop_share_and_distinguish_recent_evictions() {
    let mut sites = district();
    sites.extend_from_within(0..5);
    install(&sites);
    let budget = (192 << 20) / 16;
    landmarks::house_limit(budget);
    let visit = |i| {
        landmarks::exact(landmarks::HOUSES + i).unwrap();
    };
    for i in 0..1005 {
        visit(i);
        assert!(landmarks::house_stats().resident_bytes <= budget);
    }
    let full = landmarks::house_stats();
    assert_eq!(full.builds, 1005);
    assert!(full.evictions > 0 && full.resident_houses > 32);
    for i in 973..1005 {
        visit(i);
    }
    assert_eq!(landmarks::house_stats().builds, 1005);
    visit(0);
    assert_eq!(landmarks::house_stats().recent_eviction_rebuilds, 0);
    let next = full.evictions as u32;
    visit(next);
    assert_eq!(landmarks::house_stats().recent_eviction_rebuilds, 1);
    assert!(landmarks::house_stats().resident_bytes <= budget);
    reset();
}

#[test]
fn projected_bay_crosses_a_tile_boundary_without_loading_the_lot() {
    let mut site = Site::level([0, 3200], 0, 0);
    site.bays.push(houses::BaySpec {
        side: 0,
        shape: houses::record::BAY_SHAPE_SQUARE,
        at: 320,
        w: 144,
        out: 48,
    });
    install(&[site]);
    let (hits, n) = heroes_at(80, 310, 8);
    assert_eq!(n, 1);
    let (hero, u, w) = hits[0].unwrap();
    assert_ne!(landmarks::kind_at_world(hero.sort, u, 6., 6., w, 0.8, hero.along), 0);
    assert_eq!(landmarks::house_stats().builds, 0);
    landmarks::fine_houses(std::iter::once(([0, 0], [319, 319])));
    assert!(landmarks::warm_house(0, 80., 310.));
    assert_eq!(landmarks::house_stats().builds, 1);
    reset();
}

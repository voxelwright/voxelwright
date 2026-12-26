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
        for (n, knot) in record[40..].chunks_exact_mut(2).enumerate() {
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
    // heap_bytes includes the private solids/parts/places and starts/held, but omits fittings.
    let heap = h.heap_bytes() + fittings;
    [
        h.heap_bytes() - faces - lamps - other,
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

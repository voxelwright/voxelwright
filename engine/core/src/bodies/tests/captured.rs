//! Blasts as a slow run of the Action Slice on the ROG Ally recorded them (#1924), on the city's own tiles, through the
//! calls the mover makes. Each step is timed stage by stage (`stats::stages`), so a slow one says what it was slow at.
//!
//! The tiles are a build's, not the repository's, so this is run by hand:
//!
//!     # Add TIMES=1 JITTER=8 for the desktop body-cap spike at tick 399.
//!     SF_TILES=<engine/dist-sf/sf/releases/…/tiles/0> cargo test --release captured_blasts -- --ignored --nocapture

use crate::bodies::stats::{self, StepStats, stages};
use crate as ffi;

struct Run {
    name: &'static str,
    /// As `world_budget` takes it: tier, sectors kept, bodies, fires.
    budget: (u32, usize, usize, usize),
    hits: [[i32; 4]; 4],
}

const RUNS: [Run; 3] = [
    Run {
        name: "phone-run1",
        budget: (2, 10, 48, 1200),
        hits: [[502383, 485, 678123, 12], [501526, 489, 678430, 12], [501392, 504, 678226, 32], [501178, 530, 678242, 32]],
    },
    Run {
        name: "desktop-min-run1",
        budget: (0, 48, 160, 6000),
        hits: [[499217, 400, 678875, 12], [499253, 475, 678580, 12], [499443, 506, 678365, 32], [493171, 512, 679330, 32]],
    },
    Run {
        name: "desktop-min-run2",
        budget: (0, 48, 160, 6000),
        hits: [[500702, 422, 678497, 12], [500924, 452, 678507, 12], [500345, 528, 678758, 32], [500647, 407, 678707, 32]],
    },
];

struct Tick {
    index: usize,
    ms: f64,
    told: StepStats,
    stages: Vec<stages::Spent>,
}

fn replay(run: &Run, tiles: &std::path::Path, jittered: bool) -> Vec<Tick> {
    crate::world_forget();
    crate::bay_begin();
    let (tier, keeps, bodies, fires) = run.budget;
    ffi::world_budget(tier, keeps, bodies, fires);
    let mut held = std::collections::BTreeSet::new();
    for [x, _, z, _] in run.hits {
        for tx in (x - 1196).div_euclid(2500)..=(x + 1196).div_euclid(2500) {
            for tz in (z - 1196).div_euclid(2500)..=(z + 1196).div_euclid(2500) {
                if !held.insert((tx, tz)) { continue; }
                let tile = std::fs::read(tiles.join(format!("{tx}_{tz}.bay"))).expect("a tile of the captured street");
                let room = crate::bay_room(tile.len());
                // SAFETY: `bay_room` gives room for that many bytes, and nothing else is told between.
                unsafe { std::ptr::copy_nonoverlapping(tile.as_ptr(), room, tile.len()) };
                assert_ne!(crate::bay_load(), 0);
            }
        }
    }
    ffi::bodies_set_env(1, 0.0, 0.0);
    let mut ticks = Vec::new();
    let mut advance = |steps: usize| {
        for _ in 0..steps {
            stages::take();
            let from = std::time::Instant::now();
            ffi::bodies_advance(1.0 / 30.0);
            ticks.push(Tick { index: ticks.len(), ms: from.elapsed().as_secs_f64() * 1e3, told: stats::told(), stages: stages::take() });
        }
    };
    for [x, y, z, radius] in run.hits {
        ffi::world_set_focus(x, z);
        let words = ffi::bodies_blast(x, y, z, radius, -1, 1);
        assert!(jittered || words > 0);
        if radius == 12 {
            // As the mover asks after a rocket in paged mode.
            let [x, y, z] = [x, y, z].map(|v| (v.div_euclid(4) - 5) * 4);
            if ffi::bodies_structural_brick_check(x, y, z, 10, 10, 10) > 0 { ffi::bodies_flush(); }
        }
        advance(90);
    }
    // What fell goes on breaking what it lands on.
    advance(600);
    ticks
}

#[test]
#[ignore = "reads a city build's tiles (SF_TILES) and prints times"]
fn captured_blasts_say_which_stage_is_slow() {
    let tiles = std::path::PathBuf::from(std::env::var_os("SF_TILES").expect("SF_TILES: a release's tiles/0"));
    let told = |t: &Tick| {
        let s = t.told;
        format!("bodies {} contacts {} pairs {} builds {} (contacts {} support {} far {} tall {} breaks {} rest {}) | at once {} ({}) jobs done {} solves {} | far gathered {} released {} ({}) | tall {} ({}) | rubble {}",
            s.bodies, s.contacts, s.pair_points, s.sector_builds, s.contact_builds, s.support_builds, s.far_builds, s.tall_builds,
            s.break_builds, s.rest_builds, s.sync_releases, s.sync_cells, s.support_done, s.solve_slices,
            s.far_gathered, s.far_releases, s.far_cells, s.tall_solves, s.tall_cells, s.rubble_cells)
    };
    let sum = |ticks: &[&Tick]| {
        let mut all: Vec<stages::Spent> = Vec::new();
        for s in ticks.iter().flat_map(|t| &t.stages) {
            match all.iter_mut().find(|a| (a.0, a.1) == (s.0, s.1)) {
                Some(a) => a.2 += s.2,
                None => all.push(*s),
            }
        }
        all.sort_by(|a, b| b.2.total_cmp(&a.2));
        all
    };
    // Reproduce one offset from the Wasm barrage (test/step-stats.mjs --barrage).
    let pass = std::env::var("JITTER").map_or(0, |s| s.parse::<i32>().expect("jitter pass"));
    for mut run in RUNS {
        if pass != 0 {
            if run.name != "desktop-min-run1" { continue; }
            let d = |k| ((pass * 7 + k * 5) % 9) - 4;
            for (i, [x, y, z, _]) in run.hits.iter_mut().enumerate() {
                let i = i as i32;
                *x += d(i);
                *y += d(i + 3).div_euclid(2);
                *z += d(i + 6);
            }
        }
        let ticks = replay(&run, &tiles, pass != 0);
        let mut slow: Vec<&Tick> = ticks.iter().collect();
        slow.sort_by(|a, b| b.ms.total_cmp(&a.ms));
        eprintln!("\n{}: {} steps, {:.0} ms in all, the slowest {:.1} ms", run.name, ticks.len(), ticks.iter().map(|t| t.ms).sum::<f64>(), slow[0].ms);
        for t in &slow[..5] {
            eprintln!("  tick {}  {:5.1} ms  {}", t.index, t.ms, told(t));
            for s in t.stages.iter().take(10).filter(|s| s.2 >= 0.1) { eprintln!("      {:6.2}  {}  (in {})", s.2, s.0, s.1); }
        }
        let worst = &slow[..slow.len() / 20];
        eprintln!("  the slowest {} steps together:", worst.len());
        let all = sum(worst);
        let whole: f64 = all.iter().map(|s| s.2).sum();
        for s in all.iter().take(14) { eprintln!("      {:7.1} ms  {:4.1}%  {}  (in {})", s.2, 100.0 * s.2 / whole, s.0, s.1); }
    }
}

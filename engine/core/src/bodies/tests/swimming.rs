//! A figure in the sea: afloat, under, on its way out, and dry in a road tunnel (#2372).
use super::*;
use living::tests::{level, person, the, tipped};

const BED: i32 = 2400;
/// The middle of the strip `level` lays.
const AT: [i32; 2] = [780, 4065];
/// A person's sprint (cells/s), and what share of it a jog is (`engine/page/person.ts`).
const SPRINT: f32 = 70.0;
const JOG: f32 = 37.0 / 70.0;

struct Swim {
    world: Bodies,
    id: u32,
    sea: f32,
}

impl Swim {
    /// A person let go of with their feet `over` the sea, which is `depth` over a level bed.
    fn new(depth: i32, over: i32) -> Self {
        let mut world = Bodies::new();
        level(&mut world);
        let sea = (BED + depth) as f32;
        world.sea_level = Some(sea);
        let id = person(&mut world, [AT[0], BED + depth + over, AT[1]], SPRINT);
        Self { world, id, sea }
    }

    /// Told the same for so long. `each` sees the body after every step.
    fn told(&mut self, seconds: f32, [go, side, rise]: V, jump: bool, mut each: impl FnMut(&Body)) {
        for _ in 0..(seconds / STEP).round() as usize {
            self.world.walk(self.id, 0.0, go, side, rise, jump);
            self.world.out.clear();
            self.world.advance(STEP);
            each(the(&self.world, self.id));
        }
    }

    /// Where the bottom of the body is against the sea (cells). Its top is `PERSON[1]` over that.
    fn low(&self) -> f32 {
        low(the(&self.world, self.id)) - self.sea
    }

    fn speed(&self) -> V {
        the(&self.world, self.id).vel
    }
}

fn low(b: &Body) -> f32 {
    b.pos[1] - b.com[1]
}

fn along(v: V) -> f32 {
    v[0].hypot(v[2])
}

/// Afloat: the head out of the water, the shoulders in it.
fn head_out(low: f32) -> bool {
    (-12.0..=-9.0).contains(&low)
}

#[test]
fn a_figure_dives_and_holds_its_depth() {
    let mut deep = Swim::new(200, -10);
    deep.told(1.0, [0.0; 3], false, |_| {});
    let from = deep.low();
    deep.told(1.0, [0.0, 0.0, -1.0], false, |_| {});
    let down = -deep.speed()[1];
    assert!((13.0..=17.0).contains(&down), "dives at {down} cells/s");
    deep.told(3.0, [0.0, 0.0, -1.0], false, |_| {});
    assert!(deep.low() < from - 45.0, "from {from} to {}", deep.low());

    // Over the Bay's own bed, 3 m down.
    let mut bay = Swim::new(30, -10);
    bay.told(4.0, [0.0, 0.0, -1.0], false, |_| {});
    let held = bay.low();
    let (mut least, mut most) = (f32::MAX, f32::MIN);
    bay.told(5.0, [1.0, 0.0, -1.0], false, |b| (least, most) = (least.min(low(b)), most.max(low(b))));
    eprintln!("dives at {down}, held {held}, {least}..{most}");
    assert!(held + PERSON_HIGH < -8.0, "held under: {held}");
    assert!(least >= BED as f32 && most - least < 1.0, "held between {least} and {most} over a bed at {BED}");
}

const PERSON_HIGH: f32 = living::tests::PERSON[1] as f32;

#[test]
fn let_go_it_drifts_up_and_told_to_it_swims_up() {
    for (rise, speeds) in [(0.0, 2.0..=6.0), (1.0, 13.0..=17.0)] {
        let mut swim = Swim::new(200, -110);
        swim.told(1.0, [0.0, 0.0, rise], false, |_| {});
        let up = swim.speed()[1];
        eprintln!("rise {rise}: {up} cells/s");
        assert!(speeds.contains(&up), "rise {rise}: up at {up} cells/s");
        swim.told(40.0, [0.0, 0.0, rise], false, |_| {});
        assert!(head_out(swim.low()), "rise {rise}: afloat at {}", swim.low());
        assert!(swim.speed()[1].abs() < 0.5 && tipped(the(&swim.world, swim.id)) < 3.0);
    }
}

#[test]
fn it_cannot_swim_or_jump_out_of_the_sea() {
    let mut swim = Swim::new(60, -45);
    let mut most = f32::MIN;
    swim.told(8.0, [1.0, 0.0, 1.0], true, |b| most = most.max(low(b)));
    eprintln!("highest {}", most - swim.sea);
    assert!(head_out(most - swim.sea), "rose to {}", most - swim.sea);
    assert!(head_out(swim.low()));
}

#[test]
fn it_swims_at_the_pace_it_is_told() {
    for (under, share, speeds) in [(false, JOG, 18.0..=22.0), (false, 1.0, 29.0..=35.0), (true, JOG, 18.0..=22.0)] {
        let mut swim = Swim::new(200, if under { -100 } else { -10 });
        let rise = if under { -0.5 } else { 0.0 };
        swim.told(1.5, [share, 0.0, rise], false, |_| {});
        let ahead = swim.speed()[0];
        eprintln!("under {under}, share {share}: {ahead} cells/s");
        assert!(speeds.contains(&ahead), "under {under}, share {share}: {ahead} cells/s");
        assert!(under || head_out(swim.low()));
        // Across and ahead at once is no faster, and let go of, it stops.
        swim.told(1.5, [share, share, rise], false, |_| {});
        assert!(along(swim.speed()) <= 35.0, "{:?}", swim.speed());
        swim.told(2.0, [0.0; 3], false, |_| {});
        assert!(along(swim.speed()) < 1.0, "{:?}", swim.speed());
    }
}

#[test]
fn off_a_quay_it_goes_under_and_comes_up_without_a_leap() {
    let mut swim = Swim::new(30, 28);
    let (mut entered, mut deepest, mut leapt) = (false, f32::MAX, f32::MIN);
    let sea = swim.sea;
    swim.told(8.0, [0.0; 3], false, |b| {
        let at = low(b) - sea;
        entered |= at < -PERSON_HIGH;
        deepest = deepest.min(at);
        if entered {
            leapt = leapt.max(at);
        }
    });
    eprintln!("deepest {deepest}, highest after {leapt}");
    assert!(entered, "went under: {deepest}");
    assert!(deepest >= -30.0, "into the bed: {deepest}");
    assert!(head_out(leapt) && head_out(swim.low()), "rose to {leapt}");
}

#[test]
fn it_never_sinks_into_the_bed() {
    // Dived at the bed, and at a bed that comes up to meet it.
    for slope in [None, Some(3)] {
        let mut swim = Swim::new(40, -14);
        if let Some(run) = slope {
            shore(&mut swim.world, run, 20);
        }
        swim.told(12.0, [1.0, 0.0, -1.0], false, |_| {});
        let b = the(&swim.world, swim.id);
        let p = swim.world.place_of(b);
        let bed = slope.map_or(0, |run| ((p[0] as i32 - SHORE) / run + 1).clamp(0, 20)) + BED;
        eprintln!("slope {slope:?}: at {p:?}, {} over the bed", low(b) - bed as f32);
        assert!(p[0] > f64::from(AT[0]) + 330.0, "it gets on: {p:?}");
        assert!((0.0..=3.0).contains(&(low(b) - bed as f32)), "{} over the bed", low(b) - bed as f32);
    }
}

/// Where a shore begins to rise, a cell for every `run` along x.
const SHORE: i32 = 830;

fn shore(world: &mut Bodies, run: i32, high: i32) {
    let sand = kind(CONCRETE, OWN);
    let rows = (0..high)
        .flat_map(|k| (3950..4180).map(move |z| Run { x0: SHORE + k * run, x1: SHORE + 2000, y: BED + k, z, kind: sand }))
        .collect();
    world.ground.push(Edit::Runs(rows), false, None);
}

#[test]
fn it_wades_out_on_a_slope_and_back_in() {
    for run in [2, 4, 8] {
        let mut swim = Swim::new(30, -10);
        shore(&mut swim.world, run, 45);
        let sea = swim.sea;
        // In over its head for the first of it, then up the shore: never thrown up, never dropped, never stopped.
        swim.told(1.0, [JOG, 0.0, 0.0], false, |_| {});
        let (mut jolt, mut slowest, mut was) = (0.0_f32, f32::MAX, swim.speed()[1]);
        swim.told(45.0, [JOG, 0.0, 0.0], false, |b| {
            jolt = jolt.max((b.vel[1] - was).abs());
            was = b.vel[1];
            slowest = slowest.min(b.vel[0]);
        });
        let b = the(&swim.world, swim.id);
        let on = b.live.as_ref().unwrap().on;
        eprintln!("run {run}: low {}, slowest {slowest}, jolt {jolt}, on {on}, at {}", low(b) - sea, b.vel[0]);
        assert!(low(b) > sea + 15.0 && on > 0, "run {run}: walked out of the sea: {}", low(b) - sea);
        assert!(slowest > 5.0, "run {run}: stopped at {slowest}");
        assert!(b.vel[0] > 34.0, "run {run}: jogs on land at {}", b.vel[0]);
        assert!(jolt < 25.0, "run {run}: thrown {jolt} cells/s in a step");
        swim.told(60.0, [-JOG, 0.0, 0.0], false, |_| {});
        assert!(head_out(swim.low()) && the(&swim.world, swim.id).live.as_ref().unwrap().on == 0, "run {run}: swims again: {}", swim.low());
    }
}

/// Solid from the bed up to `top` over the sea, across the way at `SHORE`.
fn wall(swim: &mut Swim, top: i32) {
    let stone = kind(CONCRETE, OWN);
    let rows = (BED..swim.sea as i32 + top)
        .flat_map(|y| (3950..4180).map(move |z| Run { x0: SHORE, x1: SHORE + 400, y, z, kind: stone }))
        .collect();
    swim.world.ground.push(Edit::Runs(rows), false, None);
}

#[test]
fn a_ledge_is_swum_onto_and_a_quay_is_not() {
    for depth in [14, 11, 9] {
        let mut swim = Swim::new(30, -10);
        wall(&mut swim, -depth);
        swim.told(6.0, [JOG, 0.0, 0.0], false, |_| {});
        let b = the(&swim.world, swim.id);
        eprintln!("ledge {depth} under: low {}, vel {:?}", swim.low(), b.vel);
        assert!(b.live.as_ref().unwrap().on > 0 && b.vel[0] > 18.0, "a ledge {depth} under: {} {:?}", swim.low(), b.vel);
    }
    for top in [-3, 1, 28] {
        let mut swim = Swim::new(30, -10);
        wall(&mut swim, top);
        let mut most = f32::MIN;
        swim.told(6.0, [1.0, 0.0, 1.0], true, |b| most = most.max(low(b)));
        eprintln!("quay {top} over: highest {}", most - swim.sea);
        assert!(head_out(most - swim.sea) && head_out(swim.low()), "a quay {top} over: rose to {}", most - swim.sea);
    }
}

#[test]
fn it_stands_where_its_head_is_out() {
    for depth in 1..=24 {
        let mut swim = Swim::new(depth, 5 - depth);
        swim.told(3.0, [0.0; 3], false, |_| {});
        let mut changes = 0;
        let mut was = None;
        swim.told(3.0, [JOG, 0.0, 0.0], false, |b| {
            let on = b.live.as_ref().unwrap().on > 0;
            changes += usize::from(was.is_some_and(|w| w != on));
            was = Some(on);
        });
        let (stands, top) = (was.unwrap(), swim.low() + PERSON_HIGH);
        eprintln!("depth {depth}: stands {stands}, top {top} over the sea, {} cells/s", swim.speed()[0]);
        assert_eq!(changes, 0, "depth {depth}: it cannot make up its mind");
        assert!(top > 1.5, "depth {depth}: its head is out ({top})");
        assert_eq!(stands, depth <= 16, "depth {depth}");
    }
}

/// One flat bore under the test strip, its road on the bed.
fn bore() {
    use crate::tunnels::{ProfileKnot, TunnelSpec, Tunnels};
    let y = BED as f32 - 1.0;
    let spec = TunnelSpec {
        px_i: 0, pz_i: 4016, px_f: 0.0, pz_f: 0.0,
        ux: 1.0, uz: 0.0, vx: 0.0, vz: 1.0, len: 3000.0,
        crown: 48, entry_portal_h: 70, exit_portal_h: 70,
        entry_bore_off: 48.0, exit_bore_off: 48.0,
        entry_bore_half: 40.0, exit_bore_half: 40.0,
        approach_entry: 200.0, approach_exit: 200.0,
        knots: vec![ProfileKnot { d: 0.0, y, slope: 0.0 }, ProfileKnot { d: 3000.0, y, slope: 0.0 }],
        x0: 0, x1: 0, z0: 0, z1: 0,
    };
    let bytes = Tunnels { specs: vec![spec] }.encode_tun1();
    crate::bay::begin();
    // SAFETY: room reserves exactly this many writable bytes in a separate staging buffer.
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), crate::bay::room(bytes.len()), bytes.len()) };
    assert_eq!(crate::bay::load_tunnels(), 1);
    assert_eq!(crate::bay::tunnel_y(AT[0], AT[1]), BED);
}

#[test]
fn a_road_tunnel_under_the_sea_is_dry() {
    let walked = |sea: Option<i32>| {
        let mut swim = Swim::new(0, 5);
        swim.world.sea_level = sea.map(|s| (BED + s) as f32);
        swim.told(3.0, [JOG, 0.0, -1.0], false, |_| {});
        let b = the(&swim.world, swim.id);
        (low(b), b.vel[0], b.live.as_ref().unwrap().on)
    };
    bore();
    let (dry, wet) = (walked(None), walked(Some(80)));
    crate::bay::clear();
    assert!(dry.2 > 0 && (dry.1 - SPRINT * JOG).abs() < 3.0, "{dry:?}");
    assert_eq!(dry, wet);
}

#[test]
fn a_sea_that_goes_lets_it_fall() {
    let mut swim = Swim::new(60, -10);
    swim.told(1.0, [0.0; 3], false, |_| {});
    swim.world.sea_level = None;
    swim.told(3.0, [0.0; 3], false, |_| {});
    let b = the(&swim.world, swim.id);
    assert!(low(b) < BED as f32 + 6.0 && b.live.as_ref().unwrap().on > 0, "stands on the bed: {}", low(b));
}

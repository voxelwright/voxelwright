//! The driven car's engine, simulated live in the audio thread (#2503).
//!
//! The gas, valves, pipes and level control are ported from Firing Order by Meenic (MIT,
//! github.com/Meenic/firing-order at 1db35e4; see LICENSE). Left out: its car, gearbox and other kinds of engine.
//! Ours: the crank follows the game's own revs, the engine bay's noise, and the engines in `spec.rs`.
//!
//! One engine to an instance: `start`, then `drive` when the game has news and `render` for each block.
mod dsp;
mod sim;
mod spec;
mod studio;

use sim::Engine;
use spec::ENGINES;
use std::cell::RefCell;
use std::f64::consts::PI;
use studio::Studio;

/// The most frames one `render` makes.
pub const BLOCK: usize = 128;

struct Playing {
    engine: Engine,
    studio: Studio,
    out: Box<[f32; BLOCK * 2]>,
}

thread_local! {
    static PLAYING: RefCell<Option<Playing>> = const { RefCell::new(None) };
}

fn with<T>(none: T, f: impl FnOnce(&mut Playing) -> T) -> T {
    PLAYING.with_borrow_mut(|p| p.as_mut().map_or(none, f))
}

/// How many engines there are.
#[unsafe(no_mangle)]
pub extern "C" fn kinds() -> usize {
    ENGINES.len()
}

/// Starts engine `kind` (its place in `ENGINES`), idling, for speakers at `rate` Hz. Returns where `render` leaves
/// `BLOCK` left samples then `BLOCK` right ones, or null when there is no such engine.
#[unsafe(no_mangle)]
pub extern "C" fn start(kind: usize, rate: f64, seed: u32) -> *const f32 {
    let Some(spec) = ENGINES.get(kind) else { return std::ptr::null() };
    if !(8e3..=400e3).contains(&rate) {
        return std::ptr::null();
    }
    let engine = Engine::new(spec, rate * Studio::over(rate) as f64, seed);
    PLAYING.with_borrow_mut(|p| p.insert(Playing { engine, studio: Studio::new(rate), out: Box::new([0.0; BLOCK * 2]) }).out.as_ptr())
}

/// Where the game has the engine: `revs` from 0 at idle to 1 at the redline, the pedal 0 to 1, and how loud.
#[unsafe(no_mangle)]
pub extern "C" fn drive(revs: f64, pedal: f64, level: f64) {
    if !(revs.is_finite() && pedal.is_finite() && level.is_finite()) {
        return;
    }
    with((), |p| {
        let s = p.engine.spec;
        p.engine.target = (s.idle + (s.redline - s.idle) * revs.clamp(0.0, 1.0)) * 2.0 * PI / 60.0;
        p.engine.pedal = pedal.clamp(0.0, 1.0);
        p.studio.level = level.clamp(0.0, 1.0);
    });
}

/// A gear went in.
#[unsafe(no_mangle)]
pub extern "C" fn shift() {
    with((), |p| p.engine.shift());
}

/// The exhaust pops now.
#[unsafe(no_mangle)]
pub extern "C" fn pop() {
    with((), |p| p.engine.pop());
}

/// Makes the next `frames` (at most `BLOCK`). Returns 0 when silent, having simulated nothing.
#[unsafe(no_mangle)]
pub extern "C" fn render(frames: usize) -> u32 {
    with(0, |p| {
        if p.studio.quiet() {
            return 0;
        }
        for i in 0..frames.min(BLOCK) {
            let [l, r] = p.studio.sample(&mut p.engine);
            p.out[i] = l as f32;
            p.out[BLOCK + i] = r as f32;
        }
        1
    })
}

/// The crank's speed now, rpm.
#[unsafe(no_mangle)]
pub extern "C" fn rpm() -> f64 {
    with(0.0, |p| p.engine.rpm())
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f64 = 48e3;

    /// Seconds of an engine driven by `game`: its revs (0 to 1) and pedal at each time. Left samples and rpm.
    fn run(kind: usize, seconds: f64, game: impl Fn(f64) -> (f64, f64)) -> (Vec<f32>, Vec<f64>) {
        let at = start(kind, RATE, 7);
        let (mut heard, mut rpms) = (Vec::new(), Vec::new());
        for b in 0..(seconds * RATE) as usize / BLOCK {
            let (revs, pedal) = game((b * BLOCK) as f64 / RATE);
            drive(revs, pedal, 1.0);
            assert_eq!(render(BLOCK), 1);
            // SAFETY: `start` returned `BLOCK * 2` samples that live until the next `start`.
            heard.extend_from_slice(unsafe { std::slice::from_raw_parts(at, BLOCK) });
            rpms.push(rpm());
        }
        assert!(heard.iter().all(|x| x.is_finite() && x.abs() < 1.0));
        (heard, rpms)
    }
    fn rms(x: &[f32]) -> f64 {
        (x.iter().map(|v| f64::from(*v).powi(2)).sum::<f64>() / x.len() as f64).sqrt()
    }
    /// As `rms`, of what is above 100 Hz: an idle thumps at 15 to 60 Hz, which few speakers play and nobody calls loud.
    fn heard_rms(x: &[f32]) -> f64 {
        let (mut a, mut b, mut sum) = (0.0, 0.0, 0.0);
        for v in x {
            a += 0.013 * (f64::from(*v) - a);
            let y = f64::from(*v) - a;
            b += 0.013 * (y - b);
            sum += (y - b).powi(2);
        }
        (sum / x.len() as f64).sqrt()
    }

    #[test]
    fn gains() {
        for s in ENGINES {
            let g = Engine::measure_gains(s, 96e3);
            println!("{}: gains: [{:.4e}, {:.4e}, {:.4e}],", s.id, g[0], g[1], g[2]);
            for (have, want) in s.gains.iter().zip(g) {
                assert!((have / want - 1.0).abs() < 0.03, "{}: gains should be {g:?}", s.id);
            }
        }
    }

    #[test]
    fn idles_by_itself() {
        for (k, s) in ENGINES.iter().enumerate() {
            let (heard, rpms) = run(k, 12.0, |_| (0.0, 0.0));
            let late = &rpms[rpms.len() / 2..];
            let mean = late.iter().sum::<f64>() / late.len() as f64;
            let (lo, hi) = late.iter().fold((f64::MAX, 0.0f64), |(a, b), r| (a.min(*r), b.max(*r)));
            println!("{}: idles at {mean:.0} ({lo:.0} to {hi:.0}), {:.3}", s.id, rms(&heard[heard.len() / 2..]));
            assert!((mean / s.idle - 1.0).abs() < 0.08, "{} idles at {mean}", s.id);
            assert!(hi - lo > s.idle * 0.004 && hi - lo < s.idle * 0.25, "{} idles from {lo} to {hi}", s.id);
        }
    }

    #[test]
    fn keeps_to_the_games_revs() {
        for (k, s) in ENGINES.iter().enumerate() {
            // A gear pulled in 3 s, an upshift in 0.14 s, another gear, then off the pedal.
            let game = |t: f64| match t {
                t if t < 2.0 => (0.0, 0.0),
                t if t < 5.0 => ((t - 2.0) / 3.0 * 0.9, 1.0),
                t if t < 5.14 => (0.9 - (t - 5.0) / 0.14 * 0.35, 0.0),
                t if t < 8.0 => (0.55 + (t - 5.14) / 2.86 * 0.35, 1.0),
                t => ((0.9 - (t - 8.0) * 0.2).max(0.0), 0.0),
            };
            let (heard, rpms) = run(k, 11.0, game);
            let mut worst: f64 = 0.0;
            for (b, r) in rpms.iter().enumerate() {
                let t = (b * BLOCK) as f64 / RATE;
                // Past the start and clear of the shift, which the crank rings after.
                if (2.4..5.0).contains(&t) || (5.6..10.9).contains(&t) {
                    worst = worst.max((r - s.idle - (s.redline - s.idle) * game(t).0).abs() / s.redline);
                }
            }
            println!("{}: at worst {:.1}% of redline from the game's revs", s.id, worst * 100.0);
            assert!(worst < 0.05, "{}: {worst}", s.id);
            let at = |t: f64| (t * RATE) as usize;
            let louder = heard_rms(&heard[at(4.0)..at(5.0)]) / heard_rms(&heard[at(1.0)..at(2.0)]);
            println!("{}: full throttle is {louder:.1} times its idle", s.id);
            assert!(louder > 3.0, "{}: full throttle is only {louder:.1} times its idle", s.id);
            let blows = with(0, |p| p.engine.bov_count);
            assert!((blows > 0) == s.blow_off, "{}: the blow-off valve opened {blows} times", s.id);
        }
    }

    #[test]
    fn bounces_off_the_limiter() {
        for (k, s) in ENGINES.iter().enumerate() {
            let (_, rpms) = run(k, 6.0, |t| ((t / 2.0).min(1.0), 1.0));
            let held = &rpms[rpms.len() * 2 / 3..];
            let (lo, hi) = held.iter().fold((f64::MAX, 0.0f64), |(a, b), r| (a.min(*r), b.max(*r)));
            println!("{}: {lo:.0} to {hi:.0} on the limiter", s.id);
            assert!(hi < s.redline * 1.04 && lo > s.redline * 0.88 && hi - lo > s.redline * 0.01);
        }
    }

    #[test]
    fn silent_costs_nothing() {
        start(0, RATE, 7);
        assert_eq!(render(BLOCK), 0);
        assert!(start(ENGINES.len(), RATE, 7).is_null());
        assert!(start(0, f64::NAN, 7).is_null());
    }
}

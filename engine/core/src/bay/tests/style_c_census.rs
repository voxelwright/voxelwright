use super::*;

/// How a real pack's walls split under Style C (#1057): `VW_STYLE_C_TILES=<dir of .bay> cargo test --lib
/// style_c_census -- --ignored --nocapture`. Prints buildings, ruled (repainted), and side-by-side ruled pairs
/// sharing a hue.
#[test]
#[ignore]
fn census() {
    let Ok(dir) = std::env::var("VW_STYLE_C_TILES") else { return };
    let (mut all, mut ruled, mut homes) = (0usize, 0usize, 0usize);
    // Plaster walls by the colour byte they start as: [colour 0, grey, hue], all and those Style C changes; and
    // the tones of the hued ones it changes.
    let (mut plaster, mut changed, mut tones) = ([0usize; 3], [0usize; 3], [0usize; 10]);
    // Plaster walls' hues off and on (#1103), and how many of them are off the plates.
    let (mut hues_off, mut hues_on, mut off_plate) = ([0usize; 24], [0usize; 24], [0usize; 2]);
    // Walls in the bake's guessed signature, and those the nudge took off their family hue (which the far, keyed to
    // the guess alone, cannot follow: page/far.ts `farStyleCWall`).
    let (mut signature, mut nudged) = (0usize, 0usize);
    // The densest 40 tiles: where the streets are.
    let mut files: Vec<_> = std::fs::read_dir(dir).expect("dir").flatten().map(|e| (e.metadata().map_or(0, |m| m.len()), e.path())).collect();
    files.sort();
    let (mut raw, mut other) = (0, 0);
    for (_, path) in files.iter().rev().take(40) {
        let bytes = std::fs::read(path).expect("read");
        if bytes.get(..4) == Some(b"BAY1".as_slice()) { raw += 1 } else { other += 1 }
        style(false);
        let Some(off) = read_bay1(&bytes, false) else { continue };
        style(true);
        let on = read_bay1(&bytes, false).expect("reads on");
        style(false);
        for (a, b) in off.buildings.iter().zip(&on.buildings) {
            all += 1;
            if a.wall != b.wall { ruled += 1; homes += usize::from(b.home); }
            if material(a.wall) == PLASTER {
                let c = (a.wall >> 8) as u8;
                let class = if c == 0 { 0 } else if c < 16 { 1 } else { 2 };
                plaster[class] += 1;
                if a.wall != b.wall {
                    changed[class] += 1;
                    if class == 2 { tones[((c - 16) % 10) as usize] += 1; }
                }
                if style_c_guessed(a.wall) {
                    signature += 1;
                    let (own, tone, now) = (((a.wall >> 8) as u8 - 16) / 10, ((a.wall >> 8) as u8 - 16) % 10, (b.wall >> 8) as u8);
                    nudged += usize::from(now >= 16 && (now - 16) / 10 != own && (now - 16) / 10 != style_c_in_family(own, tone));
                }
                for (k, hues, at) in [(a.wall, &mut hues_off, 0), (b.wall, &mut hues_on, 1)] {
                    let c = (k >> 8) as u8;
                    if material(k) == PLASTER && c >= 16 {
                        hues[((c - 16) / 10) as usize] += 1;
                        off_plate[at] += usize::from(style_c_off_plate((c - 16) / 10));
                    }
                }
            }
        }
    }
    println!("tiles raw {raw}, other {other}");
    println!("plaster walls [own, grey, hue] {plaster:?}; changed {changed:?}; changed hued by tone {tones:?}");
    println!("buildings {all}, repainted {ruled} ({:.0}%), homes among them {homes}", 100.0 * ruled as f64 / all.max(1) as f64);
    println!("hued plaster by hue, off {hues_off:?}\n                     on  {hues_on:?}; off the plates: off {}, on {}", off_plate[0], off_plate[1]);
    println!("guessed-signature plaster walls {signature}, nudged off their family hue {nudged}");
    let hued: usize = hues_on.iter().sum();
    let (top, most) = hues_on.iter().enumerate().max_by_key(|(_, n)| **n).map_or((0, 0), |(h, n)| (h, *n));
    println!("Style C hue shares of {hued} hued plaster walls: gold (3) {:.1}%, most {top} {:.1}%", 100.0 * hues_on[3] as f64 / hued.max(1) as f64, 100.0 * most as f64 / hued.max(1) as f64);
}
/// Roof tint bytes over built samples of the densest packs (#1101): `VW_STYLE_C_TILES=<dir> cargo test --lib
/// style_c_census::roofs -- --ignored --nocapture`.
#[test]
#[ignore]
fn roofs() {
    let Ok(dir) = std::env::var("VW_STYLE_C_TILES") else { return };
    let mut files: Vec<_> = std::fs::read_dir(dir).expect("dir").flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "bay"))
        .map(|e| (e.metadata().map_or(0, |m| m.len()), e.path())).collect();
    files.sort();
    let mut hist = std::collections::BTreeMap::<u8, usize>::new();
    let mut n = 0usize;
    for (_, path) in files.iter().rev().take(40) {
        let bytes = std::fs::read(path).expect("read");
        let Some(p) = read_bay1(&bytes, false) else { println!("unread {}", path.display()); continue };
        for j in 0..p.tw {
            for i in 0..p.tw {
                let (x, z) = (p.tx0 + i * p.tstep + p.tstep / 2, p.tz0 + j * p.tstep + p.tstep / 2);
                if !matches!(p.building_idx(x, z), Some((_, probe)) if probe.inside) { continue }
                *hist.entry(p.tint[(j * p.tw + i) as usize]).or_default() += 1;
                n += 1;
            }
        }
    }
    let mut v: Vec<_> = hist.into_iter().collect();
    v.sort_by_key(|a| std::cmp::Reverse(a.1));
    println!("built samples {n}");
    for (t, k) in v.iter().take(30) { println!("tint {t:3}: {k:8} ({:.1}%)", 100.0 * *k as f64 / n as f64); }
}
/// Tall buildings' wall kinds over every pack (#1101): `VW_STYLE_C_TILES=<dir> cargo test --lib
/// style_c_census::towers -- --ignored --nocapture`.
#[test]
#[ignore]
fn towers() {
    let Ok(dir) = std::env::var("VW_STYLE_C_TILES") else { return };
    let mut hist = std::collections::BTreeMap::<(u8, u8), usize>::new();
    let mut n = 0usize;
    for e in std::fs::read_dir(dir).expect("dir").flatten() {
        if !e.path().extension().is_some_and(|x| x == "bay") { continue }
        let bytes = std::fs::read(e.path()).expect("read");
        let Some(p) = read_bay1(&bytes, false) else { continue };
        for b in &p.buildings {
            if b.eave_med - b.base < 400 { continue }
            *hist.entry((material(b.wall), (b.wall >> 8) as u8)).or_default() += 1;
            n += 1;
        }
    }
    let mut v: Vec<_> = hist.into_iter().collect();
    v.sort_by_key(|a| std::cmp::Reverse(a.1));
    println!("towers over 40 m {n}");
    for ((m, c), k) in v.iter().take(25) { println!("material {m:2} colour {c:3}: {k:5}"); }
}
use super::*;

/// How a real pack's walls split (#1057): `VW_CITY_TILES=<dir of .bay> cargo test --lib
/// city_census -- --ignored --nocapture`. Prints buildings, plaster colour classes, and hue distribution.
#[test]
#[ignore]
fn census() {
    let Ok(dir) = std::env::var("VW_CITY_TILES") else { return };
    let (mut all, mut homes) = (0usize, 0usize);
    // Plaster walls by colour class: [colour 0, grey, hue].
    let mut plaster = [0usize; 3];
    // Plaster walls' hues and how many are off-plate.
    let (mut hues, mut off_plate) = ([0usize; 24], 0usize);
    let mut guessed = 0usize;
    // The densest 40 tiles: where the streets are.
    let mut files: Vec<_> = std::fs::read_dir(dir).expect("dir").flatten().map(|e| (e.metadata().map_or(0, |m| m.len()), e.path())).collect();
    files.sort();
    let (mut raw, mut other) = (0, 0);
    for (_, path) in files.iter().rev().take(40) {
        let bytes = std::fs::read(path).expect("read");
        if bytes.get(..4) == Some(b"BAY1".as_slice()) { raw += 1 } else { other += 1 }
        let Some(p) = read_bay1(&bytes, false) else { continue };
        for b in &p.buildings {
            all += 1;
            homes += usize::from(b.home);
            if b.guessed_wall { guessed += 1; }
            if material(b.wall) == PLASTER {
                let c = (b.wall >> 8) as u8;
                let class = if c == 0 { 0 } else if c < 16 { 1 } else { 2 };
                plaster[class] += 1;
                if c >= 16 {
                    hues[((c - 16) / 10) as usize] += 1;
                    off_plate += usize::from(style_c_off_plate((c - 16) / 10));
                }
            }
        }
    }
    println!("tiles raw {raw}, other {other}");
    println!("plaster walls [own, grey, hue] {plaster:?}; buildings {all}, homes {homes}, guessed {guessed}");
    println!("hued plaster by hue {hues:?}; off the plates: {off_plate}");
    let hued: usize = hues.iter().sum();
    let (top, most) = hues.iter().enumerate().max_by_key(|(_, n)| **n).map_or((0, 0), |(h, n)| (h, *n));
    println!("hue shares of {hued} hued plaster walls: gold (3) {:.1}%, most {top} {:.1}%", 100.0 * hues[3] as f64 / hued.max(1) as f64, 100.0 * most as f64 / hued.max(1) as f64);
}
/// Roof tint bytes over built samples of the densest packs (#1101): `VW_CITY_TILES=<dir> cargo test --lib
/// city_census::roofs -- --ignored --nocapture`.
#[test]
#[ignore]
fn roofs() {
    let Ok(dir) = std::env::var("VW_CITY_TILES") else { return };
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
/// Tall buildings' wall kinds over every pack (#1101): `VW_CITY_TILES=<dir> cargo test --lib
/// city_census::towers -- --ignored --nocapture`.
#[test]
#[ignore]
fn towers() {
    let Ok(dir) = std::env::var("VW_CITY_TILES") else { return };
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
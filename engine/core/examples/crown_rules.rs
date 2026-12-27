//! Writes the optional crown (`CRN1`) rules section from plain text and holds one against its survey (#2580).
//!
//!   cargo run --release --example crown_rules -- write out.crn1 < crowns.txt
//!   cargo run --release --example crown_rules -- slabs out.twr1 < crowns.txt
//!   cargo run --release --example crown_rules -- check in.crn1 < samples.txt
//!
//! Decimal numbers, words split on spaces, `#` to the end of a line is a comment. A key is 16 hex digits. Corners are
//! the survey's own in world decimetres and in their order, holes and repeats included. All else is in the units of
//! `CRN1`, with the crop's corner in half metres of the world.
//!
//! ```text
//! crown <key> <base> <crop x> <crop z> <width> <depth>
//! v <x> <z> <flags>
//! plane <top> <slope x> <slope z>
//! side <z> <plane>
//! chain <plane> <plane> <x> <z> <x> <z> ...
//! ```
//! Rows are sorted by key. Any unsound row is named by its line and nothing is written. `slabs` writes the same
//! buildings as flat `TWR1` rows at their lowest roof, to try the outlines on real tiles before crowns can load.
//!
//! `check` takes one line for each sample, `<key> <x> <z> <height>`, for the column with that cell. It prints one JSON
//! line a crown: samples, how many differ, how many change with the size of the cells, tall fronts and bytes. It fails
//! on any difference, on a building without samples and on one the section does not hold.
use std::collections::BTreeMap;
use std::io::Read;
use village_core::bay::building_rules::encode_towers;
use village_core::bay::crowns::{Chain, Crown, Plane, Shape, decode_crowns, encode_crowns};

type Result<T> = std::result::Result<T, String>;

fn number(word: &str) -> Result<i32> {
    word.parse().map_err(|_| format!("`{word}` is not a whole number"))
}

fn index(word: &str) -> Result<u8> {
    word.parse().map_err(|_| format!("`{word}` is not a plane"))
}

fn key(word: &str) -> Result<u64> {
    let sound = word.len() == 16 && word.bytes().all(|b| b.is_ascii_hexdigit());
    sound.then(|| u64::from_str_radix(word, 16).ok()).flatten().ok_or(format!("`{word}` is not a key of 16 hex digits"))
}

/// Every line with words on it, by number.
fn lines(text: &str) -> impl Iterator<Item = (usize, Vec<&str>)> {
    text.lines()
        .enumerate()
        .map(|(i, line)| (i + 1, line.split('#').next().unwrap_or("").split_whitespace().collect::<Vec<_>>()))
        .filter(|(_, words)| !words.is_empty())
}

fn read(text: &str) -> Result<Vec<(usize, Crown)>> {
    let mut out: Vec<(usize, Crown)> = vec![];
    for (line, words) in lines(text) {
        let mut step = || -> Result<()> {
            if let ["crown", k, base, x, z, w, d] = words[..] {
                out.push((line, Crown {
                    key: key(k)?,
                    base: number(base)?,
                    root: vec![],
                    origin: [number(x)?, number(z)?],
                    size: [number(w)?, number(d)?],
                    planes: vec![],
                    side: vec![],
                    chains: vec![],
                }));
                return Ok(());
            }
            let (_, c) = out.last_mut().ok_or("want `crown <key> <base> <x> <z> <width> <depth>` first")?;
            match words[..] {
                ["v", x, z, flags] => c.root.push([number(x)?, number(z)?, number(flags)? & 7]),
                ["plane", top, x, z] => c.planes.push(Plane { top: number(top)?, slope: [number(x)?, number(z)?] }),
                ["side", z, plane] => c.side.push((number(z)?, index(plane)?)),
                ["chain", a, b, ref points @ ..] => {
                    let (pairs, []) = points.as_chunks::<2>() else { return Err("a chain's points come in pairs".into()) };
                    let points = pairs.iter().map(|[x, z]| Ok([number(x)?, number(z)?])).collect::<Result<_>>()?;
                    c.chains.push(Chain { sides: [index(a)?, index(b)?], points });
                }
                _ => return Err(format!("cannot read `{}`", words.join(" "))),
            }
            Ok(())
        };
        step().map_err(|e| format!("line {line}: {e}"))?;
    }
    for (_, c) in &mut out {
        if let Some(last) = c.root.last_mut() {
            last[2] |= 4;
        }
    }
    out.sort_by_key(|(_, c)| c.key);
    if let Some(w) = out.windows(2).find(|w| w[0].1.key == w[1].1.key) {
        return Err(format!("lines {} and {}: key {:016x} twice", w[0].0, w[1].0, w[0].1.key));
    }
    Ok(out)
}

fn shapes(text: &str) -> Result<Vec<Shape>> {
    let shape = |(line, c): (usize, Crown)| {
        let key = c.key;
        c.shape().ok_or(format!("line {line}: unsound crown {key:016x}"))
    };
    read(text)?.into_iter().map(shape).collect()
}

fn write(path: &str, text: &str) -> Result<()> {
    let all = shapes(text)?;
    let wire = encode_crowns(all.iter().map(|s| &s.source)).ok_or("too many crowns, corners or walls for one section")?;
    match decode_crowns(&wire) {
        Some((got, [])) if got.iter().map(|s| &s.source).eq(all.iter().map(|s| &s.source)) => {}
        _ => return Err("the section does not read back".into()),
    }
    save(path, &wire, all.len())
}

fn slabs(path: &str, text: &str) -> Result<()> {
    let all: Vec<_> = shapes(text)?.iter().map(|s| s.source.slab(s.foot)).collect();
    save(path, &encode_towers(&all).ok_or("too many towers or corners for one section")?, all.len())
}

fn save(path: &str, wire: &[u8], n: usize) -> Result<()> {
    std::fs::write(path, wire).map_err(|e| format!("{path}: {e}"))?;
    println!("{n} crowns, {} bytes", wire.len());
    Ok(())
}

/// Columns of 10 cm with a front beside them that holds a storey of 3.6 m, and the fronts they stand behind.
fn fronts(s: &Shape) -> (usize, usize) {
    let mut seen = std::collections::BTreeSet::new();
    let mut n = 0;
    for z in s.low[1]..s.high[1] {
        for x in s.low[0]..s.high[0] {
            if s.owns(x, z) && let Some(f) = s.face(x, z, 1, 36) {
                n += 1;
                seen.insert(f.side);
            }
        }
    }
    (n, seen.len())
}

fn check(path: &str, text: &str) -> Result<()> {
    let wire = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let Some((all, [])) = decode_crowns(&wire) else { return Err(format!("{path} is not one sound section")) };
    let mut samples: BTreeMap<u64, Vec<[i32; 3]>> = BTreeMap::new();
    for (line, words) in lines(text) {
        let mut step = || -> Result<()> {
            let [k, x, z, h] = words[..] else { return Err("want `<key> <x> <z> <height>`".into()) };
            samples.entry(key(k)?).or_default().push([number(x)?, number(z)?, number(h)?]);
            Ok(())
        };
        step().map_err(|e| format!("line {line}: {e}"))?;
    }
    let mut wrong = 0;
    for s in &all {
        let k = s.source.key;
        let own = samples.remove(&k).ok_or(format!("no samples for {k:016x}"))?;
        let differ = own.iter().filter(|&&[x, z, h]| s.elevation_at(x, z, 1) != h).count();
        let scales = |x, z| [2, 4, 8, 16, 20, 160].iter().any(|&size| s.elevation_at(x, z, size) != s.elevation_at(x, z, 1));
        let changed = own.iter().filter(|&&[x, z, _]| scales(x, z)).count();
        let row = encode_crowns([&s.source]).ok_or("a crown that does not write back")?.len() - 8;
        let sloped = s.source.planes.iter().filter(|p| p.slope != [0; 2]).count();
        let (columns, fronts) = fronts(s);
        println!(
            "{{\"key\":\"{k:016x}\",\"samples\":{},\"differ\":{differ},\"by_size\":{changed},\"foot\":{},\"cap\":{},\
             \"planes\":{},\"sloped\":{sloped},\"fronts\":{fronts},\"front_columns\":{columns},\"bytes\":{row},\"held\":{}}}",
            own.len(), s.foot, s.cap, s.source.planes.len(), size_of::<Shape>() + s.heap_bytes(),
        );
        wrong += differ + changed;
    }
    if let Some(k) = samples.keys().next() {
        return Err(format!("the section has no crown {k:016x}"));
    }
    if wrong > 0 { Err(format!("{wrong} samples differ")) } else { Ok(()) }
}

fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [mode, path] = &args[..] else { return Err("usage: crown_rules write|slabs|check <file> < text".into()) };
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text).map_err(|e| e.to_string())?;
    match mode.as_str() {
        "write" => write(path, &text),
        "slabs" => slabs(path, &text),
        "check" => check(path, &text),
        _ => Err(format!("no mode `{mode}`: write, slabs or check")),
    }
}

fn main() {
    if let Err(e) = run() {
        eprintln!("crown_rules: {e}");
        std::process::exit(1);
    }
}

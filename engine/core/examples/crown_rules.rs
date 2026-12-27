//! Writes the optional crown (`CRN1`) rules section from plain text and holds one against its survey (#2580).
//!
//!   cargo run --release --example crown_rules -- write out.crn1 < crowns.txt
//!   cargo run --release --example crown_rules -- read in.crn1 > crowns.txt
//!   cargo run --release --example crown_rules -- roofs in.crn1 < columns.txt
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
//! Rows are sorted by key. Any unsound row is named by its line and nothing is written. `read` prints a section back as
//! such rows, and `write` makes the same bytes from them.
//!
//! `roofs` answers each line `<key> <x> <z>` with the roof over that column, in decimetres, or `-` where the building's
//! own outline does not hold it. The far model takes its heights here, so nothing else has to read a plane.
//!
//! `check` takes one line for each sample, `<key> <x> <z> <height>`, for the column with that cell. It prints one JSON
//! line a crown: samples, how many differ, how many change with the size of the cells, tall fronts and bytes. It fails
//! on any difference, on a building without samples and on one the section does not hold.
use std::collections::BTreeMap;
use std::io::{Read, Write, stdout};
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

/// The one sound section a file has to be.
fn held(path: &str) -> Result<Vec<Shape>> {
    let wire = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    match decode_crowns(&wire) {
        Some((all, [])) => Ok(all),
        _ => Err(format!("{path} is not one sound section")),
    }
}

fn print(all: &[Shape], out: &mut impl Write) -> std::io::Result<()> {
    for Crown { key, base, root, origin: [x, z], size: [w, d], planes, side, chains } in all.iter().map(|s| &s.source) {
        writeln!(out, "crown {key:016x} {base} {x} {z} {w} {d}")?;
        for [x, z, flags] in root {
            writeln!(out, "v {x} {z} {flags}")?;
        }
        for Plane { top, slope: [x, z] } in planes {
            writeln!(out, "plane {top} {x} {z}")?;
        }
        for (z, plane) in side {
            writeln!(out, "side {z} {plane}")?;
        }
        for Chain { sides: [a, b], points } in chains {
            write!(out, "chain {a} {b}")?;
            for [x, z] in points {
                write!(out, " {x} {z}")?;
            }
            writeln!(out)?;
        }
    }
    out.flush()
}

fn roofs(all: &[Shape], text: &str, out: &mut impl Write) -> Result<()> {
    for (line, words) in lines(text) {
        let mut step = || -> Result<()> {
            let [k, x, z] = words[..] else { return Err("want `<key> <x> <z>`".into()) };
            let (k, x, z) = (key(k)?, number(x)?, number(z)?);
            let i = all.binary_search_by_key(&k, |s| s.source.key).map_err(|_| format!("no crown {k:016x}"))?;
            let roof = all[i].owns(x, z).then(|| all[i].elevation_at(x, z, 1).to_string());
            writeln!(out, "{}", roof.as_deref().unwrap_or("-")).map_err(|e| e.to_string())
        };
        step().map_err(|e| format!("line {line}: {e}"))?;
    }
    out.flush().map_err(|e| e.to_string())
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
    let all = held(path)?;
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
    let [mode, path] = &args[..] else { return Err("usage: crown_rules write|read|roofs|check <file> < text".into()) };
    let mut out = std::io::BufWriter::new(stdout().lock());
    if mode == "read" {
        return print(&held(path)?, &mut out).map_err(|e| e.to_string());
    }
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text).map_err(|e| e.to_string())?;
    match mode.as_str() {
        "write" => write(path, &text),
        "roofs" => roofs(&held(path)?, &text, &mut out),
        "check" => check(path, &text),
        _ => Err(format!("no mode `{mode}`: write, read, roofs or check")),
    }
}

fn main() {
    if let Err(e) = run() {
        eprintln!("crown_rules: {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 10 m block with one roof that falls 1 dm in 4 along x.
    const ROWS: &str = "crown KEY 100 199 199 22 22\nv 1000 1000 3\nv 1100 1000 1\nv 1100 1100 1\nv 1000 1100 5\n\
                        plane 300 -1024 0\nside 0 0\n";

    fn rows() -> String {
        ROWS.replace("KEY", &format!("{:016x}", village_core::houses::record::key([1000, 1000], [1100, 1100])))
    }

    #[test]
    fn a_section_prints_as_the_rows_it_came_from() {
        let mut out = vec![];
        print(&shapes(&rows()).unwrap(), &mut out).unwrap();
        assert_eq!(String::from_utf8(out).unwrap(), rows());
    }

    #[test]
    fn a_column_past_the_outline_has_no_roof() {
        let (all, mut out) = (shapes(&rows()).unwrap(), vec![]);
        let k = &rows()[6..22];
        roofs(&all, &format!("{k} 1010 1050\n{k} 1090 1050 # east\n{k} 1100 1050\n"), &mut out).unwrap();
        assert_eq!(out, b"310\n290\n-\n");
        assert!(roofs(&all, "0000000000000001 1010 1050", &mut out).is_err());
    }
}

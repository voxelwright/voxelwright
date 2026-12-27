//! Writes the optional tower (`TWR1`) and floor plan (`BPL1`) rules sections from plain text (#2580).
//!
//!   cargo run --release --example building_rules -- towers out.twr1 < towers.txt
//!   cargo run --release --example building_rules -- plans out.bpl1 < plans.txt
//!
//! Decimal world decimetres, words split on spaces, `#` to the end of a line is a comment. A key is 16 hex digits.
//! `v` lines are the survey's own corners in their order, holes and repeats included, one a line.
//!
//! ```text
//! tower <key> <base> <root top>
//! v <x> <z> <flags>
//! tier <parent index> <top> <x> <z> <x> <z> <x> <z> ...
//!
//! plan <key> <floor> <roof> [<core x> <core z>]
//! v <x> <z> <flags>
//! ```
//! Flags keep their low three bits and the last ring is closed. Rows are sorted by key. Any unsound row is named by
//! its line and nothing is written.
use std::io::Read;
use village_core::bay::building_rules::{
    PlanRecord, Tier, Tower, decode_plans, decode_towers, encode_plans, encode_towers, outline,
};
use village_core::houses::record;

type Result<T> = std::result::Result<T, String>;

fn number(word: &str) -> Result<i32> {
    word.parse().map_err(|_| format!("`{word}` is not a whole number of decimetres"))
}

fn key(word: &str) -> Result<u64> {
    let sound = word.len() == 16 && word.bytes().all(|b| b.is_ascii_hexdigit());
    sound.then(|| u64::from_str_radix(word, 16).ok()).flatten().ok_or(format!("`{word}` is not a key of 16 hex digits"))
}

/// Reads rows that each start with a `head` line. Every other line belongs to the row before it.
fn rows<T>(
    text: &str,
    head: &str,
    start: impl Fn(&[&str]) -> Result<T>,
    add: impl Fn(&mut T, &[&str]) -> Result<()>,
) -> Result<Vec<(usize, T)>> {
    let mut out: Vec<(usize, T)> = Vec::new();
    for (i, line) in text.lines().enumerate() {
        let words: Vec<&str> = line.split('#').next().unwrap_or("").split_whitespace().collect();
        let step = match (words.first(), out.last_mut()) {
            (None, _) => Ok(()),
            (Some(&w), _) if w == head => start(&words[1..]).map(|row| out.push((i + 1, row))),
            (Some(_), Some((_, row))) => add(row, &words),
            (Some(w), None) => Err(format!("`{w}` before the first `{head}`")),
        };
        step.map_err(|e| format!("line {}: {e}", i + 1))?;
    }
    Ok(out)
}

fn corner(verts: &mut Vec<[i32; 3]>, words: &[&str]) -> Result<()> {
    let ["v", x, z, flags] = words else { return Err(format!("cannot read `{}`", words.join(" "))) };
    verts.push([number(x)?, number(z)?, number(flags)? & 7]);
    Ok(())
}

fn towers(text: &str) -> Result<(Vec<u8>, usize)> {
    let start = |words: &[&str]| {
        let [k, base, top] = words else { return Err("want `tower <key> <base> <root top>`".into()) };
        let tiers = vec![Tier { parent: None, top: number(top)?, ring: vec![] }];
        Ok(Tower { key: key(k)?, base: number(base)?, root: vec![], tiers })
    };
    let add = |tower: &mut Tower, words: &[&str]| {
        let ["tier", parent, top, ring @ ..] = words else { return corner(&mut tower.root, words) };
        if ring.len() % 2 != 0 {
            return Err("a tier's corners come in pairs".into());
        }
        let parent = Some(parent.parse().map_err(|_| format!("`{parent}` is not a tier"))?);
        let ring = ring.chunks_exact(2).map(|p| Ok([number(p[0])?, number(p[1])?])).collect::<Result<_>>()?;
        tower.tiers.push(Tier { parent, top: number(top)?, ring });
        Ok(())
    };
    let mut all = rows(text, "tower", start, add)?;
    for (line, tower) in &mut all {
        if let Some(last) = tower.root.last_mut() {
            last[2] |= 4;
        }
        encode_towers(std::slice::from_ref(tower)).ok_or(format!("line {line}: unsound tower {:016x}", tower.key))?;
    }
    all.sort_by_key(|(_, t)| t.key);
    unique(all.iter().map(|(line, t)| (*line, t.key)))?;
    let all: Vec<_> = all.into_iter().map(|(_, t)| t).collect();
    let wire = encode_towers(&all).ok_or("too many towers or corners for one section")?;
    match decode_towers(&wire) {
        Some((got, [])) if got == all => Ok((wire, all.len())),
        _ => Err("the section does not read back".into()),
    }
}

fn plans(text: &str) -> Result<(Vec<u8>, usize)> {
    let start = |words: &[&str]| {
        let (k, floor, roof, core) = match words {
            [k, floor, roof] => (k, floor, roof, None),
            [k, floor, roof, x, z] => (k, floor, roof, Some([number(x)?, number(z)?])),
            _ => return Err("want `plan <key> <floor> <roof> [<core x> <core z>]`".into()),
        };
        Ok((PlanRecord { key: key(k)?, outline: 0, floor: number(floor)?, roof: number(roof)?, core }, vec![]))
    };
    let mut all = rows(text, "plan", start, |(_, verts), words| corner(verts, words))?;
    for (line, (plan, verts)) in &mut all {
        plan.outline = outline(verts);
        let side = |i: usize| verts.iter().map(move |v| v[i]);
        let bounds = [side(0).min(), side(1).min(), side(0).max(), side(1).max()];
        // Far corners would overflow the key's own sums, and no key holds them.
        let near = verts.iter().all(|v| v[..2].iter().all(|c| c.unsigned_abs() < 1 << 20));
        let named = matches!(bounds, [Some(w), Some(n), Some(e), Some(s)] if near && record::key([w, n], [e, s]) == plan.key);
        if !named {
            return Err(format!("line {line}: the corners do not have the bounds of key {:016x}", plan.key));
        }
        encode_plans(&[*plan]).ok_or(format!("line {line}: unsound plan {:016x}", plan.key))?;
    }
    all.sort_by_key(|(_, (p, _))| p.key);
    unique(all.iter().map(|(line, (p, _))| (*line, p.key)))?;
    let all: Vec<_> = all.into_iter().map(|(_, (p, _))| p).collect();
    let wire = encode_plans(&all).ok_or("too many plans for one section")?;
    match decode_plans(&wire) {
        Some((got, [])) if got == all => Ok((wire, all.len())),
        _ => Err("the section does not read back".into()),
    }
}

fn unique(keys: impl Iterator<Item = (usize, u64)>) -> Result<()> {
    let mut last = None;
    for (line, key) in keys {
        if let Some((before, _)) = last.filter(|&(_, k)| k == key) {
            return Err(format!("lines {before} and {line}: key {key:016x} twice"));
        }
        last = Some((line, key));
    }
    Ok(())
}

fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [mode, path] = &args[..] else { return Err("usage: building_rules towers|plans <out> < rows.txt".into()) };
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text).map_err(|e| e.to_string())?;
    let (wire, n) = match mode.as_str() {
        "towers" => towers(&text)?,
        "plans" => plans(&text)?,
        _ => return Err(format!("no mode `{mode}`: towers or plans")),
    };
    std::fs::write(path, &wire).map_err(|e| format!("{path}: {e}"))?;
    println!("{n} {mode}, {} bytes", wire.len());
    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("building_rules: {e}");
        std::process::exit(1);
    }
}

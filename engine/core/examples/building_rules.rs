//! Writes the optional tower (`TWR1`) and floor plan (`BPL1`) rules sections from plain text (#2580).
//!
//!   cargo run --release --example building_rules -- towers out.twr1 < towers.txt
//!   cargo run --release --example building_rules -- plans out.bpl1 < plans.txt
//!   cargo run --release --example building_rules -- join-plans out.bpl1 west.bpl1 east.bpl1
//!   cargo run --release --example building_rules -- select-plans kept.bpl1 out.bpl1 < choices.txt
//!   cargo run --release --example building_rules -- read out.twr1 > towers.txt
//!
//! `read` prints a tower section back as the rows that make it, for offline tools that are not Rust (sf/far/towers.py).
//!
//! For `select-plans`, write `keep KEY` or `hold KEY` once for every key of the input section, in any order.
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
    MAX_PLANS, PlanRecord, Tier, Tower, decode_plans, decode_towers, encode_plans, encode_towers, outline,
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
        let (pairs, []) = ring.as_chunks::<2>() else { return Err("a tier's corners come in pairs".into()) };
        let parent = Some(parent.parse().map_err(|_| format!("`{parent}` is not a tier"))?);
        let ring = pairs.iter().map(|[x, z]| Ok([number(x)?, number(z)?])).collect::<Result<_>>()?;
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

/// The rows of a whole tower section: `towers` makes the same bytes of them again.
fn read(wire: &[u8]) -> Result<String> {
    let Some((all, [])) = decode_towers(wire) else { return Err("not one sound tower section".into()) };
    let mut out = String::new();
    for Tower { key, base, root, tiers } in &all {
        let [root_tier, rest @ ..] = &tiers[..] else { return Err("a tower without its root tier".into()) };
        out += &format!("tower {key:016x} {base} {}\n", root_tier.top);
        for [x, z, flags] in root {
            out += &format!("v {x} {z} {flags}\n");
        }
        for Tier { parent, top, ring } in rest {
            let parent = parent.ok_or("a setback without a parent")?;
            let ring: String = ring.iter().map(|[x, z]| format!(" {x} {z}")).collect();
            out += &format!("tier {parent} {top}{ring}\n");
        }
    }
    Ok(out)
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
    pack_plans(all.into_iter().map(|(_, (p, _))| p).collect())
}

/// Keep every tile copy of a building together in the fitter. A repeated key here
/// means two batches made an independent decision, even when the rows agree.
fn join_plans(parts: impl IntoIterator<Item = Result<Vec<u8>>>) -> Result<(Vec<u8>, usize)> {
    let mut all = Vec::new();
    for (i, part) in parts.into_iter().enumerate() {
        let Some((mut rows, [])) = decode_plans(&part?) else {
            return Err(format!("batch {} is not one whole plan section", i + 1));
        };
        if all.len() + rows.len() > MAX_PLANS {
            return Err("too many plans for one section".into());
        }
        all.append(&mut rows);
    }
    if all.is_empty() {
        return Err("no plans to join".into());
    }
    all.sort_unstable_by_key(|p| p.key);
    if let Some(row) = all.windows(2).find(|pair| pair[0].key == pair[1].key) {
        return Err(format!("key {:016x} occurs in more than one batch", row[0].key));
    }
    pack_plans(all)
}

/// Decide every fit exactly once. Pending rows must be held explicitly.
/// Only the selection changes. A retained row keeps its floor, roof and stair.
fn select_plans(wire: &[u8], choices: &str) -> Result<(Vec<u8>, usize)> {
    let Some((plans, [])) = decode_plans(wire) else {
        return Err("expected one whole plan section".into());
    };
    let mut keep = std::collections::BTreeMap::new();
    for (i, line) in choices.lines().enumerate() {
        let mut words = line.split_whitespace();
        let (Some(mark), Some(id), None) = (words.next(), words.next(), words.next()) else {
            return Err(format!("line {}: expected keep or hold and a key", i + 1));
        };
        let yes = match mark {
            "keep" => true,
            "hold" => false,
            _ => return Err(format!("line {}: expected keep or hold", i + 1)),
        };
        if keep.insert(key(id)?, yes).is_some() {
            return Err(format!("line {}: key {id} twice", i + 1));
        }
    }
    let mut kept = Vec::new();
    for plan in plans {
        match keep.remove(&plan.key) {
            Some(true) => kept.push(plan),
            Some(false) => (),
            None => return Err(format!("no decision for {:016x}", plan.key)),
        }
    }
    if let Some(id) = keep.keys().next() {
        return Err(format!("no plan for {id:016x}"));
    }
    if kept.is_empty() {
        return Err("no plans selected".into());
    }
    pack_plans(kept)
}

fn pack_plans(all: Vec<PlanRecord>) -> Result<(Vec<u8>, usize)> {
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
    let usage = "usage: building_rules towers|plans <out> < rows.txt, read <towers>, join-plans <out> <batch> ..., select-plans <out> <plans> < choices.txt";
    let [mode, path, inputs @ ..] = &args[..] else { return Err(usage.into()) };
    if mode == "select-plans" {
        let [file] = inputs else { return Err(usage.into()) };
        let bytes = std::fs::read(file).map_err(|e| format!("{file}: {e}"))?;
        let choices = std::io::read_to_string(std::io::stdin()).map_err(|e| e.to_string())?;
        let (wire, n) = select_plans(&bytes, &choices)?;
        std::fs::write(path, &wire).map_err(|e| format!("{path}: {e}"))?;
        println!("{n} plans, {} bytes", wire.len());
        return Ok(());
    }
    if mode == "join-plans" {
        let parts = inputs.iter().map(|file| std::fs::read(file).map_err(|e| format!("{file}: {e}")));
        let (wire, n) = join_plans(parts)?;
        std::fs::write(path, &wire).map_err(|e| format!("{path}: {e}"))?;
        println!("{n} plans, {} bytes", wire.len());
        return Ok(());
    }
    if !inputs.is_empty() {
        return Err(usage.into());
    }
    if mode == "read" {
        let wire = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
        print!("{}", read(&wire)?);
        return Ok(());
    }
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text).map_err(|e| e.to_string())?;
    let (wire, n) = match mode.as_str() {
        "towers" => towers(&text)?,
        "plans" => plans(&text)?,
        _ => return Err(usage.into()),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batches_reproduce_one_fit_and_never_decide_the_same_building_twice() {
        let mut rows = [0, 100, 300].map(|x| PlanRecord {
            key: record::key([x, 5], [x + 60, 45]),
            outline: 7,
            floor: -4,
            roof: 130,
            core: (x != 0).then_some([x + 20, 15]),
        });
        rows.sort_by_key(|p| p.key);
        let a = encode_plans(&[rows[0], rows[2]]).unwrap();
        let b = encode_plans(&rows[1..2]).unwrap();
        let got = join_plans([Ok(b.clone()), Ok(encode_plans(&[]).unwrap()), Ok(a.clone())]).unwrap();
        assert_eq!(got, (encode_plans(&rows).unwrap(), 3));
        assert!(join_plans([Ok(a.clone()), Ok(a.clone())]).unwrap_err().contains("more than one batch"));
        assert!(join_plans([Ok(a.clone()), Ok(b[1..].to_vec())]).is_err());
        assert!(join_plans([Ok([a, b].concat())]).is_err());
        assert!(join_plans([Err("missing file".into())]).is_err());
        assert!(join_plans([]).is_err());
    }

    #[test]
    fn each_kept_plan_stays_whole_and_every_decision_must_match() {
        let mut rows = [0, 100].map(|x| PlanRecord {
            key: record::key([x, 5], [x + 60, 45]),
            outline: 7,
            floor: -4,
            roof: 130,
            core: (x != 0).then_some([x + 20, 15]),
        });
        rows.sort_by_key(|p| p.key);
        let wire = encode_plans(&rows).unwrap();
        let [a, b] = rows.each_ref().map(|p| format!("{:016x}", p.key));
        let keep = format!("keep {b}\nhold {a}\n");
        assert_eq!(select_plans(&wire, &keep).unwrap(), (encode_plans(&rows[1..]).unwrap(), 1));
        assert_eq!(select_plans(&wire, &format!("keep {b}\nkeep {a}")).unwrap(), (wire.clone(), 2));
        for choices in [
            format!("keep {b}"),
            format!("hold {a}\nhold {b}"),
            format!("{keep}keep {a}"),
            format!("{keep}hold 0000000000000000"),
            format!("hold {a}\naccept {b}"),
            format!("keep {a} {b}\nhold {b}"),
            format!("hold {a}\nkeep BAD"),
        ] {
            assert!(select_plans(&wire, &choices).is_err(), "{choices}");
        }
        assert!(select_plans(&wire[1..], &keep).is_err());
        assert!(select_plans(&[wire.as_slice(), b"BPL1"].concat(), &keep).is_err());
    }

    #[test]
    fn a_section_reads_back_as_the_rows_that_make_it() {
        // A courtyard, a setback and a deck on that setback.
        let key = record::key([100, 200], [300, 400]);
        let rows = format!(
            "tower {key:016x} 30 204\nv 100 200 1\nv 300 200 0\nv 300 400 0\nv 100 400 4\nv 120 220 0\nv 140 220 0\n\
             v 140 240 0\nv 120 240 4\ntier 0 335 160 260 160 380 280 380 280 260\ntier 1 381 180 280 180 300 200 300 200 280\n"
        );
        let (wire, n) = towers(&rows).unwrap();
        assert_eq!((n, read(&wire).unwrap()), (1, rows));
        assert!(read(&wire[..wire.len() - 1]).is_err());
        assert!(read(&[&wire[..], b"BPL1"].concat()).is_err());
    }
}

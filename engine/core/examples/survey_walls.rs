//! Check the outer walls of every building with a floor plan in a finished build (#2580).
//!
//! survey_walls BAY RULES PLACEMENTS [--part N/OF] [--only KEY,KEY] [--cuts | --access] < copies.txt > walls.txt
//! RULES is the rules file of the build, floor plans included. The input and PLACEMENTS are those of fit_rooms with
//! --copies: one "KEY_HEX ROW OCCUPIED_ROOF TILE_PATH" per copy of an outline. Rows of buildings without a plan are
//! skipped. The same input gives the same bytes.
//! Output: one line per building, then one per fault:
//!   KEY read FLOORS COLUMNS CELLS panes PANES CLEAR PLANNED PARTLY SKIPPED missing N landmarks N [glass-walls] reviews N door street|yard
//!   KEY hole|blind|shut|review WHAT floor N cells N low X Y Z high X Y Z at X Y Z inward NX NZ
//!   KEY refused REASON
//! --cuts adds two pictures of the cells at each fault and each place to review (`Site::cuts`).
//! --access instead prints KEY access followed by one fraction for each floor, starting at ground.
//! Then KEY shell SURVEY_ROOF PLAN_ROOF OBSCURED followed by any KEY detached|above FLOOR CELLS X0 Z0 X1 Z1.
//! A floor below the reach threshold, a disconnected room or room for another storey sets exit code 2.
//! Exit code 0: nothing found. 2: a fault, a refusal, or columns that no tile holds. 3: no fault, but something that a
//! person has to look at. 1: the check itself failed.
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::{self, BufRead, Write},
    path::Path,
};
use village_core::bay::{
    admission::{REACH, SurveyTile},
    floor_access::{Area, Inspection, ROOM, STOREY},
    wall_survey::{self, Fault, Site, Survey},
};

enum Reading {
    Walls(Survey),
    Access(Inspection),
}

/// The exit code, unless the check itself fails.
fn run() -> Result<i32, Box<dyn std::error::Error>> {
    let mut args: Vec<String> = env::args().skip(1).collect();
    let cuts = args.iter().position(|a| a == "--cuts").map(|at| args.remove(at)).is_some();
    let access = args.iter().position(|a| a == "--access").map(|at| args.remove(at)).is_some();
    if access && cuts {
        return Err("choose --cuts or --access".into());
    }
    let mut option = |name: &str| -> Result<Option<String>, &'static str> {
        let Some(at) = args.iter().position(|a| a == name) else { return Ok(None) };
        args.remove(at);
        if at < args.len() { Ok(Some(args.remove(at))) } else { Err("an option without its value") }
    };
    let part = match option("--part")? {
        Some(v) => {
            let (n, of) = v.split_once('/').ok_or("expected --part N/OF")?;
            (n.parse::<usize>()?, of.parse::<usize>()?)
        }
        None => (1, 1),
    };
    if !(1..=part.1).contains(&part.0) {
        return Err("no such part".into());
    }
    let hex = |k: &str| u64::from_str_radix(k, 16);
    let only = option("--only")?.map(|v| v.split(',').map(hex).collect::<Result<BTreeSet<_>, _>>()).transpose()?;
    let [bay, rules, placements] = args.as_slice() else { return Err("expected BAY RULES PLACEMENTS".into()) };
    let file = |name: &str| fs::read(Path::new(bay).join(name));
    let mut heroes = Vec::new();
    for line in fs::read_to_string(placements)?.lines() {
        let values: Vec<i32> = line.split_whitespace().map(str::parse).collect::<Result<_, _>>()?;
        heroes.push(values.try_into().map_err(|_| "invalid landmark placement")?);
    }
    let mut left: BTreeSet<u64> = wall_survey::prepare(
        fs::read(rules)?,
        file("kerbs.bin")?,
        file("bridges.bin")?,
        file("tunnels.bin")?,
        file("marks.bin")?,
        &file("landmarks.bin")?,
        &heroes,
    )?
    .into_iter()
    .collect();
    if let Some(only) = &only {
        if !only.is_subset(&left) {
            return Err("--only names a building without a floor plan".into());
        }
        left = only.clone();
    }

    let mut order = Vec::new();
    let mut roofs = BTreeMap::new();
    let mut copies = BTreeMap::<u64, BTreeSet<String>>::new();
    for line in io::stdin().lock().lines() {
        let line = line?;
        let mut words = line.splitn(4, ' ');
        let key = hex(words.next().ok_or("key")?)?;
        let roof: i32 = words.nth(1).ok_or("roof")?.parse()?;
        let path = words.next().ok_or("path")?;
        if !left.contains(&key) {
            continue;
        }
        if roofs.insert(key, roof).is_some_and(|old| old != roof) {
            return Err(format!("different roof for {key:016x}").into());
        }
        if !copies.contains_key(&key) {
            order.push(key);
        }
        copies.entry(key).or_default().insert(path.to_string());
    }
    if let Some(key) = left.iter().find(|k| !copies.contains_key(k)) {
        return Err(format!("no row for the planned building {key:016x}").into());
    }
    let share = |n: usize| order.len() * n / part.1;
    let order = &order[share(part.0 - 1)..share(part.0)];
    // A tile is read once and let go after the last building in it.
    let mut last = BTreeMap::new();
    for (n, key) in order.iter().enumerate() {
        for path in &copies[key] {
            last.insert(path.clone(), n);
        }
    }

    let mut tiles = BTreeMap::<String, SurveyTile>::new();
    let mut out = io::BufWriter::new(io::stdout().lock());
    let (mut clean, mut settled, mut faults) = (true, true, BTreeMap::<String, usize>::new());
    for (n, key) in order.iter().enumerate() {
        let mut taken = Vec::new();
        for path in &copies[key] {
            let tile = match tiles.remove(path) {
                Some(tile) => tile,
                None => SurveyTile::read(&fs::read(path)?).ok_or("invalid survey tile")?,
            };
            taken.push((path, tile));
        }
        let (paths, own): (Vec<_>, Vec<_>) = taken.into_iter().unzip();
        let site = Site::new(own);
        let reading = if access { site.access(*key).map(Reading::Access) } else { site.survey(*key).map(Reading::Walls) };
        match reading {
            Ok(Reading::Access(s)) => {
                write!(out, "{key:016x} access")?;
                for floor in &s.floors {
                    let share = floor.share();
                    if share < REACH {
                        clean = false;
                        *faults.entry("low access".to_owned()).or_default() += 1;
                    }
                    write!(out, " {share}")?;
                }
                writeln!(out, "\n{key:016x} shell {} {} {}", roofs[key], s.roof, s.obscured)?;
                let mut report = |what: &str, level: usize, area: Area, limit: usize| -> io::Result<()> {
                    if area.cells >= limit {
                        clean = false;
                        *faults.entry(what.to_owned()).or_default() += 1;
                        let Area { cells, low: [x, z], high: [u, v] } = area;
                        writeln!(out, "{key:016x} {what} {level} {cells} {x} {z} {u} {v}")?;
                    }
                    Ok(())
                };
                for (n, floor) in s.floors.iter().enumerate() {
                    report("detached", n, floor.detached, ROOM)?;
                }
                report("above", s.floors.len(), s.above, STOREY)?;
            }
            Ok(Reading::Walls(s)) => {
                clean &= s.findings.is_empty() && s.missing == 0;
                settled &= s.reviews.is_empty();
                write!(out, "{key:016x} read {} {} {} panes {} {} {} {} {}", s.floors, s.columns, s.cells, s.panes, s.clear, s.planned, s.partly, s.skipped)?;
                write!(out, " missing {} landmarks {}{}", s.missing, s.landmarks, if s.glass_walls { " glass-walls" } else { "" })?;
                writeln!(out, " reviews {} door {}", s.reviews.len(), if s.yard { "yard" } else { "street" })?;
                for f in s.findings.iter().chain(&s.reviews) {
                    let name = match f.fault {
                        Fault::Hole => "hole",
                        Fault::Blind => "blind",
                        Fault::Shut => "shut",
                        Fault::Review => "review",
                    };
                    *faults.entry(format!("{name} {}", f.what)).or_default() += 1;
                    write!(out, "{key:016x} {name} {} floor {} cells {}", f.what, f.floor, f.cells)?;
                    for (word, [x, y, z]) in [("low", f.low), ("high", f.high), ("at", f.at)] {
                        write!(out, " {word} {x} {y} {z}")?;
                    }
                    writeln!(out, " inward {:.4} {:.4}", f.inward[0], f.inward[1])?;
                    if cuts {
                        for cut in site.cuts(*key, f.at, f.inward) {
                            writeln!(out, "{}\n", cut.join("\n"))?;
                        }
                    }
                }
            }
            Err(reason) => {
                clean = false;
                *faults.entry(format!("refused {reason}")).or_default() += 1;
                writeln!(out, "{key:016x} refused {reason}")?;
            }
        }
        for (path, tile) in paths.into_iter().zip(site.into_tiles()) {
            if last[path] > n {
                tiles.insert(path.clone(), tile);
            }
        }
    }
    out.flush()?;
    eprintln!("{} buildings, {faults:?}", order.len());
    Ok(if !clean { 2 } else if !settled { 3 } else { 0 })
}

fn main() {
    match run() {
        Ok(code) => std::process::exit(code),
        Err(err) => {
            eprintln!("survey_walls: {err}");
            std::process::exit(1);
        }
    }
}

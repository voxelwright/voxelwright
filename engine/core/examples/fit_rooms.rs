//! Fit surveyed buildings with the production floor and entrance kernels (#2580).
//!
//! fit_rooms BAY RULES PLACEMENTS OUT.bpl1 [--copies] [--doorless WAYS] < candidates.txt
//! One input row per pinned outline, grouped by tile, in absolute decimetres.
//! KEY_HEX ROW OCCUPIED_ROOF TILE_PATH
//! With --copies, put the primary rows first, then all further copies
//! grouped by tile. A mismatch excludes that entire building.
//! Output: KEY_HEX then either a refusal code, or "open", partition count,
//! approach x/z, stair x/z, seven route x/z pairs and floor elevations.
//! --doorless takes only buildings with no street wall of 2.2 m, and puts the door in
//! a narrow street face or a wall on open ground with a walk to a kerb. WAYS gets it
//! from the approach, one "KEY_HEX x z x z ..." a building. Without the flag
//! every such building is refused. Fit the two kinds from separate lists.
//! PLACEMENTS is one "sort x z foot turn" per authored daytime landmark,
//! expressed in pack cells and microradians as for bay_hero.
use std::{
    collections::BTreeMap,
    env,
    fmt::Write,
    fs,
    io::{self, BufRead},
    path::Path,
};
use village_core::bay::{
    admission::{self, SurveyTile},
    building_rules::encode_plans,
};

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut args: Vec<_> = env::args_os().skip(1).collect();
    let mut take = |flag: &str, values: usize| {
        let at = args.iter().position(|arg| arg == flag)?;
        (at + values < args.len()).then(|| args.drain(at..=at + values).next_back().unwrap())
    };
    let ways = take("--doorless", 1);
    let copies = take("--copies", 0).is_some();
    let [bay, rules, placements, output] = args.as_slice() else {
        return Err("expected BAY RULES PLACEMENTS OUTPUT".into());
    };
    let bay = Path::new(bay);
    let mut heroes = Vec::new();
    for line in fs::read_to_string(placements)?.lines() {
        let values: Vec<i32> = line.split_whitespace().map(str::parse).collect::<Result<_, _>>()?;
        heroes.push(values.try_into().map_err(|_| "invalid landmark placement")?);
    }
    admission::prepare(
        fs::read(rules)?,
        fs::read(bay.join("kerbs.bin"))?,
        fs::read(bay.join("bridges.bin"))?,
        fs::read(bay.join("tunnels.bin"))?,
        fs::read(bay.join("marks.bin"))?,
        &fs::read(bay.join("landmarks.bin"))?,
        &heroes,
    )?;
    let mut order = Vec::new();
    type Selection = Result<(admission::Candidate, Option<admission::Placement>), &'static str>;
    let mut selected = BTreeMap::<u64, Selection>::new();
    let mut cache: Option<(String, SurveyTile)> = None;
    for line in io::stdin().lock().lines() {
        let line = line?;
        let mut w = line.splitn(4, ' ');
        let key = u64::from_str_radix(w.next().ok_or("key")?, 16)?;
        let row: usize = w.next().ok_or("row")?.parse()?;
        let roof: i32 = w.next().ok_or("roof")?.parse()?;
        let path = w.next().ok_or("path")?;
        if cache.as_ref().is_none_or(|(name, _)| name != path) {
            cache = Some((path.to_string(), SurveyTile::read(&fs::read(path)?).ok_or("invalid survey tile")?));
        }
        let tile = &cache.as_ref().unwrap().1;
        if let Some(saved) = selected.get_mut(&key) {
            if !copies {
                return Err("repeated key without --copies".into());
            }
            if let Ok((c, original)) = saved {
                match tile.placement(row, &c.row) {
                    Ok(copy) if original.as_ref() == Some(&copy) => (),
                    Ok(_) => *saved = Err("copy-changed"),
                    Err(reason) => *saved = Err(reason),
                }
            }
        } else {
            order.push(key);
            let found = if ways.is_some() { tile.fit_doorless(key, row, roof) } else { tile.fit(key, row, roof) };
            let fitted = found.and_then(|c| {
                let placement = copies.then(|| tile.placement(row, &c.row)).transpose()?;
                Ok((c, placement))
            });
            selected.insert(key, fitted);
        }
    }
    let mut plans = Vec::new();
    let mut walks = String::new();
    for key in order {
        match selected.remove(&key).unwrap() {
            Ok((c, _)) => {
                print!("{key:016x} open {}", c.banks);
                for [x, z] in [c.approach, c.stair].into_iter().chain(c.route) {
                    print!(" {x} {z}");
                }
                for y in c.floors {
                    print!(" {y}");
                }
                println!();
                if ways.is_some() {
                    write!(walks, "{key:016x}")?;
                    for [x, z] in c.way {
                        write!(walks, " {x} {z}")?;
                    }
                    walks.push('\n');
                }
                plans.push(c.row);
            }
            Err("wrong-key" | "missing-row") => return Err(format!("source mismatch at {key:016x}").into()),
            Err(reason) => println!("{key:016x} {reason}"),
        }
    }
    plans.sort_unstable_by_key(|p| p.key);
    let bytes = encode_plans(&plans).ok_or("invalid or empty plan set")?;
    eprintln!("{} buildings, {} bytes", plans.len(), bytes.len());
    fs::write(output, bytes)?;
    if let Some(path) = ways {
        fs::write(path, walks)?;
    }
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("fit_rooms: {err}");
        std::process::exit(1);
    }
}

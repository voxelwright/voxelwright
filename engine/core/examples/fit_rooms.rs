//! Fit surveyed buildings with the production floor and entrance kernels (#2580).
//!
//! fit_rooms BAY RULES PLACEMENTS OUT.bpl1 < candidates.txt
//! One input row per pinned outline, grouped by tile, in absolute decimetres.
//! KEY_HEX ROW OCCUPIED_ROOF TILE_PATH
//! Output: KEY_HEX then either a refusal code, or "open", partition count,
//! approach x/z, stair x/z, seven route x/z pairs and floor elevations.
//! PLACEMENTS is one "sort x z foot turn" per authored daytime landmark,
//! expressed in pack cells and microradians as for bay_hero.
use std::{
    env, fs,
    io::{self, BufRead},
    path::Path,
};
use village_core::bay::{
    admission::{self, SurveyTile},
    building_rules::encode_plans,
};

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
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
    let mut plans = Vec::new();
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
        match cache.as_ref().unwrap().1.fit(key, row, roof) {
            Ok(c) => {
                print!("{key:016x} open {}", c.banks);
                for [x, z] in [c.approach, c.stair].into_iter().chain(c.route) {
                    print!(" {x} {z}");
                }
                for y in c.floors {
                    print!(" {y}");
                }
                println!();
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
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("fit_rooms: {err}");
        std::process::exit(1);
    }
}

//! Fit surveyed buildings with the production floor and entrance kernels (#2580).
//!
//! fit_rooms BAY RULES PLACEMENTS OUT.bpl1 [--copies] < candidates.txt
//! One input row per pinned outline, grouped by tile, in absolute decimetres.
//! KEY_HEX ROW OCCUPIED_ROOF TILE_PATH
//! With --copies, put the primary rows first, then all further copies
//! grouped by tile. When an entrance cannot be fitted on the first tile,
//! another copy can offer one. Every copy must give the same placement.
//! Output: KEY_HEX then either a refusal code, or "open", partition count,
//! approach x/z, stair x/z, seven route x/z pairs and floor elevations.
//! PLACEMENTS is one "sort x z foot turn" per authored daytime landmark,
//! expressed in pack cells and microradians as for bay_hero.
use std::{
    collections::BTreeMap,
    env, fs,
    io,
    path::Path,
};
use village_core::bay::{
    admission::{self, SurveyTile},
    building_rules::encode_plans,
};

struct Site<'a> {
    key: u64,
    roof: i32,
    copies: Vec<(&'a str, usize)>,
}

/// Keep the caller's primary tile first. The remaining rows may come at
/// the end of the file, grouped by tile rather than by building.
fn sites(input: &str, copies: bool) -> Result<Vec<Site<'_>>, Box<dyn std::error::Error>> {
    let mut sites = Vec::<Site>::new();
    let mut by_key = BTreeMap::new();
    for line in input.lines() {
        let mut w = line.splitn(4, ' ');
        let key = u64::from_str_radix(w.next().ok_or("key")?, 16)?;
        let row = w.next().ok_or("row")?.parse()?;
        let roof = w.next().ok_or("roof")?.parse()?;
        let path = w.next().ok_or("path")?;
        let index = *by_key.entry(key).or_insert_with(|| {
            sites.push(Site { key, roof, copies: Vec::new() });
            sites.len() - 1
        });
        let site = &mut sites[index];
        if !copies && !site.copies.is_empty() {
            return Err("repeated key without --copies".into());
        }
        if site.roof != roof || site.copies.iter().any(|&(other, _)| other == path) {
            return Err(format!("different roof or repeated tile at {key:016x}").into());
        }
        site.copies.push((path, row));
    }
    Ok(sites)
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut args: Vec<_> = env::args_os().skip(1).collect();
    let copies = args.last().is_some_and(|arg| arg == "--copies");
    if copies { args.pop(); }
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
    // A working set for a few adjoining tiles. A site only borrows
    // its copies until its door and every replay have been checked.
    let input = io::read_to_string(io::stdin().lock())?;
    let mut loaded = BTreeMap::new();
    let mut plans = Vec::new();
    for site in sites(&input, copies)? {
        let Site { key, roof, copies: rows } = site;
        if loaded.len() + rows.len() > 12 {
            loaded.clear();
        }
        for &(path, _) in &rows {
            if let std::collections::btree_map::Entry::Vacant(slot) = loaded.entry(path) {
                slot.insert(SurveyTile::read(&fs::read(path)?).ok_or("invalid survey tile")?);
            }
        }
        let fit = if copies {
            let tiles: Vec<_> = rows.iter().map(|&(path, row)| (&loaded[path], row)).collect();
            SurveyTile::fit_copies(key, roof, &tiles)
        } else {
            let (path, row) = rows[0];
            loaded[path].fit(key, row, roof)
        };
        match fit {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_later_copy_keeps_the_primary_and_the_output_order() {
        let input = "ff 1 90 north west\n1 2 80 south\nff 9 90 east\n";
        assert!(sites(input, false).is_err());
        let list = sites(input, true).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].key, 255);
        assert_eq!(list[0].copies, [("north west", 1), ("east", 9)]);
        assert_eq!(list[1].copies, [("south", 2)]);
    }

    #[test]
    fn copies_must_have_one_height_and_one_row_per_tile() {
        for other in ["1 4 90 west", "1 0 92 east"] {
            let input = format!("1 0 90 west\n{other}\n");
            assert!(sites(&input, true).is_err());
        }
    }
}

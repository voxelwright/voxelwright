//! Fit surveyed buildings with the production floor and entrance kernels (#2580).
//!
//! fit_rooms --check-kerbs CORE_DIR
//! fit_rooms BAY RULES PLACEMENTS OUT.bpl1 [--copies [--doorless WAYS STREETS]] < candidates.txt
//! One input row per pinned outline, grouped by tile, in absolute decimetres.
//! KEY_HEX ROW OCCUPIED_ROOF TILE_PATH
//! With --copies, put the primary rows first, then all further copies
//! grouped by tile. When an entrance cannot be fitted on the first tile,
//! another copy can offer one. Every copy must give the same placement.
//! Output: KEY_HEX then either a refusal code, or "open", partition count,
//! approach x/z, stair x/z, seven route x/z pairs and floor elevations.
//! --doorless takes only buildings with no street wall of 2.2 m, and puts the
//! door in a narrow street face or a wall on open ground with a walk to a
//! public kerb. Its lines say "open-yard" where the others say "open". WAYS
//! gets one line for each of them: KEY_HEX, then the corners x z of the walk,
//! from the approach to the kerb. STREETS comes from bay/public_streets.py. The
//! tiles around each copy are read from its folder by name, X_Z.bay. It must be
//! tiles/0 of a release, and each tile the one in that release's manifest.
//! Without the option every such building is refused, so keep the two kinds
//! in separate lists.
//! PLACEMENTS is one "sort x z foot turn" per authored daytime landmark,
//! expressed in pack cells and microradians as for bay_hero.
use std::{
    collections::{BTreeMap, btree_map::Entry},
    env,
    ffi::OsString,
    fmt::Write as _,
    fs,
    io::{self, Write as _},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use village_core::bay::{
    admission::{self, Around, Streets, SurveyTile},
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

#[derive(Debug, PartialEq)]
struct Options {
    /// BAY RULES PLACEMENTS OUTPUT
    files: [PathBuf; 4],
    copies: bool,
    /// WAYS STREETS
    doorless: Option<[PathBuf; 2]>,
}

/// A forgotten value must not turn the next option into a file name.
fn options(args: impl IntoIterator<Item = OsString>) -> Result<Options, String> {
    let option = |arg: &OsString| arg.as_encoded_bytes().starts_with(b"-");
    let (mut files, mut copies, mut doorless) = (Vec::new(), false, None);
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        if arg == "--copies" && !copies {
            copies = true;
        } else if arg == "--doorless" && doorless.is_none() {
            let mut value = |name| args.next().filter(|v| !option(v) && !v.is_empty()).map(PathBuf::from).ok_or(format!("--doorless needs {name}"));
            doorless = Some([value("WAYS")?, value("STREETS")?]);
        } else if option(&arg) || arg.is_empty() {
            return Err(format!("unknown or repeated option {arg:?}"));
        } else {
            files.push(PathBuf::from(arg));
        }
    }
    let files: [PathBuf; 4] = files.try_into().map_err(|_| "expected BAY RULES PLACEMENTS OUTPUT")?;
    if let Some([ways, streets]) = &doorless {
        if !copies {
            return Err("--doorless needs --copies: the kerb can be in another tile".into());
        }
        if ways == streets || files.contains(ways) || files[3] == *streets {
            return Err("WAYS, STREETS and OUTPUT must be different files".into());
        }
    }
    Ok(Options { files, copies, doorless })
}

/// The file of the tile that many tiles away: tiles are named X_Z.bay.
fn beside(path: &Path, [x, z]: [i32; 2]) -> Option<PathBuf> {
    let (i, k) = path.file_name()?.to_str()?.strip_suffix(".bay")?.split_once('_')?;
    let at = |v: &str, d: i32| v.parse::<i32>().ok()?.checked_add(d);
    Some(path.with_file_name(format!("{}_{}.bay", at(i, x)?, at(k, z)?)))
}

fn sha256(bytes: &[u8]) -> io::Result<String> {
    let mut tool = Command::new("sha256sum").stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
    // Taken, so that the pipe closes before the wait.
    tool.stdin.take().expect("a pipe").write_all(bytes)?;
    let out = tool.wait_with_output()?;
    let text = String::from_utf8_lossy(&out.stdout);
    match text.split(' ').next() {
        Some(sum) if out.status.success() && sum.len() == 64 => Ok(sum.into()),
        _ => Err(io::Error::other("sha256sum gave no digest")),
    }
}

type TileList = BTreeMap<String, String>;
type Releases = BTreeMap<PathBuf, TileList>;

/// Use the same JSON reader as the public street extract. The tiles can
/// be in any order, as can the fields of each tile. No JSON reader or
/// dependency is added to the game.
fn tile_list(manifest: &Path) -> Result<TileList, Box<dyn std::error::Error>> {
    let out = Command::new("python3")
        .args(["-I", "-B", "-c", include_str!("fit_tiles.py")])
        .arg(manifest)
        .output()?;
    if !out.status.success() {
        return Err(format!("cannot read {}: {}", manifest.display(), String::from_utf8_lossy(&out.stderr)).into());
    }
    let mut tiles = TileList::new();
    for line in std::str::from_utf8(&out.stdout)?.lines() {
        let (name, digest) = line.split_once(' ').ok_or("invalid tile entry")?;
        if tiles.insert(name.to_owned(), digest.to_owned()).is_some() {
            return Err("duplicate tile entry".into());
        }
    }
    Ok(tiles)
}

/// A tile of a release as its manifest promises it, or `None` for one that the
/// release does not have. A tile that is only missing here is an error: the
/// search would take its buildings for open ground.
fn pinned(releases: &mut Releases, path: &Path) -> Result<Option<Vec<u8>>, Box<dyn std::error::Error>> {
    let shown = path.display();
    let root = path.ancestors().nth(3).filter(|root| path.strip_prefix(root).is_ok_and(|p| p.starts_with("tiles/0")));
    let root = root.ok_or_else(|| format!("{shown} is not in tiles/0 of a release"))?;
    if releases.keys().next().is_some_and(|known| known != root) {
        return Err("yard survey mixes tiles from different releases".into());
    }
    let tiles = match releases.entry(root.into()) {
        Entry::Occupied(known) => known.into_mut(),
        Entry::Vacant(slot) => slot.insert(tile_list(&root.join("manifest.json"))?),
    };
    let name = path.file_name().and_then(|name| name.to_str()).ok_or("tile name")?;
    let Some(want) = tiles.get(name) else {
        if path.try_exists()? {
            return Err(format!("{shown} is not in the manifest").into());
        }
        return Ok(None);
    };
    let bytes = fs::read(path).map_err(|e| format!("{shown}: {e}"))?;
    if sha256(&bytes)? != *want {
        return Err(format!("{shown} is not the tile in the manifest").into());
    }
    Ok(Some(bytes))
}

type Loaded = BTreeMap<PathBuf, SurveyTile>;

/// Whether there is such a tile. Without `releases` it is read as it is.
fn load(loaded: &mut Loaded, path: PathBuf, releases: Option<&mut Releases>) -> Result<bool, Box<dyn std::error::Error>> {
    if let Entry::Vacant(slot) = loaded.entry(path) {
        let bytes = match releases {
            Some(releases) => pinned(releases, slot.key())?,
            None => Some(fs::read(slot.key())?),
        };
        let Some(bytes) = bytes else { return Ok(false) };
        slot.insert(SurveyTile::read(&bytes).ok_or("invalid survey tile")?);
    }
    Ok(true)
}

/// Read every tile that a walk from this building can reach or whose buildings
/// can own its ground, and say which. One that the release does not have
/// stays unknown, and the search says where that matters.
fn surroundings(loaded: &mut Loaded, rows: &[(&str, usize)], releases: &mut Releases) -> Result<Vec<PathBuf>, Box<dyn std::error::Error>> {
    let mut all = Vec::new();
    for &(path, row) in rows {
        let path = PathBuf::from(path);
        for step in loaded[&path].reach(row).ok_or("a row outside its tile")? {
            let next = beside(&path, step).ok_or_else(|| format!("{} is not named X_Z.bay", path.display()))?;
            if all.contains(&next) || !load(loaded, next.clone(), Some(&mut *releases))? {
                continue;
            }
            if !loaded[&path].lies_at(step, &loaded[&next]) {
                return Err(format!("{} does not lie where its name says", next.display()).into());
            }
            all.push(next);
        }
    }
    Ok(all)
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if let [check, core] = &args[..]
        && check == "--check-kerbs"
    {
        // An old search can still reproduce its own obsolete decision. Confirm the actual search and the copy
        // reader this binary contains, without relying on a manually advanced version or on the source path at build time.
        for (path, built) in [
            ("examples/fit_rooms.rs", include_str!("fit_rooms.rs")),
            ("examples/fit_tiles.py", include_str!("fit_tiles.py")),
            ("src/bay/approach.rs", include_str!("../src/bay/approach.rs")),
            ("src/bay/admission.rs", include_str!("../src/bay/admission.rs")),
            ("src/bay/plan.rs", include_str!("../src/bay/plan.rs")),
            ("src/bay/pack.rs", include_str!("../src/bay/pack.rs")),
            ("src/bay/query.rs", include_str!("../src/bay/query.rs")),
            ("src/bay/lot_lines.rs", include_str!("../src/bay/lot_lines.rs")),
            ("src/bay/building_rules.rs", include_str!("../src/bay/building_rules.rs")),
        ] {
            if fs::read(Path::new(core).join(path))? != built.as_bytes() {
                return Err(format!("rebuild fit_rooms: stale {path}").into());
            }
        }
        println!("kerb rules match");
        return Ok(());
    }
    let Options { files: [bay, rules, placements, output], copies, doorless } = options(args)?;
    let doorless = doorless
        .map(|[ways, streets]| Ok::<_, Box<dyn std::error::Error>>((ways, Streets::read(&fs::read_to_string(streets)?).ok_or("invalid street list")?)))
        .transpose()?;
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
    let mut loaded = Loaded::new();
    let mut releases = Releases::new();
    let mut plans = Vec::new();
    let mut walks = String::new();
    for site in sites(&input, copies)? {
        let Site { key, roof, copies: rows } = site;
        if loaded.len() + rows.len() > if doorless.is_some() { 24 } else { 12 } {
            loaded.clear();
        }
        for &(path, _) in &rows {
            if !load(&mut loaded, path.into(), doorless.is_some().then_some(&mut releases))? {
                return Err(format!("no tile {path}").into());
            }
        }
        let near = doorless.is_some().then(|| surroundings(&mut loaded, &rows, &mut releases)).transpose()?;
        let fit = if copies {
            let tiles: Vec<_> = rows.iter().map(|&(path, row)| (&loaded[Path::new(path)], row)).collect();
            let around = doorless.as_ref().zip(near).map(|((_, streets), near)| Around {
                tiles: near.iter().map(|path| &loaded[path]).collect(),
                streets,
            });
            SurveyTile::fit_copies(key, roof, &tiles, around.as_ref())
        } else {
            let (path, row) = rows[0];
            loaded[Path::new(path)].fit(key, row, roof)
        };
        match fit {
            Ok(c) => {
                print!("{key:016x} {} {}", if doorless.is_some() { "open-yard" } else { "open" }, c.banks);
                for [x, z] in [c.approach, c.stair].into_iter().chain(c.route) {
                    print!(" {x} {z}");
                }
                for y in c.floors {
                    print!(" {y}");
                }
                println!();
                if doorless.is_some() {
                    if c.way.first() != Some(&c.approach) {
                        return Err(format!("no walk from the approach of {key:016x}").into());
                    }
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
    if let Some((ways, _)) = doorless {
        fs::write(ways, walks)?;
    }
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

    fn parsed(line: &str) -> Result<Options, String> {
        options(line.split(' ').map(OsString::from))
    }

    #[test]
    fn an_option_without_its_values_is_refused() {
        let full = parsed("bay rules at out --copies --doorless ways streets").unwrap();
        assert_eq!(full.doorless, Some(["ways", "streets"].map(PathBuf::from)));
        assert_eq!(parsed("--doorless ways streets --copies bay rules at out"), Ok(full));
        assert_eq!(parsed("bay rules at out").unwrap().doorless, None);
        for bad in [
            "bay rules at out --doorless --copies",
            "bay rules at out --doorless ways --copies",
            "bay rules at out --copies --doorless ways",
            "bay rules at out --copies --doorless",
            "bay rules at out --doorless ways streets",
            "bay rules at out --copies --doorless ways streets --doorless ways streets",
            "bay rules at out --copies --copies",
            "bay rules at out --copies --doorless out streets",
            "bay rules at out --copies --doorless same same",
            "bay rules at out --copy",
            "bay rules at --copies",
            "bay rules at out more --copies",
        ] {
            assert!(parsed(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_next_tile_is_found_by_name() {
        let at = |path: &str, step| beside(Path::new(path), step);
        assert_eq!(at("t/0/175_277.bay", [-1, 1]), Some("t/0/174_278.bay".into()));
        assert_eq!(at("t/0/0_-3.bay", [-1, 0]), Some("t/0/-1_-3.bay".into()));
        assert_eq!(at("t/0/first.bay", [1, 0]), None);
    }

    #[test]
    fn a_tile_has_to_be_the_one_in_the_manifest() {
        let root = env::temp_dir().join(format!("fit-rooms-{}", std::process::id()));
        let folder = root.join("tiles/0");
        fs::create_dir_all(&folder).unwrap();
        let tile = |name: &str, sha: &str| format!(r#""{name}":{{"bytes":3,"path":"tiles/0/{name}.bay","sha256":"{sha}"}}"#);
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        // A space in just the missing tile used to make it disappear
        // from the survey even though it is listed in the same manifest.
        let missing = tile("1_4", abc).replace(",\"sha256", ", \"sha256");
        let tiles = [tile("1_2", abc), tile("1_3", abc), missing].join(",");
        let manifest = |entries: &str| format!(r#"{{"levels":[{{"level":0,"tiles":{{{entries}}}}}]}}"#);
        fs::write(root.join("manifest.json"), manifest(&tiles)).unwrap();
        for (name, bytes) in [("1_2", "abc"), ("1_3", "abd"), ("1_5", "abc")] {
            fs::write(folder.join(name).with_extension("bay"), bytes).unwrap();
        }
        let read = |path: PathBuf| pinned(&mut Releases::new(), &path).map_err(|e| e.to_string());
        let got = ["1_2", "1_3", "1_4", "1_5", "1_6"].map(|name| read(folder.join(name).with_extension("bay")));
        let elsewhere = read(root.join("1_2.bay"));
        let mut seen = Releases::new();
        let original = pinned(&mut seen, &folder.join("1_2.bay")).unwrap();
        let mixed = pinned(&mut seen, &root.join("other/tiles/0/1_2.bay"));
        assert!(original.is_some());
        assert!(mixed.unwrap_err().to_string().contains("different releases"));
        fs::write(root.join("manifest.json"), manifest(&format!("{tiles},{tiles}"))).unwrap();
        assert!(read(folder.join("1_2.bay")).is_err(), "repeated fields");
        fs::write(root.join("manifest.json"), manifest(&tiles.replace("tiles/0/1_4", "tiles/0/0_0"))).unwrap();
        assert!(read(folder.join("1_2.bay")).is_err(), "misplaced neighbour");
        fs::remove_file(root.join("manifest.json")).unwrap();
        let unpinned = read(folder.join("1_2.bay"));
        fs::remove_dir_all(&root).unwrap();
        let [same, changed, missing, stray, none] = got;
        assert_eq!(same, Ok(Some(b"abc".to_vec())));
        assert!(changed.unwrap_err().contains("not the tile in the manifest"));
        assert!(missing.unwrap_err().contains("1_4.bay"), "a partial folder is no open ground");
        assert!(stray.unwrap_err().contains("not in the manifest"));
        assert_eq!(none, Ok(None), "the release ends there");
        assert!(elsewhere.is_err() && unpinned.is_err());
    }
}

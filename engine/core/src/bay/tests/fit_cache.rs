//! A cooked tile carries what the buildings of the place's rules make of it, so that no other core has to work it out.

use super::*;
use crate::houses::record::{self, HouseStyle, HouseTrade, Site};

fn say(bytes: &[u8], take: impl FnOnce() -> i32) -> i32 {
    STATE.with(|s| *s.room.borrow_mut() = bytes.to_vec());
    take()
}

fn cooked(raw: &[u8]) -> Vec<u8> {
    assert!(say(raw, || cook(true)) > 0);
    STATE.with(|s| s.cooked.borrow().clone())
}

/// The whole tile in one, its blocks' lowest and highest with it: those only ever widen while a tile is held.
const ALL: &str = "the tile";

/// Every part of a tile that a fit changes, and what it keeps to be undone.
fn state(p: &Pack) -> Vec<(&'static str, String)> {
    let mut base = Vec::new();
    write_bayc(p, &mut base);
    let bits = |v: &[f32]| v.iter().map(|f| f.to_bits()).collect::<Vec<_>>();
    let mut walks = p.walk_edits.clone();
    walks.sort_unstable();
    walks.dedup();
    // (The oldest is what an undo leaves.)
    let mut cells = std::collections::BTreeMap::new();
    for c in &p.lot_edits.cells {
        cells.entry(c.0).or_insert(*c);
    }
    let mut edges = std::collections::BTreeMap::new();
    for (i, v, long) in &p.lot_edits.edges {
        edges.entry(*i).or_insert((*v, long.to_bits()));
    }
    let mut eaves = p.lot_edits.eaves.clone();
    eaves.sort_unstable();
    vec![
        (ALL, format!("{:x}", crate::bay::fit_cache::survey(&base))),
        ("cells", format!("{:?} {:?} {:?} {:?}", p.class, p.top, p.tint, p.walls)),
        ("outlines", format!("{:?} {:?} {:?}", p.verts, bits(&p.edge_len), p.buildings.iter().map(|b| b.eave_med).collect::<Vec<_>>())),
        ("walk edits", format!("{walks:?}")),
        ("grade", format!("{:?}", p.walk_grade)),
        ("dividers", format!("{:?}", p.walk_back.dividers.samples.iter().map(|d| (d.knot, d.side, d.upper)).collect::<Vec<_>>())),
        ("banks", format!("{:?}", p.walk_back.cells.iter().map(|b| (b.cell, b.back as u8, b.distance, b.nx, b.nz)).collect::<Vec<_>>())),
        ("landings", format!("{:?}", p.landings.cuts.iter().map(|c| bits(&[c.x, c.z, c.u, c.v, c.drive])).collect::<Vec<_>>())),
        ("aprons", format!("{:?}", p.landings.aprons)),
        ("returns", format!("{:?}", p.returns.runs.iter().map(|r| bits(&[r.x, r.z, r.u, r.v, r.len, r.blend, r.shift])).collect::<Vec<_>>())),
        ("lots: cells", format!("{cells:?}")),
        ("lots: edges", format!("{edges:?}")),
        ("lots: eaves", format!("{eaves:?}")),
        ("lots: uncovered", format!("{:?}", p.lot_edits.uncovered)),
    ]
}

const LATER: &str = "after the tile";

fn same(name: &str, a: &Pack, b: &Pack) {
    for ((what, a), (_, b)) in state(a).into_iter().zip(state(b)).skip(usize::from(name.ends_with(LATER))) {
        assert!(a == b, "{name}: {what} differ:\n{}\n{}", &a[..a.len().min(600)], &b[..b.len().min(600)]);
    }
}

fn house(corner: [i32; 2], low: [i32; 2], high: [i32; 2]) -> Site {
    let mut site = Site::level(corner, 0, 100);
    (site.width, site.depth, site.streets) = (720, 700, 1);
    site.style = HouseStyle::ModernFlat.as_u8();
    site.trade = HouseTrade::Garages.as_u8();
    site.key = record::key(low, high);
    site
}

fn rules_of(sites: &[Site]) -> Vec<u8> {
    let mut bytes = PlaceRules::default().encode_wrl1();
    bytes.extend_from_slice(&record::encode(sites));
    bytes
}

#[test]
fn a_cooked_tile_of_a_generated_city_is_fitted_once_for_every_core() {
    let kerbs = [(false, vec![[0, 100], [600, 100]])];
    let mut raw = pack();
    for y in raw[64..64 + 65 * 65 * 2].chunks_mut(2) {
        y.copy_from_slice(&100_i16.to_le_bytes());
    }
    // Between the walk and what the house paves: a verge for its drives to cross, and bare ground for the walk to take in.
    let walk = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    for j in 28..30 {
        raw[walk + 128 * j..][..60].fill(GRASS_HERE);
        raw[walk + 128 * j + 60..][..68].fill(YARD);
    }
    // On the survey's building, and drawn back from its outline.
    let rules = rules_of(&[house([2100, 1650], [200, 200], [400, 400])]);
    let other = rules_of(&[house([2150, 1700], [200, 200], [400, 400])]);
    reset();
    crate::fittings::clear();
    assert_eq!(take_kerbs(&kerbs), 1);
    let bare = cooked(&raw);
    assert_eq!(say(&rules, load_rules), 0);
    let tile = cooked(&raw);
    let (want, among) = read_placed(&raw).unwrap();
    let mut lots = read(&raw).unwrap();
    lots.fit_lots(&house_lot_lines_for_pack(&lots));
    assert_ne!(lots.lot_edits.uncovered, want.lot_edits.uncovered, "the walk takes in none of the lot");
    assert!(among && want.lot_edits.changed_outline() && !want.landings.aprons.is_empty() && !want.landings.cuts.is_empty());

    // A core that has only been told the rules builds nothing to take the tile in.
    assert_eq!(say(&rules, load_rules), 0);
    let built = landmarks::house_built_count();
    let (got, among) = read_placed(&tile).unwrap();
    assert!(among);
    assert_eq!(landmarks::house_built_count(), built, "the tile's houses were built to load it");
    same("cooked", &got, &want);
    // One cooked without the rules is fitted here, and comes to the same.
    same("cooked bare", &read_placed(&bare).unwrap().0, &want);

    // Other rules, another survey, a landmark near by: the fit is not the one this core would make.
    let mut held = got;
    assert_eq!(say(&other, load_rules), 0);
    let moved = read_placed(&raw).unwrap().0;
    assert!(state(&moved) != state(&want));
    same("other rules", &read_placed(&tile).unwrap().0, &moved);
    held.undo_lots();
    held.apply_lots(&house_lot_lines_for_pack(&held));
    same("rules that came after the tile", &held, &moved);
    assert_eq!(say(&rules, load_rules), 0);
    assert_eq!(take_kerbs(&[(false, vec![[0, 90], [600, 90]])]), 1);
    same("another survey", &read_placed(&tile).unwrap().0, &read_placed(&raw).unwrap().0);
    assert_eq!(take_kerbs(&kerbs), 1);
    let base = read(&tile).unwrap();
    let (_, kept) = crate::bay::fit_cache::split(&tile).unwrap();
    assert!(crate::bay::fit_cache::matches(&base, kept));
    let near = |x| STATE.with(|s| s.heroes.borrow_mut().push(Hero { sort: 1, at: [x, 0, 300], along: [1., 0.], low: [x, 250], high: [x + 50, 350] }));
    near(1200);
    assert!(crate::bay::fit_cache::matches(&base, kept), "a landmark that is not near");
    near(700);
    assert!(!crate::bay::fit_cache::matches(&base, kept), "a landmark by the tile");
    assert_eq!(cooked(&raw), cooked(&raw));
    assert_eq!(u32::from_le_bytes(cooked(&raw)[124..128].try_into().unwrap()), 0, "a fit no core can take");
    STATE.with(|s| s.heroes.borrow_mut().clear());

    // Bytes that end too soon, or say too much, are no fit: the tile is good without it, and is fitted here.
    let extent = u32::from_le_bytes(tile[124..128].try_into().unwrap()) as usize;
    let from = tile.len() - extent;
    for end in [tile.len() - 1, tile.len() - 20, from + 60] {
        let mut cut = tile[..end].to_vec();
        cut[124..128].copy_from_slice(&((end - from) as u32).to_le_bytes());
        same("cut short", &read_placed(&cut).unwrap().0, &want);
    }
    for count in 0..4 {
        let mut bad = tile.clone();
        bad[from + 20 + count * 4..][..4].copy_from_slice(&u32::MAX.to_le_bytes());
        same("a wrong count", &read_placed(&bad).unwrap().0, &want);
    }
    let eaves = u32::from_le_bytes(tile[from + 20..][..4].try_into().unwrap()) as usize;
    let mut bad = tile.clone();
    let edges = u32::from_le_bytes(tile[from + 24..][..4].try_into().unwrap());
    bad[from + 24..][..4].copy_from_slice(&(edges + 1).to_le_bytes());
    let edge = [0, i32::MIN, 0, 0].map(i32::to_le_bytes);
    bad.splice(from + 36 + eaves * 4..from + 36 + eaves * 4, edge.into_iter().flatten());
    bad[124..128].copy_from_slice(&(extent as u32 + 16).to_le_bytes());
    same("a corner off the world", &read_placed(&bad).unwrap().0, &want);

    // Another survey takes other ground into the walk, and gives back what the last one took.
    assert_eq!(say(&tile, load), 1);
    assert_eq!(take_kerbs(&[(false, vec![[0, 550], [600, 550]])]), 1);
    let fresh = read_placed(&raw).unwrap().0;
    assert!(state(&fresh) != state(&want));
    STATE.with(|s| same("kerbs that came after the tile", &s.packs.borrow()[0], &fresh));
    assert_eq!(take_kerbs(&kerbs), 1);

    // A fine tile with nothing of the survey on it has the drives of the houses beside it.
    let mut open = raw[..64 + 65 * 65 * 2 + 128 * 128 * 4].to_vec();
    open[48..60].fill(0);
    open[60] = 1;
    open.resize(open.len() + 128 * 128 * 2, 0);
    let (want, _) = read_placed(&open).unwrap();
    assert!(want.is_coarse() && !want.landings.aprons.is_empty());
    let open = cooked(&open);
    assert_ne!(open[124..128], [0; 4]);
    same("cooked, with no survey", &read_placed(&open).unwrap().0, &want);
    reset();
    crate::fittings::clear();
}

/// Every fine and coarse tile of a real city, where one is named: a folder with its `kerbs.bin`, `bridges.bin`, `rules.bin`
/// (its buildings behind them) and `tiles/`.
#[test]
fn a_named_city_is_fitted_alike_by_every_core() {
    let Ok(dir) = std::env::var("VW_CITY_FIT") else { return };
    let file = |name: &str| std::fs::read(std::path::Path::new(&dir).join(name)).unwrap();
    reset();
    crate::fittings::clear();
    assert!(say(&file("bridges.bin"), bridges) >= 0 && say(&file("kerbs.bin"), super::kerbs) > 0);
    assert!(say(&file("rules.bin"), load_rules) >= 0);
    let (mut fitted, mut of, mut bytes, mut whole) = (0, 0, 0, 0);
    for tile in std::fs::read_dir(std::path::Path::new(&dir).join("tiles")).unwrap() {
        let tile = tile.unwrap().path();
        let raw = std::fs::read(&tile).unwrap();
        let cooked = cooked(&raw);
        let extent = u32::from_le_bytes(cooked[124..128].try_into().unwrap()) as usize;
        let name = tile.file_name().unwrap().to_string_lossy();
        // (The cook leaves the wires out, so the tile without its fit is what is compared.)
        let mut plain = cooked[..cooked.len() - extent].to_vec();
        plain[124..128].fill(0);
        same(&name, &read_placed(&cooked).unwrap_or_else(|| panic!("{name} is refused")).0, &read_placed(&plain).unwrap().0);
        (of, fitted, bytes, whole) = (of + 1, fitted + usize::from(extent > 0), bytes + extent, whole + cooked.len());
    }
    println!("{fitted} of {of} tiles carry their fit: {bytes} B of {whole}");
    reset();
    crate::fittings::clear();
}

//! San Francisco Style-C palette, roof/facade/foliage/grass/road tinting, and photo-evidence colour rules (#1499).
//!
//! Isolated on the SF-specific side of the `bay/` seam for Wave 3C (#1505) extraction.

use super::*;

/// What a building's photographs say of it as evidence (bay/facade_evidence.py, written by bay/evidence_tile.py), in
/// the 16 bits over its trim's kind: bit 16, its wall's kind (`r[2]`) is measured; bits 17 to 23, the glass share of
/// its upper walls in hundredths, present when bit 24 is set. A building no photograph spoke for has none of them.
pub(super) struct Evidence {
    pub(super) wall: bool,
    pub(super) glass: Option<f32>,
}

impl Evidence {
    pub(super) fn of(trim: i32) -> Evidence {
        let bits = trim as u32 >> 16;
        Evidence { wall: bits & 1 == 1, glass: (bits >> 8 & 1 == 1).then(|| (bits >> 1 & 127).min(100) as f32 / 100.0) }
    }
}

/// The hues Style C draws softer (kinds.rs `colour`, 24 round the wheel, 15 degrees apiece): lemon through yellow-green
/// and green to mint (4 to 11: 60 to 165 degrees) and lavender (17 to 19: 255 to 285 degrees). At the mid tone
/// (sRGB before light) these come out lemon (171, 171, 77 at hue 4, the acid yellow the first frames showed), lime
/// (148, 171, 77 at 5), lawn green (77, 171, 77 at 8) and grape (124, 77, 171 at 18); at the soft one (tone 2) they
/// are (171, 171, 106), (157, 171, 113), (134, 171, 134) and (151, 130, 171): butter, sage, mint and lilac, as the
/// plates paint them. Every other hue, gold (3, 171, 148, 77 at mid) and orange and coral, cyan and blue and pink,
/// stays at mid.
pub(super) fn style_c_loud(hue: u8) -> bool {
    matches!(hue, 4..=11 | 17..=19)
}

/// Style C's roofs: a deck colour and the lighter step its edge takes (the lip, `style_c_deck`, and the roofline trim,
/// `style_c_cap`), one pair per building. Seven of the twelve are mid greys and five are warm (sand, tan, terracotta,
/// brown, red-brown), about the mix the roofs and copings in day plates C-00 and DR-02 show. A flat top under a high
/// sun displays about half again over its palette value, so the decks are the dusty tones; the deep ones drew tomato
/// red beside the plates' soft terracotta. The lip is always lighter than its deck, as the plates' copings are.
pub(super) const STYLE_C_ROOFS: [(u8, u8); 12] = [
    (grey(8), grey(7)),
    (grey(10), grey(7)),
    (grey(10), grey(8)),
    (colour(3, 8), colour(3, 7)), // sand
    (grey(9), grey(7)),
    (colour(1, 8), colour(1, 7)), // terracotta
    (grey(10), grey(8)),
    (colour(2, 8), colour(2, 7)), // tan
    (grey(9), grey(7)),
    (colour(2, 9), colour(2, 8)), // brown
    (grey(10), grey(7)),
    (colour(1, 9), colour(1, 8)), // red-brown
];

/// The pair of `STYLE_C_ROOFS` a building's key draws.
#[inline]
pub(super) fn style_c_roof(key: u32) -> (u8, u8) {
    STYLE_C_ROOFS[(hash(key as i32, 0, 0x2007_70e5) % STYLE_C_ROOFS.len() as u32) as usize]
}

/// The colour a roof is drawn in. The bake's roof tints are aerial greys (colour bytes 1 to 11, sRGB 0.86 to 0.29,
/// most of them light: tar and gravel read light from above) plus sky-cast cyan, teal and lilac orthophoto tints
/// (`16..=255` on membrane/metal pier sheds, #1159); a flat roof under a high sun comes out near-white or iridescently
/// mottled (#1101, #1159). Under Style C every non-dark roof tint takes its building's own clean tone (`style_c_roof`),
/// so each roof reads as one sunlit surface and neighbouring roofs can be told apart. Dark charcoal greys (`12..=15`)
/// and the material's own colour (`OWN`) are left (living green roofs branch to `GRASS` before this call). Style off
/// returns the tint as it is, without asking for the key.
#[inline]
pub(super) fn roof_tint(tint: u8, key: impl FnOnce() -> u32) -> u8 {
    if is_style_c() && style_c_retoned(tint) { style_c_roof(key()).0 } else { tint }
}

/// Whether Style C gives a baked roof tint its building's own tone: every tint but the dark charcoal greys (`12..=15`)
/// and the material's own colour (`OWN`).
#[inline]
pub(super) fn style_c_retoned(tint: u8) -> bool {
    tint != OWN && !(12..=15).contains(&tint)
}

/// How far in from the wall's face Style C's roof lip reaches, in cells (40 cm).
pub(super) const STYLE_C_LIP: f32 = 4.0;

/// A building's deck cell under Style C: the lip (the outer `STYLE_C_LIP` of a re-toned roof, a cell and a half of a
/// coarse one) takes the lighter step of the tone, and the rest the deck's. `far` is the cell's distance in from the
/// wall's face. Boxes coarser than 40 cm have no lip: it would be a broad band.
#[inline]
pub(super) fn style_c_deck(tint: u8, b: &Building, far: f32, size: i32) -> u8 {
    if is_style_c() && style_c_retoned(tint) && size <= 4 && far < STYLE_C_LIP.max(1.5 * size as f32) {
        style_c_roof(style_c_key(b)).1
    } else {
        roof_tint(tint, || style_c_key(b))
    }
}

/// Style C foliage tint (#1159): baked aerial foliage tints are often dusty (`t8`/`t9`, S ~ 0.26) or pastel mint
/// (`t2`, S ~ 0.22) and drift from olive-brown (hue 4) to teal-grey (hue 10). Under Style C, remap leaves into clean,
/// saturated leaf greens (hues 6..=8, tones 5/6 — matching W-01 and C-03 plates) with sunlit upper crowns (`t5`) and
/// deeper shaded undersides (`t6`). Style off returns the tint unchanged.
#[inline]
pub(super) fn foliage_tint(tint: u8, lower: bool) -> u8 {
    if !is_style_c() {
        return tint;
    }
    if tint < 16 {
        return colour(7, if lower { 6 } else { 5 });
    }
    let raw_hue = (tint - 16) / 10;
    let raw_tone = (tint - 16) % 10;
    // Plates W-01 / C-02 / C-03 sit in H = 85..107 deg (hues 6 and 7); avoid neon-emerald hue 8 (120 deg).
    let hue = if raw_hue <= 6 { 6 } else { 7 };
    let tone = if raw_tone == 6 || (lower && matches!(raw_tone, 5 | 8 | 9)) { 6 } else { 5 };
    colour(hue, tone)
}

/// Style C lawn/grass tint (#1159): replaces muted default grass (`OWN`) with saturated lush green (`colour(6, 5)`),
/// and remaps living-roof aerial tints through `foliage_tint`. Style off returns `tint` unchanged.
#[inline]
pub(super) fn grass_tint(tint: u8) -> u8 {
    if !is_style_c() {
        return tint;
    }
    if tint >= 16 { foliage_tint(tint, false) } else { colour(6, 5) }
}

/// Style C's roofline cap (#1101): the top course of a cornice or eave trim stands out past the wall, and where it was
/// paper white (the material's own, a pale grey or a palest hue) it drew a broken white line round every dark deck.
/// There it takes the lighter step of the building's roof tone. `dy` is the cell's height from the roof; only the top
/// course changes, and the wall face under it never does.
#[inline]
pub(super) fn style_c_cap(k: Kind, b: &Building, dy: i32, size: i32) -> Kind {
    if !is_style_c() || dy <= -size {
        return k;
    }
    let c = (k >> 8) as u8;
    let paper = c <= grey(4) || (c >= 16 && (c - 16) % 10 == 0);
    if paper { kind(material(k), style_c_roof(style_c_key(b)).1) } else { k }
}

/// Whether a wall's colour is a pale painted tone, which Style C makes more vivid (`style_c_boost`).
pub(super) fn style_c_pale(k: Kind) -> bool {
    let c = (k >> 8) as u8;
    material(k) == PLASTER && c >= 16 && matches!((c - 16) % 10, 0 | 1 | 2 | 7)
}

/// The hues and tones the bake's guess gives a plaster wall nothing is known of (bay/bake.py, `hue = [...][seed % 12]`
/// and `tone = [...][(seed >> 8) % 9]`): 8,155 of 8,232 plaster buildings on the 40 densest tiles (#1060). page/far.ts
/// reads both lists to know the same guess on a far face (`farStyleCWall`), and test/style-c-walls.mjs holds all three
/// copies equal.
pub(super) const STYLE_C_GUESS_HUES: [u8; 12] = [3, 3, 4, 2, 4, 3, 16, 14, 9, 22, 1, 5];
pub(super) const STYLE_C_GUESS_TONES: [u8; 9] = [0, 0, 7, 0, 1, 7, 0, 7, 1];

/// Whether a wall's kind is one the bake's guess gives (a guessed hue in a guessed tone, on plaster). A surveyed,
/// photographed or landmark wall that happens to be one of these is told apart where its building is known
/// (`read_bay1`: photographs as evidence or painted cells); a coarse pack's sample has only its kind.
pub(super) fn style_c_guessed(k: Kind) -> bool {
    let c = (k >> 8) as u8;
    material(k) == PLASTER && c >= 16 && STYLE_C_GUESS_HUES.contains(&((c - 16) / 10)) && STYLE_C_GUESS_TONES.contains(&((c - 16) % 10))
}

/// Hues no day plate paints a wall in (#1103): lemon and lime (4, 5: 60 and 75 degrees), azure to indigo (15, 16: 225
/// and 240) and lavender to magenta (17 to 22: 255 to 330). A guessed wall is never drawn in one, nor nudged into one.
#[inline]
pub(super) fn style_c_off_plate(hue: u8) -> bool {
    matches!(hue, 4 | 5 | 15..=22)
}

/// The hue a guessed wall is drawn in (#1103). The hues of the bake's guess that no plate paints
/// move onto the plates: royal blue (16) to aqua (12; bay blue 14 drew at 230 degrees under a blue sky), magenta (22, and 20 and 21) and lime (5) to strawberry pink
/// (23), lemon (4) to cerulean (13); and the dusty pale third of the gold guesses (hue 3 in tone 7) to coral (1). The
/// bake gives hue 3 to three of its twelve slots and lemon to two (`STYLE_C_GUESS_HUES`), so before this every other
/// guessed wall was gold or orange, and a street of guesses read as one amber (hill-day-car, Wave 7A-1). Now no hue
/// holds more than two slots' worth (a sixth of the guesses): gold, coral, cerulean and pink a sixth each, aqua, bay blue,
/// orange and green a twelfth. Every other hue is its own. The far (page/far.ts `FAR_STYLE_C_WALL_BYTES`) follows by
/// slot, which it knows, and not by tone, which it does not: its gold slots stay gold for the coral third.
#[inline]
pub(super) fn style_c_in_family(hue: u8, tone: u8) -> u8 {
    match (hue, tone) {
        (16, _) => 12,
        (20..=22 | 5, _) => 23,
        (4, _) => 13,
        (3, 7) => 1,
        (h, _) => h,
    }
}

/// Style C (#1057, #1103): a plaster wall is made more vivid. A pale painted tone (kinds.rs tones 0, 1, 2 and 7: cream,
/// pastel, soft, dusty pale) becomes the mid one (3), or the soft one (2) in a loud hue (`style_c_loud`); the page
/// draws both of those on plaster at the cream's value (march.ts `styleCWall`, far.ts `farStyleCWall`), so a wall gains
/// colour without going darker. A `guessed` wall (the bake's guess, nothing known of it) also moves onto the plates'
/// hues and is spread over them (`style_c_in_family`); any other wall keeps its hue exactly. Mid, vivid, deep, dark and dusty tones
/// are left. Greys and white (a fifth of the guess: the plates' few neutral fronts), a material's own colour and every
/// other material are returned as they are. It reads only the kind and the flag, and it is its own fixed point.
pub(super) fn style_c_wall(k: Kind, guessed: bool) -> Kind {
    if !style_c_pale(k) {
        return k;
    }
    let (own, tone) = (((k >> 8) as u8 - 16) / 10, ((k >> 8) as u8 - 16) % 10);
    let hue = if guessed { style_c_in_family(own, tone) } else { own };
    kind(PLASTER, colour(hue, if style_c_loud(hue) { 2 } else { 3 }))
}

/// Style C on a wall known only by its kind (a coarse pack's sample, `read_bay1` and `read_bayc`): a kind the bake's
/// guess gives is taken as a guess (`style_c_guessed`), as `read_bay1` takes a building's when nothing else is known
/// of it, so a building is one colour near and far.
pub(super) fn style_c_boost(k: Kind) -> Kind {
    style_c_wall(k, style_c_guessed(k))
}

/// How near two buildings' outlines (their boxes, in cells) are to be neighbours that must not share a hue: 1 m, so
/// a party wall and a gap down the side both count.
pub(super) const STYLE_C_NEAR: i32 = 10;
/// The side of a square the neighbour search buckets buildings into, in cells (25.6 m).
pub(super) const STYLE_C_BUCKET: i32 = 256;
/// How many times the neighbours settle (`style_c_settle`): a building's hue depends on nothing further than this
/// many buildings away.
pub(super) const STYLE_C_ROUNDS: usize = 3;
/// How far round the 24 hues a building may be nudged from its own (`style_c_settle`).
pub(super) const STYLE_C_REACH: i32 = 2;

/// A building's own number for Style C's nudge, made only of what both packs of a seam read the same: its outline's
/// box in world cells and its city number's byte. A pack's order or its other buildings never enter it.
pub(super) fn style_c_key(b: &Building) -> u32 {
    hash(b.low[0] ^ b.high[1].rotate_left(16), b.low[1] ^ b.high[0].rotate_left(16), b.seed ^ 0x1057_c0de)
}

/// The hue each building ends with: its own, or one or two steps round the wheel from it when a neighbour has the
/// same (the owner's rule of 2026-12-09: a street keeps its own colours and no two neighbours share a hue).
///
/// `own` is each building's hue before; `near` lists each one's neighbours. A building that shares its current hue
/// with a neighbour that outranks it (a greater key) takes the first hue of its own, then of its one-step and two-step
/// neighbours (the way is toward orange for gold and toward teal for blue, as the plates do) that no neighbour has.
/// All buildings move at once, three times, so a building's hue depends only on buildings within `STYLE_C_ROUNDS` of
/// it: the same in every pack that holds that many around it, wherever the pack's edge falls. A building is never
/// further than `STYLE_C_REACH` steps from its own hue, never moved into a hue no plate paints (`style_c_off_plate`),
/// and a `fixed` one (a surveyed, photographed or landmark wall, #1103) keeps its own and only counts as a neighbour.
pub(super) fn style_c_settle(own: &[u8], keys: &[u32], lows: &[[i32; 2]], near: &[Vec<u32>], fixed: &[bool]) -> Vec<u8> {
    let rank = |j: usize| (keys[j], lows[j]);
    let mut hue = own.to_vec();
    for _ in 0..STYLE_C_ROUNDS {
        let was = hue.clone();
        for j in 0..own.len() {
            let around = || near[j].iter().map(|&q| q as usize);
            // A same-hue neighbour that is fixed (it never moves) is a conflict whatever its rank; between two that may
            // move, the one that outranks keeps the hue.
            if fixed[j] || !around().any(|q| was[q] == was[j] && (fixed[q] || rank(q) > rank(j))) {
                continue;
            }
            let h0 = i32::from(own[j]);
            let down = (3..=16).contains(&h0) || keys[j] >> 8 & 1 == 1;
            let steps: [i32; 5] = if down { [0, -1, 1, -2, 2] } else { [0, 1, -1, 2, -2] };
            let free = steps.iter().filter(|s| s.abs() <= STYLE_C_REACH).map(|s| (h0 + s).rem_euclid(24) as u8).find(|&h| {
                !style_c_off_plate(h) && !around().any(|q| was[q] == h)
            });
            if let Some(h) = free {
                hue[j] = h;
            }
        }
    }
    hue
}

/// Style C (#1057): where buildings that touch (or stand within a metre of) one another share a hue, all but one of
/// them are nudged round the wheel (`style_c_settle`), and a trim that matches its wall's new colour goes white. Only a
/// `guessed` wall moves (the bake's guess, `style_c_wall`), taking the tone its new hue is drawn at; a surveyed,
/// photographed or landmark wall keeps its hue exactly and counts as a neighbour (#1103). Only plaster walls with a
/// hue take part; greys, white, own colours and other materials neither move nor count.
pub(super) fn style_c_nudge(buildings: &mut [Building], guessed: &[bool]) {
    let hued = |b: &Building| material(b.wall) == PLASTER && (b.wall >> 8) as u8 >= 16;
    let open: Vec<usize> = (0..buildings.len()).filter(|&i| hued(&buildings[i])).collect();
    if open.len() < 2 {
        return;
    }
    let bucket = |v: i32| v.div_euclid(STYLE_C_BUCKET);
    let mut buckets: std::collections::HashMap<(i32, i32), Vec<u32>> = std::collections::HashMap::new();
    for (j, &i) in open.iter().enumerate() {
        let b = &buildings[i];
        for bx in bucket(b.low[0] - STYLE_C_NEAR)..=bucket(b.high[0] + STYLE_C_NEAR) {
            for bz in bucket(b.low[1] - STYLE_C_NEAR)..=bucket(b.high[1] + STYLE_C_NEAR) {
                buckets.entry((bx, bz)).or_default().push(j as u32);
            }
        }
    }
    let mut pairs: Vec<(u32, u32)> = Vec::new();
    for list in buckets.values() {
        for (a, &p) in list.iter().enumerate() {
            let bp = &buildings[open[p as usize]];
            for &q in &list[a + 1..] {
                let bq = &buildings[open[q as usize]];
                let touch = bp.low[0] - STYLE_C_NEAR <= bq.high[0]
                    && bq.low[0] - STYLE_C_NEAR <= bp.high[0]
                    && bp.low[1] - STYLE_C_NEAR <= bq.high[1]
                    && bq.low[1] - STYLE_C_NEAR <= bp.high[1];
                if touch {
                    pairs.push((p.min(q), p.max(q)));
                }
            }
        }
    }
    pairs.sort_unstable();
    pairs.dedup();
    let mut near: Vec<Vec<u32>> = vec![Vec::new(); open.len()];
    for &(p, q) in &pairs {
        near[p as usize].push(q);
        near[q as usize].push(p);
    }
    let own: Vec<u8> = open.iter().map(|&i| ((buildings[i].wall >> 8) as u8 - 16) / 10).collect();
    let keys: Vec<u32> = open.iter().map(|&i| style_c_key(&buildings[i])).collect();
    let lows: Vec<[i32; 2]> = open.iter().map(|&i| buildings[i].low).collect();
    let fixed: Vec<bool> = open.iter().map(|&i| !guessed[i]).collect();
    let settled = style_c_settle(&own, &keys, &lows, &near, &fixed);
    for (j, &i) in open.iter().enumerate() {
        if settled[j] == own[j] {
            continue;
        }
        let b = &mut buildings[i];
        b.wall = kind(PLASTER, colour(settled[j], if style_c_loud(settled[j]) { 2 } else { 3 }));
        b.trim = style_c_trim(b.trim, b.wall);
    }
}

/// A trim that the boost would leave the colour of its wall (a pastel trim on a pastel wall of that hue) goes white,
/// as the bake's trim is: it is a trim by being lighter than its wall.
pub(super) fn style_c_trim(trim: Kind, wall: Kind) -> Kind {
    if trim >> 8 != 0 && trim >> 8 == wall >> 8 { kind(material(trim), WHITE) } else { trim }
}

/// What a building's photographs (bay/facade_paint.py: a colour every 30 cm of a wall it was seen on) say its walls
/// are: the colour most of their light cells agree on. Drawn cell by cell they were a mosaic (#450), each cell keeping
/// whatever stood before the wall that day (leaves, shade, a sign, a passer-by) and the dark of windows the rules did
/// not draw. Dark cells (windows, shade) are not counted; where under three in ten of the rest agree, or there are
/// too few to say, the photographs say nothing and the building keeps the colour its bake gave it. Nor do they where
/// they agree on white: most painted walls are white by that count, cream and ochre fronts among them, a wall
/// blown out by the sun as often as a white one (North Beach), and the bake's colour (appearance.py) stands.
pub(super) fn painted_colour<'a>(walls: impl Iterator<Item = &'a [u8]>) -> Option<u8> {
    // Greys from the ninth down, and each hue's deep, dark and dusty dark tones (kinds.rs `colour`).
    let dark = |v: u8| if v < 16 { v >= 9 } else { matches!((v - 16) % 10, 5 | 6 | 9) };
    let mut count = [0u32; 256];
    for cells in walls {
        for &c in cells.iter().filter(|&&c| c != 0 && !dark(c)) {
            count[c as usize] += 1;
        }
    }
    let total: u32 = count.iter().sum();
    let (best, &n) = count.iter().enumerate().max_by_key(|&(i, &n)| (n, std::cmp::Reverse(i)))?;
    (total >= 24 && n * 10 >= total * 3 && best > 2).then_some(best as u8)
}


pub(super) fn measured_foliage(tint: u8) -> bool {
    tint >= 16 && (3..=10).contains(&((tint-16)/10)) && matches!((tint-16)%10, 2 | 5 | 6 | 8 | 9)
}

/// True when a building roof's aerial tint is genuine green meadow/foliage (living green roofs).
pub(super) fn living_roof_foliage(tint: u8) -> bool {
    tint >= 16 && (5..=10).contains(&((tint - 16) / 10)) && matches!((tint - 16) % 10, 2 | 3 | 4 | 5 | 6 | 8 | 9)
}

/// A crown and the asphalt underneath share one column. Carry nearby open-road
/// reflectance under the leaves once at load time. An old pack has no survey greys.
pub(super) fn road_greys(class: &[u8], tint: &[u8], width: usize) -> Vec<u8> {
    let n = width.div_ceil(16);
    let mut bins = vec![(0u32, 0u32); n * n];
    let (mut sum, mut count) = (0u32, 0u32);
    for j in 0..width {
        let row = j * width;
        let brow = (j >> 4) * n;
        for i in 0..width {
            let k = row + i;
            let c = class[k];
            let t = tint[k];
            if c == 128 && (1..=15).contains(&t) {
                let bin = &mut bins[brow + (i >> 4)];
                bin.0 += t as u32;
                bin.1 += 1;
                sum += t as u32;
                count += 1;
            }
        }
    }
    if count == 0 { return Vec::new(); }
    let average = |s: u32, k: u32| ((s+k/2)/k) as u8;
    let mut greys = Vec::with_capacity(n*n);
    for j in 0..n {
        for i in 0..n {
            let (mut s, mut k) = bins[j*n+i];
            if k == 0 {
                for z in j.saturating_sub(1)..=(j+1).min(n-1) {
                    for x in i.saturating_sub(1)..=(i+1).min(n-1) {
                        let bin = bins[z*n+x];
                        s += bin.0;
                        k += bin.1;
                    }
                }
            }
            greys.push(if k == 0 { average(sum, count) } else { average(s,k) });
        }
    }
    greys
}

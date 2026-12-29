use super::*;
use crate::kinds::{self, BRICK, CHARGED, CONCRETE, FINE, GLASS, POLISHED, RUBBLE, STEEL, WATER};
use crate::paged::{Confirmed, Error, Key, Store, direct, surface};
use crate::scratch::{BoxRun, Meet, Run, Scratch};
use crate::tree::{self, Kind, UNIFORM, at};

fn apply(s: &mut Store, mut p: Vec<u32>) {
    p[2] = s.revision + 1;
    p[3] = s.ack;
    s.apply(&p).unwrap();
}

fn seed(s: &mut Store, key: Key, k: Kind) {
    let mut p = Vec::new();
    encode_sector(key, &[k.into()], None, true, &mut p).unwrap();
    apply(s, p);
}

fn single_brick_delta(
    key: Key,
    id: usize,
    cells: &[Kind; 64],
    attrs: Option<&[u32; 64]>,
) -> Vec<u32> {
    let mut p = vec![
        MAGIC,
        VERSION,
        0,
        0,
        1,
        key.x as u32,
        key.y as u32,
        key.z as u32,
        key.level,
        0,
        1,
    ];
    encode_brick_with_attrs(id, cells, attrs, &[0; 64], &[], &mut p).unwrap();
    p
}

#[test]
fn elv1_glass_tint_codec_roundtrips_uniform_mixed_flags_and_snapshot() {
    let mut s = Store::new(1 << 20);
    let key = Key::default();
    seed(&mut s, key, 0);

    // 1. Uniform tinted glass bricks across ci 248..=255, boundary swatches 1 & 241, and flags.
    for (idx, (ci, tint, flags)) in [
        (248u8, 1u8, 0 as Kind),
        (249, 42, POLISHED),
        (250, 120, CHARGED),
        (251, 241, RUBBLE),
        (255, 77, RUBBLE | CHARGED | POLISHED),
    ]
    .into_iter()
    .enumerate()
    {
        let k = kinds::kind(GLASS, ci) | flags;
        let attr = surface::surface(kinds::kind(GLASS, tint) | (flags & (RUBBLE | POLISHED)));
        let cells = [k; 64];
        let attrs = [attr; 64];
        let pkt = single_brick_delta(key, idx, &cells, Some(&attrs));
        apply(&mut s, pkt.clone());

        let sector = s.active[&key].sector;
        assert_eq!(sector.cell(&s.arena, idx, 0), k);
        assert_eq!(sector.cell(&s.arena, idx, 63), k);
        assert_eq!(sector.attr(&s.arena, idx, 0), attr);
        assert_eq!(sector.attr(&s.arena, idx, 63), attr);

        // Uniform tinted brick stays mode 0 (zero extra attr words) and preserves sideband.
        let rec = s.arena.read(sector.address(&s.arena, idx));
        assert_eq!(
            rec[2], 0,
            "uniform tinted glass must keep mode=0 and zero attr allocation"
        );
        assert_ne!(
            rec[5] & 0x03ff_ffff,
            0,
            "uniform tinted glass must retain window sideband"
        );
        assert_eq!(rec[3] & UNIFORM, UNIFORM);
        assert_eq!(rec[4], attr);
    }

    // 2. Mixed brick: tinted glass + concrete + legacy untinted glass 245 + air.
    let g248 = kinds::kind(GLASS, 248);
    let g252 = kinds::kind(GLASS, 252);
    let g245 = kinds::kind(GLASS, 245);
    let conc = kinds::kind(CONCRETE, 3);
    let tint_a = surface::surface(kinds::kind(GLASS, 19));
    let tint_b = surface::surface(kinds::kind(GLASS, 200));
    let mut cells = [0 as Kind; 64];
    let mut attrs = [0u32; 64];
    for bit in 0..24 {
        cells[bit] = g248;
        attrs[bit] = tint_a;
    }
    for bit in 24..36 {
        cells[bit] = g252;
        attrs[bit] = tint_b;
    }
    for bit in 36..48 {
        cells[bit] = conc;
    }
    for bit in 48..56 {
        cells[bit] = g245;
    }
    let mut mixed_pkt = single_brick_delta(key, 10, &cells, Some(&attrs));
    apply(&mut s, mixed_pkt.clone());

    let sector = s.active[&key].sector;
    for bit in 0..64 {
        assert_eq!(sector.cell(&s.arena, 10, bit), cells[bit], "cell bit {bit}");
        let want_attr = if cells[bit] == 0 {
            0
        } else if attrs[bit] != 0 {
            attrs[bit]
        } else {
            surface::surface(cells[bit])
        };
        assert_eq!(sector.attr(&s.arena, 10, bit), want_attr, "attr bit {bit}");
    }

    // Confirmed projection preserves exact logical Kinds for tinted glass.
    let mut confirmed = Confirmed::default();
    mixed_pkt[2] = 1;
    mixed_pkt[3] = 1;
    confirmed.accept(&mixed_pkt, &[0, 0]).unwrap();
    let [bx, by, bz] = brick_xyz(10);
    for (bit, &want) in cells.iter().enumerate() {
        let [lx, ly, lz] = xyz(bit);
        assert_eq!(
            confirmed.get(
                (bx * 4 + lx) as i32,
                (by * 4 + ly) as i32,
                (bz * 4 + lz) as i32
            ),
            Some(want),
            "confirmed bit {bit}"
        );
    }

    // Snapshot roundtrip preserves tinted attrs and logical Kinds byte-for-byte.
    let mut snap = Vec::new();
    sector.snapshot(&s.arena, key, &mut snap).unwrap();
    let mut s2 = Store::new(1 << 20);
    apply(&mut s2, snap.clone());
    let mut snap2 = Vec::new();
    s2.active[&key]
        .sector
        .snapshot(&s2.arena, key, &mut snap2)
        .unwrap();
    assert_eq!(snap, snap2);
    assert_eq!(s2.active[&key].sector.cell(&s2.arena, 10, 0), g248);
    assert_eq!(s2.active[&key].sector.attr(&s2.arena, 10, 0), tint_a);

    s.remove(key);
    assert_eq!(s.arena.used, 0);
}

#[test]
fn record_validation_rejects_malformed_and_disallowed_tint_alternates() {
    let mut s = Store::new(1 << 20);
    let key = Key::default();
    seed(&mut s, key, 0);
    s.flush();

    let mut reject = |pkt: Vec<u32>, label: &str| {
        let mut p = pkt;
        p[2] = s.revision + 1;
        p[3] = s.ack;
        assert_eq!(s.apply(&p), Err(Error::Invalid), "{label}");
        assert_eq!(
            (s.revision, s.ack, s.arena.used),
            (1, 0, 0),
            "{label}: mutated store"
        );
        assert!(s.publications.is_empty(), "{label}: published");
        assert!(s.flush().is_empty(), "{label}: staged uploads");
    };

    // Baseline valid single-cell tinted glass delta:
    // header[0..11], record: key[11], occ[12..14], meta[14], mip[15], side_mask[16..18], side[18].
    let g248 = kinds::kind(GLASS, 248);
    let g248_tint = surface::surface(kinds::kind(GLASS, 42));
    let mut cells = [0 as Kind; 64];
    let mut attrs = [0u32; 64];
    cells[0] = g248;
    attrs[0] = g248_tint;
    let valid_tinted = single_brick_delta(key, 0, &cells, Some(&attrs));

    // Classic malformed header/side/flag tampering remains rejected on tinted packets.
    for (label, word, xor) in [
        ("flipped TRANSLUCENT", 14, TRANSLUCENT),
        ("bad bounds", 14, 1 << 17),
        ("missing SIDE", 11, SIDE),
        ("side bit outside occ", 16, 2),
        ("side ci mismatch", 18, 1),
        ("EIGHT without SUB", 18, EIGHT),
        ("FINE bit set on meta k", 14, FINE as u32),
        ("cleared translucent bit on tinted mip", 15, 1 << 31),
        ("rubble mismatch on tinted mip", 15, 1 << 30),
    ] {
        let mut bad = valid_tinted.clone();
        bad[word] ^= xor;
        reject(bad, label);
    }

    // Disallowed mip swatches on glass 248: 0, arbitrary RGB565, 242, 249, and wrong material.
    let swatch0_rgb = surface::surface(kinds::kind(GLASS, 0)) & 65535;
    let arbitrary_rgb = (0..=65535u32)
        .find(|&rgb| {
            let a = (g248_tint & 0xffff_0000) | rgb;
            surface::kind(a) >> 8 == 0 && rgb != swatch0_rgb
        })
        .unwrap();
    let arbitrary_glass = (g248_tint & 0xffff_0000) | arbitrary_rgb;
    assert_eq!(surface::kind(arbitrary_glass) >> 8, 0);
    for (label, bad_mip) in [
        (
            "swatch 0 on tinted glass",
            surface::surface(kinds::kind(GLASS, 0)),
        ),
        ("arbitrary RGB565 on tinted glass", arbitrary_glass),
        (
            "swatch 242 on glass 248",
            surface::surface(kinds::kind(GLASS, 242)),
        ),
        (
            "mismatched window swatch 249 on glass 248",
            surface::surface(kinds::kind(GLASS, 249)),
        ),
        (
            "wrong material STEEL on glass 248",
            surface::surface(kinds::kind(STEEL, 42)),
        ),
        (
            "wrong material WATER on glass 248",
            surface::surface(kinds::kind(WATER, 42)),
        ),
    ] {
        let mut bad = valid_tinted.clone();
        bad[15] = bad_mip;
        reject(bad, label);
    }

    // Legacy window glass (ci 242..=247) must NOT accept alternate tint palette 1..=241.
    for legacy_ci in [242u8, 247u8] {
        let legacy_k = kinds::kind(GLASS, legacy_ci);
        let mut legacy_cells = [0 as Kind; 64];
        legacy_cells[0] = legacy_k;
        let mut bad = single_brick_delta(key, 0, &legacy_cells, None);
        bad[15] = g248_tint;
        reject(bad, "legacy window glass must reject alternate tint");
    }

    // Non-glass kinds with ci >= 248 must NEVER get alternate mip relaxation.
    for mat in [CONCRETE, BRICK, STEEL] {
        let mut non_glass = [0 as Kind; 64];
        non_glass[0] = kinds::kind(mat, 248) | CHARGED; // has sideband via CHARGED
        let mut bad = single_brick_delta(key, 0, &non_glass, None);
        bad[15] = surface::surface(kinds::kind(mat, 42));
        reject(bad, "non-glass kind must reject alternate mip");
    }

    // Mixed brick: non-mip lane with legacy glass ci 245 + tint 42 must be rejected per-lane.
    {
        let mut mix_cells = [0 as Kind; 64];
        let mut mix_attrs = [0u32; 64];
        mix_cells[0] = kinds::kind(CONCRETE, 1);
        mix_cells[1] = kinds::kind(CONCRETE, 1);
        mix_cells[2] = kinds::kind(GLASS, 245);
        mix_attrs[2] = g248_tint;
        let bad = single_brick_delta(key, 0, &mix_cells, Some(&mix_attrs));
        reject(
            bad,
            "mixed brick non-mip legacy glass 245 lane must reject tint",
        );
    }

    // Representative cell AND attr must match in the SAME lane (reject split-lane forgery).
    {
        let mut split_cells = [0 as Kind; 64];
        let mut split_attrs = [0u32; 64];
        let tint_10 = surface::surface(kinds::kind(GLASS, 10));
        let tint_42 = surface::surface(kinds::kind(GLASS, 42));
        split_cells[0] = kinds::kind(GLASS, 248);
        split_attrs[0] = tint_10;
        split_cells[1] = kinds::kind(GLASS, 249);
        split_attrs[1] = tint_42;
        // Encoded brick has meta k = GLASS 248, mip = tint_10 (from lane 0).
        // Tamper mip to tint_42 (present only in lane 1, whose cell is GLASS 249 != 248).
        let mut bad = single_brick_delta(key, 0, &split_cells, Some(&split_attrs));
        bad[15] = tint_42;
        reject(bad, "split-lane cell/attr representative must be rejected");

        // Also reject tampering mip to untinted GLASS 248 when lane 0 carries tint_10.
        let mut bad_untinted = single_brick_delta(key, 0, &split_cells, Some(&split_attrs));
        bad_untinted[15] = surface::surface(kinds::kind(GLASS, 248));
        reject(
            bad_untinted,
            "untinted mip absent from matching lane must be rejected",
        );
    }

    // Finally confirm the untampered tinted packet still applies cleanly.
    apply(&mut s, valid_tinted);
    assert_eq!(s.active[&key].sector.cell(&s.arena, 0, 0), g248);
    assert_eq!(s.active[&key].sector.attr(&s.arena, 0, 0), g248_tint);
}

#[test]
fn direct_encode_preserves_glass_tints_across_shortcuts_fine_and_overwrites() {
    let key = Key {
        x: 1,
        y: 2,
        z: 3,
        level: 0,
    };
    let g248 = kinds::kind(GLASS, 248);
    let g249 = kinds::kind(GLASS, 249);
    let g247 = kinds::kind(GLASS, 247);
    let tint_63 = surface::surface(kinds::kind(GLASS, 63));
    let tint_91 = surface::surface(kinds::kind(GLASS, 91));

    // 1. Uniform whole-sector GLASS 248 with one tinted cell must bypass solid/RUN/mono shortcuts.
    let mut s = Scratch::new();
    s.start(key.x, key.y, key.z, 0);
    s.cells.fill(g248);
    let spot = at(5, 6, 7);
    s.set_glass_tint(spot, 63);
    let mut pkt = Vec::new();
    direct::encode(key, &s.cells, Some(&s), &mut pkt).unwrap();
    assert!(
        pkt.len() > 11,
        "tinted uniform sector must not collapse to 1-word solid"
    );

    let mut store = Store::new(2 << 20);
    apply(&mut store, pkt.clone());
    let sec = store.active[&key].sector;
    let spot_bid = brick_id([5 / 4, 6 / 4, 7 / 4]);
    let spot_lane = lane([5, 6, 7]);
    assert_eq!(sec.cell(&store.arena, spot_bid, spot_lane), g248);
    assert_eq!(sec.attr(&store.arena, spot_bid, spot_lane), tint_63);
    // Untinted neighbor in the same brick keeps canonical untinted surface.
    let nbr_lane = lane([4, 6, 7]);
    assert_eq!(sec.cell(&store.arena, spot_bid, nbr_lane), g248);
    assert_eq!(
        sec.attr(&store.arena, spot_bid, nbr_lane),
        surface::surface(g248)
    );

    // 2. Mixed FINE brick: preserves non-FINE tinted glass and the tint of glass cut in quarter cells, but none on a finely cut wall.
    s.start(key.x, key.y, key.z, 0);
    s.finer = true;
    let i_fine_wall = at(0, 0, 0);
    let i_tinted = at(1, 0, 0);
    let i_fine_glass = at(2, 0, 0);
    let mut block_wall = [0 as Kind; 512];
    block_wall[0..64].fill(kinds::kind(CONCRETE, 2));
    let mut block_glass = [0 as Kind; 512];
    block_glass[0..128].fill(g249);
    s.cells[i_fine_wall] = kinds::kind(CONCRETE, 2) | FINE;
    s.fine_of.insert(i_fine_wall as u32, 0);
    s.fine.push(block_wall);
    s.cells[i_tinted] = g249;
    s.set_glass_tint(i_tinted, 91);
    s.cells[i_fine_glass] = g249 | FINE;
    s.fine_of.insert(i_fine_glass as u32, 1);
    s.fine.push(block_glass);
    s.set_glass_tint(i_fine_glass, 91);
    s.set_glass_tint(i_fine_wall, 91); // must be ignored: the cell is a wall

    direct::encode(key, &s.cells, Some(&s), &mut pkt).unwrap();
    apply(&mut store, pkt);
    let sec = store.active[&key].sector;
    assert_eq!(
        sec.cell(&store.arena, 0, lane([0, 0, 0])),
        kinds::kind(CONCRETE, 2) | FINE
    );
    assert!(sec.fine(&store.arena, 0, lane([0, 0, 0])).is_some());
    assert_eq!(sec.cell(&store.arena, 0, lane([1, 0, 0])), g249);
    assert_eq!(sec.attr(&store.arena, 0, lane([1, 0, 0])), tint_91);
    // (Its side word points at its quarter cells, which have the light codes: the cell itself is glass of that tint.)
    assert_eq!(sec.cell(&store.arena, 0, lane([2, 0, 0])), kinds::kind(GLASS, 91) | FINE);
    assert_eq!(
        sec.attr(&store.arena, 0, lane([2, 0, 0])),
        tint_91
    );
    assert_eq!(
        sec.attr(&store.arena, 0, lane([0, 0, 0])),
        surface::surface(kinds::kind(CONCRETE, 2))
    );

    // 3. Stale direct overwrites to non-glass / legacy glass < 248 are skipped cleanly;
    //    Scratch edit overwrites clear tint even for GLASS >= 248.
    s.start(key.x, key.y, key.z, 0);
    let p_conc = at(0, 0, 0);
    let p_leg = at(1, 0, 0);
    let p_over = at(2, 0, 0);
    s.cells[p_conc] = kinds::kind(CONCRETE, 1);
    s.set_glass_tint(p_conc, 63);
    s.cells[p_leg] = g247;
    s.set_glass_tint(p_leg, 63);
    s.cells[p_over] = g248;
    s.set_glass_tint(p_over, 63);
    s.runs(&[Run {
        x0: s.low[0] + 2,
        x1: s.low[0] + 3,
        y: s.low[1],
        z: s.low[2],
        kind: g249,
    }]);
    let mut got_pkt = Vec::new();
    direct::encode(key, &s.cells, Some(&s), &mut got_pkt).unwrap();
    let mut stock_pkt = Vec::new();
    direct::encode(key, &s.cells, None, &mut stock_pkt).unwrap();
    assert_eq!(
        got_pkt, stock_pkt,
        "skipped/overwritten tints must match untinted BMD2 bytes"
    );

    // 4. Stock Scratch (legacy glass 242..=247 + untinted 248) allocates zero tint memory and matches tree handoff.
    let mut stock = Scratch::new();
    stock.start(key.x, key.y, key.z, 0);
    stock.fill(
        [stock.low[0], stock.low[1], stock.low[2]],
        [stock.low[0] + 4, stock.low[1] + 4, stock.low[2] + 4],
        g247,
        Meet::Touch,
    );
    stock.boxes(&[BoxRun {
        x0: stock.low[0] + 4,
        x1: stock.low[0] + 8,
        y0: stock.low[1],
        y1: stock.low[1] + 4,
        z0: stock.low[2],
        z1: stock.low[2] + 4,
        kind: g248,
    }]);
    assert_eq!(stock.glass_tint_capacity(), 0);
    assert!(!stock.has_glass_tints());
    let mut a = Vec::new();
    let mut b = Vec::new();
    direct::encode(key, &stock.cells, Some(&stock), &mut a).unwrap();
    let mut tree_words = Vec::new();
    tree::encode(&stock.cells, &mut tree_words);
    encode_sector(key, &tree_words, None, true, &mut b).unwrap();
    assert_eq!(a, b, "stock glass must emit byte-identical BMD2");
}

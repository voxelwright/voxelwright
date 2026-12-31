use super::*;
use crate::bodies::contacts::{records, steps};
use crate::kinds::{OWN, STEEL, kind};

const Y: i32 = 2600;

// A 6 x 6 x 7 mixed blast lump. Each row is a y layer, z runs down the layer.
// The sample is in local cells, translated away from the original world site.
fn mixed_fragment() -> (Bodies, Body) {
    let mut world = Bodies::new();
    let mut cells = Vec::new();
    for (y, layer) in [
        ["...pw.", "...pw.", "...pw.", "...pw.", "bb....", "......", "......"],
        ["...pw.", "...pw.", "...pw.", "...pw.", "......", "......", "......"],
        ["......", "......", "....ww", "....ww", "..bpw.", "...pw.", "....w."],
        ["......", "......", "....ww", "....ww", "...p..", "...p..", "......"],
        ["......", "......", "......", "......", "...p..", "...p..", "....w."],
        ["......", "......", "......", "......", "...p..", "...p..", "......"],
    ]
    .iter()
    .enumerate()
    {
        for (z, row) in layer.iter().enumerate() {
            for (x, m) in row.bytes().enumerate() {
                let mat = match m {
                    b'w' => WOOD,
                    b'p' => PLASTER,
                    b'b' => BRICK,
                    _ => continue,
                };
                cells.push(([x as i32 - 2, Y + 15 + y as i32, z as i32 + 1], kind(mat, OWN)));
            }
        }
    }
    let mut lumps = Map::default();
    lumps.insert([0; 3], cells);
    assert_eq!(world.lumps_from_map(lumps, vec![], [4, Y + 6, 3], 12, usize::MAX), 1);
    let mut b = world.take_out(0, false);
    assert!(b.thrown && b.lump && !b.passing);
    assert_eq!((b.count, b.stuff), (39, WOOD));
    // Restore the measured GONE orientation and a local position consistent with its
    // rounded world coordinates. The last 0.013 cell in z resolves boundary samples.
    b.pos = world.origin.heard([3.125, Y as f32 + 1.739975, 4.513]);
    b.rot = [0.13059705, -0.08680021, -0.6111954, 0.7757902];
    assert!(!squared(b.rot).1);
    let mut rows: Vec<_> = (-8..17).map(|z| Run { x0: -8, x1: 16, y: Y - 3, z, kind: kind(CONCRETE, OWN) }).collect();
    // Static neighbors of the stamp, including the side of a steel post.
    for [x, y, z] in [
        [2, -1, 0], [2, -1, 1], [2, -1, 2], [3, -1, 2], [3, -1, 3], [3, -1, 4], [3, -1, 5], [2, -1, 6],
        [1, 0, 0], [1, 0, 2], [1, 0, 3], [2, 0, 3], [2, 0, 4], [2, 0, 5],
        [1, 1, 1], [1, 1, 2], [2, 1, 2], [1, 1, 3], [2, 1, 5], [0, 4, 6],
        [0, -1, 4], [0, -1, 5], [0, 0, 5], [0, 1, 5],
    ] {
        let mat = match [x, y, z] {
            [0, 4, 6] => STEEL,
            [2, 0, 4] => PLASTER,
            _ => WOOD,
        };
        rows.push(Run { x0: x, x1: x + 1, y: Y + y, z, kind: kind(mat, OWN) });
    }
    world.ground.push(Edit::Runs(rows), false, None);
    world.out.clear();
    (world, b)
}

#[test]
fn disconnected_bits_of_a_resting_blast_lump_come_down() {
    let (mut world, b) = mixed_fragment();
    let gone = world.origin.placed(&b);
    let Edit::Runs(neighbors) = world.ground.edits.last().unwrap() else { unreachable!() };
    let neighbors = neighbors.clone();
    world.rest(b);
    let out = &world.out;
    assert_eq!(records(out, GONE), [gone.to_vec()]);
    assert!(records(out, DUST).is_empty() && world.list.is_empty());
    let mut laid = Map::default();
    for edit in records(out, EDIT) {
        for r in edit[6..].as_chunks::<5>().0 {
            for x in r[0] as i32..r[1] as i32 {
                let c = [x, r[2] as i32 - Y, r[3] as i32];
                assert!(laid.insert(c, r[4] as Kind).is_none(), "double stamp at {c:?}");
            }
        }
    }
    eprintln!("deposits {laid:?}");
    let count = |m| laid.values().filter(|&&k| material(k) == m).count();
    assert_eq!([count(WOOD), count(PLASTER), count(BRICK)], [16, 12, 4]);
    // The original 32-cell stamp had three seated components (21, 2 and 1).
    for (m, positions) in [
        (WOOD, &[
            [2, 0, 0], [2, 0, 1], [3, 0, 1], [2, 0, 2], [3, 0, 2], [3, 0, 3], [4, 0, 3],
            [3, 0, 4], [4, 0, 4], [3, 0, 5], [2, 0, 6], [3, 0, 6], [2, 0, 7], [4, 1, 3], [4, 1, 4],
        ][..]),
        (PLASTER, &[[2, 1, 1], [3, 1, 1], [3, 1, 2], [2, 1, 3], [2, 1, 4], [3, 1, 5], [2, 1, 6], [3, 1, 6]][..]),
        (BRICK, &[[2, 2, 5]][..]),
    ] {
        for p in positions {
            assert_eq!(laid.get(p), Some(&kind(m, OWN)), "supported sibling at {p:?}");
        }
    }
    for row in neighbors {
        for x in row.x0..row.x1 {
            assert_eq!(world.ground.kind(x, row.y, row.z), row.kind);
        }
    }
    // The remaining wood and plaster have no face neighbors. The three bricks
    // touch only a vertical steel face. None of the eight has a foot.
    for [x, y, z] in [[4, 1, 8], [4, 2, 6], [5, 2, 6], [4, 2, 7], [5, 2, 7], [0, 3, 4], [0, 4, 4], [0, 4, 5]] {
        assert!(!world.ground.stops(x, Y + y, z), "unsupported cell at {x},{y},{z}");
    }
    let mut fallen = 0;
    for (&[x, y, z], &k) in &laid {
        if rubble(k) {
            fallen += 1;
            assert!(world.ground.stops(x, Y + y - 1, z));
        }
    }
    assert_eq!(fallen, 8);
}

#[test]
fn a_thrown_lump_does_not_freeze_a_splinter_above_itself() {
    let mut world = Bodies::new();
    let floor = (-8..12).map(|z| Run { x0: -8, x1: 12, y: Y - 1, z, kind: kind(CONCRETE, OWN) }).collect();
    world.ground.push(Edit::Runs(floor), false, None);
    let mut cells: Vec<_> = (0..4).flat_map(|x| (0..4).map(move |z| ([x, Y + 3, z], kind(WOOD, OWN)))).collect();
    cells.push(([1, Y + 5, 1], kind(WOOD, OWN)));
    let mut lumps = Map::default();
    lumps.insert([0; 3], cells);
    assert_eq!(world.lumps_from_map(lumps, vec![], [2, Y + 7, 2], 1, usize::MAX), 1);
    assert!(world.list[0].thrown && world.list[0].vel[1] < 0.0);
    let out = steps(&mut world, 240);
    assert_eq!(records(&out, GONE).len(), 1);
    assert!(world.list.is_empty());
    let mut count = 0;
    for edit in records(&out, EDIT) {
        for r in edit[6..].as_chunks::<5>().0 {
            assert_eq!(material(r[4] as Kind), WOOD);
            for x in r[0] as i32..r[1] as i32 {
                assert!(world.ground.stops(x, r[2] as i32 - 1, r[3] as i32));
                count += 1;
            }
        }
    }
    assert_eq!(count, 17);
}

#[test]
fn fire_follows_both_halves_of_the_stamp() {
    let (mut world, b) = mixed_fragment();
    // One cell in the supported wood and one on the detached splinter.
    for c in [[4, 0, 1], [4, 4, 6]] {
        assert!(world.fire.ignite_body(b.id, c, kind(WOOD, OWN)));
    }
    let id = b.id;
    world.rest(b);
    assert!(world.fire.body_fire(id).is_none());
    assert_eq!(world.fire.settled.len(), 2);
    let mut on_rubble = 0;
    for &[x, y, z] in &world.fire.settled {
        let k = world.ground.kind(x, y, z);
        assert_eq!(material(k), WOOD);
        if rubble(k) {
            on_rubble += 1;
        }
    }
    assert_eq!(on_rubble, 1);
}

#[test]
fn a_square_blast_fragment_bridges_two_posts_beside_a_wall() {
    let mut world = Bodies::new();
    let cells = (0..6).map(|x| ([x, Y, 0], kind(WOOD, OWN))).collect();
    let mut lumps = Map::default();
    lumps.insert([0; 3], cells);
    assert_eq!(world.lumps_from_map(lumps, vec![], [3, Y + 4, 0], 2, usize::MAX), 1);
    let wall = kind(STEEL, OWN);
    let supports = vec![
        Run { x0: 0, x1: 1, y: Y - 1, z: 0, kind: wall },
        Run { x0: 5, x1: 6, y: Y - 1, z: 0, kind: wall },
        Run { x0: 0, x1: 6, y: Y, z: 1, kind: wall },
    ];
    world.ground.push(Edit::Runs(supports), false, None);
    let b = world.take_out(0, false);
    world.rest(b);
    for x in 0..6 {
        assert_eq!(world.ground.kind(x, Y, 0), kind(WOOD, OWN));
        assert_eq!(world.ground.kind(x, Y, 1), wall);
    }
    assert!(world.spilt.is_empty());
}

#[test]
fn a_detached_splinter_cannot_settle_inside_a_moving_body() {
    let (mut world, b) = mixed_fragment();
    let id = world.spawn(vec![kind(STEEL, OWN); 4], [2, 1, 2], [4, Y - 2, 8], false);
    assert!(world.kick(id, [1.0, 0.0, 0.0]));
    world.out.clear();
    world.rest(b);
    let mut count = 0;
    for edit in records(&world.out, EDIT) {
        for r in edit[6..].as_chunks::<5>().0 {
            count += r[1] as i32 - r[0] as i32;
        }
    }
    assert_eq!(count, 32);
    for x in 4..6 {
        for z in 8..10 {
            for y in Y - 2..Y + 2 {
                assert_eq!(world.ground.kind(x, y, z), 0);
            }
        }
    }
}

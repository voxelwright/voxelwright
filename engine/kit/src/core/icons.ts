// @ts-nocheck
// Icons are small reliefs: a few voxels standing one voxel proud of the face that carries them.
export const ICONS = {
  chevron: ['#.....#', '.#...#.', '..#.#..', '...#...'],
  plus: ['..#..', '..#..', '#####', '..#..', '..#..'],
  check: ['......#', '.....##', '#...##.', '##.##..', '.###...', '..#....'],
  cross: ['#...#', '.#.#.', '..#..', '.#.#.', '#...#'],
  drop: ['..#..', '.###.', '.###.', '#####', '#####', '#####', '.###.'],
  seed: ['.##..', '####.', '#####', '.####', '..##.'],
  // Eight teeth round a hub with a hole: settings (#506).
  gear: ['....###....', '.##.###.##.', '.#########.', '..##...##..', '###.....###', '###.....###', '###.....###', '..##...##..', '.#########.', '.##.###.##.', '....###....'],
};

/** Put an icon on a part. x, y is its top-left corner; z the layer it stands on. Returns [w, h]. */
export function icon(part, name: string | number, x: number, y: number, z, mat) {
  const g = ICONS[name];
  if (!g) return [0, 0];
  for (let j = 0; j < g.length; j++) for (let i = 0; i < g[j].length; i++) if (g[j][i] === '#') part.plot(x + i, y + j, z, mat);
  return [g[0].length, g.length];
}

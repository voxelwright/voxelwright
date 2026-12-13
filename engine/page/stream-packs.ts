// Shared by the release writer and the page. Grid coordinates are signed tile indices.
export const streamGroups = { far0: 4, far1: 2, bay0: 2 } as const
export function streamPackName(kind: keyof typeof streamGroups, x: number, z: number, side: number): string {
  return `${kind}-${Math.floor(x / side)}_${Math.floor(z / side)}.pack`
}

// Which kept cars may drive or park on the street, and whether a record ships its own detailed exterior (#1679).
// One owner for both rules: models-render.ts reads them at runtime and kits/test/street-car-detail.mjs against the pin.

/** Whether a library entry is spawned by street traffic: ordinary cars and robotaxi services. */
export const isStreetSpawned = (c: { readonly id: string; readonly kind: string }): boolean =>
  c.kind === 'car' || c.kind === 'robotaxi'

/** Whether a car record carries its own detailed exterior: a 5-tier sculpted VLOD1 package, the only thing that draws a car.
 * The HMS1 street meshes, HSK1 packs and LOD2 polygon fleet were retired (#2239), so a record with only those stays out of traffic. */
export const ownsDetailedExterior = (record: { readonly sculpted?: { readonly base?: unknown } | null }): boolean =>
  Boolean(record.sculpted?.base)

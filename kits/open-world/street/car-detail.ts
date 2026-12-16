// Which kept cars may drive or park on the street, and whether a record ships its own detailed exterior (#1679).
// One owner for both rules: models-render.ts reads them at runtime and kits/test/street-car-detail.mjs against the pin.

/** Whether a library entry is spawned by street traffic: ordinary cars and robotaxi services. */
export const isStreetSpawned = (c: { readonly id: string; readonly kind: string }): boolean =>
  c.kind === 'car' || c.kind === 'robotaxi'

/** Whether a car record carries its own detailed exterior (an HMS1 street mesh or an HSK1 pack). Without one the
 * car can only ever draw the shared fleet fallback, at any distance and in every graphics tier. */
export const ownsDetailedExterior = (record: { readonly heroMesh?: unknown; readonly husk?: { readonly desktop?: unknown } | null }): boolean =>
  Boolean(record.heroMesh || record.husk?.desktop)

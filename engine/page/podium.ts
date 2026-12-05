// The hosted Car Podium (studio.voxelwright.world, podium/build.mjs): the engine's own page on the workbench stage,
// with one baked car beside it and the visitor's controls (podium-ui.ts) in place of the workshop's Studio.
//
// This module runs before page/main.ts. It reads the build's record (`<script type="application/json" id="podium">`)
// and names the workbench's modules by literal imports, so the podium's bundle reaches them; the realm's build
// (sf/build.mjs) never starts here, so they stay out of voxelwright.world. main.ts asks `globalThis.vwPodium` for
// them, loads `asset`, and calls `ready` once the workbench exists.
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import type { AssetWorkbench } from './workbench.ts'

/** What podium/build.mjs writes into the page: which build this is and where its car is. */
export interface PodiumRecord {
  /** The commit this page's engine was built from (40 hex). */
  commit: string
  /** The branch it was published from. */
  branch: string
  /** The commit's subject line. */
  subject: string
  /** When the commit was made (ISO 8601). */
  date: string
  /** The car's baked JSON, relative to the page. */
  car: string
  /** The car's name (Richter K3). */
  carName: string
  /** The index of published builds (deploy/studio.mjs), absolute on the studio host; absent on a lone local build. */
  index?: string
}

export interface PodiumHost {
  workbench(): Promise<typeof import('./workbench.ts')>
  vehicle(): Promise<typeof import('./workbench-vehicle.ts')>
  /** The car main.ts loads first. */
  asset: string
  ready(workbench: AssetWorkbench): void
}

const recordText = document.getElementById('podium')?.textContent
if (!recordText) throw new Error('podium: the page has no #podium record (build it with podium/build.mjs)')
const record = JSON.parse(recordText) as PodiumRecord

const host: PodiumHost = {
  workbench: () => import('./workbench.ts'),
  vehicle: () => import('./workbench-vehicle.ts'),
  asset: new URL(record.car, location.href).pathname,
  ready(workbench) {
    void import('./podium-ui.ts')
      .then((ui) => ui.mountPodium(workbench, record))
      .catch((e: unknown) => console.warn(`podium: ${e instanceof Error ? e.message : String(e)}`))
  },
}
;(globalThis as unknown as { vwPodium: PodiumHost }).vwPodium = host

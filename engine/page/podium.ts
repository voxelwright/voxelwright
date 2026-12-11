// The hosted Car Podium (studio.voxelwright.world, podium/build.mjs): the engine's own page on the workbench stage,
// with the selected car bakes beside it and the visitor's controls (podium-ui.ts) in place of the workshop's Studio.
//
// This module runs before page/main.ts. It reads the build's record (`<script type="application/json" id="podium">`)
// and names the workbench's modules by literal imports, so the podium's bundle reaches them; the realm's build
// (sf/build.mjs) never starts here, so they stay out of voxelwright.world. main.ts asks `globalThis.vwPodium` for
// them, loads `asset`, and calls `ready` once the workbench exists.
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import type { RealmPage } from './realm-ui.ts'
import { brandForBake, setBrandMark } from './brands.ts'

import { podiumCamera, type PodiumCamera } from './podium-camera.ts'
import type { AssetWorkbench } from './workbench.ts'

export type PodiumGraphics = Required<NonNullable<RealmPage['graphics']>>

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
  /** Models included in this build, in display order. Older records have only car and carName. */
  cars?: { car: string; carName: string; unavailable?: boolean }[]
}

export interface PodiumHost {
  loadingCar(): void
  pictured(): void
  failed(error: unknown): void
  attachCamera(...args: Parameters<typeof podiumCamera>): void
  workbench(): Promise<typeof import('./workbench.ts')>
  vehicle(): Promise<typeof import('./workbench-vehicle.ts')>
  /** The car main.ts loads first. */
  asset: string
  ready(workbench: AssetWorkbench, graphics: PodiumGraphics): Promise<void>
}

const recordText = document.getElementById('podium')?.textContent
if (!recordText) throw new Error('podium: the page has no #podium record (build it with podium/build.mjs)')
const record = JSON.parse(recordText) as PodiumRecord

const requested = new URLSearchParams(location.search).get('model')
const selected = record.cars?.find((model) => model.car === requested)
if (selected) {
  record.car = selected.car
  record.carName = selected.carName
  document.title = `Car Podium · ${selected.carName}`
}

const loader = document.querySelector<HTMLElement>('#podium-load')!
const message = loader.querySelector('p')!
const brandBadge = loader.querySelector('img')
if (brandBadge) setBrandMark(brandBadge, brandForBake(record.car, record.carName)?.badgeUrl)
let camera: PodiumCamera
const host: PodiumHost = {
  loadingCar() { message.textContent = `Loading ${record.carName}…` },
  pictured() {
    if (loader.classList.contains('failed')) return
    loader.classList.add('done')
    setTimeout(() => { if (loader.classList.contains('done')) loader.remove() }, 350)
  },
  failed(error) {
    loader.className = 'failed'
    document.body.append(loader)
    message.textContent = /webgpu/i.test(String(error)) ? 'Open the podium in a browser with WebGPU.' : 'The podium could not finish drawing the car.'
    loader.querySelector('a')!.hidden = false
  },
  attachCamera(...args) { camera = podiumCamera(...args) },
  workbench: () => import('./workbench.ts'),
  vehicle: () => import('./workbench-vehicle.ts'),
  asset: new URL(record.car, location.href).pathname,
  async ready(workbench, graphics) {
    const ui = await import('./podium-ui.ts')
    const path = (car: string) => new URL(car, location.href).pathname
    const cars = record.cars ?? []
    if (cars.length > 1) message.textContent = 'Preparing the showroom…'
    const choose = cars.length > 1 ? await workbench.preloadShowroom(cars.map(item => path(item.car)), (url, error) => {
      const item = cars.find(item => path(item.car) === url)
      if (item) item.unavailable = true
      console.warn(`Podium could not prepare ${url}`, error)
    }) : undefined
    ui.mountPodium(workbench, record, graphics, camera, car => choose?.(path(car)))
  },
}
;(globalThis as unknown as { vwPodium: PodiumHost }).vwPodium = host

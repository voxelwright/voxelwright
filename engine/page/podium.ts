// The hosted Car Podium (studio.voxelwright.world, podium/build.mjs): the engine's own page on the workbench stage,
// with the selected car bakes beside it and the visitor's controls (podium-ui.ts) in place of the workshop's Studio.
//
// This module runs before page/main.ts. It reads the build's record (`<script type="application/json" id="podium">`)
// and names the workbench's modules by literal imports, so the podium's bundle reaches them; the realm's build
// (sf/build.mjs) never starts here, so they stay out of voxelwright.world. main.ts asks `globalThis.vwPodium` for
// them, loads `asset`, and calls `ready` once the workbench exists.
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import type { RealmPage } from './realm-ui.ts'
import { DEVICE } from './bay.ts'
import { brandForBake, setBrandMark } from './brands.ts'
import { podiumCamera, type PodiumCamera } from './podium-camera.ts'
import type { AssetWorkbench } from './workbench.ts'

export type PodiumGraphics = Required<NonNullable<RealmPage['graphics']>>

/** A 5-tier sculpted vehicle's sidecars (`_base.vlod` + `_hi.glb` + optional understructure), relative to the page. */
export interface PodiumSculptedCar {
  format: 'vlod1'
  base: string
  baseSha256: string
  hi: string
  hiSha256: string
  understructure?: string
  understructureSha256?: string
  fit?: number
}

/** What podium/build.mjs writes into the page: which build this is and where its car is. */
export interface PodiumCar {
  /** The car's JSON, relative to the page. */
  car: string
  carName: string
  /** A full mesh car's HSK1 packs (husk-pack.mjs), relative to the page. Cars without one draw the mesh their JSON names. */
  pack?: string
  phonePack?: string
  /** A 5-tier sculpted VLOD1 car's base + L0 sidecars, relative to the page (#2161). */
  sculpted?: PodiumSculptedCar
  /** Set when this visit failed to load it. */
  unavailable?: boolean
}

export interface PodiumRecord extends PodiumCar {
  /** The commit this page's engine was built from (40 hex). */
  commit: string
  /** The branch it was published from. */
  branch: string
  /** The commit's subject line. */
  subject: string
  /** When the commit was made (ISO 8601). */
  date: string
  /** Models included in this build, in display order. Older records have only car and carName. */
  cars?: PodiumCar[]
}

export interface PodiumHost {
  loadingCar(): void
  pictured(): void
  failed(error: unknown): void
  attachCamera(...args: Parameters<typeof podiumCamera>): void
  workbench(): Promise<typeof import('./workbench.ts')>
  vehicle(): Promise<typeof import('./workbench-vehicle.ts')>
  husk(): Promise<typeof import('./husk-view.ts')>
  /** Where the named full mesh car's pack is, for this device. */
  packUrl(name: string): string
  /** The first car's pack name, when it is a full mesh car. */
  pack: string | undefined
  /** Where the named sculpted car's VLOD1 + L0 GLB sidecars live, resolved against the page URL. */
  sculptedOf(name: string): PodiumSculptedCar | undefined
  /** The first car's sculpted sidecars, when it is a 5-tier sculpted vehicle. */
  sculpted: PodiumSculptedCar | undefined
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
  // The record starts as the first car, whose pack/sculpted sidecars are not the chosen one's.
  Object.assign(record, { pack: undefined, phonePack: undefined, sculpted: undefined }, selected)
  document.title = `Car Podium · ${selected.carName}`
}

const loader = document.querySelector<HTMLElement>('#podium-load')!
const message = loader.querySelector('p')!
const brandBadge = loader.querySelector('img')
if (brandBadge) setBrandMark(brandBadge, brandForBake(record.car, record.carName)?.badgeUrl)
let camera: PodiumCamera
const path = (url: string) => new URL(url, location.href).pathname
const resolveSculpted = (sc: PodiumSculptedCar | undefined): PodiumSculptedCar | undefined => (
  sc ? {
    ...sc,
    base: path(sc.base),
    hi: path(sc.hi),
    ...(sc.understructure ? { understructure: path(sc.understructure) } : {}),
  } : undefined
)
const idOf = (item: PodiumCar) => decodeURIComponent(item.car.split('/').pop()!).replace(/\.json$/, '')
const cars: readonly PodiumCar[] = record.cars ?? [record]

/**
 * Puts one car on the stage at a time. A full mesh or sculpted car is ~25 MB, so each loads when it is picked, and the
 * car on the stage stays until the next one can be drawn. Picks made meanwhile wait, and only the last of them is loaded.
 */
function showroom(workbench: AssetWorkbench) {
  let shown = cars.find((item) => item.car === record.car)!, latest = 0
  let turn: Promise<unknown> = Promise.resolve()
  const put = async (item: PodiumCar) => {
    const url = path(item.car)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`car fetch failed (${response.status}): ${url}`)
    const data: unknown = await response.json()
    const id = idOf(item)
    const sc = resolveSculpted(item.sculpted)
    if (sc && !workbench.setSculptedDisplay && !item.pack) {
      throw new Error(`Sculpted 5-tier car display for ${id} is not wired on this podium build yet (#2163)`)
    }
    if (sc && workbench.setSculptedDisplay) {
      await workbench.setHuskDisplay?.(false)
      await workbench.setSculptedDisplay(true, { name: id, ...sc })
      await workbench.action('setPaint', { reset: true })
    } else if (item.pack) {
      await workbench.setSculptedDisplay?.(false)
      await workbench.setHuskDisplay!(true, id)
      // Through the action, which also forgets the paint and finish the last car was given.
      await workbench.action('setPaint', { reset: true })
    }
    await workbench.load({ url, data, type: 'vehicle', id, provenanceUrl: '' })
    // The body it stands on has just been placed, so the mesh is put over it again.
    if (sc && workbench.setSculptedDisplay) {
      await workbench.setHuskDisplay?.(false)
      await workbench.setSculptedDisplay(true, { name: id, ...sc })
    } else {
      await workbench.setSculptedDisplay?.(false)
      await workbench.setHuskDisplay!(!!item.pack)
    }
  }
  /** Resolves to the car on the stage (the previous one when `car` failed), or null when a later pick takes its place. */
  return (car: string): Promise<string | null> => {
    const ticket = ++latest
    const result = turn.then(async () => {
      if (ticket !== latest) return null
      const item = cars.find((c) => c.car === car)
      if (item && item !== shown) {
        try {
          await put(item)
          shown = item
        } catch (error) {
          console.warn(`Podium could not load ${car}`, error)
          item.unavailable = true
          await put(shown)
        }
      }
      return ticket === latest ? shown.car : null
    })
    turn = result.catch(() => {})
    return result
  }
}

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
  husk: () => import('./husk-view.ts'),
  packUrl(name) {
    const item = cars.find((c) => idOf(c) === name)
    if (!item?.pack) throw new Error(`no pack for ${name}`)
    return path(DEVICE === 'phone' && item.phonePack ? item.phonePack : item.pack)
  },
  pack: record.pack && idOf(record),
  sculptedOf(name) {
    const item = cars.find((c) => idOf(c) === name)
    return resolveSculpted(item?.sculpted)
  },
  sculpted: resolveSculpted(record.sculpted),
  asset: path(record.car),
  async ready(workbench, graphics) {
    const ui = await import('./podium-ui.ts')
    ui.mountPodium(workbench, record, graphics, camera, showroom(workbench))
  },
}
;(globalThis as unknown as { vwPodium: PodiumHost }).vwPodium = host

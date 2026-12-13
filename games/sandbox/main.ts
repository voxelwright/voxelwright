// Canary 1 (`games/sandbox`): Standalone 2nd game built strictly on `engine/` + `kits/vehicles/` (#1509).
// Boots a destructible 10 cm voxel courtyard + 1 drivable car via `createEngine(config)` + `engine.use(...)`.
// Zero imports from `games/voxels-world/` or `kits/open-world/`.
import {
  createEngine,
  type Engine,
  type EnginePlugin,
} from '../../engine/runtime/index.ts'
import {
  createVehicleKitPlugin,
  type SandboxCarController,
  type VehicleKitServices,
} from '../../kits/vehicles/index.ts'
import { createVoxelCourtyard, type VoxelCourtyard } from './courtyard.ts'

export interface SandboxServices extends VehicleKitServices {
  courtyard?: VoxelCourtyard
  lastBlastDestroyed?: number
  renderedFrames?: number
}

export interface SandboxGame {
  readonly engine: Engine<SandboxServices>
  readonly services: SandboxServices
  readonly car: SandboxCarController
  readonly courtyard: VoxelCourtyard
  blastAhead(radiusM?: number): number
  teardown(): Promise<void>
}

function createSandboxCourtyardPlugin(canvas: HTMLCanvasElement | null, rain: boolean): EnginePlugin<SandboxServices> {
  let paving: Awaited<ReturnType<typeof import('./paving.ts').createPaving>> | undefined
  const ctx2d = canvas ? canvas.getContext('2d') : null

  return {
    id: 'sandbox:courtyard',
    order: 10,
    async boot(ctx) {
      if (rain && canvas) paving = await (await import('./paving.ts')).createPaving(canvas.width, canvas.height)
      const courtyard = createVoxelCourtyard()
      ctx.services.courtyard = courtyard
      ctx.services.vehicleCollider = courtyard
      ctx.services.lastBlastDestroyed = 0
      ctx.services.renderedFrames = 0
    },
    render(ctx) {
      ctx.services.renderedFrames = (ctx.services.renderedFrames ?? 0) + 1
      if (!ctx2d || !canvas) return
      const courtyard = ctx.services.courtyard
      const car = ctx.services.vehicle
      if (!courtyard || !car) return
      const w = canvas.width
      const h = canvas.height
      const scale = Math.min(w, h) / (courtyard.halfExtentM * 2.2)
      const cx = w / 2 - (paving ? car.state.x * scale : 0)
      const cy = h / 2 - (paving ? car.state.z * scale : 0)

      ctx2d.fillStyle = '#141921'
      ctx2d.fillRect(0, 0, w, h)
      if (paving) {
        const t = ctx.clock.simTime
        const amount = 0.5 - 0.5 * Math.cos(t * Math.PI / 8)
        const sun = 0.7 + 0.28 * Math.cos(t * Math.PI / 6)
        ctx2d.drawImage(paving.draw(cx, cy, scale, courtyard.halfExtentM, amount, sun), 0, 0)
      }
      ctx2d.strokeStyle = '#52745c'
      ctx2d.lineWidth = 2
      ctx2d.strokeRect(cx - courtyard.halfExtentM * scale, cy - courtyard.halfExtentM * scale, courtyard.halfExtentM * 2 * scale, courtyard.halfExtentM * 2 * scale)

      ctx2d.fillStyle = '#c88c5c'
      const stepPx = Math.max(1.5, courtyard.cellSizeM * scale)
      for (const [vx, vy, vz] of courtyard.cells()) {
        if (vy !== 4) continue
        ctx2d.fillRect(cx + vx * courtyard.cellSizeM * scale, cy + vz * courtyard.cellSizeM * scale, stepPx, stepPx)
      }

      const s = car.state
      ctx2d.save()
      ctx2d.translate(cx + s.x * scale, cy + s.z * scale)
      ctx2d.rotate(-s.yaw)
      ctx2d.fillStyle = '#f2d04e'
      ctx2d.fillRect(-s.halfWidthM * scale, -s.halfLengthM * scale, s.halfWidthM * 2 * scale, s.halfLengthM * 2 * scale)
      ctx2d.restore()
    },
    teardown(ctx) {
      paving?.destroy()
      paving = undefined
      ctx.services.vehicleCollider = null
      ctx.services.courtyard = undefined
    },
  }
}

/** Boots the standalone Sandbox courtyard + drivable car game via `createEngine` + `engine.use`. */
export async function bootSandboxGame(options: { readonly canvas?: HTMLCanvasElement | null; readonly fixedDt?: number; readonly rain?: boolean } = {}): Promise<SandboxGame> {
  const services: SandboxServices = {}
  const engine = createEngine<SandboxServices>({
    fixedDt: options.fixedDt ?? 1 / 60,
    hsm: { attach: false },
    scheduler: options.canvas ? undefined : null,
    services,
  })

  engine
    .use(createSandboxCourtyardPlugin(options.canvas ?? null, options.rain ?? false))
    .use(createVehicleKitPlugin<SandboxServices>({
      requires: ['sandbox:courtyard'],
      car: { id: 'sandbox-courtyard-car', startX: 0, startY: 0, startZ: 0, startYaw: 0 },
    }))

  await engine.boot()

  const car = services.vehicle!
  const courtyard = services.courtyard!

  return {
    engine,
    services,
    car,
    courtyard,
    blastAhead(radiusM = 1.2) {
      const s = car.state
      const bx = s.x + Math.sin(s.yaw) * 2.5
      const bz = s.z + Math.cos(s.yaw) * 2.5
      const removed = courtyard.carveSphere(bx, 0.5, bz, radiusM)
      services.lastBlastDestroyed = removed
      return removed
    },
    teardown: () => engine.teardown(),
  }
}

// Auto-boot when opened directly in a browser page (`games/sandbox/index.html`).
if (typeof document !== 'undefined') {
  const canvas = document.querySelector<HTMLCanvasElement>('#sandbox-canvas')
  if (canvas) {
    void bootSandboxGame({ canvas, rain: new URLSearchParams(location.search).get('rain') === '1' }).then((game) => {
      const held = new Set<string>()
      const syncInput = () => {
        game.car.setInput({
          throttle: held.has('KeyW') || held.has('ArrowUp') ? 1 : 0,
          brake: held.has('KeyS') || held.has('ArrowDown') ? 1 : 0,
          steer: (held.has('KeyD') || held.has('ArrowRight') ? 1 : 0) - (held.has('KeyA') || held.has('ArrowLeft') ? 1 : 0),
        })
      }
      window.addEventListener('keydown', (e) => {
        if (e.code === 'Space') game.blastAhead(1.4)
        if (e.code === 'KeyR') game.car.reset()
        held.add(e.code)
        syncInput()
      })
      window.addEventListener('keyup', (e) => {
        held.delete(e.code)
        syncInput()
      })
      game.engine.start()
    })
  }
}

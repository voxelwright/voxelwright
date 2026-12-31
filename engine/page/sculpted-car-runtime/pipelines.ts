import { DEPTH } from '../../probe/gpu.ts'
import { VELOCITY_FORMAT, VIS_NORMAL_FORMAT } from '../march.ts'
import { REACTIVE_FORMAT } from '../taa.ts'
import { createRenderPipelineAsync, takesUpgrades } from '../pipeline-registry.ts'
import type { createHuskGpu } from '../husk-view.ts'
import { SCULPTED_VERTEX_STRIDE } from '../sculpted-car-decode.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../sculpted-car-shader.ts'
import type { CarBindings } from './bindings.ts'
import type { RuntimeState } from './model.ts'

export type SculptedPipeKey =
  | 'solid0'
  | 'solid1'
  | 'glass0'
  | 'glass1'
  | 'glass1React'
  | 'aux'
  | 'solidDamaged0'
  | 'solidDamaged1'
  | 'glassDamaged0'
  | 'glassDamaged1'
  | 'glassDamaged1React'
  | 'auxDamaged'
  | 'solidDither0'
  | 'solidDither1'
  | 'glassDither0'
  | 'glassDither1'
  | 'glassDither1React'
  | 'auxDither'
  | 'solidDamagedDither0'
  | 'solidDamagedDither1'
  | 'glassDamagedDither0'
  | 'glassDamagedDither1'
  | 'glassDamagedDither1React'
  | 'auxDamagedDither'
  | 'shadow'
  | 'shadowDamaged'
  | 'under0'
  | 'under1'
  | 'ghost0'
  | 'ghost1'
  | 'underDamaged0'
  | 'underDamaged1'
  | 'ghostDamaged0'
  | 'ghostDamaged1'

const VERTEX_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: SCULPTED_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 1, offset: 12, format: 'snorm16x4' },
    { shaderLocation: 2, offset: 20, format: 'snorm16x4' },
    { shaderLocation: 3, offset: 28, format: 'float32x2' },
    { shaderLocation: 4, offset: 36, format: 'unorm8x4' },
    { shaderLocation: 5, offset: 40, format: 'uint8x4' },
  ],
}

const SHADOW_VERTEX_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: SCULPTED_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 5, offset: 40, format: 'uint8x4' },
  ],
}

export function createCarPipelines(
  state: RuntimeState,
  gpu: ReturnType<typeof createHuskGpu>,
  bindings: CarBindings,
  hasVlodModels: boolean,
) {
  const { device } = state
  const { colorLayout, shadowModelLayout } = bindings
  const pipes: Partial<Record<SculptedPipeKey, GPURenderPipeline>> = {}
  let warmedFormat: GPUTextureFormat | null = null
  let colorModuleCache: GPUShaderModule | null = null
  let warmInFlight: Promise<void> | null = null
  /** Damaged and cross-fading cars left to compile behind play, for the format they are made for. */
  let restFor: GPUTextureFormat | null = null

  async function compileShaderModule(code: string, label: string): Promise<GPUShaderModule> {
    const module = device.createShaderModule({ label, code })
    const info = await module.getCompilationInfo()
    const errors = info.messages.filter((m) => m.type === 'error')
    if (errors.length) {
      throw new Error(`SculptedCar shader "${label}": ${errors.map((e) => `${e.lineNum}: ${e.message}`).join(' | ')}`)
    }
    return module
  }

  async function warm(format: GPUTextureFormat, warmShadows = true, warmDither = false): Promise<void> {
    if (state.unloaded) return
    const wantDither = warmDither || hasVlodModels
    const intactReady = warmedFormat === format && Boolean(pipes.solid0 && pipes.solid1 && pipes.glass0 && pipes.glass1 && pipes.glass1React && pipes.aux)
    const damagedReady =
      restFor === format ||
      (warmedFormat === format &&
        Boolean(pipes.solidDamaged0 && pipes.solidDamaged1 && pipes.glassDamaged0 && pipes.glassDamaged1 && pipes.glassDamaged1React && pipes.auxDamaged))
    const shadowReady = !warmShadows || Boolean(pipes.shadow && pipes.shadowDamaged)
    const ditherReady =
      !wantDither ||
      restFor === format ||
      (warmedFormat === format && Boolean(
        pipes.solidDither0 &&
          pipes.solidDither1 &&
          pipes.glassDither0 &&
          pipes.glassDither1 &&
          pipes.glassDither1React &&
          pipes.auxDither &&
          pipes.solidDamagedDither0 &&
          pipes.solidDamagedDither1 &&
          pipes.glassDamagedDither0 &&
          pipes.glassDamagedDither1 &&
          pipes.glassDamagedDither1React &&
          pipes.auxDamagedDither,
      ))
    if (intactReady && damagedReady && shadowReady && ditherReady) return
    if (warmInFlight) {
      await warmInFlight
      return warm(format, warmShadows, wantDither)
    }

    warmInFlight = (async () => {
      const later = takesUpgrades(device)
      const needColor = !colorModuleCache || warmedFormat !== format
      const needShadow = warmShadows && (!pipes.shadow || !pipes.shadowDamaged)
      const [colorModule, shadowModule]: [GPUShaderModule, GPUShaderModule | null] = await Promise.all([
        needColor ? compileShaderModule(SCULPTED_CAR_COLOR_WGSL, 'sculpted-car-pbr') : Promise.resolve(colorModuleCache!),
        needShadow ? compileShaderModule(SCULPTED_CAR_SHADOW_WGSL, 'sculpted-car-shadow') : Promise.resolve(null),
      ])
      if (state.unloaded) return
      colorModuleCache = colorModule

      const reg = (key: SculptedPipeKey, desc: GPURenderPipelineDescriptor, upgrade = false) => {
        // One made for another colour format cannot be drawn: the stand-in serves until its successor comes, and one
        // that comes after the format has changed again is dropped.
        if (upgrade) delete pipes[key]
        return createRenderPipelineAsync(device, { ...desc, label: `sculpted-car-${key}` }, { warmPhase: upgrade ? 'upgrade' : 'first5m' }).then((p) => {
          if (!state.unloaded && (!upgrade || restFor === format)) pipes[key] = p
        })
      }

      const glassVelBlend: GPUBlendState = {
        color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
        alpha: { srcFactor: 'one', dstFactor: 'zero' },
      }
      const glassReactiveTarget: GPUColorTargetState = {
        format: REACTIVE_FORMAT,
        blend: {
          color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
          alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
        },
      }
      const makeColor = (glass: boolean, vel: boolean, dither: boolean, damaged: boolean, aux = false, react = false) => {
        const blend: GPUBlendState = {
          color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        }
        const targets: GPUColorTargetState[] = [{ format: aux ? VIS_NORMAL_FORMAT : format, ...(glass ? { blend } : {}) }]
        if (vel) targets.push({ format: VELOCITY_FORMAT, ...(glass ? { blend: glassVelBlend } : {}) })
        if (react && glass && vel) targets.push(glassReactiveTarget)
        const suffix = dither ? '_dither' : ''
        // Settled Early-Z entry points (`fs_sculpted*`) contain zero `discard` statements;
        // optional cross-fade entry points (`fs_sculpted*_dither`) apply complementary IGN dither.
        const entryPoint =
          (aux
            ? 'fs_sculpted_aux'
            : glass
              ? (vel ? (react ? 'fs_sculpted_glass_vel_react' : 'fs_sculpted_glass_vel') : 'fs_sculpted_glass')
              : (vel ? 'fs_sculpted_vel' : 'fs_sculpted')) + suffix
        const key: SculptedPipeKey = aux
          ? (damaged ? (dither ? 'auxDamagedDither' : 'auxDamaged') : (dither ? 'auxDither' : 'aux'))
          : glass
            ? (damaged
              ? (dither
                ? (vel ? (react ? 'glassDamagedDither1React' : 'glassDamagedDither1') : 'glassDamagedDither0')
                : (vel ? (react ? 'glassDamaged1React' : 'glassDamaged1') : 'glassDamaged0'))
              : (dither
                ? (vel ? (react ? 'glassDither1React' : 'glassDither1') : 'glassDither0')
                : (vel ? (react ? 'glass1React' : 'glass1') : 'glass0')))
            : (damaged
              ? (dither ? (vel ? 'solidDamagedDither1' : 'solidDamagedDither0') : (vel ? 'solidDamaged1' : 'solidDamaged0'))
              : (dither ? (vel ? 'solidDither1' : 'solidDither0') : (vel ? 'solid1' : 'solid0')))
        const deformConstants = { SCULPTED_CRASH_DEFORM: damaged ? 1 : 0 }
        return reg(key, {
          layout: colorLayout,
          vertex: { module: colorModule, entryPoint: 'vs_sculpted', buffers: [VERTEX_LAYOUT], constants: deformConstants },
          fragment: { module: colorModule, entryPoint, targets, ...(aux ? {} : { constants: deformConstants }) },
          primitive: { cullMode: 'none' },
          depthStencil: {
            format: DEPTH,
            depthWriteEnabled: !glass && !aux,
            depthCompare: aux ? 'greater-equal' : 'greater',
          },
        }, later && (damaged || dither))
      }
      // Both velocity modes of a set of entry points: solid, glass (with & without reactive target), and the auxiliary pass.
      const makeSet = (dither: boolean, damaged: boolean) => [
        makeColor(false, false, dither, damaged),
        makeColor(false, true, dither, damaged),
        makeColor(true, false, dither, damaged),
        makeColor(true, true, dither, damaged),
        makeColor(true, true, dither, damaged, false, true),
        makeColor(false, false, dither, damaged, true),
      ]

      const tasks: Promise<unknown>[] = []
      const rest: Promise<unknown>[] = []
      if (!intactReady) tasks.push(...makeSet(false, false))
      if (!damagedReady) rest.push(...makeSet(false, true))
      // Optional LOD cross-fade, intact and damaged (dedicated *_dither entry points).
      if (wantDither && !ditherReady) rest.push(...makeSet(true, false), ...makeSet(true, true))
      if (later && rest.length > 0) {
        // The intact car stands in for them (draw.ts), so nobody waits. One that failed is asked for again by the next warm.
        restFor = format
        void Promise.allSettled(rest).then((done) => {
          if (restFor === format) restFor = null
          const failed = done.find((d) => d.status === 'rejected')
          if (failed) console.warn('sculpted-car: damaged or cross-fading cars are drawn intact', failed.reason)
        })
      } else tasks.push(...rest)
      if (warmShadows && shadowModule) {
        tasks.push(
          gpu.warmShadowPipelineFor('solid').then((standard) => {
            // Reuse husk-view's explicit cascade bind-group layout so pipeline-registry's warm sweep can warm sculpted shadows (#2855).
            const cascadeGroupLayout = gpu.shadowCascadeLayout?.() ?? standard.getBindGroupLayout(0)
            const cascadeLayout = device.createPipelineLayout({
              label: 'sculpted-car-cascade',
              bindGroupLayouts: [cascadeGroupLayout, shadowModelLayout],
            })
            const makeShadow = (key: 'shadow' | 'shadowDamaged', damaged: boolean) =>
              reg(key, {
                layout: cascadeLayout,
                vertex: {
                  module: shadowModule,
                  entryPoint: 'vs_sculpted_shadow',
                  buffers: [SHADOW_VERTEX_LAYOUT],
                  constants: { SCULPTED_CRASH_DEFORM: damaged ? 1 : 0 },
                },
                primitive: { cullMode: 'none' },
                depthStencil: {
                  format: 'depth32float',
                  depthWriteEnabled: true,
                  depthCompare: 'less',
                  depthBias: 1,
                  depthBiasSlopeScale: 1.5,
                },
              })
            return Promise.all([makeShadow('shadow', false), makeShadow('shadowDamaged', true)])
          }),
        )
      }

      await Promise.all(tasks)
      if (!state.unloaded) warmedFormat = format
    })().finally(() => {
      warmInFlight = null
    })

    return warmInFlight
  }

  /** The format whose ghost pipelines are asked for, with a velocity target or without. */
  const ghostsFor: [GPUTextureFormat | null, GPUTextureFormat | null] = [null, null]
  /** And the one whose cross-fade pipelines a ghost has asked for. */
  let patternFor: GPUTextureFormat | null = null
  /**
   * Whether the car of somebody in passive mode can be blended (ghost-look.ts). Its pipelines are made when the first one
   * is drawn, behind play; until then it is drawn by the cross-fade's pattern.
   */
  function ghosts(format: GPUTextureFormat, vel: 0 | 1): boolean {
    const keys = [`under${vel}`, `ghost${vel}`, `underDamaged${vel}`, `ghostDamaged${vel}`] as const
    // (Until they are made, or if they cannot be, it is drawn by the pattern: the cross-fade's pipelines, which cars of one level never asked for. Without either it would be solid.)
    if (patternFor !== format && warmedFormat === format) { patternFor = format; void warm(format, false, true).catch((e) => console.warn('sculpted-car: a ghost has no pattern', e)) }
    if (ghostsFor[vel] === format) return keys.every((k) => pipes[k])
    const module = colorModuleCache
    if (!module || warmedFormat !== format) return false
    ghostsFor[vel] = format
    const over: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
    for (const key of keys) {
      const under = key.startsWith('under'), constants = { SCULPTED_CRASH_DEFORM: key.includes('Damaged') ? 1 : 0 }
      const targets: GPUColorTargetState[] = [under ? { format, writeMask: 0 } : { format, blend: { color: over, alpha: over } }]
      if (vel) targets.push({ format: VELOCITY_FORMAT, ...(under ? { writeMask: 0 } : {}) })
      delete pipes[key]
      createRenderPipelineAsync(device, {
        label: `sculpted-car-${key}`,
        layout: colorLayout,
        vertex: { module, entryPoint: 'vs_sculpted', buffers: [VERTEX_LAYOUT], constants },
        fragment: { module, entryPoint: under ? 'fs_sculpted_under' : vel ? 'fs_sculpted_ghost_vel' : 'fs_sculpted_ghost', targets, constants },
        primitive: { cullMode: 'none' },
        depthStencil: { format: DEPTH, depthWriteEnabled: under, depthCompare: under ? 'greater' : 'greater-equal' },
      }, { warmPhase: 'first5m' }).then((p) => { if (!state.unloaded && ghostsFor[vel] === format) pipes[key] = p }, (e) => console.warn('sculpted-car: a ghost\'s car is drawn by the pattern', e))
    }
    return false
  }

  return { pipes, warm, ghosts }
}

export type CarPipelines = ReturnType<typeof createCarPipelines>['pipes']

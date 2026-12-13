// Small helpers every glow pass shares: pipeline variant labels and constants, and the composite bind group (#1603).
// A leaf module, so the glow passes import it without import cycles through composite.ts.
import type { GlowState } from './state.ts'

export function variantLabel(gs: GlowState, mask: number) { return `${(mask & 1) ? ' rcas' : ''}${(mask & 2) ? ' rain' : ''}${(mask & 4) ? ' scope' : ''}` }

export function compositeConstants(gs: GlowState, mask: number) { return ({ RCAS: (mask & 1) ? 1 : 0, RAIN: (mask & 2) ? 1 : 0, SCOPE: (mask & 4) ? 1 : 0 }) }

export function bind(gs: GlowState, picture: GPUTextureView, spread: GPUTextureView, uniforms: GPUBuffer, depth: GPUTextureView = gs.noDepth) { return gs.device.createBindGroup({ layout: gs.layout, entries: [{ binding: 0, resource: picture }, { binding: 1, resource: gs.sampler }, { binding: 2, resource: spread }, { binding: 3, resource: { buffer: uniforms } }, { binding: 4, resource: depth }] }) }

// The shared overlay pass (#165) over the picture's colour (and velocity, with TAA) and depth, in which the pieces,
// the cars, the people, the signs and the crumbs draw; and where it is split in two (#957).
//
// The crumbs' sparks are an indirect draw whose count crumbs-compute writes from this frame's depth. In one pass with
// the cars, the pass's vertex stage on Apple's GPU did not start until the far model's fragments were done, with
// nothing beside it; with the crumbs and what follows them in a pass of their own it started 1.8 ms earlier, beside
// those fragments, and the chase's GPU frame took 0.7 ms less (M1 Pro, paired halves of one Metal trace). Why it waits
// is inferred, not measured: Dawn checks an indirect draw's numbers in a compute pass just before the pass that holds
// it (an unlabelled compute pass sat there in the trace), and that check reads what crumbs-compute wrote, which waits
// for every pass that wrote the depth. The tail draws in the same order as before, so the picture is the same.

/** The overlay pass's descriptors, kept from frame to frame. */
export interface OverlayPass {
  /** Begins the pass the cars draw in: colour (and velocity) loaded, depth loaded. */
  begin(encoder: GPUCommandEncoder, color: GPUTextureView, velocity: GPUTextureView | null, depth: GPUTextureView, size: readonly [number, number]): GPURenderPassEncoder
  /**
   * Where the draws that hold an indirect draw start (the crumbs, then the tube lights, beacons and glass): ends `pass`
   * and begins `overlay-tbdr-crumbs` over the same targets with its depth loaded; with `inline` (`engine.off`
   * `crumbsInline`, for a paired trace) `pass` goes on.
   */
  tail(encoder: GPUCommandEncoder, pass: GPURenderPassEncoder, size: readonly [number, number], inline: boolean): GPURenderPassEncoder
  /** Sets optional cleared TAA reactive view for the next `glass()` pass (null restores colour+velocity only). */
  setGlassReactive(reactive: GPUTextureView | null): void
  /**
   * Clean opaque -> scene-color snapshot copy -> transparent vehicle glass boundary (#2181):
   * ends `pass`, invokes `beforeGlass()` outside any render pass (e.g. `copyTextureToTexture` from the scene target
   * into the read-only refraction snapshot), and begins `overlay-tbdr-glass` with colour, optional velocity, optional
   * TAA reactive mask (cleared to 0 when bound), and depth all loaded over the same viewport/scissor.
   */
  glass(encoder: GPUCommandEncoder, pass: GPURenderPassEncoder, size: readonly [number, number], beforeGlass: () => void, reactive?: GPUTextureView | null): GPURenderPassEncoder
  /** Switches to a 3-target pass (`color`, `velocity`, cleared `reactive`) for sculpted vehicle glass when other glass passes share the frame. */
  carGlass(encoder: GPUCommandEncoder, pass: GPURenderPassEncoder, size: readonly [number, number], reactive: GPUTextureView): GPURenderPassEncoder
  /** What lies in the air over all that is solid (span-fog.ts): ends `pass`, has `draw` read its depth and lay itself over its colour, and begins a pass for what shines through it. */
  air(encoder: GPUCommandEncoder, pass: GPURenderPassEncoder, size: readonly [number, number], draw: () => void): GPURenderPassEncoder
}

export function createOverlayPass(): OverlayPass {
  const NO_VIEW = null as unknown as GPUTextureView
  const color1: [GPURenderPassColorAttachment] = [{ view: NO_VIEW, loadOp: 'load', storeOp: 'store' }]
  const color2: [GPURenderPassColorAttachment, GPURenderPassColorAttachment] = [
    { view: NO_VIEW, loadOp: 'load', storeOp: 'store' },
    { view: NO_VIEW, loadOp: 'load', storeOp: 'store' },
  ]
  const color3: [GPURenderPassColorAttachment, GPURenderPassColorAttachment, GPURenderPassColorAttachment] = [
    { view: NO_VIEW, loadOp: 'load', storeOp: 'store' },
    { view: NO_VIEW, loadOp: 'load', storeOp: 'store' },
    { view: NO_VIEW, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' },
  ]
  const depthFirst: GPURenderPassDepthStencilAttachment = { view: NO_VIEW, depthLoadOp: 'load', depthStoreOp: 'store' }
  const depthTail: GPURenderPassDepthStencilAttachment = { view: NO_VIEW, depthLoadOp: 'load', depthStoreOp: 'store' }
  const first: GPURenderPassDescriptor = { label: 'overlay-tbdr', colorAttachments: color1, depthStencilAttachment: depthFirst }
  const tailDesc: GPURenderPassDescriptor = { label: 'overlay-tbdr-crumbs', colorAttachments: color1, depthStencilAttachment: depthTail }
  const glassDesc: GPURenderPassDescriptor = { label: 'overlay-tbdr-glass', colorAttachments: color1, depthStencilAttachment: depthTail }
  const carGlassDesc: GPURenderPassDescriptor = { label: 'overlay-tbdr-car-glass', colorAttachments: color3, depthStencilAttachment: depthTail }
  let hasVelocity = false
  let nextGlassReactive: GPUTextureView | null = null
  const frame = (pass: GPURenderPassEncoder, size: readonly [number, number]) => {
    pass.setViewport(0, 0, size[0], size[1], 0, 1)
    pass.setScissorRect(0, 0, size[0], size[1])
    return pass
  }
  return {
    begin(encoder, color, velocity, depth, size) {
      hasVelocity = Boolean(velocity)
      nextGlassReactive = null
      if (velocity) {
        color2[0].view = color; color2[1].view = velocity
        color3[0].view = color; color3[1].view = velocity
        first.colorAttachments = color2
      } else {
        color1[0].view = color
        first.colorAttachments = color1
      }
      depthFirst.view = depth
      depthTail.view = depth
      tailDesc.colorAttachments = first.colorAttachments
      glassDesc.colorAttachments = first.colorAttachments
      return frame(encoder.beginRenderPass(first), size)
    },
    tail(encoder, pass, size, inline) {
      if (inline) return pass
      pass.end()
      return frame(encoder.beginRenderPass(tailDesc), size)
    },
    setGlassReactive(reactive) {
      nextGlassReactive = reactive
    },
    glass(encoder, pass, size, beforeGlass, reactive = null) {
      pass.end()
      beforeGlass()
      const reactView = reactive ?? nextGlassReactive
      nextGlassReactive = null
      if (reactView && hasVelocity) {
        color3[2].view = reactView
        glassDesc.colorAttachments = color3
      } else {
        glassDesc.colorAttachments = first.colorAttachments
      }
      return frame(encoder.beginRenderPass(glassDesc), size)
    },
    carGlass(encoder, pass, size, reactive) {
      pass.end()
      color3[2].view = reactive
      return frame(encoder.beginRenderPass(carGlassDesc), size)
    },
    air(encoder, pass, size, draw) {
      pass.end()
      draw()
      return frame(encoder.beginRenderPass(tailDesc), size)
    },
  }
}

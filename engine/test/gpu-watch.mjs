// What a page asks of its WebGPU device, heard from inside the page (#255), for a check that must say why a device was
// lost: `context.addInitScript(watch)` before the page opens, then `globalThis.__gpuWatch` in the page. `lost` is the
// first loss that was not the page's own doing: its reason and message, when, and the last things asked before it.

/** In the page before any of its scripts: what is asked of the device, kept as the last few hundred things, and what it says when it is lost. */
export const watch = (light = false) => {
  const log = { t0: performance.now(), ops: [], first: [], written: 0, mostWritten: 0, counts: {}, bytes: 0, texels: 0, live: 0, peak: 0, errors: [], lost: null, losses: [], big: [], devices: 0 }
  globalThis.__gpuWatch = log
  const note = (kind, what) => { log.counts[kind] = (log.counts[kind] ?? 0) + 1; const op = [Math.round(performance.now() - log.t0), kind, what]; log.ops.push(op); if (log.ops.length > 400) log.ops.shift(); if (kind !== 'writeBuffer' && kind !== 'dispatch' && kind !== 'configure' && log.first.length < 700) log.first.push(op) }
  if (!globalThis.GPUAdapter) return
  const request = GPUAdapter.prototype.requestDevice
  GPUAdapter.prototype.requestDevice = async function (...a) {
    const device = await request.apply(this, a)
    const nth = ++log.devices
    note('device', JSON.stringify({ nth, limits: { maxBufferSize: device.limits.maxBufferSize, maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize }, features: [...device.features] }))
    // (Each device says for itself: the page's own and the kit's, blocks/stage.ts, are two, and which went first tells a process lost from a device lost.)
    void device.lost.then((info) => {
      const said = { nth, at: Math.round(performance.now() - log.t0), reason: String(info.reason), message: String(info.message), last: log.ops.slice(-60), counts: { ...log.counts }, bytes: log.bytes, live: log.live, peak: log.peak, texels: log.texels }
      log.losses.push(said)
      if (info.reason !== 'destroyed') log.lost ??= said
    })
    device.addEventListener('uncapturederror', (e) => { log.errors.push([Math.round(performance.now() - log.t0), e.error?.constructor?.name, String(e.error?.message).slice(0, 600)]) })
    // (`light`: only what the device says when it is lost or at fault, for a check that is about something else.)
    if (light) return device
    const wrap = (on, name, say) => { const was = on[name]; if (typeof was !== 'function') return; on[name] = function (...b) { try { note(name, say(...b)) } catch { /* said nothing */ } return was.apply(this, b) } }
    const createBuffer = device.createBuffer
    device.createBuffer = function (d) {
      const b = createBuffer.call(this, d)
      log.bytes += d.size; log.live += d.size; log.peak = Math.max(log.peak, log.live)
      note('createBuffer', `${d.label ?? ''} ${d.size} usage ${d.usage}`)
      if (d.size >= 8 << 20) log.big.push([Math.round(performance.now() - log.t0), nth, 'buffer', d.label ?? '', d.size, d.usage])
      const destroy = b.destroy
      let gone = false
      b.destroy = function () { if (!gone) { gone = true; log.live -= d.size } return destroy.call(this) }
      return b
    }
    wrap(device, 'createTexture', (d) => { const s = Array.isArray(d.size) ? d.size : [d.size.width, d.size.height ?? 1, d.size.depthOrArrayLayers ?? 1]; const n = (s[0] ?? 1) * (s[1] ?? 1) * (s[2] ?? 1); log.texels += n; if (n >= 2 << 20) log.big.push([Math.round(performance.now() - log.t0), nth, 'texture', d.label ?? '', s.join('x'), d.format]); return `${d.label ?? ''} ${s.join('x')} ${d.format} ${d.dimension ?? '2d'} mips ${d.mipLevelCount ?? 1}` })
    for (const name of ['createShaderModule', 'createComputePipeline', 'createComputePipelineAsync', 'createRenderPipeline', 'createRenderPipelineAsync']) wrap(device, name, (d) => d.label ?? '')
    wrap(device, 'destroy', () => '')
    // (What is written between two submits waits in the device's own upload buffers until the second.)
    wrap(device.queue, 'submit', (bufs) => { const w = log.written; log.mostWritten = Math.max(log.mostWritten, w); log.written = 0; return `${bufs.length} after ${w} bytes written` })
    wrap(device.queue, 'writeBuffer', (b, o, data, at, size) => { const n = (size ?? (data.length ?? data.byteLength) - (at ?? 0)) * (size !== undefined || at !== undefined ? data.BYTES_PER_ELEMENT ?? 1 : data.BYTES_PER_ELEMENT && data.length !== undefined ? data.BYTES_PER_ELEMENT : 1); log.written += n; return `${b.label ?? ''} ${n}` })
    wrap(device.queue, 'writeTexture', (to, data, layout, size) => `${to.texture?.label ?? ''} ${Array.isArray(size) ? size.join('x') : JSON.stringify(size)}`)
    return device
  }
  if (light) return
  if (globalThis.GPUComputePassEncoder) {
    const dispatch = GPUComputePassEncoder.prototype.dispatchWorkgroups
    GPUComputePassEncoder.prototype.dispatchWorkgroups = function (x, y = 1, z = 1) { note('dispatch', `${this.label ?? ''} ${x}x${y}x${z}`); return dispatch.call(this, x, y, z) }
  }
  if (globalThis.GPUCanvasContext) {
    const configure = GPUCanvasContext.prototype.configure
    GPUCanvasContext.prototype.configure = function (d) { note('configure', `${this.canvas?.width}x${this.canvas?.height} ${d.format} ${d.alphaMode ?? ''}`); return configure.call(this, d) }
  }
}

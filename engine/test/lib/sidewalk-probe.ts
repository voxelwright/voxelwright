import type { Page } from 'playwright'

declare global {
  var sample: (batch: string[]) => Promise<string>
}

// Read production paving WGSL in isolation. Only this test page owns the
// device and its single probe pipeline. No game or warmup registry runs here.
export async function prepare(page: Page, code: string) {
  const url = 'http://127.0.0.1/walk-motion'
  await page.route(url, r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Street material</title>' }))
  await page.goto(url)
  return page.evaluate(async code => {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter || adapter.info.isFallbackAdapter) throw Error('A hardware WebGPU adapter is required')
    const device = await adapter.requestDevice()
    const module = device.createShaderModule({ code })
    const errors = (await module.getCompilationInfo()).messages.filter(m => m.type === 'error')
    if (errors.length) throw Error(errors.map(m => m.lineNum + ' ' + m.message).join('\n'))
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
    globalThis.sample = async batch => {
      const { STORAGE, COPY_SRC, COPY_DST, MAP_READ } = GPUBufferUsage
      const uploads = batch.map(s => Uint8Array.from(atob(s), c => c.charCodeAt(0)))
      const size = uploads[1].byteLength
      const buffers = uploads.map(data => {
        const buffer = device.createBuffer({ size: data.byteLength, usage: STORAGE | COPY_DST })
        device.queue.writeBuffer(buffer, 0, data)
        return buffer
      })
      const target = device.createBuffer({ size, usage: STORAGE | COPY_SRC })
      const read = device.createBuffer({ size, usage: MAP_READ | COPY_DST })
      const entries = [...buffers, target].map((buffer, binding) => ({ binding, resource: { buffer } }))
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }))
      pass.dispatchWorkgroups(Math.ceil(size / 48 / 64))
      pass.end()
      encoder.copyBufferToBuffer(target, 0, read, 0, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const data = new Uint8Array(read.getMappedRange())
      let text = ''
      for (let i = 0; i < size; i += 0x4000) text += String.fromCharCode(...data.subarray(i, i + 0x4000))
      for (const b of [...buffers, target, read]) b.destroy()
      return btoa(text)
    }
    return [adapter.info.vendor, adapter.info.architecture]
  }, code)
}

export async function sample(page: Page, window: ArrayLike<number>, probes: ArrayLike<number>) {
  if (!window.length || !probes.length) throw Error('Empty motion probe')
  const marks = new Uint32Array(window.length + 8)
  marks[2] = 1
  marks[6] = 8
  new Float32Array(marks.buffer, 32).set(window)
  const batch = [marks, new Float32Array(probes)].map(a => Buffer.from(a.buffer).toString('base64'))
  const text = await page.evaluate(batch => globalThis.sample(batch), batch)
  const data = Buffer.from(text, 'base64')
  if (data.length !== probes.length * 4) throw Error('Incomplete GPU readback')
  return new Float32Array(data.buffer, data.byteOffset, probes.length)
}

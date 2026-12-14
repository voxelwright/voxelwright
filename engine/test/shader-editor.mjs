// Drive the interactive drawer with a fixed camera and no temporal jitter.
// The inspector reads the selected opaque fragment before scene lighting.
import variations from './fixtures/shader/variations.json' with { type: 'json' }
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStudioBridge } from '../studio/bridge.mjs'
import { loadExampleShader } from '../shader/examples/index.ts'
import { coupe } from './fixtures/shader/coupe.mjs'
import { chrome, serve } from './kit.mjs'
import { available as webkitAvailable, open as openWebKit } from './webkit.mjs'

const dir = mkdtempSync(join(tmpdir(), 'shader-editor-'))
mkdirSync(join(dir, 'husk'))
writeFileSync(join(dir, 'husk/coupe.bin'), coupe())
writeFileSync(join(dir, 'husk/metallic.bin'), coupe(140))
const server = await serve(undefined, ['--workbench', '--workbench-dir', dir])
const browser = await chrome()
const bridge = await createStudioBridge({ port: 0, gameUrl: server.url, studioDir: join(dir,'studio'),
  capturesDir: join(dir,'captures'), writeRuntimeState: false, autoConnectT3: false })
const frames = process.env.SHADER_FRAMES
let count = 0
const check = (ok, msg) => { assert.ok(ok, msg); count++; console.log('  ok', msg) }
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const errors = []
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message) })
  page.on('response', r => { if (r.status() >= 400) console.warn(r.status(), new URL(r.url()).pathname) })
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console.warn(m.text().slice(0,400)) })
  await page.goto(server.url + '/city?stage=workbench&headless=0&taa=0&scale=1&fly=0&people=0&fire=0&sound=0&hour=12&studio=1#studio=' + encodeURIComponent(bridge.url) + '&secret=' + encodeURIComponent(bridge.secret) + '&session=shader_editor')
  await page.waitForFunction(() => globalThis.engine?.studio && globalThis.engine?.workbench?.setHuskDisplay, null, { timeout: 60000 })
  await page.evaluate(async () => {
    const { workbench: wb, march } = engine
    await wb.setHuskDisplay(true, 'coupe')
    const [x,y,z] = march.tubeLights.stageCenter.map(v => v/10)
    await wb.setCamera({ at: [x+4,y+2.1,z+6], lookAt: [x+1.65,y+.75,z-1] })
    for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame)
  })
  if (!await page.locator('[data-tab=lab]').count()) await page.keyboard.press('F2')
  await page.locator('[data-tab=lab]').click()
  await page.locator('.st-pill').filter({ hasText: 'Workbench' }).first().click()
  const sizes = [[1280,800],[1600,1000]]
  async function capture(name, width, height) {
    await page.setViewportSize({width,height})
    await page.evaluate(async () => { for (let i=0; i<6; i++) await new Promise(requestAnimationFrame) })
    if (frames) {
      mkdirSync(frames,{recursive:true})
      await page.screenshot({path:join(frames, name + width + '.png')})
    }
  }
  if (frames) for (const size of sizes.toReversed()) await capture('original', ...size)
  await page.locator('.st-pill').filter({ hasText: 'Shader Studio' }).click()
  const panel = page.locator('.st-shader')
  const click = async name => {
    await panel.getByRole('button', {name, exact:true}).click({timeout:5000})
    await page.locator('.st-shader[aria-busy=true]').waitFor({state:'hidden',timeout:5000})
  }
  const status = panel.getByRole('status')
  const wait = text => status.filter({hasText:text}).waitFor({timeout:5000}).catch(async e => { console.log(await status.innerText()); throw e })
  const source = () => panel.locator('pre').last().textContent()
  const revision = () => page.evaluate(() => engine.workbench.materialRevision())
  const pixel = () => page.evaluate(() => engine.workbench.inspectMaterial(450/1280,440/800))
  await page.evaluate(() => {
    const device = engine.gpu.device
    window.compiles = 0
    const create = device.createShaderModule.bind(device)
    device.createShaderModule = d => {
      if (d.label === 'preview-material') window.compiles++
      return create(d)
    }
  })
  await click('Select body')
  await wait('Live preview')
  const initial = await source()
  check(initial === loadExampleShader('bodyCoat'), 'browser and offline bundle have identical source')
  await page.evaluate(() => {
    const device = engine.gpu.device
    const original = device.createRenderPipelineAsync.bind(device)
    device.createRenderPipelineAsync = desc => {
      if (desc.fragment?.entryPoint !== 'inspect_body') return original(desc)
      device.createRenderPipelineAsync = original
      return Promise.reject(Error('Temporary probe failure'))
    }
  })
  await assert.rejects(pixel(), /Temporary probe failure/)
  const before = await pixel()
  check(before.mask === 1, 'inspection retries after a failed pipeline build')
  console.log(before)
  check(before.mask === 1 && before.before.some((n,i)=>n !== before.after[i]), 'painted pixel changes')
  await click('Pick pixel')
  await page.mouse.click(450,380)
  await panel.getByText(/Paint mask 0.00/).waitFor({timeout:3000})
  const windowPixel = await page.evaluate(() => engine.workbench.inspectMaterial(450/1280,380/800))
  assert.deepEqual(windowPixel.before, windowPixel.after)
  check(windowPixel.mask === 0, 'pointer pick reaches protected window without orbiting')
  await click('Inspect centre')
  await panel.getByText(/Paint mask 1.00/).waitFor({timeout:3000})
  const weight = panel.getByLabel('Tint weight', {exact:true})
  await weight.evaluate(input => {
    for (const value of ['0.35', '0.15', '0.42']) {
      input.value = value
      input.dispatchEvent(new Event('input'))
    }
    input.dispatchEvent(new PointerEvent('pointercancel'))
  })
  await wait('Unsaved')
  await page.locator('.st-shader[aria-busy=true]').waitFor({state:'hidden'})
  const interrupted = await pixel()
  await click('Save')
  await wait('Saved on')
  await click('Reopen')
  await wait('Reopened')
  assert.deepEqual(await pixel(), interrupted)
  check(await weight.inputValue() === '0.42', 'interrupted slider saves the last visible value')
  await click('Undo')
  assert.deepEqual(await pixel(), before)
  check(await weight.inputValue() === '1', 'rapid drag is one undo step')
  await weight.press('ArrowLeft')
  await wait('Unsaved')
  check(await weight.inputValue() === '0.99' && await page.evaluate(()=>window.compiles) === 1, 'keyboard slider reuses shader module')
  const tinted = await pixel()
  check(await source() === initial && tinted.after.some((n,i)=>n !== before.after[i]),'instance edit preserves shared source and changes pixels')
  await click('Source')
  const field = panel.getByLabel('Layer source')
  const original = await field.inputValue()
  await field.fill(original.replace('tint_color', 'unknown_tint'))
  await click('Apply source')
  await wait('unknown_tint')
  check(await field.evaluate(n => n.value.slice(n.selectionStart, n.selectionEnd)) === 'unknown_tint' &&
    await source() === initial, 'bad source highlights the faulty identifier without committing')
  await field.fill(original.replace('tint_color * detail', 'color(0.03, 0.62, 0.94) * detail // sky\n    '))
  await click('Apply source')
  const edited = await source()
  const blue = await pixel()
  console.log(blue)
  check(edited.includes('// sky') && blue.after[2] > blue.after[0], 'source recolours the selected body')
  await click('Graph')
  const guard = panel.getByLabel('Layer guard')
  const good = await guard.inputValue()
  const rev = await revision()
  await guard.fill('paint_mask +')
  await click('Apply guard')
  await wait('Line')
  check(await revision() === rev && await source() === edited && await guard.evaluate(n=>document.activeElement===n), 'invalid graph guard focuses error and retains revision')
  assert.deepEqual(await pixel(), blue)
  await guard.fill(good)
  await click('Bypass')
  const bypass = await pixel()
  check(await source() !== edited && bypass.after[0] > bypass.after[2], 'bypass removes tint from live pixels')
  await click('Enable')
  check(await source() === edited, 'enable restores source byte for byte')
  await click('Undo')
  await click('Undo')
  assert.deepEqual(await pixel(), blue)
  await click('Undo')
  assert.deepEqual(await pixel(), tinted)
  await click('Undo')
  assert.deepEqual(await pixel(), before)
  check(await source() === initial, 'undo across graph, source and controls restores source and pixels')
  await click('Redo')
  await click('Redo')
  await click('Save')
  await wait('Saved on')
  await click('Bypass')
  await click('Reopen')
  await wait('Reopened')
  assert.deepEqual(await pixel(), blue)
  check(await source() === edited, 'reopen restores source and exact linear pixels')
  for (const [width,height] of sizes) {
    await capture('after', width, height)
    check(await panel.evaluate(n=>n.scrollWidth<=n.clientWidth && n.getBoundingClientRect().bottom<=innerHeight), 'graph fits '+width)
  }
  await click('Undo')
  await click('Undo')
  // The private Bridge and WebGPU draws are real. Only the selected thread
  // and its two answers are supplied locally for repeatable offline replay.
  await page.evaluate(() => {
    Object.defineProperty(engine.studio.ctx, 'conversation', { value: {
      threadId:'paint', title:'Paint study', environmentId:'local',
    } })
    const device = engine.gpu.device
    window.resources = new Set()
    window.peak = 0
    for (const method of ['createTexture','createBuffer','createQuerySet']) {
      const create = device[method].bind(device)
      device[method] = desc => {
        const resource = create(desc)
        if (/\/shader\/offscreen|\/page\/shader-comparison/.test(new Error().stack)) {
          resources.add(resource)
          window.peak = Math.max(window.peak, resources.size)
          const destroy = resource.destroy.bind(resource)
          resource.destroy = () => { resources.delete(resource); destroy() }
        }
        return resource
      }
    }
  })
  console.log(await page.evaluate(()=> {
    const {vendor,architecture,description,isFallbackAdapter} = engine.gpu.device.adapterInfo
    return {vendor,architecture,description,isFallbackAdapter}
  }))
  const session = bridge.hub.getSession('shader_editor')
  await session.control.releaseHuman('*')
  let previous, delayed, revokeUpload = true, dispatches = 0
  const turns = []
  const originalTint = 'mix(albedo, tint_color * detail, blend)'
  const tint = rgb => `if ndotv < 0.94 then mix(albedo, color(${rgb}) * detail, blend) else ${originalTint}`
  bridge.t3.get = () => ({
    async uploadAttachment({bytes}) {
      if (revokeUpload) {
        revokeUpload = false
        session.control.takeHuman()
        await session.control.releaseHuman('*')
      }
      assert.equal(bytes.readUInt32BE(),0x89504e47)
      return { attachmentId:'ref', type:'image', name:'reference.png', mimeType:'image/png', sizeBytes:bytes.length }
    },
    async dispatchMessage({text,attachments}) {
      dispatches++
      const requestId = text.match(/requestId ([\w-]+)/)[1]
      const call = (name,args={}) => bridge.shaders.call('game_shader_'+name,{requestId,...args},'mcp')
      const input = await call('inspect')
      turns.push(input)
      if (input.brief.includes('Target ')) {
        const answer = input.target.name === 'radius' ? '8' :
          variations[0].answer.replace('0.02, 0.55', '0.14, 0.55')
        const result = await call('propose',{attempt:1,answer})
        assert.deepEqual(result.diagnostics,[])
        return
      }
      if (input.brief.startsWith('Wait')) { delayed = call; return }
      if (input.brief.startsWith('Break')) {
        await call('propose',{attempt:1,answer:tint('0.1,0.4,0.5'),alternative:'mix(albedo, color(0.1,0.4,0.5) * detail, blend)',explanation:'B also colours the centre.'})
        return
      }
      const replay = input.brief.startsWith('Replay')
      const n = turns.length
      if (!replay) assert.equal(attachments.length,1)
      const answers = replay ? {
        answer: tint(`0.03,0.52,${n / 20}`), alternative: tint(`0.05,0.33,${n / 25}`),
        explanation: 'A brighter than B',
      } : variations[Number(input.brief.startsWith('Halve'))]
      const result = await call('propose',{attempt:1,...answers})
      assert.deepEqual(result.diagnostics,[])
      previous = result.source
    },
  })
  const ref = await page.evaluate(() => {
    const c = document.createElement('canvas')
    const g = c.getContext('2d')
    const ramp = g.createLinearGradient(0,0,0,c.height)
    ramp.addColorStop(0,'#19bbd9')
    ramp.addColorStop(1,'#034868')
    g.fillStyle = ramp
    g.fillRect(0,0,c.width,c.height)
    return c.toDataURL().split(',')[1]
  })
  const ask = async (text, name = 'Compare looks') => {
    await panel.getByLabel('Look',{exact:true}).fill(text)
    await click(name)
  }
  await click('Compare')
  const baseCanvas = panel.locator('canvas').first()
  await baseCanvas.waitFor({timeout:5000})
  // Mobile touch cancel, secondary-pointer & lost-capture regression (#1672):
  // movement must draw, secondary fingers must be ignored, pointercancel & lostpointercapture
  // must restore the clean frame and stop later moves, and uncaptured window pointerup must commit.
  const dragCheck = await baseCanvas.evaluate(canvas => {
    const ctx = canvas.getContext('2d')
    const snap = () => ctx.getImageData(0, 0, canvas.width, canvas.height).data
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])
    const before = snap()
    const r = canvas.getBoundingClientRect()
    canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', isPrimary: true, pointerId: 99, clientX: r.left + r.width * .3, clientY: r.top + r.height * .4, bubbles: true }))
    canvas.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', isPrimary: true, pointerId: 99, clientX: r.left + r.width * .6, clientY: r.top + r.height * .6, bubbles: true }))
    const drew = !same(before, snap())
    // Second finger must neither commit nor cancel the active drag.
    canvas.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', isPrimary: false, pointerId: 100, clientX: r.left + r.width * .7, clientY: r.top + r.height * .7, bubbles: true }))
    canvas.dispatchEvent(new PointerEvent('pointercancel', { pointerType: 'touch', isPrimary: true, pointerId: 99, bubbles: true }))
    const restoredAfterCancel = same(before, snap())
    canvas.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', isPrimary: true, pointerId: 99, clientX: r.left + r.width * .7, clientY: r.top + r.height * .7, bubbles: true }))
    const noRedrawAfterCancel = same(before, snap())
    // Unexpected capture loss must also restore the clean frame.
    canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', isPrimary: true, pointerId: 101, clientX: r.left + r.width * .25, clientY: r.top + r.height * .35, bubbles: true }))
    canvas.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'touch', isPrimary: true, pointerId: 101, clientX: r.left + r.width * .55, clientY: r.top + r.height * .55, bubbles: true }))
    const drewBeforeLoss = !same(before, snap())
    canvas.dispatchEvent(new PointerEvent('lostpointercapture', { pointerType: 'touch', isPrimary: true, pointerId: 101, bubbles: true }))
    const restoredAfterLoss = same(before, snap())
    return { drew, restoredAfterCancel, noRedrawAfterCancel, drewBeforeLoss, restoredAfterLoss }
  })
  check(
    dragCheck.drew && dragCheck.restoredAfterCancel && dragCheck.noRedrawAfterCancel && dragCheck.drewBeforeLoss && dragCheck.restoredAfterLoss && !await panel.getByText('Trim + box locked').count(),
    `pointer drag draws, ignores secondary pointer, restores on cancel & lostpointercapture without locking (${JSON.stringify(dragCheck)})`,
  )
  async function lockCentre() {
    const box = await baseCanvas.boundingBox()
    await page.mouse.move(box.x+box.width*.35,box.y+box.height*.48)
    await page.mouse.down()
    await page.mouse.move(box.x+box.width*.64,box.y+box.height*.52)
    await page.mouse.up()
    await panel.getByText('Trim + box locked').waitFor({timeout:2000})
  }
  await lockCentre()
  await ask('Break the lock')
  await wait('Changed a locked pixel')
  check(await source() === initial && !await panel.locator('.st-variations').count(), 'reject plausible recolour across the selected region')
  const upload = panel.getByLabel('Synthetic reference')
  await upload.setInputFiles({name:'bad.png',mimeType:'image/png',buffer:Buffer.alloc(4*1024*1024+1)})
  await wait('under 4 MiB')
  await click('Remove')
  check(!await upload.inputValue(),'invalid reference can be removed')
  await upload.setInputFiles({name:'study.png',mimeType:'image/png',buffer:Buffer.from(ref,'base64')})
  await panel.locator('img').waitFor()
  const countBefore = dispatches
  await ask('Revoke during upload')
  await wait('Comparison expired')
  check(dispatches === countBefore,'revoked upload never dispatches even if control returns')
  await ask('Match the blue gradient in the reference at grazing angles. Keep the centre.')
  await wait('Matched light')
  console.log(await panel.locator('.st-variations').innerText())
  check(await panel.locator('.st-variations').evaluate(n => n.getBoundingClientRect().bottom <= innerHeight &&
    n.scrollWidth <= n.clientWidth && n.querySelectorAll('canvas').length === 2), 'both cards and costs fit the handheld')
  assert.equal(await source(),initial)
  check(await status.evaluate(n => n.getBoundingClientRect().top >= n.closest('.st-body').getBoundingClientRect().top) &&
    await baseCanvas.evaluate(n => n.getBoundingClientRect().top >= n.closest('.st-body').getBoundingClientRect().top),
    'feedback and full paint panel stay visible')
  await capture('compare',1280,800)
  await click('Choose A')
  const firstSource = previous
  await ask('Halve the edge intensity. Keep the centre.', 'Refine')
  await wait('Matched light')
  check(turns.at(-1).source === firstSource && turns.at(-1).brief.includes('ndotv between'), 'refinement uses A and retains the lock')
  check(await panel.getByText('Selected A · Trim + box locked',{exact:true}).isVisible(),'selection reports the box lock')
  await capture('refine',1280,800)
  await click('Choose B')
  await page.evaluate(() => {
    const wb = engine.workbench
    const preview = wb.previewMaterial
    wb.previewMaterial = async () => {
      wb.previewMaterial = preview
      throw Error('Temporary preview failure')
    }
  })
  await click('Apply')
  await wait('Temporary preview failure')
  check(await source() === initial && await panel.getByRole('button',{name:'Apply',exact:true}).isEnabled(), 'failed Apply keeps the choice for retry')
  await click('Apply')
  await wait('Unsaved')
  check((await source()).includes(variations[1].alternative),'explicit apply changes live source')
  const saved = await page.evaluate(()=>localStorage.getItem('voxelwright.material.body-coupe'))
  const history = [initial, await source()]
  for (let i = 2; i <= 10; i++) {
    await click('Compare')
    await wait('Send to')
    await ask('Replay '+i)
    await wait('Matched light')
    assert.equal(turns.at(-1).source, history.at(-1))
    assert.match(turns.at(-1).brief,/ndotv between/)
    await click('Choose A')
    await click('Apply')
    await wait('Unsaved')
    history.push(await source())
    assert.equal(history.at(-1),previous)
    assert.equal(await page.evaluate(()=>resources.size),0)
  }
  const end = await pixel()
  await click('Save')
  await wait('Saved on')
  for (const expected of history.slice(0,-1).reverse()) {
    await click('Undo')
    assert.equal(await source(),expected)
  }
  assert.deepEqual(await pixel(),before)
  await page.context().setOffline(true)
  await click('Reopen')
  await wait('Reopened')
  assert.deepEqual(await pixel(),end)
  check(await source() === history.at(-1),'ten accepted edits, protected panels, full undo and offline restore')
  await page.context().setOffline(false)
  // Exercise the same scoped Bridge and editor against a GPU limit. Only the
  // thread's replies are synthetic. Read the shown pixels, not a pass flag.
  const budget = panel.getByLabel('GPU budget in ms')
  const apply = panel.getByRole('button',{name:'Apply',exact:true})
  const inspect = async brief => {
    await panel.getByLabel('Shader request').fill(brief)
    await click('Ask Studio')
  }
  const images = () => panel.locator('.st-variations canvas').evaluateAll(nodes => nodes.map(n => n.toDataURL()))
  async function matched(name) {
    const pair = await images()
    check(pair.length === 2 && pair[0] !== pair[1], name + ' has two different readbacks')
    if (frames) pair.forEach((png,i) => writeFileSync(join(frames,name + (i ? '-proposed' : '-approved') + '.png'),
      Buffer.from(png.split(',')[1], 'base64')))
    console.log(await panel.locator('.st-compare').innerText())
    return pair
  }
  await page.evaluate(saved=>localStorage.setItem('voxelwright.material.body-coupe',saved),saved)
  await click('Reopen')
  await click('Undo')
  await click('Undo')
  assert.equal(await source(),initial)
  await click('Compare')
  await wait('Send to')
  await lockCentre()
  check(await page.evaluate(async source => {
    const { inspectBudget } = await import('/page/shader-comparison.ts')
    const adapter = await navigator.gpu.requestAdapter()
    const device = await adapter.requestDevice() // Deliberately omit optional timestamps.
    try {
      const paint = { source, instances:{ coupe:{} } }
      const result = await inspectBudget(device,'coupe',paint,paint,new AbortController().signal)
      return result.cost === null && result.unsupported?.includes('timestamps') && result.poses.length === 3
    } finally { device.destroy() }
  }, initial), 'untimed WebGPU device still shows previews but cannot verify a GPU budget')
  const originalRevision = await revision()
  await click('Budget')
  await wait('Panel draw')
  await budget.fill('0.0001')
  await inspect('Fade to teal at the edges. Preserve the centre.')
  await panel.getByText(/Over budget/).waitFor({timeout:10000})
  check(await apply.isDisabled() && await revision() === originalRevision, 'over-budget proposal retains approved paint')
  await capture('rejected',1280,800)
  await budget.fill('')
  await click('Ask Studio')
  await wait('positive GPU budget')
  check(await apply.isDisabled() && !(await images()).length && !await panel.getByText(/Warm GPU/).count(),
    'failed retry clears stale frames and costs')
  await budget.fill('1')
  await click('Ask Studio')
  await panel.getByText(/Within budget/).waitFor({timeout:10000})
  const paintPair = await matched('paint')
  const strip = (x, y, w, h) => panel.locator('.st-variations canvas').evaluateAll((nodes, rect) =>
    nodes.map(n => [...n.getContext('2d').getImageData(...rect).data]), [x,y,w,h])
  const [centre, preserved] = await strip(330,252,200,8)
  assert.deepEqual(preserved,centre)
  const [trim] = await strip(60,176,20,160)
  check(new Set(trim).size > 10 && turns.at(-1).brief.includes('ndotv between'), 'actual lock range sent and selected pixels intact')
  await click('Tilt')
  const tilt = await matched('paint-tilt')
  check(tilt[0] !== paintPair[0] && tilt[1] !== paintPair[1], 'both paint previews turn under a new light')
  await click('Relight')
  const relit = await matched('paint-relit')
  check(relit[0] !== tilt[0] && relit[1] !== tilt[1], 'paint responds to lighting at fixed tilt')
  await capture('paint-budget',1280,800)
  check(await panel.locator('.st-lock:visible').count() === 2 &&
    await budget.evaluate(n => getComputedStyle(n).colorScheme === 'dark') &&
    await panel.getByText('Inspect program').evaluate(n => n.getBoundingClientRect().bottom <= innerHeight),
    'both paint previews show the box and the dark budget panel fits at 1280 × 800')
  await click('Apply')
  await wait('Panel draw')
  const accepted = await source()
  check((await images())[0] === paintPair[1] && accepted !== initial, 'Apply reproduces the measured paint')
  await click('Save')
  await wait('Saved on')
  await click('Undo')
  await wait('Panel draw')
  check((await images())[0] === paintPair[0] && await source() === initial, 'undo restores exact paint')
  await page.context().setOffline(true)
  await click('Reopen')
  await wait('Panel draw')
  check((await images())[0] === paintPair[1] && await source() === accepted, 'offline replay of the approved expression')
  await page.context().setOffline(false)
  await click('Compare')
  await wait('Send to')
  await lockCentre()
  await page.evaluate(() => localStorage.setItem('voxelwright.material.panel-blur', '{'))
  await click('Blur')
  await wait('Two passes')
  check(!await panel.locator('.st-lock').count() && !(await status.innerText()).includes('Box locked') &&
    await panel.getByText('Blur recovery copy').isVisible(), 'blur opens independently of the paint lock and damaged save')
  const originalBlur = await source()
  await inspect('Soften the paint with an eight pixel radius.')
  await panel.getByText(/Within budget/).waitFor({timeout:10000})
  check(turns.at(-1).target.name === 'radius' && await source() === originalBlur, 'effect scope locks both taps and graph edges')
  await click('Apply')
  await wait('8 px radius')
  const wide = await source()
  check(wide === originalBlur.replace('= 2 }','= 8 }'), 'only the radius changed')
  await budget.fill('0.0001')
  await click('Try 4 px')
  await panel.getByText(/Over budget/).waitFor({timeout:10000})
  check(await apply.isDisabled() && await source() === wide, 'a saving can still exceed the GPU budget')
  await budget.fill('1')
  const soft = await matched('blur')
  // The first fully painted column beside trim should match the flat interior.
  for (const line of await strip(125,260,20,1)) {
    check(line.slice(0,3).every((v,i) => Math.abs(v-line[76+i]) <= 3), 'no trim halo inside the paint')
  }
  for (const edge of await strip(60,176,20,160)) assert.deepEqual(edge,trim)
  check(await panel.evaluate(n => n.scrollWidth <= n.clientWidth &&
    n.querySelector('[aria-live]').getBoundingClientRect().bottom <= innerHeight), 'filter preserves original sRGB trim and verdict fits handheld')
  check(await apply.isEnabled() && await panel.getByText(/Consistently faster/).count(), 'half radius wins paired draws and fits')
  await capture('blur-budget',1280,800)
  await click('Tilt')
  const turned = await matched('blur-tilt')
  check(soft[0] !== turned[0] && soft[1] !== turned[1], 'both filtered images respond to movement and light')
  await click('Relight')
  const light = await matched('blur-relit')
  check(light[0] !== turned[0] && light[1] !== turned[1], 'filter responds to lighting at fixed tilt')
  await capture('blur-relit',1600,1000)
  await page.setViewportSize({width:1280,height:800})
  await click('Apply')
  await wait('4 px radius')
  check((await images())[0] === soft[1], 'Apply reproduces both passes')
  await click('Save')
  await wait('Saved on')
  check(await page.evaluate(() => localStorage.getItem('voxelwright.material.panel-blur') === '{'),
    'saving the recovered blur retains the unreadable original')
  await click('Undo')
  await wait('8 px radius')
  check((await images())[0] === soft[0], 'undo restores the wide filter')
  await page.context().setOffline(true)
  await click('Reopen')
  await wait('4 px radius')
  check((await images())[0] === soft[1] && await source() === originalBlur.replace('= 2 }','= 4 }'), 'saved two-pass effect replays offline')
  await page.context().setOffline(false)
  await click('Controls')
  check(await source() === accepted && await page.evaluate(()=>resources.size === 0), 'blur history leaves paint and GPU allocations intact')
  await page.evaluate(saved=>localStorage.setItem('voxelwright.material.body-coupe',saved),saved)
  console.log('peak live comparison allocations', await page.evaluate(()=>window.peak))
  check(await page.evaluate(()=>window.peak > 0 && window.peak <= 16),'one offscreen stage at a time')
  await click('Compare')
  await wait('Send to')
  await ask('Wait')
  const until = Date.now()+3000
  while (!delayed && Date.now()<until) await page.waitForTimeout(20)
  assert.ok(delayed)
  await page.locator('[data-tab=threads]').click()
  await page.waitForTimeout(350)
  await page.locator('[data-tab=lab]').click()
  check((await delayed('inspect')).brief.startsWith('Wait'),'watching Threads keeps the pending comparison active')
  await click('Discard')
  while (Date.now()<until && await Promise.resolve().then(()=>delayed('inspect')).then(()=>true,()=>false)) await page.waitForTimeout(20)
  await assert.rejects(async()=>delayed('inspect'),/Unknown/)
  check(await page.evaluate(()=>resources.size === 0), 'discard cancels outstanding work and releases comparison allocations')
  await click('Reopen')
  await wait('Reopened')
  await click('Clear preview')
  check(await revision() === null, 'clear returns to stock paint')
  await click('Select body')
  check(await source() === edited, 'reselect resumes the local document')
  await page.evaluate(() => {
    localStorage.removeItem('voxelwright.material.body-coupe')
    localStorage.setItem('voxelwright.material.body-metallic', '{')
    localStorage.setItem('voxelwright.material.recovery:body-metallic', 'bad')
  })
  await click('Reopen')
  await wait('Missing material')
  check(await source() === edited, 'a deleted save cannot silently replace the live edit')
  await click('Graph')
  await page.evaluate(()=>engine.workbench.setHuskDisplay(true,'metallic'))
  await click('Bypass')
  await wait('Surface changed')
  check(await revision() === null, 'stale selection cannot touch replacement mesh')
  await click('Select body')
  await wait('recovery copy')
  await click('Save')
  await wait('Saved on')
  check(await page.evaluate(() => localStorage.getItem('voxelwright.material.body-metallic') === '{' &&
    localStorage.getItem('voxelwright.material.recovery:body-metallic') === 'bad' &&
    !!localStorage.getItem('voxelwright.material.recovery:recovery:body-metallic')), 'damaged original and recovery saves are preserved beside a usable copy')
  // Interactive missing-timestamp UI & mobile 390x844 layout fit (#1672).
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => {
    const f = engine.gpu.device.features
    window.__realHasTs = f.has.bind(f)
    f.has = k => k === 'timestamp-query' ? false : window.__realHasTs(k)
  })
  await click('Compare')
  await panel.locator('canvas').first().waitFor({ timeout: 5000 })
  await lockCentre()
  check(await panel.evaluate(n => n.scrollWidth <= n.clientWidth), 'Compare fits 390x844 mobile viewport')
  await ask('Replay untimed')
  await wait('Matched light')
  const untimedCompareText = await panel.locator('.st-variations').innerText()
  check(untimedCompareText.includes('ms wall') && !untimedCompareText.includes('ms GPU'), 'untimed Compare labels wall time honestly')
  await click('Budget')
  await wait('Panel draw')
  check(await panel.evaluate(n => n.scrollWidth <= n.clientWidth), 'Budget fits 390x844 mobile viewport')
  await budget.fill('1')
  await inspect('Fade to teal at the edges. Preserve the centre.')
  await panel.getByText(/does not support GPU timestamps/).waitFor({ timeout: 10000 })
  check(await apply.isDisabled() && await panel.getByText(/Warm GPU unavailable/).count() === 2,
    'untimed Budget UI shows previews, Warm GPU unavailable and disables Apply')
  await page.evaluate(() => { engine.gpu.device.features.has = window.__realHasTs })
  check(!errors.length && await page.evaluate(()=>!engine.gpu.faults.length), 'no page errors or GPU faults')
  await page.close()

  // macOS WebKit (WKWebView Metal-3) Shader Studio + road-runoff verification (#1672).
  const wkSkip = webkitAvailable()
  if (wkSkip) {
    console.log('  skip WebKit verification:', wkSkip)
  } else {
    let wk
    try {
      const wkUrl = server.url + '/city?stage=workbench&headless=0&taa=0&scale=1&fly=0&people=0&fire=0&sound=0&hour=12&studio=1#studio=' +
        encodeURIComponent(bridge.url) + '&secret=' + encodeURIComponent(bridge.secret) + '&session=wk_shader_editor'
      const origT3 = bridge.t3.get
      bridge.t3.get = () => ({ subscribe() { return () => {} }, ...origT3() })
      wk = await openWebKit(wkUrl, { width: 1280, height: 800 })
      const wkBooted = await wk.until(() => Boolean(globalThis.engine?.studio && globalThis.engine?.workbench?.setHuskDisplay), 45000)
      check(wkBooted, 'WebKit boots Workbench and Shader Studio')
      for (let i = 0; i < 40 && !bridge.hub.getSession('wk_shader_editor'); i++) await new Promise(r => setTimeout(r, 100))
      const wkSession = bridge.hub.getSession('wk_shader_editor')
      assert.ok(wkSession, 'WebKit Studio session connected to Bridge')
      await wkSession.control.releaseHuman('*')
      const wkRes = await wk.evaluate(async () => {
        const { workbench: wb, march } = engine
        await wb.setHuskDisplay(true, 'coupe')
        const [x,y,z] = march.tubeLights.stageCenter.map(v => v/10)
        await wb.setCamera({ at: [x+4,y+2.1,z+6], lookAt: [x+1.65,y+.75,z-1] })
        for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame)
        Object.defineProperty(engine.studio.ctx, 'conversation', { value: { threadId: 'wk-paint', title: 'WebKit paint', environmentId: 'local' } })
        const waitUntil = async (fn, ms = 20000, label = 'cond') => {
          const end = Date.now() + ms
          while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 40)) }
          throw new Error('Timeout ' + label + '; status=' + document.querySelector('.st-shader [role=status]')?.textContent)
        }
        const clickBtn = async (root, text) => {
          const btn = [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === text)
          if (!btn || btn.disabled) throw new Error('Missing/disabled button ' + text)
          btn.click()
          await waitUntil(() => document.querySelector('.st-shader')?.getAttribute('aria-busy') !== 'true', 20000, 'idle ' + text)
        }
        document.querySelector('[data-tab=lab]')?.click()
        await new Promise(r => setTimeout(r, 80))
        ;[...document.querySelectorAll('.st-pill')].find(p => p.textContent?.includes('Shader Studio'))?.click()
        const p = await waitUntil(() => document.querySelector('.st-shader'), 10000, '.st-shader')
        await clickBtn(p, 'Select body')
        await waitUntil(() => p.querySelector('[role=status]')?.textContent?.includes('Live preview'), 15000, 'Live preview')
        const before = await wb.inspectMaterial(450/1280, 440/800)
        await clickBtn(p, 'Source')
        const sf = p.querySelector('textarea[aria-label="Layer source"]')
        sf.value = sf.value.replace('tint_color * detail', 'color(0.03, 0.62, 0.94) * detail')
        await clickBtn(p, 'Apply source')
        const blue = await wb.inspectMaterial(450/1280, 440/800)
        await clickBtn(p, 'Save')
        await waitUntil(() => p.querySelector('[role=status]')?.textContent?.includes('Saved'), 5000, 'Saved')
        await clickBtn(p, 'Undo')
        const undone = await wb.inspectMaterial(450/1280, 440/800)
        // Untimed WebKit device check (fresh adapter without timestamp-query)
        const ua = await navigator.gpu.requestAdapter()
        const ud = await ua.requestDevice()
        let untimedOk = false
        try {
          const { inspectBudget } = await import('/page/shader-comparison.ts')
          const paint = { source: p.querySelector('pre')?.textContent, instances: { coupe: {} }, protectedTargets: [], resources: {} }
          const r = await inspectBudget(ud, 'coupe', paint, paint, new AbortController().signal)
          untimedOk = r.cost === null && Boolean(r.unsupported?.includes('timestamps')) && r.poses.length === 3
        } finally { ud.destroy() }
        // Budget paint + Blur 8 -> 4 px on WebKit
        await clickBtn(p, 'Budget')
        await waitUntil(() => p.querySelector('[role=status]')?.textContent?.includes('Panel draw'), 20000, 'Budget open')
        const lim = p.querySelector('input[aria-label="GPU budget in ms"]')
        const req = p.querySelector('input[aria-label="Shader request"]')
        lim.value = '0.0001'; lim.dispatchEvent(new Event('input'))
        req.value = 'Fade to teal at edges.'
        await clickBtn(p, 'Ask Studio')
        await waitUntil(() => p.textContent?.includes('Over budget'), 25000, 'Over budget')
        const overDisabled = [...p.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Apply')?.disabled === true
        lim.value = '2'; lim.dispatchEvent(new Event('input'))
        await clickBtn(p, 'Ask Studio')
        await waitUntil(() => p.textContent?.includes('Within budget'), 25000, 'Within budget')
        await clickBtn(p, 'Apply')
        await waitUntil(() => p.querySelector('[role=status]')?.textContent?.includes('Panel draw'), 20000, 'Apply paint')
        await clickBtn(p, 'Blur')
        await waitUntil(() => p.querySelector('[role=status]')?.textContent?.includes('Two passes'), 25000, 'Blur open')
        p.querySelector('input[aria-label="Shader request"]').value = 'Soften to 8 px'
        await clickBtn(p, 'Ask Studio')
        await waitUntil(() => p.textContent?.includes('Within budget'), 30000, 'Blur 8px')
        await clickBtn(p, 'Apply')
        await waitUntil(() => p.querySelector('[role=status]')?.textContent?.includes('8 px radius'), 25000, 'Blur 8px applied')
        await clickBtn(p, 'Try 4 px')
        await waitUntil(() => p.textContent?.includes('Within budget'), 30000, 'Blur 4px')
        const blurFast = p.textContent?.includes('Consistently faster')
        const blurFits = p.scrollWidth <= p.clientWidth
        return {
          blueOk: blue.after[2] > blue.after[0],
          undoOk: JSON.stringify(undone.after) === JSON.stringify(before.after),
          untimedOk, overDisabled, blurFast, blurFits,
          faults: engine.gpu.faults,
        }
      })
      check(wkRes.blueOk && wkRes.undoOk, 'WebKit live source edit, save and exact pixel undo')
      check(wkRes.untimedOk && wkRes.overDisabled, 'WebKit untimed device refuses budget and over-budget disables Apply')
      check(wkRes.blurFast && wkRes.blurFits && !wkRes.faults.length, 'WebKit 2-pass blur 8->4 px wins paired GPU timestamps with zero faults')
    } finally {
      wk?.close()
    }
  }
  console.log('shader-editor:', count, 'passed')
} finally {
  await browser.close()
  await bridge.close()
  server.stop()
  rmSync(dir, { recursive: true, force: true })
}

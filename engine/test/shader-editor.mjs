// Drive the interactive drawer with a fixed camera and no temporal jitter.
// The inspector reads the selected opaque fragment before scene lighting.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStudioBridge } from '../studio/bridge.mjs'
import { loadExampleShader } from '../shader/examples/index.ts'
import { coupe } from './fixtures/shader/coupe.mjs'
import { chrome, serve } from './kit.mjs'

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
  const wait = text => status.filter({hasText:text}).waitFor({timeout:5000})
  const source = () => panel.locator('pre').textContent()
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
  check(!errors.length && await page.evaluate(()=>!engine.gpu.faults.length), 'no page errors or GPU faults')
  console.log('shader-editor:', count, 'passed')
} finally {
  await browser.close()
  await bridge.close()
  server.stop()
  rmSync(dir, { recursive: true, force: true })
}

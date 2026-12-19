// Headless brand assets and delivery. ffmpeg and ffprobe exercise the actual WebPs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createHttp } from '../../../engine/factory/server.mjs'
import { autoStoreHtml } from '../places/sf/auto-store-ui.ts'
import { STORE_CARS } from '../places/sf/auto-stores.ts'
import { BRAND_IDS, brandForBake, brandForCar, brandForCarName, brandForVehicle } from '../../../engine/page/brands.ts'
import { carModels } from '../../../engine/page/summon.ts'
import { brandForCar as atlasBrandForCar } from '../../../engine/sf/badges.mjs'
import { loaderPage } from '../../../engine/sf/loading-page.mjs'

const engine = new URL('../../../engine/', import.meta.url)
const brandsDir = new URL('page/brands/', engine)
const types = [['icon', 256, 18], ['badge', 512, 48]]

test('Valet, library and Podium car identifiers resolve to the expected brands', () => {
  const expected = {
    saloon: 'marconi', polygon: 'marconi', patrol: 'caliber', caliber_hawk: 'caliber',
    suv: 'richter', pious: 'kensho', rove: 'kensho', hoshi_wrt: 'hoshi',
    steiner: 'steiner', furia: 'toro', toro_furia_60: 'toro', adler: 'adler', valor_duelist: 'valor',
    scooter: null, paymo: 'jager', coupe: null, kart: null,
    streetcar: null, bus: null, trolley: null, 'cable-car': null,
  }
  for (const [id, displayName] of Object.entries(carModels)) {
    const brand = brandForCar(id)
    assert.equal(brand?.id ?? null, expected[id], id)
    assert.equal(brand?.id ?? null, atlasBrandForCar(id), id)
    assert.equal(brandForCarName(displayName), brand, displayName)
    if (!brand) continue
    for (const [type] of types) {
      assert.equal(brand[`${type}Url`], new URL(`${brand.id}-${type}.webp`, brandsDir).href)
      assert.ok(readFileSync(new URL(brand[`${type}Url`])).length > 0)
    }
  }
  assert.equal(carModels.paymo, 'Jäger T-Pose')
  assert.equal(brandForCar('paymo')?.name, 'Jäger')
  assert.equal(brandForCarName('JA\u0308GER T-Pose'), brandForCar('jager_t_pose'))
  assert.equal(brandForVehicle({ modelId: 'paymo', name: 'PayMo' })?.id, 'jager')
  for (const id of BRAND_IDS) assert.equal(brandForCar(`${id}_test`)?.id, id)
  assert.equal(brandForBake('car/2/hoshi_wrt.json', 'Workshop bake')?.id, 'hoshi')
  assert.equal(brandForBake('car/car.json', 'Richter K3')?.id, 'richter')
  assert.equal(brandForBake('car/kart.json', 'Racing kart'), null)
  assert.equal(brandForCarName('Valorous kart'), null)
  assert.equal(brandForVehicle({ modelId: 'saloon', name: 'yellow taxi' })?.id, 'marconi')
  assert.equal(brandForVehicle({ modelId: 'patrol', name: 'pearl white Caliber Interceptor' })?.id, 'caliber')
})

const luminance = (rgb) => rgb.reduce((sum, value, i) => {
  const s = value / 255
  const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  return sum + linear * [0.2126, 0.7152, 0.0722][i]
}, 0)
const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
const gray = (value) => luminance([value, value, value])

test('all brand WebPs keep a visible silhouette at UI size on light and dark enclosures', () => {
  const css = [
    ['page/index.html', '.car-brand-mark'],
    ['factory/public/app.css', '#brand-preview'],
  ].map(([file, selector]) => {
    const style = readFileSync(new URL(file, engine), 'utf8').split(`${selector} {`)[1].split('}')[0]
    const well = Number.parseInt(/background: #([0-9a-f]{2})\1\1\b/.exec(style)?.[1], 16)
    const rim = /box-shadow: 0 0 0 1px rgb\((\d+) \1 \1 \/ ([\d.]+)\)/.exec(style)
    assert.ok(Number.isFinite(well) && rim, `${file} has a solid well and a rim`)
    return { well, rim: Number(rim[1]), opacity: Number(rim[2]) }
  })
  for (const { well, rim, opacity } of css) {
    // The dark well separates the mark from a light enclosure. On dark enclosures the rim defines its edge.
    assert.ok(contrast(gray(well), gray(238)) >= 3)
    assert.ok(contrast(gray(well), gray(rim * opacity + 20 * (1 - opacity))) >= 2)
  }
  for (const id of BRAND_IDS) for (const [type, size, drawSize] of types) {
    const file = fileURLToPath(new URL(`${id}-${type}.webp`, brandsDir))
    const dimensions = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
      'stream=codec_name,width,height', '-of', 'json', file], { encoding: 'utf8' })
    assert.deepEqual(JSON.parse(dimensions).streams, [{ codec_name: 'webp', width: size, height: size }], file)
    const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${drawSize}:${drawSize}:flags=lanczos`,
      '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'])
    assert.equal(pixels.length, drawSize ** 2 * 4)
    for (const { well } of css) {
      let clear = 0, visible = 0, transparent = 0
      const bg = gray(well)
      for (let i = 0; i < pixels.length; i += 4) {
        const alpha = pixels[i + 3] / 255
        if (alpha === 0) transparent++
        if (alpha < 0.5) continue
        visible++
        const rgb = [pixels[i], pixels[i + 1], pixels[i + 2]].map((value) => well + (value - well) * alpha)
        if (contrast(luminance(rgb), bg) >= 3) clear++
      }
      assert.ok(transparent > 0, `${id} ${type} has transparent pixels`)
      // At least a quarter of the emblem's silhouette reads at 3:1, with a minimum area for very thin marks.
      assert.ok(clear >= Math.max(visible / 4, (drawSize / 4) ** 2),
        `${id} ${type} has ${clear}/${visible} visible pixels at 3:1 in its well`)
    }
  }
})

test('showroom model cards and the SF loading reel reference the correct assets', () => {
  const html = autoStoreHtml()
  for (const { model } of STORE_CARS) {
    const row = html.split(`value="${model}">`)[1].split('</label>')[0]
    const brand = brandForCar(model)
    if (brand) assert.ok(row.includes(brand.iconUrl), model)
    else assert.doesNotMatch(row, /<img/, model)
  }
  const loader = loaderPage({ root: fileURLToPath(engine), name: 'San Francisco', release: '', put() {}, say() {} })
  assert.match(loader, /"feature":\{"name":"Richter K3","badge":"\.\.\/page\/brands\/richter-badge\.webp"\}/)
})

test('Car Factory serves the metallic WebP for each shipped brand', async () => {
  const hosts = new Set()
  const server = createServer(createHttp({}, { hosts }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const host = `127.0.0.1:${server.address().port}`
  hosts.add(host)
  try {
    for (const id of BRAND_IDS) {
      const res = await fetch(`http://${host}/api/brands/${id}/preview`)
      assert.equal(res.status, 200, id)
      assert.equal(res.headers.get('content-type'), 'image/webp', id)
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), readFileSync(new URL(brandForCar(id).badgeUrl)), id)
    }
    const res = await fetch(`http://${host}/api/brands/unbranded/preview`)
    assert.equal(res.status, 404)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

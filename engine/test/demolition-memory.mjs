// Companion to the play gate. The phone harness samples CDP worker heaps and
// Wasm memories. Run separately from the page timing and screenshot passes.
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { staleLinkedDist } from '../perf/dist-guard.mjs'
import { arg, here } from './kit.mjs'
import { demolitionShots, prepareDemolition, startDemolition } from './demolition-sites.mjs'
import { evaluatePhoneBudget, launchPhoneSession, printSummaryTable, sleep, summarizeSamples } from './phone-memory.mjs'

const scene = arg('scene', 'tower'), shots = demolitionShots(scene)
const dist = resolve(here, arg('dist', process.env.ENGINE_SF_DIST) || 'dist-sf')
const staleDistWarning = staleLinkedDist(dist, join(here, '..'))
if (staleDistWarning) console.error(`WARNING: ${staleDistWarning}`)
const session = await launchPhoneSession({ dist, captureAnomalies: false })
const { page, samples, state } = session
const stop = () => void session.close().finally(() => process.exit(1))
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, stop)
try {
  session.startSampler(1000)
  const device = await session.openSf({ enterCity: true })
  await prepareDemolition(page, shots)
  const before = await session.mark('before firing')
  const start = await page.evaluate(() => globalThis.engine.combat.state().rocket.fired)
  state.phase = 'firing'
  await page.evaluate(startDemolition, shots)
  await page.waitForFunction(n => globalThis.engine.combat.state().rocket.fired >= n, start + shots.length, { timeout: 45000 })
  state.phase = 'after firing'
  await sleep(30000)
  const volley = await page.evaluate(() => globalThis.__stopDemolition())
  await session.stopSampler()
  const last = await session.sampleOnce()
  const rows = summarizeSamples(samples, before)
  printSummaryTable(rows)
  const told = await session.readTold()
  const verdict = evaluatePhoneBudget({ rows, workers: last.perWorker, told, errors: session.errors })
  const json = arg('json', '')
  if (json) writeFileSync(json, JSON.stringify({ scene, staleDistWarning, device, volley, rows, verdict, samples }))
  console.log(`${volley.fired} rockets, ${volley.blasts} explosions, ${verdict.failures.length} of ${verdict.checks.length} memory checks failed`)
  if (!verdict.ok || volley.fired !== shots.length || volley.blasts < 25) process.exitCode = 1
} finally {
  await session.close()
}

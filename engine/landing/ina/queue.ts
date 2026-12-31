// Runs a chain of this lane's GPU-bound steps on one turn (#423). Every tool here that opens a browser to draw
// waits its turn on the machine's GPU (test/kit.mjs `turn`); when other lanes' checks hold the turns for half an
// hour, each step of a chain would queue again behind them. This waits once, then runs the steps one after another
// with the turn held (they are told they have it).
//
//   node landing/ina/queue.ts "node landing/ina/cull.mjs" "node landing/ina/shoot.mjs --name r7" ...
import { spawn } from 'node:child_process'
import { turn } from '../../test/kit.mjs'
import type { TurnOptions } from '../../sf/shapes.ts'

const began = Date.now()
const back = await turn({ maxMs: 5400_000 } as TurnOptions)
console.log(`a turn after ${Math.round((Date.now() - began) / 1000)} s`)
for (const step of process.argv.slice(2)) {
  const at = Date.now()
  const status = await new Promise<number>((resolve) => {
    const child = spawn('/bin/sh', ['-c', step], { stdio: 'inherit', env: process.env })
    child.on('exit', (code) => resolve(code ?? 1))
    child.on('error', () => resolve(1))
  })
  console.log(`[${status === 0 ? 'ok' : `failed ${status}`}, ${Math.round((Date.now() - at) / 1000)} s] ${step}`)
}
back()
process.exit(0)

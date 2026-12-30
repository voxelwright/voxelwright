// Runs one command holding every GPU turn (test/kit.mjs `quiet`), so a panel render draws alone (#450). What it starts
// is told it has a turn (ENGINE_TURN), so its own shot.ts does not wait on this one.
//   node bay/quiet.ts <command> [args...]
import { spawn } from 'node:child_process'
import { quiet } from '../test/kit.mjs'

const [cmd, ...args] = process.argv.slice(2)
if (!cmd) { console.error('usage: node bay/quiet.ts <command> [args...]'); process.exit(2) }
// (kit.mjs is JavaScript, and what is inferred of its options leaves the time limit out.)
const back = await quiet({ maxMs: 5400_000 } as { idle?: () => Promise<void>; /** Milliseconds. */ maxMs?: number })
const began = Date.now()
const status = await new Promise<number>((resolve) => {
  const child = spawn(cmd, args, { stdio: 'inherit', env: process.env })
  child.on('exit', (code) => resolve(code ?? 1))
  child.on('error', () => resolve(1))
})
back!() // `quiet` gives up, and returns null, only for a caller that passes `within`
console.log(`quiet: ${cmd} held the GPU ${Math.round((Date.now() - began) / 1000)} s, exit ${status}`)
process.exit(status)

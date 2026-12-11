// A stand-in stage program for engine/test/factory.mjs: copies its input, or writes an assembler's outputs (its car.json records
// CAR_MM and the VW_BADGE it was handed).
// FACTORY_TEST_FAIL=<mode> makes that mode exit 1, to test a failing stage.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [mode, src, dst] = process.argv.slice(2)
if (process.env.FACTORY_TEST_FAIL === mode) {
  if (mode === 'assemble') {
    // As the assembler fails: the stage's own log, and a line naming it.
    mkdirSync(join(dst, 'work', 'logs'), { recursive: true })
    writeFileSync(join(dst, 'work', 'logs', 'wheels.log'), "Traceback (most recent call last):\nKeyError: 'front'\n")
    console.log('  views            476 ms')
    console.error(`node wheels failed (exit 1) after 5 ms; its outputs are removed. Log: ${join(dst, 'work', 'logs', 'wheels.log')}`)
  } else console.error(`${mode}: failing on purpose`)
  process.exit(1)
}
if (mode === 'assemble') {
  mkdirSync(join(dst, 'work', 'pics'), { recursive: true })
  copyFileSync(src, join(dst, 'car.glb'))
  writeFileSync(join(dst, 'car.json'), JSON.stringify({ lengthMm: Number(process.env.CAR_MM), badge: process.env.VW_BADGE ?? null }))
  writeFileSync(join(dst, 'gate.json'), JSON.stringify({ pass: { body_whole: true, wheels_round: false } }))
  writeFileSync(join(dst, 'work', 'pics', 'car-side.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'))
} else copyFileSync(src, dst)
console.log(`${mode}: ok`)

#!/usr/bin/env node
// The trailer rig's one command. A production is a folder outside git: film.json, shots/, lib/, takes/, cut/, sound.py.
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FPS, count, cut, finish, inspect, run, take, type Plan } from './edit.ts'

/** What a take left: a film, or a picture if it had one frame. */
export type Film = { take: string; frames: number; mb: number; sheet: string; still?: undefined } | { still: string }
/** What the film set (set.ts) answers. Here and not there, because set.ts is checked with the page's globals. */
export interface SetAnswer { seconds: number; ok?: string; value?: unknown; films?: Film[]; error?: string }
/** `.set.json`: how to reach the film set that is open. */
export interface SetState { port: number; pid: number; dist: string }

const HERE = dirname(fileURLToPath(import.meta.url))
const HELP = `usage: node .agents/skills/trailer/rig/film.ts <command> <production> …
  new <production>                       a new production from the example
  start <production> --dist <build>      opens the film set on a built city (holds a GPU turn; closes itself after 20 idle minutes)
        --code <checkout>                with that checkout's own code over the build's (no build of its own needed: edit, then "reopen")
  shoot <production> <shot.js>…          films shots/<shot.js>; its first line may name files to put before it: // with street.inc.js
  lib | reopen | stop <production>       loads the helpers again | loads the page again | closes the set
  frames <production> <take> <s>…        tiles those seconds of a take, full detail: --cols 2 --width 960
  keep <production> <take> [as]          the take the edit uses, copied to takes/keep
  cut <production>                       cut/picture.mp4 from film.json, and cut/joins.jpg: both sides of every cut
  overlay <production> [id] [frame…]     draws the overlays; with frames, only those, to look at
  finish <production> <out.mp4>          the film, with cut/master.wav and the overlays in
  check <production> <out.mp4>           standing or leaping pictures, length, colour, loudness; and a sheet of every half second
`
const [command, folder, ...rest] = process.argv.slice(2)
const flag = (name: string, other?: string) => { const i = rest.indexOf(`--${name}`); return i < 0 ? other : rest.splice(i, 2)[1] }
const fail: (words: string) => never = (words) => { console.error(words); process.exit(1) }
if (!command || !folder) { process.stdout.write(HELP); process.exit(command && command !== 'help' && command !== '--help' ? 1 : 0) }
const dir = resolve(folder), state = join(dir, '.set.json')

const ask = (path: string, body = '') => new Promise<SetAnswer>((ok, no) => {
  if (!existsSync(state)) return no(new Error('the film set is not open: film.ts start'))
  const req = request({ host: '127.0.0.1', port: (JSON.parse(readFileSync(state, 'utf8')) as SetState).port, path, method: 'POST' }, (res) => { let s = ''; res.on('data', (c) => { s += c }); res.on('end', () => { const r: SetAnswer = JSON.parse(s); if (r.error) no(new Error(r.error)); else ok(r) }) })
  req.on('error', (err: NodeJS.ErrnoException) => no(err.code === 'ECONNREFUSED' ? new Error('the film set has closed: film.ts start') : err)); req.end(body)
})
/** A shot's text with the files its first line names before it. */
const script = (file: string) => {
  const text = readFileSync(join(dir, 'shots', file), 'utf8'), names = text.match(/^\/\/ with (.+)/)?.[1].split(/[\s,]+/).filter(Boolean) ?? []
  return [...names.map((n) => readFileSync(join(dir, 'shots', n), 'utf8')), text].join('\n')
}
const tile = (files: (string | [film: string, second: string | number])[], out: string, cols: number, width: number) => {
  const w = Math.round(width / 2) * 2, h = Math.round(w * 9 / 32) * 2, at = files.map((_, i) => `${(i % cols) * w}_${Math.floor(i / cols) * h}`).join('|')
  const each = files.map((_, i) => `[${i}:v]scale=${w}:${h}[v${i}]`).join(';'), all = files.map((_, i) => `[v${i}]`).join('')
  run('ffmpeg', ['-v', 'error', '-y', ...files.flatMap((f) => (Array.isArray(f) ? ['-ss', String(f[1]), '-i', f[0]] : ['-i', f])), '-filter_complex', files.length > 1 ? `${each};${all}xstack=inputs=${files.length}:layout=${at}:fill=black[o]` : `[0:v]scale=${w}:${h}[o]`, '-map', '[o]', '-frames:v', '1', '-q:v', '2', out])
  return out
}

const commands = {
  new() {
    if (existsSync(join(dir, 'film.json'))) fail(`${dir} is a production already`)
    mkdirSync(join(dir, 'takes', 'keep'), { recursive: true }); cpSync(join(HERE, 'example'), dir, { recursive: true }); console.log(dir)
  },
  async start() {
    const dist = flag('dist'); if (!dist || !existsSync(join(resolve(dist), 'sf', 'index.html'))) fail('start: --dist <a built city> (node engine/sf/build.ts --fast --out <folder>)')
    if (existsSync(state)) { const { pid }: SetState = JSON.parse(readFileSync(state, 'utf8')); try { process.kill(pid, 0); fail(`the film set is open already (pid ${pid})`) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err } }
    mkdirSync(join(dir, 'takes', 'keep'), { recursive: true })
    const log = join(dir, 'set.log'); writeFileSync(log, ''); const fd = openSync(log, 'a')
    spawn(process.execPath, [join(HERE, 'set.ts'), '--dir', dir, '--dist', resolve(dist), ...rest], { detached: true, stdio: ['ignore', fd, fd] }).unref(); closeSync(fd)
    for (let i = 0; i < 420; i++) {
      const said = readFileSync(log, 'utf8'); if (said.includes('SET READY')) return console.log('the film set is open')
      if (/SET FAILED|Error:/.test(said)) fail(said.slice(-1500))
      await new Promise((r) => setTimeout(r, 1000))
    }
    fail(`the film set did not open in 7 min: ${log}`)
  },
  async shoot() {
    for (const f of rest) {
      const { seconds, value, films } = await ask('/run', script(basename(f)))
      console.log(`${f}: ${seconds} s ${JSON.stringify(value ?? null).slice(0, 3000)}`); for (const x of films!) console.log(`  ${x.still ?? `${x.take} ${x.frames} frames, ${x.mb} MB; ${x.sheet}`}`)
    }
  },
  async lib() { console.log((await ask('/lib')).ok) },
  async reopen() { console.log((await ask('/reopen')).ok) },
  async stop() { console.log((await ask('/quit')).ok) },
  frames() {
    const cols = Number(flag('cols', '2')), width = Number(flag('width', '960')), [id, ...at] = rest, kept = take(dir, id), file = existsSync(join(dir, 'takes', `${id}.mp4`)) ? join(dir, 'takes', `${id}.mp4`) : kept
    if (!at.length) fail('frames: which seconds?')
    console.log(tile(at.map((s) => [file, s]), join(dir, 'takes', `${id}-frames.jpg`), Math.min(cols, at.length), width))
  },
  keep() {
    const [id, as = id] = rest; mkdirSync(join(dir, 'takes', 'keep'), { recursive: true }); copyFileSync(join(dir, 'takes', `${id}.mp4`), take(dir, as))
    console.log(`${as}: ${count(take(dir, as))} frames`)
  },
  cut() {
    const out = cut(dir), { shots }: Plan = JSON.parse(readFileSync(join(dir, 'film.json'), 'utf8')); console.log(out)
    if (shots.length > 1) console.log(tile(shots.slice(1).flatMap((s): [string, number][] => [[out, (s.at - 1) / FPS], [out, s.at / FPS]]), join(dir, 'cut', 'joins.jpg'), 4, 640))
  },
  async overlay() { const { overlay } = await import('./overlay.ts'), only = rest.filter((r) => /^\d+$/.test(r)).map(Number); for (const f of await overlay(dir, { id: rest.find((r) => !/^\d+$/.test(r)) ?? null, only: only.length ? only : null })) console.log(f) },
  finish() { const out = resolve(rest[0] ?? fail('finish: where to?')); console.log(finish(dir, out)) },
  check() {
    const file = resolve(rest[0] ?? fail('check: which film?')), r = inspect(dir, file)
    for (const s of r.shots) console.log(`${s.take.padEnd(12)} ${String(s.at).padStart(5)} +${String(s.frames).padEnd(4)} moves ${s.move}`)
    console.log(`${r.frames} frames, ${r.lufs} LUFS, peak ${r.peak} dBTP`)
    const sheet = join(dir, 'cut', 'sheet.jpg'), rows = Math.ceil(r.frames / 30 / 8)
    run('ffmpeg', ['-v', 'error', '-y', '-i', file, '-vf', `select='not(mod(n\\,30))',scale=480:-1,tile=8x${rows}`, '-fps_mode', 'vfr', '-frames:v', '1', '-q:v', '3', sheet]); console.log(sheet)
    if (r.wrong.length) fail(`WRONG\n  ${r.wrong.join('\n  ')}`)
    console.log('passes')
  },
}
if (!Object.hasOwn(commands, command)) fail(HELP)
try { await commands[command as keyof typeof commands]() } catch (err) { fail(`${command}: ${(err as Error).message}`) }

import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const checks = [
  { command: ['npm', 'run', 'check', '--', '--ci', '--webgl'] },
  { paths: /^engine\//, command: ['npm', '--prefix', 'engine', 'run', 'check'] },
  {
    // The realm build, its Bay inputs, its static player, walks and dedicated tests.
    paths: /^engine\/(?:sf\/|bay\/|player\/|sf-walks\.|test\/(?:shared-)?sf[.-])/,
    command: ['npm', '--prefix', 'engine', 'run', 'sf'],
  },
  { paths: /^deploy\//, command: ['npm', '--prefix', 'deploy', 'test'] },
  { paths: /^site\//, command: ['npm', '--prefix', 'site', 'run', 'check'] },
  { paths: /^master\//, command: ['cargo', 'test'], dir: 'master' },
]

function git(...args) {
  return execFileSync('git', args, {
    cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function changedPaths() {
  let base
  try {
    base = git('merge-base', 'HEAD', 'origin/main').trim()
  } catch (error) {
    throw new Error('Could not find a merge base with origin/main. Run git fetch origin and check that both refs share history.', { cause: error })
  }

  // A rename is a deletion and an addition when selecting checks for both paths.
  const diff = (...refs) => git('diff', '--name-only', '--no-renames', '-z', ...refs, '--')
  return new Set([
    diff(base, 'HEAD'),
    diff('--cached', 'HEAD'),
    diff(),
    git('ls-files', '--others', '--exclude-standard', '-z'),
  ].flatMap(output => output.split('\0').filter(Boolean)))
}

function main() {
  const { values: { list } } = parseArgs({ options: { list: { type: 'boolean' } } })
  const paths = [...changedPaths()]
  const selected = checks.filter(check => !check.paths || paths.some(path => check.paths.test(path)))

  for (const { command, dir } of selected) {
    const label = `${dir ? `(${dir}/) ` : ''}${command.join(' ')}`
    console.log(label)
    if (list) continue

    const [program, ...args] = command
    const result = spawnSync(program, args, { cwd: join(root, dir ?? ''), stdio: 'inherit' })
    if (result.error) throw new Error(`Could not start ${label}: ${result.error.message}`)
    if (result.signal) throw new Error(`${label} exited on ${result.signal}`)
    if (result.status !== 0) {
      console.error(`${label} failed (exit ${result.status}).`)
      return result.status ?? 1
    }
  }

  if (!list) console.log(`Verification passed (${selected.length} ${selected.length === 1 ? 'command' : 'commands'}).`)
  return 0
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(`verify: ${error.message}`)
  const detail = error.cause?.stderr?.trim() || error.cause?.code
  if (detail) console.error(detail)
  process.exitCode = 1
}

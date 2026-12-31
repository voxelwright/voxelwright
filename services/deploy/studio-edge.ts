// Use regular Workers Routes to overlay live Custom Domains without transferring them.
// node deploy/studio-edge.ts <studio|studio-dev|redirects> [--dry-run] [--message <sha>]
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { EDGE_ROUTES } from './public-routes.ts'

const [mode, ...flags] = process.argv.slice(2)
if (mode === '--help' || !mode) {
  console.log('Usage: node deploy/studio-edge.ts <studio|studio-dev|redirects> [--dry-run] [--message <sha>]')
  process.exit(0)
}
if (!Object.hasOwn(EDGE_ROUTES, mode)) throw new Error('Choose studio, studio-dev or redirects')
parseArgs({ args: flags, options: { 'dry-run': { type: 'boolean' }, message: { type: 'string' } } })
const cwd = fileURLToPath(new URL('.', import.meta.url))
const cli = fileURLToPath(new URL('./node_modules/wrangler/bin/wrangler.js', import.meta.url))
const result = spawnSync(process.execPath, [
  cli, 'deploy', '--experimental-new-config', '--env', mode, ...flags, '--routes', ...EDGE_ROUTES[mode as keyof typeof EDGE_ROUTES], // hasOwn above: it is one of them
], { cwd, stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1

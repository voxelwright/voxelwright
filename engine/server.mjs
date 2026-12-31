// The updater installed on the shared server's machine starts a version by this name. It is server.ts: this only runs
// that. Delete this file when the updater there is one that looks for `server.ts` (services/deploy/play-server/update.ts).
import { fileURLToPath } from 'node:url'

process.argv[1] = fileURLToPath(new URL('./server.ts', import.meta.url))
await import('./server.ts')

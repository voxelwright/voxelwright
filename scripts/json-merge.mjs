// Git runs the merge driver by this name: the setting is one for all checkouts of a clone, old and new. It is
// json-merge.ts: this only runs that. Delete this file, and say `.ts` in its `DRIVER`, when no branch without it is left.
import { fileURLToPath } from 'node:url'

process.argv[1] = fileURLToPath(new URL('./json-merge.ts', import.meta.url))
await import('./json-merge.ts')

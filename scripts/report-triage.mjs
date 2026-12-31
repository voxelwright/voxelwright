// The scheduled report tasks, which are kept outside this repository, call the script by this name. It is
// report-triage.ts: this only runs that. Delete this file when their prompts say `.ts`.
import { fileURLToPath } from 'node:url'

process.argv[1] = fileURLToPath(new URL('./report-triage.ts', import.meta.url))
await import('./report-triage.ts')

// Agents' settings kept outside this repository start the game's tools by this name, in old checkouts and new ones. They
// are mcp.ts: this only runs that. Delete this file when no such setting names it (scripts/antigravity-mcp.ts writes them).
import { fileURLToPath } from 'node:url'

process.argv[1] = fileURLToPath(new URL('./mcp.ts', import.meta.url))
await import('./mcp.ts')

#!/usr/bin/env node
// Register Voxelwright's stdio MCP servers for T3 Code's Antigravity (Neon) sessions (#376).
//
// T3 runs Antigravity with `--gemini-dir ~/.t3/userdata/providers/antigravity/<hash> --app-data-dir antigravity-acp`,
// which skips `.agents/plugins/*/mcp_config.json` and reads `<gemini-dir>/config/mcp_config.json` instead.
// Because that config applies to every Antigravity session on the machine, this script refuses when T3 has
// projects other than Voxelwright unless `--force` is given, and never reads or prints any other file inside
// the provider folders (they hold sign-in tokens).
//
//   node scripts/antigravity-mcp.mjs              # merge voxelwright-game and voxelwright-audio into T3's Antigravity config
//   node scripts/antigravity-mcp.mjs --check      # exit 0 if every Antigravity provider folder has both servers, else 1
//   node scripts/antigravity-mcp.mjs --force      # register even when T3 on this machine has other projects
//   node scripts/antigravity-mcp.mjs --t3-dir DIR # operate on a custom T3 root (for testing; default: $T3_DIR or ~/.t3)
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

export const SERVERS = Object.freeze({
  'voxelwright-game': Object.freeze({ command: 'node', args: Object.freeze(['engine/studio/mcp.mjs']) }),
  'voxelwright-audio': Object.freeze({ command: 'node', args: Object.freeze(['engine/sound/workbench/mcp.mjs']) }),
})

const HELP = `Usage: node scripts/antigravity-mcp.mjs [--check] [--force] [--t3-dir <dir>] [--help]

Register Voxelwright's MCP servers (voxelwright-game, voxelwright-audio) in T3 Code's
Antigravity provider folders (<t3-dir>/userdata/providers/antigravity/<hash>/config/mcp_config.json).

Options:
  --check        Verify both servers are registered in every provider folder; write nothing.
  --force        Register even if T3 on this machine has projects other than Voxelwright.
  --t3-dir DIR   Override T3 root directory (default: $T3_DIR or ~/.t3).
  -h, --help     Show this help message and exit.
`

function isVoxelwrightName(name) {
  return typeof name === 'string' && name.trim().toLowerCase() === 'voxelwright'
}

/**
 * Inspect T3's project registry (worktrees/ folder names and statev2.sqlite projection_projects)
 * for non-Voxelwright projects. Never touches provider folders or secrets.
 */
export async function findOtherProjects(t3Dir) {
  const others = new Set()

  const worktreesDir = join(t3Dir, 'worktrees')
  if (existsSync(worktreesDir)) {
    for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || !entry.isDirectory()) continue
      if (!isVoxelwrightName(entry.name)) others.add(entry.name)
    }
  }

  const dbPath = join(t3Dir, 'userdata', 'statev2.sqlite')
  if (existsSync(dbPath)) {
    let db = null
    try {
      const { DatabaseSync } = await import('node:sqlite')
      db = new DatabaseSync(dbPath, { readOnly: true })
      const cols = db.prepare("PRAGMA table_info('projection_projects')").all().map((r) => r.name)
      if (cols.includes('title') && cols.includes('workspace_root')) {
        const where = []
        if (cols.includes('deleted_at')) where.push('deleted_at IS NULL')
        if (cols.includes('archived_at')) where.push('archived_at IS NULL')
        const sql = `SELECT title, workspace_root FROM projection_projects${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`
        for (const row of db.prepare(sql).all()) {
          const title = typeof row.title === 'string' ? row.title.trim() : ''
          const rootBase = typeof row.workspace_root === 'string' ? basename(row.workspace_root.replace(/[\\/]+$/, '')) : ''
          if (!isVoxelwrightName(title) && !isVoxelwrightName(rootBase)) {
            others.add(title || rootBase || 'unknown-project')
          }
        }
      }
    } catch {
      // Unreadable or non-SQLite file: fall back to worktrees check rather than failing closed on a missing table.
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  return [...others].sort()
}

/** List only the top-level provider folder names under <t3Dir>/userdata/providers/antigravity. */
export function findProviderDirs(t3Dir) {
  const base = join(t3Dir, 'userdata', 'providers', 'antigravity')
  if (!existsSync(base)) return []
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.') && entry.isDirectory())
    .map((entry) => ({ id: entry.name, dir: join(base, entry.name) }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

function sameServer(actual, expected) {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false
  if (actual.command !== expected.command) return false
  if (!Array.isArray(actual.args) || actual.args.length !== expected.args.length) return false
  return actual.args.every((v, i) => v === expected.args[i])
}

/** Read ONLY <providerDir>/config/mcp_config.json (never any other file in providerDir). */
function readMcpConfig(configPath) {
  if (!existsSync(configPath)) return { exists: false, data: {} }
  const st = statSync(configPath)
  if (!st.isFile()) throw new Error(`${configPath} is not a regular file`)
  const raw = readFileSync(configPath, 'utf8')
  if (raw.trim() === '') return { exists: true, data: {} }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`${configPath} contains invalid JSON: ${err.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${configPath} must contain a JSON object`)
  }
  if (parsed.mcpServers !== undefined && (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers))) {
    throw new Error(`${configPath} has a non-object mcpServers field`)
  }
  return { exists: true, data: parsed }
}

export async function run(argv = process.argv.slice(2), io = { out: process.stdout, err: process.stderr }) {
  let values
  try {
    const parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        check: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        't3-dir': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
    values = parsed.values
  } catch (err) {
    io.err.write(`antigravity-mcp: ${err.message}\nRun with --help for usage.\n`)
    return 2
  }

  if (values.help) {
    io.out.write(HELP)
    return 0
  }

  const t3Dir = values['t3-dir'] || process.env.T3_DIR || join(homedir(), '.t3')
  const providers = findProviderDirs(t3Dir)
  if (providers.length === 0) {
    io.err.write(
      `antigravity-mcp: no Antigravity provider folders found under ${join(t3Dir, 'userdata', 'providers', 'antigravity')}\n` +
      'Sign in to Antigravity in T3 Code once on this machine first so T3 creates the provider folder.\n',
    )
    return 1
  }

  if (!values.check && !values.force) {
    const others = await findOtherProjects(t3Dir)
    if (others.length > 0) {
      io.err.write(
        `antigravity-mcp: refusing to register — T3 on this machine has other projects besides Voxelwright (${others.join(', ')}).\n` +
        'A server in T3\'s Antigravity config/mcp_config.json starts in every Antigravity session on this machine, including other repositories.\n' +
        'Re-run with --force to register anyway, or use Claude Code (.mcp.json) for game-tools work on this machine.\n',
      )
      return 1
    }
  }

  let ok = true
  for (const provider of providers) {
    const configDir = join(provider.dir, 'config')
    const configPath = join(configDir, 'mcp_config.json')
    const label = `${provider.id.slice(0, 12)}/config/mcp_config.json`

    let parsed
    try {
      parsed = readMcpConfig(configPath)
    } catch (err) {
      io.err.write(`antigravity-mcp: ${err.message}\n`)
      ok = false
      continue
    }

    const existingServers = parsed.data.mcpServers ?? {}
    const added = []
    const updated = []
    const missing = []
    const mismatched = []
    const nextServers = { ...existingServers }

    for (const [name, spec] of Object.entries(SERVERS)) {
      const cur = existingServers[name]
      if (sameServer(cur, spec)) continue
      if (cur === undefined) {
        added.push(name)
        missing.push(name)
      } else {
        updated.push(name)
        mismatched.push(name)
      }
      const prevObj = cur && typeof cur === 'object' && !Array.isArray(cur) ? cur : {}
      nextServers[name] = { ...prevObj, command: spec.command, args: [...spec.args] }
    }

    if (values.check) {
      if (missing.length || mismatched.length) {
        ok = false
        const parts = []
        if (missing.length) parts.push(`missing: ${missing.join(', ')}`)
        if (mismatched.length) parts.push(`mismatched: ${mismatched.join(', ')}`)
        io.err.write(`FAIL ${label} (${parts.join('; ')})\n`)
      } else {
        io.out.write(`ok   ${label} (${Object.keys(SERVERS).join(', ')})\n`)
      }
      continue
    }

    if (added.length === 0 && updated.length === 0) {
      io.out.write(`unchanged ${label} (${Object.keys(SERVERS).join(', ')} already registered)\n`)
      continue
    }

    mkdirSync(configDir, { recursive: true })
    const nextData = { ...parsed.data, mcpServers: nextServers }
    writeFileSync(configPath, `${JSON.stringify(nextData, null, 2)}\n`, 'utf8')
    const changes = []
    if (added.length) changes.push(`added ${added.join(', ')}`)
    if (updated.length) changes.push(`updated ${updated.join(', ')}`)
    io.out.write(`updated ${label}: ${changes.join('; ')}\n`)
  }

  return ok ? 0 : 1
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(await run())
}

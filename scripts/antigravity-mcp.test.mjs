import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SERVERS } from './antigravity-mcp.mjs'

const SCRIPT = new URL('./antigravity-mcp.mjs', import.meta.url).pathname

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { status: 0, stdout, stderr: '' }
  } catch (err) {
    return { status: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') }
  }
}

function makeTempT3({ providers = ['abc1234567890def'], worktrees = ['voxelwright'], dbProjects = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vw-agy-mcp-'))
  for (const wt of worktrees) mkdirSync(join(root, 'worktrees', wt), { recursive: true })
  for (const id of providers) {
    const dir = join(root, 'userdata', 'providers', 'antigravity', id)
    mkdirSync(join(dir, 'config'), { recursive: true })
    // Place a decoy token file in the provider dir to prove the script never reads or prints it.
    writeFileSync(join(dir, 'oauth_token.json'), '{"secret":"DO_NOT_READ_OR_PRINT"}\n', { mode: 0o600 })
  }
  if (dbProjects) {
    mkdirSync(join(root, 'userdata'), { recursive: true })
    const db = new DatabaseSync(join(root, 'userdata', 'statev2.sqlite'))
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        deleted_at TEXT,
        archived_at TEXT
      )
    `)
    const ins = db.prepare('INSERT INTO projection_projects (project_id, title, workspace_root, deleted_at, archived_at) VALUES (?, ?, ?, ?, ?)')
    dbProjects.forEach((p, i) => ins.run(`p${i}`, p.title, p.root, p.deleted ?? null, p.archived ?? null))
    db.close()
  }
  return root
}

test('merges into an empty mcp_config.json, is idempotent, and passes --check', () => {
  const t3 = makeTempT3()
  try {
    const cfgPath = join(t3, 'userdata', 'providers', 'antigravity', 'abc1234567890def', 'config', 'mcp_config.json')
    writeFileSync(cfgPath, '')

    const before = runCli(['--check', '--t3-dir', t3])
    assert.equal(before.status, 1)
    assert.match(before.stderr, /missing: voxelwright-game, voxelwright-audio/)

    const first = runCli(['--t3-dir', t3])
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /updated .*added voxelwright-game, voxelwright-audio/)
    assert.doesNotMatch(first.stdout + first.stderr, /DO_NOT_READ_OR_PRINT/)

    const written = JSON.parse(readFileSync(cfgPath, 'utf8'))
    assert.deepEqual(written, { mcpServers: SERVERS })

    const second = runCli(['--t3-dir', t3])
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /unchanged/)

    const after = runCli(['--check', '--t3-dir', t3])
    assert.equal(after.status, 0, after.stderr)
    assert.match(after.stdout, /ok/)
  } finally {
    rmSync(t3, { recursive: true, force: true })
  }
})

test('preserves unrelated keys and existing MCP servers in mcp_config.json', () => {
  const t3 = makeTempT3()
  try {
    const cfgPath = join(t3, 'userdata', 'providers', 'antigravity', 'abc1234567890def', 'config', 'mcp_config.json')
    writeFileSync(cfgPath, JSON.stringify({
      theme: 'dark',
      mcpServers: {
        custom: { command: 'custom-bin', args: ['--serve'], env: { FOO: '1' } },
      },
    }, null, 2))

    const res = runCli(['--t3-dir', t3])
    assert.equal(res.status, 0, res.stderr)
    const written = JSON.parse(readFileSync(cfgPath, 'utf8'))
    assert.equal(written.theme, 'dark')
    assert.deepEqual(written.mcpServers.custom, { command: 'custom-bin', args: ['--serve'], env: { FOO: '1' } })
    assert.deepEqual(written.mcpServers['voxelwright-game'], SERVERS['voxelwright-game'])
    assert.deepEqual(written.mcpServers['voxelwright-audio'], SERVERS['voxelwright-audio'])
  } finally {
    rmSync(t3, { recursive: true, force: true })
  }
})

test('refuses when other projects exist in worktrees or statev2.sqlite unless --force is given', () => {
  const t3Wt = makeTempT3({ worktrees: ['voxelwright', 'work-repo'] })
  const t3Db = makeTempT3({
    worktrees: ['voxelwright'],
    dbProjects: [
      { title: 'voxelwright', root: '/Users/dev/voxelwright' },
      { title: 'acme-internal', root: '/Users/dev/acme-internal' },
      { title: 'old-deleted', root: '/Users/dev/old-deleted', deleted: '2026-01-01T00:00:00Z' },
    ],
  })
  try {
    const r1 = runCli(['--t3-dir', t3Wt])
    assert.equal(r1.status, 1)
    assert.match(r1.stderr, /refusing to register/)
    assert.match(r1.stderr, /work-repo/)
    assert.match(r1.stderr, /--force/)

    const r2 = runCli(['--t3-dir', t3Db])
    assert.equal(r2.status, 1)
    assert.match(r2.stderr, /acme-internal/)
    assert.doesNotMatch(r2.stderr, /old-deleted/)

    const forced = runCli(['--force', '--t3-dir', t3Db])
    assert.equal(forced.status, 0, forced.stderr)
    assert.equal(runCli(['--check', '--t3-dir', t3Db]).status, 0)
  } finally {
    rmSync(t3Wt, { recursive: true, force: true })
    rmSync(t3Db, { recursive: true, force: true })
  }
})

test('does not clobber invalid JSON and rejects unknown flags with exit 2', () => {
  const t3 = makeTempT3()
  try {
    const cfgPath = join(t3, 'userdata', 'providers', 'antigravity', 'abc1234567890def', 'config', 'mcp_config.json')
    writeFileSync(cfgPath, '{not valid json')

    const bad = runCli(['--t3-dir', t3])
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /invalid JSON/)
    assert.equal(readFileSync(cfgPath, 'utf8'), '{not valid json')

    const unknown = runCli(['--bogus', '--t3-dir', t3])
    assert.equal(unknown.status, 2)
    assert.equal(runCli(['--help']).status, 0)
  } finally {
    rmSync(t3, { recursive: true, force: true })
  }
})

test('handles multiple provider folders, mismatched args, and missing provider root', () => {
  const t3 = makeTempT3({ providers: ['1111111111111111', '2222222222222222'] })
  const emptyT3 = mkdtempSync(join(tmpdir(), 'vw-agy-empty-'))
  try {
    const cfg1 = join(t3, 'userdata', 'providers', 'antigravity', '1111111111111111', 'config', 'mcp_config.json')
    const cfg2 = join(t3, 'userdata', 'providers', 'antigravity', '2222222222222222', 'config', 'mcp_config.json')
    // Provider 1 has no mcp_config.json yet; provider 2 has a stale path for voxelwright-game.
    writeFileSync(cfg2, JSON.stringify({ mcpServers: { 'voxelwright-game': { command: 'node', args: ['old/mcp.mjs'] } } }))

    const checkBefore = runCli(['--check', '--t3-dir', t3])
    assert.equal(checkBefore.status, 1)
    assert.match(checkBefore.stderr, /mismatched: voxelwright-game/)

    const res = runCli(['--t3-dir', t3])
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(JSON.parse(readFileSync(cfg1, 'utf8')).mcpServers, SERVERS)
    assert.deepEqual(JSON.parse(readFileSync(cfg2, 'utf8')).mcpServers, SERVERS)
    assert.equal(runCli(['--check', '--t3-dir', t3]).status, 0)

    const missing = runCli(['--t3-dir', emptyT3])
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /no Antigravity provider folders found/)
  } finally {
    rmSync(t3, { recursive: true, force: true })
    rmSync(emptyT3, { recursive: true, force: true })
  }
})

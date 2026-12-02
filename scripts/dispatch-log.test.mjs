// Unit tests for .claude/hooks/dispatch-log.mjs (#377).
// Run with: node --test scripts/dispatch-log.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HOOK = fileURLToPath(new URL('../.claude/hooks/dispatch-log.mjs', import.meta.url))

function runHook(payload, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-log-test-'))
  const logFile = join(dir, 'dispatch-log.jsonl')
  try {
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(payload),
      env: { ...process.env, VOXELWRIGHT_DISPATCH_LOG: logFile, ...extraEnv },
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.stdout + res.stderr)
    const lines = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
    return lines.map((l) => JSON.parse(l))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('dispatch-log records Neon thought_level, Opus effort, and Codex reasoningEffort', () => {
  const [neon] = runHook({
    tool_name: 'mcp__t3-code__delegate_task',
    tool_input: {
      title: '[#377] Fix hook',
      role: 'implementation',
      target: {
        providerInstanceId: 'antigravity',
        model: 'gemini-4-neon',
        options: [{ id: 'thought_level', value: 'xhigh' }],
      },
    },
    tool_response: { taskId: 't-1', link: 't3://1' },
    cwd: '/tmp/wt-a',
  })
  assert.equal(neon.provider, 'antigravity')
  assert.equal(neon.model, 'gemini-4-neon')
  assert.equal(neon.effort, 'xhigh')
  assert.equal(neon.issue, 377)
  assert.equal(neon.cwd, '/tmp/wt-a')

  const [opus] = runHook({
    tool_name: 'mcp__t3-code__delegate_task',
    tool_input: {
      title: '[#376] Review',
      role: 'review',
      target: {
        providerInstanceId: 'claudeAgent',
        model: 'claude-opus-5-5',
        options: { effort: 'high' },
      },
    },
    tool_response: { taskId: 't-2' },
  })
  assert.equal(opus.effort, 'high')
})

test('dispatch-log falls back to task text when title is omitted', () => {
  const [row] = runHook({
    tool_name: 'mcp__t3-code__delegate_task',
    tool_input: {
      task: 'Investigate #319 timeout behavior\nMore details on line 2',
      target: { providerInstanceId: 'antigravity', model: 'gemini-4-neon', options: { thought_level: 'medium' } },
    },
    tool_response: { taskId: 't-3' },
  })
  assert.equal(row.task, 'Investigate #319 timeout behavior')
  assert.equal(row.issue, 319)
  assert.equal(row.effort, 'medium')
})

test('dispatch-log records native Agent tool calls', () => {
  const [row] = runHook({
    tool_name: 'Agent',
    tool_input: {
      description: 'Check #374 runner flags',
      subagent_type: 'Explore',
      prompt: 'Inspect engine/test/all.mjs',
    },
    tool_response: {},
  })
  assert.equal(row.via, 'Agent')
  assert.equal(row.role, 'Explore')
  assert.equal(row.task, 'Check #374 runner flags')
  assert.equal(row.issue, 374)
  assert.equal(row.provider, 'claudeAgent')
})

test('dispatch-log defaults to shared ~/.village/dispatch-log.jsonl outside the worktree', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'dispatch-home-'))
  try {
    const res = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        tool_name: 'mcp__t3-code__delegate_task',
        tool_input: { title: '[#377] Shared path check', target: { providerInstanceId: 'antigravity', model: 'gemini-4-neon', options: { thought_level: 'low' } } },
        tool_response: {},
        cwd: '/tmp/ephemeral-worktree',
      }),
      env: { ...process.env, HOME: fakeHome, VOXELWRIGHT_DISPATCH_LOG: '' },
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.stdout + res.stderr)
    const rows = readFileSync(join(fakeHome, '.village', 'dispatch-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].effort, 'low')
    assert.equal(rows[0].cwd, '/tmp/ephemeral-worktree')
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

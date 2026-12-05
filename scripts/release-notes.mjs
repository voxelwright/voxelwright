// Run on GitHub's PR merge checkout. Its first parent is the base before the PR.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { extractReleaseSummary } from '../deploy/release.mjs'

const changed = execFileSync('git', [
  'diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD', '--',
  'engine/', 'site/', 'deploy/', 'master/',
])

if (!changed.length) {
  console.log('Release notes are only required for changes under engine/, site/, deploy/ or master/.')
} else {
  const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  if (!pr) throw new Error('Expected a pull request event in GITHUB_EVENT_PATH.')

  if (extractReleaseSummary(pr.body, { requireExplicit: true })) {
    console.log('Release notes check passed.')
  } else {
    console.error('Add a ## Release notes section to the PR description with a short note for players or visitors. For internal-only changes, write none in that section.')
    process.exitCode = 1
  }
}

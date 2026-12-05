import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export function conventionErrors(branch, subjects) {
  const errors = []
  if (!/^feature\/[1-9]\d*-.+/.test(branch)) errors.push('Name the branch feature/<issue>-<name>.')
  for (const subject of subjects) {
    if (!/^\[#[1-9]\d*\] \S/.test(subject)) errors.push('Missing issue prefix on commit: ' + JSON.stringify(subject))
  }
  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const subjects = execFileSync('git', ['log', '--no-merges', '--format=%s', 'HEAD^1..HEAD^2'], { encoding: 'utf8' })
  const errors = conventionErrors(pr.head.ref, subjects.split('\n').filter(Boolean))
  if (errors.length) {
    console.error(errors.join('\n'))
    process.exitCode = 1
  }
}

// A small git repository in a temporary folder, for the tools' own tests.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { git } from './repo.ts'

export interface Fixture extends Disposable {
  root: string
  write(files: Record<string, string>): void
  read(path: string): string
  commit(): string
  /** Runs one of the tools on this repository. */
  tool(name: string, ...args: string[]): { status: number | null; out: string }
}

export function fixture(files: Record<string, string>): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'vw-typescript-'))
  const made: Fixture = {
    root,
    write(more) {
      for (const [path, text] of Object.entries(more)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
      git(root, 'add', '-A')
    },
    read: (path) => readFileSync(join(root, path), 'utf8'),
    commit() {
      git(root, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture')
      return git(root, 'rev-parse', 'HEAD').trim()
    },
    tool(name, ...args) {
      const done = spawnSync(process.execPath, [join(import.meta.dirname, name), '--root', root, ...args], { encoding: 'utf8', timeout: 60_000 })
      return { status: done.status, out: done.stdout + done.stderr }
    },
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  }
  git(root, 'init', '-q', '-b', 'main')
  made.write({ 'package.json': '{ "type": "module" }\n', 'scripts/typescript/js-files.json': '{ "stays": {}, "counts": {} }\n', ...files })
  return made
}

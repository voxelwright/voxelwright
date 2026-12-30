// Finds the files that import a converted file: they hold the calls its parameters' types are read from.
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { isTestFile, ts } from './repo.ts'

/**
 * The tracked scripts that import one of `converted`, which are not among them. Tests are left out: a test hands a
 * function a stand-in with only the fields that test needs, and the type read from it would be too narrow.
 */
export function callersOf(root: string, files: Iterable<string>, converted: ReadonlySet<string>): string[] {
  const names = new Set([...converted].map((file) => posix.basename(file))), found: string[] = []
  for (const file of files) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || file.endsWith('.d.ts') || converted.has(file) || isTestFile(file) || !existsSync(join(root, file))) continue
    const text = readFileSync(join(root, file), 'utf8')
    if (![...names].some((name) => text.includes(name))) continue
    const { importedFiles } = ts.preProcessFile(text, true, true)
    if (importedFiles.some(({ fileName }) => fileName.startsWith('.') && converted.has(posix.join(posix.dirname(file), fileName)))) found.push(file)
  }
  return found
}

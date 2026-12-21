// Whole-console invariants span the tab modules. Keep order-sensitive checks within their owning file.
import { readFileSync, readdirSync } from 'node:fs'

const dir = new URL('../page/realm-ui/', import.meta.url)
const read = (name) => readFileSync(new URL(name, dir), 'utf8')
export const realmCss = read('realm-ui.css')
export const realmTs = readdirSync(dir).filter((name) => name.endsWith('.ts')).sort().map(read).join('\n')
export const realmSource = realmCss + '\n' + realmTs

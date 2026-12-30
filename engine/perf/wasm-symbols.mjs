// Names for `wasm-function[N]` (#2862). The shipped core.wasm is stripped, so a profile of it says only numbers. This
// reads the names out of an unstripped build of the same code and proves, body by body, that they belong to the
// module that was profiled: a table one commit old puts a plausible name on the wrong function.
//
//   node engine/perf/wasm-symbols.mjs extract <unstripped.wasm> --out <symbols.json> [--verify <stripped.wasm>]
//
// As a library: `extractSymbols`, `loadSymbols`, `verifySymbols` (against a module's bytes) and `verifyAgainstProfile`
// (against a .cpuprofile alone: V8 gives each wasm frame the byte offset of its function's body).
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SYMBOLS_FORMAT = 'voxelwright-wasm-symbols'
export const SYMBOLS_VERSION = 1

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const utf8 = new TextDecoder()

// ── The binary ──

/** Unsigned LEB128 at `at`: `[value, next]`. */
export function leb128(bytes, at) {
  let value = 0, scale = 1
  for (let i = 0; i < 10; i++) {
    const b = bytes[at++]
    if (b === undefined) throw new Error(`wasm: a number runs past the end of the file (offset ${at - 1})`)
    value += (b & 127) * scale
    if (b < 128) return [value, at]
    scale *= 128
  }
  throw new Error(`wasm: a number longer than 10 bytes at offset ${at - 10}`)
}

/**
 * Reads a module: `{ sha256, importedFunctions, functions: [{ index, offset, size, hash }], names: Map(index, raw) }`.
 * `index` counts imported functions first, as `wasm-function[index]` does. `offset` is where the body starts in the file.
 */
export function parseWasm(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (b.length < 8 || b[0] !== 0 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d) throw new Error('wasm: not a WebAssembly file (it does not begin with "\\0asm")')
  if (b[4] !== 1 || b[5] || b[6] || b[7]) throw new Error('wasm: not a version 1 core module (is it a component?)')
  let at = 8, importedFunctions = 0
  const functions = [], names = new Map()
  const num = () => { const [v, next] = leb128(b, at); at = next; return v }
  const text = () => { const n = num(); if (at + n > b.length) throw new Error(`wasm: a name runs past the end of the file (offset ${at})`); const s = utf8.decode(b.subarray(at, at + n)); at += n; return s }
  // A typed reference (0x63, 0x64) is followed by its heap type; every other value type is one byte.
  const valueType = () => { const t = b[at++]; if (t === 0x63 || t === 0x64) num() }
  const limits = () => { const flags = num(); num(); if (flags & 1) num(); if (flags & 8) num() }
  while (at < b.length) {
    const id = b[at++], size = num(), end = at + size
    if (end > b.length) throw new Error(`wasm: section ${id} runs past the end of the file (is it cut short?)`)
    if (id === 2) {
      for (let n = num(); n > 0; n--) {
        text(); text()
        const kind = b[at++]
        if (kind === 0) { num(); importedFunctions++ }
        else if (kind === 1) { valueType(); limits() }
        else if (kind === 2) limits()
        else if (kind === 3) { valueType(); at++ }
        else if (kind === 4) { at++; num() }
        else throw new Error(`wasm: import kind ${kind} is not known`)
      }
    } else if (id === 10) {
      const count = num()
      for (let i = 0; i < count; i++) {
        const bytes = num()
        if (at + bytes > end) throw new Error(`wasm: function body ${i} runs past its section`)
        functions.push({ index: i, offset: at, size: bytes, hash: sha256(b.subarray(at, at + bytes)) })
        at += bytes
      }
    } else if (id === 0 && text() === 'name') {
      while (at < end) {
        const sub = b[at++], bytes = num(), subEnd = at + bytes
        if (sub === 1) for (let n = num(); n > 0; n--) { const index = num(); names.set(index, text()) }
        at = subEnd
      }
    }
    at = end
  }
  for (const f of functions) f.index += importedFunctions
  return { sha256: sha256(b), importedFunctions, functions, names }
}

// ── Rust's symbol names ──

const BASIC = { a: 'i8', b: 'bool', c: 'char', d: 'f64', e: 'str', f: 'f32', h: 'u8', i: 'isize', j: 'usize', l: 'i32', m: 'u32', n: 'i128', o: 'u128', p: '_', s: 'i16', t: 'u16', u: '()', v: '...', x: 'i64', y: 'u64', z: '!' }

// The v0 grammar (RFC 2603). `brief` leaves out generic arguments and the brackets of an inherent impl.
function demangleV0(symbol, brief) {
  const s = symbol.replace(/^_?_R/, '')
  let at = 0, out = '', quiet = 0, bound = 0, depth = 0
  const say = (t) => { if (!quiet) out += t }
  const fail = () => { throw new Error('not a v0 symbol') }
  const eat = (c) => (s[at] === c ? (at++, true) : false)
  const base62 = () => {
    if (eat('_')) return 0
    let v = 0
    while (!eat('_')) {
      const d = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'.indexOf(s[at] ?? '!')
      if (d < 0) fail()
      v = v * 62 + d; at++
    }
    return v + 1
  }
  const optional = (tag) => (eat(tag) ? base62() + 1 : 0)
  const ident = () => {
    const puny = eat('u'), m = /^(0|[1-9]\d*)/.exec(s.slice(at, at + 9))
    if (!m) fail()
    at += m[0].length
    const n = Number(m[0])
    // The separator belongs to a name that has bytes: after an empty one (a closure's) it begins a tool's suffix.
    if (n) eat('_')
    const id = s.slice(at, at + n)
    if (id.length < n) fail()
    at += n
    return puny ? `punycode{${id}}` : id
  }
  const hushed = (f) => { quiet++; try { f() } finally { quiet-- } }
  // A back reference is read where it points, then reading goes on after it.
  const back = (f) => {
    const from = at - 1, to = base62()
    if (to >= from) fail()
    if (quiet) return undefined
    const resume = at
    at = to
    const r = f()
    at = resume
    return r
  }
  const deep = (f) => { if (++depth > 200) fail(); const r = f(); depth--; return r }
  const lifetime = (i) => say(i === 0 ? "'_" : bound - i < 26 && bound >= i ? `'${String.fromCharCode(97 + bound - i)}` : `'_${i}`)
  const binder = (f) => {
    const n = optional('G')
    if (n) { say('for<'); for (let i = 0; i < n; i++) { if (i) say(', '); bound++; lifetime(1) } say('> ') }
    f()
    bound -= n
  }
  const list = (f, sep = ', ') => { let n = 0; while (!eat('E')) { if (at >= s.length) fail(); if (n++) say(sep); f() } return n }
  const generic = () => { if (eat('L')) lifetime(base62()); else if (eat('K')) constant(); else type() }

  // `open` leaves a generic list unclosed, for a trait object's associated types; true when it did.
  const path = (inType, open = false) => deep(() => {
    const tag = s[at++]
    if (tag === 'C') { optional('s'); say(ident()) }
    else if (tag === 'M' || tag === 'X') {
      optional('s')
      hushed(() => path(false))
      if (tag === 'M' && brief) type()
      else { say('<'); type(); if (tag === 'X') { say(' as '); path(true) } say('>') }
    } else if (tag === 'Y') { say('<'); type(); say(' as '); path(true); say('>') }
    else if (tag === 'N') {
      const ns = s[at++]
      if (!/[a-zA-Z]/.test(ns ?? '')) fail()
      path(inType)
      const dis = optional('s'), id = ident()
      if (/[A-Z]/.test(ns)) say(`::{${ns === 'C' ? 'closure' : ns === 'S' ? 'shim' : ns}${id ? `:${id}` : ''}#${dis}}`)
      else if (id) say(`::${id}`)
    } else if (tag === 'I') {
      path(inType)
      if (brief) { hushed(() => list(generic)); return false }
      say(inType ? '<' : '::<')
      list(generic)
      if (open) return true
      say('>')
    } else if (tag === 'B') return back(() => path(inType, open)) ?? false
    else fail()
    return false
  })
  const type = () => deep(() => {
    const tag = s[at++]
    if (tag !== undefined && BASIC[tag]) say(BASIC[tag])
    else if (tag === 'R' || tag === 'Q') {
      say('&')
      if (eat('L')) { const l = base62(); if (l) { lifetime(l); say(' ') } }
      if (tag === 'Q') say('mut ')
      type()
    } else if (tag === 'P') { say('*const '); type() }
    else if (tag === 'O') { say('*mut '); type() }
    else if (tag === 'A') { say('['); type(); say('; '); constant(); say(']') }
    else if (tag === 'S') { say('['); type(); say(']') }
    else if (tag === 'T') { say('('); if (list(type) === 1) say(','); say(')') }
    else if (tag === 'F') binder(() => {
      if (eat('U')) say('unsafe ')
      if (eat('K')) say(`extern "${eat('C') ? 'C' : ident().replaceAll('_', '-')}" `)
      say('fn('); list(type); say(')')
      if (!eat('u')) { say(' -> '); type() }
    })
    else if (tag === 'D') {
      say('dyn ')
      binder(() => list(() => {
        let open = path(true, true)
        while (eat('p')) { say(open ? ', ' : '<'); open = true; say(`${ident()} = `); type() }
        if (open) say('>')
      }, ' + '))
      if (!eat('L')) fail()
      const l = base62()
      if (l) { say(' + '); lifetime(l) }
    } else if (tag === 'B') back(type)
    else { at--; path(true) }
  })
  const constant = () => deep(() => {
    const tag = s[at++]
    const hex = () => { const end = s.indexOf('_', at); if (end < 0) fail(); const h = s.slice(at, end); if (!/^[0-9a-f]*$/.test(h)) fail(); at = end + 1; return h }
    if (tag === 'p') say('_')
    else if (tag === 'B') back(constant)
    else if ('htmyoj'.includes(tag ?? '!')) say(String(BigInt(`0x${hex() || 0}`)))
    else if ('aslxni'.includes(tag ?? '!')) { if (eat('n')) say('-'); say(String(BigInt(`0x${hex() || 0}`))) }
    else if (tag === 'b') say(hex() === '1' ? 'true' : 'false')
    else if (tag === 'c') say(JSON.stringify(String.fromCodePoint(parseInt(hex() || '0', 16))).replace(/^"|"$/g, "'"))
    else if (tag === 'e') say(JSON.stringify(Buffer.from(hex(), 'hex').toString()))
    else if (tag === 'R' || tag === 'Q') { if (tag === 'R' && eat('e')) say(JSON.stringify(Buffer.from(hex(), 'hex').toString())); else { say(tag === 'R' ? '&' : '&mut '); constant() } }
    else if (tag === 'A') { say('['); list(constant); say(']') }
    else if (tag === 'T') { say('('); if (list(constant) === 1) say(','); say(')') }
    else if (tag === 'V') {
      const shape = (path(false), s[at++])
      if (shape === 'T') { say('('); list(constant); say(')') }
      else if (shape === 'S') { say(' { '); list(() => { optional('s'); say(`${ident()}: `); constant() }); say(' }') }
      else if (shape !== 'U') fail()
    } else fail()
  })
  if (/\d/.test(s[0] ?? '')) fail() // a later version of the encoding
  path(false)
  // The crate that instantiated it may follow, then a tool's own suffix (`.llvm.123`, or binaryen's `_3636`).
  const suffix = () => at === s.length || /^(?:[.$]|_\d+$)/.test(s.slice(at))
  if (!suffix()) hushed(() => path(false))
  if (!suffix()) fail()
  return out
}

const LEGACY = { SP: '@', BP: '*', RF: '&', LT: '<', GT: '>', LP: '(', RP: ')', C: ',' }
function demangleLegacy(symbol) {
  const s = symbol.replace(/^_?_?ZN/, '')
  const parts = []
  let at = 0
  while (s[at] !== 'E') {
    const m = /^\d+/.exec(s.slice(at, at + 9))
    if (!m) throw new Error('not a legacy symbol')
    at += m[0].length
    const n = Number(m[0])
    if (!n || at + n >= s.length) throw new Error('not a legacy symbol')
    parts.push(s.slice(at, at + n)); at += n
  }
  if (/^h[0-9a-f]{16}$/.test(parts.at(-1) ?? '')) parts.pop()
  return parts.map((p) => p.replace(/^_(?=\$)/, '')
    .replace(/\$(\w+)\$/g, (all, k) => LEGACY[k] ?? (/^u[0-9a-f]+$/.test(k) ? String.fromCodePoint(parseInt(k.slice(1), 16)) : all))
    .replace(/\.\./g, '::')).join('::')
}

/** A Rust symbol in words; anything else (a C name, an export's own name) as it was given. */
export function demangle(symbol, { brief = false } = {}) {
  try {
    if (/^_?_R[A-Z]/.test(symbol)) return demangleV0(symbol, brief)
    if (/^_?_?ZN\d/.test(symbol)) { const full = demangleLegacy(symbol); return brief ? withoutGenerics(full) : full }
  } catch { /* said as it was given */ }
  return symbol
}

/** `<a::B<C>>::d::<E>` as `a::B::d`; `<a::B<C> as d::E<F>>::g` as `<a::B as d::E>::g`. */
function withoutGenerics(name) {
  // The brackets that open a path segment are an impl's; the others hold generic arguments.
  let i = 0
  const read = (stop) => {
    let out = ''
    while (i < name.length && name[i] !== stop) {
      if (name[i] === '<') {
        const impl = out === '' || /[\s&(,*[]$/.test(out)
        i++
        const inner = read('>')
        i++
        if (impl) out += inner.includes(' as ') ? `<${inner}>` : inner
        else out = out.replace(/::$/, '')
      } else if (name[i] === '-' && name[i + 1] === '>') { out += '->'; i += 2 }
      else out += name[i++]
    }
    return out
  }
  return read('')
}

/** The name a table shows: no generics, no hash, and a closure under the function that holds it. */
export const shortName = (symbol) => demangle(symbol, { brief: true }).replace(/(::\{closure(:\w+)?#\d+\})+$/, '')

// ── The table ──

/** The names of an unstripped module, as the sidecar holds them. Throws when the module has none. */
export function extractSymbols(bytes, { source = '' } = {}) {
  const wasm = parseWasm(bytes)
  if (!wasm.names.size) throw new Error(`${source || 'this module'} has no function names (its "name" section is missing): it is a stripped build. Build with \`strip = false\`, and pass wasm-opt \`-g\` if it runs after`)
  const functions = wasm.functions.map((f) => {
    const raw = wasm.names.get(f.index) ?? null
    return { ...f, name: raw === null ? null : shortName(raw), full: raw === null ? null : demangle(raw), raw }
  })
  return { format: SYMBOLS_FORMAT, version: SYMBOLS_VERSION, source: basename(source), sha256: wasm.sha256, importedFunctions: wasm.importedFunctions, total: functions.length, named: functions.filter((f) => f.name).length, verified: null, functions }
}

/** Reads a table from a sidecar or straight from an unstripped .wasm. */
export function loadSymbols(path) {
  const bytes = readFileSync(path)
  if (bytes[0] === 0 && bytes[1] === 0x61) return extractSymbols(bytes, { source: path })
  let table
  try { table = JSON.parse(bytes.toString('utf8')) } catch { throw new Error(`${path} is neither a .wasm module nor a symbols file. Make one: node engine/perf/wasm-symbols.mjs extract <unstripped.wasm> --out <symbols.json>`) }
  if (table?.format !== SYMBOLS_FORMAT || table.version !== SYMBOLS_VERSION || !Array.isArray(table.functions)) throw new Error(`${path} is not a ${SYMBOLS_FORMAT} version ${SYMBOLS_VERSION} file (format ${JSON.stringify(table?.format)}, version ${JSON.stringify(table?.version)}). Make it again: node engine/perf/wasm-symbols.mjs extract <unstripped.wasm> --out ${path}`)
  return table
}

/** Compares every function body of `bytes` (the module that ships) with the table's: `{ ok, matched, total, why, sha256 }`. */
export function verifySymbols(table, bytes) {
  const wasm = parseWasm(bytes)
  const total = wasm.functions.length
  let matched = 0
  const mismatched = []
  for (let i = 0; i < total; i++) {
    if (table.functions[i]?.hash === wasm.functions[i].hash) matched++
    else if (mismatched.length < 5) mismatched.push(wasm.functions[i].index)
  }
  const wrong = []
  if (wasm.importedFunctions !== table.importedFunctions) wrong.push(`${wasm.importedFunctions} imported functions, the table has ${table.importedFunctions}`)
  if (total !== table.functions.length) wrong.push(`${total} functions, the table has ${table.functions.length}`)
  if (matched !== total) wrong.push(`only ${matched} / ${total} function bodies match (first that differ: ${mismatched.map((i) => `wasm-function[${i}]`).join(', ')})`)
  return { ok: !wrong.length, matched, total, sha256: wasm.sha256, mismatched, offsets: wasm.functions.map((f) => f.offset), why: wrong.length ? `the names are from another build: ${wrong.join('; ')}` : null }
}

/**
 * The table once `verifySymbols` said yes: marked so, with its bodies where the shipped module has them. (A section that
 * stripping removes from ahead of the code moves them all, and a profile gives the shipped module's offsets.)
 */
export function withVerified(table, v, file) {
  if (!v.ok) throw new Error(`the names were not verified: ${v.why}`)
  return { ...table, verified: { file: basename(file), sha256: v.sha256, matched: v.matched, total: v.total }, functions: table.functions.map((f, i) => ({ ...f, offset: v.offsets[i] })) }
}

export const WASM_FRAME = /^wasm-function\[(\d+)\]$/

/**
 * Checks a table against the profile it will name, with no module at hand: V8 gives a wasm frame its function's byte
 * offset as `columnNumber`, and one edited function moves every body after it. `matched` / `total` count the distinct
 * functions the profile holds. (An edit that keeps every body's size passes here and fails `verifySymbols`.)
 * Only frames of `url` are read, when given.
 */
export function verifyAgainstProfile(table, profile, url = null) {
  const offsets = new Map(table.functions.map((f) => [f.index, f.offset]))
  const seen = new Map()
  for (const { callFrame: cf } of profile.nodes) {
    const m = WASM_FRAME.exec(cf.functionName)
    if (m && (url === null || cf.url === url)) seen.set(Number(m[1]), cf.columnNumber)
  }
  const mismatched = []
  for (const [index, column] of seen) if (offsets.get(index) !== column) mismatched.push(index)
  const matched = seen.size - mismatched.length
  const first = mismatched[0]
  return {
    ok: !mismatched.length, matched, total: seen.size, mismatched: mismatched.slice(0, 5),
    why: mismatched.length ? `the names are from another build: ${matched} / ${seen.size} profiled functions are where the table puts them (wasm-function[${first}] is at byte ${seen.get(first)}, the table says ${offsets.get(first) ?? 'there is none'})` : null,
  }
}

// ── The command ──

/**
 * Reads a command line: `{ files, flags, help }`. `takes` are the flags with a value (`--flag value` or `--flag=value`),
 * `bare` those without. Throws, with `usage`, on anything else.
 */
export function readFlags(argv, { takes, bare = [], usage }) {
  const files = [], flags = {}
  if (argv.some((a) => a === '-h' || a === '--help')) return { files, flags, help: true }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('-')) { files.push(a); continue }
    const eq = a.indexOf('='), name = eq < 0 ? a : a.slice(0, eq)
    if (bare.includes(name)) {
      if (eq >= 0) throw new Error(`${name} takes no value\n${usage}`)
      flags[name] = true
    } else if (takes.includes(name)) {
      const value = eq < 0 ? argv[++i] : a.slice(eq + 1)
      if (!value || (eq < 0 && value.startsWith('--'))) throw new Error(`${name} needs a value\n${usage}`)
      flags[name] = value
    } else throw new Error(`${name} is not an option\n${usage}`)
  }
  return { files, flags, help: false }
}

const USAGE = 'usage: node engine/perf/wasm-symbols.mjs extract <unstripped.wasm> --out <symbols.json> [--verify <stripped.wasm>]'

export function main(argv) {
  const { files, flags, help } = readFlags(argv, { takes: ['--out', '--verify'], usage: USAGE })
  if (help) { console.log(USAGE); return }
  const [command, source] = files, out = flags['--out'], shipped = flags['--verify']
  if (command !== 'extract' || files.length !== 2 || !out) throw new Error(USAGE)
  let table = extractSymbols(readFileSync(source), { source })
  if (shipped) {
    const v = verifySymbols(table, readFileSync(shipped))
    if (!v.ok) throw new Error(`${source} does not name ${shipped}: ${v.why}. Nothing was written. Build both from one commit with the same flags (wasm-opt too, with \`-g\` for the named one)`)
    table = withVerified(table, v, shipped)
    console.log(`verified: ${v.matched} / ${v.total} function bodies match ${shipped}`)
  } else console.log('not verified against a shipped module (pass --verify <stripped.wasm>)')
  writeFileSync(out, JSON.stringify(table))
  console.log(`${table.named} of ${table.total} functions named -> ${out}`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { main(process.argv.slice(2)) } catch (e) { console.error(`wasm-symbols: ${e.message}`); process.exit(1) }
}

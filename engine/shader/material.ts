// One portable shader and its instances. Only the seed and accepted edits cross
// the storage boundary. Replay checks redo entries against the same locks too.
import { openShaderEditor, type ShaderTarget } from './edit.ts'
import { packParams, type HostFieldValue } from './emit-wgsl.ts'

type Controls = Readonly<Record<string, HostFieldValue>>
export interface Material {
  readonly source: string
  readonly protectedTargets: readonly ShaderTarget[]
  readonly resources: Readonly<Record<string, string>>
  readonly instances: Readonly<Record<string, Controls>>
}

export type MaterialChange =
  | { scope: 'instance'; instance: string; param: string; value: HostFieldValue | null }
  | { scope: 'shared'; target: ShaderTarget; replacement: string }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a material record')
  return value as Record<string, unknown>
}

function name(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected a nonempty material name or source')
  return value
}

function target(value: unknown): ShaderTarget {
  const t = record(value)
  switch (t.kind) {
    case 'param':
    case 'layer': return { kind: t.kind, name: name(t.name) }
    case 'guard': return { kind: t.kind, layer: name(t.layer) }
    case 'expression': return { kind: t.kind, layer: name(t.layer), name: name(t.name) }
    default: throw new Error('Unknown shader target')
  }
}

function finite(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(Math.fround(value))) throw new Error('Expected finite material number')
  return value
}

function control(value: unknown): HostFieldValue {
  if (typeof value === 'boolean') return value
  return Array.isArray(value) ? Array.from(value, finite) : finite(value)
}

function entries<T>(value: unknown, read: (v: unknown) => T): Record<string, T> {
  return Object.fromEntries(Object.entries(record(value)).map(([key, v]) => [name(key), read(v)]))
}

function editorFor(material: Material) {
  const editor = openShaderEditor(material.source, material.protectedTargets)
  if (!editor.ok) throw new Error(editor.diagnostics[0].message)
  return editor
}

// Validated states are private and immutable. Instance edits reuse the program.
const programs = new WeakMap<Material, import('./edit.ts').ShaderRevision>()
function checkControls(material: Material, program = editorFor(material).current) {
  programs.set(material, program)
  const { ir } = program
  for (const texture of ir.textures) {
    if (!Object.hasOwn(material.resources, texture.name)) throw new Error(`Missing texture reference '${texture.name}'`)
  }
  for (const controls of Object.values(material.instances)) {
    for (const key of Object.keys(controls)) {
      if (!ir.params.some(p => p.name === key)) throw new Error(`Unknown parameter '${key}'`)
      if (material.protectedTargets.some(t => t.kind === 'param' && t.name === key)) {
        throw new Error(`Parameter '${key}' is protected`)
      }
    }
    packParams(ir, controls)
  }
}

function readMaterial(value: unknown, assets: ReadonlySet<string>): Material {
  const m = record(value)
  if (!Array.isArray(m.protectedTargets)) throw new Error('Missing protected targets')
  const material = {
    source: name(m.source),
    protectedTargets: Array.from(m.protectedTargets, target),
    instances: entries(m.instances, v => entries(v, control)),
    resources: entries(m.resources, v => {
      const path = name(v)
      if (!path.split('/').every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part))) {
        throw new Error('Expected a relative material resource path')
      }
      if (!assets.has(path)) throw new Error(`Missing asset '${path}'`)
      return path
    }),
  }
  if (!Object.keys(material.instances).length) throw new Error('Expected a material instance')
  checkControls(material)
  return material
}

function readChange(value: unknown): MaterialChange {
  const c = record(value)
  if (c.scope === 'shared') return { scope: c.scope, target: target(c.target), replacement: name(c.replacement) }
  if (c.scope !== 'instance') throw new Error('Specify shared or instance scope')
  return { scope: c.scope, instance: name(c.instance), param: name(c.param), value: c.value === null ? null : control(c.value) }
}

function edit(material: Material, change: MaterialChange): Material {
  if (change.scope === 'shared') {
    const editor = editorFor(material)
    const result = editor.apply({ base: editor.current, ...change })
    if (!result.ok) throw new Error(result.diagnostics[0].message)
    const next = { ...material, source: result.revision.source }
    checkControls(next, result.revision)
    return next
  }
  const { instances } = material
  const { instance, param, value } = change
  if (!Object.hasOwn(instances, instance)) throw new Error(`Missing instance '${instance}'`)
  const controls: Record<string, HostFieldValue> = Object.assign(Object.create(null), instances[instance])
  if (value === null) {
    if (!Object.hasOwn(instances[instance], param)) throw new Error('No override to reset')
    delete controls[param]
  } else {
    controls[param] = value
  }
  const next = { ...material, instances: { ...instances, [instance]: controls } }
  checkControls(next, programs.get(material))
  return next
}

type StoragePort = Pick<Storage, 'getItem' | 'setItem'>

/** Bind one local library to its available package-relative resources. */
export function materialLibrary(storage: StoragePort, assets: ReadonlySet<string> = new Set()) {
  const key = (id: string) => 'voxelwright.material.' + name(id)

  function session(id: string, seed: Material, changes: MaterialChange[], cursor: number, revision: string, saved: string | null) {
    const slot = key(id)
    let lastGesture: symbol | undefined
    const states = [seed]
    for (const change of changes) states.push(edit(states.at(-1)!, change))

    function checkBase(base: string) {
      if (base !== revision) throw new Error('Stale material revision')
    }

    function move(to: number, id = crypto.randomUUID()) {
      if (!states[to]) throw new Error('No material edit in that direction')
      lastGesture = undefined
      cursor = to
      revision = id
      return revision
    }

    function serialize() {
      return JSON.stringify({ v: 1, revision, seed, changes, cursor })
    }

    return {
      get revision() { return revision },
      get current() { return structuredClone(states[cursor]) },
      get program() { return structuredClone(programs.get(states[cursor])!) },
      serialize,
      get canUndo() { return cursor > 0 },
      get canRedo() { return cursor < changes.length },
      historyDraft(base: string, direction: -1 | 1) {
        checkBase(base)
        const to = cursor + direction
        if (!states[to]) throw new Error('No material edit in that direction')
        const id = crypto.randomUUID()
        return { revision: id, after: structuredClone(states[to]), apply() { checkBase(base); return move(to, id) } }
      },
      draft(base: string, input: MaterialChange, gesture?: symbol) {
        checkBase(base)
        const change = readChange(input)
        const before = states[cursor]
        const after = edit(before, change)
        const id = crypto.randomUUID()
        return {
          revision: id,
          before: structuredClone(before),
          after: structuredClone(after),
          apply() {
            checkBase(base)
            // A drag commits each visible value but occupies one undo step.
            const prior = changes[cursor - 1]
            const replace = gesture && gesture === lastGesture && prior?.scope === 'instance' &&
              change.scope === 'instance' && change.value !== null && prior.value !== null &&
              prior.instance === change.instance && prior.param === change.param
            const at = replace ? cursor - 1 : cursor
            changes.splice(at, Infinity, change)
            states.splice(at + 1, Infinity, after)
            move(at + 1, id)
            lastGesture = gesture
            return revision
          },
        }
      },
      undo(base: string) { checkBase(base); return move(cursor - 1) },
      redo(base: string) { checkBase(base); return move(cursor + 1) },
      fork(newId: string) {
        return session(newId, states[cursor], [], 0, crypto.randomUUID(), null)
      },
      async save(base: string) {
        // One atomic replacement. Check both the draft and the exact bytes
        // opened by this tab *inside* the lock, even after undo or a retry.
        if (!navigator.locks) throw new Error('Material saves require Web Locks')
        // Reject asynchronously so Node also releases the lock on failure.
        await navigator.locks.request(slot, async () => {
          checkBase(base)
          if (storage.getItem(slot) !== saved) throw new Error('Stale material save. Reopen or fork.')
          const next = serialize()
          storage.setItem(slot, next)
          saved = next
          lastGesture = undefined
        })
      },
    }
  }

  function decode(id: string, json: string, saved: string | null) {
    const doc = record(JSON.parse(json))
    if (doc.v !== 1) throw new Error('Unsupported material version')
    const { cursor, changes } = doc
    if (!Array.isArray(changes) || typeof cursor !== 'number' || !Number.isInteger(cursor) || cursor < 0 || cursor > changes.length) {
      throw new Error('Invalid material history')
    }
    return session(id, readMaterial(doc.seed, assets), changes.map(readChange), cursor, name(doc.revision), saved)
  }

  return {
    has(id: string) { return storage.getItem(key(id)) !== null },
    create(id: string, material: Material) {
      return session(id, readMaterial(material, assets), [], 0, crypto.randomUUID(), null)
    },
    import(id: string, json: string) { return decode(id, json, null) },
    reopen(id: string) {
      const json = storage.getItem(key(id))
      if (json === null) throw new Error(`Missing material '${id}'`)
      return decode(id, json, json)
    },
  }
}

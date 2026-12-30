// Static rule type-checking tests (#2877):
//   - 1-to-1 parity between `engine/make/rule-world.d.ts` (`WorldRequests`) and the world's `does`
//     table (built-ins in `world.mjs`, mini-game commands in `rules/run.mjs`, and every bundled
//     plugin in `engine/plugins/*/world.mjs`).
//   - Every working rule in the repo passes with zero refusals.
//   - Clear mistakes (syntax, unknown names, unknown `world` members, misspelled known fields,
//     missing required arguments) are refused together with line numbers; possible nulls and other
//     type mismatches never refuse on their own.
//   - Missing `@typescript/native` logs one line and skips cleanly.
//   - `engine/make/rules.mjs` (`write`) refuses via the existing retry path before starting a trial.
//
//   node --test engine/test/rule-check.mjs
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test, { after, before } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openRuleChecker, ruleWorldDts } from '../make/rule-check.mjs'
import { write } from '../make/rules.mjs'
import { found } from '../plugins.mjs'
import { miniGameCommands } from '../rules/run.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const engineDir = dirname(here)
const req = createRequire(join(engineDir, 'package.json'))
const ts = req('typescript')

/** Extracts every method name declared on a named interface in `rule-world.d.ts`. */
function interfaceMembers(dtsSource, interfaceName) {
  const sf = ts.createSourceFile('rule-world.d.ts', dtsSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const names = new Set()
  const visit = (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const m of node.members) {
        if (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) {
          names.add(m.name.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return names
}

/** Extracts every built-in `does.set('name', ...)` call from `engine/world.mjs` via AST. */
function builtinDoesNames() {
  const worldPath = join(engineDir, 'world.mjs')
  const sf = ts.createSourceFile(worldPath, readFileSync(worldPath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const names = new Set(miniGameCommands(() => {}).keys())
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'does' &&
      node.expression.name.text === 'set' &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      names.add(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return names
}

/** Loads every bundled plugin's `world.mjs` with stub doors and returns all `does` names they register. */
async function pluginDoesNames() {
  const pluginsDir = join(engineDir, 'plugins')
  const names = new Set()
  const stubDoors = {
    builds: { of: () => [], count: () => 0, put: () => ({}), clear: () => null },
    core: () => ({ material_weighs: () => 0, feet_at: () => 0, ground_at: () => 0, world_kind: () => 0, paving_at: () => 0 }),
    folk: new Map(),
    living: () => null,
    hasRule: () => false,
    during: () => '',
    duringMeta: () => null,
    lookRange: 800,
    text: (v) => String(v ?? ''),
    tell: () => {},
    release: () => {},
    look: () => ({ at: null, kind: 0, far: 0 }),
    stand: () => 0,
    tall: 18,
    happen: () => {},
    hear: () => {},
    pages: { state: () => {}, once: () => {} },
    was: undefined,
  }
  for (const p of found(pluginsDir)) {
    if (!p.world || p.error) continue
    const mod = await import(pathToFileURL(join(pluginsDir, p.name, 'world.mjs')).href)
    const api = mod.default(stubDoors) ?? {}
    try {
      for (const n of Object.keys(api.does ?? {})) names.add(n)
    } finally {
      api.close?.()
    }
  }
  return names
}

/**
 * Extracts rule source texts passed to `w.rule(id, source)` in `engine/plugins/<name>/check.mjs`.
 * Returns `{ plugin, id, source, intentionalUnknownField }` for each rule.
 */
function extractPluginCheckRules() {
  const pluginsDir = join(engineDir, 'plugins')
  const out = []
  // Rules in plugin checks that intentionally send forbidden unknown fields to assert server refusal.
  const intentionalBadField = new Set([
    'make/stall',      // world.make({ wish: 'a stool', for: e.by, source: 'x' })
    'music/rot',       // world.music({ like: 'town', track: 'http://example.com/a.mp3' })
    'paint/rot',       // world.paint('a', { at: [700, 4060], within: 5, src: 'x.png' })
    'sound/rot',       // world.sound({ ..., src: ... }), patch: { ..., run: ... }
    'write/caretaker', // world.write({ ask: 'x', for: e.by, source: ... })
  ])

  const evalTemplate = (node, sf) => {
    let text = node.head.text
    for (const span of node.templateSpans) {
      const expr = span.expression.getText(sf)
      const sub = expr === 'P' || expr === 'S' || expr === 'HOME' ? '700, 4070'
        : expr.includes('MARKS_A_RULE') ? '17'
        : expr.includes('CHANGES_A_SECOND') ? '25'
        : expr === 'longThing' ? 'kart123456789012'
        : expr.includes('gate ?') ? ''
        : '0'
      text += sub + span.literal.text
    }
    return text
  }

  for (const name of readdirSync(pluginsDir).sort()) {
    const checkFile = join(pluginsDir, name, 'check.mjs')
    if (!existsSync(checkFile)) continue
    const sf = ts.createSourceFile(checkFile, readFileSync(checkFile, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const consts = new Map()
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        if (ts.isStringLiteralLike(node.initializer)) consts.set(node.name.text, node.initializer.text)
        else if (ts.isTemplateExpression(node.initializer)) consts.set(node.name.text, evalTemplate(node.initializer, sf))
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'rule' &&
        node.arguments.length >= 2
      ) {
        const id = node.arguments[0].getText(sf).replace(/^['"]|['"]$/g, '')
        const bodyArg = node.arguments[1]
        let source = null
        if (ts.isStringLiteralLike(bodyArg)) source = bodyArg.text
        else if (ts.isTemplateExpression(bodyArg)) source = evalTemplate(bodyArg, sf)
        else if (ts.isIdentifier(bodyArg) && consts.has(bodyArg.text)) source = consts.get(bodyArg.text)
        else if (ts.isCallExpression(bodyArg) && ts.isIdentifier(bodyArg.expression)) {
          if (bodyArg.expression.text === 'stage') {
            source = [
              'const S = [760, 4062]',
              'const say = (world, e) => { world.keep.heard = (world.keep.heard || []).concat([e]).slice(-40) }',
              "on('start', (world) => world.build('stage', { at: S, parts: [['box', 'wood', '3:8', -20, 0, -20, 20, 6, 20], ['steps', 'wood', '2:8', -32, 0, -6, -20, 6, 6, '-x', 2], ['posts', 'steel', '0:4', [[-19, -19], [18, -19], [18, 18], [-19, 18]], 2, 22]] }))",
              "on('built', (world, e) => { say(world, e); if (!e.failed && !e.cleared) world.actor('carpenter', { name: 'Odo', at: S }) })",
              "on('said', (world, e) => { if (/strike the stage/.test(e.text)) world.build('stage', { clear: true }) })",
            ].join('\n')
          } else if (bodyArg.expression.text === 'HAND') {
            source = "on('said', (world, e) => { const m = e.text.split(' '); if (m[0] !== 'lift') return; if (m[1] === 'off') return world.music({ lean: 0 }); if (m[1] === 'wrong') { world.music({ lean: 5 }); world.music({ lean: 0.5, like: 'town' }); world.music({ lean: 0.4, for: 9999 }); return } world.music({ lean: 1 * Number(m[1]), for: Number(m[3]) }) })"
          }
        }
        if (source && /\bon\s*\(/.test(source)) {
          out.push({ plugin: name, id, source, intentionalUnknownField: intentionalBadField.has(`${name}/${id}`) })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return out
}

let checker

before(async () => {
  checker = await openRuleChecker()
  assert.equal(checker.available, true, '@typescript/native must be installed in dev to run rule-check tests')
})

after(() => {
  checker?.close()
})

test('rule-world.d.ts WorldRequests matches world.mjs does + mini-game commands + plugins 1-to-1', async () => {
  const actual = new Set([...builtinDoesNames(), ...(await pluginDoesNames())])
  const described = interfaceMembers(ruleWorldDts(), 'WorldRequests')

  const missingFromDts = [...actual].filter((n) => !described.has(n)).sort()
  const extraInDts = [...described].filter((n) => !actual.has(n)).sort()

  assert.deepEqual(missingFromDts, [], `missing from rule-world.d.ts WorldRequests: ${missingFromDts.join(', ')}`)
  assert.deepEqual(extraInDts, [], `extra names in rule-world.d.ts WorldRequests not in does: ${extraInDts.join(', ')}`)
  assert.ok(actual.size >= 40, `expected at least 40 requests in does, found ${actual.size}`)

  // Also verify every GUEST read/helper member on world is present in WorldState.
  const state = interfaceMembers(ruleWorldDts(), 'WorldState')
  for (const member of ['now', 'people', 'residents', 'things', 'city', 'others', 'voiced', 'realm', 'keep', 'them', 'near', 'who', 'sees']) {
    assert.ok(state.has(member), `WorldState is missing GUEST member "${member}"`)
  }
})

test('every working rule in the repo passes with zero refusals', () => {
  // 1. Built-in talk rule
  const talkSrc = readFileSync(join(engineDir, 'mind', 'talk.rule.js'), 'utf8')
  const talkRes = checker.check(talkSrc)
  assert.equal(talkRes.ok, true, `talk.rule.js was refused: ${talkRes.why}`)

  // 2. engine/make/kept/*.json (check any that contain rules; current kept entries are maker programs)
  const keptDir = join(engineDir, 'make', 'kept')
  let keptRulesChecked = 0
  for (const file of readdirSync(keptDir).sort()) {
    if (!file.endsWith('.json')) continue
    const data = JSON.parse(readFileSync(join(keptDir, file), 'utf8'))
    const candidate = typeof data.rule === 'string' ? data.rule
      : typeof data.source === 'string' ? data.source
      : data.form === 'rule' && typeof data.reply === 'string' ? data.reply
      : null
    if (candidate) {
      keptRulesChecked++
      const res = checker.check(candidate)
      assert.equal(res.ok, true, `kept/${file} was refused: ${res.why}`)
    }
  }
  assert.equal(keptRulesChecked, 0, 'kept/*.json currently holds maker programs; update expectation if rules are added')

  // 3. Working rules in engine/plugins/*/check.mjs
  const pluginRules = extractPluginCheckRules()
  const working = pluginRules.filter((r) => !r.intentionalUnknownField)
  const negative = pluginRules.filter((r) => r.intentionalUnknownField)
  assert.ok(working.length >= 30, `expected at least 30 working plugin rules, found ${working.length}`)
  for (const r of working) {
    const res = checker.check(r.source)
    assert.equal(res.ok, true, `${r.plugin}/${r.id} was wrongly refused:\n${res.why}`)
  }
  for (const r of negative) {
    const res = checker.check(r.source)
    assert.equal(res.ok, false, `adversarial check rule ${r.plugin}/${r.id} should be refused for its forbidden field`)
  }
})

test('bad rule with misspelled field, made-up world function, and missing argument lists all three', () => {
  const bad = [
    "on('start', (world) => {",
    "  world.teleport('a', [700, 4010])",
    "  world.actor('a', { nmae: 'Pim', at: [700, 4010] })",
    "  world.actor('a')",
    '})',
  ].join('\n')

  const res = checker.check(bad)
  assert.equal(res.ok, false)
  assert.equal(res.errors.length, 3, `expected 3 problems, got ${res.errors.length}: ${res.why}`)
  assert.match(res.errors[0], /^line 2:.*teleport.*World/)
  assert.match(res.errors[1], /^line 3:.*nmae.*ActorFields/)
  assert.match(res.errors[2], /^line 4:.*Expected 2 arguments, but got 1/)
  assert.match(res.why, /3 problems/)
  assert.match(res.why, /line 2:/)
  assert.match(res.why, /line 3:/)
  assert.match(res.why, /line 4:/)
})

test('refusal policy: clear mistakes refuse; nulls, type mismatches, and dynamic JS objects do not', () => {
  // Syntax error -> refuse
  const syn = checker.check("on('start', (world) => { world.actor('a', { name: 'A', at: [700, 4010] }")
  assert.equal(syn.ok, false)
  assert.ok(syn.errors.length >= 1)

  // Unknown global / unavailable browser global -> refuse cleanly
  const glob = checker.check("on('start', (world) => { console.log(world.now); setTimeout(() => {}, 10); madeUpFn() })")
  assert.equal(glob.ok, false)
  assert.equal(glob.errors.length, 3)
  assert.match(glob.errors[0], /console.*not available in rules/)
  assert.doesNotMatch(glob.errors[0], /compiler option/)
  assert.match(glob.errors[1], /setTimeout/)
  assert.match(glob.errors[2], /madeUpFn/)

  // Misspelled property on known world/event type (TS 2551 "Did you mean ...?") -> refuse
  const typo = checker.check("on('said', (world, e) => { const x = e.tex; const y = world.people[0].walkng; world.keep.a = x + y })")
  assert.equal(typo.ok, false)
  assert.equal(typo.errors.length, 2)
  assert.match(typo.errors[0], /tex.*Did you mean 'text'/)
  assert.match(typo.errors[1], /walkng.*Did you mean 'walking'/)

  // Possible null / undefined -> NEVER refuse
  const nulls = checker.check("on('tick', (world) => { const p = world.people.find((x) => x.id === 'nobody'); const n = world.who('a').name; world.keep.x = p.at[0] + n.length })")
  assert.equal(nulls.ok, true, `possible null/undefined must not refuse: ${nulls.why}`)
  assert.ok(nulls.hints.length >= 1, 'should still collect hints internally')

  // Type mismatch & extra argument & dynamic user object -> NEVER refuse
  const lax = checker.check([
    "on('start', (world) => {",
    '  let target = null',
    "  target = 'bob'",
    "  const state = { a: 1 }",
    '  if (state.b) world.keep.x = state.b',
    "  world.actor('a', { at: [700, 4010], pace: 'fast' }, 'extra-ignored-arg')",
    '})',
  ].join('\n'))
  assert.equal(lax.ok, true, `type mismatch / extra arg / dynamic JS prop must not refuse: ${lax.why}`)

  // When refused for a clear mistake, possible-null hints are included under "Also check:"
  const both = checker.check([
    "on('tick', (world) => {",
    '  world.madeUp()',
    "  world.keep.n = world.who('a').name",
    '})',
  ].join('\n'))
  assert.equal(both.ok, false)
  assert.equal(both.errors.length, 1)
  assert.match(both.why, /Also check:/)
  assert.match(both.why, /possibly 'null'/)
})

test('missing @typescript/native package logs one line and skips check cleanly', async () => {
  const logs = []
  const missing = await openRuleChecker({
    load: async () => {
      throw Object.assign(new Error("Cannot find package '@typescript/native'"), { code: 'ERR_MODULE_NOT_FOUND' })
    },
    log: (msg) => logs.push(msg),
  })
  assert.equal(missing.available, false)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /@typescript\/native/)
  assert.match(logs[0], /skipping/)

  const res = missing.check("on('start', (world) => { world.madeUp(); world.actor() })")
  assert.deepEqual(res, { ok: true, skipped: true, errors: [], hints: [], why: '' })

  // Also verify write() skips straight to the trial stage when the checker is unavailable.
  const origFetch = globalThis.fetch
  const stages = []
  const trialCalls = []
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/world/')) {
      return { ok: true, text: async () => '\nWHERE THINGS ARE\nPlaces.\n\nRULES\nworld.actor(id, {name, at})\n' }
    }
    trialCalls.push(u)
    throw new Error('stop-at-trial')
  }
  try {
    const r = await write({
      wish: 'a greeter',
      world: 'http://world.test',
      where: { at: [700, 155, 4060], facing: 'north' },
      trial: 'http://trial.test',
      model: async () => ({
        text: "NAME: X\nCANNOT:\n- nothing\nRULE:\n```js\non('start', (world) => world.madeUp())\n```",
        model: 'stub',
        ms: 1,
        cost: 0,
      }),
      say: (_words, info) => stages.push(info?.stage),
      checker: missing,
    })
    assert.equal(r.state, 'refused')
    assert.ok(stages.includes('trying'), 'write() must proceed to trial when @typescript/native is missing')
    assert.ok(trialCalls.some((u) => u.startsWith('http://trial.test/')), 'trial fetch should have been attempted')
  } finally {
    globalThis.fetch = origFetch
  }
  missing.close()
  missing.close()
})

test('write() in engine/make/rules.mjs refuses before trial with all problems on the retry path', async () => {
  const origFetch = globalThis.fetch
  const fetched = []
  globalThis.fetch = async (url) => {
    fetched.push(String(url))
    if (String(url).endsWith('/world/')) {
      return { ok: true, text: async () => '\nWHERE THINGS ARE\nPlaces are cells.\n\nRULES\nworld.actor(id, {name, at})\n' }
    }
    throw new Error(`unexpected fetch during pre-trial refusal test: ${url}`)
  }

  const badReply = [
    'NAME: Broken rule',
    'CANNOT:',
    '- nothing',
    'RULE:',
    '```js',
    "on('start', (world) => {",
    "  world.teleport('a', [700, 4010])",
    "  world.actor('a', { nmae: 'Pim' })",
    "  world.actor('a')",
    '})',
    '```',
  ].join('\n')

  const prompts = []
  const stages = []
  try {
    const res = await write({
      wish: 'a friendly greeter',
      world: 'http://world.test',
      where: { at: [700, 155, 4060], facing: 'north' },
      trial: 'http://trial.test',
      model: async (q) => {
        prompts.push(q.prompt)
        return { text: badReply, model: 'stub', ms: 1, cost: 0 }
      },
      say: (_words, info) => stages.push(info?.stage),
      checker,
    })

    assert.equal(res.state, 'refused')
    assert.equal(res.tries, 3)
    assert.equal(res.trial, undefined, 'trial must never run when static check refuses')
    assert.deepEqual(fetched, ['http://world.test/world/'], 'only the guide should be fetched; no trial calls')
    assert.ok(!stages.includes('trying'), 'should not enter trying stage when statically refused')
    assert.equal(res.refusals.length, 3)
    assert.match(prompts[1], /teleport/)
    assert.match(prompts[1], /nmae/)
    assert.match(prompts[1], /Expected 2 arguments, but got 1/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('checker disposal is idempotent and prevents use after close', async () => {
  const c = await openRuleChecker()
  assert.equal(c.check("on('tick', () => {})").ok, true)
  c.close()
  c.close()
  assert.throws(() => c.check("on('tick', () => {})"), /closed/)
})

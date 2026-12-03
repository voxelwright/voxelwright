// A visitor's own AI (#526, page/models.ts): each provider's request and the reading of its stream, against a
// stand-in for `fetch`. No provider is asked anything and no model is run: this proves what the page sends and how
// it reads what comes back, never that a provider takes it. That needs a real key.
//
//   node test/models.mjs
import assert from 'node:assert/strict'
import { ABOUT, AT, Unanswered, keep, kept, models, preferred, remembered, reply } from '../page/models.ts'
import { make, put } from '../make/maker.mjs'
import { making } from '../page/making.ts'
import { connect } from '../page/connect.ts'
import { asker } from '../page/ask.ts'

let steps = 0
const step = async (name, run) => { await run(); steps++; console.log(`ok  ${name}`) }
/** A stream of server-sent events, in pieces that cut lines in two as a network does. */
const sse = (events, status = 200) => {
  const text = events.map((e) => `event: x\ndata: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('')
  const bytes = new TextEncoder().encode(text), parts = []
  for (let at = 0; at < bytes.length; at += 37) parts.push(bytes.slice(at, at + 37))
  return new Response(new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close() } }), { status, headers: { 'content-type': 'text/event-stream' } })
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
/** A `fetch` that keeps what it was asked and answers as told. */
const stand = (answer) => { const seen = []; const f = async (url, init = {}) => { seen.push({ url: String(url), headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null }); return answer() }; f.seen = seen; return f }
const Q = { system: 'the brief', prompt: 'a red telephone box', pictures: [{ type: 'image/png', data: 'AAAA' }] }
const KEY = 'sk-made-up-for-the-check'
const fails = async (run, why) => { try { await run() } catch (e) { assert.ok(e instanceof Unanswered, `threw ${e}`); assert.equal(e.why, why, e.message); assert.ok(!e.message.includes(KEY), 'the key is in what is shown'); return e } assert.fail(`was answered; wanted ${why}`) }

await step('anthropic: the request, and its stream read', async () => {
  const f = stand(() => sse([
    { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 900, cache_read_input_tokens: 100 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'not for the page' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '{"name": "a box", ' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '"size": [9, 24, 9]}' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } },
    { type: 'message_stop' },
  ]))
  const heard = []
  const r = await reply({ route: 'anthropic', key: KEY, model: 'claude-opus-5-5' }, Q, { fetch: f, each: (t) => heard.push(t) })
  assert.equal(r.text, '{"name": "a box", "size": [9, 24, 9]}')
  assert.deepEqual([r.model, r.cut, r.tokens], ['claude-opus-5-5', false, { in: 1000, out: 42 }])
  assert.equal(heard.length, 2)
  const [{ url, headers, body }] = f.seen
  assert.equal(url, 'https://api.anthropic.com/v1/messages')
  assert.equal(headers['x-api-key'], KEY)
  assert.equal(headers['anthropic-dangerous-direct-browser-access'], 'true')
  assert.equal(headers['anthropic-beta'], 'server-side-fallback-2026-07-01')
  assert.equal(body.fallbacks, 'default')
  assert.equal(body.system, 'the brief')
  assert.deepEqual(body.messages[0].content.map((b) => b.type), ['image', 'text'])
  assert.deepEqual(body.messages[0].content[0].source, { type: 'base64', media_type: 'image/png', data: 'AAAA' })
  // No tools, nothing to remember, no thinking set by hand (the newer models refuse that).
  assert.deepEqual(Object.keys(body).sort(), ['fallbacks', 'max_tokens', 'messages', 'model', 'stream', 'system'])
})

await step('anthropic: an older model is not told to fall back', async () => {
  const f = stand(() => sse([{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } }, { type: 'message_stop' }]))
  await reply({ route: 'anthropic', key: KEY, model: 'claude-haiku-5-5' }, Q, { fetch: f })
  assert.equal(f.seen[0].headers['anthropic-beta'], undefined)
  assert.equal(f.seen[0].body.fallbacks, undefined)
})

await step('anthropic: declined, cut short, and an error part way', async () => {
  await fails(() => reply({ route: 'anthropic', key: KEY, model: 'claude-opus-5-5' }, Q, { fetch: stand(() => sse([{ type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 0 } }])) }), 'declined')
  const cut = await reply({ route: 'anthropic', key: KEY, model: 'claude-opus-5-5' }, Q, { fetch: stand(() => sse([{ type: 'content_block_delta', delta: { type: 'text_delta', text: '{"name": "half' } }, { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 32000 } }])) })
  assert.equal(cut.cut, true)
  await fails(() => reply({ route: 'anthropic', key: KEY, model: 'claude-opus-5-5' }, Q, { fetch: stand(() => sse([{ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }])) }), 'busy')
})

await step('openai and openrouter: the chat form, and its stream read', async () => {
  for (const [route, url] of [['openai', 'https://api.openai.com/v1/chat/completions'], ['openrouter', 'https://openrouter.ai/api/v1/chat/completions']]) {
    const f = stand(() => sse([
      { model: 'some-model-1', choices: [{ delta: { role: 'assistant', content: '' } }] },
      { choices: [{ delta: { content: '{"name": ' } }] },
      { choices: [{ delta: { content: '"a box"}' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 700, completion_tokens: 30 } },
      '[DONE]',
    ]))
    const r = await reply({ route, key: KEY, model: 'some-model' }, Q, { fetch: f })
    assert.equal(r.text, '{"name": "a box"}')
    assert.deepEqual([r.model, r.cut, r.tokens], ['some-model-1', false, { in: 700, out: 30 }])
    const [{ headers, body }] = f.seen
    assert.equal(f.seen[0].url, url)
    assert.equal(headers.authorization, `Bearer ${KEY}`)
    assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user'])
    assert.deepEqual(body.messages[1].content.map((b) => b.type), ['image_url', 'text'])
    assert.equal(body.messages[1].content[0].image_url.url, 'data:image/png;base64,AAAA')
    assert.equal(body.tools, undefined)
  }
  // With no picture the wish goes as plain words.
  const plain = stand(() => sse([{ choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }]))
  await reply({ route: 'openai', key: KEY, model: 'm' }, { system: 's', prompt: 'p' }, { fetch: plain })
  assert.equal(plain.seen[0].body.messages[1].content, 'p')
  await fails(() => reply({ route: 'openai', key: KEY, model: 'm' }, Q, { fetch: stand(() => sse([{ choices: [{ delta: {}, finish_reason: 'content_filter' }] }])) }), 'declined')
})

await step('gemini: the request, thoughts left out, and what stops it', async () => {
  const f = stand(() => sse([
    { candidates: [{ content: { parts: [{ text: 'thinking aloud', thought: true }] } }] },
    { candidates: [{ content: { parts: [{ text: '{"name": "a box"}' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 20, thoughtsTokenCount: 80 }, modelVersion: 'gemini-x' },
  ]))
  const r = await reply({ route: 'gemini', key: KEY, model: 'gemini-x' }, Q, { fetch: f })
  assert.equal(r.text, '{"name": "a box"}')
  assert.deepEqual(r.tokens, { in: 500, out: 100 })
  const [{ url, headers, body }] = f.seen
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-x:streamGenerateContent?alt=sse')
  assert.equal(headers['x-goog-api-key'], KEY)
  assert.ok(!url.includes(KEY), 'the key is in the address')
  assert.equal(body.system_instruction.parts[0].text, 'the brief')
  assert.deepEqual(body.contents[0].parts[0], { inline_data: { mime_type: 'image/png', data: 'AAAA' } })
  await fails(() => reply({ route: 'gemini', key: KEY, model: 'gemini-x' }, Q, { fetch: stand(() => sse([{ promptFeedback: { blockReason: 'SAFETY' } }])) }), 'declined')
  await fails(() => reply({ route: 'gemini', key: KEY, model: 'gemini-x' }, Q, { fetch: stand(() => sse([{ candidates: [{ finishReason: 'SAFETY' }] }])) }), 'declined')
  // A model's name cannot take the request somewhere else.
  const odd = stand(() => sse([{ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }] }]))
  await reply({ route: 'gemini', key: KEY, model: '../../evil?x=' }, Q, { fetch: odd })
  assert.ok(odd.seen[0].url.startsWith('https://generativelanguage.googleapis.com/v1beta/models/..%2F..%2Fevil%3Fx%3D:'))
})

await step('a key goes only to its own provider', async () => {
  for (const route of Object.keys(AT)) {
    const f = stand(() => sse([{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } }, { type: 'message_stop' }, { choices: [{ delta: { content: 'x' }, finish_reason: 'stop' }] }, { candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }] }]))
    await reply({ route, key: KEY, model: 'm' }, Q, { fetch: f })
    const l = stand(() => json({ data: [], models: [] }))
    await models(route, KEY, { fetch: l })
    for (const { url } of [...f.seen, ...l.seen]) { assert.equal(new URL(url).origin, AT[route]); assert.ok(!url.includes(KEY)) }
    assert.ok(new URL(ABOUT[route].keys).protocol === 'https:')
  }
})

await step('what a provider refuses is said in plain words, without the key', async () => {
  const c = { route: 'anthropic', key: KEY, model: 'claude-opus-5-5' }
  await fails(() => reply(c, Q, { fetch: stand(() => json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401)) }), 'key')
  await fails(() => reply({ ...c, route: 'gemini' }, Q, { fetch: stand(() => json({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.' } }, 400)) }), 'key')
  await fails(() => reply(c, Q, { fetch: stand(() => json({ error: { message: 'rate limited' } }, 429)) }), 'limit')
  await fails(() => reply({ ...c, route: 'openrouter' }, Q, { fetch: stand(() => json({ error: { message: 'Insufficient credits' } }, 402)) }), 'limit')
  // Anthropic's own answer to an account with no credit (met with a real key on November 26): 400, and a limit all the same.
  await fails(() => reply(c, Q, { fetch: stand(() => json({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' } }, 400)) }), 'limit')
  await fails(() => reply(c, Q, { fetch: stand(() => json({}, 529)) }), 'busy')
  const asked = await fails(() => reply(c, Q, { fetch: stand(() => json({ error: { message: `model: not found ${'x'.repeat(500)}` } }, 404)) }), 'asked')
  assert.ok(asked.message.length < 280)
  await fails(() => reply(c, Q, { fetch: async () => { throw new TypeError('Failed to fetch') } }), 'line')
  await fails(() => reply(c, Q, { fetch: stand(() => sse([])) }), 'line')
  // A stream that breaks part way.
  const broken = () => new Response(new ReadableStream({ start(s) { s.enqueue(new TextEncoder().encode('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"half"}}\n\n')); s.error(new Error('reset')) } }))
  await fails(() => reply(c, Q, { fetch: async () => broken() }), 'line')
  // A stream that ends cleanly before its provider said the answer was over: cut short, not an answer, for every provider.
  await fails(() => reply(c, Q, { fetch: stand(() => sse([{ type: 'content_block_delta', delta: { type: 'text_delta', text: '{"name": "a bo' } }])) }), 'line')
  await fails(() => reply({ ...c, route: 'openai' }, Q, { fetch: stand(() => sse([{ choices: [{ delta: { content: '{"name": "a bo' } }] }])) }), 'line')
  await fails(() => reply({ ...c, route: 'gemini' }, Q, { fetch: stand(() => sse([{ candidates: [{ content: { parts: [{ text: '{"name": "a bo' }] } }] }])) }), 'line')
})

await step('the models a key can use', async () => {
  const a = await models('anthropic', KEY, { fetch: stand(() => json({ data: [{ id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' }, { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5' }] })) })
  assert.deepEqual(a[0], { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' })
  const o = await models('openai', KEY, { fetch: stand(() => json({ data: [{ id: 'old-writer', created: 1 }, { id: 'text-embedding-9', created: 9 }, { id: 'new-writer', created: 5 }, { id: 'tts-2', created: 7 }, { id: 'gpt-image-3', created: 8 }, { id: 'sora-2', created: 10 }, { id: 'gpt-live-1', created: 11 }, { id: 'babbage-002', created: 2 }, { id: 'davinci-002', created: 3 }] })) })
  assert.deepEqual(o.map((m) => m.id), ['new-writer', 'old-writer'])
  const g = await models('gemini', KEY, { fetch: stand(() => json({ models: [{ name: 'models/gemini-a', displayName: 'Gemini A', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embedding-1', supportedGenerationMethods: ['embedContent'] }, { name: 'models/gemini-b', displayName: 'Gemini B', supportedGenerationMethods: ['generateContent', 'countTokens'] }] })) })
  assert.deepEqual(g, [{ id: 'gemini-b', name: 'Gemini B' }, { id: 'gemini-a', name: 'Gemini A' }])
  await fails(() => models('openai', KEY, { fetch: stand(() => json({ error: { message: 'Incorrect API key provided' } }, 401)) }), 'key')
})

await step('smarter defaults across all four providers', async () => {
  const list = (...ids) => ids.map((id) => ({ id, name: id }))

  // OpenAI: latest 6.2 generation beats bare 5.5 (even when 5.5 has a newer created timestamp);
  // sol beats astra/luna within 6.2; undated alias beats dated snapshot; small/specialized/fine-tunes stay out of default.
  const oai = await models('openai', KEY, {
    fetch: stand(() => json({
      data: [
        { id: 'gpt-5.5', created: 100 },
        { id: 'gpt-6-cyber', created: 99 },
        { id: 'gpt-6.2-mini', created: 98 },
        { id: 'gpt-6.2-sol-2026-11-10', created: 97 },
        { id: 'gpt-6.2-luna', created: 95 },
        { id: 'gpt-6.2-astra', created: 94 },
        { id: 'gpt-6.2-sol', created: 90 },
        { id: 'gpt-6.1-sol', created: 80 },
        { id: 'gpt-5-codex', created: 85 },
        { id: 'ft:gpt-6.2-sol:org::1', created: 120 },
      ],
    })),
  })
  assert.equal(oai[0].id, 'gpt-6.2-sol')
  assert.equal(preferred('openai', oai)?.id, 'gpt-6.2-sol')
  assert.deepEqual(oai.slice(0, 4).map((m) => m.id), ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.2-luna', 'gpt-6.2-sol-2026-11-10'])
  assert.equal(preferred('openai', list('gpt-5.5', 'gpt-6.2-astra', 'gpt-6.2-luna'))?.id, 'gpt-6.2-astra')
  assert.equal(preferred('openai', list('gpt-5.5', 'gpt-6.2-luna'))?.id, 'gpt-6.2-luna')
  assert.equal(preferred('openai', list('gpt-6.2-mini', 'gpt-6.2'))?.id, 'gpt-6.2')
  assert.equal(preferred('openai', list('gpt-6.2-sol', 'gpt-7-nova'))?.id, 'gpt-7-nova')
  assert.equal(preferred('openai', list('gpt-5.5', 'gpt-6.2-sol-2026-11-10'))?.id, 'gpt-6.2-sol-2026-11-10')
  assert.equal(preferred('openai', list('gpt-4', 'gpt-4o', 'gpt-4.1'))?.id, 'gpt-4.1')
  assert.equal(preferred('openai', list('gpt-4', 'gpt-4o'))?.id, 'gpt-4o')
  assert.equal(preferred('openai', list('o4-mini', 'o3', 'gpt-6-cyber'))?.id, 'o3')

  // Anthropic: newest Opus > Sonnet > Fable; undated alias beats compact YYYYMMDD snapshot; dated newer beats undated older; future versions win automatically.
  assert.equal(preferred('anthropic', list('claude-haiku-5-5', 'claude-opus-5-5-20260925', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-4-6'))?.id, 'claude-opus-5-5')
  assert.equal(preferred('anthropic', list('claude-opus-4-6', 'claude-opus-5-5-20260925', 'claude-opus-5-5-20261015'))?.id, 'claude-opus-5-5-20261015')
  assert.equal(preferred('anthropic', list('claude-opus-5-5', 'claude-sonnet-6-0'))?.id, 'claude-sonnet-6-0')

  // Gemini: Gemini 4 element tiers beat older 2.5/3.x pro/flash; neon > argon > carbon > hydrogen; previews, lite, orchestrator and gemma stay below GA mainline.
  assert.equal(preferred('gemini', list('gemini-2.5-pro', 'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-neon', 'gemini-4-neon-preview-11-2026', 'gemini-pro-orchestrator-neon', 'gemma-3-27b-it'))?.id, 'gemini-4-neon')
  assert.equal(preferred('gemini', list('gemini-2.5-pro', 'gemini-4-carbon', 'gemini-4-hydrogen'))?.id, 'gemini-4-carbon')
  assert.equal(preferred('gemini', list('gemini-4-flash', 'gemini-4-pro'))?.id, 'gemini-4-pro')
  assert.equal(preferred('gemini', list('gemini-2.5-pro', 'gemini-3.8-flash', 'gemini-2.5-flash-lite'))?.id, 'gemini-3.8-flash')
  assert.equal(preferred('gemini', list('gemini-4-neon', 'gemini-5-krypton'))?.id, 'gemini-5-krypton')

  // OpenRouter: clean frontier models beat :free/:batch/:beta variants and meta-routers; picks latest version per lab and falls back cleanly across labs.
  assert.equal(preferred('openrouter', list('openrouter/auto', 'mistral/large-3', 'anthropic/claude-opus-5.5:free', 'anthropic/claude-3.7-sonnet', 'openai/gpt-6.2-sol', 'google/gemini-4-neon', 'anthropic/claude-opus-5.5'))?.id, 'anthropic/claude-opus-5.5')
  assert.equal(preferred('openrouter', list('openrouter/auto', 'mistral/large-3', 'anthropic/claude-haiku-5.5', 'openai/gpt-5.5', 'openai/gpt-6.2-sol', 'google/gemini-4-neon'))?.id, 'openai/gpt-6.2-sol')
  assert.equal(preferred('openrouter', list('openrouter/auto', 'mistral/large-3', 'google/gemini-2.5-pro', 'google/gemini-4-neon'))?.id, 'google/gemini-4-neon')

  // Preserves a visitor's saved model when still listed; falls back to the smart default if it disappeared.
  assert.equal(preferred('openai', oai, 'gpt-6.2-astra')?.id, 'gpt-6.2-astra')
  assert.equal(preferred('openai', oai, 'gpt-removed')?.id, 'gpt-6.2-sol')
  assert.equal(preferred('openai', []), undefined)
})

await step('what is connected is kept for this tab, remembered by this browser only when asked, and a record that is not one is nothing', async () => {
  const stand = () => { const held = new Map(); return { held, getItem: (k) => held.get(k) ?? null, setItem: (k, v) => held.set(k, v), removeItem: (k) => held.delete(k) } }
  const tab = stand(), browser = stand()
  globalThis.sessionStorage = tab; globalThis.localStorage = browser
  assert.equal(kept(), null)
  // By default this tab alone (#81): nothing is written that outlives it.
  assert.equal(keep({ route: 'gemini', key: KEY, model: 'gemini-x' }), true)
  assert.deepEqual(kept(), { route: 'gemini', key: KEY, model: 'gemini-x' })
  assert.equal(browser.held.size, 0, 'a key not asked to be remembered is not in localStorage')
  assert.equal(remembered(), false)
  // Remembered when asked: in this browser's storage, and out of the tab's.
  assert.equal(keep({ route: 'gemini', key: KEY, model: 'gemini-y' }, true), true)
  assert.equal(tab.held.size, 0)
  assert.equal(remembered(), true)
  assert.deepEqual(kept(), { route: 'gemini', key: KEY, model: 'gemini-y' })
  // A key remembered before this change is still read.
  tab.held.clear(); browser.held.set('village.ai', JSON.stringify({ route: 'openai', key: KEY, model: 'gpt-x' }))
  assert.deepEqual(kept(), { route: 'openai', key: KEY, model: 'gpt-x' })
  // This tab's own comes first.
  tab.held.set('village.ai', JSON.stringify({ route: 'anthropic', key: KEY, model: 'claude-x' }))
  assert.equal(kept()?.route, 'anthropic')
  // Forgotten from both.
  keep(null)
  assert.equal(tab.held.size + browser.held.size, 0)
  browser.held.set('village.ai', JSON.stringify({ route: 'elsewhere', key: KEY, model: 'm' }))
  assert.equal(kept(), null)
  browser.held.set('village.ai', '{not json')
  assert.equal(kept(), null)
  browser.held.clear()
  const refuses = { getItem() { throw new Error('no') }, setItem() { throw new Error('no') }, removeItem() { throw new Error('no') } }
  globalThis.sessionStorage = refuses; globalThis.localStorage = refuses
  assert.equal(keep({ route: 'gemini', key: KEY, model: 'gemini-x' }), false)
  assert.equal(keep({ route: 'gemini', key: KEY, model: 'gemini-x' }, true), false)
  assert.equal(kept(), null)
})

// ── #386: refusals after partial text, list timeout, making notices & ticker, connect races/Stop/ARIA, ask Stop & header timeout ──

await step('#386 task 1: refusal after partial text throws declined across all providers and is not retried by maker', async () => {
  // Anthropic: text delta then stop_reason 'refusal'
  await fails(() => reply({ route: 'anthropic', key: KEY, model: 'claude-opus-5-5' }, Q, {
    fetch: stand(() => sse([
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'I cannot make that.' } },
      { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ])),
  }), 'declined')
  // Gemini: text then promptFeedback.blockReason, and text then finishReason !== STOP
  await fails(() => reply({ route: 'gemini', key: KEY, model: 'gemini-4-neon' }, Q, {
    fetch: stand(() => sse([
      { candidates: [{ content: { parts: [{ text: 'Sure, here is' }] } }] },
      { promptFeedback: { blockReason: 'SAFETY' } },
    ])),
  }), 'declined')
  await fails(() => reply({ route: 'gemini', key: KEY, model: 'gemini-4-neon' }, Q, {
    fetch: stand(() => sse([
      { candidates: [{ content: { parts: [{ text: '{"name": "half' }] }, finishReason: 'SAFETY' }] },
    ])),
  }), 'declined')
  // OpenAI & OpenRouter: text then finish_reason 'content_filter'
  for (const route of ['openai', 'openrouter']) {
    await fails(() => reply({ route, key: KEY, model: 'm' }, Q, {
      fetch: stand(() => sse([
        { choices: [{ delta: { content: 'Sorry, I cannot' } }] },
        { choices: [{ delta: {}, finish_reason: 'content_filter' }] },
      ])),
    }), 'declined')
  }
  // End-to-end with maker.mjs `make`: partial text followed by refusal must NOT be retried (only 1 fetch).
  const f = stand(() => sse([
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'I cannot build this.' } },
    { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 6 } },
    { type: 'message_stop' },
  ]))
  const fakeWorld = {
    address: 'test',
    at: async ([x, y, z]) => ({ kind: y <= 10 ? 1 : 0, material: y <= 10 ? 1 : 0, ground: 10 }),
    look: async ([x, , z]) => ({ at: [x, 10, z] }),
  }
  const r = await make({
    wish: 'a forbidden thing',
    world: fakeWorld,
    where: { at: [0, 0] },
    dry: true,
    model: async (q) => {
      const got = await reply({ route: 'anthropic', key: KEY, model: 'claude-opus-5-5' }, q, { fetch: f })
      return { text: got.text, model: got.model, ms: got.ms, cost: 0 }
    },
  })
  assert.equal(r.state, 'refused')
  assert.equal(r.tries, 1, `declined reply was retried (${r.tries} tries)`)
  assert.equal(f.seen.length, 1, `provider was called ${f.seen.length} times instead of once`)
})

await step('#386 task 3b: models() times out a stalled fetch and a stalled body in plain words', async () => {
  const stalled = async (_url, init = {}) => new Promise((_resolve, reject) => {
    const keepAlive = setTimeout(() => {}, 5000)
    const abort = () => { clearTimeout(keepAlive); reject(init.signal.reason ?? new DOMException('Timed out', 'TimeoutError')) }
    if (init.signal?.aborted) abort()
    else init.signal?.addEventListener('abort', abort, { once: true })
  })
  // Default call passes an AbortSignal (the ~10 s timeout) even when caller gives no signal.
  let passedSignal
  await models('anthropic', KEY, { fetch: async (_u, init = {}) => { passedSignal = init.signal; return json({ data: [] }) } })
  assert.ok(passedSignal instanceof AbortSignal, 'models() must attach a timeout AbortSignal by default')
  // Short timeout proves plain-word failure without error codes.
  const e1 = await fails(() => models('anthropic', KEY, { fetch: stalled, timeoutMs: 30 }), 'line')
  assert.match(e1.message, /took too long/i, `expected plain timeout message, got: ${e1.message}`)
  assert.doesNotMatch(e1.message, /TimeoutError|AbortError|DOMException/, `error code leaked: ${e1.message}`)
  // A response whose body hangs after headers must also time out, not silently succeed as [].
  const hangingBody = async (_url, init = {}) => ({
    ok: true,
    status: 200,
    json: () => new Promise((_res, rej) => {
      const keepAlive = setTimeout(() => {}, 5000)
      const abort = () => { clearTimeout(keepAlive); rej(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')) }
      if (init.signal?.aborted) abort()
      else init.signal?.addEventListener('abort', abort, { once: true })
    }),
  })
  const e2 = await fails(() => models('openai', KEY, { fetch: hangingBody, timeoutMs: 30 }), 'line')
  assert.match(e2.message, /took too long/i, `expected plain timeout message for stalled body, got: ${e2.message}`)
})

/** Minimal DOM environment for running page/making.ts, page/connect.ts and page/ask.ts in Node. */
function makeDom() {
  const listeners = new Map()
  class FakeNode {
    constructor(nodeType, text = '') { this.nodeType = nodeType; this._text = text; this.parentNode = null }
    get textContent() { return this._text }
    set textContent(v) { this._text = String(v) }
    remove() { if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); this.parentNode = null } }
  }
  class FakeElement extends FakeNode {
    constructor(tag) {
      super(1)
      this.tagName = tag.toUpperCase()
      this.id = ''
      this.className = ''
      this.dataset = {}
      this.style = { cssText: '', opacity: '', setProperty() {}, removeProperty() {} }
      this.attrs = new Map()
      this.children = []
      this.hidden = false
      this.value = ''
      this.type = ''
      this.name = ''
      this.checked = false
      this.title = ''
      this.href = ''
      this.open = false
      this._ev = new Map()
      this.textLog = []
      this.focused = false
    }
    get classList() {
      const self = this
      return {
        add(...cs) { const s = new Set(self.className.split(/\s+/).filter(Boolean)); for (const c of cs) s.add(c); self.className = [...s].join(' ') },
        contains(c) { return self.className.split(/\s+/).includes(c) },
      }
    }
    get childElementCount() { return this.children.filter((c) => c.nodeType === 1).length }
    get options() { return this.children.filter((c) => c.tagName === 'OPTION') }
    get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text }
    set textContent(v) { this.children.length = 0; this._text = String(v); this.textLog.push(this._text) }
    setAttribute(k, v) { const s = String(v); this.attrs.set(k, s); if (k === 'id') this.id = s; else if (k === 'class') this.className = s; else if (k === 'name') this.name = s; else if (k === 'type') this.type = s; else if (k === 'value') this.value = s }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    hasAttribute(k) { return this.attrs.has(k) }
    append(...nodes) { for (const n of nodes) { const node = typeof n === 'string' ? new FakeNode(3, n) : n; node.remove?.(); node.parentNode = this; this.children.push(node) } }
    prepend(...nodes) { for (const n of [...nodes].reverse()) { const node = typeof n === 'string' ? new FakeNode(3, n) : n; node.remove?.(); node.parentNode = this; this.children.unshift(node) } }
    replaceChildren(...nodes) { for (const c of this.children) c.parentNode = null; this.children = []; this._text = ''; this.append(...nodes) }
    addEventListener(type, fn) { if (!this._ev.has(type)) this._ev.set(type, []); this._ev.get(type).push(fn) }
    dispatchEvent(e) { for (const fn of [...(this._ev.get(e.type) ?? [])]) fn(e) }
    click() { this.onclick?.(); this.dispatchEvent({ type: 'click', target: this }) }
    focus() { this.focused = true }
    scrollIntoView() {}
    showModal() { this.open = true }
    close() { if (!this.open) return; this.open = false; this.dispatchEvent({ type: 'close', target: this }) }
    closest(sel) { let p = this; while (p) { if (matchesOne(p, sel)) return p; p = p.parentNode } return null }
    querySelectorAll(sel) {
      const out = []
      const parts = sel.split(',').map((s) => s.trim())
      const walk = (n) => {
        for (const c of n.children ?? []) {
          if (c.nodeType === 1) { if (parts.some((p) => matchesSel(c, p))) out.push(c); walk(c) }
        }
      }
      walk(this)
      return out
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
    set innerHTML(html) {
      this.replaceChildren()
      if (this.id === 'connect') {
        const mk = (tag, attrs = {}, children = []) => {
          const e = new FakeElement(tag)
          for (const [k, v] of Object.entries(attrs)) {
            if (k === 'hidden') e.hidden = !!v
            else if (k === 'text') e.textContent = v
            else e.setAttribute(k, v)
          }
          if (children.length) e.append(...children)
          return e
        }
        const routes = ['anthropic', 'openai', 'gemini', 'openrouter'].map((r) => mk('label', {}, [mk('input', { type: 'radio', name: 'connect-route', value: r })]))
        const saidAttrs = {}
        const saidMatch = /<p class="said"([^>]*)>/.exec(html)
        if (saidMatch) for (const [, k, v] of saidMatch[1].matchAll(/([a-z-]+)="([^"]*)"/g)) saidAttrs[k] = v
        this.append(
          mk('header', { id: 'connect-h', text: 'Connect your own AI' }),
          mk('div', { class: 'vx-dialog-body' }, [
            mk('p', { class: 'wish', hidden: true }),
            mk('section', { class: 'giving' }, [mk('div', { class: 'vx-toggle-group routes' }, routes)]),
            mk('div', { class: 'vx-field giving' }, [
              mk('div', { class: 'named' }, [mk('label', { for: 'connect-key', class: 'vx-field-label' }), mk('a', { class: 'get' })]),
              mk('div', { class: 'key' }, [
                mk('span', { class: 'vx-well' }, [mk('input', { id: 'connect-key', type: 'password' })]),
                mk('button', { class: 'vx-button reveal', type: 'button' }, [mk('span', { text: 'Show' })]),
              ]),
            ]),
            mk('label', { class: 'vx-check giving remember' }, [mk('input', { type: 'checkbox', id: 'connect-remember' })]),
            mk('dl', { class: 'on', hidden: true }, [mk('span', { class: 'who' }), mk('dd', { class: 'ends' }), mk('dd', { class: 'where' })]),
            mk('label', { class: 'vx-field models', hidden: true }, [mk('span', { class: 'pick' }, [mk('select')])]),
            mk('p', { class: 'said', ...saidAttrs }),
            mk('p', { class: 'truth', id: 'connect-truth' }),
            mk('details', {}, [mk('p', { class: 'how' })]),
          ]),
          mk('footer', {}, [
            mk('button', { class: 'vx-button forget gap', hidden: true }, [mk('span', { text: 'Forget this key' })]),
            mk('button', { class: 'vx-button later' }, [mk('span', { text: 'Not now' })]),
            mk('button', { class: 'vx-button go' }, [mk('span', { text: 'Connect' })]),
          ]),
        )
      }
    }
  }
  const matchesOne = (el, sel) => {
    if (el.nodeType !== 1) return false
    const attrRe = /\[([a-z-]+)(?:=([^\]]+))?\]/g
    let s = sel
    for (const m of sel.matchAll(attrRe)) {
      const k = m[1], v = m[2]?.replace(/^['"]|['"]$/g, '')
      if (k === 'hidden') { if (!el.hidden) return false }
      else if (v === undefined) { if (!el.hasAttribute(k)) return false }
      else { const actual = k === 'name' ? el.name : k === 'value' ? el.value : el.getAttribute(k); if (actual !== v) return false }
      s = s.replace(m[0], '')
    }
    const classes = [...s.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1])
    for (const c of classes) if (!el.classList.contains(c)) return false
    const id = /#([a-zA-Z0-9_-]+)/.exec(s)?.[1]
    if (id && el.id !== id) return false
    const tag = /^[a-zA-Z0-9]+/.exec(s)?.[0]
    if (tag && el.tagName !== tag.toUpperCase()) return false
    return true
  }
  const matchesSel = (el, sel) => {
    const tokens = sel.trim().split(/\s+/)
    if (!matchesOne(el, tokens.at(-1))) return false
    let cur = el.parentNode
    for (let i = tokens.length - 2; i >= 0; i--) {
      while (cur && !matchesOne(cur, tokens[i])) cur = cur.parentNode
      if (!cur) return false
      cur = cur.parentNode
    }
    return true
  }
  const head = new FakeElement('head'), body = new FakeElement('body'), askEl = new FakeElement('div')
  askEl.id = 'ask'
  body.append(askEl)
  const doc = {
    head,
    body,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (t) => new FakeNode(3, t),
    querySelector: (s) => body.querySelector(s) ?? head.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
  }
  const win = {
    document: doc,
    location: { search: '?kit=plain', hash: '', pathname: '/city', hostname: '127.0.0.1' },
    history: { replaceState() {} },
    innerHeight: 720,
    visualViewport: { height: 720, addEventListener() {} },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn) },
    Option: class extends FakeElement { constructor(text, value) { super('option'); this.textContent = text; this.value = value } },
  }
  const prev = {}
  const install = () => {
    for (const [k, v] of Object.entries(win)) { prev[k] = globalThis[k]; globalThis[k] = v }
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v }
  }
  return { doc, install, restore }
}

await step('#386 task 2: making.ts raises HUD notice with why and next try for make/happen/director and clears old drawing ticker', async () => {
  const dom = makeDom()
  dom.install()
  const origSetInterval = globalThis.setInterval, origClearInterval = globalThis.clearInterval, origSetTimeout = globalThis.setTimeout, origFetch = globalThis.fetch
  const intervals = [], cleared = new Set(), timeouts = []
  let nextId = 1
  globalThis.setInterval = (fn, ms) => { const id = nextId++; intervals.push({ id, fn, ms }); return id }
  globalThis.clearInterval = (id) => { if (id !== undefined) cleared.add(id) }
  globalThis.setTimeout = (fn, ms) => { const id = nextId++; timeouts.push({ id, fn, ms }); return id }
  globalThis.fetch = async () => new Response('[]', { status: 404 })
  try {
    const notices = [], cues = []
    const hud = {
      notice: (text, ms) => { notices.push({ text, ms }) },
      cue: (text, at) => { const c = { text, at, removed: false, remove() { this.removed = true } }; cues.push(c); return c },
      panel: () => dom.doc.createElement('div'),
      choose: async () => 2,
      line: { onsubmit: null },
    }
    const stubAsker = {
      known: true, busy: 0, aim: null, kept: null,
      hello: async () => true, guess: async () => null, drivable: async () => false, faces: async () => null, imagine: async () => null, call: async () => null,
      put: async () => ({ stage: 'done', state: 'refused' }),
      realm: async () => ({ stage: 'done', state: 'refused' }),
      ask: async (_ask, each) => {
        each({ stage: 'place', at: [100, 10, 200], facing: 'south' })
        // Two 'drawing' stages in one Make: the first ticker must be cleared before assigning the second.
        each({ stage: 'drawing' })
        each({ stage: 'drawing' })
        return { stage: 'done', state: 'refused', why: 'none of it would stand: too top-heavy' }
      },
      rule: async (_wish, _how, each) => {
        each({ stage: 'writing', try: 1 })
        return { stage: 'done', state: 'refused', why: 'the helper is not answering: check helper' }
      },
    }
    const wish = making(hud, stubAsker, () => ({ eye: [0, 20, 0], toward: [0, 0, 1] }))

    // 1) make() failure WITH `at` already set must still raise a HUD notice with why and next try, and clear both drawing intervals.
    await wish.thing({ wish: 'a crooked tower' })
    assert.equal(intervals.length, 2, `expected 2 drawing intervals created, got ${intervals.length}`)
    assert.ok(cleared.has(intervals[0].id), 'first drawing interval leaked when second drawing stage arrived')
    assert.ok(cleared.has(intervals[1].id), 'second drawing interval was not cleared on finish')
    assert.ok(notices.length === 1, `make() with place set raised ${notices.length} HUD notices (wanted 1)`)
    assert.match(notices[0].text, /Not made: none of it would stand/i)
    assert.match(notices[0].text, /try/i, `make() notice missing a next try: ${notices[0].text}`)

    // 2) happen() (rule) failure must also raise a HUD notice with why and next try.
    notices.length = 0
    await wish({ wish: 'rule: everyone jumps' })
    assert.equal(notices.length, 1, `happen() failure raised ${notices.length} HUD notices (wanted 1)`)
    assert.match(notices[0].text, /the helper is not answering/i)
    assert.match(notices[0].text, /try/i, `happen() notice missing a next try: ${notices[0].text}`)

    // 3) director() failure must also raise a HUD notice with why and next try.
    notices.length = 0
    await wish.director('director: more rain')
    assert.equal(notices.length, 1, `director() failure raised ${notices.length} HUD notices (wanted 1)`)
    assert.match(notices[0].text, /the helper is not answering/i)
    assert.match(notices[0].text, /try/i, `director() notice missing a next try: ${notices[0].text}`)
  } finally {
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    globalThis.setTimeout = origSetTimeout
    globalThis.fetch = origFetch
    dom.restore()
  }
})

await step('#386 task 3a/c/d/e: connect.ts guards Not now, reports replaced remembered key, honest Stop while streaming/building, live region ARIA', async () => {
  const dom = makeDom()
  dom.install()
  const standStore = () => { const held = new Map(); return { held, getItem: (k) => held.get(k) ?? null, setItem: (k, v) => held.set(k, v), removeItem: (k) => held.delete(k) } }
  const tab = standStore(), browser = standStore()
  const origSession = globalThis.sessionStorage, origLocal = globalThis.localStorage, origFetch = globalThis.fetch
  const origSetTimeout = globalThis.setTimeout, pendingTimers = new Set()
  globalThis.setTimeout = (fn, ms, ...args) => { const id = origSetTimeout(() => { pendingTimers.delete(id); fn(...args) }, ms); pendingTimers.add(id); return id }
  globalThis.sessionStorage = tab
  globalThis.localStorage = browser
  try {
    const wishListeners = new Set()
    const notices = []
    let currentAsk = null
    const hud = {
      choose: async () => 1,
      notice: (text, ms) => notices.push({ text, ms }),
    }
    const conn = connect({
      hud,
      input: { push: () => () => {} },
      wish: { on: (fn) => { wishListeners.add(fn); return () => wishListeners.delete(fn) } },
      asking: () => currentAsk,
    })
    const emit = (stage, ask) => { for (const fn of wishListeners) fn(stage, ask) }

    // 3(e): Live region element that `say` writes to must have role="status" and aria-live="polite".
    const heardEl = dom.doc.querySelector('.ai-hide')
    assert.ok(heardEl, 'missing live-region status element')
    assert.equal(heardEl.getAttribute('role'), 'status')
    assert.equal(heardEl.getAttribute('aria-live'), 'polite', 'live region missing aria-live="polite"')
    assert.equal(heardEl.getAttribute('aria-atomic'), 'true')

    // 3(a): Clicking Not now while `go` awaits `models()` must NOT save the key.
    let resolveList
    globalThis.fetch = async () => new Promise((r) => { resolveList = () => r(json({ data: [{ id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' }] })) })
    conn.open()
    const dialog = dom.doc.querySelector('#connect')
    const saidEl = dialog.querySelector('#connect-said')
    assert.equal(saidEl.getAttribute('role'), 'status')
    assert.equal(saidEl.getAttribute('aria-live'), 'polite', '#connect-said missing aria-live="polite"')
    const keyField = dialog.querySelector('#connect-key')
    keyField.value = KEY
    dialog.querySelector('.go').click()
    await Promise.resolve()
    // Close via "Not now" right as the list resolves (even if list resolved before abort was observed).
    resolveList()
    dialog.querySelector('.later').click()
    await new Promise((r) => origSetTimeout(r, 20))
    assert.equal(kept(), null, 'connect.ts saved a key after the visitor clicked Not now')
    assert.equal(tab.held.size + browser.held.size, 0, 'storage should remain empty after Not now')

    // 3(c): Replacing a remembered key says so in plain words (both tab-only clearing it and remember=true replacing it).
    keep({ route: 'openai', key: 'sk-old-remembered-key-1234', model: 'gpt-6.2-sol' }, true)
    assert.equal(remembered(), true)
    globalThis.fetch = async () => json({ data: [{ id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' }] })
    conn.open()
    keyField.value = KEY
    dialog.querySelector('#connect-remember').checked = true
    dialog.querySelector('.go').click()
    await new Promise((r) => origSetTimeout(r, 20))
    assert.match(dialog.querySelector('.said').textContent, /previously remembered key was replaced/i)
    dialog.close()

    conn.open()
    keyField.value = KEY
    dialog.querySelector('#connect-remember').checked = false
    dialog.querySelector('.go').click()
    await new Promise((r) => origSetTimeout(r, 20))
    const saidText = dialog.querySelector('.said').textContent
    assert.match(saidText, /previously remembered key was cleared/i, `expected cleared remembered key notice, got: "${saidText}"`)
    dialog.close()

    // 3(d): Stop during streaming says "Stopping…" (NOT "Nothing was made.") until `done` confirms the true outcome.
    const ask1 = { wish: 'a crystal arch' }
    currentAsk = ask1
    let abortObserved = false
    globalThis.fetch = async (_u, init = {}) => new Promise((_res, rej) => {
      init.signal?.addEventListener('abort', () => { abortObserved = true; rej(new DOMException('Aborted', 'AbortError')) }, { once: true })
    })
    const aiLine = dom.doc.querySelector('#ai-line')
    const p1 = conn.ask({ system: 's', prompt: 'p', pictures: [] }).catch((e) => e)
    await Promise.resolve()
    const stopBtn = aiLine.querySelector('button')
    assert.equal(stopBtn.textContent, 'Stop')
    stopBtn.click()
    const err1 = await p1
    assert.ok(abortObserved, 'Stop did not abort fetch')
    assert.equal(err1.message, 'let go')
    // Before `done` arrives, the line must say Stopping…, NOT "Nothing was made."
    assert.doesNotMatch(aiLine.textContent, /Nothing was made/i, `claimed "Nothing was made" before confirmation: "${aiLine.textContent}"`)
    assert.match(aiLine.textContent, /Stopping/i, `expected "Stopping…" while waiting for done, got: "${aiLine.textContent}"`)
    // When `done` arrives as refused, now it confirms "Stopped. Nothing was made." (even on try 1 with no cost).
    emit({ stage: 'done', state: 'refused', why: 'let go' }, ask1)
    assert.match(aiLine.textContent, /Stopped\. Nothing was made\./, `expected confirmed stop text on done, got: "${aiLine.textContent}"`)
    assert.equal(heardEl.textContent, 'Stopped. Nothing was made.')

    // 3(d) part 2: Stop on a retry where an earlier answer stood never claims "Nothing was made."
    const askRetry = { wish: 'a taller tower' }
    currentAsk = askRetry
    let attempt = 0
    globalThis.fetch = async (_u, init = {}) => {
      attempt++
      if (attempt === 1) {
        return sse([
          { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 100 } } },
          { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"name":"tower"}' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } },
          { type: 'message_stop' },
        ])
      }
      return new Promise((_res, rej) => {
        init.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    }
    await conn.ask({ system: 's', prompt: 'p', pictures: [] })
    const pRetry = conn.ask({ system: 's', prompt: 'p2', pictures: [] }).catch((e) => e)
    await Promise.resolve()
    stopBtn.click()
    await pRetry
    assert.doesNotMatch(aiLine.textContent, /Nothing was made/i)
    emit({ stage: 'done', state: 'there', name: 'tower' }, askRetry)
    assert.match(aiLine.textContent, /Stopped, but what an earlier answer made stands/i)

    // 3(d) part 3: Stop stays available while building; clicking Stop while building prevents retry and reports true outcome.
    const ask2 = { wish: 'a stone bridge' }
    currentAsk = ask2
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return sse([
        { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 100 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"name":"stone bridge"}' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } },
        { type: 'message_stop' },
      ])
    }
    await conn.ask({ system: 's', prompt: 'p', pictures: [] })
    assert.match(aiLine.textContent, /Building/i)
    assert.match(heardEl.textContent, /Building/i, 'Building stage was not announced to live region')
    assert.equal(stopBtn.hidden, false, 'Stop button disappeared while building')
    assert.equal(stopBtn.textContent, 'Stop')
    // Click Stop while building:
    stopBtn.click()
    assert.match(aiLine.textContent, /Stopping/i)
    // A retry call for the same ask must not call fetch again:
    const retryErr = await conn.ask({ system: 's', prompt: 'p', pictures: [] }).catch((e) => e)
    assert.equal(retryErr.message, 'let go')
    assert.equal(calls, 1, `Stop while building allowed a second provider call (${calls})`)
    // If maker still landed what was already built, the line honestly says so (never "Nothing was made").
    emit({ stage: 'done', state: 'there', name: 'stone bridge' }, ask2)
    assert.match(aiLine.textContent, /already built stands/i, `expected honest built outcome, got: "${aiLine.textContent}"`)
    assert.doesNotMatch(aiLine.textContent, /Nothing was made/i)
  } finally {
    for (const id of pendingTimers) clearTimeout(id)
    globalThis.setTimeout = origSetTimeout
    globalThis.sessionStorage = origSession
    globalThis.localStorage = origLocal
    globalThis.fetch = origFetch
    dom.restore()
  }
})

await step('#386 task 4: ask.ts supports AbortController Stop and header timeout without blocking the queue', async () => {
  const dom = makeDom()
  dom.install()
  const store = new Map([['village.helper', JSON.stringify({ url: 'http://127.0.0.1:5762', secret: 'test-secret' })]])
  const origLocal = globalThis.localStorage, origFetch = globalThis.fetch
  const origSetTimeout = globalThis.setTimeout, pendingTimers = new Set()
  globalThis.setTimeout = (fn, ms, ...args) => { const id = origSetTimeout(() => { pendingTimers.delete(id); fn(...args) }, ms); pendingTimers.add(id); return id }
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) }
  try {
    const eye = () => ({ eye: [0, 17, 0], toward: [0, 0, -1] })
    const a = asker(eye, () => 'Ada', { headerTimeoutMs: 40, quietMs: 60_000 })
    assert.equal(typeof a.stop, 'function', 'asker() must expose stop()')
    assert.equal(a.stop(), false, 'stop() returns false when nothing is active')

    // 1) Header timeout: first request stalls on headers, times out in plain words, and second queued request runs!
    let req = 0
    globalThis.fetch = async (_url, init = {}) => {
      req++
      if (req === 1) {
        return new Promise((_res, rej) => {
          init.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      }
      return new Response(`${JSON.stringify({ stage: 'done', state: 'there', name: 'tea crate' })}\n`, { status: 200 })
    }
    const p1 = a.ask({ wish: 'stalled thing' })
    const p2 = a.ask({ wish: 'second thing' })
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.state, 'refused')
    assert.match(r1.why ?? '', /took too long/i, `expected plain header timeout reason, got: ${r1.why}`)
    assert.equal(r2.state, 'there', `queued second ask was blocked by stalled first ask: ${JSON.stringify(r2)}`)

    // 2) Streaming request whose headers arrive in time is NOT aborted by the 40 ms header timeout!
    globalThis.fetch = async () => new Response(new ReadableStream({
      async start(c) {
        c.enqueue(new TextEncoder().encode(`${JSON.stringify({ stage: 'asking', try: 1 })}\n`))
        await new Promise((r) => origSetTimeout(r, 80))
        c.enqueue(new TextEncoder().encode(`${JSON.stringify({ stage: 'done', state: 'there', name: 'slow crate' })}\n`))
        c.close()
      },
    }), { status: 200 })
    const streamed = await a.ask({ wish: 'slow stream' })
    assert.equal(streamed.state, 'there', `header timeout killed an active stream after headers arrived: ${streamed.why}`)

    // 3) AbortController Stop during streaming (via Stop button) aborts immediately, sets no cut flag, and unblocks queue.
    let streamCount = 0
    globalThis.fetch = async () => {
      streamCount++
      if (streamCount === 1) {
        return new Response(new ReadableStream({
          start(c) { c.enqueue(new TextEncoder().encode(`${JSON.stringify({ stage: 'asking', try: 1 })}\n`)) },
        }), { status: 200 })
      }
      return new Response(`${JSON.stringify({ stage: 'done', state: 'there', name: 'after stop' })}\n`, { status: 200 })
    }
    const s1 = a.ask({ wish: 'hang stream' })
    const s2 = a.ask({ wish: 'queued after stop' })
    await new Promise((r) => origSetTimeout(r, 15))
    const helperLine = dom.doc.querySelector('#helper-line')
    const helperHeard = dom.doc.querySelector('.helper-hide')
    assert.ok(helperLine && !helperLine.hidden, 'helper Stop line should be visible during active helper ask')
    assert.equal(helperHeard?.getAttribute('role'), 'status')
    assert.equal(helperHeard?.getAttribute('aria-live'), 'polite')
    const stopBtn = helperLine.querySelector('button')
    assert.equal(stopBtn?.textContent, 'Stop')
    stopBtn.click()
    const [d1, d2] = await Promise.all([s1, s2])
    assert.equal(d1.state, 'refused')
    assert.equal(d1.why, 'stopped')
    assert.notEqual(d1.cut, true, 'user Stop must not set cut: true')
    assert.equal(d2.state, 'there', `queued ask after Stop did not complete: ${JSON.stringify(d2)}`)

    // 4) Programmatic asker.stop() and external AbortSignal also stop cleanly.
    globalThis.fetch = async (_u, init = {}) => new Promise((_res, rej) => {
      init.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true })
    })
    const pStop = a.ask({ wish: 'stop me via api' })
    await Promise.resolve()
    assert.equal(a.stop(), true)
    const dStop = await pStop
    assert.equal(dStop.state, 'refused')
    assert.equal(dStop.why, 'stopped')

    const ac = new AbortController()
    const pSig = a.ask({ wish: 'stop me via signal' }, () => {}, ac.signal)
    await Promise.resolve()
    ac.abort()
    const dSig = await pSig
    assert.equal(dSig.state, 'refused')
    assert.equal(dSig.why, 'stopped')
  } finally {
    for (const id of pendingTimers) clearTimeout(id)
    globalThis.setTimeout = origSetTimeout
    globalThis.localStorage = origLocal
    globalThis.fetch = origFetch
    dom.restore()
  }
})

await step('#386 task 5: maker.mjs honours AbortSignal and AbortError without falling back to an earlier best', async () => {
  // Partial valid reply: one solid grounded box plus a disconnected floating box of equal volume so `thing.kept < 0.85`
  // (triggers a retry while still recording a valid `best` from try 1).
  const partialReply = JSON.stringify({
    name: 'half crate',
    size: [4, 12, 4],
    parts: [
      ['box', 'wood', 'own', 0, 0, 0, 4, 2, 4],
      ['box', 'wood', 'own', 0, 8, 0, 4, 10, 4],
    ],
  })
  const fullReply = JSON.stringify({
    name: 'full crate',
    size: [4, 4, 4],
    parts: [['box', 'wood', 'own', 0, 0, 0, 4, 4, 4]],
  })
  const makeWorld = () => {
    const sends = []
    return {
      sends,
      address: 'test-stop',
      at: async ([, y]) => ({ kind: y <= 10 ? 1 : 0, material: y <= 10 ? 1 : 0, ground: 10 }),
      look: async ([x, , z]) => ({ at: [x, 10, z] }),
      tops: async ([x0, z0, x1, z1]) => {
        const n = (x1 - x0) * (z1 - z0)
        return { high: Array(n).fill(10), material: Array(n).fill(1) }
      },
      things: async () => [],
      send: async (rows, by, opts) => { sends.push({ rows, by, opts }); return { state: 'there' } },
    }
  }
  const fakeCore = (onCall = () => {}) => async () => {
    onCall()
    const buf = new ArrayBuffer(65536)
    return {
      memory: { buffer: buf },
      edits_room: () => 0,
      world_edit: () => {},
      bodies_release: () => {},
      bodies_count: () => 0,
      world_kind: () => 0,
    }
  }

  // 1) Try 1 produces a partial `best`; try 2 throws an AbortError (user Stop). Must return refused/'let go' and NOT send `best`.
  {
    const world = makeWorld()
    let calls = 0
    const r = await make({
      wish: 'a crate',
      world,
      where: { at: [0, 0] },
      core: fakeCore(),
      model: async () => {
        calls++
        if (calls === 1) return { text: partialReply, model: 'test', ms: 1, cost: 0 }
        throw Object.assign(new Error('let go'), { name: 'AbortError' })
      },
    })
    assert.equal(r.state, 'refused', `expected refused on AbortError with earlier best, got ${r.state}`)
    assert.equal(r.why, 'let go')
    assert.equal(r.tries, 2)
    assert.equal(world.sends.length, 0, 'maker placed earlier best after user Stop (AbortError)')
  }

  // 2) Non-abort provider failure on retry (including connect.ts's plain Error('let go') for busy/limit/line) still falls back to `best` from try 1.
  {
    const world = makeWorld()
    let calls = 0
    const r = await make({
      wish: 'a crate',
      world,
      where: { at: [0, 0] },
      core: fakeCore(),
      model: async () => {
        calls++
        if (calls === 1) return { text: partialReply, model: 'test', ms: 1, cost: 0 }
        throw new Error('let go')
      },
    })
    assert.equal(r.state, 'there', `expected fallback to best on non-abort error, got ${r.state} (${r.why})`)
    assert.equal(world.sends.length, 1)
  }

  // 3) AbortSignal forwarded to model and firing on retry with `best` returns refused/'let go' and sends nothing.
  {
    const world = makeWorld()
    const ac = new AbortController()
    let calls = 0, sawSignal = false
    const r = await make({
      wish: 'a crate',
      world,
      where: { at: [0, 0] },
      core: fakeCore(),
      signal: ac.signal,
      model: async (q) => {
        calls++
        if (q.signal === ac.signal) sawSignal = true
        if (calls === 1) return { text: partialReply, model: 'test', ms: 1, cost: 0 }
        ac.abort()
        throw new DOMException('Aborted', 'AbortError')
      },
    })
    assert.equal(sawSignal, true, 'make() did not forward signal to model()')
    assert.equal(r.state, 'refused')
    assert.equal(r.why, 'let go')
    assert.equal(world.sends.length, 0)
  }

  // 4) AbortSignal firing during settle() (while building / checking stands) stops before deliver().
  {
    const world = makeWorld()
    const ac = new AbortController()
    const notes = []
    const journal = { note: async (l) => notes.push(l), lines: async () => notes }
    const r = await make({
      wish: 'a crate',
      world,
      where: { at: [0, 0] },
      journal,
      signal: ac.signal,
      core: fakeCore(() => ac.abort()),
      model: async () => ({ text: fullReply, model: 'test', ms: 1, cost: 0 }),
    })
    assert.equal(r.state, 'refused', `expected refused when aborted during settle(), got ${r.state}`)
    assert.equal(r.why, 'let go')
    assert.equal(world.sends.length, 0, 'deliver() sent edit despite AbortSignal firing in settle()')
    assert.equal(notes.length, 0, 'journal recorded sending despite abort in settle()')
  }

  // 5) AbortSignal firing in deliver() before world.send (during journal.note) stops before sending and marks journal refused.
  {
    const world = makeWorld()
    const ac = new AbortController()
    const notes = []
    const journal = {
      note: async (l) => {
        notes.push(l)
        if (l.state === 'sending') ac.abort()
      },
      lines: async () => notes,
    }
    const r = await make({
      wish: 'a crate',
      world,
      where: { at: [0, 0] },
      journal,
      signal: ac.signal,
      core: fakeCore(),
      model: async () => ({ text: fullReply, model: 'test', ms: 1, cost: 0 }),
    })
    assert.equal(r.state, 'refused')
    assert.equal(r.why, 'let go')
    assert.equal(world.sends.length, 0, 'deliver() sent edit despite AbortSignal firing before world.send')
    assert.equal(notes.at(-1)?.state, 'refused', 'journal left state=sending after pre-send abort')
  }

  // 6) Pre-aborted AbortSignal skips ground and model completely.
  {
    const world = makeWorld()
    const ac = new AbortController()
    ac.abort()
    let modelCalls = 0
    const r = await make({
      wish: 'a crate',
      world,
      where: { at: [0, 0] },
      core: fakeCore(),
      signal: ac.signal,
      model: async () => { modelCalls++; return { text: fullReply, model: 'test', ms: 1, cost: 0 } },
    })
    assert.equal(r.state, 'refused')
    assert.equal(r.why, 'let go')
    assert.equal(modelCalls, 0)
    assert.equal(world.sends.length, 0)
  }

  // 7) put() also honours AbortSignal during settle().
  {
    const world = makeWorld()
    const ac = new AbortController()
    const dry = await make({
      wish: 'a crate',
      world,
      where: { at: [0, 0] },
      core: fakeCore(),
      dry: true,
      model: async () => ({ text: fullReply, model: 'test', ms: 1, cost: 0 }),
    })
    assert.equal(dry.state, 'dry')
    // Build a hold object by letting place fail once, then call put() with a signal aborted in settle().
    const blockedWorld = {
      ...makeWorld(),
      tops: async ([x0, z0, x1, z1]) => {
        const n = (x1 - x0) * (z1 - z0)
        return { high: Array(n).fill(10), material: Array(n).fill(5) }
      },
    }
    const held = await make({
      wish: 'a crate',
      world: blockedWorld,
      where: { at: [0, 0] },
      core: fakeCore(),
      model: async () => ({ text: fullReply, model: 'test', ms: 1, cost: 0 }),
    })
    assert.equal(held.state, 'held')
    const putRes = await put({
      hold: held.hold,
      world,
      where: { at: [0, 0] },
      core: fakeCore(() => ac.abort()),
      signal: ac.signal,
    })
    assert.equal(putRes.state, 'refused')
    assert.equal(putRes.why, 'let go')
    assert.equal(world.sends.length, 0)
  }

  // 8) When `instead` already removed the original on try 1 (`out.swapped`), aborting try 2 falls back to `best` so the original is never left missing.
  for (const mode of ['abortError', 'signal']) {
    const world = makeWorld()
    const origId = 'orig-1', origAt = [0, 11, 0]
    world.things = async () => [{ id: origId, at: origAt, held: null }]
    const journalLines = [{ id: origId, state: 'there', world: world.address, name: 'old crate', rows: [[0, 2, 11, 0, 10]] }]
    const journal = { note: async (l) => journalLines.push(l), lines: async () => journalLines }
    const ac = new AbortController()
    let calls = 0
    const r = await make({
      wish: 'a better crate',
      world,
      where: { at: [0, 0] },
      instead: { id: origId, at: origAt },
      journal,
      core: fakeCore(),
      signal: mode === 'signal' ? ac.signal : null,
      model: async () => {
        calls++
        if (calls === 1) return { text: partialReply, model: 'test', ms: 1, cost: 0 }
        if (mode === 'signal') ac.abort()
        throw Object.assign(new Error('let go'), { name: 'AbortError' })
      },
    })
    const removals = world.sends.filter((s) => s.opts?.gone === origId).length
    const placements = world.sends.filter((s) => !s.opts?.gone).length
    assert.equal(r.state, 'there', `instead (${mode}): expected fallback to best after original was removed, got ${r.state}`)
    assert.equal(removals, 1, `instead (${mode}): expected 1 removal, got ${removals}`)
    assert.equal(placements, 1, `instead (${mode}): expected 1 placement, got ${placements}`)
  }
})

await step('#386 task 6: connect.ts Stop reaches maker.mjs as AbortError (nothing placed, bar says so; provider failure still places best)', async () => {
  const dom = makeDom()
  dom.install()
  const standStore = () => { const held = new Map(); return { held, getItem: (k) => held.get(k) ?? null, setItem: (k, v) => held.set(k, v), removeItem: (k) => held.delete(k) } }
  const tab = standStore(), browser = standStore()
  const origSession = globalThis.sessionStorage, origLocal = globalThis.localStorage, origFetch = globalThis.fetch
  const origSetTimeout = globalThis.setTimeout, pendingTimers = new Set()
  globalThis.setTimeout = (fn, ms, ...args) => { const id = origSetTimeout(() => { pendingTimers.delete(id); fn(...args) }, ms); pendingTimers.add(id); return id }
  globalThis.sessionStorage = tab
  globalThis.localStorage = browser
  try {
    keep({ route: 'anthropic', key: KEY, model: 'claude-opus-5-5' }, false)
    const wishListeners = new Set()
    let currentAsk = null
    const conn = connect({
      hud: { choose: async () => 1, notice: () => {} },
      input: { push: () => () => {} },
      wish: { on: (fn) => { wishListeners.add(fn); return () => wishListeners.delete(fn) } },
      asking: () => currentAsk,
    })
    const emit = (stage, ask) => { for (const fn of wishListeners) fn(stage, ask) }
    const aiLine = dom.doc.querySelector('#ai-line')
    const stopBtn = aiLine.querySelector('button')

    const partialReply = JSON.stringify({
      name: 'half crate',
      size: [4, 12, 4],
      parts: [
        ['box', 'wood', 'own', 0, 0, 0, 4, 2, 4],
        ['box', 'wood', 'own', 0, 8, 0, 4, 10, 4],
      ],
    })
    const ssePartial = () => sse([
      { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 100 } } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: partialReply } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } },
      { type: 'message_stop' },
    ])
    const makeWorld = () => {
      const sends = []
      return {
        sends,
        address: 'test-connect-stop',
        at: async ([, y]) => ({ kind: y <= 10 ? 1 : 0, material: y <= 10 ? 1 : 0, ground: 10 }),
        look: async ([x, , z]) => ({ at: [x, 10, z] }),
        tops: async ([x0, z0, x1, z1]) => {
          const n = (x1 - x0) * (z1 - z0)
          return { high: Array(n).fill(10), material: Array(n).fill(1) }
        },
        things: async () => [],
        send: async (rows, by, opts) => { sends.push({ rows, by, opts }); return { state: 'there' } },
      }
    }
    const fakeCore = (onCall = () => {}) => async () => {
      onCall()
      const buf = new ArrayBuffer(65536)
      return {
        memory: { buffer: buf },
        edits_room: () => 0,
        world_edit: () => {},
        bodies_release: () => {},
        bodies_count: () => 0,
        world_kind: () => 0,
      }
    }
    const modelOf = () => async (q) => {
      const got = await conn.ask({ system: q.system, prompt: q.prompt, pictures: q.pictures ?? [] })
      return { text: got.text, model: 'claude-opus-5-5', ms: 1, cost: 0 }
    }

    // 1) Stop pressed while streaming try 2 after try 1 produced a partial `best`: nothing is placed and the bar says so.
    {
      const world = makeWorld()
      currentAsk = { wish: 'a crate' }
      let calls = 0
      globalThis.fetch = async (_u, init = {}) => {
        calls++
        if (calls === 1) return ssePartial()
        return new Promise((_res, rej) => {
          init.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true })
          origSetTimeout(() => stopBtn.click(), 0)
        })
      }
      const r = await make({ wish: currentAsk.wish, world, where: { at: [0, 0] }, core: fakeCore(), model: modelOf() })
      emit({ stage: 'done', state: r.state, why: r.why }, currentAsk)
      assert.equal(calls, 2)
      assert.equal(r.state, 'refused', `Stop during try 2 placed earlier best (state=${r.state})`)
      assert.equal(r.why, 'let go')
      assert.equal(world.sends.length, 0, 'Stop during try 2 must not send earlier best to the world')
      assert.match(aiLine.textContent, /Stopped\. Nothing was made\./, `expected confirmed stop text, got "${aiLine.textContent}"`)
    }

    // 2) Stop pressed while building try 1 before try 2 begins: no second fetch, nothing is placed, and the bar says so.
    {
      const world = makeWorld()
      currentAsk = { wish: 'another crate' }
      let calls = 0, clicked = false
      globalThis.fetch = async () => { calls++; return ssePartial() }
      const r = await make({
        wish: currentAsk.wish,
        world,
        where: { at: [0, 0] },
        core: fakeCore(() => { if (!clicked) { clicked = true; stopBtn.click() } }),
        model: modelOf(),
      })
      emit({ stage: 'done', state: r.state, why: r.why }, currentAsk)
      assert.equal(calls, 1, `Stop while building allowed a second provider call (${calls})`)
      assert.equal(r.state, 'refused', `Stop while building placed earlier best (state=${r.state})`)
      assert.equal(r.why, 'let go')
      assert.equal(world.sends.length, 0, 'Stop while building must not send earlier best to the world')
      assert.match(aiLine.textContent, /Stopped\. Nothing was made\./, `expected confirmed stop text, got "${aiLine.textContent}"`)
    }

    // 3) Plain provider failure on try 2 (without Stop) still falls back to `best` from try 1 and places it.
    {
      const world = makeWorld()
      currentAsk = { wish: 'a fallback crate' }
      let calls = 0
      globalThis.fetch = async () => {
        calls++
        if (calls === 1) return ssePartial()
        return json({ error: { message: 'overloaded' } }, 503)
      }
      const r = await make({ wish: currentAsk.wish, world, where: { at: [0, 0] }, core: fakeCore(), model: modelOf() })
      emit({ stage: 'done', state: r.state, why: r.why }, currentAsk)
      assert.equal(calls, 2)
      assert.equal(r.state, 'there', `provider failure without Stop should fall back to best, got ${r.state} (${r.why})`)
      assert.equal(world.sends.length, 1, 'provider failure without Stop should still place best')
    }
  } finally {
    for (const id of pendingTimers) clearTimeout(id)
    globalThis.setTimeout = origSetTimeout
    globalThis.sessionStorage = origSession
    globalThis.localStorage = origLocal
    globalThis.fetch = origFetch
    dom.restore()
  }
})

console.log(`\n${steps} steps passed. No provider was asked and no model was run.`)

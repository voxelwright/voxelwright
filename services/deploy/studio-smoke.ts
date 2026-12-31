// Production checks after the public assets have propagated. Never log tokens or response bodies.
import { AUDIO_PREFIX, WORLD_ORIGIN } from './public-routes.ts'

export async function checkStudioAudio({ fetchImpl = fetch, env = process.env }: { fetchImpl?: typeof fetch; env?: Readonly<Record<string, string | undefined>> } = {}): Promise<string> {
  const audio = `${WORLD_ORIGIN}${AUDIO_PREFIX}`
  const status = await fetchImpl(`${audio}/api/status`, { redirect: 'error', signal: AbortSignal.timeout(15_000) })
  if (!status.ok || status.headers.get('X-VW-Audio-Origin') !== 'live') {
    throw new Error('Audio Studio did not reach its VPS origin')
  }
  await status.body?.cancel()

  const { AUDIO_MCP_TOKEN, AUDIO_ACCESS_CLIENT_ID, AUDIO_ACCESS_CLIENT_SECRET } = env
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (AUDIO_MCP_TOKEN) {
    headers.Authorization = `Bearer ${AUDIO_MCP_TOKEN}`
  } else if (AUDIO_ACCESS_CLIENT_ID && AUDIO_ACCESS_CLIENT_SECRET) {
    headers['CF-Access-Client-Id'] = AUDIO_ACCESS_CLIENT_ID
    headers['CF-Access-Client-Secret'] = AUDIO_ACCESS_CLIENT_SECRET
  } else if (AUDIO_ACCESS_CLIENT_ID || AUDIO_ACCESS_CLIENT_SECRET) {
    throw new Error('Provide both Audio Studio Access service token secrets')
  } else {
    return 'Audio VPS reached. No MCP credentials configured for this check.'
  }

  const response = await fetchImpl(`${audio}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'studio-smoke', version: '1' } },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`Audio MCP initialization returned HTTP ${response.status}`)
  // Taken for a JSON-RPC answer: the line below asks for both parts that are read, and `?.` covers any other shape.
  const message = await response.json().catch(() => null) as { id?: unknown; result?: { protocolVersion?: unknown } } | null
  if (message?.id !== 1 || !message.result?.protocolVersion) throw new Error('Audio MCP returned no initialization result')
  return 'Audio VPS reached and MCP initialized.'
}

if (import.meta.main) console.log(await checkStudioAudio())

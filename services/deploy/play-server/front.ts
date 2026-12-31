// What install.sh asks about the Caddy that holds this machine's public ports (#2386). It reads that Caddy's own words,
// `caddy adapt`'s JSON, on stdin:
//
//   front.ts sites   every address it answers for, one a line: <http or https> <host> <port>
//   front.ts wild    "wild" where anything listens on every address at once, "named" where all are on addresses of theirs
import { readFileSync } from 'node:fs'

/** What is read of Caddy's own configuration, as `caddy adapt` prints it. Caddy leaves out whatever is empty. */
export interface CaddyConfig { apps?: { http?: { servers?: Record<string, CaddyServer> } } }
interface CaddyServer { listen?: string[]; routes?: CaddyRoute[]; tls_connection_policies?: unknown }
interface CaddyRoute { match?: { host?: string[] }[]; handle?: { handler: string; /** A subroute's. */ routes?: CaddyRoute[] }[] }

const servers = (config: CaddyConfig | null) => Object.values(config?.apps?.http?.servers ?? {})
const portOf = (listen: string) => Number(/:(\d+)$/.exec(listen)?.[1] ?? 0)
/** The hosts a server's routes name, however deep. */
const hostsOf = (routes: readonly CaddyRoute[] = []): string[] => routes.flatMap((r) => [...(r.match ?? []).flatMap((m) => m.host ?? []), ...(r.handle ?? []).flatMap((h) => (h.handler === 'subroute' ? hostsOf(h.routes) : []))])

/** Every site by name: a wildcard has none to ask for. */
export function sites(config: CaddyConfig | null): string[] {
  const all = servers(config).flatMap((s) => (s.listen ?? []).map(portOf).filter(Boolean).flatMap((port: number) => hostsOf(s.routes).filter((h) => !h.includes('*')).map((host) => `${port === 443 || s.tls_connection_policies ? 'https' : 'http'} ${host} ${port}`)))
  return [...new Set(all)].sort()
}
/**
 * Whether a site listens on every address at port 80 or 443. A site bound to one address beside it does not work: the
 * two would want the same port, and Caddy opens them as two.
 */
export const wild = (config: CaddyConfig | null): boolean => servers(config).some((s) => (s.listen ?? []).some((l: string) => /^(tcp\/)?(0\.0\.0\.0|\[::\]|\*)?:(80|443)$/.test(l)))

if (import.meta.main) {
  const config: CaddyConfig | null = JSON.parse(readFileSync(0, 'utf8'))
  if (process.argv[2] === 'wild') console.log(wild(config) ? 'wild' : 'named')
  else for (const s of sites(config)) console.log(s)
}

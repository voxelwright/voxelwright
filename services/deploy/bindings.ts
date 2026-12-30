// What the Workers are given by Cloudflare (#2877): the parts of each binding that this folder uses, so that the type
// check needs none of Cloudflare's packages. Types only: cloudflare.config.ts makes the bindings, and nothing here runs.

/** What a statement did. */
export interface Ran { success?: boolean; meta: { /** How many rows it changed. */ changes: number; last_row_id?: number } }
/** The rows a statement found. Which columns a row has is the statement's to say: name them where it is asked. */
export interface Rows<Row> { results: Row[]; meta?: Ran['meta'] }
export interface Statement {
  bind(...values: unknown[]): Statement
  first<Row = Record<string, unknown>>(): Promise<Row | null>
  all<Row = Record<string, unknown>>(): Promise<Rows<Row>>
  run(): Promise<Ran>
}
/** A D1 database. The tests give one over `node:sqlite`. */
export interface Database {
  prepare(sql: string): Statement
  /** All of them or none, in order. */ batch<Row = Record<string, unknown>>(statements: Statement[]): Promise<(Rows<Row> & Ran)[]>
}

/** A stored file's record, and with `body` the file. */
export interface StoredHead { key?: string; size: number; httpEtag: string; httpMetadata?: { contentType?: string; cacheControl?: string }; range?: { offset?: number; length?: number } }
export interface StoredFile extends StoredHead { body: ReadableStream; arrayBuffer(): Promise<ArrayBuffer> }
/** An R2 bucket. */
export interface Bucket {
  head(key: string): Promise<StoredHead | null>
  get(key: string, options?: object): Promise<StoredFile | null>
  put(key: string, body: ArrayBuffer | Uint8Array | ReadableStream | string, options?: { sha256?: string; httpMetadata?: { contentType?: string; cacheControl?: string; contentEncoding?: string }; customMetadata?: Record<string, string> }): Promise<unknown>
}

/** What `fetch` takes in a Worker beyond the standard: how the edge keeps the answer. */
export interface EdgeInit extends RequestInit { cf?: { cacheEverything?: boolean; cacheTtlByStatus?: Record<string, number> } }
/** `fetch`, or what a test gives in its place. */
export type Fetch = (input: string | URL | Request, init?: EdgeInit) => Promise<Response>
/** The edge location's cache, `caches.default`: there in a Worker, and not in Node. */
export interface EdgeCache { match(key: Request): Promise<Response | undefined>; put(key: Request, answer: Response): Promise<void> }

/** The files a Worker is deployed with. */
export interface Assets { fetch(request: Request): Promise<Response> }
/** Counts requests by a key. */
export interface RateLimit { limit(options: { key: string }): Promise<{ success: boolean }> }
/** Workers AI. What a model answers is its own: nothing is known of it until it is checked. */
export interface Models { run(model: string, input: object): Promise<unknown> }
/** What may go on after a request has been answered. */
export interface RunContext { waitUntil(work: Promise<unknown>): void }

/** Who may see the owner's pages, as Cloudflare Access is asked (access.ts). */
export interface AccessEnv { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string; ACCESS_SERVICE_TOKEN_CN?: string; OWNER_EMAIL?: string }
/** The small model that sorts reports (jev-classifier.ts): at an address of its own, or on Workers AI. */
export interface ClassifierEnv { AI?: Models; JEV_URL?: string; JEV_API_KEY?: string; JEV_MODEL?: string }
/** What the game's Worker (worker.ts) is given. All but its files may be missing: a local run has none of the rest, and each use asks first. */
export interface WorldEnv extends AccessEnv, ClassifierEnv {
  ASSETS: Assets
  FEEDBACK_DB?: Database; FEEDBACK_R2?: Bucket; FEEDBACK_LIMITER?: RateLimit
  /** Where a new report is announced. */ TRIAGE_WEBHOOK_URL?: string; TRIAGE_WEBHOOK_SECRET?: string; TRIAGE_WEBHOOK_DEBOUNCE_MS?: string | number
}
/** What the blog's Worker (zahynailo-worker.ts) is given, and its copies on GitHub (blog-backup.ts). */
export interface BlogEnv extends AccessEnv { ASSETS: Assets; BLOG_DB?: Database; BLOG_MEDIA?: Bucket; GITHUB_TOKEN?: string; GITHUB_BACKUP_REPO?: string; GITHUB_BACKUP_BRANCH?: string }
/** What the Studio's Worker (studio-worker.ts, audio-worker.ts) is given. */
export interface StudioEnv extends AccessEnv { ASSETS: Assets; SESSION_SECRET?: string; AUDIO_MCP_TOKEN?: string; AUDIO_ORIGIN_URL?: string; AUDIO_ORIGIN_SECRET?: string }

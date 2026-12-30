// @ts-nocheck
// The `zahynailo` Worker's entrypoint: zahynailo-worker.ts with the site's own page composer. Apart from it so
// that cloudflare.config.ts and the deploy tests can load the Worker without the site's packages installed.
import { composeBlog, SHELL_FILE } from '../site/generator/store.ts'
import { normalizeBase, sitePath } from '../site/lib/paths.ts'
import siteConfig from '../site/site.config.mjs'
import { createZahynailoWorker } from './zahynailo-worker.ts'

export default createZahynailoWorker({ compose: composeBlog, shellPath: sitePath(normalizeBase(siteConfig.base), SHELL_FILE) })

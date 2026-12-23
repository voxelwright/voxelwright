// The `zahynailo` Worker's entrypoint: zahynailo-worker.mjs with the site's own page composer. Apart from it so
// that cloudflare.config.ts and the deploy tests can load the Worker without the site's packages installed.
import { composeBlog, SHELL_FILE } from '../site/generator/store.mjs'
import { normalizeBase, sitePath } from '../site/lib/paths.mjs'
import siteConfig from '../site/site.config.mjs'
import { createZahynailoWorker } from './zahynailo-worker.mjs'

export default createZahynailoWorker({ compose: composeBlog, shellPath: sitePath(normalizeBase(siteConfig.base), SHELL_FILE) })

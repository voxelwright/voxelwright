// SPIKE (#2447, hosting): the two Workers of a hosted world, built apart from the page's chunks: `node:*` is host/node.ts,
// node-datachannel is host/peer.ts, ground.mjs (in the world) is host/ground.ts, and files read beside a module at its
// start are put into it. Fixed names in assets/, as this is not for shipping.
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export async function buildHost({ root, out, esbuild, bare = null }) {
  esbuild ??= await import('esbuild')
  const at = (f) => join(root, 'page/host', f)
  const plugin = {
    name: 'hosted-world',
    setup(b) {
      b.onResolve({ filter: /^node:/ }, () => ({ path: at('node.ts') }))
      b.onResolve({ filter: /^node-datachannel/ }, () => ({ path: at('peer.ts') }))
      b.onResolve({ filter: /^\.\/ground\.mjs$/ }, () => ({ path: at('ground.ts') }))
      b.onResolve({ filter: /^\.\/fold\.mjs$/ }, () => ({ path: at('fold.ts') }))
      b.onLoad({ filter: /\.mjs$/ }, (a) => {
        let text = readFileSync(a.path, 'utf8')
        text = text.replace(/readFileSync\(new URL\((['"])(\.[^'"]+)\1, import\.meta\.url\), (['"])utf8\3\)/g, (_, _q, rel) => JSON.stringify(readFileSync(resolve(dirname(a.path), rel), 'utf8')))
        text = text.replace(/new URL\((['"])\.\.\/world\.mjs\1, import\.meta\.url\)/g, 'new URL("./host-world.js", import.meta.url)')
        return { contents: text, loader: 'js' }
      })
      // The page's half with no page round it (test/together-hosting-bare.mjs): the core by its hashed name.
      if (bare) b.onLoad({ filter: /page[/\\]host[/\\]start\.ts$/ }, (a) => ({ contents: readFileSync(a.path, 'utf8').replace("'../core.wasm'", JSON.stringify(`./${bare}`)), loader: 'ts' }))
    },
  }
  const built = await esbuild.build({ absWorkingDir: root, entryPoints: { 'host-worker': at('host-worker.ts'), 'host-world': at('world-worker.ts'), ...(bare ? { 'host-bare': at('start.ts') } : {}) }, outdir: join(out, 'assets'), bundle: true, splitting: false, format: 'esm', target: 'es2022', platform: 'browser', minify: true, metafile: true, define: { 'globalThis.VW_LANDING': 'false' }, plugins: [plugin], logLevel: 'warning' })
  return Object.fromEntries(Object.entries(built.metafile.outputs).map(([k, v]) => [k.replace(/.*\//, ''), v.bytes]))
}

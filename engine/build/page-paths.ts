// Engine modules live at /page, /runtime, etc. in both unbundled hosts. Kits and
// games retain their repo paths. Drop only the engine/ segment at that boundary.
export function pageImports(source: string) {
  return source.replace(/((?:\bfrom\s*|\bimport\s*\(?\s*|new URL\(\s*)['"`](?:\.\.\/)+)engine\//g, '$1')
}

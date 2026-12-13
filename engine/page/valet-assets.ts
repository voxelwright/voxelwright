// This module runs from /page/ in development and /assets/ when bundled.
export function valetAsset(file: string): URL {
  return new URL('../page/valet/' + file, import.meta.url)
}

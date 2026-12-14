export function opfsFixture(quota = 1000) {
  const files = new Map()
  const root = {
    getDirectoryHandle: () => root,
    getFileHandle: async (name, opts) => {
      if (!files.has(name) && !opts?.create) throw new DOMException('', 'NotFoundError')
      let value
      return { getFile: () => files.get(name), createWritable: () => ({
        write: v => { value = new Blob([v]) }, close: () => files.set(name, value), abort() {},
      }) }
    },
    removeEntry: name => files.delete(name),
  }
  return { files, storage: { getDirectory: async () => root, estimate: async () => ({ quota }) } }
}

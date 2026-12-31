interface OpfsRoot {
  getDirectoryHandle(): OpfsRoot
  entries(): AsyncGenerator<[string, { kind: 'file'; getFile(): Promise<Blob | undefined> }]>
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<{
    getFile(): Blob | undefined
    createWritable(): { write(v: BlobPart): void; close(): void; abort(): void }
  }>
  removeEntry(name: string, o?: { recursive?: boolean }): void
}

export function opfsFixture(quota = 1000) {
  const files = new Map<string, Blob | undefined>()
  const root: OpfsRoot = {
    getDirectoryHandle: () => root,
    async *entries() {
      for (const [key, value] of files) yield [key, { kind: 'file', getFile: async () => value }]
    },
    getFileHandle: async (name, opts) => {
      if (!files.has(name) && !opts?.create) throw new DOMException('', 'NotFoundError')
      let value: Blob | undefined
      return { getFile: () => files.get(name), createWritable: () => ({
        write: v => { value = new Blob([v]) }, close: () => files.set(name, value), abort() {},
      }) }
    },
    // The store's directory is the root here: removing it recursively (TileStore.clear) empties the fixture.
    removeEntry: (name, o) => { if (o?.recursive) files.clear(); else files.delete(name) },
  }
  return { files, storage: { getDirectory: async () => root, estimate: async () => ({ quota }) } }
}

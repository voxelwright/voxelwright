import { createIdleWorker } from './idle-worker.ts'
import { readStoredFile, type StoredFile } from './stored.ts'

/** (An answer of its own for a file the host does not have: null says that the worker died.) */
export interface StoredBytes { readonly bytes: ArrayBuffer | null }
const reader = createIdleWorker<StoredFile, StoredBytes>(() => new Worker(new URL('./stored-bytes-worker.ts', import.meta.url), { type: 'module', name: 'stored-bytes' }))

/**
 * The whole of a release file, fetched, decoded, checked against its hash and kept by a worker (`stored-bytes-worker.ts`).
 * A pack of the city is 5 MB: taking one in and checking it on the page's own thread held three or four frames up, for
 * 4 to 15 ms each, whenever a drive reached new streets (#2590). A worker that wants a file, and a page whose worker will
 * not start, fetches it itself.
 */
export async function storedBytes(file: StoredFile): Promise<ArrayBuffer | null> {
  if (typeof document === 'undefined' || typeof Worker === 'undefined') return readStoredFile(file)
  // (The worker has an address of its own: it is given the file's whole one.)
  const got = await reader.ask({ ...file, url: new URL(file.url, location.href).href })
  return got ? got.bytes : readStoredFile(file)
}

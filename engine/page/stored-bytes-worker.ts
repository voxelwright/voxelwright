// The worker of `stored-bytes.ts`: the address of a release file in, its bytes out.
import { answerAsks } from './idle-worker.ts'
import { readStoredFile, type StoredFile } from './stored.ts'
import type { StoredBytes } from './stored-bytes.ts'

answerAsks<StoredFile, StoredBytes>(async (file) => {
  const bytes = await readStoredFile(file)
  return { answer: { bytes }, transfer: bytes ? [bytes] : [] }
})

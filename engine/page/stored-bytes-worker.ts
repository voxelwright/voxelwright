// The worker of `stored-bytes.ts`: the address of a release file in, its bytes out.
import { answerAsks } from './idle-worker.ts'
import { readStoredBytes, type StoredBytes, type StoredBytesAsk } from './stored-bytes.ts'

answerAsks<StoredBytesAsk, StoredBytes>(async (ask) => {
  const bytes = await readStoredBytes(ask)
  return { answer: { bytes }, transfer: bytes ? [bytes] : [] }
})

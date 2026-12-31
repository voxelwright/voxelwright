// The worker of `mip-pictures.ts`: a picture file in, its chain of bitmaps out.
import { answerAsks } from './idle-worker.ts'
import { makeMipPicture, type MipPicture, type MipPictureAsk } from './mip-pictures.ts'

answerAsks<MipPictureAsk, MipPicture>(async (ask) => {
  const picture = await makeMipPicture(ask)
  return { answer: picture, transfer: picture.bitmaps }
})

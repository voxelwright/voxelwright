// The worker that paints signs' words and pictures (#958; sign-paint.ts says why). It is asked for a picture
// (`SignAsk`), paints it with sign-paint.ts's painters, logos.ts `sign` or ad-paint.ts on a canvas of its own, kept in memory
// (`willReadFrequently`: a picture the GPU held would cost the page's upload a wait on Vulkan, #942), and transfers it
// back as an `ImageBitmap`, with a plate's size within it. A picture it cannot paint is answered with why. One canvas,
// sized to each job: setting its size clears it and its state. A billboard's real picture (`photo`) is fetched, read and
// brought to size here too, and other pictures are painted while it is on its way.
import { paintAd } from './ad-paint.ts'
import { MARKS, sign } from './logos.ts'
import { paintPlate, paintSign, paintWords, SLOT_H, SLOT_W, type SignAsk, type SignReply } from './sign-paint.ts'

let paper: OffscreenCanvas | null = null, pen: OffscreenCanvasRenderingContext2D | null = null

self.onmessage = (e: MessageEvent<SignAsk>) => {
  const m = e.data
  if ('ad' in m && m.photo) void hang(m, m.photo)
  else paint(m)
}

/** Answers with an ad's real picture; one that does not come is set in type. */
async function hang(m: SignAsk, photo: string) {
  let bitmap: ImageBitmap
  try {
    const r = await fetch(photo)
    if (!r.ok) throw new Error(`${r.status}`)
    bitmap = await createImageBitmap(await r.blob(), { resizeWidth: m.w, resizeHeight: m.h, resizeQuality: 'high' })
  } catch (err) {
    console.warn(`signs: ${photo} did not come (${String((err as Error)?.message ?? err)}): the ad is set in type`)
    paint(m)
    return
  }
  self.postMessage({ id: m.id, bitmap } satisfies SignReply, { transfer: [bitmap] })
}

function paint(m: SignAsk) {
  try {
    if (!paper || !pen) { paper = new OffscreenCanvas(m.w, m.h); pen = paper.getContext('2d', { willReadFrequently: true })! }
    else if (paper.width !== m.w || paper.height !== m.h) { paper.width = m.w; paper.height = m.h }
    else { pen.setTransform(1, 0, 0, 1, 0, 0); pen.clearRect(0, 0, m.w, m.h) }
    let fit: [number, number] | undefined
    if ('words' in m) paintWords(pen, m.w, m.h, m.words.text, m.words.style, m.words.aspect)
    else if ('sign' in m) { pen.setTransform(m.w / SLOT_W, 0, 0, m.h / SLOT_H, 0, 0); paintSign(pen, m.sign) }
    else if ('plate' in m) fit = paintPlate(pen, m.w, m.h, m.plate.name, m.plate.says, m.plate.colour)
    else if ('ad' in m) paintAd(pen, m.w, m.h, m.ad)
    else {
      const mark = MARKS[m.logo.mark]
      if (!mark) throw new Error(`no logo "${m.logo.mark}" (logos.ts has ${Object.keys(MARKS).join(', ')})`)
      sign(pen, mark, m.w, m.h - m.logo.legs, m.logo.legs, m.logo.seen)
    }
    const bitmap = paper.transferToImageBitmap()
    self.postMessage({ id: m.id, bitmap, fit } satisfies SignReply, { transfer: [bitmap] })
  } catch (err) {
    self.postMessage({ id: m.id, error: String((err as Error)?.message ?? err) } satisfies SignReply)
  }
}

// The worker that paints signs' words (#958; sign-paint.ts says why). It is asked for a picture (`SignAsk`), paints
// it with sign-paint.ts's painters on a canvas of its own, kept in memory (`willReadFrequently`: a picture the GPU
// held would cost the page's upload a wait on Vulkan, #942), and transfers it back as an `ImageBitmap`. A picture
// it cannot paint is answered with why. One canvas, sized to each job: setting its size clears it and its state.
import { paintSign, paintWords, SLOT_H, SLOT_W, type SignAsk, type SignReply } from './sign-paint.ts'

let paper: OffscreenCanvas | null = null, pen: OffscreenCanvasRenderingContext2D | null = null

self.onmessage = (e: MessageEvent<SignAsk>) => {
  const m = e.data
  try {
    if (!paper || !pen) { paper = new OffscreenCanvas(m.w, m.h); pen = paper.getContext('2d', { willReadFrequently: true })! }
    else if (paper.width !== m.w || paper.height !== m.h) { paper.width = m.w; paper.height = m.h }
    else { pen.setTransform(1, 0, 0, 1, 0, 0); pen.clearRect(0, 0, m.w, m.h) }
    if ('words' in m) paintWords(pen, m.w, m.h, m.words.text, m.words.style, m.words.aspect)
    else { pen.setTransform(m.w / SLOT_W, 0, 0, m.h / SLOT_H, 0, 0); paintSign(pen, m.sign) }
    const bitmap = paper.transferToImageBitmap()
    self.postMessage({ id: m.id, bitmap } satisfies SignReply, { transfer: [bitmap] })
  } catch (err) {
    self.postMessage({ id: m.id, error: String((err as Error)?.message ?? err) } satisfies SignReply)
  }
}

// Films a page as its player sees it, the world and the controls over it: the browser's own pictures of the page go to
// ffmpeg with the times they came at. The page needs `mirrorPage` (engine/test/lib/mirror.mjs), without which the world is
// black in them. It costs the page frames: a film says what is on screen, not how fast it was drawn.
import { spawn } from 'node:child_process'

/**
 * `stop()` resolves with the film's path, or rejects with what went wrong: a run without its film must say so. The browser
 * sends its next picture only once ffmpeg has taken the last, so a slow encoder costs pictures, never memory. The film can be
 * watched while it is being made, and what there is of it survives a crash.
 */
export async function filmPage(context, page, path, { width, height, fps = 30 }) {
  const ff = spawn('ffmpeg', ['-v', 'error', '-y', '-use_wallclock_as_timestamps', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0',
    '-vf', `fps=${fps}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-g', String(2 * fps), '-movflags', '+frag_keyframe+empty_moov', path], { stdio: ['pipe', 'inherit', 'inherit'] })
  const done = new Promise((go, fail) => { ff.on('error', fail); ff.on('close', (code) => code ? fail(new Error(`ffmpeg ended ${code}`)) : go(path)) })
  done.catch(() => {}) // (stop() hands it on)
  ff.stdin.on('error', () => {})
  let pictures = 0
  const cdp = await context.newCDPSession(page)
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    const next = () => { cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {}) }
    if (!ff.stdin.writable) return next()
    pictures++
    if (ff.stdin.write(Buffer.from(data, 'base64'))) next()
    else ff.stdin.once('drain', next)
  })
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 82, maxWidth: width, maxHeight: height, everyNthFrame: 1 })
  return {
    async stop() {
      await cdp.send('Page.stopScreencast').catch(() => {})
      ff.stdin.end()
      await done
      if (!pictures) throw new Error('the browser sent no pictures')
      return path
    },
  }
}

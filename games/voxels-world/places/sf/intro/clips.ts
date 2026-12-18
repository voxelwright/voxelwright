// Made by games/voxels-world/sound/intro-audio.mjs: do not edit. Each clip under engine/page/sound/ai/, its length, its loudest
// peak (dBFS) and its loudness (LUFS). `loop` is how much of it goes round; `words` is what a voice says.
export interface IntroClip { file: string; version: string; seconds: number; peak: number; lufs: number; source: string; loop?: number; words?: string }
export const INTRO_CLIPS: { score: Record<string, IntroClip>; voice: Record<string, IntroClip> } = /*json*/{
  "score": {
    "bridge": {
      "file": "intro/bridge.mp3",
      "version": "79773d8e",
      "seconds": 24,
      "peak": -13.1,
      "lufs": -23,
      "loop": 24,
      "source": "lyria-3-clip-preview"
    },
    "clear": {
      "file": "intro/clear.mp3",
      "version": "49e855c9",
      "seconds": 24,
      "peak": -12.8,
      "lufs": -23.2,
      "loop": 24,
      "source": "lyria-3-clip-preview"
    },
    "downtown": {
      "file": "intro/downtown.mp3",
      "version": "04ec1114",
      "seconds": 24,
      "peak": -12.6,
      "lufs": -22.7,
      "loop": 24,
      "source": "lyria-3-clip-preview"
    },
    "hide": {
      "file": "intro/hide.mp3",
      "version": "89b5780e",
      "seconds": 16,
      "peak": -12.4,
      "lufs": -24.6,
      "loop": 16,
      "source": "lyria-3-clip-preview"
    },
    "print": {
      "file": "intro/print.mp3",
      "version": "93912124",
      "seconds": 1.6,
      "peak": -13.1,
      "lufs": -22.7,
      "source": "lyria-3-clip-preview"
    },
    "resolve": {
      "file": "intro/resolve.mp3",
      "version": "ef8bef0f",
      "seconds": 3.92,
      "peak": -13.2,
      "lufs": -23.6,
      "source": "lyria-3-clip-preview"
    },
    "smash": {
      "file": "intro/smash.mp3",
      "version": "88b65f15",
      "seconds": 1.76,
      "peak": -12.4,
      "lufs": -26.2,
      "source": "lyria-3-clip-preview"
    }
  },
  "voice": {}
}/*end*/

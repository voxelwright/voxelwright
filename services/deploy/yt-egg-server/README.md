# Voxelwright YouTube Skyline Egg Transcoder

Small zero-dependency Python 3 HTTP service that prepares a YouTube video on demand into the same compact H.264/AAC `faststart` `.mp4` format used by built-in San Francisco skyline eggs (`engine/page/eggs-pictures.ts`).

Serving a CORS-clean MP4 lets the browser load it as a `blob:` URL into `<video>`, enabling the full native pipeline for any YouTube link:
- WebGPU skyscraper window shading, bloom, and night reflections (`far.ts`, `march-shade.ts`)
- Live 16×8 frame-by-frame **Ambilight** skylight spill on lower/outer windows (`eggs-pictures.ts`)
- Live Web Audio `AnalyserNode` **Skyline Equalizer** spectrum bars (`eggs-pictures.ts`)
- Native **sky-gap drone swarm + atmospheric fog halo** (`eggs-sky.ts`)

When a video is a livestream, longer than `YT_EGG_MAX_DURATION` (default 15 min), or the transcoder is unavailable, the page falls back automatically to the YouTube IFrame portal (`engine/page/youtube-skyline.ts`).

## Endpoints

- `GET /health` — JSON status (`ok`, `ytdlp`, `cached`, `cacheBytes`, `inflight`, `maxDurationSec`)
- `GET /video/<11-char-id>.mp4` (supports `HEAD` and `Range`) — returns the prepared MP4 with `X-VW-Title` (URL-encoded UTF-8), `X-VW-Duration`, `X-VW-Width`, and `X-VW-Height` response headers

## Limits & safety

- Accepts strictly 11-character YouTube IDs (`^[A-Za-z0-9_-]{11}$`); never passes arbitrary URLs to a shell.
- Rejects livestreams and videos longer than 15 minutes (`422`), caps output at 20 MiB (`413`), deduplicates concurrent requests per video ID, limits concurrent encodes (`YT_EGG_MAX_CONCURRENT=3`), rate-limits uncached fetches per client IP (`12` per `10 min`), and LRU-evicts cached files beyond 2 GiB.
- Fast path: when YouTube serves H.264 `yuv420p` (`<=360p`) + AAC under 12 MiB, remuxes with `-c copy -movflags +faststart` in ~2–4 s without re-encoding; otherwise transcodes at `144p` (`libx264 -preset veryfast`).

## Caddy reverse proxy route

```caddyfile
handle_path /vw-yt/* {
    reverse_proxy 127.0.0.1:8795
}
```

## Updating `yt-dlp`

```sh
sudo curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /opt/voxelwright-yt-egg/yt-dlp.new
sudo chmod 755 /opt/voxelwright-yt-egg/yt-dlp.new
sudo mv /opt/voxelwright-yt-egg/yt-dlp.new /opt/voxelwright-yt-egg/yt-dlp
sudo systemctl restart voxelwright-yt-egg
```

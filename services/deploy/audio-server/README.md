# Voxelwright Audio Workbench Origin Backend (`voxelwright-audio.service`)

Hardened Node.js origin service for `https://voxels.world/studio/audio`.

Cloudflare Workers Static Assets (`voxelwright-studio`, built by `node deploy/studio.mjs assemble`) serves the slim Voxelmorphism web UI, CSS, fonts, bundled JS, and static fallback catalog/audio directly from the edge. This origin service handles only what Workers cannot run natively:

- Live `ffmpeg` / `ffprobe` loudness normalization, seamless loop crossfading, MP3 encoding, and waveform analysis
- Persistent live saves (local catalog overrides, `manifest.json`, audio files, and owner-only staging drafts)
- Owner-authenticated AI regeneration (fal.ai / Gemini Lyria 3), file uploads, SSRF-guarded URL imports, and FM radio station/playlist CRUD
- Authenticated Streamable HTTP MCP (`POST /mcp` on the VPS, `POST /studio/audio/mcp` at the public edge)

## Security model

- Binds strictly to `127.0.0.1:8796` behind Caddy (`/vw-audio/*`, `request_body { max_size 64MB }`).
- **Every** non-health request requires a constant-time match against `AUDIO_WORKBENCH_ORIGIN_SECRET` (`X-VW-Origin-Secret`), which only the `voxelwright-studio` Cloudflare Worker holds. Direct internet requests to the VPS origin are rejected with `403`.
- **Every** mutating endpoint, draft/staging endpoint, SSE stream, and `POST /mcp` additionally requires `X-VW-Auth-User` matching `AUDIO_WORKBENCH_OWNER_EMAIL` (set exclusively by the Cloudflare Worker after cryptographically verifying Cloudflare Zero Trust Access JWTs or an owner session cookie / MCP token).
- Public read-only responses omit local paths, API key flags, and unpublished drafts.
- Hosted mode enables strict SSRF blocking on `import-url` (blocks private/loopback/link-local/Tailscale/metadata IPs, DNS rebinding to private IPs, and redirect hops to private hosts) and disables server-side `filePath` imports.

## Environment file (`/etc/voxelwright-audio/env`, mode `0640`, `root:vwaudio`)

```sh
AUDIO_WORKBENCH_ORIGIN_SECRET=<32+ byte random secret shared with Worker>
# Replace with the owner's email, the one the Worker's OWNER_EMAIL holds.
AUDIO_WORKBENCH_OWNER_EMAIL=owner@example.com
# The systemd unit sets AUDIO_WORKBENCH_PUBLIC_ORIGIN=https://voxels.world.
# Optional: set to enable live AI regeneration from the hosted workbench
# FAL_KEY=...
# GEMINI_API_KEY=...
```

## Caddy reverse proxy route

```caddyfile
handle_path /vw-audio/* {
    request_body {
        max_size 68MB
    }
    reverse_proxy 127.0.0.1:8796
}
```

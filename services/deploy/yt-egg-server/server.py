#!/usr/bin/env python3
"""
On-demand YouTube -> Voxelwright skyline egg MP4 transcoder service.

Turns a YouTube video ID into a small H.264/AAC faststart MP4 suitable for the
WebGPU skyscraper window screen, Ambilight, Skyline Equalizer (Web Audio), and
sky-gap drone swarm (engine/page/eggs-pictures.ts + eggs-sky.ts).

Listens on loopback by default (127.0.0.1:8795) behind a TLS reverse proxy (Caddy).
Zero third-party Python dependencies; requires `yt-dlp`, `ffmpeg`, and `ffprobe`.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

LOG = logging.getLogger("vw-yt-egg")

VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
VIDEO_PATH_RE = re.compile(r"^/video/([A-Za-z0-9_-]{11})\.mp4$")
RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")

HOST = os.environ.get("YT_EGG_HOST", "127.0.0.1")
PORT = int(os.environ.get("YT_EGG_PORT", "8795"))
CACHE_DIR = Path(os.environ.get("YT_EGG_CACHE_DIR", "/var/cache/voxelwright-yt-egg"))
YTDLP_BIN = os.environ.get("YT_EGG_YTDLP", "yt-dlp")
FFMPEG_BIN = os.environ.get("YT_EGG_FFMPEG", "ffmpeg")
FFPROBE_BIN = os.environ.get("YT_EGG_FFPROBE", "ffprobe")

MAX_DURATION_SEC = int(os.environ.get("YT_EGG_MAX_DURATION", "900"))  # 15 minutes
MAX_OUTPUT_BYTES = int(os.environ.get("YT_EGG_MAX_OUTPUT_BYTES", str(20 * 1024 * 1024)))  # 20 MiB
FAST_COPY_MAX_BYTES = int(os.environ.get("YT_EGG_FAST_COPY_BYTES", str(12 * 1024 * 1024)))  # 12 MiB
MAX_CACHE_BYTES = int(os.environ.get("YT_EGG_MAX_CACHE_BYTES", str(2 * 1024 * 1024 * 1024)))  # 2 GiB
MAX_CONCURRENT = int(os.environ.get("YT_EGG_MAX_CONCURRENT", "3"))
JOB_TIMEOUT_SEC = int(os.environ.get("YT_EGG_JOB_TIMEOUT", "60"))
RATE_LIMIT_MAX = int(os.environ.get("YT_EGG_RATE_LIMIT", "12"))
RATE_LIMIT_WINDOW_SEC = int(os.environ.get("YT_EGG_RATE_WINDOW", "600"))

FORMAT_SELECTOR = (
    "bv*[vcodec^=avc1][height<=240][fps>=18]+ba[acodec^=mp4a][abr<=96]/"
    "bv*[vcodec^=avc1][height<=240]+ba[acodec^=mp4a]/"
    "bv*[vcodec^=avc1][height<=360]+ba[acodec^=mp4a]/"
    "18/bv*[height<=360]+ba/worst"
)


class EggError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class InFlightJob:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.meta: dict | None = None
        self.error: EggError | None = None


_state_lock = threading.Lock()
_inflight: dict[str, InFlightJob] = {}
_transcode_sem = threading.Semaphore(MAX_CONCURRENT)
_rate_hits: dict[str, list[float]] = {}
_ytdlp_version_cache: str | None = None


def ytdlp_version() -> str:
    global _ytdlp_version_cache
    if _ytdlp_version_cache is not None:
        return _ytdlp_version_cache
    try:
        out = subprocess.run([YTDLP_BIN, "--version"], capture_output=True, text=True, timeout=5, check=True)
        _ytdlp_version_cache = out.stdout.strip() or "unknown"
    except Exception:
        _ytdlp_version_cache = "unavailable"
    return _ytdlp_version_cache


def cache_paths(vid: str) -> tuple[Path, Path]:
    return CACHE_DIR / f"{vid}.mp4", CACHE_DIR / f"{vid}.json"


def read_cached(vid: str) -> tuple[Path, dict] | None:
    mp4, meta_path = cache_paths(vid)
    if not mp4.is_file() or mp4.stat().st_size == 0:
        return None
    meta: dict = {}
    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text("utf-8"))
        except Exception:
            meta = {}
    now = time.time()
    try:
        os.utime(mp4, (now, now))
        if meta_path.is_file():
            os.utime(meta_path, (now, now))
    except OSError:
        pass
    return mp4, meta


def evict_cache_if_needed() -> None:
    if MAX_CACHE_BYTES <= 0 or not CACHE_DIR.exists():
        return
    entries: list[tuple[float, int, Path]] = []
    total = 0
    for p in CACHE_DIR.iterdir():
        if p.suffix != ".mp4" or not p.is_file():
            continue
        try:
            st = p.stat()
        except OSError:
            continue
        total += st.st_size
        entries.append((st.st_mtime, st.st_size, p))
    if total <= MAX_CACHE_BYTES:
        return
    entries.sort(key=lambda item: item[0])  # oldest touched first
    for _, size, mp4 in entries:
        if total <= int(MAX_CACHE_BYTES * 0.85):
            break
        try:
            mp4.unlink(missing_ok=True)
            mp4.with_suffix(".json").unlink(missing_ok=True)
            total -= size
        except OSError:
            pass


def check_rate_limit(client_ip: str) -> bool:
    if RATE_LIMIT_MAX <= 0:
        return True
    now = time.monotonic()
    cutoff = now - RATE_LIMIT_WINDOW_SEC
    with _state_lock:
        hits = [t for t in _rate_hits.get(client_ip, []) if t > cutoff]
        if len(hits) >= RATE_LIMIT_MAX:
            _rate_hits[client_ip] = hits
            return False
        hits.append(now)
        _rate_hits[client_ip] = hits
        if len(_rate_hits) > 4096:
            stale = [ip for ip, ts in _rate_hits.items() if not ts or ts[-1] <= cutoff]
            for ip in stale:
                _rate_hits.pop(ip, None)
    return True


def probe_media(path: Path) -> dict:
    proc = subprocess.run(
        [
            FFPROBE_BIN,
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_streams",
            "-show_format",
            str(path),
        ],
        capture_output=True,
        text=True,
        timeout=15,
    )
    if proc.returncode != 0:
        raise EggError(502, "probe_failed", "Could not inspect downloaded video.")
    return json.loads(proc.stdout or "{}")


def fetch_and_prepare(vid: str) -> dict:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"vw-yt-{vid}-"))
    try:
        out_tpl = str(tmp_dir / "source.%(ext)s")
        cmd = [
            YTDLP_BIN,
            "--no-playlist",
            "--no-part",
            "--no-mtime",
            "--no-progress",
            "--socket-timeout",
            "15",
            "--retries",
            "1",
            "--match-filter",
            f"!is_live & !is_upcoming & duration <= {MAX_DURATION_SEC}",
            "-f",
            FORMAT_SELECTOR,
            "--merge-output-format",
            "mp4",
            "--write-info-json",
            "-o",
            out_tpl,
            "--",
            f"https://www.youtube.com/watch?v={vid}",
        ]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=JOB_TIMEOUT_SEC)
        except subprocess.TimeoutExpired:
            raise EggError(504, "timeout", "Video preparation timed out.")

        combined = f"{proc.stdout}\n{proc.stderr}"
        if "does not pass filter" in combined:
            raise EggError(422, "live_or_too_long", f"Livestreams and videos over {MAX_DURATION_SEC // 60} min play via YouTube embed.")
        if proc.returncode != 0:
            lower = combined.lower()
            if "sign in" in lower or "confirm you're not a bot" in lower or "429" in lower:
                raise EggError(503, "upstream_rate_limited", "YouTube temporarily rate-limited the transcoder.")
            if "unavailable" in lower or "private video" in lower or "video has been removed" in lower:
                raise EggError(404, "video_unavailable", "Video is unavailable.")
            LOG.warning("yt-dlp failed for %s: %s", vid, proc.stderr[-400:].strip())
            raise EggError(502, "fetch_failed", "Could not fetch YouTube video.")

        media_files = [
            p for p in tmp_dir.iterdir()
            if p.is_file() and not p.name.endswith(".json") and not p.name.endswith(".part")
        ]
        if not media_files:
            raise EggError(422, "live_or_too_long", "Video did not match downloadable egg limits.")
        src = max(media_files, key=lambda p: p.stat().st_size)

        title = f"YouTube ({vid})"
        duration = 0.0
        info_files = list(tmp_dir.glob("*.info.json"))
        if info_files:
            try:
                info = json.loads(info_files[0].read_text("utf-8"))
                if isinstance(info.get("title"), str) and info["title"].strip():
                    title = info["title"].strip()[:160]
                if isinstance(info.get("duration"), (int, float)):
                    duration = float(info["duration"])
            except Exception:
                pass

        info_probe = probe_media(src)
        streams = info_probe.get("streams") or []
        vstream = next((s for s in streams if s.get("codec_type") == "video"), None)
        astream = next((s for s in streams if s.get("codec_type") == "audio"), None)
        if not vstream:
            raise EggError(422, "no_video", "No video track found.")

        vcodec = str(vstream.get("codec_name") or "")
        pix_fmt = str(vstream.get("pix_fmt") or "")
        height = int(vstream.get("height") or 0)
        width = int(vstream.get("width") or 0)
        acodec = str(astream.get("codec_name") or "") if astream else ""
        src_size = src.stat().st_size
        if duration <= 0:
            try:
                duration = float((info_probe.get("format") or {}).get("duration") or 0.0)
            except Exception:
                duration = 0.0
        if duration > MAX_DURATION_SEC + 2:
            raise EggError(422, "live_or_too_long", f"Videos over {MAX_DURATION_SEC // 60} min play via YouTube embed.")

        out_tmp = tmp_dir / "egg.mp4"
        can_fast_copy = (
            vcodec == "h264"
            and pix_fmt == "yuv420p"
            and 0 < height <= 360
            and (acodec == "" or acodec == "aac")
            and src_size <= FAST_COPY_MAX_BYTES
        )

        if can_fast_copy:
            ff_cmd = [
                FFMPEG_BIN, "-hide_banner", "-loglevel", "error", "-y",
                "-i", str(src),
                "-map", "0:v:0", "-map", "0:a:0?",
                "-map_metadata", "-1",
                "-c", "copy",
                "-movflags", "+faststart",
                str(out_tmp),
            ]
        else:
            ff_cmd = [
                FFMPEG_BIN, "-hide_banner", "-loglevel", "error", "-y",
                "-i", str(src),
                "-map", "0:v:0", "-map", "0:a:0?",
                "-map_metadata", "-1",
                "-vf", "scale=-2:144:flags=area",
                "-c:v", "libx264", "-profile:v", "main", "-preset", "veryfast", "-crf", "27",
                "-pix_fmt", "yuv420p", "-g", "120",
                "-c:a", "aac", "-b:a", "64k", "-ac", "2", "-ar", "44100",
                "-movflags", "+faststart",
                str(out_tmp),
            ]

        try:
            ff = subprocess.run(ff_cmd, capture_output=True, text=True, timeout=JOB_TIMEOUT_SEC)
        except subprocess.TimeoutExpired:
            raise EggError(504, "transcode_timeout", "Video transcoding timed out.")
        if ff.returncode != 0 or not out_tmp.is_file() or out_tmp.stat().st_size == 0:
            LOG.warning("ffmpeg failed for %s: %s", vid, ff.stderr[-400:].strip())
            raise EggError(502, "transcode_failed", "Could not encode video for skyline.")

        out_size = out_tmp.stat().st_size
        if out_size > MAX_OUTPUT_BYTES:
            raise EggError(413, "too_large", "Encoded video exceeds size limit.")

        if not can_fast_copy:
            try:
                p2 = probe_media(out_tmp)
                vs2 = next((s for s in (p2.get("streams") or []) if s.get("codec_type") == "video"), None)
                if vs2:
                    width = int(vs2.get("width") or width)
                    height = int(vs2.get("height") or height)
            except Exception:
                pass

        meta = {
            "id": vid,
            "title": title,
            "duration": round(duration, 2),
            "width": width,
            "height": height,
            "size": out_size,
            "fastCopy": can_fast_copy,
            "cachedAt": int(time.time()),
        }

        final_mp4, final_meta = cache_paths(vid)
        stage_mp4 = CACHE_DIR / f".{vid}.{os.getpid()}.{threading.get_ident()}.mp4.tmp"
        stage_meta = CACHE_DIR / f".{vid}.{os.getpid()}.{threading.get_ident()}.json.tmp"
        shutil.copy2(out_tmp, stage_mp4)
        stage_meta.write_text(json.dumps(meta), "utf-8")
        os.replace(stage_mp4, final_mp4)
        os.replace(stage_meta, final_meta)
        evict_cache_if_needed()
        LOG.info("ready %s (%s, %.1f KiB, fastCopy=%s)", vid, title[:48], out_size / 1024.0, can_fast_copy)
        return meta
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def get_or_prepare(vid: str, client_ip: str) -> tuple[Path, dict]:
    cached = read_cached(vid)
    if cached is not None:
        return cached

    with _state_lock:
        job = _inflight.get(vid)
        owner = job is None
        if owner:
            job = InFlightJob()
            _inflight[vid] = job

    if not owner:
        job.event.wait(timeout=JOB_TIMEOUT_SEC + 10)
        if job.error:
            raise job.error
        cached = read_cached(vid)
        if cached is not None:
            return cached
        raise EggError(502, "missing_after_wait", "Prepared video was not found.")

    try:
        if not check_rate_limit(client_ip):
            raise EggError(429, "rate_limited", "Too many uncached videos requested; falling back to embed.")
        acquired = _transcode_sem.acquire(timeout=15)
        if not acquired:
            raise EggError(503, "busy", "Transcoder is busy; falling back to embed.")
        try:
            cached = read_cached(vid)
            if cached is not None:
                job.meta = cached[1]
                return cached
            meta = fetch_and_prepare(vid)
            job.meta = meta
            mp4, _ = cache_paths(vid)
            return mp4, meta
        finally:
            _transcode_sem.release()
    except EggError as err:
        job.error = err
        raise
    except Exception as exc:
        LOG.exception("unexpected error preparing %s", vid)
        err = EggError(500, "internal_error", str(exc)[:160])
        job.error = err
        raise err
    finally:
        job.event.set()
        with _state_lock:
            if _inflight.get(vid) is job:
                _inflight.pop(vid, None)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:
        LOG.info("%s - %s", self.client_ip(), fmt % args)

    def client_ip(self) -> str:
        peer = self.client_address[0] if self.client_address else "unknown"
        if peer in ("127.0.0.1", "::1"):
            xff = self.headers.get("X-Forwarded-For", "").strip()
            if xff:
                return xff.split(",")[-1].strip()
            xri = self.headers.get("X-Real-IP", "").strip()
            if xri:
                return xri
        return peer

    def send_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Range")
        self.send_header(
            "Access-Control-Expose-Headers",
            "X-VW-Title, X-VW-Duration, X-VW-Width, X-VW-Height, Content-Length, Content-Range, Accept-Ranges",
        )
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        self.send_header("X-Content-Type-Options", "nosniff")

    def send_json(self, status: int, payload: dict, cache_control: str = "no-store") -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", cache_control)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_cors_headers()
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self) -> None:
        self._handle(head_only=True)

    def do_GET(self) -> None:
        self._handle(head_only=False)

    def _handle(self, head_only: bool) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == "/health":
            cached = 0
            cache_bytes = 0
            if CACHE_DIR.exists():
                for p in CACHE_DIR.iterdir():
                    if p.suffix == ".mp4" and p.is_file():
                        cached += 1
                        try:
                            cache_bytes += p.stat().st_size
                        except OSError:
                            pass
            with _state_lock:
                inflight = len(_inflight)
            self.send_json(
                200,
                {
                    "ok": True,
                    "ytdlp": ytdlp_version(),
                    "cached": cached,
                    "cacheBytes": cache_bytes,
                    "inflight": inflight,
                    "maxDurationSec": MAX_DURATION_SEC,
                },
            )
            return

        m = VIDEO_PATH_RE.match(path)
        if not m:
            self.send_json(400, {"error": "invalid_path", "message": "Use /video/<11-char-id>.mp4"})
            return

        vid = m.group(1)
        if not VIDEO_ID_RE.match(vid):
            self.send_json(400, {"error": "invalid_id", "message": "Invalid YouTube video ID."})
            return

        try:
            mp4, meta = get_or_prepare(vid, self.client_ip())
        except EggError as err:
            self.send_json(err.status, {"error": err.code, "message": err.message})
            return

        self._serve_mp4(mp4, meta, head_only=head_only)

    def _serve_mp4(self, mp4: Path, meta: dict, head_only: bool) -> None:
        try:
            total = mp4.stat().st_size
        except OSError:
            self.send_json(404, {"error": "not_found", "message": "Cached video vanished."})
            return

        start = 0
        end = total - 1
        status = HTTPStatus.OK
        range_hdr = self.headers.get("Range")
        if range_hdr:
            rm = RANGE_RE.match(range_hdr.strip())
            if rm:
                rs, re_ = rm.group(1), rm.group(2)
                if rs == "" and re_ != "":
                    suffix = int(re_)
                    start = max(0, total - suffix)
                elif rs != "":
                    start = int(rs)
                    if re_ != "":
                        end = min(total - 1, int(re_))
                if start > end or start >= total:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self.send_cors_headers()
                    self.send_header("Content-Range", f"bytes */{total}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = HTTPStatus.PARTIAL_CONTENT

        length = end - start + 1
        title_encoded = urllib.parse.quote(str(meta.get("title") or f"YouTube ({mp4.stem})"), safe="")
        self.send_response(status)
        self.send_cors_headers()
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "public, max-age=86400")
        self.send_header("Content-Length", str(length))
        self.send_header("X-VW-Title", title_encoded)
        if meta.get("duration"):
            self.send_header("X-VW-Duration", str(meta["duration"]))
        if meta.get("width"):
            self.send_header("X-VW-Width", str(meta["width"]))
        if meta.get("height"):
            self.send_header("X-VW-Height", str(meta["height"]))
        if status == HTTPStatus.PARTIAL_CONTENT:
            self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
        self.end_headers()

        if head_only:
            return

        with mp4.open("rb") as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(65536, remaining))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    break
                remaining -= len(chunk)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    LOG.info(
        "voxelwright-yt-egg listening on http://%s:%d (cache=%s, ytdlp=%s)",
        HOST,
        PORT,
        CACHE_DIR,
        ytdlp_version(),
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Engine Accuracy Yardstick for Voxelwright's engine-sim pipeline.

Measures real-engine acoustic accuracy across 7 orthogonal physical axes (spectral
balance, engine-order harmonic richness, band-wise HNR, firing-rate modulation vs.
steady bed, cycle-to-cycle organic variation, simulator physical invariants, and
driven-sweep / VehicleAcoustics fidelity + un-gamed MFCC Fréchet distance).

Usage (from engine/ears/):
  uv run python engine-yardstick.py refs --out /tmp/engine-refs.json
  uv run python engine-yardstick.py eval /tmp/engine-baseline --refs /tmp/engine-refs.json --out /tmp/engine-baseline/score.json
  uv run python engine-yardstick.py compare /tmp/before/score.json /tmp/after/score.json
  uv run python engine-yardstick.py plot /tmp/engine-baseline --refs /tmp/engine-refs.json --out /tmp/engine-baseline/diag.png
"""

from __future__ import annotations

import argparse
import glob
import json
import math
import os
import sys
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf
from scipy import linalg, signal

SR = 44100

BANDS = [
    ("sub_20_80", 20.0, 80.0),
    ("low_80_200", 80.0, 200.0),
    ("lowmid_200_500", 200.0, 500.0),
    ("mid_500_1k", 500.0, 1000.0),
    ("upmid_1k_2k", 1000.0, 2000.0),
    ("pres_2k_4k", 2000.0, 4000.0),
    ("bril_4k_8k", 4000.0, 8000.0),
    ("air_8k_16k", 8000.0, 16000.0),
]

# Default local reference locations (kept outside git).
NOX_CAR_DIR = Path.home() / ".village/engine/sound/packs/nox/Essentials_Series_NOX_SOUND/Vehicle_Essentials_NOX_SOUND/Vehicle_Essential_Car"
SONNISS_DIR = Path.home() / ".village/engine/sound/packs/sonniss"
CACHE_REFS_DIR = Path.home() / ".cache/engine-715-b/refs"


def load_mono(path: str | Path, max_sec: float | None = 12.0) -> np.ndarray:
    x, sr = sf.read(str(path), always_2d=False, dtype="float64")
    if x.ndim > 1:
        x = x.mean(axis=1)
    if sr != SR:
        x = librosa.resample(x, orig_sr=sr, target_sr=SR, res_type="soxr_hq")
    if max_sec is not None and len(x) > int(max_sec * SR):
        # Take middle window to avoid fade-ins/outs on recorded loops.
        n = int(max_sec * SR)
        start = (len(x) - n) // 2
        x = x[start : start + n]
    x = x - np.mean(x)
    rms = np.sqrt(np.mean(x * x) + 1e-30)
    return x / rms


def welch_psd(x: np.ndarray, nperseg: int = 8192) -> tuple[np.ndarray, np.ndarray]:
    n = min(nperseg, len(x))
    return signal.welch(x, SR, nperseg=n, noverlap=n // 2, window="hann")


def band_energies_db(x: np.ndarray) -> dict[str, float]:
    f, p = welch_psd(x, 8192)
    mask_tot = (f >= 20.0) & (f <= 16000.0)
    tot = float(np.sum(p[mask_tot])) + 1e-30
    out: dict[str, float] = {}
    for name, lo, hi in BANDS:
        m = (f >= lo) & (f < hi)
        val = float(np.sum(p[m]))
        out[name] = round(10.0 * math.log10(val / tot + 1e-20), 2)
    # Diagnostic summary shape features:
    # Mid scoop: how deep 1-2k dips below surrounding 200-500 & 2k-4k bands (negative = hollowed out).
    out["mid_scoop_db"] = round(out["upmid_1k_2k"] - max(out["lowmid_200_500"], out["pres_2k_4k"]), 2)
    # 2k-12k spectral flatness (geometric / arithmetic mean of PSD): high = white/jitter hash shelf.
    m_hf = (f >= 2000.0) & (f <= 12000.0)
    p_hf = np.maximum(p[m_hf], 1e-30)
    flat = float(np.exp(np.mean(np.log(p_hf))) / np.mean(p_hf))
    out["hf_flatness_2k_12k"] = round(flat, 4)
    # Spectral centroid (Hz)
    out["centroid_hz"] = round(float(np.sum(f[mask_tot] * p[mask_tot]) / tot), 1)
    return out


def estimate_firing_freq(x: np.ndarray, f_min: float = 18.0, f_max: float = 450.0) -> float:
    """Estimate dominant firing frequency via autocorrelation + low-band harmonic product."""
    sos = signal.butter(4, [18.0, 1200.0], "bandpass", fs=SR, output="sos")
    y = signal.sosfiltfilt(sos, x)
    f, p = welch_psd(y, 16384)
    # Restrict to plausible firing frequencies and pick strongest harmonic-supported peak.
    df = f[1] - f[0]
    lo_i = max(1, int(round(f_min / df)))
    hi_i = min(len(f) - 1, int(round(f_max / df)))
    # Score candidate f0 by log-power sum of 1*f0, 2*f0, 3*f0.
    best_f, best_s = f_min, -1e9
    for i in range(lo_i, hi_i):
        f0 = f[i]
        s = 0.0
        for k, w in ((1, 1.0), (2, 0.7), (3, 0.4)):
            ki = int(round(k * f0 / df))
            if ki + 1 < len(p):
                s += w * math.log10(float(np.max(p[max(0, ki - 1) : ki + 2])) + 1e-30)
        if s > best_s:
            best_s = s
            best_f = float(f0)
    return best_f


def order_metrics(x: np.ndarray, f_fire: float, cyl: int | None = None) -> dict[str, float]:
    """Engine-order harmonic richness and roll-off."""
    f, p = welch_psd(x, 16384)
    df = f[1] - f[0]
    # Measure energy at harmonics k = 1..20 of firing frequency (up to 6 kHz).
    powers = []
    for k in range(1, 21):
        fk = k * f_fire
        if fk > 6000.0:
            break
        w = max(1, int(round(max(2.5, 0.04 * fk) / df)))
        ci = int(round(fk / df))
        powers.append(float(np.sum(p[max(1, ci - w) : min(len(p), ci + w + 1)])))
    arr = np.array(powers, dtype="float64")
    tot = float(np.sum(arr)) + 1e-30
    probs = arr / tot
    # Effective harmonic count = exp(Shannon entropy): 1.0 = pure sine, 6-12 = rich harmonic ladder.
    nz = probs[probs > 1e-12]
    h_eff = float(np.exp(-np.sum(nz * np.log(nz)))) if len(nz) else 1.0
    top1_share = float(np.max(probs)) if len(probs) else 1.0
    # Upper-harmonic share: orders 3+ relative to total firing-harmonic power.
    hi_ord_share = float(np.sum(probs[2:])) if len(probs) >= 3 else 0.0

    # Non-firing cycle orders (if cylinder count is known): share of power on inter-cylinder orders.
    non_fire_share = None
    if cyl and cyl >= 2:
        f_cyc = f_fire / cyl
        on_fire = 0.0
        on_other = 0.0
        max_ord = min(int(2000.0 / max(f_cyc, 2.0)), 60)
        for m in range(1, max_ord + 1):
            fm = m * f_cyc
            if fm < 25.0:
                continue
            ci = int(round(fm / df))
            w = max(1, int(round(max(1.5, 0.03 * f_cyc) / df)))
            e = float(np.sum(p[max(1, ci - w) : min(len(p), ci + w + 1)]))
            if m % cyl == 0:
                on_fire += e
            else:
                on_other += e
        non_fire_share = round(on_other / max(on_fire + on_other, 1e-30), 4)

    out = {
        "f_fire_hz": round(f_fire, 2),
        "h_eff": round(h_eff, 2),
        "top1_order_share": round(top1_share, 4),
        "orders_3plus_share": round(hi_ord_share, 4),
    }
    if non_fire_share is not None:
        out["non_firing_order_share"] = non_fire_share
    return out


def band_hnr(x: np.ndarray, f_base: float, lo: float, hi: float, nper: int = 8192) -> float | None:
    """Median peak-to-gap harmonic ratio (dB) over STFT frames in [lo, hi] Hz."""
    n = min(nper, len(x))
    f, _, s = signal.stft(x, SR, nperseg=n, noverlap=n // 2, window="hann")
    p = np.abs(s) ** 2
    df = f[1] - f[0]
    k_lo = max(1, int(math.ceil(lo / f_base)))
    k_hi = int(math.floor(hi / f_base))
    if k_hi < k_lo:
        return None
    vals = []
    for j in range(p.shape[1]):
        col = p[:, j]
        for k in range(k_lo, min(k_hi + 1, k_lo + 40)):
            fk = k * f_base
            ci = int(round(fk / df))
            w = max(1, int(round(0.08 * f_base / df)))
            pk = float(np.max(col[max(0, ci - w) : min(len(col), ci + w + 1)]))
            g0 = int(round((fk + 0.25 * f_base) / df))
            g1 = int(round((fk + 0.75 * f_base) / df)) + 1
            if g1 <= g0 or g1 > len(col):
                continue
            gap = float(np.median(col[g0:g1]))
            vals.append(10.0 * math.log10((pk + 1e-30) / (gap + 1e-30)))
    return round(float(np.median(vals)), 2) if vals else None


def envelope_modulation(x: np.ndarray, f_fire: float) -> dict[str, float]:
    """Measures 500 Hz - 3 kHz envelope: steady bed vs firing-rate pulsing/ticking.

    Computed over short 0.5 s windows with local firing-period tracking so real
    engines with 0.5-1% RPM wander do not smear out their true modulation depth.
    """
    sos = signal.butter(4, [500.0, 3000.0], "bandpass", fs=SR, output="sos")
    y = signal.sosfiltfilt(sos, x)
    env = np.abs(signal.hilbert(y))
    lp = min(4.0 * f_fire, 1500.0)
    env = signal.sosfiltfilt(signal.butter(2, lp, "low", fs=SR, output="sos"), env)
    env = np.maximum(env, 1e-12)
    # Full-rate FFT autocorrelation + parabolic sub-sample peak search keeps lag accuracy < 0.01% even at 400+ Hz.
    tf = SR / max(f_fire, 5.0)
    win = max(int(0.5 * SR), int(round(6.0 * tf)))
    step = max(1, win // 2)
    nb = 32
    shares, cvs = [], []
    for start in range(0, max(1, len(env) - win + 1), step):
        seg = env[start : start + win]
        if len(seg) < int(4 * tf):
            continue
        # Refine local firing period within ±4% using full-rate FFT autocorrelation.
        s0 = seg - seg.mean()
        e0 = float(np.dot(s0, s0))
        if e0 < 1e-24:
            continue
        lo_l = max(4, int(math.floor(tf * 0.96)))
        hi_l = min(len(s0) // 2, int(math.ceil(tf * 1.04)))
        if hi_l <= lo_l:
            continue
        n_fft = 1 << int(math.ceil(math.log2(2 * len(s0))))
        spec = np.fft.rfft(s0, n_fft)
        acf = np.fft.irfft(spec * np.conj(spec), n_fft)[: hi_l + 2]
        # Normalize by overlapping energy so lag bias doesn't pull toward shorter lags.
        csum = np.concatenate(([0.0], np.cumsum(s0 * s0)))
        lags = np.arange(lo_l, hi_l + 1)
        ea = csum[len(s0) - lags]
        eb = csum[len(s0)] - csum[lags]
        corrs = acf[lags] / (np.sqrt(np.maximum(ea * eb, 1e-24)) + 1e-24)
        idx_max = int(np.argmax(corrs))
        best_lag = float(lags[idx_max])
        if 0 < idx_max < len(corrs) - 1:
            y0, y1, y2 = float(corrs[idx_max - 1]), float(corrs[idx_max]), float(corrs[idx_max + 1])
            denom = y0 - 2.0 * y1 + y2
            if abs(denom) > 1e-12:
                delta = max(-0.5, min(0.5, 0.5 * (y0 - y2) / denom))
                best_lag += delta
        n_fires = int(len(seg) // best_lag)
        if n_fires < 4:
            continue
        ph = np.arange(len(seg)) / best_lag
        idx = np.floor(ph).astype(int)
        frac = ph - idx
        m = np.zeros((n_fires, nb), dtype="float64")
        c_cnt = np.zeros((n_fires, nb), dtype="float64")
        valid = idx < n_fires
        bins = np.minimum(nb - 1, (frac[valid] * nb).astype(int))
        np.add.at(m, (idx[valid], bins), seg[valid])
        np.add.at(c_cnt, (idx[valid], bins), 1.0)
        m /= np.maximum(c_cnt, 1.0)
        prof = m.mean(axis=0)
        var_tot = float(np.var(m)) + 1e-30
        shares.append(max(0.0, min(1.0, 1.0 - float(np.var(m - prof)) / var_tot)))
        pks = m.max(axis=1)
        cvs.append(float(np.std(pks) / (np.mean(pks) + 1e-12)))
    crest = float(np.percentile(env, 99.0) / (np.mean(env) + 1e-12))
    return {
        "periodic_share_500_3k": round(float(np.median(shares)), 3) if shares else 0.0,
        "env_crest_500_3k": round(crest, 2),
        "env_cv_500_3k": round(float(np.median(cvs)), 3) if cvs else 0.0,
    }


def cycle_acf(x: np.ndarray, f_fire: float, cyl: int = 4) -> dict[str, float | None]:
    """Raw and lag-aligned autocorrelation at 1 firing, 1 cycle, and 4 cycles."""
    sos = signal.butter(4, [20.0, 5000.0], "bandpass", fs=SR, output="sos")
    y = signal.sosfiltfilt(sos, x)
    tf = SR / max(f_fire, 5.0)
    w = int(min(0.22, len(y) / SR / 4.5) * SR)
    step = max(1, int(0.03 * SR))

    def measure_lag(lag_samples: int, search_frac: float) -> float | None:
        margin = int(lag_samples * search_frac)
        if lag_samples + w + margin >= len(y) or w < 64:
            return None
        vals = []
        for t in range(0, len(y) - lag_samples - w - margin, step):
            a = y[t : t + w]
            na = math.sqrt(float(np.dot(a, a)) + 1e-24)
            best = -1.0
            for l in range(lag_samples - margin, lag_samples + margin + 1, max(1, margin // 12)):
                b = y[t + l : t + l + w]
                c = float(np.dot(a, b)) / (na * math.sqrt(float(np.dot(b, b)) + 1e-24))
                if c > best:
                    best = c
            vals.append(best)
        return round(float(np.median(vals)), 3) if vals else None

    return {
        "acf_1fire": measure_lag(int(round(tf)), 0.0),
        "acf_1cyc": measure_lag(int(round(cyl * tf)), 0.0),
        "acf_4cyc": measure_lag(int(round(4 * cyl * tf)), 0.0),
        "aligned_1cyc": measure_lag(int(round(cyl * tf)), 0.03),
        "aligned_4cyc": measure_lag(int(round(4 * cyl * tf)), 0.03),
    }


def mfcc_features(x: np.ndarray) -> np.ndarray:
    """20 MFCC + delta + delta2 frames (60-dim) for un-gamed distribution distance."""
    mf = librosa.feature.mfcc(y=x.astype("float32"), sr=SR, n_mfcc=20, n_fft=2048, hop_length=512)
    d1 = librosa.feature.delta(mf, width=5)
    d2 = librosa.feature.delta(mf, order=2, width=5)
    return np.vstack([mf, d1, d2])  # (60, T)


def frechet_distance(mu1: np.ndarray, cov1: np.ndarray, mu2: np.ndarray, cov2: np.ndarray) -> float:
    diff = mu1 - mu2
    eps = 1e-5 * np.eye(cov1.shape[0])
    covmean = linalg.sqrtm((cov1 + eps) @ (cov2 + eps))
    if np.iscomplexobj(covmean):
        covmean = covmean.real
    val = float(diff @ diff + np.trace(cov1 + cov2 - 2.0 * covmean))
    return round(math.sqrt(max(0.0, val)), 2)


def long_loop_repetition(x: np.ndarray, min_sec: float = 0.5, max_sec: float = 2.0) -> float | None:
    """Detects audible loop periodicity in [min_sec, max_sec]."""
    if len(x) < int((max_sec + 0.5) * SR):
        return None
    sos = signal.butter(4, [40.0, 4000.0], "bandpass", fs=SR, output="sos")
    y = signal.sosfiltfilt(sos, x)
    # Downsample 4x for fast FFT autocorrelation.
    yd = y[::4]
    sr_d = SR / 4.0
    n = len(yd)
    f = np.fft.rfft(yd, n=2 * n)
    r = np.fft.irfft(np.abs(f) ** 2)[:n]
    r = r / (r[0] + 1e-30) / ((n - np.arange(n)) / n)
    lo = int(min_sec * sr_d)
    hi = min(n - 1, int(max_sec * sr_d))
    if hi <= lo:
        return None
    return round(float(np.max(r[lo:hi])), 3)


def measure_steady_clip(x: np.ndarray, f_fire: float | None = None, cyl: int = 4) -> dict:
    ff = f_fire if f_fire is not None else estimate_firing_freq(x)
    bands = band_energies_db(x)
    orders = order_metrics(x, ff, cyl=cyl)
    hnr_low = band_hnr(x, ff, 40.0, 300.0, 8192)
    hnr_mid = band_hnr(x, ff, 300.0, 1500.0, 8192)
    hnr_hi = band_hnr(x, ff, 1500.0, 5000.0, 8192)
    mod = envelope_modulation(x, ff)
    acf = cycle_acf(x, ff, cyl=cyl)
    mf = mfcc_features(x)
    return {
        "bands": bands,
        "orders": orders,
        "hnr": {"low_40_300": hnr_low, "mid_300_1500": hnr_mid, "hi_1500_5000": hnr_hi},
        "mod": mod,
        "acf": acf,
        "loop_rep": long_loop_repetition(x),
        "mfcc_mean": mf.mean(axis=1).tolist(),
        "mfcc_cov_diag": np.var(mf, axis=1).tolist(),
    }


def flatten_scalar_metrics(m: dict) -> dict[str, float]:
    out: dict[str, float] = {}
    for sec in ("bands", "orders", "hnr", "mod", "acf"):
        for k, v in m.get(sec, {}).items():
            if v is not None and k != "f_fire_hz":
                out[k] = float(v)
    return out


# Key diagnostic axes scored against the real-engine reference envelope.
SCORED_KEYS_IDLE = [
    "sub_20_80", "low_80_200", "lowmid_200_500", "mid_500_1k", "upmid_1k_2k", "pres_2k_4k", "bril_4k_8k",
    "mid_scoop_db", "hf_flatness_2k_12k",
    "h_eff", "top1_order_share", "orders_3plus_share",
    "low_40_300", "mid_300_1500",
    "periodic_share_500_3k", "env_crest_500_3k", "env_cv_500_3k",
    "acf_1cyc", "acf_4cyc", "aligned_4cyc",
]

SCORED_KEYS_STEADY = [
    "sub_20_80", "low_80_200", "lowmid_200_500", "mid_500_1k", "upmid_1k_2k", "pres_2k_4k", "bril_4k_8k",
    "mid_scoop_db", "hf_flatness_2k_12k",
    "h_eff", "top1_order_share", "orders_3plus_share",
    "low_40_300", "mid_300_1500", "hi_1500_5000",
    "periodic_share_500_3k",
    "acf_1cyc", "aligned_4cyc",
]


def discover_references() -> dict[str, list[dict]]:
    groups: dict[str, list[dict]] = {
        "idle_ext": [],
        "idle_int": [],
        "rear_steady": [],
        "front_steady": [],
        "drive_ext": [],
        "drive_int": [],
        "dynamic": [],
    }
    if NOX_CAR_DIR.exists():
        for f in sorted(NOX_CAR_DIR.glob("Vehicle_Car_Engine_Idle_Exterior_*.wav")):
            groups["idle_ext"].append({"path": str(f), "name": f.name, "cyl": 4})
        for f in sorted(NOX_CAR_DIR.glob("Vehicle_Car_Engine_Idle_Interior_*.wav")):
            groups["idle_int"].append({"path": str(f), "name": f.name, "cyl": 4})
        for f in sorted(NOX_CAR_DIR.glob("Vehicle_Car_Engine_*_Rear_Exterior_*.wav")):
            groups["rear_steady"].append({"path": str(f), "name": f.name, "cyl": 4})
        for f in sorted(NOX_CAR_DIR.glob("Vehicle_Car_Engine_*_Front_Exterior_*.wav")):
            groups["front_steady"].append({"path": str(f), "name": f.name, "cyl": 4})
        for f in sorted(NOX_CAR_DIR.glob("Vehicle_Car_Drive_Exterior_*.wav")):
            groups["drive_ext"].append({"path": str(f), "name": f.name, "cyl": 4})
        for f in sorted(NOX_CAR_DIR.glob("Vehicle_Car_Drive_Interior_*.wav")):
            groups["drive_int"].append({"path": str(f), "name": f.name, "cyl": 4})

    if CACHE_REFS_DIR.exists():
        for name in ("ref_128612_21830-hq.wav", "ref_466715_9835095-hq.wav", "real466_evened.wav"):
            p = CACHE_REFS_DIR / name
            if p.exists():
                groups["idle_ext"].append({"path": str(p), "name": name, "cyl": 4})

    if SONNISS_DIR.exists():
        for pattern, cyl in (
            ("*/VEHCar_Various Driving at Slow Speed*.wav", 8),
            ("*/VEHMoto_*Engine Start Leave 06*.wav", 4),
            ("*/VEHCar_TownDrivingAmbience06*.wav", 4),
        ):
            for p in sorted(SONNISS_DIR.glob(pattern)):
                groups["dynamic"].append({"path": str(p), "name": p.name, "cyl": cyl})
    return groups


def cmd_refs(args: argparse.Namespace) -> None:
    groups = discover_references()
    result: dict = {"groups": {}, "envelopes": {}, "mfcc_pools": {}}

    for gname, items in groups.items():
        measured = []
        mf_frames = []
        for it in items:
            x = load_mono(it["path"], max_sec=12.0)
            m = measure_steady_clip(x, cyl=it["cyl"])
            m["name"] = it["name"]
            m["path"] = it["path"]
            measured.append(m)
            mf_frames.append(mfcc_features(x))
        result["groups"][gname] = measured

        # Compute [lo, hi, median] envelope per scalar metric.
        env: dict[str, list[float]] = {}
        if measured:
            flat_list = [flatten_scalar_metrics(m) for m in measured]
            all_keys = sorted({k for d in flat_list for k in d})
            for k in all_keys:
                vs = [d[k] for d in flat_list if k in d]
                if len(vs) >= 6:
                    lo, hi = float(np.percentile(vs, 5)), float(np.percentile(vs, 95))
                else:
                    lo, hi = float(min(vs)), float(max(vs))
                env[k] = [round(lo, 4), round(hi, 4), round(float(np.median(vs)), 4)]
        result["envelopes"][gname] = env

        if mf_frames:
            cat = np.hstack(mf_frames)
            result["mfcc_pools"][gname] = {
                "mean": cat.mean(axis=1).tolist(),
                "cov": np.cov(cat).tolist(),
                "frames": int(cat.shape[1]),
            }

    # Build combined steady exterior envelope (rear + front + drive_ext) for loaded-engine comparison.
    steady_ext_all = (
        result["groups"].get("rear_steady", [])
        + result["groups"].get("front_steady", [])
        + result["groups"].get("drive_ext", [])
    )
    if steady_ext_all:
        flat_list = [flatten_scalar_metrics(m) for m in steady_ext_all]
        env = {}
        for k in sorted({k for d in flat_list for k in d}):
            vs = [d[k] for d in flat_list if k in d]
            env[k] = [round(float(min(vs)), 4), round(float(max(vs)), 4), round(float(np.median(vs)), 4)]
        result["envelopes"]["steady_ext_all"] = env

    # Combined dynamic + drive exterior MFCC pool for sweep Frechet distance.
    sweep_mf = []
    for gname in ("rear_steady", "front_steady", "drive_ext", "dynamic", "idle_ext"):
        for it in groups.get(gname, []):
            sweep_mf.append(mfcc_features(load_mono(it["path"], max_sec=12.0)))
    if sweep_mf:
        cat = np.hstack(sweep_mf)
        result["mfcc_pools"]["real_engine_all"] = {
            "mean": cat.mean(axis=1).tolist(),
            "cov": np.cov(cat).tolist(),
            "frames": int(cat.shape[1]),
        }

    missing = []
    if not result["envelopes"].get("idle_ext"):
        missing.append("idle_ext (exterior idle WAVs in ~/.village/engine/sound/packs/nox/.../Vehicle_Essential_Car/ or ~/.cache/engine-715-b/refs/)")
    if not result["envelopes"].get("steady_ext_all"):
        missing.append("steady_ext_all (exterior rear/front/drive WAVs in ~/.village/engine/sound/packs/nox/.../Vehicle_Essential_Car/)")
    if not result["mfcc_pools"].get("real_engine_all"):
        missing.append("real_engine_all (real vehicle recordings across nox/sonniss/cache refs)")
    if missing:
        raise SystemExit(
            "Incomplete reference recordings; refusing to write "
            + str(args.out)
            + "\nMissing groups:\n  - "
            + "\n  - ".join(missing)
            + f"\nSearched:\n  - {NOX_CAR_DIR}\n  - {CACHE_REFS_DIR}\n  - {SONNISS_DIR}"
        )

    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(result, indent=2) + "\n")

    print(f"Wrote reference envelopes to {args.out}")
    for gname in ("idle_ext", "idle_int", "rear_steady", "front_steady", "drive_ext", "steady_ext_all"):
        env = result["envelopes"].get(gname, {})
        n = len(result["groups"].get(gname, [])) if gname in result["groups"] else len(steady_ext_all)
        if not env:
            continue
        print(f"\n=== REF {gname} (n={n}) ===")
        for k in ("sub_20_80", "low_80_200", "lowmid_200_500", "mid_500_1k", "upmid_1k_2k", "pres_2k_4k", "bril_4k_8k",
                  "mid_scoop_db", "hf_flatness_2k_12k", "h_eff", "top1_order_share",
                  "low_40_300", "mid_300_1500", "periodic_share_500_3k", "acf_1cyc", "aligned_4cyc"):
            if k in env:
                lo, hi, med = env[k]
                print(f"  {k:24s}  [{lo:7.2f} .. {hi:7.2f}]  med {med:7.2f}")


def score_against_envelope(flat: dict[str, float], env: dict[str, list[float]], keys: list[str]) -> dict:
    """Computes normalized out-of-envelope error per metric (0 = inside [lo, hi])."""
    faults = []
    total_err = 0.0
    count = 0
    for k in keys:
        if k not in flat or k not in env:
            continue
        val = flat[k]
        lo, hi, med = env[k]
        # Floor width so a narrow 2-clip reference doesn't explode division.
        width = max(hi - lo, 0.15 * abs(med) + 0.05)
        if val < lo:
            err = (lo - val) / width
            faults.append({"metric": k, "val": round(val, 3), "range": [lo, hi], "err": round(err, 2), "dir": "low"})
        elif val > hi:
            err = (val - hi) / width
            faults.append({"metric": k, "val": round(val, 3), "range": [lo, hi], "err": round(err, 2), "dir": "high"})
        else:
            err = 0.0
        total_err += min(err, 4.0)
        count += 1
    faults.sort(key=lambda d: -d["err"])
    if count == 0:
        raise ValueError("Reference envelope has no matching metrics; cannot score clip")
    mean_err = total_err / count
    # 100 = wholly inside envelope; drops proportionally with out-of-envelope error.
    score = max(0.0, round(100.0 * (1.0 - mean_err / 2.0), 1))
    return {"score": score, "mean_err": round(mean_err, 3), "out_count": len(faults), "total_axes": count, "faults": faults}


def acoustics_coloration(dry_path: Path, ac_path: Path) -> dict:
    """Measures spectral comb-filtering ripple & band shift added by VehicleAcoustics."""
    xd = load_mono(dry_path, max_sec=4.0)
    xa = load_mono(ac_path, max_sec=4.0)
    f, pd = welch_psd(xd, 8192)
    _, pa = welch_psd(xa, 8192)
    m = (f >= 50.0) & (f <= 8000.0)
    ratio_db = 10.0 * np.log10((pa[m] + 1e-20) / (pd[m] + 1e-20))
    # Peak-to-trough comb ripple in 80-2000 Hz (where sparse cabin FIR + 11.3ms tail ring).
    m_comb = (f >= 80.0) & (f <= 2000.0)
    comb_db = 10.0 * np.log10((pa[m_comb] + 1e-20) / (pd[m_comb] + 1e-20))
    ripple = float(np.percentile(comb_db, 95) - np.percentile(comb_db, 5))
    bd = band_energies_db(xd)
    ba = band_energies_db(xa)
    band_shift = {k: round(ba[k] - bd[k], 2) for k, _, _ in BANDS}
    return {
        "comb_ripple_80_2k_db": round(ripple, 2),
        "transfer_std_50_8k_db": round(float(np.std(ratio_db)), 2),
        "band_shift_db": band_shift,
    }


def check_invariants(eng: dict) -> dict:
    """Hard physical sanity checks on the rendered engine profile."""
    pts = eng["points"]
    by_rpm: dict[int, dict[str, dict]] = {}
    for p in pts:
        by_rpm.setdefault(p["rpm"], {})[p["load"]] = p
    rpms = sorted(by_rpm)
    min_on_minus_off = 1e9
    worst_on_off_rpm = None
    for r in rpms:
        if "on" in by_rpm[r] and "off" in by_rpm[r]:
            diff = by_rpm[r]["on"]["rawDb"] - by_rpm[r]["off"]["rawDb"]
            if diff < min_on_minus_off:
                min_on_minus_off = diff
                worst_on_off_rpm = r

    on_raws = [by_rpm[r]["on"]["rawDb"] for r in rpms if "on" in by_rpm[r]]
    max_drop = 0.0
    drop_at = None
    for i in range(1, len(on_raws)):
        d = on_raws[i] - on_raws[i - 1]
        if d < max_drop:
            max_drop = d
            drop_at = (rpms[i - 1], rpms[i])

    failures = []
    if min_on_minus_off < 3.0:
        failures.append(f"on_minus_off={min_on_minus_off:.1f} dB at {worst_on_off_rpm} rpm (want >= +3.0 dB)")
    if max_drop < -4.0:
        failures.append(f"raw_on_load_drop={max_drop:.1f} dB from {drop_at[0]}->{drop_at[1]} rpm (want >= -4.0 dB)")
    if eng.get("renderLoad") != "soft":
        failures.append(f"renderLoad={eng.get('renderLoad')} (rigid hold; want soft)")
    if not eng.get("freeIdle"):
        failures.append("freeIdle=false (idle is clamped/motored; want free governor idle)")
    return {
        "min_on_minus_off_db": round(min_on_minus_off, 2),
        "worst_on_off_rpm": worst_on_off_rpm,
        "max_raw_on_drop_db": round(max_drop, 2),
        "raw_on_drop_pair": drop_at,
        "failures": failures,
    }


def cmd_eval(args: argparse.Namespace) -> None:
    sweep_dir = Path(args.dir)
    manifest = json.loads((sweep_dir / "sweep-manifest.json").read_text())
    refs = json.loads(Path(args.refs).read_text())
    env_idle = refs["envelopes"]["idle_ext"]
    env_steady = refs["envelopes"]["steady_ext_all"]
    ref_pool = refs["mfcc_pools"]["real_engine_all"]
    ref_mu = np.array(ref_pool["mean"])
    ref_cov = np.array(ref_pool["cov"])

    report: dict = {"dir": str(sweep_dir), "refs": str(args.refs), "engines": {}}

    for eid, eng in manifest["engines"].items():
        cyl = int(eng["cylinders"])
        strokes = int(eng.get("stroke", 4)) / 2.0
        inv = check_invariants(eng)
        clips_out = []
        idle_scores, steady_scores = [], []
        for clip in eng["steadyClips"]:
            x = load_mono(sweep_dir / clip["file"], max_sec=6.0)
            cycles = clip.get("cycles")
            length = clip.get("loopSeconds") or clip.get("length")
            if cycles and length and length > 0:
                f_fire = (float(cycles) / float(length)) * cyl
            else:
                f_fire = clip["rpm"] / 60.0 * cyl / strokes
            m = measure_steady_clip(x, f_fire=f_fire, cyl=cyl)
            flat = flatten_scalar_metrics(m)
            if clip["isIdle"]:
                sc = score_against_envelope(flat, env_idle, SCORED_KEYS_IDLE)
                idle_scores.append(sc["score"])
            else:
                sc = score_against_envelope(flat, env_steady, SCORED_KEYS_STEADY)
                steady_scores.append(sc["score"])
            clips_out.append({
                "rpm": clip["rpm"],
                "load": clip["load"],
                "isIdle": clip["isIdle"],
                "rawDb": clip["rawDb"],
                "metrics": m,
                "score": sc,
            })

        # Evaluate 12s sweeps (dry & acoustics) via MFCC Frechet distance + loop repetition.
        x_dry = load_mono(sweep_dir / eng["sweepDry"], max_sec=12.0)
        x_ac = load_mono(sweep_dir / eng["sweepAcoustics"], max_sec=12.0)
        mf_dry = mfcc_features(x_dry)
        mf_ac = mfcc_features(x_ac)
        fad_dry = frechet_distance(mf_dry.mean(axis=1), np.cov(mf_dry), ref_mu, ref_cov)
        fad_ac = frechet_distance(mf_ac.mean(axis=1), np.cov(mf_ac), ref_mu, ref_cov)
        ac_col = acoustics_coloration(sweep_dir / eng["midDry"], sweep_dir / eng["midAcoustics"])

        overall = round(float(np.mean(idle_scores + steady_scores)), 1) if (idle_scores or steady_scores) else 0.0
        report["engines"][eid] = {
            "id": eid,
            "name": eng["name"],
            "overall_score": overall,
            "idle_score": round(float(np.mean(idle_scores)), 1) if idle_scores else None,
            "steady_score": round(float(np.mean(steady_scores)), 1) if steady_scores else None,
            "sweep_mfcc_frechet_dry": fad_dry,
            "sweep_mfcc_frechet_acoustics": fad_ac,
            "acoustics_coloration": ac_col,
            "invariants": inv,
            "clips": clips_out,
        }

        print(f"\n================ {eid} ({eng['name']}) ================")
        print(f"  Overall Accuracy Score: {overall:5.1f} / 100  (idle: {report['engines'][eid]['idle_score']}, steady: {report['engines'][eid]['steady_score']})")
        print(f"  Sweep MFCC-Frechet vs Real Engines: dry {fad_dry:.1f}  |  with VehicleAcoustics {fad_ac:.1f}")
        print(f"  VehicleAcoustics comb ripple (80-2k Hz): {ac_col['comb_ripple_80_2k_db']:.1f} dB  (std {ac_col['transfer_std_50_8k_db']:.1f} dB)")
        print(f"  Physical Invariants: {'PASS' if not inv['failures'] else 'FAIL (' + str(len(inv['failures'])) + ')'}")
        for fl in inv["failures"]:
            print(f"    [INV FAIL] {fl}")
        for c in clips_out:
            sc = c["score"]
            tag = "IDLE" if c["isIdle"] else f"{c['rpm']:4d} {c['load']:3s}"
            top3 = ", ".join(f"{f['metric']}={f['val']}({f['dir']} vs {f['range'][0]}..{f['range'][1]})" for f in sc["faults"][:3])
            print(f"  {tag:9s}  score {sc['score']:5.1f} ({sc['out_count']:2d}/{sc['total_axes']} out)  raw {c['rawDb']:5.1f} dB  | {top3}")

    out_path = Path(args.out) if args.out else (sweep_dir / "score.json")
    out_path.write_text(json.dumps(report, indent=2) + "\n")
    print(f"\nSaved full yardstick JSON to {out_path}")


def cmd_compare(args: argparse.Namespace) -> None:
    a = json.loads(Path(args.before).read_text())
    b = json.loads(Path(args.after).read_text())
    for eid in sorted(set(a["engines"]) & set(b["engines"])):
        ea, eb = a["engines"][eid], b["engines"][eid]
        ds = eb["overall_score"] - ea["overall_score"]
        dfad = eb["sweep_mfcc_frechet_dry"] - ea["sweep_mfcc_frechet_dry"]
        print(f"{eid}: score {ea['overall_score']:.1f} -> {eb['overall_score']:.1f} ({ds:+.1f}) | "
              f"MFCC-FAD {ea['sweep_mfcc_frechet_dry']:.1f} -> {eb['sweep_mfcc_frechet_dry']:.1f} ({dfad:+.1f}) | "
              f"inv fails {len(ea['invariants']['failures'])} -> {len(eb['invariants']['failures'])}")


def cmd_plot(args: argparse.Namespace) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    sweep_dir = Path(args.dir)
    manifest = json.loads((sweep_dir / "sweep-manifest.json").read_text())
    refs = json.loads(Path(args.refs).read_text())
    band_labels = ["20-80", "80-200", "200-500", "500-1k", "1k-2k", "2k-4k", "4k-8k", "8k-16k"]
    band_keys = [b[0] for b in BANDS]
    x_idx = np.arange(len(band_labels))

    fig, axes = plt.subplots(1, 3, figsize=(16, 4.8), dpi=130)

    # Panel 1: Idle spectral balance vs real idle envelope
    ax = axes[0]
    env = refs["envelopes"]["idle_ext"]
    lo = [env[k][0] for k in band_keys]
    hi = [env[k][1] for k in band_keys]
    med = [env[k][2] for k in band_keys]
    ax.fill_between(x_idx, lo, hi, color="#2ca02c", alpha=0.22, label="Real idle ref (p5-p95)")
    ax.plot(x_idx, med, "--", color="#2ca02c", lw=1.5)
    for eid, eng in manifest["engines"].items():
        idle_clip = next((c for c in eng["steadyClips"] if c["isIdle"]), None)
        if not idle_clip:
            continue
        bd = band_energies_db(load_mono(sweep_dir / idle_clip["file"], max_sec=6.0))
        ax.plot(x_idx, [bd[k] for k in band_keys], "o-", lw=2, label=f"{eid} idle")
    ax.set_xticks(x_idx); ax.set_xticklabels(band_labels, rotation=35, fontsize=8)
    ax.set_ylabel("Band energy (dB rel total)"); ax.set_ylim(-60, 5)
    ax.set_title("Idle Spectrum vs Real Envelope"); ax.grid(alpha=0.25); ax.legend(fontsize=8)

    # Panel 2: Mid-high WOT spectral balance vs real steady exterior envelope
    ax = axes[1]
    env = refs["envelopes"]["steady_ext_all"]
    lo = [env[k][0] for k in band_keys]
    hi = [env[k][1] for k in band_keys]
    med = [env[k][2] for k in band_keys]
    ax.fill_between(x_idx, lo, hi, color="#1f77b4", alpha=0.22, label="Real steady ref (range)")
    ax.plot(x_idx, med, "--", color="#1f77b4", lw=1.5)
    for eid, eng in manifest["engines"].items():
        on_clips = [c for c in eng["steadyClips"] if c["load"] == "on"]
        mid_clip = on_clips[len(on_clips) // 2]
        bd = band_energies_db(load_mono(sweep_dir / mid_clip["file"], max_sec=6.0))
        ax.plot(x_idx, [bd[k] for k in band_keys], "o-", lw=2, label=f"{eid} {mid_clip['rpm']} on")
    ax.set_xticks(x_idx); ax.set_xticklabels(band_labels, rotation=35, fontsize=8)
    ax.set_ylim(-60, 5); ax.set_title("On-Load Mid-RPM vs Real Envelope"); ax.grid(alpha=0.25); ax.legend(fontsize=8)

    # Panel 3: VehicleAcoustics transfer function (dB) on mid-RPM WOT
    ax = axes[2]
    for eid, eng in manifest["engines"].items():
        xd = load_mono(sweep_dir / eng["midDry"], max_sec=4.0)
        xa = load_mono(sweep_dir / eng["midAcoustics"], max_sec=4.0)
        f, pd = welch_psd(xd, 8192)
        _, pa = welch_psd(xa, 8192)
        m = (f >= 40.0) & (f <= 6000.0)
        ax.semilogx(f[m], 10.0 * np.log10((pa[m] + 1e-20) / (pd[m] + 1e-20)), lw=1.4, label=f"{eid} ({eng['midRpm']} rpm)")
    ax.axhline(0, color="#666", lw=0.8, ls="--")
    ax.set_xlabel("Frequency (Hz)"); ax.set_ylabel("Acoustics / Dry (dB)")
    ax.set_ylim(-15, 15); ax.set_title("VehicleAcoustics Comb Coloration"); ax.grid(alpha=0.25); ax.legend(fontsize=8)

    fig.tight_layout()
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out)
    print(f"Wrote diagnostic plot to {out}")


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p_refs = sub.add_parser("refs")
    p_refs.add_argument("--out", required=True)
    p_eval = sub.add_parser("eval")
    p_eval.add_argument("dir")
    p_eval.add_argument("--refs", required=True)
    p_eval.add_argument("--out", default="")
    p_cmp = sub.add_parser("compare")
    p_cmp.add_argument("before")
    p_cmp.add_argument("after")
    p_plt = sub.add_parser("plot")
    p_plt.add_argument("dir")
    p_plt.add_argument("--refs", required=True)
    p_plt.add_argument("--out", required=True)
    args = ap.parse_args()
    {"refs": cmd_refs, "eval": cmd_eval, "compare": cmd_compare, "plot": cmd_plot}[args.cmd](args)


if __name__ == "__main__":
    main()

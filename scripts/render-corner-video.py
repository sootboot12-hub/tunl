#!/usr/bin/env python3
"""
Rebuildable Cinetic-style seamless 12s corner loop video renderer for tunl.ac.
Takes 3 widescreen Nano Banana plates and outputs:
  - public/assets/video/tunl-corner-loop.mp4 (640x360 @ 30fps, H.264 bt709 faststart + stereo ambient loop)
  - public/assets/video/tunl-corner-poster.jpg (clean first-frame poster)
"""
import argparse
import math
import os
import subprocess
import sys
import tempfile
import wave
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H = 640, 360
FPS = 30
SCENE_SEC = 4.0
N_SCENES = 3
TOTAL_SEC = SCENE_SEC * N_SCENES  # 12.0s exact seamless loop
TOTAL_FRAMES = int(TOTAL_SEC * FPS)  # 360 frames

FONT_CANDIDATES = [
    "/system/fonts/DroidSans-Bold.ttf",
    "/system/fonts/MiSansLatinVF.ttf",
    "/system/fonts/DroidSans.ttf",
]


def load_font(size: int):
    for p in FONT_CANDIDATES:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()


def smoothstep(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return t * t * (3.0 - 2.0 * t)


def ease_out_cubic(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return 1.0 - (1.0 - t) ** 3


def prepare_plate(path: str, scale_pad: float = 1.16, vertical_bias: float = 0.5) -> Image.Image:
    im = Image.open(path).convert("RGB")
    tw = int(round(W * scale_pad))
    th = int(round(H * scale_pad))
    src_ar = im.width / im.height
    dst_ar = tw / th
    if vertical_bias < 0.45:
        # Crop crisp alpine sky/ridge slice from equirectangular panorama
        crop_h = int(round(im.height * 0.58))
        crop_w = min(im.width, int(round(crop_h * dst_ar)))
        x0 = (im.width - crop_w) // 2
        y0 = int(round(im.height * 0.06))
        im = im.crop((x0, y0, x0 + crop_w, y0 + crop_h))
        return im.resize((tw, th), Image.Resampling.LANCZOS)
    if src_ar > dst_ar:
        new_h = th
        new_w = int(round(th * src_ar))
    else:
        new_w = tw
        new_h = int(round(tw / src_ar))
    im = im.resize((new_w, new_h), Image.Resampling.LANCZOS)
    x0 = (new_w - tw) // 2
    y0 = int(round((new_h - th) * vertical_bias))
    return im.crop((x0, y0, x0 + tw, y0 + th))


def sample_camera(plate: Image.Image, local_t: float, scene_idx: int) -> np.ndarray:
    """Smooth Ken Burns drift tailored per scene so every second moves with clear intent."""
    # Motion curves differ per scene (zoom-in glide, horizontal parallax pan, subtle lift)
    if scene_idx == 0:
        zoom = 1.02 + 0.09 * smoothstep(local_t)
        px = 0.50 + 0.03 * math.sin(local_t * math.pi)
        py = 0.50 - 0.025 * local_t
    elif scene_idx == 1:
        zoom = 1.09 - 0.07 * smoothstep(local_t)
        px = 0.46 + 0.08 * smoothstep(local_t)
        py = 0.51 - 0.02 * math.sin(local_t * math.pi)
    else:
        zoom = 1.03 + 0.08 * smoothstep(local_t)
        px = 0.54 - 0.07 * smoothstep(local_t)
        py = 0.54 - 0.06 * smoothstep(local_t)

    cw = max(W, int(round(plate.width / zoom)))
    ch = max(H, int(round(plate.height / zoom)))
    # Preserve exact 16:9 crop ratio
    if cw / ch > W / H:
        cw = int(round(ch * (W / H)))
    else:
        ch = int(round(cw * (H / W)))

    cx = int(round(px * plate.width))
    cy = int(round(py * plate.height))
    x0 = max(0, min(plate.width - cw, cx - cw // 2))
    y0 = max(0, min(plate.height - ch, cy - ch // 2))
    crop = plate.crop((x0, y0, x0 + cw, y0 + ch)).resize((W, H), Image.Resampling.BICUBIC)
    return np.asarray(crop, dtype=np.float32)


def band_transition(old_arr: np.ndarray, new_arr: np.ndarray, u: float, accent_rgb: tuple) -> np.ndarray:
    """Cinetic-style staggered moving horizontal bands with luminous edge contact."""
    cuts = [0, 72, 144, 216, 288, H]
    order = [0.22, 0.0, 0.34, 0.12, 0.28]
    out = old_arr.copy()
    accent = np.array(accent_rgb, dtype=np.float32).reshape(1, 1, 3)

    for b in range(len(cuts) - 1):
        y0, y1 = cuts[b], cuts[b + 1]
        bu = smoothstep((u - order[b] * 0.45) / (1.0 - 0.45 * max(order)))
        if bu <= 0.001:
            continue
        if bu >= 0.999:
            out[y0:y1] = new_arr[y0:y1]
            continue
        edge = int(round(bu * W))
        # Slide new band in with a subtle contact light streak at the advancing seam
        if edge > 0:
            out[y0:y1, :edge] = new_arr[y0:y1, :edge]
        glow_w = 22
        gx0 = max(0, edge - glow_w // 2)
        gx1 = min(W, edge + glow_w // 2)
        if gx1 > gx0:
            xs = np.arange(gx0, gx1, dtype=np.float32)
            falloff = np.exp(-((xs - edge) ** 2) / (2.0 * 7.5 * 7.5))
            strength = (0.55 * math.sin(bu * math.pi)) * falloff.reshape(1, -1, 1)
            out[y0:y1, gx0:gx1] = np.clip(out[y0:y1, gx0:gx1] + accent * strength * 1.15, 0, 255)
    return out


def make_vignette() -> np.ndarray:
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    nx = (xx / W - 0.5) * 2.0
    ny = (yy / H - 0.5) * 2.0
    r2 = nx * nx * 0.72 + ny * ny * 0.95
    vig = np.clip(1.0 - 0.34 * np.maximum(0.0, r2 - 0.25), 0.58, 1.0)
    # Subtle lower gradient scrim for clean readable title ink
    scrim = 1.0 - 0.36 * np.clip((yy - H * 0.60) / (H * 0.40), 0.0, 1.0)
    return (vig * scrim).reshape(H, W, 1)


def composite_title(frame_arr: np.ndarray, text: str, accent: tuple, local_t: float, font) -> np.ndarray:
    """Clean, minimal sans-serif kinetic beat (single optical baseline, fast focus-in)."""
    # Show title cleanly from 0.10..0.82 of each 4s beat
    if local_t < 0.08 or local_t > 0.86:
        return frame_arr
    if local_t < 0.20:
        alpha = ease_out_cubic((local_t - 0.08) / 0.12)
        dy = (1.0 - alpha) * 10.0
    elif local_t > 0.74:
        alpha = 1.0 - smoothstep((local_t - 0.74) / 0.12)
        dy = (1.0 - alpha) * -6.0
    else:
        alpha = 1.0
        dy = 0.0

    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    bbox = draw.textbbox((0, 0), text, font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    x = 22
    y = int(round(H - th - 24 + dy))

    # Crisp accent bar left of the phrase
    bar_h = max(16, th + 2)
    bar_a = int(round(240 * alpha))
    draw.rounded_rectangle([x - 10, y + 1, x - 5, y + bar_h], radius=2, fill=(*accent, bar_a))
    # Subtle drop shadow + sharp pure-white ink
    draw.text((x + 1, y + 2), text, font=font, fill=(6, 10, 20, int(round(180 * alpha))))
    draw.text((x, y), text, font=font, fill=(248, 250, 252, int(round(248 * alpha))))

    base = Image.fromarray(np.clip(frame_arr, 0, 255).astype(np.uint8), mode="RGB").convert("RGBA")
    comp = Image.alpha_composite(base, overlay).convert("RGB")
    return np.asarray(comp, dtype=np.float32)


def generate_ambient_wav(wav_path: str):
    """Synthesize a clean, warm, seamlessly looping 12s stereo ambient synth bed (-15 LUFS target)."""
    sr = 44100
    n = int(round(sr * TOTAL_SEC))
    t = np.arange(n, dtype=np.float64) / sr

    # 3 lush major9 / add9 chords timed to the 3 x 4.0s scenes, exact periodic harmonics for seamless loop!
    chords = [
        [220.0, 277.18, 329.63, 415.30],  # A maj7 (golden sunset village)
        [196.0, 246.94, 293.66, 369.99],  # G maj7 (holographic portal)
        [174.61, 220.0, 261.63, 329.63],  # F maj7 (emerald twilight aurora)
    ]
    left = np.zeros(n, dtype=np.float64)
    right = np.zeros(n, dtype=np.float64)

    for s_idx, freqs in enumerate(chords):
        center = (s_idx + 0.5) * SCENE_SEC
        # Circular distance in [0, TOTAL_SEC/2] for seamless wrap at t=0 / t=12
        dt = np.abs(((t - center + TOTAL_SEC * 0.5) % TOTAL_SEC) - TOTAL_SEC * 0.5)
        env = np.clip(1.0 - np.maximum(0.0, dt - 1.35) / 1.15, 0.0, 1.0)
        env = env * env * (3.0 - 2.0 * env)
        for k, f in enumerate(freqs):
            # Snap frequency to integer cycles over TOTAL_SEC so phase is 100% continuous across loop seam
            f_snap = round(f * TOTAL_SEC) / TOTAL_SEC
            detune = (1.0 if k % 2 == 0 else -1.0) * (1.0 / TOTAL_SEC)
            pan = 0.35 + 0.3 * (k / max(1, len(freqs) - 1))
            sig_l = np.sin(2.0 * np.pi * (f_snap + detune) * t) + 0.25 * np.sin(4.0 * np.pi * f_snap * t)
            sig_r = np.sin(2.0 * np.pi * (f_snap - detune) * t) + 0.25 * np.sin(4.0 * np.pi * f_snap * t)
            left += env * sig_l * (1.0 - pan) * 0.14
            right += env * sig_r * pan * 0.14

    # Soft rhythmic shimmer pulse at 120 BPM (24 exact beats in 12s)
    pulse = 0.88 + 0.12 * np.sin(2.0 * np.pi * (2.0 * t))
    left *= pulse
    right *= pulse

    # Normalize gently to ~ -15 dBFS RMS (~ -14 to -15 LUFS) with headroom
    stereo = np.stack([left, right], axis=1)
    rms = float(np.sqrt(np.mean(stereo ** 2))) + 1e-9
    target_rms = 10 ** (-16.0 / 20.0)
    stereo = np.clip(stereo * (target_rms / rms), -0.82, 0.82)
    pcm = (stereo * 32767.0).astype(np.int16)

    with wave.open(wav_path, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("plates", nargs=3, help="3 widescreen keyframe images")
    ap.add_argument("--out", required=True, help="Output MP4 path")
    ap.add_argument("--poster", required=True, help="Output poster JPG path")
    args = ap.parse_args()

    plates = [
        prepare_plate(args.plates[0], vertical_bias=0.5),
        prepare_plate(args.plates[1], vertical_bias=0.22),
        prepare_plate(args.plates[2], vertical_bias=0.5),
    ]
    vignette = make_vignette()
    font = load_font(24)

    titles = ["tunl.ac", "OPEN WORLD", "LIVE SYNC"]
    accents = [
        (251, 191, 36),   # warm gold
        (56, 189, 248),   # cyan
        (62, 207, 142),   # supabase emerald
    ]

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    os.makedirs(os.path.dirname(os.path.abspath(args.poster)), exist_ok=True)

    with tempfile.TemporaryDirectory() as tmpdir:
        wav_path = os.path.join(tmpdir, "loop.wav")
        generate_ambient_wav(wav_path)

        cmd = [
            "ffmpeg", "-y",
            "-f", "rawvideo",
            "-vcodec", "rawvideo",
            "-pix_fmt", "rgb24",
            "-s", f"{W}x{H}",
            "-r", str(FPS),
            "-i", "pipe:0",
            "-i", wav_path,
            "-c:v", "libx264",
            "-profile:v", "main",
            "-preset", "medium",
            "-crf", "22",
            "-pix_fmt", "yuv420p",
            "-colorspace", "bt709",
            "-color_primaries", "bt709",
            "-color_trc", "bt709",
            "-c:a", "aac",
            "-b:a", "96k",
            "-movflags", "+faststart",
            "-shortest",
            args.out,
        ]
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)

        trans_frames = 16  # 0.53s crisp Cinetic band transition into each next scene
        scene_frames = int(SCENE_SEC * FPS)  # 120 frames per scene

        for fi in range(TOTAL_FRAMES):
            s_idx = (fi // scene_frames) % N_SCENES
            local_f = fi % scene_frames
            local_t = local_f / float(scene_frames)

            cur = sample_camera(plates[s_idx], local_t, s_idx)

            # Seamless band transition over the last `trans_frames` of each scene into the next scene
            rem = scene_frames - local_f
            if rem <= trans_frames:
                next_idx = (s_idx + 1) % N_SCENES
                u = (trans_frames - rem + 1) / float(trans_frames + 1)
                # Peek start of next scene for exact continuity at the cut
                nxt = sample_camera(plates[next_idx], 0.0, next_idx)
                cur = band_transition(cur, nxt, u, accents[next_idx])

            # Subtle cinematic vignette & scrim
            cur = cur * vignette
            # Minimal kinetic sans-serif beat
            cur = composite_title(cur, titles[s_idx], accents[s_idx], local_t, font)

            rgb = np.clip(cur, 0, 255).astype(np.uint8)
            if fi == 18:
                Image.fromarray(rgb, mode="RGB").save(args.poster, "JPEG", quality=86, optimize=True)

            proc.stdin.write(rgb.tobytes())

        proc.stdin.close()
        stderr = proc.stderr.read().decode("utf-8", errors="ignore")
        rc = proc.wait()
        if rc != 0:
            print(stderr, file=sys.stderr)
            sys.exit(rc)

    print(f"Rendered {args.out} ({os.path.getsize(args.out) / 1024:.1f} KB) and poster {args.poster}")


if __name__ == "__main__":
    main()

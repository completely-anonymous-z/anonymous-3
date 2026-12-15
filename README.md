# 1.5× Video Super-Resolution — Visual Comparison

Static interactive comparison page for 20 multi-aspect-ratio test clips (`16:9`, `1:1`, `21:9`, `9:16`, 4,581 frames total at 24 fps), comparing:

- **Lanczos 1.5×** — classical pixel-space interpolation baseline
- **Model A** — 1.5× video super-resolution candidate A
- **Model B** — 1.5× video super-resolution candidate B

## Features
- **Sync Video Grid**: synchronized 3-way playback, frame stepping (`←`/`→`), speed control, loop, audio toggle, `Ctrl+wheel` zoom & synced pan.
- **Curtain Split**: interactive synchronized video wipe slider (`Fit Screen` / `Full-Width Scroll`), `Swap (X)`, `Blink A/B (B)`, zoom & pan.
- **Detail Loupe**: real-time frame-accurate ROI zoom inspection across all 3 methods on any frame of the video.
- **Overview & Metrics**: aggregate & per-clip quantitative summary (`HF Gain`, `Luma Drift`, `RGB L1`, `Temporal Flicker`).

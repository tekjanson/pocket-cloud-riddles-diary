# Riddle's Diary

![Riddle's Diary — Haunted Paper Over Chat Boxes](./docs/images/hero-riddles-diary.jpg)

> **Read the full build story:** [**I Built Tom Riddle's Diary for Real on an Onyx Boox E-Ink Tablet (Open-Source AI Notebook)**](https://docs.google.com/document/d/1R3C0fWAvOWhCjfTFFYveuvFH6WMll3FZLazL8i_OI8E/preview)

Living e-ink parchment AI notebook, universal Android / Onyx Boox floating stylus overlay (`✦`), zero-dependency 3-tier SQLite + FTS5 memory, local Whisper voice fast-path, and approval-gated background workload runner for [Pocket Cloud](https://pocket-cloud.dev) ([`pocket-cloud-public`](https://github.com/tekjanson/pocket-cloud-public)).

Runs both **standalone** (via vendored `vendor/pocket-cloud-sdk` or `@pocket-cloud/sdk`) and **cluster-hosted** via Pocket Cloud (`./scripts/clusterctl apps deploy riddles-diary`).

## How This Goes Beyond Viral "Write-and-Fade" Demos

| Capability | Typical Write-and-Fade Demo | Riddle's Diary (`pocket-cloud-riddles-diary`) |
|---|---|---|
| **Latency & Streaming** | Full-page screenshot → wait → dump reply | Pre-warmed workers + `<5s` word-by-word cursive SSE (`<<<INCOMPLETE>>>` suppression) |
| **App Scope** | Single locked canvas app | Universal floating `✦` overlay over **any** PDF, browser tab, or Boox note (`SurfaceContextExtractor`) |
| **Long-Term Memory** | Amnesia after page clear / fade | Zero-dep `node:sqlite` + FTS5 3-tier memory (L1 thread, L2 per-PDF/URL summary, L3 durable facts) |
| **Real-World Actions** | Text reply only | Wax-seal *"Do it"* async workloads, 3D `.stl` CAD blueprints on paper, and zero-LLM smart-home voice control |
| **Android Build** | Heavy Gradle project | Single-script `aapt2` / `d8` / `apksigner` build (`./android-riddles-diary/build.sh`), reflection-safe Onyx EPD fast-refresh |

## Unedited Captures From the Tablet

| Roasting the Diary Until v2 Fixed Itself | Self-Printed Vector Diagram (+ Mid-Sentence Interrupt) | "Plunge the House Into Shadow" |
|---|---|---|
| ![Handwritten critique inside Riddle's Diary](./docs/images/real-capture-meta-feedback.png) | ![Two-Tier Diary Flow printed onto lined parchment](./docs/images/real-capture-diagram.png) | ![Deep-gold parchment turning off all house lights](./docs/images/real-capture-plunge-into-shadow.png) |

## Key Features

- **Warm Fast Ink Streaming (`<5s` TTFT):** Pre-warmed per-notebook fast worker pool using plain-ink-first SSE streaming (`ink_delta`), with a rolling tail-buffer parser that holds `<<<INCOMPLETE>>>` silently and strips `<<<META>>>` trailers before words ink onto the page.
- **3-Tier SQLite + FTS5 Memory (`node:sqlite`):** WAL-mode SQLite persistence across multi-page notebooks (`notebooks`, `pages`, `turns`, `memories`, `workloads`) with L1 active working threads, L2 rolling notebook summaries & per-surface continuity, and L3 durable facts plus FTS5 cross-page full-text recall.
- **Approval-Gated Async Workloads:** Keeps interactive parchment replies fast by letting the diary propose heavy engineering, research, or CAD builds as `pending_approval` cards — write `"Do it"` (or tap approve) to dispatch asynchronously and ink results back onto the page via SSE.
- **Paper Printer & Voice Input:** Renders 3D `.stl` files from CAD Studio into high-contrast isometric e-ink blueprints (`lib/render-stl-blueprint.py`), vector circuit/node schematics, and local Whisper voice transcriptions (`/api/transcribe`).
- **Smart-Home Voice Fast-Path (`v1.0.5+`):** Short-circuits spoken or typed lighting and door-lock commands directly through Pocket Cloud `/api/agy/voice-command` before invoking the AGY pipeline for instant zero-LLM execution.
- **Native Android & Onyx Boox Overlay (`android-riddles-diary/`):** Floating quill bubble (`✦`) toggling between full-screen Aged Parchment / Deep Gold / Classic Ivory diary mode and a transparent screen overlay, with reflection-safe EPD fast-refresh & raw stylus scribble (`BooxEpdHelper`) and Accessibility surface context extraction (`SurfaceContextExtractor`).

## Quick Start (Standalone Server)

```bash
# Optional runtime overrides:
# export POCKET_CLOUD_SDK_DIR=/path/to/pocket-cloud-public/shared
# export POCKET_CLOUD_DATA_DIR=~/.cluster/data
# export POCKET_CLOUD_SITE_CONFIG=none
# export CLUSTER_AGENT_URL=http://127.0.0.1:8080
# export WHISPER_URL=http://127.0.0.1:8787/inference
# export CAD_STUDIO_URL=http://127.0.0.1:3500/cad-studio

npm start
```

- Default port: `4300` (base path `/riddles-diary`)
- Health endpoint: `GET /riddles-diary/api/health`

## Building the Android / Onyx Boox Companion APK

The native Java companion lives in `android-riddles-diary/` and compiles directly with Android SDK `build-tools/34.0.0` (`aapt2`, `d8`, `zipalign`, `apksigner`) and JDK 11/21 without Gradle:

```bash
./android-riddles-diary/build.sh
```

Local signing keystores (`.cluster/cluster-keystore.jks`) and compiled APKs (`android-riddles-diary/build/*.apk`) remain strictly local and gitignored.

## Security & Privacy

- See [SECURITY.md](./SECURITY.md) for the trusted-LAN / Tailscale deployment model and authentication controls.
- Mutating HTTP routes enforce `Sec-Fetch-Site: cross-site` CSRF rejection.
- `/api/prints/:name` restricts filenames to `*.png` inside the captures directory and serves `Content-Security-Policy: default-src 'none'; sandbox` with `X-Content-Type-Options: nosniff`.
- Local `image_print` materialization only permits loopback, `.local`, RFC1918, and Tailscale CGNAT hosts with raster MIME allowlisting (`png`, `jpeg`, `webp`) and a 5 MiB size limit.

## Verification

```bash
npm test
```

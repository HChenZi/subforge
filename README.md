<div align="center">

# SubForge

An offline desktop application that generates bilingual subtitles from local media files or online video links. Free to use, with no length limits or environment setup.

**English** | [**简体中文**](./README.zh-CN.md)

[Download](../../releases) · [Quick Start](#quick-start) · [Key Features](#key-features) · [FAQ](#faq)

</div>

---

## Download

Download the installer for your platform from [**Releases**](../../releases). Python, CUDA toolkits, and API keys are not required.

| Platform | Installer | Notes |
|---|---|---|
| Windows 10 / 11 (64-bit) | `SubForge_x64-setup.exe` | Run the installer and launch SubForge. Supports NVIDIA, AMD, and Intel GPUs as well as CPU mode. |
| macOS (Apple Silicon / Intel) | `SubForge_aarch64.dmg` / `x64.dmg` | Drag to Applications. If Gatekeeper prompts on first launch, choose *Open Anyway* under *System Settings -> Privacy & Security*. |
| Linux (64-bit) | `SubForge_amd64.AppImage` | Mark as executable (`chmod +x`) and launch. |

---

## Quick Start

1. **Set up the recommended bundle (first launch only)**
   On first launch, SubForge detects your GPU or CPU and selects a matching starter bundle. Click *One-Click Install Recommended Bundle* and wait for the download to complete.
2. **Add media files or a video link**
   Drop local video/audio files (or a folder) into the window, or paste a YouTube / Bilibili URL. Select the target language and click *Start Subtitling*.
3. **Export, review, or burn subtitles**
   Generated `.srt` files are saved alongside the original video for automatic playback in standard media players. Click *Inspect* to review or edit lines alongside synced video playback, or click *Burn Hard-Sub MP4* to export a hard-subtitled video.

---

## Key Features

- **Zero environment configuration.** Many local AI subtitle tools require installing Python, managing virtual environments, and matching multi-gigabyte PyTorch and CUDA builds. SubForge runs as a self-contained desktop app. Whether your machine uses an NVIDIA, AMD, or Intel GPU, Apple Silicon, or integrated graphics, the built-in manager downloads the appropriate engine and weights directly from the interface.
- **Context-aware translation.** Translating captions one line at a time often breaks sentences split across cues and mistranslates polysemous terms (such as translating a network *port* as a harbor, a software *image* as a picture, or *free* memory as "free of charge"). SubForge translates ~20 surrounding lines together with the video's title and description for accurate, idiomatic output.
- **Clean segmentation and layout.** Subtitles are grouped at natural speech pauses and clause boundaries rather than flashing a few words at a time or stacking into multi-line blocks, while keeping URLs, abbreviations, and version numbers intact.
- **Modest hardware requirements & multi-format export.** Speech recognition and translation alternate on GPU memory so 8 GB cards and CPU-only laptops can process long recordings reliably. Supports 10 languages (`en`, `zh-CN`, `zh-TW`, `ja`, `ko`, `es`, `fr`, `de`, `pt`, `ru`) and exports `.srt`, two-layer `.ass`, and `.vtt`.

---

## Hardware Reference

SubForge selects a preset automatically based on detected hardware, which can also be changed manually:

| System Spec | Preset | Description |
|---|---|---|
| Laptop / integrated graphics (`<= 6 GB` VRAM) | Fast / Low VRAM | Uses compact weights suitable for CPU or entry-level GPUs |
| 8 GB GPU (e.g. RTX 4060, RX 7600) | Balanced | Balances throughput and translation quality for everyday use |
| 8–16 GB GPU + 32 GB RAM / Apple Silicon Mac | Pro Narrative / Pro Tech | Distributes larger models across GPU and system memory for higher fluency and domain accuracy |
| Existing Ollama, LM Studio, or Cloud API | External API | Connects directly to an external OpenAI-compatible endpoint |

---

## FAQ

**What if a model download is interrupted or slow?**  
The built-in downloader supports HTTP range resume; clicking download again continues from the previous byte offset. Users in regions with slow Hugging Face access can enable the mirror option in the interface.

**Does closing the app midway through a long video lose progress?**  
No. Long recordings are split at speech pauses during recognition, and translations are checkpointed after each batch. Re-running the job resumes from the last saved batch.

**Where are output files stored?**  
For local files, subtitles are saved in the same directory as the source media. Videos fetched from URLs are stored under the `media` folder inside SubForge's data directory and can be opened directly via *Inspect*.

---

## AI Agent & CLI Integration (`subforge-cli`)

Every desktop installation includes the standalone `subforge-cli` executable, sharing the same downloaded models and configuration as the GUI. AI coding and desktop agents (Claude Code, Cursor, Codex, OpenClaw, etc.) can invoke `subforge-cli` directly or load the bundled skill definition at [skills/subforge-cli/SKILL.md](./skills/subforge-cli/SKILL.md).

Pass `--json` to route progress logs to `stderr` and emit clean JSON on `stdout`:

```bash
# Inspect hardware, installed models, and setup readiness
subforge-cli doctor --json

# Automatically provision recommended engines and models
subforge-cli setup --preset auto --json

# Subtitle a local video or online URL and return output file paths as JSON
subforge-cli run ./video.mp4 --target-lang zh-CN --ass --json
subforge-cli run "https://www.youtube.com/watch?v=xxxx" --ass --burn --json

# Batch-process a media directory
subforge-cli batch --media-root ./videos --mode missing --json
```

<details>
<summary>Running or building from source</summary>

Running from source requires Node.js `>= 22.0.0` (zero external npm runtime dependencies):

```bash
git clone https://github.com/hchenzi/subforge.git
cd subforge
./subforge-cli gui      # On Windows: subforge-cli.cmd gui
npm test
```

Build the standalone Tauri desktop installer and `subforge-cli` binary (requires Node.js 22 and Rust):

```bash
cd desktop
npm install
npm run build
```

</details>

---

## License

Source code is licensed under [MIT](./LICENSE). Inference engines and model weights are downloaded directly from their official upstream repositories on demand and remain governed by their respective licenses.

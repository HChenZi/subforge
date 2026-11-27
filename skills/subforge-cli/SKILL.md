---
name: subforge-cli
description: Generate accurate, context-aware bilingual video/audio subtitles (.srt, styled .ass, .vtt) or burned .mp4 locally via subforge-cli. Supports local media files, folders, and YouTube/Bilibili URLs with structured --json output.
---

# SubForge CLI (`subforge-cli`) Agent Skill

`subforge-cli` is a local-first, offline AI video subtitle tool. Every desktop installation of SubForge ships with the standalone `subforge-cli` executable (sharing the same downloaded models and engines as the GUI), and source checkouts expose `./subforge-cli` (`subforge-cli.cmd` on Windows).

Always pass `--json` when invoking `subforge-cli` from an automated agent: progress logs are routed to `stderr`, and `stdout` emits a single parseable JSON object (`{ "ok": true, ... }` or `{ "ok": false, "error": "..." }`).

## Locating `subforge-cli`

Check in order:
1. `subforge-cli` in `PATH`
2. Windows default install: `%LOCALAPPDATA%\Programs\SubForge\subforge-cli.exe` or `C:\Program Files\SubForge\subforge-cli.exe`
3. macOS default install: `/Applications/SubForge.app/Contents/MacOS/subforge-cli`
4. Source checkout: `./subforge-cli` (or `node ./src/cli.js`)

## Agent Workflow

### 1. Inspect Hardware & Readiness
```bash
subforge-cli doctor --json
```
Check `setupPlan.ready`. If `false`, provision the recommended engines and models automatically:
```bash
# Add --mirror in Mainland China for hf-mirror.com acceleration
subforge-cli setup --preset auto --json
```

### 2. Generate Subtitles for a File, Folder, or Online URL
```bash
# Local video -> bilingual .srt + styled two-layer .ass
subforge-cli run "./lecture.mp4" --source-lang auto --target-lang zh-CN --ass --json

# Online YouTube / Bilibili URL -> download + subtitle + hard-sub burned .mp4
subforge-cli run "https://www.youtube.com/watch?v=xxxx" --target-lang zh-CN --ass --burn --json
```

**Supported language codes (`--source-lang` / `--target-lang`):**
`en`, `zh-CN`, `zh-TW`, `ja`, `ko`, `es`, `fr`, `de`, `pt`, `ru` (`--source-lang` also accepts `auto`).

**JSON Output Schema (`run --json`):**
```json
{
  "ok": true,
  "skipped": false,
  "episode": "lecture",
  "sourceLang": "en",
  "targetLang": "zh-CN",
  "cues": 184,
  "counts": { "valid": 182, "suspect": 2, "rejected": 0 },
  "burnedVideo": null,
  "outputFiles": {
    "targetSrtPath": "/abs/path/lecture.zh.srt",
    "bilingualSrtPath": "/abs/path/lecture.zh-en.srt",
    "bilingualAssPath": "/abs/path/lecture.zh-en.ass",
    "qcPath": "/abs/path/lecture.qc.json"
  }
}
```

### 3. Batch Process a Directory or Burn Existing Subtitles
```bash
# Batch-translate all pending episodes in a folder
subforge-cli batch --media-root "./courses" --mode missing --json

# Burn an existing .ass or .srt into an .mp4
subforge-cli burn "./lecture.mp4" --sub "./lecture.zh-en.ass" --json
```

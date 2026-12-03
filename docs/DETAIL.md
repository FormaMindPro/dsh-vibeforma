![Microphone button in the chat composer with the finished transcription above it](preview.svg)

## What this plugin adds

A microphone button in the DeepSeek Harness chat composer, between the model
selector and "Send": record, press "Stop", and the recognised text lands in the
draft. The same package brings three agent tools for local audio and video
files — `vibeforma_capabilities`, `vibeforma_transcribe_file`,
`vibeforma_job_status` — two more that write files straight to disk —
`vibeforma_transcribe_folder` for a whole folder at once and
`vibeforma_write_subtitles` for a `.srt`/`.vtt` beside the video — and a setup
master that installs the app on a machine that has none yet.

Everything runs on this machine: audio, transcripts and the API token never
leave it. Windows only — the package declares `"os": ["win32"]`.

## About VibeForma

VibeForma is a free, open-source (MIT) local dictation app for Windows: press
`Ctrl+Alt+Space`, speak, and the recognised text appears where the cursor
stands — in the editor, the browser, a chat window or an IDE. It recognises
speech on your machine with Whisper or GigaAM, transcribes audio and video files,
and exposes the local HTTP API this plugin talks to.

- [What is VibeForma](https://vibeforma.pro/introduction/) · [Quick start](https://vibeforma.pro/quickstart/) · [Installation](https://vibeforma.pro/installation/)
- Source and releases: [github.com/FormaMindPro/vibeforma](https://github.com/FormaMindPro/vibeforma)
- Install in one line (PowerShell):
  `irm https://raw.githubusercontent.com/FormaMindPro/vibeforma/main/install.ps1 | iex`
- Local API for agents: [vibeforma.pro/local-api](https://vibeforma.pro/local-api/)

# Changelog

## 1.1.1

- The chat microphone now keeps recording when the window loses focus: it stops
  only on Stop, at the configured limit, or when the page or the session closes.
  The stock DSH recorder cancels on window blur; this bundle ships the same
  toolbar with that cancel removed as a client module (`./client`), so the
  button, the levels and the Stop behaviour stay exactly as before.
- The chat recording limit follows the app setting "Max recording, s"
  (`max_record_s`): the Host reads `config.json` every couple of seconds, writes
  the value into the live speech limits and wakes the readiness stream, so the
  stock toolbar takes the new limit without a page reload and a changed slider
  applies to the next recording. The value is also served on `/vibeforma/limits`
  for diagnostics. Without a running app the previous 120 s stay.
- The Host accepted at most 120 s and 4 MiB before; the bundle writes the app
  value into that live limit, so the whole 30-600 s slider range fits, and the
  stock 120 s / 4 MiB stay as the fallback when the app cannot be read.

## 1.1.0

- New agent tool `vibeforma_transcribe_folder`: every audio and video file of one
  folder (subfolders optional) is transcribed in one call and each result is
  written beside its source — `.txt` by default, or `.srt`, `.vtt`, `.json`. A
  finished result is kept unless `overwrite` is set, and one call takes up to 100
  files and names the rest.
- New agent tool `vibeforma_write_subtitles`: one file, subtitles saved beside it
  (or at an explicit `output` path), the saved path and the cue count in the
  answer — so a video gets its `.srt` without leaving the chat.
- Both tools run through the same local API and the same active dictation engine
  as the microphone, and registration is guarded: a host without a tool registry
  keeps the speech provider working, and two rows of the same package never
  register a name twice.

## 1.0.4

- The plugin page now says what VibeForma itself is and links the app: the site
  (`vibeforma.pro`) with introduction, quick start and installation, the sources
  on GitHub, the one-line installer and the local API page. The detail documents
  carry a short "About VibeForma" section in both languages, the READMEs carry it
  too.
- `homepage` points at `https://vibeforma.pro/` in the manifest and in the market
  index entry, so the app site is reachable from the card.

## 1.0.3

- Localized the bundle the DSH way: English is the base, Russian is a translation.
  `README.md` is now English and the Russian text lives in `README.ru.md`.
- Shorter `meta.description` in both locales, so the plugin card reads as a
  capability instead of a wall of text.
- Added `meta.detail` with `docs/DETAIL.md` (English) and `docs/DETAIL.ru.md`
  (Russian) and one text-free feature image, so the plugin page renders the same
  in English and Russian instead of falling back to a single-language README.

## 1.0.2

- Live instance discovery: reads both canonical `location.json` and `location.*.json`
  sidecars, verifies live `pid`, non-empty `http_token` in the named `config.json`,
  and `/health` within 700 ms; prefers canonical when both are live and reports when a
  different live instance is used.
- MCP launcher (`vibeforma-mcp` in `cordis.patch.yml`) checks `pid` liveness and `/health`
  across `location.json` and `location.*.json` before choosing `install_dir`.

## 1.0.1

- A refused token is diagnosed instead of pasted: an HTTP 401 no longer prints the app's
  HTML error page. The connection names the real cause - the app's `config.json` is
  missing, has no `http_token`, or the token was rejected - and names the next action.
- The plugin re-reads `location.json` and retries once when the app refuses the token,
  because VibeForma regenerates its token on restart.
- The setup master waits for the published token until its deadline instead of failing on
  the first 401, so an app that is still starting is no longer reported as broken.
- `location.json` that names a folder whose `config.json` is gone is reported as such, with
  the folder it names, instead of an unreachable address.

## 1.0.0

- First public release: one VibeForma speech-to-text connection, the stock voice-input
  microphone button, optional MCP tools for local audio and video files, and the setup master.
- Visual setup master: the prepare button downloads the latest GitHub release, verifies
  SHA256SUMS, unpacks it and opens the VibeForma installer window, where the person chooses
  the folder, models and microphone. No model, target or device flags are passed.
- After the installer exits the plugin picks the app up from `location.json`; a fresh install
  that left the local API off gets `http_api` switched on in the app's own config, a restart,
  and an automatic token pickup - no manual port or key.
- Portable defaults: empty `endpoint` and `token`, `language: auto`, a Windows-only bundle
  declaration, and an MCP launcher that reads the app's `location.json`, so a VibeForma
  installed in any folder is found without editing the patch.

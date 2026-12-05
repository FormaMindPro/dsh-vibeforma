/**
 * VibeForma as a DSH speech-recognition provider: one connection and its setup.
 *
 * The browser records 16 kHz mono PCM16 WAV; this Host plugin posts it to the
 * VibeForma app and returns the text. Audio never leaves the machine.
 *
 * One recording always runs on the app's active dictation engine and its
 * default model: neither this connection nor the request selects either. The
 * active pair is read from GET /capabilities and shown in the connection name;
 * an unavailable engine is named with its reason, never replaced.
 *
 * While the app does not answer, the provider declares preparation state
 * `unprepared`; the stock voice UI then leads the person into this plugin's
 * setup master. The master downloads the latest GitHub release, verifies its
 * SHA256SUMS, unpacks it and opens the VibeForma installer's own window, where
 * the person chooses the folder, the models and the microphone; no model,
 * target or device flag is passed. After the installer exits, the master picks
 * the app up from location.json, switches the local API on when a fresh
 * install left it off, restarts the app and connects with the token from the
 * app's own config. An installed app is made `ready` with no download at all.
 *
 * The address comes from one place, in this order: the row's `endpoint`
 * config, the VIBEFORMA_URL environment variable, `url=` in endpoint.txt
 * beside this file, and finally the address the app on this machine publishes
 * in location.json. An empty address still probes the wizard default
 * 127.0.0.1:8787. A token is needed only when the address is not that local
 * app: it comes from the row's `token`, VIBEFORMA_TOKEN, or `token=` in
 * endpoint.txt.
 *
 * No setup choices live in the row: only `endpoint` and `token` stay; the
 * installer window owns the folder, model and microphone choice.
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const TOKEN_HEADER = 'X-VibeForma-Token'
const POLL_INTERVAL_MS = 400
const JOB_TIMEOUT_MS = 10 * 60 * 1000
const REFRESH_INTERVAL_MS = 20 * 1000
const ENDPOINT_FILE = join(dirname(fileURLToPath(import.meta.url)), 'endpoint.txt')
const PROVIDER_ID = 'vibeforma'
const PROVIDER_NAME = 'VibeForma'
const ENGINE_LABELS = { whisper: 'Whisper', gigaam: 'GigaAM' }

const RELEASE_API = 'https://api.github.com/repos/FormaMindPro/vibeforma/releases/latest'
const SUMS_NAME = 'SHA256SUMS'
const DEFAULT_ADDRESS = 'http://127.0.0.1:8787'
const ZIP_PATTERN = /^VibeForma-(.+)\.zip$/i
const STEP_KINDS = ['check', 'model', 'verify', 'load']
const DOWNLOAD_HEADERS = { 'User-Agent': 'VibeForma-DSH', Accept: 'application/vnd.github+json' }
const ZIP_SCRIPT = 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])'
const INSTALL_LOG_REFERENCE = '%LOCALAPPDATA%\\VibeForma\\logs\\install.log'
const LOCATION_WAIT_S = 15
const API_WAIT_S = 60
const LOCATION_FRESH_S = 10 * 60
const HEALTH_TIMEOUT_MS = 700
const OTHER_INSTANCE_PREFIX = '\u043e\u0431\u043d\u0430\u0440\u0443\u0436\u0435\u043d '
  + '\u0434\u0440\u0443\u0433\u043e\u0439 \u044d\u043a\u0437\u0435\u043c\u043f\u043b\u044f\u0440 '
  + 'VibeForma \u0438\u0437 '
const OTHER_INSTANCE_SUFFIX = '; \u0438\u0441\u043f\u043e\u043b\u044c\u0437\u0443\u0435\u0442\u0441\u044f '
const LAUNCH_CMD = 'setup-launch.cmd'
const LAUNCH_PS1 = 'setup-launch.ps1'
const CODE_LINE = /^CODE:(-?\d+)$/
const DEFAULT_RECORD_SECONDS = 120
const RECORD_LIMIT_KEY = 'max_record_s'
const RECORD_LIMIT_ROUTE = '/vibeforma/limits'
const RECORD_LIMIT_CACHE_MS = 1000
const RECORD_LIMIT_SYNC_MS = 2000
const RECORD_SECONDS_CEILING = 6 * 60 * 60
const AUDIO_BYTES_PER_SECOND = 32000
const AUDIO_BYTES_FLOOR = 4 * 1024 * 1024

/** Hints before the active engine answers; includes the profile language. */
const KNOWN_LANGUAGES = [
  'auto', 'ru', 'uk', 'en', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'pl', 'cs',
  'sv', 'da', 'fi', 'no', 'el', 'tr', 'he', 'ar', 'fa', 'hi', 'th', 'vi', 'zh',
  'ja', 'ko',
]

const ENDED_STATES = new Set(['error', 'cancelled', 'skipped'])

export const name = 'vibeforma-speech'
export const inject = ['speechToText']

/** A refused service state, kept apart from a broken answer. */
class ServiceError extends Error {
  constructor(message, kind) {
    super(message)
    this.kind = kind
  }
}

/** A named setup refusal; `download` carries the safe download diagnostics. */
class SetupError extends Error {
  constructor(message, download) {
    super(message)
    this.download = download
  }
}

/** `url=` and `token=` lines, or one bare address, from endpoint.txt. */
async function readEndpointFile() {
  let text = ''
  try {
    text = await readFile(ENDPOINT_FILE, 'utf8')
  } catch {
    return {}
  }
  const answer = {}
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim()
    if (!value || value.startsWith('#')) continue
    const match = /^(url|token)\s*=\s*(.+)$/i.exec(value)
    if (match) {
      answer[match[1].toLowerCase()] = match[2].trim()
      continue
    }
    if (/^https?:\/\//i.test(value) && !answer.url) answer.url = value
  }
  return answer
}

/** A bare IP:port gets http://; a published /v1 base loses that suffix. */
function normaliseUrl(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  const withScheme = /^https?:\/\//i.test(text) ? text : `http://${text}`
  return withScheme.replace(/\/+$/, '').replace(/\/v1$/i, '')
}

/** Whether an address names this machine rather than a remote app. */
function isLocalBase(value) {
  try {
    const host = new URL(normaliseUrl(value)).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

/** Whether a published process id still names a live process. */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

/** Whether the instance at this address answers /health within a short timeout. */
async function healthResponds(base, fetchImpl) {
  if (!base) return false
  const doFetch = fetchImpl || ((url, init) => globalThis.fetch(url, init))
  const timeout = typeof AbortSignal !== 'undefined'
    && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(HEALTH_TIMEOUT_MS)
    : undefined
  let timer
  let signal = timeout
  if (!signal) {
    const controller = new AbortController()
    timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS)
    signal = controller.signal
  }
  try {
    const response = await doFetch(`${base}/health`, { signal })
    return Boolean(response && response.status === 200)
  } catch {
    return false
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** One published location file, with its token read from the named config. */
async function describeLocation(path, location) {
  if (!location || typeof location !== 'object') return undefined
  const pid = Number(location.pid)
  const updated = Number(location.updated)
  const details = {
    path,
    config: String(location.config || ''),
    launcher: String(location.launcher || ''),
    python: String(location.python || ''),
    entry: String(location.entry || ''),
    install_dir: String(location.install_dir || ''),
    pid: Number.isInteger(pid) && pid > 0 ? pid : undefined,
    updated: Number.isFinite(updated) ? updated : undefined,
  }
  const off = location.api !== 'on'
  const api = String(location.api || 'off')
  const port = Number(location.port)
  const address = Number.isInteger(port) && port > 0
    ? `http://127.0.0.1:${port}`
    : normaliseUrl(location.base_url) || DEFAULT_ADDRESS
  let token = ''
  let tokenProblem
  if (!details.config) {
    tokenProblem = 'config-missing'
  } else {
    try {
      const config = JSON.parse(await readFile(details.config, 'utf8'))
      token = String((config && config.http_token) || '')
      if (!token) tokenProblem = 'token-empty'
    } catch (error) {
      tokenProblem = error && error.code === 'ENOENT' ? 'config-missing' : 'config-unreadable'
    }
  }
  return { off, api, ...details, base: address, token, tokenProblem }
}

/** The canonical location.json plus any location.<pid>.json sidecar files. */
async function readLocationCandidates(directory) {
  const canonical = join(directory, 'location.json')
  let names = []
  try {
    names = await readdir(directory)
  } catch {
    names = []
  }
  const sidecars = names
    .filter(name => /^location\..+\.json$/i.test(name))
    .sort()
    .map(name => join(directory, name))
  const candidates = []
  for (const path of [canonical, ...sidecars]) {
    let location
    try {
      location = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      continue
    }
    if (location && typeof location === 'object') {
      candidates.push({ path, canonical: path === canonical, location })
    }
  }
  return candidates
}

/**
 * What the app on this machine publishes: address, token, api switch, and the
 * launcher, config, pid and install folder a fresh install needs.
 *
 * Every instance publishes its own location.<pid>.json sidecar; the canonical
 * location.json is the preferred one. A candidate is live only when its pid is
 * alive, its config holds a non-empty token and /health answers 200. The first
 * live candidate wins, the canonical one first. When no candidate is live the
 * canonical file (or the first one) is returned unchanged, so an old plugin
 * and a freshly installed app still see the same fields as before.
 */
export async function readLocation(env = process.env, fetchImpl) {
  const base = env.LOCALAPPDATA || env.APPDATA || ''
  if (!base) return undefined
  const directory = join(base, 'VibeForma')
  const published = await readLocationCandidates(directory)
  if (!published.length) return undefined
  const described = []
  for (const candidate of published) {
    const details = await describeLocation(candidate.path, candidate.location)
    if (details) described.push({ ...details, canonical: candidate.canonical })
  }
  if (!described.length) return undefined
  const live = []
  for (const item of described) {
    if (item.off) continue
    if (!item.pid || !pidAlive(item.pid)) continue
    if (item.tokenProblem) continue
    if (!(await healthResponds(item.base, fetchImpl))) continue
    live.push(item)
  }
  const canonical = described.find(item => item.canonical)
  let chosen = live.find(item => item.canonical) || live[0]
  if (!chosen) chosen = canonical || described[0]
  const result = { ...chosen }
  delete result.canonical
  if (live.length && canonical && canonical !== chosen
    && canonical.install_dir && canonical.install_dir !== chosen.install_dir) {
    result.note = OTHER_INSTANCE_PREFIX + canonical.install_dir
      + OTHER_INSTANCE_SUFFIX + chosen.install_dir
  }
  return result
}

/** Why the app's token is not usable, in the words the person can act on. */
export function tokenProblemText(location) {
  const where = location && location.config ? location.config : 'its config.json'
  switch (location && location.tokenProblem) {
    case 'config-missing':
      return `the app config ${where} is missing (location.json names `
        + `${(location && location.install_dir) || 'another folder'})`
    case 'config-unreadable':
      return `the app config ${where} cannot be read`
    case 'token-empty':
      return `the app config ${where} has no http_token`
    default:
      return 'no app config was found'
  }
}

/**
 * Seconds the app allows for one recording. The key is `max_record_s` in the
 * app's config.json; a missing or unusable value keeps the stock 120 s and an
 * absurd value is clamped to the app's own ceiling.
 */
export function recordingLimitFromConfig(config) {
  if (!config || typeof config !== 'object') return DEFAULT_RECORD_SECONDS
  const seconds = Number(config[RECORD_LIMIT_KEY])
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_RECORD_SECONDS
  return Math.min(RECORD_SECONDS_CEILING, Math.max(1, Math.round(seconds)))
}

/**
 * The `api-speech-to-text` limits one app recording needs: the duration is the
 * app value itself, the byte cap covers the 16 kHz mono PCM16 WAV plus a margin.
 */
export function recordLimitsFor(seconds) {
  const duration = Math.max(1, Math.round(Number(seconds) || 0))
  return {
    maxDurationSeconds: duration,
    maxAudioBytes: Math.max(AUDIO_BYTES_FLOOR, duration * AUDIO_BYTES_PER_SECOND + 4096),
  }
}

/**
 * Write one app limit into the live `api-speech-to-text` controller, which is
 * what the stock toolbar reads with every `catalog()` call. The controller's
 * `config` is a TypeScript-private field, so it is reachable at runtime.
 */
export function applyRecordLimit(ctx, seconds) {
  let controller
  try {
    controller = ctx && typeof ctx.get === 'function' ? ctx.get('speechController') : undefined
  } catch {
    controller = undefined
  }
  const live = controller && controller.config
  if (!live || typeof live !== 'object') return false
  const next = recordLimitsFor(seconds)
  try {
    live.maxDurationSeconds = next.maxDurationSeconds
    live.maxAudioBytes = next.maxAudioBytes
  } catch {
    return false
  }
  return true
}

async function loadService(config) {
  const file = await readEndpointFile()
  const endpoint = normaliseUrl(
    (config && config.endpoint) || process.env.VIBEFORMA_URL || file.url)
  const location = await readLocation()
  if (endpoint) {
    const fromLocation = location && !location.off && location.base === endpoint
    const token = String((config && config.token) || process.env.VIBEFORMA_TOKEN
      || file.token || (fromLocation ? location.token : '') || '')
    if (!token) {
      throw new ServiceError(`VibeForma: no token for ${endpoint}; `
        + 'set "token" in this connection\'s settings or VIBEFORMA_TOKEN', 'token')
    }
    return { base: endpoint, token }
  }
  if (location === undefined) {
    throw new ServiceError('VibeForma is not installed here: '
      + '%LOCALAPPDATA%\\VibeForma\\location.json is missing. Install '
      + 'VibeForma, or write url=... into endpoint.txt', 'missing')
  }
  if (location.off) {
    const why = location.api === 'error'
      ? 'the local API failed to start'
      : 'the local API is off'
    throw new ServiceError(`VibeForma: ${why}; enable "Allow the local API `
      + 'for forms" in Settings', 'api')
  }
  if (!location.base) {
    throw new ServiceError('VibeForma: location.json names no address; '
      + 'restart VibeForma with the local API on', 'address')
  }
  if (!location.token) {
    throw new ServiceError(`VibeForma: ${tokenProblemText(location)}; restart `
      + 'VibeForma so it publishes a fresh location.json, or set "token" in '
      + 'this connection\'s settings', 'token')
  }
  return { base: location.base, token: location.token }
}

/** One request to the configured address; the body is JSON when it parses. */
async function call(service, path, init, signal, fetchImpl) {
  const doFetch = fetchImpl || ((url, options) => globalThis.fetch(url, options))
  const headers = { ...(init && init.headers), [TOKEN_HEADER]: service.token }
  let response
  try {
    response = await doFetch(service.base + path, { ...init, headers, signal })
  } catch (error) {
    if ((signal && signal.aborted) || (error && error.name === 'AbortError')) {
      throw error
    }
    const detail = error && error.message ? error.message : String(error)
    throw new Error(`${PROVIDER_NAME} is not reachable at ${service.base} - `
      + `is it running? (${detail})`)
  }
  const text = await response.text()
  let json
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: response.status, ok: response.ok, text, json }
}

/** One named refusal from the app, active pair included, never a substitute. */
function namedRefusal(payload) {
  const details = [String(payload.code || ''), String(payload.reason || '')]
    .filter(Boolean)
  const code = details.length ? ` (${details.join('/')})` : ''
  const error = String(payload.error || payload.message || 'no reason given')
  const activeEngine = String(payload.active_engine || '')
  const activeModel = String(payload.active_model || '')
  const pair = activeEngine
    ? `; active engine: ${activeEngine}, model: ${activeModel || 'none'}`
    : ''
  return `${PROVIDER_NAME} refused${code}: ${error}${pair}`
}

/**
 * One short sentence from a response body: an HTML error page names its own
 * message, and raw markup never reaches the person.
 */
export function summarizeBody(text) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  if (/^<(!doctype|html)/i.test(raw) || /<\/html>/i.test(raw)) {
    const message = /<p>\s*Message:\s*([^<]*)/i.exec(raw)
    if (message && message[1].trim()) return message[1].trim().replace(/\s+/g, ' ').slice(0, 160)
    const title = /<title>([^<]*)<\/title>/i.exec(raw)
    if (title && title[1].trim()) return title[1].trim().replace(/\s+/g, ' ').slice(0, 160)
    return 'an HTML error page'
  }
  return raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
}

/**
 * Why the app refused, in words that name the next action. `context` carries
 * the address, the token that was sent and the app's own token problem.
 */
export function refusalText(result, context = {}) {
  if (result.json && typeof result.json === 'object' && result.json.ok === false) {
    return namedRefusal(result.json)
  }
  if (result.status === 401 || result.status === 403) {
    if (!context.token) {
      return `${PROVIDER_NAME} needs its API token: ${context.problem
        || 'no app config was found'}. Restart VibeForma so it publishes a `
        + 'fresh location.json, or set "token" in this connection\'s settings'
    }
    return `${PROVIDER_NAME} rejected the API token${context.where
      ? ` at ${context.where}` : ''}. Restart VibeForma so it publishes a fresh `
      + 'one, or set "token" in this connection\'s settings'
  }
  const detail = summarizeBody(result.text)
  return `${PROVIDER_NAME} answered ${result.status}${detail ? `: ${detail}` : ''}`
}

/** The active pair and the active engine's own languages from /capabilities. */
function factsFrom(payload) {
  const engines = Array.isArray(payload.engines) ? payload.engines : []
  const engine = String(payload.active_engine || '').trim().toLowerCase()
  const entry = engines.find(
    item => String((item && item.id) || '').trim().toLowerCase() === engine)
  const model = String(payload.active_model || (entry && entry.default_model) || '')
  const label = String((entry && entry.label) || ENGINE_LABELS[engine] || engine)
  const languages = Array.isArray(entry && entry.languages)
    ? entry.languages.map(String).filter(Boolean)
    : []
  return { engine, model, label, languages }
}

function connectionName(facts) {
  if (!facts.engine) return PROVIDER_NAME
  const label = facts.label || facts.engine
  return facts.model
    ? `${PROVIDER_NAME} \u2014 ${label}: ${facts.model}`
    : `${PROVIDER_NAME} \u2014 ${label}`
}

/** Duration of a canonical WAV from its data chunk, for the audio-seconds report. */
function wavDurationSeconds(audio) {
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength)
  if (audio.byteLength < 44 || view.getUint32(0, false) !== 0x52494646) return 0
  const byteRate = view.getUint32(28, true)
  if (!byteRate) return 0
  let offset = 12
  while (offset + 8 <= audio.byteLength) {
    const id = view.getUint32(offset, false)
    const size = view.getUint32(offset + 4, true)
    if (id === 0x64617461) return Math.min(size, audio.byteLength - offset - 8) / byteRate
    offset += 8 + size + (size % 2)
  }
  return (audio.byteLength - 44) / byteRate
}

function sleep(ms, signal) {
  if (signal && typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(signal.reason)
      }, { once: true })
    }
  })
}

function sleepMs(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

/** 'auto' means "the app's configured language", which the job API spells as ''. */
function languageHint(language) {
  return !language || language === 'auto' ? '' : String(language)
}

/** One complete recording through the one /jobs API of the active engine. */
async function transcribe(input, signal, config) {
  const service = await loadService(config)
  const directory = await mkdtemp(join(tmpdir(), 'dsh-vibeforma-'))
  const file = join(directory, 'input.wav')
  const started = Date.now()
  try {
    await writeFile(file, input.audio)
    const created = await call(service, '/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: file, language: languageHint(input.language), formats: [] }),
    }, signal)
    if (!created.ok) throw new Error(refusalText(created))
    const id = String((created.json && created.json.job_id) || '')
    if (!id) throw new Error('VibeForma did not return a job id')
    const statusPath = `/jobs/${encodeURIComponent(id)}`
    const deadline = Date.now() + JOB_TIMEOUT_MS
    for (;;) {
      const status = await call(service, statusPath, undefined, signal)
      if (!status.ok) throw new Error(refusalText(status))
      const state = String((status.json && status.json.state) || '')
      if (state === 'done') break
      if (ENDED_STATES.has(state)) {
        const reason = String((status.json
          && (status.json.reason || status.json.error)) || '')
        throw new Error(`VibeForma job ${id} ended as ${state}`
          + `${reason ? `: ${reason}` : ''}`)
      }
      if (Date.now() > deadline) throw new Error(`VibeForma job ${id} did not finish in time`)
      await sleep(POLL_INTERVAL_MS, signal)
    }
    const answer = await call(service, `${statusPath}/result?format=txt`, undefined, signal)
    if (!answer.ok) throw new Error(refusalText(answer))
    return {
      text: answer.text.trim(),
      audioSeconds: wavDurationSeconds(input.audio),
      inferenceSeconds: (Date.now() - started) / 1000,
    }
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * The media the app accepts, mirrored from its own `SUPPORTED_MEDIA`, so a
 * folder scan never puts a file the engine cannot read into the queue.
 */
const MEDIA_EXTENSIONS = [
  '.mp4', '.mkv', '.mov', '.webm',
  '.mp3', '.wav', '.m4a', '.m4b', '.ogg', '.flac',
]
const RESULT_FORMATS = ['txt', 'srt', 'vtt', 'json']
const FOLDER_MAX_FILES = 100

function isMediaFile(name) {
  return MEDIA_EXTENSIONS.includes(extname(String(name)).toLowerCase())
}

/** Media files of one folder, or of its subfolders, in name order. */
async function collectMedia(folder, recursive) {
  const found = []
  async function walk(directory, depth) {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (recursive && depth < 5) await walk(full, depth + 1)
      } else if (entry.isFile() && isMediaFile(entry.name)) {
        found.push(full)
      }
    }
  }
  await walk(folder, 0)
  found.sort((left, right) => left.localeCompare(right))
  return found
}

/** One media file through /jobs; resolves to the job id once the app is done. */
async function submitMedia(service, mediaPath, language, formats, signal) {
  const created = await call(service, '/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: mediaPath, language: languageHint(language), formats }),
  }, signal)
  if (!created.ok) throw new Error(refusalText(created))
  const id = String((created.json && created.json.job_id) || '')
  if (!id) throw new Error(`${PROVIDER_NAME} did not return a job id`)
  const statusPath = `/jobs/${encodeURIComponent(id)}`
  const deadline = Date.now() + JOB_TIMEOUT_MS
  for (;;) {
    const status = await call(service, statusPath, undefined, signal)
    if (!status.ok) throw new Error(refusalText(status))
    const state = String((status.json && status.json.state) || '')
    if (state === 'done') return id
    if (ENDED_STATES.has(state)) {
      const reason = String((status.json
        && (status.json.reason || status.json.error)) || '')
      throw new Error(`job ${id} ended as ${state}${reason ? `: ${reason}` : ''}`)
    }
    if (Date.now() > deadline) throw new Error(`job ${id} did not finish in time`)
    await sleep(POLL_INTERVAL_MS, signal)
  }
}

/** One finished job in one format, exactly as the app renders it. */
async function jobResult(service, id, format, signal) {
  const answer = await call(
    service, `/jobs/${encodeURIComponent(id)}/result?format=${format}`, undefined, signal)
  if (!answer.ok) throw new Error(refusalText(answer))
  return answer.text
}

/** Cue markers in SRT and VTT output; zero for txt and json. */
export function cueCount(text) {
  return (String(text).match(/-->/g) || []).length
}

/** Where a result file goes: beside the source, same stem, one extension. */
export function resultPathFor(mediaPath, format) {
  return join(dirname(mediaPath), `${basename(mediaPath, extname(mediaPath))}.${format}`)
}

function mediaLabel(mediaPath, root) {
  return root ? relative(root, mediaPath) || basename(mediaPath) : basename(mediaPath)
}

function resultFormat(value) {
  const format = String(value || '').trim().toLowerCase()
  return RESULT_FORMATS.includes(format) ? format : 'txt'
}

/** The app needs one line break at the end of a saved file, never none. */
function withFinalNewline(text) {
  const body = String(text || '')
  return body.endsWith('\n') ? body : `${body}\n`
}

async function readableFile(path) {
  const info = await stat(path).catch(() => undefined)
  return info && info.isFile() ? info : undefined
}

/**
 * Every media file of one folder: transcribe, write the result beside the
 * source and answer one line per file. A result file that already exists is
 * kept unless `overwrite` is set, so a second run costs nothing.
 */
export async function transcribeFolder(args, config, signal) {
  const folder = resolve(String((args && args.folder) || '.').trim() || '.')
  const info = await stat(folder).catch(() => undefined)
  if (!info || !info.isDirectory()) {
    return `${PROVIDER_NAME} cannot read the folder ${folder}`
  }
  const files = await collectMedia(folder, Boolean(args && args.recursive))
  if (!files.length) {
    return `No audio or video files in ${folder} (${MEDIA_EXTENSIONS.join(', ')})`
  }
  const format = resultFormat(args && args.format)
  const service = await loadService(config)
  const started = Date.now()
  const lines = []
  let done = 0
  let failed = 0
  for (const mediaPath of files.slice(0, FOLDER_MAX_FILES)) {
    const label = mediaLabel(mediaPath, folder)
    const target = resultPathFor(mediaPath, format)
    if (existsSync(target) && !(args && args.overwrite)) {
      lines.push(`skipped  ${label}  (${basename(target)} already exists)`)
      continue
    }
    const before = Date.now()
    try {
      const id = await submitMedia(
        service, mediaPath, args && args.language, [format], signal)
      const text = await jobResult(service, id, format, signal)
      await writeFile(target, withFinalNewline(text), 'utf8')
      const seconds = ((Date.now() - before) / 1000).toFixed(1)
      const cues = format === 'srt' || format === 'vtt' ? `, ${cueCount(text)} cues` : ''
      lines.push(`ok       ${label} -> ${basename(target)}  (${seconds} s${cues})`)
      done += 1
    } catch (error) {
      failed += 1
      lines.push(`failed   ${label}: ${error && error.message ? error.message : String(error)}`)
    }
  }
  const shown = lines.slice(0, 40)
  if (lines.length > 40) shown.push(`... ${lines.length - 40} more line(s)`)
  const rest = files.length - FOLDER_MAX_FILES
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const summary = `Transcribed ${done} of ${files.length} file(s) from ${folder} `
    + `in ${seconds} s${failed ? `; ${failed} failed` : ''}`
    + `${rest > 0 ? `; ${rest} not attempted (limit ${FOLDER_MAX_FILES})` : ''}`
  return [summary, ...shown].join('\n')
}

/**
 * One media file: transcribe it and save the subtitles beside it, or to the
 * given path. The saved path is named, so the person can open the file.
 */
export async function writeSubtitles(args, config, signal) {
  const mediaPath = resolve(String((args && args.path) || '').trim())
  if (!mediaPath) return `${PROVIDER_NAME} needs the path of an audio or video file`
  const info = await readableFile(mediaPath)
  if (!info) return `${PROVIDER_NAME} cannot read ${mediaPath}`
  if (!isMediaFile(mediaPath)) {
    return `${PROVIDER_NAME} does not accept ${extname(mediaPath) || 'this file type'}`
      + `; supported: ${MEDIA_EXTENSIONS.join(', ')}`
  }
  const requested = String((args && args.format) || 'srt').trim().toLowerCase()
  const format = RESULT_FORMATS.includes(requested) ? requested : 'srt'
  const target = args && args.output
    ? resolve(String(args.output))
    : resultPathFor(mediaPath, format)
  if (existsSync(target) && !(args && args.overwrite)) {
    return `${target} already exists; pass overwrite to replace it`
  }
  const service = await loadService(config)
  const id = await submitMedia(service, mediaPath, args && args.language, [format], signal)
  const text = await jobResult(service, id, format, signal)
  await writeFile(target, withFinalNewline(text), 'utf8')
  const cues = cueCount(text)
  return `Saved ${target}${cues ? ` (${cues} cues)` : ''}`
}

function toolFailure(error) {
  const detail = error && error.message ? error.message : String(error)
  return `${PROVIDER_NAME} failed: ${detail}`
}

/** The two agent tools: batch transcription of a folder, subtitles beside a file. */
export function toolDefinitions(config) {
  return [
    {
      name: 'vibeforma_transcribe_folder',
      description: 'Transcribe every audio and video file in a folder with the '
        + 'VibeForma app on this machine and write one result file beside each '
        + 'source (same name, new extension). Returns one line per file. A '
        + 'result file that already exists is kept unless overwrite is set. '
        + 'Supported: mp4, mkv, mov, webm, mp3, wav, m4a, m4b, ogg, flac.',
      parameters: {
        type: 'object',
        properties: {
          folder: {
            type: 'string',
            description: 'Folder to scan: an absolute path, or a path relative '
              + 'to the working directory ("/" means the project root).',
          },
          format: {
            type: 'string',
            enum: RESULT_FORMATS,
            description: 'Result file format: txt (default), srt, vtt or json.',
          },
          language: {
            type: 'string',
            description: 'Spoken language hint such as "ru" or "en"; omit for '
              + 'the app\'s configured language.',
          },
          recursive: {
            type: 'boolean',
            description: 'Also scan subfolders, up to five levels deep.',
          },
          overwrite: {
            type: 'boolean',
            description: 'Rewrite result files that already exist; off by '
              + 'default, those files are skipped.',
          },
        },
        required: ['folder'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        try {
          return await transcribeFolder(args, config, exec && exec.signal)
        } catch (error) {
          return toolFailure(error)
        }
      },
    },
    {
      name: 'vibeforma_write_subtitles',
      description: 'Transcribe one audio or video file with the VibeForma app '
        + 'on this machine and save its subtitles as a .srt or .vtt file '
        + 'beside it (or at the given output path). Returns the saved path and '
        + 'the cue count. An existing target is kept unless overwrite is set.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Audio or video file to transcribe: an absolute path, '
              + 'or a path relative to the working directory.',
          },
          format: {
            type: 'string',
            enum: ['srt', 'vtt', 'txt', 'json'],
            description: 'Subtitle format: srt (default), vtt, txt or json.',
          },
          output: {
            type: 'string',
            description: 'Where to write the result; omit to put it beside the '
              + 'source with the same name.',
          },
          language: {
            type: 'string',
            description: 'Spoken language hint such as "ru" or "en"; omit for '
              + 'the app\'s configured language.',
          },
          overwrite: {
            type: 'boolean',
            description: 'Replace the target file when it already exists.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        try {
          return await writeSubtitles(args, config, exec && exec.signal)
        } catch (error) {
          return toolFailure(error)
        }
      },
    },
  ]
}

const REGISTERED_TOOLS = new Set()

/**
 * Registers the tools once the host's tool registry is present. The plugin may
 * be loaded by more than one row of its own patch; a name is registered once,
 * and a host without a tool registry leaves the speech provider untouched.
 */
export function registerTools(ctx, config) {
  try {
    if (!ctx || typeof ctx.inject !== 'function') return
    ctx.inject(['tools'], (scope) => {
      try {
        const tools = scope.tools
        if (!tools || typeof tools.register !== 'function') return
        scope.effect(() => {
          const disposers = []
          for (const definition of toolDefinitions(config)) {
            if (REGISTERED_TOOLS.has(definition.name)) continue
            try {
              const dispose = tools.register(definition)
              REGISTERED_TOOLS.add(definition.name)
              disposers.push(() => {
                REGISTERED_TOOLS.delete(definition.name)
                if (typeof dispose === 'function') dispose()
              })
            } catch {
              /* one unusable tool must not stop the others */
            }
          }
          return () => {
            for (const dispose of disposers) dispose()
          }
        })
      } catch {
        /* the speech provider works without agent tools */
      }
    })
  } catch {
    /* no tool registry in this host: the provider still works */
  }
}

/** ``hash  name`` lines from SHA256SUMS into a name -> lower-case hash map. */
export function parseSha256sums(text) {
  const sums = new Map()
  for (const raw of String(text || '').split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(raw.trim())
    if (match) sums.set(match[2], match[1].toLowerCase())
  }
  return sums
}

/** Streaming SHA-256 of one file. */
export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/** The zip and SHA256SUMS assets of the latest release, https only. */
export function pickRelease(payload) {
  const tag = String((payload && payload.tag_name) || '')
  const assets = Array.isArray(payload && payload.assets) ? payload.assets : []
  const zipEntry = assets.find(item => ZIP_PATTERN.test(String((item && item.name) || '')))
  const sumsEntry = assets.find(item => String((item && item.name) || '') === SUMS_NAME)
  const suffix = tag ? ` (${tag})` : ''
  if (!zipEntry) throw new SetupError(`The latest release has no VibeForma-<version>.zip asset${suffix}.`)
  if (!sumsEntry) throw new SetupError(`The latest release has no ${SUMS_NAME} asset${suffix}.`)
  const zipName = String(zipEntry.name)
  const zipUrl = String(zipEntry.browser_download_url || '')
  const sumsUrl = String(sumsEntry.browser_download_url || '')
  if (!/^https:\/\//i.test(zipUrl) || !/^https:\/\//i.test(sumsUrl)) {
    throw new SetupError('The release assets do not have https download URLs.')
  }
  const size = Number(zipEntry.size)
  return {
    version: tag.replace(/^v/i, ''),
    zip: { name: zipName, url: zipUrl, size: Number.isFinite(size) && size > 0 ? size : undefined },
    sums: { name: SUMS_NAME, url: sumsUrl },
  }
}

/** Download diagnostics shaped for the stock preparation card. */
function downloadFailure(resource, source, error, status) {
  const code = String((error && (error.code || (error.cause && error.cause.code))) || '')
  const text = `${code} ${error && error.message ? error.message : String(error || '')}`.toLowerCase()
  let reason = 'unknown'
  if (/enotfound|getaddrinfo|eai_again/.test(text)) reason = 'dns'
  else if (/cert|self.signed|ssl|tls/.test(text)) reason = 'certificate'
  else if (/timeout|etimedout|aborted|aborterror/.test(text)) reason = 'timeout'
  else if (/econn|network|fetch failed|offline|econnrefused|econnreset/.test(text)) reason = 'network'
  else if (/enospc|eacces|eperm|ebusy|storage|disk|space/.test(text)) reason = 'storage'
  else if (status !== undefined) reason = 'http'
  const failure = { resource, source, reason }
  if (code) failure.code = code
  if (status !== undefined) failure.status = status
  return failure
}

function integrityFailure(resource, source) {
  return { resource, source, reason: 'integrity' }
}

/** Fetch with a merged caller/timeout signal; every refusal is named. */
async function fetchOrFail(fetchImpl, url, init, signal, resource, timeoutMs = 30000) {
  const signals = signal ? [signal] : []
  if (typeof AbortSignal.timeout === 'function') signals.push(AbortSignal.timeout(timeoutMs))
  const merged = signals.length > 1 && typeof AbortSignal.any === 'function'
    ? AbortSignal.any(signals)
    : signals[0]
  let response
  try {
    response = await fetchImpl(url, { ...init, signal: merged })
  } catch (error) {
    if (signal && signal.aborted) throw error
    throw new SetupError(`${PROVIDER_NAME} download failed: `
      + `${error && error.message ? error.message : String(error)}`,
      downloadFailure(resource, url, error))
  }
  if (!response.ok) {
    throw new SetupError(`${PROVIDER_NAME} download failed: ${resource} answered `
      + `${response.status}`, downloadFailure(resource, url, undefined, response.status))
  }
  return response
}

/** The release metadata document of the latest GitHub release. */
async function fetchRelease(fetchImpl, signal) {
  const response = await fetchOrFail(fetchImpl, RELEASE_API,
    { headers: DOWNLOAD_HEADERS, redirect: 'follow' }, signal, 'VibeForma release')
  let payload
  try {
    payload = JSON.parse(await response.text())
  } catch {
    throw new SetupError('GitHub returned invalid JSON for the latest release.')
  }
  return pickRelease(payload)
}

/** One text asset (SHA256SUMS) fetched whole. */
async function fetchText(fetchImpl, url, signal, resource) {
  const response = await fetchOrFail(fetchImpl, url, { headers: DOWNLOAD_HEADERS },
    signal, resource)
  return await response.text()
}

/** One binary asset downloaded with byte progress; a partial file never stays. */
async function downloadTo(fetchImpl, url, file, options) {
  const response = await fetchOrFail(fetchImpl, url, { headers: DOWNLOAD_HEADERS },
    options.signal, options.resource, 30 * 60 * 1000)
  const header = response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-length')
    : null
  const total = Number(header) > 0 ? Number(header) : undefined
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    await writeFile(file, bytes)
    options.onProgress(bytes.length, total)
    return
  }
  let completed = 0
  const meter = new Transform({
    transform(chunk, encoding, callback) {
      completed += chunk.length
      options.onProgress(completed, total)
      callback(null, chunk)
    },
  })
  try {
    await pipeline(Readable.from(response.body), meter, createWriteStream(file))
  } catch (error) {
    await rm(file, { force: true }).catch(() => {})
    if (options.signal && options.signal.aborted) throw error
    throw new SetupError(`${PROVIDER_NAME} download failed: `
      + `${error && error.message ? error.message : String(error)}`,
      downloadFailure(options.resource, url, error))
  }
}

/** Run one command to completion; a missing binary is a result, not a throw. */
function runCommand(command, args, options = {}) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(command, args, { cwd: options.cwd, windowsHide: true })
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: String(error && error.message || error), error })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => {
      resolve({ code: null, stdout, stderr: String(error && error.message || error), error })
    })
    child.on('close', code => { resolve({ code, stdout, stderr }) })
  })
}

/** A Python 3.11..3.14 launcher; GigaAM and the release need that range. */
export async function findPythonForSetup(runProcess = runCommand) {
  const candidates = process.platform === 'win32'
    ? [['py', '-3.14'], ['py', '-3.13'], ['py', '-3.12'], ['py', '-3.11'], ['python'], ['python3']]
    : [['python3'], ['python']]
  const found = []
  for (const candidate of candidates) {
    const [command, ...args] = candidate
    const result = await runProcess(command, [...args, '--version'], {})
    if (!result || result.code !== 0) continue
    const text = `${result.stdout || ''} ${result.stderr || ''}`
    const match = /Python\s+(\d+)\.(\d+)/i.exec(text)
    if (!match) continue
    const major = Number(match[1])
    const minor = Number(match[2])
    found.push(`${major}.${minor}`)
    if (major === 3 && minor >= 11 && minor < 15) {
      return { command, args, version: `${major}.${minor}` }
    }
  }
  throw new SetupError('Python 3.11 or newer was not found'
    + `${found.length ? ` (found: ${found.join(', ')})` : ''}; install Python `
    + 'from python.org and run the setup again.')
}

/** The installer log a failed setup points at; also the launch-time check. */
function installLogPath(env) {
  const base = env.LOCALAPPDATA || env.APPDATA || ''
  return base ? join(base, 'VibeForma', 'logs', 'install.log') : ''
}

async function fileSize(path) {
  if (!path) return 0
  try {
    return Number((await stat(path)).size) || 0
  } catch {
    return 0
  }
}

/** The bytes install.log gained since `from`; an old launch line never counts. */
async function readLogTail(path, from) {
  if (!path) return ''
  try {
    const bytes = await readFile(path)
    const start = Math.max(0, Math.min(Number(from) || 0, bytes.length))
    return bytes.subarray(start).toString('utf8')
  } catch {
    return ''
  }
}

/** One JSON file replaced in a single rename; nobody sees a half-written file. */
async function writeJsonAtomic(path, value) {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2), 'utf8')
  await rename(temp, path)
}

/** A PowerShell single-quoted literal: only the apostrophe needs doubling. */
function psLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/** The tty launch scripts: a cmd wrapper and a Start-Process poller. */
export function buildInstallerLaunch(python, args, root, cmdPath) {
  const command = [String((python && python.command) || 'python'),
    ...((python && python.args) || []), ...(args || [])].join(' ')
  const cmd = [
    '@echo off',
    'chcp 65001 >nul',
    'set "PYTHONUTF8=1"',
    'set "PYTHONIOENCODING=utf-8"',
    `cd /d "${root}"`,
    command,
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n')
  const ps1 = [
    '$p = Start-Process -FilePath cmd.exe -ArgumentList '
      + `'/d','/c',${psLiteral(`""${cmdPath}""`)} -WindowStyle Normal -PassThru`,
    'while (-not $p.HasExited) { Start-Sleep -Milliseconds 200 }',
    '$null = $p.WaitForExit(5000)',
    'Write-Output ("CODE:" + $p.ExitCode)',
    '',
  ].join('\r\n')
  return { cmd, ps1 }
}

/** The numeric code the poller printed last; null when it printed none. */
export function parseLaunchCode(text) {
  let code = null
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = CODE_LINE.exec(line.trim())
    if (match) code = Number(match[1])
  }
  return code
}

/**
 * The installer in its own console window: a tty wrapper remembers the real
 * exit code, a PowerShell poller waits without -Wait (a waited child would
 * drag the launched service along) and prints `CODE:<exitCode>`.
 */
function launchInstaller(python, args, options = {}) {
  const root = options.cwd
  const folder = options.temp || root
  const cmdPath = join(folder, LAUNCH_CMD)
  const ps1Path = join(folder, LAUNCH_PS1)
  const child = { exited: null, killTree() {} }
  child.exited = (async () => {
    const signal = options.signal
    const scripts = buildInstallerLaunch(python, args, root, cmdPath)
    if (signal && signal.aborted) return null
    await writeFile(cmdPath, scripts.cmd, 'utf8')
    await writeFile(ps1Path, scripts.ps1, 'utf8')
    if (signal && signal.aborted) return null
    return await new Promise(resolve => {
      let output = ''
      let settled = false
      const finish = (code) => {
        if (settled) return
        settled = true
        resolve(code)
      }
      let poller
      try {
        poller = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy',
          'Bypass', '-File', ps1Path], {
          cwd: root,
          windowsHide: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch {
        finish(null)
        return
      }
      child.pid = poller.pid
      child.killTree = () => {
        if (!poller.pid) {
          try { poller.kill() } catch { /* already gone */ }
          finish(null)
          return
        }
        const killer = spawn('taskkill', ['/pid', String(poller.pid), '/T', '/F'],
          { windowsHide: true })
        killer.on('error', () => {
          try { poller.kill() } catch { /* already gone */ }
        })
        const fallback = setTimeout(() => {
          try { poller.kill() } catch { /* already gone */ }
        }, 5000)
        if (typeof fallback.unref === 'function') fallback.unref()
      }
      const onAbort = () => child.killTree()
      if (signal) {
        if (signal.aborted) child.killTree()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      poller.stdout.on('data', chunk => { output += chunk.toString('utf8') })
      poller.stderr.on('data', chunk => { output += chunk.toString('utf8') })
      poller.on('error', () => finish(null))
      poller.on('close', () => {
        if (signal) signal.removeEventListener('abort', onAbort)
        finish(parseLaunchCode(output))
      })
    })
  })()
  return child
}

/** Stop one published service pid and its children; no output, no secrets. */
function stopProcess(pid) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
    } catch {
      resolve(false)
      return
    }
    child.on('error', () => resolve(false))
    child.on('close', code => resolve(code === 0))
  })
}

/** A detached command that must only start; the service outlives the plugin. */
function launchDetached(command, args, cwd) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch (error) {
      reject(error)
      return
    }
    child.once('error', reject)
    child.once('spawn', () => {
      try { child.unref() } catch { /* already gone */ }
      resolve()
    })
  })
}

/** Start the published app: run.cmd first, the venv entry as the fallback. */
function launchService(location) {
  const cwd = String(location.install_dir || '') || undefined
  const launcher = String(location.launcher || '')
  if (launcher) {
    const shell = process.env.ComSpec || 'cmd.exe'
    return launchDetached(shell, ['/d', '/s', '/c', `"${launcher}"`], cwd)
  }
  const python = String(location.python || '')
  const entry = String(location.entry || '')
  if (python && entry) return launchDetached(python, [entry], cwd)
  return Promise.reject(new SetupError('VibeForma published no launcher and no entry point.'))
}

/**
 * A fresh install leaves the local API off. Switch it on in the published
 * config (the token is the app's own and stays untouched), stop only the
 * fresh published pid and start the app again. No pid, launcher or token
 * ever reaches the state or a log.
 */
async function enableLocalApi(location, options) {
  const configPath = String(location.config || '')
  let config
  try {
    config = JSON.parse(await readFile(configPath, 'utf8'))
  } catch {
    config = undefined
  }
  if (!configPath || !config || typeof config !== 'object' || Array.isArray(config)) {
    throw new SetupError(`VibeForma publishes no readable config.json; see ${INSTALL_LOG_REFERENCE}.`)
  }
  const seconds = options.now() / 1000
  const fresh = typeof location.updated === 'number'
    && seconds - location.updated < LOCATION_FRESH_S
  if (fresh && Number.isInteger(location.pid) && location.pid > 0) {
    await options.stopPid(location.pid)
    await options.wait(500)
  }
  config.http_api = true
  try {
    await writeJsonAtomic(configPath, config)
  } catch {
    throw new SetupError(`VibeForma config.json could not be updated; see ${INSTALL_LOG_REFERENCE}.`)
  }
  try {
    await options.launchService(location)
  } catch {
    throw new SetupError(`VibeForma could not be started; see ${INSTALL_LOG_REFERENCE}.`)
  }
}

/** Unpack the release with the same system Python the installer uses. */
async function extractZip(runProcess, python, zipPath, directory) {
  const result = await runProcess(python.command,
    [...python.args, '-c', ZIP_SCRIPT, zipPath, directory], { cwd: directory })
  if (!result || result.code !== 0) {
    const detail = String((result && (result.stderr || result.stdout)) || '').trim()
    throw new SetupError('The release archive could not be extracted'
      + `${detail ? `: ${detail}` : '.'}`)
  }
}

/** The folder holding install.py: the archive root or its single top folder. */
async function findInstallerRoot(directory) {
  if (existsSync(join(directory, 'install.py'))) return directory
  let entries = []
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = join(directory, entry.name)
    if (existsSync(join(candidate, 'install.py'))) return candidate
  }
  throw new SetupError('The release archive has no install.py.')
}

/**
 * One probe against one candidate address; network errors stay thrown.
 * A refused token is retried once with a token re-read from location.json,
 * because the app regenerates it on restart.
 */
async function probeAt(service, signal, fetchImpl, context = {}) {
  const timeout = typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(5000)
    : undefined
  const merged = signal && timeout && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeout])
    : signal || timeout
  let result = await call(service, '/capabilities', undefined, merged, fetchImpl)
  let token = service.token
  const refused = result.status === 401 || result.status === 403
  if (refused && context.refreshToken) {
    const fresh = await context.refreshToken()
    if (fresh && fresh !== token) {
      token = fresh
      result = await call({ ...service, token }, '/capabilities', undefined, merged, fetchImpl)
    }
  }
  if (result.status === 503 && result.json && result.json.loading) {
    return { kind: 'loading' }
  }
  if (!result.ok) {
    const auth = result.status === 401 || result.status === 403
    const message = refusalText(result, {
      token,
      where: service.base,
      problem: context.problem,
    })
    return { kind: 'failed', message, hard: true, ...(auth ? { auth: true } : {}) }
  }
  if (!result.json || typeof result.json !== 'object') {
    return { kind: 'failed', message: 'VibeForma returned invalid JSON', hard: true }
  }
  return { kind: 'ready', facts: factsFrom(result.json) }
}

/**
 * Probe the configured address, the app's location.json and the wizard
 * default, in that order; the first ready answer wins.
 */
async function probeService(config, options) {
  const env = options.env
  const location = await options.readLocation(env)
  const file = await options.readEndpointFile()
  const row = config || {}
  const configured = normaliseUrl(row.endpoint || env.VIBEFORMA_URL || file.url)
  const rows = []
  const add = (base, token) => {
    const address = normaliseUrl(base)
    if (address && !rows.some(item => item.base === address)) {
      rows.push({ base: address, token: String(token || '') })
    }
  }
  if (configured) {
    let token = String(row.token || env.VIBEFORMA_TOKEN || file.token || '')
    if (!token && location && !location.off && location.base === configured) {
      token = location.token
    }
    add(configured, token)
    if (configured === DEFAULT_ADDRESS && location && !location.off && location.base) {
      add(location.base, location.token)
    }
  } else if (location && !location.off) {
    if (location.base) add(location.base, location.token)
    add(DEFAULT_ADDRESS, location.base === DEFAULT_ADDRESS ? location.token : '')
  } else if (!location) {
    add(DEFAULT_ADDRESS, '')
  }
  if (!configured && location && location.off) {
    const why = location.api === 'error'
      ? 'the local API failed to start'
      : 'the local API is off'
    return {
      kind: 'failed',
      hard: true,
      configured: false,
      local: true,
      message: `VibeForma: ${why}; enable "Allow the local API for forms" in Settings`,
    }
  }
  const failures = []
  let answered = null
  for (const candidate of rows) {
    let probe
    try {
      probe = await probeAt(candidate, options.signal, options.fetchImpl, {
        problem: location ? tokenProblemText(location) : undefined,
        refreshToken: async () => {
          const fresh = await options.readLocation(env)
          if (!fresh || fresh.off) return ''
          return normaliseUrl(fresh.base) === candidate.base ? fresh.token : ''
        },
      })
    } catch (error) {
      if (options.signal && options.signal.aborted) throw error
      failures.push(String(error && error.message ? error.message : error))
      continue
    }
    if (probe.kind === 'ready' || probe.kind === 'loading') {
      return {
        ...probe,
        configured: Boolean(configured),
        local: isLocalBase(candidate.base),
        note: location && location.note,
      }
    }
    if (!answered) {
      answered = {
        ...probe,
        configured: Boolean(configured),
        local: isLocalBase(candidate.base),
        note: location && location.note,
      }
    }
  }
  if (answered) return answered
  const detail = failures[0] || `${PROVIDER_NAME} is not reachable at ${configured}`
  if (configured) {
    const local = isLocalBase(configured)
    if (location && location.off) {
      const why = location.api === 'error'
        ? 'the local API failed to start'
        : 'the local API is off'
      return {
        kind: 'failed',
        hard: true,
        configured: true,
        local,
        message: `VibeForma: ${why}; enable "Allow the local API for forms" in Settings`,
      }
    }
    if (local && configured === DEFAULT_ADDRESS && !row.token && !file.token
      && !env.VIBEFORMA_TOKEN && location === undefined) {
      return { kind: 'unprepared', configured: true, local, message: detail }
    }
    return { kind: 'failed', hard: true, configured: true, local, message: detail }
  }
  return { kind: 'unprepared', configured: false, local: true, message: detail }
}

/**
 * Provider-owned preparation: reachability, then the setup master.
 * All side effects are injectable so the selftest can run without network,
 * without Python and without a real child process.
 */
export function createPreparation(options = {}) {
  const config = options.config || {}
  const env = options.env || process.env
  const fetchImpl = options.fetch
    || ((url, init) => globalThis.fetch(url, init))
  const readLocationFn = options.readLocation || readLocation
  const readEndpointFileFn = options.readEndpointFile || readEndpointFile
  const runProcess = options.run || runCommand
  const findPython = options.findPython || (() => findPythonForSetup(runProcess))
  const spawnInstall = options.spawnInstall || launchInstaller
  const stopPid = options.stopPid || stopProcess
  const startService = options.launchService || launchService
  const extract = options.extract
    || ((python, zipPath, directory) => extractZip(runProcess, python, zipPath, directory))
  const tempBase = options.tempBase || tmpdir
  const now = options.now || Date.now
  const wait = options.sleep || sleepMs
  const readyTimeoutMs = options.readyTimeoutMs ?? 10 * 60 * 1000
  const onFacts = options.onFacts || (() => {})
  const listeners = new Set()
  let state = { phase: 'checking', startedAt: now() }
  let attempt = null
  let refreshing = null

  function emit() {
    for (const listener of [...listeners]) {
      try { listener() } catch { /* a broken listener must not stop the registry wakeup */ }
    }
  }

  function setState(next) {
    state = next
    emit()
  }

  function stepsOf(status) {
    return STEP_KINDS.map(kind => ({ kind, status }))
  }

  function mark(steps, kind, status) {
    const source = steps || stepsOf('pending')
    return source.map(step => step.kind === kind
      ? { ...step, status, ...(status === 'running' ? { startedAt: now() } : {}) }
      : step)
  }

  function markAll(steps, status) {
    return (steps || stepsOf('pending')).map(step => ({ kind: step.kind, status }))
  }

  function markCancelled(steps) {
    return (steps || stepsOf('pending')).map(step => step.status === 'complete'
      ? step
      : { kind: step.kind, status: 'cancelled' })
  }

  function runningStep(steps) {
    const running = (steps || []).find(step => step.status === 'running')
    return running ? running.kind : undefined
  }

  function applyProbe(probe, background) {
    if (probe.kind === 'ready') {
      onFacts(probe.facts)
      setState({
        phase: 'ready',
        ...(probe.note ? { message: probe.note, note: probe.note } : {}),
      })
      return
    }
    if (probe.kind === 'loading') {
      setState({ phase: 'loading', startedAt: now() })
      return
    }
    if (probe.kind === 'failed') {
      setState({ phase: 'failed', message: probe.message })
      return
    }
    if (background && (state.phase === 'failed' || state.phase === 'cancelled')) return
    setState({ phase: 'unprepared' })
  }

  async function refresh() {
    if (attempt) return
    if (refreshing) return refreshing
    refreshing = (async () => {
      try {
        const probe = await probeService(config, {
          env,
          fetchImpl,
          readLocation: readLocationFn,
          readEndpointFile: readEndpointFileFn,
        })
        if (attempt) return
        applyProbe(probe, true)
      } catch (error) {
        if (!attempt) {
          setState({
            phase: 'failed',
            message: error && error.message ? error.message : String(error),
          })
        }
      }
    })().finally(() => { refreshing = null })
    return refreshing
  }

  async function runMaster(current) {
    let steps = stepsOf('pending')
    const startedAt = now()
    setState({ phase: 'checking', startedAt, steps: mark(steps, 'check', 'running'), step: 'check' })
    try {
      const python = await findPython()
      const release = await fetchRelease(fetchImpl, current.controller.signal)
      const directory = await mkdtemp(join(tempBase(), 'dsh-vibeforma-setup-'))
      current.temp = directory
      steps = mark(mark(steps, 'check', 'complete'), 'model', 'running')
      setState({ phase: 'checking', startedAt, steps, step: 'model' })
      const zipPath = join(directory, release.zip.name)
      let lastProgressAt = 0
      await downloadTo(fetchImpl, release.zip.url, zipPath, {
        signal: current.controller.signal,
        resource: release.zip.name,
        onProgress: (completedBytes, totalBytes) => {
          const stamp = now()
          if (completedBytes !== totalBytes && stamp - lastProgressAt < 150) return
          lastProgressAt = stamp
          setState({
            phase: 'downloading',
            resource: release.zip.name,
            completedBytes,
            ...(totalBytes ? { totalBytes } : {}),
            steps,
            step: 'model',
          })
        },
      })
      if (current.cancelled) return
      const sumsText = await fetchText(fetchImpl, release.sums.url,
        current.controller.signal, release.sums.name)
      const expected = parseSha256sums(sumsText).get(release.zip.name)
      if (!expected) {
        throw new SetupError(`${SUMS_NAME} has no line for ${release.zip.name}.`,
          integrityFailure(release.zip.name, release.sums.url))
      }
      const actual = await sha256File(zipPath)
      if (actual !== expected) {
        throw new SetupError(`SHA-256 mismatch for ${release.zip.name}: expected `
          + `${expected}, got ${actual}.`, integrityFailure(release.zip.name, release.zip.url))
      }
      await extract(python, zipPath, directory)
      if (current.cancelled) return
      const root = await findInstallerRoot(directory)
      steps = mark(mark(steps, 'model', 'complete'), 'verify', 'running')
      setState({ phase: 'checking', startedAt, steps, step: 'verify' })
      const logPath = installLogPath(env)
      const logStart = await fileSize(logPath)
      const child = spawnInstall(python, ['install.py'],
        { cwd: root, env, temp: directory, signal: current.controller.signal })
      current.child = child
      const code = await child.exited
      if (current.cancelled) return
      if (code !== 0) {
        const tail = await readLogTail(logPath, logStart)
        const refusal = (tail.split(/\r?\n/).find(line => line.startsWith('[X]')) || '')
          .slice(3).trim()
        throw new SetupError(`${refusal ? `${refusal}; ` : ''}install.py exited `
          + `with code ${code === null ? 'unknown' : code}; see ${INSTALL_LOG_REFERENCE}.`)
      }
      let location = await readLocationFn(env)
      for (let i = 0; !location && i < LOCATION_WAIT_S; i += 1) {
        if (current.cancelled) return
        await wait(1000)
        location = await readLocationFn(env)
      }
      if (!location) {
        const tail = await readLogTail(logPath, logStart)
        if (/\[step\]\s*Launch the service/i.test(tail)) {
          throw new SetupError('VibeForma was installed but its service did not start; '
            + `see ${INSTALL_LOG_REFERENCE}.`)
        }
        setState({ phase: 'cancelled', steps: markCancelled(steps) })
        return
      }
      if (location.off) {
        await enableLocalApi(location, { now, wait, stopPid, launchService: startService })
        let enabled = await readLocationFn(env)
        for (let i = 0; i < API_WAIT_S && (!enabled || enabled.off); i += 1) {
          if (current.cancelled) return
          await wait(1000)
          enabled = await readLocationFn(env)
        }
        if (!enabled || enabled.off) {
          throw new SetupError('VibeForma was installed but its local API did not start; '
            + `see ${INSTALL_LOG_REFERENCE}.`)
        }
      }
      steps = mark(steps, 'verify', 'complete')
      steps = mark(steps, 'load', 'running')
      setState({ phase: 'loading', startedAt, steps, step: 'load' })
      const deadline = now() + readyTimeoutMs
      for (;;) {
        if (current.cancelled) return
        const probe = await probeService(config, {
          env,
          fetchImpl,
          readLocation: readLocationFn,
          readEndpointFile: readEndpointFileFn,
        })
        if (probe.kind === 'ready') {
          onFacts(probe.facts)
          setState({ phase: 'ready', steps: markAll(steps, 'complete') })
          return
        }
        if (probe.kind === 'failed' && !probe.auth) throw new SetupError(probe.message)
        if (now() > deadline) {
          if (probe.kind === 'failed') throw new SetupError(probe.message)
          throw new SetupError('VibeForma did not answer after the installation; '
            + `see ${INSTALL_LOG_REFERENCE}.`)
        }
        await wait(1000)
      }
    } catch (error) {
      if (current.cancelled) return
      if (error && error.name === 'AbortError') return
      const message = error && error.message ? error.message : String(error)
      const failed = (steps || stepsOf('pending')).map(step => step.status === 'complete'
        ? step
        : { ...step, status: step.status === 'running' ? 'failed' : step.status })
      setState({
        phase: 'failed',
        message,
        steps: failed,
        ...(error && error.download ? { download: error.download } : {}),
        ...(runningStep(failed) ? { step: runningStep(failed) } : {}),
      })
    } finally {
      if (attempt === current) attempt = null
      if (current.temp) {
        await rm(current.temp, { recursive: true, force: true }).catch(() => {})
        current.temp = null
      }
    }
  }

  function startAttempt() {
    const controller = new AbortController()
    const current = { controller, cancelled: false, child: null, temp: null, promise: null }
    attempt = current
    current.promise = (async () => {
      setState({ phase: 'checking', startedAt: now() })
      let probe
      try {
        probe = await probeService(config, {
          env,
          fetchImpl,
          readLocation: readLocationFn,
          readEndpointFile: readEndpointFileFn,
          signal: controller.signal,
        })
      } catch (error) {
        if (current.cancelled) return
        setState({ phase: 'failed', message: error && error.message ? error.message : String(error) })
        attempt = null
        return
      }
      if (current.cancelled) return
      if (probe.kind === 'ready') {
        onFacts(probe.facts)
        setState({ phase: 'ready' })
        attempt = null
        return
      }
      if (probe.kind === 'loading') {
        setState({ phase: 'loading', startedAt: now() })
        attempt = null
        return
      }
      if (probe.kind === 'failed') {
        setState({ phase: 'failed', message: probe.message })
        attempt = null
        return
      }
      await runMaster(current)
    })().catch(error => {
      if (current.cancelled) return
      setState({
        phase: 'failed',
        message: error && error.message ? error.message : String(error),
      })
      attempt = null
    })
    return current
  }

  function prepare() {
    if (attempt) return
    if (state.phase === 'loading') return
    if (state.phase === 'ready') { void refresh(); return }
    void startAttempt()
  }

  async function cancel() {
    const current = attempt
    if (!current) {
      setState({ phase: 'cancelled' })
      return
    }
    current.cancelled = true
    setState({ phase: 'cancelling', startedAt: now(), steps: markCancelled(state.steps) })
    current.controller.abort(new Error('VibeForma setup cancelled'))
    if (current.child) {
      try { current.child.killTree() } catch { /* the child may already be gone */ }
    }
    try { await current.promise } catch { /* settlement is reported by state */ }
    if (current.child) {
      try { await current.child.exited } catch { /* the process may be gone */ }
    }
    if (current.temp) {
      await rm(current.temp, { recursive: true, force: true }).catch(() => {})
      current.temp = null
    }
    attempt = null
    setState({ phase: 'cancelled', steps: markCancelled(state.steps) })
  }

  function snapshot() {
    return state
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  async function dispose() {
    if (attempt) await cancel()
    listeners.clear()
  }

  return { snapshot, subscribe, prepare, cancel, refresh, dispose }
}

/**
 * Register one recognizer; the active pair is refreshed from /capabilities
 * and written into the live info the registry reads, never a second register.
 * @param ctx - Host context owning the speech registry.
 * @param config - the row's endpoint and token, when set.
 */
export function apply(ctx, config) {
  const info = {
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    location: 'host-local',
    languages: [...KNOWN_LANGUAGES],
  }
  const listeners = new Set()
  let disposed = false

  function emit() {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        /* a broken listener must not stop the registry wakeup */
      }
    }
  }

  function applyFacts(facts) {
    let changed = false
    const nextName = connectionName(facts)
    if (info.name !== nextName) {
      info.name = nextName
      changed = true
    }
    if (facts.languages.length) {
      const languages = ['auto', ...new Set(
        facts.languages.filter(language => language !== 'auto'))]
      const same = languages.length === info.languages.length
        && languages.every((language, index) => language === info.languages[index])
      if (!same) {
        info.languages = languages
        changed = true
      }
    }
    if (changed) emit()
  }

  const preparation = createPreparation({
    config: config || {},
    onFacts: facts => { if (!disposed) applyFacts(facts) },
  })

  const limits = { at: 0, seconds: DEFAULT_RECORD_SECONDS }

  /** The app's live `max_record_s`, cached so a drag of the slider lands on the next request. */
  async function currentRecordingLimit() {
    const now = Date.now()
    if (now - limits.at < RECORD_LIMIT_CACHE_MS) return limits.seconds
    let seconds = limits.seconds
    try {
      const location = await readLocation()
      if (location && location.config) {
        seconds = recordingLimitFromConfig(JSON.parse(await readFile(location.config, 'utf8')))
      }
    } catch {
      seconds = limits.seconds
    }
    limits.at = now
    limits.seconds = seconds
    return seconds
  }

  /**
   * The stock toolbar reads the speech controller's limit on every catalog
   * call, so the app value is written into the live controller config instead
   * of being duplicated in a second recorder.
   */
  function syncRecordLimit(seconds) {
    return applyRecordLimit(ctx, seconds)
  }

  let syncedSeconds = limits.seconds

  /**
   * Wake the registry when the app value changes: the stock toolbar reads the
   * catalog stream, so one snapshot after the write hands the new limit to
   * the next recording without a page reload or a second recorder.
   */
  async function refreshRecordLimit() {
    if (disposed) return
    const seconds = await currentRecordingLimit()
    if (disposed || !syncRecordLimit(seconds)) return
    if (seconds === syncedSeconds) return
    syncedSeconds = seconds
    emit()
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      let dispose
      try {
        dispose = webCtx.webServer.register({
          kind: 'exact',
          path: RECORD_LIMIT_ROUTE,
          resource: async () => new Response(JSON.stringify({
            maxRecordSeconds: await currentRecordingLimit(),
          }), {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          }),
        })
      } catch {
        dispose = undefined
      }
      return () => { if (dispose) dispose() }
    })
  }

  registerTools(ctx, config)

  ctx.effect(() => {
    const provider = {
      info,
      preparation: {
        snapshot: () => preparation.snapshot(),
        subscribe: (listener) => {
          const off = preparation.subscribe(listener)
          listeners.add(listener)
          return () => { listeners.delete(listener); off() }
        },
        prepare: () => { preparation.prepare() },
        cancel: async () => { await preparation.cancel() },
      },
      transcribe: async (input, signal) => await transcribe(input, signal, config),
    }
    const unregister = ctx.speechToText.register(provider)
    void preparation.refresh()
    void refreshRecordLimit()
    const timer = setInterval(() => { void preparation.refresh() }, REFRESH_INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    const limitTimer = setInterval(() => { void refreshRecordLimit() }, RECORD_LIMIT_SYNC_MS)
    if (typeof limitTimer.unref === 'function') limitTimer.unref()
    return async () => {
      disposed = true
      clearInterval(timer)
      clearInterval(limitTimer)
      listeners.clear()
      await preparation.dispose()
      await unregister()
    }
  })
}

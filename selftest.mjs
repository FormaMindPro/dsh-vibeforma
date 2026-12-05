/**
 * Selftest for the VibeForma DSH speech plugin: one connection, no engine or
 * model selection in the request, the address from location.json or a manual
 * IP:port, and a named refusal instead of a substituted engine.
 *
 * The host and the app are fake here: a stand-in ctx, stand-in fetch routes
 * and a temporary LOCALAPPDATA. No live service, no real recording.
 * Exit 0 with a summary line, 1 on any mismatch. ASCII only (prohibition 19).
 * Also covers the installer-window master and the API switch cases.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url))
const PLUGIN_FILE = join(PLUGIN_ROOT, 'index.js')
const DASH = '\u2014'
const ENV_KEYS = ['LOCALAPPDATA', 'APPDATA', 'VIBEFORMA_URL', 'VIBEFORMA_TOKEN']
const plugin = await import(pathToFileURL(PLUGIN_FILE).href)

/** A temporary base: FORMA_TEST_TMP when alive, then the system temp. */
async function makeBase() {
  const candidates = [process.env.FORMA_TEST_TMP, tmpdir()]
  for (const base of candidates) {
    if (!base || !existsSync(base)) continue
    try {
      return await mkdtemp(join(base, 'vibeforma-selftest-'))
    } catch {
      /* try the next base */
    }
  }
  throw new Error('no writable temp directory')
}

function saveEnv() {
  const saved = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  return saved
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
}

/** A fake host: one effect runner and the speech registry's register(). */
function makeHost() {
  const registered = []
  const disposers = []
  const ctx = {
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    speechToText: {
      register(provider) {
        registered.push(provider)
        return async () => {}
      },
    },
  }
  return {
    ctx,
    registered,
    async dispose() {
      while (disposers.length) await disposers.pop()()
    },
  }
}

function makeResponse(spec) {
  const text = typeof spec.body === 'string'
    ? spec.body
    : JSON.stringify(spec.body === undefined ? null : spec.body)
  const headers = spec.headers || {}
  return {
    ok: spec.status >= 200 && spec.status < 300,
    status: spec.status,
    headers: { get: name => headers[String(name).toLowerCase()] ?? null },
    async text() { return text },
    async arrayBuffer() { return new TextEncoder().encode(text).buffer },
    body: spec.bodyStream,
  }
}

/** Fake fetch: records every call and answers from a route table. */
function fakeFetch(routes) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    const method = String(init.method || 'GET').toUpperCase()
    const key = `${method} ${parsed.pathname}${parsed.search}`
    const shortKey = `${method} ${parsed.pathname}`
    calls.push({
      url: String(url),
      method,
      pathname: parsed.pathname,
      search: parsed.search,
      headers: { ...(init.headers || {}) },
      body: init.body,
    })
    const route = routes[key] || routes[shortKey] || routes['*']
    if (!route) throw new Error(`unexpected request: ${key}`)
    const spec = typeof route === 'function' ? await route({ key, url: String(url) }) : route
    return makeResponse(spec)
  }
  return { fetch: fetchImpl, calls }
}

function capabilitiesBody(engine, model) {
  return {
    base_url: 'http://127.0.0.1:0/v1',
    active_engine: engine,
    active_model: model,
    engines: [
      {
        id: 'whisper',
        label: 'Whisper',
        default_model: 'large-v3-turbo',
        languages: ['en', 'ru'],
        jobs: true,
      },
      {
        id: 'gigaam',
        label: 'GigaAM (RU/EN)',
        default_model: 'v3_e2e_rnnt',
        languages: ['ru', 'en'],
        jobs: true,
      },
    ],
  }
}

function jobRoutes(text) {
  return {
    'POST /jobs': { status: 200, body: { ok: true, job_id: 'job-1' } },
    'GET /jobs/job-1': { status: 200, body: { state: 'done', progress: 100 } },
    'GET /jobs/job-1/result': { status: 200, body: text },
  }
}

async function waitFor(check, label, timeoutMs = 3000) {
  const started = Date.now()
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timeout waiting for ${label}`)
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function waitPhase(provider, phase) {
  return waitFor(
    () => provider.preparation.snapshot().phase === phase,
    `preparation phase ${phase}`)
}

/** One case: fake fetch, environment, a fake host, a fresh apply(). */
async function withCase({ routes, env = {}, config = {}, run }) {
  const savedEnv = saveEnv()
  const savedFetch = globalThis.fetch
  const fake = fakeFetch(routes)
  globalThis.fetch = fake.fetch
  for (const key of ENV_KEYS) delete process.env[key]
  Object.assign(process.env, env)
  const host = makeHost()
  try {
    plugin.apply(host.ctx, config)
    await run({ plugin, host, fake })
  } finally {
    await host.dispose()
    globalThis.fetch = savedFetch
    restoreEnv(savedEnv)
  }
}

function assertOneConnection(host) {
  assert.equal(host.registered.length, 1, 'exactly one registration')
  const provider = host.registered[0]
  assert.equal(provider.info.id, 'vibeforma', 'connection id')
  assert.equal(provider.info.location, 'host-local', 'connection location')
  return provider
}

function assertJobBody(body) {
  assert.equal(typeof body, 'string', 'job body is JSON text')
  const payload = JSON.parse(body)
  assert.deepEqual(Object.keys(payload).sort(), ['formats', 'language', 'path'],
    'job body carries only path, language and formats')
  assert.equal(payload.engine, undefined, 'no engine field in the job')
  assert.equal(payload.model, undefined, 'no model field in the job')
  assert.deepEqual(payload.formats, [], 'no extra formats')
  return payload
}

async function caseAutoLocation() {
  const dir = await makeBase()
  try {
    const appDir = join(dir, 'VibeForma')
    await mkdir(appDir, { recursive: true })
    const configPath = join(dir, 'vibeforma-config.json')
    await writeFile(configPath, JSON.stringify({ http_token: 'auto-token' }))
    await writeFile(join(appDir, 'location.json'), JSON.stringify({
      schema: 2,
      port: 9123,
      api: 'on',
      base_url: 'http://127.0.0.1:9123/v1',
      active_engine: 'whisper',
      active_model: 'large-v3-turbo',
      engines: capabilitiesBody('whisper', 'large-v3-turbo').engines,
      config: configPath,
    }))
    const routes = {
      'GET /capabilities': {
        status: 200,
        body: capabilitiesBody('whisper', 'large-v3-turbo'),
      },
      ...jobRoutes('hello from the active engine'),
    }
    await withCase({
      routes,
      env: { LOCALAPPDATA: dir },
      config: {},
      async run({ host, fake }) {
        const provider = assertOneConnection(host)
        await waitPhase(provider, 'ready')
        assert.equal(provider.info.name,
          `VibeForma ${DASH} Whisper: large-v3-turbo`, 'active pair in the name')
        assert.deepEqual(provider.info.languages, ['auto', 'en', 'ru'],
          'languages come from the active engine')
        const signal = new AbortController().signal
        const transcript = await provider.transcribe(
          { audio: new Uint8Array(64), language: 'auto' }, signal)
        assert.equal(transcript.text, 'hello from the active engine', 'transcript text')
        const prepared = fake.calls.filter(call => call.method === 'GET'
          && call.pathname === '/capabilities')
        assert.ok(prepared.length >= 1, 'capabilities read')
        assert.ok(prepared.every(call => call.url.startsWith('http://127.0.0.1:9123/')),
          'address auto-read from location.json')
        const posted = fake.calls.filter(call => call.method === 'POST'
          && call.pathname === '/jobs')
        assert.equal(posted.length, 1, 'one job posted')
        assert.equal(posted[0].url, 'http://127.0.0.1:9123/jobs', 'job address')
        assert.equal(posted[0].headers['X-VibeForma-Token'], 'auto-token',
          'token from the app config')
        const payload = assertJobBody(posted[0].body)
        assert.equal(payload.language, '', 'auto language is the app default')
        assert.equal(host.registered.length, 1, 'never re-registered while refreshing')
      },
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseManualAddress() {
  const dir = await makeBase()
  try {
    const routes = {
      'GET /capabilities': {
        status: 200,
        body: capabilitiesBody('gigaam', 'v3_e2e_rnnt'),
      },
      ...jobRoutes('manual address works'),
    }
    await withCase({
      routes,
      env: { LOCALAPPDATA: dir },
      config: { endpoint: '127.0.0.1:9555', token: 'manual-token' },
      async run({ host, fake }) {
        const provider = assertOneConnection(host)
        await waitPhase(provider, 'ready')
        assert.equal(provider.info.name,
          `VibeForma ${DASH} GigaAM (RU/EN): v3_e2e_rnnt`,
          'active pair in the name')
        const signal = new AbortController().signal
        const transcript = await provider.transcribe(
          { audio: new Uint8Array(64), language: 'ru' }, signal)
        assert.equal(transcript.text, 'manual address works', 'transcript text')
        assert.ok(fake.calls.every(call => call.url.startsWith('http://127.0.0.1:9555/')),
          'manual IP:port is used without a location file')
        const posted = fake.calls.filter(call => call.method === 'POST'
          && call.pathname === '/jobs')
        assert.equal(posted.length, 1, 'one job posted')
        assert.equal(posted[0].headers['X-VibeForma-Token'], 'manual-token',
          'token from the row config')
        const payload = assertJobBody(posted[0].body)
        assert.equal(payload.language, 'ru', 'explicit language is passed through')
        assert.equal(host.registered.length, 1, 'exactly one registration')
      },
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseNamedRefusal() {
  const dir = await makeBase()
  try {
    const routes = {
      'GET /capabilities': {
        status: 200,
        body: capabilitiesBody('gigaam', 'v3_e2e_rnnt'),
      },
      'POST /jobs': {
        status: 409,
        body: {
          ok: false,
          code: 'engine_unavailable',
          error: 'GigaAM weights are not on disk: load GigaAM in Settings once to download them',
          engine: 'gigaam',
          reason: 'weights_missing',
          active_engine: 'gigaam',
          active_model: 'v3_e2e_rnnt',
        },
      },
    }
    await withCase({
      routes,
      env: { LOCALAPPDATA: dir },
      config: { endpoint: '127.0.0.1:9555', token: 'manual-token' },
      async run({ host, fake }) {
        const provider = assertOneConnection(host)
        await waitPhase(provider, 'ready')
        const signal = new AbortController().signal
        let failure = null
        try {
          await provider.transcribe({ audio: new Uint8Array(64), language: 'ru' }, signal)
        } catch (error) {
          failure = error
        }
        assert.ok(failure, 'an unavailable engine rejects the recording')
        assert.match(failure.message, /engine_unavailable\/weights_missing/,
          'the refusal is named with its code and reason')
        assert.match(failure.message, /active engine: gigaam/,
          'the refusal names the active engine')
        assert.match(failure.message, /model: v3_e2e_rnnt/,
          'the refusal names the active model')
        const posted = fake.calls.filter(call => call.method === 'POST'
          && call.pathname === '/jobs')
        assert.equal(posted.length, 1, 'no substitute engine was tried')
        assert.equal(host.registered.length, 1, 'still one connection')
      },
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseLoadingKeepsSnapshot() {
  const dir = await makeBase()
  try {
    let reads = 0
    const routes = {
      'GET /capabilities': () => {
        reads += 1
        return reads === 1
          ? { status: 200, body: capabilitiesBody('whisper', 'large-v3-turbo') }
          : { status: 503, body: { ok: false, loading: true, error: 'model is loading' } }
      },
    }
    await withCase({
      routes,
      env: { LOCALAPPDATA: dir },
      config: { endpoint: '127.0.0.1:9555', token: 'manual-token' },
      async run({ host }) {
        const provider = assertOneConnection(host)
        await waitPhase(provider, 'ready')
        const name = provider.info.name
        provider.preparation.prepare()
        await waitPhase(provider, 'loading')
        assert.equal(provider.info.name, name, 'loading keeps the previous pair')
        assert.equal(typeof provider.preparation.snapshot().startedAt, 'number',
          'loading names its start')
        assert.equal(host.registered.length, 1, 'loading never re-registers')
      },
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseServiceNotStarted() {
  const dir = await makeBase()
  try {
    const failing = async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:9555')
    }
    await withCase({
      routes: { '*': failing },
      env: { LOCALAPPDATA: dir },
      config: { endpoint: '127.0.0.1:9555', token: 'manual-token' },
      async run({ host }) {
        const provider = assertOneConnection(host)
        await waitPhase(provider, 'failed')
        const state = provider.preparation.snapshot()
        assert.match(state.message, /is not reachable at http:\/\/127\.0\.0\.1:9555/,
          'a stopped service is named')
        assert.match(state.message, /is it running/, 'the cause is named')
        let failure = null
        try {
          await provider.transcribe(
            { audio: new Uint8Array(64), language: 'ru' },
            new AbortController().signal)
        } catch (error) {
          failure = error
        }
        assert.ok(failure, 'a stopped service rejects the recording')
        assert.match(failure.message, /is not reachable/, 'recording names the stopped service')
        assert.equal(host.registered.length, 1, 'exactly one registration')
      },
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

const ZIP_NAME = 'VibeForma-1.2.3.zip'
const ZIP_BYTES = Buffer.from('fake release zip payload for the selftest')
const ZIP_SHA = createHash('sha256').update(ZIP_BYTES).digest('hex')
const RELEASE_API = 'https://api.github.com/repos/FormaMindPro/vibeforma/releases/latest'
const NOW_MS = 1_700_000_000_000

function releaseBody() {
  return {
    tag_name: 'v1.2.3',
    assets: [
      {
        name: ZIP_NAME,
        browser_download_url: `https://example.test/${ZIP_NAME}`,
        size: ZIP_BYTES.length,
      },
      {
        name: 'SHA256SUMS',
        browser_download_url: 'https://example.test/SHA256SUMS',
        size: 120,
      },
    ],
  }
}

async function* zipStream() {
  const half = Math.floor(ZIP_BYTES.length / 2)
  yield ZIP_BYTES.subarray(0, half)
  yield ZIP_BYTES.subarray(half)
}

function fakeChild() {
  const handle = {
    killed: false,
    resolve: undefined,
    exited: null,
    finish(code) {
      if (!handle.resolve) return
      const resolve = handle.resolve
      handle.resolve = undefined
      resolve(code)
    },
    killTree() { handle.killed = true; handle.finish(null) },
  }
  handle.exited = new Promise(resolve => { handle.resolve = resolve })
  return handle
}

function setupOptions(overrides = {}) {
  return {
    config: {},
    env: {},
    fetch: async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    },
    readLocation: async () => undefined,
    readEndpointFile: async () => ({}),
    findPython: async () => ({ command: 'python', args: [], version: '3.12' }),
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    extract: async () => {},
    spawnInstall: () => { throw new Error('spawn is not expected here') },
    stopPid: async () => { throw new Error('stopPid is not expected here') },
    launchService: async () => { throw new Error('launchService is not expected here') },
    tempBase: () => tmpdir(),
    sleep: async () => {},
    now: () => Date.now(),
    readyTimeoutMs: 200,
    ...overrides,
  }
}

/** The release routes every master case shares: API, zip stream and sums. */
function releaseFetcher(extra) {
  return async (url) => {
    const text = String(url)
    if (text === RELEASE_API) return makeResponse({ status: 200, body: releaseBody() })
    if (text.endsWith(ZIP_NAME)) {
      return makeResponse({
        status: 200,
        headers: { 'content-length': String(ZIP_BYTES.length) },
        bodyStream: zipStream(),
      })
    }
    if (text.endsWith('SHA256SUMS')) {
      return makeResponse({ status: 200, body: `${ZIP_SHA}  ${ZIP_NAME}\n` })
    }
    if (typeof extra === 'function') return await extra(text)
    throw new Error(`unexpected request: ${text}`)
  }
}

/** The unpacked release root with install.py, as extractZip would leave it. */
function makeExtractor() {
  return async (python, zipPath, directory) => {
    const folder = join(directory, 'VibeForma-1.2.3')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'install.py'), '')
  }
}

async function makeTempRoot() {
  const base = await makeBase()
  const root = join(base, 'setup-root')
  await mkdir(root, { recursive: true })
  return { base, root }
}

async function caseMasterSums() {
  const sumsText = `${'b'.repeat(64)}  ${ZIP_NAME}\n`
    + `${'c'.repeat(64)} *other.zip\n`
    + 'not a valid line\n'
  const sums = plugin.parseSha256sums(sumsText)
  assert.equal(sums.get(ZIP_NAME), 'b'.repeat(64), 'the zip hash is read')
  assert.equal(sums.get('other.zip'), 'c'.repeat(64), 'the star prefix is accepted')
  assert.equal(sums.get('missing.zip'), undefined, 'a missing line stays missing')
  const dir = await makeBase()
  try {
    const file = join(dir, 'sample.bin')
    await writeFile(file, 'hello')
    assert.equal(await plugin.sha256File(file),
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      'the streaming hash matches sha256sum')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
  const release = plugin.pickRelease(releaseBody())
  assert.equal(release.version, '1.2.3', 'the version comes from the tag')
  assert.equal(release.zip.name, ZIP_NAME, 'the zip asset is picked')
  assert.equal(release.sums.name, 'SHA256SUMS', 'the sums asset is picked')
  assert.throws(() => plugin.pickRelease({ tag_name: 'v1.2.3', assets: [] }),
    /no VibeForma/, 'a release without the zip is named')
}

async function caseMasterPicksInstalledApp() {
  const dir = await makeBase()
  try {
    const appDir = join(dir, 'VibeForma')
    await mkdir(appDir, { recursive: true })
    const configPath = join(dir, 'vibeforma-config.json')
    await writeFile(configPath, JSON.stringify({ http_token: 'auto-token' }))
    await writeFile(join(appDir, 'location.json'), JSON.stringify({
      schema: 2,
      port: 9123,
      api: 'on',
      base_url: 'http://127.0.0.1:9123/v1',
      config: configPath,
    }))
    const calls = []
    const prep = plugin.createPreparation(setupOptions({
      env: { LOCALAPPDATA: dir },
      readLocation: async () => ({
        off: false,
        api: 'on',
        base: 'http://127.0.0.1:9123',
        token: 'auto-token',
      }),
      fetch: async (url) => {
        calls.push(String(url))
        return makeResponse({ status: 200, body: capabilitiesBody('whisper', 'large-v3-turbo') })
      },
    }))
    prep.prepare()
    const state = await waitFor(() => {
      const now = prep.snapshot()
      return now.phase === 'ready' ? now : undefined
    }, 'ready from the installed app')
    assert.equal(state.phase, 'ready', 'an installed app is ready')
    assert.equal(state.steps, undefined, 'no master step runs for an installed app')
    assert.ok(calls.length >= 1, 'the app is probed')
    assert.ok(calls.every(url => url.startsWith('http://127.0.0.1:9123/')),
      'the address comes from location.json')
    assert.ok(!calls.some(url => url.includes('api.github.com')),
      'not one release byte is fetched')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseMasterDefaultAddress() {
  const calls = []
  const prep = plugin.createPreparation(setupOptions({
    fetch: async (url) => {
      calls.push(String(url))
      return makeResponse({ status: 200, body: capabilitiesBody('gigaam', 'v4_rnnt') })
    },
  }))
  prep.prepare()
  await waitFor(() => prep.snapshot().phase === 'ready' ? true : undefined,
    'ready at the wizard default')
  assert.equal(calls[0], 'http://127.0.0.1:8787/capabilities',
    'the wizard default 127.0.0.1:8787 is probed')
  assert.ok(!calls.some(url => url.includes('api.github.com')),
    'a reached address needs no download')
}

async function caseMasterCancel() {
  const { base, root } = await makeTempRoot()
  let child
  let spawned = false
  try {
    const prep = plugin.createPreparation(setupOptions({
      tempBase: () => root,
      fetch: async (url) => {
        const text = String(url)
        if (text === RELEASE_API) return makeResponse({ status: 200, body: releaseBody() })
        if (text.endsWith(ZIP_NAME)) {
          return makeResponse({
            status: 200,
            headers: { 'content-length': String(ZIP_BYTES.length) },
            bodyStream: zipStream(),
          })
        }
        if (text.endsWith('SHA256SUMS')) {
          return makeResponse({ status: 200, body: `${ZIP_SHA}  ${ZIP_NAME}\n` })
        }
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
      },
      extract: async (python, zipPath, directory) => {
        const folder = join(directory, 'VibeForma-1.2.3')
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, 'install.py'), '')
      },
      spawnInstall: () => {
        child = fakeChild()
        spawned = true
        return child
      },
    }))
    prep.prepare()
    await waitFor(() => spawned, 'the installer child')
    assert.ok(['checking', 'downloading'].includes(prep.snapshot().phase),
      'the master is running before the cancel')
    await prep.cancel()
    assert.equal(child.killed, true, 'the child process tree is killed')
    assert.equal(prep.snapshot().phase, 'cancelled', 'the state settles as cancelled')
    assert.deepEqual(await readdir(root), [], 'the temporary folder is removed')
    assert.ok(prep.snapshot().steps.every(step =>
      step.status === 'complete' || step.status === 'cancelled'),
    'no step pretends to keep running')
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseMasterPythonMissing() {
  const prep = plugin.createPreparation(setupOptions({
    findPython: async () => { throw new Error('Python 3.11 or newer was not found') },
  }))
  prep.prepare()
  const state = await waitFor(() => {
    const now = prep.snapshot()
    return now.phase === 'failed' ? now : undefined
  }, 'the missing Python failure')
  assert.match(state.message, /Python 3\.11/, 'the Python cause is named')
  assert.equal(state.download, undefined, 'a missing Python is not a download failure')
}

async function caseMasterNoNetwork() {
  const prep = plugin.createPreparation(setupOptions({
    fetch: async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    },
  }))
  prep.prepare()
  const state = await waitFor(() => {
    const now = prep.snapshot()
    return now.phase === 'failed' ? now : undefined
  }, 'the network failure')
  assert.match(state.message, /download failed/, 'the network cause is named')
  assert.ok(state.download, 'safe download diagnostics are attached')
  assert.equal(state.download.reason, 'dns', 'the DNS reason is named')
  assert.equal(state.download.source, RELEASE_API, 'the source is the release API')
}

async function caseMasterIntegrity() {
  const { base, root } = await makeTempRoot()
  try {
    for (const mode of ['mismatch', 'missing']) {
      let extracted = false
      const prep = plugin.createPreparation(setupOptions({
        tempBase: () => root,
        fetch: async (url) => {
          const text = String(url)
          if (text === RELEASE_API) return makeResponse({ status: 200, body: releaseBody() })
          if (text.endsWith(ZIP_NAME)) {
            return makeResponse({
              status: 200,
              headers: { 'content-length': String(ZIP_BYTES.length) },
              bodyStream: zipStream(),
            })
          }
          if (text.endsWith('SHA256SUMS')) {
            return makeResponse({
              status: 200,
              body: mode === 'missing'
                ? `${'d'.repeat(64)}  other.zip\n`
                : `${'d'.repeat(64)}  ${ZIP_NAME}\n`,
            })
          }
          throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
        },
        extract: async () => { extracted = true },
      }))
      prep.prepare()
      const state = await waitFor(() => {
        const now = prep.snapshot()
        return now.phase === 'failed' ? now : undefined
      }, `the ${mode} checksum failure`)
      assert.ok(state.download, 'safe download diagnostics are attached')
      assert.equal(state.download.reason, 'integrity', 'the reason is integrity')
      assert.match(state.message, mode === 'missing' ? /has no line/ : /SHA-256 mismatch/,
        'the checksum cause is named')
      assert.equal(extracted, false, 'a bad checksum never reaches extraction')
    }
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseMasterInstallsToReady() {
  const { base, root } = await makeTempRoot()
  let installed = false
  let installerArgs = null
  const states = []
  try {
    const child = fakeChild()
    const prep = plugin.createPreparation(setupOptions({
      tempBase: () => root,
      readLocation: async () => (installed
        ? { off: false, api: 'on', base: 'http://127.0.0.1:8787', token: 'setup-token' }
        : undefined),
      fetch: async (url) => {
        const text = String(url)
        if (text.endsWith('/capabilities')) {
          if (!installed) {
            throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
          }
          return makeResponse({ status: 200, body: capabilitiesBody('whisper', 'large-v3-turbo') })
        }
        return await releaseFetcher()(text)
      },
      extract: makeExtractor(),
      spawnInstall: (python, args) => {
        installerArgs = args
        queueMicrotask(() => {
          installed = true
          child.finish(0)
        })
        return child
      },
    }))
    prep.subscribe(() => { states.push(prep.snapshot()) })
    prep.prepare()
    const state = await waitFor(() => {
      const now = prep.snapshot()
      return now.phase === 'ready' ? now : undefined
    }, 'ready after installation')
    assert.equal(state.phase, 'ready', 'a fresh install reaches ready')
    assert.ok(state.steps, 'the master steps are reported')
    assert.ok(state.steps.every(step => step.status === 'complete'),
      'check, model, verify and load all complete')
    assert.ok(states.some(item => item.phase === 'downloading' && item.completedBytes > 0),
      'download bytes are reported')
    assert.ok(states.some(item => item.phase === 'downloading'
      && item.totalBytes === ZIP_BYTES.length), 'the total size is reported')
    assert.deepEqual(installerArgs, ['install.py'],
      'the installer runs without model, target or device flags')
    for (const flag of ['--models', '--model', '--target', '--input-device']) {
      assert.ok(!installerArgs.includes(flag), `no ${flag} is passed`)
    }
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {})
  }
}

/** A whole master run from "no app" to the API-off branch, with spies. */
async function runFreshApiOff({ updatedOffset, expectStop }) {
  const { base, root } = await makeTempRoot()
  const appDir = join(base, 'VibeForma')
  await mkdir(appDir, { recursive: true })
  const configPath = join(appDir, 'config.json')
  await writeFile(configPath, JSON.stringify({
    http_api: false,
    http_token: 'seed-token',
    language: 'ru',
  }))
  const locationOff = {
    off: true,
    api: 'off',
    config: configPath,
    pid: 4321,
    launcher: join(appDir, 'run.cmd'),
    python: join(appDir, '.venv', 'Scripts', 'python.exe'),
    entry: join(appDir, 'main.py'),
    install_dir: appDir,
    updated: Math.floor(NOW_MS / 1000) - updatedOffset,
  }
  const locationOn = {
    off: false,
    api: 'on',
    base: 'http://127.0.0.1:8787',
    token: 'seed-token',
    config: configPath,
    launcher: locationOff.launcher,
    python: locationOff.python,
    entry: locationOff.entry,
    install_dir: appDir,
    pid: 8765,
    updated: Math.floor(NOW_MS / 1000),
  }
  let installed = false
  let enabled = false
  let installerArgs = null
  const stopped = []
  const launched = []
  const captured = []
  const saved = {}
  for (const name of ['log', 'error', 'warn']) {
    saved[name] = console[name]
    console[name] = (...args) => { captured.push(args.map(String).join(' ')) }
  }
  try {
    const prep = plugin.createPreparation(setupOptions({
      now: () => NOW_MS,
      tempBase: () => root,
      readLocation: async () => (enabled ? locationOn : (installed ? locationOff : undefined)),
      fetch: async (url) => {
        const text = String(url)
        if (text.endsWith('/capabilities')) {
          if (!enabled) {
            throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
          }
          return makeResponse({ status: 200, body: capabilitiesBody('whisper', 'large-v3-turbo') })
        }
        return await releaseFetcher()(text)
      },
      extract: makeExtractor(),
      spawnInstall: (python, args) => {
        installerArgs = args
        const child = fakeChild()
        queueMicrotask(() => {
          installed = true
          child.finish(0)
        })
        return child
      },
      stopPid: async (pid) => { stopped.push(pid) },
      launchService: async (location) => {
        launched.push(location)
        enabled = true
      },
    }))
    prep.prepare()
    const state = await waitFor(() => {
      const now = prep.snapshot()
      return now.phase === 'ready' ? now : undefined
    }, `ready after the ${expectStop ? 'fresh' : 'stale'} off switch`)
    const config = JSON.parse(await readFile(configPath, 'utf8'))
    return { state, installerArgs, stopped, launched, captured, config, locationOff }
  } finally {
    for (const name of ['log', 'error', 'warn']) console[name] = saved[name]
    await rm(base, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseMasterFreshInstallOff() {
  const { state, installerArgs, stopped, launched, captured, config, locationOff }
    = await runFreshApiOff({ updatedOffset: 30, expectStop: true })
  assert.equal(state.phase, 'ready', 'a fresh install with the API off reaches ready')
  assert.deepEqual(installerArgs, ['install.py'], 'install.py runs without flags')
  assert.deepEqual(stopped, [4321], 'only the fresh published pid is stopped')
  assert.equal(launched.length, 1, 'the app is started again')
  assert.equal(launched[0].launcher, locationOff.launcher, 'run.cmd is preferred')
  assert.equal(config.http_api, true, 'http_api is switched on')
  assert.equal(config.http_token, 'seed-token', 'the token is not touched')
  assert.equal(config.language, 'ru', 'other config keys stay')
  const text = JSON.stringify(state)
  for (const secret of ['seed-token', '4321', locationOff.launcher]) {
    assert.ok(!text.includes(secret), `the state carries no ${secret}`)
  }
  assert.ok(!captured.join('\n').includes('seed-token'), 'the token is never logged')
}

async function caseMasterStalePid() {
  const { state, stopped, launched } = await runFreshApiOff({
    updatedOffset: 3600,
    expectStop: false,
  })
  assert.equal(state.phase, 'ready', 'a stale location still reaches ready')
  assert.deepEqual(stopped, [], 'a stale published pid is not stopped')
  assert.equal(launched.length, 1, 'the app is started again')
}

/** The master whose installer exits 0 but writes no location.json. */
async function runNoLocationAfterExit(onSpawn) {
  const { base, root } = await makeTempRoot()
  const logs = join(base, 'VibeForma', 'logs')
  await mkdir(logs, { recursive: true })
  const logPath = join(logs, 'install.log')
  await writeFile(logPath, '[preflight] ok\n[step] Copy app\n')
  let installerArgs = null
  try {
    const prep = plugin.createPreparation(setupOptions({
      env: { LOCALAPPDATA: base },
      tempBase: () => root,
      readLocation: async () => undefined,
      fetch: releaseFetcher(),
      extract: makeExtractor(),
      spawnInstall: (python, args) => {
        installerArgs = args
        const child = fakeChild()
        queueMicrotask(async () => {
          await onSpawn(logPath)
          child.finish(0)
        })
        return child
      },
    }))
    prep.prepare()
    const state = await waitFor(() => {
      const now = prep.snapshot()
      return (now.phase === 'cancelled' || now.phase === 'failed') ? now : undefined
    }, 'the installer exit outcome')
    return { state, installerArgs, base, root }
  } catch (error) {
    await rm(base, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

async function caseMasterWindowCancel() {
  const { state, installerArgs, base, root } = await runNoLocationAfterExit(async () => {})
  try {
    assert.equal(state.phase, 'cancelled', 'a cancel in the installer window is cancelled')
    assert.deepEqual(installerArgs, ['install.py'], 'install.py runs without flags')
    assert.ok(state.steps.every(step =>
      step.status === 'complete' || step.status === 'cancelled'),
    'no step pretends to keep running')
    for (let i = 0; i < 100 && (await readdir(root)).length; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.deepEqual(await readdir(root), [], 'the temporary folder is removed')
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseMasterServiceDidNotStart() {
  const { state, base } = await runNoLocationAfterExit(async (logPath) => {
    await appendFile(logPath, '[step] Launch the service\n')
  })
  try {
    assert.equal(state.phase, 'failed', 'a launch line without location.json fails')
    assert.match(state.message, /did not start/, 'the startup failure is named')
    assert.match(state.message, /install\.log/, 'the log path is named')
    const verify = state.steps.find(step => step.kind === 'verify')
    assert.equal(verify.status, 'failed', 'the verify step is marked failed')
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseMasterNonZeroExit() {
  const { base, root } = await makeTempRoot()
  try {
    const prep = plugin.createPreparation(setupOptions({
      env: { LOCALAPPDATA: base },
      tempBase: () => root,
      fetch: releaseFetcher(),
      extract: makeExtractor(),
      spawnInstall: () => {
        const child = fakeChild()
        queueMicrotask(() => child.finish(1))
        return child
      },
    }))
    prep.prepare()
    const state = await waitFor(() => {
      const now = prep.snapshot()
      return now.phase === 'failed' ? now : undefined
    }, 'the non-zero installer exit')
    assert.match(state.message, /exited with code 1/, 'the exit code is named')
    const verify = state.steps.find(step => step.kind === 'verify')
    assert.equal(verify.status, 'failed', 'the verify step is marked failed')
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseMasterLauncherScript() {
  assert.equal(plugin.parseLaunchCode('noise\nCODE:0\n'), 0, 'CODE:0 is parsed')
  assert.equal(plugin.parseLaunchCode('CODE:3\n'), 3, 'CODE:3 is parsed')
  assert.equal(plugin.parseLaunchCode('CODE:-1\n'), -1, 'a negative code is parsed')
  assert.equal(plugin.parseLaunchCode('no code here'), null, 'no CODE means null')
  const scripts = plugin.buildInstallerLaunch(
    { command: 'py', args: ['-3.11'] }, ['install.py'], 'C:\\setup\\root',
    'C:\\setup\\wait.cmd')
  assert.match(scripts.cmd, /^@echo off\r\n/, 'the wrapper is a batch file')
  assert.match(scripts.cmd, /chcp 65001/, 'the code page is set')
  assert.match(scripts.cmd, /cd \/d "C:\\setup\\root"/, 'install.py runs in its root')
  assert.match(scripts.cmd, /py -3\.11 install\.py/, 'the installer runs without flags')
  assert.match(scripts.cmd, /exit \/b %ERRORLEVEL%/, 'the real code is returned')
  assert.match(scripts.ps1, /Start-Process/, 'the poller starts a process')
  assert.match(scripts.ps1, /-PassThru/, 'the poller gets the process handle')
  assert.match(scripts.ps1, /HasExited/, 'the poller waits by polling')
  assert.match(scripts.ps1, /WaitForExit\(5000\)/, 'the final wait is bounded')
  assert.match(scripts.ps1, /CODE:/, 'the code line is printed')
  assert.ok(!/-Wait\b/.test(scripts.ps1), 'the poller never waits on descendants')
  for (const flag of ['--models', '--model', '--target', '--input-device']) {
    assert.ok(!scripts.cmd.includes(flag), `no ${flag} in the wrapper`)
  }
}


const WINDOWS_DRIVE = /(?:^|[^A-Za-z0-9+.-])[A-Za-z]:[\\/]/m
const UNIX_HOME = /(?:^|[^A-Za-z0-9])[\\/](?:Users|home)[\\/]/m
const TOKEN_VALUE = /\btoken\s*[:=]\s*['"]([^'"]{8,})['"]/i
const CYRILLIC = /[\u0400-\u04FF]/
const ASCII_FILES = ['index.js', 'client.js', 'selftest.mjs', 'cordis.patch.yml', 'package.json']
const PUBLIC_FILES = ['index.js', 'client.js', 'cordis.patch.yml', 'locale/en.json', 'locale/ru.json',
  'icon.svg', 'README.md', 'README.ru.md', 'LICENSE', 'CHANGELOG.md', 'package.json',
  'docs/DETAIL.md', 'docs/DETAIL.ru.md', 'docs/preview.svg']

async function casePublicManifest() {
  const manifest = JSON.parse(await readFile(join(PLUGIN_ROOT, 'package.json'), 'utf8'))
  assert.equal(manifest.name, '@formamindpro/dsh-vibeforma', 'the public npm name')
  assert.match(manifest.version, /^1\.\d+\.\d+$/, 'a 1.x public version')
  assert.equal(manifest.private, undefined, 'the package is not private')
  assert.equal(manifest.license, 'MIT', 'the package license')
  assert.deepEqual(manifest.os, ['win32'], 'Windows only')
  assert.equal(manifest.engines.dsh, '>=0.2.2-rc.5 <0.3.0', 'the tested DSH range')
  assert.equal(manifest.repository.url, 'https://github.com/FormaMindPro/dsh-vibeforma',
    'the public repository')
  assert.equal(manifest.repository.directory, undefined,
    'the package sits at the repository root')
  assert.deepEqual(manifest.exports, {
    '.': './index.js',
    './client': './client.js',
    './locale/*.json': './locale/*.json',
    './icon': './icon.svg',
  }, 'the exported entry points')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml', 'the bundle patch')
  assert.deepEqual(manifest.dsh.bundle.platforms, ['win32'],
    'Windows-only at the DSH level, not only in npm')
  assert.deepEqual(manifest.dsh.client, {
    platform: 'web',
    inject: [
      '@deepseek-ai/dsh-api-remotes',
      '@deepseek-ai/dsh-api-session-controller',
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-conversation',
      '@deepseek-ai/dsh-client-ui-primitives',
      '@deepseek-ai/dsh-api-gateway',
      '@deepseek-ai/dsh-client-ui-plugin-manager',
    ],
    external: ['@deepseek-ai/dsh-api-gateway/client'],
  }, 'the chat toolbar client is declared for the web shell, like the stock one')
  assert.deepEqual([...manifest.files].sort(), [
    'CHANGELOG.md', 'LICENSE', 'README.md', 'README.ru.md', 'client.js', 'cordis.patch.yml', 'docs',
    'icon.svg', 'index.js', 'locale/*.json',
  ].sort(), 'the packed file list')
  assert.ok(!manifest.files.includes('endpoint.txt'), 'no endpoint.txt in the package')
  assert.ok(!manifest.files.includes('selftest.mjs'), 'no selftest in the package')
  assert.ok(!manifest.files.some(entry => entry.startsWith('market')), 'no market data in the package')
  for (const language of ['en', 'ru']) {
    const locale = JSON.parse(
      await readFile(join(PLUGIN_ROOT, 'locale', `${language}.json`), 'utf8'))
    assert.ok(locale.meta && String(locale.meta.title || '').trim(),
      `the ${language} title`)
    const description = String((locale.meta && locale.meta.description) || '').trim()
    assert.ok(description.length > 80, `the ${language} description names the capability`)
    assert.ok(description.length < 600, `the ${language} description stays readable in the card`)
    assert.ok(!/<[a-z!/]/i.test(description), `the ${language} description carries no markup`)
    assert.match(String((locale.meta && locale.meta.detail) || ''), /^docs\/DETAIL[^/]*\.md$/,
      `the ${language} detail document is declared`)
    assert.ok(existsSync(join(PLUGIN_ROOT, locale.meta.detail)),
      `the ${language} detail document exists`)
  }
  assert.ok(!CYRILLIC.test(await readFile(join(PLUGIN_ROOT, 'README.md'), 'utf8')),
    'English is the base language of the README')
  assert.ok(CYRILLIC.test(await readFile(join(PLUGIN_ROOT, 'README.ru.md'), 'utf8')),
    'the Russian README is the translation')
  for (const [language, relative] of [['en', 'docs/DETAIL.md'], ['ru', 'docs/DETAIL.ru.md']]) {
    const text = await readFile(join(PLUGIN_ROOT, relative), 'utf8')
    const lines = text.split('\n').map(line => line.trim()).filter(Boolean)
    const image = /^!\[([^\]]+)\]\(([^)]+)\)$/.exec(lines[0])
    assert.ok(image, `the ${language} detail document opens with one image with alt text`)
    assert.ok(image[1].trim().length > 10, `the ${language} image alt text is meaningful`)
    assert.ok(existsSync(join(PLUGIN_ROOT, 'docs', image[2])),
      `the ${language} image sits beside its document`)
    assert.ok(language === 'ru' || !CYRILLIC.test(image[1]),
      'the English alt text is English')
    assert.ok(lines.length > 4, `the ${language} detail document describes the plugin`)
    assert.ok(text.length < 4000, `the ${language} detail document stays a page, not a manual`)
    assert.match(text, /https:\/\/vibeforma\.pro\//,
      `the ${language} detail document links the app site`)
    assert.match(text, /github\.com\/FormaMindPro\/vibeforma/,
      `the ${language} detail document links the app sources`)
    assert.ok(language === 'ru' || !CYRILLIC.test(text),
      'English is the base language of the detail document')
  }
  const patch = await readFile(join(PLUGIN_ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /name: '@formamindpro\/dsh-vibeforma'/,
    'the patch row uses the public package name')
  assert.match(patch, /language: auto/, 'language defaults to auto')
  assert.match(patch, /command: powershell\.exe/, 'the MCP launcher runs through PowerShell')
  assert.match(patch, /location\.json/, 'the MCP launcher reads the app location')
  assert.match(patch, /install_dir/, 'the MCP launcher follows a custom install folder')
  assert.match(patch, /'mcp\.cmd'/, 'the MCP launcher starts mcp.cmd')
  assert.match(patch, /failOnStartupError: false/, 'a missing launcher never blocks startup')
  assert.ok(!WINDOWS_DRIVE.test(patch), 'no absolute Windows path in the patch')
}

async function casePublicFilesPortable() {
  for (const relative of PUBLIC_FILES) {
    const file = join(PLUGIN_ROOT, relative)
    assert.ok(existsSync(file), `${relative} exists`)
    const text = await readFile(file, 'utf8')
    assert.ok(!WINDOWS_DRIVE.test(text), `${relative} has no absolute Windows path`)
    assert.ok(!UNIX_HOME.test(text), `${relative} has no user home path`)
    const token = TOKEN_VALUE.exec(text)
    assert.equal(token, null, `${relative} carries no token value`)
  }
  const readme = await readFile(join(PLUGIN_ROOT, 'README.md'), 'utf8')
  assert.ok(!readme.includes('endpoint.txt'), 'the public README does not name endpoint.txt')
  for (const relative of ASCII_FILES) {
    const bytes = await readFile(join(PLUGIN_ROOT, relative))
    assert.ok(bytes.every(byte => byte < 0x80), `${relative} is ASCII`)
  }
}

async function caseMarketIndex() {
  const manifest = JSON.parse(await readFile(join(PLUGIN_ROOT, 'package.json'), 'utf8'))
  const market = JSON.parse(
    await readFile(join(PLUGIN_ROOT, 'market', 'index.json'), 'utf8'))
  assert.equal(market.format, 1, 'market index format 1')
  assert.ok(market.title && String(market.title.en || '').trim(), 'the index title')
  assert.ok(Array.isArray(market.plugins) && market.plugins.length === 1,
    'one plugin in the index')
  const entry = market.plugins[0]
  assert.equal(entry.name, manifest.name, 'the index name matches the manifest')
  assert.ok(entry.title && String(entry.title.en || '').trim(), 'the plugin title')
  assert.ok(entry.description && String(entry.description.en || '').trim(),
    'the plugin description')
  assert.equal(entry.icon, 'icons/vibeforma.svg', 'the relative icon path')
  assert.equal(entry.repository.url, manifest.repository.url, 'the repository URL')
  const current = entry.versions.find(item => item.version === manifest.version)
  assert.ok(current, 'the index lists the package version')
  assert.ok(entry.versions.length >= 1, 'at least one published version')
  const version = current
  assert.equal(version.version, manifest.version, 'the index version matches the package')
  assert.equal(version.source.type, 'npm', 'the npm source')
  assert.equal(version.engines.dsh, manifest.engines.dsh, 'the same DSH range')
  assert.ok(Number.isInteger(version.publishTimestamp), 'Unix seconds for the publish time')
  const icon = await readFile(join(PLUGIN_ROOT, 'market', 'icons', 'vibeforma.svg'))
  assert.ok(icon.length <= 256 * 1024, 'the icon is within the 256 KiB limit')
  const rootIcon = await readFile(join(PLUGIN_ROOT, 'icon.svg'))
  assert.deepEqual(icon, rootIcon, 'the market icon is a copy of icon.svg')
  const iconText = icon.toString('utf8')
  assert.match(iconText, /^<svg[\s>]/, 'the icon is SVG')
  for (const color of ['#5145E5', '#683EE6', '#7F38E8', '#FFFFFF']) {
    assert.ok(iconText.toLowerCase().includes(color.toLowerCase()),
      `the icon carries ${color}`)
  }
}

const HTML_401 = '<!DOCTYPE HTML>\n<html lang="en">\n'
  + '<head><meta charset="utf-8"><title>Error response</title></head>\n'
  + '<body><h1>Error response</h1><p>Error code: 401</p>'
  + '<p>Message: missing or wrong token.</p></body></html>'

/** A location.json in a temp base, with the config file it names. */
async function writeLocation(dir, { port, configPath, token }) {
  const appDir = join(dir, 'VibeForma')
  await mkdir(appDir, { recursive: true })
  if (configPath && token !== undefined) {
    await mkdir(dirname(configPath), { recursive: true })
    await writeFile(configPath, JSON.stringify({ http_token: token }))
  }
  await writeFile(join(appDir, 'location.json'), JSON.stringify({
    schema: 2,
    port,
    api: 'on',
    base_url: `http://127.0.0.1:${port}/v1`,
    install_dir: join(dir, 'app'),
    config: configPath || '',
  }))
}

async function caseTokenMissingConfig() {
  const dir = await makeBase()
  try {
    const missing = join(dir, 'gone', 'config.json')
    await writeLocation(dir, { port: 9123, configPath: missing })
    await withCase({
      routes: { 'GET /capabilities': { status: 401, body: HTML_401 } },
      env: { LOCALAPPDATA: dir },
      config: {},
      async run({ host }) {
        const provider = assertOneConnection(host)
        await waitPhase(provider, 'failed')
        const state = provider.preparation.snapshot()
        assert.match(state.message, /needs its API token/, 'the refusal names the token')
        assert.match(state.message, /is missing/, 'the missing app config is named')
        assert.ok(!/<|DOCTYPE/i.test(state.message), 'no markup reaches the message')
        assert.ok(!state.message.includes('color-scheme'), 'no page styles reach the message')
        assert.match(state.message, /Restart VibeForma|set "token"/,
          'the message names the next action')
        assert.equal(plugin.summarizeBody(HTML_401), 'missing or wrong token.',
          'an HTML error page is reduced to its message')
        assert.equal(plugin.summarizeBody('{ not json'), '{ not json',
          'a plain body is kept as text')
      },
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseTokenRefreshed() {
  const dir = await makeBase()
  try {
    const configPath = join(dir, 'app', 'config.json')
    await writeLocation(dir, { port: 9123, configPath, token: 'old-token' })
    let attempts = 0
    const capabilities = async () => {
      attempts += 1
      if (attempts === 1) {
        // The app restarted between the two probes and regenerated its token.
        await writeFile(configPath, JSON.stringify({ http_token: 'new-token' }))
        return { status: 401, body: HTML_401 }
      }
      return { status: 200, body: capabilitiesBody('whisper', 'large-v3-turbo') }
    }
    await withCase({
      routes: { 'GET /capabilities': capabilities },
      env: { LOCALAPPDATA: dir },
      config: {},
      async run({ host, fake }) {
        const provider = assertOneConnection(host)
        await waitPhase(provider, 'ready')
        const probes = fake.calls.filter(call => call.pathname === '/capabilities')
        assert.equal(probes.length, 2, 'one refused probe and one retry')
        assert.equal(probes[0].headers['X-VibeForma-Token'], 'old-token',
          'the first probe uses the published token')
        assert.equal(probes[1].headers['X-VibeForma-Token'], 'new-token',
          'the retry uses the refreshed token')
      },
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseTokenRejected() {
  const dir = await makeBase()
  try {
    const configPath = join(dir, 'app', 'config.json')
    await writeLocation(dir, { port: 9123, configPath, token: 'stale-token' })
    await withCase({
      routes: { 'GET /capabilities': { status: 401, body: HTML_401 } },
      env: { LOCALAPPDATA: dir },
      config: {},
      async run({ host }) {
        const provider = assertOneConnection(host)
        await waitPhase(provider, 'failed')
        const state = provider.preparation.snapshot()
        assert.match(state.message, /rejected the API token/, 'a wrong token is named')
        assert.match(state.message, /127\.0\.0\.1:9123/, 'the address is named')
        assert.ok(!/DOCTYPE|color-scheme/i.test(state.message), 'no markup reaches the message')
      },
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** One location file for the discovery tests, with the config it names. */
async function writeInstance(dir, name, { port, pid, token, configPath, installDir }) {
  const appDir = join(dir, 'VibeForma')
  await mkdir(appDir, { recursive: true })
  const config = configPath || join(dir, `config-${port}.json`)
  if (token !== undefined) {
    await mkdir(dirname(config), { recursive: true })
    await writeFile(config, JSON.stringify({ http_token: token }))
  }
  await writeFile(join(appDir, name), JSON.stringify({
    schema: 2,
    port,
    api: 'on',
    pid,
    base_url: `http://127.0.0.1:${port}/v1`,
    install_dir: installDir || join(dir, `app-${port}`),
    config,
  }))
}

/** A fetch that answers /health 200 only for the ports named as live. */
function healthFetch(livePorts) {
  const fetchImpl = async (url) => {
    const parsed = new URL(String(url))
    const port = Number(parsed.port)
    if (parsed.pathname === '/health' && livePorts.includes(port)) {
      return makeResponse({ status: 200, body: { ok: true } })
    }
    return makeResponse({ status: 404, body: { ok: false } })
  }
  return fetchImpl
}

async function caseDiscoverySidecarWhenCanonicalDead() {
  const dir = await makeBase()
  try {
    const deadPid = 2147483647
    await writeInstance(dir, 'location.json', {
      port: 9301, pid: deadPid, token: 'canon-token', installDir: join(dir, 'installed'),
    })
    await writeInstance(dir, 'location.4242.json', {
      port: 9302, pid: process.pid, token: 'side-token', installDir: join(dir, 'dev'),
    })
    const found = await plugin.readLocation({ LOCALAPPDATA: dir }, healthFetch([9302]))
    assert.ok(found, 'a live sidecar is discovered')
    assert.equal(found.base, 'http://127.0.0.1:9302', 'the live sidecar address is used')
    assert.equal(found.token, 'side-token', 'the live sidecar token is used')
    assert.match(String(found.note || ''), /VibeForma/, 'the other instance is reported')
    assert.ok(String(found.note || '').includes(join(dir, 'dev')),
      'the used install folder is named')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseDiscoveryPrefersCanonical() {
  const dir = await makeBase()
  try {
    await writeInstance(dir, 'location.json', {
      port: 9311, pid: process.pid, token: 'canon-token', installDir: join(dir, 'installed'),
    })
    await writeInstance(dir, 'location.5252.json', {
      port: 9312, pid: process.pid, token: 'side-token', installDir: join(dir, 'dev'),
    })
    const found = await plugin.readLocation({ LOCALAPPDATA: dir }, healthFetch([9311, 9312]))
    assert.ok(found, 'a live instance is discovered')
    assert.equal(found.base, 'http://127.0.0.1:9311', 'the canonical instance wins')
    assert.equal(found.token, 'canon-token', 'the canonical token is used')
    assert.equal(found.note, undefined, 'no other-instance note when canonical is used')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseDiscoveryReusedPidSkipsForeign() {
  const dir = await makeBase()
  try {
    await writeInstance(dir, 'location.json', {
      port: 9321, pid: process.pid, token: 'canon-token', installDir: join(dir, 'installed'),
    })
    await writeInstance(dir, 'location.6262.json', {
      port: 9322, pid: process.pid, token: 'side-token', installDir: join(dir, 'dev'),
    })
    const found = await plugin.readLocation({ LOCALAPPDATA: dir }, healthFetch([9322]))
    assert.ok(found, 'the live candidate is discovered')
    assert.equal(found.base, 'http://127.0.0.1:9322',
      'a live pid whose /health is foreign is skipped')
    assert.equal(found.token, 'side-token', 'the live candidate token is used')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseDiscoveryRejectsBadConfig() {
  const dir = await makeBase()
  try {
    await writeInstance(dir, 'location.json', {
      port: 9331, pid: process.pid, installDir: join(dir, 'installed'),
      configPath: join(dir, 'gone', 'config.json'),
    })
    await writeInstance(dir, 'location.7272.json', {
      port: 9332, pid: process.pid, token: '', installDir: join(dir, 'empty'),
    })
    await writeInstance(dir, 'location.8282.json', {
      port: 9333, pid: process.pid, token: 'good-token', installDir: join(dir, 'good'),
    })
    const found = await plugin.readLocation({ LOCALAPPDATA: dir }, healthFetch([9331, 9332, 9333]))
    assert.ok(found, 'a live candidate is discovered')
    assert.equal(found.base, 'http://127.0.0.1:9333',
      'a missing config and an empty token are both rejected')
    assert.equal(found.token, 'good-token', 'the usable token is used')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseToolDefinitions() {
  const tools = plugin.toolDefinitions({})
  assert.equal(tools.length, 2, 'two agent tools are declared')
  assert.deepEqual(tools.map(tool => tool.name),
    ['vibeforma_transcribe_folder', 'vibeforma_write_subtitles'])
  for (const tool of tools) {
    assert.ok(tool.description.length > 80, `${tool.name}: a real description`)
    assert.ok(!/[\u0400-\u04FF]/.test(tool.description), `${tool.name}: English only`)
    assert.equal(tool.parameters.type, 'object', `${tool.name}: JSON schema root`)
    assert.ok(Array.isArray(tool.parameters.required), `${tool.name}: required list`)
    assert.ok(tool.parameters.required.length > 0, `${tool.name}: a required argument`)
    assert.equal(tool.parameters.additionalProperties, false)
    assert.equal(typeof tool.execute, 'function', `${tool.name}: executable`)
  }
  assert.deepEqual(tools[0].parameters.properties.format.enum, ['txt', 'srt', 'vtt', 'json'])
  assert.ok(/folder/i.test(tools[0].parameters.properties.folder.description))
  assert.deepEqual(tools[1].parameters.properties.format.enum, ['srt', 'vtt', 'txt', 'json'])
  assert.ok(/file/i.test(tools[1].parameters.properties.path.description))
}

async function caseToolRegistration() {
  const registered = []
  const disposed = []
  const scope = {
    tools: {
      register(definition) {
        registered.push(definition)
        return () => { disposed.push(definition.name) }
      },
    },
    effect(fn) {
      const dispose = fn()
      assert.equal(typeof dispose, 'function', 'the effect returns its cleanup')
      return dispose
    },
  }
  const ctx = {
    inject(deps, callback) {
      assert.deepEqual(deps, ['tools'], 'the tool registry is requested by name')
      callback(scope)
    },
  }
  plugin.registerTools(ctx, {})
  assert.deepEqual(registered.map(tool => tool.name),
    ['vibeforma_transcribe_folder', 'vibeforma_write_subtitles'])
  assert.equal(disposed.length, 0, 'nothing is disposed while the plugin lives')
  const second = []
  plugin.registerTools({ inject(deps, callback) {
    callback({ tools: { register(definition) { second.push(definition.name); return () => {} } },
      effect(fn) { fn() } })
  } }, {})
  assert.equal(second.length, 0, 'a second row does not register the same names twice')
}

function toolServer(state) {
  return createServer((request, response) => {
    const send = (status, body, type = 'application/json') => {
      response.writeHead(status, { 'content-type': type })
      response.end(body)
    }
    if (request.method === 'POST' && request.url === '/jobs') {
      let raw = ''
      request.on('data', chunk => { raw += chunk })
      request.on('end', () => {
        state.requests.push(JSON.parse(raw))
        send(200, JSON.stringify({ job_id: 'job-1' }))
      })
      return
    }
    if (request.url === '/jobs/job-1') {
      send(200, JSON.stringify({ job_id: 'job-1', state: 'done' }))
      return
    }
    if (request.url === '/jobs/job-1/result?format=srt') {
      send(200, '1\n00:00:00,000 --> 00:00:01,500\nFirst line\n\n'
        + '2\n00:00:02,000 --> 00:00:03,000\nSecond line\n', 'text/plain')
      return
    }
    if (request.url === '/jobs/job-1/result?format=vtt') {
      send(200, 'WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nFirst line\n\n'
        + '00:00:02.000 --> 00:00:03.000\nSecond line\n', 'text/plain')
      return
    }
    send(404, JSON.stringify({ ok: false, error: 'no such address' }))
  })
}

async function caseFolderTranscription() {
  const dir = await mkdtemp(join(tmpdir(), 'vibeforma-tools-'))
  const state = { requests: [] }
  const server = toolServer(state)
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const config = {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    token: 'test-token',
  }
  try {
    await writeFile(join(dir, 'interview.mp4'), 'media bytes', 'utf8')
    await writeFile(join(dir, 'notes.txt'), 'not media', 'utf8')
    await writeFile(join(dir, 'show.mkv'), 'media bytes', 'utf8')
    const first = await plugin.transcribeFolder({ folder: dir, format: 'srt' }, config)
    assert.match(first, /Transcribed 2 of 2 file\(s\)/, 'both media files are transcribed')
    assert.match(first, /interview\.mp4 -> interview\.srt/, 'the first result is named')
    assert.match(first, /show\.mkv -> show\.srt/, 'the second result is named')
    const srt = await readFile(join(dir, 'interview.srt'), 'utf8')
    assert.match(srt, /00:00:00,000 --> 00:00:01,500/, 'srt content is saved beside the source')
    assert.equal(plugin.cueCount(srt), 2, 'two cues are counted')
    assert.equal(state.requests.length, 2, 'one job per media file')
    assert.deepEqual(state.requests[0].formats, ['srt'], 'the job asks for the srt format')
    assert.equal(state.requests[0].path, join(dir, 'interview.mp4'), 'the absolute path is sent')
    assert.equal(state.requests[0].language, '', 'no language means the app default')
    const again = await plugin.transcribeFolder({ folder: dir, format: 'srt' }, config)
    assert.match(again, /skipped {2}interview\.mp4/, 'an existing result is kept')
    const replaced = await plugin.transcribeFolder(
      { folder: dir, format: 'srt', overwrite: true }, config)
    assert.match(replaced, /Transcribed 2 of 2/, 'overwrite rewrites the result')
    const missing = await plugin.transcribeFolder({ folder: join(dir, 'gone') }, config)
    assert.match(missing, /cannot read the folder/, 'a missing folder is named')
  } finally {
    await new Promise(done => server.close(done))
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function caseSubtitleFile() {
  const dir = await mkdtemp(join(tmpdir(), 'vibeforma-subtitles-'))
  const state = { requests: [] }
  const server = toolServer(state)
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const config = {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    token: 'test-token',
  }
  try {
    const media = join(dir, 'talk.mp4')
    await writeFile(media, 'media bytes', 'utf8')
    await writeFile(join(dir, 'notes.txt'), 'plain text', 'utf8')
    const saved = await plugin.writeSubtitles({ path: media }, config)
    assert.match(saved, /Saved .*talk\.srt \(2 cues\)/, 'the saved path and cue count are named')
    assert.ok(existsSync(join(dir, 'talk.srt')), 'the subtitle file sits beside the source')
    const kept = await plugin.writeSubtitles({ path: media }, config)
    assert.match(kept, /already exists; pass overwrite/, 'an existing target is kept')
    const custom = await plugin.writeSubtitles(
      { path: media, output: join(dir, 'custom.vtt'), overwrite: true, format: 'vtt' }, config)
    assert.match(custom, /Saved .*custom\.vtt/, 'an explicit output path is used')
    const wrong = await plugin.writeSubtitles({ path: join(dir, 'notes.txt') }, config)
    assert.match(wrong, /does not accept \.txt/, 'a non-media file is refused')
    assert.equal((await plugin.writeSubtitles({ path: join(dir, 'gone.mp4') }, config)).includes('cannot read'), true)
    assert.equal(
      plugin.resultPathFor(join('media', 'a.b.mp4'), 'srt'),
      join('media', 'a.b.srt'),
      'the result keeps the stem and changes only the extension')
  } finally {
    await new Promise(done => server.close(done))
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** The app's max_record_s becomes the chat limit; unusable values keep the stock 120 s. */
async function caseRecordingLimit() {
  assert.equal(plugin.recordingLimitFromConfig(undefined), 120, 'no config keeps 120 s')
  assert.equal(plugin.recordingLimitFromConfig({}), 120, 'a config without the key keeps 120 s')
  assert.equal(plugin.recordingLimitFromConfig({ max_record_s: 0 }), 120, 'zero is not a limit')
  assert.equal(plugin.recordingLimitFromConfig({ max_record_s: 'nope' }), 120, 'text is not a limit')
  assert.equal(plugin.recordingLimitFromConfig({ max_record_s: 300 }), 300, 'the slider value is read as is')
  assert.equal(plugin.recordingLimitFromConfig({ max_record_s: '45' }), 45, 'a numeric string is read')
  assert.equal(plugin.recordingLimitFromConfig({ max_record_s: 12.6 }), 13, 'a fraction rounds up')
  assert.equal(plugin.recordingLimitFromConfig({ max_record_s: 100000 }), 21600, 'the app ceiling clamps')
}

async function caseClientModule() {
  const source = await readFile(join(PLUGIN_ROOT, 'client.js'), 'utf8')
  assert.ok(source.includes('id:`@formamindpro/dsh-vibeforma`'),
    'the artifact is registered under this package name')
  assert.ok(!source.includes('addEventListener(`blur`,blur)'),
    'the toolbar no longer cancels on window blur')
  assert.ok(!source.includes('addEventListener(`visibilitychange`,visibility)'),
    'the toolbar no longer cancels on a hidden page')
  assert.ok(!source.includes('removeEventListener(`blur`,blur)'),
    'the blur cleanup is gone with the listener')
  assert.ok(source.includes('conversation.input.activity'),
    'the stock toolbar cell is still registered')
  assert.ok(source.includes('Vendored from @deepseek-ai/dsh-experimental-client-ui-voice-input'),
    'the vendored source is attributed')
  const limits = plugin.recordLimitsFor(180)
  assert.equal(limits.maxDurationSeconds, 180, 'the app value is the duration')
  assert.equal(limits.maxAudioBytes, 180 * 32000 + 4096, 'the byte cap covers the WAV')
  assert.equal(plugin.recordLimitsFor(1).maxAudioBytes, 4 * 1024 * 1024,
    'a short limit keeps the stock floor')
  assert.equal(plugin.recordLimitsFor(600).maxAudioBytes, 600 * 32000 + 4096,
    'a long limit lifts the byte cap')
  const live = { config: { maxDurationSeconds: 120, maxAudioBytes: 1 } }
  assert.equal(plugin.applyRecordLimit({ get: () => live }, 180), true,
    'the live controller takes the app limit')
  assert.equal(live.config.maxDurationSeconds, 180, 'the toolbar sees 180 s')
  assert.equal(live.config.maxAudioBytes, 180 * 32000 + 4096, 'the byte cap follows')
  assert.equal(plugin.applyRecordLimit({ get: () => undefined }, 60), false,
    'a missing controller is reported, not thrown')
  assert.equal(plugin.applyRecordLimit({ get: () => { throw new Error('nope') } }, 60), false,
    'a broken lookup is reported, not thrown')
  const frozen = { config: Object.freeze({ maxDurationSeconds: 120, maxAudioBytes: 1 }) }
  assert.equal(plugin.applyRecordLimit({ get: () => frozen }, 60), false,
    'a frozen controller config is reported, not thrown')
}

const CASES = [
  ['the vendored toolbar keeps the chat cell and drops the blur cancel',
    caseClientModule],
  ['the app max_record_s is the chat limit, with the stock 120 s kept as fallback',
    caseRecordingLimit],
  ['one connection, location.json auto-read, no engine/model in /jobs', caseAutoLocation],
  ['manual 127.0.0.1:port address', caseManualAddress],
  ['named refusal instead of a substituted engine', caseNamedRefusal],
  ['loading keeps the previous snapshot', caseLoadingKeepsSnapshot],
  ['a stopped service is named', caseServiceNotStarted],
  ['a 401 with no readable token names the missing config, not HTML', caseTokenMissingConfig],
  ['a 401 is retried once with the token re-read from location.json', caseTokenRefreshed],
  ['a 401 with a stale token names the rejected token', caseTokenRejected],
  ['a dead canonical pid falls back to a live sidecar', caseDiscoverySidecarWhenCanonicalDead],
  ['the canonical location wins when both instances are live', caseDiscoveryPrefersCanonical],
  ['a reused pid with a foreign /health is skipped', caseDiscoveryReusedPidSkipsForeign],
  ['a missing config or an empty token is rejected', caseDiscoveryRejectsBadConfig],
  ['SHA256SUMS parsing and the streaming hash', caseMasterSums],
  ['a bad checksum stops before extraction and is named', caseMasterIntegrity],
  ['an installed app is ready without one release byte', caseMasterPicksInstalledApp],
  ['the wizard default 127.0.0.1:8787 is probed', caseMasterDefaultAddress],
  ['cancel kills the child and removes the temporary folder', caseMasterCancel],
  ['a missing Python is named', caseMasterPythonMissing],
  ['a network failure names its DNS reason', caseMasterNoNetwork],
  ['install.py runs without model, target or device flags to ready', caseMasterInstallsToReady],
  ['a cancel in the installer window is cancelled', caseMasterWindowCancel],
  ['a launch line without location.json is a named startup failure',
    caseMasterServiceDidNotStart],
  ['a non-zero installer exit is failed with its code', caseMasterNonZeroExit],
  ['api off after install is switched on, restarted and ready', caseMasterFreshInstallOff],
  ['a stale published pid is not stopped', caseMasterStalePid],
  ['the launcher polls without -Wait and parses CODE:', caseMasterLauncherScript],
  ['the public manifest is publishable and portable', casePublicManifest],
  ['public files carry no machine paths, tokens or non-ASCII code', casePublicFilesPortable],
  ['the market index and icon are ready', caseMarketIndex],
  ['two agent tools are declared with English schemas', caseToolDefinitions],
  ['the tools register into the host tool registry', caseToolRegistration],
  ['a folder is transcribed and each result is saved beside its source',
    caseFolderTranscription],
  ['subtitles are saved beside the media file', caseSubtitleFile],
]

let failures = 0
for (const [label, run] of CASES) {
  try {
    await run()
    console.log(`ok - ${label}`)
  } catch (error) {
    failures += 1
    console.error(`not ok - ${label}: ${error && error.message ? error.message : error}`)
    if (error && error.stack) console.error(error.stack)
  }
}

if (failures) {
  console.error(`selftest FAILED: ${failures} of ${CASES.length} case(s)`)
  process.exit(1)
}
console.log(`selftest passed: ${CASES.length} cases - one connection, address from `
  + 'location.json or manual IP:port, named refusal, the setup master on stand-in '
  + 'files, and the portable public bundle with its market index')

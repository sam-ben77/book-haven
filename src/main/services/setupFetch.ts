import { createHash } from 'node:crypto'
import { constants, createWriteStream, type BigIntStats } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import type { InventorySource } from '../../shared/databaseSetup'
import { MAX_INVENTORY_BYTES, parseInventory } from './inventory'
import { infoOnlyManifest, parseManifest } from './manifestIndex'

type Progress = (received: number, total: number | null) => void
type Verify = (bytes: Buffer) => void

const WAYBACK = 'https://web.archive.org'
const SNAPSHOT = '20261210000000'
export const SETUP_INVENTORY_URL = 'https://annas-archive.gl/dyn/torrents.json'
export const SETUP_MANIFEST_ORIGIN = 'https://annas-archive.gl/dyn/small_file/torrents/'
const INVENTORY_SHA256 = '19fd1013dbf37f0031f0a0ddde7e0f87ec1dc7a06939e0e2dbfcd794cb3d19dc'
// The repository's independent snapshot, not the Wayback pin. Keep the GitHub
// copy immutable: changing the bundled snapshot also requires reviewing its pin.
export const BUNDLED_INVENTORY_SHA256 = 'a993f4e2cd35a58d49cbbda04909e74599a3fd3a2395198b0170146ed5ec1de2'
export const SNAPSHOT_INVENTORY_URL =
  'https://raw.githubusercontent.com/sam-ben77/book-haven/624f21c696a091ff52a75e3ff9a21eda0999797b/torrents.json'
const METADATA_BTIH = '2eafbb69cd213f597171e73d58fa5b6d162c8248'
const METADATA_SOURCE =
  'https://annas-archive.gl/dyn/small_file/torrents/other_aa/aa_derived_mirror_metadata/aa_derived_mirror_metadata_20260208.torrent'
const METADATA_SHA256 = '85be7c3a4c6e621c188a982c6f95b6cd5ad7d7da053feba07eee46afdfa7dcc0'
const PIN_MAX_BYTES = 32_000_000 // aa_sync.py bootstrap limit
const MANIFEST_MAX_BYTES = 128 * 1024 * 1024 // manifest parser limit
const LIVE_INVENTORY_TIMEOUT_MS = 30_000
const LIVE_MANIFEST_TIMEOUT_MS = 25_000
const PIN_TIMEOUT_MS = 240_000
const MANIFEST_TIMEOUT_MS = 90_000
const MAX_REDIRECTS = 5
const MAX_RETRIES = 2
const MAX_RETRY_WAIT_MS = 10_000
const DEFAULT_COOLDOWN_MS = 60_000
const REDIRECT = new Set([301, 302, 303, 307, 308])
const TRANSIENT = new Set([408, 429, 500, 502, 503, 504])
const MANIFEST_CACHE = 'https://itorrents.net/torrent/'

// Full-string matching avoids URL-parser normalization (including inside a replay).
const MANIFEST_SOURCE =
  /^https:\/\/annas-archive\.gl\/dyn\/small_file\/torrents\/(?:managed_by_aa|other_aa|external)\/[A-Za-z0-9_-][A-Za-z0-9._,-]*\/[A-Za-z0-9_-][A-Za-z0-9._,-]*\.torrent$/
const RAW_REPLAY = /^https:\/\/web\.archive\.org\/web\/[0-9]{14}id_\/(https:\/\/.+)$/
const replay = (source: string, timestamp = SNAPSHOT): string => `${WAYBACK}/web/${timestamp}id_/${source}`
const originalReplaySource = (url: string): string | undefined => {
  const match = RAW_REPLAY.exec(url)
  return match?.[0] === url ? match[1] : undefined
}

interface Endpoint {
  url: string
  source: string
  allowCaptureRedirects?: boolean
  infoOnlyHash?: string
}
const archiveEndpoint = (source: string, timestamp?: string): Endpoint => ({
  url: replay(source, timestamp),
  source,
  allowCaptureRedirects: true
})
const liveEndpoint = (source: string): Endpoint => ({ url: source, source })

/** Exact original torrent resource for either an approved origin URL or its raw Wayback replay. */
export function setupManifestOriginalUrl(input: string): string | undefined {
  if (input.length > 2048) return undefined
  const source = originalReplaySource(input) ?? input
  if (MANIFEST_SOURCE.exec(source)?.[0] === source) return source
}

function manifestEndpoints(input: string, hash: string): Endpoint[] {
  const source = setupManifestOriginalUrl(input)
  if (!source) throw new Error('Unapproved setup manifest URL.')
  // The hash cache is an independent, HTTPS-only source. Its untrusted bytes
  // receive the same infohash and structural checks as the original manifest.
  const cache = { ...liveEndpoint(`${MANIFEST_CACHE}${hash.toUpperCase()}.torrent`), infoOnlyHash: hash }
  return input === source
    ? [liveEndpoint(source), archiveEndpoint(source), cache]
    : [{ url: input, source, allowCaptureRedirects: true }]
}

function checkDigest(bytes: Buffer, expected: string, label: string): void {
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error(`Setup ${label} SHA-256 mismatch.`)
  }
}
const verifyLiveInventory: Verify = (bytes) => {
  parseInventory(bytes)
}
const verifyInventory: Verify = (bytes) => {
  checkDigest(bytes, INVENTORY_SHA256, 'inventory')
  verifyLiveInventory(bytes)
}
const verifySnapshot: Verify = (bytes) => {
  checkDigest(bytes, BUNDLED_INVENTORY_SHA256, 'bundled inventory snapshot')
  verifyLiveInventory(bytes)
}
const hasCode = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === code

function discard(response: Response): void {
  void response.body?.cancel().catch(() => undefined)
}

const cooldowns = new Map<string, { status: number; until: number }>()

class SetupHttpError extends Error {
  constructor(
    status: number,
    readonly retryAt?: number
  ) {
    super(
      `Setup download failed (HTTP ${status}).${retryAt ? ' The source is rate limited; try again later.' : ''}`
    )
  }
}

export function setupRateLimitedUntil(error: unknown): number | undefined {
  if (error instanceof SetupHttpError) return error.retryAt
  if (error instanceof Error && error.cause instanceof AggregateError) {
    const times = error.cause.errors
      .map(setupRateLimitedUntil)
      .filter((time): time is number => time !== undefined)
    if (times.length) return Math.max(...times)
  }
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER - Date.now())
  const date = Date.parse(value)
  if (Number.isFinite(date)) return Math.max(0, date - Date.now())
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}

async function fetchResponse(endpoint: Endpoint, signal: AbortSignal): Promise<Response> {
  let url = endpoint.url
  let redirects = 0,
    retries = 0
  const origin = new URL(url).origin
  for (;;) {
    signal.throwIfAborted()
    const blocked = cooldowns.get(origin)
    if (blocked && blocked.until > Date.now()) throw new SetupHttpError(blocked.status, blocked.until)
    cooldowns.delete(origin)
    const response = await fetch(url, { redirect: 'manual', credentials: 'omit', signal })
    if (signal.aborted || response.redirected || (response.url && response.url !== url)) {
      discard(response)
      signal.throwIfAborted()
      throw new Error('Unexpected setup download URL.')
    }
    if (response.status === 200) return response
    discard(response)
    if (TRANSIENT.has(response.status)) {
      const retryAfter = retryAfterMs(response.headers.get('retry-after'))
      const ms = Math.max(1000 * 2 ** retries, retryAfter ?? 0)
      const canRetry = retries < MAX_RETRIES && ms <= MAX_RETRY_WAIT_MS
      const rateLimited = response.status === 429 || (response.status === 503 && retryAfter !== undefined)
      const retryAt = rateLimited
        ? Date.now() + (canRetry ? ms : Math.max(DEFAULT_COOLDOWN_MS, ms))
        : undefined
      if (retryAt !== undefined) cooldowns.set(origin, { status: response.status, until: retryAt })
      if (!canRetry) throw new SetupHttpError(response.status, retryAt)
      retries++
      await wait(ms, signal)
      if (retryAt !== undefined) {
        // A timer can wake before the wall-clock deadline. Finish this backoff
        // before rechecking the shared cooldown, rather than rejecting our own retry.
        let remaining: number
        while ((remaining = retryAt - Date.now()) > 0) {
          await wait(Math.min(remaining, MAX_RETRY_WAIT_MS), signal)
        }
      }
      continue
    }
    if (!REDIRECT.has(response.status)) throw new SetupHttpError(response.status)
    if (redirects++ === MAX_REDIRECTS) throw new Error('Too many setup download redirects.')
    const location = response.headers.get('location') ?? ''
    const next = location.startsWith('/web/') ? `${WAYBACK}${location}` : location
    // Wayback can resolve the selector timestamp to the actual capture. It may not change the resource.
    if (!endpoint.allowCaptureRedirects || originalReplaySource(next) !== endpoint.source)
      throw new Error('Unapproved setup download redirect.')
    url = next
  }
}

async function download(
  endpoint: Endpoint,
  path: string,
  maxBytes: number,
  signal: AbortSignal,
  report: Progress
): Promise<void> {
  const response = await fetchResponse(endpoint, signal)
  try {
    const body = response.body
    if (!body || response.headers.has('content-range'))
      throw new Error('Missing or partial setup download body.')
    const header = response.headers.get('content-length')
    const length = header === null ? null : /^\d+$/.test(header) ? Number(header) : NaN
    if (length !== null && (!Number.isSafeInteger(length) || length > maxBytes)) {
      throw new Error('Setup download exceeds size limit or has an invalid length.')
    }
    // Fetch decodes compressed responses; their wire length is not the number of bytes written.
    const encoding = response.headers.get('content-encoding')?.toLowerCase()
    const total = !encoding || encoding === 'identity' ? length : null
    let received = 0
    const guard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length
        if (received > maxBytes) return callback(new Error('Setup download exceeds size limit.'))
        if (total !== null && received > total) return callback(new Error('Setup download length mismatch.'))
        report(received, total)
        callback(null, chunk)
      }
    })
    await pipeline(
      Readable.fromWeb(body as NodeReadableStream),
      guard,
      createWriteStream(path, { flags: 'wx', mode: 0o600 }),
      { signal }
    )
    if (!received || (total !== null && received !== total))
      throw new Error('Empty or truncated setup download.')
  } finally {
    discard(response)
  }
}

function snapshot(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

/** Read a bounded, stable regular file without following a final-path symlink. */
export async function readSetupFile(
  path: string,
  maxBytes: number,
  signal: AbortSignal
): Promise<Buffer | undefined> {
  signal.throwIfAborted()
  const selected = await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (!hasCode(error, 'ENOENT')) throw error
  })
  if (!selected) return undefined
  if (!selected.isFile() || selected.size <= 0n || selected.size > BigInt(maxBytes)) {
    throw new Error('Invalid setup cache file size or type.')
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const file = await open(path, flags)
  try {
    const expected = snapshot(selected)
    const opened = await file.stat({ bigint: true })
    if (!opened.isFile() || snapshot(opened) !== expected) throw new Error('Setup cache file changed.')
    const bytes = Buffer.allocUnsafe(Number(selected.size))
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(
        bytes,
        offset,
        Math.min(bytes.length - offset, 1024 * 1024),
        offset
      )
      if (!bytesRead) throw new Error('Setup cache file changed.')
      offset += bytesRead
    }
    if (
      snapshot(await lstat(path, { bigint: true })) !== expected ||
      snapshot(await file.stat({ bigint: true })) !== expected
    )
      throw new Error('Setup cache file changed.')
    signal.throwIfAborted()
    return bytes
  } finally {
    await file.close()
  }
}

async function inventoryEndpoints(directory: string, hash: string, signal: AbortSignal): Promise<Endpoint[]> {
  const bytes =
    (await readSetupFile(join(directory, 'torrents.json'), PIN_MAX_BYTES, signal)) ??
    (basename(directory) === 'manifests'
      ? await readSetupFile(join(dirname(directory), 'torrents.json'), PIN_MAX_BYTES, signal)
      : undefined)
  if (!bytes)
    throw new Error(
      'No setup source for this infohash. Fetch the pinned inventory or provide a manifest URL.'
    )
  checkDigest(bytes, INVENTORY_SHA256, 'inventory')
  const row = parseInventory(bytes).find((entry) => entry.btih === hash)
  if (!row || row.obsolete || row.partially_broken || !row.url)
    throw new Error('No current setup source for this infohash in the pinned inventory.')
  const source = setupManifestOriginalUrl(row.url)
  if (!source) throw new Error('Unapproved setup manifest URL.')
  return manifestEndpoints(row.url, hash)
}

interface DownloadSpec {
  target: string
  maxBytes: number
  timeoutMs: number
  endpoints: (signal: AbortSignal) => Endpoint[] | Promise<Endpoint[]>
  verify: Verify
  refresh?: boolean
}

async function retrieve(spec: DownloadSpec, caller: AbortSignal, report: Progress): Promise<string> {
  const { target, maxBytes, verify } = spec
  const deadline = new AbortController()
  const signal = AbortSignal.any([caller, deadline.signal])
  const timeoutError = (): DOMException => new DOMException('Setup download timed out.', 'TimeoutError')
  const timer = setTimeout(() => deadline.abort(timeoutError()), spec.timeoutMs)
  try {
    const directory = dirname(target)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!(await lstat(directory)).isDirectory())
      throw new Error('The setup cache is not a regular directory.')
    if (!spec.refresh) {
      const cached = await readSetupFile(target, maxBytes, signal)
      if (cached) {
        verify(cached)
        signal.throwIfAborted()
        report(cached.length, cached.length)
        signal.throwIfAborted()
        return target
      }
    }
    const endpoints = await spec.endpoints(signal)
    const failed: unknown[] = []
    const details: string[] = []
    for (const [index, endpoint] of endpoints.entries()) {
      signal.throwIfAborted()
      if (index) report(0, null)
      const stage = await mkdtemp(join(directory, '.setup-'))
      const attempt = new AbortController()
      const combined = AbortSignal.any([signal, attempt.signal])
      const attemptTimer =
        index < endpoints.length - 1
          ? setTimeout(() => attempt.abort(timeoutError()), LIVE_MANIFEST_TIMEOUT_MS)
          : undefined
      try {
        let temporary = join(stage, 'download')
        try {
          await download(endpoint, temporary, maxBytes, combined, report)
          const bytes = await readSetupFile(temporary, maxBytes, combined)
          if (!bytes) throw new Error('The staged setup download is missing.')
          if (endpoint.infoOnlyHash) {
            const cleaned = infoOnlyManifest(bytes, endpoint.infoOnlyHash)
            temporary = join(stage, 'info-only')
            await writeFile(temporary, cleaned, { flag: 'wx', mode: 0o600, signal: combined })
          } else verify(bytes)
          combined.throwIfAborted()
        } catch (error) {
          signal.throwIfAborted()
          const failure = attempt.signal.aborted ? attempt.signal.reason : error
          failed.push(failure)
          details.push(
            `${new URL(endpoint.url).hostname}: ${failure instanceof Error ? failure.message : 'Unavailable.'}`
          )
          continue
        }
        // Never fall back or overwrite a racing winner on cache publication errors.
        if (spec.refresh) {
          const previous = await lstat(target).catch((error: unknown) => {
            if (!hasCode(error, 'ENOENT')) throw error
          })
          if (previous && !previous.isFile()) throw new Error('Invalid setup cache file type.')
          combined.throwIfAborted()
          await rename(temporary, target)
        } else {
          try {
            await link(temporary, target)
          } catch (error) {
            if (!hasCode(error, 'EEXIST')) throw error
            const winner = await readSetupFile(target, maxBytes, combined)
            if (!winner) throw new Error('The setup cache file changed during publication.')
            verify(winner)
          }
        }
        return target
      } finally {
        clearTimeout(attemptTimer)
        await rm(stage, { recursive: true, force: true, maxRetries: 2 })
      }
    }
    if (failed.length === 1) throw failed[0]
    throw new Error(
      `Could not download the verified torrent manifest. ${details.join(' ')} You can import a local .torrent file in Database.`,
      { cause: new AggregateError(failed) }
    )
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

interface Flight {
  controller: AbortController
  listeners: Set<Progress>
  result: Promise<string>
}
const inFlight = new Map<string, Flight>()

/** Coalesce same-path work, but let callers cancel independently. */
function getSetupFile(spec: DownloadSpec, signal: AbortSignal, onProgress?: Progress): Promise<string> {
  signal.throwIfAborted()
  let flight = inFlight.get(spec.target)
  if (!flight || flight.controller.signal.aborted) {
    const controller = new AbortController()
    const listeners = new Set<Progress>()
    const result = retrieve(spec, controller.signal, (received, total) => {
      for (const notify of listeners) notify(received, total)
    })
    const started = { controller, listeners, result }
    const clear = (): void => {
      if (inFlight.get(spec.target) === started) inFlight.delete(spec.target)
    }
    inFlight.set(spec.target, started)
    void result.then(clear, clear)
    flight = started
  }
  const { controller, listeners, result } = flight
  return new Promise((resolve, reject) => {
    const notify: Progress = (received, total) => {
      try {
        onProgress?.(received, total)
      } catch {
        /* An observer cannot interrupt a shared download. */
      }
    }
    const release = (): void => {
      listeners.delete(notify)
      signal.removeEventListener('abort', abort)
    }
    const abort = (): void => {
      release()
      if (listeners.size) reject(signal.reason)
      else {
        controller.abort(signal.reason)
        // The last subscriber waits for the staged file and stream to be cleaned up.
        const rejectAborted = (): void => reject(signal.reason)
        void result.then(rejectAborted, rejectAborted)
      }
    }
    listeners.add(notify)
    signal.addEventListener('abort', abort, { once: true })
    void result.then(
      (path) => {
        release()
        if (!signal.aborted) resolve(path)
      },
      (error: unknown) => {
        release()
        if (!signal.aborted) reject(error)
      }
    )
  })
}

function failureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error'
  const status = /\(HTTP (\d{3})\)/.exec(error.message)?.[1]
  if (status === '429') return 'too many requests (HTTP 429)'
  if (status) return `HTTP ${status}`
  if (error.name === 'TimeoutError') return 'timed out'
  if (error instanceof TypeError) return 'could not be reached'
  return error.message.replace(/\.$/, '')
}

interface InventoryFile {
  path: string
  source: Exclude<InventorySource, 'existing'>
  sha256?: string
}
type InventoryAttempt = Omit<InventoryFile, 'path'> & { label: string; read: () => Promise<string> }

/** Prefer current data, then local fallbacks, then independently pinned remote snapshots. */
export async function fetchSetupInventory(
  directory: string,
  signal: AbortSignal,
  onProgress?: Progress,
  bundledInventoryPath?: string
): Promise<InventoryFile> {
  const livePath = resolve(directory, 'torrents.live.json')
  const report: Progress = (received, total) => {
    try {
      onProgress?.(received, total)
    } catch {
      /* Observer only. */
    }
  }
  const local = async (path: string, maxBytes: number, verify: Verify): Promise<string> => {
    const bytes = await readSetupFile(path, maxBytes, signal)
    if (!bytes) throw new Error('Not available.')
    verify(bytes)
    report(bytes.length, bytes.length)
    signal.throwIfAborted()
    return path
  }
  const attempts: InventoryAttempt[] = [
    {
      source: 'live',
      label: 'Live',
      read: () =>
        getSetupFile(
          {
            target: livePath,
            maxBytes: MAX_INVENTORY_BYTES,
            timeoutMs: LIVE_INVENTORY_TIMEOUT_MS,
            endpoints: () => [liveEndpoint(SETUP_INVENTORY_URL)],
            verify: verifyLiveInventory,
            refresh: true
          },
          signal,
          report
        )
    },
    {
      source: 'cached',
      label: 'Last successful download',
      read: () => local(livePath, MAX_INVENTORY_BYTES, verifyLiveInventory)
    }
  ]
  if (bundledInventoryPath)
    attempts.push({
      source: 'bundled',
      label: 'Bundled snapshot',
      sha256: BUNDLED_INVENTORY_SHA256,
      read: () => local(bundledInventoryPath, PIN_MAX_BYTES, verifySnapshot)
    })
  attempts.push(
    {
      source: 'mirror',
      label: 'GitHub snapshot',
      sha256: BUNDLED_INVENTORY_SHA256,
      read: () =>
        getSetupFile(
          {
            target: resolve(directory, 'torrents.snapshot.json'),
            maxBytes: PIN_MAX_BYTES,
            timeoutMs: LIVE_INVENTORY_TIMEOUT_MS,
            endpoints: () => [liveEndpoint(SNAPSHOT_INVENTORY_URL)],
            verify: verifySnapshot
          },
          signal,
          report
        )
    },
    {
      source: 'archive',
      label: 'Wayback snapshot',
      sha256: INVENTORY_SHA256,
      read: () =>
        getSetupFile(
          {
            target: resolve(directory, 'torrents.json'),
            maxBytes: PIN_MAX_BYTES,
            timeoutMs: PIN_TIMEOUT_MS,
            endpoints: () => [archiveEndpoint(SETUP_INVENTORY_URL, '20261210013814')],
            verify: verifyInventory
          },
          signal,
          report
        )
    }
  )
  const failed: unknown[] = []
  const details: string[] = []
  for (const { source, label, sha256, read } of attempts) {
    signal.throwIfAborted()
    if (failed.length) report(0, null)
    try {
      return { path: await read(), source, ...(sha256 ? { sha256 } : {}) }
    } catch (error) {
      signal.throwIfAborted()
      failed.push(error)
      details.push(`${label}: ${failureReason(error)}.`)
    }
  }
  throw new Error(
    `Could not load the torrent inventory. Import a local torrents.json in Database → Local File Imports, or try again later. Project Gutenberg books do not need this inventory. ${details.join(' ')}`,
    {
      cause: new AggregateError(failed)
    }
  )
}

/** Retrieve only .torrent metadata (no peer traffic), verify it, and cache by v1 infohash. */
export async function fetchSetupManifest(
  btih: string,
  directory: string,
  signal: AbortSignal,
  onProgress?: Progress,
  sourceUrl?: string
): Promise<string> {
  signal.throwIfAborted()
  if (btih.length !== 40 || !/^[a-f0-9]{40}$/i.test(btih)) throw new Error('Invalid setup infohash.')
  const hash = btih.toLowerCase()
  const sources = sourceUrl === undefined ? undefined : manifestEndpoints(sourceUrl, hash)
  // Inventory links take precedence, including for a release once used in a
  // reference snapshot. The pinned archive is only a bootstrap fallback.
  const referenceOnly = hash === METADATA_BTIH && sources === undefined
  // The whole-file pin and the inventory's infohash-only policy cannot share
  // a cache or an in-flight request: valid torrent envelopes can differ.
  const target = resolve(directory, referenceOnly ? `${hash}.reference.torrent` : `${hash}.torrent`)
  return getSetupFile(
    {
      target,
      maxBytes: referenceOnly ? PIN_MAX_BYTES : MANIFEST_MAX_BYTES,
      timeoutMs: referenceOnly ? PIN_TIMEOUT_MS : MANIFEST_TIMEOUT_MS,
      endpoints: (signal) =>
        sources ??
        (referenceOnly
          ? [archiveEndpoint(METADATA_SOURCE)]
          : inventoryEndpoints(dirname(target), hash, signal)),
      verify: (bytes) => {
        if (referenceOnly) checkDigest(bytes, METADATA_SHA256, 'metadata manifest')
        parseManifest(bytes, hash)
      }
    },
    signal,
    onProgress
  )
}

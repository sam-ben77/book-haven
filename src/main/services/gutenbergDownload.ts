import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { setTimeout as delay } from 'node:timers/promises'
import { openPromise } from 'yauzl'
import { RetryableTransferError } from './bookTransfer'

// The main website blocks automated clients; this is Project Gutenberg's own mirror for them.
const MIRROR = 'https://gutenberg.pglaf.org/cache/epub'
const REQUEST_INTERVAL_MS = 2000 // Project Gutenberg asks automated clients to wait between requests.
const TIMEOUT_MS = 15 * 60_000
const MAX_EPUB_BYTES = 1024 ** 3
const EPUB_TYPE = 'application/epub+zip'
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])

export interface GutenbergFile {
  size: number
  md5: string
}
type Progress = (percent: number) => void
export interface GutenbergOptions {
  onProgress?: Progress
  fetch?: typeof fetch
  intervalMs?: number
}

let nextRequestAt = 0

async function waitForTurn(intervalMs: number, signal: AbortSignal): Promise<void> {
  const wait = nextRequestAt - Date.now()
  nextRequestAt = Math.max(Date.now(), nextRequestAt) + intervalMs
  if (wait > 0) await delay(wait, undefined, { signal })
}

function discard(response: Response): void {
  void response.body?.cancel().catch(() => undefined)
}

/** Books without images may only have the plain file. */
async function requestEpub(
  number: string,
  signal: AbortSignal,
  options: GutenbergOptions
): Promise<Response> {
  for (const name of [`pg${number}-images-3.epub`, `pg${number}.epub`]) {
    await waitForTurn(options.intervalMs ?? REQUEST_INTERVAL_MS, signal)
    let response: Response
    try {
      response = await (options.fetch ?? fetch)(`${MIRROR}/${number}/${name}`, {
        redirect: 'error',
        credentials: 'omit',
        signal
      })
    } catch (error) {
      signal.throwIfAborted()
      throw new RetryableTransferError(
        'Could not reach Project Gutenberg. Check your connection and retry.',
        { cause: error }
      )
    }
    if (response.status === 200) return response
    discard(response)
    if (response.status === 404) continue
    const message = `Project Gutenberg refused the download (HTTP ${response.status}). Try again later.`
    throw RETRYABLE_STATUS.has(response.status) ? new RetryableTransferError(message) : new Error(message)
  }
  throw new Error('Project Gutenberg has no EPUB file for this book.')
}

async function save(
  response: Response,
  path: string,
  signal: AbortSignal,
  onProgress?: Progress
): Promise<void> {
  const length = Number(response.headers.get('content-length') ?? 0)
  if (!response.body || !Number.isSafeInteger(length) || length < 0 || length > MAX_EPUB_BYTES) {
    discard(response)
    throw new Error('Project Gutenberg sent a missing or oversized file.')
  }
  let received = 0
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length
      if (received > MAX_EPUB_BYTES) {
        callback(new Error('The EPUB file exceeds the size limit.'))
        return
      }
      if (length) onProgress?.(Math.min(100, Math.floor((100 * received) / length)))
      callback(null, chunk)
    }
  })
  try {
    await pipeline(
      Readable.fromWeb(response.body as NodeReadableStream),
      guard,
      createWriteStream(path, { flags: 'wx', mode: 0o600 }),
      { signal }
    )
  } catch (error) {
    signal.throwIfAborted()
    // Local disk errors carry a system call; connection errors do not.
    if (error instanceof Error && ('syscall' in error || received > MAX_EPUB_BYTES)) throw error
    throw new RetryableTransferError('The connection to Project Gutenberg was interrupted.', { cause: error })
  }
}

/** There is no published checksum, so check the container and record a digest for later opens. */
async function inspectEpub(path: string, signal: AbortSignal): Promise<GutenbergFile> {
  const info = await lstat(path)
  if (!info.isFile() || info.size <= 0 || info.size > MAX_EPUB_BYTES)
    throw new Error('The EPUB file has an unexpected size or type.')
  const invalid = 'The downloaded file is not a valid EPUB.'
  const zip = await openPromise(path, { autoClose: false, lazyEntries: true }).catch((error: unknown) => {
    throw new Error(invalid, { cause: error })
  })
  try {
    let isEpub = false
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted()
      if (entry.fileName !== 'mimetype' || entry.uncompressedSize > 64) continue
      const parts: Buffer[] = []
      for await (const chunk of await zip.openReadStreamPromise(entry)) parts.push(chunk as Buffer)
      isEpub = Buffer.concat(parts).toString('latin1').trim() === EPUB_TYPE
      break
    }
    if (!isEpub) throw new Error(invalid)
  } finally {
    zip.close()
  }
  const hash = createHash('md5')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk as Buffer)
  return { size: info.size, md5: hash.digest('hex') }
}

/** Download over HTTPS, without BitTorrent. An existing file is checked and kept, never overwritten. */
export async function downloadGutenbergBook(
  number: string,
  root: string,
  fileName: string,
  caller: AbortSignal,
  options: GutenbergOptions = {}
): Promise<GutenbergFile> {
  caller.throwIfAborted()
  if (!/^[1-9]\d{0,8}$/.test(number) || fileName !== `pg${number}.epub`)
    throw new Error('Invalid Project Gutenberg download.')
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await lstat(root)).isDirectory()) throw new Error('The download folder is not a regular directory.')
  const final = join(root, fileName)
  const existing = await lstat(final).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (existing) return inspectEpub(final, caller)
  const deadline = AbortSignal.timeout(TIMEOUT_MS)
  const signal = AbortSignal.any([caller, deadline])
  const stage = await mkdtemp(join(root, '.gutenberg-'))
  try {
    const response = await requestEpub(number, signal, options)
    const disk = await statfs(root, { bigint: true })
    if (
      disk.bavail * disk.bsize <
      BigInt(Number(response.headers.get('content-length')) || 0) + 32n * 1024n ** 2n
    ) {
      discard(response)
      throw new Error('Not enough free space for the selected file.')
    }
    const temporary = join(stage, 'book.epub')
    await save(response, temporary, signal, options.onProgress)
    const file = await inspectEpub(temporary, signal)
    signal.throwIfAborted()
    await link(temporary, final)
    return file
  } catch (error) {
    caller.throwIfAborted()
    if (deadline.aborted) throw new RetryableTransferError('The transfer timed out.')
    throw error
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined)
  }
}

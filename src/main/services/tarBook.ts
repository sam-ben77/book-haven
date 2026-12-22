import { createWriteStream } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Parser, type ParseEvent } from 'tar'
import { MAX_ARCHIVE_BOOK_BYTES, MAX_BOOK_ARCHIVE_BYTES } from './bookArchiveFormat'

const CHUNK_BYTES = 64 * 1024
const MAX_ENTRIES = 100_000
type TarEntry = Extract<ParseEvent, { type: 'entry' }>['entry']

async function* tarEvents(handle: FileHandle, size: number, signal: AbortSignal): AsyncGenerator<ParseEvent> {
  const parser = new Parser({ strict: true, maxMetaEntrySize: 64 * 1024 })
  for (let offset = 0; offset < size;) {
    signal.throwIfAborted()
    // Body events are views into the chunk, so every read needs its own buffer.
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - offset))
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
    if (!bytesRead) throw new Error('The TAR is truncated.')
    offset += bytesRead
    parser.push(chunk.subarray(0, bytesRead))
    for (let event = parser.next(); event; event = parser.next()) {
      yield event
      if (event.type === 'end') return
    }
  }
  // Only a null block ends the archive before the input does. This reports a truncated body first.
  parser.end()
  while (parser.next()) {
    /* Drain the remaining events. */
  }
  throw new Error('The TAR is missing its end marker.')
}

function checkEntry(entry: TarEntry): void {
  if (entry.ignore || (entry.type !== 'File' && entry.type !== 'OldFile') || entry.linkpath)
    throw new Error('Unsupported TAR entry type.')
  if (!Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > MAX_ARCHIVE_BOOK_BYTES)
    throw new Error('The TAR entry exceeds the supported size limits.')
}

/** Yield the body of the one matching entry, then read on to reject duplicates and truncation. */
async function* memberBody(events: AsyncIterable<ParseEvent>, member: string): AsyncGenerator<Uint8Array> {
  let entries = 0,
    expected = 0,
    bytes = 0
  let matched = false,
    reading = false
  for await (const event of events) {
    if (event.type === 'entry') {
      if (++entries > MAX_ENTRIES) throw new Error('The TAR contains too many entries.')
      reading = event.entry.path === member || event.entry.path === `./${member}`
      if (!reading) continue
      if (matched) throw new Error('More than one TAR entry has the requested name.')
      checkEntry(event.entry)
      matched = true
      expected = event.entry.size
    } else if (event.type === 'body' && reading) {
      bytes += event.data.length
      if (bytes > expected) throw new Error('The TAR entry exceeds its declared size.')
      yield event.data
    }
  }
  if (!matched) throw new Error('The mapped book was not found in the TAR.')
  if (bytes !== expected) throw new Error('The TAR entry is truncated.')
}

/** Read an uncompressed TAR. Never unpack paths or follow links; only stream one regular member. */
export async function extractTarBook(
  archive: string,
  member: string,
  destination: string,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted()
  const handle = await open(archive, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 512 || stat.size > MAX_BOOK_ARCHIVE_BYTES)
      throw new Error('The TAR exceeds the supported size limits.')
    const magic = Buffer.alloc(4)
    if (
      (await handle.read(magic, 0, 4, 0)).bytesRead !== 4 ||
      magic.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b])) ||
      magic.equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))
    ) {
      throw new Error('Only uncompressed TAR wrappers are supported.')
    }
    const body = memberBody(tarEvents(handle, stat.size, signal), member)
    await pipeline(
      Readable.from(body, { objectMode: false }),
      createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
      { signal }
    )
  } finally {
    await handle.close()
  }
}

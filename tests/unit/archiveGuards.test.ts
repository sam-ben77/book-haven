// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import { Header, Parser } from 'tar'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ZipFile } from 'yauzl'
import { extractTarBook } from '../../src/main/services/tarBook'
import { extractZipBook } from '../../src/main/services/zipBook'

const content = Buffer.from('A synthetic archive member.\n')
const signal = (): AbortSignal => new AbortController().signal

let root: string, archive: string, output: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'book-haven-archive-'))
  archive = join(root, 'archive')
  output = join(root, 'output')
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

function tarEntry(path: string, data: Buffer): Buffer {
  const bytes = Buffer.alloc(512 + Math.ceil(data.length / 512) * 512)
  new Header({ path, size: data.length, type: 'File' }).encode(bytes)
  data.copy(bytes, 512)
  return bytes
}

interface ZipMember {
  name: string
  data: Buffer
  flags?: number
  method?: number
  attributes?: number
}
/** A ZIP with one stored member. */
function zip({ name, data, flags = 0, method = 0, attributes = 0 }: ZipMember): Buffer {
  const filename = Buffer.from(name)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(flags, 6)
  local.writeUInt16LE(method, 8)
  local.writeUInt32LE(crc32(data), 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(filename.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50)
  local.copy(central, 6, 4)
  central.writeUInt32LE(attributes, 38)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + filename.length, 12)
  end.writeUInt32LE(local.length + filename.length + data.length, 16)
  return Buffer.concat([local, filename, data, central, filename, end])
}

/** An empty ZIP64 archive whose end record claims the given number of entries. */
function zip64Claiming(entries: number): Buffer {
  const record = Buffer.alloc(56)
  record.writeUInt32LE(0x06064b50)
  record.writeBigUInt64LE(44n, 4)
  record.writeBigUInt64LE(BigInt(entries), 24)
  record.writeBigUInt64LE(BigInt(entries), 32)
  const locator = Buffer.alloc(20)
  locator.writeUInt32LE(0x07064b50)
  locator.writeUInt32LE(1, 16)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(0xffff, 8)
  end.writeUInt16LE(0xffff, 10)
  end.writeUInt32LE(0xffffffff, 12)
  end.writeUInt32LE(0xffffffff, 16)
  return Buffer.concat([record, locator, end])
}

describe('TAR members', () => {
  const extract = (bytes: Buffer): Promise<void> => {
    writeFileSync(archive, bytes)
    return extractTarBook(archive, 'book.txt', output, signal())
  }
  const end = Buffer.alloc(1024)

  it('rejects an empty member', async () => {
    await expect(extract(Buffer.concat([tarEntry('book.txt', Buffer.alloc(0)), end]))).rejects.toThrow(
      'supported size limits'
    )
  })

  it('rejects an archive without the mapped member', async () => {
    await expect(extract(Buffer.concat([tarEntry('other.txt', content), end]))).rejects.toThrow(
      'not found in the TAR'
    )
  })

  it.each([
    ['gzip', '1f8b'],
    ['Zstandard', '28b52ffd']
  ])('rejects a %s wrapper', async (_label, magic) => {
    const bytes = Buffer.alloc(1024)
    bytes.write(magic, 'hex')
    await expect(extract(bytes)).rejects.toThrow('Only uncompressed TAR')
    expect(existsSync(output)).toBe(false)
  })

  it('rejects more than 100,000 entries', { timeout: 30_000 }, async () => {
    const bytes = Buffer.alloc(512 * 100_001, tarEntry('filler', Buffer.alloc(0)))
    await expect(extract(bytes)).rejects.toThrow('too many entries')
  })

  // The parser enforces entry sizes itself; these cover the second check if it ever stops doing so.
  it.each([
    ['repeats', 'exceeds its declared size', (data: Uint8Array) => Buffer.concat([data, data])],
    ['drops', 'entry is truncated', (data: Uint8Array) => data.subarray(1)]
  ])('rejects a member when the parser %s body bytes', async (_label, message, change) => {
    const next = Parser.prototype.next
    vi.spyOn(Parser.prototype, 'next').mockImplementation(function (this: Parser) {
      const event = next.call(this)
      return event?.type === 'body' ? { ...event, data: change(event.data) } : event
    })
    await expect(extract(Buffer.concat([tarEntry('book.txt', content), end]))).rejects.toThrow(message)
  })
})

describe('ZIP members', () => {
  const extract = (bytes: Buffer, member = 'book.txt'): Promise<void> => {
    writeFileSync(archive, bytes)
    return extractZipBook(archive, member, output, signal())
  }
  const book = { name: 'book.txt', data: content }

  it('extracts a stored member', async () => {
    await extract(zip(book))
    expect(readFileSync(output)).toEqual(content)
  })

  it('rejects an archive that claims more than 100,000 entries', async () => {
    await expect(extract(zip64Claiming(100_001))).rejects.toThrow('too many entries')
  })

  it.each([
    ['a missing member', zip(book), 'other.txt', 'not found in the ZIP'],
    ['a directory', zip({ name: 'books/', data: Buffer.alloc(0) }), 'books/', 'not found in the ZIP'],
    ['an empty member', zip({ ...book, data: Buffer.alloc(0) }), 'book.txt', 'supported size limits'],
    ['an encrypted member', zip({ ...book, flags: 1, method: 8 }), 'book.txt', 'Unsupported ZIP'],
    ['an unknown compression method', zip({ ...book, method: 12 }), 'book.txt', 'Unsupported ZIP'],
    ['a DOS directory attribute', zip({ ...book, attributes: 0x10 }), 'book.txt', 'Unsupported ZIP']
  ])('rejects %s without writing output', async (_label, bytes, member, message) => {
    await expect(extract(bytes, member)).rejects.toThrow(message)
    expect(existsSync(output)).toBe(false)
  })

  // The reader enforces entry sizes itself; these cover the second check if it ever stops doing so.
  it.each([
    ['more', 'exceeds its declared size', Buffer.concat([content, content])],
    ['fewer', 'unexpected size', content.subarray(1)]
  ])('rejects a member when the reader delivers %s bytes than declared', async (_label, message, data) => {
    vi.spyOn(ZipFile.prototype, 'openReadStreamPromise').mockResolvedValue(Readable.from([data]) as never)
    await expect(extract(zip(book))).rejects.toThrow(message)
  })
})

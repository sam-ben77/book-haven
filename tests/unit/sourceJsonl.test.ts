// @vitest-environment node
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  sourceFileChunks,
  verifySourceDigest,
  withSourceInput
} from '../../src/main/services/sourceInputFile'
import { readSourceJsonl } from '../../src/main/services/sourceJsonl'

const signal = (): AbortSignal => new AbortController().signal
const MAX_BYTES = 64 * 1024 * 1024

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'book-haven-jsonl-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function fixture(name: string, content: string | Buffer): string {
  const path = join(root, name)
  writeFileSync(path, content)
  return path
}

async function collect<T>(values: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = []
  for await (const value of values) result.push(value)
  return result
}

const readAll = (name: string, content: string | Buffer): Promise<unknown[]> =>
  withSourceInput(fixture(name, content), MAX_BYTES, signal(), (file) =>
    collect(readSourceJsonl(file, signal()))
  )

const RAW = 0
const RLE = 1
const RESERVED = 3
function block(type: number, size: number, data: Buffer, last: boolean): Buffer {
  const header = Buffer.alloc(3)
  header.writeUIntLE((size << 3) | (type << 1) | Number(last), 0, 3)
  return Buffer.concat([header, data])
}
/** A single-segment Zstandard frame with a two-byte content size, which starts at 256. */
function frame(contentSize: number, ...blocks: Buffer[]): Buffer {
  const header = Buffer.from('28b52ffd600000', 'hex')
  header.writeUInt16LE(contentSize - 256, 5)
  return Buffer.concat([header, ...blocks])
}

describe('JSONL records', () => {
  it('rejects other file extensions', async () => {
    await expect(readAll('records.json', '{}')).rejects.toThrow('Select a .jsonl')
  })

  it('joins records across read chunks and skips blank lines of any length', async () => {
    const long = 'x'.repeat(300_000)
    const blank = ' '.repeat(300_000)
    const content = [JSON.stringify({ long }), blank, '{"last":true}', blank].join('\n')
    await expect(readAll('records.jsonl', content)).resolves.toEqual([{ long }, { last: true }])
  })

  it.each([
    ['malformed JSON', Buffer.from('{"a":1}\n{oops}\n')],
    ['invalid UTF-8', Buffer.concat([Buffer.from('{"a":1}\n"'), Buffer.from([0xff]), Buffer.from('"')])]
  ])('names the source line of %s', async (_label, content) => {
    await expect(readAll('records.jsonl', content)).rejects.toThrow('Invalid JSON or UTF-8 at source line 2.')
  })

  it('rejects a terminated record above 8 MiB', async () => {
    const content = `{}\n${' '.repeat(8 * 1024 ** 2 + 1)}\n`
    await expect(readAll('records.jsonl', content)).rejects.toThrow('Source line 2 exceeds 8 MiB.')
  })
})

describe('Zstandard frames', () => {
  it('reads frames with a content checksum', async () => {
    const content = zstdCompressSync('{"a":1}\n', { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
    await expect(readAll('records.jsonl.zst', content)).resolves.toEqual([{ a: 1 }])
  })

  it('reads run-length blocks and explicit content sizes', async () => {
    const json = Buffer.from('{"a":1}\n')
    const content = frame(
      300 + json.length,
      block(RLE, 300, Buffer.from(' '), false),
      block(RAW, json.length, json, true)
    )
    await expect(readAll('records.jsonl.zst', content)).resolves.toEqual([{ a: 1 }])
  })

  it('reads a frame with more than 1,024 blocks', async () => {
    const json = JSON.stringify('y'.repeat(1_098))
    const blocks = [...json].map((char, index) => block(RAW, 1, Buffer.from(char), index === json.length - 1))
    await expect(readAll('records.jsonl.zst', frame(json.length, ...blocks))).resolves.toEqual([
      'y'.repeat(1_098)
    ])
  })

  it.each([
    ['too few bytes for a frame', Buffer.from([0x28, 0xb5])],
    ['an unknown magic number', Buffer.from('{"a":1}')],
    ['a reserved descriptor bit', Buffer.from('28b52ffd0800', 'hex')],
    ['a reserved block type', frame(256, block(RESERVED, 0, Buffer.alloc(0), true))],
    ['an oversized block', frame(256, block(RAW, 128 * 1024 + 1, Buffer.alloc(0), true))],
    ['only skippable frames', Buffer.from('502a4d1800000000', 'hex')],
    ['a skippable frame beyond the end', Buffer.from('502a4d18ff000000', 'hex')]
  ])('rejects %s', async (_label, content) => {
    await expect(readAll('records.jsonl.zst', content)).rejects.toThrow('Invalid or truncated Zstandard')
  })
})

describe('source input files', () => {
  it('accepts only non-empty regular files within the size limit', async () => {
    const read = async (): Promise<string> => 'read'
    const path = fixture('source', 'abc')
    await expect(withSourceInput(path, 3, signal(), read)).resolves.toBe('read')
    await expect(withSourceInput(path, 2, signal(), read)).rejects.toThrow('supported size')
    await expect(withSourceInput(root, MAX_BYTES, signal(), read)).rejects.toThrow('supported size')
    await expect(withSourceInput(fixture('empty', ''), 3, signal(), read)).rejects.toThrow('supported size')
  })

  it('rejects a result when the source changed while it was read', async () => {
    const path = fixture('source', 'abc')
    await expect(
      withSourceInput(path, MAX_BYTES, signal(), async () => appendFileSync(path, 'd'))
    ).rejects.toThrow('changed during verification or import')
  })

  it('verifies the SHA-256 digest of the whole file', async () => {
    const path = fixture('source', 'abc')
    const digest = createHash('sha256').update('abc').digest('hex')
    const verify = (expected: string): Promise<void> =>
      withSourceInput(path, MAX_BYTES, signal(), (file) => verifySourceDigest(file, expected, signal()))
    await expect(verify(digest)).resolves.toBeUndefined()
    await expect(verify('0'.repeat(64))).rejects.toThrow('SHA-256 mismatch')
  })

  it('reports a file that is shorter than its recorded size', async () => {
    const path = fixture('source.zst', Buffer.from([0x28, 0xb5]))
    const handle = await open(path)
    try {
      const file = { path, size: 100, handle, check: async () => undefined }
      await expect(collect(sourceFileChunks(file, signal()))).rejects.toThrow('ended early')
      await expect(collect(readSourceJsonl(file, signal()))).rejects.toThrow('Invalid or truncated Zstandard')
    } finally {
      await handle.close()
    }
  })
})

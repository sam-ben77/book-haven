// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openInventory } from '../../src/main/services/inventory'
import {
  indexManifest,
  inspectLocalManifest,
  lookupManifestArchive,
  lookupManifestMd5,
  lookupManifestPath,
  lookupManifestReleaseMd5,
  lookupUniqueManifestBasename,
  parseManifest,
  prepareTransferManifest,
  readLocalManifest
} from '../../src/main/services/manifestIndex'

type Bencode = string | number | Buffer | Bencode[] | { [key: string]: Bencode }

function encode(value: Bencode): Buffer {
  if (typeof value === 'number') return Buffer.from(`i${value}e`)
  if (typeof value === 'string') return encode(Buffer.from(value))
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value])
  const items = Array.isArray(value)
    ? value.map(encode)
    : Object.entries(value).flatMap(([key, item]) => [encode(key), encode(item)])
  return Buffer.concat([Buffer.from(Array.isArray(value) ? 'l' : 'd'), ...items, Buffer.from('e')])
}

const sha1 = (bytes: Buffer): string => createHash('sha1').update(bytes).digest('hex')
const base = { 'piece length': 16, pieces: 'x'.repeat(20) }
const single = { ...base, name: 'book.txt', length: 3 }
const file = (path: Bencode, extra: Record<string, Bencode> = {}): Bencode => ({ length: 1, path, ...extra })
const multi = (...files: Bencode[]): Record<string, Bencode> => ({ ...base, name: 'root', files })
const inspect = (info: Bencode): ReturnType<typeof inspectLocalManifest> =>
  inspectLocalManifest(encode({ info }))
const prepare = (
  info: Bencode,
  envelope: Record<string, Bencode> = {}
): ReturnType<typeof prepareTransferManifest> =>
  prepareTransferManifest(encode({ ...envelope, info }), sha1(encode(info)))

const md5 = 'abcdef0123456789abcdef0123456789'

describe('manifest parsing', () => {
  it.each(['', 'a'.repeat(39), 'g'.repeat(40)])('rejects %j as an expected infohash', (hash) => {
    expect(() => parseManifest(encode({ info: single }), hash)).toThrow('Invalid expected infohash.')
  })

  it.each([
    ['a zero-padded string length', '01:a'],
    ['a string length without a colon', '1a'],
    ['a string longer than the input', '5:ab'],
    ['an integer without an end', 'i1'],
    ['an integer above the safe range', 'i9999999999999999e'],
    ['an unterminated list', 'l1:a'],
    ['a non-string dictionary key', 'di1ei2ee'],
    ['a duplicate dictionary key', 'd1:ai1e1:ai2ee'],
    ['an unterminated dictionary', 'd1:ai1e'],
    ['an unknown type', 'x']
  ])('rejects %s', (_label, text) => {
    expect(() => inspectLocalManifest(Buffer.from(text))).toThrow('Invalid torrent manifest.')
  })

  it.each<[string, Bencode]>([
    ['a missing file length', { ...base, name: 'x' }],
    ['a negative file length', { ...single, length: -1 }],
    ['both a length and a file list', { ...multi(file(['a'])), length: 1 }],
    ['an empty file list', multi()],
    ['a file entry that is not a dictionary', multi('a')],
    ['a file without a path', multi({ length: 1 })],
    ['a file with an empty path', multi(file([]))],
    ['a parent directory component', multi(file(['..', 'a']))],
    [
      'a total size above the safe range',
      multi(file(['a'], { length: Number.MAX_SAFE_INTEGER }), file(['b']))
    ]
  ])('rejects %s', (_label, info) => {
    expect(() => inspect(info)).toThrow('Invalid torrent manifest.')
  })

  it('reads only non-empty regular manifest files', () => {
    const root = mkdtempSync(join(tmpdir(), 'manifest-read-'))
    try {
      const path = join(root, 'empty.torrent')
      writeFileSync(path, '')
      expect(() => readLocalManifest(path)).toThrow('Invalid manifest file size or type.')
      expect(() => readLocalManifest(root)).toThrow('Invalid manifest file size or type.')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('transfer manifests', () => {
  it.each<[string, Bencode, string]>([
    ['a missing name', { ...base, length: 3 }, 'Unsafe torrent path.'],
    ['a parent directory name', { ...single, name: '..' }, 'Unsafe torrent path.'],
    ['a reserved device name', { ...single, name: 'NUL.txt' }, 'Unsupported torrent path.'],
    ['a trailing dot', { ...single, name: 'book.' }, 'Unsupported torrent path.'],
    ['an invalid UTF-8 name', { ...single, name: Buffer.from([0xff]) }, 'Unsupported torrent path.'],
    ['an unsafe alternate name', { ...single, 'name.utf-8': 'a/b' }, 'Unsafe torrent path.'],
    ['a v2 version marker', { ...single, 'meta version': 2 }, 'Only v1 torrents'],
    ['a v2 file tree', { ...single, 'file tree': {} }, 'Only v1 torrents'],
    ['a link attribute', { ...single, attr: 'l' }, 'links are not supported'],
    ['a malformed attribute', { ...single, attr: 1 }, 'links are not supported'],
    ['a link target', multi(file(['a'], { 'symlink path': ['b'] })), 'links are not supported'],
    ['an unsupported file path', multi(file(['a:b'])), 'Unsupported torrent path.'],
    ['a malformed alternate path', multi(file(['a'], { 'path.utf-8': 'a' })), 'Invalid torrent manifest.'],
    ['an empty alternate path', multi(file(['a'], { 'path.utf-8': [] })), 'Invalid torrent manifest.'],
    ['an unsafe alternate path', multi(file(['a'], { 'path.utf-8': ['..'] })), 'Unsafe torrent path.']
  ])('rejects %s', (_label, info, message) => {
    expect(() => prepare(info)).toThrow(message)
  })

  it('accepts matching alternate names and harmless attributes', () => {
    const info = {
      ...multi(file(['a.txt'], { 'path.utf-8': ['a.txt'], attr: 'x' })),
      'name.utf-8': 'root'
    }
    expect(prepare(info)).toMatchObject({
      pieceLength: 16,
      files: [{ index: 1, size: 1, nativePath: 'a.txt' }]
    })
  })

  it('keeps the exact info bytes and only plain HTTP, HTTPS and UDP trackers', () => {
    const announce = 'udp://tracker.example.invalid:80'
    const backup = 'https://backup.example.invalid/announce'
    const { bytes } = prepare(single, {
      announce,
      'announce-list': [
        [announce, 'ftp://tracker.example.invalid', 'http://user:secret@tracker.example.invalid'],
        'not a tier',
        [1, 'x'.repeat(2049), Buffer.from([0xff]), 'http://white space.invalid', 'not-a-url'],
        [backup]
      ],
      'url-list': 'https://seed.example.invalid/'
    })
    expect(bytes).toEqual(encode({ announce, 'announce-list': [[announce], [backup]], info: single }))
  })

  it('omits tracker fields that contain no usable tracker', () => {
    const { bytes } = prepare(single, { announce: 'file:///tmp/x', 'announce-list': [['ftp://a.invalid']] })
    expect(bytes).toEqual(encode({ info: single }))
  })
})

describe('manifest lookups', () => {
  let root: string, db: ReturnType<typeof openInventory>
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'manifest-lookup-'))
    db = openInventory(':memory:')
  })
  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('returns no matches before any manifest was indexed', () => {
    const btih = 'a'.repeat(40)
    expect(lookupManifestMd5(db, md5)).toEqual([])
    expect(lookupManifestArchive(db, btih, 'a.zip')).toEqual([])
    expect(lookupManifestPath(db, btih, 'a')).toEqual([])
    expect(lookupUniqueManifestBasename(db, btih, 'a')).toEqual([])
    expect(lookupManifestReleaseMd5(db, btih, md5)).toEqual([])
  })

  it('rejects a malformed MD5', () => {
    expect(() => lookupManifestMd5(db, 'xyz')).toThrow('Invalid MD5.')
  })

  it('finds files by path, basename, archive and digest, and leaves out undecodable paths', () => {
    const info = multi(
      file(['books', `${md5}.epub`]),
      file(['packs', 'books.zip']),
      file(['aarecords__1.jsonl.gz']),
      file([Buffer.from([0xff, 0x61])])
    )
    const bytes = encode({ info })
    const btih = sha1(encode(info))
    const path = join(root, 'release.torrent')
    writeFileSync(path, bytes)
    db.prepare('INSERT INTO releases VALUES (?, ?, ?, ?, ?)').run(btih, 'release', 'books', 0, 4)
    expect(indexManifest(db, btih, path)).toBe(4)

    const book = { btih, name: 'release', group: 'books', index: 1, size: 1, md5 }
    const nativePath = `books/${md5}.epub`
    expect(lookupManifestReleaseMd5(db, btih, md5)).toEqual([book])
    expect(lookupManifestMd5(db, md5)).toEqual([book])
    expect(lookupManifestPath(db, btih, nativePath)).toEqual([{ ...book, nativePath }])
    expect(lookupManifestPath(db, btih, `${md5}.epub`)).toEqual([])
    expect(lookupManifestPath(db, btih, `${md5}.epub`, true)).toEqual([{ ...book, nativePath }])
    expect(lookupUniqueManifestBasename(db, btih, `${md5}.epub`)).toEqual([{ ...book, nativePath }])
    expect(lookupManifestArchive(db, btih, 'packs/books.zip')).toMatchObject([{ index: 2, md5: null }])
    expect(db.prepare('SELECT file_index, name FROM manifest_metadata').all()).toEqual([
      { file_index: 3, name: 'aarecords__1.jsonl.gz' }
    ])
    expect(db.prepare('SELECT file_index FROM manifest_paths ORDER BY file_index').pluck().all()).toEqual([
      1, 2, 3
    ])

    db.prepare('INSERT INTO release_sources VALUES (?, NULL, 1)').run(btih)
    expect(lookupManifestMd5(db, md5)).toEqual([])
    expect(lookupUniqueManifestBasename(db, btih, `${md5}.epub`)).toEqual([])
  })
})

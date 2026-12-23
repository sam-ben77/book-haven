// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  collectionFor,
  mergeCatalogPaths,
  nativeCatalogSources,
  normalizePaths
} from '../../src/main/services/catalogSources'

const md5 = 'a'.repeat(32)
const other = 'b'.repeat(32)
const base = 'Anna’s Archive books'

describe('collection names', () => {
  it('maps known source types case-insensitively and nothing else', () => {
    expect(collectionFor('AAC_ZLIB3')).toBe('Z-Library')
    expect(collectionFor('libgen_li_fic')).toBe('LibGen.li fiction')
    for (const value of [undefined, 7, 'unknown', 'constructor', 'z'.repeat(101)])
      expect(collectionFor(value)).toBeUndefined()
  })
})

describe('release path normalization', () => {
  it('drops empty scopes, marks malformed ones and lowercases hashes', () => {
    expect(
      normalizePaths([
        'plain.torrent',
        { torrent_path: 'a.torrent', file_level1: '', file_level2: '', collection: '', btih: 'ABC' },
        { torrent_path: 'b.torrent', file_level1: 5, collection: {} },
        { file_level1: 'no release' },
        null
      ])
    ).toEqual([
      { torrent_path: 'plain.torrent' },
      { torrent_path: 'a.torrent', btih: 'abc' },
      { torrent_path: 'b.torrent', file_level1: '', collection: '' }
    ])
    expect(normalizePaths('plain.torrent')).toEqual([])
  })
})

describe('provenance of a unified record', () => {
  const release = 'external/zlib/release.torrent'
  const sources = (
    source_records: unknown,
    paths: unknown[] = [{ torrent_path: release }],
    hash: string | null = md5
  ): { paths: unknown; collections: string[] } => {
    const result = nativeCatalogSources({ source_records, torrent_paths: paths }, {}, hash)
    return { ...result, paths: JSON.parse(result.paths) }
  }
  const record = (source_record: object, source_type = 'aac_zlib3'): object => ({
    source_type,
    source_record
  })
  const folder = release.replace('.torrent', '')

  it('adds collections named by its release paths', () => {
    expect(
      sources(undefined, [
        { torrent_path: 'a.torrent', collection: 'ia' },
        { torrent_path: 'b.torrent', collection: 'mystery' }
      ]).collections
    ).toEqual([base, 'Internet Archive'])
  })

  it('reads the first non-empty list of release paths', () => {
    const { paths } = nativeCatalogSources(
      { additional: { torrent_paths: [] }, torrent_paths: ['second.torrent'] },
      { torrent_paths: ['third.torrent'] },
      null
    )
    expect(JSON.parse(paths)).toEqual([{ torrent_path: 'second.torrent' }])
    expect(nativeCatalogSources({}, {}, null)).toEqual({ paths: '[]', collections: [base] })
  })

  it.each([
    ['its own hash', { md5: md5.toUpperCase() }],
    ['the requested hash', { requested_key: 'md5', requested_value: md5 }]
  ])('names the file of a source record bound by %s', (_label, binding) => {
    expect(
      sources([record({ ...binding, file_aacid: 'file-1', file_data_folder: `${folder}.torrent` })])
    ).toEqual({ paths: [{ torrent_path: release, file_level1: 'file-1' }], collections: [base, 'Z-Library'] })
  })

  it('ignores source records without a matching hash', () => {
    const file = { file_aacid: 'file-1', file_data_folder: folder }
    const unbound = { paths: [{ torrent_path: release }], collections: [base] }
    expect(
      sources([
        record({ ...file, md5: other }),
        record({ ...file, md5: 5 }),
        record({ ...file, requested_key: 'isbn', requested_value: md5 }),
        null
      ])
    ).toEqual(unbound)
    expect(sources([record({ ...file, md5 })], undefined, null)).toEqual(unbound)
  })

  it('accepts child files only when their own hash is absent or equal', () => {
    const child = (hash: object, aacid = 'child'): object => ({ aacid, data_folder: folder, ...hash })
    for (const hash of [{}, { md5: '' }, { md5: null }, { md5: md5.toUpperCase() }, { metadata: { md5 } }])
      expect(sources([record({ md5, aac_file: child(hash) })]).paths).toEqual([
        { torrent_path: release, file_level1: 'child' }
      ])
    for (const hash of [{ md5: other }, { md5: 5 }, { metadata: { md5: other } }, { data_folder: '' }])
      expect(sources([record({ md5, aac_file: child(hash) })]).paths).toEqual([{ torrent_path: release }])
  })

  it('reads the file list of uploads only', () => {
    const row = { md5, files: [{ aacid: 'upload', data_folder: folder }] }
    expect(sources([record(row, 'aac_upload')])).toEqual({
      paths: [{ torrent_path: release, file_level1: 'upload' }],
      collections: [base]
    })
    expect(sources([record(row, 'aac_duxiu')])).toEqual({
      paths: [{ torrent_path: release }],
      collections: [base, 'DuXiu']
    })
    expect(sources([record({ md5, files: 'upload' }, 'aac_upload')]).paths).toEqual([
      { torrent_path: release }
    ])
  })

  it('does not choose between several files or replace a file that is already named', () => {
    const files = ['one', 'two'].map((aacid) => ({ aacid, data_folder: folder }))
    expect(sources([record({ md5, files }, 'aac_upload')]).paths).toEqual([{ torrent_path: release }])
    const named = [
      { torrent_path: release, file_level1: 'kept' },
      { torrent_path: release, file_level2: 'member' },
      { torrent_path: 'unrelated.torrent' }
    ]
    expect(sources([record({ md5, files: files.slice(1) }, 'aac_upload')], named).paths).toEqual(named)
  })
})

describe('merging stored release paths', () => {
  const btih = '1'.repeat(40)
  const merge = (previous: object[], incoming: object[]): unknown =>
    JSON.parse(mergeCatalogPaths(JSON.stringify(previous), JSON.stringify(incoming)))
  const path = { torrent_path: 'a.torrent', file_level1: 'x' }

  it('keeps the only known list and falls back to the incoming one if the stored list is unreadable', () => {
    expect(mergeCatalogPaths('["a"]', '["a"]')).toBe('["a"]')
    expect(mergeCatalogPaths('[]', '["a"]')).toBe('["a"]')
    expect(mergeCatalogPaths('["a"]', '[]')).toBe('["a"]')
    expect(mergeCatalogPaths('{broken', '["a"]')).toBe('["a"]')
  })

  it('replaces a name-only hint by the hash-bound entry for the same file', () => {
    const bound = { ...path, collection: 'zlib', btih }
    expect(merge([path], [bound])).toEqual([bound])
    expect(merge([{ ...path, collection: 'zlib' }], [bound])).toEqual([bound])
  })

  it('keeps hints for other files, other collections and invalid hashes', () => {
    const bound = { ...path, collection: 'zlib', btih }
    const kept = [
      { ...path, collection: 'ia' },
      { ...path, torrent_path: 'b.torrent' },
      { ...path, file_level1: 'y' },
      { ...path, file_level2: 'z' }
    ]
    expect(merge(kept, [bound])).toEqual([...kept, bound])
    const invalid = { ...path, btih: 'short' }
    expect(merge([path], [invalid])).toEqual([path, invalid])
  })
})

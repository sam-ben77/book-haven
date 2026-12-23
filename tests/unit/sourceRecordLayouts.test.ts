// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { openCatalog } from '../../src/main/services/catalog'
import {
  importSourceFile,
  importSourceRecords,
  normalizeSourceRecord,
  type SourceRecordFormat
} from '../../src/main/services/sourceRecords'

const md5 = 'c'.repeat(32)
const signal = (): AbortSignal => new AbortController().signal
const unknownFormat = 'toString' as SourceRecordFormat

interface Parent {
  [key: string]: unknown
}
const duxiu = (record: Parent | undefined, id = `md5:${md5}`): unknown => ({
  _id: id,
  _source: { file_unified_data: { title_best: 'Title' }, source_records: [{ source_record: record }] }
})
const duxiuFile = { data_folder: 'folder', aacid: 'record' }

describe('source record layouts', () => {
  it('rejects a Z-Library 3 record without a usable ID', () => {
    const record = { aacid: 'aacid__zlib3_records__1', metadata: { title: '', author: '', zlibrary_id: 0 } }
    expect(() => normalizeSourceRecord('zlib3-records', record)).toThrow('record layout')
  })

  it.each([
    ['a record ID that is not an MD5', duxiu({ md5, duxiu_file: duxiuFile }, 'duxiu:1')],
    ['no source records', { _id: md5, file_unified_data: {} }],
    ['a source record without a file', duxiu({ md5 })],
    ['a missing source record', duxiu(undefined)],
    ['a file without a folder', duxiu({ md5, duxiu_file: { ...duxiuFile, data_folder: '' } })],
    ['a file without an AACID', duxiu({ md5, duxiu_file: { ...duxiuFile, aacid: '' } })],
    [
      'a request for another key',
      duxiu({ requested_key: 'isbn', requested_value: md5, duxiu_file: duxiuFile })
    ]
  ])('treats a DuXiu record with %s as a non-member', (_label, record) => {
    expect(normalizeSourceRecord('duxiu-unified', record)).toBeNull()
  })

  it('accepts a DuXiu file whose own record names the digest', () => {
    expect(normalizeSourceRecord('duxiu-unified', duxiu({ md5, duxiu_file: duxiuFile }))).toMatchObject({
      id: `md5:${md5}`,
      title: 'Title'
    })
  })

  it('imports only the texts of a mixed Internet Archive source', async () => {
    const rows = async function* (): AsyncGenerator<unknown> {
      yield { metadata: { identifier: 'recording', mediatype: 'audio', title: 'Recording' } }
      yield { metadata: { identifier: 'book', mediatype: 'texts', title: 'Book' } }
    }
    const db = openCatalog(':memory:')
    try {
      await expect(importSourceRecords(db, 'ia-metadata', rows(), signal())).resolves.toEqual({
        records: 1,
        inserted: 1
      })
      expect(db.prepare('SELECT id FROM books').pluck().all()).toEqual(['ia:book'])
    } finally {
      db.close()
    }
  })

  it('rejects unknown formats, including names inherited from Object', async () => {
    const db = openCatalog(':memory:')
    const rows = async function* (): AsyncGenerator<unknown> {
      yield {}
    }
    try {
      expect(() => normalizeSourceRecord(unknownFormat, {})).toThrow('Unsupported source record format.')
      await expect(importSourceRecords(db, unknownFormat, rows(), signal())).rejects.toThrow(
        'Unsupported source record format.'
      )
      await expect(importSourceFile(db, unknownFormat, '/unused', signal())).rejects.toThrow(
        'Unsupported source record format.'
      )
    } finally {
      db.close()
    }
  })
})

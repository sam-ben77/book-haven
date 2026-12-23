import { describe, expect, it, vi } from 'vitest'
import { ActivityPanel } from '../../src/renderer/src/components/ActivityPanel'
import {
  button,
  click,
  deferred,
  get,
  job,
  queryAll,
  render,
  snapshot,
  statuses,
  stubApis,
  textOf
} from './helpers/render'
import type { ActivitySnapshot, JobProgress } from '../../src/shared/activity'
import type { SetupProgress } from '../../src/shared/databaseSetup'
import type { MetadataImportUpdate } from '../../src/shared/metadataImport'

const setup = (value: Partial<SetupProgress>): JobProgress => ({
  kind: 'setup',
  value: { phase: 'download', name: 'part-1', completed: 0, total: 1, ...value }
})
const imported = (value: Partial<MetadataImportUpdate>): JobProgress => ({
  kind: 'import',
  value: {
    phase: 'importing',
    fileName: 'books.jsonl',
    inserted: 1,
    updated: 2,
    unchanged: 3,
    committedBytes: 5,
    totalBytes: null,
    ...value
  }
})

async function show(state: ActivitySnapshot, onDownloads = vi.fn()): Promise<ReturnType<typeof stubApis>> {
  const api = stubApis()
  api.activity.snapshot.mockResolvedValue(state)
  await render(<ActivityPanel onDownloads={onDownloads} />)
  return api
}

const work = (): HTMLElement => get('region', 'Database work')
const transfers = (): HTMLElement => get('region', 'Book transfers')
const recent = (): HTMLElement => get('region', 'Recent database jobs')

describe('activity panel', () => {
  it('says that it is checking before the first snapshot arrives', async () => {
    const api = stubApis()
    api.activity.snapshot.mockReturnValue(deferred<ActivitySnapshot>().promise)
    await render(<ActivityPanel onDownloads={() => undefined} />)
    expect(statuses(work())).toEqual(['Checking background jobs…'])
    expect(textOf(transfers())).toContain('Checking transfers…')
    expect(textOf(recent())).toContain('No jobs finished in this session.')
  })

  it('shows an idle workspace and leads to the downloads', async () => {
    const onDownloads = vi.fn()
    await show(snapshot(), onDownloads)
    expect(statuses(work())).toEqual(['No database job running.'])
    expect(textOf(transfers())).toContain('0 active · 0 queued')
    expect(queryAll('progressbar')).toHaveLength(0)
    await click(button('Manage downloads'))
    expect(onDownloads).toHaveBeenCalledTimes(1)
  })

  it('explains that background processing stopped', async () => {
    await show(snapshot({ unavailable: true, current: job() }))
    expect(statuses(work())).toEqual(['Background processing stopped. Restart Book Haven to try again.'])
    expect(textOf(transfers())).toContain('Transfer status unavailable.')
  })

  const cases: [string, JobProgress | undefined, string, string | null, number | null][] = [
    ['a job without progress', undefined, 'Preparing…', null, null],
    [
      'reading an inventory',
      { kind: 'inventory', phase: 'Reading inventory' },
      'Reading inventory',
      null,
      null
    ],
    [
      'saving releases',
      { kind: 'inventory', phase: 'Saving releases', completed: 5, total: 8 },
      'Saving releases',
      '5 / 8 releases processed',
      62
    ],
    [
      'releases whose count is not known yet',
      { kind: 'inventory', phase: 'Saving releases', total: 8 },
      'Saving releases',
      null,
      null
    ],
    [
      'indexing a folder',
      { kind: 'folder', value: { indexed: 4, files: 9, failed: 1, skipped: 2, paused: false } },
      '4 torrents indexed',
      '9 file entries · 2 skipped · 1 failed',
      null
    ],
    [
      'importing a compressed export',
      imported({}),
      'Importing: books.jsonl',
      '1 added · 2 updated · 3 unchanged',
      null
    ],
    [
      'replaying saved import progress',
      imported({ phase: 'replaying', totalBytes: 20 }),
      'Checking saved progress: books.jsonl',
      '1 added · 2 updated · 3 unchanged',
      25
    ],
    ['a transfer beyond its size', { kind: 'transfer', percent: 130 }, 'Downloading metadata', null, 100],
    ['a transfer below zero', { kind: 'transfer', percent: -4 }, 'Downloading metadata', null, 0],
    [
      'a setup download',
      setup({ transfer: { bytes: 1, totalBytes: 2, percent: 50.9 } }),
      'Downloading: part-1',
      null,
      50
    ],
    [
      'a setup import',
      setup({ phase: 'import', completed: 1, total: 3, records: 7, bytes: 1, totalBytes: 4 }),
      'Indexing: part-1',
      '1 / 3 files processed · 7 records read',
      25
    ],
    [
      'setup bytes of unknown size',
      setup({ phase: 'manifest', bytes: 10 }),
      'Checking torrent files: part-1',
      null,
      null
    ],
    ['a setup scan', setup({ phase: 'scan' }), 'Reading torrent files: part-1', null, null],
    ['a setup inventory', setup({ phase: 'inventory' }), 'Downloading the torrent list: part-1', null, null],
    [
      'saving the torrent list',
      setup({ phase: 'inventory', inventoryRecords: { completed: 3, total: 4 } }),
      'Saving the torrent list: part-1',
      '3 / 4 releases processed',
      75
    ],
    [
      'saving a torrent list of unknown length',
      setup({ phase: 'inventory', inventoryRecords: { completed: 3 } }),
      'Saving the torrent list: part-1',
      null,
      null
    ]
  ]

  it.each(cases)('describes %s', async (_name, progress, text, detail, amount) => {
    await show(snapshot({ current: job({ progress }) }))
    const lines = [...work().querySelectorAll('p')].map(textOf)
    expect(lines).toEqual(detail ? [text, detail] : [text])
    const meters = queryAll<HTMLProgressElement>('progressbar', 'Database job progress')
    expect(meters.map((meter) => meter.value)).toEqual(amount === null ? [] : [amount])
    if (amount !== null) expect(textOf(work())).toContain(`${amount}%`)
  })

  it('pauses a job once and blocks the button while the request is open', async () => {
    const api = await show(snapshot({ current: job({ id: 7, canPause: true }) }))
    const request = deferred<void>()
    api.activity.pause.mockReturnValue(request.promise)
    await click(button('Pause job'))
    expect(api.activity.pause.mock.calls).toEqual([[7]])
    expect(button('Pause job').disabled).toBe(true)
    await request.resolve()
    expect(button('Pause job').disabled).toBe(false)
    await api.emit(snapshot({ current: job({ id: 7, canPause: true, state: 'pausing' }) }))
    expect(statuses(work())).toEqual(['Import recordsPausing…'])
    expect(button('Pause job').disabled).toBe(true)
  })

  it('reports a failed pause until the next attempt and only for that job', async () => {
    const api = await show(snapshot({ current: job({ id: 7, canPause: true }) }))
    api.activity.pause.mockRejectedValueOnce(new Error('busy'))
    await click(button('Pause job'))
    const message = 'Could not pause this job. Try again.'
    expect(statuses(work())).toContain(message)
    await click(button('Pause job'))
    expect(statuses(work())).not.toContain(message)

    api.activity.pause.mockRejectedValueOnce(new Error('busy'))
    await click(button('Pause job'))
    expect(statuses(work())).toContain(message)
    await api.emit(snapshot({ current: job({ id: 8, canPause: true }) }))
    expect(statuses(work())).not.toContain(message)
  })

  it('offers no pause for a job that cannot be paused', async () => {
    await show(snapshot({ current: job() }))
    expect(queryAll('button', 'Pause job')).toHaveLength(0)
  })

  it('lists book transfers with their progress', async () => {
    await show(
      snapshot({
        downloads: {
          active: 3,
          queued: 1,
          revision: 1,
          transfers: [
            { id: 'a', title: 'First', percent: 12.7 },
            { id: 'b', title: '', percent: 40 },
            { id: 'c', title: '' }
          ]
        }
      })
    )
    expect(textOf(transfers())).toContain('3 active · 1 queued')
    expect(get<HTMLProgressElement>('progressbar', 'Transfer progress: First').value).toBe(12)
    expect(get<HTMLProgressElement>('progressbar', 'Transfer progress: Untitled').value).toBe(40)
    const items = [...transfers().querySelectorAll('li')].map(textOf)
    expect(items).toEqual(['First12%', 'Untitled40%', 'UntitledPreparing or checking files…'])
  })

  it('lists finished jobs with their state, time and result', async () => {
    const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
    const noon = new Date(2024, 0, 1, 12, 5).getTime()
    const later = new Date(2024, 0, 1, 15, 45).getTime()
    const at = (value: number): string => time.format(value).replace(/\s+/g, ' ')
    await show(
      snapshot({
        recent: [
          job({ id: 1, state: 'complete', startedAt: noon, finishedAt: later, message: 'All done' }),
          job({ id: 2, state: 'failed', startedAt: noon }),
          job({ id: 3, state: 'paused', startedAt: noon, progress: imported({}) }),
          job({ id: 4, state: 'complete', startedAt: noon, progress: { kind: 'transfer', percent: 100 } })
        ]
      })
    )
    expect([...recent().querySelectorAll('li')].map(textOf)).toEqual([
      `Import recordsFinished${at(later)}All done`,
      `Import recordsFailed${at(noon)}`,
      `Import recordsPaused${at(noon)}1 added · 2 updated · 3 unchanged`,
      `Import recordsFinished${at(noon)}`
    ])
  })
})

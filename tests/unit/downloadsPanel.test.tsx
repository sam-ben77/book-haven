import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { DownloadsPanel } from '../../src/renderer/src/components/DownloadsPanel'
import {
  button,
  click,
  deferred,
  queryAll,
  render,
  snapshot,
  statuses,
  stubApis,
  textOf
} from './helpers/render'
import type { ActivitySnapshot } from '../../src/shared/activity'
import type { DownloadItem } from '../../src/shared/downloads'

it('shows the progress of a running download only', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const item = { fileName: 'a.epub', size: 1, error: null }
  Object.assign(window, {
    activity: {
      onChange: () => () => undefined,
      snapshot: async () => ({
        current: null,
        recent: [],
        downloads: {
          active: 1,
          queued: 1,
          revision: 1,
          transfers: [{ id: 'run', title: 'Running', percent: 42 }]
        }
      })
    },
    downloads: {
      list: async () => [
        { ...item, id: 'run', title: 'Running', status: 'downloading' },
        { ...item, id: 'wait', title: 'Waiting', status: 'queued' }
      ]
    }
  })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  await act(async () => {
    root.render(<DownloadsPanel onBrowse={() => undefined} />)
  })
  const bars = container.querySelectorAll('progress')
  expect(bars).toHaveLength(1)
  expect(bars[0].value).toBe(42)
  expect(bars[0].getAttribute('aria-label')).toBe('Download progress for Running')
  expect(container.textContent).toContain('42%')
  await act(async () => {
    root.unmount()
  })
  vi.unstubAllGlobals()
})

const entry = (id: string, values: Partial<DownloadItem> = {}): DownloadItem => ({
  id,
  title: `Title ${id}`,
  fileName: `${id}.epub`,
  size: 1,
  status: 'queued',
  error: null,
  ...values
})
const revision = (value: number): ActivitySnapshot =>
  snapshot({ downloads: { active: 0, queued: 0, revision: value, transfers: [] } })
const rows = (): string[] => [...document.querySelectorAll('tbody tr')].map(textOf)

async function show(items: DownloadItem[]): Promise<ReturnType<typeof stubApis>> {
  const api = stubApis()
  api.downloads.list.mockResolvedValue(items)
  await render(<DownloadsPanel onBrowse={() => undefined} />)
  return api
}

describe('download list', () => {
  it('waits for the first activity update before it reads the list', async () => {
    const api = stubApis()
    api.activity.snapshot.mockReturnValue(deferred<ActivitySnapshot>().promise)
    await render(<DownloadsPanel onBrowse={() => undefined} />)
    expect(statuses()).toEqual(['Loading downloads…'])
    expect(api.downloads.list).not.toHaveBeenCalled()
    await api.emit(revision(1))
    expect(api.downloads.list).toHaveBeenCalledTimes(1)
    expect(statuses()).toEqual([])
  })

  it('leads to the catalog when there are no downloads', async () => {
    stubApis()
    const onBrowse = vi.fn()
    await render(<DownloadsPanel onBrowse={onBrowse} />)
    expect(queryAll('heading', 'No downloads in queue')).toHaveLength(1)
    await click(button('Browse Catalog'))
    expect(onBrowse).toHaveBeenCalledTimes(1)
  })

  it('shows size, status, source and error of every download', async () => {
    await show([
      entry('a', { size: 1000, status: 'completed' }),
      entry('b', { size: 1024, status: 'failed', error: 'No peers', fromArchive: true }),
      entry('c', { size: 5 * 1024 ** 2, status: 'paused', title: '' }),
      entry('d', { size: 2 * 1024 ** 3 }),
      entry('e', { size: 0, status: 'downloading' })
    ])
    expect(rows()).toEqual([
      'Title aa.epub1000 BCompletedOpen fileRemove entry',
      'Title bb.epub1 KiBArchiveFailedNo peersRetryRemove entry',
      'Untitledc.epub5 MiBPausedResumeRemove entry',
      'Title dd.epub2 GiBQueuedPauseRemove entry',
      'Title ee.epub—DownloadingPause'
    ])
    expect(queryAll('progressbar')).toHaveLength(0)
  })

  it.each([
    ['downloading', true],
    ['paused', true],
    ['queued', false]
  ] as const)('explains resuming when a download is %s: %s', async (status, shown) => {
    await show([entry('a', { status })])
    expect(textOf().includes('Note: When you resume')).toBe(shown)
  })

  it('reads the list again after a failure', async () => {
    const api = stubApis()
    api.downloads.list.mockRejectedValueOnce(new Error('locked')).mockResolvedValue([entry('a')])
    await render(<DownloadsPanel onBrowse={() => undefined} />)
    expect(statuses()).toEqual(['Could not read your downloads.'])
    expect(queryAll('heading', 'No downloads in queue')).toHaveLength(0)
    await click(button('Try again'))
    expect(statuses()).toEqual([])
    expect(rows()).toHaveLength(1)
    expect(queryAll('button', 'Try again')).toHaveLength(0)
  })

  it.each(['resolve', 'reject'] as const)('ignores an outdated list that %ss late', async (outcome) => {
    const api = stubApis()
    const old = deferred<DownloadItem[]>()
    api.downloads.list.mockReturnValueOnce(old.promise).mockResolvedValue([entry('new')])
    await render(<DownloadsPanel onBrowse={() => undefined} />)
    await api.emit(revision(2))
    await (outcome === 'resolve' ? old.resolve([entry('old')]) : old.reject())
    expect(rows()).toEqual(['Title newnew.epub1 BQueuedPauseRemove entry'])
    expect(statuses()).toEqual([])
  })

  it('keeps the list but blocks it when background processing stops', async () => {
    const api = await show([entry('a')])
    await api.emit(snapshot({ unavailable: true }))
    expect(statuses()).toEqual(['Background processing stopped. Restart Book Haven to try again.'])
    expect(button('Pause').disabled).toBe(true)
    expect(button('Remove entry').disabled).toBe(true)
    expect(queryAll('button', 'Try again')).toHaveLength(0)
    expect(api.downloads.list).toHaveBeenCalledTimes(1)
  })
})

describe('download actions', () => {
  it.each([
    ['queued', 'Pause', 'pause'],
    ['downloading', 'Pause', 'pause'],
    ['paused', 'Resume', 'resume'],
    ['failed', 'Retry', 'resume'],
    ['completed', 'Open file', 'open']
  ] as const)('for a %s download, "%s" sends %s once', async (status, name, action) => {
    const api = await show([entry('a', { status })])
    const request = deferred<void>()
    api.downloads[action].mockReturnValue(request.promise)
    await click(button(name))
    expect(api.downloads[action].mock.calls).toEqual([['a']])
    expect(button(name).disabled).toBe(true)
    await request.resolve()
    expect(button(name).disabled).toBe(false)
    expect(statuses()).toEqual([])
  })

  it.each([
    ['completed', 'Remove this entry from Downloads? The completed file will stay on disk.'],
    ['failed', 'Remove this entry from Downloads? Partly downloaded data will be deleted.']
  ] as const)('removes a %s download only after confirmation', async (status, question) => {
    const api = await show([entry('a', { status })])
    const confirm = vi.fn<(text?: string) => boolean>().mockReturnValueOnce(false).mockReturnValue(true)
    vi.stubGlobal('confirm', confirm)
    await click(button('Remove entry'))
    expect(confirm.mock.calls).toEqual([[question]])
    expect(api.downloads.remove).not.toHaveBeenCalled()
    await click(button('Remove entry'))
    expect(api.downloads.remove.mock.calls).toEqual([['a']])
  })

  it('explains failed actions and clears the message on the next one', async () => {
    const api = await show([entry('a', { status: 'completed' }), entry('b')])
    api.downloads.open.mockRejectedValue(new Error('missing'))
    api.downloads.pause.mockRejectedValueOnce(new Error('done'))
    await click(button('Open file'))
    expect(statuses()).toEqual([
      'Could not open the file. Check that it is still in your downloads folder and that you have an app that can open it.'
    ])
    await click(button('Pause'))
    expect(statuses()).toEqual(['Could not update this download. Check its status and try again.'])
    await click(button('Pause'))
    expect(statuses()).toEqual([])
  })
})

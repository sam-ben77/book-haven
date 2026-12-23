import type { ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ManualDatabaseTools } from '../../src/renderer/src/components/ManualDatabaseTools'
import { button, click, deferred, queryAll, render, stubApis, textbox, textOf, type } from './helpers/render'
import type { MetadataImportResult, MetadataShard } from '../../src/shared/metadataImport'
import type { BatchResult, Release } from '../../src/shared/inventory'

type Props = ComponentProps<typeof ManualDatabaseTools>

async function show(prepare: (api: ReturnType<typeof stubApis>) => void = () => undefined) {
  const api = stubApis()
  api.inventory.count.mockResolvedValue(3)
  prepare(api)
  const handlers = {
    onBusy: vi.fn<Props['onBusy']>(),
    onChanged: vi.fn<Props['onChanged']>(),
    onNotice: vi.fn<Props['onNotice']>(),
    onGenerate: vi.fn<Props['onGenerate']>()
  }
  const ui = (blocked: boolean): React.JSX.Element => (
    <ManualDatabaseTools blocked={blocked} sourceImport={<p>Source import</p>} {...handlers} />
  )
  const view = await render(ui(false))
  return { api, ...handlers, setBlocked: (blocked: boolean) => view.rerender(ui(blocked)) }
}

const badge = (): string => textOf(document.querySelector('.badge')!)
const release: Release = { btih: 'abc', name: 'Set one', group: 'records', isMetadata: true, dataSize: 1 }
const batch: BatchResult = { indexed: 4, files: 9, failed: 1, skipped: 2, paused: false }
const imported: MetadataImportResult = {
  status: 'complete',
  fileName: 'a.jsonl',
  inserted: 1,
  updated: 2,
  unchanged: 3,
  committedBytes: 1,
  totalBytes: 1
}

describe('torrent list status', () => {
  it('requires a torrent list before torrent files can be indexed', async () => {
    const { onGenerate } = await show((api) => api.inventory.count.mockResolvedValue(0))
    expect(badge()).toBe('0 releases imported')
    expect(button('Choose torrent list').disabled).toBe(false)
    expect(button('Index local folder').disabled).toBe(true)
    expect(button('Import one torrent file').disabled).toBe(true)
    expect(textOf()).toContain('Source import')
    await click(button('Generate inventory from manifests'))
    expect(onGenerate).toHaveBeenCalledTimes(1)
  })

  it('counts a single release', async () => {
    await show((api) => api.inventory.count.mockResolvedValue(1))
    expect(badge()).toBe('1 release imported')
    expect(button('Replace torrent list').disabled).toBe(false)
  })

  it('reports a count that cannot be read and reads it again on request', async () => {
    const { api } = await show((stub) => stub.inventory.count.mockRejectedValueOnce(new Error('locked')))
    expect(badge()).toBe('Could not read the torrent list')
    expect(button('Index local folder').disabled).toBe(true)
    const retry = deferred<number>()
    api.inventory.count.mockReturnValueOnce(retry.promise)
    await click(button('Try again'))
    expect(badge()).toBe('Checking torrent list…')
    expect(queryAll('button', 'Try again')).toHaveLength(0)
    await retry.resolve(3)
    expect(badge()).toBe('3 releases imported')
    expect(button('Index local folder').disabled).toBe(false)
  })

  it.each(['resolve', 'reject'] as const)('ignores a count that %ss after work started', async (outcome) => {
    const old = deferred<number>()
    const { api, setBlocked } = await show((stub) => stub.inventory.count.mockReturnValueOnce(old.promise))
    await setBlocked(true)
    expect(api.inventory.count).toHaveBeenCalledTimes(1)
    expect(button('Choose torrent list').disabled).toBe(true)
    await setBlocked(false)
    expect(badge()).toBe('3 releases imported')
    await (outcome === 'resolve' ? old.resolve(99) : old.reject())
    expect(badge()).toBe('3 releases imported')
  })
})

describe('manual imports', () => {
  it('replaces the torrent list, blocks other work meanwhile and counts again', async () => {
    const { api, onBusy, onChanged, onNotice } = await show()
    const request = deferred<{ count: number } | null>()
    api.inventory.chooseAndImport.mockReturnValue(request.promise)
    api.inventory.count.mockResolvedValue(12)
    await click(button('Replace torrent list'))
    expect(button('Importing…').disabled).toBe(true)
    expect(button('Index local folder').disabled).toBe(true)
    expect(onBusy.mock.calls).toEqual([[true]])
    expect(onChanged).not.toHaveBeenCalled()
    await request.resolve({ count: 12 })
    expect(onNotice.mock.calls).toEqual([[''], ['Added 12 entries to the download list.']])
    expect(onBusy.mock.calls).toEqual([[true], [false]])
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(badge()).toBe('12 releases imported')
  })

  it.each([
    'Replace torrent list',
    'Import one torrent file',
    'Index local folder',
    'Import or resume metadata'
  ])('adds no message when "%s" is cancelled', async (name) => {
    const { onNotice, onBusy } = await show()
    await click(button(name))
    expect(onNotice.mock.calls).toEqual([['']])
    expect(onBusy).toHaveBeenLastCalledWith(false)
    expect(button(name).disabled).toBe(false)
  })

  it('imports one torrent file', async () => {
    const { onNotice } = await show((api) => api.inventory.indexManifest.mockResolvedValue({ count: 8 }))
    await click(button('Import one torrent file'))
    expect(onNotice).toHaveBeenLastCalledWith('Added download information for 8 files.')
  })

  it('resumes a paused folder until it is finished', async () => {
    const { api, onNotice } = await show()
    const request = deferred<BatchResult | null>()
    api.inventory.indexFolder.mockReturnValue(request.promise)
    api.inventory.resumeFolder.mockResolvedValue(batch)
    await click(button('Index local folder'))
    expect(button('Indexing…').disabled).toBe(true)
    await request.resolve({ ...batch, paused: true })
    expect(onNotice).toHaveBeenLastCalledWith('Paused: checked 4 torrent files. 1 failed, 2 skipped.')
    await click(button('Resume indexing'))
    expect(api.inventory.resumeFolder).toHaveBeenCalledTimes(1)
    expect(api.inventory.indexFolder).toHaveBeenCalledTimes(1)
    expect(onNotice).toHaveBeenLastCalledWith('Finished: checked 4 torrent files. 1 failed, 2 skipped.')
    expect(queryAll('button', 'Index local folder')).toHaveLength(1)
  })

  it.each([
    ['complete', 'Finished: 1 added, 2 updated, 3 unchanged.'],
    ['paused', 'Paused: 1 added, 2 updated, 3 unchanged. Choose the same file to continue.']
  ] as const)('summarises a %s metadata import', async (status, message) => {
    const { api, onNotice } = await show()
    const request = deferred<MetadataImportResult>()
    api.catalog.chooseAndImport.mockReturnValue(request.promise)
    await click(button('Import or resume metadata'))
    expect(api.catalog.chooseAndImport.mock.calls).toEqual([[false]])
    expect(button('Importing…').disabled).toBe(true)
    await request.resolve({ ...imported, status })
    expect(onNotice).toHaveBeenLastCalledWith(message)
  })

  it('restarts a changed metadata file only when asked to', async () => {
    const { api, onNotice } = await show()
    api.catalog.chooseAndImport.mockResolvedValueOnce({ status: 'changed' }).mockResolvedValueOnce(imported)
    await click(button('Import or resume metadata'))
    expect(onNotice).toHaveBeenLastCalledWith(
      'This file has changed. Choose the original file to continue, or start again with the changed file.'
    )
    await click(button('Restart with changed file'))
    expect(api.catalog.chooseAndImport.mock.calls).toEqual([[false], [true]])
    expect(queryAll('button', 'Restart with changed file')).toHaveLength(0)
  })

  it.each([
    [
      'Replace torrent list',
      'Could not import the download list. Check that you selected a valid torrents.json file.'
    ],
    ['Import one torrent file', 'Could not verify this torrent file. Check that it is in your torrent list.'],
    [
      'Index local folder',
      'Could not index this folder. Check that it contains .torrent files from your torrent list.'
    ],
    ['Import or resume metadata', 'Could not import this file. Book Haven kept the records already imported.']
  ])('explains why "%s" failed', async (name, message) => {
    const { onNotice, onBusy, onChanged } = await show(({ inventory, catalog }) => {
      const error = new Error('failed')
      inventory.chooseAndImport.mockRejectedValue(error)
      inventory.indexManifest.mockRejectedValue(error)
      inventory.indexFolder.mockRejectedValue(error)
      catalog.chooseAndImport.mockRejectedValue(error)
    })
    await click(button(name))
    expect(onNotice).toHaveBeenLastCalledWith(message)
    expect(onBusy).toHaveBeenLastCalledWith(false)
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('blocks the other tools while a metadata file is downloaded', async () => {
    const shard: MetadataShard = { btih: 'abc', index: 0, name: 'part', release: 'r', size: 1 }
    const { api, onBusy } = await show((stub) => stub.catalog.listShards.mockResolvedValue([shard]))
    const request = deferred<{ fileName: string } | null>()
    api.catalog.downloadShard.mockReturnValue(request.promise)
    await click(button('Find metadata files'))
    await click(button('Download part'))
    expect(button('Replace torrent list').disabled).toBe(true)
    expect(onBusy.mock.calls).toEqual([[true]])
    await request.resolve(null)
    expect(button('Replace torrent list').disabled).toBe(false)
    expect(onBusy.mock.calls).toEqual([[true], [false]])
  })
})

describe('torrent search', () => {
  async function search(query: string): Promise<void> {
    await type(textbox('Release name or group'), query)
    await click(button('Search torrents'))
  }

  it('lists matches and gets the torrent file of one', async () => {
    const { api, onNotice } = await show()
    const books = { ...release, btih: 'def', name: 'Set two', isMetadata: false }
    api.inventory.search.mockResolvedValue([release, books])
    api.databaseSetup.fetchManifest.mockResolvedValueOnce({ count: 6 })
    await search('set')
    expect(api.inventory.search.mock.calls).toEqual([['set']])
    expect(onNotice).toHaveBeenLastCalledWith('Showing up to 50 matching torrents.')
    const items = [...document.querySelectorAll('li')]
    expect(items.map(textOf)).toEqual([
      'Set onerecords · MetadataGet torrent file',
      'Set tworecords · Book filesGet torrent file'
    ])
    await click(button('Get torrent file', items[1]))
    expect(api.databaseSetup.fetchManifest.mock.calls).toEqual([['def']])
    expect(onNotice).toHaveBeenLastCalledWith('Added download information for 6 files.')
    await click(button('Get torrent file', items[0]))
    expect(onNotice).toHaveBeenLastCalledWith('')
  })

  it('drops the results when the torrent list was replaced', async () => {
    const { api } = await show()
    api.inventory.search.mockResolvedValue([release])
    api.inventory.chooseAndImport.mockResolvedValue({ count: 1 })
    await search('set')
    await click(button('Replace torrent list'))
    expect(document.querySelectorAll('li')).toHaveLength(0)
  })

  it.each(['resolve', 'reject'] as const)(
    'keeps the newest results when an older search %ss late',
    async (outcome) => {
      const { api, onNotice } = await show()
      const old = deferred<Release[]>()
      api.inventory.search.mockReturnValueOnce(old.promise).mockResolvedValueOnce([release])
      await search('old')
      await search('new')
      await (outcome === 'resolve' ? old.resolve([{ ...release, name: 'Outdated' }]) : old.reject())
      expect([...document.querySelectorAll('li strong')].map(textOf)).toEqual(['Set one'])
      expect(onNotice.mock.calls).toEqual([['Showing up to 50 matching torrents.']])
    }
  )

  it('ignores a search of the previous torrent list', async () => {
    const { api, onNotice } = await show()
    const old = deferred<Release[]>()
    api.inventory.search.mockReturnValueOnce(old.promise)
    api.inventory.chooseAndImport.mockResolvedValue({ count: 2 })
    await search('set')
    await click(button('Replace torrent list'))
    await old.resolve([release])
    expect(document.querySelectorAll('li')).toHaveLength(0)
    expect(onNotice).toHaveBeenLastCalledWith('Added 2 entries to the download list.')
  })

  it('explains empty results, failed searches and failed torrent files', async () => {
    const { api, onNotice } = await show()
    await search('none')
    expect(onNotice).toHaveBeenLastCalledWith('No torrents match this search.')
    api.inventory.search.mockResolvedValueOnce([release]).mockRejectedValueOnce(new Error('locked'))
    api.databaseSetup.fetchManifest.mockRejectedValue(new Error('offline'))
    await search('set')
    await click(button('Get torrent file'))
    expect(onNotice).toHaveBeenLastCalledWith(
      'Could not get this torrent file. If you have it on your computer, import it directly.'
    )
    await search('set')
    expect(onNotice).toHaveBeenLastCalledWith('Could not search your list of torrents. Try again.')
  })
})

import { describe, expect, it, vi } from 'vitest'
import { MetadataShardPanel } from '../../src/renderer/src/components/MetadataShardPanel'
import {
  button,
  click,
  deferred,
  queryAll,
  render,
  statuses,
  stubApis,
  textbox,
  textOf,
  type
} from './helpers/render'
import type { MetadataShard } from '../../src/shared/metadataImport'

const shard: MetadataShard = { btih: 'abc', index: 4, name: 'part.jsonl', release: 'records', size: 3145728 }

async function search(query: string): Promise<void> {
  await type(textbox('Search indexed metadata files'), query)
  await click(button('Find metadata files'))
}

describe('metadata shard panel', () => {
  it('searches and lists the files it found', async () => {
    const api = stubApis()
    const request = deferred<MetadataShard[]>()
    api.catalog.listShards.mockReturnValue(request.promise)
    const { container } = await render(<MetadataShardPanel disabled={false} onBusy={() => undefined} />)
    await search('part')
    expect(api.catalog.listShards.mock.calls).toEqual([['part']])
    expect(button('Searching…').disabled).toBe(true)
    await request.resolve([shard])
    expect([...container.querySelectorAll('li')].map(textOf)).toEqual([
      'part.jsonlrecords · 3 MiBDownload file'
    ])
  })

  it('explains an empty result', async () => {
    stubApis()
    const { container } = await render(<MetadataShardPanel disabled={false} onBusy={() => undefined} />)
    expect(textOf(container)).not.toContain('No metadata files match.')
    await search('none')
    expect(textOf(container)).toContain('No metadata files match.')
  })

  it('drops old results when a search fails', async () => {
    const api = stubApis()
    api.catalog.listShards.mockResolvedValueOnce([shard]).mockRejectedValueOnce(new Error('closed'))
    await render(<MetadataShardPanel disabled={false} onBusy={() => undefined} />)
    await search('part')
    await search('part')
    expect(statuses()).toEqual(['Could not find indexed metadata files.'])
    expect(queryAll('button', 'Download part.jsonl')).toHaveLength(0)
  })

  it('downloads one file at a time and names the saved file', async () => {
    const api = stubApis()
    api.catalog.listShards.mockResolvedValue([shard])
    const request = deferred<{ fileName: string } | null>()
    api.catalog.downloadShard.mockReturnValue(request.promise)
    const onBusy = vi.fn()
    await render(<MetadataShardPanel disabled={false} onBusy={onBusy} />)
    await search('')
    await click(button('Download part.jsonl'))
    expect(api.catalog.downloadShard.mock.calls).toEqual([['abc', 4]])
    expect(statuses()).toEqual(['Preparing or downloading part.jsonl…'])
    expect(button('Download part.jsonl').disabled).toBe(true)
    expect(button('Find metadata files').disabled).toBe(true)
    expect(onBusy.mock.calls).toEqual([[true]])
    await request.resolve({ fileName: 'saved.jsonl' })
    expect(statuses()).toEqual(['Saved saved.jsonl. Choose it with Import or resume metadata.'])
    expect(onBusy.mock.calls).toEqual([[true], [false]])
  })

  it.each([
    [async () => null, 'No metadata file was saved.'],
    [
      () =>
        Promise.reject(
          new Error("Error invoking remote method 'catalog:metadata-download': Error: Disk full.")
        ),
      'Disk full.'
    ],
    [() => Promise.reject(new Error('')), 'Could not download the selected metadata file.'],
    [() => Promise.reject('unknown'), 'Could not download the selected metadata file.']
  ])('reports a download that saved nothing (%#)', async (outcome, message) => {
    const api = stubApis()
    api.catalog.listShards.mockResolvedValue([shard])
    api.catalog.downloadShard.mockImplementation(outcome)
    await render(<MetadataShardPanel disabled={false} onBusy={() => undefined} />)
    await search('')
    await click(button('Download part.jsonl'))
    expect(statuses()).toEqual([message])
    expect(button('Download part.jsonl').disabled).toBe(false)
  })

  it('blocks searching and downloading while other work runs', async () => {
    stubApis().catalog.listShards.mockResolvedValue([shard])
    const { rerender } = await render(<MetadataShardPanel disabled={false} onBusy={() => undefined} />)
    await search('')
    await rerender(<MetadataShardPanel disabled onBusy={() => undefined} />)
    expect(button('Find metadata files').disabled).toBe(true)
    expect(button('Download part.jsonl').disabled).toBe(true)
  })
})

import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { DatabaseSetupPanel } from '../../src/renderer/src/components/DatabaseSetupPanel'
import {
  button,
  checkbox,
  choose,
  click,
  combobox,
  deferred,
  get,
  job,
  overview,
  queryAll,
  render,
  snapshot,
  statuses,
  stubApis,
  textOf
} from './helpers/render'
import type { SetupOverview, SetupShard, SetupSource, StarterResult } from '../../src/shared/databaseSetup'

const links = 'Z-Library 3 file links'
const shard = (index: number, values: Partial<SetupShard> = {}): SetupShard => ({
  btih: 'abc',
  index,
  name: `part-${index}`,
  release: 'r',
  size: 1.5e9,
  collection: 'Records',
  completed: false,
  ...values
})
const source = (btih: string, values: Partial<SetupSource> = {}): SetupSource => ({
  btih,
  name: `source-${btih}`,
  collection: 'Other',
  mode: 'review',
  reason: 'Needs a review.',
  ...values
})
const built = { starter: { completed: 2, total: 2 } }

async function show(values: Partial<SetupOverview> = {}, advanced = false) {
  const api = stubApis()
  api.databaseSetup.overview.mockResolvedValue(overview(values))
  const onChanged = vi.fn()
  const onActivity = vi.fn()
  await render(<DatabaseSetupPanel onChanged={onChanged} onActivity={onActivity} />)
  if (advanced) await toggleAdvanced()
  return { api, onChanged, onActivity }
}

const guided = (): HTMLElement => get('region', 'Set Up Your Offline Catalog')
const manual = (): HTMLDetailsElement => document.querySelector('details')!
async function toggleAdvanced(): Promise<void> {
  // The browser reports a toggled disclosure in a later task.
  const toggled = new Promise((resolve) => manual().addEventListener('toggle', resolve, { once: true }))
  await act(async () => {
    manual().querySelector('summary')!.click()
    await toggled
  })
}
const openLocalImports = (): Promise<void> => click(get('tab', 'Local File Imports'))
const state = (): string => statuses(guided())[0]

describe('guided setup', () => {
  it('shows that it is checking until the overview is known', async () => {
    const api = stubApis()
    const request = deferred<SetupOverview>()
    api.databaseSetup.overview.mockReturnValue(request.promise)
    await render(<DatabaseSetupPanel onChanged={() => undefined} onActivity={() => undefined} />)
    expect(textOf(guided())).toContain('Checking setup…')
    await request.resolve(overview({ starter: { completed: 1, total: 2 } }))
    expect(textOf(guided())).toContain('1 / 2 files imported')
    const bar = get<HTMLProgressElement>('progressbar', 'Starter files imported')
    expect([bar.value, bar.max]).toEqual([1, 2])
    expect(state()).toBe('Idle')
    expect(button('Add Z-Library 3 Shard').disabled).toBe(true)
  })

  it('can read the overview again after a failure', async () => {
    const api = stubApis()
    api.databaseSetup.overview.mockRejectedValueOnce(new Error('locked'))
    await render(<DatabaseSetupPanel onChanged={() => undefined} onActivity={() => undefined} />)
    expect(textOf(guided())).toContain('Could not read setup status.')
    await click(button('Try again'))
    expect(textOf(guided())).not.toContain('Could not read setup status.')
    expect(textOf(guided())).toContain('0 / 2 files imported')
  })

  it.each(['resolve', 'reject'] as const)('ignores an outdated overview that %ss late', async (outcome) => {
    const api = stubApis()
    const old = deferred<SetupOverview>()
    api.databaseSetup.overview.mockReturnValueOnce(old.promise).mockResolvedValue(overview(built))
    await render(<DatabaseSetupPanel onChanged={() => undefined} onActivity={() => undefined} />)
    await api.emit(snapshot({ recent: [job({ id: 5, state: 'complete' })] }))
    await (outcome === 'resolve' ? old.resolve(overview()) : old.reject())
    expect(state()).toBe('Ready')
    expect(textOf(guided())).not.toContain('Could not read setup status.')
  })

  it('builds the starter index and reports the result', async () => {
    const { api, onChanged } = await show()
    const request = deferred<StarterResult | null>()
    api.databaseSetup.buildStarter.mockReturnValue(request.promise)
    await click(button('Build Starter Index'))
    expect(api.databaseSetup.buildStarter.mock.calls).toEqual([['starter', false]])
    expect(state()).toBe('Preparing…')
    expect(button('Build Starter Index').disabled).toBe(true)
    api.databaseSetup.overview.mockResolvedValue(overview(built))
    await request.resolve({ completed: 2, skipped: 0, paused: false })
    expect(statuses(guided())).toEqual(['Ready', 'Finished: 2 files imported, 0 already complete.'])
    expect(button('Starter Index Built').disabled).toBe(true)
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('shows a paused build and what to do next', async () => {
    const { api } = await show()
    api.databaseSetup.buildStarter.mockResolvedValue({
      completed: 1,
      skipped: 0,
      paused: true,
      manifests: { indexed: 3, failed: 1, paused: true, discoveryPending: true }
    })
    await click(button('Build Starter Index'))
    expect(statuses(guided())).toEqual([
      'Paused',
      'Paused: 1 files imported, 0 already complete. Run the same step again to continue. Paused. Added download information from 3 torrent files. 1 could not be checked. Run this again to check more files.'
    ])
  })

  it('looks up torrent files after the build when asked to and reports a failure', async () => {
    const { api } = await show({}, true)
    api.databaseSetup.buildStarter.mockResolvedValue({
      completed: 2,
      skipped: 0,
      paused: false,
      manifestError: true
    })
    await click(checkbox('Look up torrent files after building the starter index (HTTPS only)'))
    await click(button('Build Starter Index'))
    expect(api.databaseSetup.buildStarter.mock.calls).toEqual([['starter', true]])
    expect(statuses(guided())[1]).toBe(
      'Finished: 2 files imported, 0 already complete. The catalog is ready, but Book Haven could not look up torrent files.'
    )
  })

  it('expands a finished starter index', async () => {
    const { api } = await show({ ...built, zlibrary3: { completed: 1, total: 3, mapReady: true } })
    expect(textOf(guided())).toContain('1 / 3 expansion files imported')
    api.databaseSetup.overview.mockResolvedValue(
      overview({ ...built, zlibrary3: { completed: 3, total: 3, mapReady: true } })
    )
    await click(button('Add Z-Library 3 Shard'))
    expect(api.databaseSetup.buildStarter.mock.calls).toEqual([['zlibrary3', false]])
    expect(state()).toBe('Ready')
    expect(get<HTMLProgressElement>('progressbar', 'Expansion files imported').value).toBe(3)
    expect(button('Expansion Added').disabled).toBe(true)
  })

  it.each([
    [
      new Error("Error invoking remote method 'setup:starter': Error: Not enough space."),
      'Not enough space.'
    ],
    [new Error(''), 'Setup did not finish. Book Haven kept the files already imported.'],
    ['unknown', 'Setup did not finish. Book Haven kept the files already imported.']
  ])('explains the failure %s', async (error, message) => {
    const { api, onChanged } = await show()
    api.databaseSetup.buildStarter.mockRejectedValue(error)
    await click(button('Build Starter Index'))
    expect(statuses(guided())).toEqual(['Idle', message])
    expect(onChanged).toHaveBeenCalledTimes(1)
  })

  it('blocks setup and links to the activity while a job runs', async () => {
    const { api, onActivity } = await show()
    await api.emit(snapshot({ current: job() }))
    expect(state()).toBe('Working in background')
    expect(button('Build Starter Index').disabled).toBe(true)
    await click(button('View activity'))
    expect(onActivity).toHaveBeenCalledTimes(1)
  })
})

describe('step-by-step pipeline', () => {
  it('shows a notice in the open section and otherwise in the guided one', async () => {
    const { api } = await show({}, true)
    api.databaseSetup.fetchInventory.mockResolvedValue({ count: 9, source: 'live' })
    await click(button('Download inventory'))
    const message = '9 entries in the download list.'
    expect(statuses(manual())).toEqual([message])
    expect(statuses(guided())).toEqual(['Idle'])
    await toggleAdvanced()
    expect(statuses(guided())).toEqual(['Idle', message])
  })

  it.each([
    [0, '1 metadata files available to select.'],
    [
      2,
      '1 metadata files available to select. Could not check 2 torrent files. You can add a local copy below.'
    ]
  ])('prepares sources with %i failures', async (prepareFailures, message) => {
    const { api } = await show({}, true)
    expect(textOf(manual())).toContain('Prepare metadata sources first.')
    const prepared = overview({ shards: [shard(0)] })
    api.databaseSetup.overview.mockResolvedValue(prepared)
    api.databaseSetup.prepare.mockResolvedValue({ ...prepared, prepareFailures })
    await click(button('Prepare metadata sources'))
    expect(statuses(manual())).toEqual([message])
    expect(checkbox('part-0Records · 1.5 GB'.replace('1.5', (1.5).toLocaleString())).checked).toBe(false)
  })

  it('syncs torrent files for the catalog', async () => {
    const { api } = await show({}, true)
    api.databaseSetup.syncBookManifests.mockResolvedValue({
      indexed: 5,
      failed: 0,
      paused: false,
      discoveryPending: false
    })
    await click(button('Sync catalog torrent manifests'))
    expect(api.databaseSetup.syncBookManifests.mock.calls).toEqual([[]])
    expect(statuses(manual())).toEqual([
      'Added download information from 5 torrent files. 0 could not be checked.'
    ])
  })

  it('shows the inventory fallback and retry guidance when manifest sync cools down', async () => {
    const { api } = await show({}, true)
    api.databaseSetup.syncBookManifests.mockResolvedValue({
      indexed: 0,
      failed: 1,
      paused: true,
      discoveryPending: true,
      inventorySource: 'bundled',
      rateLimitedUntil: Date.now() + 60_000
    })
    await click(button('Sync catalog torrent manifests'))
    const [message] = statuses(manual())
    expect(message).toContain('using the verified inventory included with Book Haven')
    expect(message).toContain('rate limiting requests')
    expect(message).not.toContain('Run this again to check more files.')
  })

  it.each(['Download inventory', 'Prepare metadata sources', 'Sync catalog torrent manifests'])(
    'says nothing when "%s" was cancelled',
    async (name) => {
      await show({}, true)
      await click(button(name))
      expect(statuses(manual())).toEqual([])
      expect(button(name).disabled).toBe(false)
    }
  )
})

describe('metadata file selection', () => {
  const box = (name: string): HTMLInputElement =>
    queryAll<HTMLInputElement>('checkbox').find((input) => textOf(input.labels![0]).startsWith(name))!
  const importButton = (): HTMLButtonElement => button('Download and import selected metadata')
  const gb = (value: number): string => `${value.toLocaleString()} GB`

  it('imports exactly the chosen files', async () => {
    const { api } = await show({ shards: [shard(0), shard(1), shard(2)] }, true)
    expect(importButton().disabled).toBe(true)
    await click(box('part-0'))
    await click(box('part-1'))
    await click(box('part-2'))
    await click(box('part-1'))
    expect(textOf(manual())).toContain(`2 selected · ${gb(3)} compressed`)
    api.databaseSetup.build.mockResolvedValue({ completed: 1, skipped: 1, paused: false })
    await click(importButton())
    expect(api.databaseSetup.build.mock.calls).toEqual([
      [
        [
          { btih: 'abc', index: 0 },
          { btih: 'abc', index: 2 }
        ]
      ]
    ])
    expect(statuses(manual())).toEqual(['Finished: 1 files imported, 1 already complete.'])
  })

  it('keeps the selection when an import is cancelled and drops it with a new inventory', async () => {
    const { api } = await show({ shards: [shard(0)] }, true)
    await click(box('part-0'))
    await click(importButton())
    expect(statuses(manual())).toEqual([])
    expect(box('part-0').checked).toBe(true)
    api.databaseSetup.fetchInventory.mockResolvedValue({ count: 1, source: 'bundled' })
    await click(button('Download inventory'))
    expect(box('part-0').checked).toBe(false)
  })

  it('selects only visible files that can be imported', async () => {
    const shards = [
      shard(0),
      shard(1, { completed: true }),
      shard(2, { collection: links }),
      shard(3, { collection: 'More' })
    ]
    const { api } = await show({ shards }, true)
    expect(box('part-1').checked).toBe(true)
    expect(box('part-1').disabled).toBe(true)
    expect(textOf(box('part-1').labels![0])).toContain('· Imported')
    expect(box('part-2').disabled).toBe(true)
    expect(textOf(box('part-2').labels![0])).toContain('· Import Z-Library 3 records first')

    await choose(combobox('Metadata collection'), 'Records')
    expect(box('part-3')).toBeUndefined()
    await click(button('Select visible files'))
    await choose(combobox('Metadata collection'), '')
    expect(shards.map((_, index) => box(`part-${index}`).checked)).toEqual([true, true, false, false])
    await click(button('Clear selection'))
    expect(box('part-0').checked).toBe(false)
    expect(button('Clear selection').disabled).toBe(true)

    api.databaseSetup.overview.mockResolvedValue(
      overview({ shards, zlibrary3: { completed: 0, total: 3, mapReady: true } })
    )
    await click(button('Sync catalog torrent manifests'))
    expect(box('part-2').disabled).toBe(false)
  })

  it('refuses more than 32 files at once', async () => {
    await show({ shards: Array.from({ length: 33 }, (_, index) => shard(index)) }, true)
    await click(button('Select visible files'))
    expect(textOf(manual())).toContain('33 selected')
    expect(importButton().disabled).toBe(true)
    await click(box('part-32'))
    expect(importButton().disabled).toBe(false)
  })

  it('shows sources on request and inspects one', async () => {
    const { api } = await show(
      {
        shards: [shard(0)],
        sources: [
          source('abc', { size: 2e9 }),
          source('def', { inspected: true, fileCount: 12, exampleFiles: ['a.json', 'b.json'] }),
          source('ghi', { inspected: true, fileCount: 1, exampleFiles: [] })
        ]
      },
      true
    )
    expect(queryAll('button', 'Inspect torrent file')).toHaveLength(0)
    await click(button('View sources (3)'))
    expect(button('Hide sources').getAttribute('aria-expanded')).toBe('true')
    const items = [...document.querySelectorAll('#available-metadata-sources li')].map(textOf)
    expect(items).toEqual([
      `Othersource-abc${gb(2)} total across all files in this torrentNeeds a review.Inspect torrent file`,
      'Othersource-defNeeds a review.12 file entries checked, including a.json, b.json.Recheck torrent file',
      'Othersource-ghiNeeds a review.1 file entries checked.Recheck torrent file'
    ])
    await click(button('Inspect torrent file'))
    expect(statuses(manual())).toEqual([])
    api.databaseSetup.fetchManifest.mockResolvedValue({ count: 7 })
    await click(button('Inspect torrent file'))
    expect(api.databaseSetup.fetchManifest.mock.calls).toEqual([['abc'], ['abc']])
    expect(statuses(manual())).toEqual(['Checked 7 file entries. No books were downloaded.'])
    await click(button('Hide sources'))
    expect(queryAll('button', 'Inspect torrent file')).toHaveLength(0)
  })

  it('filters sources by collection or by the release of a visible file', async () => {
    await show(
      { shards: [shard(0)], sources: [source('abc'), source('def'), source('ghi', { collection: 'Third' })] },
      true
    )
    await choose(combobox('Metadata collection'), 'Records')
    expect(queryAll('button', 'View sources (1)')).toHaveLength(1)
    await choose(combobox('Metadata collection'), 'Third')
    expect(queryAll('checkbox', 'part-0')).toHaveLength(0)
    expect(queryAll('button', 'Inspect torrent file')).toHaveLength(1)
    expect(textOf(document.querySelector('#available-metadata-sources')!)).toContain('source-ghi')
  })
})

describe('local file imports', () => {
  it.each([
    [
      { count: 1, indexed: 1, skipped: 0, failed: 0, paused: false },
      'Found 1 download entry and added information from 1 torrent file. 0 skipped, 0 failed.'
    ],
    [
      { count: 5, indexed: 4, skipped: 2, failed: 1, paused: true },
      'Paused. Found 5 download entries and added information from 4 torrent files. 2 skipped, 1 failed.'
    ]
  ])('generates an inventory from local files (%#)', async (result, message) => {
    const { api } = await show({}, true)
    await openLocalImports()
    await click(button('Generate inventory from manifests'))
    expect(statuses(manual())).toEqual([])
    api.databaseSetup.generateInventory.mockResolvedValue(result)
    await click(button('Generate inventory from manifests'))
    expect(statuses(manual())).toEqual([message])
  })

  it('imports a source file in the chosen format', async () => {
    const { api } = await show({}, true)
    await openLocalImports()
    await click(button('Import local source file'))
    expect(statuses(manual())).toEqual([])
    await choose(combobox('File format'), 'hathifiles')
    api.databaseSetup.importSource.mockResolvedValue({ inserted: 4, records: 6 })
    await click(button('Import local source file'))
    expect(api.databaseSetup.importSource.mock.calls).toEqual([['zlib3-records'], ['hathifiles']])
    expect(statuses(manual())).toEqual(['Added 4 books after reading 6 records.'])
  })

  it('blocks the guided setup during a manual import and shows its notice', async () => {
    const { api, onChanged } = await show({}, true)
    await openLocalImports()
    const request = deferred<{ count: number } | null>()
    api.inventory.chooseAndImport.mockReturnValue(request.promise)
    await click(button('Choose torrent list'))
    expect(button('Build Starter Index').disabled).toBe(true)
    await request.resolve({ count: 3 })
    expect(button('Build Starter Index').disabled).toBe(false)
    expect(statuses(manual())).toEqual(['Added 3 entries to the download list.'])
    expect(onChanged).toHaveBeenCalledTimes(1)
  })
})

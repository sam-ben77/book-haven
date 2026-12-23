// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startApp, stopApp, type MainApp } from './helpers/mainApp'

const hash = 'b'.repeat(40)
let main: MainApp

beforeEach(async () => {
  main = await startApp()
  main.work.results.starterStatus = { completed: 1, total: 3 }
})
afterEach(stopApp)

describe('confirmed setup jobs', () => {
  it.each([
    ['setup:starter', ['starter', false], 'setupStarter', ['starter', false]],
    ['setup:starter', ['zlibrary3', true], 'setupStarter', ['zlibrary3', true]],
    ['setup:book-manifests', [], 'setupBookManifests', [undefined]],
    ['setup:book-manifests', ['md5:a'], 'setupBookManifests', ['md5:a']],
    ['setup:inventory', [], 'setupInventory', []],
    ['setup:manifest', [hash], 'setupManifest', [hash]],
    ['setup:prepare', [], 'setupPrepare', []]
  ])('%s %j starts only after the user agrees', async (channel, args, method, forwarded) => {
    main.answer(0)
    await expect(main.invoke(channel, ...args)).resolves.toBeNull()
    expect(main.message()).toMatchObject({ type: 'warning', defaultId: 0, cancelId: 0 })
    expect(main.called(method)).toEqual([])
    main.answer(1)
    await expect(main.invoke(channel, ...args)).resolves.toBe(`${method} result`)
    expect(main.called(method)).toEqual([forwarded])
  })

  it.each([
    ['setup:starter', ['other', false], 'Invalid catalog build option.'],
    ['setup:starter', ['starter', 'yes'], 'Invalid catalog build option.'],
    ['setup:book-manifests', [5], 'Invalid book ID.'],
    ['setup:book-manifests', [''], 'Invalid book ID.'],
    ['setup:book-manifests', ['x'.repeat(10001)], 'Invalid book ID.'],
    ['setup:source-file', [1], 'Invalid source format.'],
    ['setup:source-file', ['toString'], 'Invalid source format.'],
    ['setup:manifest', [1], 'Invalid release ID.'],
    ['setup:manifest', ['b'], 'Invalid release ID.'],
    ['setup:manifest', ['B'.repeat(40)], 'Invalid release ID.']
  ])('refuses %s with invalid input %#', async (channel, args, message) => {
    await expect(main.invoke(channel, ...args)).rejects.toThrow(message)
    expect(main.work.call).not.toHaveBeenCalled()
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
    expect(main.dialog.showOpenDialog).not.toHaveBeenCalled()
  })

  it('does not start when the page, the app or the window closes during the question', async () => {
    const { webContents } = main.windows[0]
    main.duringMessage(() => {
      webContents.destroyed = true
    })
    await expect(main.invoke('setup:prepare')).resolves.toBeNull()
    webContents.destroyed = false
    main.duringMessage(() => main.quit())
    await expect(main.invoke('setup:prepare')).resolves.toBeNull()
    expect(main.called('setupPrepare')).toEqual([])
  })

  it('does not start when another job began during the question', async () => {
    main.duringMessage(() => {
      main.work.state = {
        ...main.work.state,
        current: { id: 1, title: 'Import', state: 'running', canPause: true, startedAt: 0 }
      }
    })
    await expect(main.invoke('setup:inventory')).rejects.toThrow('Wait for the current database operation')
    expect(main.called('setupInventory')).toEqual([])
  })

  it('asks nothing when the window closed while the worker was answering', async () => {
    main.work.call.mockImplementation(async () => {
      main.windows.length = 0
      return { completed: 0, total: 3 }
    })
    await expect(main.invoke('setup:starter', 'starter', false)).resolves.toBeNull()
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('accepts new jobs again after the question could not be shown', async () => {
    main.dialog.showMessageBox.mockRejectedValueOnce(new Error('no display'))
    await expect(main.invoke('setup:prepare')).rejects.toThrow('no display')
    await expect(main.invoke('setup:prepare')).resolves.toBe('setupPrepare result')
  })
})

describe('catalog builds', () => {
  it('describes each profile, the remaining work and the optional manifest sync', async () => {
    main.answer(0)
    await main.invoke('setup:starter', 'starter', false)
    expect(main.message().message).toBe('Build the starter catalog?')
    expect(main.message().detail).toContain('2 metadata inputs remain')
    expect(main.message().detail).toContain('about 4.5 GB')
    expect(main.message().detail).not.toContain('.torrent manifests')
    await main.invoke('setup:starter', 'zlibrary3', true)
    expect(main.message().message).toBe('Build the Z-Library 3 expansion?')
    expect(main.message().detail).toContain('five additional Parquet files')
    expect(main.message().detail).toContain('.torrent manifests')
  })

  it('reports a finished profile without asking, unless manifests should be synced', async () => {
    main.work.results.starterStatus = { completed: 3, total: 3 }
    await expect(main.invoke('setup:starter', 'starter', false)).resolves.toEqual({
      completed: 0,
      skipped: 3,
      paused: false
    })
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
    await expect(main.invoke('setup:starter', 'starter', true)).resolves.toBe('setupStarter result')
  })

  it('names the scope and limit of a manifest sync', async () => {
    main.answer(0)
    await main.invoke('setup:book-manifests')
    expect(main.message().message).toContain('for the catalog?')
    expect(main.message().detail).toContain('up to 100 exact')
    await main.invoke('setup:book-manifests', 'md5:a')
    expect(main.message().message).toContain('for this catalog record?')
    expect(main.message().detail).toContain('up to 8 exact')
  })
})

describe('source files', () => {
  it.each([
    ['zlib3-parquet', ['parquet']],
    ['zlib3-records', ['jsonl', 'gz', 'zst']]
  ])('offers matching files for %s and imports the chosen one', async (format, extensions) => {
    await expect(main.invoke('setup:source-file', format)).resolves.toBeNull()
    expect(main.dialog.showOpenDialog.mock.calls[0][1]).toMatchObject({ filters: [{ extensions }] })
    expect(main.work.call).not.toHaveBeenCalled()
    main.choose('/picked/source')
    await expect(main.invoke('setup:source-file', format)).resolves.toBe('setupSource result')
    expect(main.called('setupSource')).toEqual([[format, '/picked/source']])
  })
})

describe('metadata build', () => {
  const shard = (index: number, completed: boolean, size = 1.5e9) => ({ btih: hash, index, completed, size })

  it('asks with the pending count and size, then builds each selected file once', async () => {
    main.work.results.selectedShards = [shard(1, false), shard(2, false), shard(3, true)]
    const selection = [1, 2, 3, 3].map((index) => ({ btih: hash, index, extra: 'dropped' }))
    const unique = [1, 2, 3].map((index) => ({ btih: hash, index }))
    main.answer(0)
    await expect(main.invoke('setup:build', selection)).resolves.toBeNull()
    expect(main.message().message).toBe('Download and import 2 selected metadata file(s)?')
    expect(main.message().detail).toContain('total 3.00 GB')
    expect(main.called('setupBuild')).toEqual([])
    main.answer(1)
    await expect(main.invoke('setup:build', selection)).resolves.toBe('setupBuild result')
    expect(main.called('selectedShards')).toContainEqual([unique])
    expect(main.called('setupBuild')).toEqual([[unique]])
  })

  it('reports a selection that is already imported without asking', async () => {
    main.work.results.selectedShards = [shard(1, true)]
    await expect(main.invoke('setup:build', [{ btih: hash, index: 1 }])).resolves.toEqual({
      completed: 0,
      skipped: 1,
      paused: false
    })
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it.each([
    ['text', 'Select between 1 and 32'],
    [[], 'Select between 1 and 32'],
    [Array.from({ length: 33 }, (_, i) => ({ btih: hash, index: i + 1 })), 'Select between 1 and 32'],
    [['text'], 'Invalid metadata selection.'],
    [[null], 'Invalid metadata selection.'],
    [[{ btih: 1, index: 1 }], 'Invalid metadata selection.'],
    [[{ btih: 'b', index: 1 }], 'Invalid metadata selection.'],
    [[{ btih: 'B'.repeat(40), index: 1 }], 'Invalid metadata selection.'],
    [[{ btih: hash, index: '1' }], 'Invalid metadata selection.'],
    [[{ btih: hash, index: 1.5 }], 'Invalid metadata selection.'],
    [[{ btih: hash, index: 0 }], 'Invalid metadata selection.'],
    [[{ btih: hash, index: 200001 }], 'Invalid metadata selection.']
  ])('refuses invalid selection %#', async (selection, message) => {
    await expect(main.invoke('setup:build', selection)).rejects.toThrow(message)
    expect(main.work.call).not.toHaveBeenCalled()
  })
})

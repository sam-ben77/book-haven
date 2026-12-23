// @vitest-environment node
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startApp, stopApp, type MainApp } from './helpers/mainApp'

const hash = 'a'.repeat(40)
let main: MainApp

beforeEach(async () => {
  main = await startApp()
})
afterEach(stopApp)

describe('requests passed to the worker', () => {
  it.each([
    ['activity:pause', [3], 'pause', [3]],
    ['setup:overview', [], 'setupOverview', []],
    ['inventory:count', [], 'inventoryCount', []],
    ['inventory:search', ['q'.repeat(200)], 'inventorySearch', ['q'.repeat(200)]],
    ['inventory:resume', [], 'inventoryResume', []],
    ['library:add', ['md5:a'], 'libraryAdd', ['md5:a']],
    ['library:add-many', [['md5:a']], 'libraryAddMany', [['md5:a']]],
    ['library:remove', ['md5:a'], 'libraryRemove', ['md5:a']],
    ['library:remove-many', [['md5:a']], 'libraryRemoveMany', [['md5:a']]],
    ['catalog:resolve', ['md5:a'], 'catalogResolve', ['md5:a']],
    ['catalog:count', [], 'catalogCount', []],
    ['catalog:collections', [], 'catalogCollections', []],
    ['catalog:metadata-shards', ['zlib'], 'metadataShards', ['zlib']]
  ])('forwards %s and returns its answer', async (channel, args, method, forwarded) => {
    await expect(main.invoke(channel, ...args)).resolves.toBe(`${method} result`)
    expect(main.work.call.mock.calls).toEqual([[method, ...forwarded]])
  })

  it('answers searches from the search worker', async () => {
    const options = { language: 'en' }
    await expect(main.invoke('library:list', 'dune', 2, options)).resolves.toMatchObject({ total: 0 })
    await main.invoke('catalog:search', 'dune', 1, options)
    expect(main.search.search.mock.calls).toEqual([
      ['library', 'dune', 2, options],
      ['catalog', 'dune', 1, options]
    ])
    expect(main.work.call).not.toHaveBeenCalled()
  })

  it.each([
    ['activity:pause', ['1'], 'Invalid activity ID.'],
    ['activity:pause', [1.5], 'Invalid activity ID.'],
    ['activity:pause', [0], 'Invalid activity ID.'],
    ['inventory:search', [7], 'Invalid query'],
    ['inventory:search', ['q'.repeat(201)], 'Invalid query'],
    ['library:list', [1, 0], 'Invalid library query'],
    ['library:list', ['x', '0'], 'Invalid library query'],
    ['library:add', [1], 'Invalid book ID'],
    ['library:add', [''], 'Invalid book ID'],
    ['library:add', ['x'.repeat(10001)], 'Invalid book ID'],
    ['library:remove', [1], 'Invalid book ID'],
    ['library:remove', [''], 'Invalid book ID'],
    ['library:remove', ['x'.repeat(10001)], 'Invalid book ID'],
    ['catalog:resolve', [null], 'Invalid book ID'],
    ['catalog:resolve', ['x'.repeat(257)], 'Invalid book ID'],
    ['catalog:import', ['yes'], 'Invalid import mode.'],
    ['catalog:metadata-shards', [1], 'Invalid metadata search.'],
    ['catalog:metadata-shards', ['x'.repeat(201)], 'Invalid metadata search.'],
    ['catalog:metadata-download', [1, 1], 'Invalid metadata shard.'],
    ['catalog:metadata-download', ['a', 1], 'Invalid metadata shard.'],
    ['catalog:metadata-download', ['A'.repeat(40), 1], 'Invalid metadata shard.'],
    ['catalog:metadata-download', [hash, '1'], 'Invalid metadata shard.'],
    ['catalog:metadata-download', [hash, 1.5], 'Invalid metadata shard.'],
    ['catalog:metadata-download', [hash, 0], 'Invalid metadata shard.'],
    ['catalog:metadata-download', [hash, 200001], 'Invalid metadata shard.']
  ])('refuses %s with invalid input %#', async (channel, args, message) => {
    await expect(main.invoke(channel, ...args)).rejects.toThrow(message)
    expect(main.work.call).not.toHaveBeenCalled()
    expect(main.search.search).not.toHaveBeenCalled()
  })
})

describe('file pickers', () => {
  it.each([
    ['inventory:import', [], 'inventoryImport', []],
    ['inventory:manifest', [], 'inventoryManifest', []],
    ['inventory:folder', [], 'inventoryFolder', []],
    ['setup:generate', [], 'setupGenerate', []],
    ['catalog:import', [], 'catalogImport', [false]]
  ])('%s starts only with a chosen path', async (channel, args, method, extra) => {
    await expect(main.invoke(channel, ...args)).resolves.toBeNull()
    main.choose()
    await expect(main.invoke(channel, ...args)).resolves.toBeNull()
    expect(main.work.call).not.toHaveBeenCalled()
    main.choose('/picked/item')
    await expect(main.invoke(channel, ...args)).resolves.toBe(`${method} result`)
    expect(main.called(method)).toEqual([['/picked/item', ...extra]])
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('opens the metadata picker in the metadata folder and asks before restarting an import', async () => {
    main.choose('/picked/records.jsonl')
    main.answer(0)
    await expect(main.invoke('catalog:import', true)).resolves.toBeNull()
    expect(main.dialog.showOpenDialog.mock.calls[0][1]).toMatchObject({
      defaultPath: join(main.userData, 'metadata')
    })
    expect(main.message()).toMatchObject({ buttons: ['Cancel', 'Restart import'], defaultId: 0, cancelId: 0 })
    expect(main.work.call).not.toHaveBeenCalled()
    main.answer(1)
    await expect(main.invoke('catalog:import', true)).resolves.toBe('catalogImport result')
    expect(main.called('catalogImport')).toEqual([['/picked/records.jsonl', true]])
  })

  it('drops the choice when the page or the app closes while a dialog is open', async () => {
    const { webContents } = main.windows[0]
    main.dialog.showOpenDialog.mockImplementation(async () => {
      webContents.destroyed = true
      return { canceled: false, filePaths: ['/picked'] }
    })
    await expect(main.invoke('inventory:import')).resolves.toBeNull()
    webContents.destroyed = false
    main.choose('/picked')
    main.duringMessage(() => {
      webContents.destroyed = true
    })
    await expect(main.invoke('catalog:import', true)).resolves.toBeNull()
    webContents.destroyed = false
    main.duringMessage(() => main.quit())
    await expect(main.invoke('catalog:import', true)).resolves.toBeNull()
    expect(main.work.call).not.toHaveBeenCalled()
  })

  it('drops the choice when the app starts quitting while the picker is open', async () => {
    main.dialog.showOpenDialog.mockImplementation(async () => {
      main.quit()
      return { canceled: false, filePaths: ['/picked'] }
    })
    await expect(main.invoke('inventory:import')).resolves.toBeNull()
    expect(main.work.call).not.toHaveBeenCalled()
  })

  it('allows one dialog at a time and releases it after a dialog error', async () => {
    let fail: (error: Error) => void = () => undefined
    main.dialog.showOpenDialog.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject
      })
    )
    const first = main.invoke('inventory:import')
    const second = main.invoke('inventory:folder')
    await expect(second).rejects.toThrow('Wait for the current database operation')
    fail(new Error('no display'))
    await expect(first).rejects.toThrow('no display')
    main.choose('/folder')
    await expect(main.invoke('inventory:folder')).resolves.toBe('inventoryFolder result')
  })

  it('does not open a picker for a window that is already gone', async () => {
    const { webContents } = main.windows[0]
    let reads = 0
    // The window disappears between the sender check and the picker.
    const event = {
      get sender() {
        return ++reads === 1 ? webContents : {}
      },
      senderFrame: webContents.mainFrame
    }
    await expect(main.invokeAs(event, 'inventory:import')).resolves.toBeNull()
    expect(main.dialog.showOpenDialog).not.toHaveBeenCalled()
  })

  it('waits for a running database job before opening a picker', async () => {
    main.work.state = {
      ...main.work.state,
      current: { id: 1, title: 'Import', state: 'running', canPause: true, startedAt: 0 }
    }
    await expect(main.invoke('activity:snapshot')).resolves.toBe(main.work.state)
    await expect(main.invoke('catalog:import')).rejects.toThrow('Wait for the current database operation')
    expect(main.dialog.showOpenDialog).not.toHaveBeenCalled()
  })
})

describe('metadata shard download', () => {
  const shard = { btih: hash, index: 200000, name: 'part.json.gz', release: 'r', size: 3 * 1048576 }

  it('shows the size and network notice, then downloads the confirmed shard', async () => {
    main.work.results.metadataShard = shard
    main.answer(0)
    await expect(main.invoke('catalog:metadata-download', hash, 200000)).resolves.toBeNull()
    expect(main.message()).toMatchObject({ message: 'Download part.json.gz?', cancelId: 0, defaultId: 0 })
    expect(main.message().detail).toContain('The selected file is 3.0 MiB.')
    expect(main.message().detail).toContain('peers can see your IP address')
    expect(main.called('metadataDownload')).toEqual([])
    main.answer(1)
    await expect(main.invoke('catalog:metadata-download', hash, 200000)).resolves.toBe(
      'metadataDownload result'
    )
    expect(main.called('metadataShard')).toContainEqual([hash, 200000])
    expect(main.called('metadataDownload')).toEqual([[shard]])
  })

  it('refuses a shard that is not indexed', async () => {
    main.work.results.metadataShard = undefined
    await expect(main.invoke('catalog:metadata-download', hash, 1)).rejects.toThrow(
      'This shard is not indexed'
    )
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
  })
})

describe('settings', () => {
  const transfer = { retryLimit: 2, downloadKiBps: 100, uploadKiBps: 50, concurrency: 3 }

  it('saves valid settings, tells the worker and ignores an unavailable worker', async () => {
    main.work.call.mockRejectedValue(new Error('stopped'))
    await expect(main.invoke('settings:update', transfer)).resolves.toMatchObject(transfer)
    const saved = await main.invoke('settings:get')
    expect(saved).toMatchObject({ ...transfer, databaseDirectory: main.userData })
    expect(main.called('settingsChanged')).toEqual([[saved]])
    await expect(main.invoke('settings:update', { retryLimit: 99 })).rejects.toThrow('retryLimit must be')
    expect(main.called('settingsChanged')).toHaveLength(1)
  })

  it('saves the real path of a new download folder without a further question', async () => {
    main.work.call.mockRejectedValue(new Error('stopped'))
    const folder = join(main.userData, 'folder')
    const link = join(main.userData, 'link')
    mkdirSync(folder)
    symlinkSync(folder, link)
    main.choose(link)
    await expect(main.invoke('settings:choose-directory', 'downloads')).resolves.toMatchObject({
      downloadDirectory: realpathSync.native(folder),
      databaseDirectory: main.userData
    })
    expect(main.dialog.showOpenDialog.mock.calls[0][1]).toMatchObject({
      title: 'Choose a folder for new downloads',
      defaultPath: join(main.userData, 'books')
    })
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
    expect(main.called('settingsChanged')).toHaveLength(1)
  })

  it('switches the database folder only after a confirmation', async () => {
    const folder = join(main.userData, 'database')
    mkdirSync(folder)
    main.choose(folder)
    main.answer(0)
    await expect(main.invoke('settings:choose-directory', 'database')).resolves.toBeNull()
    expect(main.dialog.showOpenDialog.mock.calls[0][1]).toMatchObject({
      title: 'Choose database folder for the next launch',
      defaultPath: main.userData
    })
    expect(main.message()).toMatchObject({ title: 'Switch database folders?', defaultId: 0, cancelId: 0 })
    await expect(main.invoke('settings:get')).resolves.toMatchObject({ databaseDirectory: main.userData })
    main.answer(1)
    await expect(main.invoke('settings:choose-directory', 'database')).resolves.toMatchObject({
      databaseDirectory: folder
    })
    main.dialog.showMessageBox.mockClear()
    await expect(main.invoke('settings:choose-directory', 'database')).resolves.toMatchObject({
      databaseDirectory: folder
    })
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('refuses unknown folder kinds and files, and keeps settings when nothing is chosen', async () => {
    await expect(main.invoke('settings:choose-directory', 'other')).rejects.toThrow('Invalid folder type.')
    await expect(main.invoke('settings:choose-directory', 'downloads')).resolves.toBeNull()
    main.choose()
    await expect(main.invoke('settings:choose-directory', 'downloads')).resolves.toBeNull()
    const file = join(main.userData, 'file')
    writeFileSync(file, '')
    main.choose(file)
    await expect(main.invoke('settings:choose-directory', 'downloads')).rejects.toThrow(
      'Choose an existing directory.'
    )
    expect(main.work.call).not.toHaveBeenCalled()
  })

  it('does not save a folder when the page or the app closes meanwhile', async () => {
    const folder = join(main.userData, 'later')
    mkdirSync(folder)
    main.choose(folder)
    main.windows[0].webContents.destroyed = true
    await expect(main.invoke('settings:choose-directory', 'downloads')).resolves.toBeNull()
    main.windows[0].webContents.destroyed = false
    main.duringMessage(() => main.quit())
    await expect(main.invoke('settings:choose-directory', 'database')).resolves.toBeNull()
    expect(main.called('settingsChanged')).toEqual([])
    await expect(main.invoke('settings:get')).resolves.toMatchObject({
      databaseDirectory: main.userData,
      downloadDirectory: join(main.userData, 'books')
    })
  })

  it('does not save a folder chosen after quitting has begun', async () => {
    main.dialog.showOpenDialog.mockImplementation(async () => {
      main.quit()
      return { canceled: false, filePaths: [main.userData] }
    })
    await expect(main.invoke('settings:choose-directory', 'downloads')).resolves.toBeNull()
    expect(main.called('settingsChanged')).toEqual([])
  })
})

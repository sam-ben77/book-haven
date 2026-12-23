// @vitest-environment node
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rendererUrl, startApp, stopApp } from './helpers/mainApp'
import type { ActivitySnapshot } from '../../src/shared/activity'

afterEach(stopApp)

describe('window', () => {
  it('opens an isolated, sandboxed window with the bundled page and shows it once ready', async () => {
    const { windows, app } = await startApp()
    expect(windows).toHaveLength(1)
    const [window] = windows
    expect(window.options).toMatchObject({
      show: false,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true }
    })
    expect(window.options.webPreferences.preload).toBe(resolve('src/preload/index.cjs'))
    expect(window.loadFile).toHaveBeenCalledWith(resolve('src/renderer/index.html'))
    expect(window.loadURL).not.toHaveBeenCalled()
    expect(window.show).not.toHaveBeenCalled()
    window.onceListeners.get('ready-to-show')?.()
    expect(window.show).toHaveBeenCalledTimes(1)
    expect(app.quit).not.toHaveBeenCalled()
  })

  it('denies new windows, navigation and every permission request', async () => {
    const { windows, permissions } = await startApp()
    const { webContents } = windows[0]
    expect(webContents.openHandler?.()).toEqual({ action: 'deny' })
    const event = { preventDefault: vi.fn() }
    webContents.listeners.get('will-navigate')?.(event)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    const callback = vi.fn()
    permissions.handler?.(webContents, 'geolocation', callback)
    expect(callback.mock.calls).toEqual([[false]])
  })

  it('loads the development server only in unpackaged builds', async () => {
    const development = await startApp({ devUrl: 'http://localhost:5173/' })
    expect(development.windows[0].loadURL).toHaveBeenCalledWith('http://localhost:5173/')
    expect(development.windows[0].loadFile).not.toHaveBeenCalled()
    expect(development.work.options?.bundledAria2Directory).toBeUndefined()
    expect(development.work.options?.bundledInventoryPath).toBe(resolve('torrents.json'))
    stopApp()
    const packaged = await startApp({ devUrl: 'http://localhost:5173/', packaged: true })
    expect(packaged.windows[0].loadURL).not.toHaveBeenCalled()
    expect(packaged.windows[0].loadFile).toHaveBeenCalledWith(resolve('src/renderer/index.html'))
    expect(packaged.work.options?.bundledAria2Directory).toBe(join('/resources', 'aria2'))
    expect(packaged.work.options?.bundledInventoryPath).toBe(join('/resources', 'torrents.json'))
  })
})

describe('sender checks', () => {
  it('rejects every channel for unknown senders, embedded frames and foreign pages', async () => {
    const main = await startApp()
    const { webContents } = main.windows[0]
    const stranger = { url: rendererUrl }
    expect(main.handlers.size).toBeGreaterThan(30)
    for (const channel of main.handlers.keys()) {
      await expect(main.invokeAs({ sender: {}, senderFrame: stranger }, channel), channel).rejects.toThrow(
        'Untrusted sender'
      )
      await expect(
        main.invokeAs({ sender: webContents, senderFrame: stranger }, channel),
        channel
      ).rejects.toThrow('Untrusted sender')
    }
    webContents.mainFrame.url = 'https://example.test/index.html'
    for (const channel of main.handlers.keys())
      await expect(main.invoke(channel), channel).rejects.toThrow('Untrusted origin')
    expect(main.work.call).not.toHaveBeenCalled()
    expect(main.search.search).not.toHaveBeenCalled()
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
    expect(main.dialog.showOpenDialog).not.toHaveBeenCalled()
  })

  it('compares only the origin while a development server is used', async () => {
    const main = await startApp({ devUrl: 'http://localhost:5173/' })
    const frame = main.windows[0].webContents.mainFrame
    frame.url = 'http://localhost:5173/some/page'
    await expect(main.invoke('activity:snapshot')).resolves.toBe(main.work.state)
    frame.url = 'http://localhost:5174/'
    await expect(main.invoke('activity:snapshot')).rejects.toThrow('Untrusted origin')
  })
})

describe('worker connection', () => {
  it('starts the workers with the saved folders and searches only after the worker is ready', async () => {
    const { work, search, userData } = await startApp()
    expect(work.options).toMatchObject({
      settings: { databaseDirectory: userData },
      defaultDownloadDirectory: join(userData, 'books')
    })
    expect(search.directory).toBe(userData)
    await expect(search.ready?.()).resolves.toBe('ready result')
  })

  it('sends activity to open windows and skips destroyed ones', async () => {
    const { work, windows, emit } = await startApp()
    windows[0].minimized = false
    const [first] = windows.splice(0)
    emit('activate')
    windows.push(first)
    first.webContents.destroyed = true
    const snapshot: ActivitySnapshot = { ...work.state, unavailable: true }
    work.publish?.(snapshot)
    expect(windows[0].webContents.send.mock.calls).toEqual([['activity:change', snapshot]])
    expect(first.webContents.send).not.toHaveBeenCalled()
  })
})

describe('instances and windows', () => {
  it('quits a second instance without opening windows, workers or handlers', async () => {
    const { app, windows, handlers, work } = await startApp({ primary: false })
    expect(app.quit).toHaveBeenCalledTimes(1)
    expect(windows).toHaveLength(0)
    expect(handlers.size).toBe(0)
    expect(work.options).toBeUndefined()
  })

  it('focuses the open window for a second launch and restores it only when minimized', async () => {
    const { windows, emit } = await startApp()
    emit('second-instance')
    expect(windows[0].restore).not.toHaveBeenCalled()
    expect(windows[0].focus).toHaveBeenCalledTimes(1)
    windows[0].minimized = true
    emit('second-instance')
    expect(windows[0].restore).toHaveBeenCalledTimes(1)
    expect(windows[0].focus).toHaveBeenCalledTimes(2)
    expect(windows).toHaveLength(1)
  })

  it('reopens a window on a second launch or activation only when none is open', async () => {
    const { windows, emit } = await startApp()
    emit('activate')
    expect(windows).toHaveLength(1)
    windows.length = 0
    emit('second-instance')
    expect(windows).toHaveLength(1)
    windows.length = 0
    emit('activate')
    expect(windows).toHaveLength(1)
  })

  it.each([
    ['darwin', 0],
    ['linux', 1]
  ])('handles the last window closing on %s', async (platform, quits) => {
    const { app, emit } = await startApp()
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...original, value: platform })
    try {
      emit('window-all-closed')
    } finally {
      Object.defineProperty(process, 'platform', original)
    }
    expect(app.quit).toHaveBeenCalledTimes(quits)
  })
})

describe('quitting', () => {
  it('waits for one worker shutdown, then lets the app quit', async () => {
    const main = await startApp()
    let stopped = (): void => undefined
    main.work.shutdown.mockReturnValue(
      new Promise<undefined>((resolve) => {
        stopped = () => resolve(undefined)
      })
    )
    expect(main.quit().preventDefault).toHaveBeenCalledTimes(1)
    expect(main.quit().preventDefault).toHaveBeenCalledTimes(1)
    expect(main.search.close).toHaveBeenCalledTimes(1)
    expect(main.work.shutdown).toHaveBeenCalledTimes(1)
    expect(main.app.quit).not.toHaveBeenCalled()
    stopped()
    await vi.waitFor(() => expect(main.app.quit).toHaveBeenCalledTimes(1))
    expect(main.quit().preventDefault).not.toHaveBeenCalled()
    expect(main.work.shutdown).toHaveBeenCalledTimes(1)
  })

  it('still quits when the worker shutdown fails', async () => {
    const main = await startApp()
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failure = new Error('stuck')
    main.work.shutdown.mockRejectedValue(failure)
    main.quit()
    await vi.waitFor(() => expect(main.app.quit).toHaveBeenCalledTimes(1))
    expect(log).toHaveBeenCalledWith('Book Haven background shutdown:', failure)
  })

  it('opens no windows and starts nothing new while shutting down', async () => {
    const main = await startApp()
    main.quit()
    main.emit('second-instance')
    expect(main.windows[0].focus).not.toHaveBeenCalled()
    const [window] = main.windows.splice(0)
    main.emit('second-instance')
    main.emit('activate')
    expect(main.windows).toHaveLength(0)
    main.windows.push(window)
    const busy = 'Wait for the current database operation to finish.'
    await expect(main.invoke('inventory:resume')).rejects.toThrow(busy)
    await expect(main.invoke('setup:prepare')).rejects.toThrow(busy)
    await expect(main.invoke('inventory:folder')).rejects.toThrow(busy)
    await expect(main.invoke('settings:update', {})).rejects.toThrow('Book Haven is shutting down.')
    await expect(main.invoke('settings:choose-directory', 'downloads')).resolves.toBeNull()
    await expect(main.invoke('catalog:metadata-shards', 'x')).rejects.toThrow('Invalid metadata search.')
    await expect(main.invoke('downloads:enqueue', 'md5:a')).rejects.toThrow('Wait for the current operation')
    await expect(main.invoke('downloads:enqueue-matching', 'x', {})).rejects.toThrow('Wait for the current')
    expect(main.work.call).not.toHaveBeenCalled()
  })
})

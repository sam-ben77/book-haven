import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { vi } from 'vitest'
import type { ActivitySnapshot } from '../../../src/shared/activity'
import type { WorkOptions } from '../../../src/main/workService'

type Listener = (...args: unknown[]) => unknown

export const rendererUrl = pathToFileURL(resolve('src/renderer/index.html')).href

export class FakeWebContents {
  destroyed = false
  mainFrame: { url: string }
  openHandler: (() => { action: string }) | undefined
  readonly listeners = new Map<string, Listener>()
  readonly send = vi.fn()
  constructor(url: string) {
    this.mainFrame = { url }
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
  setWindowOpenHandler(handler: () => { action: string }): void {
    this.openHandler = handler
  }
  on(name: string, listener: Listener): void {
    this.listeners.set(name, listener)
  }
}

export interface FakeWindow {
  options: Record<string, unknown> & { webPreferences: Record<string, unknown> }
  webContents: FakeWebContents
  onceListeners: Map<string, Listener>
  minimized: boolean
  show: ReturnType<typeof vi.fn>
  focus: ReturnType<typeof vi.fn>
  restore: ReturnType<typeof vi.fn>
  loadURL: ReturnType<typeof vi.fn>
  loadFile: ReturnType<typeof vi.fn>
}

export interface StartOptions {
  packaged?: boolean
  primary?: boolean
  devUrl?: string
}

const cleanups: (() => void)[] = []

/** Loads a fresh copy of the main process entry against a fake Electron and fake worker clients. */
export async function startApp({ packaged = false, primary = true, devUrl }: StartOptions = {}) {
  const userData = realpathSync.native(mkdtempSync(join(tmpdir(), 'bh-main-')))
  cleanups.push(() => rmSync(userData, { recursive: true, force: true }))
  const windows: FakeWindow[] = []
  const handlers = new Map<string, Listener>()
  const appListeners = new Map<string, Listener>()
  const idle: ActivitySnapshot = {
    current: null,
    recent: [],
    downloads: { active: 0, queued: 0, revision: 0, transfers: [] }
  }
  const results: Record<string, unknown> = {}
  const work = {
    options: undefined as WorkOptions | undefined,
    publish: undefined as ((snapshot: ActivitySnapshot) => void) | undefined,
    state: idle,
    /** Values the worker answers with, by method. Other methods answer "<method> result". */
    results,
    call: vi.fn<(method: string, ...args: unknown[]) => Promise<unknown>>(async (method) =>
      method in results ? results[method] : `${method} result`
    ),
    shutdown: vi.fn(async () => undefined)
  }
  const search = {
    directory: undefined as string | undefined,
    ready: undefined as (() => Promise<unknown>) | undefined,
    search: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ books: [], total: 0, page: 0 })),
    close: vi.fn()
  }
  const app = {
    isPackaged: packaged,
    requestSingleInstanceLock: () => primary,
    quit: vi.fn(),
    whenReady: () => Promise.resolve(),
    getPath: vi.fn(() => userData),
    getAppPath: () => resolve('.'),
    on: (name: string, listener: Listener) => appListeners.set(name, listener)
  }
  const dialog = {
    showMessageBox: vi.fn<(...args: unknown[]) => Promise<{ response: number }>>(async () => ({
      response: 1
    })),
    showOpenDialog: vi.fn<(...args: unknown[]) => Promise<{ canceled: boolean; filePaths: string[] }>>(
      async () => ({ canceled: true, filePaths: [] })
    )
  }
  const shell = { openPath: vi.fn(async () => '') }
  const permissions = {
    handler: undefined as
      ((contents: unknown, permission: string, callback: (allowed: boolean) => void) => void) | undefined
  }
  class BrowserWindow {
    webContents = new FakeWebContents(devUrl && !packaged ? devUrl : rendererUrl)
    onceListeners = new Map<string, Listener>()
    minimized = false
    show = vi.fn()
    focus = vi.fn()
    restore = vi.fn()
    loadURL = vi.fn(async () => undefined)
    loadFile = vi.fn(async () => undefined)
    constructor(readonly options: FakeWindow['options']) {
      windows.push(this)
    }
    once(name: string, listener: Listener): void {
      this.onceListeners.set(name, listener)
    }
    isMinimized(): boolean {
      return this.minimized
    }
    static getAllWindows(): FakeWindow[] {
      return windows
    }
    static fromWebContents(contents: unknown): FakeWindow | null {
      return windows.find((window) => window.webContents === contents) ?? null
    }
  }

  vi.resetModules()
  vi.stubEnv('ELECTRON_RENDERER_URL', devUrl)
  Object.defineProperty(process, 'resourcesPath', { value: '/resources', configurable: true })
  cleanups.push(() => Reflect.deleteProperty(process, 'resourcesPath'))
  vi.doMock('electron', () => ({
    app,
    BrowserWindow,
    dialog,
    ipcMain: { handle: (channel: string, handler: Listener) => handlers.set(channel, handler) },
    session: {
      defaultSession: {
        setPermissionRequestHandler: (handler: typeof permissions.handler) => {
          permissions.handler = handler
        }
      }
    },
    shell
  }))
  vi.doMock('../../../src/main/workClient', () => ({
    WorkClient: class {
      call = work.call
      shutdown = work.shutdown
      constructor(options: WorkOptions, publish: (snapshot: ActivitySnapshot) => void) {
        work.options = options
        work.publish = publish
      }
      snapshot(): ActivitySnapshot {
        return work.state
      }
    }
  }))
  vi.doMock('../../../src/main/searchClient', () => ({
    SearchClient: class {
      search = search.search
      close = search.close
      constructor(directory: string, ready: () => Promise<unknown>) {
        search.directory = directory
        search.ready = ready
      }
    }
  }))
  await import('../../../src/main/index')
  // The app registers everything in one callback once Electron is ready.
  await app.whenReady()

  const emit = (name: string, ...args: unknown[]): unknown => appListeners.get(name)?.(...args)
  const main = {
    userData,
    windows,
    handlers,
    app,
    dialog,
    shell,
    permissions,
    work,
    search,
    emit,
    /** Calls a channel the way the window's own page does. Synchronous throws become rejections. */
    invoke: async (channel: string, ...args: unknown[]): Promise<unknown> => {
      const { webContents } = windows[0]
      return main.invokeAs({ sender: webContents, senderFrame: webContents.mainFrame }, channel, ...args)
    },
    invokeAs: async (event: unknown, channel: string, ...args: unknown[]): Promise<unknown> => {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`No handler for ${channel}`)
      return handler(event, ...args)
    },
    quit: () => {
      const event = { preventDefault: vi.fn() }
      emit('before-quit', event)
      return event
    },
    /** Methods the worker was asked to run, without reads made before a confirmation. */
    called: (method: string): unknown[][] =>
      work.call.mock.calls.filter(([name]) => name === method).map(([, ...args]) => args),
    choose: (...filePaths: string[]) =>
      dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths }),
    answer: (response: number) => dialog.showMessageBox.mockResolvedValue({ response }),
    /** Runs a step while the dialog is open, then gives the affirmative answer. */
    duringMessage: (step: () => void) =>
      dialog.showMessageBox.mockImplementation(async () => {
        step()
        return { response: 1 }
      }),
    message: (): Record<string, unknown> =>
      dialog.showMessageBox.mock.calls.at(-1)?.[1] as Record<string, unknown>
  }
  return main
}

export type MainApp = Awaited<ReturnType<typeof startApp>>

export function stopApp(): void {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.doUnmock('electron')
  vi.doUnmock('../../../src/main/workClient')
  vi.doUnmock('../../../src/main/searchClient')
}

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  exposed: {} as Record<string, Record<string, (...args: unknown[]) => unknown>>,
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn()
}))
vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: (typeof electron.exposed)[string]) => {
      electron.exposed[name] = api
    }
  },
  ipcRenderer: { invoke: electron.invoke, on: electron.on, removeListener: electron.removeListener }
}))

beforeEach(async () => {
  await import('../../src/preload/index')
  electron.invoke.mockImplementation(async (channel: string) => `${channel} answer`)
})
afterEach(() => {
  vi.clearAllMocks()
})

const calls: [api: string, method: string, channel: string, args: unknown[]][] = [
  ['inventory', 'chooseAndImport', 'inventory:import', []],
  ['inventory', 'indexManifest', 'inventory:manifest', []],
  ['inventory', 'indexFolder', 'inventory:folder', []],
  ['inventory', 'resumeFolder', 'inventory:resume', []],
  ['inventory', 'count', 'inventory:count', []],
  ['inventory', 'search', 'inventory:search', ['q']],
  ['catalog', 'listShards', 'catalog:metadata-shards', ['q']],
  ['catalog', 'downloadShard', 'catalog:metadata-download', ['hash', 2]],
  ['catalog', 'chooseAndImport', 'catalog:import', [true]],
  ['catalog', 'count', 'catalog:count', []],
  ['catalog', 'collections', 'catalog:collections', []],
  ['catalog', 'search', 'catalog:search', ['q', 1, { language: 'en' }]],
  ['catalog', 'resolve', 'catalog:resolve', ['id']],
  ['library', 'list', 'library:list', ['q', 1, { language: 'en' }]],
  ['library', 'add', 'library:add', ['id']],
  ['library', 'addMany', 'library:add-many', [['id']]],
  ['library', 'remove', 'library:remove', ['id']],
  ['library', 'removeMany', 'library:remove-many', [['id']]],
  ['downloads', 'enqueue', 'downloads:enqueue', ['id']],
  ['downloads', 'enqueueMany', 'downloads:enqueue-many', [['id']]],
  ['downloads', 'enqueueMatching', 'downloads:enqueue-matching', ['q', { language: 'en' }]],
  ['downloads', 'list', 'downloads:list', []],
  ['downloads', 'pause', 'downloads:pause', ['id']],
  ['downloads', 'resume', 'downloads:resume', ['id']],
  ['downloads', 'remove', 'downloads:remove', ['id']],
  ['downloads', 'open', 'downloads:open', ['id']],
  ['settings', 'get', 'settings:get', []],
  ['settings', 'update', 'settings:update', [{ retryLimit: 1 }]],
  ['settings', 'chooseDirectory', 'settings:choose-directory', ['database']],
  ['databaseSetup', 'overview', 'setup:overview', []],
  ['databaseSetup', 'fetchInventory', 'setup:inventory', []],
  ['databaseSetup', 'fetchManifest', 'setup:manifest', ['hash']],
  ['databaseSetup', 'prepare', 'setup:prepare', []],
  ['databaseSetup', 'generateInventory', 'setup:generate', []],
  ['databaseSetup', 'buildStarter', 'setup:starter', ['starter', true]],
  ['databaseSetup', 'syncBookManifests', 'setup:book-manifests', ['id']],
  ['databaseSetup', 'importSource', 'setup:source-file', ['zlib3-records']],
  ['databaseSetup', 'build', 'setup:build', [[{ btih: 'hash', index: 1 }]]],
  ['activity', 'snapshot', 'activity:snapshot', []],
  ['activity', 'pause', 'activity:pause', [4]]
]

it.each(calls)('%s.%s calls %s and returns its answer', async (api, method, channel, args) => {
  await expect(electron.exposed[api][method](...args)).resolves.toBe(`${channel} answer`)
  expect(electron.invoke.mock.calls).toEqual([[channel, ...args]])
})

it('exposes nothing beyond the listed calls and the activity subscription', () => {
  const exposed = Object.entries(electron.exposed).flatMap(([api, methods]) =>
    Object.keys(methods).map((method) => `${api}.${method}`)
  )
  const expected = [...calls.map(([api, method]) => `${api}.${method}`), 'activity.onChange']
  expect(exposed.sort()).toEqual(expected.sort())
})

it('delivers activity without the IPC event and stops after unsubscribing', () => {
  const callback = vi.fn()
  const unsubscribe = electron.exposed.activity.onChange(callback) as () => void
  const [channel, listener] = electron.on.mock.calls[0]
  expect(channel).toBe('activity:change')
  listener({ sender: 'private' }, { current: null })
  expect(callback.mock.calls).toEqual([[{ current: null }]])
  unsubscribe()
  expect(electron.removeListener.mock.calls).toEqual([['activity:change', listener]])
})

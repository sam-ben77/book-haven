// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { EventEmitter } from 'node:events'
import type { ActivitySnapshot } from '../../src/shared/activity'
import type { WorkOptions } from '../../src/main/workService'
import { WorkClient } from '../../src/main/workClient'

interface FakeWorker extends EventEmitter {
  script: URL
  options: { workerData: unknown }
  postMessage: ReturnType<typeof vi.fn>
  terminate: ReturnType<typeof vi.fn>
}
const threads = vi.hoisted(() => ({ workers: [] as unknown[], startError: undefined as Error | undefined }))
vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events')
  class Worker extends EventEmitter {
    postMessage = vi.fn()
    terminate = vi.fn(async () => 1)
    constructor(
      readonly script: URL,
      readonly options: unknown
    ) {
      super()
      if (threads.startError) throw threads.startError
      threads.workers.push(this)
    }
  }
  return { Worker, default: { Worker } }
})

const options = { defaultDownloadDirectory: '/books' } as WorkOptions
const stopped = 'Background processing stopped. Restart Book Haven to try again.'
const busy: ActivitySnapshot = {
  current: { id: 1, title: 'Import', state: 'running', canPause: true, startedAt: 0 },
  recent: [{ id: 0, title: 'Scan', state: 'complete', canPause: false, startedAt: 0 }],
  downloads: { active: 1, queued: 2, revision: 7, transfers: [{ id: 'a', title: 'A' }] }
}
let publish: ReturnType<typeof vi.fn<(snapshot: ActivitySnapshot) => void>>
let log: ReturnType<typeof vi.spyOn>

function create(): { client: WorkClient; worker: FakeWorker } {
  const client = new WorkClient(options, publish)
  return { client, worker: threads.workers.at(-1) as FakeWorker }
}

beforeEach(() => {
  threads.workers.length = 0
  threads.startError = undefined
  publish = vi.fn()
  log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('matches answers to calls by ID and ignores answers to unknown calls', async () => {
  const { client, worker } = create()
  expect(worker.script.href).toMatch(/\/work-thread\.js$/)
  expect(worker.options).toEqual({ workerData: options })
  const count = client.call('catalogCount')
  const failed = expect(client.call('libraryAdd', 'md5:a')).rejects.toThrow('No such book')
  expect(worker.postMessage.mock.calls).toEqual([
    [{ id: 1, method: 'catalogCount', args: [] }],
    [{ id: 2, method: 'libraryAdd', args: ['md5:a'] }]
  ])
  worker.emit('message', { type: 'success', id: 99, value: 'unknown' })
  worker.emit('message', { type: 'failure', id: 2, message: 'No such book' })
  worker.emit('message', { type: 'success', id: 1, value: 42 })
  await failed
  await expect(count).resolves.toBe(42)
  expect(publish).not.toHaveBeenCalled()
})

it('publishes and keeps the latest activity', () => {
  const { client, worker } = create()
  expect(client.snapshot()).toEqual({
    current: null,
    recent: [],
    downloads: { active: 0, queued: 0, revision: 0, transfers: [] }
  })
  worker.emit('message', { type: 'activity', snapshot: busy })
  expect(client.snapshot()).toBe(busy)
  expect(publish.mock.calls).toEqual([[busy]])
})

it('rejects a call that cannot be sent and stays usable', async () => {
  const { client, worker } = create()
  worker.postMessage.mockImplementationOnce(() => {
    throw new Error('could not be cloned')
  })
  await expect(client.call('ready')).rejects.toThrow('could not be cloned')
  const next = client.call('ready')
  worker.emit('message', { type: 'success', id: 2, value: true })
  await expect(next).resolves.toBe(true)
})

it.each(['error', 'messageerror'])('reports unavailable processing once after a worker %s', async (name) => {
  const { client, worker } = create()
  worker.emit('message', { type: 'activity', snapshot: busy })
  const pending = expect(client.call('catalogCount')).rejects.toThrow(stopped)
  const cause = new Error('crashed')
  worker.emit(name, cause)
  await pending
  const unavailable = {
    current: null,
    recent: busy.recent,
    unavailable: true,
    downloads: { active: 0, queued: 0, revision: 8, transfers: [] }
  }
  expect(client.snapshot()).toEqual(unavailable)
  expect(log).toHaveBeenCalledWith('Book Haven background worker:', cause)
  worker.emit('exit', 1)
  worker.emit(name, cause)
  worker.emit('message', { type: 'activity', snapshot: busy })
  expect(publish.mock.calls).toEqual([[busy], [unavailable]])
  await expect(client.call('ready')).rejects.toThrow(stopped)
})

it.each([
  [0, []],
  [3, [['Book Haven background worker:', new Error('Background worker exit code: 3')]]]
])('becomes unavailable when the worker exits with code %i', async (code, logged) => {
  const { client, worker } = create()
  worker.emit('exit', code)
  expect(client.snapshot().unavailable).toBe(true)
  expect(log.mock.calls).toEqual(logged)
  await expect(client.call('ready')).rejects.toThrow(stopped)
})

it('stays constructed but unavailable when the worker cannot start', async () => {
  threads.startError = new Error('no threads')
  const client = new WorkClient(options, publish)
  expect(client.snapshot().unavailable).toBe(true)
  expect(log).toHaveBeenCalledWith('Book Haven background worker:', threads.startError)
  await expect(client.call('ready')).rejects.toThrow(stopped)
  await expect(client.shutdown()).resolves.toBeUndefined()
})

it('sends one shutdown, refuses later calls and does not report the closed worker', async () => {
  const { client, worker } = create()
  const shutdown = client.shutdown()
  expect(client.shutdown()).toBe(shutdown)
  await expect(client.call('ready')).rejects.toThrow('Book Haven is shutting down.')
  expect(worker.postMessage.mock.calls).toEqual([[{ id: 1, method: 'shutdown', args: [] }]])
  worker.emit('message', { type: 'success', id: 1, value: undefined })
  await expect(shutdown).resolves.toBeUndefined()
  worker.emit('exit', 0)
  expect(publish).not.toHaveBeenCalled()
  expect(worker.terminate).not.toHaveBeenCalled()
})

it('terminates a worker that does not shut down in time', async () => {
  vi.useFakeTimers()
  const { client, worker } = create()
  const shutdown = client.shutdown()
  await vi.advanceTimersByTimeAsync(9_999)
  expect(worker.terminate).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await shutdown
  expect(worker.terminate).toHaveBeenCalledTimes(1)
  expect(log).toHaveBeenCalledWith(expect.stringContaining('did not stop in time'))
})

// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActivitySnapshot } from '../../src/shared/activity'
import type { SearchRequest } from '../../src/main/searchClient'
import { openCatalog } from '../../src/main/services/catalog'
import { initializeLibrary } from '../../src/main/services/library'

class FakePort extends EventEmitter {
  postMessage = vi.fn()
  close = vi.fn()
}

let port: FakePort

function useThread(parentPort: FakePort | null, workerData?: unknown): void {
  const thread = { parentPort, workerData }
  vi.doMock('node:worker_threads', () => ({ ...thread, default: thread }))
}

beforeEach(() => {
  vi.resetModules()
  port = new FakePort()
})
afterEach(() => {
  vi.doUnmock('node:worker_threads')
  vi.doUnmock('better-sqlite3')
  vi.doUnmock('../../src/main/workService')
  vi.doUnmock('../../src/main/services/library')
})

describe('work thread', () => {
  const options = { defaultDownloadDirectory: '/books' }
  const service = {
    catalogCount: vi.fn(() => 5),
    libraryAdd: vi.fn(async (id: string) => id === 'md5:a'),
    setupPrepare: vi.fn(async (): Promise<unknown> => undefined),
    shutdown: vi.fn(async () => undefined),
    secret: vi.fn()
  }
  const create = vi.fn<(options: unknown, publish: (snapshot: ActivitySnapshot) => void) => typeof service>(
    () => service
  )

  async function start(): Promise<void> {
    vi.clearAllMocks()
    useThread(port, options)
    vi.doMock('../../src/main/workService', () => ({ createWorkService: create }))
    await import('../../src/main/workThread')
  }
  async function request(id: number, method: string, ...args: unknown[]): Promise<unknown> {
    port.emit('message', { id, method, args })
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ id })))
    return port.postMessage.mock.calls.find(([message]) => message.id === id)?.[0]
  }

  it('refuses to run outside a worker thread', async () => {
    useThread(null)
    await expect(import('../../src/main/workThread')).rejects.toThrow(
      'The work service must run in a worker thread.'
    )
  })

  it('runs allowed methods and forwards activity', async () => {
    await start()
    expect(create.mock.calls[0][0]).toBe(options)
    const snapshot = { current: null } as ActivitySnapshot
    create.mock.calls[0][1](snapshot)
    expect(port.postMessage.mock.calls).toEqual([[{ type: 'activity', snapshot }]])
    expect(await request(1, 'catalogCount')).toEqual({ type: 'success', id: 1, value: 5 })
    expect(await request(2, 'libraryAdd', 'md5:a')).toEqual({ type: 'success', id: 2, value: true })
    expect(port.close).not.toHaveBeenCalled()
  })

  it('answers failures with their message, or a general one for unknown values', async () => {
    await start()
    service.setupPrepare.mockRejectedValueOnce(new Error('Disk full'))
    expect(await request(1, 'setupPrepare')).toEqual({ type: 'failure', id: 1, message: 'Disk full' })
    service.setupPrepare.mockRejectedValueOnce('text')
    expect(await request(2, 'setupPrepare')).toEqual({
      type: 'failure',
      id: 2,
      message: 'The background operation failed.'
    })
  })

  it('refuses methods outside the protocol', async () => {
    await start()
    expect(await request(1, 'secret')).toEqual({
      type: 'failure',
      id: 1,
      message: 'The background worker cannot accept this request.'
    })
    expect(service.secret).not.toHaveBeenCalled()
  })

  it('accepts nothing after shutdown and closes its port, even when shutdown fails', async () => {
    await start()
    service.shutdown.mockRejectedValueOnce(new Error('busy'))
    port.emit('message', { id: 1, method: 'shutdown', args: [] })
    expect(await request(2, 'catalogCount')).toMatchObject({ type: 'failure', id: 2 })
    expect(service.catalogCount).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(port.close).toHaveBeenCalledTimes(1))
    expect(port.postMessage).toHaveBeenCalledWith({ type: 'failure', id: 1, message: 'busy' })
  })
})

describe('search thread', () => {
  let directory: string
  let writer: Database.Database
  let reader: Database.Database | undefined

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'bh-search-thread-'))
    writer = openCatalog(join(directory, 'catalog.db'))
    initializeLibrary(writer)
    writer
      .prepare(
        "INSERT INTO books VALUES ('md5:a', 'Synthetic title', 'Author', '2000', 'en', 'epub', '', '[]')"
      )
      .run()
    writer.exec("INSERT INTO book_terms(book_terms) VALUES ('rebuild')")
    // Keep the thread's own connection so that the test can close it.
    const { default: Sqlite } = await vi.importActual<{ default: typeof Database }>('better-sqlite3')
    vi.doMock('better-sqlite3', () => ({
      default: class extends Sqlite {
        constructor(...args: ConstructorParameters<typeof Database>) {
          super(...args)
          // eslint-disable-next-line @typescript-eslint/no-this-alias
          reader = this
        }
      }
    }))
  })
  afterEach(() => {
    reader?.close()
    reader = undefined
    writer.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function search(request: SearchRequest): unknown {
    port.emit('message', request)
    return port.postMessage.mock.calls.at(-1)?.[0]
  }

  it('refuses to run outside a worker thread', async () => {
    useThread(null)
    await expect(import('../../src/main/searchThread')).rejects.toThrow(
      'The search service must run in a worker thread.'
    )
    expect(reader).toBeUndefined()
  })

  it('searches the catalog and the library through a read-only connection', async () => {
    useThread(port, { directory })
    await import('../../src/main/searchThread')
    expect(reader?.readonly).toBe(true)
    expect(search({ id: 1, target: 'catalog', args: ['synthetic', 0, {}] })).toMatchObject({
      id: 1,
      page: { total: 1, books: [{ id: 'md5:a', title: 'Synthetic title' }] }
    })
    expect(search({ id: 2, target: 'library', args: ['', 0, {}] })).toMatchObject({
      id: 2,
      page: { total: 0, books: [] }
    })
  })

  it('answers invalid searches with their message, or a general one for unknown values', async () => {
    const failure = { value: new Error('Invalid library query') as unknown }
    vi.doMock('../../src/main/services/library', () => ({
      listBooks: () => {
        throw failure.value
      }
    }))
    useThread(port, { directory })
    await import('../../src/main/searchThread')
    const request: SearchRequest = { id: 3, target: 'library', args: ['x', 0, {}] }
    expect(search(request)).toEqual({ id: 3, message: 'Invalid library query' })
    failure.value = 'text'
    expect(search(request)).toEqual({ id: 3, message: 'The search failed.' })
  })
})

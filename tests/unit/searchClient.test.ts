// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SearchClient } from '../../src/main/searchClient'

let directory: string
let client: SearchClient | undefined

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'bh-search-'))
})
afterEach(() => {
  client?.close()
  vi.restoreAllMocks()
  rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
})

function create(ready: () => Promise<unknown> = () => Promise.resolve()): SearchClient {
  const script = join(directory, 'worker.mjs')
  writeFileSync(
    script,
    `import { parentPort } from 'node:worker_threads'
    parentPort.on('message', ({ id, args: [query, page] }) => {
      if (query === 'crash') process.exit(1)
      if (query === 'throw') throw new Error('broken search')
      if (query === 'hang') return
      parentPort.postMessage(query === 'bad' ? { id, message: 'Invalid book query' } : { id, page: { books: [], total: 7, page } })
    })`
  )
  client = new SearchClient(directory, ready, pathToFileURL(script))
  return client
}

it('returns pages, reports search errors and restarts after a crash', async () => {
  const search = create()
  await expect(search.search('catalog', 'x', 2, {})).resolves.toEqual({ books: [], total: 7, page: 2 })
  await expect(search.search('catalog', 'bad', 0, {})).rejects.toThrow('Invalid book query')
  await expect(search.search('library', 'crash', 0, {})).rejects.toThrow('stopped unexpectedly')
  await expect(search.search('library', 'x', 0, {})).resolves.toMatchObject({ total: 7 })
})

it('logs an uncaught worker error and ends the search it interrupted', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const search = create()
  await expect(search.search('catalog', 'throw', 0, {})).rejects.toThrow('stopped unexpectedly')
  expect(log).toHaveBeenCalledWith(
    'Book Haven search worker:',
    expect.objectContaining({ message: 'broken search' })
  )
})

it('does not search before the catalog is ready and ends pending searches on close', async () => {
  await expect(
    create(() => Promise.reject(new Error('not ready'))).search('catalog', 'x', 0, {})
  ).rejects.toThrow('not ready')
  const search = create()
  await search.search('catalog', 'x', 0, {})
  const pending = expect(search.search('catalog', 'hang', 0, {})).rejects.toThrow('shutting down')
  await new Promise((resolve) => setImmediate(resolve))
  search.close()
  await pending
  await expect(search.search('catalog', 'x', 0, {})).rejects.toThrow('shutting down')
})

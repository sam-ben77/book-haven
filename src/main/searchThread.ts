import Database from 'better-sqlite3'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { searchCatalogPage } from './services/catalog'
import { listBooks } from './services/library'
import type { SearchRequest, SearchResponse } from './searchClient'

const port = parentPort
if (!port) throw new Error('The search service must run in a worker thread.')
const { directory } = workerData as { directory: string }
// The work service owns all writes. WAL lets this connection read while an import runs.
const catalog = new Database(join(directory, 'catalog.db'), { readonly: true, fileMustExist: true })
const searches = { catalog: searchCatalogPage, library: listBooks }

port.on('message', ({ id, target, args }: SearchRequest) => {
  let response: SearchResponse
  try {
    response = { id, page: searches[target](catalog, ...args) }
  } catch (error) {
    response = { id, message: error instanceof Error ? error.message : 'The search failed.' }
  }
  port.postMessage(response)
})

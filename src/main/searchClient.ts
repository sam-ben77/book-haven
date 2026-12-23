import { Worker } from 'node:worker_threads'
import type { BookPage } from '../shared/inventory'

export interface SearchRequest {
  id: number
  target: 'catalog' | 'library'
  args: [query: unknown, page: unknown, options: unknown]
}
export type SearchResponse = { id: number; page: BookPage } | { id: number; message: string }

interface Pending {
  resolve: (page: BookPage) => void
  reject: (reason: Error) => void
}

/** Runs searches beside the work thread, so a slow search never delays imports or pausing. */
export class SearchClient {
  private worker: Worker | undefined
  private nextId = 0
  private closed = false
  private readonly pending = new Map<number, Pending>()

  /** `ready` resolves once the work service has created and migrated the catalog. */
  constructor(
    private readonly directory: string,
    private readonly ready: () => Promise<unknown>,
    private readonly script: URL = new URL('./search-thread.js', import.meta.url)
  ) {}

  async search(target: SearchRequest['target'], ...args: SearchRequest['args']): Promise<BookPage> {
    await this.ready()
    if (this.closed) throw new Error('Book Haven is shutting down.')
    const worker = (this.worker ??= this.start())
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      worker.postMessage({ id, target, args } satisfies SearchRequest)
    })
  }

  close(): void {
    this.closed = true
    const worker = this.worker
    this.fail(new Error('Book Haven is shutting down.'))
    // Read-only, so it is safe to stop in the middle of a search.
    void worker?.terminate()
  }

  private start(): Worker {
    const worker = new Worker(this.script, { workerData: { directory: this.directory } })
    worker.on('message', (response: SearchResponse) => {
      const request = this.pending.get(response.id)
      this.pending.delete(response.id)
      if ('page' in response) request?.resolve(response.page)
      else request?.reject(new Error(response.message))
    })
    worker.on('error', (error) => {
      console.error('Book Haven search worker:', error)
    })
    worker.once('exit', () => {
      // The next search starts a new worker.
      if (this.worker === worker) this.fail(new Error('The search stopped unexpectedly. Try again.'))
    })
    return worker
  }

  private fail(reason: Error): void {
    this.worker = undefined
    for (const request of this.pending.values()) request.reject(reason)
    this.pending.clear()
  }
}

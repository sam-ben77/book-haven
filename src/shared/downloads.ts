import type { LibraryOptions } from './inventory'

export type DownloadStatus = 'queued' | 'downloading' | 'completed' | 'failed' | 'paused'

export interface DownloadItem {
  id: string
  title: string
  fileName: string
  size: number
  fromArchive?: boolean
  /** Fetched over HTTPS from Project Gutenberg instead of BitTorrent. */
  direct?: boolean
  status: DownloadStatus
  error: string | null
}

export interface BulkDownloadResult {
  queued: number
  existing: number
  skipped: { bookId: string; title: string; reason: string }[]
}

export interface DownloadsApi {
  enqueue(bookId: string): Promise<DownloadItem | null>
  enqueueMany(bookIds: string[]): Promise<BulkDownloadResult | null>
  enqueueMatching(query: string, options: LibraryOptions): Promise<BulkDownloadResult | null>
  list(): Promise<DownloadItem[]>
  pause(id: string): Promise<void>
  resume(id: string): Promise<void>
  remove(id: string): Promise<void>
  open(id: string): Promise<void>
}

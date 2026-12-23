import { describe, expect, it } from 'vitest'
import { DownloadBookButton } from '../../src/renderer/src/components/DownloadBookButton'
import { book, button, click, deferred, render, statuses, stubApis } from './helpers/render'
import type { DownloadItem } from '../../src/shared/downloads'

const item: DownloadItem = { id: 'd', title: 'T', fileName: 'a.epub', size: 1, status: 'queued', error: null }

describe('download book button', () => {
  it('queues the book and blocks a second request meanwhile', async () => {
    const api = stubApis()
    const request = deferred<DownloadItem | null>()
    api.downloads.enqueue.mockReturnValue(request.promise)
    await render(<DownloadBookButton book={book('b1')} />)
    await click(button('Download book'))
    expect(api.downloads.enqueue.mock.calls).toEqual([['b1']])
    expect(button('Queuing…').disabled).toBe(true)
    await request.resolve(item)
    expect(button('Download book').disabled).toBe(false)
    expect(statuses()).toEqual(['See Downloads for this book’s status.'])
  })

  it('says nothing when the user cancelled', async () => {
    stubApis()
    await render(<DownloadBookButton book={book('b1')} />)
    await click(button('Download book'))
    expect(statuses()).toEqual([])
  })

  it.each([
    [new Error("Error invoking remote method 'downloads:enqueue': Error: No file found."), 'No file found.'],
    [new Error(''), 'Could not queue this book.'],
    ['not an error', 'Could not queue this book.']
  ])('explains the failure %s', async (error, message) => {
    stubApis().downloads.enqueue.mockRejectedValue(error)
    await render(<DownloadBookButton book={book('b1')} />)
    await click(button('Download book'))
    expect(statuses()).toEqual([message])
    expect(button('Download book').disabled).toBe(false)
  })

  it('can be disabled from outside', async () => {
    stubApis()
    await render(<DownloadBookButton book={book('b1')} disabled />)
    expect(button('Download book').disabled).toBe(true)
  })
})

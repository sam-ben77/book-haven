import type { ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { BookActionsMenu } from '../../src/renderer/src/components/DownloadSelectionButton'
import { button, click, deferred, get, queryAll, render, statuses, stubApis, textOf } from './helpers/render'
import type { BulkDownloadResult } from '../../src/shared/downloads'

type Props = ComponentProps<typeof BookActionsMenu>
const matching = { query: 'dune', options: { language: 'en' }, total: 3, limit: 10 }

async function show(props: Partial<Props> = {}): Promise<{ onUpdate: () => void; onClear: () => void }> {
  const handlers = { onUpdate: vi.fn(), onClear: vi.fn() }
  await render(
    <BookActionsMenu selection={new Set(['a', 'b'])} disabled={false} catalog {...handlers} {...props} />
  )
  return handlers
}

const open = (): Promise<void> => click(button('Book actions'))
const pick = async (name: string): Promise<void> => {
  await open()
  await click(get('menuitem', name))
}
const isDisabled = (name: string): boolean => get('menuitem', name).getAttribute('aria-disabled') === 'true'

describe('book actions menu', () => {
  it('is unavailable without a selection or matches, or when disabled', async () => {
    stubApis()
    await show({ selection: new Set() })
    await show({ selection: new Set(), matching: { ...matching, total: 0 } })
    await show({ disabled: true })
    expect(queryAll<HTMLButtonElement>('button', 'Book actions').map((item) => item.disabled)).toEqual([
      true,
      true,
      true
    ])
  })

  it('offers only the matches when nothing is selected', async () => {
    const api = stubApis()
    await show({ selection: new Set(), matching })
    await open()
    expect(isDisabled('Bookmark selected')).toBe(true)
    expect(isDisabled('Download selected')).toBe(true)
    expect(isDisabled('Clear selection')).toBe(true)
    await click(get('menuitem', 'Download all 3 matches'))
    expect(api.downloads.enqueueMatching.mock.calls).toEqual([['dune', { language: 'en' }]])
    expect(api.downloads.enqueueMany).not.toHaveBeenCalled()
  })

  it('asks to narrow a search with too many matches', async () => {
    stubApis()
    await show({ matching: { ...matching, total: 11 } })
    await open()
    expect(isDisabled('Narrow search to 10 matches to download all')).toBe(true)
  })

  it('updates and clears the selection', async () => {
    stubApis()
    const { onUpdate, onClear } = await show()
    await pick('Bookmark selected')
    expect(onUpdate).toHaveBeenCalledTimes(1)
    await pick('Clear selection')
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('removes books when it is used in the library', async () => {
    stubApis()
    const { onUpdate } = await show({ catalog: false })
    await open()
    expect(queryAll('menuitem', 'Bookmark selected')).toHaveLength(0)
    await click(get('menuitem', 'Remove selected'))
    expect(onUpdate).toHaveBeenCalledTimes(1)
  })

  it('queues the selected books and reports the skipped ones', async () => {
    const api = stubApis()
    const request = deferred<BulkDownloadResult | null>()
    api.downloads.enqueueMany.mockReturnValue(request.promise)
    await show({ matching })
    await pick('Download selected')
    expect(api.downloads.enqueueMany.mock.calls).toEqual([[['a', 'b']]])
    expect(button('Queuing…').disabled).toBe(true)
    await request.resolve({
      queued: 1,
      existing: 2,
      skipped: [
        { bookId: 'a', title: 'Dune', reason: 'no file' },
        { bookId: 'b', title: '', reason: 'too large' }
      ]
    })
    expect(statuses()).toEqual(['1 queued, 2 already in Downloads, 2 skipped.'])
    expect([...document.querySelectorAll('details li')].map(textOf)).toEqual([
      'Dune: no file',
      'b: too large'
    ])
  })

  it('shows no skipped list when every book was queued', async () => {
    stubApis().downloads.enqueueMany.mockResolvedValue({ queued: 2, existing: 0, skipped: [] })
    await show()
    await pick('Download selected')
    expect(statuses()).toEqual(['2 queued, 0 already in Downloads, 0 skipped.'])
    expect(document.querySelector('details')).toBeNull()
  })

  it('stays silent after a cancelled request and replaces an error on the next try', async () => {
    const api = stubApis()
    api.downloads.enqueueMany.mockRejectedValueOnce(new Error('busy'))
    await show()
    await pick('Download selected')
    expect(statuses()).toEqual(['Could not queue these books. Try again after any import finishes.'])
    await pick('Download selected')
    expect(statuses()).toEqual([])
    expect(button('Book actions').disabled).toBe(false)
  })
})

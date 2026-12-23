// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startApp, stopApp, type MainApp } from './helpers/mainApp'
import { BOOK_SELECTION_LIMIT } from '../../src/shared/inventory'

const job = '01234567-89ab-cdef-0123-456789abcdef'
let main: MainApp

beforeEach(async () => {
  main = await startApp()
})
afterEach(stopApp)

describe('queueing downloads', () => {
  it('explains BitTorrent and queues a book only after the user agrees', async () => {
    main.answer(0)
    await expect(main.invoke('downloads:enqueue', 'md5:a')).resolves.toBeNull()
    expect(main.message()).toMatchObject({
      type: 'warning',
      message: 'Queue 1 book for BitTorrent download?',
      defaultId: 0,
      cancelId: 0
    })
    expect(main.message().detail).toMatch(/^Trackers and peers can see your IP address/)
    expect(main.work.call).not.toHaveBeenCalled()
    main.answer(1)
    await expect(main.invoke('downloads:enqueue', 'md5:a')).resolves.toBe('downloadsEnqueue result')
    expect(main.called('downloadsEnqueue')).toEqual([['md5:a']])
  })

  it('describes Project Gutenberg books as direct HTTPS downloads', async () => {
    main.answer(0)
    await expect(main.invoke('downloads:enqueue', 'gutenberg:12')).resolves.toBeNull()
    expect(main.message()).toMatchObject({
      type: 'question',
      title: 'Download from Project Gutenberg?',
      message: 'Queue 1 book for download?',
      cancelId: 0
    })
    expect(main.message().detail).toContain('without BitTorrent')
    main.answer(1)
    await expect(main.invoke('downloads:enqueue', 'gutenberg:12')).resolves.toBe('downloadsEnqueue result')
  })

  it('removes duplicates and names both sources of a mixed selection', async () => {
    const ids = ['md5:a', 'gutenberg:12', 'md5:b', 'md5:a']
    main.answer(0)
    await expect(main.invoke('downloads:enqueue-many', ids)).resolves.toBeNull()
    expect(main.message().message).toBe('Queue 2 books for BitTorrent download?')
    expect(main.message().detail).toMatch(/^1 book from Project Gutenberg will download over HTTPS/)
    expect(main.message().detail).toContain('Trackers and peers can see your IP address')
    expect(main.work.call).not.toHaveBeenCalled()
    main.answer(1)
    await expect(main.invoke('downloads:enqueue-many', ids)).resolves.toBe('downloadsEnqueueMany result')
    expect(main.called('downloadsEnqueueMany')).toEqual([[['md5:a', 'gutenberg:12', 'md5:b']]])
  })

  it('queues all matching books after a confirmation and asks nothing without matches', async () => {
    main.work.results.downloadMatchingIds = []
    const options = { language: 'en' }
    await expect(main.invoke('downloads:enqueue-matching', 'dune', options)).resolves.toEqual({
      queued: 0,
      existing: 0,
      skipped: []
    })
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
    main.work.results.downloadMatchingIds = ['md5:a', 'md5:b']
    main.answer(0)
    await expect(main.invoke('downloads:enqueue-matching', 'dune', options)).resolves.toBeNull()
    expect(main.called('downloadsEnqueueMany')).toEqual([])
    main.answer(1)
    await expect(main.invoke('downloads:enqueue-matching', 'dune', options)).resolves.toBe(
      'downloadsEnqueueMany result'
    )
    expect(main.called('downloadMatchingIds')).toContainEqual(['dune', options])
    expect(main.called('downloadsEnqueueMany')).toEqual([[['md5:a', 'md5:b']]])
  })

  it.each([
    ['downloads:enqueue', 1, 'Invalid book ID.'],
    ['downloads:enqueue', '', 'Invalid book ID.'],
    ['downloads:enqueue', 'x'.repeat(10001), 'Invalid book ID.'],
    ['downloads:enqueue-many', 'md5:a', 'Invalid download selection.'],
    ['downloads:enqueue-many', [], 'Invalid download selection.'],
    ['downloads:enqueue-many', Array(BOOK_SELECTION_LIMIT + 1).fill('md5:a'), 'Invalid download selection.'],
    ['downloads:enqueue-many', [1], 'Invalid book ID.'],
    ['downloads:enqueue-many', [''], 'Invalid book ID.'],
    ['downloads:enqueue-many', ['x'.repeat(10001)], 'Invalid book ID.']
  ])('refuses %s with invalid input %#', async (channel, input, message) => {
    await expect(main.invoke(channel, input)).rejects.toThrow(message)
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
    expect(main.work.call).not.toHaveBeenCalled()
  })

  it.each(['md5:a', 'gutenberg:12'])(
    'does not queue %s when the page or the app closes during the question',
    async (id) => {
      const { webContents } = main.windows[0]
      main.duringMessage(() => {
        webContents.destroyed = true
      })
      await expect(main.invoke('downloads:enqueue', id)).resolves.toBeNull()
      webContents.destroyed = false
      main.duringMessage(() => main.quit())
      await expect(main.invoke('downloads:enqueue', id)).resolves.toBeNull()
      expect(main.work.call).not.toHaveBeenCalled()
    }
  )

  it('asks one question at a time', async () => {
    let answer: (value: { response: number }) => void = () => undefined
    main.dialog.showMessageBox.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    const first = main.invoke('downloads:enqueue', 'md5:a')
    await expect(main.invoke('downloads:enqueue', 'md5:b')).rejects.toThrow('Wait for the current operation')
    await expect(main.invoke('downloads:resume', job)).resolves.toBeUndefined()
    answer({ response: 1 })
    await expect(first).resolves.toBe('downloadsEnqueue result')
    expect(main.work.call).toHaveBeenCalledTimes(1)
  })

  it('reports a window that closed while matching books were looked up', async () => {
    main.work.call.mockImplementation(async () => {
      main.windows.length = 0
      return ['md5:a']
    })
    await expect(main.invoke('downloads:enqueue-matching', 'x', {})).rejects.toThrow('Window unavailable.')
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
  })
})

describe('existing downloads', () => {
  it('lists, pauses and removes downloads', async () => {
    await expect(main.invoke('downloads:list')).resolves.toBe('downloadsList result')
    await expect(main.invoke('downloads:pause', job)).resolves.toBe('downloadsPause result')
    await expect(main.invoke('downloads:remove', job)).resolves.toBe('downloadsRemove result')
    expect(main.work.call.mock.calls).toEqual([
      ['downloadsList'],
      ['downloadsPause', job],
      ['downloadsRemove', job]
    ])
  })

  it.each(['downloads:pause', 'downloads:resume', 'downloads:remove', 'downloads:open'])(
    'refuses malformed IDs for %s',
    async (channel) => {
      for (const id of [1, 'short', 'Z'.repeat(36)])
        await expect(main.invoke(channel, id)).rejects.toThrow('Invalid download ID.')
      expect(main.work.call).not.toHaveBeenCalled()
    }
  )

  it('resumes a direct download without the BitTorrent question', async () => {
    main.work.results.downloadsList = [{ id: job, direct: true }]
    await expect(main.invoke('downloads:resume', job)).resolves.toBe('downloadsResume result')
    expect(main.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('resumes a BitTorrent download only after the user agrees', async () => {
    main.work.results.downloadsList = [{ id: 'other', direct: true }, { id: job }]
    main.answer(0)
    await main.invoke('downloads:resume', job)
    expect(main.message()).toMatchObject({
      title: 'Continue BitTorrent download?',
      defaultId: 0,
      cancelId: 0
    })
    expect(main.called('downloadsResume')).toEqual([])
    main.answer(1)
    await main.invoke('downloads:resume', job)
    expect(main.called('downloadsResume')).toEqual([[job]])
  })

  it('does not resume when the page or the app closes during the question', async () => {
    main.work.results.downloadsList = []
    const { webContents } = main.windows[0]
    main.duringMessage(() => {
      webContents.destroyed = true
    })
    await main.invoke('downloads:resume', job)
    webContents.destroyed = false
    main.duringMessage(() => main.quit())
    await main.invoke('downloads:resume', job)
    expect(main.dialog.showMessageBox).toHaveBeenCalledTimes(2)
    expect(main.called('downloadsResume')).toEqual([])
    await main.invoke('downloads:resume', job)
    expect(main.called('downloadsList')).toHaveLength(2)
  })

  it('asks nothing when quitting or another question began while downloads were read', async () => {
    let answer: (value: { response: number }) => void = () => undefined
    main.dialog.showMessageBox.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    let other: Promise<unknown> | undefined
    main.work.call.mockImplementationOnce(async () => {
      other = main.invoke('downloads:enqueue', 'md5:a')
      return []
    })
    await main.invoke('downloads:resume', job)
    answer({ response: 0 })
    await expect(other).resolves.toBeNull()
    main.work.call.mockImplementationOnce(async () => {
      main.quit()
      return []
    })
    await main.invoke('downloads:resume', job)
    expect(main.dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(main.called('downloadsResume')).toEqual([])
  })

  it('opens a finished file and reports when the system cannot', async () => {
    main.work.results.downloadsFile = '/books/a.epub'
    await expect(main.invoke('downloads:open', job)).resolves.toBeUndefined()
    expect(main.shell.openPath.mock.calls).toEqual([['/books/a.epub']])
    main.shell.openPath.mockResolvedValue('no application')
    await expect(main.invoke('downloads:open', job)).rejects.toThrow(
      'Your operating system could not open this file.'
    )
  })

  it('does not open a file once the page or the app is closing', async () => {
    main.windows[0].webContents.destroyed = true
    await main.invoke('downloads:open', job)
    main.windows[0].webContents.destroyed = false
    main.quit()
    await main.invoke('downloads:open', job)
    expect(main.called('downloadsFile')).toEqual([[job], [job]])
    expect(main.shell.openPath).not.toHaveBeenCalled()
  })
})

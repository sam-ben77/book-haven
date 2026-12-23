import type { ComponentProps } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BooksPanel } from '../../src/renderer/src/components/BooksPanel'
import {
  book,
  button,
  checkbox,
  choose,
  click,
  combobox,
  deferred,
  get,
  queryAll,
  render,
  statuses,
  stubApis,
  textbox,
  textOf,
  type
} from './helpers/render'
import type { BookPage, BookResolution, ManifestCandidate } from '../../src/shared/inventory'

type Props = ComponentProps<typeof BooksPanel>
type Api = ReturnType<typeof stubApis>

const pageOf = (ids: string[], values: Partial<BookPage> = {}): BookPage => ({
  books: ids.map((id) => book(id)),
  total: ids.length,
  page: 0,
  ...values
})
const plain = { language: '', collection: '', sort: null }
const searchBox = {
  Catalog: 'Search books by title, author, or ISBN',
  Library: 'Search library by title, author, or ISBN'
}
const searchButton = { Catalog: 'Search books', Library: 'Search library' }

let api: Api
beforeEach(() => {
  api = stubApis()
})

async function show(mode: Props['mode'], values: Partial<Props> = {}) {
  const onNavigate = vi.fn()
  const ui = (next: Partial<Props>): React.JSX.Element => (
    <BooksPanel mode={mode} active revision={0} bookCount={5} onNavigate={onNavigate} {...values} {...next} />
  )
  const view = await render(ui({}))
  return { onNavigate, update: (next: Partial<Props>) => view.rerender(ui(next)) }
}

async function search(mode: Props['mode'], query: string): Promise<void> {
  await type(textbox(searchBox[mode]), query)
  await click(button(searchButton[mode]))
}

async function showResults(page: BookPage): Promise<Awaited<ReturnType<typeof show>>> {
  api.catalog.search.mockResolvedValue(page)
  const view = await show('Catalog')
  await search('Catalog', 'dune')
  return view
}

const titles = (): string[] =>
  [...document.querySelectorAll('tbody td:nth-child(2)')].map((cell) => textOf(cell))
const select = (id: string): Promise<void> => click(checkbox(`Select Title ${id} (${id})`))
async function pick(action: string): Promise<void> {
  await click(button('Book actions'))
  await click(get('menuitem', action))
}

describe('catalog search', () => {
  it('asks for a search before it queries the catalog', async () => {
    await show('Catalog')
    expect(queryAll('heading', 'Find your next book')).toHaveLength(1)
    expect(api.catalog.search).not.toHaveBeenCalled()
  })

  it('leads to the setup while there is no index', async () => {
    const { onNavigate } = await show('Catalog', { bookCount: 0 })
    await search('Catalog', 'dune')
    expect(api.catalog.search).not.toHaveBeenCalled()
    await click(button('Go to Database Setup'))
    expect(onNavigate).toHaveBeenCalledTimes(1)
  })

  it('searches for the trimmed text and shows the matches', async () => {
    const request = deferred<BookPage>()
    api.catalog.search.mockReturnValue(request.promise)
    await show('Catalog')
    await search('Catalog', '  dune ')
    expect(api.catalog.search.mock.calls).toEqual([['dune', 0, plain]])
    expect(statuses()).toEqual(['Searching the catalog…'])
    expect(button('Book actions').disabled).toBe(true)
    await request.resolve(pageOf(['a', 'b']))
    expect(titles()).toEqual(['Title a', 'Title b'])
    expect(textOf(document.querySelector('nav')!)).toContain('Page 1 of 1 · 2 books')
  })

  it('shows only the newest search', async () => {
    const first = deferred<BookPage>()
    const second = deferred<BookPage>()
    const third = deferred<BookPage>()
    api.catalog.search
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise)
    await show('Catalog')
    await search('Catalog', 'one')
    await search('Catalog', 'two')
    await search('Catalog', 'three')
    await third.resolve(pageOf(['new']))
    await first.resolve(pageOf(['old']))
    await second.reject()
    expect(titles()).toEqual(['Title new'])
  })

  it('can repeat a failed search', async () => {
    api.catalog.search.mockRejectedValueOnce(new Error('locked')).mockResolvedValue(pageOf(['a']))
    await show('Catalog')
    await search('Catalog', 'dune')
    expect(queryAll('heading', 'Could not search the catalog')).toHaveLength(1)
    await click(button('Try again'))
    expect(titles()).toEqual(['Title a'])
  })

  it('clears a search without matches', async () => {
    await show('Catalog')
    await search('Catalog', 'nothing')
    expect(queryAll('heading', 'No books match this search')).toHaveLength(1)
    await click(button('Clear search and filters'))
    expect(textbox(searchBox.Catalog).value).toBe('')
    expect(queryAll('heading', 'Find your next book')).toHaveLength(1)
  })

  it('does nothing while its section is hidden', async () => {
    const { update } = await show('Library', { active: false })
    expect(api.library.list).not.toHaveBeenCalled()
    expect(api.catalog.collections).not.toHaveBeenCalled()
    await update({ active: true })
    expect(api.library.list).toHaveBeenCalledTimes(1)
    expect(api.catalog.collections).toHaveBeenCalledTimes(1)
  })
})

describe('filters, sorting and pages', () => {
  const lastOptions = (): unknown[] => api.catalog.search.mock.lastCall!

  it('filters by language, custom language code and collection', async () => {
    api.catalog.collections.mockResolvedValue(['Sci-Fi'])
    await showResults(pageOf(['a']))
    await select('a')
    await choose(combobox('Language'), 'de')
    expect(lastOptions()).toEqual(['dune', 0, { ...plain, language: 'de' }])
    expect(textOf()).toContain('0 selected')
    await choose(combobox('Language'), 'other')
    await type(textbox('Other language code'), ' e,o')
    expect(textbox('Other language code').value).toBe(' eo')
    expect(lastOptions()).toEqual(['dune', 0, { ...plain, language: 'eo' }])
    await choose(combobox('Collection'), 'Sci-Fi')
    expect(lastOptions()).toEqual(['dune', 0, { ...plain, language: 'eo', collection: 'Sci-Fi' }])
  })

  it('lists languages by their name', async () => {
    await show('Catalog')
    const names = [...combobox('Language').options].map(({ text }) => text)
    expect(names[0]).toBe('All languages')
    expect(names.at(-1)).toBe('Other language…')
    expect(names).toContain('German')
    const listed = names.slice(1, -1)
    expect(listed).toEqual([...listed].sort((a, b) => a.localeCompare(b)))
  })

  it('works without collections when they cannot be read', async () => {
    api.catalog.collections.mockRejectedValue(new Error('locked'))
    await showResults(pageOf(['a']))
    expect([...combobox('Collection').options].map(({ text }) => text)).toEqual(['All collections'])
    expect(titles()).toEqual(['Title a'])
  })

  it('ignores collections of an older catalog', async () => {
    const old = deferred<string[]>()
    api.catalog.collections.mockReturnValueOnce(old.promise).mockResolvedValue(['New'])
    const { update } = await show('Catalog')
    await update({ revision: 1 })
    await old.resolve(['Old'])
    expect([...combobox('Collection').options].map(({ text }) => text)).toEqual(['All collections', 'New'])
  })

  it('moves between pages and returns to the first one when sorting', async () => {
    api.catalog.search.mockImplementation(async (_query, page) => pageOf([`p${page}`], { total: 51, page }))
    await show('Catalog')
    await search('Catalog', 'dune')
    expect(button('Previous').disabled).toBe(true)
    await click(button('Next'))
    await click(button('Next'))
    expect(titles()).toEqual(['Title p2'])
    expect(textOf(document.querySelector('nav')!)).toContain('Page 3 of 3 · 51 books')
    expect(button('Next').disabled).toBe(true)
    await click(button('Previous'))
    expect(titles()).toEqual(['Title p1'])
    await click(button('Author'))
    expect(lastOptions()).toEqual(['dune', 0, { ...plain, sort: { field: 'author', direction: 'asc' } }])
  })

  it('follows the page the catalog actually returned', async () => {
    api.catalog.search
      .mockResolvedValueOnce(pageOf(['a'], { total: 26 }))
      .mockResolvedValue(pageOf(['b'], { total: 1 }))
    await show('Catalog')
    await search('Catalog', 'dune')
    await click(button('Next'))
    expect(titles()).toEqual(['Title b'])
    expect(textOf(document.querySelector('nav')!)).toContain('Page 1 of 1 · 1 book')
    expect(lastOptions()).toEqual(['dune', 0, plain])
  })
})

describe('bookmarking', () => {
  it('bookmarks one book and keeps the selection', async () => {
    api.catalog.search.mockResolvedValue(
      pageOf([], { books: [book('a'), book('b', { title: '' })], total: 2 })
    )
    await show('Catalog')
    await search('Catalog', 'dune')
    await select('a')
    const request = deferred<number>()
    api.library.addMany.mockReturnValue(request.promise)
    await click(button('Bookmark untitled book'))
    expect(api.library.addMany.mock.calls).toEqual([[['b']]])
    expect(button('Bookmark Title a').disabled).toBe(true)
    await request.resolve(1)
    expect(statuses()).toEqual(['Bookmarked 1 book.'])
    expect(checkbox('Select Title a (a)').checked).toBe(true)
  })

  it.each([
    [2, 'Bookmarked 2 books.'],
    [1, 'Bookmarked 1 book. Books already in your library were left as they were.'],
    [0, 'Already in your library or no longer available.']
  ])('bookmarks the selection when %i of 2 books are new', async (count, message) => {
    api.library.addMany.mockResolvedValue(count)
    await showResults(pageOf(['a', 'b']))
    await select('a')
    await select('b')
    await pick('Bookmark selected')
    expect(api.library.addMany.mock.calls).toEqual([[['a', 'b']]])
    expect(statuses()).toEqual([message])
    expect(textOf()).toContain('0 selected')
  })

  it('keeps the selection when bookmarking fails', async () => {
    api.library.addMany.mockRejectedValue(new Error('locked'))
    await showResults(pageOf(['a']))
    await select('a')
    await pick('Bookmark selected')
    expect(statuses()).toEqual(['Could not bookmark the books. Try again.'])
    expect(checkbox('Select Title a (a)').checked).toBe(true)
  })

  it('clears the selection and downloads all matches of the current search', async () => {
    await showResults(pageOf(['a'], { total: 7 }))
    await select('a')
    await pick('Clear selection')
    expect(checkbox('Select Title a (a)').checked).toBe(false)
    await pick('Download all 7 matches')
    expect(api.downloads.enqueueMatching.mock.calls).toEqual([['dune', plain]])
  })
})

describe('library', () => {
  it('shows the saved books and leads to the catalog when there are none', async () => {
    const request = deferred<BookPage>()
    api.library.list.mockReturnValue(request.promise)
    const { onNavigate } = await show('Library')
    expect(api.library.list.mock.calls).toEqual([['', 0, plain]])
    expect(statuses()).toEqual(['Loading your library…'])
    await request.resolve(pageOf([]))
    expect(queryAll('heading', 'Your library is empty')).toHaveLength(1)
    await click(button('Browse Catalog'))
    expect(onNavigate).toHaveBeenCalledTimes(1)
  })

  it('tells an empty library from an empty search', async () => {
    await show('Library')
    await search('Library', 'dune')
    expect(queryAll('heading', 'No saved books match this search.')).toHaveLength(1)
    await click(button('Clear search and filters'))
    expect(queryAll('heading', 'Your library is empty')).toHaveLength(1)
  })

  it('reports a library that cannot be read', async () => {
    api.library.list.mockRejectedValue(new Error('locked'))
    await show('Library')
    expect(queryAll('heading', 'Could not load your library')).toHaveLength(1)
  })

  it('has no catalog actions', async () => {
    api.library.list.mockResolvedValue(pageOf(['a']))
    await show('Library')
    expect(queryAll('button', 'Bookmark Title a')).toHaveLength(0)
    expect(document.querySelector('tbody details')).toBeNull()
    expect(queryAll('button', 'Download book')).toHaveLength(1)
  })

  it('removes selected books only after confirmation', async () => {
    const confirm = vi.fn<(text?: string) => boolean>().mockReturnValueOnce(false).mockReturnValue(true)
    vi.stubGlobal('confirm', confirm)
    api.library.list.mockResolvedValueOnce(pageOf(['a', 'b', 'c'])).mockResolvedValue(pageOf(['c']))
    await show('Library')
    await select('a')
    await select('b')
    await pick('Remove selected')
    expect(confirm.mock.calls).toEqual([
      ['Remove 2 selected books from your library? Downloads and catalog entries will stay.']
    ])
    expect(api.library.removeMany).not.toHaveBeenCalled()
    await pick('Remove selected')
    expect(api.library.removeMany.mock.calls).toEqual([[['a', 'b']]])
    expect(statuses()).toEqual(['Removed 2 books from your library.'])
    expect(titles()).toEqual(['Title c'])
    expect(textOf()).toContain('0 selected')
  })

  it('names a single removed book and reports a failure', async () => {
    const confirm = vi.fn<(text?: string) => boolean>(() => true)
    vi.stubGlobal('confirm', confirm)
    api.library.list.mockResolvedValue(pageOf(['a']))
    api.library.removeMany.mockRejectedValueOnce(new Error('locked'))
    await show('Library')
    await select('a')
    await pick('Remove selected')
    expect(statuses()).toEqual(['Could not remove the books. Try again.'])
    await pick('Remove selected')
    expect(confirm).toHaveBeenLastCalledWith(
      'Remove the selected book from your library? Downloads and catalog entries will stay.'
    )
    expect(statuses()).toEqual(['Removed 1 book from your library.'])
  })
})

describe('download details', () => {
  const file: ManifestCandidate = { btih: 'abc', name: 'a.epub', group: 'g', index: 0, size: 12, md5: null }
  const details = (id: string): HTMLElement =>
    checkbox(`Select Title ${id} (${id})`).closest('tr')!.querySelector('details')!
  const lines = (id: string): string[] => [...details(id).querySelectorAll('p')].map(textOf)
  const open = (id: string): Promise<void> => click(details(id).querySelector('summary')!)
  const none = 'No matching file was found.'

  it('are not offered for books that come directly from Project Gutenberg', async () => {
    await showResults(pageOf(['gutenberg:12', 'b']))
    expect(document.querySelectorAll('tbody details')).toHaveLength(1)
    expect(details('b').textContent).toContain('Download details')
  })

  it('checks one book at a time and names the file it found', async () => {
    const request = deferred<BookResolution>()
    api.catalog.resolve.mockReturnValue(request.promise)
    await showResults(pageOf(['a', 'b']))
    await open('a')
    await open('b')
    await click(button('Check available files', details('a')))
    expect(api.catalog.resolve.mock.calls).toEqual([['a']])
    expect(button('Checking…', details('a')).disabled).toBe(true)
    expect(button('Check available files', details('b')).disabled).toBe(true)
    await request.resolve({ candidates: [file], ambiguous: false })
    expect(lines('a')).toEqual([
      'A matching file was found. Book Haven checks it after downloading.',
      'a.epub (12 bytes)'
    ])
    expect(lines('b')).toEqual([])
    expect(queryAll('button', 'Look for download information')).toHaveLength(0)
  })

  it('refuses to pick between several files', async () => {
    api.catalog.resolve.mockResolvedValue({
      candidates: [file, { ...file, index: 1, member: 'inner.epub' }],
      ambiguous: true
    })
    await showResults(pageOf(['a']))
    await open('a')
    await click(button('Check available files'))
    expect(lines('a')).toEqual([
      'Several files match. Book Haven cannot safely pick one.',
      'a.epub (12 bytes)',
      'inner.epub (12 bytes)'
    ])
  })

  it('looks up missing download information and checks again', async () => {
    api.databaseSetup.syncBookManifests.mockResolvedValue({
      indexed: 1,
      failed: 0,
      paused: false,
      discoveryPending: false
    })
    await showResults(pageOf(['a']))
    await open('a')
    await click(button('Check available files'))
    expect(lines('a')).toEqual([none])
    api.catalog.resolve.mockResolvedValue({ candidates: [file], ambiguous: false })
    await click(button('Look for download information'))
    expect(api.databaseSetup.syncBookManifests.mock.calls).toEqual([['a']])
    expect(lines('a')).toContain('a.epub (12 bytes)')
  })

  it.each([
    [1, 'Could not get the download information. Try again later.'],
    [0, 'No new download information was found for this book.']
  ])('explains a lookup with %i failures that added nothing', async (failed, message) => {
    api.databaseSetup.syncBookManifests.mockResolvedValue({
      indexed: 0,
      failed,
      paused: false,
      discoveryPending: false
    })
    await showResults(pageOf(['a']))
    await open('a')
    await click(button('Check available files'))
    await click(button('Look for download information'))
    expect(statuses()).toContain(message)
    expect(lines('a')).toEqual([none])
  })

  it('stops after a cancelled lookup', async () => {
    await showResults(pageOf(['a']))
    await open('a')
    await click(button('Check available files'))
    await click(button('Look for download information'))
    expect(api.catalog.resolve).toHaveBeenCalledTimes(1)
    expect(button('Look for download information').disabled).toBe(false)
  })

  it('reports a failed check', async () => {
    api.catalog.resolve.mockRejectedValue(new Error('locked'))
    await showResults(pageOf(['a']))
    await open('a')
    await click(button('Check available files'))
    expect(statuses()).toEqual([
      'Could not check for download files. If you have a local torrent file, you can add it in Database.'
    ])
    expect(button('Check available files').disabled).toBe(false)
  })
})

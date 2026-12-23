import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../../src/renderer/src/App'
import {
  book,
  button,
  click,
  deferred,
  get,
  job,
  overview,
  queryAll,
  render,
  snapshot,
  stubApis,
  textOf
} from './helpers/render'

let api: ReturnType<typeof stubApis>
const scrollTo = vi.fn()

beforeEach(() => {
  api = stubApis()
  scrollTo.mockClear()
  vi.stubGlobal('scrollTo', scrollTo)
})

const nav = (): HTMLElement => document.querySelector('nav[aria-label="Main navigation"]')!
const go = (name: string): Promise<void> => click(button(name, nav()))
const currentPage = (): string[] =>
  queryAll('heading', undefined, document.querySelector('main')!)
    .filter(({ tagName }) => tagName === 'H2')
    .map(textOf)
const workspaceStatus = (): string[] => [...document.querySelectorAll('footer dd')].map(textOf)

describe('navigation', () => {
  it('starts with the database and marks the current section', async () => {
    await render(<App />)
    expect(currentPage()).toEqual(['Database'])
    expect(button('Database', nav()).getAttribute('aria-current')).toBe('page')
    for (const name of ['Library', 'Catalog', 'Downloads', 'Activity', 'Settings', 'Database']) {
      await go(name)
      expect(currentPage()).toEqual([name])
      const marked = queryAll('button', undefined, nav()).filter((item) => item.hasAttribute('aria-current'))
      expect(marked.map(textOf)).toEqual([name])
    }
  })

  it('scrolls to the top but leaves the focus in the navigation', async () => {
    await render(<App />)
    const main = document.querySelector('main')!
    main.scrollTop = 200
    scrollTo.mockClear()
    button('Library', nav()).focus()
    await go('Library')
    expect(main.scrollTop).toBe(0)
    expect(scrollTo.mock.calls).toEqual([[{ top: 0 }]])
    expect(document.activeElement).toBe(button('Library', nav()))
  })

  it('moves the focus to the new heading when a page links to another one', async () => {
    api.activity.snapshot.mockResolvedValue(snapshot({ current: job() }))
    await render(<App />)
    const follow = async (link: string, target: string): Promise<void> => {
      await click(button(link))
      expect(currentPage()).toEqual([target])
      expect(document.activeElement).toBe(get('heading', target))
    }
    await follow('View activity', 'Activity')
    await follow('Manage downloads', 'Downloads')
    await follow('Browse Catalog', 'Catalog')
    await follow('Go to Database Setup', 'Database')
    await go('Library')
    await follow('Browse Catalog', 'Catalog')
  })
})

describe('workspace status', () => {
  it('shows that it is checking at first', async () => {
    api.catalog.count.mockReturnValue(deferred<number>().promise)
    api.activity.snapshot.mockReturnValue(deferred<ReturnType<typeof snapshot>>().promise)
    await render(<App />)
    expect(workspaceStatus()).toEqual(['Checking…', '—'])
  })

  it.each([
    [0, 'Not built', null],
    [1, '1 book ready', '1 book in your offline catalog'],
    [12, '12 books ready', '12 books in your offline catalog']
  ])('describes a catalog of %i books', async (count, label, title) => {
    api.catalog.count.mockResolvedValue(count)
    await render(<App />)
    expect(workspaceStatus()[0]).toBe(label)
    expect(document.querySelector('footer dd')!.getAttribute('title')).toBe(title)
  })

  it('shows running transfers and jobs', async () => {
    await render(<App />)
    expect(workspaceStatus()[1]).toBe('0')
    expect(queryAll('button', 'Activity', nav())).toHaveLength(1)
    await api.emit(
      snapshot({ current: job(), downloads: { active: 2, queued: 0, revision: 1, transfers: [] } })
    )
    expect(workspaceStatus()[1]).toBe('2')
    expect(queryAll('button', 'Activity (job running)', nav())).toHaveLength(1)
  })

  it('says when transfers and the index cannot be read', async () => {
    api.catalog.count.mockRejectedValue(new Error('locked'))
    api.activity.snapshot.mockRejectedValue(new Error('gone'))
    await render(<App />)
    expect(workspaceStatus()).toEqual(['Unavailable', 'Unavailable'])
    await go('Catalog')
    expect(queryAll('heading', 'Set up your catalog')).toHaveLength(0)
  })

  it('counts again after the catalog changed and refreshes the library', async () => {
    api.catalog.count.mockResolvedValueOnce(0).mockResolvedValue(3)
    api.databaseSetup.buildStarter.mockResolvedValue({ completed: 2, skipped: 0, paused: false })
    await render(<App />)
    await go('Library')
    expect(queryAll('heading', 'Your library is empty')).toHaveLength(1)
    await go('Database')
    api.library.list.mockResolvedValue({ books: [book('a')], total: 1, page: 0 })
    await click(button('Build Starter Index'))
    expect(workspaceStatus()[0]).toBe('3 books ready')
    await go('Library')
    expect(textOf(get('region', 'Library'))).toContain('Title a')
  })

  it.each(['resolve', 'reject'] as const)('ignores an outdated count that %ss late', async (outcome) => {
    const old = deferred<number>()
    api.catalog.count.mockReturnValueOnce(old.promise).mockResolvedValue(3)
    api.databaseSetup.overview.mockResolvedValue(overview())
    await render(<App />)
    await click(button('Build Starter Index'))
    expect(workspaceStatus()[0]).toBe('3 books ready')
    await (outcome === 'resolve' ? old.resolve(99) : old.reject())
    expect(workspaceStatus()[0]).toBe('3 books ready')
  })
})

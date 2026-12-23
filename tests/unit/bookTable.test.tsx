import type { ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { BookTable, toggleBookSort } from '../../src/renderer/src/components/BookTable'
import { book, button, checkbox, click, get, queryAll, render, textOf } from './helpers/render'
import { BOOK_SELECTION_LIMIT } from '../../src/shared/inventory'

type Props = ComponentProps<typeof BookTable>
const pageBox = (): HTMLInputElement => checkbox('Select all books on this page')
const others = (count: number): string[] => Array.from({ length: count }, (_, index) => `other-${index}`)

async function show(props: Partial<Props> = {}): Promise<{
  onSort: ReturnType<typeof vi.fn<Props['onSort']>>
  onSelectionChange: ReturnType<typeof vi.fn<Props['onSelectionChange']>>
}> {
  const onSort = vi.fn<Props['onSort']>()
  const onSelectionChange = vi.fn<Props['onSelectionChange']>()
  await render(
    <BookTable
      caption="Books"
      books={[book('a'), book('b')]}
      selected={new Set()}
      sort={null}
      onSort={onSort}
      onSelectionChange={onSelectionChange}
      {...props}
    />
  )
  return { onSort, onSelectionChange }
}

const cells = (row: number): string[] =>
  [...document.querySelectorAll(`tbody tr:nth-child(${row}) td`)].slice(1).map(textOf)

describe('book sorting', () => {
  it('cycles a column through ascending, descending and unsorted', () => {
    const first = toggleBookSort(null, 'title')
    const second = toggleBookSort(first, 'title')
    expect(first).toEqual({ field: 'title', direction: 'asc' })
    expect(second).toEqual({ field: 'title', direction: 'desc' })
    expect(toggleBookSort(second, 'title')).toBeNull()
    expect(toggleBookSort(second, 'author')).toEqual({ field: 'author', direction: 'asc' })
  })

  it('asks for a sort and marks the sorted column', async () => {
    const { onSort } = await show({ sort: { field: 'author', direction: 'asc' } })
    await click(button('ISBN'))
    expect(onSort.mock.calls).toEqual([['isbn']])
    const marks = (): (string | null)[] =>
      [...document.querySelectorAll('th')].map((header) => header.getAttribute('aria-sort'))
    expect(marks()).toEqual([null, null, 'ascending', null, null])
  })

  it('marks a descending column', async () => {
    await show({ sort: { field: 'title', direction: 'desc' } })
    expect(button('Title').closest('th')?.getAttribute('aria-sort')).toBe('descending')
  })
})

describe('book table', () => {
  it('shows the details of each book and its actions', async () => {
    await show({
      books: [
        book('a', {
          title: 'Dune',
          author: 'Herbert',
          isbn: '123',
          format: 'epub',
          language: 'en, eng,de,,not a code',
          collections: ['Sci-Fi']
        }),
        book('b', { title: '' }),
        book('c', { collections: ['Only collection'] })
      ],
      actions: ({ id }) => <button>Open {id}</button>
    })
    expect(cells(1)).toEqual(['DuneEPUBSci-Fi', 'Herbert', '123', 'EnglishGermannot a code', 'Open a'])
    expect(cells(2)).toEqual(['Untitled', 'Unknown author', '—', '—', 'Open b'])
    expect(cells(3)[0]).toBe('Title cOnly collection')
    expect(checkbox('Select untitled book (b)').checked).toBe(false)
    expect(textOf(get('region', 'Books table area').querySelector('thead')!)).toContain('Actions')
  })

  it('has no action column without actions', async () => {
    await show()
    expect(cells(1)).toHaveLength(4)
  })

  it('selects and deselects single books without changing the given selection', async () => {
    const selected = new Set(['b'])
    const { onSelectionChange } = await show({ selected })
    expect(pageBox().indeterminate).toBe(true)
    await click(checkbox('Select Title a (a)'))
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set(['b', 'a']))
    await click(checkbox('Select Title b (b)'))
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set())
    expect(selected).toEqual(new Set(['b']))
  })

  it('selects and deselects the whole page but keeps other pages', async () => {
    const first = await show({ selected: new Set(['other']) })
    await click(pageBox())
    expect(first.onSelectionChange).toHaveBeenLastCalledWith(new Set(['other', 'a', 'b']))
    document.body.replaceChildren()
    const second = await show({ selected: new Set(['other', 'a', 'b']) })
    expect(pageBox().checked).toBe(true)
    await click(pageBox())
    expect(second.onSelectionChange).toHaveBeenLastCalledWith(new Set(['other']))
  })

  it('fills the selection exactly up to the limit', async () => {
    const full = [...others(BOOK_SELECTION_LIMIT - 2), 'b']
    const { onSelectionChange } = await show({ selected: new Set(full) })
    await click(pageBox())
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set([...full, 'a']))
  })

  it('blocks new selections at the limit but still allows removing', async () => {
    await show({ selected: new Set([...others(BOOK_SELECTION_LIMIT - 1), 'b']) })
    expect(pageBox().disabled).toBe(true)
    expect(checkbox('Select Title a (a)').disabled).toBe(true)
    expect(checkbox('Select Title b (b)').disabled).toBe(false)
  })

  it('cannot select anything while disabled or empty', async () => {
    await show({ disabled: true })
    expect(queryAll<HTMLInputElement>('checkbox').map((box) => box.disabled)).toEqual([true, true, true])
    document.body.replaceChildren()
    await show({ books: [] })
    expect(pageBox().disabled).toBe(true)
    expect(pageBox().checked).toBe(false)
  })
})

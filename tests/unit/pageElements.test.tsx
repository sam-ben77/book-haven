import { Search } from 'lucide-react'
import { describe, expect, it } from 'vitest'
import { EmptyState, PageHeading, ToolRow } from '../../src/renderer/src/components/PageElements'
import { get, queryAll, render, textOf } from './helpers/render'

describe('page elements', () => {
  it('renders a focusable page heading with an optional subtitle', async () => {
    const { container, rerender } = await render(
      <PageHeading id="page" title="Library" subtitle="Your books" />
    )
    const heading = get('heading', 'Library')
    expect(heading.id).toBe('page')
    heading.focus()
    expect(document.activeElement).toBe(heading)
    expect(textOf(container)).toBe('LibraryYour books')
    await rerender(<PageHeading id="page" title="Library" />)
    expect(container.querySelector('p')).toBeNull()
  })

  it('shows an empty state with its action', async () => {
    const { container } = await render(
      <EmptyState icon={Search} title="Nothing here" description="Try again later.">
        <button>Reload</button>
      </EmptyState>
    )
    expect(textOf(container)).toBe('Nothing hereTry again later.Reload')
    expect(queryAll('button', 'Reload')).toHaveLength(1)
  })

  it('labels a tool row with its title and description', async () => {
    const { container } = await render(
      <ToolRow title="Import" description="Add a file.">
        <input aria-label="File" />
      </ToolRow>
    )
    expect(get('heading', 'Import').tagName).toBe('H4')
    expect(textOf(container)).toBe('ImportAdd a file.')
    expect(queryAll('textbox', 'File')).toHaveLength(1)
  })
})

import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { queryAll, stubApis } from './helpers/render'

afterEach(() => {
  delete document.documentElement.dataset.theme
})

it('applies the stored theme and starts the app in the page', async () => {
  stubApis()
  vi.stubGlobal('scrollTo', () => undefined)
  vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'book-haven-theme' ? 'light' : null) })
  const page = document.body.appendChild(document.createElement('div'))
  page.id = 'root'
  await act(async () => {
    await import('../../src/renderer/src/main')
  })
  expect(document.documentElement.dataset.theme).toBe('light')
  expect(queryAll('heading', 'Book Haven', page)).toHaveLength(1)
  expect(queryAll('heading', 'Database', page)).toHaveLength(1)
})

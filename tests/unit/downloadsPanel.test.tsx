import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { DownloadsPanel } from '../../src/renderer/src/components/DownloadsPanel'

it('shows the progress of a running download only', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const item = { fileName: 'a.epub', size: 1, error: null }
  Object.assign(window, {
    activity: {
      onChange: () => () => undefined,
      snapshot: async () => ({
        current: null,
        recent: [],
        downloads: {
          active: 1,
          queued: 1,
          revision: 1,
          transfers: [{ id: 'run', title: 'Running', percent: 42 }]
        }
      })
    },
    downloads: {
      list: async () => [
        { ...item, id: 'run', title: 'Running', status: 'downloading' },
        { ...item, id: 'wait', title: 'Waiting', status: 'queued' }
      ]
    }
  })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  await act(async () => {
    root.render(<DownloadsPanel onBrowse={() => undefined} />)
  })
  const bars = container.querySelectorAll('progress')
  expect(bars).toHaveLength(1)
  expect(bars[0].value).toBe(42)
  expect(bars[0].getAttribute('aria-label')).toBe('Download progress for Running')
  expect(container.textContent).toContain('42%')
  await act(async () => {
    root.unmount()
  })
  vi.unstubAllGlobals()
})

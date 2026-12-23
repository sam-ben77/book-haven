import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyTheme, readTheme, storeTheme } from '../../src/renderer/src/lib/theme'

function stubStorage(storage: Partial<Storage>): void {
  vi.stubGlobal('localStorage', storage)
}

function memoryStorage(): Map<string, string> {
  const values = new Map<string, string>()
  stubStorage({
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value)
  })
  return values
}

afterEach(() => {
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.theme
})

describe('theme preference', () => {
  it('uses the dark theme until another one is stored', () => {
    memoryStorage()
    expect(readTheme()).toBe('dark')
  })

  it('reads back a stored theme', () => {
    memoryStorage()
    storeTheme('light')
    expect(readTheme()).toBe('light')
    storeTheme('dark')
    expect(readTheme()).toBe('dark')
  })

  it('treats an unknown stored value as dark', () => {
    memoryStorage().set('book-haven-theme', 'purple')
    expect(readTheme()).toBe('dark')
  })

  it('falls back to dark and ignores writes when storage is unavailable', () => {
    const denied = vi.fn(() => {
      throw new Error('storage is blocked')
    })
    stubStorage({ getItem: denied, setItem: denied })
    expect(readTheme()).toBe('dark')
    expect(() => storeTheme('light')).not.toThrow()
    expect(denied).toHaveBeenCalledTimes(2)
  })

  it('marks the document with the applied theme', () => {
    applyTheme('light')
    expect(document.documentElement.dataset.theme).toBe('light')
  })
})

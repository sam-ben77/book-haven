import { StrictMode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsPanel } from '../../src/renderer/src/components/SettingsPanel'
import {
  appSettings,
  button,
  click,
  deferred,
  get,
  queryAll,
  render,
  settle,
  statuses,
  stubApis,
  textbox,
  textOf,
  type
} from './helpers/render'
import { unreadableSettingsMessage, type AppSettings } from '../../src/shared/settings'

const fields = {
  concurrency: 'Max Concurrent Downloads',
  downloadKiBps: 'Bandwidth Limit (KiB/s, 0 = Unlimited)',
  uploadKiBps: 'Upload Limit (KiB/s)',
  retryLimit: 'Automatic retries'
}
const save = 'Save transfer settings'
const stored = new Map<string, string>()

beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value)
  })
})

describe('settings panel', () => {
  it('shows the saved settings once they are loaded', async () => {
    const api = stubApis()
    const request = deferred<AppSettings>()
    api.settings.get.mockReturnValue(request.promise)
    const { container } = await render(<SettingsPanel />)
    expect(statuses()).toEqual(['Loading settings…'])
    expect(queryAll('button')).toHaveLength(0)
    await request.resolve(appSettings)
    expect(statuses()).toEqual([])
    expect(textOf(container)).toContain('/data/index')
    expect(textOf(container)).toContain('/data/books')
    expect(Object.values(fields).map((name) => textbox(name).value)).toEqual(['3', '0', '64', '2'])
  })

  it('can load again after a failure', async () => {
    const api = stubApis()
    api.settings.get.mockRejectedValueOnce(new Error('unreadable'))
    await render(<SettingsPanel />)
    expect(statuses()).toEqual(['Could not load settings.'])
    await click(button('Try again'))
    expect(statuses()).toEqual([])
    expect(textbox(fields.concurrency).value).toBe('3')
    expect(queryAll('button', 'Try again')).toHaveLength(0)
  })

  it.each(['resolve', 'reject'] as const)('ignores an abandoned load that %ss late', async (outcome) => {
    const api = stubApis()
    const abandoned = deferred<AppSettings>()
    api.settings.get.mockReturnValueOnce(abandoned.promise)
    // Strict mode mounts twice, so the first request belongs to a closed panel.
    const { container } = await render(
      <StrictMode>
        <SettingsPanel />
      </StrictMode>
    )
    expect(textOf(container)).toContain('/data/index')
    const old = { ...appSettings, databaseDirectory: '/old/index' }
    await (outcome === 'resolve' ? abandoned.resolve(old) : abandoned.reject())
    expect(textOf(container)).toContain('/data/index')
    expect(statuses()).toEqual([])
  })

  it('applies and remembers the chosen theme', async () => {
    stubApis()
    await render(<SettingsPanel />)
    const light = get<HTMLInputElement>('radio', 'Light')
    expect(get<HTMLInputElement>('radio', 'Dark').checked).toBe(true)
    await click(light)
    expect(light.checked).toBe(true)
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(stored.get('book-haven-theme')).toBe('light')
    await click(get('radio', 'Dark'))
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('saves edited transfer settings as numbers and shows what was stored', async () => {
    const api = stubApis()
    const request = deferred<AppSettings>()
    api.settings.update.mockReturnValue(request.promise)
    await render(<SettingsPanel />)
    await type(textbox(fields.concurrency), '4')
    await type(textbox(fields.downloadKiBps), '500')
    await type(textbox(fields.uploadKiBps), '10')
    await type(textbox(fields.retryLimit), '5')
    await click(button(save))
    const sent = { concurrency: 4, downloadKiBps: 500, uploadKiBps: 10, retryLimit: 5 }
    expect(api.settings.update.mock.calls).toEqual([[sent]])
    expect(button(save).disabled).toBe(true)
    expect(button('Choose database folder').disabled).toBe(true)
    await request.resolve({ ...appSettings, ...sent, downloadKiBps: 499 })
    expect(textbox(fields.downloadKiBps).value).toBe('499')
    expect(statuses()).toEqual(['Transfer settings saved.'])
  })

  it('does not send a second save while the first one is open', async () => {
    const api = stubApis()
    api.settings.update.mockReturnValue(deferred<AppSettings>().promise)
    const { container } = await render(<SettingsPanel />)
    await click(button(save))
    const form = container.querySelector('form')!
    const submit = new Event('submit', { bubbles: true, cancelable: true })
    await settle(() => void form.dispatchEvent(submit))
    expect(submit.defaultPrevented).toBe(true)
    expect(api.settings.update).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      new Error(`Error invoking remote method 'x': Error: ${unreadableSettingsMessage}`),
      unreadableSettingsMessage
    ],
    [new Error('EACCES'), 'Could not save transfer settings. Check that the app data directory is writable.'],
    ['EACCES', 'Could not save transfer settings. Check that the app data directory is writable.']
  ])('keeps the edited values when saving fails with %s', async (error, message) => {
    stubApis().settings.update.mockRejectedValue(error)
    await render(<SettingsPanel />)
    await type(textbox(fields.retryLimit), '1')
    await click(button(save))
    expect(statuses()).toEqual([message])
    expect(textbox(fields.retryLimit).value).toBe('1')
    expect(button(save).disabled).toBe(false)
  })

  it.each([
    ['database', 'databaseDirectory', 'Database folder saved. Restart Book Haven to use it.'],
    ['downloads', 'downloadDirectory', 'New downloads will be saved to this folder.']
  ] as const)('changes the %s folder and keeps unsaved edits', async (kind, key, message) => {
    const api = stubApis()
    api.settings.chooseDirectory.mockResolvedValue({ ...appSettings, [key]: '/new/place' })
    const { container } = await render(<SettingsPanel />)
    await type(textbox(fields.retryLimit), '1')
    await click(button(`Choose ${kind} folder`))
    expect(api.settings.chooseDirectory.mock.calls).toEqual([[kind]])
    expect(textOf(container)).toContain('/new/place')
    expect(statuses()).toEqual([message])
    expect(textbox(fields.retryLimit).value).toBe('1')
  })

  it('changes nothing when choosing a folder is cancelled', async () => {
    const api = stubApis()
    const request = deferred<AppSettings | null>()
    api.settings.chooseDirectory.mockReturnValue(request.promise)
    const { container } = await render(<SettingsPanel />)
    await click(button('Choose downloads folder'))
    expect(button('Choose downloads folder').disabled).toBe(true)
    await request.resolve(null)
    expect(statuses()).toEqual([])
    expect(textOf(container)).toContain('/data/books')
    expect(button('Choose downloads folder').disabled).toBe(false)
  })

  it('reports a folder that cannot be used', async () => {
    stubApis().settings.chooseDirectory.mockRejectedValue(new Error('ENOENT'))
    await render(<SettingsPanel />)
    await click(button('Choose downloads folder'))
    expect(statuses()).toEqual([
      'Could not change the directory. Check that it still exists and is accessible.'
    ])
  })
})

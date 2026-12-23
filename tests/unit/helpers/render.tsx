import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, vi } from 'vitest'
import type { ActivityApi, ActivityJob, ActivitySnapshot } from '../../../src/shared/activity'
import type { DatabaseSetupApi, SetupOverview } from '../../../src/shared/databaseSetup'
import type { DownloadsApi } from '../../../src/shared/downloads'
import type { Book, BookPage, CatalogApi, InventoryApi, LibraryApi } from '../../../src/shared/inventory'
import type { AppSettings, SettingsApi } from '../../../src/shared/settings'

const roots: Root[] = []

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount()
  })
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

export async function render(ui: ReactNode): Promise<{
  container: HTMLElement
  rerender: (next: ReactNode) => Promise<void>
  unmount: () => Promise<void>
}> {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  roots.push(root)
  const rerender = (next: ReactNode): Promise<void> => settle(() => root.render(next))
  await rerender(ui)
  return {
    container,
    rerender,
    unmount: async () => {
      roots.splice(roots.indexOf(root), 1)
      await settle(() => root.unmount())
    }
  }
}

/** Runs an update and waits until React has applied everything it caused. */
export async function settle(update: () => void): Promise<void> {
  await act(async () => update())
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => Promise<void>
  reject: (error?: Error) => Promise<void>
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return {
    promise,
    resolve: (value) => settle(() => resolve(value)),
    reject: (error = new Error('failed')) => settle(() => reject(error))
  }
}

const tidy = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim()

function isShown(element: Element): boolean {
  if (element.closest('[hidden]')) return false
  const details = element.closest('details:not([open])')
  return !details || !!element.closest('summary')
}

function nameOf(element: Element): string {
  const label = element.getAttribute('aria-label')
  if (label) return label
  const labelledBy = element.getAttribute('aria-labelledby')
  if (labelledBy) return tidy(document.getElementById(labelledBy)?.textContent)
  const labels = (element as HTMLInputElement).labels
  if (!labels?.length) return tidy(element.textContent)
  const copy = labels[0].cloneNode(true) as HTMLElement
  copy.querySelectorAll('select').forEach((select) => select.remove())
  return tidy(copy.textContent)
}

const selectors = {
  button: 'button, [role="button"]',
  checkbox: 'input[type="checkbox"]',
  combobox: 'select',
  heading: 'h1, h2, h3, h4',
  menuitem: '[role="menuitem"]',
  progressbar: 'progress',
  radio: 'input[type="radio"]',
  region: 'section, [role="region"]',
  tab: '[role="tab"]',
  textbox: 'input:not([type="checkbox"]):not([type="radio"])'
} as const
type Role = keyof typeof selectors

/** The visible elements with this role, and with this accessible name when one is given. */
export function queryAll<E extends HTMLElement = HTMLElement>(
  role: Role,
  name?: string,
  scope: ParentNode = document.body
): E[] {
  return [...scope.querySelectorAll<E>(selectors[role])].filter(
    (element) => isShown(element) && (name === undefined || nameOf(element) === name)
  )
}

export function get<E extends HTMLElement = HTMLElement>(role: Role, name: string, scope?: ParentNode): E {
  const found = queryAll<E>(role, name, scope)
  if (found.length === 1) return found[0]
  const names = queryAll(role, undefined, scope).map(nameOf)
  throw new Error(`Found ${found.length} of ${role} "${name}" among: ${names.join(' | ')}`)
}

export const button = (name: string, scope?: ParentNode): HTMLButtonElement =>
  get<HTMLButtonElement>('button', name, scope)
export const textbox = (name: string, scope?: ParentNode): HTMLInputElement =>
  get<HTMLInputElement>('textbox', name, scope)
export const combobox = (name: string, scope?: ParentNode): HTMLSelectElement =>
  get<HTMLSelectElement>('combobox', name, scope)
export const checkbox = (name: string, scope?: ParentNode): HTMLInputElement =>
  get<HTMLInputElement>('checkbox', name, scope)

/** The text of all visible, non-empty status messages. */
export function statuses(scope: ParentNode = document.body): string[] {
  return [...scope.querySelectorAll('[role="status"]')]
    .filter(isShown)
    .map((element) => tidy(element.textContent))
    .filter(Boolean)
}

export const textOf = (element: Element = document.body): string => tidy(element.textContent)

export async function click(element: HTMLElement): Promise<void> {
  if (element.matches(':disabled, [aria-disabled="true"]'))
    throw new Error(`"${nameOf(element)}" is disabled`)
  await settle(() => element.click())
}

export async function type(input: HTMLInputElement, value: string): Promise<void> {
  if (input.matches(':disabled')) throw new Error(`"${nameOf(input)}" is disabled`)
  await settle(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

export async function choose(select: HTMLSelectElement, value: string): Promise<void> {
  if (select.matches(':disabled')) throw new Error(`"${nameOf(select)}" is disabled`)
  await settle(() => {
    select.value = value
    if (select.value !== value) throw new Error(`"${nameOf(select)}" has no option "${value}"`)
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

export const book = (
  id: string,
  values: Partial<BookPage['books'][number]> = {}
): BookPage['books'][number] => {
  const plain: Book = { id, title: `Title ${id}`, author: '', year: '', language: '', format: '', isbn: '' }
  return { ...plain, collections: [], ...values }
}

export const job = (values: Partial<ActivityJob> = {}): ActivityJob => ({
  id: 1,
  title: 'Import records',
  state: 'running',
  canPause: false,
  startedAt: 0,
  ...values
})

export const snapshot = (values: Partial<ActivitySnapshot> = {}): ActivitySnapshot => ({
  current: null,
  recent: [],
  downloads: { active: 0, queued: 0, revision: 0, transfers: [] },
  ...values
})

export const overview = (values: Partial<SetupOverview> = {}): SetupOverview => ({
  sources: [],
  shards: [],
  running: false,
  progress: null,
  starter: { completed: 0, total: 2 },
  zlibrary3: { completed: 0, total: 3, mapReady: false },
  ...values
})

export const appSettings: AppSettings = {
  databaseDirectory: '/data/index',
  downloadDirectory: '/data/books',
  retryLimit: 2,
  downloadKiBps: 0,
  uploadKiBps: 64,
  concurrency: 3
}

/** Replaces every window API with mocks that describe a new, empty installation. */
export function stubApis() {
  const listeners = new Set<(next: ActivitySnapshot) => void>()
  const apis = {
    inventory: {
      chooseAndImport: vi.fn<InventoryApi['chooseAndImport']>(async () => null),
      indexManifest: vi.fn<InventoryApi['indexManifest']>(async () => null),
      indexFolder: vi.fn<InventoryApi['indexFolder']>(async () => null),
      resumeFolder: vi.fn<InventoryApi['resumeFolder']>(),
      count: vi.fn<InventoryApi['count']>(async () => 0),
      search: vi.fn<InventoryApi['search']>(async () => [])
    },
    catalog: {
      listShards: vi.fn<CatalogApi['listShards']>(async () => []),
      downloadShard: vi.fn<CatalogApi['downloadShard']>(async () => null),
      chooseAndImport: vi.fn<CatalogApi['chooseAndImport']>(async () => null),
      count: vi.fn<CatalogApi['count']>(async () => 0),
      collections: vi.fn<CatalogApi['collections']>(async () => []),
      search: vi.fn<CatalogApi['search']>(async () => ({ books: [], total: 0, page: 0 })),
      resolve: vi.fn<CatalogApi['resolve']>(async () => ({ candidates: [], ambiguous: false }))
    },
    library: {
      list: vi.fn<LibraryApi['list']>(async () => ({ books: [], total: 0, page: 0 })),
      add: vi.fn<LibraryApi['add']>(async () => true),
      addMany: vi.fn<LibraryApi['addMany']>(async (ids) => ids.length),
      remove: vi.fn<LibraryApi['remove']>(async () => true),
      removeMany: vi.fn<LibraryApi['removeMany']>(async (ids) => ids.length)
    },
    downloads: {
      enqueue: vi.fn<DownloadsApi['enqueue']>(async () => null),
      enqueueMany: vi.fn<DownloadsApi['enqueueMany']>(async () => null),
      enqueueMatching: vi.fn<DownloadsApi['enqueueMatching']>(async () => null),
      list: vi.fn<DownloadsApi['list']>(async () => []),
      pause: vi.fn<DownloadsApi['pause']>(async () => undefined),
      resume: vi.fn<DownloadsApi['resume']>(async () => undefined),
      remove: vi.fn<DownloadsApi['remove']>(async () => undefined),
      open: vi.fn<DownloadsApi['open']>(async () => undefined)
    },
    settings: {
      get: vi.fn<SettingsApi['get']>(async () => appSettings),
      update: vi.fn<SettingsApi['update']>(async (values) => ({ ...appSettings, ...values })),
      chooseDirectory: vi.fn<SettingsApi['chooseDirectory']>(async () => null)
    },
    databaseSetup: {
      overview: vi.fn<DatabaseSetupApi['overview']>(async () => overview()),
      fetchInventory: vi.fn<DatabaseSetupApi['fetchInventory']>(async () => null),
      fetchManifest: vi.fn<DatabaseSetupApi['fetchManifest']>(async () => null),
      prepare: vi.fn<DatabaseSetupApi['prepare']>(async () => null),
      generateInventory: vi.fn<DatabaseSetupApi['generateInventory']>(async () => null),
      buildStarter: vi.fn<DatabaseSetupApi['buildStarter']>(async () => null),
      syncBookManifests: vi.fn<DatabaseSetupApi['syncBookManifests']>(async () => null),
      importSource: vi.fn<DatabaseSetupApi['importSource']>(async () => null),
      build: vi.fn<DatabaseSetupApi['build']>(async () => null)
    },
    activity: {
      snapshot: vi.fn<ActivityApi['snapshot']>(async () => snapshot()),
      pause: vi.fn<ActivityApi['pause']>(async () => undefined),
      onChange: vi.fn<ActivityApi['onChange']>((listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      })
    }
  }
  Object.assign(window, apis)
  return {
    ...apis,
    listeners,
    emit: (next: ActivitySnapshot): Promise<void> =>
      settle(() => {
        for (const listener of listeners) listener(next)
      })
  }
}

// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchSetupInventory, fetchSetupManifest } from '../../src/main/services/setupFetch'

// The real pinned files are not part of the tests. Synthetic bytes take their digests instead.
const { pins } = vi.hoisted(() => ({ pins: new Map<string, string>() }))
vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>()
  return {
    ...crypto,
    createHash: (algorithm: string) => {
      const chunks: Buffer[] = []
      const hash = {
        update(bytes: Buffer | string) {
          chunks.push(Buffer.from(bytes as Buffer))
          return hash
        },
        digest(encoding: 'hex') {
          const bytes = Buffer.concat(chunks)
          return (
            pins.get(`${algorithm}:${bytes.toString('latin1')}`) ??
            crypto.createHash(algorithm).update(bytes).digest(encoding)
          )
        }
      }
      return hash
    }
  }
})

const INVENTORY_SHA256 = '19fd1013dbf37f0031f0a0ddde7e0f87ec1dc7a06939e0e2dbfcd794cb3d19dc'
const METADATA_BTIH = '2eafbb69cd213f597171e73d58fa5b6d162c8248'
const METADATA_SHA256 = '85be7c3a4c6e621c188a982c6f95b6cd5ad7d7da053feba07eee46afdfa7dcc0'
const SOURCE = 'https://annas-archive.gl/dyn/small_file/torrents/external/group/test.torrent'
const replay = (timestamp: string): string => `https://web.archive.org/web/${timestamp}id_/${SOURCE}`
const INFO = `d4:name4:test6:lengthi3e12:piece lengthi16e6:pieces20:${'x'.repeat(20)}e`
const HASH = createHash('sha1').update(INFO).digest('hex')
const MANIFEST = `d4:info${INFO}e`
const signal = new AbortController().signal
const fetchMock = vi.fn<typeof fetch>()
let directory: string

function pinnedInventory(record: Record<string, unknown>): string {
  const text = JSON.stringify([
    {
      btih: HASH,
      display_name: 'test.torrent',
      group_name: 'group',
      is_metadata: false,
      data_size: 3,
      ...record
    }
  ])
  pins.set(`sha256:${text}`, INVENTORY_SHA256)
  return text
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'bh-setup-pinned-'))
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected test request'))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => {
  pins.clear()
  vi.unstubAllGlobals()
  await rm(directory, { recursive: true, force: true })
})

describe('pinned setup inventory', () => {
  it('uses the archived copy with the pinned digest when the live source fails', async () => {
    const text = pinnedInventory({ url: SOURCE })
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(text))
    const result = await fetchSetupInventory(directory, signal)
    expect(result).toEqual({
      path: join(directory, 'torrents.json'),
      sha256: INVENTORY_SHA256,
      source: 'archive'
    })
    expect(await readFile(result.path, 'utf8')).toBe(text)
  })

  it.each([
    ['a live link from the pinned inventory', SOURCE, SOURCE],
    ['an archived link through its own capture', replay('20250101000000'), replay('20250101000000')]
  ])('finds %s', async (_label, url, requested) => {
    await writeFile(join(directory, 'torrents.json'), pinnedInventory({ url }))
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST))
    const path = await fetchSetupManifest(HASH, directory, signal)
    expect(await readFile(path, 'utf8')).toBe(MANIFEST)
    expect(fetchMock.mock.calls.map(([address]) => address)).toEqual([requested])
  })

  it('looks beside the manifest folder, but not beside other folders', async () => {
    await writeFile(join(directory, 'torrents.json'), pinnedInventory({ url: SOURCE }))
    fetchMock.mockResolvedValueOnce(new Response(MANIFEST))
    const other = join(directory, 'other')
    await expect(fetchSetupManifest(HASH, other, signal)).rejects.toThrow('No setup source for this infohash')
    const manifests = join(directory, 'manifests')
    await expect(fetchSetupManifest(HASH, manifests, signal)).resolves.toBe(
      join(manifests, `${HASH}.torrent`)
    )
  })

  it('asks for the inventory when none is stored beside the manifest folder', async () => {
    const manifests = join(directory, 'manifests')
    await mkdir(manifests)
    await expect(fetchSetupManifest(HASH, manifests, signal)).rejects.toThrow('No setup source')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    ['another release', { btih: 'a'.repeat(40), url: SOURCE }, 'No current setup source'],
    ['an obsolete release', { url: SOURCE, obsolete: true }, 'No current setup source'],
    ['a broken release', { url: SOURCE, partially_broken: true }, 'No current setup source'],
    ['a release without a link', {}, 'No current setup source'],
    ['an unapproved link', { url: 'https://example.invalid/test.torrent' }, 'Unapproved setup manifest URL']
  ])('does not download from an inventory with only %s', async (_label, record, message) => {
    await writeFile(join(directory, 'torrents.json'), pinnedInventory(record))
    await expect(fetchSetupManifest(HASH, directory, signal)).rejects.toThrow(message)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await readdir(directory)).toEqual(['torrents.json'])
  })
})

it('stores the pinned metadata manifest apart from other copies of the same release', async () => {
  pins.set(`sha256:${MANIFEST}`, METADATA_SHA256)
  pins.set(`sha1:${INFO}`, METADATA_BTIH)
  fetchMock.mockResolvedValueOnce(new Response(MANIFEST))
  const path = await fetchSetupManifest(METADATA_BTIH, directory, signal)
  expect(path).toBe(join(directory, `${METADATA_BTIH}.reference.torrent`))
  expect(await readFile(path, 'utf8')).toBe(MANIFEST)
})

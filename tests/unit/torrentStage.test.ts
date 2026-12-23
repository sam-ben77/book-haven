// @vitest-environment node
import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  discardTorrentStage,
  verifyTorrentWorkFiles,
  withTorrentStage,
  type TorrentStage
} from '../../src/main/services/torrentStage'
import { clearFaults, failOnce, interceptOnce } from './helpers/fsFaults'

vi.mock('node:fs/promises', async (importOriginal) =>
  (await import('./helpers/fsFaults')).withFaults(await importOriginal<typeof import('node:fs/promises')>())
)

const name = `${'a'.repeat(40)}-1`
const manifest = Buffer.from('synthetic manifest')
const data = Buffer.from('synthetic data')
const signal = new AbortController().signal
let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bh-stage-'))
})
afterEach(async () => {
  expect(clearFaults()).toBe(0)
  await rm(root, { recursive: true, force: true })
})

const stage = <T>(work: (stage: TorrentStage) => Promise<T>, key: string | undefined = name): Promise<T> =>
  withTorrentStage(root, key, manifest, signal, work)
const named = (expected: string) => (path: string) => basename(path) === expected
const pause = async (): Promise<never> => {
  throw new Error('paused')
}

describe('torrent work folders', () => {
  it('uses a private folder without a key and removes it even after a failure', async () => {
    const used: string[] = []
    const work = async ({ path, torrent }: TorrentStage): Promise<void> => {
      used.push(path)
      expect(await readFile(torrent)).toEqual(manifest)
    }
    await withTorrentStage(root, undefined, manifest, signal, work)
    await expect(
      withTorrentStage(root, undefined, manifest, signal, async (current) => {
        await work(current)
        await pause()
      })
    ).rejects.toThrow('paused')
    expect(new Set(used).size).toBe(2)
    expect(await readdir(root)).toEqual([])
  })

  it('keeps a failed keyed folder for resuming and removes it after success', async () => {
    await expect(stage(pause)).rejects.toThrow('paused')
    expect(await readdir(join(root, '.partial', name))).toEqual(['data', 'source.torrent'])
    await expect(stage(async () => 'finished')).resolves.toBe('finished')
    expect(await readdir(root)).toEqual([])
  })

  it('keeps the work of other transfers when one finishes', async () => {
    const other = join(root, '.partial', 'other')
    await stage(() => mkdir(other))
    expect(await readdir(join(root, '.partial'))).toEqual(['other'])
  })

  it('reports a finished transfer even if its work folder cannot be removed', async () => {
    failOnce('rm', named(name), 'EBUSY')
    await expect(stage(async () => 'finished')).resolves.toBe('finished')
    expect(await readdir(join(root, '.partial'))).toEqual([name])
  })

  it.each(['../escape', `${name}-short`, ''])('rejects the work key %j', async (key) => {
    await expect(stage(pause, key)).rejects.toThrow('Invalid torrent work key')
    await expect(discardTorrentStage(root, key)).rejects.toThrow('Invalid torrent work key')
    expect(await readdir(root)).toEqual([])
  })

  it('refuses a second transfer and a removal while the folder is in use', async () => {
    await stage(async () => {
      await expect(stage(pause)).rejects.toThrow('already transferring')
      await expect(discardTorrentStage(root, name)).rejects.toThrow('already transferring')
    })
    expect(await readdir(root)).toEqual([])
  })

  it('rejects a work folder path that is a file or cannot be created', async () => {
    await writeFile(join(root, '.partial'), '')
    await expect(stage(pause)).rejects.toThrow('not a regular directory')
    await expect(discardTorrentStage(root, name)).rejects.toThrow('not a regular directory')
    await expect(
      withTorrentStage(join(root, 'missing'), name, manifest, signal, pause)
    ).rejects.toHaveProperty('code', 'ENOENT')
  })

  it('does not resume with another manifest or a linked one', async () => {
    await expect(stage(pause)).rejects.toThrow('paused')
    const saved = join(root, '.partial', name, 'source.torrent')
    const changed = Buffer.from(manifest)
    changed[0]++
    for (const bytes of [changed, Buffer.from('short')]) {
      await writeFile(saved, bytes)
      await expect(stage(pause)).rejects.toThrow('does not match the current manifest')
    }
    await writeFile(saved, manifest)
    await link(saved, join(root, 'second name'))
    await expect(stage(pause)).rejects.toThrow('does not match the current manifest')
    await rm(saved)
    await mkdir(saved)
    await expect(stage(pause)).rejects.toThrow('does not match the current manifest')
  })

  it('passes on a manifest write failure', async () => {
    failOnce('writeFile', named('source.torrent'), 'ENOSPC')
    await expect(stage(pause)).rejects.toHaveProperty('code', 'ENOSPC')
  })
})

describe('torrent work file checks', () => {
  const check = (prepare: (folder: string) => Promise<unknown>, abort = signal): Promise<void> =>
    stage(async (current) => {
      await prepare(current.data)
      await verifyTorrentWorkFiles(current, abort)
    }, undefined)

  it('accepts nested regular files', async () => {
    await expect(
      check(async (folder) => {
        await mkdir(join(folder, 'nested'))
        await writeFile(join(folder, 'nested', 'fragment'), data)
      })
    ).resolves.toBeUndefined()
  })

  it('rejects symbolic and hard links', async () => {
    const message = 'unexpected file or link'
    await expect(check((folder) => symlink(root, join(folder, 'link'), 'junction'))).rejects.toThrow(message)
    await expect(
      check(async (folder) => {
        await writeFile(join(folder, 'one'), data)
        await link(join(folder, 'one'), join(folder, 'two'))
      })
    ).rejects.toThrow(message)
  })

  it('limits nesting and the number of entries', async () => {
    const nested = Array.from({ length: 41 }, () => 'd').join('/')
    await expect(check((folder) => mkdir(join(folder, nested), { recursive: true }))).rejects.toThrow(
      'too deeply nested'
    )
    async function* entries(folder: string): AsyncGenerator<{ name: string }> {
      const file = join(folder, 'file')
      await writeFile(file, data)
      const info = await stat(file)
      for (let i = 0; i <= 200_000; i++) {
        if (i < 200_000)
          interceptOnce(
            'lstat',
            (path) => path === file,
            () => info
          )
        yield { name: 'file' }
      }
    }
    await expect(
      check(async (folder) =>
        interceptOnce(
          'opendir',
          () => true,
          () => entries(folder)
        )
      )
    ).rejects.toThrow('too many entries')
  })

  it('stops when the caller cancels', async () => {
    const reason = new Error('cancelled')
    await expect(
      check((folder) => writeFile(join(folder, 'file'), data), AbortSignal.abort(reason))
    ).rejects.toBe(reason)
  })
})

describe('torrent publication', () => {
  const taken = 'already exists in the metadata folder'
  const output = (): string => join(root, 'published')

  it('publishes a complete payload and recognizes it after an interruption', async () => {
    await expect(
      stage(async (current) => {
        expect(await current.published(output(), data.length)).toBe(false)
        await writeFile(join(current.data, 'payload'), data)
        await current.publish(output(), data.length)
        await pause()
      })
    ).rejects.toThrow('paused')
    await stage(async (current) => {
      expect(await current.published(output(), data.length)).toBe(true)
      await expect(current.published(output(), data.length + 1)).rejects.toThrow(taken)
    })
    expect(await readFile(output())).toEqual(data)
  })

  it('does not take over an unrelated existing file', async () => {
    await writeFile(output(), data)
    await stage(async (current) => {
      await expect(current.published(output(), data.length)).rejects.toThrow(taken)
      await writeFile(join(current.data, 'payload'), data)
      await expect(current.published(output(), data.length)).rejects.toThrow(taken)
      await expect(current.publish(output(), data.length)).rejects.toHaveProperty('code', 'EEXIST')
      await expect(current.published(root, data.length)).rejects.toThrow(taken)
    })
  })

  it('passes on lookup failures instead of treating the files as missing', async () => {
    await writeFile(output(), data)
    await stage(async (current) => {
      failOnce('lstat', named('published'), 'EACCES')
      await expect(current.published(output(), data.length)).rejects.toHaveProperty('code', 'EACCES')
      failOnce('lstat', named('payload'), 'EIO')
      await expect(current.published(output(), data.length)).rejects.toHaveProperty('code', 'EIO')
    })
  })

  it('refuses a payload of the wrong size, a linked payload and a cancelled publication', async () => {
    const control = new AbortController()
    await withTorrentStage(root, name, manifest, control.signal, async (current) => {
      const payload = join(current.data, 'payload')
      await writeFile(payload, data)
      await expect(current.publish(output(), data.length + 1)).rejects.toThrow('unexpected size or type')
      await link(payload, join(current.data, 'copy'))
      await expect(current.publish(output(), data.length)).rejects.toThrow('unexpected size or type')
      await rm(join(current.data, 'copy'))
      control.abort()
      await expect(current.publish(output(), data.length)).rejects.toHaveProperty('name', 'AbortError')
    })
    expect(await readdir(root)).toEqual([])
  })
})

describe('discarding torrent work', () => {
  it('does nothing without saved work and keeps unrelated work', async () => {
    await expect(discardTorrentStage(root, name)).resolves.toBeUndefined()
    await expect(stage(pause)).rejects.toThrow('paused')
    await mkdir(join(root, '.partial', 'other'))
    await discardTorrentStage(root, name)
    expect(await readdir(join(root, '.partial'))).toEqual(['other'])
  })

  it('passes on a lookup failure', async () => {
    failOnce('lstat', named('.partial'), 'EACCES')
    await expect(discardTorrentStage(root, name)).rejects.toHaveProperty('code', 'EACCES')
  })
})

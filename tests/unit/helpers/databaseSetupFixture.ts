import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCatalog } from '../../../src/main/services/catalog'
import { DatabaseSetup } from '../../../src/main/services/databaseSetup'
import { openInventory } from '../../../src/main/services/inventory'
import { indexManifest } from '../../../src/main/services/manifestIndex'
import type { SetupProgress } from '../../../src/shared/databaseSetup'

export type SetupDependencies = ConstructorParameters<typeof DatabaseSetup>[0]
export type Notify = ConstructorParameters<typeof DatabaseSetup>[1]

export interface Torrent {
  btih: string
  path: string
  name: string
  url: string
}

export const RATES = { downloadKiBps: 10, uploadKiBps: 20 }
export const MIXED = 'aa_derived_mirror_metadata_20260708'

const PIECE_BYTES = 16_384
const text = (value: string): string => `${value.length}:${value}`

/** Real SQLite databases and synthetic torrent manifests in one temporary folder. */
export function createSetupFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'book-haven-setup-'))
  const catalog = openCatalog(':memory:')
  const inventory = openInventory(':memory:')
  const updates: (SetupProgress | null)[] = []

  return {
    directory,
    catalog,
    inventory,
    updates,
    close(): void {
      catalog.close()
      inventory.close()
      rmSync(directory, { recursive: true, force: true })
    },
    setup(deps: Partial<SetupDependencies> = {}, notify: Notify = () => undefined): DatabaseSetup {
      return new DatabaseSetup({ directory, catalog, inventory, rates: () => RATES, ...deps }, (update) => {
        updates.push(update)
        notify(update)
      })
    },
    /** A single file is named like its release; several files are placed below a folder of that name. */
    torrent(name: string, files: Record<string, number>): Torrent {
      const entries = Object.entries(files)
      const total = entries.reduce((sum, [, size]) => sum + size, 0)
      const list = entries.map(([file, size]) => `d6:lengthi${size}e4:pathl${text(file)}ee`).join('')
      const contents =
        entries.length === 1
          ? `6:lengthi${entries[0][1]}e4:name${text(entries[0][0])}`
          : `5:filesl${list}e4:name${text(name)}`
      const pieces = 'p'.repeat(20 * Math.ceil(total / PIECE_BYTES))
      const info = `d${contents}12:piece lengthi${PIECE_BYTES}e6:pieces${text(pieces)}e`
      const btih = createHash('sha1').update(info).digest('hex')
      const path = join(directory, `${btih}.torrent`)
      writeFileSync(path, `d4:info${info}e`)
      const url = `https://annas-archive.gl/dyn/small_file/torrents/external/group/${name}.torrent`
      return { btih, path, name: `${name}.torrent`, url }
    },
    release({ btih, name, url }: Torrent, isMetadata = true, source: string | null = url): void {
      inventory
        .prepare("INSERT INTO releases VALUES (?, ?, 'group', ?, 1)")
        .run(btih, name, Number(isMetadata))
      inventory.prepare('INSERT INTO release_sources VALUES (?, ?, 0)').run(btih, source)
    },
    index({ btih, path }: Torrent): void {
      indexManifest(inventory, btih, path)
    },
    inventoryFile(torrents: Torrent[], isMetadata = true): string {
      const path = join(directory, 'torrents.json')
      const rows = torrents.map(({ btih, name, url }) => ({
        btih,
        display_name: name,
        group_name: 'group',
        is_metadata: isMetadata,
        data_size: 1,
        url
      }))
      writeFileSync(path, JSON.stringify(rows))
      return path
    }
  }
}

export type SetupFixture = ReturnType<typeof createSetupFixture>

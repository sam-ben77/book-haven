import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'

const PIECE_LENGTH = 16384
const encoded = (text: string): string => `${Buffer.byteLength(text)}:${text}`

export const md5Of = (bytes: Buffer): string => createHash('md5').update(bytes).digest('hex')

export interface TorrentFixture {
  bytes: Buffer
  btih: string
  size: number
}

/** A single-file v1 torrent without trackers for a small payload. */
export function singleFileTorrent(name: string, payload: Buffer): TorrentFixture {
  const info = Buffer.concat([
    Buffer.from(`d6:lengthi${payload.length}e4:name${encoded(name)}12:piece lengthi${PIECE_LENGTH}e6:pieces`),
    payload.length
      ? Buffer.concat([Buffer.from('20:'), createHash('sha1').update(payload).digest()])
      : Buffer.from('0:'),
    Buffer.from('e')
  ])
  return {
    bytes: Buffer.concat([Buffer.from('d4:info'), info, Buffer.from('e')]),
    btih: createHash('sha1').update(info).digest('hex'),
    size: payload.length
  }
}

/** An uncompressed ZIP archive. */
export function storedZip(entries: readonly (readonly [name: string, text: string])[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, text] of entries) {
    const file = Buffer.from(name)
    const data = Buffer.from(text)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(file.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    local.copy(central, 6, 4)
    central.writeUInt32LE(offset, 42)
    locals.push(local, file, data)
    centrals.push(central, file)
    offset += local.length + file.length + data.length
  }
  const listing = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(listing.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, listing, end])
}

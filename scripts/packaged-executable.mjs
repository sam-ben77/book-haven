import { access, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const suffixes = {
  win32: /^win(?:-.*)?-unpacked$/,
  linux: /^linux(?:-.*)?-unpacked$/,
  darwin: /^mac(?:-.*)?$/
}
const filenames = {
  win32: 'Book Haven.exe',
  linux: 'book-haven',
  darwin: join('Book Haven.app', 'Contents', 'MacOS', 'Book Haven')
}

/** The one unpacked application in an electron-builder output folder. */
export async function findPackagedExecutable(output) {
  const candidates = []
  for (const entry of await readdir(output, { withFileTypes: true })) {
    if (!entry.isDirectory() || !suffixes[process.platform]?.test(entry.name)) continue
    const filename = resolve(output, entry.name, filenames[process.platform])
    if (
      await access(filename).then(
        () => true,
        () => false
      )
    )
      candidates.push(filename)
  }
  if (candidates.length !== 1)
    throw new Error(`Expected one packaged executable in ${output}/. Pass its path explicitly.`)
  return candidates[0]
}

import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses'
import { resolve } from 'node:path'
import { findPackagedExecutable } from './packaged-executable.mjs'

const expected = {
  RunAsNode: FuseState.DISABLE,
  EnableNodeOptionsEnvironmentVariable: FuseState.DISABLE,
  EnableNodeCliInspectArguments: FuseState.DISABLE,
  EnableEmbeddedAsarIntegrityValidation: FuseState.ENABLE,
  OnlyLoadAppFromAsar: FuseState.ENABLE
}
const input = process.argv[2]
const executable = input ? resolve(input) : await findPackagedExecutable('release')
const wire = await getCurrentFuseWire(executable)
const wrong = Object.keys(expected).filter((name) => wire[FuseV1Options[name]] !== expected[name])
if (wrong.length) throw new Error(`Unexpected Electron fuses in ${executable}: ${wrong.join(', ')}`)
console.log('Electron fuses are set as expected.')

// @vitest-environment node
import { expect, it } from 'vitest'
import { completesWithin } from '../../src/main/deadline'

it('reports whether a task finished before the deadline and passes on its failure', async () => {
  expect(await completesWithin(Promise.resolve(), 1000)).toBe(true)
  expect(await completesWithin(new Promise(() => undefined), 5)).toBe(false)
  await expect(completesWithin(Promise.reject(new Error('failed')), 1000)).rejects.toThrow('failed')
})

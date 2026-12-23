import { describe, expect, it } from 'vitest'
import { useActivity } from '../../src/renderer/src/lib/activity'
import { deferred, render, snapshot, stubApis, textOf } from './helpers/render'
import type { ActivitySnapshot } from '../../src/shared/activity'

function Active(): React.JSX.Element {
  const text = useActivity((state) =>
    !state ? 'waiting' : state.unavailable ? 'unavailable' : `${state.downloads.active} active`
  )
  return <p>{text}</p>
}

const active = (count: number): ActivitySnapshot =>
  snapshot({ downloads: { active: count, queued: 0, revision: 0, transfers: [] } })

describe('activity store', () => {
  it('shares one connection between all consumers', async () => {
    const api = stubApis()
    api.activity.snapshot.mockResolvedValue(active(2))
    const { container } = await render([<Active key="a" />, <Active key="b" />])
    expect(textOf(container)).toBe('2 active2 active')
    expect(api.activity.onChange).toHaveBeenCalledTimes(1)
    expect(api.activity.snapshot).toHaveBeenCalledTimes(1)
  })

  it('keeps a live update when the older first snapshot arrives later', async () => {
    const api = stubApis()
    const first = deferred<ActivitySnapshot>()
    api.activity.snapshot.mockReturnValue(first.promise)
    const { container } = await render(<Active />)
    expect(textOf(container)).toBe('waiting')
    await api.emit(active(5))
    await first.resolve(active(1))
    expect(textOf(container)).toBe('5 active')
  })

  it('keeps a live update when the first snapshot fails later', async () => {
    const api = stubApis()
    const first = deferred<ActivitySnapshot>()
    api.activity.snapshot.mockReturnValue(first.promise)
    const { container } = await render(<Active />)
    await api.emit(active(5))
    await first.reject()
    expect(textOf(container)).toBe('5 active')
  })

  it('reports background work as unavailable when the first snapshot fails', async () => {
    const api = stubApis()
    api.activity.snapshot.mockRejectedValue(new Error('gone'))
    const { container } = await render(<Active />)
    expect(textOf(container)).toBe('unavailable')
  })

  it('stays connected until the last consumer leaves, then starts fresh', async () => {
    const api = stubApis()
    api.activity.snapshot.mockResolvedValue(active(3))
    const one = await render(<Active />)
    const two = await render(<Active />)
    await one.unmount()
    expect(api.listeners.size).toBe(1)
    await two.unmount()
    expect(api.listeners.size).toBe(0)

    const next = deferred<ActivitySnapshot>()
    api.activity.snapshot.mockReturnValue(next.promise)
    const again = await render(<Active />)
    expect(textOf(again.container)).toBe('waiting')
    await next.resolve(active(4))
    expect(textOf(again.container)).toBe('4 active')
  })

  it.each(['resolve', 'reject'] as const)(
    'ignores a first snapshot that %ss after its connection closed',
    async (outcome) => {
      const api = stubApis()
      const old = deferred<ActivitySnapshot>()
      api.activity.snapshot.mockReturnValueOnce(old.promise)
      const gone = await render(<Active />)
      await gone.unmount()
      api.activity.snapshot.mockReturnValueOnce(deferred<ActivitySnapshot>().promise)
      const { container } = await render(<Active />)
      await (outcome === 'resolve' ? old.resolve(active(9)) : old.reject())
      expect(textOf(container)).toBe('waiting')
    }
  )
})

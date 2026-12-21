import { expect, test } from 'bun:test'

import { Engine } from '../browser/engine.ts'

test('navigation during startup waits for the first page even when Chrome already has a context', async () => {
  const engine = new Engine(() => 0)
  const inner = engine as unknown as { launch(): Promise<unknown>; context: unknown; current: unknown }
  const visited: string[] = []
  const first = Promise.withResolvers<void>()
  inner.launch = async () => {
    inner.context = {}
    await first.promise
    inner.current = {
      isClosed: () => false,
      goto: async (url: string) => visited.push(url),
      url: () => visited.at(-1) ?? 'about:blank',
      title: async () => '',
    }
    return inner.context
  }

  const startup = engine.ready()
  const url = 'https://example.org/shown'
  const navigation = engine.navigate(url)
  first.resolve()
  const [, state] = await Promise.all([startup, navigation])
  expect(visited).toEqual([url])
  expect(state.url).toBe(url)
})

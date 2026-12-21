import { journeys } from '../behaviour/steps.ts'
import { afterEach, describe, expect, test } from 'bun:test'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { headerItems } from '../src/app.tsx'
import { Browser } from './hosted.tsx'
import type { Saved } from '../src/lib/saved.ts'
import type { Api, Endpoint } from '../src/wire/api.ts'
import type { Stream, StreamEvents } from '../src/wire/stream.ts'
import type { Host, Kept } from '../src/wire/use-kehikot.ts'

const { journey, runJourneys } = journeys('render.test.tsx.feature')

afterEach(cleanup)

const saved: Saved[] = [{ id: 'sabc', name: 'Issues', url: 'https://github.com/Jalez/kehikko/issues', at: '' }]

function fakeStream() {
  const sent: Record<string, unknown>[] = []
  let events: StreamEvents = {}
  const make = (e: StreamEvents) => {
    events = e
    return {
      start: () => events.open?.(true),
      stop: () => {},
      send: (m: Record<string, unknown>) => {
        sent.push(m)
        /* The engine answers a place with a new blank page of its own: nothing kept (keep.ts). */
        if (m.t === 'place') queueMicrotask(() => events.placed?.({ key: String(m.key), kept: false, asIs: false }))
        return true
      },
      resize: () => {},
      shown: () => {},
      setSharp: () => {},
    } as unknown as Stream
  }
  return { sent, make, events: () => events }
}

function fakeApi(over: Partial<Api> = {}): Api & { recorded: unknown[] } {
  const recorded: unknown[] = []
  return {
    recorded,
    saved: () => Promise.resolve(saved),
    save: () => Promise.resolve({ list: saved }),
    remove: () => Promise.resolve([]),
    rename: () => Promise.resolve(saved),
    place: () => Promise.resolve(null),
    suggest: () => Promise.resolve({ nearby: [], recent: [], servers: [] }),
    record: (...args) => {
      recorded.push(args)
      return Promise.resolve()
    },
    followEndpoint: (on) => (on({ endpoint: { ws: `ws://127.0.0.1:8020/cdp/${'k'.repeat(43)}` }, snippets: null }), () => {}),
    console: () => Promise.resolve({ entries: [], dropped: 0, last: 0 }),
    clearConsole: () => {
      recorded.push('clear')
      return Promise.resolve()
    },
    openDevtools: () => {
      recorded.push('devtools')
      return Promise.resolve(`devtools://devtools/bundled/inspector.html?ws=127.0.0.1:8020/cdp/${'k'.repeat(43)}/devtools/page/ABC`)
    },
    runs: () => Promise.resolve([]),
    shotSets: () => Promise.resolve([]),
    shotSet: () => Promise.reject(new Error('none')),
    approveShots: () => Promise.reject(new Error('none')),
    ...over,
  }
}

function host(over: Partial<Host> = {}): Host & { said: unknown[][]; kept: Kept | null } {
  const said: unknown[][] = []
  return {
    where: 'hosted',
    project: 'Kehikko',
    projectPath: '/work/kehikko',
    epic: 'browser',
    space: { path: [{ id: 'browser' }] },
    theme: 'light',
    selection: [],
    parts: [],
    kehikko: { id: 1, name: 'Main', key: 'main' },
    kept: null,
    trackerAt: null,
    request: (...args: unknown[]) => {
      said.push(args)
      return Promise.resolve({ rows: [{ ref: 'gh#41', url: 'https://github.com/Jalez/kehikko/pull/41' }], missing: [] })
    },
    remember: () => {},
    header: () => {},
    said,
    ...over,
  } as Host & { said: unknown[][]; kept: Kept | null }
}

describe('the header it declares', () => {
  test('saved addresses are a Go item agents may press; follow is a toggle and a pinned button', () => {
    const items = headerItems({ saved, follow: true, canSave: true })
    const go = items.find((i) => i.id === 'saved')
    expect(go).toMatchObject({ kind: 'go', agents: true, options: [{ id: 'sabc', label: 'Issues' }] })
    expect(items.find((i) => i.id === 'follow')).toMatchObject({ kind: 'toggle', checked: true, agents: true })
    expect(items.find((i) => i.id === 'pin')).toMatchObject({ kind: 'run', pinned: true, label: 'Stop following picks' })
    expect(items.find((i) => i.id === 'save')).toMatchObject({ kind: 'run', agents: true, disabled: null })
    expect(items.find((i) => i.id === 'endpoint')).toMatchObject({ tool: 'cdp_endpoint', agents: false })
  })

  test('nothing saved, no Go item; nothing to save, the save is disabled with a reason', () => {
    const items = headerItems({ saved: [], follow: false, canSave: false })
    expect(items.some((i) => i.id === 'saved')).toBe(false)
    expect(items.find((i) => i.id === 'pin')).toMatchObject({ label: 'Follow picks again' })
    expect((items.find((i) => i.id === 'save') as { disabled: string | null }).disabled).toBeTruthy()
  })

  test('with the host drawing the footer, Save is the footer\'s alone: never in both rows', () => {
    const items = headerItems({ saved, follow: true, canSave: true, saveInFooter: true })
    expect(items.some((i) => i.id === 'save')).toBe(false)
    expect(items.find((i) => i.id === 'view')).toBeDefined()
  })
})

describe('the page', () => {
  test('the empty view arriving between typing and Enter keeps the toolbar address', async () => {
    const s = fakeStream()
    render(<Browser host={host({ where: 'unhosted' })} api={fakeApi()} makeStream={s.make} />)
    const field = screen.getByLabelText<HTMLInputElement>('Address')
    const url = 'https://example.org/shown'
    field.focus()
    fireEvent.change(field, { target: { value: url } })
    act(() => s.events().status?.({ state: 'ready', why: null, endpoint: null }))
    await screen.findByTestId('empty-space')
    expect(field.value).toBe(url)
    expect(document.activeElement === field).toBe(true)
    fireEvent.submit(field.form!)
    expect(s.sent.filter((message) => message.t === 'go')).toEqual([{ t: 'go', url }])
  })

  test('draws an address bar, and its own header control where no host draws the header', () => {
    const s = fakeStream()
    render(<Browser host={host({ where: 'unhosted' })} api={fakeApi()} makeStream={s.make} />)
    expect(screen.getByLabelText('Address')).toBeDefined()
    expect(screen.getByRole('button', { name: /^Menu/ })).toBeDefined()
    cleanup()
    render(<Browser host={host({ drawsHeader: false })} api={fakeApi()} makeStream={s.make} />)
    expect(screen.getByRole('button', { name: /^Menu/ })).toBeDefined()
    cleanup()
    render(<Browser host={host({ drawsHeader: true })} api={fakeApi()} makeStream={s.make} />)
    expect(screen.queryByRole('button', { name: /^Menu/ })).toBeNull()
  })

  journey('I choose a saved address', 'the saved page opens', async function* () {
    const s = fakeStream()
    const pressRef = { current: (_: { item: string; value?: string | boolean }) => undefined as string | void }
    render(<Browser host={host()} api={fakeApi()} makeStream={s.make} pressRef={pressRef} />)
    yield
    await waitFor(() => expect(pressRef.current({ item: 'saved', value: 'sabc' })).toBeUndefined())
    expect(s.sent).toContainEqual({ t: 'go', url: 'https://github.com/Jalez/kehikko/issues' })
  })

  journey('I select an issue', 'its tracker page opens', async function* () {
    const s = fakeStream()
    const h = host()
    const { rerender } = render(<Browser host={h} api={fakeApi()} makeStream={s.make} />)
    await act(async () => rerender(<Browser host={{ ...h, selection: ['gh#41'] }} api={fakeApi()} makeStream={s.make} />))
    yield
    await waitFor(() => expect(s.sent).toContainEqual({ t: 'go', url: 'https://github.com/Jalez/kehikko/pull/41' }))
    expect(h.said[0]).toEqual(['tracker.get', { refs: ['gh#41'] }])
  })

  journey('I stop following issues', 'a selection leaves the page alone', async function* () {
    const s = fakeStream()
    const h = host({ kept: { follow: false } })
    const { rerender } = render(<Browser host={h} api={fakeApi()} makeStream={s.make} />)
    await act(async () => rerender(<Browser host={{ ...h, selection: ['gh#41'] }} api={fakeApi()} makeStream={s.make} />))
    await new Promise((r) => setTimeout(r, 20))
    yield
    expect(s.sent.some((m) => m.t === 'go')).toBe(false)
  })

  journey('I return to a space', 'the remembered address opens', async function* () {
    const s = fakeStream()
    const asked: string[] = []
    const api = fakeApi({
      place: (_p, key) => {
        asked.push(key)
        return Promise.resolve({ url: 'https://example.org/remembered', title: '', at: '', key })
      },
    })
    render(<Browser host={host({ parts: [{ id: 'p1', heading: 'One', refs: [], picked: true }], space: { path: [{ id: 'browser' }, { id: 'p1' }] } })} api={api} makeStream={s.make} />)
    yield
    await waitFor(() => expect(s.sent).toContainEqual({ t: 'go', url: 'https://example.org/remembered' }))
    /* The space's instance key (protocol 2.133.0): no kehikko in it. */
    expect(asked[0]).toBe('browser/p1:kehikot.browser')
  })

  test('a kehikko swap keeps the space’s place: the same instance key, not read again, not covered (protocol 2.133.0)', async () => {
    const s = fakeStream()
    const asked: string[] = []
    const api = fakeApi({
      place: (_p, key) => {
        asked.push(key)
        return Promise.resolve({ url: 'https://example.org/remembered', title: '', at: '', key })
      },
    })
    const h = host({ instance: { key: 'browser:kehikot.browser' } })
    const { rerender } = render(<Browser host={h} api={api} makeStream={s.make} />)
    await waitFor(() => expect(s.sent).toContainEqual({ t: 'go', url: 'https://example.org/remembered' }))
    await act(async () => rerender(<Browser host={{ ...h, kehikko: { id: 2, name: 'Wide', key: 'wide' }, instance: { key: 'browser:kehikot.browser' } }} api={api} makeStream={s.make} />))
    await new Promise((r) => setTimeout(r, 20))
    expect(asked).toEqual(['browser:kehikot.browser'])
    expect(screen.queryByTestId('reading-place')).toBeNull()
    expect(s.sent.filter((m) => m.t === 'go')).toHaveLength(1)
  })

  test('a page shown after arrival is recorded at the place', async () => {
    const s = fakeStream()
    const api = fakeApi()
    render(<Browser host={host()} api={api} makeStream={s.make} />)
    await new Promise((r) => setTimeout(r, 10))
    act(() => s.events().page?.({ url: 'https://github.com/x', title: 'X', canBack: false, canForward: false, loading: false }))
    await waitFor(() => expect(api.recorded.length).toBe(1), { timeout: 3000 })
    expect(api.recorded[0]).toEqual(['/work/kehikko', 'browser:kehikot.browser', 'https://github.com/x', 'X'])
  })

  journey('another module hands over an address', 'it opens once', async function* () {
    const s = fakeStream()
    const saves: unknown[] = []
    const api = fakeApi({
      save: (...args) => {
        saves.push(args)
        return Promise.resolve({ list: saved, saved: { id: 'sdes', name: 'Design', url: 'https://example.com/design', at: '' } })
      },
    })
    const remembered: unknown[] = []
    const handed = { url: 'https://example.com/design', title: 'Design', intent: 'show' as const, by: 'kehikot.example', at: 't1' }
    const h = host({ remember: (kept: Kept) => void remembered.push(kept) })
    const { rerender } = render(<Browser host={h} api={api} makeStream={s.make} />)
    await act(async () => rerender(<Browser host={{ ...h, address: handed }} api={api} makeStream={s.make} />))
    yield
    await waitFor(() => expect(s.sent).toContainEqual({ t: 'go', url: 'https://example.com/design' }))
    expect(screen.getByTestId('said').textContent).toContain('Opened “Design”, handed over by kehikot.example.')
    expect(remembered).toContainEqual({ addressAt: 't1' })

    /* The same context again is not a second request; a new at is. */
    await act(async () => rerender(<Browser host={{ ...h, address: { ...handed } }} api={api} makeStream={s.make} />))
    expect(s.sent.filter((m) => m.t === 'go')).toHaveLength(1)
    await act(async () => rerender(<Browser host={{ ...h, address: { ...handed, at: 't2' } }} api={api} makeStream={s.make} />))
    expect(s.sent.filter((m) => m.t === 'go')).toHaveLength(2)

    await act(async () => screen.getByTestId('save-handed').click())
    await waitFor(() => expect(saves).toEqual([['/work/kehikko', { url: 'https://example.com/design', title: 'Design' }]]))
    expect(screen.getByTestId('said').textContent).toContain('Saved as “Design”.')
  })

  test('an address already acted on before a reload is not opened again', async () => {
    const s = fakeStream()
    const handed = { url: 'https://example.com/design', intent: 'show' as const, by: 'kehikot.example', at: 't1' }
    render(<Browser host={host({ kept: { addressAt: 't1' }, address: handed })} api={fakeApi()} makeStream={s.make} />)
    await new Promise((r) => setTimeout(r, 20))
    expect(s.sent.some((m) => m.t === 'go')).toBe(false)
  })

  test('a handed-over address wins over the place’s remembered one arriving later', async () => {
    const s = fakeStream()
    let answer: (visit: { url: string; title: string; at: string; key: string }) => void = () => {}
    const api = fakeApi({ place: () => new Promise((resolve) => (answer = resolve)) })
    const handed = { url: 'https://example.com/design', intent: 'show' as const, by: 'kehikot.example', at: 't1' }
    render(<Browser host={host({ address: handed })} api={api} makeStream={s.make} />)
    await waitFor(() => expect(s.sent).toContainEqual({ t: 'go', url: 'https://example.com/design' }))
    await act(async () => answer({ url: 'https://example.org/remembered', title: '', at: '', key: 'project' }))
    await new Promise((r) => setTimeout(r, 10))
    expect(s.sent).not.toContainEqual({ t: 'go', url: 'https://example.org/remembered' })
  })

  journey('Browser fails to start', 'I can retry', function* () {
    const s = fakeStream()
    render(<Browser host={host()} api={fakeApi()} makeStream={s.make} />)
    act(() => s.events().status?.({ state: 'failed', why: 'No Chromium to run.', endpoint: null }))
    yield
    expect(screen.getByTestId('starting').textContent).toContain('No Chromium to run.')
  })
})

describe('the Playwright endpoint panel: told, never asks on a clock', () => {
  test('open, it follows one stream, sets no timer, and shows the endpoint once the browser has started', async () => {
    const followers: ((endpoint: Endpoint) => void)[] = []
    let stopped = 0
    const api = fakeApi({
      /* As the stream does: the endpoint as it stands at once, then each start or stop the test sends. */
      followEndpoint: (on) => {
        followers.push(on)
        on({ endpoint: null, snippets: null })
        return () => void stopped++
      },
    })
    const realInterval = globalThis.setInterval
    let intervals = 0
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => (intervals++, realInterval(...args))) as typeof setInterval
    try {
      const s = fakeStream()
      const pressRef = { current: (_: { item: string; value?: string | boolean }) => undefined as string | void }
      render(<Browser host={host()} api={api} makeStream={s.make} pressRef={pressRef} />)
      await act(async () => void pressRef.current({ item: 'endpoint' }))
      /* Counted before `waitFor`, which keeps an interval of its own. */
      expect(intervals).toBe(0)
      expect(followers.length).toBe(1)
      expect(screen.getByText(/The endpoint opens once the browser has started/)).toBeDefined()
      /* The browser starts (an agent's cdp_endpoint, say): the server publishes the endpoint. */
      await act(async () => followers[0]!({ endpoint: { ws: 'ws://127.0.0.1:8031/cdp/the-key' }, snippets: null }))
      expect(screen.getByTestId('endpoint').textContent).toContain('ws://127.0.0.1:8031/cdp/the-key')
      expect(intervals).toBe(0)
      expect(followers.length).toBe(1)
      cleanup()
      expect(stopped).toBe(1)
    } finally {
      globalThis.setInterval = realInterval
    }
  })
})

runJourneys()

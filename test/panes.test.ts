import { journeys } from '../behaviour/steps.ts'
import { describe, expect, test } from 'bun:test'

import type { SharedAddress } from 'kehikot-module-protocol'

import type { Engine, Listener } from '../browser/engine.ts'
import type { PaneListener, Panes } from '../browser/panes.ts'
import { streamSession, type Connection } from '../browser/stream.ts'
import { frameMessage, readFrame } from '../src/lib/frame.ts'
import { addressToOpen } from '../src/lib/handed.ts'
import { TABS_UNDER, groupsOf, layoutOf, paneTitle, panesFrom } from '../src/lib/panes.ts'
import { ID } from '../manifest.ts'

const { journey, runJourneys } = journeys('panes.test.ts.feature')

/** Panes (protocol 2.166.0): one page per sender and slot, side by side, each its own. */

const at = (n: number) => `2026-12-10T00:00:0${n}.000Z`
const slotted = (slot: string, url: string, n: number, by = 'kehikot.try'): SharedAddress => ({ url, intent: 'show', slot, by, at: at(n) })

describe('which panes', () => {
  test('one per slotted address, in slot order; unslotted, our own and bad addresses are not panes', () => {
    const asks = panesFrom(
      [
        slotted('view-1', 'http://127.0.0.1:5282/app', 2),
        slotted('view-0', 'http://127.0.0.1:5281/', 1),
        { url: 'https://example.com/', intent: 'show', by: 'kehikot.flows', at: at(3) },
        slotted('mine', 'https://example.com/', 4, ID),
        slotted('bad', 'javascript:alert(1)', 5),
      ],
      {},
      ID,
    )
    expect(asks.map((one) => one.key)).toEqual(['kehikot.try/view-0', 'kehikot.try/view-1'])
  })

  journey('I close a slotted page', 'the pane stays closed', function* () {
    const list = [slotted('view-0', 'http://127.0.0.1:5281/', 1)]
    yield
    expect(panesFrom(list, { 'kehikot.try/view-0': at(1) }, ID)).toEqual([])
    expect(panesFrom([slotted('view-0', 'http://127.0.0.1:5281/', 2)], { 'kehikot.try/view-0': at(1) }, ID).length).toBe(1)
  })

  test('the page in front never opens a slotted address', () => {
    expect(addressToOpen(slotted('view-0', 'http://127.0.0.1:5281/', 1), null)).toBeNull()
    expect(addressToOpen({ url: 'https://example.com/', intent: 'show', by: 'kehikot.flows', at: at(1) }, null)).not.toBeNull()
  })
})

describe('how they are laid out', () => {
  test('two side by side when wide, stacked when tall', () => {
    expect(layoutOf(2, 1200, 600)).toEqual({ mode: 'grid', direction: 'columns', groups: [1, 1] })
    expect(layoutOf(2, 500, 1000)).toEqual({ mode: 'grid', direction: 'columns', groups: [2] })
    expect(layoutOf(1, 200, 200)).toEqual({ mode: 'grid', direction: 'columns', groups: [1] })
  })

  test('three: three columns when very wide, one large beside two when wide, one above two when square; never a hole', () => {
    expect(layoutOf(3, 1600, 500)).toEqual({ mode: 'grid', direction: 'columns', groups: [1, 1, 1] })
    expect(layoutOf(3, 1200, 700)).toEqual({ mode: 'grid', direction: 'columns', groups: [1, 2] })
    expect(layoutOf(3, 900, 800)).toEqual({ mode: 'grid', direction: 'rows', groups: [1, 2] })
    expect(layoutOf(3, 400, 1200)).toMatchObject({ mode: 'grid', groups: [3] })
  })

  test('every count at every shape fills every cell', () => {
    for (let count = 2; count <= 8; count++) {
      for (const [width, height] of [[1600, 500], [1200, 700], [900, 800], [700, 800], [400, 1200]]) {
        const layout = layoutOf(count, width!, height!)
        expect(layout.mode).toBe('grid')
        if (layout.mode === 'grid') expect(layout.groups.reduce((a, b) => a + b, 0)).toBe(count)
      }
    }
  })

  test('groups as even as can be, the smaller first', () => {
    expect(groupsOf(3, 2)).toEqual([1, 2])
    expect(groupsOf(5, 2)).toEqual([2, 3])
    expect(groupsOf(4, 2)).toEqual([2, 2])
  })

  test('tabs only under 380 px wide', () => {
    expect(TABS_UNDER).toBe(380)
    expect(layoutOf(2, 379, 800)).toEqual({ mode: 'tabs' })
    expect(layoutOf(2, 380, 800).mode).toBe('grid')
  })

  test('a pane’s title: the page’s, else the sender’s, else host and path', () => {
    expect(paneTitle({ url: 'http://127.0.0.1:5281/app', title: 'App' }, 'Kehikot')).toBe('Kehikot')
    expect(paneTitle({ url: 'http://127.0.0.1:5281/app', title: 'App' }, '')).toBe('App')
    expect(paneTitle({ url: 'http://127.0.0.1:5281/app', title: null }, null)).toBe('127.0.0.1:5281/app')
  })
})

describe('on the socket', () => {
  test('a frame says its pane; 0 is the page in front', () => {
    expect(readFrame(frameMessage({ data: 'AAAA', width: 10, height: 20 }, 3).slice().buffer)).toMatchObject({ width: 10, height: 20, pane: 3 })
    expect(readFrame(frameMessage({ data: 'AAAA', width: 10, height: 20 }).slice().buffer)?.pane).toBe(0)
  })

  test('a viewer hears each pane’s frames and state, and its input reaches that pane alone', async () => {
    const calls: string[] = []
    let heard: PaneListener | null = null
    let seen = 0
    const panes = {
      watch: (one: PaneListener) => ((heard = one), () => {}),
      seen: (on: boolean) => void (seen += on ? 1 : -1),
      open: async (key: string, url: string) => void calls.push(`open ${key} ${url}`),
      resize: async (key: string, box: { width: number }) => void calls.push(`size ${key} ${box.width}`),
      close: async (key: string) => void calls.push(`close ${key}`),
      reload: async () => {},
      mouse: async (key: string, event: { type: string }) => void calls.push(`mouse ${key} ${event.type}`),
      wheel: async () => {},
      key: async (key: string) => void calls.push(`key ${key}`),
      insertText: async () => {},
      selectedText: async (key: string) => `selected in ${key}`,
    } as unknown as Panes
    const engine = { endpoint: () => null, resize: async () => {}, watch: (_: Listener) => () => {}, shown: async () => {}, mouse: async () => void calls.push('page mouse') } as unknown as Engine
    const sent: string[] = []
    const frames: Uint8Array[] = []
    const conn: Connection = { open: () => true, buffered: () => 0, send: (text) => void sent.push(text), sendFrame: (bytes, done) => (frames.push(bytes), done()), close: () => {} }
    const held = streamSession(conn, engine, 't', panes)
    held.heard(JSON.stringify({ t: 'hello', ticket: 't' }))
    expect(seen).toBe(1)
    held.heard(JSON.stringify({ t: 'open', pane: 'kehikot.try/view-0', url: 'http://127.0.0.1:5281/', at: at(1), width: 640, height: 480 }))
    held.heard(JSON.stringify({ t: 'mouse', pane: 'kehikot.try/view-0', type: 'down', x: 1, y: 1 }))
    held.heard(JSON.stringify({ t: 'mouse', type: 'down', x: 1, y: 1 }))
    held.heard(JSON.stringify({ t: 'close', pane: 'kehikot.try/view-0' }))
    await Bun.sleep(0)
    expect(calls).toEqual(['open kehikot.try/view-0 http://127.0.0.1:5281/', 'mouse kehikot.try/view-0 down', 'page mouse', 'close kehikot.try/view-0'])
    heard!.frame!(2, { data: 'AAAA', width: 4, height: 4 })
    expect(readFrame(frames[0]!.slice().buffer)?.pane).toBe(2)
    heard!.state!({ key: 'kehikot.try/view-0', n: 2, url: 'http://127.0.0.1:5281/', title: 'Kehikot', loading: false })
    expect(sent.some((one) => one.includes('"t":"pane"') && one.includes('Kehikot'))).toBe(true)
    held.heard(JSON.stringify({ t: 'copy', pane: 'kehikot.try/view-1' }))
    await Bun.sleep(0)
    expect(sent.map((one) => JSON.parse(one)).find((one) => one.t === 'copied')).toEqual({ t: 'copied', pane: 'kehikot.try/view-1', text: 'selected in kehikot.try/view-1' })
    held.heard(JSON.stringify({ t: 'shown', on: false }))
    expect(seen).toBe(0)
    held.ended()
    expect(seen).toBe(0)
  })
})

runJourneys()

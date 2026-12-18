import { WebSocket, WebSocketServer } from 'ws'
import { once } from 'node:events'
import { strict as assert } from 'node:assert'
import type { Host } from '../../src/wire/use-kehikot.ts'
import type { Stream } from '../../src/wire/stream.ts'
import { realEngine } from '../../test/real-server.ts'
import type { StepDef } from '../gherkin.ts'

/** Stand in for D2 with one real Chrome page socket, behind its own one-use address. */
export async function comparePages(url: string) {
  const source = await realEngine('surface-')
  const viewer = await realEngine('viewer-')
  const path = '/' + crypto.randomUUID()
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path })
  try {
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address !== 'string')
    const sourcePage = await source.engine.page()
    const session = await sourcePage.context().newCDPSession(sourcePage)
    const { targetInfo } = await session.send('Target.getTargetInfo')
    const socket = source.engine.cdp.pageSocket(targetInfo.targetId)
    assert(socket)
    const methods: string[] = []
    server.on('connection', client => {
      const remote = new WebSocket('ws://' + socket)
      const queue: string[] = []
      client.on('message', raw => {
        methods.push(JSON.parse(String(raw)).method)
        if (remote.readyState === WebSocket.OPEN) remote.send(String(raw))
        else queue.push(String(raw))
      })
      remote.on('open', () => queue.forEach(line => remote.send(line)))
      remote.on('message', raw => client.send(String(raw)))
      client.on('close', () => remote.close())
      remote.on('close', () => client.close())
    })
    const endpoint = 'ws://127.0.0.1:' + address.port + path
    assert.equal(viewer.engine.claim(endpoint + '/extra'), null)
    const release = viewer.engine.claim(endpoint)
    assert(release)
    assert.equal(viewer.engine.claim(endpoint), null)
    await viewer.engine.ready()
    const started = performance.now()
    await viewer.engine.navigate(url)
    const reading = await viewer.engine.readPage()
    assert.equal(reading, await source.engine.readPage())
    assert(reading.includes('hello'))
    assert(!JSON.stringify(viewer.engine.endpoint()).includes(path))
    await viewer.engine.mouse({ type: 'move', x: 10, y: 20, button: 'none', buttons: 0, clickCount: 0, modifiers: 0 })
    await viewer.engine.wheel({ x: 10, y: 20, dx: 0, dy: 80, modifiers: 0 })
    await viewer.engine.key({ type: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 0 })
    await viewer.engine.compose('あ')
    await viewer.engine.insertText('あ')
    for (const name of ['dispatchMouseEvent', 'dispatchKeyEvent', 'imeSetComposition', 'insertText']) assert(methods.includes('Input.' + name))
    assert(!methods.includes('Page.startScreencast'))
    release()
    assert.equal(viewer.engine.endpoint(), null)
    return { elapsedMs: performance.now() - started, casts: methods.filter(m => m === 'Page.startScreencast').length }
  } finally {
    for (const client of server.clients) client.terminate()
    server.close()
    await viewer.stop()
    await source.stop()
  }
}

export const NATIVE: StepDef[] = [{
  says: /^the agent reads the same page through the native surface and Chrome$/,
  run: async () => {
    const site = await realEngine('site-')
    try { await comparePages('http://127.0.0.1:' + site.port + '/hello') }
    finally { await site.stop() }
  },
}, {
  says: /^a native page opens blank, hides, returns and closes$/,
  run: async ({ page }) => {
    const calls = await page.evaluate(async () => {
      const file = '/src/wire/native.ts'
      const { startViewer } = await import(file) as typeof import('../../src/wire/native.ts')
      const box = document.querySelector<HTMLElement>('[data-testid="viewer"]')!
      let shown = true
      const events: string[] = []
      const host = {
        answers: ['view.native.open'],
        async request(method: string, params: { url?: string; shown?: boolean }) {
          events.push(method + ':' + (params.url ?? params.shown ?? ''))
          if (method === 'view.native.open') return { outcome: 'opened', surface: 'one-test-page', devtools: 'ws://127.0.0.1:1234/test' }
          return { outcome: 'placed' }
        },
      } as unknown as Host
      const stream = {
        start(_size: unknown, endpoint: string, native: (on: boolean) => void) {
          if (endpoint === 'ws://127.0.0.1:1234/test') native(true)
        },
        stop() {},
      } as unknown as Stream
      const session = startViewer(host, stream, box, () => shown, on => events.push('display:' + on))
      await Promise.resolve()
      shown = false
      session.place()
      shown = true
      session.place()
      session.stop()
      return events
    })
    assert.deepEqual(calls, ['view.native.open:about:blank', 'view.native.place:true', 'display:true',
      'view.native.place:false', 'view.native.place:true', 'view.native.close:', 'display:false'])
  },
}, {
  says: /^a host without a native page keeps the stream$/,
  run: async ({ page }) => {
    const fallback = await page.evaluate(async () => {
      const file = '/src/wire/native.ts'
      const { startViewer } = await import(file) as typeof import('../../src/wire/native.ts')
      const box = document.querySelector<HTMLElement>('[data-testid="viewer"]')!
      const host = { answers: ['view.native.open'], request: async () => ({ outcome: 'declined' }) } as unknown as Host
      let streamed = false
      const stream = { start(_size: unknown, endpoint?: string) { streamed = endpoint === undefined }, stop() {} } as unknown as Stream
      const viewer = startViewer(host, stream, box, () => true, () => {})
      await Promise.resolve()
      viewer.stop()
      return streamed && !!box.querySelector('canvas')
    })
    assert(fallback)
  },
}]

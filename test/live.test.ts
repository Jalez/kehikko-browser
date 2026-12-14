import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'

import { watching } from 'kehikot-module-protocol/serve'

import { Engine } from '../browser/engine.ts'
import { call } from '../doors.ts'
import { ENDPOINT_EVENTS_PATH, ENDPOINT_TOPIC, endpointStream, type EndpointNews } from '../live.ts'

/**
 * The Playwright endpoint on the stream door: sent as it stands when a page follows it, then again
 * when the browser starts (here through an agent's `cdp_endpoint`) and when it stops. No browser is
 * ever started: the engine's launch is stood in for by one that only says which port it opened.
 */

/** A real `Engine` whose launch starts nothing: a stand-in Chrome that quits when asked, behind the real proxy on the module's port. */
function engineWithoutBrowser(port = 8020) {
  const engine = new Engine(() => port, () => {}, {})
  const context = { pages: () => [] }
  const inner = engine as unknown as { launch(): Promise<unknown>; child: unknown; mux: unknown; context: unknown; starting: unknown; setStatus(s: unknown): void }
  inner.launch = async () => {
    const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, signalCode: null, kill: () => true })
    /* `Browser.close` on the pipe: the stand-in quits, as Chrome does. */
    const mux = {
      size: 0,
      command: async () => {
        child.exitCode = 0
        child.emit('exit')
        return {}
      },
    }
    inner.child = child
    inner.mux = mux
    engine.cdp.open(mux as never)
    /* What the real launch does when Chrome exits: the endpoint goes with it. */
    child.once('exit', () => {
      engine.cdp.shut()
      inner.child = null
      inner.mux = null
      inner.context = null
      inner.starting = null
      inner.setStatus({ state: 'failed', why: 'The browser closed. Press Try again to start it again.' })
    })
    return context
  }
  return engine
}

describe('the endpoint’s stream', () => {
  test('opens with the endpoint as it stands, then is told when the browser starts and when it stops', async () => {
    const engine = engineWithoutBrowser()
    const stream = endpointStream(engine)
    const heard: EndpointNews[] = []
    const live = stream('GET', ENDPOINT_EVENTS_PATH, new URLSearchParams(), (event) => void heard.push(event as EndpointNews), null)
    if (!live || !('close' in live)) throw new Error('not a stream')
    await Promise.resolve()
    expect(heard).toHaveLength(1)
    expect(heard[0]).toMatchObject({ endpoint: null, status: { state: 'idle' } })
    expect(watching(ENDPOINT_TOPIC)).toBe(1)

    /* An agent asks for the endpoint, which starts the browser. */
    const said = await call('cdp_endpoint', {}, engine)
    const endpoint = heard.at(-1)!.endpoint!.ws
    /* The module's own port and a 32-byte key in the path: no port of Chrome's anywhere. */
    expect(endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:8020\/cdp\/[A-Za-z0-9_-]{43}$/)
    expect(said[0]).toMatchObject({ text: expect.stringContaining(`endpoint: ${endpoint}`) })
    expect(heard.map((one) => one.status.state)).toEqual(['idle', 'starting', 'ready'])
    expect(heard.at(-1)!.snippets!.test).toContain(`connectOverCDP('${endpoint}')`)

    /* The browser stops: the endpoint is gone, and the page is told. */
    await engine.close()
    expect(heard.at(-1)).toMatchObject({ endpoint: null, snippets: null, status: { state: 'failed' } })
    const count = heard.length

    live.close()
    expect(watching(ENDPOINT_TOPIC)).toBe(0)
    await call('cdp_endpoint', {}, engine)
    expect(heard.length).toBe(count)
    /* Each start makes a new key: the old address opens nothing. */
    expect(engine.endpoint()!.ws).not.toBe(endpoint)
    await engine.close()
  })

  test('another path is not the stream, and the engine is listened to once however often it is asked', () => {
    const engine = engineWithoutBrowser()
    expect(endpointStream(engine)('GET', '/api/endpoint', new URLSearchParams(), () => {}, null)).toBeNull()
    const again = endpointStream(engine)
    const heard: unknown[] = []
    const live = again('GET', ENDPOINT_EVENTS_PATH, new URLSearchParams(), (event) => void heard.push(event), null)
    ;(engine as unknown as { setStatus(s: unknown): void }).setStatus({ state: 'starting', why: null })
    expect(heard).toHaveLength(2)
    if (live && 'close' in live) live.close()
  })
})

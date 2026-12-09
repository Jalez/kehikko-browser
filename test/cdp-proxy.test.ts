import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { WebSocket } from 'ws'

import { CdpMux } from '../browser/cdp-mux.ts'
import { CdpProxy, cdpAsk, cdpFence, DEVTOOLS_ORIGIN, mintToken, sameToken, serveCdp } from '../browser/cdp-proxy.ts'
import { devtoolsFrontend, isDevtoolsFrontend } from '../browser/devtools.ts'

/**
 * The one way to the browser's DevTools protocol: `/cdp/<token>` on the module's own port. Refusals first —
 * no token, a wrong one, a page elsewhere, a rebound name — then a real socket over a real HTTP server, to a
 * stand-in Chrome on a fake pipe. Nothing here starts a browser.
 */

const PORT = 8020
const own = { host: `127.0.0.1:${PORT}` }

/** A stand-in Chrome: answers every command with `{}`, the browser session with a session id, and the version. */
function standIn() {
  const seen: Record<string, unknown>[] = []
  let mux: CdpMux
  mux = new CdpMux({
    send: (raw) => {
      const m = JSON.parse(raw) as { id: number; method: string; sessionId?: string }
      seen.push(m)
      const result =
        m.method === 'Target.attachToBrowserTarget' ? { sessionId: 'HOME' }
        : m.method === 'Target.attachToTarget' ? { sessionId: 'PAGE-SESSION' }
        : m.method === 'Browser.getVersion' ? { product: 'Chrome/155', protocolVersion: '1.3', userAgent: 'UA', jsVersion: '15', revision: 'r' }
        : m.method === 'Target.getTargets' ? { targetInfos: [{ targetId: 'PAGE1', type: 'page', title: 'A page', url: 'https://example.com/' }, { targetId: 'W', type: 'service_worker', title: '', url: '' }] }
        : {}
      queueMicrotask(() => mux.fromPipe(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result })))
    },
  })
  return { mux, seen }
}

function openProxy(port = PORT) {
  const proxy = new CdpProxy(() => port)
  const chrome = standIn()
  proxy.open(chrome.mux)
  const token = proxy.url()!.split('/cdp/')[1]!
  return { proxy, chrome, token }
}

describe('the token', () => {
  test('32 random bytes, base64url, different every time', () => {
    const one = mintToken()
    expect(one).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(one, 'base64url').length).toBe(32)
    expect(mintToken()).not.toBe(one)
  })

  test('compared whole: a prefix, a longer string or another token is not it', () => {
    const token = mintToken()
    expect(sameToken(token, token)).toBe(true)
    expect(sameToken(token.slice(0, 42), token)).toBe(false)
    expect(sameToken(`${token}x`, token)).toBe(false)
    expect(sameToken(mintToken(), token)).toBe(false)
    expect(sameToken('', token)).toBe(false)
  })

  test('compared in constant time, after a length check', () => {
    const source = readFileSync(join(import.meta.dir, '..', 'browser', 'cdp-proxy.ts'), 'utf8')
    expect(source).toContain('a.length === b.length && timingSafeEqual(a, b)')
  })

  test('a new start is a new token; a shut proxy serves nothing', () => {
    const { proxy, token } = openProxy()
    proxy.open(standIn().mux)
    expect(proxy.url()).not.toContain(token)
    proxy.shut()
    expect(proxy.url()).toBeNull()
    expect(proxy.judge(`/cdp/${token}`, own, true)).toMatchObject({ ok: false })
  })
})

describe('the fence', () => {
  test('the module’s own loopback Host; no Origin, its own page, or Chrome’s own DevTools', () => {
    expect(cdpFence({ host: '127.0.0.1:8020' }, PORT).ok).toBe(true)
    expect(cdpFence({ host: 'localhost:8020' }, PORT).ok).toBe(true)
    expect(cdpFence({ host: '127.0.0.1:8020', origin: 'http://127.0.0.1:8020' }, PORT).ok).toBe(true)
    expect(cdpFence({ host: '127.0.0.1:8020', origin: DEVTOOLS_ORIGIN }, PORT).ok).toBe(true)
  })

  test('a page elsewhere, a rebound name, another port, or no Host is refused, token or not', () => {
    const { proxy, token } = openProxy()
    for (const headers of [
      { host: '127.0.0.1:8020', origin: 'https://evil.example' },
      { host: '127.0.0.1:8020', origin: 'http://127.0.0.1:8021' },
      { host: '127.0.0.1:8020', origin: 'null' },
      { host: 'evil.example:8020' },
      { host: '127.0.0.1:8021' },
      {},
    ]) {
      expect(cdpFence(headers, PORT).ok).toBe(false)
      expect(proxy.judge(`/cdp/${token}`, headers, true)).toMatchObject({ ok: false, status: 403 })
    }
  })
})

describe('what a path asks', () => {
  const token = mintToken()
  test('not under /cdp/: not the proxy’s', () => {
    expect(cdpAsk('/stream', token, true)).toBeNull()
    expect(cdpAsk('/json/version', token, false)).toBeNull()
  })

  test('without the token, with a wrong one, or with no browser: refused, one answer for all', () => {
    expect(cdpAsk('/cdp/', token, true)).toBe('refused')
    expect(cdpAsk(`/cdp/${mintToken()}`, token, true)).toBe('refused')
    expect(cdpAsk(`/cdp/${token}`, null, true)).toBe('refused')
    expect(cdpAsk('/cdp/json/version', token, false)).toBe('refused')
    expect(cdpAsk(`/cdp/${mintToken()}/json/version`, token, false)).toBe('refused')
  })

  test('the browser, one page, and the /json reads behind the token', () => {
    expect(cdpAsk(`/cdp/${token}`, token, true)).toEqual({ kind: 'socket', home: { kind: 'browser' } })
    expect(cdpAsk(`/cdp/${token}/devtools/browser/abc`, token, true)).toEqual({ kind: 'socket', home: { kind: 'browser' } })
    expect(cdpAsk(`/cdp/${token}/devtools/page/PAGE1`, token, true)).toEqual({ kind: 'socket', home: { kind: 'page', targetId: 'PAGE1' } })
    expect(cdpAsk(`/cdp/${token}/devtools/page/../x`, token, true)).toBe('refused')
    expect(cdpAsk(`/cdp/${token}/json/version/`, token, false)).toEqual({ kind: 'version' })
    expect(cdpAsk(`/cdp/${token}/json/list`, token, false)).toEqual({ kind: 'list' })
    expect(cdpAsk(`/cdp/${token}/json`, token, false)).toEqual({ kind: 'list' })
    expect(cdpAsk(`/cdp/${token}/json/new`, token, false)).toBe('refused')
  })
})

describe('the /json reads', () => {
  /* A request as a server hands it on, its Host and Origin as sent (the test preload's DOM `Request` drops both). */
  const get = (path: string, headers: Record<string, string> = own) =>
    ({ url: `http://127.0.0.1:${PORT}${path}`, method: 'GET', headers: { get: (name: string) => headers[name] ?? null } }) as unknown as Request

  test('there is no /json without the token', async () => {
    const { proxy } = openProxy()
    for (const path of ['/cdp/json/version', `/cdp/${mintToken()}/json/version`, `/cdp/${mintToken()}/json/list`, '/cdp/']) {
      const answered = await proxy.before(get(path), {} as never)
      expect(answered?.status).toBe(404)
      expect(await answered!.text()).not.toContain('webSocketDebuggerUrl')
    }
    /* Not under /cdp/: not the proxy's to answer at all. */
    expect(await proxy.before(get('/json/version'), {} as never)).toBeNull()
  })

  test('with it, /json/version and /json/list as Chrome’s, every socket pointing back at the proxy', async () => {
    const { proxy, token } = openProxy()
    const version = (await (await proxy.before(get(`/cdp/${token}/json/version/`), {} as never))!.json()) as Record<string, string>
    expect(version).toMatchObject({ Browser: 'Chrome/155', 'Protocol-Version': '1.3', webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/cdp/${token}` })
    const list = (await (await proxy.before(get(`/cdp/${token}/json/list`), {} as never))!.json()) as unknown[]
    expect(list).toEqual([
      { description: '', id: 'PAGE1', title: 'A page', type: 'page', url: 'https://example.com/', webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/cdp/${token}/devtools/page/PAGE1` },
    ])
  })

  test('from a page elsewhere, refused even with the token', async () => {
    const { proxy, token } = openProxy()
    const answered = await proxy.before(get(`/cdp/${token}/json/version`, { ...own, origin: 'https://evil.example' }), {} as never)
    expect(answered?.status).toBe(403)
  })

  test('a refusal is logged without the path it was asked on', async () => {
    const lines: string[] = []
    const proxy = new CdpProxy(() => PORT, (line) => void lines.push(line))
    proxy.open(standIn().mux)
    const wrong = mintToken()
    await proxy.before(get(`/cdp/${wrong}/json/version`), {} as never)
    expect(lines.length).toBe(1)
    expect(lines[0]).not.toContain(wrong)
    expect(lines[0]).not.toContain('/cdp/')
  })
})

describe('a real socket on a real server', () => {
  let http: Server
  let port = 0
  let proxy: CdpProxy
  let chrome: ReturnType<typeof standIn>
  let token = ''
  beforeAll(async () => {
    http = createServer((_, response) => response.writeHead(404).end())
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    port = (http.address() as AddressInfo).port
    proxy = new CdpProxy(() => port)
    chrome = standIn()
    proxy.open(chrome.mux)
    token = proxy.url()!.split('/cdp/')[1]!
    serveCdp(http, proxy, port)
  })
  afterAll(() => http?.close())

  /** Opens a socket; answers what it heard first, or how it failed. */
  const open = (url: string, options: { origin?: string; headers?: Record<string, string> } = {}) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(url, options)
      ws.on('open', () => ws.send(JSON.stringify({ id: 41, method: 'Browser.getVersion' })))
      ws.on('message', (raw) => {
        resolve(String(raw))
        ws.close()
      })
      ws.on('unexpected-response', (_, response) => resolve(`HTTP ${response.statusCode}`))
      ws.on('error', () => resolve('ERROR'))
    })

  test('with the token: a client of its own, its own ids back', async () => {
    const said = JSON.parse(await open(proxy.url()!)) as { id: number; result: { product: string } }
    expect(said).toMatchObject({ id: 41, result: { product: 'Chrome/155' } })
    expect(chrome.seen.find((one) => one.method === 'Browser.getVersion' && one.sessionId === 'HOME')).toBeDefined()
  })

  /** A WebSocket handshake written by hand, with exactly these headers: the status line answered. */
  const handshake = (path: string, headers: Record<string, string>) =>
    new Promise<string>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => {
        const lines = [`GET ${path} HTTP/1.1`, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13']
        for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`)
        socket.write(`${lines.join('\r\n')}\r\n\r\n`)
      })
      socket.once('data', (chunk) => {
        resolve(String(chunk).split('\r\n')[0]!)
        socket.destroy()
      })
      socket.once('error', () => resolve('ERROR'))
    })

  test('no token, a wrong one, a page elsewhere, a rebound name: 403, and Chrome is never asked', async () => {
    /* The last test's client has left (its detach sent) before counting. */
    await new Promise((resolve) => setTimeout(resolve, 100))
    const before = chrome.seen.length
    const host = `127.0.0.1:${port}`
    expect(await handshake('/cdp/', { Host: host })).toBe('HTTP/1.1 403 Forbidden')
    expect(await handshake(`/cdp/${mintToken()}`, { Host: host })).toBe('HTTP/1.1 403 Forbidden')
    expect(await handshake(`/cdp/${token}`, { Host: host, Origin: 'https://evil.example' })).toBe('HTTP/1.1 403 Forbidden')
    expect(await handshake(`/cdp/${token}`, { Host: `rebound.example:${port}` })).toBe('HTTP/1.1 403 Forbidden')
    expect(chrome.seen.length).toBe(before)
    /* The same handshake with the token and nothing wrong is taken. */
    expect(await handshake(`/cdp/${token}`, { Host: host })).toBe('HTTP/1.1 101 Switching Protocols')
  })

  test('Chrome’s own DevTools frontend may open a page’s socket', async () => {
    const said = await open(`ws://127.0.0.1:${port}/cdp/${token}/devtools/page/PAGE1`, { origin: DEVTOOLS_ORIGIN })
    expect(JSON.parse(said)).toMatchObject({ id: 41 })
    expect(chrome.seen.some((one) => one.method === 'Target.attachToTarget')).toBe(true)
    expect(await handshake(`/cdp/${token}/devtools/page/PAGE1`, { Host: `127.0.0.1:${port}`, Origin: DEVTOOLS_ORIGIN })).toBe('HTTP/1.1 101 Switching Protocols')
  })
})

describe('the DevTools frontend', () => {
  const token = mintToken()
  test('Chrome’s bundled inspector, pointed at one page’s socket on the proxy', () => {
    const url = devtoolsFrontend(`127.0.0.1:8020/cdp/${token}/devtools/page/ABC-123`)
    expect(url).toBe(`devtools://devtools/bundled/inspector.html?ws=127.0.0.1:8020/cdp/${token}/devtools/page/ABC-123`)
    expect(isDevtoolsFrontend(url)).toBe(true)
  })

  test('nothing else: not a port of Chrome’s, not the internet’s frontend, not without the token', () => {
    expect(() => devtoolsFrontend('127.0.0.1:9222/devtools/page/ABC')).toThrow()
    expect(isDevtoolsFrontend('http://127.0.0.1:9222/devtools/inspector.html?ws=127.0.0.1:9222/devtools/page/ABC')).toBe(false)
    expect(isDevtoolsFrontend(`https://chrome-devtools-frontend.appspot.com/inspector.html?ws=127.0.0.1:8020/cdp/${token}/devtools/page/ABC`)).toBe(false)
    expect(isDevtoolsFrontend('devtools://devtools/bundled/inspector.html?ws=127.0.0.1:8020/cdp/short/devtools/page/ABC')).toBe(false)
    expect(isDevtoolsFrontend(`devtools://devtools/bundled/inspector.html?ws=evil.example:8020/cdp/${token}/devtools/page/ABC`)).toBe(false)
  })
})

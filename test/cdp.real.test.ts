import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { chromium } from 'playwright-core'
import { WebSocket } from 'ws'

import { mintToken } from '../browser/cdp-proxy.ts'
import type { Engine } from '../browser/engine.ts'
import { httpGet, realEngine } from './real-server.ts'

/**
 * The DevTools protocol of a real Chromium, on a pipe and through the proxy alone. Only when asked
 * (`KEHIKOT_BROWSER_REAL=1`; the `real browser` workflow sets it on GitHub's runners): the default suite never
 * launches a browser.
 */
const REAL = process.env.KEHIKOT_BROWSER_REAL === '1'

type Json = Record<string, unknown>

/** A raw DevTools client: sends, and answers each command's reply by id. */
function rawClient(url: string, options: { origin?: string } = {}) {
  const ws = new WebSocket(url, options)
  let next = 1
  const waiting = new Map<number, (reply: Json) => void>()
  const events: Json[] = []
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw)) as Json
    if (typeof m.id === 'number') waiting.get(m.id)?.(m)
    else events.push(m)
  })
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('unexpected-response', (_, response) => reject(new Error(`HTTP ${response.statusCode}`)))
    ws.once('error', reject)
  })
  return {
    opened,
    events,
    send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
      const id = next++
      return new Promise((resolve) => {
        waiting.set(id, resolve)
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
      })
    },
    close: () => ws.close(),
  }
}

describe.skipIf(!REAL)('the DevTools protocol of a real browser', () => {
  let engine: Engine
  let port = 0
  let profile = ''
  let stop = async () => {}
  let ws = ''
  beforeAll(async () => {
    const real = await realEngine('kehikko-browser-cdp-')
    ;({ engine, port, profile, stop } = real)
    await engine.ready()
    ws = engine.endpoint()!.ws
  }, 60_000)
  afterAll(async () => {
    await stop()
  })

  test('Chrome is started on a pipe and listens on no port', () => {
    expect(ws).toMatch(new RegExp(`^ws://127\\.0\\.0\\.1:${port}/cdp/[A-Za-z0-9_-]{43}$`))
    const child = (engine as unknown as { child: { pid: number } }).child
    if (process.platform === 'linux') {
      const args = readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').split('\0')
      expect(args).toContain('--remote-debugging-pipe')
      expect(args.some((arg) => arg.startsWith('--remote-debugging-port'))).toBe(false)
    }
    /* Chrome writes this file only when it opens a DevTools port. */
    expect(existsSync(join(profile, 'DevToolsActivePort'))).toBe(false)
  })

  test('Playwright attaches through the proxy and sees the very page the module shows', async () => {
    await engine.navigate('data:text/html,<title>shown here</title><p>hello')
    const browser = await chromium.connectOverCDP(ws)
    try {
      const pages = browser.contexts()[0]!.pages()
      const titles = await Promise.all(pages.map((page) => page.title()))
      expect(titles).toContain('shown here')
    } finally {
      await browser.close()
    }
    /* Disconnecting left the browser running, and the module still drives it. */
    expect(engine.getStatus().state).toBe('ready')
    expect(await (await engine.page()).title()).toBe('shown here')
  }, 60_000)

  test('Playwright from the HTTP endpoint finds its way through /json/version behind the token', async () => {
    const http = ws.replace('ws://', 'http://')
    const browser = await chromium.connectOverCDP(http)
    try {
      expect(browser.contexts()[0]!.pages().length).toBeGreaterThan(0)
    } finally {
      await browser.close()
    }
  }, 60_000)

  test('a second client in flatten mode gets its own sessions, beside the module’s own Playwright', async () => {
    const client = rawClient(ws)
    await client.opened
    const targets = (await client.send('Target.getTargets')).result as { targetInfos: { targetId: string; type: string }[] }
    const page = targets.targetInfos.find((one) => one.type === 'page')!
    const attached = (await client.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })).result as { sessionId: string }
    const evaluated = (await client.send('Runtime.evaluate', { expression: '6 * 7', returnByValue: true }, attached.sessionId)).result as { result: { value: number } }
    expect(evaluated.result.value).toBe(42)
    client.close()
    /* The module's own Playwright was not disturbed. */
    expect(await (await engine.page()).evaluate(() => 1 + 1)).toBe(2)
  }, 30_000)

  test('a wrong or missing token, or a page elsewhere, is refused', async () => {
    await expect(rawClient(`ws://127.0.0.1:${port}/cdp/${mintToken()}`).opened).rejects.toThrow('403')
    await expect(rawClient(`ws://127.0.0.1:${port}/cdp/`).opened).rejects.toThrow('403')
    await expect(rawClient(ws, { origin: 'https://evil.example' }).opened).rejects.toThrow('403')
  })

  test('there is no /json without the token; with it, every socket points back at the proxy', async () => {
    expect((await httpGet(`http://127.0.0.1:${port}/json/version`)).status).toBe(404)
    expect((await httpGet(`http://127.0.0.1:${port}/cdp/json/version`)).status).toBe(404)
    const wrong = await httpGet(`http://127.0.0.1:${port}/cdp/${mintToken()}/json/list`)
    expect(wrong.status).toBe(404)
    expect(wrong.body).not.toContain('webSocketDebuggerUrl')
    const http = ws.replace('ws://', 'http://')
    const version = JSON.parse((await httpGet(`${http}/json/version`)).body) as { webSocketDebuggerUrl: string }
    expect(version.webSocketDebuggerUrl).toBe(ws)
    const list = JSON.parse((await httpGet(`${http}/json/list`)).body) as { webSocketDebuggerUrl: string }[]
    expect(list.length).toBeGreaterThan(0)
    for (const one of list) expect(one.webSocketDebuggerUrl.startsWith(`${ws}/devtools/page/`)).toBe(true)
  })

  test('the DevTools frontend loads, and speaks to the page through the proxy', async () => {
    const url = await engine.devtoolsUrl()
    expect(url.startsWith('devtools://devtools/bundled/inspector.html?ws=127.0.0.1:')).toBe(true)
    const clients = engine.cdp.clients()
    /* The full Chromium in its new headless mode (channel `chromium`): the headless shell carries no DevTools frontend. */
    const viewer = await chromium.launch({ headless: true, channel: 'chromium' })
    try {
      const page = await viewer.newPage()
      await page.goto(url)
      /* The frontend opens its page socket: one more client of the proxy. */
      const until = Date.now() + 20_000
      while (engine.cdp.clients() <= clients && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100))
      expect(engine.cdp.clients()).toBeGreaterThan(clients)
    } finally {
      await viewer.close()
    }
  }, 60_000)

  test('a stop closes Chrome', async () => {
    const child = (engine as unknown as { child: { pid: number; exitCode: number | null; signalCode: string | null } }).child
    await engine.close()
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    expect(engine.endpoint()).toBeNull()
  }, 10_000)
})

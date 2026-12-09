import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, get, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { serveCdp } from '../browser/cdp-proxy.ts'
import { Engine } from '../browser/engine.ts'

/**
 * A real Engine behind a real HTTP server on an OS-assigned port, for the tests that start a real Chromium
 * (`KEHIKOT_BROWSER_REAL=1`): the engine attaches its own Playwright through the DevTools proxy on that
 * server, as it does through the module's. A throwaway profile, headless.
 */
export async function realEngine(prefix: string): Promise<{ engine: Engine; port: number; profile: string; stop(): Promise<void> }> {
  const profile = mkdtempSync(join(tmpdir(), prefix))
  let engine: Engine | null = null
  const http: Server = createServer((request, response) => {
    if (!engine) return void response.writeHead(503).end()
    /* A page to show, on loopback. */
    if (request.url === '/hello') return void response.writeHead(200, { 'content-type': 'text/html' }).end('<title>shown here</title><p>hello')
    /* The request as a server hands it to `before`, its Host and Origin as sent (the test preload's DOM `Request` drops both). */
    const asked = {
      url: `http://${request.headers.host ?? '127.0.0.1'}${request.url ?? '/'}`,
      method: request.method ?? 'GET',
      headers: { get: (name: string) => (typeof request.headers[name] === 'string' ? (request.headers[name] as string) : null) },
    } as unknown as Request
    void Promise.resolve(engine.cdp.before(asked, {} as never)).then(async (answer) => {
      if (!answer) return void response.writeHead(404).end('Not found')
      response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'text/plain' })
      response.end(await answer.text())
    })
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  const port = (http.address() as AddressInfo).port
  engine = new Engine(() => port, () => {}, { ...process.env, KEHIKOT_BROWSER_PROFILE: profile, KEHIKOT_BROWSER_HEADLESS: '1' })
  serveCdp(http, engine.cdp, port)
  const made = engine
  return {
    engine: made,
    port,
    profile,
    async stop() {
      await made.end()
      http.closeAllConnections()
      await new Promise<void>((resolve) => http.close(() => resolve()))
      rmSync(profile, { recursive: true, force: true })
    },
  }
}

/** A GET over node's own HTTP (the test preload's DOM replaces `fetch`): the status and the body. */
export function httpGet(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    get(url, { headers }, (response) => {
      let body = ''
      response.on('data', (chunk) => (body += String(chunk)))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
    }).on('error', reject)
  })
}

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, get, type Server } from 'node:http'
import { createServer as netServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { chromium, type Browser, type Page } from 'playwright-core'

import { FRAME_HEAD } from '../../src/lib/frame.ts'
import { findExecutable } from '../../browser/chrome.ts'

/**
 * One scenario's world: the real module as a host starts it (`vite`, the page `run.sh` serves from a checkout),
 * with its own Chrome, a scratch profile and a launch secret of its own; a site on loopback for it to show, which
 * counts how often each page of it was loaded; and the module's page in a browser of its own, as the person has it.
 * Nothing of the running app reaches it: every `KEHIKOT_*` variable is the world's.
 */

const ROOT = join(import.meta.dir, '../..')
const SECRET = 'behaviour-secret-0123456789abcdef0123456789abcdef'
const READY_MS = 30_000

export interface World {
  /** The module's page, as the person sees it. */
  page: Page
  /** The address of a page of the site. */
  site(path: string): string
  /** How many times a page of the site was loaded. */
  loads(path: string): number
  /** Every address the site was asked for, query included, in order. */
  asked: string[]
  /** Whatever the scenario keeps between its steps. */
  kept: Map<string, unknown>
  /** What the module has written to its output so far. */
  said(): string
  received(): number
  /** The module's own process: the server, and the Chrome it starts under it. */
  pid: number
  /** What went wrong behind the scenario: errors in the module's page. */
  problems(): string[]
  end(): Promise<void>
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = netServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })

const answers = (url: string) =>
  new Promise<boolean>((resolve) => {
    get(url, (response) => {
      response.resume()
      resolve((response.statusCode ?? 0) < 500)
    }).on('error', () => resolve(false))
  })

async function until(what: string, ok: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const by = Date.now() + ms
  while (Date.now() < by) {
    if (await ok()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`${what}, not within ${ms / 1000} s`)
}
export { until }

export interface WorldOptions {
  /** The module page's device pixel ratio: 2 is a Retina screen. */
  scale?: number
  /** The module page's size in CSS pixels. */
  viewport?: { width: number; height: number }
  /** Pages of the site by path, served as written; any other path is a small page of its own. */
  pages?: Record<string, string>
  /** A script run in the module's page before its own. */
  init?: string
}

/* Says the size the page is laid out at, on load and on every resize (`/size?w=…`). */
const SAYS_SIZE = `<script>(() => { const say = () => new Image().src = '/size?w=' + innerWidth + '&h=' + innerHeight + '&dpr=' + devicePixelRatio; addEventListener('load', say); addEventListener('resize', say) })()</script>`

/** Pages every scenario's site has, besides a small page of its own at any other path. */
const SITE_PAGES: Record<string, string> = {
  /* Tall, and says how far it is scrolled once it stops (`/scrolled?y=…`). */
  '/form': '<form action="/submitted"><input aria-label="Message" name="message"><button>Send</button></form>',
  '/long': `<!doctype html><title>A long page</title><style>body{margin:0}div{height:100px;border-bottom:1px solid #ccc}</style>${'<div></div>'.repeat(400)}` +
    `<script>let t; addEventListener('scroll', () => { clearTimeout(t); t = setTimeout(() => new Image().src = '/scrolled?y=' + Math.round(scrollY), 150) })</script>${SAYS_SIZE}`,
  /* A target 100 pixels square at 200, 150, and where a click fell (`/clicked?x=…&y=…&on=…`). */
  '/target': `<!doctype html><title>A target</title><style>body{margin:0}#target{position:absolute;left:200px;top:150px;width:100px;height:100px;background:#c00}</style><div id="target"></div>` +
    `<script>addEventListener('click', (e) => new Image().src = '/clicked?x=' + e.clientX + '&y=' + e.clientY + '&on=' + (e.target.id || 'page'))</script>${SAYS_SIZE}`,
  /* Fine detail a lossy picture smudges: grey noise, 256 by 64 at 100, 100, each pixel from a fixed sequence
     (`noiseAt` in `steps/clean.ts` says the same values), so a picture can be checked pixel by pixel. */
  '/noise': `<!doctype html><title>Noise</title><style>body{margin:0;background:#fff;height:3000px}canvas{position:absolute;left:100px;top:100px}</style><canvas width="256" height="64"></canvas>` +
    `<script>const c = document.querySelector('canvas'); const x = c.getContext('2d'); const d = x.createImageData(256, 64); let v = 12345; for (let i = 0; i < 256 * 64; i++) { v = (v * 1103515245 + 12345) % 2147483648; const g = v % 256; d.data[i * 4] = g; d.data[i * 4 + 1] = g; d.data[i * 4 + 2] = g; d.data[i * 4 + 3] = 255 } x.putImageData(d, 0, 0)</script>` +
    `<script>let t; addEventListener('scroll', () => { clearTimeout(t); t = setTimeout(() => new Image().src = '/scrolled?y=' + Math.round(scrollY), 150) })</script>${SAYS_SIZE}`,
}

function startSite(pages: Record<string, string>): Promise<{ server: Server; port: number; loads: Map<string, number>; asked: string[] }> {
  const loads = new Map<string, number>()
  const asked: string[] = []
  const server = createServer((request, response) => {
    asked.push(request.url ?? '/')
    const path = (request.url ?? '/').split('?')[0]!
    if (path === '/favicon.ico') return void response.writeHead(404).end()
    loads.set(path, (loads.get(path) ?? 0) + 1)
    response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    /* A page of its own says the size it is laid out at, on load and on every resize (`/size?w=…`). */
    response.end(
      pages[path] ??
        SITE_PAGES[path] ??
        `<!doctype html><title>A page of the site</title><h1>${path}</h1><p>Loaded ${loads.get(path)} times.</p>` +
          SAYS_SIZE,
    )
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port, loads, asked })))
}

function startModule(port: number, scratch: string): ChildProcess {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !name.startsWith('KEHIKOT_') && !name.startsWith('KEHIKKO_')) env[name] = value
  Object.assign(env, {
    PORT: String(port),
    KEHIKOT_LAUNCH_SECRET: SECRET,
    KEHIKOT_BROWSER_PROFILE: join(scratch, 'profile'),
    KEHIKOT_BROWSER_CACHE: join(scratch, 'cache'),
    KEHIKOT_BROWSER_HEADLESS: '1',
    KEHIKOT_MODULES_DIR: join(scratch, 'modules'),
    KEHIKOT_FRAME_DB: join(scratch, 'frame.sqlite'),
    KEHIKOT_LOGS_DIR: join(scratch, 'logs'),
    ...(process.env.KEHIKOT_BROWSER_TRACE === '1' ? { KEHIKOT_BROWSER_TRACE: '1' } : {}),
  })
  return spawn('bunx', ['vite', '--port', String(port), '--strictPort'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
}

function monitorStream(page: Page): () => number {
  let received = 0
  /* Count pictures reaching the module independently of its decoder and canvas. */
  page.on('websocket', (socket) => {
    if (!new URL(socket.url()).pathname.endsWith('/stream')) return
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' && payload.length >= FRAME_HEAD && payload.readUInt32LE(8) === 0)
        received++
    })
  })
  /* BEHAVIOUR_DEBUG=1: what the module's page and its server say to each other, frames left out. */
  if (process.env.BEHAVIOUR_DEBUG === '1')
    page.on('websocket', (socket) => {
      const line = (way: string) => (frame: { payload: string | Buffer }) => typeof frame.payload === 'string' && !frame.payload.includes('"t":"mouse"') && console.log(way, frame.payload.slice(0, 200))
      socket.on('framesent', line('page >'))
      socket.on('framereceived', line('page <'))
    })
  return () => received
}

export async function startWorld(options: WorldOptions = {}): Promise<World> {
  const scratch = mkdtempSync(join(tmpdir(), 'kehikko-browser-behaviour-'))
  const site = await startSite(options.pages ?? {})
  const port = await freePort()
  const module = startModule(port, scratch)
  const said: string[] = []
  module.stdout?.on('data', (chunk) => said.push(String(chunk)))
  module.stderr?.on('data', (chunk) => said.push(String(chunk)))
  const origin = `http://127.0.0.1:${port}`
  let browser: Browser | null = null
  const problems: string[] = []

  const end = async () => {
    await browser?.close().catch(() => {})
    if (module.exitCode === null) {
      const exited = new Promise((resolve) => module.once('exit', resolve))
      module.kill('SIGTERM')
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))])
      if (module.exitCode === null) module.kill('SIGKILL')
    }
    site.server.closeAllConnections()
    await new Promise((resolve) => site.server.close(resolve))
    rmSync(scratch, { recursive: true, force: true })
  }

  try {
    await until('the module answers', () => answers(`${origin}/healthz`), READY_MS).catch((error) => {
      throw new Error(`${error.message}\n${said.join('').slice(-2000)}`)
    })
    const executable = findExecutable()
    if (!executable) throw new Error('No Chrome or Chromium on this machine: `bunx playwright-core install chromium`.')
    /* sRGB, as the module's own Chrome renders: colours read off the canvas are the page's on every system. */
    browser = await chromium.launch({ executablePath: executable.path, headless: true, args: ['--force-color-profile=srgb'] })
    /* The page as the host's frame gets it: opened with the launch, so its ticket is printed into it. */
    const page = await browser.newPage({
      viewport: options.viewport ?? { width: 1000, height: 700 },
      deviceScaleFactor: options.scale ?? 1,
      extraHTTPHeaders: { authorization: `Bearer ${SECRET}` },
    })
    const received = monitorStream(page)
    if (options.init) await page.addInitScript(options.init)
    page.on('pageerror', (error) => problems.push(`the module's page: ${error.message}`))
    /* Vite may reload the page while it optimises its dependencies on a cold start, after the page looked
       ready: settled when a second and a half passes with the page still and no reload. */
    let loads = 0
    page.on('framenavigated', (frame) => frame === page.mainFrame() && (loads += 1))
    await page.goto(`${origin}/app`, { waitUntil: 'networkidle' })
    for (let round = 0; round < 4; round++) {
      await page.getByTestId('viewer').waitFor({ timeout: READY_MS })
      await page.waitForLoadState('networkidle')
      const seen = loads
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      if (loads === seen) break
    }
    /* What a reload of the module's own page would lose. */
    await page.evaluate(() => ((window as unknown as { behaviourMark: number }).behaviourMark = 1))
    return {
      page,
      site: (path) => `http://127.0.0.1:${site.port}${path}`,
      loads: (path) => site.loads.get(path) ?? 0,
      asked: site.asked,
      kept: new Map(),
      pid: module.pid ?? 0,
      received,
      said: () => said.join(''),
      problems: () => problems.splice(0),
      end,
    }
  } catch (error) {
    await end()
    throw error
  }
}

/** What the engine did, for a failure to quote: its trace lines of the last seconds, newest last. */
export function lately(w: Pick<World, 'said' | 'received'>, seconds = 25): string {
  const since = Date.now() - seconds * 1000
  const events: string[] = []
  const counts = new Map<string, number>()
  for (const line of w.said().split('\n')) {
    const m = /trace (\d+) (.+)/.exec(line)
    if (!m) continue
    const event = m[2]!
    const kind = /^(frame|echo|delivery \w+)\b/.exec(event)?.[1]
    if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1)
    else if (Number(m[1]) >= since || event.startsWith('cast ')) events.push(event)
  }
  counts.set('received', w.received())
  const totals = [...counts].map(([key, n]) => `${key}=${n}`).join(', ')
  return `${events.slice(-25).join(' | ')} (scenario totals: ${totals})`
}

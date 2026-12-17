#!/usr/bin/env bun
/**
 * How smooth and how sharp Browser is, against Chrome showing the same pages itself.
 *
 *     bun bench/smooth.ts [--scale 1,2] [--json out.json]
 *
 * Runs on CI (`.github/workflows/smoothness.yml`), never on a person's machine: it starts the real module
 * (`behaviour/harness/module.ts`), its own Chrome on a scratch profile, and a headless browser for its page.
 *
 * For each device pixel ratio (1, and 2 as a Retina screen), on pages served on loopback:
 * - first paint: Enter in the address field to the first frame of the page drawn, against Chrome's own
 *   first contentful paint of the same page;
 * - input to paint, for a click, a key and a wheel step: the input event in the module's page to the first
 *   frame drawn that shows its effect, against Chrome's event to the next frame that shows it;
 * - scrolling: frames drawn per second, and the longest gap between two, while the wheel turns at 60 Hz;
 *   bytes per second on the socket; processor time of the module (server and its Chrome) and of the
 *   browser showing its page, against Chrome scrolling the same page itself;
 * - memory: resident size of the module's processes, and of Chrome alone with the same page;
 * - sharpness: the picture as drawn on the module's canvas, against Chrome's own screenshot of the page at
 *   the same size and ratio: PSNR, and the edge energy of each (a blurred picture has less).
 *
 * The module's page is measured from inside it: `drawImage` on the viewer's canvas is wrapped to note when
 * each frame is drawn and, only while a latency is measured, the colour under a probe point.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

import { chromium, type Browser, type Page } from 'playwright-core'

import { findExecutable } from '../browser/chrome.ts'
import { startWorld, until, type World } from '../behaviour/harness/module.ts'

/* The module says when it heard, loaded, cast and told each step (`trace` in browser/engine.ts). */
process.env.KEHIKOT_BROWSER_TRACE = '1'

const VIEW = { width: 1000, height: 700 }
const ROUNDS = 15

/* ---------------- The pages. ---------------- */

const REACT = `<!doctype html><title>react</title>
<style>html,body{margin:0;height:100%}body{background:#00c000;color:#fff;font:20px system-ui}</style><p>Ready.</p>
<script>
let i = 0
const colours = ['#c00000', '#0000c0']
const next = () => { document.body.style.background = colours[i++ % 2] }
addEventListener('pointerdown', next)
addEventListener('keydown', next)
</script>`

const LONG = `<!doctype html><title>long</title><style>body{margin:0;font:16px/1.4 system-ui,sans-serif}div{height:100px;padding:8px;box-sizing:border-box}</style>${Array.from(
  { length: 400 },
  (_, i) => `<div style="background:hsl(${(i * 47) % 360},70%,${i % 2 ? 45 : 60}%)">Band ${i}. The quick brown fox jumps over the lazy dog, again and again, to make text worth scrolling.</div>`,
).join('')}`

const QUALITY = `<!doctype html><title>quality</title>
<style>body{margin:0;padding:16px;font-family:system-ui,sans-serif;color:#222;background:#fff}p{margin:4px 0}.l{height:1px;background:#000;margin:3px 0}</style>
${[10, 11, 12, 13, 14, 16, 18, 22].map((px) => `<p style="font-size:${px}px">${px}px — Sphinx of black quartz, judge my vow. 0123456789 (){}[] ← → ✓</p>`).join('')}
${'<div class="l"></div>'.repeat(6)}
<canvas id="c" width="600" height="220" style="width:600px;height:220px"></canvas>
<script>
const c = document.getElementById('c').getContext('2d')
let seed = 7
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
for (let y = 0; y < 220; y++) for (let x = 0; x < 600; x += 2) {
  const v = 128 + 80 * Math.sin(x / 23) * Math.cos(y / 17) + 40 * (rnd() - 0.5)
  c.fillStyle = 'rgb(' + (v | 0) + ',' + ((255 - v) | 0) + ',' + ((v * 0.6) | 0) + ')'
  c.fillRect(x, y, 2, 1)
}
for (let k = 0; k < 40; k++) { c.strokeStyle = k % 2 ? '#000' : '#fff'; c.beginPath(); c.moveTo(300 + k * 7, 0); c.lineTo(300 + k * 7, 220); c.stroke() }
</script>`

/* Each page says what size it believes it has, to the site, on load and on every resize. */
const SAYS_SIZE = `<script>(() => { const say = () => new Image().src = '/size?w=' + innerWidth + '&h=' + innerHeight + '&dpr=' + devicePixelRatio + '&at=' + encodeURIComponent(location.pathname); addEventListener('load', say); addEventListener('resize', say) })()</script>`

/* A page that scrolls itself 6 px a frame for three seconds after a click: frames the pipeline can carry, whatever the input. */
const AUTO = `${LONG}<script>addEventListener('pointerdown', () => { const end = performance.now() + 3000; (function step() { scrollBy(0, 6); if (performance.now() < end) requestAnimationFrame(step) })() })</script>`

const PAGES: Record<string, string> = Object.fromEntries(Object.entries({ '/react': REACT, '/long': LONG, '/quality': QUALITY, '/auto': AUTO }).map(([path, html]) => [path, html + SAYS_SIZE]))

/* ---------------- What the module's page notes. ---------------- */

const INIT = `(() => {
  const m = { draws: [], inputs: [], probe: null, bytes: 0, frames: 0 }
  window.__m = m
  /* The stream socket's frames, counted as they arrive. */
  const Socket = window.WebSocket
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args)
      this.addEventListener('message', (e) => {
        if (typeof e.data === 'string') return
        m.bytes += e.data.byteLength ?? e.data.size ?? 0
        m.frames += 1
      })
    }
  }
  const original = CanvasRenderingContext2D.prototype.drawImage
  CanvasRenderingContext2D.prototype.drawImage = function (...args) {
    const out = original.apply(this, args)
    const canvas = this.canvas
    if (canvas && canvas.width > 200 && canvas.height > 200) {
      let rgb = null
      if (m.probe) {
        const s = devicePixelRatio || 1
        const d = this.getImageData(Math.round(m.probe.x * s), Math.round(m.probe.y * s), 1, 1).data
        rgb = [d[0], d[1], d[2]]
      }
      m.draws.push({ t: performance.now(), rgb, w: args[0].width, h: args[0].height })
    }
    return out
  }
  for (const kind of ['pointerdown', 'keydown', 'wheel']) addEventListener(kind, (e) => m.inputs.push({ t: e.timeStamp, k: kind }), true)
})()`

/* What Chrome's own page notes: each input's event time, and the frame after it that shows its effect. */
const REF_INIT = `(() => {
  const r = { lat: [], frames: [], last: null }
  window.__r = r
  const mark = (e) => { const at = e.timeStamp; requestAnimationFrame((t) => r.lat.push(t - at)) }
  addEventListener('pointerdown', mark, true)
  addEventListener('keydown', mark, true)
  addEventListener('wheel', (e) => { r.last = e.timeStamp }, true)
  let y = scrollY
  r.scrollLat = []
  ;(function loop(t) {
    if (scrollY !== y) { r.frames.push(t); if (r.last !== null) { r.scrollLat.push(t - r.last); r.last = null } y = scrollY }
    requestAnimationFrame(loop)
  })(0)
})()`

/* ---------------- Processes. ---------------- */

interface Proc {
  pid: number
  ppid: number
  cpu: number
  rss: number
}

function procs(): Proc[] {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss='], { encoding: 'utf8' })
  const list = out
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .map(([pid, ppid, rss]) => ({ pid: pid!, ppid: ppid!, rss: (rss ?? 0) * 1024, cpu: 0 }))
  for (const one of list) one.cpu = cpuOf(one.pid)
  return list
}

/** Processor seconds a process has used: /proc on Linux (clock ticks), ps elsewhere (centiseconds). */
function cpuOf(pid: number): number {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return (Number(fields[11]) + Number(fields[12])) / 100
    } catch {
      return 0
    }
  }
  return 0
}

function cpuMac(): Map<number, number> {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,time='], { encoding: 'utf8' })
  const map = new Map<number, number>()
  for (const line of out.trim().split('\n')) {
    const [pid, time] = line.trim().split(/\s+/)
    const parts = time!.split(/[-:]/).map(Number)
    let seconds = 0
    for (const part of parts) seconds = seconds * 60 + part
    map.set(Number(pid), seconds)
  }
  return map
}

function tree(root: number): { cpu: number; rss: number; pids: number[] } {
  const all = procs()
  if (process.platform !== 'linux') {
    const times = cpuMac()
    for (const one of all) one.cpu = times.get(one.pid) ?? 0
  }
  const kids = new Map<number, Proc[]>()
  for (const one of all) kids.set(one.ppid, [...(kids.get(one.ppid) ?? []), one])
  const seen: Proc[] = []
  const walk = (pid: number) => {
    for (const kid of kids.get(pid) ?? []) {
      seen.push(kid)
      walk(kid.pid)
    }
  }
  const self = all.find((one) => one.pid === root)
  if (self) seen.push(self)
  walk(root)
  return { cpu: seen.reduce((sum, one) => sum + one.cpu, 0), rss: seen.reduce((sum, one) => sum + one.rss, 0), pids: seen.map((one) => one.pid) }
}

/** The bench's own children that are not the module's: the browser showing the module's page, or Chrome alone. */
function others(exclude: number[]): { cpu: number; rss: number } {
  const mine = tree(process.pid)
  const all = procs()
  if (process.platform !== 'linux') {
    const times = cpuMac()
    for (const one of all) one.cpu = times.get(one.pid) ?? 0
  }
  const keep = new Set(mine.pids.filter((pid) => pid !== process.pid && !exclude.includes(pid)))
  const list = all.filter((one) => keep.has(one.pid))
  return { cpu: list.reduce((sum, one) => sum + one.cpu, 0), rss: list.reduce((sum, one) => sum + one.rss, 0) }
}

/* ---------------- Numbers. ---------------- */

const median = (list: number[]) => {
  if (!list.length) return NaN
  const s = [...list].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]!
}
const p95 = (list: number[]) => {
  if (!list.length) return NaN
  const s = [...list].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]!
}
const near = (a: number[] | null, b: readonly number[], within = 48) => Boolean(a) && a!.every((v, i) => Math.abs(v - b[i]!) <= within)
const differs = (a: number[] | null, b: number[] | null) => Boolean(a && b) && a!.some((v, i) => Math.abs(v - b![i]!) > 48)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Draw {
  t: number
  rgb: number[] | null
  w: number
  h: number
}

/* ---------------- The module. ---------------- */

async function openIn(w: World, path: string): Promise<number> {
  const field = w.page.locator('input[data-slot="input"]').first()
  const before = w.loads(path)
  await field.fill(w.site(path))
  await field.press('Enter')
  await until(`${path} is loaded`, () => w.loads(path) > before, 20_000)
  await until('Browser shows it', () => w.page.getByRole('button', { name: 'Back', exact: true }).isEnabled(), 10_000)
  if (path !== '/react') {
    await sleep(500)
    await uncover(w)
  }
  const inputs = (await w.page.evaluate(() => (window as never as { __m: { inputs: { t: number; k: string }[] } }).__m.inputs)) as { t: number; k: string }[]
  return inputs.filter((one) => one.k === 'keydown').at(-1)?.t ?? NaN
}

const draws = (w: World) => w.page.evaluate(() => (window as never as { __m: { draws: Draw[] } }).__m.draws.slice()) as Promise<Draw[]>
const inputs = (w: World) => w.page.evaluate(() => (window as never as { __m: { inputs: { t: number; k: string }[] } }).__m.inputs.slice()) as Promise<{ t: number; k: string }[]>
const probe = (w: World, at: { x: number; y: number } | null) => w.page.evaluate((p) => ((window as never as { __m: { probe: unknown } }).__m.probe = p), at)

async function viewerBox(w: World) {
  const box = await w.page.getByTestId('viewer').boundingBox()
  if (!box) throw new Error('no viewer')
  return box
}

/**
 * When the "Opening…" cover over a page that is drawn goes, from Enter: by itself, or only once the pointer moves over
 * the page (which makes it paint again). NaN for never.
 */
async function lifted(w: World, from: number): Promise<{ after: number; needed: 'nothing' | 'a pointer move' | 'never' }> {
  const cover = w.page.getByTestId('trouble')
  const gone = async (ms: number) => {
    try {
      await cover.waitFor({ state: 'detached', timeout: ms })
      return true
    } catch {
      return false
    }
  }
  const now = () => w.page.evaluate(() => performance.now()) as Promise<number>
  if (await gone(5_000)) return { after: (await now()) - from, needed: 'nothing' }
  const box = await viewerBox(w)
  await w.page.mouse.move(box.x + box.width / 3, box.y + box.height / 3)
  await w.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 })
  if (await gone(5_000)) return { after: (await now()) - from, needed: 'a pointer move' }
  return { after: NaN, needed: 'never' }
}

/** Every page opened from here on: its cover, if it stays, is moved off by a pointer move, as a person would. */
async function uncover(w: World): Promise<void> {
  const cover = w.page.getByTestId('trouble')
  if (!(await cover.count())) return
  const box = await viewerBox(w)
  await w.page.mouse.move(box.x + box.width / 3, box.y + box.height / 3)
  await w.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 })
  await cover.waitFor({ state: 'detached', timeout: 10_000 })
}

/** Input to the first frame drawn after it that shows its effect, for each round. */
async function latencies(w: World, kind: 'pointerdown' | 'keydown' | 'wheel', act: () => Promise<void>, changed: (before: number[] | null, after: number[] | null) => boolean): Promise<number[]> {
  const out: number[] = []
  for (let round = 0; round < ROUNDS; round++) {
    await sleep(350)
    const seen = await draws(w)
    const before = seen.at(-1)?.rgb ?? null
    const from = (await inputs(w)).length
    await act()
    const at = await (async () => {
      const by = Date.now() + 3_000
      while (Date.now() < by) {
        const list = await inputs(w)
        const hit = list.slice(from).find((one) => one.k === kind)
        if (hit) return hit.t
        await sleep(10)
      }
      return NaN
    })()
    const by = Date.now() + 3_000
    let found = NaN
    while (Date.now() < by && Number.isNaN(found)) {
      const after = (await draws(w)).slice(seen.length)
      const hit = after.find((one) => one.t >= at && changed(before, one.rgb))
      if (hit) found = hit.t - at
      else await sleep(15)
    }
    if (!Number.isNaN(found)) out.push(found)
  }
  return out
}

async function measureModule(scale: number) {
  const w = await startWorld({ scale, viewport: VIEW, pages: PAGES, init: INIT })
  try {
    const box = await viewerBox(w)
    const centre = { x: box.width / 2, y: box.height / 2 }

    /* First paint: Enter to the page's green, drawn. */
    await probe(w, centre)
    const startDraws = (await draws(w)).length
    const enterAt = await openIn(w, '/react')
    await until('the page is drawn', async () => (await draws(w)).slice(startDraws).some((one) => near(one.rgb, [0, 192, 0])), 10_000).catch(async (error) => {
      const said = await w.page.evaluate(() => {
        const m = (window as never as { __m: { frames: number; bytes: number } }).__m
        return { frames: m.frames, bytes: m.bytes, text: document.body.innerText.slice(0, 400) }
      })
      throw new Error(`${error.message}; colours drawn: ${JSON.stringify((await draws(w)).slice(startDraws).map((one) => one.rgb).slice(-8))}; frames on the socket: ${said.frames} (${said.bytes} bytes); the page says: ${JSON.stringify(said.text)}`)
    })
    const firstGreen = (await draws(w)).slice(startDraws).find((one) => near(one.rgb, [0, 192, 0]))!
    const firstPaint = firstGreen.t - enterAt
    const frame = { width: firstGreen.w, height: firstGreen.h }
    const uncovered = await lifted(w, enterAt)
    /* The same first paint, step by step on the wall clock: Enter, the module hears it, the page loads, its first frame, the page's state, drawn. */
    const origin = (await w.page.evaluate(() => performance.timeOrigin)) as number
    const trace = w
      .said()
      .split('\n')
      .map((line) => /trace (\d+) (\S+)(?: (.*))?/.exec(line))
      .filter((m): m is RegExpExecArray => Boolean(m))
      .map((m) => ({ at: Number(m[1]) - (origin + enterAt), what: m[2]!, detail: m[3] ?? '' }))
      .filter((one) => one.at >= -50)
    const step = (what: string, detail?: string) => trace.find((one) => one.what === what && (!detail || one.detail.includes(detail)))?.at ?? NaN
    const timeline = {
      heard: step('go', '/react'),
      loaded: step('domcontentloaded'),
      firstFrame: step('frame'),
      state: step('state', '/react'),
      drawn: firstPaint,
      lifted: uncovered.after,
    }
    console.log(`first paint at ${scale}: ${JSON.stringify({ uncovered, timeline })}`)

    if (uncovered.needed !== 'nothing') await uncover(w)

    /* Click and key: the colour under the probe changes. */
    const click = await latencies(w, 'pointerdown', () => w.page.mouse.click(box.x + centre.x, box.y + centre.y), differs)
    await w.page.getByTestId('viewer').click()
    await sleep(500)
    const key = await latencies(w, 'keydown', () => w.page.keyboard.press('a'), differs)

    /* Wheel: the band under the probe changes. */
    await openIn(w, '/long')
    await sleep(800)
    await w.page.mouse.move(box.x + centre.x, box.y + centre.y)
    const wheel = await latencies(w, 'wheel', () => w.page.mouse.wheel(0, 100), differs)

    /* Scrolling, unprobed: frames, gaps, bytes, processor. */
    await probe(w, null)
    await sleep(800)
    const counted = () => w.page.evaluate(() => { const m = (window as never as { __m: { bytes: number; frames: number } }).__m; return { bytes: m.bytes, frames: m.frames } })
    const sent0 = await counted()
    const drawsBefore = (await draws(w)).length
    const cpu0 = tree(w.pid).cpu
    const viewer0 = others(tree(w.pid).pids).cpu
    const t0 = Date.now()
    for (let i = 0; i < 180; i++) {
      await w.page.mouse.wheel(0, 40)
      await sleep(16)
    }
    await sleep(300)
    const seconds = (Date.now() - t0) / 1000
    const cpu1 = tree(w.pid).cpu
    const viewer1 = others(tree(w.pid).pids).cpu
    const sent1 = await counted()
    const scrolled = (await draws(w)).slice(drawsBefore)
    const gaps = scrolled.slice(1).map((one, i) => one.t - scrolled[i]!.t)
    const memory = tree(w.pid).rss
    const viewerMemory = others(tree(w.pid).pids).rss

    /* The page scrolling itself at 60 frames a second: what the pipeline carries. */
    await openIn(w, '/auto')
    await sleep(800)
    const autoBefore = (await draws(w)).length
    await w.page.mouse.click(box.x + centre.x, box.y + centre.y)
    await sleep(3_300)
    const auto = (await draws(w)).slice(autoBefore)
    const autoGaps = auto.slice(1).map((one, i) => one.t - auto[i]!.t)
    const autoSpan = auto.length > 1 ? (auto.at(-1)!.t - auto[0]!.t) / 1000 : NaN

    /* Sharpness: the canvas as drawn, and the frame's size against the canvas's own pixels. */
    await openIn(w, '/quality')
    await sleep(2_000)
    const picture = await w.page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="viewer"] canvas') as HTMLCanvasElement
      return { png: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height }
    })
    const last = (await draws(w)).at(-1)!

    return {
      firstPaint,
      uncovered,
      timeline,
      frame,
      click,
      key,
      wheel,
      scroll: { fps: scrolled.length / seconds, worstGap: Math.max(...gaps), p95Gap: p95(gaps), seconds },
      cpu: { module: (cpu1 - cpu0) / seconds, viewer: (viewer1 - viewer0) / seconds },
      memory: { module: memory, viewer: viewerMemory },
      picture: { ...picture, frameWidth: last.w, frameHeight: last.h },
      auto: { fps: auto.length / Math.max(autoSpan, 0.001), worstGap: Math.max(...autoGaps), p95Gap: p95(autoGaps) },
      pageSaid: w.asked.filter((one) => one.startsWith('/size')),
      stream: { bytesPerSecond: (sent1.bytes - sent0.bytes) / seconds, framesPerSecond: (sent1.frames - sent0.frames) / seconds, bytesPerFrame: (sent1.bytes - sent0.bytes) / Math.max(1, sent1.frames - sent0.frames) },
    }
  } finally {
    await w.end()
  }
}

/* ---------------- Chrome alone. ---------------- */

async function measureChrome(scale: number, site: (path: string) => string) {
  const executable = findExecutable()
  if (!executable) throw new Error('no Chrome')
  const browser: Browser = await chromium.launch({ executablePath: executable.path, headless: true, args: ['--force-color-profile=srgb'] })
  try {
    const page: Page = await browser.newPage({ viewport: VIEW, deviceScaleFactor: scale })
    await page.addInitScript(REF_INIT)
    await page.goto(site('/react'))
    await sleep(500)
    const firstPaint = await page.evaluate(() => (performance.getEntriesByName('first-contentful-paint')[0] ?? performance.getEntriesByName('first-paint')[0])?.startTime ?? NaN)
    for (let i = 0; i < ROUNDS; i++) {
      await page.mouse.click(VIEW.width / 2, VIEW.height / 2)
      await sleep(350)
    }
    for (let i = 0; i < ROUNDS; i++) {
      await page.keyboard.press('a')
      await sleep(350)
    }
    const lat = (await page.evaluate(() => (window as never as { __r: { lat: number[] } }).__r.lat.slice())) as number[]
    await page.goto(site('/long'))
    await sleep(800)
    await page.mouse.move(VIEW.width / 2, VIEW.height / 2)
    for (let i = 0; i < ROUNDS; i++) {
      await page.mouse.wheel(0, 100)
      await sleep(350)
    }
    const wheel = (await page.evaluate(() => (window as never as { __r: { scrollLat: number[] } }).__r.scrollLat.slice())) as number[]
    const framesBefore = (await page.evaluate(() => (window as never as { __r: { frames: number[] } }).__r.frames.length)) as number
    const cpu0 = others([]).cpu
    const t0 = Date.now()
    for (let i = 0; i < 180; i++) {
      await page.mouse.wheel(0, 40)
      await sleep(16)
    }
    await sleep(300)
    const seconds = (Date.now() - t0) / 1000
    const cpu1 = others([]).cpu
    const frames = ((await page.evaluate(() => (window as never as { __r: { frames: number[] } }).__r.frames.slice())) as number[]).slice(framesBefore)
    const gaps = frames.slice(1).map((one, i) => one - frames[i]!)
    const memory = others([]).rss
    await page.goto(site('/auto'))
    await sleep(800)
    const autoBefore = (await page.evaluate(() => (window as never as { __r: { frames: number[] } }).__r.frames.length)) as number
    await page.mouse.click(VIEW.width / 2, VIEW.height / 2)
    await sleep(3_300)
    const autoFrames = ((await page.evaluate(() => (window as never as { __r: { frames: number[] } }).__r.frames.slice())) as number[]).slice(autoBefore)
    const autoGaps = autoFrames.slice(1).map((one, i) => one - autoFrames[i]!)
    const auto = { fps: autoFrames.length / Math.max((autoFrames.at(-1)! - autoFrames[0]!) / 1000, 0.001), worstGap: Math.max(...autoGaps), p95Gap: p95(autoGaps) }
    await page.goto(site('/quality'))
    await sleep(1_500)
    const png = `data:image/png;base64,${(await page.screenshot({ type: 'png' })).toString('base64')}`
    return {
      firstPaint,
      click: lat.slice(0, ROUNDS),
      key: lat.slice(ROUNDS, ROUNDS * 2),
      wheel,
      scroll: { fps: frames.length / seconds, worstGap: Math.max(...gaps), p95Gap: p95(gaps), seconds },
      cpu: cpu1 - cpu0 > 0 ? (cpu1 - cpu0) / seconds : 0,
      memory,
      auto,
      png,
    }
  } finally {
    await browser.close()
  }
}

/* ---------------- Pictures compared, in a page. ---------------- */

async function compare(a: string, b: string): Promise<{ psnr: number; edgeModule: number; edgeChrome: number }> {
  const executable = findExecutable()!
  const browser = await chromium.launch({ executablePath: executable.path, headless: true })
  try {
    const page = await browser.newPage()
    return await page.evaluate(
      async ([one, two]) => {
        const load = async (src: string) => {
          const image = new Image()
          image.src = src
          await image.decode()
          return image
        }
        const [x, y] = await Promise.all([load(one!), load(two!)])
        const width = Math.min(x.naturalWidth, y.naturalWidth)
        const height = Math.min(x.naturalHeight, y.naturalHeight)
        const pixels = (image: HTMLImageElement) => {
          const canvas = document.createElement('canvas')
          canvas.width = width
          canvas.height = height
          const ctx = canvas.getContext('2d')!
          ctx.drawImage(image, 0, 0, width, height)
          return ctx.getImageData(0, 0, width, height).data
        }
        const p = pixels(x)
        const q = pixels(y)
        let squared = 0
        for (let i = 0; i < p.length; i += 4) for (let c = 0; c < 3; c++) squared += (p[i + c]! - q[i + c]!) ** 2
        const mse = squared / ((p.length / 4) * 3)
        const edges = (d: Uint8ClampedArray) => {
          let sum = 0
          const lum = (i: number) => 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!
          for (let row = 1; row < height - 1; row++)
            for (let col = 1; col < width - 1; col++) {
              const i = (row * width + col) * 4
              sum += Math.abs(4 * lum(i) - lum(i - 4) - lum(i + 4) - lum(i - width * 4) - lum(i + width * 4))
            }
          return sum / ((width - 2) * (height - 2))
        }
        return { psnr: 10 * Math.log10((255 * 255) / mse), edgeModule: edges(p), edgeChrome: edges(q) }
      },
      [a, b],
    )
  } finally {
    await browser.close()
  }
}

/* ---------------- The run. ---------------- */

const args = process.argv.slice(2)
const flag = (name: string) => {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}
const scales = (flag('--scale') ?? '1,2').split(',').map(Number)
const results: Record<string, unknown> = { platform: process.platform, at: new Date().toISOString() }
const rows: string[] = []
const ms = (n: number) => (Number.isFinite(n) ? `${Math.round(n)} ms` : '—')
const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`

for (const scale of scales) {
  let module: Awaited<ReturnType<typeof measureModule>>
  try {
    module = await measureModule(scale)
  } catch (error) {
    rows.push(`### Device pixel ratio ${scale}`, '', `Browser could not be measured: ${String(error instanceof Error ? error.message : error).split('\n')[0]}`, '')
    results[`scale ${scale}`] = { error: String(error) }
    continue
  }
  /* Chrome alone, on the same pages served the same way. */
  const { createServer } = await import('node:http')
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0]! as keyof typeof PAGES
    response.writeHead(PAGES[path] ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    response.end(PAGES[path] ?? '')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const chrome = await measureChrome(scale, (path) => `http://127.0.0.1:${port}${path}`)
  server.close()
  const sharp = await compare(module.picture.png, chrome.png)
  const row = {
    scale,
    module: { ...module, picture: { width: module.picture.width, height: module.picture.height, frameWidth: module.picture.frameWidth, frameHeight: module.picture.frameHeight } },
    chrome: { ...chrome, png: undefined },
    sharp,
  }
  results[`scale ${scale}`] = row
  rows.push(
    `### Device pixel ratio ${scale}`,
    '',
    '| | Browser | Chrome itself |',
    '|---|---|---|',
    `| First paint | ${ms(module.firstPaint)} | ${ms(chrome.firstPaint)} |`,
    `| "Opening…" cover lifted after | ${ms(module.uncovered.after)}${module.uncovered.needed === 'nothing' ? '' : ` (needed ${module.uncovered.needed})`} | — |`,
    `| First paint, step by step from Enter | heard ${ms(module.timeline.heard)}, loaded ${ms(module.timeline.loaded)}, first frame ${ms(module.timeline.firstFrame)}, state ${ms(module.timeline.state)}, drawn ${ms(module.timeline.drawn)}, uncovered ${ms(module.timeline.lifted)} | — |`,
    `| Click to paint, median / p95 | ${ms(median(module.click))} / ${ms(p95(module.click))} | ${ms(median(chrome.click))} / ${ms(p95(chrome.click))} |`,
    `| Key to paint, median / p95 | ${ms(median(module.key))} / ${ms(p95(module.key))} | ${ms(median(chrome.key))} / ${ms(p95(chrome.key))} |`,
    `| Wheel to paint, median / p95 | ${ms(median(module.wheel))} / ${ms(p95(module.wheel))} | ${ms(median(chrome.wheel))} / ${ms(p95(chrome.wheel))} |`,
    `| Frames per second, page scrolling itself at 60 | ${module.auto.fps.toFixed(1)} (longest gap ${ms(module.auto.worstGap)}) | ${chrome.auto.fps.toFixed(1)} (longest gap ${ms(chrome.auto.worstGap)}) |`,
    `| Frames per second while scrolling | ${module.scroll.fps.toFixed(1)} | ${chrome.scroll.fps.toFixed(1)} |`,
    `| Longest gap / p95 gap while scrolling | ${ms(module.scroll.worstGap)} / ${ms(module.scroll.p95Gap)} | ${ms(chrome.scroll.worstGap)} / ${ms(chrome.scroll.p95Gap)} |`,
    `| Processor while scrolling (cores) | module ${module.cpu.module.toFixed(2)} + its page ${module.cpu.viewer.toFixed(2)} | ${chrome.cpu.toFixed(2)} |`,
    `| Socket while scrolling | ${(module.stream.bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s, ${module.stream.framesPerSecond.toFixed(1)} frames/s, ${Math.round(module.stream.bytesPerFrame / 1024)} KB a frame | — |`,
    `| Memory | module ${mb(module.memory.module)} + its page ${mb(module.memory.viewer)} | ${mb(chrome.memory)} |`,
    `| Frame size / canvas pixels | ${module.picture.frameWidth}×${module.picture.frameHeight} / ${module.picture.width}×${module.picture.height} | — |`,
    `| Size the shown page says it has | ${[...new Set(module.pageSaid.map((one) => decodeURIComponent(one)))].slice(-3).join(', ')} | ${VIEW.width}×${VIEW.height} at ${scale} |`,
    `| Sharpness: PSNR against Chrome | ${sharp.psnr.toFixed(1)} dB | — |`,
    `| Edge energy (more is sharper) | ${sharp.edgeModule.toFixed(2)} | ${sharp.edgeChrome.toFixed(2)} |`,
    '',
  )
}

const table = [`## Browser against Chrome itself (${process.platform})`, '', ...rows].join('\n')
console.log(table)
console.log(JSON.stringify(results, null, 2))
const json = flag('--json')
if (json) writeFileSync(json, JSON.stringify(results, null, 2))
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`, { flag: 'a' })
process.exit(0)

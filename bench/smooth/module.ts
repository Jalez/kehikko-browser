import { startWorld, until, type World } from '../../behaviour/harness/module.ts'
import { differs, median, near, p95, sleep, type Draw } from './numbers.ts'
import { INIT, PAGES, ROUNDS, VIEW } from './pages.ts'
import { byKind, others, tree } from './procs.ts'
import { turnWheel } from './wheel.ts'

/** The module measured: its page in a browser, as a person has it (`bench/smooth.ts`). */

/* ---------------- The module. ---------------- */

export async function openIn(w: World, path: string): Promise<number> {
  const field = w.page.locator('input[data-slot="input"]').first()
  const before = w.loads(path)
  await field.fill(w.site(path))
  await field.press('Enter')
  /* The first address of a cold run can go before the module's stream is up: asked once more. */
  await until(`${path} is loaded`, () => w.loads(path) > before, 8_000).catch(async () => {
    console.log(`${path} was not loaded within 8 s; asking again`)
    await field.fill(w.site(path))
    await field.press('Enter')
    await until(`${path} is loaded`, () => w.loads(path) > before, 20_000)
  })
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

export async function viewerBox(w: World) {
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

type Box = { x: number; y: number; width: number; height: number }
const centreOf = (box: Box) => ({ x: box.width / 2, y: box.height / 2 })

/** What the engine's trace says, on the wall clock: `trace <ms> <what> <detail>` lines. */
export function traced(w: World): { at: number; what: string; detail: string }[] {
  return w
    .said()
    .split('\n')
    .map((line) => /trace (\d+) (\S+)(?: (.*))?/.exec(line))
    .filter((m): m is RegExpExecArray => Boolean(m))
    .map((m) => ({ at: Number(m[1]), what: m[2]!, detail: m[3] ?? '' }))
}

/** Enter to the page's green, drawn; and the same, step by step from the engine's trace. */
async function firstPaintOf(w: World, box: Box, scale: number) {
  await probe(w, centreOf(box))
  const startDraws = (await draws(w)).length
  const enterAt = await openIn(w, '/react')
  const green = async () => (await draws(w)).slice(startDraws).find((one) => near(one.rgb, [0, 192, 0]))
  await until('the page is drawn', async () => Boolean(await green()), 10_000).catch(async (error) => {
    const said = (await w.page.evaluate(() => {
      const m = (window as never as { __m: { frames: number; bytes: number } }).__m
      return { frames: m.frames, bytes: m.bytes, text: document.body.innerText.slice(0, 400) }
    })) as { frames: number; bytes: number; text: string }
    const colours = JSON.stringify((await draws(w)).slice(startDraws).map((one) => one.rgb).slice(-8))
    throw new Error(`${error.message}; colours drawn: ${colours}; frames on the socket: ${said.frames} (${said.bytes} bytes); the page says: ${JSON.stringify(said.text)}`)
  })
  const firstGreen = (await green())!
  const firstPaint = firstGreen.t - enterAt
  const uncovered = await lifted(w, enterAt)
  const origin = ((await w.page.evaluate(() => performance.timeOrigin)) as number) + enterAt
  const trace = traced(w).filter((one) => one.at - origin >= -50)
  const step = (what: string, detail?: string) => (trace.find((one) => one.what === what && (!detail || one.detail.includes(detail)))?.at ?? NaN) - origin
  const timeline = { heard: step('go', '/react'), request: step('request', '/react'), response: step('response', '/react'), commit: step('commit', '/react'), loaded: step('domcontentloaded'), firstFrame: step('frame'), state: step('state', '/react'), drawn: firstPaint, castBeforeDrawn: Math.max(...trace.filter((one) => one.what === 'frame' && one.at - origin <= firstPaint).map((one) => one.at - origin)), lifted: uncovered.after }
  console.log(`first paint at ${scale}: ${JSON.stringify({ uncovered, timeline })}`)
  if (uncovered.needed !== 'nothing') await uncover(w)
  return { firstPaint, uncovered, timeline, frame: { width: firstGreen.w, height: firstGreen.h } }
}

/** First paint again, on a page of another site (localhost, not 127.0.0.1: a new renderer process), once the
    browser has shown one page: what the first paint costs that a warm browser does not. */
async function againOf(w: World, box: Box) {
  await probe(w, centreOf(box))
  const start = (await draws(w)).length
  const before = w.loads('/react')
  const field = w.page.locator('input[data-slot="input"]').first()
  await field.fill(w.site('/react').replace('127.0.0.1', 'localhost'))
  await field.press('Enter')
  await until('/react on localhost is loaded', () => w.loads('/react') > before, 20_000)
  const enterAt = (await inputs(w)).filter((one) => one.k === 'keydown').at(-1)?.t ?? NaN
  await until('it is drawn', async () => (await draws(w)).slice(start).some((one) => near(one.rgb, [0, 192, 0])), 10_000)
  const green = (await draws(w)).slice(start).find((one) => near(one.rgb, [0, 192, 0]))!
  const origin = ((await w.page.evaluate(() => performance.timeOrigin)) as number) + enterAt
  const request = traced(w).find((one) => one.what === 'request' && one.detail.includes('localhost'))
  await probe(w, null)
  return { firstPaint: green.t - enterAt, request: request ? request.at - origin : NaN }
}

/** Click, key and wheel step to the first frame drawn that shows each. */
async function inputsOf(w: World, box: Box) {
  const centre = centreOf(box)
  const click = await latencies(w, 'pointerdown', () => w.page.mouse.click(box.x + centre.x, box.y + centre.y), differs)
  await w.page.getByTestId('viewer').click()
  await sleep(500)
  const key = await latencies(w, 'keydown', () => w.page.keyboard.press('a'), differs)
  await openIn(w, '/long')
  await sleep(800)
  await w.page.mouse.move(box.x + centre.x, box.y + centre.y)
  const wheel = await latencies(w, 'wheel', () => w.page.mouse.wheel(0, 100), differs)
  return { click, key, wheel }
}

/** The wheel turning at 60 Hz, unprobed: frames drawn, gaps, socket bytes, processor, memory. */
async function wheelScrollOf(w: World, box: Box) {
  await probe(w, null)
  await sleep(800)
  const counted = () => w.page.evaluate(() => { const m = (window as never as { __m: { bytes: number; frames: number } }).__m; return { bytes: m.bytes, frames: m.frames } }) as Promise<{ bytes: number; frames: number }>
  const sent0 = await counted()
  const drawsBefore = (await draws(w)).length
  const cpu0 = tree(w.pid).cpu
  const viewer0 = others(tree(w.pid).pids).cpu
  const kinds0 = byKind(w.pid)
  const t0 = Date.now()
  const turned = await turnWheel(w.page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, 180, 40)
  await sleep(300)
  const seconds = (Date.now() - t0) / 1000
  const cpu1 = tree(w.pid).cpu
  const viewer1 = others(tree(w.pid).pids).cpu
  const kinds1 = byKind(w.pid)
  const sent1 = await counted()
  const scrolled = (await draws(w)).slice(drawsBefore)
  const gaps = scrolled.slice(1).map((one, i) => one.t - scrolled[i]!.t)
  const bytes = sent1.bytes - sent0.bytes
  const frames = sent1.frames - sent0.frames
  /* Where frames go missing: cast by Chrome (the engine's trace), carried by the socket, drawn by the page. */
  const during = traced(w).filter((one) => one.at >= t0 && one.at <= t0 + seconds * 1000)
  const wheels = during.filter((one) => one.what === 'wheel').map((one) => Number(one.detail))
  return {
    lost: {
      castFps: during.filter((one) => one.what === 'frame').length / seconds,
      socketFps: frames / seconds,
      drawnFps: scrolled.length / seconds,
      turnedPerSecond: turned.stepsPerSecond,
      wheelsPerSecond: wheels.length / seconds,
      wheelDispatchMedianMs: median(wheels),
      wheelDispatchP95Ms: p95(wheels),
    },
    window: { from: t0, seconds },
    scroll: { fps: scrolled.length / seconds, worstGap: Math.max(...gaps), p95Gap: p95(gaps), seconds },
    /* The wheel at 60 Hz: a trackpad's pace. */
    cpuAt60: { module: (cpu1 - cpu0) / seconds, viewer: (viewer1 - viewer0) / seconds },
    /* Where the module's share goes: its own process, Chrome's browser, renderer, GPU and the rest. */
    cpuAt60ByKind: Object.fromEntries(Object.keys(kinds1).map((kind) => [kind, ((kinds1[kind] ?? 0) - (kinds0[kind] ?? 0)) / seconds])),
    /* The wheel at 20 Hz: the load the processor budget was first set against. */
    cpu: await processorAt20(w, box),
    memory: { module: tree(w.pid).rss, viewer: others(tree(w.pid).pids).rss },
    stream: { bytesPerSecond: bytes / seconds, framesPerSecond: frames / seconds, bytesPerFrame: bytes / Math.max(1, frames) },
  }
}

/** Processor time of the module and of its page while the wheel turns 20 steps a second for 3 s. */
async function processorAt20(w: World, box: Box) {
  await sleep(500)
  const cpu0 = tree(w.pid).cpu
  const viewer0 = others(tree(w.pid).pids).cpu
  const t0 = Date.now()
  await turnWheel(w.page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, 60, 40, 50)
  await sleep(300)
  const seconds = (Date.now() - t0) / 1000
  return { module: (tree(w.pid).cpu - cpu0) / seconds, viewer: (others(tree(w.pid).pids).cpu - viewer0) / seconds }
}

/** The page scrolling itself at 60 frames a second: what the pipeline carries, whatever the input. */
async function selfScrollOf(w: World, box: Box) {
  await openIn(w, '/auto')
  await sleep(800)
  const before = (await draws(w)).length
  const centre = centreOf(box)
  await w.page.mouse.click(box.x + centre.x, box.y + centre.y)
  await sleep(3_300)
  const auto = (await draws(w)).slice(before)
  const gaps = auto.slice(1).map((one, i) => one.t - auto[i]!.t)
  const span = auto.length > 1 ? (auto.at(-1)!.t - auto[0]!.t) / 1000 : NaN
  return { fps: auto.length / Math.max(span, 0.001), worstGap: Math.max(...gaps), p95Gap: p95(gaps) }
}

/** The canvas as drawn, the frame's size against the canvas's own pixels, and whether the page is laid out at the view's size. */
async function pictureOf(w: World, box: Box) {
  await openIn(w, '/quality')
  await sleep(1_000)
  /* Still for 2 s: sharp pictures taken in that time (one at most; more would be a loop). */
  const stillFrom = Date.now()
  await sleep(2_000)
  const sharpWhileStill = traced(w).filter((one) => one.what === 'sharp' && one.at >= stillFrom).length
  /* How long each sharp picture took to take, over the whole run. */
  const sharpTakes = traced(w).filter((one) => one.what === 'sharp').map((one) => Number(one.detail))
  /* The last frame the viewer drew, read before the copy below draws one of its own. */
  const last = (await draws(w)).at(-1)!
  const picture = (await w.page.evaluate(() => {
    /* The picture as the person sees it: the canvas stretched to the view's device pixels, as the compositor shows it. */
    const canvas = document.querySelector('[data-testid="viewer"] canvas') as HTMLCanvasElement
    const shown = document.createElement('canvas')
    shown.width = Math.round(canvas.clientWidth * devicePixelRatio)
    shown.height = Math.round(canvas.clientHeight * devicePixelRatio)
    const ctx = shown.getContext('2d')!
    ctx.imageSmoothingQuality = 'low'
    ctx.drawImage(canvas, 0, 0, shown.width, shown.height)
    return { png: shown.toDataURL('image/png'), width: shown.width, height: shown.height }
  })) as { png: string; width: number; height: number }
  const said = w.asked.filter((one) => one.startsWith('/size'))
  const laidOut = new URLSearchParams(said.at(-1)?.split('?')[1] ?? '')
  return {
    ...picture,
    frameWidth: last.w,
    frameHeight: last.h,
    /* Frame pixels for each canvas pixel, at most 1: 0.5 is a half-resolution picture. */
    frameToCanvas: Math.min(1, last.w / picture.width),
    sharpWhileStill,
    sharpTakenMedianMs: median(sharpTakes),
    sharpTaken: sharpTakes.length,
    laidOutAtView: Number(laidOut.get('w')) === Math.round(box.width) && Number(laidOut.get('h')) === Math.round(box.height),
    pageSaid: said,
  }
}

/** View › Sharp text, turned on as a person would: the module's own header menu, then the toggle. */
async function turnSharpOn(w: World): Promise<boolean> {
  await w.page.locator('button[aria-label^="Menu"]').first().click()
  const toggle = w.page.locator('[data-item="sharp"]')
  /* A Browser from before the toggle (the base, measured with this bench) has none: nothing to measure. */
  const there = (await toggle.count()) > 0
  if (there) await toggle.click()
  await w.page.keyboard.press('Escape').catch(() => {})
  return there
}

/** The same measures again with Sharp text on (Retina only): the picture when still, and the wheel at 60 Hz
    on the long page once a sharp picture of it has been taken, which is where its cost shows. */
async function withSharpOf(w: World, box: Box) {
  if (!(await turnSharpOn(w))) return null
  const { pageSaid: _, ...picture } = await pictureOf(w, box)
  await openIn(w, '/long')
  await sleep(1_500)
  const scrolling = await wheelScrollOf(w, box)
  return { picture, cpuAt60: scrolling.cpuAt60, cpuAt60ByKind: scrolling.cpuAt60ByKind, scroll: scrolling.scroll }
}

export async function measureModule(scale: number) {
  const w = await startWorld({ scale, viewport: VIEW, pages: PAGES, init: INIT })
  try {
    const box = await viewerBox(w)
    const first = await firstPaintOf(w, box, scale)
    const inputs = await inputsOf(w, box)
    const scrolling = await wheelScrollOf(w, box)
    const auto = await selfScrollOf(w, box)
    const picture = await pictureOf(w, box)
    /* Last: it leaves a short page open, and every measure above wants its own. */
    const again = await againOf(w, box).catch(() => ({ firstPaint: NaN, request: NaN }))
    const { pageSaid, ...shown } = picture
    const withSharp = scale > 1 ? await withSharpOf(w, box) : null
    return { ...first, again, ...inputs, ...scrolling, auto, picture: shown, pageSaid, withSharp }
  } finally {
    await w.end()
  }
}

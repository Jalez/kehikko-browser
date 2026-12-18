import { chromium, type Browser, type Page } from 'playwright-core'

import { findExecutable } from '../../browser/chrome.ts'
import { p95, sleep } from './numbers.ts'
import { others } from './procs.ts'
import { REF_INIT, ROUNDS, VIEW } from './pages.ts'
import { turnWheel } from './wheel.ts'

/* ---------------- Chrome alone. ---------------- */

export async function measureChrome(scale: number, site: (path: string) => string, frame?: { width: number; height: number }) {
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
    const turned = await turnWheel(page, { x: VIEW.width / 2, y: VIEW.height / 2 }, 180, 40)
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
    /* The same page at exactly the size Browser lays it out at (its view, not this window), losslessly: what
       Browser's still picture should look like, pixel for pixel, for its fidelity. */
    let reference: string | null = null
    if (frame) {
      await page.setViewportSize(frame)
      await page.goto(site('/quality'))
      await sleep(1_500)
      reference = `data:image/png;base64,${(await page.screenshot({ type: 'png' })).toString('base64')}`
    }
    return {
      reference,
      firstPaint,
      click: lat.slice(0, ROUNDS),
      key: lat.slice(ROUNDS, ROUNDS * 2),
      wheel,
      scroll: { fps: frames.length / seconds, worstGap: Math.max(...gaps), p95Gap: p95(gaps), seconds, turnedPerSecond: turned.stepsPerSecond },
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

export async function compare(a: string, b: string): Promise<{ psnr: number; edgeModule: number; edgeChrome: number }> {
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


#!/usr/bin/env bun
/**
 * Which way of asking Chrome for pictures gives device pixels on a 2× screen, and at what cost: the screencast as
 * Browser asks for it, the screencast with the view image scaled, and single screenshots. On CI only
 * (`.github/workflows/smoothness.yml`). Prints a table.
 */
import { writeFileSync } from 'node:fs'

import { chromium } from 'playwright-core'

import { findExecutable } from '../browser/chrome.ts'

const PAGE = `data:text/html,<style>body{margin:0;font:14px system-ui}</style>${encodeURIComponent('<p>Sphinx of black quartz, judge my vow.</p>'.repeat(60))}`
const W = 1000
const H = 663

const jpegSize = (base64: string): { width: number; height: number } => {
  const bytes = Buffer.from(base64, 'base64')
  for (let i = 2; i < bytes.length; ) {
    if (bytes[i] !== 0xff) break
    const marker = bytes[i + 1]!
    const length = bytes.readUInt16BE(i + 2)
    if (marker >= 0xc0 && marker <= 0xc3) return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) }
    i += 2 + length
  }
  return { width: 0, height: 0 }
}

const executable = findExecutable()!
const browser = await chromium.launch({ executablePath: executable.path, headless: true })
const rows: string[] = ['| Way | Frame pixels | Page says | Bytes | Time a picture |', '|---|---|---|---|---|']

async function screencast(label: string, metrics: Record<string, unknown>, cast: Record<string, unknown>) {
  const page = await browser.newPage()
  const session = await page.context().newCDPSession(page)
  await session.send('Emulation.setDeviceMetricsOverride', metrics as never)
  await page.goto(PAGE)
  const says = await page.evaluate(() => `${innerWidth}×${innerHeight} at ${devicePixelRatio}`)
  const frames: { at: number; data: string }[] = []
  session.on('Page.screencastFrame', (event: { data: string; sessionId: number }) => {
    frames.push({ at: performance.now(), data: event.data })
    void session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {})
  })
  await session.send('Page.startScreencast', cast as never)
  /* Something to paint: scroll a few times. */
  for (let i = 0; i < 20; i++) {
    await page.mouse.wheel(0, 30)
    await new Promise((r) => setTimeout(r, 30))
  }
  await new Promise((r) => setTimeout(r, 300))
  await session.send('Page.stopScreencast')
  const last = frames.at(-1)
  const size = last ? jpegSize(last.data) : { width: 0, height: 0 }
  const gaps = frames.slice(1).map((one, i) => one.at - frames[i]!.at)
  rows.push(`| ${label} | ${size.width}×${size.height} | ${says} | ${last ? Math.round((last.data.length * 3) / 4 / 1024) : 0} KB | ${gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : '—'} ms apart, ${frames.length} frames |`)
  await page.close()
}

async function screenshots(label: string, metrics: Record<string, unknown>, format: 'jpeg' | 'png' | 'webp') {
  const page = await browser.newPage()
  const session = await page.context().newCDPSession(page)
  await session.send('Emulation.setDeviceMetricsOverride', metrics as never)
  await page.goto(PAGE)
  const says = await page.evaluate(() => `${innerWidth}×${innerHeight} at ${devicePixelRatio}`)
  const times: number[] = []
  let data = ''
  for (let i = 0; i < 10; i++) {
    const t = performance.now()
    data = ((await session.send('Page.captureScreenshot', { format, quality: format === 'png' ? undefined : 80, optimizeForSpeed: true } as never)) as { data: string }).data
    times.push(performance.now() - t)
  }
  const size = format === 'jpeg' ? jpegSize(data) : { width: NaN, height: NaN }
  rows.push(`| ${label} | ${size.width}×${size.height} | ${says} | ${Math.round((data.length * 3) / 4 / 1024)} KB | ${Math.round(times.sort((a, b) => a - b)[5]!)} ms each |`)
  await page.close()
}

const dpr2 = { width: W, height: H, deviceScaleFactor: 2, mobile: false }
await screencast('screencast, 1×', { width: W, height: H, deviceScaleFactor: 1, mobile: false }, { format: 'jpeg', quality: 75, maxWidth: W, maxHeight: H })
await screencast('screencast, 2× as Browser asks', dpr2, { format: 'jpeg', quality: 75, maxWidth: W * 2, maxHeight: H * 2 })
await screencast('screencast, 2×, no maximum', dpr2, { format: 'jpeg', quality: 75 })
await screencast('screencast, 2×, view image scaled 2', { ...dpr2, scale: 2 }, { format: 'jpeg', quality: 75, maxWidth: W * 2, maxHeight: H * 2 })
await screencast('screencast, 1× at twice the size, zoomed', { width: W * 2, height: H * 2, deviceScaleFactor: 1, mobile: false }, { format: 'jpeg', quality: 75, maxWidth: W * 2, maxHeight: H * 2 })
await screenshots('screenshot JPEG, 2×', dpr2, 'jpeg')
await screenshots('screenshot WebP, 2×', dpr2, 'webp')
await browser.close()

const table = ['## Pictures from Chrome at 2×', '', ...rows].join('\n')
console.log(table)
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`, { flag: 'a' })

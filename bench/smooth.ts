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
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'

import { compare, measureChrome } from './smooth/chrome.ts'
import { measureModule } from './smooth/module.ts'
import { median, p95 } from './smooth/numbers.ts'
import { PAGES, VIEW } from './smooth/pages.ts'

/* The module says when it heard, loaded, cast and told each step (`trace` in browser/engine.ts). */
process.env.KEHIKOT_BROWSER_TRACE = '1'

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
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0]!
    response.writeHead(PAGES[path] ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    response.end(PAGES[path] ?? '')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const chrome = await measureChrome(scale, (path) => `http://127.0.0.1:${port}${path}`, { width: module.frame.width, height: module.frame.height })
  server.close()
  const sharp = await compare(module.picture.png, chrome.png)
  const withSharp = module.withSharp
  const sharpOn = withSharp ? await compare(withSharp.picture.png, chrome.png) : null
  /* How close the still picture is to Chrome's own lossless one of the same page at the same size (PSNR). */
  const fidelity = {
    still: chrome.reference ? (await compare(module.picture.png, chrome.reference)).psnr : NaN,
    sharpOn: chrome.reference && withSharp ? (await compare(withSharp.picture.png, chrome.reference)).psnr : NaN,
  }
  const row = {
    scale,
    /* Everything but the pictures themselves. */
    module: {
      ...module,
      picture: { ...module.picture, png: undefined },
      withSharp: withSharp ? { ...withSharp, picture: { ...withSharp.picture, png: undefined }, edge: sharpOn?.edgeModule } : null,
    },
    chrome: { ...chrome, png: undefined, reference: undefined },
    fidelity,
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
    `| First paint again, another site, browser warm (request sent after) | ${ms(module.again.firstPaint)} (${ms(module.again.request)}) | — |`,
    `| First paint, step by step from Enter | heard ${ms(module.timeline.heard)}, request ${ms(module.timeline.request)}, response ${ms(module.timeline.response)}, commit ${ms(module.timeline.commit)}, loaded ${ms(module.timeline.loaded)}, first frame ${ms(module.timeline.firstFrame)}, last cast before drawn ${ms(module.timeline.castBeforeDrawn)}, state ${ms(module.timeline.state)}, drawn ${ms(module.timeline.drawn)}, uncovered ${ms(module.timeline.lifted)} | — |`,
    `| Click to paint, median / p95 | ${ms(median(module.click))} / ${ms(p95(module.click))} | ${ms(median(chrome.click))} / ${ms(p95(chrome.click))} |`,
    `| Key to paint, median / p95 | ${ms(median(module.key))} / ${ms(p95(module.key))} | ${ms(median(chrome.key))} / ${ms(p95(chrome.key))} |`,
    `| Wheel to paint, median / p95 | ${ms(median(module.wheel))} / ${ms(p95(module.wheel))} | ${ms(median(chrome.wheel))} / ${ms(p95(chrome.wheel))} |`,
    `| Frames per second, page scrolling itself at 60 | ${module.auto.fps.toFixed(1)} (longest gap ${ms(module.auto.worstGap)}) | ${chrome.auto.fps.toFixed(1)} (longest gap ${ms(chrome.auto.worstGap)}) |`,
    `| Frames per second while scrolling | ${module.scroll.fps.toFixed(1)} | ${chrome.scroll.fps.toFixed(1)} |`,
    `| While scrolling: cast by Chrome / on the socket / drawn | ${module.lost.castFps.toFixed(1)} / ${module.lost.socketFps.toFixed(1)} / ${module.lost.drawnFps.toFixed(1)} frames/s | — |`,
    `| Wheel steps turned / dispatched; each took (median / p95) | ${module.lost.turnedPerSecond.toFixed(1)} / ${module.lost.wheelsPerSecond.toFixed(1)}/s; ${ms(module.lost.wheelDispatchMedianMs)} / ${ms(module.lost.wheelDispatchP95Ms)} | — |`,
    `| Longest gap / p95 gap while scrolling | ${ms(module.scroll.worstGap)} / ${ms(module.scroll.p95Gap)} | ${ms(chrome.scroll.worstGap)} / ${ms(chrome.scroll.p95Gap)} |`,
    `| Processor, wheel at 60 Hz (cores) | module ${module.cpuAt60.module.toFixed(2)} + its page ${module.cpuAt60.viewer.toFixed(2)} | ${chrome.cpu.toFixed(2)} |`,
    `| … the module's, by process | ${Object.entries(module.cpuAt60ByKind as Record<string, number>).sort((a, b) => b[1] - a[1]).map(([kind, cores]) => `${kind} ${cores.toFixed(2)}`).join(', ')} | — |`,
    `| Processor, wheel at 20 Hz (cores) | module ${module.cpu.module.toFixed(2)} + its page ${module.cpu.viewer.toFixed(2)} | — |`,
    `| Socket while scrolling | ${(module.stream.bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s, ${module.stream.framesPerSecond.toFixed(1)} frames/s, ${Math.round(module.stream.bytesPerFrame / 1024)} KB a frame | — |`,
    `| Memory | module ${mb(module.memory.module)} + its page ${mb(module.memory.viewer)} | ${mb(chrome.memory)} |`,
    `| Sharp pictures taken in 2 s still; in the whole run, each took (median) | ${module.picture.sharpWhileStill}; ${module.picture.sharpTaken}, ${ms(module.picture.sharpTakenMedianMs)} | — |`,
    `| Laid out at the view's size | ${module.picture.laidOutAtView ? 'yes' : 'no'} | yes |`,
    `| Frame size / canvas pixels | ${module.picture.frameWidth}×${module.picture.frameHeight} / ${module.picture.width}×${module.picture.height} | — |`,
    `| Size the shown page says it has | ${[...new Set(module.pageSaid.map((one) => decodeURIComponent(one)))].slice(-3).join(', ')} | ${VIEW.width}×${VIEW.height} at ${scale} |`,
    `| Sharpness: PSNR against Chrome | ${sharp.psnr.toFixed(1)} dB | — |`,
    `| Edge energy (more is sharper) | ${sharp.edgeModule.toFixed(2)} | ${sharp.edgeChrome.toFixed(2)} |`,
    `| Fidelity of the still picture to Chrome's own, same size (PSNR, more is closer) | ${fidelity.still.toFixed(1)} dB${withSharp ? `; with Sharp text on ${fidelity.sharpOn.toFixed(1)} dB` : ''} | — |`,
    ...(withSharp && sharpOn
      ? [
          `| **With View › Sharp text on:** edge energy | ${sharpOn.edgeModule.toFixed(2)} | ${sharp.edgeChrome.toFixed(2)} |`,
          `| … frame size / canvas pixels | ${withSharp.picture.frameWidth}×${withSharp.picture.frameHeight} / ${withSharp.picture.width}×${withSharp.picture.height} | — |`,
          `| … sharp pictures taken in 2 s still; in the whole run, each took (median) | ${withSharp.picture.sharpWhileStill}; ${withSharp.picture.sharpTaken}, ${ms(withSharp.picture.sharpTakenMedianMs)} | — |`,
          `| … processor, wheel at 60 Hz, after a sharp picture (cores) | module ${withSharp.cpuAt60.module.toFixed(2)} + its page ${withSharp.cpuAt60.viewer.toFixed(2)} (off: ${(module.cpuAt60.module + module.cpuAt60.viewer).toFixed(2)}) | ${chrome.cpu.toFixed(2)} |`,
          `| … the module's, by process | ${Object.entries(withSharp.cpuAt60ByKind as Record<string, number>).sort((a, b) => b[1] - a[1]).map(([kind, cores]) => `${kind} ${cores.toFixed(2)}`).join(', ')} | — |`,
          `| … frames per second while scrolling | ${withSharp.scroll.fps.toFixed(1)} | ${chrome.scroll.fps.toFixed(1)} |`,
        ]
      : []),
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

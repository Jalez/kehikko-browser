// Photographs the Browser's panes (visual/fixture.tsx, built into visual/out/): two and three panes, at wide and
// narrow widths (1600, 1200, 700, 380 and 300 px; under 380 they fold to tabs), light and dark. Writes PNGs to
// visual/shots/ and fails when a page is wider than its window, the page threw, a pane's title is not cut with an
// ellipsis inside its pane, or the layout is not what `layoutOf` says (tabs under 380 px, a grid otherwise).
//
//   node visual/shoot.mjs        (after `bunx vite build --config visual/vite.config.ts`)

import { existsSync, statSync } from 'node:fs'
import { dirname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium } from 'playwright'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, 'out')
const shots = join(here, 'shots')
const origin = 'http://fixture.invalid/'
const fixture = `${origin}visual/index.html`

async function answer(route) {
  const path = normalize(join(out, decodeURIComponent(new URL(route.request().url()).pathname)))
  const file = path.endsWith(sep) ? join(path, 'index.html') : path
  if (!file.startsWith(out + sep) || !existsSync(file) || !statSync(file).isFile()) return route.fulfill({ status: 404 })
  return route.fulfill({ path: file })
}

const SIZES = [
  [1600, 500],
  [1200, 700],
  [700, 800],
  [380, 640],
  [300, 640],
]
const THEMES = ['light', 'dark']
const CASES = ['two', 'three']

const browser = await chromium.launch()
const wrong = []
try {
  for (const theme of THEMES) {
    for (const name of CASES) {
      for (const [width, height] of SIZES) {
        const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: theme })
        await context.route(`${origin}**`, answer)
        const page = await context.newPage()
        const errors = []
        page.on('pageerror', (error) => errors.push(error.message))
        await page.goto(`${fixture}?case=${name}&theme=${theme}`)
        await page.waitForSelector('[data-testid="panes"]')
        await page.waitForTimeout(400)
        const seen = await page.evaluate(() => {
          const panes = document.querySelector('[data-testid="panes"]')
          const titles = [...document.querySelectorAll('[data-testid="pane-title"]')].map((el) => {
            const style = getComputedStyle(el)
            return { cut: el.scrollWidth > el.clientWidth, ellipsis: style.textOverflow === 'ellipsis', tip: el.getAttribute('title') === el.textContent }
          })
          /* Every cell holds a pane: the panes' areas add up to the area they share. */
          const area = (el) => {
            const r = el.getBoundingClientRect()
            return r.width * r.height
          }
          const grid = panes?.querySelector('[data-panes-groups]')
          const filled = grid ? [...grid.querySelectorAll('[data-pane]')].reduce((sum, el) => sum + area(el), 0) / area(grid) : 1
          return { wide: document.documentElement.scrollWidth, mode: panes?.getAttribute('data-panes-mode'), shown: document.querySelectorAll('[data-pane]').length, titles, filled, groups: grid?.getAttribute('data-panes-groups') ?? null }
        })
        const where = `${name} ${theme} ${width}`
        if (seen.wide > width) wrong.push(`${where}: the page is ${seen.wide} px wide`)
        const tabs = width < 380
        if (seen.mode !== (tabs ? 'tabs' : 'grid')) wrong.push(`${where}: ${seen.mode}, not ${tabs ? 'tabs' : 'a grid'}`)
        const count = name === 'three' ? 3 : 2
        if (seen.shown !== (tabs ? 1 : count)) wrong.push(`${where}: ${seen.shown} panes shown`)
        if (seen.filled < 0.97) wrong.push(`${where}: the panes fill ${Math.round(seen.filled * 100)}% of their space (${seen.groups}): a cell is empty`)
        for (const title of seen.titles) {
          if (!title.ellipsis) wrong.push(`${where}: a pane's title is not cut with an ellipsis`)
          if (!title.tip) wrong.push(`${where}: a pane's title has no whole-title tooltip`)
        }
        for (const error of errors) wrong.push(`${where}: ${error}`)
        await page.screenshot({ path: join(shots, `${name}-${theme}-${width}.png`) })
        await context.close()
      }
    }
  }
} finally {
  await browser.close()
}
if (wrong.length) {
  console.error(wrong.join('\n'))
  process.exit(1)
}
console.log(`${THEMES.length * CASES.length * SIZES.length} pictures in visual/shots/`)

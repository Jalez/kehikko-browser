import { expect } from 'bun:test'

import type { StepDef } from '../gherkin.ts'
import { until, type World } from '../harness/module.ts'

/** The size the shown page last said it was laid out at, from its own `/size?w=…&h=…`. */
const said = (w: World) => {
  const last = w.asked.filter((one) => one.startsWith('/size?')).at(-1)
  if (!last) return null
  const query = new URLSearchParams(last.split('?')[1])
  return { width: Number(query.get('w')), height: Number(query.get('h')) }
}

const view = async (w: World) => {
  const box = await w.page.getByTestId('viewer').boundingBox()
  if (!box) throw new Error("Browser's view is not on the page")
  return { width: Math.round(box.width), height: Math.round(box.height) }
}

export const PAGE_SHOWN: StepDef[] = [
  {
    says: /^the page is laid out at the size of Browser's view$/,
    run: async (w) => {
      const want = await view(w)
      await until(`the page says it is ${want.width}×${want.height}`, () => {
        const size = said(w)
        return Boolean(size && size.width === want.width && size.height === want.height)
      }, 10_000).catch((error) => {
        throw new Error(`${error.message}; it says ${JSON.stringify(said(w))}`)
      })
    },
  },
  {
    says: /^Browser's view is made smaller$/,
    run: async (w) => {
      const before = await view(w)
      const size = w.page.viewportSize()!
      await w.page.setViewportSize({ width: size.width - 240, height: size.height - 160 })
      await until("Browser's view is smaller", async () => (await view(w)).width < before.width, 5_000)
    },
  },
  {
    says: /^nothing covers the page, without my moving the pointer$/,
    run: async (w) => {
      await w.page.getByTestId('trouble').waitFor({ state: 'detached', timeout: 3_000 }).catch(async () => {
        throw new Error(`"${(await w.page.getByTestId('trouble').innerText()).trim()}" is still over the page`)
      })
      expect(await w.page.getByTestId('trouble').count()).toBe(0)
    },
  },
]

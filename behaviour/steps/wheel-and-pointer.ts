import { expect } from 'bun:test'

import { turnWheel } from '../../bench/smooth/wheel.ts'
import type { StepDef } from '../gherkin.ts'
import { lately, until, type World } from '../harness/module.ts'

/** The last `/<what>?…` the shown page asked the site for, as its query. */
export const lastSaid = (w: World, what: string) => {
  const last = w.asked.filter((one) => one.startsWith(`/${what}?`)).at(-1)
  return last ? new URLSearchParams(last.split('?')[1]) : null
}

const viewBox = async (w: World) => {
  const box = await w.page.getByTestId('viewer').boundingBox()
  if (!box) throw new Error("Browser's view is not on the page")
  return box
}

export const WHEEL_AND_POINTER: StepDef[] = [
  {
    says: /^Browser shows the (long|target|noise) page$/,
    run: async (w, which) => {
      const path = `/${which}`
      const field = w.page.locator('input[data-slot="input"]').first()
      await field.fill(w.site(path))
      await field.press('Enter')
      await until(`the ${which} page is loaded in Browser`, () => w.loads(path) === 1, 20_000).catch((error: Error) => {
        throw new Error(`${error.message}; loaded ${w.loads(path)} times; the engine: ${lately(w)}`)
      })
      await until('Browser offers to go back from the page it shows', () => w.page.getByRole('button', { name: 'Back', exact: true }).isEnabled(), 10_000)
      /* Shown: its picture is on the view and nothing covers it, so the pointer and the wheel reach it.
         Laid out at the view's size, so a point on the view is the same point on the page. */
      await w.page.getByTestId('trouble').waitFor({ state: 'detached', timeout: 20_000 }).catch(async () => {
        throw new Error(`"${(await w.page.getByTestId('trouble').innerText()).trim()}" is still over the page`)
      })
      /* Drawn: the view's canvas holds a picture (the viewer takes no pointer before its first frame). */
      const drawn = () =>
        w.page.evaluate(() => {
          const canvas = document.querySelector('[data-testid="viewer"] canvas') as HTMLCanvasElement | null
          if (!canvas || (canvas.width === 300 && canvas.height === 150)) return false
          const d = canvas.getContext('2d')!.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data
          return d[3] === 255
        }) as Promise<boolean>
      await until('the page is drawn on the view', drawn, 20_000).catch((error: Error) => {
        throw new Error(`${error.message}; the engine: ${lately(w)}`)
      })
      const view = await viewBox(w)
      await until("the page is laid out at the view's size", () => {
        const size = lastSaid(w, 'size')
        return Number(size?.get('w')) === Math.round(view.width) && Number(size?.get('h')) === Math.round(view.height)
      }, 10_000)
    },
  },
  {
    says: /^the wheel turns down (\d+) steps of (\d+) pixels, (\d+) a second$/,
    run: async (w, steps, pixels, rate) => {
      const box = await viewBox(w)
      const turned = await turnWheel(w.page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, Number(steps), Number(pixels), 1000 / Number(rate))
      w.kept.set('turned', turned)
    },
  },
  {
    says: /^the page is scrolled down (\d+) pixels$/,
    run: async (w, pixels) => {
      const want = Number(pixels)
      await until(`the page says it is scrolled down ${want} pixels`, () => Number(lastSaid(w, 'scrolled')?.get('y')) === want, 10_000).catch((error) => {
        throw new Error(`${error.message}; it says ${lastSaid(w, 'scrolled')?.get('y') ?? 'nothing'}`)
      })
    },
  },
  {
    says: /^I click the middle of the target on Browser's view$/,
    run: async (w) => {
      const box = await viewBox(w)
      await w.page.mouse.click(box.x + 250, box.y + 200)
    },
  },
  {
    says: /^the page hears the click on its target, where I clicked$/,
    run: async (w) => {
      await until('the page hears a click', () => Boolean(lastSaid(w, 'clicked')), 5_000)
      const heard = lastSaid(w, 'clicked')!
      expect(heard.get('on')).toBe('target')
      expect(Math.abs(Number(heard.get('x')) - 250)).toBeLessThanOrEqual(1)
      expect(Math.abs(Number(heard.get('y')) - 200)).toBeLessThanOrEqual(1)
    },
  },
]

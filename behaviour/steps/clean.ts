import type { StepDef } from '../gherkin.ts'
import { lately, until } from '../harness/module.ts'
import { lastSaid } from './wheel-and-pointer.ts'

/** How far the noise on the view (256 by 64 grey pixels at 100, 100 in the page) is from the noise the page
    drew, on average, in grey levels: 0 is pixel for pixel. The page's values come from the same sequence. */
const noiseError = (scrolled: number) => {
  const canvas = document.querySelector('[data-testid="viewer"] canvas') as HTMLCanvasElement | null
  if (!canvas || (canvas.width === 300 && canvas.height === 150)) return 255
  const scale = canvas.width / (canvas.clientWidth || canvas.width)
  const shown = canvas.getContext('2d')!.getImageData(Math.round(100 * scale), Math.round((100 - scrolled) * scale), Math.round(256 * scale), Math.round(64 * scale)).data
  const width = Math.round(256 * scale)
  let v = 12345
  let off = 0
  for (let i = 0; i < 256 * 64; i++) {
    v = (v * 1103515245 + 12345) % 2147483648
    const x = Math.floor((i % 256) * scale)
    const y = Math.floor(Math.floor(i / 256) * scale)
    off += Math.abs(shown[(y * width + x) * 4]! - (v % 256))
  }
  return off / (256 * 64)
}

export const CLEAN: StepDef[] = [
  {
    says: /^the noise( where the page says it is scrolled to)? is drawn within (\d+) grey levels of the page's own, within (\d+) seconds$/,
    run: async (w, scrolled, levels, seconds) => {
      let seen = 255
      let said = scrolled ? NaN : 0
      await until('the noise is drawn close to the page', async () => {
        const y = scrolled ? Number(lastSaid(w, 'scrolled')?.get('y') ?? NaN) : 0
        /* Not scrolled yet, or not said: nothing to check against. */
        if (!(y >= 0)) return false
        said = y
        seen = (await w.page.evaluate(noiseError, y)) as number
        return seen <= Number(levels)
      }, Number(seconds) * 1000).catch((error: Error) => {
        throw new Error(`${error.message}; ${Number.isNaN(said) ? 'the page never said it scrolled' : `it is ${seen.toFixed(1)} grey levels off on average`}; the engine said: ${lately(w, 6)}`)
      })
    },
  },
]

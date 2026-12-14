import { createRoot } from 'react-dom/client'

import '../src/index.css'

import { panesFrom } from '../src/lib/panes.ts'
import { PanesView } from '../src/view/panes.tsx'
import type { Frame, PaneState } from '../src/wire/stream.ts'

/*
 * The page `shoot.mjs` photographs: the Browser's panes (protocol 2.166.0) as wide as the window, from made-up
 * addresses and frames painted here — no Chrome, no host, no server. Query:
 *   ?case=two       two slots: Kehikot and Map's page alone.
 *   ?case=three     three slots, one with a title long enough to be cut.
 *   ?theme=dark     the `dark` class on <html>.
 */
const params = new URLSearchParams(location.search)
const which = params.get('case') ?? 'two'
document.documentElement.classList.toggle('dark', params.get('theme') === 'dark')

const at = '2026-12-10T00:00:00.000Z'
const VIEWS = [
  { slot: 'view-0', url: 'http://127.0.0.1:5281/', title: 'Kehikot · #91 Remove the retired ~/.roadmap home', colour: '#dbeafe' },
  { slot: 'view-1', url: 'http://127.0.0.1:5282/app', title: 'Map alone', colour: '#dcfce7' },
  { slot: 'view-2', url: 'http://127.0.0.1:5281/#settings', title: 'Settings of the scratch host, with a title long enough to be cut short in a narrow pane', colour: '#fef3c7' },
]
const views = VIEWS.slice(0, which === 'three' ? 3 : 2)
const addresses = views.map((one) => ({ url: one.url, title: one.title, intent: 'show' as const, slot: one.slot, by: 'kehikot.try', at }))
const asks = panesFrom(addresses, {}, 'kehikot.browser')
const states: Record<string, PaneState> = Object.fromEntries(asks.map((ask, i) => [ask.key, { key: ask.key, n: i + 1, url: ask.url, title: views[i]!.title, loading: false }]))
const frames = { current: new Map<number, (frame: Frame) => void>() }
const stream = { send: () => true, paneSink: () => ({ send: () => true, resize: () => {} }) }

createRoot(document.getElementById('root')!).render(
  <div className="flex h-screen flex-col" data-kehikot-page>
    <PanesView stream={stream as never} asks={asks} states={states} frames={frames} onClose={() => {}} />
  </div>,
)

/* A frame for each pane, painted here: its name on its colour, as a page would look in it. */
setTimeout(() => {
  views.forEach((view, i) => {
    const canvas = document.createElement('canvas')
    canvas.width = 800
    canvas.height = 500
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = view.colour
    ctx.fillRect(0, 0, 800, 500)
    ctx.fillStyle = '#111827'
    ctx.font = '48px sans-serif'
    ctx.fillText(view.title.slice(0, 24), 40, 120)
    ctx.font = '28px sans-serif'
    ctx.fillText(view.url, 40, 190)
    canvas.toBlob((blob) => blob && frames.current.get(i + 1)?.({ data: blob, width: 800, height: 500 }), 'image/jpeg')
  })
}, 100)

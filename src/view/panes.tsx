import { RotateCw, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { layoutOf, paneTitle, type PaneAsk } from '@/lib/panes'
import { Viewer } from '@/view/viewer'
import type { Frame, PaneState, Stream } from '@/wire/stream'

/**
 * Panes (protocol 2.166.0): the slots another module handed over, side by side in this one container, each its own
 * page that takes the pointer, wheel and keys. A grid sized to the container; tabs only where it is too narrow
 * (`layoutOf`). Each pane has its title (cut with an ellipsis, whole in its tooltip), Reload and Close. Strings are text.
 *
 * `frames` is where the page's stream handler puts each pane's frames, by the pane's number on the server.
 */
export function PanesView({
  stream,
  asks,
  states,
  frames,
  copies,
  onClose,
}: {
  stream: Pick<Stream, 'send' | 'paneSink'>
  asks: readonly PaneAsk[]
  /** What each pane shows, by key, as the server said. */
  states: Readonly<Record<string, PaneState>>
  frames: { current: Map<number, (frame: Frame) => void> }
  /** Where each pane's copy (⌘C) answer is handed, by pane key; optional, so a fixture needs none. */
  copies?: { current: Map<string, (text: string) => void> }
  onClose(ask: PaneAsk): void
}) {
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 1200, height: 800 })
  const [front, setFront] = useState<string | null>(null)

  useEffect(() => {
    const el = box.current
    if (!el) return
    const say = () => setSize({ width: el.clientWidth, height: el.clientHeight })
    const observer = new ResizeObserver(say)
    observer.observe(el)
    say()
    return () => observer.disconnect()
  }, [])

  /* Each pane is asked for when its address is new to this page; the server opens it again only when its `at` moved. */
  const asked = useRef(new Map<string, string>())
  useEffect(() => {
    for (const ask of asks) {
      const stamp = `${ask.at ?? ''}|${ask.url}`
      if (asked.current.get(ask.key) === stamp) continue
      if (stream.send({ t: 'open', pane: ask.key, url: ask.url, at: ask.at, width: 640, height: 480, scale: window.devicePixelRatio || 1 })) {
        asked.current.set(ask.key, stamp)
      }
    }
  }, [asks, stream])

  const layout = layoutOf(asks.length, size.width, size.height)
  const shown = layout.mode === 'tabs' ? asks.filter((ask) => ask.key === (asks.some((one) => one.key === front) ? front : asks[0]?.key)) : asks

  return (
    <div ref={box} className="flex min-h-0 flex-1 flex-col" data-testid="panes" data-panes-mode={layout.mode} data-panes-count={asks.length}>
      {layout.mode === 'tabs' ? (
        <div role="tablist" aria-label="Panes" className="flex min-w-0 shrink-0 border-b">
          {asks.map((ask) => {
            const title = paneTitle(ask, states[ask.key]?.title)
            const on = shown[0]?.key === ask.key
            return (
              <button
                key={ask.key}
                type="button"
                role="tab"
                aria-selected={on}
                title={title}
                className={`min-w-0 flex-1 truncate px-2 py-1 text-xs ${on ? 'border-b-2 border-foreground font-medium' : 'text-muted-foreground'}`}
                onClick={() => setFront(ask.key)}
              >
                {title}
              </button>
            )
          })}
        </div>
      ) : null}
      {layout.mode === 'tabs' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {shown.map((ask) => (
            <Pane key={ask.key} stream={stream} ask={ask} state={states[ask.key] ?? null} frames={frames} copies={copies} onClose={() => onClose(ask)} />
          ))}
        </div>
      ) : (
        <div className={`flex min-h-0 flex-1 gap-px bg-border ${layout.direction === 'columns' ? 'flex-row' : 'flex-col'}`} data-panes-groups={layout.groups.join('+')}>
          {groupsAt(shown, layout.groups).map((group, at) => (
            <div key={at} className={`flex min-h-0 min-w-0 flex-1 gap-px ${layout.direction === 'columns' ? 'flex-col' : 'flex-row'}`}>
              {group.map((ask) => (
                <Pane key={ask.key} stream={stream} ask={ask} state={states[ask.key] ?? null} frames={frames} copies={copies} onClose={() => onClose(ask)} />
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** The panes cut into the layout's groups, in order. */
function groupsAt<T>(items: readonly T[], groups: readonly number[]): T[][] {
  const out: T[][] = []
  let at = 0
  for (const size of groups) {
    out.push(items.slice(at, at + size))
    at += size
  }
  return out
}

function Pane({
  stream,
  ask,
  state,
  frames,
  copies,
  onClose,
}: {
  stream: Pick<Stream, 'send' | 'paneSink'>
  ask: PaneAsk
  state: PaneState | null
  frames: { current: Map<number, (frame: Frame) => void> }
  copies?: { current: Map<string, (text: string) => void> }
  onClose(): void
}) {
  const title = paneTitle(ask, state?.title)
  /* This pane's frames, by its number on the server, handed to its own viewer. */
  const mine = useRef<((frame: Frame) => void) | null>(null)
  const copied = useRef<((text: string) => void) | null>(null)
  const n = state?.n ?? null
  useEffect(() => {
    if (n === null) return
    const map = frames.current
    map.set(n, (frame) => mine.current?.(frame))
    return () => void map.delete(n)
  }, [frames, n])
  /* Its copy answer goes to its own viewer, which writes the person's clipboard. */
  useEffect(() => {
    const map = copies?.current
    if (!map) return
    map.set(ask.key, (text) => copied.current?.(text))
    return () => void map.delete(ask.key)
  }, [copies, ask.key])
  const sink = useRef(stream.paneSink(ask.key))
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-background" aria-label={title} data-pane={ask.key}>
      <header className="flex h-7 min-w-0 shrink-0 items-center gap-1 border-b px-2 text-xs">
        <span className="min-w-0 flex-1 truncate" title={title} data-testid="pane-title">
          {title}
        </span>
        {state?.loading ? <span className="shrink-0 text-muted-foreground">Loading…</span> : null}
        <button type="button" aria-label={`Reload ${title}`} title="Reload" className="shrink-0 rounded p-0.5 hover:bg-accent" onClick={() => void stream.send({ t: 'reload', pane: ask.key })}>
          <RotateCw className="size-3.5" />
        </button>
        <button type="button" aria-label={`Close ${title}`} title="Close" className="shrink-0 rounded p-0.5 hover:bg-accent" onClick={onClose}>
          <X className="size-3.5" />
        </button>
      </header>
      <Viewer stream={sink.current} frames={mine} onCopied={copied} label={`${title}. Click to give it the keyboard.`} />
    </section>
  )
}

import { nativeOpenResult, nativePlaceResult } from 'kehikot-module-protocol'
import type { Host } from './use-kehikot'
import type { Stream } from './stream'

/** One module frame owns one surface. Never persist its address in host state. */
export function startViewer(host: Host, stream: Stream, box: HTMLElement, shown: () => boolean, display: (on: boolean) => void) {
  let stopped = false
  let surface: string | undefined
  let last = ''
  const rect = () => {
    const { x, y, width, height } = box.getBoundingClientRect()
    return { x, y, width, height }
  }
  function close() {
    if (!surface) return
    void host.request('view.native.close', { surface }).catch(() => {})
    surface = undefined
    if (!stopped) display(false)
  }
  function place() {
    if (!surface) return
    const params = { surface, rect: rect(), shown: shown() && !!box.clientWidth && !!box.clientHeight }
    const key = JSON.stringify(params)
    if (key === last) return
    last = key
    void host.request('view.native.place', params).then(result => {
      if (nativePlaceResult.parse(result).outcome !== 'placed') close()
    }).catch(close)
  }
  const size = { width: 1280, height: 800, scale: window.devicePixelRatio || 1 }
  async function start() {
    let endpoint: string | undefined
    if (host.answers?.includes('view.native.open') && box.clientWidth) {
      try {
        const result = nativeOpenResult.parse(await host.request('view.native.open', { rect: rect(), url: 'about:blank' }))
        if (result.outcome === 'opened') {
          surface = result.surface
          endpoint = result.devtools
        }
      } catch { /* Older and web hosts stream. */ }
    }
    if (stopped) return close()
    place()
    stream.start(size, endpoint, on => {
      if (!on) close()
      else if (surface) display(true)
    })
  }
  const observer = new ResizeObserver(place)
  observer.observe(box)
  void start()
  return { place, stop() {
    observer.disconnect()
    stream.stop()
    close()
    stopped = true
  } }
}

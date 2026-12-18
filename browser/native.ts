import { WebSocket } from 'ws'
import { CdpMux } from './cdp-mux.ts'

/** D2 gives us one page, never a browser debugging port. Keep discovery and
 * attachment local, including Playwright's own secondary input session. */
export function nativePipe(endpoint: string) {
  if (!/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(endpoint)) throw Error('Invalid surface')
  const socket = new WebSocket(endpoint, { handshakeTimeout: 4000, followRedirects: false })
  const pages = new Set<string>()
  const pending = new Map<number, string>()
  const target = { targetId: 'native', type: 'page', title: '', url: 'about:blank', attached: true, canAccessOpener: false, browserContextId: 'default' }
  let ready: () => void
  const opened = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => socket.terminate(), 5000)
    ready = () => { clearTimeout(timeout); resolve() }
    socket.once('open', () => socket.send(JSON.stringify({ id: 1, method: 'Page.getFrameTree' })))
    socket.on('error', () => socket.terminate())
    socket.once('close', () => { clearTimeout(timeout); reject(Error('Native page disconnected')) })
  })
  let probing = true
  const mux = new CdpMux({ send(raw) {
    const { id, method, params = {}, sessionId } = JSON.parse(raw)
    const emit = (value: object) => queueMicrotask(() => mux.fromPipe(JSON.stringify({ sessionId, ...value })))
    const answer = (result = {}) => emit({ id, result })
    const reject = () => emit({ id, error: { code: -32000, message: 'Unavailable on a single native page' } })
    const attach = () => {
      const child = 'page-' + crypto.randomUUID()
      pages.add(child)
      emit({ method: 'Target.attachedToTarget', params: { sessionId: child, targetInfo: target, waitingForDebugger: false } })
      return child
    }
    switch (method) {
      case 'Target.attachToBrowserTarget': return answer({ sessionId: 'browser-' + crypto.randomUUID() })
      case 'Target.setAutoAttach':
        if (params.autoAttach && !pages.has(sessionId)) attach()
        return answer()
      case 'Target.attachToTarget':
        if (params.targetId !== target.targetId) return reject()
        return answer({ sessionId: attach() })
      case 'Target.detachFromTarget':
        pages.delete(params.sessionId)
        return answer()
      case 'Target.getTargets': return answer({ targetInfos: [target] })
      case 'Target.getTargetInfo': return answer({ targetInfo: target })
      case 'Target.getBrowserContexts': return answer({ browserContextIds: [] })
      case 'Browser.setDownloadBehavior':
      case 'Target.setDiscoverTargets': return answer()
    }
    if (method !== 'Browser.getVersion' && (!pages.has(sessionId) || !/^(Page|Runtime|DOM|CSS|Network|Input|Accessibility|Log|Emulation|Performance|Debugger|Inspector|Fetch)\./.test(method))) return reject()
    pending.set(id, sessionId)
    socket.send(JSON.stringify({ id, method, params }))
  } })
  socket.on('message', data => {
    try {
      const message = JSON.parse(data.toString())
      if (probing) {
        if (message.id !== 1) return
        const frame = message.result?.frameTree?.frame
        if (!frame?.id || frame.url !== 'about:blank') return socket.terminate()
        target.targetId = frame.id
        probing = false
        ready()
        return
      }
      if (message.id !== undefined) {
        const sessionId = pending.get(message.id)
        if (!sessionId) return
        pending.delete(message.id)
        mux.fromPipe(JSON.stringify({ ...message, sessionId }))
      } else if (!message.sessionId && !message.method.startsWith('Target.')) {
        for (const sessionId of pages) mux.fromPipe(JSON.stringify({ ...message, sessionId }))
      }
    } catch { socket.terminate() }
  })
  socket.on('close', () => mux.pipeClosed())
  return { mux, opened, close: () => socket.terminate() }
}

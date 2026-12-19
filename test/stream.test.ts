import { describe, expect, test } from 'bun:test'

import { socketFence } from 'kehikot-module-protocol/run'

import { lately } from '../behaviour/harness/module.ts'
import { Engine, type Listener } from '../browser/engine.ts'
import { fenced, streamSession, streamSockets, type Connection } from '../browser/stream.ts'
import { FRAME_HEAD, frameMessage, readFrame } from '../src/lib/frame.ts'

/** An engine that records who watches and what it was told, and hands back the listener. */
function watchedEngine() {
  const told: string[] = []
  let listener: Listener | null = null
  let unwatched = 0
  const engine = {
    endpoint: () => null,
    resize: async (box: { width: number; height: number }) => void told.push(`resize ${box.width}x${box.height}`),
    watch: (one: Listener) => {
      listener = one
      return () => {
        unwatched += 1
      }
    },
    navigate: async (url: string) => void told.push(`go ${url}`),
    shown: async (_: Listener, on: boolean) => void told.push(`shown ${on}`),
  }
  return { engine: engine as unknown as Engine, told, listener: () => listener, unwatched: () => unwatched }
}

function connection(buffered = 0) {
  const sent: string[] = []
  const frames: { bytes: Uint8Array; done: () => void }[] = []
  const closed: [number, string][] = []
  const conn: Connection = {
    open: () => closed.length === 0,
    buffered: () => buffered,
    send: (text) => void sent.push(text),
    sendFrame: (bytes, done) => void frames.push({ bytes, done }),
    close: (code, reason) => void closed.push([code, reason]),
  }
  return { conn, sent, frames, closed }
}

const frame = { data: 'AAAA', width: 10, height: 10 }

describe('a frame on the socket', () => {
  test('is its size and the JPEG’s bytes, read back as they were sent', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9])
    const bytes = frameMessage({ data: jpeg.toString('base64'), width: 1280.4, height: 800 })
    expect(bytes.length).toBe(FRAME_HEAD + jpeg.length)
    const read = readFrame(bytes.slice().buffer)
    expect(read).toMatchObject({ width: 1280, height: 800 })
    expect(Buffer.from(read!.image).equals(jpeg)).toBe(true)
  })

  test('a message too short to be one is not a frame', () => {
    expect(readFrame(new ArrayBuffer(3))).toBeNull()
  })
})

describe('the stream session, the same on Vite and on the built server', () => {
  test('a viewer whose page is hidden is sent no frames, and the engine is told', async () => {
    const { engine, told, listener } = watchedEngine()
    const { conn, frames, sent } = connection()
    const held = streamSession(conn, engine, 't')
    held.heard(JSON.stringify({ t: 'hello', ticket: 't' }))
    held.heard(JSON.stringify({ t: 'shown', on: false }))
    await Bun.sleep(0)
    listener()!.frame!(frame)
    expect(frames.length).toBe(0)
    /* The page's news still goes: the address, the console. */
    listener()!.page!({ url: 'https://example.test/', title: '', canBack: false, canForward: false, loading: true })
    expect(sent.some((one) => one.includes('"page"'))).toBe(true)
    held.heard(JSON.stringify({ t: 'shown', on: true }))
    await Bun.sleep(0)
    listener()!.frame!(frame)
    expect(frames.length).toBe(1)
    expect(told.filter((one) => one.startsWith('shown'))).toEqual(['shown false', 'shown true'])
  })

  test('nothing is watched until the first message carries the ticket', () => {
    const { engine, listener } = watchedEngine()
    const { conn, closed } = connection()
    const held = streamSession(conn, engine, 'right')
    held.heard(JSON.stringify({ t: 'hello', ticket: 'wrong' }))
    expect(listener()).toBeNull()
    expect(closed[0]?.[0]).toBe(4003)
  })

  test('only the ticketed owner can attach, drive and release a native surface', () => {
    const { engine, listener, told } = watchedEngine()
    const secret = 'ws://127.0.0.1:12345/' + crypto.randomUUID()
    const hello = (ticket: string) => JSON.stringify({ t: 'hello', ticket, devtools: secret })
    let claimed = 0
    let released = 0
    engine.usingNative = () => claimed > released
    engine.claim = url => {
      expect(url).toBe(secret)
      claimed++
      return () => { released++ }
    }
    const stranger = connection()
    streamSession(stranger.conn, engine, 'right').heard(hello('wrong'))
    expect(claimed).toBe(0)
    const owner = connection()
    const held = streamSession(owner.conn, engine, 'right')
    held.heard(hello('right'))
    listener()!.status!({ state: 'ready', why: null })
    expect(owner.sent.join('')).not.toContain(secret)
    expect(owner.sent.map(line => JSON.parse(line).t)).toEqual(['native', 'status'])
    const second = connection()
    const other = streamSession(second.conn, engine, 'right')
    other.heard(hello('right'))
    other.heard(JSON.stringify({ t: 'go', url: 'https://other.example/' }))
    other.ended()
    expect(second.closed[0]?.[0]).toBe(4004)
    expect(claimed).toBe(1)
    expect(released).toBe(0)
    expect(told).toEqual(['resize 1280x800'])
    held.ended()
    held.ended()
    expect(released).toBe(1)
  })

  test('a refused attachment closes the offer and continues over the ordinary stream', () => {
    const { engine, listener } = watchedEngine()
    const { conn, sent, frames } = connection()
    engine.claim = () => null
    streamSession(conn, engine, 'right').heard(JSON.stringify({ t: 'hello', ticket: 'right', devtools: 'invalid' }))
    expect(JSON.parse(sent[0]!)).toEqual({ t: 'native', on: false })
    listener()!.frame!(frame)
    expect(frames).toHaveLength(1)
  })

  test('a viewer with the ticket is watched, and input after it reaches the engine', async () => {
    const { engine, told, listener } = watchedEngine()
    const { conn } = connection()
    const held = streamSession(conn, engine, 'right')
    held.heard(JSON.stringify({ t: 'hello', ticket: 'right', width: 800, height: 600 }))
    expect(listener()).not.toBeNull()
    held.heard(JSON.stringify({ t: 'go', url: 'https://example.test/' }))
    await Bun.sleep(0)
    expect(told).toEqual(['resize 800x600', 'go https://example.test/'])
  })

  test('a rejected goto is visible even without a request or commit', async () => {
    const lines: string[] = []
    const engine = new Engine(() => 0, (line) => lines.push(line), { KEHIKOT_BROWSER_TRACE: '1' })
    engine.page = async () => ({ goto: async () => { throw new Error('test failure') } }) as unknown as Awaited<ReturnType<Engine['page']>>
    await expect(engine.navigate('https://example.test/')).rejects.toThrow('test failure')
    expect(lines.map((line) => line.replace(/^trace \d+ /, ''))).toEqual(['go https://example.test/', 'goto', 'goto failed test failure'])
  })

  test('failure evidence keeps cast errors and distinguishes skipped, pending and received frames', () => {
    const { engine, listener } = watchedEngine()
    const { conn, frames } = connection()
    const lines = ['cast start failed CDP', 'goto failed interrupted']
    engine.traceDelivery = (what) => lines.push(`delivery ${what}`)
    streamSession(conn, engine, 't').heard(JSON.stringify({ t: 'hello', ticket: 't' }))
    listener()!.frame!(frame)
    for (let i = 0; i < 30; i++) listener()!.frame!(frame)
    frames[0]!.done()
    listener()!.frame!(frame)
    const said = () => lines.map((event) => `trace ${Date.now()} ${event}`).join('\n')
    expect(lately({ said, received: () => 1 })).toBe(
      'cast start failed CDP | goto failed interrupted (scenario totals: delivery send=2, delivery busy=30, delivery sent=1, received=1)',
    )
  })

  test('a frame is sent only after the last one left', () => {
    const { engine, listener } = watchedEngine()
    const { conn, frames } = connection()
    streamSession(conn, engine, 't').heard(JSON.stringify({ t: 'hello', ticket: 't' }))
    listener()!.frame!(frame)
    listener()!.frame!(frame)
    expect(frames.length).toBe(1)
    frames[0]!.done()
    listener()!.frame!(frame)
    expect(frames.length).toBe(2)
  })

  test('a viewer far behind skips frames and console lines', () => {
    const { engine, listener } = watchedEngine()
    const { conn, frames, sent } = connection(3_000_000)
    streamSession(conn, engine, 't').heard(JSON.stringify({ t: 'hello', ticket: 't' }))
    const before = sent.length
    listener()!.frame!(frame)
    listener()!.said!({ kind: 'console', level: 'log', text: 'x' } as never)
    expect(frames.length).toBe(0)
    expect(sent.length).toBe(before)
  })

  test('the socket ending stops the watch once, and nothing is heard after', () => {
    const { engine, listener, unwatched } = watchedEngine()
    const { conn } = connection()
    const held = streamSession(conn, engine, 't')
    held.heard(JSON.stringify({ t: 'hello', ticket: 't' }))
    held.ended()
    held.ended()
    expect(unwatched()).toBe(1)
    const was = listener()
    held.heard(JSON.stringify({ t: 'hello', ticket: 't' }))
    expect(listener()).toBe(was)
  })
})

describe('the stream on Bun’s WebSocket', () => {
  function bunSocket(sendSays: number) {
    const sent: (string | Uint8Array)[] = []
    return {
      sent,
      ws: {
        data: { kind: 'stream', held: null, drained: [] as (() => void)[] },
        readyState: 1,
        send: (data: string | Uint8Array) => {
          sent.push(data)
          return sendSays
        },
        close: () => {},
        terminate: () => {},
        getBufferedAmount: () => 0,
      },
    }
  }

  test('a frame queued behind backpressure is gone at the next drain', () => {
    const { engine, listener } = watchedEngine()
    const { sockets } = streamSockets(engine, 't', () => {})
    const { ws, sent } = bunSocket(-1)
    sockets.open!(ws as never)
    sockets.message(ws as never, JSON.stringify({ t: 'hello', ticket: 't' }))
    listener()!.frame!(frame)
    listener()!.frame!(frame)
    expect(sent.filter((s) => s instanceof Uint8Array).length).toBe(1)
    sockets.drain!(ws as never)
    listener()!.frame!(frame)
    expect(sent.filter((s) => s instanceof Uint8Array).length).toBe(2)
  })

  test('closing the socket stops the watch', () => {
    const { engine, unwatched } = watchedEngine()
    const { sockets } = streamSockets(engine, 't', () => {})
    const { ws } = bunSocket(10)
    sockets.open!(ws as never)
    sockets.message(ws as never, new TextEncoder().encode(JSON.stringify({ t: 'hello', ticket: 't' })))
    sockets.close!(ws as never, 1000, '')
    expect(unwatched()).toBe(1)
  })

  test('the protocol’s fence on the built server is the same rule as `fenced`', () => {
    const cases: { origin?: string; host?: string }[] = [
      { origin: 'http://127.0.0.1:8020', host: '127.0.0.1:8020' },
      { origin: 'http://localhost:8020', host: 'localhost:8020' },
      { origin: 'https://evil.example', host: '127.0.0.1:8020' },
      { origin: 'http://127.0.0.1:8020', host: 'evil.example:8020' },
      { host: '127.0.0.1:8020' },
    ]
    for (const one of cases) {
      const headers = new Headers(Object.entries(one).filter((pair): pair is [string, string] => pair[1] !== undefined))
      expect(socketFence(headers, 8020).ok).toBe(fenced(one, 8020).ok)
    }
  })
})

import { describe, expect, test } from 'bun:test'

import { CdpMux, framer, type MuxClient } from '../browser/cdp-mux.ts'

/**
 * Many DevTools clients over Chrome's one pipe, against a fake pipe: every message the mux sends Chrome is
 * recorded, and Chrome's answers are written by hand.
 */

type Json = Record<string, unknown>

function fakePipe() {
  const sent: Json[] = []
  const mux = new CdpMux({ send: (message) => void sent.push(JSON.parse(message) as Json) })
  /* Chrome answers the newest command of `method` with `result`. */
  const answer = (method: string, result: Json, extra: Json = {}) => {
    const asked = [...sent].reverse().find((one) => one.method === method)
    if (!asked) throw new Error(`nobody asked ${method}`)
    mux.fromPipe(JSON.stringify({ id: asked.id, result, ...extra }))
    return asked
  }
  return { mux, sent, answer }
}

function client() {
  const got: Json[] = []
  const closed: [number, string][] = []
  const socket: MuxClient = { send: (message) => void got.push(JSON.parse(message) as Json), close: (code, reason) => void closed.push([code, reason]) }
  return { socket, got, closed }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A client joined at the browser, its home session `home`. */
async function joined(pipe: ReturnType<typeof fakePipe>, home: string) {
  const c = client()
  const j = pipe.mux.join(c.socket, { kind: 'browser' })
  pipe.answer('Target.attachToBrowserTarget', { sessionId: home })
  await tick()
  return { ...c, ...j }
}

describe('the mux', () => {
  test('each client is given its own browser session, and what it sends before then waits for it', async () => {
    const pipe = fakePipe()
    const a = client()
    const j = pipe.mux.join(a.socket, { kind: 'browser' })
    j.heard(JSON.stringify({ id: 1, method: 'Browser.getVersion' }))
    expect(pipe.sent.map((one) => one.method)).toEqual(['Target.attachToBrowserTarget'])
    pipe.answer('Target.attachToBrowserTarget', { sessionId: 'HOME-A' })
    await tick()
    expect(pipe.sent.at(-1)).toMatchObject({ method: 'Browser.getVersion', sessionId: 'HOME-A' })
  })

  test('ids are rewritten: two clients both sending id 1 each get their own answer, without the home session', async () => {
    const pipe = fakePipe()
    const a = await joined(pipe, 'HOME-A')
    const b = await joined(pipe, 'HOME-B')
    a.heard(JSON.stringify({ id: 1, method: 'Target.getTargets' }))
    b.heard(JSON.stringify({ id: 1, method: 'Target.getTargets' }))
    const [toA, toB] = pipe.sent.slice(-2)
    expect(toA!.id).not.toBe(toB!.id)
    expect(toA!.id).not.toBe(1)
    pipe.mux.fromPipe(JSON.stringify({ id: toB!.id, sessionId: 'HOME-B', result: { who: 'b' } }))
    pipe.mux.fromPipe(JSON.stringify({ id: toA!.id, sessionId: 'HOME-A', result: { who: 'a' } }))
    expect(a.got).toEqual([{ id: 1, result: { who: 'a' } }])
    expect(b.got).toEqual([{ id: 1, result: { who: 'b' } }])
  })

  test('a session belongs to the client whose attach made it; its events go there alone', async () => {
    const pipe = fakePipe()
    const a = await joined(pipe, 'HOME-A')
    const b = await joined(pipe, 'HOME-B')
    /* An auto-attach on A's browser session: the page's session is A's. */
    pipe.mux.fromPipe(JSON.stringify({ method: 'Target.attachedToTarget', sessionId: 'HOME-A', params: { sessionId: 'PAGE-A', targetInfo: { targetId: 'T1' } } }))
    expect(a.got.at(-1)).toMatchObject({ method: 'Target.attachedToTarget', params: { sessionId: 'PAGE-A' } })
    expect(a.got.at(-1)!.sessionId).toBeUndefined()
    /* B attaches itself, with Target.attachToTarget: that session is B's. */
    b.heard(JSON.stringify({ id: 7, method: 'Target.attachToTarget', params: { targetId: 'T1', flatten: true } }))
    pipe.answer('Target.attachToTarget', { sessionId: 'PAGE-B' }, { sessionId: 'HOME-B' })
    expect(b.got.at(-1)).toEqual({ id: 7, result: { sessionId: 'PAGE-B' } })
    pipe.mux.fromPipe(JSON.stringify({ method: 'Page.loadEventFired', sessionId: 'PAGE-A', params: {} }))
    pipe.mux.fromPipe(JSON.stringify({ method: 'Page.frameNavigated', sessionId: 'PAGE-B', params: {} }))
    expect(a.got.at(-1)).toMatchObject({ method: 'Page.loadEventFired', sessionId: 'PAGE-A' })
    expect(b.got.at(-1)).toMatchObject({ method: 'Page.frameNavigated', sessionId: 'PAGE-B' })
    expect(a.got.some((one) => one.sessionId === 'PAGE-B')).toBe(false)
    expect(b.got.some((one) => one.sessionId === 'PAGE-A')).toBe(false)
  })

  test('a client may not speak on another client’s session: it is told so, and nothing reaches Chrome', async () => {
    const pipe = fakePipe()
    const a = await joined(pipe, 'HOME-A')
    const b = await joined(pipe, 'HOME-B')
    pipe.mux.fromPipe(JSON.stringify({ method: 'Target.attachedToTarget', sessionId: 'HOME-A', params: { sessionId: 'PAGE-A' } }))
    const before = pipe.sent.length
    b.heard(JSON.stringify({ id: 3, sessionId: 'PAGE-A', method: 'Runtime.evaluate', params: { expression: '1' } }))
    b.heard(JSON.stringify({ id: 4, sessionId: 'HOME-A', method: 'Target.getTargets' }))
    expect(pipe.sent.length).toBe(before)
    expect(b.got.map((one) => (one.error as { code: number } | undefined)?.code)).toEqual([-32001, -32001])
    a.heard(JSON.stringify({ id: 3, sessionId: 'PAGE-A', method: 'Runtime.evaluate', params: { expression: '1' } }))
    expect(pipe.sent.at(-1)).toMatchObject({ sessionId: 'PAGE-A', method: 'Runtime.evaluate' })
  })

  test('events on no session go to every client, but never the mux’s own attachments', async () => {
    const pipe = fakePipe()
    const a = await joined(pipe, 'HOME-A')
    const b = await joined(pipe, 'HOME-B')
    pipe.mux.fromPipe(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'T9' } } }))
    expect(a.got.at(-1)).toMatchObject({ method: 'Target.targetCreated' })
    expect(b.got.at(-1)).toMatchObject({ method: 'Target.targetCreated' })
    const count = a.got.length
    pipe.mux.fromPipe(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'HOME-B', targetInfo: { type: 'browser' } } }))
    expect(a.got.length).toBe(count)
  })

  test('a client that leaves has every session it made detached, children first, and the others keep theirs', async () => {
    const pipe = fakePipe()
    const a = await joined(pipe, 'HOME-A')
    const b = await joined(pipe, 'HOME-B')
    pipe.mux.fromPipe(JSON.stringify({ method: 'Target.attachedToTarget', sessionId: 'HOME-A', params: { sessionId: 'PAGE-A1' } }))
    pipe.mux.fromPipe(JSON.stringify({ method: 'Target.attachedToTarget', sessionId: 'PAGE-A1', params: { sessionId: 'WORKER-A' } }))
    a.left()
    const detached = pipe.sent.filter((one) => one.method === 'Target.detachFromTarget').map((one) => (one.params as Json).sessionId)
    expect(detached).toEqual(['WORKER-A', 'PAGE-A1', 'HOME-A'])
    /* Late news on A's sessions reaches nobody; B goes on. */
    pipe.mux.fromPipe(JSON.stringify({ method: 'Page.loadEventFired', sessionId: 'PAGE-A1', params: {} }))
    expect(b.got.some((one) => one.sessionId === 'PAGE-A1')).toBe(false)
    b.heard(JSON.stringify({ id: 2, method: 'Target.getTargets' }))
    expect(pipe.sent.at(-1)).toMatchObject({ sessionId: 'HOME-B' })
    expect(pipe.mux.size).toBe(1)
  })

  test('a page client speaks to one page, as Chrome’s own /devtools/page socket does', async () => {
    const pipe = fakePipe()
    const c = client()
    const j = pipe.mux.join(c.socket, { kind: 'page', targetId: 'T1' })
    expect(pipe.sent.at(-1)).toMatchObject({ method: 'Target.attachToTarget', params: { targetId: 'T1', flatten: true } })
    pipe.answer('Target.attachToTarget', { sessionId: 'PAGE-T1' })
    await tick()
    j.heard(JSON.stringify({ id: 1, method: 'Runtime.enable' }))
    expect(pipe.sent.at(-1)).toMatchObject({ method: 'Runtime.enable', sessionId: 'PAGE-T1' })
    pipe.mux.fromPipe(JSON.stringify({ method: 'Runtime.executionContextCreated', sessionId: 'PAGE-T1', params: {} }))
    expect(c.got.at(-1)).toEqual({ method: 'Runtime.executionContextCreated', params: {} })
  })

  test('a page that is not there closes the client', async () => {
    const pipe = fakePipe()
    const c = client()
    pipe.mux.join(c.socket, { kind: 'page', targetId: 'NOPE' })
    pipe.answer('Target.attachToTarget', {}, { error: { code: -32602, message: 'No target with given id found' } })
    await tick()
    expect(c.closed).toEqual([[1011, 'No such page.']])
    expect(pipe.mux.size).toBe(0)
  })

  test('the pipe closing closes every client and fails the mux’s own commands', async () => {
    const pipe = fakePipe()
    const a = await joined(pipe, 'HOME-A')
    const pending = pipe.mux.command('Browser.getVersion')
    pipe.mux.pipeClosed()
    expect(a.closed).toEqual([[1001, 'The browser has closed.']])
    expect(await pending).toMatchObject({ error: { message: 'The browser has closed.' } })
    expect(pipe.mux.command('Browser.getVersion')).rejects.toThrow('closed')
    const late = client()
    pipe.mux.join(late.socket, { kind: 'browser' })
    expect(late.closed.length).toBe(1)
  })
})

describe('the pipe’s framing', () => {
  test('NUL-terminated messages, whole however they are cut', () => {
    const got: string[] = []
    const feed = framer((message) => void got.push(message))
    feed('{"id":1}\0{"id"')
    feed(new TextEncoder().encode(':2}\0'))
    feed('\0{"é":"ü"}\0')
    expect(got).toEqual(['{"id":1}', '{"id":2}', '{"é":"ü"}'])
  })

  test('a character split across chunks is put back together', () => {
    const got: string[] = []
    const feed = framer((message) => void got.push(message))
    const bytes = new TextEncoder().encode('"ü"\0')
    feed(bytes.slice(0, 2))
    feed(bytes.slice(2))
    expect(got).toEqual(['"ü"'])
  })
})

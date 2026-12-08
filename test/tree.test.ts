import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SERVER_ASK_PATH } from 'kehikot-module-protocol'

import { answer } from '../doors.ts'
import { editSaved, placeFor, recordPlace, savedList, suggestFor } from '../data.ts'
import { ASK, NO_TREE, resolveProject } from '../project.ts'
import { writeRecordJson, readRecordJson } from '../records.ts'
import { NOT_MOVED, readData } from '../store.ts'
import { moveIntoTree, type TreeAt } from '../tree.ts'
import { DEFAULT_ASK, hostStub } from './setup.ts'

const home = mkdtempSync(join(tmpdir(), 'kehikko-browser-tree-'))
afterAll(() => rmSync(home, { recursive: true, force: true }))
afterEach(() => {
  ASK.options = DEFAULT_ASK
})

let n = 0
const project = (): string => {
  const dir = join(home, `p${(n += 1)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/* Root, Auth (depth 1), Login (2), Errors (3); Billing (1). */
const TREE: TreeAt = {
  tree: [
    { id: 'auth', name: 'Auth', children: [{ id: 'login', name: 'Login', children: [{ id: 'errors', name: 'Errors', children: [] }] }] },
    { id: 'billing', name: 'Billing', children: [] },
  ],
  holds: [],
}
const SPACES = [['auth'], ['auth', 'login'], ['auth', 'login', 'errors'], ['billing']]

/** A project the host has moved: Root's switch, and a folder for each space, as the host makes them. */
function onTree(dir: string, spaces: readonly (readonly string[])[] = SPACES): string {
  mkdirSync(join(dir, '.kehikot', 'modules', 'host'), { recursive: true })
  writeFileSync(join(dir, '.kehikot', 'modules', 'host', 'space.json'), '{}')
  for (const ids of spaces) mkdirSync(join(dir, '.kehikot', ...ids.flatMap((id) => ['spaces', id])), { recursive: true })
  return dir
}
const folder = (dir: string, ...ids: string[]) => join(dir, '.kehikot', ...ids.flatMap((id) => ['spaces', id]), 'modules', 'browser')
const kept = (dir: string, ...ids: string[]) => (JSON.parse(readFileSync(join(folder(dir, ...ids), 'places.json'), 'utf8')) as { value: Record<string, { url: string }> }).value
const key = (...ids: string[]) => `${ids.join('/')}:kehikot.browser`

/** The stand-in host, answering `spaces.tree` with `tree` (no answer for null). */
function hostWith(tree: TreeAt | null): void {
  ASK.options = {
    ...DEFAULT_ASK,
    fetch: (async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname !== SERVER_ASK_PATH) return hostStub(url)
      const asked = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
      return Response.json(asked.method === 'spaces.tree' && tree ? { ok: true, data: { tree: tree.tree, holds: tree.holds } } : { ok: false, reason: 'refused', error: 'No tree.' })
    }) as never,
  }
}

describe('the flat folder moves into the tree once', () => {
  test('each place into the space it stands in now, without its space; the rest to Root; the flat folder kept', async () => {
    const dir = project()
    /* Kept flat, as an older release left it. */
    for (const [at, url] of [[key(), 'https://root.example/'], [key('auth'), 'https://one.example/'], [key('auth', 'login', 'errors'), 'https://three.example/']] as const) {
      expect(recordPlace(dir, at, url, '').ok).toBe(true)
    }
    expect(recordPlace(dir, 'epic:billing/kehikko:main', 'https://older.example/', '').ok).toBe(true)
    expect(recordPlace(dir, 'epic:retired', 'https://gone.example/', '').ok).toBe(true)
    expect(editSaved(dir, { op: 'add', url: 'https://saved.example/', name: 'S' }).ok).toBe(true)
    expect(writeRecordJson(dir, 'walkthroughs', 'w-1', 'walkthrough.json', { a: 1 }).ok).toBe(true)
    const flat = join(dir, '.kehikot', 'browser')
    const before = readdirSync(flat, { recursive: true }).map(String).sort()
    const flatPlaces = readFileSync(join(flat, 'places.json'), 'utf8')

    /* The host moved the project, and Billing under Auth on the way: `holds` says so. */
    onTree(dir, [...SPACES.filter((ids) => ids[0] !== 'billing'), ['auth', 'billing']])
    const now: TreeAt = {
      tree: [{ id: 'auth', name: 'Auth', children: [...TREE.tree[0]!.children, { id: 'billing', name: 'Billing', children: [] }] }],
      holds: [{ epic: 'billing', path: ['auth', 'billing'] }],
    }
    /* Not moved yet: nothing reads it whole into Root. */
    expect(readData(dir, 'saved')).toEqual({ ok: false, error: NOT_MOVED })
    hostWith(now)
    expect((await resolveProject(dir)).ok).toBe(true)

    expect(kept(dir)).toEqual({ ':kehikot.browser': expect.objectContaining({ url: 'https://root.example/' }), project: expect.objectContaining({ url: 'https://gone.example/' }) })
    expect(Object.keys(kept(dir, 'auth'))).toEqual([':kehikot.browser'])
    expect(kept(dir, 'auth', 'login', 'errors')[':kehikot.browser']!.url).toBe('https://three.example/')
    expect(kept(dir, 'auth', 'billing')).toEqual({ 'kehikko:main': expect.objectContaining({ url: 'https://older.example/' }) })
    /* The whole project's in Root, as it was. */
    expect(savedList(dir)).toMatchObject({ ok: true, value: [{ name: 'S' }] })
    expect(readRecordJson(dir, 'walkthroughs', 'w-1', 'walkthrough.json')).toEqual({ ok: true, value: { a: 1 } })
    expect(existsSync(join(folder(dir), 'moved.json'))).toBe(true)
    expect(readdirSync(flat, { recursive: true }).map(String).sort()).toEqual(before)
    expect(readFileSync(join(flat, 'places.json'), 'utf8')).toBe(flatPlaces)
    /* An older key's page, in the space it stands in now, from its own key there. */
    expect(placeFor(dir, key('auth', 'billing'))).toMatchObject({ ok: true, value: { url: 'https://older.example/' } })
  })

  test('on the tree with no host to say the tree, nothing is moved or read', async () => {
    const dir = project()
    expect(editSaved(dir, { op: 'add', url: 'https://saved.example/' }).ok).toBe(true)
    onTree(dir)
    hostWith(null)
    expect(await resolveProject(dir)).toEqual({ ok: false, error: NO_TREE })
    expect(existsSync(folder(dir))).toBe(false)
  })
})

describe('on the tree, the same at every depth', () => {
  test('a place is kept in its space’s own file without its space: Root, depth 1, depth 3', () => {
    const dir = onTree(project())
    expect(moveIntoTree(dir, TREE).ok).toBe(true)
    for (const [ids, url] of [[[], 'https://root.example/'], [['auth'], 'https://one.example/'], [['auth', 'login', 'errors'], 'https://three.example/']] as const) {
      expect(recordPlace(dir, key(...ids), url, '').ok).toBe(true)
      expect(kept(dir, ...ids)).toEqual({ ':kehikot.browser': expect.objectContaining({ url }) })
      expect(placeFor(dir, key(...ids))).toMatchObject({ ok: true, value: { url, key: key(...ids) } })
    }
    /* Each place holds its own: a space with nothing shown restores nothing, not its parent's. */
    expect(placeFor(dir, key('auth', 'login'))).toEqual({ ok: true, value: null })
    expect(existsSync(folder(dir, 'auth', 'login'))).toBe(false)
    /* Suggestions read every space's file, by the tree. */
    const near = suggestFor(dir, key('auth', 'login'), TREE.tree)
    expect(near.ok && near.value.nearby.map((one) => one.url).sort()).toEqual(['https://one.example/', 'https://three.example/'])
    expect(near.ok && near.value.recent.map((one) => one.url)).toEqual(['https://root.example/'])
    expect(suggestFor(dir, key('auth'), null)).toEqual({ ok: false, error: expect.stringContaining('no Kehikot host said') })
  })

  test('a space the host moves keeps its page', () => {
    const dir = onTree(project())
    expect(moveIntoTree(dir, TREE).ok).toBe(true)
    expect(recordPlace(dir, key('auth', 'login', 'errors'), 'https://three.example/', '').ok).toBe(true)
    /* Errors moved under Billing: one folder, renamed; the page's key is its new path. */
    mkdirSync(join(dir, '.kehikot', 'spaces', 'billing', 'spaces'), { recursive: true })
    renameSync(join(dir, '.kehikot', 'spaces', 'auth', 'spaces', 'login', 'spaces', 'errors'), join(dir, '.kehikot', 'spaces', 'billing', 'spaces', 'errors'))
    expect(placeFor(dir, key('billing', 'errors'))).toMatchObject({ ok: true, value: { url: 'https://three.example/' } })
  })

  test('a space with no folder is not written', () => {
    const dir = onTree(project())
    expect(moveIntoTree(dir, TREE).ok).toBe(true)
    expect(recordPlace(dir, key('nowhere'), 'https://x.example/', '').ok).toBe(false)
    expect(existsSync(join(dir, '.kehikot', 'spaces', 'nowhere'))).toBe(false)
  })

  test('the page’s routes go through the tree', async () => {
    const dir = onTree(project())
    hostWith(TREE)
    const get = async (path: string, params: Record<string, string>) => (await answer('GET', path, new URLSearchParams({ projectPath: dir, ...params }), null, null))!
    expect((await get('/api/place', { key: key('auth', 'login', 'errors') })).status).toBe(200)
    expect(existsSync(join(folder(dir), 'moved.json'))).toBe(true)
    expect(recordPlace(dir, key('auth', 'login', 'errors'), 'https://three.example/', '').ok).toBe(true)
    expect(((await get('/api/place', { key: key('auth', 'login', 'errors') })).body as { visit: { url: string } }).visit.url).toBe('https://three.example/')
  })
})

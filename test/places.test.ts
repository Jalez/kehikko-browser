import { describe, expect, test } from 'bun:test'

import { isPlaceKey, olderKey, recordAt, restoreFrom, spaceOfKey, suggestionsFor, type Places } from '../src/lib/places.ts'

const visit = (url: string, at = '2026-10-19T10:00:00.000Z') => ({ url, title: '', at })
const sp = (ids: string[], picked: string[] = []) => ({ ids, picked })

describe('the key of a place', () => {
  test('says the epic, the parts and the kehikko, parts sorted', () => {
    expect(olderKey({ epic: 'browser', parts: ['b', 'a'], kehikko: 'review' })).toBe('epic:browser/parts:a,b/kehikko:review')
    expect(olderKey({ epic: 'browser', parts: [], kehikko: 'main' })).toBe('epic:browser/kehikko:main')
    expect(olderKey({ epic: null, parts: ['ignored-without-an-epic'], kehikko: 'main' })).toBe('kehikko:main')
    expect(olderKey({ epic: null, parts: [], kehikko: null })).toBe('project')
  })

  test('a space an older host can name is the same key from either host', () => {
    const old = (epic: string, parts: string[]) => olderKey({ epic, parts, kehikko: 'k' })
    const now = (ids: string[], picked: string[] = []) => olderKey({ epic: 'ignored', parts: [], space: sp(ids, picked), kehikko: 'k' })
    expect(now(['thesis'])).toBe(old('thesis', []))
    expect(now(['thesis', 'method'])).toBe(old('thesis', ['method']))
    expect(now(['thesis'], ['b', 'a'])).toBe(old('thesis', ['a', 'b']))
  })

  test('deeper spaces are told apart, though an older host folds them into their depth-2 ancestor', () => {
    const deep = (ids: string[], picked: string[] = []) => olderKey({ epic: null, parts: [], space: sp(ids, picked), kehikko: null })
    expect(deep(['t', 'r', 'figures'])).toBe('epic:t/space:t.r.figures')
    expect(deep(['t', 'r', 'tables'])).not.toBe(deep(['t', 'r', 'figures']))
    expect(deep(['t', 'r'], ['y', 'x'])).toBe('epic:t/space:t.r/picked:x,y')
  })

  test('every key it makes is one the server accepts, and nothing else is', () => {
    for (const key of [
      olderKey({ epic: 'browser-module', parts: ['p-1', 'p-2'], kehikko: 'k1' }),
      olderKey({ epic: null, parts: [], space: sp(['a', 'b', 'c'], ['d', 'e']), kehikko: 'k1' }),
    ])
      expect(isPlaceKey(key)).toBe(true)
    expect(isPlaceKey('__proto__')).toBe(false)
    expect(isPlaceKey('epic:x/../../etc')).toBe(false)
    expect(isPlaceKey('elsewhere:x')).toBe(false)
    expect(isPlaceKey(['epic:x'])).toBe(false)
  })

  test('reads back as the space it stands in', () => {
    expect(spaceOfKey('epic:t/parts:m/kehikko:k')).toEqual({ ids: ['t', 'm'], picked: [] })
    expect(spaceOfKey('epic:t/parts:a,b')).toEqual({ ids: ['t'], picked: ['a', 'b'] })
    expect(spaceOfKey('epic:t/space:t.r.f/picked:x')).toEqual({ ids: ['t', 'r', 'f'], picked: ['x'] })
    expect(spaceOfKey('project')).toEqual({ ids: [], picked: [] })
  })
})

describe('restoring and recording', () => {
  test('a place restores only what was shown there: never a broader place, another space or the project', () => {
    const key = olderKey({ epic: 'e', parts: ['a'], kehikko: 'k' })
    const places: Places = { 'epic:e': visit('https://epic.example/'), 'epic:e/kehikko:k': visit('https://e.example/'), project: visit('https://project.example/') }
    expect(restoreFrom(places, key)).toBeNull()
    expect(restoreFrom({ ...places, [key]: visit('https://a.example/') }, key)).toMatchObject({ url: 'https://a.example/', key })
  })

  test('an older key that reads like an instance key (epic:x) is never taken for another module’s', () => {
    expect(spaceOfKey('epic:auth')).toEqual({ ids: ['auth'], picked: [] })
    /* A space with no page of its own restores what an older release kept for it under `epic:auth`. */
    expect(restoreFrom({ 'epic:auth': visit('https://older.example/') }, 'auth:kehikot.browser')).toMatchObject({ url: 'https://older.example/', key: 'epic:auth' })
    /* Another module's instance key is not this space's older entry, and not one of this module's own. */
    expect(restoreFrom({ 'auth:kehikot.other': visit('https://other.example/') }, 'auth:kehikot.browser')).toBeNull()
  })

  test('recording keeps the address at that place and nowhere else', () => {
    const here = olderKey({ epic: 'e', parts: ['a'], kehikko: 'k' })
    const there = olderKey({ epic: 'e', parts: ['b'], kehikko: 'k' })
    const after = recordAt({}, here, visit('https://a.example/'))
    expect(Object.keys(after)).toEqual([here])
    expect(restoreFrom(after, there)).toBeNull()
  })

  test('recording is pure, and the record keeps only the newest when full', () => {
    const before: Places = { project: visit('https://old/') }
    recordAt(before, 'project', visit('https://new/'))
    expect(before.project?.url).toBe('https://old/')
    let places: Places = {}
    for (let i = 0; i < 10; i += 1) places = recordAt(places, `epic:e${i}`, visit(`https://${i}/`, `2026-10-19T10:00:0${i}.000Z`), 5)
    expect(Object.keys(places).sort()).toEqual(['epic:e5', 'epic:e6', 'epic:e7', 'epic:e8', 'epic:e9'])
  })

  test('a key named like an object’s own property is not found through the prototype', () => {
    expect(restoreFrom({}, 'constructor')).toBeNull()
  })
})

describe('what the empty space offers', () => {
  const at = (n: number) => `2026-10-19T10:00:0${n}.000Z`
  const places: Places = {
    'epic:t/kehikko:k': visit('https://parent.example/', at(1)),
    'epic:t/parts:method/kehikko:k': visit('https://sibling.example/', at(3)),
    'epic:t/space:t.results.figures': visit('https://child.example/', at(2)),
    'epic:t/parts:method/kehikko:other': visit('https://sibling.example/', at(4)),
    'epic:talk': visit('https://elsewhere.example/', at(5)),
    'epic:t/space:t.method.deep': visit('https://cousin.example/', at(6)),
  }
  test('pages from the spaces above, beside and below this one first, each address once, newest first', () => {
    const got = suggestionsFor(places, 'epic:t/parts:results/kehikko:k')
    expect(got.nearby.map((one) => one.url)).toEqual(['https://sibling.example/', 'https://child.example/', 'https://parent.example/'])
    expect(got.recent.map((one) => one.url)).toEqual(['https://cousin.example/', 'https://elsewhere.example/'])
  })

  test('a place on "All spaces" has nothing nearby, and the project’s recent pages', () => {
    const got = suggestionsFor(places, 'kehikko:k', 3)
    expect(got.nearby).toEqual([])
    expect(got.recent).toHaveLength(3)
  })
})

/* Protocol 2.133.0: a place is the space's instance, filed under the protocol's instance key, never the kehikko. */
describe('a place is its space’s instance', () => {
  test('instance keys are accepted and read back as their space', () => {
    expect(isPlaceKey(':kehikot.browser')).toBe(true)
    expect(isPlaceKey('thesis/method:kehikot.browser')).toBe(true)
    expect(spaceOfKey('thesis/method:kehikot.browser')).toEqual({ ids: ['thesis', 'method'], picked: [] })
    expect(spaceOfKey(':kehikot.browser')).toEqual({ ids: [], picked: [] })
  })

  test('a space with no entry of its own finds the most recent one an older release kept for it, on any kehikko; nothing moves', () => {
    const places: Places = {
      'epic:t/parts:m/kehikko:a': visit('https://older.example/', '2026-10-19T10:00:00.000Z'),
      'epic:t/parts:m/kehikko:b': visit('https://newer.example/', '2026-10-20T10:00:00.000Z'),
      'epic:t/kehikko:b': visit('https://epic.example/', '2026-10-21T10:00:00.000Z'),
    }
    const before = JSON.stringify(places)
    expect(restoreFrom(places, 't/m:kehikot.browser')).toMatchObject({ url: 'https://newer.example/', key: 'epic:t/parts:m/kehikko:b' })
    expect(restoreFrom(places, 't:kehikot.browser')).toMatchObject({ url: 'https://epic.example/' })
    expect(restoreFrom(places, 'other:kehikot.browser')).toBeNull()
    expect(JSON.stringify(places)).toBe(before)
  })

  test('the root space finds what the project kept, and the space’s own entry wins once it has one', () => {
    const places: Places = { 'kehikko:k': visit('https://project.example/'), project: visit('https://older.example/', '2026-10-18T10:00:00.000Z') }
    expect(restoreFrom(places, ':kehikot.browser')).toMatchObject({ url: 'https://project.example/' })
    const after = recordAt(places, 't/m:kehikot.browser', visit('https://own.example/', '2026-10-01T10:00:00.000Z'))
    expect(restoreFrom({ ...after, 'epic:t/parts:m/kehikko:k': visit('https://older.example/', '2026-10-30T10:00:00.000Z') }, 't/m:kehikot.browser')).toMatchObject({ url: 'https://own.example/' })
    /* Recording writes the space's key and keeps every older entry. */
    expect(Object.keys(after).sort()).toEqual(['kehikko:k', 'project', 't/m:kehikot.browser'])
  })
})

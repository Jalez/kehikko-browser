import { describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DISK_CACHE_BYTES, diskCacheDir, launchArgs, profileDir } from '../browser/engine.ts'

/**
 * What Chromium is started with, without starting it. A page load writes its cache on nearly every request,
 * and a work machine's antivirus scans every file written; the cache goes to the temporary directory, small,
 * and with no GPU shader cache, while the profile (cookies, logins) stays where it was.
 */

describe('the disk writes a page load makes', () => {
  const args = launchArgs(9222, { width: 1280, height: 800 }, '/scratch/cache')

  test('the HTTP cache is in its own folder, small, and the GPU shader cache is off', () => {
    expect(args).toContain('--disk-cache-dir=/scratch/cache')
    expect(args).toContain(`--disk-cache-size=${DISK_CACHE_BYTES}`)
    expect(DISK_CACHE_BYTES).toBeLessThanOrEqual(64 * 1024 * 1024)
    expect(args).toContain('--disable-gpu-shader-disk-cache')
  })

  test('the DevTools endpoint is still on 127.0.0.1 alone, at the port asked for', () => {
    expect(args).toContain('--remote-debugging-port=9222')
    expect(args).toContain('--remote-debugging-address=127.0.0.1')
    expect(args).toContain('--window-size=1280,800')
  })

  test('the cache is in the temporary directory and never the profile, which keeps the logins where they were', () => {
    expect(diskCacheDir({})).toBe(join(tmpdir(), 'kehikot-browser-cache'))
    expect(diskCacheDir({ KEHIKOT_BROWSER_CACHE: '/elsewhere' })).toBe('/elsewhere')
    const profile = profileDir({ HOME: '/Users/me' }, 'darwin')
    expect(profile).toBe('/Users/me/Library/Application Support/Kehikot/browser-profile')
    expect(diskCacheDir({}).startsWith(profile)).toBe(false)
  })
})

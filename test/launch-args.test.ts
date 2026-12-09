import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { DISK_CACHE_BYTES, diskCacheDir, launchArgs, profileDir } from '../browser/engine.ts'

/**
 * What Chromium is started with, without starting it. A page load writes its cache on nearly every request,
 * and a work machine's antivirus scans every file written; the cache goes to the user's cache directory,
 * small, and with no GPU shader cache, while the profile (cookies, logins) stays where it was.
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

  test('the cache is in the user’s cache directory and never the profile, which keeps the logins where they were', () => {
    expect(diskCacheDir({ HOME: '/Users/me' }, 'darwin')).toBe('/Users/me/Library/Caches/Kehikot/browser')
    expect(diskCacheDir({ HOME: '/home/me', XDG_CACHE_HOME: '/x/cache' }, 'linux')).toBe('/x/cache/kehikot/browser')
    expect(diskCacheDir({ HOME: '/home/me' }, 'linux')).toBe('/home/me/.cache/kehikot/browser')
    expect(diskCacheDir({ HOME: 'C:/Users/me', LOCALAPPDATA: 'C:/L' }, 'win32')).toBe(join('C:/L', 'Kehikot', 'Cache', 'browser'))
    expect(diskCacheDir({ KEHIKOT_BROWSER_CACHE: '/elsewhere' }, 'darwin')).toBe('/elsewhere')
    const profile = profileDir({ HOME: '/Users/me' }, 'darwin')
    expect(profile).toBe('/Users/me/Library/Application Support/Kehikot/browser-profile')
    expect(diskCacheDir({ HOME: '/Users/me' }, 'darwin').startsWith(profile)).toBe(false)
  })
})

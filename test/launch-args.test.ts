import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { chromePaths, findExecutable, PLAYWRIGHT_SWITCHES, PROFILE_IN_USE } from '../browser/chrome.ts'
import { DISK_CACHE_BYTES, diskCacheDir, launchArgs, profileDir } from '../browser/engine.ts'

/**
 * What Chromium is started with, without starting it. Its DevTools protocol is on a pipe and never a port, so
 * nothing on the machine can reach it but this process. A page load writes its cache on nearly every request,
 * and a work machine's antivirus scans every file written; the cache goes to the user's cache directory,
 * small, and with no GPU shader cache, while the profile (cookies, logins) stays where it was.
 */

const ask = { profile: '/scratch/profile', cacheDir: '/scratch/cache', size: { width: 1280, height: 800 }, headless: true }

describe('what Chromium is started with', () => {
  const args = launchArgs(ask)

  test('the DevTools protocol on a pipe, and never on a port or for another origin', () => {
    expect(args).toContain('--remote-debugging-pipe')
    for (const headed of [true, false]) {
      const each = launchArgs({ ...ask, headless: headed })
      expect(each.some((arg) => arg.startsWith('--remote-debugging-port'))).toBe(false)
      expect(each.some((arg) => arg.startsWith('--remote-debugging-address'))).toBe(false)
      expect(each.some((arg) => arg.startsWith('--remote-allow-origins'))).toBe(false)
    }
  })

  test('the sandbox stays on: this browser opens the open web', () => {
    expect(args).not.toContain('--no-sandbox')
  })

  test('the profile, the window, headless unless asked, and the first page', () => {
    expect(args).toContain('--user-data-dir=/scratch/profile')
    expect(args).toContain('--window-size=1280,800')
    expect(args).toContain('--headless=new')
    expect(launchArgs({ ...ask, headless: false })).not.toContain('--headless=new')
    expect(args.at(-1)).toBe('about:blank')
    /* Playwright's own defaults, as `launchPersistentContext` gave them. */
    for (const one of PLAYWRIGHT_SWITCHES) expect(args).toContain(one)
  })

  test('the HTTP cache is in its own folder, small, and the GPU shader cache is off', () => {
    expect(args).toContain('--disk-cache-dir=/scratch/cache')
    expect(args).toContain(`--disk-cache-size=${DISK_CACHE_BYTES}`)
    expect(DISK_CACHE_BYTES).toBeLessThanOrEqual(64 * 1024 * 1024)
    expect(args).toContain('--disable-gpu-shader-disk-cache')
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

describe('which Chromium', () => {
  test('Google Chrome at its standard place on each system', () => {
    expect(chromePaths({ HOME: '/Users/me' }, 'darwin')).toEqual([
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ])
    expect(chromePaths({}, 'linux')).toEqual(['/opt/google/chrome/chrome'])
    expect(chromePaths({ LOCALAPPDATA: 'C:/L', PROGRAMFILES: 'C:/P' }, 'win32')).toEqual([
      join('C:/L', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join('C:/P', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ])
  })

  test('Chrome first; else Playwright’s Chromium; else none', () => {
    expect(findExecutable({}, 'linux', (path) => path === '/opt/google/chrome/chrome')).toEqual({ path: '/opt/google/chrome/chrome', name: 'Google Chrome' })
    const fallback = findExecutable({}, 'linux', (path) => path !== '/opt/google/chrome/chrome')
    expect(fallback?.name).toBe('Playwright Chromium')
    expect(findExecutable({}, 'linux', () => false)).toBeNull()
  })

  test('a profile another browser holds is told apart from a failure', () => {
    expect(PROFILE_IN_USE.test('[123:456:ERROR:process_singleton_posix.cc] Failed to create SingletonLock')).toBe(true)
    expect(PROFILE_IN_USE.test('Opening in existing browser session.')).toBe(true)
    expect(PROFILE_IN_USE.test('Segmentation fault')).toBe(false)
  })
})

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'

import { chromium } from 'playwright-core'

import type { Size } from '../src/lib/input.ts'
import { CdpMux, framer } from './cdp-mux.ts'

/**
 * Starting Chrome ourselves, on a pipe: `--remote-debugging-pipe`, never `--remote-debugging-port`. The
 * DevTools protocol then travels over two file descriptors only this process holds (fd 3 into Chrome,
 * fd 4 out, each message JSON ending in a NUL), and Chrome listens on no port at all. Who else may speak
 * it is the proxy's to decide (`cdp-proxy.ts`).
 *
 * Playwright starts Chromium the same way when it launches one itself, but then keeps the pipe to itself;
 * this module needs it shared (its own Playwright, a test, Playwright MCP, the DevTools window), so it
 * spawns Chrome with Playwright's own default switches and connects Playwright through the proxy.
 */

type Env = Record<string, string | undefined>

/** The most Chromium's HTTP cache may hold: enough for a page's own scripts and images, not the web's. */
export const DISK_CACHE_BYTES = 32 * 1024 * 1024

/**
 * Features Playwright turns off in every Chromium it launches, with its reasons (playwright-core 1.64,
 * `chromiumSwitches.ts`, Apache-2.0). Kept as Playwright has them, so this browser behaves as the one
 * `launchPersistentContext` started before.
 */
const DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync', // microsoft/playwright#14047
  'DestroyProfileOnBrowserClose',
  'DialMediaRouteProvider', // microsoft/playwright#13854
  'GlobalMediaControls',
  'HttpsUpgrades', // microsoft/playwright#27605
  'LensOverlay',
  'MediaRouter', // microsoft/playwright#8162
  'PaintHolding', // microsoft/playwright#28023
  'ThirdPartyStoragePartitioning', // microsoft/playwright#32230
  'BlockOriginHeaderModificationOnRedirect', // microsoft/playwright#41690
  'AvoidCorsURLLoaderRestartOnRedirect', // microsoft/playwright#43242
  'Translate', // microsoft/playwright#16126
  'AutoDeElevate',
  'OptimizationHints', // no optimization hints downloaded on startup
  'NetworkTimeServiceQuerying', // no network time queries to Google on startup
  'AimEnabled', // no AI Mode eligibility requests to Google on startup
  'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion',
]

/** Playwright's default Chromium switches (playwright-core 1.64, `chromiumSwitches`), as it launches with them. */
export const PLAYWRIGHT_SWITCHES: readonly string[] = [
  '--disable-field-trial-config',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-back-forward-cache',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-component-extensions-with-background-pages',
  '--disable-component-update',
  '--no-default-browser-check',
  '--disable-default-apps',
  '--disable-dev-shm-usage',
  '--disable-edgeupdater',
  '--disable-extensions',
  `--disable-features=${DISABLED_FEATURES.join(',')}`,
  '--enable-features=CDPScreenshotNewSurface',
  '--allow-pre-commit-input',
  '--disable-hang-monitor',
  '--disable-ipc-flooding-protection',
  '--disable-popup-blocking',
  '--disable-prompt-on-repost',
  '--disable-renderer-backgrounding',
  '--disable-updater-scheduler',
  '--force-color-profile=srgb',
  '--metrics-recording-only',
  '--no-first-run',
  '--password-store=basic',
  '--use-mock-keychain',
  '--no-service-autorun',
  '--export-tagged-pdf',
  '--disable-search-engine-choice-screen',
  '--unsafely-disable-devtools-self-xss-warnings',
  '--edge-skip-compat-layer-relaunch',
  '--disable-infobars',
  '--disable-sync',
  '--enable-unsafe-swiftshader',
]

/** What headless adds, as Playwright adds it. */
const HEADLESS = ['--headless=new', '--hide-scrollbars', '--mute-audio', '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4']

export interface LaunchAsk {
  profile: string
  cacheDir: string
  size: Size
  headless: boolean
}

/**
 * What Chromium is started with: Playwright's switches, the profile, the pipe and never a port, and the disk
 * writes a page load makes kept small and out of the profile (`diskCacheDir`). The sandbox stays on: there is
 * no `--no-sandbox`, as this browser opens the open web. Pure.
 */
export function launchArgs({ profile, cacheDir, size, headless }: LaunchAsk): string[] {
  return [
    ...PLAYWRIGHT_SWITCHES,
    ...(headless ? HEADLESS : []),
    `--user-data-dir=${profile}`,
    '--remote-debugging-pipe',
    `--window-size=${size.width},${size.height}`,
    `--disk-cache-dir=${cacheDir}`,
    `--disk-cache-size=${DISK_CACHE_BYTES}`,
    '--disable-gpu-shader-disk-cache',
    'about:blank',
  ]
}

/** Where Google Chrome is installed, on each system, at its standard places. Pure. */
export function chromePaths(env: Env = process.env, platform: string = process.platform): string[] {
  if (platform === 'darwin') {
    const app = join('Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome')
    return [join('/Applications', app), join(env.HOME || homedir(), 'Applications', app)]
  }
  if (platform === 'win32') {
    return [env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)']]
      .filter((dir): dir is string => Boolean(dir))
      .map((dir) => join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  }
  return ['/opt/google/chrome/chrome']
}

export interface Executable {
  path: string
  /** What the log and a failure call it. */
  name: 'Google Chrome' | 'Playwright Chromium'
}

/** The person's Google Chrome, else Playwright's own Chromium, else null. */
export function findExecutable(env: Env = process.env, platform: string = process.platform, exists: (path: string) => boolean = existsSync): Executable | null {
  for (const path of chromePaths(env, platform)) if (exists(path)) return { path, name: 'Google Chrome' }
  try {
    const path = chromium.executablePath()
    if (path && exists(path)) return { path, name: 'Playwright Chromium' }
  } catch {
    /* No Playwright browser for this system. */
  }
  return null
}

/** Chrome said it could not take the profile: another browser has it. */
export const PROFILE_IN_USE = /ProcessSingleton|SingletonLock|profile.*in use|already in use|existing browser session/i

export interface Spawned {
  child: ChildProcess
  mux: CdpMux
  /** The last of what Chrome wrote to stderr, for a failure's sentence. */
  said(): string
  /** Resolves once the process has exited. */
  exited: Promise<void>
}

/** Start Chrome on its pipe and serve the pipe through a mux. Nothing is sent until someone asks. */
export function spawnChrome(executable: Executable, args: string[]): Spawned {
  const child = spawn(executable.path, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], env: process.env })
  const toChrome = child.stdio[3] as Writable
  const fromChrome = child.stdio[4] as Readable
  let tail = ''
  const keep = (chunk: Buffer) => {
    tail = (tail + chunk.toString('utf8')).slice(-4000)
  }
  child.stderr?.on('data', keep)
  child.stdout?.on('data', () => {})
  /* A pipe that breaks under a write is Chrome going: `exit` says so; never an uncaught error. */
  toChrome.on('error', () => {})
  fromChrome.on('error', () => {})
  const mux = new CdpMux({
    send: (message) => {
      if (!toChrome.destroyed) toChrome.write(`${message}\0`)
    },
  })
  fromChrome.on('data', framer((message) => mux.fromPipe(message)))
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
    child.once('error', (error) => {
      keep(Buffer.from(String(error)))
      resolve()
    })
  })
  void exited.then(() => mux.pipeClosed())
  return { child, mux, said: () => tail, exited }
}

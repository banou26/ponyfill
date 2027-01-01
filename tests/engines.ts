import type { Browser, BrowserType, LaunchOptions } from 'playwright-core'

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chromium, firefox, webkit } from 'playwright-core'

const which = (bin: string) => {
  try {
    return execFileSync('which', [bin], { encoding: 'utf8' }).trim()
  } catch {
    return undefined
  }
}

/** Starts the browser at `path`, else the one that `npx playwright-core install` fetched, with a suite's own `args` and options too. */
const launcher = (type: BrowserType, path?: string, options?: LaunchOptions) => existsSync(path ?? type.executablePath())
  ? (args: string[] = [], own?: LaunchOptions) => type.launch({ ...options, ...own, args: [...options?.args ?? [], ...args], ...path && { executablePath: path } })
  : undefined

/**
 * Each engine a suite can drive, headless and muted, with no launcher where this machine has no such browser. WebKit on a Mac only: on Linux
 * Playwright's plays little through MediaSource, and is not what Safari is.
 */
export const engines: [string, ((args?: string[], own?: LaunchOptions) => Promise<Browser>) | undefined][] = [
  ['Chromium', launcher(chromium, process.env.CHROME_PATH ?? which('google-chrome-stable'), {
    // WebGPU in software, since GitHub's machines have no graphics card
    args: ['--mute-audio', '--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader'],
  })],
  ['Firefox', launcher(firefox, process.env.FIREFOX_PATH, { firefoxUserPrefs: { 'media.volume_scale': '0.0' } })],
  ['WebKit', process.platform === 'darwin' ? launcher(webkit) : undefined],
]

// the check on GitHub names the ones it wants, since a suite that leaves one out is green
const missing = (process.env.ENGINES?.split(' ') ?? []).filter(name => !engines.some(([engine, launch]) => launch && engine.toLowerCase() === name))
if (missing.length) throw new Error(`this machine lacks ${missing.join(' and ')}`)

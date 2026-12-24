import type { Browser, Page } from 'playwright-core'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { transformWithOxc } from 'vite-plus'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test'

import { open } from '../src/window'
import { engines } from './engines'

// what Chrome 133 on Android 16 says of itself, as a phone and with "Desktop site" on (2026-12-23)
const PHONE = { userAgentData: { platform: 'Android' }, platform: 'Linux armv81' }
const DESKTOP_SITE = { userAgentData: { platform: 'Linux' }, platform: 'Linux armv81' }
const POPUP = 'popup,width=440,height=640'

const on = (navigator: object, answer: object | null = { location: { href: 'about:blank' } }) => {
  const native = vi.fn((..._args: unknown[]) => answer as Window | null)
  vi.stubGlobal('navigator', navigator)
  vi.stubGlobal('document', { baseURI: 'https://app.test/dir/page' })
  vi.stubGlobal('window', { open: native })
  return { native, opened: answer as { location: { href: string } } | null }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('open', () => {
  // the fix: Chrome closes a window it opens straight at an installed website's address
  it.each([['a phone', PHONE], ['a phone showing its desktop site', DESKTOP_SITE]])('on %s opens a blank window, then sends it to its address', (_, navigator) => {
    const { native, opened } = on(navigator)
    expect(open('https://site.test/connect?a=1', 'named', POPUP)).toBe(opened)
    expect(native.mock.calls).toEqual([['', 'named', POPUP]])
    expect(opened!.location.href).toBe('https://site.test/connect?a=1')
  })

  it('reads an address against the page, as the platform does', () => {
    const { opened } = on(PHONE)
    open('../other?b')
    expect(opened!.location.href).toBe('https://app.test/other?b')
    open(new URL('https://site.test/'))
    expect(opened!.location.href).toBe('https://site.test/')
  })

  it('answers null for a window the browser blocked', () => {
    on(PHONE, null)
    expect(open('https://site.test/')).toBeNull()
  })

  it('opens nothing for an address that does not parse', () => {
    const { native } = on(PHONE)
    expect(() => open('https://')).toThrow(TypeError)
    expect(native).not.toHaveBeenCalled()
  })

  it.each([
    ['a phone, for a window without an opener', PHONE, ['https://site.test/', '_blank', 'noopener']],
    ['a phone, for a window without a referrer', PHONE, ['https://site.test/', '_blank', 'popup, NoReferrer']],
    ['a phone, for a blank window', PHONE, ['', '_blank', POPUP]],
    ['a phone, with nothing given', PHONE, [undefined, undefined, undefined]],
    ['a Linux computer', { userAgentData: { platform: 'Linux' }, platform: 'Linux x86_64' }, ['https://site.test/', '_blank', POPUP]],
    ['a Mac', { userAgentData: { platform: 'macOS' }, platform: 'MacIntel' }, ['https://site.test/', '_blank', POPUP]],
    ['Firefox on a phone', { platform: 'Linux aarch64' }, ['https://site.test/', '_blank', POPUP]],
    ['an iPhone', { platform: 'iPhone' }, ['https://site.test/', '_blank', POPUP]],
  ] as [string, object, [string, string, string]][])('is the platform\'s own call on %s', (_, navigator, args) => {
    const { native, opened } = on(navigator)
    expect(open(...args)).toBe(opened)
    expect(native.mock.calls).toEqual([args])
    expect(opened!.location.href).toBe('about:blank')
  })
})

const APP = 'https://app.test'
const SITE = 'https://site.test'
const SAID = `<!doctype html><script>opener?.postMessage({ at: location.href, from: document.referrer, steps: history.length }, '*')</script>`

// no other engine takes this way
for (const [engine, launch] of engines.filter(([engine]) => engine === 'Chromium')) {
  describe.skipIf(!launch)(`open in ${engine}`, () => {
    let browser: Browser
    let page: Page

    beforeAll(async () => {
      const { code } = await transformWithOxc(readFileSync(join(import.meta.dirname, '..', 'src', 'window.ts'), 'utf8'), 'window.ts')
      browser = await launch!()
      const context = await browser.newContext()
      // the names of a phone, which make the function take its own way
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'userAgentData', { value: { platform: 'Android' }, configurable: true })
        Object.defineProperty(navigator, 'platform', { value: 'Linux armv81', configurable: true })
      })
      await context.route('**/*', route => {
        const { origin, pathname } = new URL(route.request().url())
        if (origin === SITE) return route.fulfill({ contentType: 'text/html', body: SAID })
        if (origin !== APP) return route.abort()
        if (pathname === '/window.js') return route.fulfill({ contentType: 'text/javascript', body: code })
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><button>go</button><script type="module">import { open } from "/window.js"; window.ways = { open, native: (...a) => window.open(...a) }</script>' })
      })
      page = await context.newPage()
      await page.goto(`${APP}/dir/page`)
      await page.waitForFunction(() => 'ways' in window)
    }, 60_000)

    afterAll(async () => { await browser?.close() })

    /** What the opened page tells its opener, for a window opened by a real press. */
    const said = async (way: string, address: string, name = '_blank') => {
      await page.evaluate(([way, address, name, features]) => {
        const rig = window as unknown as { ways: Record<string, typeof window.open>, w: Window | null, heard: Promise<unknown> }
        document.querySelector('button')!.onclick = () => {
          rig.heard = new Promise(resolve => { window.onmessage = event => resolve({ ...event.data, ofIt: event.source === rig.w, closed: rig.w?.closed }) })
          rig.w = rig.ways[way!]!(address, name, features)
        }
      }, [way, address, name, POPUP])
      await page.click('button')
      return page.evaluate(() => (window as unknown as { heard: Promise<unknown> }).heard)
    }

    it('gives the window the platform would: its address, its opener, its referrer, one step of history', async () => {
      const expected = { at: `${SITE}/connect?a=1`, from: `${APP}/`, steps: 1, ofIt: true, closed: false }
      expect(await said('native', `${SITE}/connect?a=1`)).toEqual(expected)
      expect(await said('open', `${SITE}/connect?a=1`)).toEqual(expected)
    }, 60_000)

    // the address is set in the task that opens the window, so nothing of the opener's can come between
    it.each(['native', 'open'])('a window whose opener goes in the same press still gets to its address: %s', async way => {
      await page.evaluate(() => { const frame = document.createElement('iframe'); frame.src = '/frame'; document.body.append(frame) })
      const frame = page.frameLocator('iframe')
      await frame.locator('button').evaluate(async (button, [way, address, features]) => {
        while (!('ways' in window)) await new Promise(resolve => setTimeout(resolve, 10))
        const { ways } = window as unknown as { ways: Record<string, typeof window.open> }
        ;(button as HTMLElement).onclick = () => { ways[way!]!(address, '_blank', features); frameElement!.remove() }
      }, [way, `${SITE}/orphan`, POPUP])
      const [opened] = await Promise.all([page.context().waitForEvent('page'), frame.locator('button').click({ noWaitAfter: true })])
      await opened.waitForURL(`${SITE}/orphan`, { timeout: 10_000 })
    }, 60_000)

    it('uses a window of that name again, as the platform does', async () => {
      const windows = () => page.context().pages().length
      await said('open', `${SITE}/first`, 'named')
      const before = windows()
      expect(await said('open', `${SITE}/second`, 'named')).toMatchObject({ at: `${SITE}/second`, ofIt: true, closed: false })
      expect(windows()).toBe(before)
    }, 60_000)
  })
}

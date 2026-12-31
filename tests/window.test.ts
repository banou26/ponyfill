import type { Browser, Page } from 'playwright-core'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { transformWithOxc } from 'vite-plus'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test'

import { open } from '../src/window'
import { engines } from './engines'

// what Chrome on Android says of itself, as a phone and with "Desktop site" on (Chrome 133 on Android 16, 2026-12-23)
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
    ['a phone, for the page itself', PHONE, ['https://site.test/', '_self', undefined]],
    ['a phone, for the page around it', PHONE, ['https://site.test/', '_TOP', undefined]],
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
const SAID = `<!doctype html><script>opener?.postMessage({ at: location.href, from: document.referrer, steps: history.length, name: window.name }, '*')</script>`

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
      await context.addInitScript(({ userAgentData, platform }) => {
        Object.defineProperty(navigator, 'userAgentData', { value: userAgentData, configurable: true })
        Object.defineProperty(navigator, 'platform', { value: platform, configurable: true })
      }, DESKTOP_SITE)
      await context.route('**/*', route => {
        const { origin, pathname } = new URL(route.request().url())
        if (origin.endsWith('://site.test')) return route.fulfill({ contentType: 'text/html', body: SAID })
        if (origin !== APP) return route.abort()
        // a frame without an origin of its own reads a module only with leave
        if (pathname === '/window.js') return route.fulfill({ contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: code })
        if (pathname === '/busy') return route.fulfill({ contentType: 'text/html', body: `${SAID}<script>addEventListener('submit', event => event.preventDefault())</script>` })
        const policy = pathname === '/strict' ? 'content-security-policy' : pathname === '/watched' ? 'content-security-policy-report-only' : undefined
        return route.fulfill({ contentType: 'text/html', headers: policy && { [policy]: "form-action 'none'" }, body: '<!doctype html><button>go</button><script type="module">import { open } from "/window.js"; window.ways = { open, native: (...a) => window.open(...a) }</script>' })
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

    it('gives the window the platform would, but for the referrer: its address, its opener, one step of history, no name', async () => {
      const address = `${SITE}/connect?a=1&requestSubmit=b+c%26&a=%C3%A9#there`
      const expected = { at: address, from: `${APP}/`, steps: 1, name: '', ofIt: true, closed: false }
      expect(await said('native', address)).toEqual(expected)
      expect(await said('open', address)).toEqual({ ...expected, from: '' })
    }, 60_000)

    it('reads an address against the page, as the platform does', async () => {
      const [opened] = await Promise.all([page.context().waitForEvent('page'), page.evaluate(() => { (window as unknown as { ways: Record<string, typeof window.open> }).ways.open!('../other?b=1') })])
      await opened.waitForURL(`${APP}/other?b=1`)
    }, 60_000)

    const visit = async (path: string) => {
      await page.goto(`${APP}/${path}`)
      await page.waitForFunction(() => 'ways' in window)
    }

    /** What Chrome calls the last step of the newest window. On Android it never hands a `form_submit` to an installed app. */
    const step = async () => {
      const opened = page.context().pages().at(-1)!
      await opened.waitForLoadState()
      const { entries, currentIndex } = await (await page.context().newCDPSession(opened)).send('Page.getNavigationHistory')
      return entries[currentIndex]!.transitionType
    }

    it('sends the window there by a form, which stays in the browser', async () => {
      await said('native', `${SITE}/connect?a=1`)
      expect(await step()).toBe('link')
      await said('open', `${SITE}/connect?a=1`)
      expect(await step()).toBe('form_submit')
    }, 60_000)

    it('sends it to an address that is not https by none', async () => {
      await said('open', `${SITE.replace('https', 'http')}/connect?a=1`)
      expect(await step()).toBe('link')
    }, 60_000)

    it("gets there also where the page's own policy refuses forms", async () => {
      await visit('strict')
      expect(await said('open', `${SITE}/connect?a=1`)).toMatchObject({ at: `${SITE}/connect?a=1`, ofIt: true, closed: false })
      expect(await step()).toBe('link')
      await visit('dir/page')
    }, 60_000)

    it('sends it once, by the form, where a policy only reports them', async () => {
      await visit('watched')
      await said('open', `${SITE}/connect?a=1`)
      await page.waitForTimeout(500)
      expect(await step()).toBe('form_submit')
      await visit('dir/page')
    }, 60_000)

    /** A press in a frame of this page, which opens a window at `address`. */
    const pressInFrame = async (address: string, { way = 'open', sandbox, thenGone = false }: { way?: string, sandbox?: string, thenGone?: boolean } = {}) => {
      await page.evaluate(sandbox => {
        const frame = document.createElement('iframe')
        if (sandbox) frame.setAttribute('sandbox', sandbox)
        frame.src = '/frame'
        document.body.append(frame)
      }, sandbox)
      const button = page.frameLocator('iframe').last().locator('button')
      await button.evaluate(async (button, { way, address, features, thenGone }) => {
        while (!('ways' in window)) await new Promise(resolve => setTimeout(resolve, 10))
        const { ways } = window as unknown as { ways: Record<string, typeof window.open> }
        ;(button as HTMLElement).onclick = () => { ways[way]!(address, '_blank', features); if (thenGone) frameElement!.remove() }
      }, { way, address, features: POPUP, thenGone })
      // by script: on a busy machine the mouse misses a frame that has a process of its own. And later, since a frame that goes takes the answer along
      const [opened] = await Promise.all([page.context().waitForEvent('page'), button.evaluate(button => { setTimeout(() => (button as HTMLElement).click()) })])
      await opened.waitForURL(address, { timeout: 10_000 })
    }

    // the address is set in the task that opens the window, so nothing of the opener's can come between
    it.each(['native', 'open'])('a window whose opener goes in the same press still gets to its address: %s', async way => {
      await pressInFrame(`${SITE}/orphan?a=1`, { way, thenGone: true })
    }, 60_000)

    it.each([
      ['may send no form', 'allow-scripts allow-same-origin allow-popups', 'link'],
      ['may send none itself, but its windows may', 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox', 'form_submit'],
      ['has no origin, nor do its windows', 'allow-scripts allow-popups allow-forms', 'link'],
    ])('a window gets to its address from a frame that %s', async (_, sandbox, expected) => {
      await pressInFrame(`${SITE}/framed?a=1`, { sandbox })
      expect(await step()).toBe(expected)
    }, 60_000)

    it('uses a window of that name again, as the platform does', async () => {
      const windows = () => page.context().pages().length
      await said('open', `${SITE}/first?a=1`, 'named')
      const before = windows()
      expect(await said('open', `${SITE}/second?a=1`, 'named')).toMatchObject({ at: `${SITE}/second?a=1`, ofIt: true, closed: false })
      expect(windows()).toBe(before)
      // one of the opener's own pages, which keeps every form of its window to itself
      await said('open', `${APP}/busy`, 'named')
      expect(await said('open', `${SITE}/third?a=1`, 'named')).toMatchObject({ at: `${SITE}/third?a=1`, ofIt: true, closed: false })
      expect(windows()).toBe(before)
    }, 60_000)
  })
}

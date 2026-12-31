import type { Browser, Page } from 'playwright-core'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { getActiveElement } from '../src/focus'
import { built } from './built'
import { engines } from './engines'

// A regular Firefox does it to pages in processes of their own. Playwright's keeps all pages in one
describe('getActiveElement where Firefox has forgotten the frame', () => {
  const body = { localName: 'body', isConnected: true }
  const frame = (id: string) => ({ localName: 'iframe', isConnected: true, id })
  let win: EventTarget
  let page: { defaultView: object, body: object, activeElement: object, hasFocus: () => boolean }
  let inFront: boolean

  const active = () => getActiveElement(page as unknown as Document)
  /** What the browser names from now on, with the event of the page's own window, if it hears one. */
  const names = (element: object, event?: 'focus' | 'blur') => {
    page.activeElement = element
    if (event) win.dispatchEvent(new Event(event))
    vi.advanceTimersByTime(100)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:161.0) Gecko/20100101 Firefox/161.0' })
    inFront = true
    win = Object.assign(new EventTarget(), { setTimeout, clearTimeout })
    page = { defaultView: win, body, activeElement: body, hasFocus: () => inFront }
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('names it, and the next one, until the page has the keyboard itself', () => {
    const [app, panel] = [frame('app'), frame('panel')]
    expect(active()).toBe(body)
    names(app, 'blur')
    names(body)
    expect(active()).toBe(app)
    names(panel)
    expect(active()).toBe(panel)
    names(body)
    expect(active()).toBe(panel)
    names(body, 'focus')
    expect(active()).toBe(body)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('names it in a page inside another one, which hears nothing as somebody goes from there straight into the frame', () => {
    const app = frame('app')
    inFront = false
    active()
    inFront = true
    names(app)
    names(body)
    expect(active()).toBe(app)
  })

  it('names none that is gone, nor any while another window is in front', () => {
    const app = frame('app')
    active()
    names(app, 'blur')
    names(body)
    inFront = false
    expect(active()).toBe(body)
    inFront = true
    expect(active()).toBe(app)
    app.isConnected = false
    expect(active()).toBe(body)
  })
})

const field = '<input id=field style="position: fixed; left: 0; top: 0; width: 200px; height: 20px">'
const PAGES: Record<string, string> = {
  '/': `${field}<iframe id=app src="https://app.test/app" style="position: fixed; left: 0; top: 40px; width: 900px; height: 200px"></iframe>
    <iframe id=panel src="https://panel.test/app" style="position: fixed; left: 0; top: 300px; width: 900px; height: 200px"></iframe>
    <script type=module>import { getActiveElement } from '/focus.js'; window.active = () => getActiveElement(document).id; active()</script>`,
  '/app': `${field}<iframe src="https://one.test/site" style="position: fixed; left: 0; top: 40px; width: 300px; height: 100px"></iframe>
    <iframe src="https://two.test/site" style="position: fixed; left: 400px; top: 40px; width: 300px; height: 100px"></iframe>`,
  '/site': field,
}
/** Where to press, and what of the page has the keyboard after that. */
const WAY: [number, number, string][] = [
  [100, 10, 'field'],
  [100, 90, 'app'], [500, 90, 'app'], [100, 90, 'app'], [100, 50, 'app'],
  [100, 350, 'panel'], [500, 350, 'panel'],
  [500, 90, 'app'], [100, 10, 'field'], [500, 350, 'panel'],
]

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`getActiveElement in ${engine}`, () => {
    let browser: Browser
    let page: Page
    beforeAll(async () => { browser = await launch!() }, 60_000)
    afterAll(() => browser?.close())

    it('names the frame that somebody pressed into, at any depth of it', async () => {
      const modules = await built
      page = await browser.newPage()
      await page.route('**/*', route => {
        const { pathname } = new URL(route.request().url())
        const code = modules.get(pathname)
        return route.fulfill(code === undefined ? { contentType: 'text/html', body: `<!doctype html>${PAGES[pathname]}` } : { contentType: 'text/javascript', body: code })
      })
      await page.goto('https://page.test/')
      await page.waitForFunction('window.active')
      const named: unknown[] = []
      for (const [left, top] of WAY) {
        await page.mouse.click(left, top)
        await page.waitForTimeout(150)
        named.push(await page.evaluate('active()'))
      }
      expect(named).toEqual(WAY.map(([, , name]) => name))
    }, 60_000)
  })
}

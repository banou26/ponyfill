import type { Browser, Page } from 'playwright-core'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test'

import { passFocus } from '../src/focus'
import { built } from './built'
import { engines } from './engines'

// A regular Firefox does it to pages in processes of their own. Playwright's keeps all pages in one
it.each([[[0]], [[0, 45]]])('waits for the second message of Firefox, which takes the focus out of the frame again and sends no event (given at %j ms)', times => {
  vi.useFakeTimers()
  try {
    let focused = 'app'
    const win = Object.assign(new EventTarget(), { document: { hasFocus: () => focused !== 'app' } })
    const frame = Object.assign(new EventTarget(), {
      blur: () => { focused = 'page' },
      focus: () => { focused = 'frame'; win.dispatchEvent(new Event('blur')) },
    })
    passFocus(win as unknown as Window, frame as unknown as HTMLIFrameElement)
    vi.runAllTimers()
    expect(focused).toBe('app')
    for (const ms of times) {
      setTimeout(() => { focused = 'page'; win.dispatchEvent(new Event('focus')) }, ms)
      setTimeout(() => { focused = 'page' }, ms + 10)
    }
    vi.runAllTimers()
    expect(focused).toBe('frame')
  } finally { vi.useRealTimers() }
})

/** Tells the top page of each key it hears, and of the focus as its window gets and loses it. */
const telling = (name: string) => `<script>
  for (const type of ['keydown', 'focus', 'blur']) addEventListener(type, () => top.postMessage('${name} ' + type, '*'))
</script>`

// The app is a frame itself, since what the top page gives a frame does not reach that one in Playwright's Firefox.
// The page between is of the app's own origin, where the frame goes on counting as focused once the app has taken it back
const PAGES: Record<string, string> = {
  '/': '<script>said = []; addEventListener("message", ({ data }) => said.push(data))</script><iframe src="https://app.test/app"></iframe>',
  '/app': `${telling('app')}<button id=own>Own</button><iframe id=view></iframe><script>addEventListener('message', ({ data }) => eval(data))</script>`,
  '/between': `${telling('between')}<iframe id=widget></iframe><script type=module>
    import { passFocus } from '/focus.js'
    window.pass = () => { window.end = passFocus(window, widget) }
    if (location.hash !== '#native') pass()
    widget.src = 'https://widget.test/widget'
  </script>`,
  '/widget': `${telling('widget')}<script>top.postMessage('ready', '*')</script>`,
}

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`passFocus in ${engine}`, { timeout: 60_000 }, () => {
    let browser: Browser
    let page: Page
    beforeAll(async () => { browser = await launch!() }, 60_000)
    afterEach(() => page?.close())
    afterAll(() => browser?.close())

    // by the page's own clock, since GitHub's Mac runs the timers of a page up to 1 s late (2027-01-01)
    const settled = () => page.evaluate(() => new Promise<void>(resolve => { setTimeout(resolve, 250) }))
    const has = (what: string) => page.waitForFunction(what, undefined, { timeout: 5_000 })
    /** Runs it in the app. By a message, since WebKit takes a script of Playwright's in a frame for a press there. */
    const tell = (code: string) => page.evaluate(data => frames[0]!.postMessage(data, '*'), code)

    /** Opens the app under `top`, presses its button, and lets `load` bring the page between. */
    const open = async ({ top = 'https://app.test/', load = 'view.src = "/between"' } = {}) => {
      const modules = await built
      page = await browser.newPage()
      await page.route('**/*', async route => {
        const { pathname } = new URL(route.request().url())
        const code = modules.get(pathname)
        // time for a focus to come before the frame has its page
        if (pathname === '/widget') await new Promise(resolve => setTimeout(resolve, 200))
        return route.fulfill(code === undefined ? { contentType: 'text/html', body: `<!doctype html>${PAGES[pathname]}` } : { contentType: 'text/javascript', body: code })
      })
      await page.goto(top)
      // Playwright tells only the top page that its window is in front, and Chrome runs a frame of another website in a process of its own
      const front = async () => {
        if (engine === 'Chromium') for (const frame of page.frames()) {
          const session = await page.context().newCDPSession(frame).catch(() => undefined)
          await session?.send('Emulation.setFocusEmulationEnabled', { enabled: true })
        }
      }
      await front()
      await page.frameLocator('iframe').locator('#own').click()
      await tell(load)
      await has('said.includes("ready")')
      await front()
      await settled()
    }

    /** What the pages said since the last time. */
    const said = async () => await page.evaluate('said.splice(0)') as string[]

    /** Which page hears the next key. */
    const whoHears = async () => {
      await said()
      await page.keyboard.press('k')
      await has('said.some(each => each.endsWith("keydown"))')
      return (await said()).filter(each => each.endsWith('keydown')).join().replaceAll(' keydown', '')
    }

    it.each([['the frame', 'view.focus()'], ['its window', 'view.contentWindow.focus()']])('a focus given to %s goes on, each time', async (_, give) => {
      await open()
      for (const ms of [0, 300]) {
        await tell('own.focus()')
        await page.waitForTimeout(ms)
        await tell(give)
        await settled()
        expect(await whoHears()).toBe('widget')
      }
    })

    it.each([5, 80])('one given twice in a row, %i ms apart, ends in the frame', async ms => {
      await open()
      await tell(`view.focus(); setTimeout(() => view.contentWindow.focus(), ${ms})`)
      await page.waitForTimeout(ms)
      await settled()
      expect(await whoHears()).toBe('widget')
    })

    it('stays with an app that takes it back at once', async () => {
      await open()
      await tell('view.focus(); setTimeout(() => own.focus(), 5)')
      await settled()
      expect(await whoHears()).toBe('app')
    })

    it.each([['this page', 0], ['the page of its frame', 100]])('goes on also where it came before %s', async (_, ms) => {
      await open({ load: `view.src = "/between"; setTimeout(() => view.focus(), ${ms})` })
      expect(await whoHears()).toBe('widget')
    })

    it('goes on also where the page had it before the call', async () => {
      await open({ load: 'view.src = "/between#native"' })
      await tell('view.focus()')
      await settled()
      await tell('view.contentWindow.pass()')
      await settled()
      expect(await whoHears()).toBe('widget')
    })

    it('stays where it is as the page comes and does not have it', async () => {
      await open()
      expect(await whoHears()).toBe('app')
    })

    it('is not taken out of the frame, by a wait that began before or by a call that comes late', async () => {
      await open()
      await said()
      await tell('view.focus(); setTimeout(() => view.contentDocument.querySelector("iframe").focus(), 5)')
      await settled()
      await tell('view.contentWindow.pass()')
      await settled()
      expect(await said()).not.toContain('widget blur')
      expect(await whoHears()).toBe('widget')
    })

    // WebKit refuses it to a page below another website until something was pressed there, unless a press around that page
    // is less than a second ago
    it('below another website the first key brings it on, where it did not go by itself', async () => {
      await open({ top: 'https://site.test/' })
      await tell('setTimeout(() => view.focus(), 1100)')
      await page.waitForTimeout(1100)
      await settled()
      expect(await whoHears()).toBe(engine === 'WebKit' ? 'between' : 'widget')
      await settled()
      expect(await whoHears()).toBe('widget')
    })

    it('stays in the page once that is over, also one on its way', async () => {
      await open()
      await tell('view.focus(); setTimeout(() => view.contentWindow.end(), 5)')
      await settled()
      expect(await whoHears()).toBe('between')
      await settled()
      await tell('own.focus()')
      await tell('view.focus()')
      await settled()
      expect(await whoHears()).toBe('between')
    })

    // once this fails, there is nothing left to pass on
    it('the control: what the platform does', async () => {
      await open({ load: 'view.src = "/between#native"' })
      await tell('view.focus()')
      await settled()
      expect(await whoHears()).toBe('between')
    })
  })
}

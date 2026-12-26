import type { Browser, Page } from 'playwright-core'

import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'

import { built } from './built'
import { engines } from './engines'

/** What somebody presses at `press`. `want` has the focus after that, in every engine. */
const CONTROLS: [string, string][] = [
  ['a button', '<button id=want><i id=press>Press</i></button>'],
  ['a button made with an input', '<input id=want type=button value=Press>'],
  ['a checkbox', '<input id=want type=checkbox>'],
  ['a radio button', '<input id=want type=radio>'],
  ['a slider', '<input id=want type=range>'],
  ['a link', '<a id=want href="#there">Press</a>'],
  ['the words for a checkbox', '<label><b id=press>Press</b><input id=want type=checkbox></label>'],
  ['a button that Tab passes over', '<button id=want tabindex=-1>Press</button>'],
  ['a field', '<input id=want>'],
  ['a button in a text that somebody writes', '<div contenteditable><p>text</p><div contenteditable=false><button id=want><i id=press>Press</i></button></div></div>'],
]

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`a press in ${engine}`, () => {
    let browser: Browser
    let page: Page
    let body = ''
    beforeAll(async () => {
      const modules = await built
      browser = await launch!()
      page = await browser.newPage()
      await page.route('**/*', route => {
        const code = modules.get(new URL(route.request().url()).pathname)
        return route.fulfill(code === undefined ? { contentType: 'text/html', body } : { contentType: 'text/javascript', body: code })
      })
    }, 60_000)
    afterAll(() => browser?.close())

    /** What has the focus after a press, in the page or in a shadow root of it, and whether a ring shows. */
    const focused = async (html: string, by: 'platform' | 'ponyfill' = 'ponyfill', isShadow = false) => {
      const around = `<div id=around tabindex=0>${html}</div>`
      body = `<!doctype html><input id=first>${isShadow ? `<section><template shadowrootmode=open>${around}</template></section>` : around}<input id=last>
        ${by === 'ponyfill' ? `<script type=module>import { onmousedown } from '/focus.js'; document.body.addEventListener('mousedown', onmousedown)</script>` : ''}`
      await page.goto('https://rig.test/')
      await page.locator('#press, #around > :not(:has(#press))').click({ force: true })
      return page.evaluate(() => {
        const { activeElement } = document.querySelector('section')?.shadowRoot ?? document
        return `${activeElement!.id}${activeElement!.matches(':focus-visible:not(#want:not([type]))') ? ' with a ring' : ''}`
      })
    }

    it.each(CONTROLS)('on %s gives it the focus, and no ring', async (_, html) => {
      expect(await focused(html)).toBe('want')
    })

    it('in a shadow root does so too', async () => {
      expect(await focused('<button id=want>Press</button>', 'ponyfill', true)).toBe('want')
    })

    it('leaves the focus where a handler keeps it, and what is disabled alone', async () => {
      expect(await focused('<button id=no onmousedown="event.preventDefault()">Press</button>')).toBe('')
      expect(await focused('<button id=no disabled><i id=press>Press</i></button>')).toBe('around')
    })

    it.each([['a button', ''], ['a button with a tabindex of its own', 'tabindex=0']])('changes nothing for Tab after a press on %s', async (_, own) => {
      const reached = async (by: 'platform' | 'ponyfill') => {
        await focused(`<button id=want ${own}>Press</button>`, by)
        await page.locator('#around').evaluate(around => around.removeAttribute('tabindex'))
        await page.locator('#first').focus()
        await page.keyboard.press('Tab')
        return page.evaluate(() => document.activeElement!.id)
      }
      expect(await reached('ponyfill')).toBe(await reached('platform'))
    })

    // once this fails in WebKit, there is nothing left to even out
    it('the control: what the platform does with a press on a button', async () => {
      expect(await focused('<button id=want>Press</button>', 'platform')).toBe(engine === 'WebKit' ? 'around' : 'want')
    })
  })
}

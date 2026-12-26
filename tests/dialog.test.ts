import type { Browser, Page } from 'playwright-core'

import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'

import { built } from './built'
import { engines } from './engines'

const TEXT = '<p style="height:200px">text</p>'

/** What a dialog holds. `want` has the focus once it is open, in every engine. */
const DIALOGS: [string, string][] = [
  ['a form', `<div class=part><select id=want></select><input>${TEXT}</div>`],
  ['a form whose first field is disabled', `<div class=part><select disabled></select><input id=want>${TEXT}</div>`],
  ['text before a button', `<div class=part>${TEXT}</div><button id=want>OK</button>`],
  ['a part in a part', `<div class=part><div class=part>${TEXT}</div>${TEXT}</div><button id=want>OK</button>`],
  ['a field that asks for the focus', `<div class=part><select></select><input id=want autofocus>${TEXT}</div>`],
  ['a heading that Tab passes over', `<h2 tabindex=-1>Add</h2><input id=want>`],
  ['a film with controls', `<video id=want controls></video><button>OK</button>`],
  ['a heading that asks for it', `<h2 id=want tabindex=-1 autofocus>Add</h2><div class=part><input>${TEXT}</div>`],
  ['a part that asks for it', `<div class=part id=want tabindex=-1 autofocus>${TEXT}</div><button>OK</button>`],
  ['a part that Tab reaches', `<div class=part id=want tabindex=0>${TEXT}</div><button>OK</button>`],
  ['a text to write in', `<div class=part id=want contenteditable>${TEXT}</div><button>OK</button>`],
  ['a text to write in, in a part', `<div class=part><div id=want contenteditable>text</div>${TEXT}</div><button>OK</button>`],
  ['an element that hands the focus on', `<div class=part><div id=want><template shadowrootmode=open shadowrootdelegatesfocus><input></template></div>${TEXT}</div><button>OK</button>`],
]

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`a dialog in ${engine}`, () => {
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

    /** What has the focus once a dialog that holds `html` is open, in the page or in a shadow root of it. */
    const focused = async (html: string, by: 'platform' | 'ponyfill' = 'ponyfill', isShadow = false) => {
      const dialog = `<style>.part { height: 50px; overflow-y: auto }</style><dialog>${html}</dialog>`
      body = `<!doctype html>${isShadow ? `<div id=host><template shadowrootmode=open>${dialog}</template></div>` : dialog}
        <script type=module>import { showModal } from '/dialog.js'; Object.assign(window, { showModal })</script>`
      await page.goto('https://rig.test/')
      return page.evaluate(ours => {
        const root = document.querySelector('#host')?.shadowRoot ?? document
        const dialog = root.querySelector('dialog')!
        if (ours) (window as unknown as { showModal: (dialog: HTMLDialogElement) => void }).showModal(dialog)
        else dialog.showModal()
        return root.activeElement!.id
      }, by === 'ponyfill')
    }

    it.each(DIALOGS)('with %s starts there', async (_, html) => {
      expect(await focused(html)).toBe('want')
    })

    it('in a shadow root starts in its first field too', async () => {
      expect(await focused(`<div class=part><select id=want></select><input>${TEXT}</div>`, 'ponyfill', true)).toBe('want')
    })

    it('with text alone leaves the focus where the browser put it', async () => {
      const html = `<div class=part id=part>${TEXT}</div>`
      expect(await focused(html)).toBe(await focused(html, 'platform'))
    })

    // once this fails in Chromium, there is nothing left to even out
    it('the control: what the platform does with a form that scrolls', async () => {
      expect(await focused(`<div class=part id=part><input id=field>${TEXT}</div>`, 'platform')).toBe(engine === 'Chromium' ? 'part' : 'field')
    })
  })
}

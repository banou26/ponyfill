import { isWebKit } from './webkit'

/**
 * What a browser does by itself when somebody presses a button, a checkbox or a link: it gives it the focus,
 * in Safari on a Mac too. The handler of that event for an element and all that stands in it, from
 * `@banou/ponyfill/focus` only.
 *
 *     import { onmousedown } from '@banou/ponyfill/focus'
 *     element.addEventListener('mousedown', onmousedown)
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-26, headless, presses of Playwright's mouse on macOS 27.2: Chromium 151 and 159, Firefox 153 and
 * 159, WebKit 26.5 and 27.2. What is pressed stands in an element with `tabindex="0"`, as a block of buttons
 * does in a text that somebody writes. What has the focus after that:
 *
 * | pressed | Chromium, Firefox | WebKit |
 * | --- | --- | --- |
 * | `<button>`, `<a href>`, a checkbox, a radio button, a button, slider or file made with `<input>` | it | **the element around** |
 * | the words of a `<label>` for one of these | what they are for | **the element around** |
 * | any of these with a `tabindex` of its own | it | it |
 * | every other `<input>`, `<textarea>`, `<select>`, `<summary>` | it | it |
 *
 * So what stands around hears the keys that follow, and takes the press for one of its own. On Linux
 * Playwright's WebKit does as the other two, so a test there does not show it. An iPhone was not measured.
 *
 * ## The pick
 *
 * As in Chromium and Firefox. WebKit wants the `tabindex` said out loud, so while somebody presses, the control
 * has the `0` that it has anyway, and WebKit does the rest: no ring shows (`:focus-visible`), the page does not
 * scroll, and where another handler calls `preventDefault()` nothing gets the focus. The attribute goes with the
 * end of the press and the focus stays. Left there, it would make Tab stop at the control, which in Safari is a
 * setting of the person.
 */
export const onmousedown = (event: MouseEvent): void => {
  if (!isWebKit()) return
  const pressed = event.composedPath()[0] as Element
  const control = pressed.closest<HTMLElement>('button, input, a[href]') ?? pressed.closest('label')?.control
  if (!control || control.hasAttribute('tabindex')) return
  control.tabIndex = 0
  // the words of a label hand the focus on with the click, which follows in the same task
  addEventListener('mouseup', () => setTimeout(() => control.removeAttribute('tabindex')), { once: true, capture: true })
}

// somebody's two presses lie further apart
const LOOK_MS = 100

/** The frame that a document named last, while its own window does not have the keyboard. */
const frames = new WeakMap<Document, { last?: Element }>()

const watchFrames = (document: Document) => {
  const win = document.defaultView!
  const named: { last?: Element } = {}
  let looks = 0
  const look = () => {
    const { activeElement } = document
    if (activeElement?.localName === 'iframe') named.last = activeElement
    looks = win.setTimeout(look, LOOK_MS)
  }
  win.addEventListener('blur', () => {
    win.clearTimeout(looks)
    look()
  })
  win.addEventListener('focus', () => {
    win.clearTimeout(looks)
    delete named.last
  })
  // a page in a frame hears neither as somebody goes from the page around straight into a frame of it
  if (!document.hasFocus() || document.activeElement?.localName === 'iframe') look()
  frames.set(document, named)
  return named
}

/**
 * `document.activeElement`, which names the frame that has the keyboard, in Firefox too. From
 * `@banou/ponyfill/focus` only.
 *
 *     import { getActiveElement } from '@banou/ponyfill/focus'
 *     getActiveElement(document)
 *
 * ## What was measured, on what, and when
 *
 * 2027-01-01, real presses on Linux, Firefox 153 and 161 and Chrome 158. A page holds two frames, `app` and
 * `panel`, in each stand a field and two frames more, and each of the pages is a website of its own. What the outer
 * page names as active when somebody goes
 *
 * | from | to | Chrome | Firefox |
 * | --- | --- | --- | --- |
 * | the page itself | anything in `app` | `app` | `app` |
 * | a frame in `app` | the other one, or the field of `app` | `app` | **`<body>`** |
 * | anything in `app` | anything in `panel` | `panel` | `panel` |
 *
 * It goes on naming `<body>` until the keyboard leaves `app`, with `document.hasFocus()` true and no event of its own
 * window, so it looks as if somebody had pressed beside everything. Playwright's Firefox does not show it: there all
 * pages share one process.
 *
 * ## The pick
 *
 * The frame, as in Chrome. The window does hear `blur` as the keyboard goes into a frame and `focus` as it comes back.
 * Between the two `<body>` means the frame that Firefox named last, which is looked for each 100 ms, in Firefox alone
 * and only while the page itself does not have the keyboard. So the frame is known from the first call on: call it
 * once as you make the frame, before somebody is in it.
 *
 * What it gives up: where a script moves the focus into another frame and within those 100 ms on inside of it, the
 * answer is the frame before.
 */
export const getActiveElement = (document: Document): Element | null => {
  const { activeElement } = document
  if (!navigator.userAgent.includes('Firefox/')) return activeElement
  const { last } = frames.get(document) ?? watchFrames(document)
  return activeElement === document.body && last?.isConnected && document.hasFocus() ? last : activeElement
}

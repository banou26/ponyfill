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
 * answer is the frame before. The same goes for somebody who leaves `panel` by a press in a frame of `app`, if `app` takes
 * the keyboard itself within about 20 ms of it: `panel` was still named in 3 of 12 such presses in Firefox 161.
 */
export const getActiveElement = (document: Document): Element | null => {
  const { activeElement } = document
  if (!navigator.userAgent.includes('Firefox/')) return activeElement
  const { last } = frames.get(document) ?? watchFrames(document)
  return activeElement === document.body && last?.isConnected && document.hasFocus() ? last : activeElement
}

/**
 * For a page that shows one frame and takes no keys itself, such as one between an app and a widget of another website:
 * the focus that this page gets goes on to its frame, for as long as the page stands. From `@banou/ponyfill/focus` only.
 * It returns what ends that.
 *
 *     import { passFocus } from '@banou/ponyfill/focus'
 *     const stop = passFocus(window, frame)
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-31 and 2027-01-01, headless on Linux: Chromium 151, Mozilla's Firefox 161 and Playwright's WebKit 26.5.
 * `focus()` of the page around ends in this page in all three, and the keys are heard here and not in the frame. What
 * becomes of it once this page gives it to the frame:
 *
 * | when | Chromium | Firefox | WebKit |
 * | --- | --- | --- | --- |
 * | in the `focus` event | **comes back, 72 of 72** | arrives | **comes back, 72 of 72** |
 * | a task later | arrives | **leaves the frame again, 15 of 60** | arrives |
 * | 50 ms later | arrives | arrives | arrives |
 * | again, while the frame still counts as focused | **stays here, every second time** | arrives | **stays here, every second time** |
 * | while the frame is empty | **ends in the page at the top, 68 of 68** | arrives | arrives |
 * | a second after the last press, below another website | arrives | arrives | **stays here until something is pressed here** |
 *
 * Firefox brings `contentWindow.focus()` of another process in two messages, less than 10 ms apart, and the second takes
 * the focus out of the frame with no event. If the page around gives it before this page has loaded, this page has it with
 * no `focus` event, in all three.
 *
 * ## The pick
 *
 * 50 ms later, if this page still has it then, so a page around that takes it back at once keeps it. In Firefox 10 ms were
 * enough, 60 of 60, and the rest is for a slower machine. An empty frame gets it once its page is there. What this page
 * has at the call goes on too, and a key that comes here sends it on again, since that is the press WebKit waits for. Tab
 * stops where it did.
 *
 * WHAT THAT LOSES: a key within those 50 ms is heard here, and so is the one that WebKit waits for. In Firefox a page of
 * another process that takes the focus and gives it back in one and the same task brings it here with no event, 9 of 16,
 * and there too the first key brings it on. A page around that takes the focus back 45 to 55 ms after it gave it can lose
 * it to the frame, in Chromium 17 of 60 and in Firefox 10 of 60, in WebKit none of 60. A frame whose `sandbox` lacks
 * `allow-same-origin` does not say that it is empty, and in Chromium loses the focus as above.
 */
export const passFocus = (win: Window, frame: HTMLIFrameElement): (() => void) => {
  const { document } = win
  const ended = new AbortController()
  const { signal } = ended
  let passing: ReturnType<typeof setTimeout> | undefined
  const stay = () => clearTimeout(passing)
  const pass = () => {
    stay()
    passing = setTimeout(() => {
      if (!document.hasFocus()) return
      // not into an empty frame yet: Chromium takes it away as the page of another website comes into it
      if (frame.contentDocument?.URL === 'about:blank') return pass()
      // the frame can still be this page's focused element from the last time, and would not take it again
      frame.blur()
      frame.focus({ preventScroll: true })
    }, 50)
  }
  win.addEventListener('focus', pass, { signal })
  win.addEventListener('keydown', pass, { signal })
  win.addEventListener('blur', stay, { signal })
  // no event tells of a focus that is here already, and one that is in the frame stays there
  if (document.activeElement !== frame) pass()
  return () => {
    stay()
    ended.abort()
  }
}

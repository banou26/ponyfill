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

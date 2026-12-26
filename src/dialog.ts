/**
 * `dialog.showModal()`, with the dialog as the first argument, which starts in the first control also
 * where a part of the dialog scrolls. From `@banou/ponyfill/dialog` only.
 *
 *     import { showModal } from '@banou/ponyfill/dialog'
 *     showModal(dialog)
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-26, macOS, headless, Playwright's Chromium 151, Firefox 153 and WebKit 26.5 (Chromium 145 and
 * 160 as 151). A dialog holds a heading and a part with `overflow-y: auto`. What has the focus once it is
 * open:
 *
 * | the part holds | and | Chromium | Firefox, WebKit |
 * | --- | --- | --- | --- |
 * | a form | fits | its first field | its first field |
 * | a form | scrolls | **the part** | its first field |
 * | text, with a button after the part | fits | the button | the button |
 * | text, with a button after the part | scrolls | **the part** | the button |
 * | text, and there is no control | scrolls | the part | the dialog |
 *
 * So the same form takes what a person types in a high window and drops it in a low one, where the first
 * field only gets the focus with Tab.
 *
 * Chromium and WebKit also start in what has `tabindex="-1"`, such as a heading. Firefox goes on to the
 * first control, as the specification says.
 *
 * ## The pick
 *
 * The first control that Tab reaches, in all three. An element with `autofocus` keeps the focus everywhere,
 * and where nothing in the dialog can take it, it stays where the browser put it: a text that has it
 * scrolls with the arrow keys.
 *
 * The part scrolls to that control, as in Firefox and WebKit: a long text with a link at its end opens at
 * its end, unless the part has `tabindex="-1" autofocus`. `autofocus` is also what a component needs whose
 * shadow root is closed and hands the focus on, since nothing tells that from outside.
 */
export const showModal = (dialog: HTMLDialogElement): void => {
  dialog.showModal()
  const root = dialog.getRootNode() as Document | ShadowRoot
  const focused = root.activeElement as HTMLElement | null
  if (focused && (focused.autofocus || isControl(focused))) return
  for (const element of dialog.querySelectorAll<HTMLElement>('*')) {
    if (!isControl(element)) continue
    element.focus()
    // a disabled or hidden one does not take it
    if (root.activeElement === element) return
  }
}

/**
 * `tabIndex` is -1 for an editable element, for one that hands the focus on, and in WebKit for a film or a
 * sound with controls, though Tab reaches them all.
 */
const isControl = (element: HTMLElement) =>
  element.tabIndex >= 0 || element.isContentEditable || element.shadowRoot?.delegatesFocus === true
  || element.matches('audio[controls], video[controls]')

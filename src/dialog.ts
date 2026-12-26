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
 * ## The pick
 *
 * The first control, as in the other two. An element with `autofocus` keeps the focus everywhere, and
 * where nothing in the dialog can take it, it stays where the browser put it: a text that has it scrolls
 * with the arrow keys.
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

/** `tabIndex` is -1 for an editable element and for one that hands the focus on, though Tab reaches both. */
const isControl = (element: HTMLElement) =>
  element.tabIndex >= 0 || element.isContentEditable || element.shadowRoot?.delegatesFocus === true

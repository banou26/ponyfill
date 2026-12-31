/**
 * `window.open()`, whose window stays the opener's on a phone that has the opened website installed.
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-31, Chromium 160.0.8195.0 on Android 16 (an emulator, taps sent by adb). A page opens a window at an address
 * of another website. "Installed" is an app on the phone made from the website (a WebAPK, what Chrome's Install does)
 * that was opened by its icon before:
 *
 * | the opened website on the phone | `window.open(url)` | this function |
 * | --- | --- | --- |
 * | not installed | stays in Chrome, messages go both ways | the same |
 * | installed | **the installed app gets the address and Chrome closes the window: `closed` is `true`, and no message ever comes** | stays in Chrome, messages go both ways |
 * | installed, and the page that opens it is that website itself, such as a frame of it | stays in Chrome, messages go both ways | the same |
 * | installed, and the caller runs inside the installed app | opens in that app, messages go both ways | the same |
 *
 * It takes no switch in the phone's settings any more: Chrome 133 (2026-12-23) did this only where the links of the
 * installed app were let through, which is a switch from Android 12 on and every phone before that, and then also
 * for a page of that website itself.
 *
 * ## The pick
 *
 * The window opens blank, inside the press, and a form in that blank page sends it on, with the query in its fields.
 * Chrome hands no form to an app: it "most likely wants to submit that data to a server" (`isDirectFormSubmit` in
 * Chromium's `ExternalNavigationHandler`, in 119 as in 160). A blank window that gets its address by `location.href`
 * stayed in Chrome 133, but since 150 it goes to the app like any other. That is still the way where forms are
 * refused: by the page's own policy, whose `form-action` has to name the website and each one it redirects to, or by
 * the sandbox of a frame without `allow-forms`. A window that keeps no opener goes to the installed app as before:
 * there is nothing to lose.
 *
 * Only Chromium on Android does this. Every other browser gets the platform's own call, unchanged. What gives such
 * a phone away is `navigator.platform` ("Linux armv81"): with "Desktop site" on, both the user agent ("X11; Linux
 * x86_64") and `navigator.userAgentData.platform` ("Linux") hide it.
 *
 * WHAT THAT LOSES: the window shows a blank page until the address answers, and the opened page reads no referrer. The
 * query is written anew as a form writes it: `+` for a space, CR LF for a line break, and a bare `?` where there was
 * none. An address that answers with a redirect into the installed website still goes to the app. An address that does
 * not parse is a `TypeError` here where the platform throws a `SyntaxError`. Neither opens a window.
 */
export const open = (url?: string | URL, target?: string, features?: string): WindowProxy | null => {
  const { platform } = navigator
  const isAndroid = 'userAgentData' in navigator && platform.startsWith('Linux a')
  if (!isAndroid || !url || /^_(self|parent|top)$/i.test(target ?? '') || /no(opener|referrer)/i.test(features ?? '')) return window.open(url, target, features)
  // before the window opens, so an address that does not parse leaves no blank one behind
  const address = new URL(url, document.baseURI)
  const opened = window.open('', target, features)
  if (opened) send(opened, address)
  return opened
}

const send = (opened: Window, { href, protocol, searchParams }: URL) => {
  const go = () => { opened.location.href = href }
  // no website is installed from another scheme, and Chrome asks before a secure page's form goes to an insecure one
  const page = protocol === 'https:' && blankPageOf(opened)
  if (!page) return go()
  const form = page.createElement('form')
  form.action = href
  // the blank page has the policy of the one that opened it
  page.addEventListener('securitypolicyviolation', ({ disposition }) => { if (disposition === 'enforce') go() })
  // a frame's sandbox without `allow-forms` drops the form before this event, and nothing else tells
  let isSent = false
  form.addEventListener('submit', () => { isSent = true })
  // a form writes its own query in place of the address's
  form.append(...Array.from(searchParams, ([name, value]) => Object.assign(page.createElement('input'), { type: 'hidden', name, value })))
  page.documentElement.append(form)
  // the prototype's: a field may be called `requestSubmit`
  HTMLFormElement.prototype.requestSubmit.call(form)
  if (!isSent) go()
}

/** The page of a window that shows nothing yet. One used again by its name may show any page, and stays in Chrome however this page sends it on. */
const blankPageOf = (opened: Window) => {
  try { return opened.document.URL === 'about:blank' ? opened.document : undefined } catch {}
}

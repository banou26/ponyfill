/**
 * `window.open()`, whose window stays the opener's on a phone that has the opened website installed.
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-23, Chrome 133.0.6943.137 on Android 16 (an emulator with Google Play, taps sent by adb). A page opens a
 * window at an address of another website, once itself and once from a frame of that website inside it, the result
 * alike. "Installed" is an app on the phone made from the website (a WebAPK, what Chrome's Install does):
 *
 * | the opened website on the phone | `window.open(url)` | this function |
 * | --- | --- | --- |
 * | not installed | stays in Chrome, messages go both ways | the same |
 * | installed, as Android 12 and newer leave it | the same | the same |
 * | installed, and its links are let through | **the installed app gets the address and Chrome closes the window: `closed` is `true`, and no message ever comes** | stays in Chrome, messages go both ways |
 * | installed, and the caller runs inside the installed app | opens in that app, messages go both ways | the same |
 *
 * Links are let through once the person switches "Open supported links" on for the app in the phone's settings. Up
 * to Android 11 there is no such switch, so there it is every phone with the website installed (Android 11 offers
 * the app for its addresses as soon as it is installed, Android 16 only with the switch on).
 *
 * ## The pick
 *
 * The window opens blank, inside the press, and is then sent to its address. Chrome hands no address to an app when
 * a page behind sends another window to it ("Cross-frame re-navigation" in Chromium's `ExternalNavigationHandler`,
 * in 133 as in 156). A window that keeps no opener goes to the installed app as before: there is nothing to lose.
 *
 * Only Chromium on Android does this. Every other browser gets the platform's own call, unchanged. What gives such
 * a phone away is `navigator.platform` ("Linux armv81"): with "Desktop site" on, both the user agent ("X11; Linux
 * x86_64") and `navigator.userAgentData.platform` ("Linux") hide it. Chromium on an ARM Linux computer reads the
 * same way and loses nothing by it.
 *
 * WHAT THAT LOSES: the window shows a blank page until the address answers, and an address that does not parse is a
 * `TypeError` here where the platform throws a `SyntaxError`. Neither opens a window.
 */
export const open = (url?: string | URL, target?: string, features?: string): WindowProxy | null => {
  const { platform } = navigator
  const isAndroid = 'userAgentData' in navigator && platform.startsWith('Linux a')
  if (!isAndroid || !url || /no(opener|referrer)/i.test(features ?? '')) return window.open(url, target, features)
  // before the window opens, so an address that does not parse leaves no blank one behind
  const address = new URL(url, document.baseURI).href
  const opened = window.open('', target, features)
  if (opened) opened.location.href = address
  return opened
}

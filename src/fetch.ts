import { isWebKit } from './webkit'

/** The request once more, where it asks for a part of a file. */
const forPart = (input: RequestInfo | URL, init?: RequestInit): Request | undefined => {
  try {
    if (!new Headers(init?.headers ?? (input as Request).headers).has('range')) return
    const request = new Request(input, init)
    return request.method === 'GET' ? request : undefined
  } catch {
    // whatever is wrong with it, the platform's own call says so
  }
}

/**
 * `fetch()`, which in Safari too gets the part of a file it asks for where a server sends it on to another
 * address. Exported from the root or from `@banou/ponyfill/fetch`.
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-25: a page and a worker ask another server for a part of a file, and it redirects. "Safari" is 27.2 on a
 * Mac, 26.5 and 27.2 on a simulated iPhone 17, and WebKit 26.5 and 27.2 as Playwright brings them, all alike.
 *
 * | the page's service worker | Safari | Chromium 159 | Firefox 159 |
 * | --- | --- | --- | --- |
 * | none, or without a `fetch` handler | the part | the part | the part |
 * | has one, which does not answer this request | **the whole file, status 200** | the part | the part |
 * | has one, which answers with `fetch(event.request)` | the part | the part | not measured |
 *
 * The redirect itself does not matter (302 or 307, one or two, to the same server or a third one), only that a
 * server other than the page's own takes part. After it WebKit puts back the headers it has saved, and on this way
 * it has saved none. So all of them are lost, and `Range` is the one whose loss an answer shows. By its source it
 * is so since Safari 13.1, and a repair is proposed (https://github.com/WebKit/WebKit/pull/86348).
 *
 * ## The pick
 *
 * Where a GET that names a range gets a redirected 200 in WebKit, that answer is dropped and the final address is
 * asked, with the same headers. Without a redirect they arrive. `Authorization` stays behind where the first and
 * the final address are on different servers. If the final one refuses, since it works only once, the first one is
 * asked again, and the whole file is the answer, as it is without this package.
 *
 * The whole file is dropped before the next question, since it keeps one of the six connections that a browser
 * opens to a server over HTTP/1.1. Dropped after the answer, six calls at once wait until six whole files are there
 * (10 s for 40 MB each at 4 MB/s, 0.1 s like this).
 *
 * Every other request gets the platform's own call, and so does every other browser.
 *
 * WHAT THAT LOSES: the time of one more request, and what came of the whole file until it was dropped (2 to 13 MB
 * from the same Mac). The part says `redirected: false`, and its server hears the page's `Origin` and `Referer` as if
 * it had been asked first. A whole file that the page's own service worker keeps from a redirect is asked for anew.
 * An app that reads many parts of a file asks the first answer's `url` for the others.
 */
export const fetch: typeof globalThis.fetch = async (input, init) => {
  const asked = globalThis.fetch(input, init)
  // at once, since the caller may change its headers for the next request
  const request = isWebKit() ? forPart(input, init) : undefined
  const answer = await asked
  if (!request || answer.status !== 200 || !answer.redirected) return answer
  const drop = (unread?: Response) => { unread?.body?.cancel().catch(() => {}) }
  drop(answer)
  const final = new Request(answer.url, request)
  if (new URL(answer.url).origin !== new URL(request.url).origin) final.headers.delete('authorization')
  // the caller's own, since WebKit collects one that only follows it, and an abort no longer arrives
  const signal = init?.signal === undefined ? (input as Request).signal : init.signal
  // beside any other member a call forgets these two of its request
  const { referrer, referrerPolicy } = request
  const part = await globalThis.fetch(final, { signal, referrer, referrerPolicy }).catch(() => undefined)
  signal?.throwIfAborted()
  if (part && (part.status < 400 || part.status === 416)) return part
  drop(part)
  return globalThis.fetch(request, { signal, referrer, referrerPolicy })
}

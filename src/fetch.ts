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
 * 2026-12-25, one Mac, headless: a page and a worker ask another server for `range: bytes=100-`, and it redirects.
 *
 * | the page's service worker | WebKit 26.5, 27.2 (Playwright) | Chromium 159 | Firefox 159 |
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
 * Where a GET that names a range gets a redirected 200 in WebKit, the final address is asked as well, with the
 * same headers. Without a redirect they arrive. `Authorization` stays behind where that is another server, as it
 * does on a redirect. The first answer is dropped once the second is there, and stands where the second is none to
 * a range: an address that works only once, or a server that knows no ranges.
 *
 * Every other request gets the platform's own call, and so does every other browser.
 *
 * WHAT THAT LOSES: what came of the whole file until the second answer (16 to 64 MB from the same Mac, one round
 * trip of any connection). An app that reads many parts of a file asks the first answer's `url` for the others.
 */
export const fetch: typeof globalThis.fetch = async (input, init) => {
  const asked = globalThis.fetch(input, init)
  // at once, since the caller may change its headers for the next request
  const request = isWebKit() ? forPart(input, init) : undefined
  const answer = await asked
  if (!request || answer.status !== 200 || !answer.redirected) return answer
  const again = new Request(answer.url, request)
  if (new URL(answer.url).origin !== new URL(request.url).origin) again.headers.delete('authorization')
  // the caller's own, since WebKit collects one that only follows it, and an abort no longer arrives
  const signal = init?.signal === undefined ? (input as Request).signal : init.signal
  const part = await globalThis.fetch(again, { signal }).catch(() => undefined)
  signal?.throwIfAborted()
  const [taken, left] = part && [206, 416].includes(part.status) ? [part, answer] : [answer, part]
  left?.body?.cancel().catch(() => {})
  return taken
}

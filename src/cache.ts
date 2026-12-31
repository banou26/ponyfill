/**
 * `cache.match()`, with the cache as the first argument, for a service worker that answers a page with what it finds. From
 * `@banou/ponyfill/cache` only.
 *
 *     import { match } from '@banou/ponyfill/cache'
 *     const answer = async (request: Request) => await match(await caches.open('files'), request) ?? fetch(request)
 *     addEventListener('fetch', event => event.respondWith(answer(event.request)))
 *
 * ## What was measured, on what, and when
 *
 * 2027-01-01, headless on Linux. Six pages at a time load 40 scripts each, which a worker answers from a cache, while four
 * more pages go away in the middle of loading. How many lost a script, whose request then ends with `net::ERR_ABORTED`, in
 * Chromium 151:
 *
 * | the worker looks up | `gc()` in it every 5 ms | every 100 ms | never |
 * | --- | --- | --- | --- |
 * | the address that the page asked for | **80 of 305** | **46 of 305** | **2 of 305** |
 * | the same one with a `#` at its end | 0 of 450 | | |
 *
 * `caches.match(path, { cacheName })` loses them as well, 11 of 205 with `gc()` every 5 ms, and 0 of 205 with the `#`. Chrome 158
 * does it too, 16 of 270 and 0 of 180. The page of fkn.app lost some in 5 of 402 starts there, with nobody calling `gc()`. It
 * takes several pages at a time: of 240 that loaded alone none lost any.
 *
 * Chromium reads a file ahead where a worker looks up the very address that a page waits for (`HasRelatedFetchEvent` in its
 * `cache.cc`), and a collection can end that reading. To hold on to the `Cache` or to the answer does not prevent it.
 *
 * ## The pick
 *
 * The same address with a `#` at its end, in every engine. No cache compares that part, so what is found is the same, and
 * Chromium hands it over whole. The page of fkn.app started as fast: 170 ms in the middle, both ways, of 240 starts each. A
 * new `Response` of the answer's `blob()` helps as well, and has no `url`.
 */
export const match = (cache: Cache, request: RequestInfo | URL, options?: CacheQueryOptions): Promise<Response | undefined> => {
  // never a new one of a `Request`, which would take its body away
  const { url, method, headers } = request instanceof Request ? request : new Request(request)
  return cache.match(new Request(`${url}#`, { method, headers }), options)
}

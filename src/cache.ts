import { isFirefoxRefusal, quotaExceeded } from './quota-exceeded'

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

const sizeOf = async (response: Response): Promise<number> => {
  let size = 0
  await response.body?.pipeTo(new WritableStream<Uint8Array>({ write: ({ byteLength }) => { size += byteLength } }))
  return size
}

/** Firefox can refuse this too where there is no room at all. */
const takeOut = async (cache: Cache, request: RequestInfo | URL, tries = 5): Promise<unknown> => {
  try {
    return await cache.delete(request)
  } catch (error) {
    if (tries === 1) throw error
    await new Promise(resolve => setTimeout(resolve, 200))
    return takeOut(cache, request, tries - 1)
  }
}

/**
 * `cache.put()`, with the cache as the first argument, throwing `QuotaExceededError` on every engine when there is no room
 * for the whole body. From `@banou/ponyfill/cache` only.
 *
 *     import { put } from '@banou/ponyfill/cache'
 *     const kept = await put(cache, url, await fetch(url)).then(() => true, () => false)
 *
 * ## What was measured, on what, and when
 *
 * 2027-01-01, headless on Linux, a site whose storage is full but for the room named here. What `cache.put()` says of a body,
 * and what `cache.match()` finds afterwards:
 *
 * | room | the body | Firefox 153 | Chromium 151 |
 * | --- | --- | --- | --- |
 * | none | 1,000 to 60,000 bytes | **resolves**, 59 of 60, and keeps an **empty** answer | `QuotaExceededError`, nothing |
 * | none | 65,536 bytes and more | `NS_ERROR_FILE_NO_DEVICE_SPACE`, nothing | `QuotaExceededError`, nothing |
 * | 40,000 bytes | 60,000 bytes | **resolves**, 3 of 3, and keeps an **empty** answer | `QuotaExceededError`, nothing |
 * | 100,000 bytes | 130,000 bytes | **resolves**, 3 of 3, and keeps the **first 65,536 bytes** | `QuotaExceededError`, nothing |
 *
 * Firefox writes 65,536 bytes at a time and the rest as it closes the file, and does not look at whether that last part
 * found room. What it kept stays when there is room again, and a service worker that answers from its cache then serves an
 * empty script for good: fkn.app showed an empty page on 13 of 16 starts after a release, and on 6 of 6 once there was room.
 * A body that is cut on its way is refused by both.
 *
 * Without any room Firefox refuses a `cache.delete()` too, with the same error, and does it 200 ms later, 5 of 5.
 *
 * ## The pick
 *
 * What is kept is read back. Where it is shorter than what came, it is deleted, and so is what lay there before, and the call
 * throws the platform's own `QuotaExceededError`, as it does for Firefox's own name of it. The delete is asked for again for a
 * second, and its error is the one that is thrown when it never comes. Every other error passes through untouched. What it
 * costs: the body is read twice more. An answer that says nothing of its body, as one of `no-cors`, is not checked. While it
 * is read back, another `cache.match()` can still find the short one.
 *
 * WHAT IT CANNOT PREVENT: Firefox goes back to an older state of its store where it is closed with little room, and a short
 * answer that was taken out lies there again. With about 100 KB of room 29 of 62 closings left fkn.app an empty page. A
 * worker that starts a page from its cache therefore counts an empty file as a missing one: then it was 0 of 56.
 */
export const put = async (cache: Cache, request: RequestInfo | URL, response: Response): Promise<void> => {
  // a body that is cut is refused below, with the browser's own error
  const coming = sizeOf(response.clone()).catch(() => 0)
  try {
    await cache.put(request, response)
  } catch (error) {
    throw isFirefoxRefusal(error) ? quotaExceeded('the cache has no room for the answer') : error
  }
  const found = await match(cache, request)
  if (!found) return
  const kept = await sizeOf(found).catch(() => 0)
  const size = await coming
  if (kept >= size) return
  await takeOut(cache, request)
  throw quotaExceeded(`the cache has room for ${kept} of ${size} bytes`)
}

/**
 * `cache.addAll()`, with the cache as the first argument, keeping every file whole or none of them, and throwing
 * `QuotaExceededError` on every engine when there is no room for all. From `@banou/ponyfill/cache` only.
 *
 *     import { addAll } from '@banou/ponyfill/cache'
 *     addEventListener('install', event => event.waitUntil(caches.open(VERSION).then(cache => addAll(cache, FILES))))
 *
 * ## What was measured, on what, and when
 *
 * 2027-01-01, headless on Linux, a site whose storage is full but for the room named here, and files of 3,000, 8,000,
 * 15,000, 30,000 and 60,000 bytes. What `cache.addAll()` says of them, 10 times each, and what `cache.match()` finds
 * afterwards:
 *
 * | room | Firefox 153 | Chromium 151 |
 * | --- | --- | --- |
 * | none | **resolves**, and keeps the first one and four **empty** ones | `QuotaExceededError`, nothing |
 * | 70,000 bytes | **resolves**, and keeps four and an **empty** one | `QuotaExceededError`, nothing |
 *
 * For the reason that `put` gives. An app that fills its cache for a start without a network then starts with empty files.
 * Playwright's WebKit 26.5 took 4.7 GB and refused nothing, so what it does without room was not seen.
 *
 * ## The pick
 *
 * All or nothing, as in Chromium and in the specification. In Firefox the files are fetched here, and once all have come
 * whole, they are kept with `put`, one after the other. Where one finds no room, all are taken out again. Every other
 * engine gets the list as it is, and so does Firefox where the platform always refuses it: another method than `GET`,
 * another scheme than HTTP, or one file twice.
 *
 * What that loses in Firefox: what lay there before goes as well where there is no room, and another `cache.match()` can
 * find some of the files while the rest is on its way in. 100 files of 20,000 bytes took 632 ms instead of 145.
 */
export const addAll = async (cache: Cache, requests: Iterable<RequestInfo | URL>): Promise<void> => {
  const asked = Array.from(requests, request => new Request(request))
  const files = new Set(asked.filter(({ method, url }) => method === 'GET' && url.startsWith('http')).map(({ url }) => url))
  if (!navigator.userAgent.includes('Firefox/') || files.size < asked.length) return cache.addAll(asked)
  const answers = await Promise.all(asked.map(async request => {
    const answer = await fetch(request)
    if (!answer.ok || answer.status === 206 || answer.headers.get('vary')?.includes('*')) throw new TypeError(`${request.url} cannot be kept`)
    // all of them whole before the cache changes
    await sizeOf(answer.clone())
    return answer
  }))
  try {
    for (const [n, request] of asked.entries()) await put(cache, request, answers[n]!)
  } catch (error) {
    await Promise.all(asked.map(request => takeOut(cache, request)))
    throw error
  }
}

/** `cache.add()`, with the cache as the first argument: `addAll` for one file. From `@banou/ponyfill/cache` only. */
export const add = (cache: Cache, request: RequestInfo | URL): Promise<void> => addAll(cache, [request])

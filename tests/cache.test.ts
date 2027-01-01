import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Browser } from 'playwright-core'

import { createServer } from 'node:http'
import { firefox } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'

import { put } from '../src/cache'
import { built } from './built'
import { engines } from './engines'

const FILES = 40
const script = (n: number) => `globalThis.sum = (globalThis.sum ?? 0) + ${n}\n// ${'a'.repeat(n % 12 === 0 ? 400_000 : 2_000)}`

const WORKER = `
import { match } from '/cache.js'
const files = ${JSON.stringify(Array.from({ length: FILES }, (_, n) => `/files/${n}.js`))}
const native = location.search === '?native'
const answer = async request => {
  const cache = await caches.open('files')
  return native ? cache.match(request) : match(cache, request)
}
addEventListener('install', event => { skipWaiting(); event.waitUntil(caches.open('files').then(cache => cache.addAll(files))) })
addEventListener('activate', event => event.waitUntil(clients.claim()))
addEventListener('fetch', event => { if (event.request.url.includes('/files/')) event.respondWith(answer(event.request)) })
setInterval(() => gc(), 5)`

const PAGES: Record<string, string> = {
  '/': '<!doctype html><script type=module>import * as cache from "/cache.js"; Object.assign(window, cache)</script>',
  '/page': `<!doctype html><script type=module>
    import('/files/1.js').then(() => parent.postMessage('begun', '*'))
    Promise.all(Array.from({ length: ${FILES} }, (_, n) => import('/files/' + n + '.js')))
      .then(() => parent.postMessage('whole', '*'), () => parent.postMessage('lost', '*'))
  </script>`,
}

let server: Server
let at: string
beforeAll(async () => {
  const modules = await built
  server = createServer(({ url = '/' }, response) => {
    const { pathname } = new URL(url, 'http://localhost')
    if (pathname === '/cut') {
      response.writeHead(200, { 'content-length': 20_000 }).write('a'.repeat(10_000))
      return setTimeout(() => response.destroy(), 200)
    }
    const n = /^\/files\/(\d+)\.js$/.exec(pathname)?.[1]
    const code = pathname === '/worker.js' ? WORKER : n === undefined ? modules.get(pathname) : script(Number(n))
    if (code !== undefined) return response.writeHead(200, { 'content-type': 'text/javascript' }).end(code)
    response.writeHead(PAGES[pathname] ? 200 : 404, { 'content-type': 'text/html' }).end(PAGES[pathname])
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  at = `http://localhost:${(server.address() as AddressInfo).port}`
}, 60_000)
afterAll(() => server.close())

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`match in ${engine}`, { timeout: 60_000 }, () => {
    let browser: Browser
    beforeAll(async () => { browser = await launch!() }, 60_000)
    afterAll(() => browser?.close())

    it('finds what the cache itself finds', async () => {
      const page = await browser.newPage()
      await page.goto(at)
      const found = await page.evaluate(async () => {
        const { match } = window as unknown as typeof import('../src/cache')
        await caches.delete('files')
        const cache = await caches.open('files')
        await cache.put('/a?b=1', new Response('a'))
        await cache.put(new Request('/spoken', { headers: { 'accept-language': 'ja' } }), new Response('ja', { headers: { vary: 'accept-language' } }))
        const post = new Request('/a?b=1', { method: 'POST', body: 'kept' })
        const asked: [string, RequestInfo | URL, CacheQueryOptions?][] = [
          ['its path', '/a?b=1'],
          ['its address', new URL('/a?b=1', location.href)],
          ['a request', new Request('/a?b=1')],
          ['with a fragment', '/a?b=1#c'],
          ['without its query', '/a'],
          ['without its query, left out', '/a', { ignoreSearch: true }],
          ['as a post', post],
          ['as a post, left out', post, { ignoreMethod: true }],
          ['in Japanese', new Request('/spoken', { headers: { 'accept-language': 'ja' } })],
          ['in French', new Request('/spoken', { headers: { 'accept-language': 'fr' } })],
        ]
        const text = async (answer: Response | undefined) => answer && [answer.url, await answer.text()]
        const both = []
        for (const [what, request, options] of asked) {
          both.push([what, await text(await match(cache, request, options)), await text(await cache.match(request, options))])
        }
        return { both, body: await post.text() }
      })
      await page.close()
      for (const [what, ours, native] of found.both) expect([what, ours]).toEqual([what, native])
      expect(found.both.filter(([, , native]) => native).map(([what]) => what)).toEqual([
        'its path', 'its address', 'a request', 'with a fragment', 'without its query, left out', 'as a post, left out', 'in Japanese',
      ])
      expect(found.body).toBe('kept')
    })

    // six pages load at a time while four more go away in the middle of it
    const load = async (native: boolean, most: number) => {
      const collecting = await launch!(['--js-flags=--expose-gc'])
      try {
        const page = await collecting.newPage()
        await page.goto(at)
        return await page.evaluate(async ({ native, most }) => {
          await navigator.serviceWorker.register(`/worker.js${native ? '?native' : ''}`, { type: 'module' })
          if (!navigator.serviceWorker.controller) {
            await new Promise(resolve => { navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }) })
          }
          const counts = { whole: 0, lost: 0 }
          const over = () => counts.lost > 0 || counts.whole >= most
          const open = async (stays: boolean) => {
            const frame = document.createElement('iframe')
            const said = new Promise<string>(resolve => {
              const hear = ({ source, data }: MessageEvent<string>) => {
                if (source !== frame.contentWindow || (stays && data === 'begun')) return
                removeEventListener('message', hear)
                resolve(data)
              }
              addEventListener('message', hear)
              setTimeout(resolve, 10_000, 'lost')
            })
            frame.src = '/page'
            document.body.append(frame)
            const what = await said
            frame.remove()
            if (stays) counts[what as 'whole' | 'lost']++
          }
          const row = async (stays: boolean) => { while (!over()) await open(stays) }
          await Promise.all([true, true, true, true, true, true, false, false, false, false].map(row))
          return counts
        }, { native, most })
      } finally { await collecting.close() }
    }

    it.runIf(engine === 'Chromium')('no page loses a file that the worker found', async () => {
      expect(await load(false, 150)).toMatchObject({ lost: 0 })
    })

    it.runIf(engine === 'Chromium')('the control: what the platform does', async () => {
      expect((await load(true, 500)).lost).toBeGreaterThan(0)
    }, 120_000)
  })
}

it('put takes a short answer out also where the first delete is refused', async () => {
  const kept = new Map<string, string>()
  let refusals = 2
  const cache = {
    put: async (request: string, response: Response) => { kept.set(new URL(request).href, (await response.text()).slice(0, 2)) },
    match: async ({ url }: Request) => { const text = kept.get(url.replace('#', '')); return text === undefined ? undefined : new Response(text) },
    delete: async (request: string) => {
      if (refusals-- > 0) throw Object.assign(new Error(), { name: 'NS_ERROR_FILE_NO_DEVICE_SPACE' })
      return kept.delete(new URL(request).href)
    },
  } as unknown as Cache
  await expect(put(cache, 'https://rig.test/a', new Response('whole'))).rejects.toMatchObject({ name: 'QuotaExceededError' })
  expect([...kept]).toEqual([])
  refusals = 100
  await expect(put(cache, 'https://rig.test/b', new Response('whole'))).rejects.toMatchObject({ name: 'NS_ERROR_FILE_NO_DEVICE_SPACE' })
})

for (const [engine, launch] of engines) {
  it.skipIf(!launch)(`put keeps and refuses what the cache itself does in ${engine}, with room`, async () => {
    const browser = await launch!()
    try {
      const page = await browser.newPage()
      await page.goto(at)
      const [ours, native] = await page.evaluate(async () => {
        const { put } = window as unknown as typeof import('../src/cache')
        const all = async (name: string, keep: typeof put) => {
          const cache = await caches.open(name)
          const answers: [RequestInfo | URL, Response][] = [
            ['/text', new Response('text', { headers: { 'x-a': 'b' } })],
            [new URL('/big', location.href), new Response('a'.repeat(200_000))],
            [new Request('/spoken', { headers: { 'accept-language': 'ja' } }), new Response('ja', { headers: { vary: 'accept-language' } })],
            ['/empty', new Response('')],
            ['/none', new Response()],
            ['/text', new Response('a shorter')],
            ['/page?a', await fetch('/page?a')],
            ['/opaque', await fetch('/page', { mode: 'no-cors' })],
            ['/cut', await fetch('/cut')],
            [new Request('/post', { method: 'POST', body: 'a' }), new Response('a')],
            ['/part', new Response('a', { status: 206 })],
          ]
          const said = []
          for (const [request, response] of answers) {
            said.push([String(request instanceof Request ? request.url : request), await keep(cache, request, response).then(() => 'kept', error => (error as Error).name)])
          }
          const found = await Promise.all((await cache.keys()).map(async request => {
            const answer = (await cache.match(request))!
            return [request.url, answer.url, answer.status, [...answer.headers].filter(([header]) => header !== 'date'), await answer.text()]
          }))
          return { said, found }
        }
        return [await all('ours', put), await all('native', (cache, request, response) => cache.put(request, response))] as const
      })
      expect(ours).toEqual(native)
      expect(native.said.filter(([, said]) => said === 'kept')).toHaveLength(8)
      expect(native.found).toHaveLength(7)
    } finally { await browser.close() }
  }, 60_000)

  /** One body put into a site with room for about that many bytes: what is said, and how much is found then. */
  const putInto = async (native: boolean, room: number, size: number) => {
    const browser = engine === 'Firefox' ? await firefox.launch({
      executablePath: process.env.FIREFOX_PATH,
      // in KB, of which one site gets a fifth
      firefoxUserPrefs: { 'media.volume_scale': '0.0', 'dom.quotaManager.temporaryStorage.fixedLimit': 102_400 },
    }) : await launch!()
    try {
      const page = await browser.newPage()
      await page.goto(at)
      if (engine === 'Chromium') {
        await (await page.context().newCDPSession(page)).send('Storage.overrideQuotaForOrigin', { origin: at, quotaSize: 4 << 20 })
      }
      return await page.evaluate(async ({ native, room, size }) => {
        const { put } = window as unknown as typeof import('../src/cache')
        // random, since Firefox packs what it stores
        const body = (length: number) => {
          const bytes = new Uint8Array(length)
          for (let from = 0; from < length; from += 65_536) crypto.getRandomValues(bytes.subarray(from, from + 65_536))
          return new Response(bytes)
        }
        const lengthOf = async (cache: Cache, path: string) => {
          const found = await cache.match(path)
          return found && (await found.arrayBuffer()).byteLength
        }
        // before there is no room, which a new cache needs as well
        const cache = await caches.open('files')
        const filler = await caches.open('filler')
        if (room) await filler.put('/room', body(room))
        for (const length of [1 << 20, 1 << 16, 1 << 12]) {
          for (let n = 0; n < 100; n++) {
            const path = `/${length}-${n}`
            await filler.put(path, body(length)).catch(() => {})
            if (await lengthOf(filler, path).catch(() => 0) === length) continue
            await filler.delete(path)
            break
          }
        }
        // Firefox refuses this too at first, where there is no room at all
        for (let tries = 0; room && tries < 50 && !await filler.delete('/room').catch(() => false); tries++) {
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        const said = await (native ? cache.put('/file', body(size)) : put(cache, '/file', body(size)))
          .then(() => 'kept', (error: unknown) => error instanceof DOMException ? error.name : `no DOMException, ${String((error as Error | undefined)?.name)}`)
        return { said, found: await lengthOf(cache, '/file') }
      }, { native, room, size })
    } finally { await browser.close() }
  }

  describe.skipIf(!launch || engine === 'WebKit')(`put in a full ${engine}`, { timeout: 60_000 }, () => {
    const none = { said: 'QuotaExceededError', found: undefined }
    it.for([
      [0, 30_000, none], [0, 100_000, none], [100_000, 130_000, none], [100_000, 50_000, { said: 'kept', found: 50_000 }],
    ] as const)('with room for %i bytes and a body of %i', async ([room, size, expected]) => {
      expect(await putInto(false, room, size)).toEqual(expected)
    })

    it.runIf(engine === 'Firefox').for([[0, 30_000, 0], [100_000, 130_000, 65_536]] as const)(
      'the control: what the platform does with room for %i bytes and a body of %i', async ([room, size, found]) => {
        expect(await putInto(true, room, size)).toEqual({ said: 'kept', found })
      })
  })
}

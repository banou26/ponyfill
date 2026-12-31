import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Browser } from 'playwright-core'

import { createServer } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'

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
  '/': '<!doctype html><script type=module>import { match } from "/cache.js"; window.match = match</script>',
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

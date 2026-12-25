import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Browser, Page } from 'playwright-core'

import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test'

import * as Entry from '../src/fetch'
import * as Root from '../src/index'
import { built } from './built'
import { engines } from './engines'

const { fetch } = Entry

const WEBKIT = { vendor: 'Apple Computer, Inc.' }
const FILE = 'https://site.test/file'
const FINAL = 'https://cdn.test/file?signed'
const RANGE = { range: 'bytes=4-' }

type Call = Parameters<typeof fetch>
type Answer = { status: number, url?: string, redirected?: boolean, broken?: boolean } | Error | ((...call: Call) => Answer)
const WHOLE = { status: 200, url: FINAL, redirected: true }
const PART = { status: 206, url: FINAL }

/** Stands in for the platform's `fetch()`, which gives these answers in turn. */
const platform = (navigator: object, ...answers: Answer[]) => {
  const calls: Call[] = []
  const asked: Request[] = []
  /** The answers whose body nobody waits for any more. */
  const dropped: Answer[] = []
  // no `vi.fn()`, which hears of every promise it returns, so that no failure is left unheard
  vi.stubGlobal('fetch', async (...call: Call) => {
    calls.push(call)
    asked.push(new Request(...call))
    let answer = answers.shift()!
    if (typeof answer === 'function') answer = answer(...call)
    if (typeof answer === 'function' || answer instanceof Error) throw answer
    const { status, url = FILE, redirected = false, broken } = answer
    const body = new ReadableStream({
      start(controller) { if (broken) controller.error(new Error('The network connection was lost.')) },
      pull(controller) { controller.enqueue(new TextEncoder().encode(`${status}`)); controller.close() },
      cancel() { dropped.push(answer!) },
    }, { highWaterMark: 0 })
    return Object.defineProperties(new Response(body, { status }), { url: { value: url }, redirected: { value: redirected } })
  })
  vi.stubGlobal('navigator', navigator)
  return { calls, asked, dropped }
}

describe('fetch', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('is exported from the root and from its own entry', () => {
    expect(Root.fetch).toBe(fetch)
  })

  it('drops the whole file, and then asks the final address for the part that a redirect lost', async () => {
    let before: Answer[] = []
    const { calls, asked, dropped } = platform(WEBKIT, WHOLE, () => {
      before = [...dropped]
      return PART
    })
    const init = { headers: { ...RANGE, 'x-own': 'one' }, cache: 'no-store', credentials: 'omit' } as const
    const answer = await fetch(FILE, init)
    expect(answer.status).toBe(206)
    expect(calls[0]).toEqual([FILE, init])
    expect(asked).toHaveLength(2)
    expect(asked[1]).toMatchObject({ url: FINAL, method: 'GET', cache: 'no-store', credentials: 'omit' })
    expect(Object.fromEntries(asked[1]!.headers)).toEqual({ ...RANGE, 'x-own': 'one' })
    expect([before, dropped]).toEqual([[WHOLE], [WHOLE]])
  })

  it('takes a Request as well', async () => {
    const { asked } = platform(WEBKIT, WHOLE, PART)
    expect((await fetch(new Request(FILE, { headers: RANGE }))).status).toBe(206)
    expect(asked[1]!.headers.get('range')).toBe(RANGE.range)
  })

  // the end of a download that was complete already
  it('takes the answer that a file has no such part', async () => {
    platform(WEBKIT, WHOLE, { status: 416, url: FINAL })
    expect((await fetch(FILE, { headers: RANGE })).status).toBe(416)
  })

  it('takes the whole file of a final address that knows no ranges', async () => {
    const { asked, dropped } = platform(WEBKIT, WHOLE, { status: 200, url: FINAL })
    const answer = await fetch(FILE, { headers: RANGE })
    expect([answer.status, await answer.text()]).toEqual([200, '200'])
    expect(asked).toHaveLength(2)
    expect(dropped).toEqual([WHOLE])
  })

  it.each<[string, Answer]>([
    ['works only once', { status: 403, url: FINAL }],
    ['is not reached again', new TypeError('Load failed')],
  ])('asks the first address again where the final one %s', async (_, second) => {
    const { asked, dropped } = platform(WEBKIT, WHOLE, second, { ...WHOLE })
    const answer = await fetch(FILE, { headers: { ...RANGE, authorization: 'Bearer one' } })
    expect([answer.status, await answer.text()]).toEqual([200, '200'])
    expect(asked.map(({ url, headers }) => [url, headers.get('range'), headers.get('authorization')])).toEqual([
      [FILE, RANGE.range, 'Bearer one'], [FINAL, RANGE.range, null], [FILE, RANGE.range, 'Bearer one'],
    ])
    expect(dropped).toEqual([WHOLE, ...second instanceof Error ? [] : [second]])
  })

  it.each<RequestInit>([{ referrerPolicy: 'no-referrer' }, { referrer: '' }])('says no more of its page than the caller allows with %o', async init => {
    const { asked } = platform(WEBKIT, WHOLE, { status: 403, url: FINAL }, WHOLE)
    await fetch(FILE, { ...init, headers: RANGE, signal: new AbortController().signal })
    const [first, ...others] = asked.map(({ referrer, referrerPolicy }) => ({ referrer, referrerPolicy }))
    expect(first).toMatchObject(init)
    expect(others).toEqual([first, first])
  })

  it.each<[string, object, Answer, RequestInit?]>([
    ['Chrome', { vendor: 'Google Inc.' }, WHOLE, { headers: RANGE }],
    ['Firefox', { vendor: '' }, WHOLE, { headers: RANGE }],
    ['WebKit without a range', WEBKIT, WHOLE, { headers: { 'x-own': 'one' } }],
    ['WebKit with nothing but the address', WEBKIT, WHOLE],
    ['WebKit that got the part', WEBKIT, { ...PART, redirected: true }, { headers: RANGE }],
    ['WebKit without a redirect', WEBKIT, { status: 200 }, { headers: RANGE }],
    ['WebKit that sends something', WEBKIT, WHOLE, { method: 'POST', body: '{}', headers: RANGE }],
  ])('is the platform\'s own call in %s', async (_, navigator, first, init) => {
    const { calls, dropped } = platform(navigator, first)
    const answer = await fetch(FILE, init)
    expect(calls).toEqual([[FILE, init]])
    expect(answer.status).toBe((first as Response).status)
    expect(dropped).toEqual([])
  })

  it.each([['the same server', 'https://site.test/moved', 'Bearer one'], ['another server', FINAL, null]])('names the person to %s as a redirect does', async (_, url, authorization) => {
    const { asked } = platform(WEBKIT, { ...WHOLE, url }, PART)
    await fetch(FILE, { headers: { ...RANGE, authorization: 'Bearer one' } })
    expect(asked[1]!.headers.get('authorization')).toBe(authorization)
  })

  it('asks for the part that was named when it was called', async () => {
    const { asked } = platform(WEBKIT, WHOLE, PART)
    const headers = new Headers(RANGE)
    const answer = fetch(FILE, { headers })
    headers.set('range', 'bytes=8-')
    await answer
    expect(asked.map(request => request.headers.get('range'))).toEqual([RANGE.range, RANGE.range])
  })

  it('leaves headers that can be read only once to the platform', async () => {
    const { asked } = platform(WEBKIT, WHOLE)
    await fetch(FILE, { headers: new Map(Object.entries(RANGE)).entries() as unknown as HeadersInit })
    expect(asked.map(request => request.headers.get('range'))).toEqual([RANGE.range])
  })

  it.each<[string, Answer[], HeadersInit, () => unknown]>([
    ['a request that cannot be made', [], { ...RANGE, 'no name': '' }, () => expect.any(TypeError)],
    ['a whole file that broke off meanwhile', [{ ...WHOLE, broken: true }, PART], RANGE, () => expect.objectContaining({ status: 206 })],
  ])('leaves no failure that nobody hears of behind: %s', async (_, answers, headers, expected) => {
    const unheard = vi.fn()
    process.on('unhandledRejection', unheard)
    platform(WEBKIT, ...answers)
    expect(await fetch(FILE, { headers }).catch((error: unknown) => error)).toEqual(expected())
    await new Promise(resolve => setTimeout(resolve))
    process.off('unhandledRejection', unheard)
    expect(unheard).not.toHaveBeenCalled()
  })

  it.each<[string, Answer[], (signal: AbortSignal) => Call, unknown]>([
    ['the final address ends it', [], signal => [FILE, { headers: RANGE, signal }], 'enough'],
    ['the final address ends it, by the signal of a Request', [], signal => [new Request(FILE, { headers: RANGE, signal })], 'enough'],
    ['the final address changes nothing for a call without that signal', [], signal => [new Request(FILE, { headers: RANGE, signal }), { signal: null }], 206],
    ['the first address again ends it', [{ status: 403, url: FINAL }], signal => [FILE, { headers: RANGE, signal }], 'enough'],
  ])('an abort while it asks %s', async (_, answers, call, expected) => {
    const cancel = new AbortController()
    platform(WEBKIT, WHOLE, ...answers, (_, init) => {
      cancel.abort('enough')
      init?.signal?.throwIfAborted()
      return PART
    }, WHOLE)
    expect(await fetch(...call(cancel.signal)).then(({ status }) => status, (reason: unknown) => reason)).toBe(expected)
  })
})

/** What the server still sends of each endless file. */
const sent = new Map<string, boolean>()
let asked: string[] = []
let server: Server
/** Two servers to a browser. */
let own: string
let other: string

const PAGE = `<!doctype html><script type="module">
import { fetch } from '/fetch.js'
globalThis.wrapped = fetch
globalThis.native = globalThis.fetch
</script>`
const PART_OF = `({ way, url }) => (way === 'wrapped' ? wrapped : native)(url, { headers: { range: 'bytes=4-' } })
  .then(async answer => [answer.status, answer.headers.get('content-range'), await answer.text()])`

beforeAll(async () => {
  const modules = await built
  server = createServer(({ url = '', headers: { range } }, response) => {
    const say = (type: string, text: string) => response.writeHead(200, { 'content-type': type }).end(text)
    if (modules.has(url)) return say('text/javascript', modules.get(url)!)
    // has a handler, and leaves every request to the browser
    if (url === '/service-worker.js') return say('text/javascript', 'oninstall = () => skipWaiting(); onactivate = event => event.waitUntil(clients.claim()); onfetch = () => {}')
    if (url === '/worker.js') return say('text/javascript', `import { fetch } from '/fetch.js'; const wrapped = fetch, native = globalThis.fetch; const ask = ${PART_OF}; onmessage = ({ data }) => ask(data).then(postMessage)`)
    if (url === '/') return say('text/html', PAGE)
    response.setHeader('access-control-allow-origin', '*')
    response.setHeader('access-control-allow-headers', '*')
    response.setHeader('access-control-expose-headers', 'content-range')
    if (url.startsWith('/moved')) return response.writeHead(302, { location: url.slice('/moved'.length) }).end()
    asked.push(`${url} ${range}`)
    if (url === '/file') return range ? response.writeHead(206, { 'content-range': 'bytes 4-9/10' }).end('456789') : response.writeHead(200).end('0123456789')
    const file = `${url} ${range ? 'part' : 'whole'}`
    sent.set(file, true)
    response.writeHead(range ? 206 : 200)
    const more = setInterval(() => { response.write(Buffer.alloc(2048, 1)) }, 20)
    response.on('close', () => {
      clearInterval(more)
      sent.set(file, false)
    })
  })
  await new Promise<void>(resolve => { server.listen(0, resolve) })
  const { port } = server.address() as AddressInfo
  own = `http://localhost:${port}`
  other = `http://127.0.0.1:${port}`
}, 60_000)

afterAll(() => {
  server.closeAllConnections()
  server.close()
})

type Rig = { wrapped: typeof fetch, native: typeof fetch, cancel: AbortController }

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`a part of a file behind a redirect in ${engine}, under a service worker`, () => {
    let browser: Browser
    let page: Page

    beforeAll(async () => {
      browser = await launch!()
      page = await browser.newPage()
      await page.goto(own)
      await page.evaluate(async () => {
        await navigator.serviceWorker.register('/service-worker.js')
        while (!navigator.serviceWorker.controller) await new Promise(resolve => setTimeout(resolve, 10))
      })
      await page.waitForFunction(() => 'wrapped' in globalThis)
    }, 60_000)

    afterAll(async () => { await browser?.close() })

    const partOf = async (where: string, way: string) => {
      asked = []
      const task = { way, url: `${other}/moved/file` }
      return page.evaluate<unknown>(where === 'page' ? `(${PART_OF})(${JSON.stringify(task)})` : `new Promise((resolve, reject) => {
        const worker = new Worker('/worker.js', { type: 'module' })
        worker.onmessage = ({ data }) => { worker.terminate(); resolve(data) }
        worker.onerror = reject
        worker.postMessage(${JSON.stringify(task)})
      })`)
    }

    it.each(['page', 'worker'])('comes to a %s', async where => {
      expect(await partOf(where, 'wrapped')).toEqual([206, 'bytes 4-9/10', '456789'])
      expect(asked).toEqual([...engine === 'WebKit' ? ['/file undefined'] : [], '/file bytes=4-'])
    }, 60_000)

    // once this fails in WebKit, it does as specified, and what this package does for it can go
    it('is lost without the ponyfill in WebKit alone', async () => {
      const [status] = await partOf('page', 'native') as [number]
      expect(status).toBe(engine === 'WebKit' ? 200 : 206)
    }, 60_000)

    // over HTTP/1.1 a browser opens six connections to a server, and a whole file keeps one until all of it is there
    it('comes to six calls at once', async () => {
      const statuses = await page.evaluate(async url => {
        const { wrapped } = globalThis as unknown as Rig
        const cancel = new AbortController()
        const enough = setTimeout(() => cancel.abort(), 10_000)
        const calls = Array.from({ length: 6 }, (_, i) => wrapped(`${url}-${i}`, { headers: { range: 'bytes=4-' }, signal: cancel.signal }).then(({ status }) => status, String))
        const all = await Promise.all(calls)
        clearTimeout(enough)
        cancel.abort()
        return all
      }, `${other}/moved/endless-${engine}`)
      expect(statuses).toEqual(Array(6).fill(206))
    }, 60_000)

    // its caller hands the answer on, which leaves nothing that holds the signal
    it('stops both downloads, that of the whole file by itself and that of the part by an abort', async () => {
      const file = `/endless-${engine}`
      await page.evaluate(async url => {
        const { wrapped } = globalThis as unknown as Rig
        const cancel = new AbortController()
        const read = async (reader: ReadableStreamDefaultReader) => { while (!(await reader.read()).done); }
        const download = async () => { void read((await wrapped(url, { headers: { range: 'bytes=4-' }, signal: cancel.signal })).body!.getReader()).catch(() => {}) }
        await download()
        Object.assign(globalThis, { cancel })
      }, `${other}/moved${file}`)
      const ends = async (which: string) => {
        for (let i = 0; i < 60 && sent.get(`${file} ${which}`); i++) await page.waitForTimeout(50)
        return !sent.get(`${file} ${which}`)
      }
      expect(await ends('whole')).toBe(true)
      for (let i = 0; i < 10; i++) {
        await page.requestGC()
        await page.waitForTimeout(20)
      }
      expect(sent.get(`${file} part`), 'the part still comes').toBe(true)
      await page.evaluate(() => { (globalThis as unknown as Rig).cancel.abort() })
      expect(await ends('part')).toBe(true)
    }, 60_000)
  })
}

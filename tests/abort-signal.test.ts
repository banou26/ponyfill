import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Browser, JSHandle } from 'playwright-core'

import { getEventListeners } from 'node:events'
import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test'

import * as Entry from '../src/abort-signal'
import * as Root from '../src/index'
import { built } from './built'
import { engines } from './engines'

const { AbortSignal } = Entry

describe('AbortSignal', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('is exported from the root and from its own entry', () => {
    expect(Root.AbortSignal).toBe(AbortSignal)
  })

  it('is the platform\'s class for everything but any()', () => {
    expect(new AbortController().signal).toBeInstanceOf(AbortSignal)
    expect(AbortSignal.prototype).toBe(globalThis.AbortSignal.prototype)
    expect(AbortSignal.abort('over').reason).toBe('over')
    expect(AbortSignal.timeout(60_000).aborted).toBe(false)
  })

  it('joins signals, and passes on the reason of the first one', () => {
    const [first, second] = [new AbortController(), new AbortController()]
    const joined = AbortSignal.any([first.signal, second.signal])
    expect(joined).toBeInstanceOf(globalThis.AbortSignal)
    second.abort('second')
    first.abort('first')
    expect(joined.reason).toBe('second')
  })

  const APPLE = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
  const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36'
  const FIREFOX = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0'

  // a listener keeps the signal for as long as a source can abort, so no other browser gets one
  it.each<[string, Partial<Navigator> | undefined, number]>([
    ['a page in WebKit', { vendor: 'Apple Computer, Inc.', userAgent: APPLE }, 1],
    ['a worker in WebKit', { userAgent: APPLE }, 1],
    ['a page in Chrome', { vendor: 'Google Inc.', userAgent: CHROME }, 0],
    ['a worker in Chrome', { userAgent: CHROME }, 0],
    ['a page in Firefox', { vendor: '', userAgent: FIREFOX }, 0],
    ['a worker in Firefox', { userAgent: FIREFOX }, 0],
    ['a runtime without a navigator', undefined, 0],
  ])('listens to the joined signal in WebKit alone: %s', (_, navigator, listeners) => {
    vi.stubGlobal('navigator', navigator)
    expect(getEventListeners(AbortSignal.any([new AbortController().signal]), 'abort')).toHaveLength(listeners)
  })
})

/** Whether the browser still takes each download. Its body never ends by itself. */
const running = new Map<string, boolean>()
let server: Server
let origin: string

beforeAll(async () => {
  const modules = await built
  server = createServer(({ url }, response) => {
    if (modules.has(url!)) return response.writeHead(200, { 'content-type': 'text/javascript' }).end(modules.get(url!))
    if (!url!.startsWith('/download/')) return response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html>')
    running.set(url!, true)
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    const more = setInterval(() => { response.write(Buffer.alloc(2048, 1)) }, 100)
    response.on('close', () => {
      clearInterval(more)
      running.set(url!, false)
    })
  })
  await new Promise<void>(resolve => { server.listen(0, resolve) })
  origin = `http://localhost:${(server.address() as AddressInfo).port}`
}, 60_000)

afterAll(() => {
  server.closeAllConnections()
  server.close()
})

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`a joined signal in ${engine}`, () => {
    let browser: Browser

    beforeAll(async () => { browser = await launch!() }, 60_000)

    afterAll(async () => { await browser?.close() })

    const afterAbort = async (by: 'cancel' | 'deadline', native = false) => {
      const page = await browser.newPage()
      const url = `/download/${engine}-${by}-${native}`
      try {
        await page.goto(origin)
        const from = await page.evaluateHandle(native ? 'globalThis' : 'import(\'/abort-signal.js\')') as JSHandle<typeof Entry>
        const probe = await page.evaluateHandle(async ([{ AbortSignal }, url, deadline]) => {
          const cancel = new AbortController()
          const timeout = AbortSignal.timeout(deadline)
          // Separate joins so neither the fetch nor the listener can keep the other's signal alive.
          const join = () => AbortSignal.any([cancel.signal, timeout])
          const target = new EventTarget()
          target.addEventListener('ping', event => event.preventDefault(), { signal: join() })
          const read = async (response: Response) => {
            const reader = response.body!.getReader()
            while (!(await reader.read()).done);
          }
          // hands the response on, and with it goes the last thing that holds the signal
          const download = async () => {
            const response = await fetch(url, { signal: join() })
            void read(response).catch(() => {})
          }
          await download()
          return { cancel, target }
        }, [from, url, by === 'deadline' ? 2_000 : 60_000] as const)
        const listening = () => probe.evaluate(({ target }) => {
          const event = new Event('ping', { cancelable: true })
          target.dispatchEvent(event)
          return event.defaultPrevented
        })
        for (let i = 0; i < 10; i++) {
          await page.requestGC()
          await page.waitForTimeout(50)
        }
        expect(running.get(url), 'the download runs').toBe(true)
        expect(await listening(), 'the listener receives events before cancellation').toBe(true)
        if (by === 'cancel') await probe.evaluate(({ cancel }) => cancel.abort())
        for (let i = 0; i < 40 && running.get(url); i++) await page.waitForTimeout(100)
        return { downloading: running.get(url), listening: await listening() }
      } finally {
        await page.close()
      }
    }

    it.each(engine === 'WebKit' ? ['cancel', 'deadline'] as const : ['cancel'] as const)('stops a download and removes an event listener on %s after collection', async by => {
      expect(await afterAbort(by)).toEqual({ downloading: false, listening: false })
    }, 60_000)

    // Revisit the workaround when WebKit keeps both signals alive on its own.
    it('loses both cancellations without the ponyfill in WebKit alone', async () => {
      const missed = engine === 'WebKit'
      expect(await afterAbort('cancel', true)).toEqual({ downloading: missed, listening: missed })
    }, 60_000)
  })
}

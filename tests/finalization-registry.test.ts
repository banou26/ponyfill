import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Browser } from 'playwright-core'

import { createServer } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'

import { built } from './built'
import { engines } from './engines'

type Module = typeof import('../src/finalization-registry')

const LEAVES = 100

/** Registers what is garbage at once and what the page keeps. Shown again, it lets go of the rest and says what ran. */
const page = `<!doctype html><script type=module>
import { FinalizationRegistry as ours } from '/finalization-registry.js'
const Registry = location.search === '?native' ? FinalizationRegistry : ours
const tell = what => fetch('/told' + location.search, { method: 'POST', body: JSON.stringify(what) })
const ran = []
const collected = async () => { for (let n = 0; n < 3; n++) { gc(); await new Promise(go => setTimeout(go, 50)) } }
window.registry = new Registry(held => { ran.push(held) })
window.kept = [{}, {}]
registry.register(kept[0], 'kept')
registry.register(kept[1], 'kept and taken out', kept[1])
if (location.search !== '?empty') for (let n = 0; n < ${LEAVES}; n++) registry.register({}, n)
addEventListener('pagehide', () => { if (location.search !== '?empty') registry.register({}, 'as it leaves') })
addEventListener('pageshow', async ({ persisted }) => {
  if (!persisted) return
  const away = ran.length
  await collected()
  const back = ran.splice(0)
  registry.unregister(kept.pop())
  kept.pop()
  await collected()
  tell({ away, back: back.length, last: back.includes('as it leaves'), then: ran })
})
window.ready = true
</script>`

let server: Server
let at: string
const told = new Map<string, unknown>()
beforeAll(async () => {
  const modules = await built
  server = createServer(async (request, response) => {
    const { pathname, search } = new URL(request.url!, 'http://localhost')
    const code = modules.get(pathname)
    if (code !== undefined) return response.writeHead(200, { 'content-type': 'text/javascript' }).end(code)
    if (pathname === '/told') {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      told.set(search, JSON.parse(Buffer.concat(chunks).toString()))
      return response.writeHead(204).end()
    }
    const plain = '<!doctype html><script type=module>import * as module from "/finalization-registry.js"; Object.assign(window, module)</script>'
    response.writeHead(200, { 'content-type': 'text/html' }).end(pathname === '/leaves' ? page : pathname === '/away' ? '<!doctype html>away' : plain)
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  at = `http://localhost:${(server.address() as AddressInfo).port}`
}, 60_000)
afterAll(() => server.close())

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`FinalizationRegistry in ${engine}`, { timeout: 60_000 }, () => {
    let browser: Browser
    beforeAll(async () => { browser = await launch!() }, 60_000)
    afterAll(() => browser?.close())

    it('answers, refuses and cleans up as the platform\'s own', async () => {
      const page = await browser.newPage()
      await page.goto(`${at}/`)
      const kinds = await page.evaluateHandle(() => [(window as unknown as Module).FinalizationRegistry, FinalizationRegistry].map(Registry => {
        const ran: unknown[] = []
        const registry = new Registry<unknown>(held => { ran.push(held) })
        const [target, token, kept] = [{}, {}, {}]
        const nameOf = (act: () => unknown) => { try { return String(act()) } catch (error) { return (error as Error).name } }
        const said = [
          nameOf(() => registry.register({}, 'gone')),
          nameOf(() => registry.register({}, 'gone too', token)),
          nameOf(() => registry.register(kept, 'kept')),
          nameOf(() => registry.register(target, target)),
          nameOf(() => registry.register(1 as unknown as object, 'no object')),
          nameOf(() => registry.register({}, 'no token', 1 as unknown as object)),
          nameOf(() => registry.unregister(1 as unknown as object)),
          nameOf(() => registry.unregister({})),
          nameOf(() => registry.register({}, 'taken out', target)),
          nameOf(() => registry.register({}, 'taken out as well', target)),
          nameOf(() => registry.unregister(target)),
          nameOf(() => registry.unregister(target)),
          Object.prototype.toString.call(registry),
        ]
        return { registry, kept, said, ran }
      }))
      const read = () => kinds.evaluate(kinds => kinds.map(({ said, ran }) => ({ said, ran: [...ran].sort() })))
      await expect.poll(async () => {
        await page.requestGC()
        return (await read()).every(({ ran }) => ran.length >= 2)
      }, { timeout: 20_000 }).toBe(true)
      const [ours, native] = await read()
      await page.close()
      expect(native).toEqual({
        said: ['undefined', 'undefined', 'undefined', 'TypeError', 'TypeError', 'TypeError', 'TypeError', 'false', 'undefined', 'undefined', 'true', 'false', '[object FinalizationRegistry]'],
        ran: ['gone', 'gone too'],
      })
      expect(ours).toEqual(native)
    })

    it('cleans up once when a script says that the page is back', async () => {
      const page = await browser.newPage()
      await page.goto(`${at}/`)
      const cleaned = await page.evaluateHandle(() => {
        const ran: string[] = []
        const registry = new (window as unknown as Module).FinalizationRegistry<string>(held => { ran.push(held) })
        registry.register({}, 'gone')
        dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
        return { registry, ran }
      })
      const ran = async () => {
        await page.requestGC()
        return cleaned.evaluate(({ ran }) => ran)
      }
      await expect.poll(ran, { timeout: 20_000 }).not.toEqual([])
      expect(await ran()).toEqual(['gone'])
      await page.close()
    })
  })
}

// Playwright's Firefox and WebKit keep no page for Back
const [, chromium] = engines.find(([engine]) => engine === 'Chromium')!
describe.skipIf(!chromium)('a page that Chromium stored for Back', { timeout: 60_000 }, () => {
  let browser: Browser
  beforeAll(async () => {
    // neither does the small headless one
    browser = await chromium!(['--js-flags=--expose-gc'], { channel: 'chromium', ignoreDefaultArgs: ['--disable-back-forward-cache'] })
  }, 60_000)
  afterAll(() => browser?.close())

  /** What the page said of itself once Back brought it, or nothing where the browser had thrown it out. */
  const back = async (search: string) => {
    told.clear()
    const page = await browser.newPage()
    try {
      await page.goto(`${at}/leaves${search}`)
      await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready)
      await page.goto(`${at}/away`)
      await page.evaluate(async () => {
        for (let n = 0; n < 3; n++) { (window as unknown as { gc: () => void }).gc(); await new Promise(go => setTimeout(go, 50)) }
        setTimeout(() => history.back(), 0)
      })
      for (let looks = 0; looks < 30 && !told.has(search); looks++) await new Promise(go => setTimeout(go, 100))
      return told.get(search)
    } finally { await page.close() }
  }

  it('comes back, and cleans up then', async () => {
    for (let round = 0; round < 3; round++) expect(await back('')).toEqual({ away: 0, back: LEAVES + 1, last: true, then: ['kept'] })
  })

  // the day this is red, the ponyfill may go
  it('is thrown out as soon as a native clean-up is due, and only then', async () => {
    for (let round = 0; round < 3; round++) {
      expect(await back('?native')).toBeUndefined()
      expect(await back('?empty')).toEqual({ away: 0, back: 0, last: false, then: ['kept'] })
    }
  })
})

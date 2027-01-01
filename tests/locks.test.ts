import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Browser } from 'playwright-core'

import { createServer } from 'node:http'
import { firefox } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'

import { built } from './built'
import { engines } from './engines'

type Module = typeof import('../src/locks')

let server: Server
let port: number
beforeAll(async () => {
  const modules = await built
  server = createServer(({ url = '/' }, response) => {
    const code = modules.get(url)
    if (code !== undefined) return response.writeHead(200, { 'content-type': 'text/javascript' }).end(code)
    response.writeHead(200, { 'content-type': 'text/html' }).end(url === '/around'
      ? `<!doctype html><iframe src="http://localhost:${port}/"></iframe>`
      : '<!doctype html><script type=module>import * as module from "/locks.js"; Object.assign(window, module)</script>')
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  port = (server.address() as AddressInfo).port
}, 60_000)
afterAll(() => server.close())

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`locks in ${engine}`, { timeout: 60_000 }, () => {
    let browser: Browser
    beforeAll(async () => { browser = await launch!() }, 60_000)
    afterAll(() => browser?.close())

    it('answer and refuse as the platform\'s own', async () => {
      const page = await browser.newPage()
      await page.goto(`http://localhost:${port}/`)
      const [ours, native] = await page.evaluate(async () => {
        const nameOf = (error: unknown) => (error as Error).name
        const all = async (taken: Pick<LockManager, 'request' | 'query'>) => [
          await taken.request('a', lock => `${lock?.name} ${lock?.mode}`),
          await taken.request('a', { mode: 'shared' }, async lock => lock?.mode),
          await taken.request('a', () => taken.request('a', { ifAvailable: true }, lock => lock)),
          await taken.request('a', () => taken.request('a', { signal: AbortSignal.timeout(50) }, () => 'its turn').catch(nameOf)),
          await taken.request('a', () => { throw new TypeError('no') }).catch(nameOf),
          await taken.request('a', () => Promise.reject(new RangeError('no'))).catch(nameOf),
          await taken.request('a', { ifAvailable: true }, lock => lock === null ? 'still held' : 'let go'),
          await taken.request('a', async () => (await taken.query()).held?.map(({ name }) => name).join()),
          await taken.request('-a', () => 'its turn').catch(nameOf),
        ]
        return [await all((window as unknown as Module).locks), await all(navigator.locks)]
      })
      await page.close()
      expect(native).toEqual(['a exclusive', 'shared', null, 'TimeoutError', 'TypeError', 'RangeError', 'let go', 'a', 'NotSupportedError'])
      expect(ours).toEqual(native)
    })

    /** Two tabs add one to a row 400 times each, in turns. How many of the 800 are gone then. */
    const lost = async (native: boolean) => {
      const context = await browser.newContext()
      try {
        const tabs = [await context.newPage(), await context.newPage()]
        for (const tab of tabs) await tab.goto(`http://localhost:${port}/`)
        await Promise.all(tabs.map(tab => tab.evaluate(async native => {
          const taken = native ? navigator.locks : (window as unknown as Module).locks
          for (let n = 0; n < 400; n++) {
            await taken.request('row', () => { localStorage.setItem('row', String(Number(localStorage.getItem('row')) + 1)) })
          }
        }, native)))
        await tabs[0]!.waitForTimeout(300)
        return 800 - await tabs[0]!.evaluate(() => Number(localStorage.getItem('row')))
      } finally { await context.close() }
    }

    it.skipIf(engine === 'Chromium')('two tabs that change a row in turns lose nothing', async () => {
      for (let round = 0; round < 5; round++) expect(await lost(false)).toBe(0)
    })

    // WebKit's loses some as well, which was seen on Linux alone
    it.runIf(engine === 'Firefox')('the control: with the platform\'s own they do', async () => {
      let gone = 0
      for (let round = 0; round < 10 && !gone; round++) gone += await lost(true)
      expect(gone).toBeGreaterThan(0)
    })

    it.skipIf(engine === 'Firefox')('a browser whose caches never answer holds nobody up for good', async () => {
      const page = await browser.newPage()
      await page.goto(`http://localhost:${port}/`)
      const said = await page.evaluate(() => {
        CacheStorage.prototype.has = () => new Promise(() => {})
        return Promise.race([
          (window as unknown as Module).locks.request('a', () => 'its turn'),
          new Promise(resolve => { setTimeout(resolve, 10_000, 'nothing') }),
        ])
      })
      await page.close()
      expect(said).toBe('its turn')
    })
  })
}

const firefoxHere = engines.some(([engine, launch]) => engine === 'Firefox' && launch)

it.skipIf(!firefoxHere)('a turn has its answer in a frame of another website, where Firefox refuses to list locks', async () => {
  const browser = await firefox.launch({
    executablePath: process.env.FIREFOX_PATH,
    // Firefox's own setting, which Playwright's changes
    firefoxUserPrefs: { 'media.volume_scale': '0.0', 'network.cookie.cookieBehavior': 5 },
  })
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${port}/around`)
    const said = await page.frames()[1]!.evaluate(async () => {
      const nameOf = (error: unknown) => (error as Error).name
      return {
        turn: await (window as unknown as Module).locks.request('a', () => 'its turn').catch(nameOf),
        list: await navigator.locks.query().then(() => 'a list', nameOf),
      }
    })
    expect(said).toEqual({ turn: 'its turn', list: 'SecurityError' })
  } finally { await browser.close() }
}, 60_000)

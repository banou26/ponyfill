import type { JSHandle, Page } from 'playwright-core'

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { firefox } from 'playwright-core'
import { build } from 'vite-plus'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import * as Root from '../src/index'
import * as Entry from '../src/webgpu'
import { engines } from './engines'

const { mapAsync, onSubmittedWorkDone } = Entry

const built = build({ root: join(import.meta.dirname, '..'), logLevel: 'silent', build: { write: false } }).then(outputs => {
  const files = [outputs].flat().flatMap(output => 'output' in output ? output.output : [])
  const file = files.find(({ fileName }) => fileName === 'webgpu.js')
  if (file?.type !== 'chunk') throw new Error('the build made no webgpu.js')
  return file.code
})

it('is exported from its own entry only', () => {
  expect(Object.keys(Entry).sort()).toEqual(['mapAsync', 'onSubmittedWorkDone'])
  expect(Object.keys(Root).filter(name => name in Entry)).toEqual([])
})

describe('an awaited answer of the card', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:161.0) Gecko/20100101 Firefox/161.0' })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  /** A queue that is done when told, and when it was sent something empty. */
  const card = () => {
    const looks: number[] = []
    const began = performance.now()
    let done!: () => void
    const work = new Promise<void>(resolve => { done = resolve })
    const submit = (list: GPUCommandBuffer[]) => {
      expect(list).toEqual([])
      looks.push(performance.now() - began)
    }
    return { looks, done, queue: { submit, onSubmittedWorkDone: () => work } as unknown as GPUQueue }
  }

  it('is passed on, as what was asked and a refusal are', async () => {
    const asked = vi.fn<GPUBuffer['mapAsync']>().mockResolvedValueOnce().mockRejectedValueOnce(new Error('unmapped'))
    const buffer = { mapAsync: asked } as unknown as GPUBuffer
    const { queue, looks } = card()
    await mapAsync(buffer, queue, 1, 8, 16)
    await expect(mapAsync(buffer, queue, 2)).rejects.toThrow('unmapped')
    expect(asked.mock.calls).toEqual([[1, 8, 16], [2, undefined, undefined]])
    vi.runAllTimers()
    expect(looks, 'nothing is sent for one within the millisecond').toEqual([])
  })

  it('is looked for after a millisecond, then ever more rarely, until it is there', async () => {
    const { looks, done, queue } = card()
    const timer = vi.spyOn(globalThis, 'setTimeout')
    const answer = onSubmittedWorkDone(queue)
    vi.advanceTimersByTime(10_000)
    expect(looks.slice(0, 3)).toEqual([1, 2, 3])
    const late = looks.slice(1).map((look, i) => (look - looks[i]!) / look)
    expect(Math.max(...late.slice(10)), 'never by more than a tenth of the wait').toBeLessThan(0.1)
    expect(looks.length, 'a card that never answers costs little').toBeLessThan(100)
    expect(Math.min(...timer.mock.calls.map(([, ms]) => ms!)), 'a browser runs a shorter one at once').toBe(1)
    done()
    await answer
    expect(vi.getTimerCount()).toBe(0)
  })

  it('is looked for with one timer a queue, by the latest wait, until the last one ends', async () => {
    const [one, other] = [card(), card()]
    const first = onSubmittedWorkDone(one.queue)
    vi.advanceTimersByTime(1000)
    one.looks.length = 0
    let refuse!: (reason: Error) => void
    const buffer = { mapAsync: () => new Promise<void>((_, reject) => { refuse = reject }) } as unknown as GPUBuffer
    const second = mapAsync(buffer, one.queue, 1)
    const elsewhere = onSubmittedWorkDone(other.queue)
    expect(vi.getTimerCount()).toBe(2)
    vi.advanceTimersByTime(3)
    expect([one.looks, other.looks]).toEqual([[1001, 1002, 1003], [1001, 1002, 1003]])
    refuse(new Error('lost'))
    await expect(second).rejects.toThrow('lost')
    expect(vi.getTimerCount(), 'the first still waits').toBe(2)
    one.done()
    await first
    expect(vi.getTimerCount(), 'the other queue still waits').toBe(1)
    other.done()
    await elsewhere
    expect(vi.getTimerCount()).toBe(0)
  })
})

// an empty submission stays in line behind the running work there, and too many stop the whole browser's graphics
it('makes any browser but Firefox look with a question, never with a submission', async () => {
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36' })
  const submit = vi.fn()
  let questions = 0
  // no vi.fn(), which would handle the refusal
  const onSubmittedWorkDone = () => {
    questions++
    return Promise.reject(new Error('the graphics process ended'))
  }
  const buffer = { mapAsync: () => new Promise<void>(resolve => { setTimeout(resolve, 20) }) } as unknown as GPUBuffer
  await mapAsync(buffer, { submit, onSubmittedWorkDone } as unknown as GPUQueue, 1)
  vi.unstubAllGlobals()
  expect(questions).toBeGreaterThan(0)
  expect(submit).not.toHaveBeenCalled()
})

/** Firefox reads these once, when it starts, and Playwright would set them only after that. */
const PREFERENCES = {
  'media.volume_scale': '0.0', 'dom.webgpu.enabled': true, 'dom.webgpu.allow-in-parent': true, 'gfx.webgpu.ignore-blocklist': true,
}

const launchFirefox = async () => {
  const profile = mkdtempSync(join(tmpdir(), 'ponyfill-firefox-'))
  const lines = Object.entries(PREFERENCES).map(([name, value]) => `user_pref('${name}', ${JSON.stringify(value)});\n`)
  writeFileSync(join(profile, 'user.js'), lines.join(''))
  const forget = () => { rmSync(profile, { recursive: true, force: true }) }
  const context = await firefox.launchPersistentContext(profile, { executablePath: process.env.FIREFOX_PATH }).catch((error: unknown) => {
    forget()
    throw error
  })
  return { newPage: () => context.newPage(), close: () => context.close().then(forget) }
}

/** How many ms the card takes to answer a tiny question, asked in both ways: the median of each. Runs in the page. */
const ask = async ({ mapAsync, onSubmittedWorkDone }: typeof Entry) => {
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter) throw new Error('this browser found no graphics card')
  const device = await adapter.requestDevice()
  const { queue } = device
  const from = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  const to = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const time = async (question: number, answer: () => Promise<void>) => {
    const began = performance.now()
    queue.writeBuffer(from, 0, new Uint32Array([question]))
    const encoder = device.createCommandEncoder()
    encoder.copyBufferToBuffer(from, 0, to, 0, 4)
    queue.submit([encoder.finish()])
    await answer()
    return performance.now() - began
  }
  const times: Record<'mapAsync' | 'onSubmittedWorkDone', number[]> = { mapAsync: [], onSubmittedWorkDone: [] }
  for (let question = 0; question < 7; question++) {
    times.mapAsync.push(await time(question, () => mapAsync(to, queue, GPUMapMode.READ)))
    const [answer] = new Uint32Array(to.getMappedRange())
    if (answer !== question) throw new Error(`the card answered ${answer} to ${question}`)
    to.unmap()
    times.onSubmittedWorkDone.push(await time(question, () => onSubmittedWorkDone(queue)))
  }
  device.destroy()
  const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1]!
  return { mapAsync: median(times.mapAsync), onSubmittedWorkDone: median(times.onSubmittedWorkDone) }
}

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`the card in ${engine}`, () => {
    let browser: { newPage: () => Promise<Page>, close: () => Promise<void> }
    let page: Page

    beforeAll(async () => {
      const code = await built
      browser = await (engine === 'Firefox' ? launchFirefox() : launch!())
      page = await browser.newPage()
      await page.route('**/*', route => new URL(route.request().url()).pathname === '/webgpu.js'
        ? route.fulfill({ contentType: 'text/javascript', body: code })
        : route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
      await page.goto('https://rig.test/')
    }, 60_000)

    afterAll(async () => { await browser?.close() })

    it('answers a tiny question at once', async () => {
      const times = await page.evaluate(ask, await page.evaluateHandle('import(\'/webgpu.js\')') as JSHandle<typeof Entry>)
      expect(Math.max(...Object.values(times)), JSON.stringify(times)).toBeLessThan(50)
    }, 60_000)

    // Firefox 164 does as specified. Once this fails, what this package does for it can go
    it('is late without the ponyfill in Firefox alone', async () => {
      const times = await page.evaluate(ask, await page.evaluateHandle((): typeof Entry => ({
        mapAsync: (buffer, _, ...asked) => buffer.mapAsync(...asked),
        onSubmittedWorkDone: queue => queue.onSubmittedWorkDone(),
      })))
      expect(Object.values(times).map(time => time > 50), JSON.stringify(times)).toEqual([engine === 'Firefox', engine === 'Firefox'])
    }, 60_000)
  })
}

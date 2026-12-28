import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { cancel, createWritable, ready, setOutgoingMaxBufferedDatagrams, type WebTransportSendOptions } from '../src/webtransport'

/**
 * Fakes in the shapes measured on 2026-10-10 (see the module). Methods and getters sit on a class
 * prototype and check their receiver, as the platform's WebIDL members do, so a call that loses
 * `this` fails here the way it would in a browser.
 */
class SafariDuplex {
  seen: (WebTransportSendOptions | undefined)[] = []
  createWritable(options?: WebTransportSendOptions) {
    if (!(this instanceof SafariDuplex)) throw new TypeError('Illegal invocation')
    this.seen.push(options)
    return new WritableStream<Uint8Array>()
  }
}

class ChromeDuplex {
  #writable = new WritableStream<Uint8Array>()
  get writable() { return this.#writable }
}

class Firefox157Duplex extends ChromeDuplex {
  createWritable() { return new WritableStream<Uint8Array>() }
}

const refusal = (run: () => unknown) => {
  try { run() } catch (error) { return error }
  throw new Error('expected a refusal, and the call returned')
}

describe('createWritable on the engine shapes measured', () => {
  it('Safari: answers the native createWritable, on the duplex itself, with the options untouched', () => {
    const safari = new SafariDuplex()
    const options = { sendOrder: 3 }
    const writable = createWritable(safari, options)
    expect(writable).toBeInstanceOf(WritableStream)
    expect(safari.seen).toEqual([options])
    expect(safari.seen[0]).toBe(options)
  })

  it('Safari: a new writable on every call, each with its own writer', () => {
    const safari = new SafariDuplex()
    const first = createWritable(safari)
    const second = createWritable(safari)
    expect(second).not.toBe(first)
    expect(() => { first.getWriter(); second.getWriter() }).not.toThrow()
  })

  it('Chrome: answers the duplex\'s writable, and a writer takes a datagram', async () => {
    const chrome = new ChromeDuplex()
    const writable = createWritable(chrome)
    expect(writable).toBe(chrome.writable)
    const writer = writable.getWriter()
    await expect(writer.write(new Uint8Array([1, 2, 3]))).resolves.toBeUndefined()
  })

  it('Firefox 157, which has both: the native createWritable wins', () => {
    const firefox = new Firefox157Duplex()
    const writable = createWritable(firefox)
    expect(writable).toBeInstanceOf(WritableStream)
    expect(writable).not.toBe(firefox.writable)
  })
})

/**
 * The duplex as a DOM lib that follows the specification would declare it: `createWritable` a
 * method, and its `sendGroup` a `WebTransportSendGroup`, which has a member `object` lacks. Checked
 * by `vp lint` (type aware), not by vitest.
 */
type SpecSendGroup = { getStats(): Promise<unknown> }
type SpecDuplex = {
  readonly writable?: WritableStream
  createWritable(options?: { sendGroup?: SpecSendGroup | null, sendOrder?: number }): WritableStream<Uint8Array>
}

describe('the types', () => {
  it('a duplex typed like the spec IDL compiles as the argument, so a newer DOM lib cannot break callers', () => {
    const spec: SpecDuplex = new SafariDuplex()
    expect(createWritable(spec)).toBeInstanceOf(WritableStream)
  })
})

describe('what the fallback cannot do is refused at the call', () => {
  it('a second writable from one duplex, which would share the only stream', () => {
    const chrome = new ChromeDuplex()
    createWritable(chrome)
    const error = refusal(() => createWritable(chrome))
    expect(error).toBeInstanceOf(DOMException)
    expect((error as DOMException).name).toBe('NotSupportedError')
  })

  it('the one writable is per duplex, so another session still gets its own', () => {
    createWritable(new ChromeDuplex())
    expect(() => createWritable(new ChromeDuplex())).not.toThrow()
  })

  it('a send group or a send order, before anything is handed out', () => {
    const chrome = new ChromeDuplex()
    for (const options of [{ sendOrder: 1 }, { sendGroup: {} }]) {
      expect((refusal(() => createWritable(chrome, options)) as DOMException).name).toBe('NotSupportedError')
    }
    expect(createWritable(chrome, { sendOrder: 0, sendGroup: null })).toBe(chrome.writable)
  })

  it('a duplex with neither member', () => {
    expect((refusal(() => createWritable({})) as DOMException).name).toBe('NotSupportedError')
  })
})

type BufferName = 'outgoingMaxBufferedDatagrams' | 'outgoingHighWaterMark'

/**
 * A duplex with the names measured on 2026-10-11 (see the module), as accessors on its prototype over
 * one field, the way Chrome 153 has both, recording every read and write.
 */
const bufferedDuplex = (...names: BufferName[]) => {
  const uses: string[] = []
  let value = 1
  const prototype = {}
  for (const name of names) {
    Object.defineProperty(prototype, name, {
      get: () => { uses.push(`get ${name}`); return value },
      set: (next: number) => { uses.push(`set ${name}`); value = next },
    })
  }
  return { datagrams: Object.create(prototype) as Partial<Record<BufferName, number>>, uses, value: () => value }
}

describe('setOutgoingMaxBufferedDatagrams on the engine shapes measured', () => {
  it('Safari Technology Preview, new name only: sets it', () => {
    const webkitMain = bufferedDuplex('outgoingMaxBufferedDatagrams')
    setOutgoingMaxBufferedDatagrams(webkitMain.datagrams, 256)
    expect(webkitMain.value()).toBe(256)
    expect(webkitMain.uses).toEqual(['set outgoingMaxBufferedDatagrams'])
  })

  it('Chromium 150 and older, Firefox, Safari 26.4, old name only: sets the old name', () => {
    const chromium = bufferedDuplex('outgoingHighWaterMark')
    setOutgoingMaxBufferedDatagrams(chromium.datagrams, 256)
    expect(chromium.value()).toBe(256)
    expect(chromium.uses).toEqual(['set outgoingHighWaterMark'])
    expect(Object.keys(chromium.datagrams)).toEqual([])
  })

  it('Chrome 151 and later, both names: the new one only, the old one never read or written', () => {
    const chrome = bufferedDuplex('outgoingMaxBufferedDatagrams', 'outgoingHighWaterMark')
    setOutgoingMaxBufferedDatagrams(chrome.datagrams, 256)
    expect(chrome.value()).toBe(256)
    expect(chrome.uses).toEqual(['set outgoingMaxBufferedDatagrams'])
  })

  it('a duplex with neither name is refused, and left as it was', () => {
    const neither = bufferedDuplex()
    expect((refusal(() => setOutgoingMaxBufferedDatagrams(neither.datagrams, 256)) as DOMException).name).toBe('NotSupportedError')
    expect(Object.keys(neither.datagrams)).toEqual([])
  })

  it('the types: the DOM lib\'s duplex, which has only the old name, and the spec\'s, which has only the new', () => {
    setOutgoingMaxBufferedDatagrams(bufferedDuplex('outgoingHighWaterMark').datagrams as WebTransportDatagramDuplexStream, 256)
    setOutgoingMaxBufferedDatagrams(bufferedDuplex('outgoingMaxBufferedDatagrams').datagrams as { outgoingMaxBufferedDatagrams: number }, 256)
  })
})

const browsers = {
  Firefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0',
  Chromium: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/156.0.0.0 Safari/537.36',
  Safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15',
}

describe('cancel', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  const stream = (browser: keyof typeof browsers) => {
    vi.stubGlobal('navigator', { userAgent: browsers[browser] })
    let server!: ReadableStreamDefaultController<Uint8Array>
    const reasons: unknown[] = []
    const readable = new ReadableStream<Uint8Array>({
      start: (controller) => { server = controller },
      cancel: (reason) => { reasons.push(reason) },
    })
    return { reader: readable.getReader(), server, reasons }
  }

  for (const end of ['finish', 'reset'] as const) {
    it(`Firefox: reads on to the server's ${end} and never cancels, which would lose the stream's place`, async () => {
      const { reader, server, reasons } = stream('Firefox')
      let settled = false
      const cancelled = cancel(reader, 'done').then(() => { settled = true })
      for (let chunk = 0; chunk < 3; chunk++) server.enqueue(new Uint8Array(1))
      await new Promise((resolve) => setTimeout(resolve))
      expect([server.desiredSize, settled]).toEqual([1, false])
      if (end === 'finish') server.close()
      else server.error(new Error('reset'))
      await cancelled
      expect(reasons).toEqual([])
    })
  }

  it.each(['Chromium', 'Safari'] as const)('%s: the native cancel, with its reason, at once', async (browser) => {
    const { reader, reasons } = stream(browser)
    await cancel(reader, 'done')
    expect(reasons).toEqual(['done'])
  })
})

describe('ready', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** Dials that come to something when the test says so, and what came of them. */
  const page = (browser: keyof typeof browsers) => {
    vi.stubGlobal('navigator', { userAgent: browsers[browser] })
    const dials: { resolve: (found: string) => void, reject: (error: Error) => void }[] = []
    const got: string[] = []
    const dropped: string[] = []
    ready(() => new Promise<string>((resolve, reject) => { dials.push({ resolve, reject }) }), (late) => { dropped.push(late) })
      .then((found) => { got.push(found) }, (error: Error) => { got.push(error.message) })
    return { dials, got, dropped }
  }

  it('Firefox: another dial begins beside one that is never heard, twice at most', async () => {
    const { dials, got } = page('Firefox')
    for (const [ms, begun] of [[499, 1], [1, 2], [499, 2], [1, 3], [60_000, 3]] as const) {
      await vi.advanceTimersByTimeAsync(ms)
      expect(dials).toHaveLength(begun)
    }
    dials[1]!.resolve('the second')
    await vi.advanceTimersByTimeAsync(0)
    expect(got).toEqual(['the second'])
  })

  it.each([[0, 1], [1, 0], [0, 2], [2, 0], [1, 2], [2, 1]])('Firefox: dial %i counts and dial %i is dropped, also where both answer at once', async (first, second) => {
    for (const apart of [true, false]) {
      const { dials, got, dropped } = page('Firefox')
      await vi.advanceTimersByTimeAsync(1_000)
      dials[first]!.resolve('first')
      if (apart) await vi.advanceTimersByTimeAsync(0)
      dials[second]!.resolve('second')
      await vi.advanceTimersByTimeAsync(0)
      expect([got, dropped]).toEqual([['first'], ['second']])
    }
  })

  it('Firefox: no dial begins once one came to something, a refusal too', async () => {
    const { dials, got, dropped } = page('Firefox')
    await vi.advanceTimersByTimeAsync(700)
    dials[0]!.reject(new Error('refused'))
    await vi.advanceTimersByTimeAsync(5_000)
    dials[1]!.resolve('late')
    await vi.advanceTimersByTimeAsync(0)
    expect([dials.length, got, dropped]).toEqual([2, ['refused'], ['late']])
  })

  it.each(['Chromium', 'Safari'] as const)('%s: one dial, however long it takes', async (browser) => {
    const { dials, got } = page(browser)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(dials).toHaveLength(1)
    dials[0]!.resolve('it')
    await vi.advanceTimersByTimeAsync(0)
    expect(got).toEqual(['it'])
  })
})

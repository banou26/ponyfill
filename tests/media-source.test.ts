import type { Browser, JSHandle } from 'playwright-core'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileFunction } from 'node:vm'
import { build } from 'vite-plus'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test'

import * as RootExports from '../src/index'
import * as EntryExports from '../src/media-source'
import { MediaSource as RootMediaSource } from '../src/index'
import { MediaSource as EntryMediaSource, play } from '../src/media-source'
import { engines } from './engines'

afterEach(() => { vi.unstubAllGlobals() })

const bundle = async (minify: boolean) => {
  const outputs = await build({ root: join(import.meta.dirname, '..'), logLevel: 'silent', build: { write: false, minify } })
  const files = [outputs].flat().flatMap(output => 'output' in output ? output.output : [])
  const code = (fileName: string) => {
    const file = files.find(file => file.fileName === fileName)
    if (file?.type !== 'chunk') throw new Error(`the build made no ${fileName}`)
    return file.code
  }
  return { es: code('media-source.js'), cjs: code('media-source.cjs') }
}

const built = bundle(false)

type Module = {
  MediaSource: typeof globalThis.MediaSource
  play: typeof play
}

const AV_SAMPLE_PATH = join(import.meta.dirname, 'fixtures', 'av-mse-sample.mp4')
const AV_SAMPLE_MIME = 'video/mp4; codecs="avc1.4d400a, mp4a.40.2"'

const splitMoofSegments = (buf: Buffer): string[] => {
  const segs: string[] = []
  let off = 0
  let curStart = 0
  let seenMoof = false
  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    if (size === 1) size = Number(buf.readBigUInt64BE(off + 8))
    else if (size === 0) size = buf.length - off
    if (size < 8 || off + size > buf.length) break
    if (type === 'moof') {
      segs.push(buf.subarray(curStart, off).toString('base64'))
      curStart = off
      seenMoof = true
    }
    off += size
  }
  if (seenMoof && curStart < buf.length) segs.push(buf.subarray(curStart).toString('base64'))
  return segs
}

const AV_SAMPLE_SEGMENTS = splitMoofSegments(readFileSync(AV_SAMPLE_PATH))

// a second of ffmpeg's testsrc at 160x90 by libsvtav1, fragmented
const AV1_SAMPLE = readFileSync(join(import.meta.dirname, 'fixtures', 'av1.mp4'))
const AV1_SAMPLE_MIME = 'video/mp4; codecs="av01.0.00M.08"'

const thrownBy = (run: () => unknown) => {
  try { run() } catch (error) { return error }
  throw new Error('expected a throw, and the call returned')
}

describe('MediaSource over platform globals', () => {
  it('prefers native MediaSource when both MediaSource and ManagedMediaSource exist', () => {
    const calls: string[] = []
    class NativeMediaSource {
      static canConstructInDedicatedWorker = true
      static isTypeSupported(mime: string) {
        calls.push(`ms:${mime}`)
        return this === NativeMediaSource && mime === 'video/mp4'
      }
    }
    class NativeManagedMediaSource {
      static isTypeSupported(mime: string) {
        calls.push(`mms:${mime}`)
        return true
      }
    }
    vi.stubGlobal('MediaSource', NativeMediaSource)
    vi.stubGlobal('ManagedMediaSource', NativeManagedMediaSource)

    expect(RootMediaSource).toBe(EntryMediaSource)
    expect(EntryMediaSource.name).toBe('MediaSource')
    expect(EntryMediaSource.canConstructInDedicatedWorker).toBe(true)
    expect(EntryMediaSource.isTypeSupported('video/mp4')).toBe(true)
    expect(EntryMediaSource.isTypeSupported('video/webm')).toBe(false)
    expect(calls).toEqual(['ms:video/mp4', 'ms:video/webm'])

    const instance: EntryMediaSource = new EntryMediaSource()
    expect(instance).toBeInstanceOf(NativeMediaSource)
    expect(instance).toBeInstanceOf(EntryMediaSource)
    expect(instance).not.toBeInstanceOf(NativeManagedMediaSource)
  })

  it('falls back to ManagedMediaSource when MediaSource is absent (iPhone shape)', () => {
    const calls: unknown[] = []
    class NativeManagedMediaSource {
      streaming = true
      static isTypeSupported(mime: string) {
        calls.push([this, mime])
        return this === NativeManagedMediaSource && mime.includes('avc1')
      }
    }
    vi.stubGlobal('MediaSource', undefined)
    vi.stubGlobal('ManagedMediaSource', NativeManagedMediaSource)

    expect(EntryMediaSource.canConstructInDedicatedWorker).toBe(false)
    expect(EntryMediaSource.isTypeSupported('video/mp4; codecs="avc1.64001f"')).toBe(true)
    expect(calls).toEqual([[NativeManagedMediaSource, 'video/mp4; codecs="avc1.64001f"']])

    const instance: EntryMediaSource = new EntryMediaSource()
    expect(instance).toBeInstanceOf(NativeManagedMediaSource)
    expect(instance).toBeInstanceOf(EntryMediaSource)
  })

  it('reads globals dynamically after import so test stubs and codec filters apply', () => {
    vi.stubGlobal('MediaSource', { isTypeSupported: (mime: string) => mime === 'stubbed/mime' })
    vi.stubGlobal('ManagedMediaSource', undefined)

    expect(EntryMediaSource.isTypeSupported('stubbed/mime')).toBe(true)
    expect(EntryMediaSource.isTypeSupported('other/mime')).toBe(false)
    expect({} instanceof EntryMediaSource).toBe(false)
    const error = thrownBy(() => new EntryMediaSource())
    expect(error).toBeInstanceOf(DOMException)
    expect((error as DOMException).name).toBe('NotSupportedError')
  })

  it('degrades cleanly when neither MediaSource nor ManagedMediaSource exists', () => {
    vi.stubGlobal('MediaSource', undefined)
    vi.stubGlobal('ManagedMediaSource', undefined)

    expect(EntryMediaSource.canConstructInDedicatedWorker).toBe(false)
    expect(EntryMediaSource.isTypeSupported('video/mp4')).toBe(false)
    expect({} instanceof EntryMediaSource).toBe(false)
    const error = thrownBy(() => new EntryMediaSource())
    expect(error).toBeInstanceOf(DOMException)
    expect((error as DOMException).name).toBe('NotSupportedError')
  })

  it('keeps the MediaSource name when minified', async () => {
    const exports = {} as Module
    compileFunction((await bundle(true)).cjs, ['exports'])(exports)
    expect(Object.getOwnPropertyDescriptor(exports.MediaSource, 'name')).toEqual({
      value: 'MediaSource',
      writable: false,
      enumerable: false,
      configurable: true,
    })
  }, 60_000)

  it('writes nothing to globals', () => {
    class NativeMediaSource {
      static isTypeSupported() { return true }
    }
    vi.stubGlobal('MediaSource', NativeMediaSource)
    const before = Object.getOwnPropertyNames(globalThis)
    new EntryMediaSource()
    expect(Object.getOwnPropertyNames(globalThis)).toEqual(before)
    expect(globalThis.MediaSource).toBe(NativeMediaSource)
  })
})

type FakeRanges = Array<[number, number]>

const makeTimeRanges = (ranges: FakeRanges): TimeRanges => ({
  length: ranges.length,
  start: (index: number) => ranges[index]![0],
  end: (index: number) => ranges[index]![1],
})

const makeFakeMedia = (overrides: {
  playImpl?: () => Promise<void>
  currentTime?: number
  readyState?: number
  paused?: boolean
  seeking?: boolean
  ended?: boolean
  error?: MediaError | null
  playbackRate?: number
  visibilityState?: DocumentVisibilityState
  currentSrc?: string
  srcObject?: MediaProvider | null
  duration?: number
  buffered?: FakeRanges
  seekable?: FakeRanges
} = {}) => {
  const listeners = new Map<string, Set<EventListener>>()
  const rateHistory: number[] = []
  let playCalls = 0
  let currentTime = overrides.currentTime ?? 0.4
  const readyState = overrides.readyState ?? 4
  let paused = overrides.paused ?? false
  let seeking = overrides.seeking ?? false
  let ended = overrides.ended ?? false
  let error = overrides.error ?? null
  let rate = overrides.playbackRate ?? 1
  const visibilityState: DocumentVisibilityState = overrides.visibilityState ?? 'visible'
  let currentSrc = 'currentSrc' in overrides ? overrides.currentSrc! : 'blob:https://rig.test/1'
  let srcObject: MediaProvider | null = overrides.srcObject ?? null
  const duration = overrides.duration ?? 10
  const buffered: FakeRanges = overrides.buffered ?? [[0, 10]]
  const seekable: FakeRanges = overrides.seekable ?? [[0, 10]]

  const media = {
    get currentTime() { return currentTime },
    get readyState() { return readyState },
    get paused() { return paused },
    get seeking() { return seeking },
    get ended() { return ended },
    get error() { return error },
    get playbackRate() { return rate },
    set playbackRate(value: number) {
      rate = value
      rateHistory.push(value)
    },
    get currentSrc() { return currentSrc },
    get srcObject() { return srcObject },
    get duration() { return duration },
    get buffered() { return makeTimeRanges(buffered) },
    get seekable() { return makeTimeRanges(seekable) },
    ownerDocument: {
      get visibilityState() { return visibilityState },
    },
    play() {
      playCalls++
      return overrides.playImpl ? overrides.playImpl() : Promise.resolve()
    },
    addEventListener(type: string, listener: EventListener) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(listener)
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener)
    },
  }

  const dispatch = (type: string) => {
    for (const listener of Array.from(listeners.get(type) ?? [])) {
      listener(new Event(type))
    }
  }

  const listenerCount = () => {
    let total = 0
    for (const set of listeners.values()) total += set.size
    return total
  }

  return {
    media: media as unknown as HTMLMediaElement,
    rateHistory,
    getPlayCalls: () => playCalls,
    setTime: (value: number) => { currentTime = value },
    setPaused: (value: boolean) => { paused = value },
    setSeeking: (value: boolean) => { seeking = value },
    setEnded: (value: boolean) => { ended = value },
    setError: (value: MediaError | null) => { error = value },
    setRateDirect: (value: number) => { rate = value },
    setCurrentSrc: (value: string) => { currentSrc = value },
    setSrcObject: (value: MediaProvider | null) => { srcObject = value },
    dispatch,
    listenerCount,
  }
}

describe('AV1 where WebKit says yes to it', () => {
  const load = async (answer: () => Promise<{ supported: boolean }>, managed = true) => {
    const decodingInfo = vi.fn(answer)
    class Native { static isTypeSupported(type: string) { return !type.includes('webm') } }
    vi.stubGlobal('MediaSource', Native)
    if (managed) vi.stubGlobal('ManagedMediaSource', Native)
    vi.stubGlobal('navigator', { mediaCapabilities: { decodingInfo } })
    vi.resetModules()
    const { MediaSource } = await import('../src/media-source')
    return { MediaSource, decodingInfo }
  }

  it('says no until the machine says that it decodes it', async () => {
    let resolve = (_: { supported: boolean }) => {}
    const promise = new Promise<{ supported: boolean }>((done) => { resolve = done })
    const { MediaSource, decodingInfo } = await load(() => promise)
    expect(MediaSource.isTypeSupported(AV1_SAMPLE_MIME)).toBe(false)
    expect(MediaSource.isTypeSupported('video/mp4; codecs="avc1.4d401e"')).toBe(true)
    resolve({ supported: true })
    await promise
    expect(MediaSource.isTypeSupported(AV1_SAMPLE_MIME)).toBe(true)
    // what the browser refuses stays refused
    expect(MediaSource.isTypeSupported('video/webm; codecs="av01.0.05M.08"')).toBe(false)
    expect(decodingInfo).toHaveBeenCalledOnce()
  })

  it.each([
    ['has no decoder', () => Promise.resolve({ supported: false })],
    ['gives no answer', () => Promise.reject(new TypeError('no such question'))],
  ])('keeps to no where the machine %s', async (_, answer) => {
    const { MediaSource } = await load(answer)
    await answer().catch(() => {})
    expect(MediaSource.isTypeSupported(AV1_SAMPLE_MIME)).toBe(false)
    expect(MediaSource.isTypeSupported('video/mp4; codecs="vp09.00.31.08"')).toBe(true)
  })

  it('leaves the other engines their own answer, and asks them nothing', async () => {
    const { MediaSource, decodingInfo } = await load(() => Promise.resolve({ supported: false }), false)
    expect(MediaSource.isTypeSupported(AV1_SAMPLE_MIME)).toBe(true)
    expect(decodingInfo).not.toHaveBeenCalled()
  })
})

describe('play over HTMLMediaElement', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is exported only from @banou/ponyfill/media-source, never from root, and writes no globals', () => {
    expect('play' in RootExports).toBe(false)
    expect('MediaSource' in EntryExports).toBe(true)
    expect('play' in EntryExports).toBe(true)

    const before = Object.getOwnPropertyNames(globalThis)
    const fake = makeFakeMedia({ playImpl: () => Promise.resolve() })
    const p = play(fake.media)
    expect(fake.getPlayCalls()).toBe(1)
    expect(Object.getOwnPropertyNames(globalThis)).toEqual(before)
    return p
  })

  it('delegates synchronously, preserves rejection identity, and cleans listeners on reject', async () => {
    vi.useFakeTimers()
    for (const errName of ['NotAllowedError', 'AbortError']) {
      const rejection = new DOMException(`${errName} reason`, errName)
      let rejected = false
      const fake = makeFakeMedia({
        playImpl: () => Promise.reject(rejection),
      })
      const p = play(fake.media)
      expect(fake.getPlayCalls()).toBe(1)
      expect(fake.listenerCount()).toBeGreaterThan(0)
      try {
        await p
      } catch (err) {
        rejected = true
        expect(err).toBe(rejection)
      }
      expect(rejected).toBe(true)
      expect(fake.listenerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(fake.rateHistory).toEqual([])
    }
  })

  it('leaves playbackRate untouched when currentTime advances before 150ms or between 150ms and 300ms', async () => {
    vi.useFakeTimers()

    const early = makeFakeMedia({ currentTime: 0.4 })
    await play(early.media)
    await vi.advanceTimersByTimeAsync(100)
    early.setTime(0.5)
    await vi.advanceTimersByTimeAsync(300)
    expect(early.rateHistory).toEqual([])
    expect(early.listenerCount()).toBe(0)

    const second = makeFakeMedia({ currentTime: 0.4 })
    await play(second.media)
    await vi.advanceTimersByTimeAsync(160)
    expect(second.rateHistory).toEqual([])
    second.setTime(0.45)
    await vi.advanceTimersByTimeAsync(200)
    expect(second.rateHistory).toEqual([])
    expect(second.listenerCount()).toBe(0)
  })

  it('toggles playbackRate to 0 and back once at 300ms when frozen, preserving custom playbackRate and edit-shifted buffers', async () => {
    vi.useFakeTimers()

    for (const rate of [1, 1.5]) {
      const fake = makeFakeMedia({
        currentTime: 0.267,
        playbackRate: rate,
        buffered: [[0.333, 24.333]],
        duration: 24.333,
      })
      await play(fake.media)
      // Pre-resolve seeking is intentionally ignored after resolve once seek finishes.
      await vi.advanceTimersByTimeAsync(150)
      expect(fake.rateHistory).toEqual([])
      await vi.advanceTimersByTimeAsync(150)
      expect(fake.rateHistory).toEqual([0, rate])
      expect(fake.media.playbackRate).toBe(rate)
      expect(fake.listenerCount()).toBe(0)

      // Never fires a second time.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(fake.rateHistory).toEqual([0, rate])
    }
  })

  it('does not treat a pre-resolve initial seek as cancellation, yet cancels on post-resolve seeking', async () => {
    vi.useFakeTimers()

    // Initial seek while play() is pending: still recovers if frozen afterward.
    let resolvePending!: () => void
    const preSeek = makeFakeMedia({
      currentTime: 0.4,
      playImpl: () => new Promise<void>((r) => { resolvePending = r }),
    })
    const p1 = play(preSeek.media)
    preSeek.setSeeking(true)
    preSeek.dispatch('seeking')
    preSeek.setSeeking(false)
    preSeek.dispatch('seeked')
    resolvePending()
    await p1
    await vi.advanceTimersByTimeAsync(350)
    expect(preSeek.rateHistory).toEqual([0, 1])

    // Post-resolve intentional seek: must cancel recovery immediately.
    const postSeek = makeFakeMedia({ currentTime: 0.4 })
    await play(postSeek.media)
    await vi.advanceTimersByTimeAsync(50)
    postSeek.setSeeking(true)
    postSeek.dispatch('seeking')
    postSeek.setTime(5.0)
    postSeek.setSeeking(false)
    postSeek.dispatch('seeked')
    await vi.advanceTimersByTimeAsync(400)
    expect(postSeek.rateHistory).toEqual([])
    expect(postSeek.listenerCount()).toBe(0)
  })

  it('cancels on pause, abort, emptied, error, ended, source changes, low playbackRate, hidden visibility, low readyState, unseekable, near-EOF, stale buffer, or newer play()', async () => {
    vi.useFakeTimers()

    // Pause before resolve
    let resPauseBefore!: () => void
    const pauseBefore = makeFakeMedia({ playImpl: () => new Promise<void>(r => { resPauseBefore = r }) })
    const pPauseBefore = play(pauseBefore.media)
    pauseBefore.setPaused(true)
    pauseBefore.dispatch('pause')
    resPauseBefore()
    await pPauseBefore
    await vi.advanceTimersByTimeAsync(400)
    expect(pauseBefore.rateHistory).toEqual([])
    expect(pauseBefore.listenerCount()).toBe(0)

    // Events after resolve
    for (const ev of ['pause', 'abort', 'emptied', 'error', 'ended'] as const) {
      const f = makeFakeMedia()
      await play(f.media)
      if (ev === 'pause') f.setPaused(true)
      if (ev === 'ended') f.setEnded(true)
      if (ev === 'error') f.setError({ code: 3 } as MediaError)
      f.dispatch(ev)
      await vi.advanceTimersByTimeAsync(400)
      expect(f.rateHistory, `event ${ev}`).toEqual([])
      expect(f.listenerCount(), `listeners after ${ev}`).toBe(0)
    }

    // Source swap
    const srcSwap = makeFakeMedia()
    await play(srcSwap.media)
    srcSwap.setCurrentSrc('blob:https://rig.test/2')
    await vi.advanceTimersByTimeAsync(400)
    expect(srcSwap.rateHistory).toEqual([])

    const srcObjSwap = makeFakeMedia({ currentSrc: '', srcObject: {} as MediaProvider })
    await play(srcObjSwap.media)
    srcObjSwap.setSrcObject({} as MediaProvider)
    await vi.advanceTimersByTimeAsync(400)
    expect(srcObjSwap.rateHistory).toEqual([])

    // playbackRate drop via ratechange
    const rateDrop = makeFakeMedia({ playbackRate: 1 })
    await play(rateDrop.media)
    rateDrop.setRateDirect(0.2)
    rateDrop.dispatch('ratechange')
    await vi.advanceTimersByTimeAsync(400)
    expect(rateDrop.rateHistory).toEqual([])

    // Guard states checked at 150ms
    const hidden = makeFakeMedia({ visibilityState: 'hidden' })
    await play(hidden.media)
    await vi.advanceTimersByTimeAsync(400)
    expect(hidden.rateHistory).toEqual([])

    const lowReady = makeFakeMedia({ readyState: 2 })
    await play(lowReady.media)
    await vi.advanceTimersByTimeAsync(400)
    expect(lowReady.rateHistory).toEqual([])

    const unseekable = makeFakeMedia({ seekable: [] })
    await play(unseekable.media)
    await vi.advanceTimersByTimeAsync(400)
    expect(unseekable.rateHistory).toEqual([])

    const nearEof = makeFakeMedia({ currentTime: 9.95, duration: 10, buffered: [[0, 10]] })
    await play(nearEof.media)
    await vi.advanceTimersByTimeAsync(400)
    expect(nearEof.rateHistory).toEqual([])

    const unbuffered = makeFakeMedia({ currentTime: 3.0, duration: 10, buffered: [[0, 2]] })
    await play(unbuffered.media)
    await vi.advanceTimersByTimeAsync(400)
    expect(unbuffered.rateHistory).toEqual([])

    // Superseding play() cancels the first watch cleanly
    const two = makeFakeMedia()
    await play(two.media)
    await vi.advanceTimersByTimeAsync(100)
    await play(two.media)
    await vi.advanceTimersByTimeAsync(100)
    // Only 100ms into second play(), must NOT fire at t=300ms of first play()
    expect(two.rateHistory).toEqual([])
    await vi.advanceTimersByTimeAsync(250)
    expect(two.rateHistory).toEqual([0, 1])
  })
})

const ORIGIN = 'https://rig.test'

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`MediaSource in ${engine}`, () => {
    let browser: Browser
    let code: string

    beforeAll(async () => {
      code = (await built).es
      browser = await launch!()
    }, 60_000)

    afterAll(async () => { await browser?.close() })

    const withPage = async <T>(run: (page: Awaited<ReturnType<Browser['newPage']>>, module: () => Promise<JSHandle<Module>>) => Promise<T>) => {
      const page = await browser.newPage()
      try {
        await page.route('**/*', route => {
          const { origin, pathname } = new URL(route.request().url())
          if (origin !== ORIGIN) return route.abort()
          if (pathname === '/media-source.js') return route.fulfill({ contentType: 'text/javascript', body: code })
          if (pathname === '/av1.mp4') return route.fulfill({ contentType: 'video/mp4', body: AV1_SAMPLE })
          if (pathname === '/av-segments.json') {
            return route.fulfill({
              contentType: 'application/json',
              body: JSON.stringify({ mime: AV_SAMPLE_MIME, segs: AV_SAMPLE_SEGMENTS }),
            })
          }
          return route.fulfill({ contentType: 'text/html', body: '<!doctype html><video playsinline muted></video>' })
        })
        await page.goto(`${ORIGIN}/`)
        return await run(page, () => page.evaluateHandle('import(\'/media-source.js\')') as Promise<JSHandle<Module>>)
      } finally {
        await page.close()
      }
    }

    it('constructs the native MediaSource and opens sourceopen', async () => {
      const seen = await withPage(async (page, module) => page.evaluate(async ({ MediaSource: Ponyfill }) => {
        const ms = new Ponyfill()
        const video = document.createElement('video')
        const state = await new Promise<string>((resolve) => {
          const timeout = setTimeout(() => resolve('timeout'), 3_000)
          ms.addEventListener('sourceopen', () => { clearTimeout(timeout); resolve(ms.readyState) }, { once: true })
          video.src = URL.createObjectURL(ms)
        })
        return {
          name: Ponyfill.name,
          isInstanceOfNative: ms instanceof MediaSource,
          isInstanceOfPonyfill: ms instanceof Ponyfill,
          state,
        }
      }, await module()))
      expect(seen).toEqual({
        name: 'MediaSource',
        isInstanceOfNative: true,
        isInstanceOfPonyfill: true,
        state: 'open',
      })
    }, 60_000)

    // a Mac without an AV1 decoder, as GitHub's are, is where WebKit's own yes is wrong
    it('says yes to AV1 exactly where a picture of it comes', async () => {
      const seen = await withPage(async (page, module) => page.evaluate(async ([{ MediaSource: Ponyfill }, type]) => {
        const video = document.querySelector('video')!
        const source = new MediaSource()
        video.src = URL.createObjectURL(source)
        await new Promise(resolve => { source.addEventListener('sourceopen', resolve, { once: true }) })
        const bytes = await (await fetch('/av1.mp4')).arrayBuffer()
        source.addSourceBuffer(type).appendBuffer(bytes)
        video.play().catch(() => {})
        const pictures = () => video.getVideoPlaybackQuality().totalVideoFrames
        for (let waited = 0; waited < 3_000 && !pictures(); waited += 50) await new Promise(resolve => { setTimeout(resolve, 50) })
        return { native: MediaSource.isTypeSupported(type), says: Ponyfill.isTypeSupported(type), shows: pictures() > 0 }
      }, [await module(), AV1_SAMPLE_MIME] as const))
      expect(seen.says, JSON.stringify(seen)).toBe(seen.shows)
      // only WebKit leaves it to the machine
      if (engine !== 'WebKit') expect(seen.shows).toBe(true)
    }, 60_000)

    it.skipIf(engine !== 'WebKit')('falls back to ManagedMediaSource and opens sourceopen when MediaSource is removed', async () => {
      const seen = await withPage(async (page, module) => page.evaluate(async ({ MediaSource: Ponyfill }) => {
        // Control: prove bare MediaSource throws ReferenceError after removal.
        delete (globalThis as { MediaSource?: unknown }).MediaSource
        let bareError: string | null = null
        try {
          // eslint-disable-next-line @typescript-eslint/no-unused-expressions
          MediaSource
        } catch (error) {
          bareError = (error as Error).name
        }

        const supported = Ponyfill.isTypeSupported('video/mp4; codecs="avc1.64001f,mp4a.40.2"')
        const ms = new Ponyfill()
        const video = document.createElement('video')
        if ('disableRemotePlayback' in video) video.disableRemotePlayback = true
        const state = await new Promise<string>((resolve) => {
          const timeout = setTimeout(() => resolve('timeout'), 3_000)
          ms.addEventListener('sourceopen', () => { clearTimeout(timeout); resolve(ms.readyState) }, { once: true })
          video.src = URL.createObjectURL(ms)
        })
        const Managed = (globalThis as unknown as { ManagedMediaSource: typeof MediaSource }).ManagedMediaSource
        return {
          bareError,
          supported,
          hasStreaming: 'streaming' in ms,
          isInstanceOfManaged: ms instanceof Managed,
          isInstanceOfPonyfill: ms instanceof Ponyfill,
          state,
        }
      }, await module()))
      expect(seen).toEqual({
        bareError: 'ReferenceError',
        supported: true,
        hasStreaming: true,
        isInstanceOfManaged: true,
        isInstanceOfPonyfill: true,
        state: 'open',
      })
    }, 60_000)

    const isDarwinWebKit = engine === 'WebKit' && process.platform === 'darwin'

    const runSegmentedMseCheck = async (
      page: Awaited<ReturnType<Browser['newPage']>>,
      module: Module | JSHandle<Module>,
      options: {
        trials: Array<{ offset: number, managed?: boolean }>
        usePonyfillPlay: boolean
        stopOnFirstStall?: boolean
      },
    ) => page.evaluate(async ({ mod, opts }) => {
      const res = await fetch('/av-segments.json')
      const { mime, segs: segsB64 } = await res.json() as { mime: string, segs: string[] }
      const segs = segsB64.map((b64) => {
        const bin = atob(b64)
        const u8 = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
        return u8
      })
      const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
      const waitEvent = (target: EventTarget, ev: string, timeoutMs = 4000) => new Promise<boolean>((resolve) => {
        let done = false
        const to = setTimeout(() => { if (!done) { done = true; target.removeEventListener(ev, onEv); resolve(false) } }, timeoutMs)
        const onEv = () => { if (!done) { done = true; clearTimeout(to); resolve(true) } }
        target.addEventListener(ev, onEv, { once: true })
      })
      const waitUpdateEnd = (sb: SourceBuffer) => new Promise<void>((resolve, reject) => {
        const cleanup = () => { sb.removeEventListener('updateend', onEnd); sb.removeEventListener('error', onErr) }
        const onEnd = () => { cleanup(); resolve() }
        const onErr = () => { cleanup(); reject(new Error('SourceBuffer error')) }
        sb.addEventListener('updateend', onEnd)
        sb.addEventListener('error', onErr)
      })

      const results: Array<{
        offset: number
        stalled: boolean
        postResolveSeekings: number
        t0Time: number
        t1Time: number
        t0Frames: number
        t1Frames: number
        readyState: number
        paused: boolean
        seeking: boolean
      }> = []

      for (const spec of opts.trials) {
        const video = document.createElement('video')
        video.playsInline = true
        video.muted = true
        video.style.width = '120px'
        video.style.height = '80px'
        document.body.appendChild(video)

        const Ctor = spec.managed
          ? (globalThis as unknown as { ManagedMediaSource: typeof globalThis.MediaSource }).ManagedMediaSource
          : mod.MediaSource
        const ms = new Ctor()
        const url = spec.managed ? null : URL.createObjectURL(ms)

        let postResolveSeekings = 0
        let playResolved = false
        const onSeeking = () => { if (playResolved) postResolveSeekings++ }
        video.addEventListener('seeking', onSeeking)

        const openP = waitEvent(ms, 'sourceopen')
        if (spec.managed) {
          video.disableRemotePlayback = true
          video.srcObject = ms
        } else {
          video.src = url!
        }
        await openP

        const sb = ms.addSourceBuffer(mime)
        for (let i = 0; i < 2; i++) {
          const u = waitUpdateEnd(sb)
          sb.appendBuffer(segs[i]!)
          await u
        }

        const playP = (opts.usePonyfillPlay ? mod.play(video) : video.play()).then(() => { playResolved = true })
        video.currentTime = spec.offset

        const restP = (async () => {
          for (let i = 2; i < segs.length; i++) {
            if (ms.readyState !== 'open') break
            const u = waitUpdateEnd(sb)
            sb.appendBuffer(segs[i]!)
            await u
          }
          if (ms.readyState === 'open') ms.endOfStream()
        })()

        await playP
        const t0Time = video.currentTime
        const t0Frames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0
        for (let waited = 0; waited < 1_000 && (waited < 350 || video.currentTime - t0Time <= 0.15); waited += 50) await sleep(50)
        const t1Time = video.currentTime
        const t1Frames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0
        const readyState = video.readyState
        const paused = video.paused
        const seeking = video.seeking
        const stalled = (t1Time - t0Time <= 0.15) || readyState < 3 || paused || seeking || t1Frames <= t0Frames

        await restP
        video.removeEventListener('seeking', onSeeking)
        video.pause()
        video.removeAttribute('src')
        video.srcObject = null
        video.load()
        if (url) URL.revokeObjectURL(url)
        video.remove()

        results.push({ offset: spec.offset, stalled, postResolveSeekings, t0Time, t1Time, t0Frames, t1Frames, readyState, paused, seeking })
        if (opts.stopOnFirstStall && stalled) break
      }
      return results
    }, { mod: module, opts: options })

    // the freeze is WebKit's on macOS alone
    it.skipIf(!isDarwinWebKit)('control: raw video.play() stalls intermittently on segmented A/V fMP4', async () => {
      const results = await withPage(async (page, module) =>
        runSegmentedMseCheck(page, await module(), {
          trials: Array.from({ length: 16 }, () => ({ offset: 0.4 })),
          usePonyfillPlay: false,
          stopOnFirstStall: true,
        }))
      const stalled = results.filter(r => r.stalled && r.readyState >= 3 && !r.paused && !r.seeking)
      expect(stalled.length, `expected a readyState>=3 native WebKit stall, saw ${JSON.stringify(results)}`).toBeGreaterThanOrEqual(1)
    }, 90_000)

    it('advances reliably across initial segmented MSE seeks using play(video) without extra seeking events', async () => {
      const trials = [
        ...Array.from({ length: isDarwinWebKit ? 8 : 2 }, () => ({ offset: 0.4 })),
        ...Array.from({ length: isDarwinWebKit ? 4 : 1 }, () => ({ offset: 0.267 })),
      ]
      const results = await withPage(async (page, module) =>
        runSegmentedMseCheck(page, await module(), { trials, usePonyfillPlay: true }))
      expect(results).toHaveLength(trials.length)
      expect(results.filter(r => r.stalled), JSON.stringify(results.filter(r => r.stalled))).toEqual([])
      expect(results.every(r => r.postResolveSeekings === 0)).toBe(true)
    }, 90_000)

    it.skipIf(engine !== 'WebKit')('advances reliably on ManagedMediaSource with play(video)', async () => {
      const trials = Array.from({ length: 8 }, () => ({ offset: 0.4, managed: true }))
      const results = await withPage(async (page, module) =>
        runSegmentedMseCheck(page, await module(), { trials, usePonyfillPlay: true }))
      expect(results).toHaveLength(8)
      expect(results.filter(r => r.stalled), JSON.stringify(results.filter(r => r.stalled))).toEqual([])
      expect(results.every(r => r.postResolveSeekings === 0)).toBe(true)
    }, 60_000)

    it('respects intentional pause, seek, and abort in real engines', async () => {
      const rounds = isDarwinWebKit ? 3 : 1
      const seen = await withPage(async (page, module) => page.evaluate(async ([mod, rounds]) => {
        const res = await fetch('/av-segments.json')
        const { mime, segs: segsB64 } = await res.json() as { mime: string, segs: string[] }
        const segs = segsB64.map((b64) => {
          const bin = atob(b64)
          const u8 = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i)
          return u8
        })
        const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
        const waitUpdateEnd = (sb: SourceBuffer) => new Promise<void>((resolve, reject) => {
          const cleanup = () => { sb.removeEventListener('updateend', onEnd); sb.removeEventListener('error', onErr) }
          const onEnd = () => { cleanup(); resolve() }
          const onErr = () => { cleanup(); reject(new Error('SourceBuffer error')) }
          sb.addEventListener('updateend', onEnd)
          sb.addEventListener('error', onErr)
        })

        const startVideo = async () => {
          const video = document.createElement('video')
          video.playsInline = true
          video.muted = true
          video.style.width = '120px'
          video.style.height = '80px'
          document.body.appendChild(video)
          const ms = new mod.MediaSource()
          const url = URL.createObjectURL(ms)
          const opened = new Promise<void>(r => ms.addEventListener('sourceopen', () => r(), { once: true }))
          video.src = url
          await opened
          const sb = ms.addSourceBuffer(mime)
          for (let i = 0; i < 2; i++) {
            const u = waitUpdateEnd(sb)
            sb.appendBuffer(segs[i]!)
            await u
          }
          const restP = (async () => {
            for (let i = 2; i < segs.length; i++) {
              if (ms.readyState !== 'open') break
              const u = waitUpdateEnd(sb)
              sb.appendBuffer(segs[i]!)
              await u
            }
            if (ms.readyState === 'open') ms.endOfStream()
          })()
          const playP = mod.play(video)
          video.currentTime = 0.4
          await playP
          return { video, url, restP }
        }

        const outcomes: {
          pause: boolean[]
          seek: boolean[]
          abort: boolean[]
          seekDetails: Array<{ ct: number, paused: boolean, seeking: boolean, rc: number }>
        } = { pause: [], seek: [], abort: [], seekDetails: [] }

        for (let i = 0; i < rounds; i++) {
          const { video, url, restP } = await startVideo()
          let seekings = 0
          let rateChanges = 0
          video.addEventListener('seeking', () => { seekings++ })
          video.addEventListener('ratechange', () => { rateChanges++ })
          await sleep(50)
          seekings = 0
          rateChanges = 0
          video.pause()
          await sleep(400)
          outcomes.pause.push(video.paused && seekings === 0 && rateChanges === 0)
          await restP
          video.removeAttribute('src'); video.load(); URL.revokeObjectURL(url); video.remove()
        }

        for (let i = 0; i < rounds; i++) {
          const { video, url, restP } = await startVideo()
          let rateChanges = 0
          await sleep(50)
          video.addEventListener('ratechange', () => { rateChanges++ })
          video.currentTime = 5.0
          await sleep(900)
          outcomes.seekDetails.push({
            ct: Number(video.currentTime.toFixed(4)),
            paused: video.paused,
            seeking: video.seeking,
            rc: rateChanges,
          })
          outcomes.seek.push(!video.paused && !video.seeking && video.currentTime > 5.15 && rateChanges === 0)
          await restP
          video.pause(); video.removeAttribute('src'); video.load(); URL.revokeObjectURL(url); video.remove()
        }

        for (let i = 0; i < rounds; i++) {
          const { video, url, restP } = await startVideo()
          let rateChanges = 0
          await sleep(50)
          video.addEventListener('ratechange', () => { rateChanges++ })
          video.pause()
          video.removeAttribute('src')
          video.load()
          URL.revokeObjectURL(url)
          await sleep(400)
          outcomes.abort.push(video.error === null && rateChanges === 0)
          await restP
          video.remove()
        }

        return outcomes
      }, [await module(), rounds] as const))
      const all = Array(rounds).fill(true)
      expect(seen.pause, JSON.stringify(seen)).toEqual(all)
      expect(seen.seek, JSON.stringify(seen.seekDetails)).toEqual(all)
      expect(seen.abort, JSON.stringify(seen)).toEqual(all)
    }, 60_000)
  })
}

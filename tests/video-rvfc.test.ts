import type { Browser, JSHandle } from 'playwright-core'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'vite-plus'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test'

import * as Root from '../src/index'
import * as Entry from '../src/video-rvfc'
import { engines } from './engines'

const { requestVideoFrameCallback, cancelVideoFrameCallback } = Entry

const built = build({ root: join(import.meta.dirname, '..'), logLevel: 'silent', build: { write: false } }).then(outputs => {
  const files = [outputs].flat().flatMap(output => 'output' in output ? output.output : [])
  const file = files.find(({ fileName }) => fileName === 'video-rvfc.js')
  if (file?.type !== 'chunk') throw new Error('the build made no video-rvfc.js')
  return file.code
})

it('is exported from its own entry only', () => {
  expect(Object.keys(Entry).sort()).toEqual(['cancelVideoFrameCallback', 'requestVideoFrameCallback'])
  expect(Object.keys(Root).filter(name => name in Entry)).toEqual([])
})

/** A video of 24 pictures a second that reports only what it is told to. In Firefox it counts what it has shown. */
const fake = (firefox: boolean) => {
  const callbacks = new Map<number, VideoFrameRequestCallback>()
  let handles = 0
  let count = 0
  const video = Object.assign(new EventTarget(), {
    ...firefox ? { mozPresentedFrames: 0 } : {},
    paused: true,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: count }),
    requestVideoFrameCallback: (callback: VideoFrameRequestCallback) => { callbacks.set(++handles, callback); return handles },
    cancelVideoFrameCallback: (handle: number) => { callbacks.delete(handle) },
  })
  return {
    video: video as unknown as HTMLVideoElement,
    show: (pictures: number) => { count += pictures },
    /** Reports a picture that was handed over so many ms ago, and is on screen in so many. */
    report: (picture: number, { since = 0, left = 0, number = 100 + picture } = {}) => {
      const now = performance.now()
      const metadata = {
        presentationTime: now - since, expectedDisplayTime: now + left, width: 64, height: 32,
        mediaTime: picture / 24, presentedFrames: number,
      }
      for (const [handle, callback] of Array.from(callbacks)) {
        callbacks.delete(handle)
        callback(now, metadata)
      }
    },
  }
}

describe('requestVideoFrameCallback over a video', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  const follow = (video: HTMLVideoElement) => {
    const reported: number[] = []
    let handle = 0
    const next = () => {
      handle = requestVideoFrameCallback(video, (_, { mediaTime }) => {
        reported.push(Math.round(mediaTime * 24 * 100) / 100)
        next()
      })
    }
    next()
    return { reported, cancel: () => cancelVideoFrameCallback(video, handle) }
  }

  it('goes back to the picture on screen when a pause keeps back one that was about to be', () => {
    const { video, show, report } = fake(true)
    const { reported } = follow(video)
    for (const picture of [1, 2, 3, 4, 5]) {
      show(1)
      report(picture)
    }
    report(6, { left: 16 })
    video.dispatchEvent(new Event('pause'))
    expect(reported).toEqual([1, 2, 3, 4, 5, 6, 5])
    video.dispatchEvent(new Event('pause'))
    expect(reported, 'the same picture came twice').toHaveLength(7)
  })

  it('knows the picture on screen where a busy Firefox counts one after it was reported', () => {
    const { video, show, report } = fake(true)
    const { reported } = follow(video)
    for (const picture of [1, 2, 3]) {
      show(1)
      report(picture)
    }
    report(4)
    show(2)
    video.dispatchEvent(new Event('pause'))
    expect(reported).toEqual([1, 2, 3, 4, 5])
  })

  // From Firefox 153 on Linux, 2026-12-26, as the page heard of them: a picture, its number, how many ms ago it was handed
  // over, in how many it was on screen, and the count. Then the count at the pause, and the picture that was on screen
  it.each<[string, [number, number, number, number, number][], number, number]>([
    ['beside another callback that works for each before', [
      [66, 86, 21, -5, 34], [67, 87, 20, -3, 35], [68, 88, 20, -4, 36], [69, 89, 21, -21, 37], [70, 90, 21, -21, 38],
      [71, 91, 20, -20, 40], [72, 92, 21, -21, 40], [74, 94, 20, -4, 41], [75, 95, 22, -6, 43], [77, 97, 20, -3, 45],
    ], 46, 78],
    ['in a page that hears of some late', [
      [157, 1190, 6, -6, 264], [159, 1192, 11, 5, 265], [160, 1193, 8, 9, 266], [161, 1194, 18, -2, 268], [162, 1195, 13, 3, 269],
      [163, 1196, 14, 3, 270], [164, 1197, 14, 2, 271], [165, 1198, 17, 0, 272], [166, 1199, 10, 7, 272], [167, 1200, 15, 2, 273],
    ], 274, 167],
    ['where Firefox reports two from further on', [
      [74, 15, 0, 0, 12], [76, 17, 0, 0, 14], [88, 29, 0, 0, 17], [80, 30, 0, 0, 17], [89, 39, 0, 0, 18], [81, 40, 0, 0, 19],
    ], 23, 85],
    ['in a film with gaps, after Firefox reported one from further on', [
      [66.41, 152, 38, -38.5, 58], [67, 250, 38, -21.5, 58], [68, 251, 35, -18.2, 59], [78, 260, 48, -48.4, 60],
      [69, 261, 34, -33.8, 60], [71, 262, 30, -30.4, 62], [72, 263, 33, -33.3, 63], [74, 265, 35, -18.7, 64],
    ], 65, 75],
    ['in a film with gaps and a busy page, on one core', [
      [55, 302, 11, 5.2, 95], [56, 303, 13, -12.7, 97], [57, 304, 16, -16, 98], [59, 305, 12, 4.6, 99], [60, 306, 13, -13.4, 100],
      [61, 307, 10, -10.4, 101], [63, 309, 11, 5.3, 103], [65, 311, 13, 3.6, 105], [67, 313, 12, 4.4, 107], [69, 315, 10, 6.2, 109],
    ], 109, 69],
    ['in a film with gaps and a busy page, on many cores', [
      [102, 3776, 10, 6.6, 404], [103, 3777, 10, 6.6, 405], [104, 3778, 11, 6.1, 406], [105, 3779, 12, 5, 408], [106, 3780, 12, 4.7, 408],
      [107, 3781, 11, 6.2, 410], [108, 3782, 11, 6.1, 410], [109, 3783, 13, 4.1, 412], [112, 3785, 14, 2.7, 413], [114, 3787, 14, 3.1, 415],
    ], 417, 115],
    ['once Firefox skipped some that it could not decode in time', [
      [71.09, 353, 5, -5.3, 360], [72, 431, 6, 10.4, 360], [73, 432, 0, -0.4, 362], [74, 433, 1, -1.3, 363], [75, 434, 11, -11.3, 364],
      [76, 435, 7, -7.3, 365], [77, 436, 2, -2, 366], [78, 437, 1, -0.6, 367], [103, 439, 8, -7.6, 438],
    ], 438, 103],
  ])('names the picture on screen %s', (_, reports, counted, picture) => {
    const { video, show, report } = fake(true)
    const { reported } = follow(video)
    let count = 0
    const until = (now: number) => {
      show(now - count)
      count = now
    }
    for (const [picture, number, since, left, now] of reports) {
      until(now)
      report(picture, { since, left, number })
    }
    until(counted)
    video.dispatchEvent(new Event('pause'))
    expect(reported.at(-1)).toBe(picture)
  })

  it('takes a picture as the first of several callbacks hears of it', () => {
    const { video, show, report } = fake(true)
    // works until the next picture is on
    const work = () => { requestVideoFrameCallback(video, () => { show(1); work() }) }
    work()
    const { reported } = follow(video)
    show(1)
    for (const picture of [1, 2, 3, 4, 5]) report(picture)
    video.dispatchEvent(new Event('pause'))
    expect(reported).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('looks once more for a picture that a busy Firefox counts after the pause', () => {
    vi.useFakeTimers()
    const { video, show, report } = fake(true)
    const { reported } = follow(video)
    const pause = () => {
      for (const picture of [1, 2, 3, 4, 5]) {
        show(1)
        report(picture)
      }
      video.dispatchEvent(new Event('pause'))
      show(1)
    }
    pause()
    vi.runAllTimers()
    expect(reported.splice(0)).toEqual([1, 2, 3, 4, 5, 6])
    pause()
    video.dispatchEvent(new Event('seeking'))
    vi.runAllTimers()
    expect(reported.splice(0), 'after a jump it is another picture').toEqual([1, 2, 3, 4, 5])
    pause()
    Object.assign(video, { paused: false })
    vi.runAllTimers()
    expect(reported, 'while it plays the pictures are reported anyway').toEqual([1, 2, 3, 4, 5])
  })

  it('leaves out a callback that was cancelled, and waits for four pictures after a seek', () => {
    const { video, show, report } = fake(true)
    const { reported, cancel } = follow(video)
    const play = (pictures: number[]) => {
      for (const picture of pictures) {
        show(1)
        report(picture)
      }
      show(2)
      video.dispatchEvent(new Event('pause'))
      return reported.splice(0)
    }
    expect(play([1, 2, 3, 4])).toEqual([1, 2, 3, 4, 6])
    video.dispatchEvent(new Event('seeking'))
    expect(play([50, 51, 52])).toEqual([50, 51, 52])
    expect(play([55])).toEqual([55, 57])
    cancel()
    expect(play([])).toEqual([])
  })

  it('stays quiet for a video that may not be read', () => {
    vi.stubGlobal('VideoFrame', class { constructor() { throw new DOMException('tainted', 'SecurityError') } })
    const { video, report } = fake(false)
    const { reported } = follow(video)
    for (const picture of [1, 2, 3, 4]) report(picture)
    video.dispatchEvent(new Event('pause'))
    expect(reported).toEqual([1, 2, 3, 4])
  })
})

const ORIGIN = 'https://rig.test'
// 255 pictures at 24 a second, each with its number in eight bars from the lowest bit on, black for 0 and white for 1
// ffmpeg -f lavfi -i "color=s=64x32:r=24:d=10.6,format=gray,geq=lum='if(mod(floor(N/pow(2,floor(X/8))),2),255,0)'"
//   -c:v libx264 -crf 12 -g 24 -bf 0 -pix_fmt yuv420p -movflags +faststart numbered.mp4
const FILM = readFileSync(join(import.meta.dirname, 'fixtures', 'numbered.mp4'))

type Rvfc = Pick<typeof Entry, 'requestVideoFrameCallback'>
type Pauses = { pauses: number, busy?: number, slow?: number, rate?: number, late?: boolean }

/** How many pictures the last callback was behind the one on screen, after each of some pauses. Runs in the page. */
const behind = async ([{ requestVideoFrameCallback: request }, { pauses, busy = 0, slow = 0, rate = 1, late = false }]: readonly [Rvfc, Pauses]) => {
  const FPS = 24
  const wait = (ms: number) => new Promise(done => setTimeout(done, ms))
  const video = document.querySelector('video')!
  const context = new OffscreenCanvas(64, 32).getContext('2d', { willReadFrequently: true })!
  const painted = () => {
    context.drawImage(video, 0, 0)
    const { data } = context.getImageData(0, 16, 64, 1)
    return Array.from({ length: 8 }, (_, bit) => data[(bit * 8 + 4) * 4]! > 127 ? 2 ** bit : 0).reduce((sum, bit) => sum + bit)
  }
  let reported = -1
  let reports = 0
  let asks = true
  const work = (ms: number) => { for (const until = performance.now() + ms; performance.now() < until;); }
  const onPicture = (_: number, { mediaTime }: VideoFrameCallbackMetadata) => {
    reported = Math.round(mediaTime * FPS)
    reports++
    if (asks) request(video, onPicture)
  }
  // it has its turn first
  const other = () => {
    video.requestVideoFrameCallback(other)
    work(slow)
  }
  if (slow) video.requestVideoFrameCallback(other)
  request(video, onPicture)
  const found: number[] = []
  for (let round = 0; round < pauses; round++) {
    video.currentTime = (20 + round * 9 + 0.5) / FPS
    await new Promise(done => video.addEventListener('seeked', done, { once: true }))
    video.playbackRate = rate
    reports = 0
    await video.play()
    await wait(300 + round * 37)
    // the ponyfill needs four, which take a busy computer longer
    for (let tries = 0; reports < 5 && tries < 200; tries++) await wait(20)
    if (late) {
      asks = false
      await wait(300)
    }
    work(busy)
    video.pause()
    if (late) {
      asks = true
      request(video, onPicture)
    }
    await wait(250)
    found.push(painted() - reported)
  }
  return found
}

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`requestVideoFrameCallback in ${engine}`, () => {
    let browser: Browser
    let code: string

    beforeAll(async () => {
      code = await built
      browser = await launch!()
    }, 60_000)

    afterAll(async () => { await browser?.close() })

    const run = async (options: Pauses, native = false) => {
      const page = await browser.newPage()
      try {
        await page.route('**/*', route => {
          const { origin, pathname } = new URL(route.request().url())
          if (origin !== ORIGIN) return route.abort()
          if (pathname === '/video-rvfc.js') return route.fulfill({ contentType: 'text/javascript', body: code })
          if (pathname === '/numbered.mp4') {
            // WebKit plays nothing that is not served in ranges
            const [from = 0, to = FILM.length - 1] = (route.request().headers().range?.match(/\d+/g) ?? []).map(Number)
            const headers = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${FILM.length}` }
            return route.fulfill({ status: 206, headers, body: FILM.subarray(from, to + 1) })
          }
          // with something that moves, Firefox shows the page 60 times a second, and tells of most pictures before they are on
          const body = '<!doctype html><video src=/numbered.mp4 muted playsinline preload=auto width=640 height=320></video>'
            + '<style>@keyframes turn { to { rotate: 1turn } } p { width: 40px; animation: turn 1s linear infinite }</style><p>o'
          return route.fulfill({ contentType: 'text/html', body })
        })
        await page.goto(`${ORIGIN}/`)
        await page.waitForFunction(() => document.querySelector('video')!.readyState >= 2)
        const rvfc = native
          ? await page.evaluateHandle((): Rvfc => ({
            requestVideoFrameCallback: (video, callback) => video.requestVideoFrameCallback(callback),
          }))
          : await page.evaluateHandle('import(\'/video-rvfc.js\')') as JSHandle<Rvfc>
        return await page.evaluate(behind, [rvfc, options] as const)
      } finally {
        await page.close()
      }
    }

    const cases: [string, Pauses][] = [
      ['', { pauses: 5 }],
      [', after the page was busy', { pauses: 5, busy: 120 }],
      [' at half speed', { pauses: 5, rate: 0.5 }],
      [' at double speed', { pauses: 5, rate: 2 }],
    ]
    // WebKit's own answer is passed on, and only in Firefox does the speed enter the one made here
    it.each(cases.slice(0, engine === 'WebKit' ? 1 : engine === 'Chromium' ? 2 : 4))('reports the picture a pause leaves on screen%s', async (_, options) => {
      expect(await run(options)).toEqual(Array(options.pauses).fill(0))
    }, 60_000)

    // even so it is too late now and then where other programs are busy too (5 of 144 pauses)
    it.skipIf(engine !== 'Firefox')('reports it nearly always beside a callback that works for each picture', async () => {
      const wrong = (await run({ pauses: 10, slow: 20 })).filter(pictures => pictures)
      expect(wrong.length, `behind by ${wrong}`).toBeLessThan(3)
    }, 60_000)

    it.skipIf(engine === 'WebKit')('reports it to a callback asked for only at the pause', async () => {
      expect(await run({ pauses: 4, late: true })).toEqual([0, 0, 0, 0])
    }, 60_000)

    // once this fails, that engine does as specified, and what this package does for it can go
    it.skipIf(engine === 'WebKit')('is behind without the ponyfill', async () => {
      const missed = await run(engine === 'Firefox' ? { pauses: 4, busy: 120 } : { pauses: 4, late: true }, true)
      expect(Math.max(...missed)).toBeGreaterThan(1)
    }, 60_000)
  })
}

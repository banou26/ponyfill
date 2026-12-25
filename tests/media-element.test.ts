import type { Browser } from 'playwright-core'

import { getEventListeners } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test'

import { setMuted } from '../src/media-element'
import { built } from './built'
import { engines } from './engines'

afterEach(() => { vi.unstubAllGlobals() })

/** A page, where a press is fresh until `later()`. */
const open = (vendor = 'Apple Computer, Inc.') => {
  const page = new EventTarget()
  const userActivation = { isActive: false }
  vi.stubGlobal('navigator', { vendor, userActivation })
  vi.stubGlobal('addEventListener', page.addEventListener.bind(page))
  return {
    press: (type = 'pointerup') => {
      userActivation.isActive = true
      page.dispatchEvent(new Event(type))
    },
    /** What `element.click()` sends. */
    script: () => page.dispatchEvent(new Event('click')),
    later: () => { userActivation.isActive = false },
    listeners: () => ['pointerup', 'click', 'keydown'].flatMap(type => getEventListeners(page, type)).length,
  }
}

/**
 * A silent video as Safari has it: no script gives it sound until it was played, or its `muted` or `autoplay` changed,
 * while a press was fresh. With nothing loaded `play()` is refused before that counts.
 */
const make = ({ paused = false, readyState = 4, autoplay = false } = {}) => {
  const { userActivation } = navigator
  let muted = true
  let counted = false
  const video = {
    paused,
    readyState,
    calls: [] as string[],
    play: () => {
      video.calls.push('play')
      if (!readyState) return Promise.reject(new DOMException('nothing to play', 'NotSupportedError'))
      counted ||= userActivation.isActive
      if (!muted && !counted) return Promise.reject(new DOMException('refused', 'NotAllowedError'))
      video.paused = false
      return Promise.resolve()
    },
    get muted() { return muted },
    set muted(value) {
      video.calls.push(value ? 'silent' : 'sound')
      counted ||= userActivation.isActive && value !== muted
      muted = value
      if (!muted && !counted) video.paused = true
      else if (autoplay) video.paused = false
    },
    get autoplay() { return autoplay },
    set autoplay(value) {
      counted ||= userActivation.isActive && value !== autoplay
      autoplay = value
    },
  }
  return video as typeof video & HTMLMediaElement
}

describe('setMuted', () => {
  it.each(['pointerup', 'click', 'keydown'])('lets a script turn on the sound of every video after one press: %s', async type => {
    const { press, later } = open()
    const [playing, empty, waiting, untouched] = [make(), make({ readyState: 0 }), make({ paused: true }), make()]
    for (const video of [playing, empty, waiting]) setMuted(video, true)
    press(type)
    expect(playing.calls, 'one that plays is only played on').toEqual(['silent', 'play'])
    for (const video of [empty, waiting]) expect(video.calls, 'any other is not played').toEqual(['silent', 'sound', 'silent'])
    later()
    for (const video of [playing, empty, waiting, untouched]) video.muted = false
    await waiting.play()
    expect([playing, empty, waiting, untouched].map(video => video.paused ? 'paused' : 'plays')).toEqual(['plays', 'plays', 'plays', 'paused'])
  })

  it('starts no video whose autoplay was refused, and lets a script do so later', async () => {
    const { press, later } = open()
    const video = make({ paused: true, autoplay: true })
    setMuted(video, false)
    press()
    expect([video.paused, video.muted, video.autoplay]).toEqual([true, false, true])
    later()
    await video.play()
    expect(video.paused).toBe(false)
  })

  it('counts a press that is still fresh when the video is made', () => {
    const { press, later, listeners } = open()
    press()
    const video = make()
    setMuted(video, true)
    expect(listeners()).toBe(0)
    later()
    setMuted(video, false)
    expect(video.paused).toBe(false)
  })

  it('waits on when a script clicks, and asks for one press', () => {
    const { press, script, later, listeners } = open()
    const video = make()
    setMuted(video, true)
    script()
    expect(video.calls).toEqual(['silent'])
    press()
    expect(listeners()).toBe(0)
    later()
    setMuted(video, true)
    expect(listeners(), 'it was taken before').toBe(0)
  })

  it('passes no refusal on when the app pauses a video that still loads with the same press', async () => {
    const { press } = open()
    const unheard = vi.fn()
    process.on('unhandledRejection', unheard)
    const video = make()
    video.play = () => Promise.reject(new DOMException('paused', 'AbortError'))
    setMuted(video, true)
    press()
    await new Promise(resolve => { setTimeout(resolve) })
    process.off('unhandledRejection', unheard)
    expect(unheard).not.toHaveBeenCalled()
  })

  it('does nothing more than the platform where one press counts for the page', () => {
    const { press, listeners } = open('Google Inc.')
    const video = make()
    setMuted(video, true)
    expect(listeners()).toBe(0)
    press()
    setMuted(video, false)
    expect(video.calls).toEqual(['silent', 'sound'])
  })

  it('keeps no video that the page has dropped before a press', async () => {
    const { listeners } = open()
    setFlagsFromString('--expose_gc')
    const collect = runInNewContext('gc') as () => void
    const dropped = (() => {
      const video = make()
      setMuted(video, true)
      return new WeakRef(video)
    })()
    await vi.waitFor(() => {
      collect()
      // not the video itself, which the failure would keep
      expect(dropped.deref() === undefined).toBe(true)
    })
    expect(listeners()).toBeGreaterThan(0)
  })
})

const FILM = readFileSync(join(import.meta.dirname, 'fixtures', 'av-mse-sample.mp4'))

// a script of the page's own, since `page.evaluate()` counts as a press
const PAGE = `<!doctype html><video src=/film.mp4 playsinline loop width=320 height=180></video><script type=module>
import { setMuted } from '/media-element.js'
const video = document.querySelector('video')
setMuted(video, true)
await video.play()
const seen = []
for (const type of ['play', 'pause', 'volumechange']) video.addEventListener(type, () => { seen.push(type) })
const { play } = video
video.play = () => {
  seen.push('play()')
  return play.call(video)
}
video.addEventListener('pointerup', event => { event.stopPropagation() })
video.addEventListener('click', async event => {
  event.stopPropagation()
  video.pause()
  await new Promise(resolve => { setTimeout(resolve, 100) })
  seen.push('later')
  setMuted(video, false)
  await video.play()
  video.addEventListener('timeupdate', () => { globalThis.result = { seen, paused: video.paused, muted: video.muted } }, { once: true })
})
globalThis.ready = true
</script>`

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`setMuted in ${engine}`, () => {
    let browser: Browser

    beforeAll(async () => { browser = await launch!() }, 60_000)

    afterAll(async () => { await browser?.close() })

    it('lets a script start a video with sound after a press that the app stopped and paused it with', async () => {
      const modules = await built
      const page = await browser.newPage()
      const errors: string[] = []
      page.on('pageerror', error => { errors.push(error.message) })
      try {
        await page.route('**/*', route => {
          const { pathname } = new URL(route.request().url())
          if (modules.has(pathname)) return route.fulfill({ contentType: 'text/javascript', body: modules.get(pathname) })
          if (pathname !== '/film.mp4') return route.fulfill({ contentType: 'text/html', body: PAGE })
          // WebKit plays nothing that is not served in ranges
          const [from = 0, to = FILM.length - 1] = (route.request().headers().range?.match(/\d+/g) ?? []).map(Number)
          const headers = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${FILM.length}` }
          return route.fulfill({ status: 206, headers, body: FILM.subarray(from, to + 1) })
        })
        await page.goto('https://rig.test/')
        await page.waitForFunction('globalThis.ready')
        await page.click('video')
        const result = await page.waitForFunction('globalThis.result')
        expect(await result.jsonValue()).toEqual({
          seen: [...engine === 'WebKit' ? ['play()'] : [], 'pause', 'later', 'play()', 'volumechange', 'play'],
          paused: false,
          muted: false,
        })
        expect(errors).toEqual([])
      } finally {
        await page.close()
      }
    }, 60_000)
  })
}

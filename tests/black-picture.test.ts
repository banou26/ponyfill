import type { JSHandle } from 'playwright-core'
import type * as Entry from '../src/black-picture'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { firefox } from 'playwright-core'
import { describe, expect, it, vi } from 'vite-plus/test'
import { addBlackPicture, isUnheard } from '../src/black-picture'
import { built } from './built'
import { engines } from './engines'

it('recognises a missing audio output even inside a player error, without retrying other failures', () => {
  expect(isUnheard({ message: 'OnMediaSinkAudioError' })).toBe(true)
  expect(isUnheard(new Error('the media element failed: OnMediaSinkAudioError'))).toBe(true)
  for (const error of [null, undefined, {}, { code: 3, message: '' }, new Error('Media resource could not be decoded')]) {
    expect(isUnheard(error)).toBe(false)
  }
})

const track = (ranges: [number, number][] = []) => {
  const buffer = Object.assign(new EventTarget(), {
    appendBuffer: vi.fn((_bytes: Uint8Array) => {}),
    buffered: {
      get length() { return ranges.length },
      start: (i: number) => ranges[i]![0],
      end: (i: number) => ranges[i]![1],
    },
  })
  const source = { addSourceBuffer: vi.fn(() => buffer) }
  const picture = addBlackPicture(source as unknown as MediaSource)
  const fire = (type = 'updateend') => buffer.dispatchEvent(new Event(type))
  return { ...picture, buffer, fire, source }
}

describe('addBlackPicture', () => {
  it('queues overlapping calls and reads the buffered ranges at the time of each append', async () => {
    const ranges: [number, number][] = []
    const { source, buffer, start, cover, fire } = track(ranges)
    expect(source.addSourceBuffer).toHaveBeenCalledWith('video/webm; codecs="vp8"')
    const opened = start()
    const first = cover(-1, 1)
    const again = cover(0.5, 1)
    await Promise.resolve()
    expect(buffer.appendBuffer).toHaveBeenCalledTimes(1)
    fire()
    await opened
    await vi.waitFor(() => expect(buffer.appendBuffer).toHaveBeenCalledTimes(2))
    ranges.push([0, 1])
    fire()
    await Promise.all([first, again])
    expect(buffer.appendBuffer).toHaveBeenCalledTimes(2)
  })

  it('passes through a synchronous refusal without blocking later calls', async () => {
    const { buffer, cover, fire } = track()
    const full = new DOMException('full', 'QuotaExceededError')
    buffer.appendBuffer.mockImplementationOnce(() => { throw full })
    await expect(cover(0, 1)).rejects.toBe(full)
    buffer.appendBuffer.mockImplementationOnce(() => queueMicrotask(() => fire()))
    await expect(cover(0, 1)).resolves.toBeUndefined()
  })

  it('fills only the holes between earlier seeks and stops at the last millisecond', async () => {
    const { buffer, cover, fire } = track([[0, 1.001], [1.6, 2], [2.5, 4]])
    const frames: [number, number][] = []
    buffer.appendBuffer.mockImplementation(bytes => {
      const view = new DataView(bytes.buffer)
      for (let offset = 0; offset < bytes.length; offset += 56) {
        frames.push([view.getUint32(offset + 7), view.getUint32(offset + 52)])
      }
      queueMicrotask(() => fire())
    })
    await cover(0.9, 2.321)
    expect(frames).toEqual([[1_001, 250], [1_251, 250], [1_501, 99], [2_000, 250], [2_250, 71]])
    await cover(3, 2)
    await cover(-1, 0)
    expect(frames).toHaveLength(5)
  })

  it.each(['abort', 'error'])('waits for updateend after %s before the next append', async type => {
    const { buffer, cover, fire } = track()
    const first = cover(0, 1)
    const second = cover(1, 2)
    await Promise.resolve()
    fire(type)
    await Promise.resolve()
    expect(buffer.appendBuffer).toHaveBeenCalledTimes(1)
    fire()
    await expect(first).rejects.toMatchObject({ cause: { type } })
    expect(buffer.appendBuffer).toHaveBeenCalledTimes(2)
    fire()
    await expect(second).resolves.toBeUndefined()
  })

  it('rejects an invalid range before it can loop or wrap a timestamp', async () => {
    const { buffer, cover } = track()
    await expect(cover(NaN, 1)).rejects.toThrow(RangeError)
    await expect(cover(0, Infinity)).rejects.toThrow(RangeError)
    await expect(cover(4_294_967, 4_294_968)).rejects.toThrow(RangeError)
    expect(buffer.appendBuffer).not.toHaveBeenCalled()
  })
})

// ffmpeg -f lavfi -i anullsrc=channel_layout=mono:sample_rate=48000 -t 2 -c:a libopus -bitexact -live 1 silence.webm
const silence = readFileSync(join(import.meta.dirname, 'fixtures', 'silence.webm'))

for (const [engine, launch] of engines) {
  const output = engine === 'Firefox' ? 'Firefox without a sound output' : engine
  it.skipIf(!launch)(`plays to the end with a black picture in ${output}`, async () => {
    const modules = await built
    const browser = engine === 'Firefox' ? await firefox.launch({
      headless: true, executablePath: process.env.FIREFOX_PATH,
      firefoxUserPrefs: { 'media.volume_scale': '0.0', 'media.cubeb.force_null_context': true },
    }) : await launch!()
    try {
      const page = await browser.newPage()
      await page.route('**/*', route => {
        const path = new URL(route.request().url()).pathname
        if (path === '/silence.webm') return route.fulfill({ contentType: 'audio/webm', body: silence })
        if (modules.has(path)) return route.fulfill({ contentType: 'text/javascript', body: modules.get(path) })
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><button>Play</button>' })
      })
      await page.goto('https://rig.test/')
      const mod = await page.evaluateHandle('import("/black-picture.js")') as JSHandle<typeof Entry>
      // A muted element never asks Firefox to open an audio output.
      await page.mouse.click(25, 18)
      const play = (picture: boolean) => page.evaluate(async ([{ addBlackPicture, isUnheard }, picture]) => {
        const video = document.createElement('video')
        document.body.append(video)
        const source = new MediaSource()
        const url = URL.createObjectURL(source)
        const opened = new Promise<void>(resolve => { source.onsourceopen = () => resolve() })
        const result = new Promise<string>(resolve => {
          setTimeout(() => resolve('playback timed out'), 8_000)
          video.onended = () => resolve('ended')
          video.onerror = () => resolve(isUnheard(video.error) ? 'no output' : String(video.error?.message))
        })
        video.src = url
        await opened
        const audio = source.addSourceBuffer('audio/webm; codecs="opus"')
        const black = picture ? addBlackPicture(source) : undefined
        const data = await (await fetch('/silence.webm')).arrayBuffer()
        await Promise.all([
          new Promise<void>((resolve, reject) => {
            audio.onupdateend = () => resolve()
            audio.onerror = reject
            audio.appendBuffer(data)
          }),
          black?.start(), black?.cover(0, 1.25), black?.cover(1, 2.021), black?.cover(0.5, 2.021),
        ])
        source.endOfStream()
        video.playbackRate = 2
        void video.play().catch(() => {})
        const state = await result
        const ctx = document.createElement('canvas').getContext('2d')!
        if (video.videoWidth) ctx.drawImage(video, 0, 0)
        const pixel = Array.from(ctx.getImageData(8, 8, 1, 1).data)
        const seen = { state, time: video.currentTime, width: video.videoWidth, height: video.videoHeight, pixel }
        video.remove()
        URL.revokeObjectURL(url)
        return seen
      }, [mod, picture] as const)
      const without = await play(false)
      expect(without.state).toBe(engine === 'Firefox' ? 'no output' : 'ended')
      const withPicture = await play(true)
      expect(withPicture).toMatchObject({ state: 'ended', width: 16, height: 16 })
      expect(withPicture.pixel[3]).toBe(255)
      expect(Math.max(...withPicture.pixel.slice(0, 3))).toBeLessThan(5)
      expect(withPicture.time).toBeGreaterThan(1.9)
    } finally {
      await browser.close()
    }
  }, 30_000)
}

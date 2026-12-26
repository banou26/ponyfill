import type { Browser, Page } from 'playwright-core'

import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'

import { built } from './built'
import { engines } from './engines'

const PAGE = `<!doctype html><script type=module>import { convertToBlob } from '/canvas.js'; Object.assign(window, { convertToBlob })</script>`

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`a photo in ${engine}`, () => {
    let browser: Browser
    let page: Page
    beforeAll(async () => {
      const modules = await built
      browser = await launch!()
      page = await browser.newPage()
      await page.route('**/*', route => {
        const code = modules.get(new URL(route.request().url()).pathname)
        return route.fulfill(code === undefined ? { contentType: 'text/html', body: PAGE } : { contentType: 'text/javascript', body: code })
      })
      await page.goto('https://rig.test/')
    }, 60_000)
    afterAll(() => browser?.close())

    /**
     * What a photo is written as, and the first pixel of that. The pixel is blue, or see-through with `hole`, and the
     * canvas turns red right after the call.
     */
    const written = (options?: ImageEncodeOptions, { hole = false, by = 'ponyfill' as 'platform' | 'ponyfill' } = {}) =>
      page.evaluate(async ({ options, hole, ours }) => {
        const { convertToBlob } = window as unknown as { convertToBlob: (canvas: OffscreenCanvas, options?: ImageEncodeOptions) => Promise<Blob> }
        const size = 256
        const canvas = new OffscreenCanvas(size, size)
        const context = canvas.getContext('2d')!
        const photo = new ImageData(size, size)
        for (let at = 0, noise = 1; at < photo.data.length; at += 4) {
          const x = at / 4 % size, y = Math.floor(at / 4 / size)
          noise = noise * 48271 % 2147483647
          photo.data.set([x * 0.9 + noise % 24, y * 0.9 + noise % 24, 220 - (x + y) * 0.4 + noise % 24, 255], at)
        }
        context.putImageData(photo, 0, 0)
        if (hole) context.clearRect(0, 0, 1, 1)
        const writing = ours ? convertToBlob(canvas, options) : canvas.convertToBlob(options)
        context.fillStyle = '#f00'
        context.fillRect(0, 0, size, size)
        const blob = await writing
        const read = new OffscreenCanvas(size, size).getContext('2d')!
        read.drawImage(await createImageBitmap(blob), 0, 0)
        const [red, , blue, alpha] = read.getImageData(0, 0, 1, 1).data
        return { type: blob.type, size: blob.size, isBlue: blue! > 150 && red! < 100, alpha }
      }, { options, hole, ours: by === 'ponyfill' })

    it('is small when asked for as WebP', async () => {
      const png = await written({ type: 'image/png' })
      const photo = await written({ type: 'image/webp', quality: 0.75 })
      expect(photo.type).toBe(engine === 'WebKit' ? 'image/jpeg' : 'image/webp')
      expect(photo.size).toBeLessThan(png.size / 3)
      expect((await written({ type: 'image/webp', quality: 0.3 })).size).toBeLessThan(photo.size / 1.5)
    })

    it('is the one on the canvas at the call', async () => {
      expect(await written({ type: 'image/webp', quality: 0.75 })).toMatchObject({ isBlue: true, alpha: 255 })
    })

    it('stays see-through where it is', async () => {
      expect(await written({ type: 'image/webp', quality: 0.75 }, { hole: true })).toMatchObject({
        type: engine === 'WebKit' ? 'image/png' : 'image/webp', alpha: 0,
      })
    })

    it.each<ImageEncodeOptions | undefined>([
      undefined, { type: 'image/webp' }, { type: 'image/webp', quality: 1 }, { type: 'image/png', quality: 0.75 }, { type: 'image/jpeg', quality: 0.75 },
    ])('asked for with %j is what the platform writes', async options => {
      expect(await written(options)).toEqual(await written(options, { by: 'platform' }))
    })

    // once this fails in WebKit, there is nothing left to even out
    it('the control: what the platform writes for WebP', async () => {
      expect((await written({ type: 'image/webp', quality: 0.75 }, { by: 'platform' })).type).toBe(engine === 'WebKit' ? 'image/png' : 'image/webp')
    })
  })
}

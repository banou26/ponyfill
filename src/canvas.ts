/**
 * `canvas.convertToBlob()`, with the canvas as the first argument, which keeps a photo small where the
 * browser writes no WebP. From `@banou/ponyfill/canvas` only.
 *
 *     import { convertToBlob } from '@banou/ponyfill/canvas'
 *     const blob = await convertToBlob(canvas, { type: 'image/webp', quality: 0.75 })
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-26, macOS, headless, Playwright's Chromium 151, Firefox 153 and WebKit 26.5, and the engine of
 * Safari 27.2. Three photos, 512 pixels on the longer side, asked for as above:
 *
 * | photo | Chromium | Firefox | WebKit, Safari | their JPEG |
 * | --- | --- | --- | --- | --- |
 * | kodim05 | 41 KB | 40 KB | **a PNG of 408 KB** | 88 KB |
 * | kodim19 | 22 KB | 22 KB | **a PNG of 349 KB** | 57 KB |
 * | kodim23 | 13 KB | 13 KB | **a PNG of 327 KB** | 41 KB |
 *
 * What a browser cannot write becomes a PNG, as the specification says. Nothing fails, and only the `type`
 * of the answer tells.
 *
 * With a `quality` of 1, Chromium and Firefox write a WebP that loses nothing. With none, Chromium does too,
 * and Firefox writes one that loses some.
 *
 * ## The pick
 *
 * Asked for WebP with a `quality` under 1, a browser that writes none answers with a JPEG of that `quality`.
 * It stays the PNG where a JPEG would lose what the WebP keeps: when any pixel is see-through, and without a
 * `quality` under 1. So store it under the `type` of the answer, never under the one you asked for.
 *
 * The JPEG is in sRGB, whatever the canvas is.
 */
export const convertToBlob = async (canvas: OffscreenCanvas, options?: ImageEncodeOptions): Promise<Blob> => {
  const blob = await canvas.convertToBlob(options)
  if (options?.type !== 'image/webp' || blob.type === options.type || !(options.quality! < 1)) return blob
  // from the PNG, since the canvas may hold the next picture by now
  const picture = await createImageBitmap(blob)
  const copy = new OffscreenCanvas(picture.width, picture.height)
  const context = copy.getContext('2d')!
  context.drawImage(picture, 0, 0)
  picture.close()
  const { data } = context.getImageData(0, 0, copy.width, copy.height)
  for (let alpha = 3; alpha < data.length; alpha += 4) if (data[alpha] !== 255) return blob
  return copy.convertToBlob({ ...options, type: 'image/jpeg' })
}
